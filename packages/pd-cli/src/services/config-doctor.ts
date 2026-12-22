/**
 * pd config doctor — Discover and explain PD / OpenClaw configuration state.
 *
 * PRI-305: Cutover to .pd/config.yaml.
 *   - Feature flags and internal agent runtime bindings come from .pd/config.yaml
 *   - .pd/feature-flags.yaml and .state/workflows.yaml are no longer production inputs
 *   - Legacy files are detected and reported as warnings
 *
 * PRI-299 MVP UX: provides a single, read-only view of:
 *   - PD workspace config paths (with existence checks)
 *   - OpenClaw config paths (with existence checks)
 *   - Effective feature flags from .pd/config.yaml
 *   - Internal agent runtime binding readiness from .pd/config.yaml
 *   - Provider/model/auth status (classified)
 *
 * Constraints:
 *   - NEVER reads or returns API key values, env var values, or raw config bytes.
 *   - All file reads are bounded; YAML/JSON is treated as `unknown` and validated.
 *   - Missing/malformed config produces a structured warning, never a crash.
 *   - Failures include `reason` and `nextAction` for operator guidance.
 */

import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { openSqliteDatabase } from '@principles/host-runtime/workspace-database';
import type { Database as BetterSqliteDatabase } from 'better-sqlite3';
import {
  loadPdConfig,
  computeFlagsFromLoadResult,
  redactLoadResult,
  getPdConfigPath,
} from './pd-config-loader.js';
import { MVP_CHANNEL_IDS, pdProviderCredentials } from '@principles/core/runtime';
import { resolveOpenClawConfigPath } from '@principles/install-layout';
import type {
  RedactedAgentSummary,
  RedactedRuntimeProfileSummary,
} from '@principles/core/runtime';

// ─── Public types ────────────────────────────────────────────────────────────

export type DoctorClassification =
  | 'healthy'
  | 'config_missing'
  | 'auth_missing'
  | 'needs_probe'
  | 'rate_limit'
  | 'unavailable'
  | 'parse_failure'
  | 'unknown';

export type DoctorStatus = 'ok' | 'degraded' | 'failed';

export interface ConfigPathEntry {
  path: string;
  exists: boolean;
  parseable?: boolean;
}

export interface ProviderHealthEntry {
  provider: string | null;
  model: string | null;
  apiKeyEnv: string | null;
  apiKeyPresent: boolean;
  classification: DoctorClassification;
  reason: string;
  nextAction: string;
  source: string;
}

export interface FeatureFlagSummary {
  source: string;
  configPath: string;
  enabledMvpChannels: string[];
  disabledFlags: string[];
  warnings: string[];
}

export interface InternalAgentDiagnostics {
  name: string;
  enabled: boolean;
  runtimeProfileId: string;
  runtimeProfileLabel: string;
  readiness: 'ready' | 'not_ready' | 'needs_setup' | 'disabled' | 'unknown';
  provider: string | null;
  model: string | null;
  apiKeyEnv: string | null;
  apiKeyPresent: boolean;
  reason: string;
  nextAction: string;
}

export interface DoctorOutput {
  status: DoctorStatus;
  workspaceDir: string;
  pdConfigPaths: {
    workspaceDir: ConfigPathEntry;
    pdDir: ConfigPathEntry;
    configYaml: ConfigPathEntry;
    stateDb: ConfigPathEntry;
  };
  openclawConfigPaths: {
    openclawHome: ConfigPathEntry;
    openclawConfig: ConfigPathEntry;
  };
  featureFlags: FeatureFlagSummary;
  internalAgents: InternalAgentDiagnostics[];
  /**
   * PRI-917 v0.3.2 §8 — Semantic Reuse Evaluation Capability config.
   * Reported read-only; the capability only produces recommendations, so
   * `enabled: false` disables an advisory stage, never a governance path.
   */
  reuseEvaluation: {
    enabled: boolean;
    runtimeProfile: string;
    profileConfigured: boolean;
    timeoutMs?: number;
  };
  /**
   * PRI-1020 — Owner-declared model capacity (promptBudget config section).
   * Read-only display; absent keys mean "nothing declared" (the budget chain
   * then uses host facts / catalog / fixed fallback as before).
   */
  promptBudget: {
    declaredContextWindowTokens?: number;
    hosts?: Partial<Record<'openclaw' | 'codex' | 'workbuddy', number>>;
  };
  providerHealth: ProviderHealthEntry[];
  warnings: string[];
  reason?: string;
  nextActions: string[];
  /** Legacy files detected (informational only, not used for resolution) */
  legacyFilesDetected: string[];
  /** PRI-404: Next actions for removing legacy files */
  legacyFileNextActions: string[];
  /** PRI-788 G4: 纠正信号检测健康（.state/signal-health.json，缺失=unknown） */
  signalHealth: SignalHealthEntry;
}

