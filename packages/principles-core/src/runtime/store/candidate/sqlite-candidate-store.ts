import { missingBehaviorProof } from '../../behavior-target-provenance.js';
import { validatePersistedIngressFacts } from '../../pain-signal-ingress-helpers.js';
import type { SqliteConnection } from '../sqlite-connection.js';
import type { CandidateRecord, CandidateStore } from './candidate-store.js';
import { resolveRecommendationKind, validateRecommendationKind } from './recommendation-kind-resolver.js';
import {
  appendAdmissionEvaluation,
  authorizeInvalidKindPostProcessingRecovery as authorizeInvalidKindPostProcessingRecoveryInDocument,
  completeOwnerDecision as completeOwnerDecisionInDocument,
  parseAdmissionDocument,
  recordOwnerDecision as recordOwnerDecisionInDocument,
  serializeAdmissionDocument,
  withProcessing,
  type AdmissionEvaluationRecord,
  type AdmissionProcessingRecord,
  type CandidateAdmissionDocument,
  type CandidatePostProcessingRecoveryInput,
  type CandidatePostProcessingRecoveryResult,
  type OwnerDecisionRecord,
} from './admission-document.js';

interface CandidateRow {
  candidate_id: string;
  artifact_id: string;
  task_id: string;
  source_run_id: string;
  title: string;
  description: string;
  confidence: number | null;
  source_recommendation_json: string;
  recommendation_kind: string;
  status: string;
  created_at: string;
}

function mapRow(r: CandidateRow): CandidateRecord {
  return {
    candidateId: r.candidate_id,
    artifactId: r.artifact_id,
    taskId: r.task_id,
    sourceRunId: r.source_run_id,
    title: r.title,
    description: r.description,
    confidence: r.confidence,
    sourceRecommendationJson: r.source_recommendation_json,
    recommendationKind: resolveRecommendationKind(r.recommendation_kind),
    // Phase 1 / PR1: preserve the persisted column value verbatim so the
    // Principle Ledger write boundary can validate provenance instead of the
    // fail-open normalized view above.
    rawRecommendationKind: r.recommendation_kind,
    status: r.status as CandidateRecord['status'],
    createdAt: r.created_at,
  };
}

const postProcessingGuardConnections = new WeakSet<ReturnType<SqliteConnection['getDb']>>();

function ensurePostProcessingGuard(db: ReturnType<SqliteConnection['getDb']>, workspaceDir: string): void {
  if (postProcessingGuardConnections.has(db)) return;
  db.function('pd_diagnosis_is_pausable_automatic_hook', { deterministic: true }, (
    payload: string | null, taskId: string, inputRef: string | null,
  ) => {
    const diagnosticJson = payload ?? undefined;
    const ingress = validatePersistedIngressFacts(diagnosticJson);
    // Keep invalid inputs and unverified targets on the bridge's existing
    // diagnostic path rather than hiding them under an authorization pause.
    return ingress.errorCode === null && ingress.provenance === 'automatic_hook'
      && !missingBehaviorProof({ taskId, inputRef: inputRef ?? undefined, diagnosticJson }, workspaceDir) ? 1 : 0;
  });
  postProcessingGuardConnections.add(db);
}

export class SqliteCandidateStore implements CandidateStore {
  constructor(private readonly connection: SqliteConnection) {}

  async getCandidatesByTaskId(taskId: string): Promise<CandidateRecord[]> {
    const db = this.connection.getDb();
    const rows = db.prepare(`
      SELECT pc.candidate_id, pc.artifact_id, pc.task_id, pc.source_run_id,
             pc.title, pc.description, pc.confidence, pc.status, pc.created_at,
             pc.source_recommendation_json, pc.recommendation_kind
      FROM principle_candidates pc
      JOIN commits c ON c.artifact_id = pc.artifact_id
      JOIN runs r ON r.run_id = c.run_id
      JOIN tasks t ON t.task_id = r.task_id
      WHERE t.task_id = ? OR t.input_ref = ?
      ORDER BY pc.created_at DESC
    `).all(taskId, taskId) as CandidateRow[];
    return rows.map(mapRow);
  }

  async getCandidate(candidateId: string): Promise<CandidateRecord | null> {
    const db = this.connection.getDb();
    const row = db.prepare(`
      SELECT candidate_id, artifact_id, task_id, source_run_id, title, description,
             confidence, source_recommendation_json, recommendation_kind, status, created_at
      FROM principle_candidates WHERE candidate_id = ?
    `).get(candidateId) as CandidateRow | undefined;
    if (!row) return null;
    return mapRow(row);
  }

