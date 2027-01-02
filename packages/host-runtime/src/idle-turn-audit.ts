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
 *      (default 10 calls / workspace / UTC day). Timeouts keep the
 *      1 consumed unit (never refunded or double-charged).
 */

import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import type Database from 'better-sqlite3';
import { openSqliteDatabase } from './workspace-database.js';
import { resolveTrajectoryDbPath } from '@principles/core/runtime/storage-paths';
import { readSourceMaterialAuthorization } from './source-material-authorization.js';
import { withCurrentConversationConsentGeneration } from './conversation-ingestion/consent.js';
import type { ObservationDatabaseFactory } from './governance-observation-store.js';
import {
  readAuditEvidenceSnapshot,
  canNativeCodexReceiptPrecedeObservation,
  hasUnprovenOpenClawReceiptAssociation,
  type AuditEvidenceCoverage,
  type EvidenceRow,
} from './idle-audit-evidence.js';
import { extractVerificationFacts, type SessionVerificationFacts } from './verification-evidence-facts.js';
import { loadPdConfigForPlugin } from './pd-config.js';
import {
  detectIntentConflict,
  ensureIntentProposalSchema,
  recordImplicitIntentObservation,
  type IntentConflictDetection,
} from './intent-proposal-capture.js';
import { canonicalizeWorkspacePath } from './product-telemetry/workspace-scope.js';
import type { IntentDocSections } from '@principles/core/runtime';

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
  /** Internal observation identity; reserve its exclusive execution right together with budget. */
  readonly claim?: { readonly key: string; readonly token: string; readonly consumeBudget?: boolean; readonly priority?: 0|1|2; readonly candidate?: IdleAuditSessionCandidate; readonly minTurns?:number; readonly idleCutoffIso?:string };
  readonly databaseFactory?: ObservationDatabaseFactory;
}

export interface ReserveDailyBudgetResult {
  readonly reserved: boolean;
  readonly workspaceKey: string;
  readonly utcDay: string;
  readonly usedCount: number;
  readonly dailyLimit: number;
  readonly reason?: 'daily_budget_exhausted' | 'db_error' | 'already_audited' | 'observation_replaced';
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
        | 'injection_association_unproven'
        | 'missing_state_db'
        | 'missing_immutable_principle_version'
        | 'activation_lifecycle_overwritten_or_out_of_window'
        | 'verification_error';
    };

export type IdleAuditPrincipleVerdict =
  | 'followed'
  | 'violated'
  | 'not_applicable'
  | 'uncertain';

export type IdleAuditUncertainReasonCode =
  | 'display_window_truncated'
  | 'model_omitted'
  | 'invalid_anchor'
  | 'user_row_anchor'
  | 'invalid_verdict';

export interface IdleAuditPrincipleJudgment {
  readonly principleId: string;
  readonly verdict: IdleAuditPrincipleVerdict;
  readonly reasonCode?: IdleAuditUncertainReasonCode;
  readonly evidenceIndex?: number;
  readonly observedAt?: string;
  readonly runId?: string;
  readonly turnStartedAt?: string;
  readonly excerpt?: string;
  readonly confidence?: number;
  readonly reasoning?: string;
}

export interface SessionInjectionEvent {
  readonly principleIds: readonly string[];
  readonly activationIds: readonly string[];
  readonly artifactIds: readonly string[];
  readonly eventId: string | null;
  readonly runId: string | null;
  readonly ts: string | null;
  readonly selectionPolicy: string | null;
  readonly arraysValid: boolean;
  /** SPEC-PD-INTENT-ACTIVATION-V2-001 §4.5: contemporaneous intent injection proof. */
  readonly intentInjected?: boolean;
  readonly intentDocHash?: string;
  readonly intentSectionCount?: number;
  readonly intentDelivery?: { lang: 'zh-CN' | 'en'; blockDigest: string; completeSections: readonly string[]; final: boolean };
}

export interface SessionInjectionContext {
  readonly hasLogs: boolean;
  readonly events: readonly SessionInjectionEvent[];
  readonly injectedPrincipleIds: ReadonlySet<string> | null;
  readonly routingMode: string;
}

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
  readonly preloadedInjectionContext?: SessionInjectionContext;
}

export interface IdleAuditSessionCandidate {
  readonly hostKind: IdleAuditHostKind;
  readonly sessionId: string;
  readonly rolloutIdentity: string;
  readonly turnCount: number;
  readonly lastObservationId: string;
  readonly lastTurnCompletedAt: string;
  readonly turnEndSource: string;
  readonly candidatePriority?: 0 | 1 | 2;
  /** Optional read-only cache from candidate scoring (winner only); avoids re-reading trajectory.db. */
  readonly preloadedEvidence?: readonly EvidenceRow[];
  /** Optional read-only cache paired with `preloadedEvidence`. */
  readonly preloadedVerificationFacts?: SessionVerificationFacts;
  /** Display/fact window coverage paired with the preloaded evidence snapshot. */
  readonly preloadedEvidenceCoverage?: AuditEvidenceCoverage;
  readonly preloadedInjectionContext?: SessionInjectionContext;
}

export type IdleAuditIntentVerdict = 'aligned' | 'drifted' | 'not_applicable' | 'uncertain';

export interface IdleAuditIntentVerdictFinding {
  readonly verdict: IdleAuditIntentVerdict;
  readonly sectionKeys: readonly (keyof IntentDocSections)[];
  readonly reasonCode?: string;
  readonly intentDocHash: string;
  /** Native output/audit intersection; not proof of model receipt. */
  readonly coverage?: { lang: 'zh-CN' | 'en'; eventId: string; runId: string; sectionKeys: readonly (keyof IntentDocSections)[] };
}

export interface IdleAuditIntentPreferenceCandidate {
  readonly sectionKey: keyof IntentDocSections;
  readonly normalizedStatement: string;
}

export interface IdleAuditLlmFinding {
  readonly judgments?: readonly IdleAuditPrincipleJudgment[];
  readonly intentVerdict?: IdleAuditIntentVerdictFinding;
  readonly intentPreferenceCandidate?: IdleAuditIntentPreferenceCandidate;
  readonly failure?:
    | 'invalid_output'
    | 'llm_failed'
    | 'timeout'
    | 'no_evidence'
    | 'no_active_principles'
    | 'missing_injection_event'
    | 'injection_association_unproven'
    | 'ledger_unavailable'
    | 'evidence_read_error'
    | 'injection_log_read_error'
    | 'intent_read_error'
    | 'model_unavailable'
    | 'provider_rate_limited'
    | 'provider_unavailable'
    | 'provider_failed'
    | 'adapter_cancelled'
    | 'execution_unknown'
    | 'adapter_failed';
  readonly completionUnconfirmed?:true;
}

export function isDisplayWindowTruncatedEffective(
  coverage: AuditEvidenceCoverage | undefined,
): boolean {
  return (
    coverage === undefined ||
    coverage.displayWindowTruncated === true ||
    coverage.omittedBetweenFirstGoalAndTail === null ||
    coverage.omittedBetweenFirstGoalAndTail > 0 ||
    coverage.firstUserGoal === 'unavailable'
  );
}

export interface IdleAuditExecution {
  readonly deadline: number;
  readonly onAdapterStart: (localTimeoutMs?:number) => boolean;
  readonly registerCancel: (cancel:()=>void) => void;
  readonly onTransport: (event: 'attempt' | 'unobservable') => void;
  readonly remainingMs: () => number;
}
export type IdleAuditPreparation =
  | {readonly kind:'local'; readonly finding: IdleAuditLlmFinding }
  | {readonly kind:'dispatch'; readonly invoke: (execution: IdleAuditExecution) => Promise<IdleAuditLlmFinding | null> };
export type IdleTurnAuditor = ((candidate: IdleAuditSessionCandidate) => Promise<IdleAuditLlmFinding | null>) & {
  /** Local-only checks/context assembly; never reserves or dispatches an adapter. */
  readonly prepare?: (candidate: IdleAuditSessionCandidate) => Promise<IdleAuditPreparation>;
};

