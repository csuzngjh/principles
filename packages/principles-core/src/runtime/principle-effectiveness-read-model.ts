/**
 * Principle Effectiveness read model — SPEC-PD-PIPELINE-SPINE-001 §6 Phase 5 (PRI-1295).
 *
 * One strictly read-only, per-principle tally over records PD already keeps.
 * It answers three questions and nothing more:
 *
 *   1. Delivery   — in how many sessions was the principle returned to the
 *                   calling context (session x principle presence rows), and
 *                   which delivery confirmations were recorded.
 *   2. Behavior   — is there runtime-verified application evidence (a gate
 *                   block / correction that actually executed), and how much
 *                   is only the agent's own claim.
 *   3. Recurrence — did a Pain anchored to this principle recur after it was
 *                   activated.
 *
 * Evidence rules (behavior-deviation contract §1/§4.3, ADR-0027 §2, receipt
 * design §13, TECH §3.8):
 *   - delivery/presence proves the principle was returned, never read,
 *     understood or followed;
 *   - `agent_claimed` and `runtime_verified` are tallied in separate lanes
 *     and never upgraded into each other;
 *   - task completion, successful tool calls and the absence of problems are
 *     never read as adherence — they are not queried at all;
 *   - `v_principle_effectiveness`, `principle_events` and the ledger's static
 *     `adherenceRate` / `valueScore` are never consulted;
 *   - an empty section is "not observed within the retained window", never
 *     "never happened";
 *   - a same-anchor Pain the pipeline holds out of diagnosis is an incomplete
 *     candidate (AGENTS.md §1): counted apart and never described as an
 *     observed recurrence. "Held" is the pipeline's own rule, not a second
 *     one — a recovery disposition that waits for or is blocked from its
 *     evidence (`DIAGNOSIS_HELD_RECOVERY_STATES`), or a behavior target with
 *     no proof and no independent Owner statement (`missingBehaviorProof`);
 *   - evidence insufficiency stays `insufficient_evidence` with the missing
 *     reasons listed (rc-9). No score, rate or ranking is computed.
 *
 * The same gate event is recorded twice — once as a `rule_blocked` receipt
 * row (principle_applications) and once as a runtime_verified application
 * row (intervention_evidence_records). The two lanes are reported side by
 * side and never summed.
 *
 * Ticket-vs-reality notes (the PRI-1295 PR records the same):
 *   - the Pain anchor is persisted on state.db `tasks.diagnostic_json.anchor`
 *     (`parsePainAnchor`), not on trajectory `pain_events`, which has no
 *     anchor column; `pain_events` supplies the Pain occurrence time only;
 *   - trajectory `gate_blocks` rows carry no principle/rule key and cannot be
 *     attributed to one principle; the attributable record of the same gate
 *     event is the `rule_blocked` receipt row and the runtime_verified
 *     application row written in the same deny path.
 *
 * Bounded reads (the excess is always reported, never dropped silently):
 *   - the anchor scan stops at PRINCIPLE_EFFECTIVENESS_SCAN_LIMIT diagnosis tasks;
 *   - the intervention evidence audit read is paged by the store (200 records
 *     per kind) and walked through its cursors up to
 *     PRINCIPLE_EFFECTIVENESS_AUDIT_RECORD_LIMIT records per tallied kind. No
 *     production path prunes these records today, so a long-lived principle
 *     can exceed it: the ledger counts are then lower bounds and the status
 *     degrades.
 *
 * Strictly read-only, same contract as pain-recall-read-model.ts: WAL-mode
 * databases are read through `stageWalSnapshot`, only rollback-journal
 * databases are opened in place, nothing is created, migrated or repaired.
 * Missing stays missing, unreadable stays unreadable, and neither is ever
 * reported as an empty result. (The pd-cli entry point additionally appends
 * its standard `cli_invocation` telemetry line for every command; that write
 * belongs to the CLI, not to this read model.)
 */
import * as fs from 'fs';
import { readRulePolicyFollowUp, unavailableFollowUp } from './rule-policy-follow-up.js';
import * as path from 'path';
import { readLedgerState } from '../principle-tree-ledger.js';
import { resolvePrincipleFromArtifact } from './activation/prompt-activation-reader-contract.js';
import { openTrajectoryDbReadonly } from '../trajectory-store.js';
import { missingBehaviorProof } from './behavior-target-provenance.js';
import { parsePainAnchor } from './context-payload.js';
import { DIAGNOSIS_HELD_RECOVERY_STATES } from './pain-admission-disposition.js';
import { stageWalSnapshot, type SourceAvailability } from './pain-recall-read-model.js';
import { DIAGNOSIS_TASK_PREFIX, canonicalPainIdFromTaskRef } from './pain-task-ref.js';
import { RECEIPT_RETENTION_POLICY_DAYS } from './receipt-coverage.js';
import type { SqliteConnection } from './store/sqlite-connection.js';
import { SqliteInterventionEvidenceStore } from './store/sqlite-intervention-evidence-store.js';
import type { InterventionAuditReadOptions } from './store/sqlite-intervention-evidence-store.js';
import { RuntimeStateManager } from './store/runtime-state-manager.js';
import { resolveStateDbPath, resolveTrajectoryDbPath } from './store/storage-paths.js';
import { planReadonlyOpen } from './store/sqlite-open.js';
import { DELIVERY_CONFIRMATIONS } from './types/intervention-evidence-contract.js';
import type {
  InterventionAuditCursor,
  InterventionAuditRecordSummary,
  InterventionAuditRelations,
  InterventionAuditSelector,
} from './types/intervention-evidence-contract.js';

export const PRINCIPLE_EFFECTIVENESS_SCHEMA_VERSION = 'pd.principle-effectiveness.v1';

/**
 * Upper bound on diagnosis tasks scanned for anchors. The excess is reported
 * as `truncated` (and degrades the status), never dropped silently.
 */
export const PRINCIPLE_EFFECTIVENESS_SCAN_LIMIT = 5000;

/**
 * Upper bound on intervention evidence records read per tallied kind. The
 * evidence store pages its audit read; this read model walks those pages to
 * the end and reports anything beyond this bound as a lower bound
 * (`intervention_evidence_truncated`), never as a complete count.
 */
export const PRINCIPLE_EFFECTIVENESS_AUDIT_RECORD_LIMIT = 5000;

