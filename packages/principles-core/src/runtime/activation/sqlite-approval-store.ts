import { assertVerdictAuthority, assertVerdictApprovalCandidate } from '../store/lifecycle/verdict-authority.js';
import {
  captureOwnerReviewedRuleBoundaryInTransaction,
  withOwnerReviewedRuleBoundaryLock,
} from '../internalization/rule-policy/owner-reviewed-rule-boundary.js';
import { matchesApprovalReview, staleApprovalReview, type ApprovalReviewGuard } from './approval-review-guard.js';
import { isArtifactRevisionOf } from './activation-types.js';
import type {
  ApprovalDecisionResult,
  ApprovalEditInput,
  ApprovalEnqueueInput,
  ApprovalFilter,
  ApprovalListFilter,
  ApprovalQueueStore,
  ApprovalRecord,
  ApprovalStats,
  ApprovalStatus,
  InternalizationChannel,
  ActivationRiskLevel,
} from './activation-types.js';
import type { SqliteConnection } from '../store/sqlite-connection.js';
import { isPiArtifactRow, mapPiArtifactRow } from '../store/artifact/sqlite-pi-artifact-store.js';
import { computeArtifactDigest } from './promotion-evidence-snapshot.js';
import { parseDecisionRelatedIntentFields } from '../store/intent/sqlite-intent-decision-store.js';
import {
  candidateIdFromDreamerSeed,
  candidateIdFromDreamerTaskId,
  hasMachineSourceIdentityReceipt,
  hasRecordedMachineSourceRuleReceipt,
  readDreamerArtifactIdFromParts,
  resolveLedgerActivationId,
  type LedgerIdentityLookupDeps,
} from './ledger-identity.js';
import {
  hasStrategicContractClaim,
  describeStrategicConflict,
  evaluateStrategicConflictGate,
  type StrategicConflictGateInput,
  type StrategicConflictGateResult,
  type StrategicConflictView,
  type StrategicResolutionRecord,
} from '../intent/strategic-conflict-gate.js';