export interface SignalHealthEntry {
  status: DoctorStatus | 'unknown';
  counts: {
    stage1Strong: number;
    stage2Confirmed: number;
    stage2Queued: number;
    stage2Dropped: number;
    /** AUDIT-P2-02: 实际发起的 Stage2 LLM 分类调用次数（旧文件缺省 0）。 */
    stage2Invocations: number;
    /** AUDIT-P2-02: 因分类器不可用被整批跳过的批量确认次数（旧文件缺省 0）。 */
    stage2BatchSkipped: number;
    /** 零命中发现调用被每小时配额挡下的次数（旧文件缺省 0）。 */
    stage2DiscoverySkipped: number;
    pendingCount: number;
  } | null;
  lastStage2SuccessAt: string | null;
  observerLastSuccessAt: string | null;
  observerConsecutiveFailures: number | null;
  updatedAt: string | null;
  reason: string;
  nextAction: string;
}

// ─── Helpers ────────────────────────────────────────────────────────────────

/**
 * Resolve OpenClaw's state directory with the same `OPENCLAW_STATE_DIR`
 * precedence OpenClaw uses (PRI-1165): an absolute value wins over the
 * historical `<OS home>/.openclaw` derivation. Keeps `pd config doctor` from
 * reporting a different directory than the running instance. `OPENCLAW_HOME` is
 * intentionally not reinterpreted here — its meaning is ambiguous (OpenClaw
 * treats it as a HOME substitute), so operators should set `OPENCLAW_STATE_DIR`.
 */
export function getOpenClawHome(): string {
  const explicitStateDir = process.env.OPENCLAW_STATE_DIR?.trim();
  if (explicitStateDir && path.isAbsolute(explicitStateDir)) return path.resolve(explicitStateDir);
  const home = process.env.HOME
    || process.env.USERPROFILE
    || (process.env.HOMEDRIVE && process.env.HOMEPATH ? process.env.HOMEDRIVE + process.env.HOMEPATH : '');
  if (!home) return path.join(process.cwd(), '.openclaw');
  return path.join(home, '.openclaw');
}

/** The OpenClaw config file, honouring an explicit `OPENCLAW_CONFIG_PATH`. */
export function getOpenClawConfigPath(): string {
  // Shared install-layout authority (same implementation as the OpenClaw
  // plugin read gate). Invalid overrides are diagnostics input here, not an
  // authorization decision, so the doctor still reports the historical default.
  const resolved = resolveOpenClawConfigPath(process.env, os.homedir());
  return resolved.ok ? resolved.path : path.join(getOpenClawHome(), 'openclaw.json');
}

function pathEntry(p: string): ConfigPathEntry {
  return { path: p, exists: fs.existsSync(p) };
}

const RATE_LIMIT_KEYWORDS = ['rate_limit', 'rate-limit', '429', 'too many requests', 'rpm exhausted'];
const AUTH_MISSING_KEYWORDS = ['auth_missing', 'unauthorized', '401', 'api key', 'no api key', 'api_key missing'];
const UNAVAILABLE_KEYWORDS = ['unavailable', 'model fallback', 'candidate_failed', 'embedded agent failed'];

