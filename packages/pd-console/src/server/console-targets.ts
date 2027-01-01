/**
 * Trusted target catalog of the multi-host Console (SPEC-PD-MULTI-HOST-
 * GOVERNANCE-CONSOLE-001 §4.1/§4.2).
 *
 * One Console instance serves every governance workspace this installation
 * has bound to a host. The catalog is DERIVED: it is the Service Host's own
 * discovery, read through the document its status route already verifies
 * field by field (`findStatusViolation`). Nothing here discovers, initializes
 * or schedules — a workspace the discovery did not list is not a target.
 *
 * Which targets may be read and written is decided here, once, from the
 * discovery facts (归属判据, §4.1):
 *
 * - the status document must come from the verified local Owner
 *   (`installation.homeSource === 'os.userInfo()'`); anything else leaves
 *   every target untrusted;
 * - a target is readable and writable only when the discovery `authorized`
 *   it AND its directory and state directory are present;
 * - a conflicting, degraded, unavailable or invalid target is LISTED with its
 *   reason — never read, never written, never picked "first" or "latest";
 * - a catalog whose latest refresh FAILED is `stale`: its targets stay
 *   readable (they were verified) but no write is dispatched until a refresh
 *   proves the binding again (写之前强制复核).
 *
 * Request-level dispatch (§4.2): a business route names its target with
 * `X-PD-Workspace-Ref` (or `?workspaceRef=`); the ref is resolved HERE, on the
 * server, from the catalog — the browser never sends a path, and the
 * process-global workspace is never changed. A write must also carry the
 * binding revision it was prepared against (`X-PD-Binding-Revision`);
 * a target that moved since is refused before any mutation.
 */
import { ruleAttentionWorkspaceKey } from './models/rule-attention-workspace-key.js';
import path from 'node:path';
import type { IncomingMessage } from 'http';
import {
  WORKSPACE_REF_PATTERN,
  deriveBindingRevision,
  deriveInstallationId,
  deriveWorkspaceRef,
} from '@principles/install-layout';
import { findStatusViolation, type ServiceHostStatusRuntime } from './routes/service-host.js';

export type ConsoleScopeMode = 'single' | 'aggregate';

export type ConsoleTargetCatalogStatus = 'pending' | 'ready' | 'stale' | 'unavailable';

export interface ConsoleTarget {
  readonly workspaceRef: string;
  readonly ruleWorkspaceKey?: string;
  readonly bindingRevision: string;
  readonly hostKinds: readonly string[];
  /** Directory name for display; the full path is never part of the public shape. */
  readonly name: string;
  readonly discoveryVerdict: string;
  readonly readable: boolean;
  readonly writable: boolean;
  readonly conflict: boolean;
  readonly reason: string | null;
  readonly nextAction: string | null;
}

/** What the server dispatches against: the public target plus where it lives. */
export interface ServedTarget extends ConsoleTarget {
  readonly canonicalDir: string;
}

export interface ConsoleTargetCatalog {
  readonly status: ConsoleTargetCatalogStatus;
  /** When the discovery behind this catalog was sampled; null until the first successful read. */
  readonly sampledAt: string | null;
  /** Revision of the whole catalog: moves when any binding moves. */
  readonly bindingRevision: string | null;
  readonly degradedReason: string | null;
  readonly nextAction: string | null;
  readonly targets: readonly ServedTarget[];
}

const PENDING_CATALOG: ConsoleTargetCatalog = {
  status: 'pending', sampledAt: null, bindingRevision: null, degradedReason: null, nextAction: null, targets: [],
};

