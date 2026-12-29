/**
 * Idle Turn Lightweight Audit — SPEC-PD-PAIN-DETECTION-UPGRADE-001 R5 (W6).
 *
 * Performs a bounded, budget-protected post-turn review of idle sessions
 * (`>= 5` turns and idle `>= 5` minutes after true turn completion) and routes
 * verified principle deviations strictly to Pain Inbox
 * (`governance_signal_admissions`, `signal_kind = 'idle_audit_deviation'`,
 * `decision = 'inbox_candidate'`). Never writes directly to `pain_events`.
 *
 * Architectural invariants (TD-PD-PAIN-DETECTION-UPGRADE-001 §2.6 / W6):
 * 1. Accurate turn-end trigger (zero new background services):
 *    - Codex / WorkBuddy update `idle_audit_session_activity` on `Stop`.
 *    - OpenClaw registers native `agent_end` (never relying solely on
 *      `llm_output`). Legacy hosts without `agent_end` require `has_active_run = 0`.
 * 2. Real prompt injection evidence + immutable artifact version + lifecycle:
 *    - Visibility is proved ONLY from `runtime_v2_prompt_activations_injected`
 *      events (`principleIds`, `activationIds`, `artifactIds`, `runId`,
 *      `hostKind`, `eventId`) — never from `environment_snapshots`.
 *    - `principleVersion` is resolved strictly from immutable `pi_artifacts`
 *      via `artifactIds`.
 *    - Because `activations` uses `INSERT OR REPLACE` and `PRI-932`
 *      (`activation_lifecycle_events`) is still DRAFT, if `activations` shows
 *      reactivation overwrite (`activated_at > observedAt`), missing lifecycle
 *      bounds, or missing immutable `principleVersion`, MUST return
 *      `verdict: 'INCONCLUSIVE'` — never infer historical state from current
 *      state and never fabricate a `deviationAnchor`.
 * 3. Atomic daily budget persistence (`idle_audit_daily_budgets`):
 *    - Stored inside existing `trajectory.db`.
 *    - Reserved via `BEGIN IMMEDIATE` transaction BEFORE calling the LLM
 *      (default 10 calls / workspace / UTC day). Timeouts (`<= 25s`) keep the
 *      1 consumed unit (never refunded or double-charged).
 */

import fs from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { openSqliteDatabase } from './workspace-database.js';
import { resolveTrajectoryDbPath } from '@principles/core/runtime/storage-paths';
import { readSourceMaterialAuthorization } from './source-material-authorization.js';
import type { ObservationDatabaseFactory } from './governance-observation-store.js';
import {
  readAuditEvidenceSnapshot,
  type AuditEvidenceCoverage,
  type EvidenceRow,
} from './idle-audit-evidence.js';
import { extractVerificationFacts, type SessionVerificationFacts } from './verification-evidence-facts.js';
import { loadPdConfigForPlugin } from './pd-config.js';
import { canonicalizeWorkspacePath } from './product-telemetry/workspace-scope.js';

export const DEFAULT_IDLE_AUDIT_MIN_TURNS = 5;
export const DEFAULT_IDLE_AUDIT_IDLE_MS = 5 * 60 * 1000;
export const DEFAULT_IDLE_AUDIT_DAILY_LIMIT = 10;
export const DEFAULT_IDLE_AUDIT_TIMEOUT_MS = 120_000;
export const DEFAULT_IDLE_AUDIT_MAX_SESSIONS_PER_CYCLE = 1;

export interface ResolvedIdleAuditConfig {
  readonly dailyLimit: number;
  readonly minTurns: number;
  readonly idleThresholdMs: number;
  readonly auditTimeoutMs: number;
  readonly maxSessionsPerCycle: number;
}

function clampConfigNumber(args: {
  readonly value: unknown;
  readonly fallback: number;
  readonly min: number;
  readonly max: number;
  readonly integer?: boolean;
}): number {
  if (typeof args.value !== 'number' || !Number.isFinite(args.value)) return args.fallback;
  const value = args.integer === true ? Math.trunc(args.value) : args.value;
  return Math.min(args.max, Math.max(args.min, value));
}

/**
 * Resolve the workspace's optional `idleAudit` config with strict fallback to
 * the historical defaults. Missing config, unreadable config or a config that
 * fails validation all resolve to the same defaults (never throws).
 */
export function resolveIdleAuditConfig(workspaceDir: string): ResolvedIdleAuditConfig {
  let raw: {
    readonly dailyLimit?: unknown;
    readonly minTurns?: unknown;
    readonly idleThresholdMs?: unknown;
    readonly auditTimeoutMs?: unknown;
    readonly maxSessionsPerCycle?: unknown;
  } | undefined;
  try {
    const loaded = loadPdConfigForPlugin(workspaceDir);
    if (loaded.ok) {
      raw = loaded.effective.config.idleAudit;
    }
  } catch {
    raw = undefined;
  }
  return {
    dailyLimit: clampConfigNumber({
      value: raw?.dailyLimit,
      fallback: DEFAULT_IDLE_AUDIT_DAILY_LIMIT,
      min: 1,
      max: 100,
      integer: true,
    }),
    minTurns: clampConfigNumber({
      value: raw?.minTurns,
      fallback: DEFAULT_IDLE_AUDIT_MIN_TURNS,
      min: 1,
      max: 50,
      integer: true,
    }),
    idleThresholdMs: clampConfigNumber({
      value: raw?.idleThresholdMs,
      fallback: DEFAULT_IDLE_AUDIT_IDLE_MS,
      min: 0,
      max: 86_400_000,
    }),
    auditTimeoutMs: clampConfigNumber({
      value: raw?.auditTimeoutMs,
      fallback: DEFAULT_IDLE_AUDIT_TIMEOUT_MS,
      min: 1_000,
      max: 120_000,
    }),
    maxSessionsPerCycle: clampConfigNumber({
      value: raw?.maxSessionsPerCycle,
      fallback: DEFAULT_IDLE_AUDIT_MAX_SESSIONS_PER_CYCLE,
      min: 1,
      max: 5,
      integer: true,
    }),
  };
}

export type IdleAuditHostKind = 'codex' | 'workbuddy' | 'openclaw';
export type IdleTurnEndSource = 'agent_end' | 'stop_hook' | 'legacy_idle_check';

export interface RecordTurnCompletedInput {
  readonly workspaceDir: string;
  readonly hostKind: IdleAuditHostKind;
  readonly sessionId: string;
  readonly turnEndSource: IdleTurnEndSource;
  readonly completedAt?: Date;
  readonly hasActiveRun?: boolean;
  readonly databaseFactory?: ObservationDatabaseFactory;
}

export interface ReserveDailyBudgetInput {
  readonly workspaceDir: string;
  readonly dailyLimit?: number;
  readonly now?: Date;
  readonly databaseFactory?: ObservationDatabaseFactory;
}

export interface ReserveDailyBudgetResult {
  readonly reserved: boolean;
  readonly workspaceKey: string;
  readonly utcDay: string;
  readonly usedCount: number;
  readonly dailyLimit: number;
  readonly reason?: 'daily_budget_exhausted' | 'db_error';
}