/** Minimal read surface the gate needs from the open transaction. */
export interface GateReadConnection {
  prepare(sql: string): {
    all(...params: unknown[]): unknown[];
    get(...params: unknown[]): unknown;
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parseArtifactContent(contentJson: string): { readonly ok: true; readonly value: unknown } | { readonly ok: false } {
  try {
    return { ok: true, value: JSON.parse(contentJson) };
  } catch {
    return { ok: false };
  }
}

export interface ReadStrategicConflictGateInput {
  readonly db: GateReadConnection;
  readonly artifactId: string;
  readonly contentJson: string;
  readonly artifactDigest: string;
}

/** Read the columns the dreamer-lineage walk needs, from the open transaction. */
function readArtifactLineage(db: GateReadConnection, artifactId: string): {
  sourceTaskId: string | null;
  contentJson: string | null;
  lineageArtifactIds: string[];
} | null {
  const row: unknown = db.prepare(
    'SELECT source_task_id, content_json, lineage_artifact_ids FROM pi_artifacts WHERE artifact_id = ?',
  ).get(artifactId);
  if (!isRecord(row)) return null;
  const sourceTaskId = typeof row.source_task_id === 'string' ? row.source_task_id : null;
  const contentJson = typeof row.content_json === 'string' ? row.content_json : null;
  const lineage: string[] = [];
  if (typeof row.lineage_artifact_ids === 'string') {
    try {
      const parsed: unknown = JSON.parse(row.lineage_artifact_ids);
      if (Array.isArray(parsed)) {
        for (const id of parsed) if (typeof id === 'string') lineage.push(id);
      }
    } catch {
      // Malformed lineage column is treated as absent — never guessed.
    }
  }
  return { sourceTaskId, contentJson, lineageArtifactIds: lineage };
}

function readTaskCandidateSeed(db: GateReadConnection, taskId: string | null): string | null {
  if (taskId === null) return null;
  const row: unknown = db.prepare(
    'SELECT diagnostic_json FROM tasks WHERE task_id = ?',
  ).get(taskId);
  if (!isRecord(row) || typeof row.diagnostic_json !== 'string') return null;
  return candidateIdFromDreamerSeed(row.diagnostic_json);
}

/**
 * Resolve the `principle_candidates.candidate_id` values that this approval
 * artifact can sediment.
 *
 * REVIEW FIX (PR #2652 P0-1): `principle_candidates.artifact_id` references the
 * LEGACY `artifacts.artifact_id` written by the diagnostician committer, never
 * `pi_artifacts.artifact_id`. Querying it with an approval's artifact id
 * therefore matched nothing in production, so a confirmed strategic conflict
 * could never be resolved (permanent fail-closed deadlock).
 *
 * The authoritative relation already exists and is used by the activation
 * boundary (`resolveLedgerActivationId`): approval artifact → dreamer artifact
 * (`sourceTrace.dreamerArtifactId`, lineage fallback) → dreamer task
 * (`dreamer-<candidateId>-<channel>`) → task seed `candidateId`. This function
 * walks exactly that chain; when it cannot resolve, it returns `[]` so the
 * gate stays fail-closed instead of guessing.
 */
function resolveCandidateIdsForArtifact(
  db: GateReadConnection,
  artifactId: string,
  contentJson: string,
): string[] {
  const own = readArtifactLineage(db, artifactId);
  const ownTaskId = own?.sourceTaskId ?? null;

  // The approval artifact may itself be the dreamer output.
  const directFromTask = candidateIdFromDreamerTaskId(ownTaskId);
  if (directFromTask !== null) return [directFromTask];

  const dreamerArtifactId = readDreamerArtifactIdFromParts(
    contentJson,
    own?.lineageArtifactIds ?? [],
  );
  if (dreamerArtifactId === null) return [];

  const dreamer = dreamerArtifactId === artifactId ? own : readArtifactLineage(db, dreamerArtifactId);
  if (dreamer === null) return [];

  const fromSeed = readTaskCandidateSeed(db, dreamer.sourceTaskId);
  if (fromSeed !== null) return [fromSeed];
  const fromTaskId = candidateIdFromDreamerTaskId(dreamer.sourceTaskId);
  return fromTaskId === null ? [] : [fromTaskId];
}

/**
 * SIA v1.2 (TECH §8.5): resolve the gate inputs from the database itself.
 * Candidate ids and resolution records are SERVER reads — a client cannot
 * smuggle a resolution in. The write path and the read model both call this,
 * so they can never disagree.
 */
function collectStrategicConflictInput(
  input: ReadStrategicConflictGateInput,
): StrategicConflictGateInput | null {
  const { db, artifactId, contentJson, artifactDigest } = input;
  const parsed = parseArtifactContent(contentJson);
  // REVIEW FIX (PR #2652 P0-4): an unreadable artifact must never be approved,
  // and an artifact carrying a contract of ANY shape enters the gate so that an
  // incomplete V2 can be rejected instead of silently taking the V1 path.
  const unreadable = !parsed.ok;
  const content: unknown = parsed.ok ? parsed.value : undefined;
  if (!hasStrategicContractClaim(content, unreadable)) return null;

  let candidateIds: string[] = [];
  const resolutions: StrategicResolutionRecord[] = [];
  try {
    candidateIds = unreadable ? [] : resolveCandidateIdsForArtifact(db, artifactId, contentJson);
    if (candidateIds.length > 0) {
      const placeholders = candidateIds.map(() => '?').join(',');
      const decisionRows = db.prepare(
        `SELECT owner_action, intent_doc_hash, resulting_candidate_id, contract_digest,
                related_intent_fields, related_intent_fields_snapshot
           FROM intent_decisions
          WHERE resulting_candidate_id IN (${placeholders})`,
      ).all(...candidateIds);
      for (const row of decisionRows) {
        if (!isRecord(row) || typeof row.owner_action !== 'string') continue;
        resolutions.push({
          ownerAction: row.owner_action,
          intentDocHash: typeof row.intent_doc_hash === 'string' ? row.intent_doc_hash : null,
          contractDigest: typeof row.contract_digest === 'string' ? row.contract_digest : null,
          resultingCandidateId: typeof row.resulting_candidate_id === 'string' ? row.resulting_candidate_id : null,
          // P1-2: the Owner's section coverage decides WHICH trade-offs this
          // decision exempts. Snapshot-first, mutable-column fallback — the same
          // resolution the decision read model uses.
          relatedIntentFields: parseDecisionRelatedIntentFields(
            typeof row.related_intent_fields_snapshot === 'string' ? row.related_intent_fields_snapshot : '',
            typeof row.related_intent_fields === 'string' ? row.related_intent_fields : '',
          ),
        });
      }
    }
  } catch {
    // A missing/older table means "no resolution evidence" — confirmed
    // conflicts stay blocked (fail closed).
  }
  return {
    artifactContent: content,
    ...(unreadable ? { artifactContentUnreadable: true } : {}),
    artifactDigest,
    candidateIds,
    resolutions,
  };
}

/** Write-path verdict (called inside the approval transaction). */
export function readStrategicConflictGate(input: ReadStrategicConflictGateInput): StrategicConflictGateResult {
  const gateInput = collectStrategicConflictInput(input);
  return gateInput === null ? { ok: true, conflictStatus: 'none' } : evaluateStrategicConflictGate(gateInput);
}

/** Read-model projection for the approval card (same inputs, same predicate). */
export function readStrategicConflictView(input: ReadStrategicConflictGateInput): StrategicConflictView {
  const gateInput = collectStrategicConflictInput(input);
  if (gateInput === null) {
    return { isV2: false, relevance: null, conflictStatus: null, conflicts: [], resolved: true, blockCode: null, reason: null, nextAction: null };
  }
  return describeStrategicConflict(gateInput);
}

/**
 * Type guard: narrows a runtime string (from SQLite) to `keyof ApprovalStats`.
 * Replaces both `in` operator (rc-5) and `as keyof ApprovalStats` cast (rc-2/ERR-001)
 * with proper TypeScript narrowing via exhaustive literal check.
 */
function isApprovalStatsKey(value: string): value is keyof ApprovalStats {
  return value === 'pending' || value === 'approved' || value === 'rejected' || value === 'cancelled';
}

function readStringField(row: Record<string, unknown>, key: string): string | null {
  if (!Object.hasOwn(row, key)) return null;
  const val = row[key];
  return typeof val === 'string' ? val : null;
}

function readOptionalStringField(row: Record<string, unknown>, key: string): string | undefined {
  if (!Object.hasOwn(row, key)) return undefined;
  const val = row[key];
  if (val === null) return undefined;
  return typeof val === 'string' ? val : undefined;
}

function readOptionalNumberField(row: Record<string, unknown>, key: string): number | undefined {
  if (!Object.hasOwn(row, key)) return undefined;
  const val = row[key];
  if (val === null) return undefined;
  return typeof val === 'number' ? val : undefined;
}

// Validates an unknown DB row and maps to ApprovalRecord.
// Follows sqlite-activation-state-store.ts pattern (ERR-001 safe: no `as` cast on .get() result).
function mapRowToRecord(row: unknown): ApprovalRecord | null {
  if (!isRecord(row)) return null;

  const approvalId = readStringField(row, 'approval_id');
  const artifactId = readStringField(row, 'artifact_id');
  const channel = readStringField(row, 'channel');
  const riskLevel = readStringField(row, 'risk_level');
  const status = readStringField(row, 'status');
  const requestedAt = readStringField(row, 'requested_at');

  // Required fields must be present and string-typed
  if (!approvalId || !artifactId || !channel || !riskLevel || !status || !requestedAt) {
    return null;
  }

  return {
    approvalId,
    artifactId,
    artifactDigest: readOptionalStringField(row, 'artifact_digest'),
    channel: channel as InternalizationChannel,
    riskLevel: riskLevel as ActivationRiskLevel,
    status: status as ApprovalStatus,
    confidence: readOptionalNumberField(row, 'confidence'),
    requestedAt,
    decidedAt: readOptionalStringField(row, 'decided_at'),
    decidedBy: readOptionalStringField(row, 'decided_by'),
    decisionNote: readOptionalStringField(row, 'decision_note'),
    rejectionReason: readOptionalStringField(row, 'rejection_reason'),
    summary: readOptionalStringField(row, 'summary'),
    triggerReason: readOptionalStringField(row, 'trigger_reason'),
    confidenceExplanation: readOptionalStringField(row, 'confidence_explanation'),
    effectDescription: readOptionalStringField(row, 'effect_description'),
    rejectionEffect: readOptionalStringField(row, 'rejection_effect'),
    editedAt: readOptionalStringField(row, 'edited_at'),
    editedBy: readOptionalStringField(row, 'edited_by'),
    editReason: readOptionalStringField(row, 'edit_reason'),
    previousArtifactId: readOptionalStringField(row, 'previous_artifact_id'),
  };
}

interface ApprovalRow {
  approval_id: string;
  artifact_id: string;
  artifact_digest: string | null;
  channel: string;
  risk_level: string;
  status: string;
  confidence: number | null;
  requested_at: string;
  decided_at: string | null;
  decided_by: string | null;
  decision_note: string | null;
  rejection_reason: string | null;
  summary: string | null;
  trigger_reason: string | null;
  confidence_explanation: string | null;
  effect_description: string | null;
  rejection_effect: string | null;
  edited_at: string | null;
  edited_by: string | null;
  edit_reason: string | null;
  previous_artifact_id: string | null;
}

function rowToRecord(row: ApprovalRow): ApprovalRecord {
  return {
    approvalId: row.approval_id,
    artifactId: row.artifact_id,
    artifactDigest: row.artifact_digest ?? undefined,
    channel: row.channel as InternalizationChannel,
    riskLevel: row.risk_level as ActivationRiskLevel,
    status: row.status as ApprovalStatus,
    confidence: row.confidence ?? undefined,
    requestedAt: row.requested_at,
    decidedAt: row.decided_at ?? undefined,
    decidedBy: row.decided_by ?? undefined,
    decisionNote: row.decision_note ?? undefined,
    rejectionReason: row.rejection_reason ?? undefined,
    summary: row.summary ?? undefined,
    triggerReason: row.trigger_reason ?? undefined,
    confidenceExplanation: row.confidence_explanation ?? undefined,
    effectDescription: row.effect_description ?? undefined,
    rejectionEffect: row.rejection_effect ?? undefined,
    editedAt: row.edited_at ?? undefined,
    editedBy: row.edited_by ?? undefined,
    editReason: row.edit_reason ?? undefined,
    previousArtifactId: row.previous_artifact_id ?? undefined,
  };
}

function makeApprovalId(artifactId: string, channel: InternalizationChannel): string {
  return 'apr_' + channel + '_' + artifactId;
}

export class SqliteApprovalQueueStore implements ApprovalQueueStore {
  constructor(
    private readonly connection: SqliteConnection,
    private readonly ledgerIdentity?: LedgerIdentityLookupDeps,
  ) {}

  async enqueue(input: ApprovalEnqueueInput, now: string): Promise<ApprovalRecord> {
    return this.enqueueSync(input, now);
  }

  /** One implementation shared with the transaction holding exact machine evidence. */
  enqueueSync(input: ApprovalEnqueueInput, now: string): ApprovalRecord {
    const db = this.connection.getDb();
    const write = (): ApprovalRecord => {
      if (input.verdictAuthority) {
        assertVerdictAuthority(db, input.verdictAuthority, 'approval');
        assertVerdictApprovalCandidate(db, input.verdictAuthority, input);
      }
      // P1-3: Application-layer FK check (DB-layer FK deferred to post-MVP table rebuild).
      // Fail loud if artifact_id references non-existent pi_artifact (ERR-009/ERR-010/ERR-002).
      const artifactExists = db.prepare('SELECT 1 FROM pi_artifacts WHERE artifact_id = ?').get(input.artifactId);
      if (!artifactExists) {
        throw new Error(
          `approvals.artifact_id references non-existent pi_artifact: ${input.artifactId}`,
        );
      }
      if (input.expectedArtifactDigest !== undefined) {
        const row: unknown = db.prepare('SELECT * FROM pi_artifacts WHERE artifact_id = ?').get(input.artifactId);
        if (!isPiArtifactRow(row) || computeArtifactDigest(mapPiArtifactRow(row)) !== input.expectedArtifactDigest) {
          throw new Error('source_rule_approval_snapshot_changed');
        }
      }
      const approvalId = makeApprovalId(input.artifactId, input.channel);
      db.prepare(
        'INSERT OR IGNORE INTO approvals' +
          ' (approval_id, artifact_id, channel, risk_level, status, confidence, requested_at,' +
          ' summary, trigger_reason, confidence_explanation, effect_description, rejection_effect)' +
          ' VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
      ).run(
        approvalId,
        input.artifactId,
        input.channel,
        input.riskLevel,
        'pending',
        input.confidence ?? null,
        now,
        input.summary ?? null,
        input.triggerReason ?? null,
        input.confidenceExplanation ?? null,
        input.effectDescription ?? null,
        input.rejectionEffect ?? null,
      );
      const row: unknown = db.prepare('SELECT * FROM approvals WHERE approval_id = ?').get(approvalId);
      if (row === undefined) throw new Error('ApprovalQueue enqueue failed: no row found for ' + approvalId);
      const record = mapRowToRecord(row);
      if (!record || record.approvalId !== approvalId || record.artifactId !== input.artifactId || record.channel !== input.channel
        || !isApprovalStatsKey(record.status)
        || !['low', 'medium', 'high', 'critical'].includes(record.riskLevel)) {
        throw new Error('ApprovalQueue enqueue failed: invalid row for ' + approvalId);
      }
      return record;
    };
    return input.expectedArtifactDigest === undefined && !input.verdictAuthority ? write() : db.transaction(write).immediate();
  }

  async getById(approvalId: string): Promise<ApprovalRecord | null> {
    const db = this.connection.getDb();
    const row = db.prepare('SELECT * FROM approvals WHERE approval_id = ?').get(approvalId) as ApprovalRow | undefined;
    return row ? rowToRecord(row) : null;
  }

  async listPending(filter?: ApprovalFilter): Promise<ApprovalRecord[]> {
    const db = this.connection.getDb();
    let sql = "SELECT * FROM approvals WHERE status = 'pending'";
    const params: unknown[] = [];
    if (filter?.channel) { sql += ' AND channel = ?'; params.push(filter.channel); }
    if (filter?.riskLevel) { sql += ' AND risk_level = ?'; params.push(filter.riskLevel); }
    const rows = db.prepare(sql).all(...params) as ApprovalRow[];
    return rows.map(rowToRecord);
  }

  async listAll(filter?: ApprovalListFilter): Promise<ApprovalRecord[]> {
    const db = this.connection.getDb();
    const conditions: string[] = [];
    const params: unknown[] = [];
    if (filter?.status) { conditions.push('status = ?'); params.push(filter.status); }
    if (filter?.channel) { conditions.push('channel = ?'); params.push(filter.channel); }
    let sql = 'SELECT * FROM approvals';
    if (conditions.length > 0) { sql += ' WHERE ' + conditions.join(' AND '); }
    sql += ' ORDER BY requested_at DESC';
    const page = filter?.page ?? 1;
    const pageSize = filter?.pageSize ?? 0;
    if (pageSize > 0) {
      const offset = (page - 1) * pageSize;
      sql += ' LIMIT ? OFFSET ?';
      params.push(pageSize, offset);
    }
    const rows = db.prepare(sql).all(...params) as ApprovalRow[];
    return rows.map(rowToRecord);
  }

  async countByStatus(): Promise<ApprovalStats> {
    const db = this.connection.getDb();
    const rows = db.prepare('SELECT status, COUNT(*) as cnt FROM approvals GROUP BY status').all() as { status: string; cnt: number }[];
    const stats: ApprovalStats = { pending: 0, approved: 0, rejected: 0, cancelled: 0 };
    for (const row of rows) {
      if (isApprovalStatsKey(row.status)) { stats[row.status] = row.cnt; }
    }
    return stats;
  }

  // eslint-disable-next-line @typescript-eslint/max-params -- preserve the existing positional CLI contract with opt-in exact Owner boundary evidence
  async approve(approvalId: string, decidedBy: string, note?: string, expectedReview?: ApprovalReviewGuard, ownerReview?: { exactOwnerReviewedPrompt: true }): Promise<ApprovalDecisionResult> {
    if (ownerReview && expectedReview?.artifactState !== 'present') return staleApprovalReview();
    const ownerReviewDigest = ownerReview && expectedReview?.artifactState === 'present' ? expectedReview.artifactDigest : undefined;
    return this.#commitDecision({ approvalId, decidedBy, note, expectedReview, ownerReviewDigest });
  }

  async #commitDecision(input: {
    approvalId: string;
    decidedBy: string;
    note?: string | undefined;
    expectedReview?: ApprovalReviewGuard | undefined;
    ownerReviewDigest?: string | undefined;
  }): Promise<ApprovalDecisionResult> {
    const { approvalId, decidedBy, note, expectedReview, ownerReviewDigest } = input;
    const db = this.connection.getDb();
    const previewRow: unknown = db.prepare(
      "SELECT pi.* FROM approvals a JOIN pi_artifacts pi ON pi.artifact_id = a.artifact_id WHERE a.approval_id = ? AND a.status = 'pending'",
    ).get(approvalId);
    const preview = isPiArtifactRow(previewRow) ? mapPiArtifactRow(previewRow) : null;
    let verifiedSourceArtifactDigest: string | undefined;
    const authority = this.ledgerIdentity?.machineSourceDecisionAuthority;
    if (preview !== null && (hasMachineSourceIdentityReceipt(preview.contentJson)
      || hasRecordedMachineSourceRuleReceipt(this.connection,preview.artifactId))) {
      // Never take this authority from the request or from the stored claim.
      // The asynchronous lineage check is preliminary; approval later repeats
      // the machine proof while holding the permission/lineage/write boundary.
      const waiting = {
        ok: false as const, error: 'stale_review' as const,
        reason: 'The system could not recheck the current evidence for this rule.',
        nextAction: 'The approval stays pending. Review it again when the system has verified the evidence.',
      };
      if (!this.ledgerIdentity || !authority) return waiting;
      try {
        const current = await resolveLedgerActivationId(preview, this.ledgerIdentity);
        if (current.status !== 'resolved') return waiting;
      } catch { return waiting; }
      verifiedSourceArtifactDigest = computeArtifactDigest(preview);
    }
    const now = new Date().toISOString();
    // The snapshot read, digest calculation, and decision update share one write
    // transaction so no intervening artifact edit can inherit the Owner approval.
    const commit = db.transaction((): ApprovalDecisionResult => {
      const current: unknown = db.prepare('SELECT status FROM approvals WHERE approval_id = ?').get(approvalId);
      if (current === undefined) {
        return { ok: false, error: 'not_found' };
      }
      if (!isRecord(current) || typeof current.status !== 'string' || !isApprovalStatsKey(current.status)) {
        throw new Error(`ApprovalQueue approve failed: malformed decision status for ${approvalId}`);
      }
      if (current.status !== 'pending') {
        return { ok: false, error: 'already_decided', status: current.status };
      }

      const approvalRow = mapRowToRecord(db.prepare('SELECT * FROM approvals WHERE approval_id = ?').get(approvalId));
      if (!approvalRow) throw new Error(`ApprovalQueue approve failed: malformed row for ${approvalId}`);
      const artifactRow: unknown = db.prepare('SELECT * FROM pi_artifacts WHERE artifact_id = ?').get(approvalRow.artifactId);
      if (!isPiArtifactRow(artifactRow)) {
        if (expectedReview) return staleApprovalReview();
        throw new Error(`ApprovalQueue approve failed: current PI artifact snapshot is missing or malformed for ${approvalRow.artifactId}`);
      }
      if (ownerReviewDigest !== undefined && approvalRow.channel !== 'prompt') return staleApprovalReview();
      if (expectedReview && !matchesApprovalReview(approvalRow, mapPiArtifactRow(artifactRow), expectedReview)) return staleApprovalReview();
      const artifactSnapshot = mapPiArtifactRow(artifactRow);
      const artifactDigest = computeArtifactDigest(artifactSnapshot);
      if ((verifiedSourceArtifactDigest !== undefined || hasMachineSourceIdentityReceipt(artifactSnapshot.contentJson)
        || hasRecordedMachineSourceRuleReceipt(this.connection,artifactSnapshot.artifactId))
        && verifiedSourceArtifactDigest !== artifactDigest) {
        return staleApprovalReview();
      }
      // SIA v1.2 (SPEC §10.3 / §10.5, TECH §8.5): the strategic-conflict gate
      // runs INSIDE the same transaction that computes the digest and writes the
      // decision, so there is no check-then-write window. The candidate ids and
      // resolution records are read from the database — never from the request.
      const strategicGate = readStrategicConflictGate({ db, artifactId: approvalRow.artifactId, contentJson: artifactSnapshot.contentJson, artifactDigest });
      if (!strategicGate.ok) {
        return { ok: false, error: strategicGate.code, reason: strategicGate.reason, nextAction: strategicGate.nextAction };
      }
      const record = mapRowToRecord(db.prepare(
        "UPDATE approvals SET status = 'approved', decided_at = ?, decided_by = ?, decision_note = ?, artifact_digest = ? WHERE approval_id = ? AND status = 'pending' RETURNING *"
      ).get(now, decidedBy, note ?? null, artifactDigest, approvalId));
      if (!record) throw new Error(`ApprovalQueue approve failed: pending decision disappeared for ${approvalId}`);
      if (ownerReviewDigest !== undefined) {
        captureOwnerReviewedRuleBoundaryInTransaction({ connection: this.connection, approvalId,
          authenticatedOwnerId: decidedBy, reviewedArtifactDigest: ownerReviewDigest });
      }
      return { ok: true, record };
    });
    if (ownerReviewDigest !== undefined) {
      if (verifiedSourceArtifactDigest !== undefined) return staleApprovalReview();
      try {
        return withOwnerReviewedRuleBoundaryLock(this.connection, () => commit.immediate());
      } catch {
        // Ledger lock/read, proof conflict and SQLite write outages cannot leave
        // the Owner decision committed without the boundary. Existing stale-
        // review response keeps the pending card actionable without a new gate.
        return { ok: false, error: 'stale_review',
          reason: 'The system could not safely record this review. No approval was saved.',
          nextAction: 'Reload this approval and try again once the evidence is available.' };
      }
    }
    if (verifiedSourceArtifactDigest !== undefined && preview && authority) {
      try { return authority.withVerifiedArtifact(preview, () => commit.immediate()) ?? staleApprovalReview(); }
      catch { return staleApprovalReview(); }
    }
    return commit.immediate();
  }