function classifyText(text: string): DoctorClassification | null {
  const lowered = text.toLowerCase();
  for (const kw of RATE_LIMIT_KEYWORDS) {
    if (lowered.includes(kw)) return 'rate_limit';
  }
  for (const kw of AUTH_MISSING_KEYWORDS) {
    if (lowered.includes(kw)) return 'auth_missing';
  }
  for (const kw of UNAVAILABLE_KEYWORDS) {
    if (lowered.includes(kw)) return 'unavailable';
  }
  return null;
}

// ─── State DB Inspection (unchanged from PRI-299) ────────────────────────────

export interface InspectStateDbOptions {
  maxRows?: number;
  maxAgeMs?: number;
}

export interface RecentProviderSignal {
  classification: DoctorClassification;
  reason: string;
  observedAt: string | null;
}

export interface StateDbSignalResult {
  signal: RecentProviderSignal | null;
  dbReachable: boolean;
  warning?: string;
}

const DEFAULT_MAX_ROWS = 50;
const DEFAULT_MAX_AGE_MS = 24 * 60 * 60 * 1000;

export async function inspectStateDbForProviderSignal(
  stateDbPath: string,
  nowMs: number = Date.now(),
  opts: InspectStateDbOptions = {},
): Promise<StateDbSignalResult> {
  const maxRows = opts.maxRows ?? DEFAULT_MAX_ROWS;
  const maxAgeMs = opts.maxAgeMs ?? DEFAULT_MAX_AGE_MS;

  if (!fs.existsSync(stateDbPath)) {
    return { signal: null, dbReachable: false };
  }

  let db: BetterSqliteDatabase;
  try {
    db = openSqliteDatabase(stateDbPath, { readonly: true });
  } catch (err) {
    return {
      signal: null,
      dbReachable: false,
      warning: `state.db present but readonly open failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  try {
    const tableInfo = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='tasks'").get() as { name: string } | undefined;
    if (!tableInfo) {
      return { signal: null, dbReachable: true, warning: 'state.db has no tasks table — pipeline not initialized yet' };
    }

    const taskCols = db.prepare("PRAGMA table_info(tasks)").all() as { name: string }[];
    const taskColNames = new Set(taskCols.map((c) => c.name));
    const hasErrorMessage = taskColNames.has('error_message');
    const hasLastErrorMessage = taskColNames.has('last_error_message');
    const hasFailureCategory = taskColNames.has('failure_category');
    const hasErrorCategory = taskColNames.has('error_category');
    const hasUpdatedAt = taskColNames.has('updated_at');
    const hasLastErrorAt = taskColNames.has('last_error_at');
    const hasCreatedAt = taskColNames.has('created_at');

    if (!hasErrorMessage && !hasLastErrorMessage) {
      return { signal: null, dbReachable: true, warning: 'state.db tasks table has no error_message column — provider signal unavailable' };
    }

    const errorCol = hasErrorMessage ? 'error_message' : 'last_error_message';
    const tsCol = hasUpdatedAt ? 'updated_at' : hasLastErrorAt ? 'last_error_at' : hasCreatedAt ? 'created_at' : null;
    const tsExpr = tsCol ? `, ${tsCol} AS ts` : '';
    const whereExpr = tsCol ? `WHERE ${tsCol} >= ?` : '';
    const params: unknown[] = tsCol ? [nowMs - maxAgeMs] : [];

    const rows = db.prepare(
      `SELECT ${errorCol} AS error${tsExpr} FROM tasks ${whereExpr} ORDER BY rowid DESC LIMIT ?`,
    ).all(...params, maxRows) as { error: unknown; ts?: unknown }[];

    let mostRecentObservedAt: number | null = null;
    let aggregate = '';
    for (const row of rows) {
      if (typeof row.error !== 'string') continue;
      aggregate += ` ${row.error}`;
      if (typeof row.ts === 'number' && (mostRecentObservedAt === null || row.ts > mostRecentObservedAt)) {
        mostRecentObservedAt = row.ts;
      }
    }

    if (hasErrorCategory || hasFailureCategory) {
      const catCol = hasErrorCategory ? 'error_category' : 'failure_category';
      const catRows = db.prepare(
        `SELECT ${catCol} AS cat${tsCol ? `, ${tsCol} AS ts` : ''} FROM tasks WHERE ${catCol} IS NOT NULL ${tsCol ? `AND ${tsCol} >= ?` : ''} ORDER BY rowid DESC LIMIT ?`,
      ).all(...(tsCol ? [nowMs - maxAgeMs] : []), maxRows) as { cat: unknown; ts?: unknown }[];
      for (const row of catRows) {
        if (typeof row.cat === 'string') {
          aggregate += ` ${row.cat}`;
        }
      }
    }

    const classification = classifyText(aggregate);
    if (classification === null) {
      return { signal: null, dbReachable: true };
    }

    return {
      signal: {
        classification,
        reason: `Recent task error matches '${classification}' signature (state.db scan)`,
        observedAt: mostRecentObservedAt ? new Date(mostRecentObservedAt).toISOString() : null,
      },
      dbReachable: true,
    };
  } catch (err) {
    return {
      signal: null,
      dbReachable: false,
      warning: `state.db scan failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  } finally {
    try { db.close(); } catch { /* best effort */ }
  }
}

// ─── Internal Agent Diagnostics from .pd/config.yaml ─────────────────────────

function diagnoseInternalAgent(
  agent: RedactedAgentSummary,
  profile: RedactedRuntimeProfileSummary | undefined,
): InternalAgentDiagnostics {
  if (!agent.enabled) {
    return {
      name: agent.name,
      enabled: false,
      runtimeProfileId: agent.runtimeProfileId,
      runtimeProfileLabel: agent.runtimeProfileLabel,
      readiness: 'disabled',
      provider: null,
      model: null,
      apiKeyEnv: null,
      apiKeyPresent: false,
      reason: `${agent.name} is disabled in .pd/config.yaml`,
      nextAction: `Set internalAgents.agents.${agent.name}.enabled=true in .pd/config.yaml to enable`,
    };
  }

  // Agent is enabled — check profile readiness
  if (!profile) {
    return {
      name: agent.name,
      enabled: true,
      runtimeProfileId: agent.runtimeProfileId,
      runtimeProfileLabel: agent.runtimeProfileLabel,
      readiness: 'needs_setup',
      provider: null,
      model: null,
      apiKeyEnv: null,
      apiKeyPresent: false,
      reason: `Runtime profile '${agent.runtimeProfileId}' not found in .pd/config.yaml`,
      nextAction: `Add runtime profile '${agent.runtimeProfileId}' to .pd/config.yaml runtimeProfiles, or change the agent's runtimeProfile reference`,
    };
  }

  // Check apiKeyEnv for pi-ai profiles
  if (profile.type === 'pi-ai') {
    const apiKeyEnv = profile.apiKeyEnv ?? null;
    // PRI-1213: a key saved in ~/.pd/credentials.yaml counts as present too.
    const apiKeyPresent = !!apiKeyEnv && pdProviderCredentials.resolve(apiKeyEnv).value !== null;

    if (!apiKeyEnv) {
      return {
        name: agent.name,
        enabled: true,
        runtimeProfileId: agent.runtimeProfileId,
        runtimeProfileLabel: agent.runtimeProfileLabel,
        readiness: 'needs_setup',
        provider: profile.provider ?? null,
        model: profile.model ?? null,
        apiKeyEnv: null,
        apiKeyPresent: false,
        reason: `pi-ai profile '${profile.id}' missing apiKeyEnv`,
        nextAction: `Add apiKeyEnv to runtime profile '${profile.id}' in .pd/config.yaml`,
      };
    }

    if (!apiKeyPresent) {
      return {
        name: agent.name,
        enabled: true,
        runtimeProfileId: agent.runtimeProfileId,
        runtimeProfileLabel: agent.runtimeProfileLabel,
        readiness: 'needs_setup',
        provider: profile.provider ?? null,
        model: profile.model ?? null,
        apiKeyEnv,
        apiKeyPresent: false,
        reason: `No API key for '${apiKeyEnv}' in env or ~/.pd/credentials.yaml`,
        nextAction: `Set '${apiKeyEnv}' in the environment, or save it in the console (writes ~/.pd/credentials.yaml)`,
      };
    }

    // pi-ai with key present — check state.db for signals
    return {
      name: agent.name,
      enabled: true,
      runtimeProfileId: agent.runtimeProfileId,
      runtimeProfileLabel: agent.runtimeProfileLabel,
      readiness: 'not_ready', // runtime availability unknown without actual probe
      provider: profile.provider ?? null,
      model: profile.model ?? null,
      apiKeyEnv,
      apiKeyPresent: true,
      reason: `pi-ai profile configured with apiKeyEnv='${apiKeyEnv}' (key present); runtime availability unknown`,
      nextAction: 'Run pd runtime probe to verify end-to-end connectivity',
    };
  }

  // Retired openclaw profile (ADR-0029): PD no longer runs internal agents
  // through a host CLI agent session, so nothing bound here can be ready —
  // the doctor names the backend and points at the replacement instead of
  // reporting "configured and ready".
  return {
    name: agent.name,
    enabled: true,
    runtimeProfileId: agent.runtimeProfileId,
    runtimeProfileLabel: agent.runtimeProfileLabel,
    readiness: 'needs_setup',
    provider: profile.provider ?? null,
    model: profile.model ?? null,
    apiKeyEnv: null,
    apiKeyPresent: false,
    reason: `Runtime profile '${profile.id}' uses the retired 'openclaw' backend (ADR-0029)`,
    nextAction: `Define a pi-ai profile (provider + model + apiKeyEnv) in .pd/config.yaml runtimeProfiles and point this agent's runtimeProfile at it, or configure it in the PD console Control Center`,
  };
}

// ─── Signal detection health (PRI-788 G4) ───────────────────────────────────

// PRI-788 G4 契约：健康产物 >24h 未更新即视为 degraded（PR 描述与下方 reason 文案
// 均写 >24h；此前常量为 25h，会让 24–25h 之间错误地显示健康）。
const SIGNAL_HEALTH_STALE_MS = 24 * 60 * 60 * 1000;
/** observer 连续失败超过该次数（≈1 小时无成功轮）→ degraded */
const OBSERVER_FAILURE_DEGRADED_THRESHOLD = 4;

function isStringRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null;
}