export interface RunIdleTurnAuditCycleInput {
  readonly workspaceDir: string;
  readonly stateDir?: string;
  readonly eventLogStateDir?: string;
  readonly auditor: IdleTurnAuditor | null;
  readonly auditorReadiness?:'disabled'|'needs_setup'|'config_malformed';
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
  readonly budgetReservations?: number;
  readonly adapterStarts?: number | null;
  readonly transportAttempts?: number | null;
  readonly effectiveJudgmentSessions?: number;
  readonly executionStage?: 'preflight' | 'reserved' | 'adapter_starting' | 'transport_observed' | 'completed' | 'completion_unconfirmed';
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
  `CREATE TABLE IF NOT EXISTS idle_audit_principle_verdicts (
    idempotency_key TEXT NOT NULL,
    principle_id TEXT NOT NULL,
    host_kind TEXT NOT NULL,
    session_id TEXT NOT NULL,
    routing_mode TEXT NOT NULL DEFAULT 'unknown',
    candidate_priority INTEGER NOT NULL DEFAULT 0 CHECK (candidate_priority IN (0, 1, 2)),
    display_window_truncated INTEGER NOT NULL DEFAULT 0 CHECK (display_window_truncated IN (0, 1)),
    verdict TEXT NOT NULL CHECK (verdict IN ('followed', 'violated', 'not_applicable', 'uncertain')),
    reason_code TEXT,
    evidence_observed_at TEXT,
    confidence REAL CHECK (confidence IS NULL OR (confidence >= 0.0 AND confidence <= 1.0)),
    visibility_verdict TEXT,
    audited_at TEXT NOT NULL,
    PRIMARY KEY (idempotency_key, principle_id)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_idle_audit_verdicts_audited_at
    ON idle_audit_principle_verdicts (audited_at)`,
  `CREATE TABLE IF NOT EXISTS idle_audit_intent_verdicts (
    idempotency_key TEXT PRIMARY KEY,
    host_kind TEXT NOT NULL CHECK (host_kind IN ('openclaw', 'codex', 'workbuddy')),
    session_id TEXT NOT NULL,
    intent_doc_hash TEXT NOT NULL,
    verdict TEXT NOT NULL CHECK (verdict IN ('aligned', 'drifted', 'not_applicable', 'uncertain')),
    section_keys_json TEXT NOT NULL,
    reason_code TEXT,
    display_window_truncated INTEGER NOT NULL DEFAULT 0,
    audited_at TEXT NOT NULL,
    coverage_json TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS idx_idle_audit_intent_verdicts_audited_at
    ON idle_audit_intent_verdicts (audited_at)`,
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
  if (!db.prepare("SELECT 1 FROM pragma_table_info('idle_audit_intent_verdicts') WHERE name='coverage_json'").get()) {
    try { db.exec('ALTER TABLE idle_audit_intent_verdicts ADD COLUMN coverage_json TEXT'); }
    catch (error) {
      if (!db.prepare("SELECT 1 FROM pragma_table_info('idle_audit_intent_verdicts') WHERE name='coverage_json'").get()) throw error;
    }
  }
  ensureIntentProposalSchema(db);
  const ensureOutcomeColumns = db.transaction(() => {
    const columns = new Set((db.prepare('PRAGMA table_info(idle_audit_outcomes)').all() as {name:string}[]).map(row=>row.name));
    for (const [name, type] of [
      ['claim_token','TEXT'], ['execution_stage','TEXT'], ['budget_reserved','INTEGER'],
      ['adapter_started','INTEGER'], ['transport_attempts','INTEGER'], ['candidate_priority','INTEGER'],
    ] as const) {
      if (!columns.has(name)) db.exec('ALTER TABLE idle_audit_outcomes ADD COLUMN '+name+' '+type);
    }
  });
  ensureOutcomeColumns.immediate();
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

function isIdleHostKind(value: string): value is IdleAuditHostKind {
  return value === 'codex' || value === 'workbuddy' || value === 'openclaw';
}

function listEligibleIdleSessions(params: {
  readonly db: Database.Database;
  readonly workspaceDir: string;
  readonly minTurns: number;
  readonly idleCutoffIso: string;
  readonly excludeIdempotencyKeys?: ReadonlySet<string>;
  readonly requiredSession?: {hostKind:IdleAuditHostKind;sessionId:string;claimToken?:string};
}): IdleAuditSessionCandidate[] {
  if (!tableExists(params.db, 'idle_audit_session_activity')) return [];

  // Filter actual current observation keys in SQL before the bounded
  // scoring window. A processed/stale/ineligible session cannot hide #201.
  const allowedHosts = (['openclaw','codex','workbuddy'] as const).filter(hostKind=>
    readSourceMaterialAuthorization({workspaceDir:params.workspaceDir,hostKind}).status==='authorized');
  if(allowedHosts.length===0)return [];
  const userTurns = tableExists(params.db,'user_turns');
  const governance = tableExists(params.db,'governance_observations');
  const branches:string[]=[];
  if(userTurns)branches.push(`SELECT 'openclaw' AS host_kind,u.session_id AS root_session_id,
    count(*) AS turn_count,'ut:'||max(u.id) AS observation_id,max(u.created_at) AS latest_at,
    'openclaw:'||u.session_id AS rollout_identity FROM activity a JOIN user_turns u ON a.host_kind='openclaw' AND a.root_session_id=u.session_id GROUP BY u.session_id`);
  if(governance)branches.push(`SELECT grouped.host_kind,grouped.root_session_id,grouped.turn_count,
    'go:'||grouped.max_id AS observation_id,grouped.latest_at,latest.rollout_identity
    FROM (SELECT g.host_kind,g.root_session_id,count(*) AS turn_count,max(g.id) AS max_id,max(g.observed_at) AS latest_at
      FROM activity a JOIN governance_observations g USING(host_kind,root_session_id) WHERE g.kind IN ('user_turn','assistant_turn')
      AND g.retention_class IN ('operational','promoted') ${userTurns?"AND g.host_kind <> 'openclaw'":''}
      GROUP BY g.host_kind,g.root_session_id) grouped
    JOIN governance_observations latest ON latest.id=grouped.max_id`);
  if(branches.length===0)return [];
  const key = "'idle_audit:'||a.host_kind||':'||a.root_session_id||':'||o.observation_id";
  const excludes=[...(params.excludeIdempotencyKeys??[])];
  const sql=`WITH activity AS (
    SELECT host_kind,root_session_id,last_turn_completed_at,turn_end_source
    FROM idle_audit_session_activity WHERE has_active_run=0 AND last_turn_completed_at<=?
    AND host_kind IN (${allowedHosts.map(()=>'?').join(',')})
    ${params.requiredSession?'AND host_kind=? AND root_session_id=?':''}
  ), observations AS (${branches.join(' UNION ALL ')})
    SELECT a.host_kind,a.root_session_id,a.last_turn_completed_at,a.turn_end_source,
      o.turn_count,o.observation_id,o.rollout_identity
    FROM activity a JOIN observations o USING(host_kind,root_session_id)
    WHERE o.turn_count>=? AND o.latest_at<=a.last_turn_completed_at
      ${tableExists(params.db,'idle_audit_outcomes')?`AND NOT EXISTS(SELECT 1 FROM idle_audit_outcomes x WHERE x.idempotency_key=${key} ${params.requiredSession?.claimToken?"AND (x.claim_token IS NULL OR x.claim_token<>? OR x.outcome<>'in_flight')":''})`:''}
      ${tableExists(params.db,'governance_signal_admissions')?`AND NOT EXISTS(SELECT 1 FROM governance_signal_admissions x WHERE x.logical_observation_key=${key})`:''}
      ${excludes.length?`AND (${key}) NOT IN (${excludes.map(()=>'?').join(',')})`:''}
    ORDER BY a.last_turn_completed_at ASC,a.host_kind ASC,a.root_session_id ASC LIMIT 200`;
  const rows=params.db.prepare(sql).all(params.idleCutoffIso,...allowedHosts,...(params.requiredSession?[params.requiredSession.hostKind,params.requiredSession.sessionId]:[]),params.minTurns,
    ...(params.requiredSession?.claimToken?[params.requiredSession.claimToken]:[]),...excludes) as {
    host_kind:string;root_session_id:string;last_turn_completed_at:string;turn_end_source:string;
    turn_count:number;observation_id:string;rollout_identity:string|null;
  }[];
  const eligible:IdleAuditSessionCandidate[]=rows.filter(row=>isIdleHostKind(row.host_kind)).map(row=>({
    hostKind:row.host_kind as IdleAuditHostKind,sessionId:row.root_session_id,
    rolloutIdentity:row.rollout_identity??`${row.host_kind}:${row.root_session_id}`,
    turnCount:row.turn_count,lastObservationId:row.observation_id,lastTurnCompletedAt:row.last_turn_completed_at,
    turnEndSource:row.turn_end_source,
  }));
  return eligible;
}

function isCurrentAuditCandidate(input:{db:Database.Database;workspaceDir:string;candidate:IdleAuditSessionCandidate;minTurns:number;idleCutoffIso:string;claimToken?:string}):boolean{
  const {db,workspaceDir,candidate,minTurns,idleCutoffIso,claimToken}=input;
  const [current]=listEligibleIdleSessions({db,workspaceDir,minTurns,idleCutoffIso,requiredSession:{
    hostKind:candidate.hostKind,sessionId:candidate.sessionId,...(claimToken?{claimToken}:{})
  }});
  return current?.lastObservationId===candidate.lastObservationId&&current.lastTurnCompletedAt===candidate.lastTurnCompletedAt&&current.rolloutIdentity===candidate.rolloutIdentity;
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
      ...(input.claim ? {busyTimeoutMs:100} : {}),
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
      if (input.claim && (conn.prepare('SELECT 1 FROM idle_audit_outcomes WHERE idempotency_key=?').get(input.claim.key)
        || tableExists(conn,'governance_signal_admissions') && conn.prepare('SELECT 1 FROM governance_signal_admissions WHERE logical_observation_key=?').get(input.claim.key))) {
        return {reserved:false,workspaceKey,utcDay,usedCount:current,dailyLimit,reason:'already_audited'};
      }
      if(input.claim?.candidate&&input.claim.idleCutoffIso&&input.claim.minTurns!==undefined
        &&!isCurrentAuditCandidate({db:conn,workspaceDir:input.workspaceDir,candidate:input.claim.candidate,minTurns:input.claim.minTurns,idleCutoffIso:input.claim.idleCutoffIso})){
        return {reserved:false,workspaceKey,utcDay,usedCount:current,dailyLimit,reason:'observation_replaced'};
      }
      const consumesBudget=input.claim?.consumeBudget!==false;
      if (consumesBudget && current >= dailyLimit) {
        return {
          reserved: false,
          workspaceKey,
          utcDay,
          usedCount: current,
          dailyLimit,
          reason: 'daily_budget_exhausted',
        };
      }
      if (input.claim) conn.prepare(
        "INSERT INTO idle_audit_outcomes(idempotency_key,outcome,audited_at,claim_token,execution_stage,budget_reserved,adapter_started,transport_attempts,candidate_priority) VALUES (?, 'in_flight', ?, ?, 'reserved', ?, 0, 0, ?)"
      ).run(input.claim.key,updatedAt,input.claim.token,consumesBudget?1:0,input.claim.priority??0);
      if(!consumesBudget)return {reserved:true,workspaceKey,utcDay,usedCount:current,dailyLimit};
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

export function readSessionInjectionEvents(params: {
  readonly stateDir: string;
  readonly workspaceDir: string;
  readonly hostKind: IdleAuditHostKind;
  readonly sessionId: string;
}): SessionInjectionContext {
  const logsRoot = path.resolve(params.stateDir, 'logs');
  if (!fs.existsSync(logsRoot)) {
    return { hasLogs: false, events: [], injectedPrincipleIds: null, routingMode: 'unknown' };
  }
  const files = fs
    .readdirSync(logsRoot)
    .filter((name) => name.startsWith('events_') && name.endsWith('.jsonl'))
    .sort()
    .reverse();

  const resolvedWorkspaceKey = canonicalizeWorkspacePath(params.workspaceDir);
  const events: SessionInjectionEvent[] = [];
  const injectedSet = new Set<string>();
  let foundAnyPrincipleIdsArray = false;
  const selectionPolicies = new Set<string>();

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
      if (evWorkspace === null || canonicalizeWorkspacePath(evWorkspace) !== resolvedWorkspaceKey) continue;
      if (evSession !== params.sessionId) continue;
      if (evHost !== params.hostKind) continue;

      const evRunId = nonEmptyString(data.runId);
      const evId = nonEmptyString(data.eventId);
      const eventTs = nonEmptyString(parsed.ts);
      const selectionPolicy = nonEmptyString(data.selectionPolicy);
      if (selectionPolicy !== null) {
        selectionPolicies.add(selectionPolicy);
      }

      if (Array.isArray(data.principleIds)) {
        foundAnyPrincipleIdsArray = true;
        for (const pid of data.principleIds) {
          if (typeof pid === 'string' && pid.trim().length > 0) {
            injectedSet.add(pid.trim());
          }
        }
      }

      const principleIds = isStringArray(data.principleIds) ? data.principleIds : null;
      const activationIds = isStringArray(data.activationIds) ? data.activationIds : null;
      const artifactIds = isStringArray(data.artifactIds) ? data.artifactIds : null;
      const arraysValid = principleIds !== null && activationIds !== null && artifactIds !== null;

      const intentInjected = typeof data.intentInjected === 'boolean' ? data.intentInjected : undefined;
      const intentDocHash = nonEmptyString(data.intentDocHash) ?? undefined;
      const intentSectionCount =
        typeof data.intentSectionCount === 'number' && Number.isFinite(data.intentSectionCount)
          ? data.intentSectionCount
          : undefined;

      const rawDelivery = data.intentDelivery;
      const intentDelivery: SessionInjectionEvent['intentDelivery'] = isRecord(rawDelivery) && (rawDelivery.lang === 'zh-CN' || rawDelivery.lang === 'en')
        && typeof rawDelivery.blockDigest === 'string' && /^[a-f0-9]{64}$/.test(rawDelivery.blockDigest)
        && isStringArray(rawDelivery.completeSections) && typeof rawDelivery.final === 'boolean'
        ? { lang: rawDelivery.lang, blockDigest: rawDelivery.blockDigest, completeSections: rawDelivery.completeSections, final: rawDelivery.final }
        : undefined;
      events.push({
        ...(intentDelivery !== undefined ? { intentDelivery } : {}),
        principleIds: principleIds ?? [],
        activationIds: activationIds ?? [],
        artifactIds: artifactIds ?? [],
        eventId: evId,
        runId: evRunId,
        ts: eventTs,
        selectionPolicy,
        arraysValid,
        ...(intentInjected !== undefined ? { intentInjected } : {}),
        ...(intentDocHash !== undefined ? { intentDocHash } : {}),
        ...(intentSectionCount !== undefined ? { intentSectionCount } : {}),
      });
    }
  }