  // eslint-disable-next-line @typescript-eslint/max-params -- preserve the existing positional CLI contract with an additive optional review guard
  async reject(approvalId: string, decidedBy: string, reason: string, expectedReview?: ApprovalReviewGuard): Promise<ApprovalDecisionResult> {
    if (expectedReview) return this.guardedMutation({ approvalId, guard: expectedReview, allowMissing: true, mutate: () => this.rejectUnchecked(approvalId, decidedBy, reason) });
    return this.rejectUnchecked(approvalId, decidedBy, reason);
  }

  private rejectUnchecked(approvalId: string, decidedBy: string, reason: string): ApprovalDecisionResult {
    const db = this.connection.getDb();
    const now = new Date().toISOString();
    // Single atomic statement: UPDATE + RETURNING eliminates the race window
    // between UPDATE and subsequent SELECT (ERR-015 stale state pattern).
    const record = mapRowToRecord(db.prepare(
      "UPDATE approvals SET status = 'rejected', decided_at = ?, decided_by = ?, rejection_reason = ? WHERE approval_id = ? AND status = 'pending' RETURNING *"
    ).get(now, decidedBy, reason, approvalId));
    if (!record) {
      const fresh = db.prepare('SELECT status FROM approvals WHERE approval_id = ?').get(approvalId) as { status: string } | undefined;
      if (!fresh) return { ok: false, error: 'not_found' };
      return { ok: false, error: 'already_decided', status: fresh.status as ApprovalStatus };
    }
    return { ok: true, record };
  }

