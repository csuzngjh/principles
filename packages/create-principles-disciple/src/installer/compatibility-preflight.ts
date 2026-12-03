import { existsSync, statSync, mkdirSync, symlinkSync } from 'fs';
import * as path from 'path';
import { select } from '@inquirer/prompts';
import { logger } from '../utils/logger.js';
import { type OpenClawGatewayStatus } from '../utils/env.js';
import { t } from '../i18n.js';
import { type InstallOptions } from '../prompts.js';
import { getConfigYamlPath, isWindows } from '../mvp-config.js';
import { isRecord } from './primitives.js';
import type { InstallResult } from './host-orchestration.js';

// --- OpenClaw gateway lock handling (EPERM prevention) ---------------------
// The gateway holds file handles on native .node modules inside the plugin ext
// dir. Renaming that dir for backup fails with EPERM on Windows while the
// gateway is running. These helpers decide + execute stop/start so install()
// never falls through into a known-likely EPERM.

type GatewayAction = 'stop' | 'proceed' | 'abort';

/**
 * Decide how to handle a running gateway.
 * - --stop-gateway flag → 'stop' (auto-stop, no prompt, even in interactive).
 * - non-interactive (quiet/--json/--yes) without the flag → 'abort' (refuse
 *   cleanly; rc-9: do NOT silently proceed into a known failure).
 * - interactive without the flag → warn + 3-way prompt (stop / proceed / abort).
 */
export async function resolveGatewayAction(
  status: OpenClawGatewayStatus,
  opts: { stopGateway: boolean; interactive: boolean; allowProceed?: boolean },
): Promise<GatewayAction> {
  if (opts.stopGateway) return 'stop';
  if (!opts.interactive) return 'abort';
  const allowProceed = opts.allowProceed !== false;
  const portInfo = status.port ? ` (port ${status.port})` : '';
  const pidInfo = status.pid ? `, PID ${status.pid}` : '';
  logger.warn(`${t('gateway_running')}${portInfo}${pidInfo}.`);
  logger.warn(t('gateway_lock_warning'));
  const choice = await select<GatewayAction>({
    message: t('gateway_prompt_title'),
    choices: [
      { value: 'stop', name: t('gateway_choice_stop') },
      ...(allowProceed ? [{ value: 'proceed' as const, name: t('gateway_choice_proceed') }] : []),
      { value: 'abort', name: t('gateway_choice_abort') },
    ],
  });
  // Accepting EPERM risk is not evidence that a legacy consumer is quiescent.
  // Ownership migration removes that choice; treat any unexpected proceed as abort.
  return choice === 'proceed' && !allowProceed ? 'abort' : choice;
}

/**
 * Structured failure result for a gateway pre-flight refusal — either the run
 * aborted (gateway running, not stopped) or --stop-gateway was requested but
 * `openclaw gateway stop` failed. All components stay 'skipped': both refusal
 * paths return before any mutation (cli-5).
 */
export function buildGatewayRefusalResult(
  options: InstallOptions,
  detail: { reason: string; nextAction: string; error?: string },
): InstallResult {
  return {
    success: false,
    workspaceDir: options.workspaceDir,
    configYamlPath: getConfigYamlPath(options.workspaceDir),
    templatesCount: 0,
    components: { plugin: 'skipped', cli: 'skipped', console: 'skipped' },
    verification: { features: 'skipped', storyA: 'skipped' },
    enabledChannels: options.channels,
    nextAction: detail.nextAction,
    reason: detail.reason,
    ...(detail.error !== undefined ? { error: detail.error } : {}),
  };
}

/**
 * Legacy rule contract preflight (2026-08-19).
 *
 * Before replacing the current installation, run the NEW pd-cli's
 * `runtime compatibility-scan` against the target workspace: if any ACTIVE
 * owner-approved RuleCode still references a RuleHost contract symbol this
 * version removed (recentThinking, planStatus, hasPlanFile, ...), upgrading
 * would silently change that rule's behavior. Refusing here keeps the old
 * installation untouched (cli-5) and tells the owner exactly which rules
 * block the upgrade.
 */