const RECURRENCE_ITEM_LIMIT = 50;
/** The store clamps audit pages to [1, 200]; the ceiling keeps the page count low. */
const INTERVENTION_AUDIT_PAGE_LIMIT = 200;
/**
 * Safety bound on follow-up audit reads per tallied kind (the first read is
 * not counted): a cursor walk that never ends must not hang a read-only
 * command, and one large kind must not cut the other kind's walk short. The
 * documented per-kind RECORD cap is enforced separately, on the tallied
 * count, so the cap holds whatever page size the store returns.
 */
const INTERVENTION_AUDIT_PAGE_BUDGET = Math.ceil(PRINCIPLE_EFFECTIVENESS_AUDIT_RECORD_LIMIT / INTERVENTION_AUDIT_PAGE_LIMIT);
const PAIN_ID_CHUNK = 400;

type StateDb = ReturnType<SqliteConnection['getDb']>;
type TrajectoryDb = ReturnType<typeof openTrajectoryDbReadonly>;

export type PrincipleEffectivenessStatus =
  | 'ok'
  | 'degraded'
  | 'principle_not_found'
  | 'source_missing'
  | 'source_unreadable';

/**
 * Closed verdict set. None of the values is an effectiveness judgement:
 * `enforcement_observed` only says a governance action executed, and
 * `observed_deviation` only says a same-anchor Pain recurred.
 */
export type PrincipleEffectivenessVerdict =
  | 'insufficient_evidence'
  | 'enforcement_observed'
  | 'observed_deviation';

export type RecurrenceTimeSource = 'pain_events' | 'task_created_at';

export interface ActivationWindow {
  activationId: string;
  channel: string;
  activatedAt: string;
  deactivatedAt: string | null;
}

/** Ids, times and counts only — a recurrence item never carries Pain text. */
export interface SameAnchorRecurrenceItem {
  painId: string;
  occurredAt: string;
  timeSource: RecurrenceTimeSource;
  anchorRef: string;
  taskId: string;
  hostKind: string | null;
}

export interface PrincipleEffectivenessReport {
  readonly followUp: ReturnType<typeof readRulePolicyFollowUp>;
  readonly schemaVersion: typeof PRINCIPLE_EFFECTIVENESS_SCHEMA_VERSION;
  readonly readOnly: true;
  readonly status: PrincipleEffectivenessStatus;
  readonly reason?: string;
  readonly nextAction?: string;
  readonly warnings: readonly string[];
  readonly principleId: string;
  readonly sources: {
    readonly ledger: SourceAvailability;
    readonly stateDb: SourceAvailability;
    readonly trajectoryDb: SourceAvailability;
  };
  readonly activations: {
    readonly count: number;
    readonly firstActivatedAt: string | null;
    /** null when the principle has no activation row at all. */
    readonly anyCurrentlyActive: boolean | null;
    readonly windows: readonly ActivationWindow[];
  };
  readonly delivery: {
    /** Session x principle presence rows: "returned to the calling context in N sessions". */
    readonly sessionsWithPresence: number;
    /**
     * Sessions whose id carries the `:subagent:` marker (the shape the
     * OpenClaw prompt hook already treats as agent-to-agent traffic). Other
     * internal sessions are not distinguishable from stored evidence.
     */
    readonly subagentSessionsWithPresence: number;
    readonly presenceRowsWithoutSession: number;
    readonly evidence: {
      readonly available: boolean;
      /** Set when the ledger is unavailable or was not read completely (bound exceeded / no usable cursor). */
      readonly incompleteReason?: string;
      /** False when records remain unread: every count in this section is then a lower bound. */
      readonly complete: boolean;
      /**
       * Delivery observations in the intervention evidence ledger — one per
       * (session, run/turn, activation) record. A different unit from
       * sessionsWithPresence (sessions); the two are never compared.
       */
      readonly records: number;
      readonly byHost: Readonly<Record<string, number>>;
      /** Strongest delivery confirmation recorded; null when there is no delivery record. */
      readonly maxConfirmation: string | null;
    };
  };
  readonly behaviorEvidence: {
    readonly receiptLedger: {
      readonly ruleBlocked: number;
      readonly autoCorrectApplied: number;
      readonly selfReported: number;
    };
    readonly interventionLedger: {
      readonly available: boolean;
      readonly complete: boolean;
      readonly runtimeVerified: number;
      readonly toolBlocked: number;
      readonly autoCorrectApplied: number;
      readonly agentClaimed: number;
      readonly pendingAssociation: number;
      /** Distinct (record, field, missing key) references among the tallied records, across every page read. */
      readonly unresolvedReferences: number;
    };
    /** At least one runtime-verified record in either lane (the lanes overlap — never summed). */
    readonly runtimeVerifiedObserved: boolean;
    /** At least one agent-claimed record in either lane. Never independent evidence. */
    readonly agentClaimedObserved: boolean;
  };
  readonly sameAnchorPainRecurrence: {
    /** False when the principle has no activation timestamp to compare against. */
    readonly evaluated: boolean;
    readonly windowFrom: string | null;
    readonly count: number;
    readonly items: readonly SameAnchorRecurrenceItem[];
    readonly itemsTruncated: boolean;
    readonly excludedBeforeActivation: number;
    readonly anchorRefs: readonly string[];
    readonly scan: {
      readonly tasksScanned: number;
      readonly truncated: boolean;
      readonly unparseableDiagnosticJson: number;
      /** Historical rows written before the anchor was structured: unknown, never "no anchor". */
      readonly anchorNotRecorded: number;
      readonly anchorMalformed: number;
      readonly otherAnchor: number;
      readonly invalidTimestamp: number;
      /**
       * Same-anchor diagnosis tasks the pipeline holds out of diagnosis: a
       * recovery disposition still waiting for or blocked from evidence, or
       * a behavior target with no proof and no independent Owner statement.
       * Never counted in `count` (AGENTS.md §1).
       */
      readonly incompleteCandidates: number;
      readonly timeSource: 'not_evaluated' | 'none' | RecurrenceTimeSource | 'mixed';
    };
  };
  readonly verdict: PrincipleEffectivenessVerdict;
  /** Closed reason codes naming the evidence this report could not use: an `insufficient_evidence` verdict, a degraded status, or candidates left out of a count. */
  readonly missingEvidence: readonly string[];
  readonly retention: {
    readonly receiptWindowDays: number;
    readonly observedFrom: string | null;
    readonly lastObservedAt: string | null;
  };
  readonly semantics: readonly string[];
}

