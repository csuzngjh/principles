/**
 * SPEC-PD-SERVICE-HOST-001 §7/§8.2 (PRI-1281 Phase 3) — Console read-only
 * Service Host status.
 *
 *   GET /api/service-host/status
 *
 * The Console NEVER owns scheduler lifecycle (§7): this route only READS the
 * unified status contract by spawning `pd service status --json` — the same
 * single implementation the CLI/Companion use (P4). It does not re-detect
 * the OS scheduler in-process, does not start Workers and writes nothing.
 *
 * SPEC-PD-MULTI-HOST-GOVERNANCE-CONSOLE-001 §4.1: the per-workspace rows are
 * what binds a Console card to a real target, so the document is verified
 * field by field — types, enums, array elements and identity consistency —
 * before any of it reaches the browser. A violation refuses the WHOLE
 * document: a partly trusted target list would silently drop a host or bind
 * a card to the wrong one. `executionObservability` is display-only and is
 * not interpreted here.
 */
import { spawn } from 'child_process';
import type { IncomingMessage, ServerResponse } from 'http';
import { isMcpBindingHost } from '@principles/install-layout';
import { resolvePdCliInvocation } from './diagnostician.js';
import { sendError, sendJson } from '../utils/response.js';

/**
 * §7.1 (SPEC-PD-MULTI-HOST-GOVERNANCE-CONSOLE-001): the former 30s serial
 * wait could block a first screen behind one slow `pd service status` spawn.
 * The route now honors the §7 single-source budget (3s): a status source that
 * cannot answer within it is killed and reported degraded with a retry
 * nextAction — the late answer, if it ever comes, is dropped.
 */
const STATUS_TIMEOUT_MS = 3_000;
const STATUS_SCHEMA_VERSION = 'pd.service-status.v1';

/**
 * The values this route can interpret. They are the Console's reading
 * vocabulary of the producing types in pd-cli (`WORKSPACE_DISCOVERY_VERDICTS`,
 * `WorkspaceSourceRef['source']`, `ServiceHostStatusWorkspace['hostBindingState']`
 * and its `checks` union) — a package this one must not depend on. Host
 * identifiers are NOT copied: they come from their owner. The producer
 * contract test (`service-host.producer-contract.test.ts`) pins these lists
 * against the real producer; an unknown value is refused, never guessed.
 */
const DISCOVERY_VERDICTS = ['authorized', 'degraded', 'unavailable', 'conflicting', 'invalid', 'discovered'] as const;
const SOURCE_KINDS = ['manifest', 'claim'] as const;
const HOST_BINDING_STATES = ['bound', 'waiting_for_host_binding'] as const;
const DIRECTORY_CHECKS = ['present', 'missing', 'not_a_directory', 'unchecked'] as const;
const STATE_DIR_CHECKS = ['present', 'missing', 'unchecked'] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isOneOf<T extends string>(value: unknown, allowed: readonly T[]): value is T {
  return typeof value === 'string' && (allowed as readonly string[]).includes(value);
}

/**
 * Location of the first field the Console cannot verify, or null when every
 * binding row can be trusted as written. Absence is never read as a value:
 * an unstamped non-empty list is refused rather than shown as current.
 *
 * Exported for the target catalog (SPEC §4.1/§4.2): a workspace becomes a
 * Console target only through a document this function accepted — one
 * verification, two readers.
 */