  async updateCandidateStatus(candidateId: string, patch: { status: CandidateRecord['status'] }): Promise<boolean> {
    const db = this.connection.getDb();
    // F13 (PRI-442): when transitioning to 'consumed', set consumed_at in
    // the same statement so the row satisfies the schema CHECK constraint
    // (status='consumed' → consumed_at IS NOT NULL). Previously this method
    // left consumed_at NULL and a separate ensureConsumedAt() patch fixed it
    // post-hoc — but that left a window where the row violated the invariant.
    if (patch.status === 'consumed') {
      const now = new Date().toISOString();
      const info = db.prepare('UPDATE principle_candidates SET status = ?, consumed_at = COALESCE(consumed_at, ?) WHERE candidate_id = ?')
        .run(patch.status, now, candidateId);
      return info.changes > 0;
    }
    const info = db.prepare('UPDATE principle_candidates SET status = ? WHERE candidate_id = ?')
      .run(patch.status, candidateId);
    return info.changes > 0;
  }

  async transitionCandidateStatus(candidateId: string, expectedStatus: CandidateRecord['status'], newStatus: CandidateRecord['status']): Promise<boolean> {
    const db = this.connection.getDb();
    // F13 (PRI-442): same CHECK-constraint fix as updateCandidateStatus —
    // set consumed_at atomically when the new status is 'consumed'.
    if (newStatus === 'consumed') {
      const now = new Date().toISOString();
      const info = db.prepare('UPDATE principle_candidates SET status = ?, consumed_at = COALESCE(consumed_at, ?) WHERE candidate_id = ? AND status = ?')
        .run(newStatus, now, candidateId, expectedStatus);
      return info.changes > 0;
    }
    const info = db.prepare('UPDATE principle_candidates SET status = ? WHERE candidate_id = ? AND status = ?')
      .run(newStatus, candidateId, expectedStatus);
    return info.changes > 0;
  }