export const PRINCIPLE_EFFECTIVENESS_SEMANTICS: readonly string[] = [
  'presence counts are session x principle rows: the principle was returned to the calling context; never that it was read, understood or followed',
  'delivery.evidence.records counts per-run delivery records (session x run/turn x activation); sessionsWithPresence counts sessions — different units, never compared',
  'agent_claimed (self-report) is the agent\'s own claim and is never upgraded to runtime-verified evidence',
  'runtime_verified records prove a governance action executed (a block or correction returned to the host); they do not prove the principle is effective',
  'task completion, successful tool calls and the absence of problems are never read as adherence',
  'an empty section means "not observed within the retained window", never "never happened"',
  'a same-anchor Pain after activation is an observed recurrence signal, not proof that the principle failed',
  'a same-anchor Pain that the pipeline holds for evidence (a waiting or blocked recovery disposition, or no behavior proof) is an incomplete candidate: counted apart (scan.incompleteCandidates), never as an observed recurrence',
  'trajectory gate_blocks rows carry no principle key and are not attributed here; the attributable record of a gate block is the receipt / intervention application row written in the same deny path',
  'receipt rows keyed only by a rule id are not attributed to a principle here',
  'diagnosis tasks without a structured anchor are counted as anchor_not_recorded (unknown), never as "no anchor"',
  'no effectiveness score, success rate or ranking is computed',
];