export interface VerifiedDeviationAnchor {
  readonly principleId: string;
  readonly principleVersion: string;
  readonly activationId: string;
  readonly artifactId: string;
  readonly eventId: string | null;
}

export type PrincipleVisibilityVerdict =
  | {
      readonly verdict: 'PROVEN';
      readonly deviationAnchor: VerifiedDeviationAnchor;
    }
  | {
      readonly verdict: 'INCONCLUSIVE';
      readonly reason:
        | 'no_logs'
        | 'missing_injection_event'
        | 'missing_state_db'
        | 'missing_immutable_principle_version'
        | 'activation_lifecycle_overwritten_or_out_of_window'
        | 'verification_error';
    };

export interface VerifyPrincipleVisibilityInput {
  readonly workspaceDir: string;
  readonly stateDir?: string;
  readonly eventLogStateDir?: string;
  readonly hostKind: IdleAuditHostKind;
  readonly sessionId: string;
  readonly principleId: string;
  readonly observedAt: string;
  readonly runId?: string;
  readonly turnStartedAt?: string;
  readonly stateDbFactory?: ObservationDatabaseFactory;
}

export interface IdleAuditSessionCandidate {
  readonly hostKind: IdleAuditHostKind;
  readonly sessionId: string;
  readonly rolloutIdentity: string;
  readonly turnCount: number;
  readonly lastObservationId: string;
  readonly lastTurnCompletedAt: string;
  readonly turnEndSource: string;
  /** Optional read-only cache from candidate scoring (winner only); avoids re-reading trajectory.db. */
  readonly preloadedEvidence?: readonly EvidenceRow[];
  /** Optional read-only cache paired with `preloadedEvidence`. */
  readonly preloadedVerificationFacts?: SessionVerificationFacts;
  /** Display/fact window coverage paired with the preloaded evidence snapshot. */
  readonly preloadedEvidenceCoverage?: AuditEvidenceCoverage;
}

export interface IdleAuditLlmFinding {
  readonly detected: boolean;
  readonly failure?: 'invalid_output' | 'llm_failed' | 'timeout' | 'no_evidence' | 'no_active_principles' | 'missing_injection_event' | 'ledger_unavailable';
  readonly principleId?: string;
  readonly observedAt?: string;
  readonly runId?: string;
  readonly turnStartedAt?: string;
  readonly excerpt?: string;
  readonly confidence?: number;
  readonly reasoning?: string;
}

export type IdleTurnAuditor = (
  candidate: IdleAuditSessionCandidate,
) => Promise<IdleAuditLlmFinding | null>;

export interface RunIdleTurnAuditCycleInput {
  readonly workspaceDir: string;
  readonly stateDir?: string;
  readonly eventLogStateDir?: string;
  readonly auditor: IdleTurnAuditor | null;
  readonly minTurns?: number;
  readonly idleThresholdMs?: number;
  readonly dailyLimit?: number;
  readonly auditTimeoutMs?: number;
  readonly maxSessionsPerCycle?: number;
  readonly now?: Date;
  readonly databaseFactory?: ObservationDatabaseFactory;
  readonly stateDbFactory?: ObservationDatabaseFactory;
}

export interface RunIdleTurnAuditCycleReport {
  readonly ok: boolean;
  readonly auditedSessions: number;
  readonly admittedInboxCandidates: number;
  readonly inconclusiveCount: number;
  readonly timedOutCount: number;
  readonly budgetReserved: boolean;
  readonly skippedReason?: string;
  readonly idempotencyKey?: string;
}