  let routingMode = 'unknown';
  if (selectionPolicies.size === 1) {
    const [only] = selectionPolicies;
    if (only !== undefined) routingMode = only;
  } else if (selectionPolicies.size > 1) {
    routingMode = 'mixed';
  }

  return {
    hasLogs: true,
    events,
    injectedPrincipleIds: foundAnyPrincipleIdsArray ? injectedSet : null,
    routingMode,
  };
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
  readonly preloadedInjectionContext?: SessionInjectionContext;
}): { readonly found: MatchedInjectionEvent | null; readonly hasLogs: boolean; readonly associationUnproven?: boolean } {
  const ctx =
    params.preloadedInjectionContext ??
    readSessionInjectionEvents({
      stateDir: params.stateDir,
      workspaceDir: params.workspaceDir,
      hostKind: params.hostKind,
      sessionId: params.sessionId,
    });
  if (!ctx.hasLogs) {
    return { found: null, hasLogs: false };
  }

  const run = nonEmptyString(params.runId);
  const start = Date.parse(params.turnStartedAt ?? '');
  const end = Date.parse(params.observedAt);
  const missing = { found: null, hasLogs: true };
  if (!Number.isFinite(end) || (!run && (params.hostKind !== 'workbuddy' || !Number.isFinite(start)))) return missing;
  let match: MatchedInjectionEvent | null = null;
  let associationUnproven = false;

  for (const ev of ctx.events) {
    if (run && ev.runId !== run) continue;
    const eventMs = Date.parse(ev.ts ?? '');
    if (!Number.isFinite(eventMs) || eventMs > end) continue;
    if (Number.isFinite(start) && eventMs < start && !canNativeCodexReceiptPrecedeObservation({
      hostKind: params.hostKind, event: ev, scopedEvents: ctx.events, actionRunId: run, actionTime: end,
    })) {
      associationUnproven ||= ev.principleIds.includes(params.principleId) && hasUnprovenOpenClawReceiptAssociation({
        hostKind: params.hostKind, event: ev, actionRunId: run, actionTime: end, userObservedTime: start,
      });
      continue;
    }
    // A newer selection that dropped the principle must not resurrect an older injection.
    // Without a stable run id require a unique injection in the WorkBuddy user window.
    if (
      match ||
      !ev.eventId ||
      !ev.runId ||
      ev.runId === 'unknown' ||
      !ev.arraysValid ||
      ev.activationIds.length !== ev.principleIds.length ||
      ev.artifactIds.length !== ev.principleIds.length ||
      ev.principleIds.filter((id) => id === params.principleId).length !== 1
    ) {
      return missing;
    }
    match = {
      principleIds: ev.principleIds,
      activationIds: ev.activationIds,
      artifactIds: ev.artifactIds,
      eventId: ev.eventId,
      runId: ev.runId,
      ts: ev.ts,
    };
    if (run) return { found: match, hasLogs: true };
  }
  return { found: match, hasLogs: true, associationUnproven };
}