// ── untrusted-row guards (rc-1 / rc-2 / rc-5) ────────────────────────────────

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function ownString(row: Record<string, unknown>, key: string): string | null {
  const value = row[key];
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function count(row: Record<string, unknown>, key: string): number {
  const value = row[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function parseIso(value: unknown): number | null {
  return typeof value === 'string' && Number.isFinite(Date.parse(value)) ? Date.parse(value) : null;
}

const ERROR_DETAIL_MAX_LENGTH = 160;

/** Bounded single-line preview of an unknown error for an operator-facing next action (rc-8). */
function errorDetail(err: unknown): string {
  const text = err instanceof Error ? err.message : String(err);
  return text.replace(/\s+/gu, ' ').slice(0, ERROR_DETAIL_MAX_LENGTH);
}

function parseDiagnosticJson(raw: unknown): Record<string, unknown> | 'unparseable' {
  if (typeof raw !== 'string' || raw.length === 0) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    // An empty and an explicit null payload both mean "nothing was recorded".
    if (parsed === null) return {};
    return isRecord(parsed) ? parsed : 'unparseable';
  } catch {
    return 'unparseable';
  }
}

/** Rank on the delivery confirmation ladder (weakest → strongest); -1 when absent or unknown. */
function confirmationRank(confirmation: unknown): number {
  return typeof confirmation === 'string'
    ? DELIVERY_CONFIRMATIONS.findIndex((value) => value === confirmation)
    : -1;
}

// ── zeroed sections for the early-return reports ────────────────────────────

function noEvidence(): Pick<PrincipleEffectivenessReport, 'activations' | 'delivery' | 'behaviorEvidence' | 'sameAnchorPainRecurrence'> {
  return {
    activations: { count: 0, firstActivatedAt: null, anyCurrentlyActive: null, windows: [] },
    delivery: {
      sessionsWithPresence: 0,
      subagentSessionsWithPresence: 0,
      presenceRowsWithoutSession: 0,
      evidence: { available: false, complete: false, records: 0, byHost: {}, maxConfirmation: null },
    },
    behaviorEvidence: {
      receiptLedger: { ruleBlocked: 0, autoCorrectApplied: 0, selfReported: 0 },
      interventionLedger: {
        available: false, complete: false, runtimeVerified: 0, toolBlocked: 0, autoCorrectApplied: 0,
        agentClaimed: 0, pendingAssociation: 0, unresolvedReferences: 0,
      },
      runtimeVerifiedObserved: false,
      agentClaimedObserved: false,
    },
    sameAnchorPainRecurrence: {
      evaluated: false, windowFrom: null, count: 0, items: [], itemsTruncated: false,
      excludedBeforeActivation: 0, anchorRefs: [],
      scan: {
        tasksScanned: 0, truncated: false, unparseableDiagnosticJson: 0, anchorNotRecorded: 0,
        anchorMalformed: 0, otherAnchor: 0, invalidTimestamp: 0, incompleteCandidates: 0, timeSource: 'not_evaluated',
      },
    },
  };
}

function earlyReport(input: {
  principleId: string;
  status: PrincipleEffectivenessStatus;
  sources: PrincipleEffectivenessReport['sources'];
  reason: string;
  nextAction: string;
  missingEvidence: readonly string[];
}): PrincipleEffectivenessReport {
  return {
    schemaVersion: PRINCIPLE_EFFECTIVENESS_SCHEMA_VERSION,
    readOnly: true,
    followUp: unavailableFollowUp(input.reason),
    status: input.status,
    reason: input.reason,
    nextAction: input.nextAction,
    warnings: [],
    principleId: input.principleId,
    sources: input.sources,
    ...noEvidence(),
    verdict: 'insufficient_evidence',
    missingEvidence: input.missingEvidence,
    retention: { receiptWindowDays: RECEIPT_RETENTION_POLICY_DAYS, observedFrom: null, lastObservedAt: null },
    semantics: PRINCIPLE_EFFECTIVENESS_SEMANTICS,
  };
}

// ── state.db lanes ──────────────────────────────────────────────────────────

interface ActivationsLane {
  windows: ActivationWindow[];
  firstActivatedAt: string | null;
  firstActivatedAtMs: number | null;
}

function readActivations(db: StateDb, principleId: string): ActivationsLane {
  const rows: unknown[] = db.prepare(`
    SELECT a.activation_id, a.channel, a.activated_at, a.deactivated_at,
           a.idempotency_key, a.artifact_id, a.action, a.target_ref,
           p.source_principle_id, p.artifact_kind, p.validation_status,
           CASE WHEN p.source_principle_id IS NULL THEN p.content_json ELSE NULL END AS content_json
    FROM activations a JOIN pi_artifacts p ON a.artifact_id = p.artifact_id
    WHERE p.source_principle_id = ?
       OR (p.source_principle_id IS NULL AND a.channel = 'prompt'
           AND a.action = 'prompt_activate' AND a.target_ref = ?)
    ORDER BY a.activated_at ASC
  `).all(principleId, `ledger://${principleId}`);
  const lane: ActivationsLane = { windows: [], firstActivatedAt: null, firstActivatedAtMs: null };
  for (const row of rows) {
    if (!isRecord(row)) continue;
    const activationId = ownString(row, 'activation_id');
    const channel = ownString(row, 'channel');
    const activatedAt = ownString(row, 'activated_at');
    if (activationId === null || channel === null || activatedAt === null) continue;
    // A legacy unstamped prompt may still resolve by exact formal content identity and target.
    // The production reader, not this SQL query alone, decides whether those facts agree.
    if (row.source_principle_id === null) {
      const idempotencyKey = ownString(row, 'idempotency_key');
      const artifactId = ownString(row, 'artifact_id');
      const targetRef = ownString(row, 'target_ref');
      if (channel !== 'prompt' || row.action !== 'prompt_activate' || idempotencyKey === null
        || artifactId === null || targetRef === null) continue;
      const resolved = resolvePrincipleFromArtifact(row, { activationId, idempotencyKey, artifactId,
        channel: 'prompt', action: 'prompt_activate', targetRef, activatedAt,
        deactivatedAt: ownString(row, 'deactivated_at') });
      if (!resolved.ok || resolved.principle.identityKind !== 'ledger_uuid' || resolved.principle.principleId !== principleId) continue;
    }
    lane.windows.push({
      activationId,
      channel,
      activatedAt,
      deactivatedAt: ownString(row, 'deactivated_at'),
    });
    const activatedAtMs = parseIso(activatedAt);
    if (activatedAtMs !== null && (lane.firstActivatedAtMs === null || activatedAtMs < lane.firstActivatedAtMs)) {
      lane.firstActivatedAtMs = activatedAtMs;
      lane.firstActivatedAt = activatedAt;
    }
  }
  return lane;
}

interface ReceiptLane {
  sessionsWithPresence: number;
  subagentSessionsWithPresence: number;
  presenceRowsWithoutSession: number;
  ruleBlocked: number;
  autoCorrectApplied: number;
  selfReported: number;
  observedFromMs: number | null;
  observedFromIso: string | null;
  lastObservedAtMs: number | null;
  lastObservedAtIso: string | null;
}

function readReceipts(db: StateDb, principleId: string): ReceiptLane {
  // `:subagent:` in the session id is the existing agent-to-agent marker the
  // OpenClaw prompt hook tests (prompt-helpers isAgentToAgent).
  const rows: unknown[] = db.prepare(`
    SELECT kind, level, COUNT(*) AS n,
           COUNT(DISTINCT CASE WHEN kind = 'prompt_injected' AND session_id IS NOT NULL THEN session_id END) AS with_session,
           SUM(CASE WHEN kind = 'prompt_injected' AND session_id IS NULL THEN 1 ELSE 0 END) AS without_session,
           COUNT(DISTINCT CASE WHEN kind = 'prompt_injected' AND session_id LIKE '%:subagent:%' THEN session_id END) AS subagent,
           MIN(created_at) AS first_at, MAX(created_at) AS last_at
    FROM principle_applications
    WHERE principle_id = ?
    GROUP BY kind, level
  `).all(principleId);
  const lane: ReceiptLane = {
    sessionsWithPresence: 0, subagentSessionsWithPresence: 0, presenceRowsWithoutSession: 0,
    ruleBlocked: 0, autoCorrectApplied: 0, selfReported: 0,
    observedFromMs: null, observedFromIso: null, lastObservedAtMs: null, lastObservedAtIso: null,
  };
  for (const row of rows) {
    if (!isRecord(row)) continue;
    const kind = ownString(row, 'kind');
    const level = ownString(row, 'level');
    if (kind === 'prompt_injected' && level === 'presence') {
      lane.sessionsWithPresence += count(row, 'with_session');
      lane.presenceRowsWithoutSession += count(row, 'without_session');
      lane.subagentSessionsWithPresence += count(row, 'subagent');
    } else if (level === 'effect' && kind === 'rule_blocked') {
      lane.ruleBlocked += count(row, 'n');
    } else if (level === 'effect' && kind === 'auto_correct_applied') {
      lane.autoCorrectApplied += count(row, 'n');
    } else if (level === 'effect' && kind === 'self_reported') {
      lane.selfReported += count(row, 'n');
    }
    const firstAt = parseIso(row.first_at);
    const lastAt = parseIso(row.last_at);
    if (firstAt !== null && (lane.observedFromMs === null || firstAt < lane.observedFromMs)) {
      lane.observedFromMs = firstAt;
      lane.observedFromIso = ownString(row, 'first_at');
    }
    if (lastAt !== null && (lane.lastObservedAtMs === null || lastAt > lane.lastObservedAtMs)) {
      lane.lastObservedAtMs = lastAt;
      lane.lastObservedAtIso = ownString(row, 'last_at');
    }
  }
  return lane;
}

interface InterventionLane {
  available: boolean;
  /** Why the ledger could not be read completely (not initialized, read bound exceeded, no usable cursor). */
  incompleteReason?: string;
  complete: boolean;
  deliveryRecords: number;
  deliveryByHost: Record<string, number>;
  maxConfirmation: string | null;
  runtimeVerified: number;
  toolBlocked: number;
  autoCorrectApplied: number;
  agentClaimed: number;
  pendingAssociation: number;
  unresolvedReferences: number;
}

/** Record kinds this read model tallies. Episodes, effects and outcomes come back from the store too but are never read here. */
type TalliedAuditKind = 'delivery' | 'application';

/** Adds one not-yet-counted record to the lane; returns the delivery confirmation rank (-1 otherwise). */
function tallyAuditRecord(lane: InterventionLane, record: InterventionAuditRecordSummary, kind: TalliedAuditKind): number {
  const payload: unknown = record.payload;
  if (kind === 'delivery') {
    lane.deliveryRecords += 1;
    const host = record.nativeRefs.hostKind;
    lane.deliveryByHost[host] = (lane.deliveryByHost[host] ?? 0) + 1;
    return isRecord(payload) ? confirmationRank(payload.confirmation) : -1;
  }
  if (isRecord(payload)) {
    if (payload.proofMethod === 'runtime_verified') {
      lane.runtimeVerified += 1;
      if (payload.action === 'tool_blocked') lane.toolBlocked += 1;
      else if (payload.action === 'auto_correct_applied') lane.autoCorrectApplied += 1;
    } else if (payload.proofMethod === 'agent_claimed') {
      lane.agentClaimed += 1;
    }
  }
  if (record.associationStatus === 'pending_association') lane.pendingAssociation += 1;
  return -1;
}

function readInterventionEvidence(store: SqliteInterventionEvidenceStore, principleId: string): InterventionLane {
  const lane: InterventionLane = {
    available: false, complete: false, deliveryRecords: 0, deliveryByHost: {}, maxConfirmation: null,
    runtimeVerified: 0, toolBlocked: 0, autoCorrectApplied: 0, agentClaimed: 0, pendingAssociation: 0, unresolvedReferences: 0,
  };
  const selector: InterventionAuditSelector = { type: 'principle', principleId };
  const pageOptions: InterventionAuditReadOptions = { limit: INTERVENTION_AUDIT_PAGE_LIMIT };
  const first = store.readAuditRelations(selector, pageOptions);
  if (!first.available) {
    lane.incompleteReason = first.reason;
    return lane;
  }
  lane.available = true;

  // Each read returns one page per kind, but a cursor advances only its own
  // kind: every other section of a follow-up read repeats page 1. Counted ids
  // make that repeat exact, whatever order the pages arrive in.
  const seen: Record<TalliedAuditKind, Set<string>> = { delivery: new Set<string>(), application: new Set<string>() };
  let maxRank = -1;
  const walk = (relations: InterventionAuditRelations, only: TalliedAuditKind | null): void => {
    if (only === null || only === 'delivery') {
      for (const record of relations.deliveries) {
        if (seen.delivery.has(record.evidenceId)) continue;
        seen.delivery.add(record.evidenceId);
        maxRank = Math.max(maxRank, tallyAuditRecord(lane, record, 'delivery'));
      }
    }
    if (only === null || only === 'application') {
      for (const record of relations.applications) {
        if (seen.application.has(record.evidenceId)) continue;
        seen.application.add(record.evidenceId);
        tallyAuditRecord(lane, record, 'application');
      }
    }
  };
  const pending: { kind: TalliedAuditKind; after: InterventionAuditCursor }[] = [];
  let incompleteReason: string | undefined;
  const queue = (relations: InterventionAuditRelations, kind: TalliedAuditKind): void => {
    const page = relations.pages[kind];
    if (!page.hasMore) return;
    if (page.nextCursor === null) {
      // More records exist but the store gave nothing to resume from.
      incompleteReason = 'audit_cursor_unavailable';
      return;
    }
    pending.push({ kind, after: page.nextCursor });
  };

  // The store reports unresolved references per read and only for the rows
  // that read returned, so they are collected across the walk and keyed by
  // record + field. Only references owned by tallied records are counted: a
  // follow-up read repeats page 1 of the other kinds.
  const unresolvedSeen = new Set<string>();
  const collectUnresolved = (relations: InterventionAuditRelations): void => {
    for (const reference of relations.unresolvedReferences) {
      if (!seen.delivery.has(reference.evidenceId) && !seen.application.has(reference.evidenceId)) continue;
      unresolvedSeen.add(`${reference.evidenceId}\u0000${reference.field}\u0000${reference.missingKey}`);
    }
  };

  walk(first.relations, null);
  collectUnresolved(first.relations);
  queue(first.relations, 'delivery');
  queue(first.relations, 'application');

  // The read bound applies to each tallied kind on its own. The record cap
  // (the documented limit, exact: a kind at the cap is complete, one record
  // more degrades) is checked on the tallied count; the page budget below is
  // only the hang safety.
  const followUpReads: Record<TalliedAuditKind, number> = { delivery: 0, application: 0 };
  while (pending.length > 0) {
    const next = pending.shift();
    if (next === undefined) break;
    if (seen[next.kind].size >= PRINCIPLE_EFFECTIVENESS_AUDIT_RECORD_LIMIT) {
      // That kind reached its record cap; its remaining pages are dropped and
      // every count in that lane stays a lower bound. The other kind keeps walking.
      incompleteReason = 'audit_read_bound_exceeded';
      continue;
    }
    if (followUpReads[next.kind] >= INTERVENTION_AUDIT_PAGE_BUDGET) {
      // That kind's remaining pages are dropped; the other kind keeps walking.
      incompleteReason = 'audit_read_bound_exceeded';
      continue;
    }
    followUpReads[next.kind] += 1;
    const page = store.readAuditRelations(selector, { ...pageOptions, cursor: { kind: next.kind, after: next.after } });
    if (!page.available) {
      incompleteReason = page.reason;
      break;
    }
    walk(page.relations, next.kind);
    collectUnresolved(page.relations);
    queue(page.relations, next.kind);
  }

  lane.complete = pending.length === 0 && incompleteReason === undefined;
  lane.incompleteReason = incompleteReason;
  lane.unresolvedReferences = unresolvedSeen.size;
  lane.maxConfirmation = maxRank >= 0 ? DELIVERY_CONFIRMATIONS[maxRank] ?? null : null;
  return lane;
}

// ── same-anchor scan ────────────────────────────────────────────────────────

interface AnchorMatch {
  painId: string;
  anchorRef: string;
  taskId: string;
  taskCreatedAt: string | null;
}

interface AnchorScan {
  matches: AnchorMatch[];
  scanned: number;
  truncated: boolean;
  unparseable: number;
  anchorNotRecorded: number;
  anchorMalformed: number;
  otherAnchor: number;
  /** Same-anchor tasks the pipeline holds out of diagnosis (never in `matches`). */
  incompleteCandidates: number;
}

function scanAnchoredTasks(db: StateDb, principleId: string, workspaceDir: string): AnchorScan {
  const rows: unknown[] = db.prepare(`
    SELECT task_id, created_at, input_ref, diagnostic_json
    FROM tasks
    WHERE substr(task_id, 1, ?) = ?
    ORDER BY created_at DESC
    LIMIT ?
  `).all(DIAGNOSIS_TASK_PREFIX.length, DIAGNOSIS_TASK_PREFIX, PRINCIPLE_EFFECTIVENESS_SCAN_LIMIT + 1);
  const scan: AnchorScan = {
    matches: [], scanned: 0, truncated: rows.length > PRINCIPLE_EFFECTIVENESS_SCAN_LIMIT,
    unparseable: 0, anchorNotRecorded: 0, anchorMalformed: 0, otherAnchor: 0, incompleteCandidates: 0,
  };
  const seen = new Set<string>();
  const bounded = rows.slice(0, PRINCIPLE_EFFECTIVENESS_SCAN_LIMIT);
  for (const row of bounded) {
    scan.scanned += 1;
    if (!isRecord(row)) {
      scan.unparseable += 1;
      continue;
    }
    const taskId = ownString(row, 'task_id');
    if (taskId === null) {
      scan.unparseable += 1;
      continue;
    }
    const parsed = parseDiagnosticJson(row.diagnostic_json);
    if (parsed === 'unparseable') {
      scan.unparseable += 1;
      continue;
    }
    if (!Object.hasOwn(parsed, 'anchor') || parsed.anchor === undefined) {
      scan.anchorNotRecorded += 1;
      continue;
    }
    const anchor = parsePainAnchor(parsed.anchor);
    if (anchor === undefined) {
      scan.anchorMalformed += 1;
      continue;
    }
    if (anchor.type !== 'established_principle') {
      scan.otherAnchor += 1;
      continue;
    }
    // Canonical anchor spelling is `<principleId>@<version>` (same rule the MCP
    // submit authority enforces): an `established_principle` anchor spelled any
    // other way is malformed, and a different id is simply another principle's anchor.
    const at = anchor.ref.lastIndexOf('@');
    const anchoredPrincipleId = at > 0 ? anchor.ref.slice(0, at) : null;
    const version = at > 0 ? anchor.ref.slice(at + 1) : '';
    if (anchoredPrincipleId === null || !/^\d+$/u.test(version)) {
      scan.anchorMalformed += 1;
      continue;
    }
    if (anchoredPrincipleId !== principleId) {
      scan.otherAnchor += 1;
      continue;
    }
    // A same-anchor Pain is an observed recurrence only when the pipeline
    // treats it as a complete event — the two gates the diagnosis candidate
    // picker and the manual entry point apply: a recovery disposition that
    // holds the task for evidence, or a behavior target with no proof and no
    // independent Owner statement. A held task is an incomplete candidate,
    // counted apart and never described as an observed deviation (AGENTS.md §1).
    // The proof check is scoped exactly as the pipeline scopes it — the
    // stored workspace path must equal the one this report is opened with.
    const recovery: unknown = parsed.recovery;
    const recoveryState = isRecord(recovery) ? ownString(recovery, 'state') : null;
    const inputRef = ownString(row, 'input_ref');
    const diagnosticJson = typeof row.diagnostic_json === 'string' ? row.diagnostic_json : undefined;
    const heldForEvidence = recoveryState !== null && DIAGNOSIS_HELD_RECOVERY_STATES.some((state) => state === recoveryState);
    if (heldForEvidence
      || missingBehaviorProof({ taskId, inputRef: inputRef ?? undefined, diagnosticJson }, workspaceDir)) {
      scan.incompleteCandidates += 1;
      continue;
    }
    const painId = ownString(parsed, 'sourcePainId')
      ?? (inputRef === null ? null : canonicalPainIdFromTaskRef(inputRef))
      ?? canonicalPainIdFromTaskRef(taskId);
    if (seen.has(painId)) continue;
    seen.add(painId);
    scan.matches.push({ painId, anchorRef: anchor.ref, taskId, taskCreatedAt: ownString(row, 'created_at') });
  }
  return scan;
}

// ── trajectory.db time authority ────────────────────────────────────────────

interface PainTime {
  occurredAt: string;
  hostKind: string | null;
}

function readPainTimes(trajectoryDb: TrajectoryDb | null, painIds: readonly string[]): Map<string, PainTime> {
  const times = new Map<string, PainTime>();
  if (trajectoryDb === null || painIds.length === 0) return times;
  for (let offset = 0; offset < painIds.length; offset += PAIN_ID_CHUNK) {
    const chunk = painIds.slice(offset, offset + PAIN_ID_CHUNK);
    const placeholders = chunk.map(() => '?').join(', ');
    const rows: unknown[] = trajectoryDb
      .prepare(`SELECT canonical_pain_id, created_at, host_kind FROM pain_events WHERE canonical_pain_id IN (${placeholders})`)
      .all(...chunk);
    for (const row of rows) {
      if (!isRecord(row)) continue;
      const painId = ownString(row, 'canonical_pain_id');
      const occurredAt = ownString(row, 'created_at');
      if (painId === null || occurredAt === null || times.has(painId)) continue;
      times.set(painId, { occurredAt, hostKind: ownString(row, 'host_kind') });
    }
  }
  return times;
}

// ── report assembly ─────────────────────────────────────────────────────────

function assembleReport(input: {
  followUp: PrincipleEffectivenessReport['followUp'];
  principleId: string;
  sources: PrincipleEffectivenessReport['sources'];
  activations: ActivationsLane;
  receipts: ReceiptLane;
  intervention: InterventionLane;
  anchorScan: AnchorScan;
  painTimes: Map<string, PainTime>;
  trajectoryAvailable: boolean;
  warnings: string[];
  missingEvidence: string[];
}): PrincipleEffectivenessReport {
  const { principleId, sources, activations, receipts, intervention, anchorScan, painTimes, warnings, missingEvidence } = input;
  let degraded = false;

  if (!input.trajectoryAvailable) {
    degraded = true;
    missingEvidence.push('trajectory_db_unavailable');
    warnings.push(`trajectory.db is ${sources.trajectoryDb}; Pain times fall back to the diagnosis task creation time`);
  }
  if (anchorScan.truncated) {
    degraded = true;
    missingEvidence.push('same_anchor_scan_truncated');
    warnings.push(`anchor scan truncated at ${String(PRINCIPLE_EFFECTIVENESS_SCAN_LIMIT)} diagnosis tasks`);
  }
  if (!intervention.available) {
    missingEvidence.push('intervention_evidence_not_initialized');
    warnings.push(`intervention evidence ledger unavailable: ${intervention.incompleteReason ?? 'unknown'}`);
  } else if (!intervention.complete) {
    degraded = true;
    missingEvidence.push('intervention_evidence_truncated');
    warnings.push(`intervention evidence was not read completely (${intervention.incompleteReason ?? 'unknown'}); ledger counts are lower bounds`);
  }
  if (anchorScan.anchorNotRecorded > 0) missingEvidence.push('anchors_not_recorded_on_history');
  if (anchorScan.incompleteCandidates > 0) missingEvidence.push('same_anchor_pain_incomplete_candidates');
  if (intervention.pendingAssociation > 0) missingEvidence.push('pending_association_records');

  // Recurrence window: every same-anchor Pain at or after the first activation.
  const ordered: { at: number; item: SameAnchorRecurrenceItem }[] = [];
  let excludedBeforeActivation = 0;
  let invalidTimestamp = 0;
  const timeSources = new Set<RecurrenceTimeSource>();
  for (const match of anchorScan.matches) {
    const painTime = painTimes.get(match.painId);
    const painAt = painTime === undefined ? null : parseIso(painTime.occurredAt);
    const taskAt = parseIso(match.taskCreatedAt);
    // The Pain event is the time authority; the diagnosis task's creation time
    // is the explicit fallback for pains never projected to trajectory.db.
    const source: RecurrenceTimeSource = painAt !== null ? 'pain_events' : 'task_created_at';
    const occurredAt = painAt !== null && painTime !== undefined ? painTime.occurredAt : match.taskCreatedAt;
    const at = painAt ?? taskAt;
    if (occurredAt === null || at === null) {
      invalidTimestamp += 1;
      continue;
    }
    if (activations.firstActivatedAtMs === null || at < activations.firstActivatedAtMs) {
      excludedBeforeActivation += 1;
      continue;
    }
    timeSources.add(source);
    ordered.push({
      at,
      item: {
        painId: match.painId,
        occurredAt,
        timeSource: source,
        anchorRef: match.anchorRef,
        taskId: match.taskId,
        hostKind: painTime?.hostKind ?? null,
      },
    });
  }
  ordered.sort((a, b) => b.at - a.at);
  const recurrenceCount = ordered.length;

  const runtimeVerifiedObserved = receipts.ruleBlocked + receipts.autoCorrectApplied > 0 || intervention.runtimeVerified > 0;
  const agentClaimedObserved = receipts.selfReported > 0 || intervention.agentClaimed > 0;

  if (activations.windows.length === 0) missingEvidence.push('not_activated');
  if (!runtimeVerifiedObserved) missingEvidence.push('no_runtime_verified_application');
  if (agentClaimedObserved && !runtimeVerifiedObserved && recurrenceCount === 0) missingEvidence.push('only_agent_self_report');
  if (!runtimeVerifiedObserved && !agentClaimedObserved && recurrenceCount === 0) missingEvidence.push('no_behavior_evidence');

  const verdict: PrincipleEffectivenessVerdict =
    recurrenceCount > 0 ? 'observed_deviation'
      : runtimeVerifiedObserved ? 'enforcement_observed'
        : 'insufficient_evidence';

  const scanTimeSource: PrincipleEffectivenessReport['sameAnchorPainRecurrence']['scan']['timeSource'] =
    activations.firstActivatedAtMs === null ? 'not_evaluated'
      : timeSources.size === 0 ? 'none'
        : timeSources.size === 1 ? [...timeSources][0] ?? 'none'
          : 'mixed';

  const status: PrincipleEffectivenessStatus = degraded ? 'degraded' : 'ok';

  return {
    schemaVersion: PRINCIPLE_EFFECTIVENESS_SCHEMA_VERSION,
    readOnly: true,
    followUp: input.followUp,
    status,
    ...(status === 'degraded' ? { reason: 'partial_sources' } : {}),
    ...(status === 'degraded'
      ? { nextAction: 'The verdict is computed from the sources that were readable; read missingEvidence and warnings for what could not be evaluated.' }
      : {}),
    warnings,
    principleId,
    sources,
    activations: {
      count: activations.windows.length,
      firstActivatedAt: activations.firstActivatedAt,
      anyCurrentlyActive: activations.windows.length === 0 ? null : activations.windows.some((window) => window.deactivatedAt === null),
      windows: activations.windows,
    },
    delivery: {
      sessionsWithPresence: receipts.sessionsWithPresence,
      subagentSessionsWithPresence: receipts.subagentSessionsWithPresence,
      presenceRowsWithoutSession: receipts.presenceRowsWithoutSession,
      evidence: {
        available: intervention.available,
        ...(intervention.incompleteReason !== undefined ? { incompleteReason: intervention.incompleteReason } : {}),
        complete: intervention.complete,
        records: intervention.deliveryRecords,
        byHost: intervention.deliveryByHost,
        maxConfirmation: intervention.maxConfirmation,
      },
    },
    behaviorEvidence: {
      receiptLedger: {
        ruleBlocked: receipts.ruleBlocked,
        autoCorrectApplied: receipts.autoCorrectApplied,
        selfReported: receipts.selfReported,
      },
      interventionLedger: {
        available: intervention.available,
        complete: intervention.complete,
        runtimeVerified: intervention.runtimeVerified,
        toolBlocked: intervention.toolBlocked,
        autoCorrectApplied: intervention.autoCorrectApplied,
        agentClaimed: intervention.agentClaimed,
        pendingAssociation: intervention.pendingAssociation,
        unresolvedReferences: intervention.unresolvedReferences,
      },
      runtimeVerifiedObserved,
      agentClaimedObserved,
    },
    sameAnchorPainRecurrence: {
      evaluated: activations.firstActivatedAtMs !== null,
      windowFrom: activations.firstActivatedAt,
      count: recurrenceCount,
      items: ordered.slice(0, RECURRENCE_ITEM_LIMIT).map((entry) => entry.item),
      itemsTruncated: recurrenceCount > RECURRENCE_ITEM_LIMIT,
      excludedBeforeActivation,
      anchorRefs: [...new Set(anchorScan.matches.map((match) => match.anchorRef))].sort(),
      scan: {
        tasksScanned: anchorScan.scanned,
        truncated: anchorScan.truncated,
        unparseableDiagnosticJson: anchorScan.unparseable,
        anchorNotRecorded: anchorScan.anchorNotRecorded,
        anchorMalformed: anchorScan.anchorMalformed,
        otherAnchor: anchorScan.otherAnchor,
        invalidTimestamp,
        incompleteCandidates: anchorScan.incompleteCandidates,
        timeSource: scanTimeSource,
      },
    },
    verdict,
    missingEvidence,
    retention: {
      receiptWindowDays: RECEIPT_RETENTION_POLICY_DAYS,
      observedFrom: receipts.observedFromIso,
      lastObservedAt: receipts.lastObservedAtIso,
    },
    semantics: PRINCIPLE_EFFECTIVENESS_SEMANTICS,
  };
}

// ── main entry ──────────────────────────────────────────────────────────────

export async function readPrincipleEffectiveness(workspaceDir: string, principleId: string): Promise<PrincipleEffectivenessReport> {
  const disposers: (() => void)[] = [];
  const warnings: string[] = [];
  const missingEvidence: string[] = [];

  // 2. state.db — strict readonly, no bootstrap; WAL databases through a staged snapshot.
  const stateDbPath = resolveStateDbPath(workspaceDir);
  let stateDb: SourceAvailability = 'ok';
  let stateDbAccessRoot = workspaceDir;
  if (!fs.existsSync(stateDbPath)) {
    stateDb = 'missing';
  } else {
    const plan = planReadonlyOpen(stateDbPath);
    if (plan === 'unverifiable') {
      stateDb = 'unreadable';
    } else if (plan === 'stage') {
      const staged = stageWalSnapshot(stateDbPath, ['.pd', 'state.db']);
      if (!staged.ok) {
        stateDb = 'unreadable';
      } else {
        disposers.push(staged.dispose);
        stateDbAccessRoot = staged.root;
      }
    }
  }
  let manager: RuntimeStateManager | null = null;
  if (stateDb === 'ok') {
    let opened: RuntimeStateManager | null = null;
    try {
      opened = new RuntimeStateManager({ workspaceDir: stateDbAccessRoot, readonly: true, bootstrapIfMissing: false });
      await opened.initialize();
      // SQLite defers the header check to the first statement: probe now so a
      // corrupt file is classified unreadable instead of escaping per-query.
      opened.connection.getDb().prepare('SELECT 1 AS probe').get();
      manager = opened;
    } catch {
      if (opened !== null) await opened.close().catch(() => undefined);
      // A present-but-corrupt or incompatible database is unreadable, never empty.
      stateDb = 'unreadable';
    }
  }

  try {
    // 1. Ledger — the identity authority, exact ledger-key match only.
    const ledgerState = manager ? readLedgerState(path.join(workspaceDir, '.state'), manager.connection) : null;
    const ledger: SourceAvailability =
      ledgerState?.availability.status === 'ok' ? 'ok'
        : ledgerState?.availability.status === 'empty' || stateDb === 'missing' ? 'missing'
          : 'unreadable';
    if (ledger !== 'ok' || !ledgerState) {
      return earlyReport({
        principleId,
        status: ledger === 'missing' ? 'source_missing' : 'source_unreadable',
        sources: { ledger, stateDb, trajectoryDb: 'not_checked' },
        reason: manager === null ? `state_db_${stateDb}` : `ledger_${ledger}`,
        nextAction: 'Point -w at the PD workspace that owns this principle; the ledger under <workspace>/.pd/state.db is missing or unreadable.',
        missingEvidence: [manager === null ? 'state_db_unavailable' : 'ledger_unavailable'],
      });
    }
    // rc-5: only an own ledger key is an entry. `__proto__`, `constructor` and
    // the other inherited keys must never read as an existing principle.
    const ledgerPrinciples = ledgerState.ledger.tree.principles;
    if (!Object.hasOwn(ledgerPrinciples, principleId) || !isRecord(ledgerPrinciples[principleId])) {
      return earlyReport({
        principleId,
        status: 'principle_not_found',
        sources: { ledger, stateDb, trajectoryDb: 'not_checked' },
        reason: 'principle_not_found',
        nextAction: 'Pass the principle\'s canonical ledger id (a UUID) as --principle-id.',
        missingEvidence: ['principle_not_found'],
      });
    }

    if (manager === null) {
      return earlyReport({
        principleId,
        status: stateDb === 'missing' ? 'source_missing' : 'source_unreadable',
        sources: { ledger, stateDb, trajectoryDb: 'not_checked' },
        reason: `state_db_${stateDb}`,
        nextAction: stateDb === 'missing'
          ? 'Run the host once so PD creates <workspace>/.pd/state.db, or point -w at the workspace that owns this principle.'
          : 'state.db could not be read; check pd health --json. This command never repairs or mutates state.',
        missingEvidence: ['state_db_unavailable'],
      });
    }
    const stateManager: RuntimeStateManager = manager;

    // 3. state.db lanes. A lane that cannot be queried is reported, never skipped quietly.
    let activations: ActivationsLane;
    let receipts: ReceiptLane;
    let intervention: InterventionLane;
    let anchorScan: AnchorScan;
    try {
      const db = stateManager.connection.getDb();
      activations = readActivations(db, principleId);
      receipts = readReceipts(db, principleId);
      intervention = readInterventionEvidence(new SqliteInterventionEvidenceStore(stateManager.connection), principleId);
      anchorScan = scanAnchoredTasks(db, principleId, workspaceDir);
    } catch (err: unknown) {
      return earlyReport({
        principleId,
        status: 'source_unreadable',
        sources: { ledger, stateDb: 'unreadable', trajectoryDb: 'not_checked' },
        reason: 'state_db_query_failed',
        nextAction: `state.db could not be queried (${errorDetail(err)}); it may predate the current schema. Check pd health --json. This command never repairs or mutates state.`,
        missingEvidence: ['state_db_unavailable'],
      });
    }

    // 4. trajectory.db — the Pain-time authority. Unavailable degrades the time
    //    source to the diagnosis task's creation time; it never hides a match.
    let trajectoryDb: TrajectoryDb | null = null;
    let trajectory: SourceAvailability = 'ok';
    const trajectoryDbPath = resolveTrajectoryDbPath(workspaceDir);
    if (!fs.existsSync(trajectoryDbPath)) {
      trajectory = 'missing';
    } else {
      let trajectoryAccessRoot = workspaceDir;
      const plan = planReadonlyOpen(trajectoryDbPath);
      if (plan === 'unverifiable') {
        trajectory = 'unreadable';
      } else {
        if (plan === 'stage') {
          const staged = stageWalSnapshot(trajectoryDbPath, ['.state', 'trajectory.db']);
          if (!staged.ok) {
            trajectory = 'unreadable';
          } else {
            disposers.push(staged.dispose);
            trajectoryAccessRoot = staged.root;
          }
        }
        if (trajectory === 'ok') {
          let opened: TrajectoryDb | null = null;
          try {
            opened = openTrajectoryDbReadonly(trajectoryAccessRoot);
            opened.prepare('SELECT 1 FROM pain_events LIMIT 1').get();
            trajectoryDb = opened;
          } catch {
            if (opened !== null) {
              try { opened.close(); } catch { /* the handle is being discarded anyway */ }
            }
            trajectory = 'unreadable';
          }
        }
      }
    }

    try {
      return assembleReport({
        followUp: readRulePolicyFollowUp(trajectoryDb, stateManager.connection.getDb(), { workspace: workspaceDir, principleId }),
        principleId,
        sources: { ledger, stateDb, trajectoryDb: trajectory },
        activations,
        receipts,
        intervention,
        anchorScan,
        painTimes: readPainTimes(trajectoryDb, anchorScan.matches.map((match) => match.painId)),
        trajectoryAvailable: trajectory === 'ok',
        warnings,
        missingEvidence,
      });
    } finally {
      if (trajectoryDb !== null) {
        try { trajectoryDb.close(); } catch { /* best-effort handle cleanup before the snapshot is disposed */ }
      }
    }
  } finally {
    // Close every handle BEFORE disposing a staged snapshot (Windows holds
    // temp files hostage through open handles).
    if (manager !== null) await manager.close().catch(() => undefined);
    for (const dispose of disposers) dispose();
  }
}