/**
 * Compatibility preflight status taxonomy (P1-3, 2026-08-20; `incomplete` 5B).
 *
 * The scanner's status is preserved end-to-end so a refusal names the real
 * cause instead of smearing every failure into "legacy RuleCode":
 *
 *   clean             → allow upgrade
 *   no_state_db       → allow (nothing persisted to be incompatible)
 *   incomplete        → allow + warn (nothing found, but some ACTIVE rows
 *                       could not be read — see summarizeCompatibilityVisibility)
 *   legacy_dependency → refuse → migrate/deactivate the listed rules
 *   scan_failed       → refuse → repair DB / permissions
 *   scan_unavailable  → refuse → repair/re-download the installer
 *
 * Any unrecognized status is treated as a refusal (fail closed).
 */
export type CompatibilityStatus =
  | 'clean'
  | 'incomplete'
  | 'no_state_db'
  | 'legacy_dependency'
  | 'scan_failed'
  | 'scan_unavailable';

/** One validated `skipped` bucket from the scanner payload (rc-1/rc-4). */
export interface CompatibilitySkippedBucket {
  reason: string;
  /** Always > 0 — the scanner only emits buckets it counted. */
  count: number;
  sampleActivationIds: string[];
}

export interface LegacyRulePreflightOutcome {
  ok: boolean;
  status?: CompatibilityStatus;
  /** rc-9: structured reason + remediation whenever ok=false. */
  reason?: string;
  remediation?: string;
  /**
   * 5B: ACTIVE rows the scanner could NOT read, straight from the payload.
   * Present on successful scans; empty = every ACTIVE row was scanned.
   * This is visibility, not a refusal signal (see the install preflight).
   */
  skipped?: CompatibilitySkippedBucket[];
  /**
   * 5B: how many ACTIVE rows the scanner actually inspected. `0` with a
   * non-empty `skipped` means this upgrade verified NO rule at all.
   */
  scannedActivations?: number;
}

/** Injected runner so tests can exercise refusal without a built pd-cli. */
export type LegacyRulePreflightRunner = (
  pdCliEntry: string,
  workspaceDir: string,
) => Promise<LegacyRulePreflightOutcome>;

/** Refusal statuses a scanner payload may legitimately carry (ok=false). */
type PreflightRefusalStatus = Extract<CompatibilityStatus, 'legacy_dependency' | 'scan_failed' | 'scan_unavailable'>;

/** Map a scanner refusal status into the preflight refusal contract (P1-3). */
function refuseForStatus(
  status: PreflightRefusalStatus,
  parsedReason: string | undefined,
  remediation: string | undefined,
): LegacyRulePreflightOutcome {
  switch (status) {
    case 'legacy_dependency':
      return {
        ok: false,
        status: 'legacy_dependency',
        reason: parsedReason ?? `legacy_rule_contract_dependency: ${status}`,
        ...(remediation !== undefined ? { remediation } : {}),
      };
    case 'scan_failed':
      return {
        ok: false,
        status: 'scan_failed',
        reason: parsedReason ?? 'compatibility_scan_failed: workspace state could not be scanned',
        ...(remediation !== undefined
          ? { remediation }
          : { remediation: 'Repair the workspace database or its permissions, then retry the upgrade. The current installation has not been replaced.' }),
      };
    case 'scan_unavailable':
      return {
        ok: false,
        status: 'scan_unavailable',
        reason: parsedReason ?? 'compatibility_scan_unavailable',
        ...(remediation !== undefined
          ? { remediation }
          : { remediation: 'Re-download/rebuild the installer before upgrading. The current installation has not been replaced.' }),
      };
  }
}

/** Fail closed with the strict protocol-violation reason (P2, 2026-08-20). */
function protocolInvalid(detail: string): LegacyRulePreflightOutcome {
  return {
    ok: false,
    status: 'scan_failed',
    reason: `compatibility_scan_protocol_invalid: ${detail}`,
    remediation: 'The compatibility scanner returned an unexpected result. Re-download/rebuild the installer before upgrading. The current installation has not been replaced.',
  };
}

const MAX_SKIP_BUCKETS = 50;

/** Sentinel so "absent scannedActivations" stays distinguishable from 0. */
const INVALID_COUNT = Symbol('invalid-count');