  async resetToPending(approvalId: string): Promise<{ ok: true } | { ok: false; error: 'not_found' | 'not_approved' }> {
    const db = this.connection.getDb();
    return db.transaction(() => {
      const existing = db.prepare('SELECT status,artifact_id FROM approvals WHERE approval_id = ?').get(approvalId) as { status: string; artifact_id: string } | undefined;
      if (!existing) return { ok: false, error: 'not_found' } as const;
      if (existing.status !== 'approved' || hasRecordedMachineSourceRuleReceipt(this.connection, existing.artifact_id)) {
        return { ok: false, error: 'not_approved' } as const;
      }
      // SPEC-003 I8/F6: never reset an approval with an active activation for
      // the same artifact and channel; machine decisions above stay immutable.
      const result = db.prepare(`
        UPDATE approvals
        SET status = 'pending', decided_at = NULL, decided_by = NULL, decision_note = NULL, artifact_digest = NULL
        WHERE approval_id = ? AND status = 'approved'
          AND NOT EXISTS (
            SELECT 1 FROM activations
            WHERE artifact_id = approvals.artifact_id
              AND channel = approvals.channel
              AND deactivated_at IS NULL
          )
      `).run(approvalId);
      return result.changes === 1 ? { ok: true } as const : { ok: false, error: 'not_approved' } as const;
    }).immediate();
  }