export function findStatusViolation(document: unknown): string | null {
  if (!isRecord(document)) return '$';
  if (document.schemaVersion !== STATUS_SCHEMA_VERSION) return 'schemaVersion';
  if (!Array.isArray(document.workspaces)) return 'workspaces';
  const canonicalDirs = new Set<string>();
  for (const [index, row] of document.workspaces.entries()) {
    const at = `workspaces[${index}]`;
    if (!isRecord(row)) return at;
    if (!isNonEmptyString(row.canonicalDir) || canonicalDirs.has(row.canonicalDir)) return `${at}.canonicalDir`;
    canonicalDirs.add(row.canonicalDir);
    if (!isOneOf(row.discoveryVerdict, DISCOVERY_VERDICTS)) return `${at}.discoveryVerdict`;
    if (!isNonEmptyString(row.ownerState)) return `${at}.ownerState`;
    if (!isNonEmptyString(row.effectiveOwner)) return `${at}.effectiveOwner`;

    if (!Array.isArray(row.hosts)) return `${at}.hosts`;
    const hosts = new Set<string>();
    for (const [position, host] of row.hosts.entries()) {
      if (!isMcpBindingHost(host) || hosts.has(host)) return `${at}.hosts[${position}]`;
      hosts.add(host);
    }
    // Identity: "bound" means exactly "at least one host claims this target".
    if (!isOneOf(row.hostBindingState, HOST_BINDING_STATES)) return `${at}.hostBindingState`;
    if ((row.hostBindingState === 'bound') !== (hosts.size > 0)) return `${at}.hostBindingState`;

    // A target nobody listed cannot be bound to anything; a claim names a
    // host, and that host must be among the bound ones.
    if (!Array.isArray(row.sources) || row.sources.length === 0) return `${at}.sources`;
    for (const [position, source] of row.sources.entries()) {
      const sourceAt = `${at}.sources[${position}]`;
      if (!isRecord(source)) return sourceAt;
      if (!isOneOf(source.source, SOURCE_KINDS)) return `${sourceAt}.source`;
      if (!isNonEmptyString(source.path)) return `${sourceAt}.path`;
      if (source.source === 'claim' && (!isMcpBindingHost(source.host) || !hosts.has(source.host))) return `${sourceAt}.host`;
    }

    if (!isRecord(row.checks)) return `${at}.checks`;
    if (!isOneOf(row.checks.directory, DIRECTORY_CHECKS)) return `${at}.checks.directory`;
    if (!isOneOf(row.checks.stateDir, STATE_DIR_CHECKS)) return `${at}.checks.stateDir`;
    if (typeof row.checks.realpathResolved !== 'boolean') return `${at}.checks.realpathResolved`;

    // A verdict other than authorized is a degraded witness: its reason is
    // what makes the degradation observable (rc-9), so it may not be absent.
    if (row.discoveryVerdict !== 'authorized' && !isNonEmptyString(row.reason)) return `${at}.reason`;
    for (const field of ['reason', 'nextAction'] as const) {
      if (Object.hasOwn(row, field) && !isNonEmptyString(row[field])) return `${at}.${field}`;
    }
  }
  // A non-empty list must be stamped with its sampling time. An empty,
  // unstamped list is accepted and means "not sampled" (the install manifest
  // was unreadable — see degradedReasons), never "no workspaces".
  if (document.workspaces.length > 0 && !isNonEmptyString(document.discoverySampledAt)) return 'discoverySampledAt';
  if (Object.hasOwn(document, 'discoverySampledAt') && !isNonEmptyString(document.discoverySampledAt)) return 'discoverySampledAt';
  return null;
}

/** Injectable CLI boundary so tests never spawn a real process. */
export interface ServiceHostStatusRuntime {
  readStatus(): Promise<{ ok: true; document: unknown } | { ok: false; reason: string; nextAction: string }>;
}