type ParsedCount = number | undefined | typeof INVALID_COUNT;

/** rc-4: validate every bucket field, not just "is an array". */
function parseSkippedBuckets(value: unknown): CompatibilitySkippedBucket[] | null {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_SKIP_BUCKETS) return null;
  const buckets: CompatibilitySkippedBucket[] = [];
  for (const entry of value) {
    if (!isRecord(entry)) return null;
    const {reason} = entry;
    const {count} = entry;
    const samples = entry.sampleActivationIds;
    if (typeof reason !== 'string' || reason.length === 0) return null;
    if (typeof count !== 'number' || !Number.isInteger(count) || count <= 0) return null;
    if (!Array.isArray(samples) || !samples.every((id) => typeof id === 'string')) return null;
    buckets.push({ reason, count, sampleActivationIds: [...samples] });
  }
  return buckets;
}

function parseScannedActivations(value: unknown): ParsedCount {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) return INVALID_COUNT;
  return value;
}

/**
 * Strict (ok, status) protocol parse (P2, 2026-08-20).
 *
 * Boolean `ok` alone is NOT authoritative — the (ok, status) pair is the
 * contract. Only ok=true + (clean|no_state_db|incomplete) is a successful
 * scan. Every other combination fails closed:
 *   - ok=true + refusal status                    → protocol invalid
 *   - ok=true + clean/no_state_db + skipped rows  → protocol invalid (a
 *     consumer may never quietly downgrade `incomplete` to `clean`)
 *   - ok=true + incomplete + empty skipped        → protocol invalid
 *   - ok=false + clean|no_state_db|incomplete/unknown → protocol invalid
 *   - ok=false + legacy_dependency|scan_failed|scan_unavailable → refusal
 *   - non-boolean / missing ok                    → protocol invalid
 * The payload is never trusted to self-describe a pass.
 */
export function parseCompatibilityScanStdout(stdout: unknown): LegacyRulePreflightOutcome {
  if (typeof stdout !== 'string' || stdout.trim().length === 0) {
    return { ok: false, status: 'scan_failed', reason: 'compatibility_scan_unreadable: empty stdout' };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return { ok: false, status: 'scan_failed', reason: 'compatibility_scan_unreadable: stdout is not JSON' };
  }
  if (!isRecord(parsed)) {
    return { ok: false, status: 'scan_failed', reason: 'compatibility_scan_unreadable: stdout is not an object' };
  }
  const status = typeof parsed.status === 'string' ? parsed.status : 'unknown';
  const reason = typeof parsed.reason === 'string' ? parsed.reason : undefined;
  const remediation = typeof parsed.remediation === 'string' ? parsed.remediation : undefined;

  const skipped = parseSkippedBuckets(parsed.skipped);
  if (skipped === null) {
    return protocolInvalid('skipped is not a valid [{reason,count,sampleActivationIds}] array');
  }
  const scannedActivations = parseScannedActivations(parsed.scannedActivations);
  if (scannedActivations === INVALID_COUNT) {
    return protocolInvalid('scannedActivations is not a non-negative integer');
  }
  const skippedTotal = skipped.reduce((sum, bucket) => sum + bucket.count, 0);
  const visibility = {
    skipped,
    ...(scannedActivations !== undefined ? { scannedActivations } : {}),
  };

  if (parsed.ok === true) {
    if (status === 'clean' || status === 'no_state_db') {
      // Hard constraint (5B): `incomplete` must never be degraded to `clean`
      // by a consumer. A payload that admits it skipped rows while claiming
      // clean is self-contradictory, not a pass.
      if (skipped.length > 0) {
        return protocolInvalid(`ok=true with status=${status} but skipped=${skippedTotal}`);
      }
      return { ok: true, status, ...visibility };
    }
    if (status === 'incomplete') {
      if (skipped.length === 0) {
        return protocolInvalid('ok=true with status=incomplete but skipped is empty');
      }
      return { ok: true, status, ...visibility };
    }
    return protocolInvalid(`ok=true with status=${status}`);
  }

  if (parsed.ok === false) {
    if (status === 'legacy_dependency' || status === 'scan_failed' || status === 'scan_unavailable') {
      return refuseForStatus(status, reason, remediation);
    }
    return protocolInvalid(`ok=false with status=${status}`);
  }

  return protocolInvalid(`ok is not a boolean`);
}