  async edit(input: ApprovalEditInput): Promise<ApprovalDecisionResult> {
    if (input.expectedReview) return this.guardedMutation({ approvalId: input.approvalId, guard: input.expectedReview, allowMissing: false, mutate: () => this.editUnchecked(input), newArtifactId: input.newArtifactId, expectedNewArtifactDigest: input.expectedNewArtifactDigest });
    return this.editUnchecked(input);
  }

  private editUnchecked(input: ApprovalEditInput): ApprovalDecisionResult {
    const db = this.connection.getDb();
    // Single atomic statement: UPDATE + RETURNING eliminates the race window
    // between UPDATE and subsequent SELECT (ERR-015 stale state pattern).
    // Derives previous_artifact_id from current DB value to prevent lineage
    // drift during concurrent edits (ERR-004/ERR-008).
    const record = mapRowToRecord(db.prepare(
      "UPDATE approvals SET previous_artifact_id = artifact_id, artifact_id = ?, artifact_digest = NULL, edited_at = ?, edited_by = ?, edit_reason = ? WHERE approval_id = ? AND status = 'pending' RETURNING *"
    ).get(input.newArtifactId, input.now, input.editedBy, input.editReason, input.approvalId));
    if (!record) {
      const fresh = db.prepare('SELECT status FROM approvals WHERE approval_id = ?').get(input.approvalId) as { status: string } | undefined;
      if (!fresh) return { ok: false, error: 'not_found' };
      return { ok: false, error: 'already_decided', status: fresh.status as ApprovalStatus };
    }
    return { ok: true, record };
  }

