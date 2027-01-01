/**
 * pd health --host codex command implementation — Codex Governance Closure
 * Slice D (PRI-625; SPEC rev 2 §15 health surface).
 *
 * Reports the §15 Owner-experience surface for one workspace:
 * - adapter/runtime versions + the G1 ingestion minimum Codex version;
 * - workspace init (config resolution), hook trust;
 * - BOTH flag states (host.codex, codex_conversation_ingestion);
 * - consent state (decision metadata only — no captured text, ever);
 * - worker mode (no Companion ⇒ `manual_action_required`, never auto-closure);
 * - per-rollout checkpoints with completeness (incomplete tail / degradation)
 *   and bounded byte lag against the live transcript file (stat only);
 * - operational/promoted/quarantined counts + next expiry + last observation;
 * - admission counts incl. admitted-pain-without-task + promotion tails;
 * - Diagnostician task counts (pending/leased/retry_wait/needs_human_review);
 * - §15 `ready` semantics — "unknown is not reported as healthy".
 *
 * Read-only throughout: this command never mutates workspace state and never
 * opens a transcript (file SIZE stat only, never content).
 *
 * CLI gate compliance:
 * - cli-1: --json outputs exactly one parseable JSON object on stdout.
 * - cli-2: exit paths stop execution.
 * - cli-5: failure paths do not mutate state (read-only throughout).
 * - cli-6: every degraded/unknown section carries reason + nextAction.
 */
import { execFileSync } from 'node:child_process';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { createRequire } from 'module';
import { resolveWorkspaceDir } from '../resolve-workspace.js';
import {
  loadPdConfigForPlugin,
  resolveNearestPdWorkspace,
  readCodexIngestionConsent,
  deriveCodexIngestionConsentState,
  listGovernanceCheckpoints,
  readGovernanceObservationStats,
  readGovernanceAdmissionCounts,
  CODEX_INGESTION_DISCLOSURE_VERSION,
  readDegradedEnforcement,
} from '@principles/host-runtime';
import type { DegradedEnforcementReading } from '@principles/host-runtime';
import { assessCodexInstall, CODEX_INSTALL_NEXT_ACTIONS } from './health-codex-install.js';
import { readInstalledCodexPluginContentHash } from './codex-plugin-content-hash.js';
import { assessMcpHealth, formatMcpHealthLines } from './health-mcp.js';
import type { McpHealthSection } from './health-mcp.js';
import type * as CodexAdapterModule from '@principles/codex-adapter';
import { getInstallLayoutPaths, parseInstallManifest, resolvePdHome } from '@principles/install-layout';
import { SqliteConnection, SqliteTaskStore, computeFeatureFlagsFromConfig, isFeatureEnabled } from '@principles/core/runtime';

const require = createRequire(import.meta.url);

interface CodexHealthOptions {
  workspace?: string;
  json?: boolean;
}

type Degradable<T> = T | { reason: string; nextAction: string };