export interface CompatibilityVisibility {
  /**
   * none     → every ACTIVE row was scanned;
   * warning  → some rows unreadable, at least one rule was still verified;
   * critical → NO ACTIVE row was verified this run.
   */
  level: 'none' | 'warning' | 'critical';
  lines: string[];
}

/**
 * 5B: turn the scan's `skipped` buckets into operator-facing lines.
 *
 * INTENTIONAL CHOICE — these are warnings, never a refusal. A non-interactive
 * install that hard-failed here would strand the user: the old installation is
 * untouched, but the upgrade is blocked with no in-product repair path (they
 * would have to hand-edit the workspace DB before the installer would run).
 * Escalate to a hard failure only if a real incident is attributed to an
 * upgrade that ran with unverified ACTIVE rules; the escalation condition is
 * then `level === 'critical'` (zero rules verified) and belongs here.
 */
export function summarizeCompatibilityVisibility(
  outcome: Pick<LegacyRulePreflightOutcome, 'skipped' | 'scannedActivations'>,
  workspaceDir: string,
): CompatibilityVisibility {
  const skipped = outcome.skipped ?? [];
  if (skipped.length === 0) return { level: 'none', lines: [] };

  const total = skipped.reduce((sum, bucket) => sum + bucket.count, 0);
  const rows = skipped.map((bucket) => {
    const sample = bucket.sampleActivationIds.length > 0 ? ` (sample: ${bucket.sampleActivationIds.join(', ')})` : '';
    return `${bucket.reason}=${bucket.count}${sample}`;
  });
  const nextCommand = `pd runtime compatibility-scan --workspace "${workspaceDir}" --json`;

  if (outcome.scannedActivations === 0) {
    const border = '!'.repeat(74);
    return {
      level: 'critical',
      lines: [
        border,
        '!! WARNING: THIS UPGRADE DID NOT VERIFY ANY RULE COMPATIBILITY',
        `!! ${total} ACTIVE rule(s) could not be read and 0 ACTIVE rule(s) were scanned,`,
        '!! so no ACTIVE rule was checked for retired-contract dependencies.',
        `!! ${rows.join(' | ')}`,
        '!! The upgrade proceeds; verify now:',
        `!!   ${nextCommand}`,
        border,
      ],
    };
  }

  return {
    level: 'warning',
    lines: [
      `warning: ${total} ACTIVE rule(s) could not be read during the compatibility check — their compatibility is NOT verified.`,
      ...rows.map((row) => `  ${row}`),
      `next: ${nextCommand}`,
    ],
  };
}

/**
 * PRI-693 / PRI-1060: materialize node_modules links for the BUNDLED (not yet
 * deployed) components so the pre-deployment compatibility scan can execute
 * the bundled pd-cli. Mirrors the links syncPdCli creates for the deployed
 * copy — targets are the sibling component directories of the npm package
 * (files whitelist: core/, host-runtime/, codex-adapter/, workbuddy-adapter/,
 * install-layout/, plugin/). Idempotent.
 *
 * Links are materialized at BOTH levels:
 *
 * 1. <root>/pd-cli/node_modules/* — pd-cli's OWN first-hop imports.
 * 2. <root>/node_modules/* — every OTHER bundled component's `file:../`
 *    sibling dependencies. Node resolves a component reached through a
 *    junction by its REAL path, so host-runtime/dist/index.js importing
 *    '@principles/core' never sees pd-cli's node_modules — it only resolves
 *    via the package root's node_modules (PRI-1060: this exact gap crashed
 *    the scan with ERR_MODULE_NOT_FOUND on every registry install). The
 *    third-party dependencies of the bundled graph (@sinclair/typebox,
 *    better-sqlite3, …) are declared as top-level installer dependencies so
 *    the surrounding npx/npm install places them one node_modules above the
 *    package, reachable by the same upward resolution.
 */