const IDLE_AUDIT_SCHEMA_STATEMENTS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS idle_audit_daily_budgets (
    workspace_key TEXT NOT NULL,
    utc_day TEXT NOT NULL,
    used_count INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (workspace_key, utc_day)
  )`,
  `CREATE TABLE IF NOT EXISTS idle_audit_session_activity (
    host_kind TEXT NOT NULL,
    root_session_id TEXT NOT NULL,
    last_turn_completed_at TEXT NOT NULL,
    turn_end_source TEXT NOT NULL,
    has_active_run INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (host_kind, root_session_id)
  )`,
  `CREATE TABLE IF NOT EXISTS idle_audit_outcomes (
    idempotency_key TEXT PRIMARY KEY,
    outcome TEXT NOT NULL,
    audited_at TEXT NOT NULL
  )`,
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function tableExists(db: Database.Database, name: string): boolean {
  return (
    db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1")
      .get(name) !== undefined
  );
}

export function ensureIdleAuditSchema(db: Database.Database): void {
  for (const stmt of IDLE_AUDIT_SCHEMA_STATEMENTS) {
    db.exec(stmt);
  }
}

function recordIdleAuditOutcome(args: { db: Database.Database; key: string; outcome: string; now: Date }): void {
  ensureIdleAuditSchema(args.db);
  args.db.prepare('INSERT OR IGNORE INTO idle_audit_outcomes (idempotency_key, outcome, audited_at) VALUES (?, ?, ?)').run(args.key, args.outcome, args.now.toISOString());
}

/**
 * Record an accurate turn-end timestamp (`agent_end` for OpenClaw, `stop_hook`
 * for Codex/WorkBuddy) into `idle_audit_session_activity`.
 */
export function recordIdleAuditTurnCompleted(input: RecordTurnCompletedInput): { ok: boolean; reason?: string } {
  const dbPath = resolveTrajectoryDbPath(input.workspaceDir);
  const nowIso = (input.completedAt ?? new Date()).toISOString();
  let db: Database.Database | null = null;
  try {
    if (!input.databaseFactory) {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    db = openSqliteDatabase(dbPath, {
      wal: false,
      ...(input.databaseFactory ? { factory: input.databaseFactory } : {}),
    });
    ensureIdleAuditSchema(db);
    db.prepare(
      `INSERT INTO idle_audit_session_activity (
         host_kind, root_session_id, last_turn_completed_at, turn_end_source, has_active_run, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(host_kind, root_session_id) DO UPDATE SET
         last_turn_completed_at = excluded.last_turn_completed_at,
         turn_end_source = excluded.turn_end_source,
         has_active_run = excluded.has_active_run,
         updated_at = excluded.updated_at`,
    ).run(
      input.hostKind,
      input.sessionId,
      nowIso,
      input.turnEndSource,
      input.hasActiveRun === true ? 1 : 0,
      nowIso,
    );
    return { ok: true };
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  } finally {
    if (db !== null) {
      try {
        db.close();
      } catch {
        // ignore close errors
      }
    }
  }
}

/**
 * Atomically reserve 1 daily LLM audit slot for `(workspace_key, utc_day)`
 * using a SQLite `BEGIN IMMEDIATE` transaction (W6).
 */
export function reserveIdleAuditDailyBudget(input: ReserveDailyBudgetInput): ReserveDailyBudgetResult {
  const now = input.now ?? new Date();
  const utcDay = now.toISOString().slice(0, 10);
  const updatedAt = now.toISOString();
  const workspaceKey = path.resolve(input.workspaceDir);
  const dailyLimit = Math.max(1, input.dailyLimit ?? DEFAULT_IDLE_AUDIT_DAILY_LIMIT);
  const dbPath = resolveTrajectoryDbPath(input.workspaceDir);

  let db: Database.Database | null = null;
  try {
    if (!input.databaseFactory) {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    const conn = openSqliteDatabase(dbPath, {
      wal: false,
      ...(input.databaseFactory ? { factory: input.databaseFactory } : {}),
    });
    db = conn;
    ensureIdleAuditSchema(conn);

    const tx = conn.transaction((): ReserveDailyBudgetResult => {
      const row: unknown = conn
        .prepare(
          'SELECT used_count FROM idle_audit_daily_budgets WHERE workspace_key = ? AND utc_day = ? LIMIT 1',
        )
        .get(workspaceKey, utcDay);
      const current = isRecord(row) && typeof row.used_count === 'number' ? row.used_count : 0;
      if (current >= dailyLimit) {
        return {
          reserved: false,
          workspaceKey,
          utcDay,
          usedCount: current,
          dailyLimit,
          reason: 'daily_budget_exhausted',
        };
      }
      const nextCount = current + 1;
      conn
        .prepare(
          `INSERT INTO idle_audit_daily_budgets (workspace_key, utc_day, used_count, updated_at)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(workspace_key, utc_day) DO UPDATE SET
             used_count = excluded.used_count,
             updated_at = excluded.updated_at`,
        )
        .run(workspaceKey, utcDay, nextCount, updatedAt);
      return {
        reserved: true,
        workspaceKey,
        utcDay,
        usedCount: nextCount,
        dailyLimit,
      };
    });

    return tx.immediate();
  } catch {
    return {
      reserved: false,
      workspaceKey,
      utcDay,
      usedCount: 0,
      dailyLimit,
      reason: 'db_error',
    };
  } finally {
    if (db !== null) {
      try {
        db.close();
      } catch {
        // ignore close errors
      }
    }
  }
}

interface MatchedInjectionEvent {
  readonly principleIds: readonly string[];
  readonly activationIds: readonly string[];
  readonly artifactIds: readonly string[];
  readonly eventId: string | null;
  readonly runId: string | null;
  readonly ts: string | null;
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((x): x is string => typeof x === 'string');
}

function findMatchingInjectionEvent(params: {
  readonly stateDir: string;
  readonly workspaceDir: string;
  readonly hostKind: IdleAuditHostKind;
  readonly sessionId: string;
  readonly principleId: string;
  readonly observedAt: string;
  readonly runId?: string;
  readonly turnStartedAt?: string;
}): { readonly found: MatchedInjectionEvent | null; readonly hasLogs: boolean } {
  const logsRoot = path.resolve(params.stateDir, 'logs');
  if (!fs.existsSync(logsRoot)) {
    return { found: null, hasLogs: false };
  }
  const files = fs
    .readdirSync(logsRoot)
    .filter((name) => name.startsWith('events_') && name.endsWith('.jsonl'))
    .sort()
    .reverse();

  // §7.2: reuse the workspace canonicalizer — absolute path, separator and
  // Windows case normalization; POSIX keeps its case. Host/session/time/run
  // checks below remain unchanged.
  const resolvedWorkspaceKey = canonicalizeWorkspacePath(params.workspaceDir);
  const run = nonEmptyString(params.runId);
  const start = Date.parse(params.turnStartedAt ?? '');
  const end = Date.parse(params.observedAt);
  const missing = { found: null, hasLogs: true };
  if (!Number.isFinite(end) || (!run && (params.hostKind !== 'workbuddy' || !Number.isFinite(start)))) return missing;
  let match: MatchedInjectionEvent | null = null;

  for (const name of files) {
    const filePath = path.resolve(logsRoot, name);
    if (!filePath.startsWith(logsRoot + path.sep) || path.basename(name) !== name) continue;
    const raw = fs.readFileSync(filePath, 'utf8');
    const lines = raw.split('\n').reverse();
    for (const line of lines) {
      if (line.trim().length === 0) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        continue;
      }
      if (!isRecord(parsed) || parsed.type !== 'runtime_v2_prompt_activations_injected') continue;
      const { data } = parsed;
      if (!isRecord(data)) continue;

      const evWorkspace = nonEmptyString(data.workspaceDir);
      const evSession = nonEmptyString(data.sessionId) ?? nonEmptyString(parsed.sessionId);
      const evHost = nonEmptyString(data.hostKind);
      const evRunId = nonEmptyString(data.runId);
      const evId = nonEmptyString(data.eventId);

      if (evWorkspace === null || canonicalizeWorkspacePath(evWorkspace) !== resolvedWorkspaceKey) continue;
      if (evSession !== params.sessionId) continue;
      if (evHost !== params.hostKind) continue;
      if (run && evRunId !== run) continue;
      const eventTs = nonEmptyString(parsed.ts);
      const eventMs = Date.parse(eventTs ?? '');
      if (!Number.isFinite(eventMs) || eventMs > end || (Number.isFinite(start) && eventMs < start)) continue;
      // A newer selection that dropped the principle must not resurrect an older injection.
      // Without a stable run id require a unique injection in the WorkBuddy user window.
      if (match || !evId || !evRunId || evRunId === 'unknown'
        || !isStringArray(data.principleIds) || !isStringArray(data.activationIds) || !isStringArray(data.artifactIds)
        || data.activationIds.length !== data.principleIds.length || data.artifactIds.length !== data.principleIds.length
        || data.principleIds.filter(id => id === params.principleId).length !== 1) return missing;
      match = {
        principleIds: data.principleIds, activationIds: data.activationIds, artifactIds: data.artifactIds,
        eventId: evId, runId: evRunId, ts: eventTs,
      };
      if (run) return { found: match, hasLogs: true };
    }
  }
  return { found: match, hasLogs: true };
}

function extractPrincipleVersionFromArtifactContent(args: {
  readonly contentJson: string;
  readonly id: string;
  readonly source: unknown;
  readonly artifactId: string;
}): string | null {
  try {
    const parsed: unknown = JSON.parse(args.contentJson);
    if (!isRecord(parsed) || (args.source ?? parsed.principleId) !== args.id
      || (parsed.principleId !== undefined && parsed.principleId !== args.id)) return null;
    const version = parsed.principleVersion;
    if (typeof version === 'string' && /^v?\d+$/.test(version)) return version;
    if (typeof version === 'number' && Number.isSafeInteger(version) && version >= 0) return String(version);
    // Scribe principle drafts and compiled rule artifacts are immutable pi_artifacts
    // records that do not carry a top-level principleVersion field. Never treat
    // schemaVersion as principleVersion.
    if (parsed.schemaVersion === undefined && args.artifactId.trim().length > 0) {
      const isScribeDraft = isRecord(parsed.principleDraft);
      const isRuleArtifact = typeof parsed.ruleId === 'string' && typeof parsed.ruleLineageId === 'string';
      if (isScribeDraft || isRuleArtifact) {
        return `artifact:${args.artifactId.trim()}`;
      }
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Verify that `principleId` was genuinely injected into the turn, resolve its
 * immutable `principleVersion` via `artifactIds`, and verify `activations`
 * lifecycle contains `observedAt` without overwrite (W6).
 */
export function verifyPrincipleVisibilityForAudit(
  input: VerifyPrincipleVisibilityInput,
): PrincipleVisibilityVerdict {
  const stateDir = input.stateDir ?? path.join(path.resolve(input.workspaceDir), '.pd');
  const eventLogStateDir = input.eventLogStateDir ?? path.join(path.resolve(input.workspaceDir), '.state');
  const injection = findMatchingInjectionEvent({
    stateDir: eventLogStateDir,
    workspaceDir: input.workspaceDir,
    hostKind: input.hostKind,
    sessionId: input.sessionId,
    principleId: input.principleId,
    observedAt: input.observedAt,
    ...(input.turnStartedAt ? { turnStartedAt: input.turnStartedAt } : {}),
    ...(input.runId !== undefined ? { runId: input.runId } : {}),
  });
  if (!injection.hasLogs) {
    return { verdict: 'INCONCLUSIVE', reason: 'no_logs' };
  }
  if (injection.found === null) {
    return { verdict: 'INCONCLUSIVE', reason: 'missing_injection_event' };
  }

  const idx = injection.found.principleIds.indexOf(input.principleId);
  const activationId = idx >= 0 ? injection.found.activationIds[idx] : undefined;
  const artifactId = idx >= 0 ? injection.found.artifactIds[idx] : undefined;
  if (!activationId || !artifactId) {
    return { verdict: 'INCONCLUSIVE', reason: 'missing_immutable_principle_version' };
  }

  const stateDbPath = path.join(stateDir, 'state.db');
  if (!input.stateDbFactory && !fs.existsSync(stateDbPath)) {
    return { verdict: 'INCONCLUSIVE', reason: 'missing_state_db' };
  }

  let db: Database.Database | null = null;
  try {
    db = openSqliteDatabase(stateDbPath, {
      readonly: true,
      ...(input.stateDbFactory ? { factory: input.stateDbFactory } : {}),
    });

    // 1. Resolve immutable `principleVersion` via `artifactIds` from `pi_artifacts`
    let principleVersion: string | null = null;
    if (tableExists(db, 'pi_artifacts')) {
      const artRow: unknown = db
        .prepare('SELECT content_json, source_principle_id FROM pi_artifacts WHERE artifact_id = ? LIMIT 1')
        .get(artifactId);
      if (isRecord(artRow) && typeof artRow.content_json === 'string') {
        principleVersion = extractPrincipleVersionFromArtifactContent({
          contentJson: artRow.content_json,
          id: input.principleId,
          source: artRow.source_principle_id,
          artifactId,
        });
      }
    }
    if (principleVersion === null) {
      return { verdict: 'INCONCLUSIVE', reason: 'missing_immutable_principle_version' };
    }

    // 2. Verify `activations` lifecycle covers `observedAt` without reactivation overwrite
    if (!tableExists(db, 'activations')) {
      return { verdict: 'INCONCLUSIVE', reason: 'activation_lifecycle_overwritten_or_out_of_window' };
    }
    const actRow: unknown = db
      .prepare(
        'SELECT artifact_id, activated_at, deactivated_at FROM activations WHERE activation_id = ? LIMIT 1',
      )
      .get(activationId);
    if (!isRecord(actRow) || typeof actRow.activated_at !== 'string') {
      return { verdict: 'INCONCLUSIVE', reason: 'activation_lifecycle_overwritten_or_out_of_window' };
    }
    // If `activations` was overwritten by a later reactivation for a different artifact
    // or with activated_at > observedAt, historical lifecycle cannot be proven (PRI-932 is DRAFT).
    if (actRow.artifact_id !== artifactId) {
      return { verdict: 'INCONCLUSIVE', reason: 'activation_lifecycle_overwritten_or_out_of_window' };
    }
    const observedMs = Date.parse(input.observedAt);
    const activatedMs = Date.parse(actRow.activated_at);
    if (!Number.isFinite(observedMs) || !Number.isFinite(activatedMs) || activatedMs > Date.parse(injection.found.ts ?? '')) {
      return { verdict: 'INCONCLUSIVE', reason: 'activation_lifecycle_overwritten_or_out_of_window' };
    }
    if (typeof actRow.deactivated_at === 'string') {
      const deactivatedMs = Date.parse(actRow.deactivated_at);
      if (!Number.isFinite(deactivatedMs) || observedMs >= deactivatedMs) {
        return { verdict: 'INCONCLUSIVE', reason: 'activation_lifecycle_overwritten_or_out_of_window' };
      }
    }

    return {
      verdict: 'PROVEN',
      deviationAnchor: {
        principleId: input.principleId,
        principleVersion,
        activationId,
        artifactId,
        eventId: injection.found.eventId,
      },
    };
  } catch {
    return { verdict: 'INCONCLUSIVE', reason: 'verification_error' };
  } finally {
    if (db !== null) {
      try {
        db.close();
      } catch {
        // ignore close errors
      }
    }
  }
}

interface ActivityRow {
  readonly host_kind: string;
  readonly root_session_id: string;
  readonly last_turn_completed_at: string;
  readonly turn_end_source: string;
  readonly has_active_run: number;
}

function isActivityRow(value: unknown): value is ActivityRow {
  if (!isRecord(value)) return false;
  return (
    typeof value.host_kind === 'string' &&
    typeof value.root_session_id === 'string' &&
    typeof value.last_turn_completed_at === 'string' &&
    typeof value.turn_end_source === 'string' &&
    typeof value.has_active_run === 'number'
  );
}

function isIdleHostKind(value: string): value is IdleAuditHostKind {
  return value === 'codex' || value === 'workbuddy' || value === 'openclaw';
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<{ timedOut: true } | { timedOut: false; value: T }> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve({ timedOut: true }), timeoutMs);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve({ timedOut: false, value });
      },
      (err: unknown) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

/**
 * Lightweight deterministic triage so the daily R5 LLM budget (10/day) is
 * spent first on sessions with observable verification claim mismatches (2)
 * or explicit tool failures (1), preserving recency order on ties (0).
 */
interface ScoredIdleCandidate {
  readonly priority: number;
  readonly preloadedEvidence?: readonly EvidenceRow[];
  readonly preloadedVerificationFacts?: SessionVerificationFacts;
  readonly preloadedEvidenceCoverage?: AuditEvidenceCoverage;
}

function scoreIdleCandidatePriority(
  db: Database.Database,
  candidate: IdleAuditSessionCandidate,
): ScoredIdleCandidate {
  try {
    // §7.2: display rows and deterministic facts come from ONE snapshot; the
    // facts read the bounded fact window, never the short display tail.
    const snapshot = readAuditEvidenceSnapshot(db, candidate);
    const facts = extractVerificationFacts(snapshot.factRows, { windowTruncated: snapshot.coverage.factWindowTruncated });
    // SPEC-PD-ADAPTIVE-CUE-ENGINE-001 §7.1: priority comes from deterministic
    // evidence facts, top-down (unresolved failure → stale → not observed),
    // never from assistant wording. Risk only affects audit opportunity; a
    // test failure alone does not prove a deviation.
    const priority =
      facts.latestTestOutcome === 'failed' ||
        facts.staleAfterEdit ||
        facts.editWithoutObservedTest
        ? 2
        : facts.hasToolFailure ||
            facts.editWithoutPriorReadObserved ||
            facts.broadMultiFileEditObserved ||
            (facts.fileReadRelationComplete && facts.editedWithoutSuccessfulReadPaths.length > 0)
          ? 1
          : 0;
    return {
      priority,
      preloadedEvidence: snapshot.displayRows,
      preloadedVerificationFacts: facts,
      preloadedEvidenceCoverage: snapshot.coverage,
    };
  } catch {
    // A legacy/incomplete schema or a single unreadable session must not abort
    // the whole candidate scan; keep it eligible at the base priority.
    return { priority: 0 };
  }
}

function withPreloadedEvidence(
  candidate: IdleAuditSessionCandidate,
  score: ScoredIdleCandidate,
): IdleAuditSessionCandidate {
  if (score.preloadedEvidence === undefined || score.preloadedVerificationFacts === undefined) {
    return candidate;
  }
  return {
    ...candidate,
    preloadedEvidence: score.preloadedEvidence,
    preloadedVerificationFacts: score.preloadedVerificationFacts,
    ...(score.preloadedEvidenceCoverage ? { preloadedEvidenceCoverage: score.preloadedEvidenceCoverage } : {}),
  };
}

function findNextEligibleIdleSession(params: {
  readonly db: Database.Database;
  readonly workspaceDir: string;
  readonly minTurns: number;
  readonly idleCutoffIso: string;
  readonly excludeIdempotencyKeys?: ReadonlySet<string>;
}): IdleAuditSessionCandidate | null {
  if (!tableExists(params.db, 'idle_audit_session_activity')) return null;

  const eligibleRows: {
    host_kind: string;
    root_session_id: string;
    last_turn_completed_at: string;
    turn_end_source: string;
    has_active_run: number;
  }[] = [];
  const batchSize = 20;
  const maxScannedRows = 200;
  let offset = 0;
  while (offset < maxScannedRows) {
    const rawRows: unknown = params.db
      .prepare(
        `SELECT host_kind, root_session_id, last_turn_completed_at, turn_end_source, has_active_run
         FROM idle_audit_session_activity
         WHERE has_active_run = 0
           AND last_turn_completed_at <= ?
         ORDER BY last_turn_completed_at DESC
         LIMIT ? OFFSET ?`,
      )
      .all(params.idleCutoffIso, batchSize, offset);
    const batch = Array.isArray(rawRows) ? rawRows.filter(isActivityRow) : [];
    eligibleRows.push(...batch);
    if (batch.length < batchSize) break;
    offset += batchSize;
  }

  const eligible: IdleAuditSessionCandidate[] = [];
  for (const row of eligibleRows) {
    if (!isIdleHostKind(row.host_kind)) continue;
    const authz = readSourceMaterialAuthorization({
      workspaceDir: params.workspaceDir,
      hostKind: row.host_kind,
    });
    if (authz.status !== 'authorized') continue;

    // Count total turns & latest observation id for this (host_kind, session_id)
    let turnCount = 0;
    let lastObservationId = '';
    let rolloutIdentity = `${row.host_kind}:${row.root_session_id}`;
    let latestObservedAt = '';

    if (row.host_kind === 'openclaw' && tableExists(params.db, 'user_turns')) {
      const stat: unknown = params.db
        .prepare('SELECT COUNT(*) AS n, MAX(id) AS max_id, MAX(created_at) AS latest_at FROM user_turns WHERE session_id = ?')
        .get(row.root_session_id);
      if (isRecord(stat) && typeof stat.n === 'number') {
        turnCount = stat.n;
        lastObservationId = typeof stat.max_id === 'number' ? `ut:${stat.max_id}` : '';
        latestObservedAt = typeof stat.latest_at === 'string' ? stat.latest_at : '';
      }
    } else if (tableExists(params.db, 'governance_observations')) {
      const stat: unknown = params.db
        .prepare(
          `SELECT COUNT(*) AS n, MAX(id) AS max_id, MAX(rollout_identity) AS rollout_id, MAX(observed_at) AS latest_at
           FROM governance_observations
           WHERE host_kind = ?
             AND root_session_id = ?
             AND kind IN ('user_turn', 'assistant_turn')
             AND retention_class IN ('operational', 'promoted')`,
        )
        .get(row.host_kind, row.root_session_id);
      if (isRecord(stat) && typeof stat.n === 'number') {
        turnCount = stat.n;
        lastObservationId = typeof stat.max_id === 'number' ? `go:${stat.max_id}` : '';
        latestObservedAt = typeof stat.latest_at === 'string' ? stat.latest_at : '';
        if (typeof stat.rollout_id === 'string' && stat.rollout_id.length > 0) {
          rolloutIdentity = stat.rollout_id;
        }
      }
    }

    if (turnCount < params.minTurns || lastObservationId.length === 0) continue;
    // A newer source-material observation after the recorded turn completion
    // means the session became active again; the stale agent_end/stop fact must
    // not make it audit-eligible.
    if (latestObservedAt.length > 0 && latestObservedAt > row.last_turn_completed_at) continue;

    const idempotencyKey = `idle_audit:${row.host_kind}:${row.root_session_id}:${lastObservationId}`;
    if (params.excludeIdempotencyKeys?.has(idempotencyKey)) continue;
    if (tableExists(params.db, 'governance_signal_admissions')) {
      const exists: unknown = params.db
        .prepare('SELECT 1 FROM governance_signal_admissions WHERE logical_observation_key = ? LIMIT 1')
        .get(idempotencyKey);
      if (exists !== undefined) continue;
    }
    if (tableExists(params.db, 'idle_audit_outcomes')) {
      const audited: unknown = params.db.prepare('SELECT 1 FROM idle_audit_outcomes WHERE idempotency_key = ? LIMIT 1').get(idempotencyKey);
      if (audited !== undefined) continue;
    }

    eligible.push({
      hostKind: row.host_kind,
      sessionId: row.root_session_id,
      rolloutIdentity,
      turnCount,
      lastObservationId,
      lastTurnCompletedAt: row.last_turn_completed_at,
      turnEndSource: row.turn_end_source,
    });
  }
  const [first, ...rest] = eligible;
  if (!first) return null;
  if (rest.length === 0) return withPreloadedEvidence(first, scoreIdleCandidatePriority(params.db, first));

  let best: IdleAuditSessionCandidate = first;
  let bestScore = scoreIdleCandidatePriority(params.db, best);
  if (bestScore.priority < 2) {
    for (const next of rest) {
      const nextScore = scoreIdleCandidatePriority(params.db, next);
      if (nextScore.priority > bestScore.priority) {
        best = next;
        bestScore = nextScore;
        if (bestScore.priority >= 2) break;
      }
    }
  }
  // Only the winning candidate keeps its scored evidence/facts; discarded
  // candidates' arrays fall out of scope instead of being retained.
  return withPreloadedEvidence(best, bestScore);
}

interface EffectiveIdleAuditLimits {
  readonly dailyLimit: number;
  readonly minTurns: number;
  readonly idleThresholdMs: number;
  readonly auditTimeoutMs: number;
  readonly maxSessionsPerCycle: number;
}

interface IdleAuditStepParams {
  readonly input: RunIdleTurnAuditCycleInput;
  readonly auditor: IdleTurnAuditor;
  readonly limits: EffectiveIdleAuditLimits;
  readonly now: Date;
  readonly excludeIdempotencyKeys?: ReadonlySet<string>;
}

async function runSingleIdleTurnAuditStep(
  params: IdleAuditStepParams,
): Promise<RunIdleTurnAuditCycleReport> {
  const { input, limits, now } = params;
  const {minTurns} = limits;
  const idleCutoffIso = new Date(now.getTime() - limits.idleThresholdMs).toISOString();
  const timeoutMs = limits.auditTimeoutMs;
  const dbPath = resolveTrajectoryDbPath(input.workspaceDir);

  if (!input.databaseFactory && !fs.existsSync(dbPath)) {
    return {
      ok: true,
      auditedSessions: 0,
      admittedInboxCandidates: 0,
      inconclusiveCount: 0,
      timedOutCount: 0,
      budgetReserved: false,
      skippedReason: 'trajectory_db_absent',
    };
  }

  let candidate: IdleAuditSessionCandidate | null;
  let readDb: Database.Database | null = null;
  try {
    readDb = openSqliteDatabase(dbPath, {
      readonly: true,
      ...(input.databaseFactory ? { factory: input.databaseFactory } : {}),
    });
    candidate = findNextEligibleIdleSession({
      db: readDb,
      workspaceDir: input.workspaceDir,
      minTurns,
      idleCutoffIso,
      ...(params.excludeIdempotencyKeys !== undefined
        ? { excludeIdempotencyKeys: params.excludeIdempotencyKeys }
        : {}),
    });
  } catch {
    return {
      ok: false,
      auditedSessions: 0,
      admittedInboxCandidates: 0,
      inconclusiveCount: 0,
      timedOutCount: 0,
      budgetReserved: false,
      skippedReason: 'trajectory_read_error',
    };
  } finally {
    if (readDb !== null) {
      try {
        readDb.close();
      } catch {
        // ignore close errors
      }
    }
  }

  if (candidate === null) {
    return {
      ok: true,
      auditedSessions: 0,
      admittedInboxCandidates: 0,
      inconclusiveCount: 0,
      timedOutCount: 0,
      budgetReserved: false,
      skippedReason: 'no_eligible_idle_session',
    };
  }

  // Reserve 1 atomic daily budget slot BEFORE calling the LLM (W6: timeouts still bill 1 unit)
  const reservation = reserveIdleAuditDailyBudget({
    workspaceDir: input.workspaceDir,
    dailyLimit: limits.dailyLimit,
    now,
    ...(input.databaseFactory ? { databaseFactory: input.databaseFactory } : {}),
  });
  if (!reservation.reserved) {
    return {
      ok: true,
      auditedSessions: 0,
      admittedInboxCandidates: 0,
      inconclusiveCount: 0,
      timedOutCount: 0,
      budgetReserved: false,
      skippedReason: reservation.reason ?? 'daily_budget_exhausted',
    };
  }

  const idempotencyKey = `idle_audit:${candidate.hostKind}:${candidate.sessionId}:${candidate.lastObservationId}`;
  const finish = (outcome: string, ok = true): RunIdleTurnAuditCycleReport => {
    let outcomeDb: Database.Database | null = null;
    try {
      outcomeDb = openSqliteDatabase(dbPath, {
        wal: false,
        ...(input.databaseFactory ? { factory: input.databaseFactory } : {}),
      });
      recordIdleAuditOutcome({ db: outcomeDb, key: idempotencyKey, outcome, now });
    } catch {
      ok = false;
      outcome = 'outcome_write_error';
    } finally {
      outcomeDb?.close();
    }
    return {
      ok, auditedSessions: 1, admittedInboxCandidates: 0, budgetReserved: true, idempotencyKey,
      timedOutCount: outcome === 'timeout' ? 1 : 0,
      inconclusiveCount: outcome.startsWith('inconclusive:') ? 1 : 0,
      ...(outcome === 'no_finding' ? {} : { skippedReason: outcome === 'timeout' ? 'audit_timeout' : outcome }),
    };
  };

  let finding: IdleAuditLlmFinding | null;
  try {
    const raced = await withTimeout(params.auditor(candidate), timeoutMs);
    if (raced.timedOut) return finish('timeout');
    finding = raced.value;
  } catch {
    return finish('auditor_error', false);
  }
  if (!finding) return finish('invalid_output', false);
  if (finding.failure === 'no_evidence' || finding.failure === 'no_active_principles' || finding.failure === 'missing_injection_event') {
    return finish('inconclusive:' + finding.failure);
  }
  if (finding.failure) return finish(finding.failure, finding.failure === 'timeout');
  if (finding.detected === false) return finish('no_finding');
  if (finding.detected !== true || !finding.principleId || !finding.observedAt) return finish('invalid_output', false);

  // W6: Verify real prompt injection + immutable principleVersion + activation lifecycle
  const visibility = verifyPrincipleVisibilityForAudit({
    workspaceDir: input.workspaceDir,
    ...(input.stateDir !== undefined ? { stateDir: input.stateDir } : {}),
    ...(input.eventLogStateDir !== undefined ? { eventLogStateDir: input.eventLogStateDir } : {}),
    hostKind: candidate.hostKind,
    sessionId: candidate.sessionId,
    principleId: finding.principleId,
    observedAt: finding.observedAt,
    ...(finding.turnStartedAt ? { turnStartedAt: finding.turnStartedAt } : {}),
    ...(finding.runId !== undefined ? { runId: finding.runId } : {}),
    ...(input.stateDbFactory ? { stateDbFactory: input.stateDbFactory } : {}),
  });

  if (visibility.verdict !== 'PROVEN') {
    return finish('inconclusive:' + visibility.reason);
  }

  // Re-check source-material authorization immediately before persisting the
  // audit result. Consent may have been revoked while the LLM audit was in
  // flight; the last pre-audit check is not a write-time authorization proof.
  const authorizationAtWrite = readSourceMaterialAuthorization({
    workspaceDir: input.workspaceDir,
    hostKind: candidate.hostKind,
  });
  if (authorizationAtWrite.status !== 'authorized') {
    return finish('authorization_blocked:' + authorizationAtWrite.reason);
  }

  // Write Inbox-only candidate into governance_signal_admissions (never pain_events)
  let writeDb: Database.Database | null = null;
  try {
    writeDb = openSqliteDatabase(dbPath, {
      wal: false,
      ...(input.databaseFactory ? { factory: input.databaseFactory } : {}),
    });
    if (!tableExists(writeDb, 'governance_signal_admissions')) {
      return {
        ok: false,
        auditedSessions: 1,
        admittedInboxCandidates: 0,
        inconclusiveCount: 0,
        timedOutCount: 0,
        budgetReserved: true,
        skippedReason: 'gsa_table_absent',
        idempotencyKey,
      };
    }

    const nowIso = now.toISOString();
    const payload = {
      signalKind: 'idle_audit_deviation',
      excerpt: finding.excerpt ?? `Suspected deviation from principle ${finding.principleId}`,
      confidence: typeof finding.confidence === 'number' ? finding.confidence : 0.65,
      reasoning: finding.reasoning ?? null,
      deviationAnchor: visibility.deviationAnchor,
      observedAt: finding.observedAt,
      auditedAt: nowIso,
    };

    const inserted = writeDb
      .prepare(
        `INSERT OR IGNORE INTO governance_signal_admissions (
           host_kind,
           logical_observation_key,
           rollout_identity,
           root_session_id,
           signal_kind,
           decision,
           canonical_pain_id,
           diagnostician_task_id,
           rule_version,
           reason,
           task_payload_json,
           created_at,
           updated_at
         ) VALUES (?, ?, ?, ?, 'idle_audit_deviation', 'inbox_candidate', NULL, NULL, NULL, 'idle_turn_audit_deviation', ?, ?, ?)`,
      )
      .run(
        candidate.hostKind,
        idempotencyKey,
        candidate.rolloutIdentity,
        candidate.sessionId,
        JSON.stringify(payload),
        nowIso,
        nowIso,
      );

    recordIdleAuditOutcome({ db: writeDb, key: idempotencyKey, outcome: 'inbox_candidate', now });
    return {
      ok: true,
      auditedSessions: 1,
      admittedInboxCandidates: inserted.changes,
      inconclusiveCount: 0,
      timedOutCount: 0,
      budgetReserved: true,
      idempotencyKey,
    };
  } finally {
    if (writeDb !== null) {
      try {
        writeDb.close();
      } catch {
        // ignore close errors
      }
    }
  }
}

/**
 * Run one bounded Idle Turn Audit cycle (by default at most 1 eligible idle
 * session per worker tick, zero new background daemons). `maxSessionsPerCycle`
 * (workspace config or explicit override, clamped 1..5) allows draining a
 * small backlog in the same tick while still respecting the atomic daily
 * budget and stopping when no more eligible candidates remain.
 */
export async function runIdleTurnAuditCycle(
  input: RunIdleTurnAuditCycleInput,
): Promise<RunIdleTurnAuditCycleReport> {
  if (input.auditor === null) {
    return {
      ok: true,
      auditedSessions: 0,
      admittedInboxCandidates: 0,
      inconclusiveCount: 0,
      timedOutCount: 0,
      budgetReserved: false,
      skippedReason: 'llm_not_configured',
    };
  }

  const now = input.now ?? new Date();
  const config = resolveIdleAuditConfig(input.workspaceDir);
  const limits: EffectiveIdleAuditLimits = {
    // Explicit caller values keep their historical bounds; config values are
    // clamped in resolveIdleAuditConfig before reaching here.
    dailyLimit: input.dailyLimit !== undefined ? Math.max(1, input.dailyLimit) : config.dailyLimit,
    minTurns: input.minTurns !== undefined ? Math.max(1, input.minTurns) : config.minTurns,
    idleThresholdMs:
      input.idleThresholdMs !== undefined ? Math.max(0, input.idleThresholdMs) : config.idleThresholdMs,
    auditTimeoutMs:
      input.auditTimeoutMs !== undefined ? Math.max(100, input.auditTimeoutMs) : config.auditTimeoutMs,
    maxSessionsPerCycle:
      input.maxSessionsPerCycle !== undefined
        ? clampConfigNumber({
            value: input.maxSessionsPerCycle,
            fallback: config.maxSessionsPerCycle,
            min: 1,
            max: 5,
            integer: true,
          })
        : config.maxSessionsPerCycle,
  };

  const first = await runSingleIdleTurnAuditStep({
    input,
    auditor: input.auditor,
    limits,
    now,
  });
  if (limits.maxSessionsPerCycle <= 1 || first.auditedSessions === 0) return first;

  const totals = {
    ok: first.ok,
    auditedSessions: first.auditedSessions,
    admittedInboxCandidates: first.admittedInboxCandidates,
    inconclusiveCount: first.inconclusiveCount,
    timedOutCount: first.timedOutCount,
    budgetReserved: first.budgetReserved,
  };
  let {skippedReason} = first;
  let {idempotencyKey} = first;
  const excludeIdempotencyKeys = new Set<string>();
  if (first.idempotencyKey !== undefined) excludeIdempotencyKeys.add(first.idempotencyKey);

  for (let index = 1; index < limits.maxSessionsPerCycle; index += 1) {
    const step = await runSingleIdleTurnAuditStep({
      input,
      auditor: input.auditor,
      limits,
      now,
      excludeIdempotencyKeys,
    });
    const { skippedReason: stepSkippedReason, idempotencyKey: stepIdempotencyKey } = step;
    if (step.auditedSessions === 0) {
      totals.ok = totals.ok && step.ok;
      if (!step.ok && stepSkippedReason !== undefined) {
        skippedReason = stepSkippedReason;
      }
      break;
    }
    totals.ok = totals.ok && step.ok;
    totals.auditedSessions += step.auditedSessions;
    totals.admittedInboxCandidates += step.admittedInboxCandidates;
    totals.inconclusiveCount += step.inconclusiveCount;
    totals.timedOutCount += step.timedOutCount;
    totals.budgetReserved = totals.budgetReserved || step.budgetReserved;
    if (stepSkippedReason !== undefined && (!step.ok || skippedReason === undefined)) {
      skippedReason = stepSkippedReason;
    }
    if (stepIdempotencyKey !== undefined) {
      idempotencyKey = stepIdempotencyKey;
      excludeIdempotencyKeys.add(stepIdempotencyKey);
    }
  }

  return {
    ...totals,
    ...(skippedReason !== undefined ? { skippedReason } : {}),
    ...(idempotencyKey !== undefined ? { idempotencyKey } : {}),
  };
}

export interface IdleTurnAuditEffectivenessInput {
  readonly workspaceDir: string;
  readonly windowDays?: number;
  readonly now?: Date;
  readonly databaseFactory?: ObservationDatabaseFactory;
}

export interface IdleTurnAuditHostBreakdown {
  readonly admitted: number;
  readonly approved: number;
  readonly acknowledged: number;
  readonly dismissed: number;
  readonly pending: number;
}

export interface IdleTurnAuditEffectivenessReport {
  readonly ok: true;
  readonly windowDays: number;
  readonly windowStartIso: string;
  readonly windowEndIso: string;
  readonly auditedSessionsTotal: number;
  readonly outcomes: {
    readonly inboxCandidate: number;
    readonly noDeviation: number;
    readonly inconclusive: number;
    readonly timedOut: number;
    readonly other: number;
  };
  readonly budgetUsedInWindow: number;
  readonly inbox: {
    readonly totalAdmitted: number;
    readonly approved: number;
    readonly acknowledged: number;
    readonly dismissed: number;
    readonly pending: number;
    readonly expiredOrRevoked: number;
  };
  readonly ownerAcceptanceRate: number | null;
  readonly byHost: {
    readonly openclaw: IdleTurnAuditHostBreakdown;
    readonly codex: IdleTurnAuditHostBreakdown;
    readonly workbuddy: IdleTurnAuditHostBreakdown;
  };
}

function emptyHostBreakdown(): {
  admitted: number;
  approved: number;
  acknowledged: number;
  dismissed: number;
  pending: number;
} {
  return { admitted: 0, approved: 0, acknowledged: 0, dismissed: 0, pending: 0 };
}

/**
 * Summarize R5 Idle Turn Audit effectiveness over a bounded lookback window
 * (default 7 days): sessions audited, outcome mix, budget consumed, Pain Inbox
 * dispositions, and owner acceptance rate (null when zero items reviewed).
 */
export function summarizeIdleTurnAuditEffectiveness(
  input: IdleTurnAuditEffectivenessInput,
): IdleTurnAuditEffectivenessReport {
  const now = input.now ?? new Date();
  const windowDays = Math.max(1, Math.min(90, Math.floor(input.windowDays ?? 7)));
  const windowStart = new Date(now.getTime() - windowDays * 24 * 60 * 60 * 1000);
  const windowStartIso = windowStart.toISOString();
  const windowEndIso = now.toISOString();
  const budgetStart = new Date(now.getTime() - (windowDays - 1) * 24 * 60 * 60 * 1000);
  const windowStartDay = budgetStart.toISOString().slice(0, 10);
  const windowEndDay = windowEndIso.slice(0, 10);

  const outcomes = {
    inboxCandidate: 0,
    noDeviation: 0,
    inconclusive: 0,
    timedOut: 0,
    other: 0,
  };
  const inbox = {
    totalAdmitted: 0,
    approved: 0,
    acknowledged: 0,
    dismissed: 0,
    pending: 0,
    expiredOrRevoked: 0,
  };
  const byHost = {
    openclaw: emptyHostBreakdown(),
    codex: emptyHostBreakdown(),
    workbuddy: emptyHostBreakdown(),
  };
  let auditedSessionsTotal = 0;
  let budgetUsedInWindow = 0;

  const dbPath = resolveTrajectoryDbPath(input.workspaceDir);
  if (!input.databaseFactory && !fs.existsSync(dbPath)) {
    return {
      ok: true,
      windowDays,
      windowStartIso,
      windowEndIso,
      auditedSessionsTotal,
      outcomes,
      budgetUsedInWindow,
      inbox,
      ownerAcceptanceRate: null,
      byHost,
    };
  }

  let db: Database.Database | null = null;
  try {
    const conn = openSqliteDatabase(dbPath, {
      readonly: true,
      ...(input.databaseFactory ? { factory: input.databaseFactory } : {}),
    });
    db = conn;

    if (tableExists(conn, 'idle_audit_outcomes')) {
      const rows: unknown = conn
        .prepare(
          `SELECT outcome, COUNT(*) AS n
           FROM idle_audit_outcomes
           WHERE audited_at >= ? AND audited_at <= ?
           GROUP BY outcome`,
        )
        .all(windowStartIso, windowEndIso);
      if (Array.isArray(rows)) {
        for (const r of rows) {
          if (!isRecord(r) || typeof r.outcome !== 'string' || typeof r.n !== 'number') continue;
          auditedSessionsTotal += r.n;
          if (r.outcome === 'inbox_candidate') outcomes.inboxCandidate += r.n;
          else if (r.outcome === 'no_deviation' || r.outcome === 'no_finding') outcomes.noDeviation += r.n;
          else if (r.outcome === 'inconclusive' || r.outcome.startsWith('inconclusive:')) outcomes.inconclusive += r.n;
          else if (r.outcome === 'timed_out' || r.outcome === 'timeout') outcomes.timedOut += r.n;
          else outcomes.other += r.n;
        }
      }
    }

    if (tableExists(conn, 'idle_audit_daily_budgets')) {
      const workspaceKey = path.resolve(input.workspaceDir);
      const row: unknown = conn
        .prepare(
          `SELECT COALESCE(SUM(used_count), 0) AS total_used
           FROM idle_audit_daily_budgets
           WHERE workspace_key = ? AND utc_day >= ? AND utc_day <= ?`,
        )
        .get(workspaceKey, windowStartDay, windowEndDay);
      if (isRecord(row) && typeof row.total_used === 'number') {
        budgetUsedInWindow = row.total_used;
      }
    }

    if (tableExists(conn, 'governance_signal_admissions')) {
      const rows: unknown = conn
        .prepare(
          `SELECT host_kind, decision, COUNT(*) AS n
           FROM governance_signal_admissions
           WHERE signal_kind = 'idle_audit_deviation'
             AND created_at >= ? AND created_at <= ?
           GROUP BY host_kind, decision`,
        )
        .all(windowStartIso, windowEndIso);
      if (Array.isArray(rows)) {
        for (const r of rows) {
          if (
            !isRecord(r) ||
            typeof r.host_kind !== 'string' ||
            typeof r.decision !== 'string' ||
            typeof r.n !== 'number'
          ) {
            continue;
          }
          const { n } = r;
          inbox.totalAdmitted += n;
          const hostBucket = isIdleHostKind(r.host_kind) ? byHost[r.host_kind] : null;
          if (hostBucket !== null) hostBucket.admitted += n;

          if (r.decision === 'inbox_approved' || r.decision === 'admitted') {
            inbox.approved += n;
            if (hostBucket !== null) hostBucket.approved += n;
          } else if (r.decision === 'acknowledged_observation') {
            inbox.acknowledged += n;
            if (hostBucket !== null) hostBucket.acknowledged += n;
          } else if (r.decision === 'inbox_dismissed') {
            inbox.dismissed += n;
            if (hostBucket !== null) hostBucket.dismissed += n;
          } else if (r.decision === 'inbox_candidate' || r.decision === 'inbox_approving') {
            inbox.pending += n;
            if (hostBucket !== null) hostBucket.pending += n;
          } else {
            inbox.expiredOrRevoked += n;
          }
        }
      }
    }
  } finally {
    if (db !== null) {
      try {
        db.close();
      } catch {
        // ignore close errors
      }
    }
  }

  const reviewedCount = inbox.approved + inbox.acknowledged + inbox.dismissed;
  const ownerAcceptanceRate =
    reviewedCount > 0
      ? Math.round(((inbox.approved + inbox.acknowledged) / reviewedCount) * 10000) / 10000
      : null;

  return {
    ok: true,
    windowDays,
    windowStartIso,
    windowEndIso,
    auditedSessionsTotal,
    outcomes,
    budgetUsedInWindow,
    inbox,
    ownerAcceptanceRate,
    byHost,
  };
}