function numberOr(v: unknown, fallback: number): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

function stringOrNull(v: unknown): string | null {
  return typeof v === 'string' ? v : null;
}

/**
 * Read + classify `.state/signal-health.json` (written by the OpenClaw plugin).
 * rc-1/rc-2: file content parsed as unknown; malformed/missing → status
 * 'unknown' with a next action, never a throw.
 */
export function buildSignalHealthEntry(stateDir: string): SignalHealthEntry {
  const unknownEntry: SignalHealthEntry = {
    status: 'unknown',
    counts: null,
    lastStage2SuccessAt: null,
    observerLastSuccessAt: null,
    observerConsecutiveFailures: null,
    updatedAt: null,
    reason: 'signal-health.json missing or unreadable (plugin not running, or pre-G4 runtime)',
    nextAction: 'If correction detection should be active, verify the OpenClaw gateway is running and internalAgents.agents.signalCollector / correctionObserver are enabled in .pd/config.yaml',
  };
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(path.join(stateDir, 'signal-health.json'), 'utf-8'));
  } catch {
    return unknownEntry;
  }
  if (!isStringRecord(parsed)) return unknownEntry;

  const failures = numberOr(parsed.observerConsecutiveFailures, 0);
  const updatedAt = stringOrNull(parsed.updatedAt);
  const entry: SignalHealthEntry = {
    status: 'ok',
    counts: {
      stage1Strong: numberOr(parsed.stage1Strong, 0),
      stage2Confirmed: numberOr(parsed.stage2Confirmed, 0),
      stage2Queued: numberOr(parsed.stage2Queued, 0),
      stage2Dropped: numberOr(parsed.stage2Dropped, 0),
      stage2Invocations: numberOr(parsed.stage2Invocations, 0),
      stage2BatchSkipped: numberOr(parsed.stage2BatchSkipped, 0),
      stage2DiscoverySkipped: numberOr(parsed.stage2DiscoverySkipped, 0),
      pendingCount: numberOr(parsed.pendingCount, 0),
    },
    lastStage2SuccessAt: stringOrNull(parsed.lastStage2SuccessAt),
    observerLastSuccessAt: stringOrNull(parsed.observerLastSuccessAt),
    observerConsecutiveFailures: failures,
    updatedAt,
    reason: 'Signal detection healthy',
    nextAction: '',
  };

  if (failures > OBSERVER_FAILURE_DEGRADED_THRESHOLD) {
    entry.status = 'degraded';
    entry.reason = `Correction observer failing ${failures} cycles in a row — keyword learning and batch confirmation are paused`;
    entry.nextAction = "Check the observer runtime profile (quota/provider), then run 'pd runtime probe --runtime pi-ai' to verify connectivity";
    return entry;
  }

  // 陈旧判据优先于积压判据：>24h 未更新说明插件已停（或从未写出新快照），
  // 此时文件里的 pending/skipped 只是停服前的历史；"分类器不可用"会让 Owner
  // 去修 runtime profile，而真正的结论是插件没在跑。先报更根本的那一个。
  const parsedTime = updatedAt === null ? Number.NaN : Date.parse(updatedAt);
  if (updatedAt === null || Number.isNaN(parsedTime) || (Date.now() - parsedTime) > SIGNAL_HEALTH_STALE_MS) {
    entry.status = 'degraded';
    entry.reason = updatedAt === null
      ? 'Health file carries no timestamp'
      : `Signal health not updated for >24h (last: ${updatedAt})`;
    entry.nextAction = 'Verify the OpenClaw plugin is running and internalAgents.agents.signalCollector / correctionObserver are enabled in .pd/config.yaml';
    return entry;
  }

  // AUDIT-P2-02/P2-04: 有积压且批量确认在跳过 → 队列消费不出去，Owner 必须
  // 看见（不再是不可见的 permanent pending）。区分「暂存待下轮」与「站桩」。
  const {counts} = entry;
  if (counts && counts.pendingCount > 0 && counts.stage2BatchSkipped > 0) {
    entry.status = 'degraded';
    entry.reason = `Signal confirmation backlog stands at ${counts.pendingCount} pending rows while batch confirmation was skipped ${counts.stage2BatchSkipped} time(s) today — the signal classifier is unavailable`;
    entry.nextAction = 'Fix the signalCollector runtime profile (provider/model/apiKeyEnv) and verify internalAgents.agents.signalCollector.enabled in .pd/config.yaml, then run pd config doctor again; pending rows are preserved and will be consumed once the classifier resolves';
    return entry;
  }

  return entry;
}