export function ensureBundledPdCliResolution(pdCliRoot: string): void {
  const packageRoot = path.resolve(pdCliRoot, '..');
  const componentLinks: { linkName: string; componentDir: string }[] = [
    { linkName: path.join('@principles', 'core'), componentDir: 'core' },
    { linkName: path.join('@principles', 'host-runtime'), componentDir: 'host-runtime' },
    { linkName: path.join('@principles', 'codex-adapter'), componentDir: 'codex-adapter' },
    { linkName: path.join('@principles', 'workbuddy-adapter'), componentDir: 'workbuddy-adapter' },
    { linkName: path.join('@principles', 'install-layout'), componentDir: 'install-layout' },
    { linkName: 'principles-disciple', componentDir: 'plugin' },
  ];
  // Unix relative targets are computed from EACH link's own directory — a
  // wrong level produces a DANGLING link (existsSync() false, second run hits
  // EEXIST). Windows junctions take absolute targets and ignore the depth.
  const linkBases: { nodeModulesDir: string; depth: number }[] = [
    // <root>/pd-cli/node_modules/@principles/<name> → three levels up to
    // <root>; <root>/pd-cli/node_modules/principles-disciple → two levels.
    { nodeModulesDir: path.join(pdCliRoot, 'node_modules'), depth: 3 },
    // <root>/node_modules/@principles/<name> → two levels up; principles-
    // disciple → one level.
    { nodeModulesDir: path.join(packageRoot, 'node_modules'), depth: 2 },
  ];
  for (const base of linkBases) {
    for (const spec of componentLinks) {
      const linkPath = path.join(base.nodeModulesDir, spec.linkName);
      if (existsSync(linkPath)) continue;
      const windowsTarget = path.join(packageRoot, spec.componentDir);
      if (!existsSync(windowsTarget)) continue; // component absent from this package layout — skip
      const depthUp = spec.linkName.includes(path.sep) ? base.depth : base.depth - 1;
      const unixTarget = `${'../'.repeat(depthUp)}${spec.componentDir}`;
      mkdirSync(path.dirname(linkPath), { recursive: true });
      if (isWindows()) {
        symlinkSync(windowsTarget, linkPath, 'junction');
      } else {
        symlinkSync(unixTarget, linkPath, 'dir');
      }
    }
  }
}

async function defaultLegacyRulePreflightRunner(pdCliEntry: string, workspaceDir: string): Promise<LegacyRulePreflightOutcome> {
  // The entry path is boundary-checked before it is used as a subprocess
  // target, and the subprocess is invoked with an argv array (no shell).
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const execFileAsync = promisify(execFile);
  try {
    const result = await execFileAsync(
      process.execPath,
      [pdCliEntry, 'runtime', 'compatibility-scan', '--json', '--workspace', workspaceDir],
      { timeout: 60_000, env: { ...process.env, PD_INVOCATION_SOURCE: 'installer' }, windowsHide: true },
    );
    return parseCompatibilityScanStdout(result.stdout);
  } catch (err) {
    // The scan command exits 1 WITH valid JSON for any refusal (legacy
    // dependency, DB failure, ...). Preserve that structured result instead
    // of smearing scan_failed into legacy_dependency (P1-3).
    const { stdout } = (err as { stdout?: string });
    if (typeof stdout === 'string' && stdout.trim().length > 0) {
      const fromStdout = parseCompatibilityScanStdout(stdout);
      if (!fromStdout.ok) return fromStdout;
    }
    return {
      ok: false,
      status: 'scan_failed',
      reason: `compatibility_scan_failed: ${err instanceof Error ? err.message : String(err)}`,
      remediation: 'Repair the workspace database or its permissions, then retry the upgrade. The current installation has not been replaced.',
    };
  }
}