interface CodexHealthReport {
  generatedAt: string;
  host: 'codex';
  workspace: string;
  adapterVersion: string;
  runtimeVersion: string;
  codexIngestionMinVersion: string;
  /** G1-verified Codex version (the frozen contract fixtures come from this CLI). */
  codexIngestionVerifiedVersion: string;
  featureFlag: {
    name: 'host.codex';
    enabled: boolean;
    source: 'user_config' | 'defaults' | 'malformed';
    reason?: string;
    nextAction?: string;
  };
  consent: Degradable<{
    state: 'granted' | 'revoked' | 'pending' | 'failed' | 'not_present' | 'flag_on_without_grant';
    decidedAt?: string;
    decidedVia?: string;
    disclosureVersion?: string;
    disclosureStale: boolean;
  }>;
  workspaceInit: Degradable<{ initialized: boolean }>;
  hooksTrust: {
    detectable: boolean;
    trusted?: boolean;
    reviewRecorded?: boolean;
    reason?: string;
    nextAction?: string;
  };
  worker: {
    mode: 'ready' | 'manual_action_required' | 'paused' | 'degraded';
    registeredInInstallManifest: boolean;
    reason?: string;
    nextAction?: string;
  };
  /**
   * PRI-1210: durable degraded-enforcement marker for this workspace, read
   * from `~/.pd/enforcement-health/`. Three states: `healthy` (no marker),
   * `degraded` (the RuleHost gate fail-opened; recorded reason + timing), and
   * `unknown` (marker unreadable/malformed). `unknown` is a ready blocker —
   * "could not read" is never reported as healthy.
   */
  enforcement: DegradedEnforcementReading;
  rollouts: Degradable<{
    checkpoints: {
      rolloutIdentity: string;
      byteOffset: number;
      lastOrdinal: number;
      incompleteTail: boolean;
      lastDegradationReason: string | null;
      updatedAt: string;
      /** bytes past the checkpoint in the live transcript file; null = undetectable */
      lagBytes: number | null;
    }[];
    lagUndetectable: boolean;
  }>;
  observations: Degradable<{
    operational: number;
    promoted: number;
    quarantined: number;
    terminalOther: number;
    nextExpiryAt: string | null;
    lastObservationAt: string | null;
  }>;
  admissions: Degradable<{
    admitted: number;
    admittedWithoutTask: number;
    pendingTails: number;
    staleTails: number;
    completedTails: number;
    lastAdmissionAt: string | null;
    /** Live corrections waiting for their behaviour evidence (recoverable, bounded). */
    awaitingEvidence: number;
    awaitingEvidenceOldestAt: string | null;
    awaitingEvidenceNextCheckAt: string | null;
    /** The host each wait belongs to — this section is workspace-wide, not Codex-only. */
    awaitingEvidenceByHost: Readonly<Record<'openclaw' | 'codex' | 'workbuddy', number>>;
    /** Waits whose deadline passed in the last 7 days: evidence never arrived, no Pain was recorded. */
    evidenceWaitExpiredLast7d: number;
    evidenceWaitExpiredLast7dByHost: Readonly<Record<'openclaw' | 'codex' | 'workbuddy', number>>;
  }>;
  diagnosticianTasks: Degradable<{
    pending: number;
    leased: number;
    retryWait: number;
    needsHumanReview: number;
  }>;
  /**
   * PRI-953: the runtime actually installed for hooks (PLUGIN_DATA) vs the
   * marketplace-cache pin, plus the Codex CLI version observed in the newest
   * real rollout. `adapterVersion`/`runtimeVersion` above are the pd-cli
   * process's own npm dependencies — they are NOT what hooks execute, and a
   * stale PLUGIN_DATA or an unverified CLI must never be silent (F1/F2).
   */
  install: Degradable<{
    installMode: 'INSTALLED_AND_MATCHED' | 'STALE_INSTALL' | 'MISSING_RUNTIME' | 'PIN_UNAVAILABLE' | 'VERSION_UNREADABLE';
    pluginDataAdapterVersion: string | null;
    marketplacePinAdapterVersion: string | null;
    staleInstall: boolean;
    canonicalAdapterVersion: string | null;
    /** Best-effort CURRENT installed Codex CLI (`codex --version` probe); null = unverifiable (A4). */
    currentCliVersion: string | null;
    lastRolloutCliVersion: string | null;
    cliStatus: 'supported' | 'unsupported_below' | 'unverified_above' | 'unknown';
    cliStatusSource: 'current_cli' | 'last_rollout' | 'none';
  }>;
  /** PRI-1071 Gate 4: shared MCP lifecycle diagnostics (read-only). */
  mcp: McpHealthSection;
  /** §15: ready is true only under the full §15 conjunction; unknown ⇒ not ready. */
  ready: boolean;
  readyBlockers: string[];
  warnings: string[];
}

/** `openclaw=0 codex=0 workbuddy=1` — the host split of a workspace-wide count. */
function byHost(counts: Readonly<Record<'openclaw' | 'codex' | 'workbuddy', number>>): string {
  return `openclaw=${String(counts.openclaw)} codex=${String(counts.codex)} workbuddy=${String(counts.workbuddy)}`;
}

function readPackageVersion(packageName: string): string {
  try {
    const pkgJsonPath = require.resolve(`${packageName}/package.json`);
    const pkg = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8')) as { version?: unknown };
    if (typeof pkg.version === 'string') return pkg.version;
    return 'unknown';
  } catch {
    return 'unknown';
  }
}

function detectCodexConfigDir(codexHome: string): string | undefined {
  if (fs.existsSync(codexHome)) return codexHome;
  return undefined;
}

function probeCodexVersion(): string | null {
  try {
    const output = execFileSync('codex', ['--version'], {
      encoding: 'utf8', timeout: 2000, maxBuffer: 4096, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true,
      ...(process.platform === 'win32' ? { shell: true } : {}),
    });
    return /^codex-cli (\d+\.\d+\.\d+(?:-[\w.-]+)?)$/.exec(output.trim())?.[1] ?? null;
  } catch {
    return null;
  }
}