  /**
   * SPEC §9.1 (review P1): the diagnosis post-processing backlog. Candidates
   * of SUCCEEDED diagnostician tasks whose admission/intake/seeding never
   * completed — INCLUDING candidates committed by the diag_router SUBTASK
   * (resolved to the diagnostician parent through subtask.inputRef) and
   * legacy consumed-but-unseeded orphans (admission_json NULL + consumed).
   * Terminal processing states are excluded. `taskId` is always the PARENT
   * diagnostician task (the resume entry reads the original pain input from
   * the parent and the router output from the subtask run).
   */
  listDiagnosisPostProcessingBacklog(
    options: Parameters<CandidateStore['listDiagnosisPostProcessingBacklog']>[0],
  ): ReturnType<CandidateStore['listDiagnosisPostProcessingBacklog']> {
    const db = this.connection.getDb();
    ensurePostProcessingGuard(db, this.connection.workspaceDir);
    const nowIso = options.nowIso ?? new Date().toISOString();
    // SPEC review round-4 P1: json_extract throws on malformed admission_json
    // and would fail the WHOLE backlog scan. json_valid() filters without
    // throwing: eligible rows need a parseable (or absent) document; corrupt
    // rows are surfaced SEPARATELY as a candidate-level queryable blocker —
    // never deleted, never treated as unrecorded, and never eligible for
    // governance writes (the shared write gate independently refuses them).
    const due = db.prepare(`
      SELECT pc.candidate_id AS candidateId,
             COALESCE(parent.task_id, ct.task_id) AS taskId,
             pc.status AS status,
             pc.created_at AS createdAt,
             json_extract(pc.admission_json, '$.processing.state') AS processingState
      FROM principle_candidates pc
      JOIN tasks ct ON ct.task_id = pc.task_id
      LEFT JOIN tasks parent
        ON parent.task_id = ct.input_ref AND parent.task_kind = 'diagnostician'
      WHERE COALESCE(parent.task_kind, ct.task_kind) = 'diagnostician'
        AND COALESCE(parent.status, ct.status) = 'succeeded'
        AND (pc.admission_json IS NULL OR json_valid(pc.admission_json) = 1)
        AND (
          (pc.admission_json IS NULL AND pc.status IN ('pending', 'consumed'))
          OR (
            pc.admission_json IS NOT NULL
            AND COALESCE(json_extract(pc.admission_json, '$.processing.state'), 'not_started') IN ('not_started', 'in_progress')
            AND (
              json_extract(pc.admission_json, '$.processing.nextRetryAt') IS NULL
              OR json_extract(pc.admission_json, '$.processing.nextRetryAt') <= ?
            )
          )
        )
        AND CASE WHEN @automatic IS NULL THEN 1 ELSE
          pd_diagnosis_is_pausable_automatic_hook(
            CASE WHEN parent.task_id IS NULL THEN ct.diagnostic_json ELSE parent.diagnostic_json END,
            COALESCE(parent.task_id, ct.task_id),
            CASE WHEN parent.task_id IS NULL THEN ct.input_ref ELSE parent.input_ref END
          ) = @automatic
        END
      ORDER BY pc.created_at ASC
      LIMIT @limit
    `);
    const eligible = due.all(nowIso, {
      automatic: options.pausedAutomaticLimit === undefined ? null : 0,
      limit: options.limit,
    }) as ReturnType<CandidateStore['listDiagnosisPostProcessingBacklog']>['eligible'];
    const corrupt = db.prepare(`
      SELECT pc.candidate_id AS candidateId,
             COALESCE(parent.task_id, ct.task_id) AS taskId,
             pc.status AS status,
             pc.created_at AS createdAt
      FROM principle_candidates pc
      JOIN tasks ct ON ct.task_id = pc.task_id
      LEFT JOIN tasks parent
        ON parent.task_id = ct.input_ref AND parent.task_kind = 'diagnostician'
      WHERE COALESCE(parent.task_kind, ct.task_kind) = 'diagnostician'
        AND COALESCE(parent.status, ct.status) = 'succeeded'
        AND pc.admission_json IS NOT NULL AND json_valid(pc.admission_json) = 0
      ORDER BY pc.created_at ASC
    
    `).all() as { candidateId: string; taskId: string; status: string; createdAt: string }[];
    // This is a scheduling filter, never authorization to process a row.
    // The bridge checks current permission again immediately before resume.
    if (options.pausedAutomaticLimit === undefined) return { eligible, corrupt };
    const paused = due.all(nowIso, {
      automatic: 1, limit: options.pausedAutomaticLimit,
    }) as {
      candidateId: string;
      createdAt: string;
    }[];
    return {
      eligible, corrupt,
      pausedAutomatic: paused.map(({ candidateId, createdAt }) => ({ candidateId, createdAt })),
    };
  }

  async getAdmissionDocument(candidateId: string): Promise<
    { ok: true; document: CandidateAdmissionDocument | null } | { ok: false; reason: string }
  > {
    const db = this.connection.getDb();
    const row = db.prepare('SELECT admission_json FROM principle_candidates WHERE candidate_id = ?').get(candidateId) as { admission_json: string | null } | undefined;
    if (row === undefined) return { ok: false, reason: 'candidate_not_found' };
    return parseAdmissionDocument(row.admission_json);
  }

  async appendAdmissionEvaluation(candidateId: string, evaluation: AdmissionEvaluationRecord): Promise<
    { status: 'appended' | 'reused'; document: CandidateAdmissionDocument } | { status: 'refused'; reason: string }
  > {
    const db = this.connection.getDb();
    // SPEC review S3: read-modify-write under BEGIN IMMEDIATE so two
    // processes (worker + CLI) can never interleave read→read→write→write
    // and drop an evaluation or clobber the processing domain. The single
    // write authority stays this store; the idempotency contract is
    // unchanged (same fingerprint+policy reuses).
    let outcome: { status: 'appended' | 'reused'; document: CandidateAdmissionDocument } | { status: 'refused'; reason: string } = { status: 'refused', reason: 'admission_append_not_executed' };
    const applyAppend = db.transaction((): void => {
      const read = db.prepare('SELECT admission_json FROM principle_candidates WHERE candidate_id = ?').get(candidateId) as { admission_json: string | null } | undefined;
      if (read === undefined) {
        outcome = { status: 'refused', reason: 'candidate_not_found' };
        return;
      }
      const parsed = parseAdmissionDocument(read.admission_json);
      if (!parsed.ok) {
        outcome = { status: 'refused', reason: parsed.reason ?? 'admission_json_invalid' };
        return;
      }
      const result = appendAdmissionEvaluation(parsed.document, evaluation);
      if (result.status === 'refused') {
        outcome = result;
        return;
      }
      const serialized = serializeAdmissionDocument(result.document);
      if (!serialized.ok) {
        outcome = { status: 'refused', reason: serialized.reason };
        return;
      }
      const info = db.prepare('UPDATE principle_candidates SET admission_json = ? WHERE candidate_id = ?')
        .run(serialized.json, candidateId);
      if (info.changes === 0) {
        outcome = { status: 'refused', reason: 'candidate_not_found' };
        return;
      }
      outcome = { status: result.status, document: result.document };
    });
    applyAppend.immediate();
    return outcome;
  }