export async function runLegacyRuleContractPreflight(
  pluginDir: string,
  workspaceDir: string,
  runScan: LegacyRulePreflightRunner = defaultLegacyRulePreflightRunner,
): Promise<LegacyRulePreflightOutcome> {
  const resolvedWorkspace = path.resolve(workspaceDir);
  // Self-contained status decision (P0/P1-2): a workspace with no persisted
  // PD state has nothing a contract change could break, so the scan is
  // skipped cleanly. The function must NOT rely on the caller having
  // pre-checked for state.db — Console/installer callers differ.
  const stateDbPath = path.join(resolvedWorkspace, '.pd', 'state.db');
  if (!existsSync(stateDbPath)) {
    return {
      ok: true,
      status: 'no_state_db',
      reason: 'state.db not found — no persisted activations to scan',
    };
  }

  const pdCliRoot = path.resolve(pluginDir, 'pd-cli');
  const pdCliEntry = path.resolve(pdCliRoot, 'dist', 'index.js');
  if (pdCliEntry !== pdCliRoot && !pdCliEntry.startsWith(pdCliRoot + path.sep)) {
    return {
      ok: false,
      status: 'scan_unavailable',
      reason: `compatibility_scan_unavailable: pd-cli entry escapes package dir (${pdCliEntry})`,
      remediation: 'Re-download/rebuild the installer before upgrading. The current installation has not been replaced.',
    };
  }
  if (!existsSync(pdCliEntry) || !statSync(pdCliEntry).isFile()) {
    // A stateful workspace is about to be upgraded and we cannot prove its
    // active RuleCode is compatible with the new runtime. This is NOT a
    // "fresh layout, skip it" case — fresh workspaces were handled above by
    // the no_state_db early return. Fail closed (P0/P1-2).
    return {
      ok: false,
      status: 'scan_unavailable',
      reason: 'compatibility_scan_unavailable',
      remediation:
        'The bundled compatibility scanner is missing. The package may be incomplete or corrupted. ' +
        'Re-download/rebuild the installer before upgrading. The current installation has not been replaced.',
    };
  }
  // PRI-693: the bundled pd-cli dist statically imports @principles/core,
  // @principles/host-runtime and principles-disciple, but the npm package
  // ships those as SIBLING directories (core/, host-runtime/, plugin/) — not
  // as node_modules entries — and the scan runs BEFORE deployment, so the
  // runtime symlinks created by syncPdCli do not exist yet. Node resolves
  // ESM imports only through node_modules, hence ERR_MODULE_NOT_FOUND for
  // every workspace with persisted state (fresh workspaces skip the scan).
  // Materialize the same links syncPdCli creates at deploy time.
  ensureBundledPdCliResolution(pdCliRoot);
  try {
    return await runScan(pdCliEntry, resolvedWorkspace);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (message.includes('ERR_MODULE_NOT_FOUND')) {
      // PRI-693: distinguish the packaging defect from a workspace problem —
      // telling the user to "repair the workspace database" sent them on a
      // hopeless path (the database is fine; the bundled dependency graph is
      // what cannot resolve).
      return {
        ok: false,
        status: 'scan_failed',
        reason: `compatibility_scan_dependency_missing: ${message}`,
        remediation:
          'The bundled pd-cli could not resolve its own dependencies (packaging defect). ' +
          'Do NOT modify the workspace database. Re-download/rebuild the installer, or report this version.',
      };
    }
    return {
      ok: false,
      status: 'scan_failed',
      reason: `compatibility_scan_failed: ${message}`,
      remediation: 'Repair the workspace database or its permissions, then retry the upgrade. The current installation has not been replaced.',
    };
  }
}

/**
 * Structured refusal for the legacy-contract preflight: nothing has been
 * mutated yet (the old installation is untouched) and the message names the
 * affected rules via the scan's remediation text.
 */
export function buildCompatibilityRefusalResult(
  options: InstallOptions,
  outcome: LegacyRulePreflightOutcome,
): InstallResult {
  const nextAction = outcome.remediation ?? 'Migrate or deactivate the listed rules, then re-run the installer.';
  return {
    success: false,
    workspaceDir: options.workspaceDir,
    configYamlPath: getConfigYamlPath(options.workspaceDir),
    templatesCount: 0,
    components: { plugin: 'skipped', cli: 'skipped', console: 'skipped' },
    verification: { features: 'skipped', storyA: 'skipped' },
    enabledChannels: options.channels,
    nextAction,
    reason: outcome.reason ?? 'legacy_rule_contract_dependency',
    ...(outcome.remediation !== undefined ? { error: outcome.remediation } : {}),
  };
}