// ─── Main entry: buildDoctorOutput ───────────────────────────────────────────

export interface BuildDoctorInput {
  workspaceDir: string;
}

export async function buildDoctorOutput(input: BuildDoctorInput): Promise<DoctorOutput> {
  const workspaceDir = path.resolve(input.workspaceDir);
  const pdDir = path.join(workspaceDir, '.pd');
  const configYamlPath = getPdConfigPath(workspaceDir);
  const stateDbPath = path.join(pdDir, 'state.db');

  // 1) Load PD config from .pd/config.yaml
  const loadResult = loadPdConfig(workspaceDir);
  const flags = computeFlagsFromLoadResult(loadResult);
  const redacted = redactLoadResult(loadResult);

  // 2) Feature flag summary
  const enabledMvpChannels: string[] = [];
  const disabledFlags: string[] = [];
  for (const flag of Object.values(flags.flags)) {
    if (flag.enabled && MVP_CHANNEL_IDS.includes(flag.id as typeof MVP_CHANNEL_IDS[number])) {
      enabledMvpChannels.push(flag.id);
    } else if (!flag.enabled) {
      disabledFlags.push(flag.id);
    }
  }

  const featureFlags: FeatureFlagSummary = {
    source: loadResult.ok ? loadResult.source : 'malformed',
    configPath: loadResult.configPath,
    enabledMvpChannels,
    disabledFlags,
    warnings: flags.warnings,
  };

  // 3) Internal agent diagnostics from .pd/config.yaml
  const profileMap = new Map<string, RedactedRuntimeProfileSummary>();
  for (const p of redacted.runtimeProfiles) {
    profileMap.set(p.id, p);
  }

  const internalAgents: InternalAgentDiagnostics[] = [];
  for (const agent of redacted.agents) {
    const profile = profileMap.get(agent.runtimeProfileId);
    internalAgents.push(diagnoseInternalAgent(agent, profile));
  }

  // 4) Provider health — derived from internal agents that are enabled
  const providerHealth: ProviderHealthEntry[] = [];
  const warnings: string[] = [];
  const nextActions: string[] = [];

  // Add config-level warnings
  warnings.push(...loadResult.warnings);
  warnings.push(...flags.warnings);

  // PRI-404: Add legacy file nextActions (separate field, not mixed into general nextActions)
  const { legacyFileNextActions } = loadResult;

  if (!loadResult.ok) {
    for (const err of loadResult.errors) {
      warnings.push(`Config error at ${err.path}: ${err.reason}`);
    }
    nextActions.push(loadResult.errors[0]?.nextAction ?? 'Fix .pd/config.yaml and retry');
  }

  // Check for enabled agents that need setup
  const needsSetupAgents = internalAgents.filter(a => a.enabled && (a.readiness === 'needs_setup' || a.readiness === 'not_ready'));
  for (const agent of needsSetupAgents) {
    // not_ready = key present but not probed → needs_probe (degraded), NOT auth_missing (failed)
    const classification: DoctorClassification = agent.readiness === 'needs_setup'
      ? 'config_missing'
      : 'needs_probe';
    providerHealth.push({
      provider: agent.provider,
      model: agent.model,
      apiKeyEnv: agent.apiKeyEnv,
      apiKeyPresent: agent.apiKeyPresent,
      classification,
      reason: agent.reason,
      nextAction: agent.nextAction,
      source: 'config.yaml',
    });
  }

  // Check state.db for rate-limit / unavailable signals for enabled agents
  const readyAgents = internalAgents.filter(a => a.enabled && a.readiness === 'ready');
  if (readyAgents.length > 0) {
    const signalResult = await inspectStateDbForProviderSignal(stateDbPath);
    if (signalResult.warning) {
      warnings.push(signalResult.warning);
    }
    if (signalResult.signal) {
      const { classification: cls, reason: rsn } = signalResult.signal;
      providerHealth.push({
        provider: null,
        model: null,
        apiKeyEnv: null,
        apiKeyPresent: false,
        classification: cls,
        reason: rsn,
        nextAction: cls === 'rate_limit'
          ? "Wait for the provider's rate limit to reset, or reduce request rate"
          : 'Provider/model temporarily unavailable. Try a different model or retry later.',
        source: 'state.db',
      });
    } else {
      providerHealth.push({
        provider: null,
        model: null,
        apiKeyEnv: null,
        apiKeyPresent: false,
        classification: 'healthy',
        reason: 'Config is valid; no recent error signals in state.db',
        nextAction: 'Run pd runtime probe to verify end-to-end connectivity',
        source: 'config.yaml',
      });
    }
  }

  // 5) Compute overall status
  // Classification → status mapping:
  // - config_missing (profile exists but fields empty/placeholder) → degraded
  //   This is the expected initial state for the default `pd.default` profile
  //   that ships with empty provider/model/apiKeyEnv. Users fill via console.
  // - auth_missing (apiKeyEnv set but env var not in environment) → failed
  //   User configured the profile but the secret is missing at runtime.
  // - needs_probe / rate_limit / unavailable → degraded
  let status: DoctorStatus = 'ok';
  const classifications = providerHealth.map((p) => p.classification);
  if (classifications.includes('rate_limit') || classifications.includes('unavailable') || classifications.includes('needs_probe') || classifications.includes('config_missing')) {
    status = 'degraded';
  }
  if (classifications.includes('auth_missing')) {
    status = 'failed';
  }
  if (!loadResult.ok) {
    status = 'failed';
  }
  if ((warnings.length > 0) && status === 'ok') {
    status = 'degraded';
  }

  // 6) Reason
  let reason: string | undefined;
  if (status === 'failed') {
    if (!loadResult.ok) {
      reason = `Config validation failed: ${loadResult.errors.map(e => e.reason).join('; ')}`;
    } else {
      const failed = providerHealth.filter((p) => p.classification === 'auth_missing' || p.classification === 'config_missing');
      reason = failed.length > 0
        ? `Provider auth/config missing: ${failed.map((p) => p.classification).join(', ')}`
        : 'Configuration is missing required fields';
    }
  } else if (status === 'degraded') {
    const degraded = providerHealth.filter((p) => p.classification === 'rate_limit' || p.classification === 'unavailable' || p.classification === 'needs_probe');
    if (degraded.length > 0) {
      reason = `Provider connectivity degraded: ${degraded.map((p) => p.classification).join(', ')}`;
    } else if (warnings.length > 0) {
      reason = `Config warnings present: ${warnings.length} item(s)`;
    }
  }

  // 7) Signal detection health (PRI-788 G4)
  const signalHealth = buildSignalHealthEntry(path.join(workspaceDir, '.state'));
  if (signalHealth.status === 'degraded') {
    const { reason: shReason, nextAction: shNextAction } = signalHealth;
    if (status === 'ok') status = 'degraded';
    if (!reason) reason = shReason;
    if (shNextAction) nextActions.push(shNextAction);
  }

  // 8) Build output
  const out: DoctorOutput = {
    status,
    workspaceDir,
    pdConfigPaths: {
      workspaceDir: pathEntry(workspaceDir),
      pdDir: pathEntry(pdDir),
      configYaml: { ...pathEntry(configYamlPath), parseable: loadResult.ok || !fs.existsSync(configYamlPath) ? true : false },
      stateDb: pathEntry(stateDbPath),
    },
    openclawConfigPaths: {
      openclawHome: pathEntry(getOpenClawHome()),
      openclawConfig: pathEntry(getOpenClawConfigPath()),
    },
    featureFlags,
    internalAgents,
    reuseEvaluation: {
      enabled: redacted.reuseEvaluation?.enabled ?? true,
      runtimeProfile: redacted.reuseEvaluation?.runtimeProfile ?? redacted.defaultRuntime,
      profileConfigured: profileMap.has(redacted.reuseEvaluation?.runtimeProfile ?? redacted.defaultRuntime),
      ...(redacted.reuseEvaluation?.timeoutMs !== undefined ? { timeoutMs: redacted.reuseEvaluation.timeoutMs } : {}),
    },
    promptBudget: {
      ...(redacted.promptBudget?.declaredContextWindowTokens !== undefined
        ? { declaredContextWindowTokens: redacted.promptBudget.declaredContextWindowTokens }
        : {}),
      ...(redacted.promptBudget?.hosts !== undefined ? { hosts: redacted.promptBudget.hosts } : {}),
    },
    providerHealth,
    warnings,
    nextActions: nextActions.length > 0 ? nextActions : ['All checks passed — configuration is valid'],
    legacyFilesDetected: loadResult.legacyFilesDetected,
    legacyFileNextActions,
    signalHealth,
  };

  if (reason) out.reason = reason;
  return out;
}