  async updateAdmissionProcessing(candidateId: string, processing: AdmissionProcessingRecord): Promise<boolean> {
    const db = this.connection.getDb();
    // SPEC review S3: same BEGIN IMMEDIATE read-modify-write as
    // appendAdmissionEvaluation — processing updates and evaluation appends
    // from different processes serialize here instead of overwriting each
    // other (evaluation history is never lost, processing state never reset).
    let updated = false;
    const applyProcessing = db.transaction((): void => {
      const read = db.prepare('SELECT admission_json FROM principle_candidates WHERE candidate_id = ?').get(candidateId) as { admission_json: string | null } | undefined;
      if (read === undefined) return;
      const parsed = parseAdmissionDocument(read.admission_json);
      if (!parsed.ok) return;
      const document = withProcessing(parsed.document, processing);
      const serialized = serializeAdmissionDocument(document);
      if (!serialized.ok) return;
      const info = db.prepare('UPDATE principle_candidates SET admission_json = ? WHERE candidate_id = ?')
        .run(serialized.json, candidateId);
      updated = info.changes > 0;
    });
    applyProcessing.immediate();
    return updated;
  }

  async authorizeInvalidKindPostProcessingRecovery(candidateId: string, input: CandidatePostProcessingRecoveryInput): Promise<CandidatePostProcessingRecoveryResult> {
    const db = this.connection.getDb();
    let outcome: CandidatePostProcessingRecoveryResult = { status: 'refused', reason: 'recovery_not_executed' };
    const apply = db.transaction((): void => {
      const row = db.prepare('SELECT recommendation_kind, status, admission_json FROM principle_candidates WHERE candidate_id = ?')
        .get(candidateId) as { recommendation_kind: string; status: string; admission_json: string | null } | undefined;
      if (row === undefined) {
        outcome = { status: 'refused', reason: 'candidate_not_found' };
        return;
      }
      const rawKind = validateRecommendationKind(row.recommendation_kind);
      if (rawKind !== 'principle' && rawKind !== 'rule' && rawKind !== 'prompt') {
        outcome = { status: 'refused', reason: rawKind === null ? 'candidate_kind_still_invalid' : 'candidate_kind_has_no_dreamer_route' };
        return;
      }
      const parsed = parseAdmissionDocument(row.admission_json);
      if (!parsed.ok) {
        outcome = { status: 'refused', reason: parsed.reason };
        return;
      }
      const result = authorizeInvalidKindPostProcessingRecoveryInDocument(parsed.document, { candidateId, rawRecommendationKind: rawKind, authorization: input });
      // A completed/active recovery is an idempotent read even after the
      // worker has consumed the candidate. It must return the original audit
      // record without attempting another state write.
      if (result.status === 'already_authorized') {
        outcome = result;
        return;
      }
      const processing = parsed.document?.processing;
      const legacyConsumedInvalidKindPark = row.status === 'consumed'
        && processing?.state === 'awaiting_owner'
        && typeof processing.blockedReason === 'string'
        && processing.blockedReason.startsWith('candidate_kind_invalid');
      if (row.status !== 'pending' && !legacyConsumedInvalidKindPark) {
        outcome = { status: 'refused', reason: 'candidate_not_pending' };
        return;
      }
      if (result.status === 'refused') {
        outcome = result;
        return;
      }
      const serialized = serializeAdmissionDocument(result.document);
      if (!serialized.ok) {
        outcome = { status: 'refused', reason: serialized.reason };
        return;
      }
      const info = db.prepare('UPDATE principle_candidates SET admission_json = ? WHERE candidate_id = ? AND status = ? AND recommendation_kind = ? AND admission_json IS ?')
        .run(serialized.json, candidateId, row.status, row.recommendation_kind, row.admission_json);
      if (info.changes !== 1) {
        outcome = { status: 'refused', reason: 'candidate_changed_during_recovery' };
        return;
      }
      outcome = result;
    });
    apply.immediate();
    return outcome;
  }