function extractPrincipleVersionFromArtifactContent(args: {
  readonly contentJson: string;
  readonly id: string;
  readonly source: unknown;
  readonly artifactId: string;
}): string | null {
  try {
    const parsed: unknown = JSON.parse(args.contentJson);
    if (!isRecord(parsed)) return null;
    const targetId = args.id.trim().toLowerCase();
    const rowSource = typeof args.source === 'string' && args.source.trim().length > 0
      ? args.source.trim().toLowerCase()
      : undefined;
    const parsedPrincipleId = typeof parsed.principleId === 'string' && parsed.principleId.trim().length > 0
      ? parsed.principleId.trim().toLowerCase()
      : undefined;
    const parsedSourcePrincipleId = typeof parsed.sourcePrincipleId === 'string' && parsed.sourcePrincipleId.trim().length > 0
      ? parsed.sourcePrincipleId.trim().toLowerCase()
      : undefined;
    const resolvedId = rowSource ?? parsedPrincipleId ?? parsedSourcePrincipleId;
    if (resolvedId !== targetId) return null;
    if (parsedPrincipleId !== undefined && parsedPrincipleId !== targetId) return null;
    const version = parsed.principleVersion;
    if (typeof version === 'string' && /^v?\d+$/.test(version)) return version;
    if (typeof version === 'number' && Number.isSafeInteger(version) && version >= 0) return String(version);
    // Immutable pi_artifacts records (Scribe draft, compiled rule, or validated
    // prompt artifact) use `artifact:<artifactId>` as their immutable version
    // anchor — NEVER borrow the current mutable Ledger version.
    if (args.artifactId.trim().length > 0) {
      const isScribeDraft = isRecord(parsed.principleDraft);
      const isRuleArtifact = typeof parsed.ruleId === 'string' && typeof parsed.ruleLineageId === 'string';
      const isPromptTextArtifact = typeof parsed.text === 'string' && parsed.text.trim().length > 0;
      if (isScribeDraft || isRuleArtifact || isPromptTextArtifact) {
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
    ...(input.preloadedInjectionContext !== undefined
      ? { preloadedInjectionContext: input.preloadedInjectionContext }
      : {}),
  });
  if (!injection.hasLogs) {
    return { verdict: 'INCONCLUSIVE', reason: 'no_logs' };
  }
  if (injection.found === null) {
    return { verdict: 'INCONCLUSIVE', reason: injection.associationUnproven ? 'injection_association_unproven' : 'missing_injection_event' };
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
  const candidatePriority: 0 | 1 | 2 =
    score.priority >= 2 ? 2 : score.priority === 1 ? 1 : 0;
  if (score.preloadedEvidence === undefined || score.preloadedVerificationFacts === undefined) {
    return {
      ...candidate,
      candidatePriority,
    };
  }
  return {
    ...candidate,
    candidatePriority,
    preloadedEvidence: score.preloadedEvidence,
    preloadedVerificationFacts: score.preloadedVerificationFacts,
    ...(score.preloadedEvidenceCoverage ? { preloadedEvidenceCoverage: score.preloadedEvidenceCoverage } : {}),
  };
}

function findNextEligibleIdleSession(params:{
  readonly db:Database.Database;readonly workspaceDir:string;readonly minTurns:number;
  readonly idleCutoffIso:string;readonly excludeIdempotencyKeys?:ReadonlySet<string>;
}):{candidate:IdleAuditSessionCandidate;consentGeneration:string}|null{
  const eligible=listEligibleIdleSessions(params);
  const [first, ...rest] = eligible;
  if (!first) return null;
  // Pin the consent generation BEFORE evidence scoring (the selection SQL
  // reads metadata only). A revoke/regrant cannot make preloaded old material
  // current again.
  const hosts=[...new Set(eligible.map(c=>c.hostKind))];
  const consentGeneration=withCurrentConversationConsentGeneration(params.workspaceDir,hosts,generation=>generation);
  if(consentGeneration===null)return null;
  const selected=(candidate:IdleAuditSessionCandidate,score:ScoredIdleCandidate)=>{
    const current=withCurrentConversationConsentGeneration(params.workspaceDir,[candidate.hostKind],generation=>generation);
    return current===consentGeneration?{candidate:withPreloadedEvidence(candidate,score),consentGeneration}:null;
  };
  if (rest.length === 0) return selected(first,scoreIdleCandidatePriority(params.db,first));

  let best: IdleAuditSessionCandidate = first;
  let bestScore = scoreIdleCandidatePriority(params.db, best);
  // The existing outcome records actual selection priority. A preceding
  // elevated candidate leaves an oldest-first turn; sustained arrivals cannot
  // starve a routine session. Historic rows have no such proof.
  if(tableExists(params.db,'idle_audit_outcomes')){
    const cols=params.db.prepare('PRAGMA table_info(idle_audit_outcomes)').all() as {name:string}[];
    if(cols.some(c=>c.name==='candidate_priority')){
      const prior=params.db.prepare('SELECT candidate_priority FROM idle_audit_outcomes WHERE candidate_priority IS NOT NULL ORDER BY rowid DESC LIMIT 1').pluck().get();
      if(prior===1||prior===2)return selected(best,bestScore);
    }
  }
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
  return selected(best,bestScore);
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

  let selected: ReturnType<typeof findNextEligibleIdleSession>;
  let readDb: Database.Database | null = null;
  try {
    readDb = openSqliteDatabase(dbPath, {
      readonly: true,
      ...(input.databaseFactory ? { factory: input.databaseFactory } : {}),
    });
    selected = findNextEligibleIdleSession({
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

  if (selected === null) {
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

  const {candidate,consentGeneration}=selected;
  const idempotencyKey = `idle_audit:${candidate.hostKind}:${candidate.sessionId}:${candidate.lastObservationId}`;
  const claimToken = randomUUID();
  let deadline = Number.POSITIVE_INFINITY;
  const remainingMs = () => Math.max(0,Math.floor(deadline-performance.now()));
  let claimed = false;
  let budgetReserved = false;
  let adapterStarts: number | null = 0;
  let transportAttempts: number | null = 0;
  let stage: NonNullable<RunIdleTurnAuditCycleReport['executionStage']> = 'preflight';
  let closed = false;
  let cancelInflight:(()=>void)|undefined;
  let dispatchBlockReason:string|undefined;
  const openWrite = () => openSqliteDatabase(dbPath,{wal:false,busyTimeoutMs:100,...(input.databaseFactory?{factory:input.databaseFactory}:{})});
  const stats = () => ({budgetReservations:budgetReserved?1:0,adapterStarts,transportAttempts,effectiveJudgmentSessions:0,executionStage:stage});
  const updateProgress = (): boolean => {
    let conn: Database.Database | undefined;
    try {
      if(closed||!claimed)return false;
      const progressDb=openWrite();conn=progressDb;
      const write=()=>progressDb.prepare(
        "UPDATE idle_audit_outcomes SET execution_stage=?,adapter_started=?,transport_attempts=? WHERE idempotency_key=? AND claim_token=? AND outcome='in_flight'"
      ).run(stage,adapterStarts,transportAttempts,idempotencyKey,claimToken).changes===1;
      if(stage!=='adapter_starting')return write();
      return progressDb.transaction(()=>{
        if(!isCurrentAuditCandidate({db:progressDb,workspaceDir:input.workspaceDir,candidate,minTurns,idleCutoffIso,claimToken})){
          dispatchBlockReason='observation_replaced';return false;
        }
        const updated=write();if(!updated)dispatchBlockReason='dispatch_state_write_error';
        return updated;
      }).immediate();
    }catch{if(stage==='adapter_starting')dispatchBlockReason='dispatch_state_write_error';return false;}finally{conn?.close();}
  };
  const finish = (outcome: string, ok = true): RunIdleTurnAuditCycleReport => {
    closed=true;
    let outcomeDb: Database.Database | undefined;
    let persisted = false;
    try {
      outcomeDb=openWrite(); ensureIdleAuditSchema(outcomeDb);
      if(claimed){
        persisted=outcomeDb.prepare(
          "UPDATE idle_audit_outcomes SET outcome=?,audited_at=?,execution_stage=?,adapter_started=?,transport_attempts=?,claim_token=NULL WHERE idempotency_key=? AND claim_token=? AND outcome='in_flight'"
        ).run(outcome,now.toISOString(),stage,adapterStarts,transportAttempts,idempotencyKey,claimToken).changes===1;
      }else {
        // A local preflight may only close an unclaimed observation. Never
        // overwrite another process's reservation or durable result.
        persisted=outcomeDb.prepare(
          'INSERT OR IGNORE INTO idle_audit_outcomes(idempotency_key,outcome,audited_at,execution_stage,budget_reserved,adapter_started,transport_attempts,candidate_priority) VALUES (?,?,?,?,0,0,0,?)'
        ).run(idempotencyKey,outcome,now.toISOString(),stage,candidate.candidatePriority??0).changes===1;
      }
    } catch {
      ok = false;
      outcome = 'outcome_write_error';
      if(claimed)stage='completion_unconfirmed';
    } finally {outcomeDb?.close();}
    return {
      ok, auditedSessions:persisted?1:0,admittedInboxCandidates:0,budgetReserved,idempotencyKey,...stats(),
      timedOutCount: outcome === 'timeout' ? 1 : 0,
      inconclusiveCount: outcome.startsWith('inconclusive:') ? 1 : 0,
      ...(outcome === 'no_finding' ? {} : { skippedReason: outcome === 'timeout' ? 'audit_timeout' : !persisted&&ok?'already_audited':outcome }),
    };
  };

  if(withCurrentConversationConsentGeneration(input.workspaceDir,[candidate.hostKind],generation=>generation)!==consentGeneration)return finish('authorization_blocked:consent_changed',false);
  const eventLogStateDir = input.eventLogStateDir ?? path.join(path.resolve(input.workspaceDir), '.state');
  let injectionContext: SessionInjectionContext;
  try {
    injectionContext = readSessionInjectionEvents({stateDir:eventLogStateDir,workspaceDir:input.workspaceDir,
      hostKind:candidate.hostKind,sessionId:candidate.sessionId});
  } catch (err) {
    const code=isRecord(err)&&typeof err.code==='string'&&/^[A-Z0-9_]{1,32}$/.test(err.code)?`:${err.code}`:'';
    return finish(`injection_log_read_error${code}`,false);
  }
  const candidateWithContext: IdleAuditSessionCandidate = {...candidate,preloadedInjectionContext:injectionContext};
  let prepared: IdleAuditPreparation;
  try {
    if(params.auditor.prepare)prepared=await params.auditor.prepare(candidateWithContext);
    else prepared={kind:'dispatch',invoke:async execution=>{
      // Existing function-shaped test/custom ports have no observational
      // transport contract. Do not claim exact adapter or wire counts.
      if(!execution.onAdapterStart())return {failure:'execution_unknown'};
      adapterStarts=null;execution.onTransport('unobservable');
      return params.auditor(candidateWithContext);
    }};
  }catch{return finish('preflight_error',false);}
  let finding: IdleAuditLlmFinding | null = prepared.kind==='local'?prepared.finding:null;
  if(finding?.failure){
    const {failure}=finding;
    if(failure==='no_evidence'||failure==='no_active_principles'||failure==='missing_injection_event'||failure==='injection_association_unproven')return finish('inconclusive:'+failure);
    return finish(failure,false);
  }
  const needsDispatch=prepared.kind==='dispatch';
  const reservation=withCurrentConversationConsentGeneration(input.workspaceDir,[candidate.hostKind],generation=>{
    if(generation!==consentGeneration)return null;
    return reserveIdleAuditDailyBudget({workspaceDir:input.workspaceDir,dailyLimit:limits.dailyLimit,now,
      claim:{key:idempotencyKey,token:claimToken,consumeBudget:needsDispatch,priority:candidate.candidatePriority??0,candidate,minTurns,idleCutoffIso},
      ...(input.databaseFactory?{databaseFactory:input.databaseFactory}:{})});
  });
  if(reservation===null)return finish('authorization_blocked:consent_changed',false);
  if(!reservation.reserved)return {ok:reservation.reason!=='db_error',auditedSessions:0,admittedInboxCandidates:0,inconclusiveCount:0,
    timedOutCount:0,budgetReserved:false,skippedReason:reservation.reason??'daily_budget_exhausted',...stats()};
  claimed=true;budgetReserved=needsDispatch;stage='reserved';
  if(prepared.kind==='dispatch'){
    deadline=performance.now()+timeoutMs;
    try {
      const execution:IdleAuditExecution={
        deadline,remainingMs,
        onAdapterStart(localTimeoutMs){
          const result=withCurrentConversationConsentGeneration(input.workspaceDir,[candidate.hostKind],generation=>{
            if(generation!==consentGeneration){dispatchBlockReason='authorization_blocked:consent_changed';return false;}
            stage='adapter_starting';adapterStarts=1;
            return updateProgress();
          });
          if(result!==true){adapterStarts=0;stage='reserved';dispatchBlockReason??='authorization_blocked:consent_unavailable';return false;}
          deadline=performance.now()+Math.min(timeoutMs,localTimeoutMs??timeoutMs);
          return true;
        },
        registerCancel(cancel){cancelInflight=cancel;if(closed)cancel();},
        onTransport(event){
          if(closed)return;
          if(event==='unobservable')transportAttempts=null;
          else {if(transportAttempts!==null)transportAttempts++;stage='transport_observed';}
          if(!updateProgress())transportAttempts=null;
        },
      };
      const raced=await withTimeout(prepared.invoke(execution),remainingMs());
      if(raced.timedOut){stage='completion_unconfirmed';const report=finish('timeout');cancelInflight?.();return report;}
      finding=raced.value;
    }catch{stage='completion_unconfirmed';return finish('auditor_error',false);}
  }
  if(dispatchBlockReason)return finish(dispatchBlockReason,false);
  stage=finding?.completionUnconfirmed||finding?.failure==='timeout'||finding?.failure==='adapter_cancelled'?'completion_unconfirmed':'completed';
  if (!finding) return finish('invalid_output', false);
  if (finding.failure === 'no_evidence' || finding.failure === 'no_active_principles' || finding.failure === 'missing_injection_event' || finding.failure === 'injection_association_unproven') {
    return finish('inconclusive:' + finding.failure);
  }
  if (finding.failure) return finish(finding.failure, finding.failure === 'timeout');
  if (!Array.isArray(finding.judgments)) return finish('invalid_output', false);

  const displayWindowTruncated = isDisplayWindowTruncatedEffective(
    candidate.preloadedEvidenceCoverage,
  );
  const candidatePriority: 0 | 1 | 2 = candidate.candidatePriority ?? 0;
  const { routingMode } = injectionContext;

  interface NormalizedJudgment {
    readonly principleId: string;
    readonly verdict: IdleAuditPrincipleVerdict;
    readonly reasonCode?: IdleAuditUncertainReasonCode;
    readonly evidenceIndex?: number;
    readonly observedAt?: string;
    readonly runId?: string;
    readonly turnStartedAt?: string;
    readonly excerpt?: string;
    readonly confidence?: number;
    readonly reasoning?: string;
    readonly visibilityVerdict?: string;
    readonly deviationAnchor?: VerifiedDeviationAnchor;
  }

  const clampConfidence = (value: number | undefined): number | undefined =>
    typeof value === 'number' && Number.isFinite(value)
      ? Math.max(0, Math.min(1, value))
      : undefined;

  const judgmentRank = (j: NormalizedJudgment): number => {
    if (j.verdict === 'violated') {
      if (j.visibilityVerdict === 'PROVEN') return 5;
      if (j.visibilityVerdict?.startsWith('inconclusive:')) return 4;
      return 3;
    }
    if (j.verdict === 'uncertain') return 3;
    if (j.verdict === 'followed') return 2;
    return 1;
  };

  const compareJudgmentDesc = (a: NormalizedJudgment, b: NormalizedJudgment): number => {
    const rankDiff = judgmentRank(b) - judgmentRank(a);
    if (rankDiff !== 0) return rankDiff;
    const confA = a.confidence ?? -1;
    const confB = b.confidence ?? -1;
    if (confA !== confB) return confB - confA;
    const idxA = a.evidenceIndex ?? -1;
    const idxB = b.evidenceIndex ?? -1;
    if (idxA !== idxB) return idxB - idxA;
    return 0;
  };

  const mergedByPrinciple = new Map<string, NormalizedJudgment>();
  for (const j of finding.judgments) {
    const confidence = clampConfidence(j.confidence);
    let normalized: NormalizedJudgment;
    if (j.verdict === 'violated') {
      if (typeof j.observedAt !== 'string' || !Number.isFinite(Date.parse(j.observedAt))) {
        normalized = {
          principleId: j.principleId,
          verdict: 'uncertain',
          reasonCode: 'invalid_anchor',
          ...(j.evidenceIndex !== undefined ? { evidenceIndex: j.evidenceIndex } : {}),
          ...(confidence !== undefined ? { confidence } : {}),
        };
      } else {
        const visibility = verifyPrincipleVisibilityForAudit({
          workspaceDir: input.workspaceDir,
          ...(input.stateDir !== undefined ? { stateDir: input.stateDir } : {}),
          eventLogStateDir,
          hostKind: candidate.hostKind,
          sessionId: candidate.sessionId,
          principleId: j.principleId,
          observedAt: j.observedAt,
          ...(j.turnStartedAt ? { turnStartedAt: j.turnStartedAt } : {}),
          ...(j.runId !== undefined ? { runId: j.runId } : {}),
          ...(input.stateDbFactory ? { stateDbFactory: input.stateDbFactory } : {}),
          preloadedInjectionContext: injectionContext,
        });
        normalized = {
          ...j,
          ...(confidence !== undefined ? { confidence } : {}),
          ...(visibility.verdict === 'PROVEN'
            ? { visibilityVerdict: 'PROVEN', deviationAnchor: visibility.deviationAnchor }
            : { visibilityVerdict: 'inconclusive:' + visibility.reason }),
        };
      }
    } else if (displayWindowTruncated && j.verdict === 'not_applicable') {
      normalized = {
        principleId: j.principleId,
        verdict: 'uncertain',
        reasonCode: 'display_window_truncated',
        ...(confidence !== undefined ? { confidence } : {}),
      };
    } else {
      normalized = {
        ...j,
        ...(confidence !== undefined ? { confidence } : {}),
      };
    }

    const existing = mergedByPrinciple.get(normalized.principleId);
    if (!existing || compareJudgmentDesc(normalized, existing) < 0) {
      mergedByPrinciple.set(normalized.principleId, normalized);
    }
  }

  const mergedJudgments = [...mergedByPrinciple.values()];

  // Re-check source-material authorization immediately before persisting any
  // verdict rows or Pain Inbox candidate. Consent may have been revoked while
  // the LLM audit was in flight; the pre-audit check is not write-time proof.
  const authorizationAtWrite = readSourceMaterialAuthorization({
    workspaceDir: input.workspaceDir,
    hostKind: candidate.hostKind,
  });
  if (authorizationAtWrite.status !== 'authorized') {
    return finish('authorization_blocked:' + authorizationAtWrite.reason);
  }

  const compareCodeUnits = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
  const compareViolationTieBreak = (a: NormalizedJudgment, b: NormalizedJudgment): number => {
    const confA = a.confidence ?? -1;
    const confB = b.confidence ?? -1;
    if (confA !== confB) return confB - confA;
    const idxA = a.evidenceIndex ?? -1;
    const idxB = b.evidenceIndex ?? -1;
    if (idxA !== idxB) return idxB - idxA;
    return compareCodeUnits(a.principleId, b.principleId);
  };

  const winningProven =
    mergedJudgments
      .filter((j) => j.verdict === 'violated' && j.visibilityVerdict === 'PROVEN')
      .sort(compareViolationTieBreak)[0] ?? null;

  const winningInconclusive =
    winningProven === null
      ? mergedJudgments
          .filter(
            (j) =>
              j.verdict === 'violated' &&
              j.visibilityVerdict?.startsWith('inconclusive:') === true,
          )
          .sort(compareViolationTieBreak)[0] ?? null
      : null;

  const outcome =
    winningProven !== null
      ? 'inbox_candidate'
      : (winningInconclusive?.visibilityVerdict
          ?? (mergedJudgments.every((j) => j.verdict === 'uncertain')
            && !(mergedJudgments.length === 0 && finding.intentVerdict !== undefined && finding.intentVerdict.verdict !== 'uncertain')
            ? 'inconclusive:uncertain_judgments'
            : 'no_finding'));

  // Pre-compute disk conflict OUTSIDE the SQLite write transaction lock.
  let precomputedIntentConflict: IntentConflictDetection | undefined;
  if (finding.intentPreferenceCandidate !== undefined) {
    precomputedIntentConflict = detectIntentConflict({
      workspaceDir: input.workspaceDir,
      sectionKey: finding.intentPreferenceCandidate.sectionKey,
      proposedText: finding.intentPreferenceCandidate.normalizedStatement,
    });
  }

  // Persist outcome, zero-text principle verdicts, and optional Inbox-only
  // candidate atomically inside a single BEGIN IMMEDIATE transaction.
  let writeDb: Database.Database | null = null;
  try {
    const conn = openSqliteDatabase(dbPath, {
      wal: false,
      ...(input.databaseFactory ? { factory: input.databaseFactory } : {}),
    });
    writeDb = conn;
    const nowIso = now.toISOString();

    const tx = conn.transaction((): {
      readonly gsaAbsent: boolean;
      readonly alreadyPersisted: boolean;
      readonly admitted: number;
      readonly stale?: boolean;
    } => {
      ensureIdleAuditSchema(conn);
      if(!conn.prepare("SELECT 1 FROM idle_audit_outcomes WHERE idempotency_key=? AND claim_token=? AND outcome='in_flight'").get(idempotencyKey,claimToken))return {gsaAbsent:false,alreadyPersisted:true,admitted:0};
      if(!isCurrentAuditCandidate({db:conn,workspaceDir:input.workspaceDir,candidate,minTurns,idleCutoffIso,claimToken}))return {gsaAbsent:false,alreadyPersisted:false,admitted:0,stale:true};
      if (winningProven !== null && !tableExists(conn, 'governance_signal_admissions')) {
        return { gsaAbsent: true, alreadyPersisted: false, admitted: 0 };
      }

      const outcomeRes = conn.prepare(
        "UPDATE idle_audit_outcomes SET outcome=?,audited_at=?,execution_stage='completed',adapter_started=?,transport_attempts=?,claim_token=NULL WHERE idempotency_key=? AND claim_token=? AND outcome='in_flight'"
      ).run(outcome,nowIso,adapterStarts,transportAttempts,idempotencyKey,claimToken);
      if (outcomeRes.changes === 0) {
        return { gsaAbsent: false, alreadyPersisted: true, admitted: 0 };
      }

      const insertVerdict = conn.prepare(
        `INSERT OR IGNORE INTO idle_audit_principle_verdicts (
           idempotency_key,
           principle_id,
           host_kind,
           session_id,
           routing_mode,
           candidate_priority,
           display_window_truncated,
           verdict,
           reason_code,
           evidence_observed_at,
           confidence,
           visibility_verdict,
           audited_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const j of mergedJudgments) {
        insertVerdict.run(
          idempotencyKey,
          j.principleId,
          candidate.hostKind,
          candidate.sessionId,
          routingMode,
          candidatePriority,
          displayWindowTruncated ? 1 : 0,
          j.verdict,
          j.verdict === 'uncertain' ? (j.reasonCode ?? null) : null,
          j.observedAt ?? null,
          j.confidence ?? null,
          j.verdict === 'violated' ? (j.visibilityVerdict ?? null) : null,
          nowIso,
        );
      }

      if (finding.intentVerdict !== undefined) {
        const iv = finding.intentVerdict;
        const safeReason =
          typeof iv.reasonCode === 'string' && /^[a-z0-9_:-]{1,64}$/.test(iv.reasonCode)
            ? iv.reasonCode
            : null;
        const uniqueSectionKeys = [...new Set(iv.sectionKeys)];
        conn
          .prepare(
            `INSERT OR IGNORE INTO idle_audit_intent_verdicts (
               idempotency_key,
               host_kind,
               session_id,
               intent_doc_hash,
               verdict,
               section_keys_json,
               reason_code,
               display_window_truncated,
               audited_at, coverage_json
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            idempotencyKey,
            candidate.hostKind,
            candidate.sessionId,
            iv.intentDocHash,
            iv.verdict,
            JSON.stringify(uniqueSectionKeys),
            safeReason,
            displayWindowTruncated ? 1 : 0,
            nowIso,
            iv.coverage === undefined ? null : JSON.stringify(iv.coverage),
          );
      }
      if (finding.intentPreferenceCandidate !== undefined) {
        try {
          recordImplicitIntentObservation({
            db: conn,
            workspaceDir: input.workspaceDir,
            hostKind: candidate.hostKind,
            sessionId: candidate.sessionId,
            sectionKey: finding.intentPreferenceCandidate.sectionKey,
            normalizedStatement: finding.intentPreferenceCandidate.normalizedStatement,
            now,
            ...(precomputedIntentConflict !== undefined ? { conflict: precomputedIntentConflict } : {}),
            skipSchemaEnsure: true,
          });
        } catch (err) {
          // Fail open: proposal observation errors MUST NOT roll back R5 principle audits.
          console.warn(`[PD:IdleAudit] implicit intent observation failed (fail-open): ${String(err).slice(0, 200)}`);
        }
      }

      let admitted = 0;
      if (winningProven !== null) {
        const payload = {
          signalKind: 'idle_audit_deviation',
          excerpt:
            winningProven.excerpt ??
            `Suspected deviation from principle ${winningProven.principleId}`,
          confidence: winningProven.confidence ?? 0.65,
          reasoning: winningProven.reasoning ?? null,
          deviationAnchor: winningProven.deviationAnchor,
          observedAt: winningProven.observedAt,
          auditedAt: nowIso,
        };
        const inserted = conn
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
        admitted = inserted.changes;
      }

      return { gsaAbsent: false, alreadyPersisted: false, admitted };
    });

    const txResult = withCurrentConversationConsentGeneration(input.workspaceDir,[candidate.hostKind],generation=>
      generation===consentGeneration?tx.immediate():null);
    if(txResult===null)return finish('authorization_blocked:consent_changed',false);
    if(txResult.stale)return finish('observation_replaced',false);
    if (txResult.gsaAbsent) return finish('gsa_table_absent',false);
    if (txResult.alreadyPersisted) {
      return {
        ok: true,
        auditedSessions: 0,
        admittedInboxCandidates: 0,
        inconclusiveCount: 0,
        timedOutCount: 0,
        budgetReserved,...stats(),
        skippedReason: 'already_audited',
        idempotencyKey,
      };
    }

    return {
      ok: true,
      auditedSessions: 1,
      admittedInboxCandidates: txResult.admitted,
      inconclusiveCount: outcome.startsWith('inconclusive:') ? 1 : 0,
      timedOutCount: 0,
      budgetReserved,...stats(),
      effectiveJudgmentSessions: (outcome==='no_finding'||outcome==='inbox_candidate')&&needsDispatch && (mergedJudgments.some(j=>j.verdict!=='uncertain')||(finding.intentVerdict!==undefined&&finding.intentVerdict.verdict!=='uncertain'))?1:0,
      ...(outcome !== 'no_finding' && outcome !== 'inbox_candidate'
        ? { skippedReason: outcome }
        : {}),
      idempotencyKey,
    };
  } catch {
    stage='completion_unconfirmed';
    return finish('outcome_write_error',false);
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
      skippedReason: input.auditorReadiness===undefined?'llm_not_configured':'llm_not_configured:'+input.auditorReadiness,
      budgetReservations:0,adapterStarts:0,transportAttempts:0,effectiveJudgmentSessions:0,executionStage:'preflight',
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
    budgetReservations:first.budgetReservations??Number(first.budgetReserved),
    adapterStarts:first.adapterStarts??null,
    transportAttempts:first.transportAttempts??null,
    effectiveJudgmentSessions:first.effectiveJudgmentSessions??0,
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
    totals.budgetReserved=totals.budgetReserved||step.budgetReserved;
    totals.budgetReservations+=step.budgetReservations??Number(step.budgetReserved);
    if(step.budgetReserved||step.auditedSessions>0){
      totals.adapterStarts=totals.adapterStarts===null||step.adapterStarts==null?null:totals.adapterStarts+step.adapterStarts;
      totals.transportAttempts=totals.transportAttempts===null||step.transportAttempts==null?null:totals.transportAttempts+step.transportAttempts;
    }
    totals.effectiveJudgmentSessions+=step.effectiveJudgmentSessions??0;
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

export type IdleTurnAuditPriorityTier = 'routine' | 'elevated';

export interface IdleTurnAuditPrincipleMetricRow {
  readonly principleId: string;
  readonly routingMode: string;
  readonly priorityTier: IdleTurnAuditPriorityTier;
  readonly followed: number;
  readonly violated: number;
  readonly violatedProven: number;
  readonly notApplicable: number;
  readonly uncertain: number;
  readonly modelOmitted: number;
  readonly truncatedUnobserved: number;
  readonly total: number;
  readonly untruncatedFollowed: number;
  readonly untruncatedViolated: number;
  readonly untruncatedNotApplicable: number;
  /** Computed over untruncated sessions only (`display_window_truncated = 0`). */
  readonly visibleApplicabilityRate: number | null;
  /** Computed over untruncated sessions only (`display_window_truncated = 0`). Do not sum with `effectiveViolationRate`. */
  readonly observedAdherenceRate: number | null;
  /** Computed over all sessions (`violatedProven / (followed + violated)`) so proven deviations in truncated sessions are never dropped. */
  readonly effectiveViolationRate: number | null;
  /** Computed over all verdicts (`uncertain / total`). */
  readonly uncertainRate: number | null;
}

export interface IdleTurnAuditPrincipleVerdictsSummary {
  readonly totalVerdicts: number;
  readonly modelOmittedCount: number;
  /** Computed over untruncated verdicts (`display_window_truncated = 0`) so truncated sessions do not dilute Gate 0B. */
  readonly modelOmittedRate: number | null;
  readonly truncatedVerdictCount: number;
  readonly groups: readonly IdleTurnAuditPrincipleMetricRow[];
}

export interface IdleAuditExecutionSummary {
  readonly readStatus:'ok'|'absent'|'unreadable';
  readonly recordedOutcomes:number;
  readonly effectiveJudgmentSessions:number;
  readonly lastEffectiveJudgmentAt:string|null;
  readonly budgetReservations:number;
  readonly observedAdapterStarts:number;
  readonly observedTransportAttempts:number;
  readonly unknownAdapterSessions:number;
  readonly unknownTransportSessions:number;
  readonly completionUnconfirmed:number;
  readonly legacyUnclassified:number;
  readonly reasons:Readonly<Record<string,number>>;
}
function emptyAuditExecutionSummary(readStatus:IdleAuditExecutionSummary['readStatus']):IdleAuditExecutionSummary{
  return {readStatus,recordedOutcomes:0,effectiveJudgmentSessions:0,lastEffectiveJudgmentAt:null,
    budgetReservations:0,observedAdapterStarts:0,observedTransportAttempts:0,unknownAdapterSessions:0,unknownTransportSessions:0,
    completionUnconfirmed:0,legacyUnclassified:0,reasons:{}};
}
const AUDIT_OUTCOME_REASONS=new Set(['no_deviation','no_finding','inbox_candidate','in_flight','llm_failed','timeout','timed_out','invalid_output','auditor_error','ledger_unavailable','evidence_read_error','injection_log_read_error','intent_read_error','model_unavailable','provider_rate_limited','provider_unavailable','provider_failed','adapter_cancelled','execution_unknown','adapter_failed','preflight_error','preflight_timeout','dispatch_state_write_error','outcome_write_error','gsa_table_absent','observation_replaced','authorization_blocked','inconclusive']);
const INCONCLUSIVE_OUTCOME_REASONS=new Set(['no_evidence','no_active_principles','missing_injection_event','injection_association_unproven','missing_immutable_principle_version','no_logs','missing_state_db','activation_lifecycle_overwritten_or_out_of_window','verification_error','uncertain_judgments']);
function auditOutcomeReason(value:string):string{
  const [key,suffix]=value.split(':',2);
  if(key==='inconclusive'&&suffix!==undefined&&INCONCLUSIVE_OUTCOME_REASONS.has(suffix))return suffix;
  return key!==undefined&&AUDIT_OUTCOME_REASONS.has(key)?key:'unknown_historical';
}
export interface IdleTurnAuditEffectivenessReport {
  readonly ok: true;
  readonly windowDays: number;
  readonly windowStartIso: string;
  readonly windowEndIso: string;
  /** Historical outcome row count, not a valid judgment count. */
  readonly auditedSessionsTotal: number;
  readonly execution:IdleAuditExecutionSummary;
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
  readonly principleVerdicts: IdleTurnAuditPrincipleVerdictsSummary;
}

function roundRatio4(numerator: number, denominator: number): number | null {
  return denominator > 0 ? Math.round((numerator / denominator) * 10000) / 10000 : null;
}

function emptyPrincipleVerdictsSummary(): IdleTurnAuditPrincipleVerdictsSummary {
  return {
    totalVerdicts: 0,
    modelOmittedCount: 0,
    modelOmittedRate: null,
    truncatedVerdictCount: 0,
    groups: [],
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
  let execution=emptyAuditExecutionSummary('absent');
  let budgetUsedInWindow = 0;
  let totalVerdicts = 0;
  let modelOmittedCount = 0;
  let truncatedVerdictCount = 0;
  const groupMap = new Map<
    string,
    {
      principleId: string;
      routingMode: string;
      priorityTier: IdleTurnAuditPriorityTier;
      followed: number;
      violated: number;
      violatedProven: number;
      notApplicable: number;
      uncertain: number;
      modelOmitted: number;
      truncatedUnobserved: number;
      total: number;
      untruncatedFollowed: number;
      untruncatedViolated: number;
      untruncatedNotApplicable: number;
    }
  >();

  const dbPath = resolveTrajectoryDbPath(input.workspaceDir);
  if (!input.databaseFactory && !fs.existsSync(dbPath)) {
    return {
      ok: true,
      windowDays,
      windowStartIso,
      windowEndIso,
      auditedSessionsTotal,
      execution,
      outcomes,
      budgetUsedInWindow,
      inbox,
      ownerAcceptanceRate: null,
      byHost,
      principleVerdicts: emptyPrincipleVerdictsSummary(),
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
      const cols=new Set((conn.prepare('PRAGMA table_info(idle_audit_outcomes)').all() as {name:string}[]).map(c=>c.name));
      const meta=cols.has('execution_stage')&&cols.has('adapter_started')&&cols.has('transport_attempts')&&cols.has('budget_reserved');
      const executionCounts=meta?conn.prepare(`SELECT
        COALESCE(SUM(adapter_started),0) AS adapterStarts,COALESCE(SUM(transport_attempts),0) AS transportAttempts,
        COALESCE(SUM(adapter_started IS NULL OR outcome='in_flight' OR execution_stage='completion_unconfirmed'),0) AS unknownAdapterSessions,
        COALESCE(SUM(transport_attempts IS NULL OR outcome='in_flight' OR execution_stage='completion_unconfirmed'),0) AS unknownTransportSessions,
        COALESCE(SUM(execution_stage IS NULL),0) AS legacyUnclassified,
        COALESCE(SUM(outcome='in_flight' OR execution_stage='completion_unconfirmed'),0)+(SELECT count(*) FROM idle_audit_outcomes old WHERE old.outcome='in_flight' AND old.audited_at<?) AS completionUnconfirmed
        FROM idle_audit_outcomes WHERE audited_at>=? AND audited_at<=?`).get(windowStartIso,windowStartIso,windowEndIso) as {
          adapterStarts:number;transportAttempts:number;unknownAdapterSessions:number;unknownTransportSessions:number;
          legacyUnclassified:number;completionUnconfirmed:number;
        }:null;
      const proof = [
        ...(tableExists(conn,'idle_audit_principle_verdicts')?["EXISTS (SELECT 1 FROM idle_audit_principle_verdicts v WHERE v.idempotency_key=o.idempotency_key AND v.verdict<>'uncertain')"]:[]),
        ...(tableExists(conn,'idle_audit_intent_verdicts')?["EXISTS (SELECT 1 FROM idle_audit_intent_verdicts v WHERE v.idempotency_key=o.idempotency_key AND v.verdict<>'uncertain')"]:[]),
      ];
      const effective=proof.length?conn.prepare(`SELECT COALESCE(SUM(audited_at>=? AND audited_at<=?),0) AS count,
        max(audited_at) AS last FROM idle_audit_outcomes o
        WHERE o.audited_at<=? AND o.outcome IN ('inbox_candidate','no_deviation','no_finding') AND (${proof.join(' OR ')})`).get(windowStartIso,windowEndIso,windowEndIso) as {count:number;last:string|null}:null;
      const reasonCounts:Record<string,number>={};
      if (Array.isArray(rows)) {
        for (const r of rows) {
          if (!isRecord(r) || typeof r.outcome !== 'string' || typeof r.n !== 'number') continue;
          auditedSessionsTotal += r.n;
          const reason=auditOutcomeReason(r.outcome);reasonCounts[reason]=(reasonCounts[reason]??0)+r.n;
          if (r.outcome === 'inbox_candidate') outcomes.inboxCandidate += r.n;
          else if (r.outcome === 'no_deviation' || r.outcome === 'no_finding') outcomes.noDeviation += r.n;
          else if (r.outcome === 'inconclusive' || r.outcome.startsWith('inconclusive:')) outcomes.inconclusive += r.n;
          else if (r.outcome === 'timed_out' || r.outcome === 'timeout') outcomes.timedOut += r.n;
          else outcomes.other += r.n;
        }
      }
      execution={...emptyAuditExecutionSummary('ok'),recordedOutcomes:auditedSessionsTotal,
        effectiveJudgmentSessions:effective?.count??0,lastEffectiveJudgmentAt:effective?.last??null,reasons:reasonCounts,
        observedAdapterStarts:executionCounts?.adapterStarts??0,observedTransportAttempts:executionCounts?.transportAttempts??0,
        unknownAdapterSessions:executionCounts?.unknownAdapterSessions??auditedSessionsTotal,
        unknownTransportSessions:executionCounts?.unknownTransportSessions??auditedSessionsTotal,
        legacyUnclassified:executionCounts?.legacyUnclassified??auditedSessionsTotal,
        completionUnconfirmed:executionCounts?.completionUnconfirmed??0};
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
        execution={...execution,budgetReservations:budgetUsedInWindow};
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

    if (tableExists(conn, 'idle_audit_principle_verdicts')) {
      const rows: unknown = conn
        .prepare(
          `SELECT principle_id, routing_mode, candidate_priority, display_window_truncated, verdict, reason_code, visibility_verdict
           FROM idle_audit_principle_verdicts
           WHERE audited_at >= ? AND audited_at <= ?`,
        )
        .all(windowStartIso, windowEndIso);
      if (Array.isArray(rows)) {
        for (const r of rows) {
          if (
            !isRecord(r) ||
            typeof r.principle_id !== 'string' ||
            typeof r.routing_mode !== 'string' ||
            typeof r.candidate_priority !== 'number' ||
            typeof r.display_window_truncated !== 'number' ||
            typeof r.verdict !== 'string'
          ) {
            continue;
          }
          const priorityTier: IdleTurnAuditPriorityTier =
            r.candidate_priority === 0 ? 'routine' : 'elevated';
          const key = `${r.principle_id}\0${r.routing_mode}\0${priorityTier}`;
          let acc = groupMap.get(key);
          if (!acc) {
            acc = {
              principleId: r.principle_id,
              routingMode: r.routing_mode,
              priorityTier,
              followed: 0,
              violated: 0,
              violatedProven: 0,
              notApplicable: 0,
              uncertain: 0,
              modelOmitted: 0,
              truncatedUnobserved: 0,
              total: 0,
              untruncatedFollowed: 0,
              untruncatedViolated: 0,
              untruncatedNotApplicable: 0,
            };
            groupMap.set(key, acc);
          }

          totalVerdicts += 1;
          acc.total += 1;
          const isTruncated = r.display_window_truncated === 1;
          if (isTruncated) truncatedVerdictCount += 1;

          if (r.verdict === 'followed') {
            acc.followed += 1;
            if (!isTruncated) acc.untruncatedFollowed += 1;
          } else if (r.verdict === 'violated') {
            acc.violated += 1;
            if (r.visibility_verdict === 'PROVEN') acc.violatedProven += 1;
            if (!isTruncated) acc.untruncatedViolated += 1;
          } else if (r.verdict === 'not_applicable') {
            acc.notApplicable += 1;
            if (!isTruncated) acc.untruncatedNotApplicable += 1;
          } else if (r.verdict === 'uncertain') {
            acc.uncertain += 1;
            if (!isTruncated && r.reason_code === 'model_omitted') {
              acc.modelOmitted += 1;
              modelOmittedCount += 1;
            }
            if (isTruncated && r.reason_code === 'display_window_truncated') {
              acc.truncatedUnobserved += 1;
            }
          }
        }
      }
    }
  } catch {
    execution=emptyAuditExecutionSummary('unreadable');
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
  const ownerAcceptanceRate = roundRatio4(inbox.approved + inbox.acknowledged, reviewedCount);

  const compareCodeUnits = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
  const groups: IdleTurnAuditPrincipleMetricRow[] = [...groupMap.values()]
    .sort((a, b) => {
      const pid = compareCodeUnits(a.principleId, b.principleId);
      if (pid !== 0) return pid;
      const rm = compareCodeUnits(a.routingMode, b.routingMode);
      if (rm !== 0) return rm;
      return compareCodeUnits(a.priorityTier, b.priorityTier);
    })
    .map((acc) => ({
      principleId: acc.principleId,
      routingMode: acc.routingMode,
      priorityTier: acc.priorityTier,
      followed: acc.followed,
      violated: acc.violated,
      violatedProven: acc.violatedProven,
      notApplicable: acc.notApplicable,
      uncertain: acc.uncertain,
      modelOmitted: acc.modelOmitted,
      truncatedUnobserved: acc.truncatedUnobserved,
      total: acc.total,
      untruncatedFollowed: acc.untruncatedFollowed,
      untruncatedViolated: acc.untruncatedViolated,
      untruncatedNotApplicable: acc.untruncatedNotApplicable,
      visibleApplicabilityRate: roundRatio4(
        acc.untruncatedFollowed + acc.untruncatedViolated,
        acc.untruncatedFollowed + acc.untruncatedViolated + acc.untruncatedNotApplicable,
      ),
      observedAdherenceRate: roundRatio4(
        acc.untruncatedFollowed,
        acc.untruncatedFollowed + acc.untruncatedViolated,
      ),
      effectiveViolationRate: roundRatio4(acc.violatedProven, acc.followed + acc.violated),
      uncertainRate: roundRatio4(acc.uncertain, acc.total),
    }));

  return {
    ok: true,
    windowDays,
    windowStartIso,
    windowEndIso,
    auditedSessionsTotal,
    execution,
    outcomes,
    budgetUsedInWindow,
    inbox,
    ownerAcceptanceRate,
    byHost,
    principleVerdicts: {
      totalVerdicts,
      modelOmittedCount,
      modelOmittedRate: roundRatio4(modelOmittedCount, totalVerdicts - truncatedVerdictCount),
      truncatedVerdictCount,
      groups,
    },
  };
}