/** Production runtime: spawn the installed pd CLI's status command. */
export function createCliServiceHostStatusRuntime(): ServiceHostStatusRuntime {
  return {
    async readStatus() {
      const { entryPath } = resolvePdCliInvocation();
      return new Promise((resolve) => {
        let stdout = '';
        let stderr = '';
        let settled = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const settle = (value: Awaited<ReturnType<ServiceHostStatusRuntime['readStatus']>>): void => {
          if (settled) return;
          settled = true;
          if (timer !== undefined) clearTimeout(timer);
          resolve(value);
        };
        let child: ReturnType<typeof spawn>;
        timer = setTimeout(() => {
          try {
            child.kill();
          } catch {
            // close handler settles
          }
          settle({ ok: false, reason: 'service_host_status_timeout', nextAction: `pd service status did not finish in ${STATUS_TIMEOUT_MS / 1000}s; retry the request.` });
        }, STATUS_TIMEOUT_MS);
        try {
          child = spawn(process.execPath, [entryPath, 'service', 'status', '--json'], {
            stdio: ['ignore', 'pipe', 'pipe'],
            windowsHide: true,
          });
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          settle({ ok: false, reason: `service_host_status_spawn_failed:${message.slice(0, 120)}`, nextAction: 'The pd CLI could not be started; check the installed runtime and retry.' });
          return;
        }
        child.on('error', (error: Error & { code?: string }) => {
          settle({ ok: false, reason: `service_host_status_spawn_failed:${error.code ?? error.message}`, nextAction: 'The pd CLI could not be started; check the installed runtime and retry.' });
        });
        child.stdout?.on('data', (chunk: Buffer) => {
          if (stdout.length < 1024 * 1024) stdout += chunk.toString('utf8');
        });
        child.stderr?.on('data', (chunk: Buffer) => {
          if (stderr.length < 16 * 1024) stderr += chunk.toString('utf8');
        });
        child.on('close', (code) => {
          // cli-1 (task §1 review): stdout must be EXACTLY ONE JSON
          // document — the whole trimmed stdout is parsed. A log line
          // before/after the JSON, an empty stdout, or a truncated document
          // all fail closed and are never reported as a status document.
          const stdoutDoc = stdout.trim();
          if (stdoutDoc === '') {
            settle({
              ok: false,
              reason: `service_host_status_no_json:exit_${code ?? 'null'}${stderr.trim() !== '' ? `:${stderr.trim().slice(0, 160)}` : ''}`,
              nextAction: 'pd service status produced no machine-readable output. The Console stays read-only — run it in a terminal for the full output.',
            });
            return;
          }
          let document: unknown;
          try {
            document = JSON.parse(stdoutDoc);
          } catch {
            settle({ ok: false, reason: 'service_host_status_unparsable', nextAction: 'pd service status stdout was not a single JSON document (log-mixed or truncated output is refused); run it in a terminal to inspect.' });
            return;
          }
          // The shape of the document is verified once, by the route handler
          // (findStatusViolation) — for this runtime and any other alike.
          if (code === 0) {
            settle({ ok: true, document });
            return;
          }
          settle({
            ok: false,
            reason: `service_host_status_failed:exit_${code ?? 'null'}${stderr.trim() !== '' ? `:${stderr.trim().slice(0, 160)}` : ''}`,
            nextAction: 'pd service status did not succeed. The Console stays read-only — run it in a terminal for the full output.',
          });
        });
      });
    },
  };
}

export interface ServiceHostRouteOptions {
  readonly subPath: string;
  readonly runtime?: ServiceHostStatusRuntime;
}

export async function handleServiceHostRoute(req: IncomingMessage, res: ServerResponse, options: ServiceHostRouteOptions): Promise<void> {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    // The Console NEVER owns Service Host lifecycle (SPEC §7) — the route
    // surface is GET-only by construction.
    sendError(res, 405, 'method_not_allowed', 'GET only — the Console never owns Service Host lifecycle (SPEC §7)');
    return;
  }
  if (options.subPath !== '/status') {
    sendError(res, 404, 'not_found', `Unknown service-host path: ${options.subPath}. Only /api/service-host/status exists (read-only).`);
    return;
  }
  const runtime = options.runtime ?? createCliServiceHostStatusRuntime();
  const result = await runtime.readStatus();
  if (result.ok) {
    const violation = findStatusViolation(result.document);
    if (violation !== null) {
      sendError(res, 503, `service_host_status_schema_violation:${violation}`, 'pd service status emitted a document the Console could not verify field by field; the whole document was refused rather than bind a card to a guessed target. Run it in a terminal to inspect.');
      return;
    }
    sendJson(res, 200, result.document);
    return;
  }
  sendError(res, 503, result.reason, result.nextAction);
}