function detectHooksTrust(codexConfigDir: string | undefined, cliVersion: string | null): CodexHealthReport['hooksTrust'] {
  if (!codexConfigDir) {
    return {
      detectable: false,
      reason: 'codex_config_dir_not_found',
      nextAction: 'Install Codex CLI (>= 0.147) and run `codex` once to create ~/.codex/, then re-run `pd health --host codex` to verify hook trust state.',
    };
  }
  const configTomlPath = path.join(codexConfigDir, 'config.toml');
  if (!fs.existsSync(configTomlPath)) {
    return {
      detectable: false,
      reason: 'config_toml_not_found',
      nextAction: `Open Codex and run /hooks to trust PD hooks, then re-run \`pd health --host codex\`. Expected config at ${configTomlPath}.`,
    };
  }
  try {
    const raw = fs.readFileSync(configTomlPath, 'utf8');
    // Only Codex can compare the stored hashes to the effective commands.
    // Recognize its serialized plugin sections, never unrelated user hooks.
    const required = ['session_start', 'user_prompt_submit', 'pre_tool_use', 'post_tool_use', 'stop'];
    const pending = new Set(required);
    const contentHashes = new Map<string, string>();
    let section = '';
    let disabled = false;
    for (const rawLine of raw.split('\n')) {
      const line = rawLine.trim();
      if (line.startsWith('[')) section = line;
      if (/^\[features\]\s*(?:#.*)?$/.test(section) && /^(?:codex_)?hooks\s*=\s*false\s*(?:#.*)?$/.test(line)) disabled = true;
      const match = /^\[hooks\.state\.(["'])principles-disciple@principles:hooks\/hooks\.json:([a-z_]+):0:0\1\]$/.exec(section);
      if (!match?.[2]) continue;
      if (/^enabled\s*=\s*false\s*(?:#.*)?$/.test(line)) disabled = true;
      if (/^trusted_hash\s*=\s*"sha256:[a-f0-9]{64}"$/.test(line)) pending.delete(match[2]);
      const content = /^trusted_content_hash\s*=\s*"(sha256:[a-f0-9]{64})"$/.exec(line);
      if (content?.[1]) contentHashes.set(match[2], content[1]);
    }
    if (disabled) return {
      detectable: true, trusted: false, reason: 'hooks_disabled',
      nextAction: 'Enable PD hooks in Codex and check /hooks.',
    };
    if (pending.size > 0) return {
      detectable: false,
      reviewRecorded: false,
      reason: 'hooks_review_incomplete',
      nextAction: 'Open Codex, run /hooks, and trust the Principles Disciple hooks.',
    };
    // Older Codex records only command review. A historical rollout
    // cannot establish which binary will run these hooks today.
    const minor = /^0\.(\d+)\.\d+/.exec(cliVersion ?? '')?.[1];
    if (minor && Number(minor) < 164) return {
      detectable: false,
      reviewRecorded: true,
      reason: 'hooks_review_recorded_verification_required',
    };
    if (required.some(event => !contentHashes.has(event))) return {
      detectable: true, trusted: false, reviewRecorded: false,
      reason: 'hooks_content_hash_missing',
      nextAction: cliVersion === null
        ? 'Make codex --version available and re-run pd health --host codex.'
        : 'Open Codex, run /hooks, and trust the Principles Disciple hooks.',
    };
    const current = readInstalledCodexPluginContentHash(codexConfigDir);
    if (!current.ok) return {
      detectable: false,
      reviewRecorded: false,
      reason: `hooks_content_unreadable: ${current.reason}`,
      nextAction: 'Reinstall the Principles Disciple plugin, then open Codex and run /hooks to trust it again.',
    };
    const mismatched = [...contentHashes.values()].some((hash) => hash !== current.hash);
    if (mismatched) return {
      detectable: true,
      trusted: false,
      reviewRecorded: false,
      reason: 'hooks_content_changed',
      nextAction: 'The plugin contents no longer match the trusted hash. Open Codex, run /hooks, and trust the Principles Disciple hooks again.',
    };
    return {
      detectable: true,
      trusted: true,
      reviewRecorded: true,
      reason: 'hooks_content_hash_matched',
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      detectable: false,
      reason: `config_toml_read_failed: ${message.slice(0, 200)}`,
      nextAction: `Check read permissions on ${configTomlPath} and re-run \`pd health --host codex\`.`,
    };
  }
}

function readInstallManifestRegistration(workspace: string): { registered: boolean; error?: string } {
  try {
    const paths = getInstallLayoutPaths(os.homedir());
    const raw: unknown = JSON.parse(fs.readFileSync(paths.manifest, 'utf8'));
    const parsed = parseInstallManifest(raw);
    if (parsed.manifest !== undefined) {
      const registered = parsed.manifest.workspaces?.some((entry) => path.resolve(entry) === path.resolve(workspace)) ?? false;
      return { registered };
    }
    return { registered: false, error: parsed.error ?? 'install_manifest_invalid' };
  } catch {
    return { registered: false, error: 'install_manifest_unreadable' };
  }
}

/**
 * §15 Diagnostician counts, read from the Runtime task store
 * (taskKind 'diagnostician'). Read-only; degradation is structured.
 */
async function readDiagnosticianCounts(workspace: string): Promise<CodexHealthReport['diagnosticianTasks']> {
  try {
    const connection = new SqliteConnection({ workspaceDir: workspace, readonly: true, bootstrapIfMissing: false });
    const taskStore = new SqliteTaskStore(connection);
    const count = async (status: 'pending' | 'leased' | 'retry_wait' | 'needs_human_review'): Promise<number> => {
      // Bounded reporting: 1000 far exceeds any realistic per-workspace
      // Diagnostician backlog; a saturated bucket still blocks readiness via
      // needs_human_review/pending semantics rather than hiding.
      const tasks = await taskStore.listTasks({ status, taskKind: 'diagnostician', limit: 1000 });
      return tasks.length;
    };
    const [pending, leased, retryWait, needsHumanReview] = await Promise.all([
      count('pending'), count('leased'), count('retry_wait'), count('needs_human_review'),
    ]);
    return { pending, leased, retryWait, needsHumanReview };
  } catch (error) {
    const message = error instanceof Error ? error.message.slice(0, 160) : String(error);
    return {
      reason: `diagnostician_counts_unavailable: ${message}`,
      nextAction: 'Run `pd runtime init --confirm` if state.db is missing, or inspect the Runtime V2 task store.',
    };
  }
}

export async function handleHealthCodex(opts: CodexHealthOptions = {}): Promise<void> {
  // PRI-1061: @principles/codex-adapter is a host-scoped payload — a
  // workbuddy-host install ships no codex adapter at all — so it is loaded
  // lazily here instead of as a static import. A static import would sit on
  // the CLI's startup module graph (index.ts → health.ts → this file) and
  // brick `pd --help` on every non-codex machine.
  let codexAdapter: typeof CodexAdapterModule;
  try {
    codexAdapter = await import('@principles/codex-adapter');
  } catch {
    // rc-9/cli-6: degraded result carries a structured reason + nextAction
    // instead of a raw ERR_MODULE_NOT_FOUND stack trace.
    const message = 'The Codex host adapter is not installed in this PD runtime; Codex host health is unavailable.';
    const nextAction = 'Re-run the PD installer with the codex host selected to install it.';
    if (opts.json) {
      console.log(JSON.stringify({ status: 'failed', reason: 'codex_adapter_unavailable', message, nextAction }, null, 2));
    } else {
      console.error(`Error: ${message}`);
      console.error('Reason: codex_adapter_unavailable');
      console.error(`Next action: ${nextAction}`);
    }
    // cli-2: an exit path must STOP execution. `process.exit(1)` alone is not
    // a return — when it is stubbed (in-process callers, tests) execution
    // would fall through into a destructuring of `undefined`.
    process.exit(1);
    return;
  }
  const {
    computeCodexWorkerStatusMode,
    locateCodexTranscriptByRolloutIdentity,
    CODEX_INGESTION_MIN_VERSION,
    CODEX_INGESTION_VERIFIED_VERSION,
    classifyCodexVersion,
  } = codexAdapter;
  const generatedAt = new Date().toISOString();
  const homePaths = resolvePdHome();
  if (!homePaths.ok) {
    const message = `PD home resolution refused (${homePaths.reason}): ${homePaths.message}`;
    if (opts.json) {
      console.log(JSON.stringify({
        generatedAt,
        status: 'failed',
        host: 'codex',
        reason: homePaths.reason,
        message,
        nextAction: homePaths.nextAction,
      }, null, 2));
    } else {
      console.error(`Error: ${message}`);
      console.error(`Next action: ${homePaths.nextAction}`);
    }
    process.exitCode = 1;
    return;
  }
  const workspaceDir = opts.workspace ? path.resolve(opts.workspace) : resolveWorkspaceDir();

  const warnings: string[] = [];
  const readyBlockers: string[] = [];
  const noteReadyBlocker = (label: string, reason?: string): void => {
    readyBlockers.push(reason !== undefined ? `${label}: ${reason}` : label);
  };

  // ── Workspace config → flags + workspace init ──────────────────────────────
  const resolution = resolveNearestPdWorkspace(workspaceDir);
  let resolvedWorkspace = workspaceDir;
  let featureFlagSource: 'user_config' | 'defaults' | 'malformed';
  let hostCodexEnabled = false;
  let workspaceInit: CodexHealthReport['workspaceInit'] = { initialized: false, reason: 'workspace_not_resolved', nextAction: 'Run `pd runtime init --confirm` in the workspace.' };
  // ONE config load feeds both flag states + workspace init.
  const configLoad = loadPdConfigForPlugin(resolution.ok ? resolution.workspaceDir : workspaceDir);

  if (!resolution.ok) {
    featureFlagSource = 'defaults';
    warnings.push(`workspace_not_resolved: ${resolution.reason} — ${resolution.nextAction}`);
    noteReadyBlocker('workspace', resolution.reason);
  } else {
    resolvedWorkspace = resolution.workspaceDir;
    featureFlagSource = configLoad.source;
    const flags = computeFeatureFlagsFromConfig(configLoad.effective);
    hostCodexEnabled = isFeatureEnabled(flags, 'host.codex');
    if (!configLoad.ok) {
      workspaceInit = {
        initialized: false,
        reason: `config_malformed: ${configLoad.errors[0]?.reason ?? 'unknown'}`,
        nextAction: configLoad.errors[0]?.nextAction ?? 'Repair .pd/config.yaml.',
      };
      for (const error of configLoad.errors) warnings.push(`config_error: ${error.reason} — ${error.nextAction}`);
      noteReadyBlocker('workspace', 'config_malformed');
    } else {
      workspaceInit = { initialized: true };
    }
  }
  const ingestionEnabled = configLoad.ok && hostCodexEnabled;

  // ── Consent state (decision metadata only — never captured text) ──────────
  let consent: CodexHealthReport['consent'];
  {
    const read = readCodexIngestionConsent(resolvedWorkspace);
    if (!read.ok) {
      consent = { reason: read.reason, nextAction: read.nextAction };
      noteReadyBlocker('consent', read.reason);
    } else {
      const state = deriveCodexIngestionConsentState(read.record, ingestionEnabled);
      const disclosureStale = read.record !== null && read.record.disclosureVersion !== CODEX_INGESTION_DISCLOSURE_VERSION;
      consent = {
        state,
        disclosureStale,
        ...(read.record !== null
          ? { decidedAt: read.record.decidedAt, decidedVia: read.record.decidedVia, disclosureVersion: read.record.disclosureVersion }
          : {}),
        ...(state === 'flag_on_without_grant'
          ? {
              reason: 'flag_enabled_without_consent_record',
              nextAction: 'Codex conversation ingestion is active without a consent record. Run `pd codex setup` to present the disclosure and record (or reverse) the decision.',
            }
          : {}),
        ...(disclosureStale
          ? { reason: 'consent_recorded_for_older_disclosure', nextAction: 'Run `pd codex setup` to review the current disclosure and re-record the decision.' }
          : {}),
      };
      if (ingestionEnabled && state !== 'granted') noteReadyBlocker('consent', state);
    }
  }

  // ── Worker mode ────────────────────────────────────────────────────────────
  const manifest = readInstallManifestRegistration(resolvedWorkspace);
  const workerEvaluation = computeCodexWorkerStatusMode({ workspaceDir: resolvedWorkspace, registeredInInstallManifest: manifest.registered });
  const worker: CodexHealthReport['worker'] = {
    mode: workerEvaluation.mode,
    registeredInInstallManifest: manifest.registered,
    ...(workerEvaluation.reason !== undefined ? { reason: workerEvaluation.reason } : {}),
    ...(workerEvaluation.nextAction !== undefined ? { nextAction: workerEvaluation.nextAction } : {}),
  };
  if (workerEvaluation.mode === 'degraded') noteReadyBlocker('worker', workerEvaluation.reason);
  if (workerEvaluation.mode === 'manual_action_required') noteReadyBlocker('worker', 'manual_action_required');
  if (manifest.error !== undefined) warnings.push(`install_manifest: ${manifest.error}`);

  // ── Rule enforcement (durable degraded marker, PRI-1210) ───────────────────
  // Read the workspace's own marker. A recorded fail-open means rule
  // enforcement was bypassed for this workspace; an unreadable marker means we
  // do not know. Both block §15 `ready` — unknown is never healthy.
  const enforcement = readDegradedEnforcement(resolvedWorkspace);
  if (enforcement.state !== 'healthy') {
    noteReadyBlocker('enforcement', enforcement.state === 'unknown'
      ? `unknown (${enforcement.unreadableReason ?? 'marker unreadable'})`
      : enforcement.reason);
  }

  // ── Hook trust ─────────────────────────────────────────────────────────────
  const codexConfigDir = detectCodexConfigDir(homePaths.codexHome);
  const install = assessCodexInstall(process.env, os.homedir(), { probeCli: probeCodexVersion, classifyVersion: classifyCodexVersion });
  const hooksTrust = detectHooksTrust(codexConfigDir, install.ok ? install.currentCliVersion : null);
  if (hooksTrust.reason) warnings.push(`hooks_trust: ${hooksTrust.reason}`);
  if (!hooksTrust.reviewRecorded) noteReadyBlocker('hooks_trust', hooksTrust.reason ?? 'untrusted');

  // ── Per-rollout checkpoints + bounded lag (stat only, never content) ───────
  let rollouts: CodexHealthReport['rollouts'];
  {
    const listed = listGovernanceCheckpoints({ workspaceDir: resolvedWorkspace, hostKind: 'codex' });
    if (listed.ok) {
      const { codexHome } = homePaths;
      let lagUndetectable = false;
      const checkpoints = listed.checkpoints.map((checkpoint) => {
        let lagBytes: number | null = null;
        const lookup = locateCodexTranscriptByRolloutIdentity(codexHome, checkpoint.rolloutIdentity);
        if (lookup.ok) {
          try {
            lagBytes = Math.max(0, fs.statSync(lookup.transcriptPath).size - checkpoint.byteOffset);
          } catch {
            lagUndetectable = true;
          }
        } else if (lookup.reason === 'catch_up_transcript_archived') {
          // PRI-1377: Codex closed this rollout; nothing can follow its checkpoint.
          lagBytes = 0;
        } else {
          lagUndetectable = true;
        }
        return {
          rolloutIdentity: checkpoint.rolloutIdentity,
          byteOffset: checkpoint.byteOffset,
          lastOrdinal: checkpoint.lastOrdinal,
          incompleteTail: checkpoint.incompleteTail,
          lastDegradationReason: checkpoint.lastDegradationReason,
          updatedAt: checkpoint.updatedAt,
          lagBytes,
        };
      });
      rollouts = { checkpoints, lagUndetectable };
      for (const checkpoint of checkpoints) {
        if (checkpoint.incompleteTail) noteReadyBlocker('rollout', `${checkpoint.rolloutIdentity} incomplete_tail`);
        else if (checkpoint.lagBytes !== null && checkpoint.lagBytes > 0) noteReadyBlocker('rollout', `${checkpoint.rolloutIdentity} lag=${checkpoint.lagBytes}B`);
      }
      if (checkpoints.length > 0 && lagUndetectable) {
        warnings.push('rollout_lag_undetectable: the transcript file for at least one checkpoint could not be located (deleted rollout or non-default CODEX_HOME).');
      }
    } else {
      rollouts = { reason: listed.reason, nextAction: listed.nextAction };
      noteReadyBlocker('rollouts', listed.reason);
    }
  }

  // ── Observation / admission / diagnostician counts ─────────────────────────
  let observations: CodexHealthReport['observations'];
  {
    const stats = readGovernanceObservationStats({ workspaceDir: resolvedWorkspace });
    observations = stats.ok ? stats.stats : { reason: stats.reason, nextAction: stats.nextAction };
    if (!stats.ok) noteReadyBlocker('observations', stats.reason);
  }
  let admissions: CodexHealthReport['admissions'];
  {
    const counts = readGovernanceAdmissionCounts({ workspaceDir: resolvedWorkspace });
    admissions = counts.ok ? counts.counts : { reason: counts.reason, nextAction: counts.nextAction };
    if (!counts.ok) noteReadyBlocker('admissions', counts.reason);
    else if (counts.counts.admittedWithoutTask > 0) {
      noteReadyBlocker('admissions', `${counts.counts.admittedWithoutTask} admitted pain(s) without a Diagnostician task; run pd codex reconcile`);
    }
  }
  const diagnosticianTasks = await readDiagnosticianCounts(resolvedWorkspace);
  if ('pending' in diagnosticianTasks) {
    if (diagnosticianTasks.needsHumanReview > 0) noteReadyBlocker('diagnostician', `${diagnosticianTasks.needsHumanReview} task(s) need human review`);
  } else {
    noteReadyBlocker('diagnostician', diagnosticianTasks.reason);
  }

  // ── PRI-953 (R1 A2): installed runtime vs marketplace pin + CLI signals ────
  // `adapterVersion` above is pd-cli's own dependency; hooks execute whatever
  // $pd-control setup installed into PLUGIN_DATA. While conversation ingestion is
  // enabled, ANY install state that cannot be verified as INSTALLED_AND_MATCHED
  // is a §15 ready blocker with a nextAction — fail-open fake health is the
  // F2 defect class. With ingestion disabled these stay warnings: hook
  // enforcement permission semantics are independent of ingestion.
  if (install.ok) {
    const installReason =
      install.installMode === 'STALE_INSTALL'
      ? `stale_install: hooks run adapter ${install.pluginDataAdapterVersion ?? 'unknown'} but the plugin pin is ${install.marketplacePinAdapterVersion ?? 'unknown'}`
      : install.installMode === 'MISSING_RUNTIME'
      ? 'missing_runtime: no PLUGIN_DATA runtime is installed, so hooks cannot execute'
      : install.installMode === 'PIN_UNAVAILABLE'
      ? 'pin_unavailable: the marketplace cache/pin is missing or unreadable, so the effective runtime cannot be verified'
      : install.installMode === 'VERSION_UNREADABLE'
      ? 'version_unreadable: the installed runtime and/or pin exists but its version string is unreadable'
      : null;
    if (installReason !== null) {
      const nextAction =
        install.installMode === 'STALE_INSTALL' ? CODEX_INSTALL_NEXT_ACTIONS.staleInstall
        : install.installMode === 'MISSING_RUNTIME' ? CODEX_INSTALL_NEXT_ACTIONS.missingRuntime
        : install.installMode === 'PIN_UNAVAILABLE' ? CODEX_INSTALL_NEXT_ACTIONS.pinUnavailable
        : CODEX_INSTALL_NEXT_ACTIONS.versionUnreadable;
      if (ingestionEnabled) {
        noteReadyBlocker('codexRuntime', installReason);
        warnings.push(`codexRuntime nextAction: ${nextAction}`);
      } else {
        warnings.push(`codexRuntime ${installReason}. ${nextAction}`);
      }
    }
    if (ingestionEnabled && install.cliStatus !== 'supported') {
      const versionLabel = install.currentCliVersion !== null
        ? `${install.currentCliVersion} (current)`
        : install.lastRolloutCliVersion !== null
        ? `${install.lastRolloutCliVersion} (from newest historical rollout; current CLI unverified)`
        : 'unknown';
      noteReadyBlocker('codexCliVersion', `${install.cliStatus}: ${versionLabel}`);
      warnings.push(`codexCliVersion nextAction: ${CODEX_INSTALL_NEXT_ACTIONS.unverifiedCli}`);
    }
  } else {
    const message = `codexRuntime: ${install.reason} — ${install.nextAction}`;
    if (ingestionEnabled) {
      noteReadyBlocker('codexRuntime', install.reason);
      warnings.push(message);
    } else {
      warnings.push(message);
    }
  }

  // ── §15 ready conjunction ──────────────────────────────────────────────────
  // PRI-1071 Gate 4: the shared MCP recall surface is reported separately.
  // It is NOT part of the §15 ingestion/closure conjunction — a missing MCP
  // binding must be visible and actionable, but it must not reclassify the
  // (independent) Codex ingestion readiness contract.
  const mcp = assessMcpHealth({ host: 'codex', homePaths });
  if (mcp.status !== 'HEALTHY') {
    warnings.push(`mcp: ${mcp.status} — ${mcp.reason ?? 'unverified'}. ${mcp.nextAction ?? ''}`.trim());
  }
  if (!hostCodexEnabled) noteReadyBlocker('host.codex', 'disabled');
  if (workerEvaluation.mode === 'paused') noteReadyBlocker('worker', workerEvaluation.reason);
  const adapterVersion = readPackageVersion('@principles/codex-adapter');
  const runtimeVersion = readPackageVersion('@principles/host-runtime');
  if (adapterVersion === 'unknown') noteReadyBlocker('adapter', 'version_unknown');
  const ready = readyBlockers.length === 0;

  const report: CodexHealthReport = {
    generatedAt,
    host: 'codex',
    workspace: resolvedWorkspace,
    adapterVersion,
    runtimeVersion,
    codexIngestionMinVersion: CODEX_INGESTION_MIN_VERSION,
    codexIngestionVerifiedVersion: CODEX_INGESTION_VERIFIED_VERSION,
    featureFlag: {
      name: 'host.codex',
      enabled: hostCodexEnabled,
      source: featureFlagSource,
      ...(hostCodexEnabled
        ? {}
        : {
            reason: 'host_codex_disabled',
            nextAction: `Enable the Codex host adapter by setting features.host.codex.enabled=true in ${resolvedWorkspace}/.pd/config.yaml, then re-run \`pd health --host codex\`.`,
          }),
    },
    consent,
    workspaceInit,
    hooksTrust,
    worker,
    enforcement,
    rollouts,
    observations,
    admissions,
    diagnosticianTasks,
    install: install.ok
      ? {
          installMode: install.installMode,
          pluginDataAdapterVersion: install.pluginDataAdapterVersion,
          marketplacePinAdapterVersion: install.marketplacePinAdapterVersion,
          staleInstall: install.staleInstall,
          canonicalAdapterVersion: install.canonicalAdapterVersion,
          currentCliVersion: install.currentCliVersion,
          lastRolloutCliVersion: install.lastRolloutCliVersion,
          cliStatus: install.cliStatus,
          cliStatusSource: install.cliStatusSource,
        }
      : { reason: install.reason, nextAction: install.nextAction },
    mcp,
    ready,
    readyBlockers: readyBlockers.slice(0, 12),
    warnings,
  };

  if (opts.json) {
    // cli-1: exactly one parseable JSON object on stdout.
    console.log(JSON.stringify(report, null, 2));
    // cli-2: exit paths stop execution. Not-ready is the actionable signal.
    if (!ready) process.exitCode = 1;
    return;
  }

  // Text output — still includes explicit nextAction per cli-6.
  const line = (label: string, value: string): void => console.log(`${label}: ${value}`);
  line('generatedAt', report.generatedAt);
  line('host', report.host);
  line('workspace', report.workspace);
  line('adapterVersion', report.adapterVersion);
  line('runtimeVersion', report.runtimeVersion);
  if ('staleInstall' in report.install) {
    line('install.installMode', report.install.installMode);
    line('install.pluginDataAdapterVersion', String(report.install.pluginDataAdapterVersion ?? 'not_installed'));
    line('install.marketplacePinAdapterVersion', String(report.install.marketplacePinAdapterVersion ?? 'not_found'));
    line('install.staleInstall', String(report.install.staleInstall));
    line('install.canonicalAdapterVersion', String(report.install.canonicalAdapterVersion ?? 'unknown'));
    line('install.currentCliVersion', `${report.install.currentCliVersion ?? 'unverifiable (codex --version probe failed)'} [current]`);
    line('install.lastRolloutCliVersion', `${report.install.lastRolloutCliVersion ?? 'unknown'} [newest historical rollout — not the current binary]`);
    line('install.cliStatus', `${report.install.cliStatus} (source: ${report.install.cliStatusSource})`);
  } else {
    line('install', `${report.install.reason} — ${report.install.nextAction}`);
  }
  line('codexIngestionMinVersion', report.codexIngestionMinVersion);
  line('codexIngestionVerifiedVersion', report.codexIngestionVerifiedVersion);
  for (const mcpLine of formatMcpHealthLines(report.mcp)) console.log(mcpLine);
  line('featureFlag.host.codex', `${String(report.featureFlag.enabled)} (${report.featureFlag.source})`);
  if ('state' in report.consent) line('consent.state', report.consent.state);
  else {
    line('consent', `unknown (${report.consent.reason})`);
    line('consent.nextAction', report.consent.nextAction);
  }
  const init = report.workspaceInit as { initialized?: boolean; reason?: string };
  line('workspaceInit', init.initialized === true ? 'ok' : `not-initialized (${init.reason ?? 'unknown'})`);
  line('hooksTrust', report.hooksTrust.trusted === undefined ? `undetectable (${report.hooksTrust.reason ?? 'unknown'})` : String(report.hooksTrust.trusted));
  line('worker.mode', `${report.worker.mode}${report.worker.reason !== undefined ? ` (${report.worker.reason})` : ''}`);
  line('enforcement.state', report.enforcement.state);
  line('enforcement.markerPath', report.enforcement.markerPath);
  if (report.enforcement.reason !== undefined) line('enforcement.reason', report.enforcement.reason);
  if (report.enforcement.firstSeenAt !== undefined) line('enforcement.firstSeenAt', report.enforcement.firstSeenAt);
  if (report.hooksTrust.nextAction) line('hooksTrust.nextAction', report.hooksTrust.nextAction);
  if (report.enforcement.lastSeenAt !== undefined) line('enforcement.lastSeenAt', report.enforcement.lastSeenAt);
  if (report.enforcement.occurrences !== undefined) line('enforcement.occurrences', String(report.enforcement.occurrences));
  if (report.enforcement.unreadableReason !== undefined) line('enforcement.unreadableReason', report.enforcement.unreadableReason);
  if (report.enforcement.nextAction !== undefined) line('enforcement.nextAction', report.enforcement.nextAction);
  if ('checkpoints' in report.rollouts) {
    line('rollouts', String(report.rollouts.checkpoints.length));
    for (const checkpoint of report.rollouts.checkpoints.slice(0, 10)) {
      console.log(`  - ${checkpoint.rolloutIdentity} lag=${checkpoint.lagBytes === null ? 'unknown' : `${checkpoint.lagBytes}B`} incompleteTail=${String(checkpoint.incompleteTail)} updatedAt=${checkpoint.updatedAt}`);
    }
  } else {
    line('rollouts', `unknown (${report.rollouts.reason})`);
  }
  if ('operational' in report.observations) {
    line('observations', `operational=${String(report.observations.operational)} promoted=${String(report.observations.promoted)} quarantined=${String(report.observations.quarantined)} terminal=${String(report.observations.terminalOther)}`);
    line('observations.nextExpiryAt', report.observations.nextExpiryAt ?? 'n/a');
    line('observations.lastObservationAt', report.observations.lastObservationAt ?? 'n/a');
  } else {
    line('observations', `unknown (${report.observations.reason})`);
  }
  if ('admitted' in report.admissions) {
    line('admissions', `admitted=${String(report.admissions.admitted)} withoutTask=${String(report.admissions.admittedWithoutTask)} tails pending=${String(report.admissions.pendingTails)}/stale=${String(report.admissions.staleTails)}/completed=${String(report.admissions.completedTails)}`);
    line('admissions.lastAdmissionAt', report.admissions.lastAdmissionAt ?? 'n/a');
    // A wait is a legitimate pending state, not a fault: it is bounded (24h)
    // and re-checked — report its size, whose it is, and when it is next examined.
    // This section counts the whole workspace, so the host split keeps a
    // WorkBuddy wait from reading as a Codex one.
    line('admissions.awaitingEvidence', `${String(report.admissions.awaitingEvidence)} (live corrections whose behaviour evidence is not committed yet; ${byHost(report.admissions.awaitingEvidenceByHost)}; oldest=${report.admissions.awaitingEvidenceOldestAt ?? 'n/a'} nextCheck=${report.admissions.awaitingEvidenceNextCheckAt ?? 'n/a'})`);
    // A wait that ran out of its deadline is gone from the number above: say so,
    // or its disappearance reads as "resolved".
    line('admissions.evidenceWaitExpiredLast7d', `${String(report.admissions.evidenceWaitExpiredLast7d)} (${byHost(report.admissions.evidenceWaitExpiredLast7dByHost)}; live corrections whose evidence never arrived within 24h — NOT recorded as pain; re-issue the correction in that host)`);
  } else {
    line('admissions', `unknown (${report.admissions.reason})`);
  }
  if ('pending' in report.diagnosticianTasks) {
    line('diagnosticianTasks', `pending=${String(report.diagnosticianTasks.pending)} leased=${String(report.diagnosticianTasks.leased)} retryWait=${String(report.diagnosticianTasks.retryWait)} needsHumanReview=${String(report.diagnosticianTasks.needsHumanReview)}`);
  } else {
    line('diagnosticianTasks', `unknown (${report.diagnosticianTasks.reason})`);
  }
  line('ready', `${String(report.ready)}${report.readyBlockers.length > 0 ? ` (blockers: ${report.readyBlockers.join('; ')})` : ''}`);
  if (report.warnings.length > 0) {
    console.log('warnings:');
    for (const warning of report.warnings) console.log(`  - ${warning}`);
  }
  console.log('');

  // Product-claim boundary (PRI-625): automatic closure readiness is NOT
  // cross-host signal parity (PRI-632 tracks that separately).
  if (report.ready) {
    console.log('rev2 automatic closure is ready for this workspace. This does NOT claim OpenClaw↔Codex signal-modality parity (see PRI-632).');
  }
  if (!hostCodexEnabled) {
    console.warn(`⚠️  host.codex feature flag is disabled. Enable it in ${resolvedWorkspace}/.pd/config.yaml under features.host.codex.enabled to activate Codex hooks.`);
  }
  if (!report.ready) process.exitCode = 1;
}