const UNAVAILABLE_WITHOUT_CATALOG: ConsoleTargetCatalog = {
  ...PENDING_CATALOG,
  status: 'unavailable',
  degradedReason: 'target_catalog_missing',
  nextAction: 'This Console instance has no target list; reopen it through the Console entry.',
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nullableString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

/**
 * Readers for the fields `findStatusViolation` already proved on every row
 * (types, enums, array elements). They narrow; a value that is not what the
 * validator proved is never coerced — it fails the build of this catalog.
 */
function requireString(record: Record<string, unknown>, field: string): string {
  const value = record[field];
  if (typeof value !== 'string' || value.length === 0) throw new Error(`verified status row lacks ${field}`);
  return value;
}

function requireRecords(value: unknown): readonly Record<string, unknown>[] {
  if (!Array.isArray(value) || !value.every(isRecord)) throw new Error('verified status row lacks a record list');
  return value;
}

function requireStringArray(value: unknown): readonly string[] {
  if (!Array.isArray(value) || !value.every((item) => typeof item === 'string' && item.length > 0)) throw new Error('verified status row lacks a string list');
  return value;
}

function toTarget(row: Record<string, unknown>, installationId: string, ownerVerified: boolean): ServedTarget {
  const canonicalDir = requireString(row, 'canonicalDir');
  const hosts = requireStringArray(row.hosts);
  const sources = requireRecords(row.sources).map(
    (source) => `${String(source.source)}:${String(source.host ?? '')}:${String(source.via ?? '')}:${String(source.path)}`,
  );
  const workspaceRef = deriveWorkspaceRef(canonicalDir);
  const verdict = requireString(row, 'discoveryVerdict');
  const checks = isRecord(row.checks) ? row.checks : {};
  const present = checks.directory === 'present' && checks.stateDir === 'present';
  const authorized = ownerVerified && verdict === 'authorized' && present;
  return {
    workspaceRef,
    bindingRevision: deriveBindingRevision({ installationId, workspaceRef, hostKinds: hosts, bindings: sources }),
    hostKinds: [...hosts].sort(),
    name: path.basename(canonicalDir),
    discoveryVerdict: verdict,
    readable: authorized,
    writable: authorized,
    conflict: verdict === 'conflicting',
    reason: nullableString(row.reason),
    nextAction: nullableString(row.nextAction),
    canonicalDir,
  };
}

const unavailableCatalog = (degradedReason: string, nextAction: string): ConsoleTargetCatalog => ({
  status: 'unavailable', sampledAt: null, bindingRevision: null, degradedReason, nextAction, targets: [],
});

/**
 * The trusted targets of one Service Host status document. A document the
 * status route would refuse is refused here too: no target is derived from a
 * row the Console could not verify.
 *
 * Two installation facts gate everything (归属判据, §4.1):
 *
 * - the document must describe THIS installation — the PD home it names must
 *   digest to the id this process derives from its own home. A status from
 *   another installation (a stray CLI on PATH, an overridden home) names
 *   directories this Console has no business serving, so nothing is served;
 * - the document must come from the verified local Owner
 *   (`installation.homeSource === 'os.userInfo()'`). Otherwise the targets
 *   are still LISTED, with hosts and reasons, but none is read or written.
 */
export function buildConsoleTargets(document: unknown, installationId: string): ConsoleTargetCatalog {
  const violation = findStatusViolation(document);
  if (violation !== null) {
    return unavailableCatalog(
      `service_host_status_schema_violation:${violation}`,
      'pd service status emitted a document the Console could not verify; run it in a terminal to inspect. No target is served until it verifies.',
    );
  }
  // `findStatusViolation` proved every row; these reads narrow what it proved.
  if (!isRecord(document)) throw new Error('unreachable: a verified status document is an object');
  const installation = isRecord(document.installation) ? document.installation : {};
  const reportedHome = nullableString(installation.pdHome);
  if (reportedHome === null || deriveInstallationId(reportedHome) !== installationId) {
    return unavailableCatalog(
      'service_host_status_installation_mismatch',
      'The Service Host (pd service status) reports a different PD home than the one this Console belongs to, so no workspace is served across installations. This happens when HOME names another directory than your OS account profile, or when another pd installation answered. Check which pd is on PATH, unset HOME if it was overridden, or manage one workspace on its own with: pd console open --scope single --workspace <dir>',
    );
  }
  const ownerVerified = installation.homeSource === 'os.userInfo()';
  const rows = Array.isArray(document.workspaces) ? document.workspaces : [];
  // Default-only, uninitialized locations are discovery hints, not connected
  // workspaces. Keep them in Service Host diagnostics, but not in business
  // scope counts or failure banners. Never hide a registered or ambiguous row.
  let targets = rows.filter(isRecord)
    .filter((row) => row.discoveryVerdict !== 'discovered'
      || !requireRecords(row.sources).every((source) => source.source === 'claim' && source.via === 'default'))
    .map((row) => toTarget(row, installationId, ownerVerified));
  if (!ownerVerified) {
    // No verified local Owner: nothing is trusted enough to read or write.
    targets = targets.map((target) => ({ ...target, readable: false, writable: false }));
  }
  return {
    status: 'ready',
    sampledAt: nullableString(document.discoverySampledAt),
    bindingRevision: deriveBindingRevision({
      installationId, workspaceRef: 'catalog', hostKinds: [],
      bindings: targets.map((target) => target.bindingRevision),
    }),
    degradedReason: ownerVerified ? null : 'owner_unverified',
    nextAction: ownerVerified ? null : 'The local Owner could not be verified for this status sample, so no workspace is read or written. Reopen the Console from your own account, or manage the workspace through its single-workspace Console.',
    targets,
  };
}

/**
 * Business routes whose workspace dependency is ONLY the directory they are
 * handed — every route in the server whose handler is bound to a `workspaceDir`
 * and reads/writes that workspace's own governance data. Everything else
 * (installation update, workspace registry, Service Host, Owner identity,
 * instance health, PD-Lab) is machine-level and REFUSES a target instead of
 * silently serving the primary workspace under a target's name.
 *
 * The Console UI attaches a target to exactly these prefixes (the list is
 * published on the targets route, so the browser never keeps a second copy).
 */
export const TARGET_DISPATCHABLE_PREFIXES: readonly string[] = [
  '/api/diagnostician', '/api/pipeline-health', '/api/failed-tasks', '/api/receipts', '/api/approvals',
  '/api/principles', '/api/config', '/api/pain-inbox', '/api/ingestion', '/api/examiner', '/api/rule-policy',
  '/api/activations', '/api/governance', '/api/intent', '/api/intent-decisions', '/api/onboarding',
  '/api/evidence-chain', '/api/evidence', '/api/health/ingestion', '/api/health/workspace',
  '/api/feedback', '/api/lifecycle',
];

export function isTargetDispatchable(routePath: string): boolean {
  return TARGET_DISPATCHABLE_PREFIXES.some((prefix) => routePath === prefix || routePath.startsWith(`${prefix}/`));
}

/** The public shape of a target: no path. */
export function toPublicTarget(target: ServedTarget): ConsoleTarget {
  return {
    workspaceRef: target.workspaceRef,
    ...(target.readable && !target.conflict ? { ruleWorkspaceKey: ruleAttentionWorkspaceKey(target.canonicalDir) } : {}),
    bindingRevision: target.bindingRevision,
    hostKinds: target.hostKinds,
    name: target.name,
    discoveryVerdict: target.discoveryVerdict,
    readable: target.readable,
    writable: target.writable,
    conflict: target.conflict,
    reason: target.reason,
    nextAction: target.nextAction,
  };
}

/**
 * Where an aggregate Console that was opened WITHOUT a workspace anchors the
 * work that belongs to the installation and to no single target — the update
 * history and the directory the update executor relaunches from (§3.1.7:
 * machine-level actions stay single). It must be a workspace this
 * installation actually bound and can read and write: never the process's
 * working directory, never an unverified or conflicting binding, so nothing
 * is ever written into a directory the installation does not own.
 *
 * Decided once, at boot, from the first sample; the process keeps that
 * anchor for as long as it lives.
 */
export function chooseAggregateAnchor(catalog: ConsoleTargetCatalog): ServedTarget | null {
  if (catalog.status !== 'ready') return null;
  return catalog.targets.find((target) => target.readable && target.writable && !target.conflict) ?? null;
}

/** The public shape of the catalog: targets without paths, plus whether it is current. */
export function toPublicCatalog(catalog: ConsoleTargetCatalog, protocolVersion: number): Record<string, unknown> {
  return {
    aggregationProtocolVersion: protocolVersion,
    status: catalog.status,
    sampledAt: catalog.sampledAt,
    bindingRevision: catalog.bindingRevision,
    degradedReason: catalog.degradedReason,
    nextAction: catalog.nextAction,
    // Which routes accept a target — published so the UI attaches one to
    // exactly these and nowhere else (one list, one owner).
    dispatchablePrefixes: [...TARGET_DISPATCHABLE_PREFIXES],
    targets: catalog.targets.map(toPublicTarget),
  };
}

/**
 * Keeps the catalog current without ever blocking a request on the CLI:
 * `current()` answers at once; `refresh()` is single-flight (a second caller
 * waits for the run in progress instead of spawning another) and resolves
 * with the catalog AFTER that run, so a write-side revalidation gets the
 * answer it asked for.
 */
export interface TargetCatalogManager {
  readonly current: () => ConsoleTargetCatalog;
  readonly refresh: () => Promise<ConsoleTargetCatalog>;
  readonly start: (intervalMs: number) => void;
  readonly stop: () => void;
}

export function createTargetCatalogManager(runtime: ServiceHostStatusRuntime, installationId: string): TargetCatalogManager {
  let catalog: ConsoleTargetCatalog = PENDING_CATALOG;
  let inFlight: Promise<ConsoleTargetCatalog> | null = null;
  let timer: ReturnType<typeof setInterval> | null = null;
  const refresh = (): Promise<ConsoleTargetCatalog> => {
    if (inFlight) return inFlight;
    inFlight = (async () => {
      try {
        const result = await runtime.readStatus();
        if (result.ok) {
          catalog = buildConsoleTargets(result.document, installationId);
        } else {
          // The previous verification is kept for READS and named; writes
          // wait for a successful refresh.
          catalog = catalog.status === 'pending'
            ? { ...PENDING_CATALOG, status: 'unavailable', degradedReason: result.reason, nextAction: result.nextAction }
            : { ...catalog, status: 'stale', degradedReason: result.reason, nextAction: result.nextAction };
        }
      } catch (error) {
        // Shown to the Owner in the gate: shortened by code points, so a
        // message ending in a wide character never ends in a broken half.
        const detail = Array.from(error instanceof Error ? error.message : String(error)).slice(0, 160).join('');
        catalog = { ...catalog, status: catalog.status === 'pending' ? 'unavailable' : 'stale', degradedReason: `service_host_status_failed:${detail}`, nextAction: 'The target list could not be refreshed; retry.' };
      } finally {
        inFlight = null;
      }
      return catalog;
    })();
    return inFlight;
  };
  return {
    current: () => catalog,
    refresh,
    start(intervalMs) {
      if (timer !== null) return;
      timer = setInterval(() => { void refresh(); }, intervalMs);
      timer.unref?.();
      void refresh();
    },
    stop() {
      if (timer !== null) clearInterval(timer);
      timer = null;
    },
  };
}

// ── Request-level dispatch ──────────────────────────────────────────────────

export const WORKSPACE_REF_HEADER = 'x-pd-workspace-ref';
export const BINDING_REVISION_HEADER = 'x-pd-binding-revision';

export interface TargetRequest {
  readonly workspaceRef: string | null;
  readonly bindingRevision: string | null;
}

export function readTargetRequest(req: IncomingMessage): TargetRequest {
  const query = new URL(req.url ?? '/', 'http://console.local').searchParams;
  const header = (name: string): string | null => {
    const value = req.headers[name];
    const text = Array.isArray(value) ? value[0] : value;
    return typeof text === 'string' && text.length > 0 ? text : null;
  };
  const ref = header(WORKSPACE_REF_HEADER) ?? query.get('workspaceRef');
  const revision = header(BINDING_REVISION_HEADER) ?? query.get('bindingRevision');
  return { workspaceRef: ref, bindingRevision: revision };
}

export type TargetResolution =
  | { readonly ok: true; readonly workspaceDir: string; readonly target: ServedTarget | null }
  | { readonly ok: false; readonly status: number; readonly error: string; readonly message: string; readonly nextAction: string; readonly details?: Record<string, unknown> };

const primaryFor = (primaryWorkspaceDir: string): TargetResolution => ({ ok: true, workspaceDir: primaryWorkspaceDir, target: null });

/**
 * Which directory this request's handler is served against.
 *
 * A single-workspace instance: the bound workspace, unless a target was
 * addressed on it (refused — that would be a workspace it never verified).
 *
 * An aggregate instance: a business route is served against the target the
 * request names, and NOTHING else. The startup directory is only the entry
 * hint — serving it for an unaddressed request would show one host's data
 * under an "all hosts" title (the baseline defect this SPEC opens with). So
 * an unaddressed business request is refused with the readable targets to
 * choose from; an installation-level route takes the startup directory as
 * before, because updates and registry actions stay single per installation.
 * With a target, every refusal below happens BEFORE the handler runs.
 */
export function resolveRequestTarget(input: {
  readonly request: TargetRequest;
  readonly routePath: string;
  readonly mutating: boolean;
  readonly scopeMode: ConsoleScopeMode;
  readonly primaryWorkspaceDir: string;
  /** Absent only when an aggregate instance has no catalog manager; that is "unavailable", never "primary". */
  readonly catalog?: ConsoleTargetCatalog;
}): TargetResolution {
  const ref = input.request.workspaceRef;
  const dispatchable = isTargetDispatchable(input.routePath);
  if (input.scopeMode !== 'aggregate') {
    if (ref !== null) {
      return {
        ok: false, status: 403, error: 'target_scope_mismatch',
        message: 'This Console instance serves one workspace; a workspace target cannot be addressed on it.',
        nextAction: 'Open the workspace through the aggregate Console entry, or drop the target.',
      };
    }
    return primaryFor(input.primaryWorkspaceDir);
  }
  if (ref === null) {
    if (!dispatchable) return primaryFor(input.primaryWorkspaceDir);
    const { catalog } = input;
    const readable = catalog !== undefined && (catalog.status === 'ready' || catalog.status === 'stale')
      ? catalog.targets.filter((target) => target.readable).map(toPublicTarget)
      : [];
    return {
      ok: false, status: 428, error: 'target_required',
      message: 'This Console serves several workspaces; name the one this request is for.',
      nextAction: `Send ${WORKSPACE_REF_HEADER} (or ?workspaceRef=) with one of the readable targets; GET /api/console/targets lists them.`,
      details: { targets: readable },
    };
  }
  if (!dispatchable) {
    return {
      ok: false, status: 403, error: 'target_not_applicable',
      message: `Route ${input.routePath} acts on the installation, not on one governance workspace.`,
      nextAction: 'Send the request without a workspace target.',
    };
  }
  const catalog = input.catalog ?? UNAVAILABLE_WITHOUT_CATALOG;
  if (catalog.status === 'pending') {
    return { ok: false, status: 503, error: 'targets_pending', message: 'The workspace targets have not been sampled yet.', nextAction: 'Retry shortly; the first sample runs at startup.' };
  }
  if (catalog.status === 'unavailable') {
    return { ok: false, status: 503, error: 'targets_unavailable', message: catalog.degradedReason ?? 'The workspace targets could not be read.', nextAction: catalog.nextAction ?? 'Retry, or run pd service status in a terminal.' };
  }
  if (!WORKSPACE_REF_PATTERN.test(ref)) {
    // Not a reference in the shape this installation derives: it names no
    // target whatever it is — and its text is not repeated back.
    return {
      ok: false, status: 404, error: 'target_unknown',
      message: 'The request names a workspace target in a form this Console does not use.',
      nextAction: `Send ${WORKSPACE_REF_HEADER} with a workspaceRef that GET /api/console/targets lists.`,
    };
  }
  const target = catalog.targets.find((candidate) => candidate.workspaceRef === ref);
  if (target === undefined) {
    return { ok: false, status: 404, error: 'target_unknown', message: `No verified workspace target matches '${ref}'.`, nextAction: 'Refresh the target list; a workspace that is not bound to a host of this installation is not a target.' };
  }
  if (!target.readable) {
    return {
      ok: false, status: 403, error: target.conflict ? 'target_conflict' : 'target_unreadable',
      message: target.reason ?? `The target '${target.name}' is ${target.discoveryVerdict}; it is not read.`,
      nextAction: target.nextAction ?? 'Fix the binding the target list names, then refresh.',
    };
  }
  if (input.mutating) {
    if (!target.writable) {
      return { ok: false, status: 403, error: 'target_read_only', message: `The target '${target.name}' cannot be written.`, nextAction: target.nextAction ?? 'Make the target authorized before writing to it.' };
    }
    if (catalog.status !== 'ready') {
      return { ok: false, status: 503, error: 'target_binding_unverified', message: 'The binding of this target could not be re-verified; writes wait for a successful refresh.', nextAction: catalog.nextAction ?? 'Retry shortly.' };
    }
    // A revision of any other shape is simply not the current one: it is
    // refused below as stale, and never repeated back.
    if (input.request.bindingRevision === null) {
      return { ok: false, status: 428, error: 'binding_revision_required', message: 'A write to a workspace target must carry the binding revision it was prepared against.', nextAction: `Send ${BINDING_REVISION_HEADER}: ${target.bindingRevision} with the request.` };
    }
    if (input.request.bindingRevision !== target.bindingRevision) {
      return { ok: false, status: 409, error: 'target_stale', message: 'The binding of this target changed since the request was prepared.', nextAction: 'Reload the target and prepare the request again.' };
    }
  }
  return { ok: true, workspaceDir: target.canonicalDir, target };
}

/**
 * Stable id of one Console process: its pid and when it started. Derived
 * once per process — "now minus uptime" drifts by a millisecond between two
 * reads, and an id that moved within one process could not tell a rebuilt
 * instance from a reused one.
 */
let processInstanceId: string | null = null;

export function consoleInstanceId(): string {
  if (processInstanceId === null) {
    const startedAt = new Date(Math.round(Date.now() - process.uptime() * 1000)).toISOString();
    processInstanceId = `${process.pid}-${startedAt}`;
  }
  return processInstanceId;
}