  // Phase 7.2 P1-01 — typed Owner decision lifecycle. Both methods use the
  // same BEGIN IMMEDIATE read-modify-write discipline as the evaluation /
  // processing writers above: the decision record, its release audit and the
  // processing transition land as ONE row update, so no process can observe
  // a park lifted with the decision still pending (or the reverse).
  async recordOwnerDecision(candidateId: string, intent: OwnerDecisionRecord): Promise<
    | { status: 'appended'; document: CandidateAdmissionDocument; decision: OwnerDecisionRecord }
    | { status: 'resumed'; document: CandidateAdmissionDocument; decision: OwnerDecisionRecord }
    | { status: 'superseded'; document: CandidateAdmissionDocument; decision: OwnerDecisionRecord; supersededDecisionId: string }
    | { status: 'refused'; reason: string }
  > {
    const db = this.connection.getDb();
    let outcome: Awaited<ReturnType<SqliteCandidateStore['recordOwnerDecision']>> = { status: 'refused', reason: 'owner_decision_not_executed' };
    const apply = db.transaction((): void => {
      const read = db.prepare('SELECT admission_json FROM principle_candidates WHERE candidate_id = ?').get(candidateId) as { admission_json: string | null } | undefined;
      if (read === undefined) {
        outcome = { status: 'refused', reason: 'candidate_not_found' };
        return;
      }
      const parsed = parseAdmissionDocument(read.admission_json);
      if (!parsed.ok) {
        outcome = { status: 'refused', reason: parsed.reason ?? 'admission_json_invalid' };
        return;
      }
      const result = recordOwnerDecisionInDocument(parsed.document, intent);
      if (result.status === 'refused') {
        outcome = result;
        return;
      }
      const serialized = serializeAdmissionDocument(result.document);
      if (!serialized.ok) {
        outcome = { status: 'refused', reason: serialized.reason };
        return;
      }
      const info = db.prepare('UPDATE principle_candidates SET admission_json = ? WHERE candidate_id = ?')
        .run(serialized.json, candidateId);
      if (info.changes === 0) {
        outcome = { status: 'refused', reason: 'candidate_not_found' };
        return;
      }
      outcome = result;
    });
    apply.immediate();
    return outcome;
  }

  async completeOwnerDecision(candidateId: string, decisionId: string, input: {
    resultingPrincipleId: string;
    queueCreateTail?: boolean;
    executedAt?: string;
    releaseEvaluation?: AdmissionEvaluationRecord;
  }): Promise<
    | { status: 'completed'; document: CandidateAdmissionDocument }
    | { status: 'already_completed'; document: CandidateAdmissionDocument }
    | { status: 'refused'; reason: string }
  > {
    const db = this.connection.getDb();
    let outcome: Awaited<ReturnType<SqliteCandidateStore['completeOwnerDecision']>> = { status: 'refused', reason: 'owner_decision_completion_not_executed' };
    const apply = db.transaction((): void => {
      const read = db.prepare('SELECT admission_json FROM principle_candidates WHERE candidate_id = ?').get(candidateId) as { admission_json: string | null } | undefined;
      if (read === undefined) {
        outcome = { status: 'refused', reason: 'candidate_not_found' };
        return;
      }
      const parsed = parseAdmissionDocument(read.admission_json);
      if (!parsed.ok) {
        outcome = { status: 'refused', reason: parsed.reason ?? 'admission_json_invalid' };
        return;
      }
      const result = completeOwnerDecisionInDocument(parsed.document, decisionId, input);
      if (result.status === 'refused') {
        outcome = result;
        return;
      }
      const serialized = serializeAdmissionDocument(result.document);
      if (!serialized.ok) {
        outcome = { status: 'refused', reason: serialized.reason };
        return;
      }
      const info = db.prepare('UPDATE principle_candidates SET admission_json = ? WHERE candidate_id = ?')
        .run(serialized.json, candidateId);
      if (info.changes === 0) {
        outcome = { status: 'refused', reason: 'candidate_not_found' };
        return;
      }
      outcome = result;
    });
    apply.immediate();
    return outcome;
  }
}