  private guardedMutation(input: { approvalId: string; guard: ApprovalReviewGuard; allowMissing: boolean; mutate: () => ApprovalDecisionResult; newArtifactId?: string; expectedNewArtifactDigest?: string }): ApprovalDecisionResult {
    const { approvalId, guard, allowMissing, mutate, newArtifactId } = input;
    const db = this.connection.getDb();
    db.exec('BEGIN IMMEDIATE');
    try {
      const current = mapRowToRecord(db.prepare('SELECT * FROM approvals WHERE approval_id = ?').get(approvalId));
      let result: ApprovalDecisionResult;
      if (!current) result = { ok: false, error: 'not_found' };
      else if (current.status !== 'pending') result = { ok: false, error: 'already_decided', status: current.status };
      else {
        const raw: unknown = db.prepare('SELECT * FROM pi_artifacts WHERE artifact_id = ?').get(current.artifactId);
        const artifact = isPiArtifactRow(raw) ? mapPiArtifactRow(raw) : null;
        if ((raw !== undefined && artifact === null) || !matchesApprovalReview(current, artifact, guard, allowMissing)) result = staleApprovalReview();
        else if (newArtifactId !== undefined) {
          const replacement: unknown = db.prepare('SELECT * FROM pi_artifacts WHERE artifact_id = ?').get(newArtifactId);
          result = artifact !== null && isPiArtifactRow(replacement) && replacement.validation_status === 'validated' && computeArtifactDigest(mapPiArtifactRow(replacement)) === input.expectedNewArtifactDigest && isArtifactRevisionOf(mapPiArtifactRow(replacement), artifact)
            ? mutate() : staleApprovalReview();
        } else result = mutate();
      }
      db.exec('COMMIT');
      return result;
    } catch (error) { try { db.exec('ROLLBACK'); } catch { /* Preserve the original transaction failure. */ } throw error; }
  }
}
