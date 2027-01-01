import {
  type SqliteConnection,
  parseAdmissionDocument,
} from '@principles/core/runtime';
import { SqliteDecisionLedgerStore } from '@principles/core/runtime/internalization/rule-policy-modes';

function record(row: unknown): row is Record<string, unknown> {
  return typeof row === 'object' && row !== null && !Array.isArray(row);
}

function count(value: unknown) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new Error('invalid_pipeline_count');
  return value;
}
function key(value: unknown) {
  if (typeof value !== 'string' || !value.trim()) throw new Error('invalid_pipeline_key');
  return value;
}

function elapsed(value: unknown) {
  if (value === null) return null;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) throw new Error('invalid_duration');
  return Math.round(value);
}

/** Derived at read time. Task inventory and event windows have different units. */
export function readPipelineOutcomes(connection: SqliteConnection, since: string, until: string) {
  const db = connection.getDb();
  return db.transaction(() => {
    const queue = db.prepare(`
      SELECT task_kind, status, COUNT(*) AS n, MIN(created_at) AS oldest, MAX(updated_at) AS last_change,
        SUM(attempt_count) AS attempts
      FROM tasks WHERE updated_at <= ? AND (updated_at >= ? OR status IN ('needs_human_review','pending','leased','retry_wait'))
      GROUP BY task_kind, status ORDER BY task_kind, status
    `).all(until, since).map((row: unknown) => {
      if (!record(row)) throw new Error('invalid_task_row');
      return { kind: key(row.task_kind), status: key(row.status), count: count(row.n), attempts: count(row.attempts),
        oldest: key(row.oldest), lastChange: key(row.last_change) };
    });
    // Fixed creation cohort. Do not divide unrelated stage totals, retries or
    // backlog across different windows. Pending tasks stay in the denominator.
    const cohort = db.prepare(`
      WITH first_runs AS (
        SELECT task_id, MIN(started_at) AS first_run FROM runs WHERE started_at <= ? GROUP BY task_id
      )
      SELECT t.task_kind, COUNT(*) AS total,
        COUNT(*) FILTER (WHERE t.status='succeeded') AS successes,
        COUNT(*) FILTER (WHERE t.status='failed') AS failures,
        COUNT(*) FILTER (WHERE t.status='needs_human_review') AS waiting,
        SUM(MAX(0,t.attempt_count-1)) AS retries,
        COUNT(*) FILTER (WHERE r.first_run >= t.created_at) AS measured,
        AVG(CASE WHEN r.first_run >= t.created_at THEN
          (julianday(r.first_run)-julianday(t.created_at))*86400000 END) AS wait_ms,
        AVG(CASE WHEN t.status='succeeded' AND t.updated_at >= t.created_at THEN
          (julianday(t.updated_at)-julianday(t.created_at))*86400000 END) AS completion_ms
      FROM tasks t LEFT JOIN first_runs r ON t.task_id=r.task_id
      WHERE t.created_at BETWEEN ? AND ? AND t.updated_at <= ?
      GROUP BY t.task_kind ORDER BY t.task_kind
    `).all(until, since, until, until).map((row: unknown) => {
      if (!record(row)) throw new Error('invalid_cohort');
      const total = count(row.total);
      const succeeded = count(row.successes);
      return { kind: key(row.task_kind), total, succeeded, failed: count(row.failures), waiting: count(row.waiting),
        successRate: succeeded / total, retries: count(row.retries), measuredWaits: count(row.measured),
        meanWaitMs: elapsed(row.wait_ms), meanTimeToSuccessMs: elapsed(row.completion_ms) };
    });
    const artifacts = db.prepare(`
      SELECT p.artifact_kind, p.validation_status, t.task_kind, COUNT(*) AS n
      FROM pi_artifacts p LEFT JOIN tasks t ON p.source_task_id = t.task_id
      WHERE p.created_at BETWEEN ? AND ? GROUP BY p.artifact_kind, p.validation_status, t.task_kind
      ORDER BY p.artifact_kind, p.validation_status, t.task_kind
    `).all(since, until).map((row: unknown) => {
      if (!record(row)) throw new Error('invalid_artifact_row');
      return { kind: key(row.artifact_kind), status: key(row.validation_status), source: row.task_kind === null ? 'unresolved' : key(row.task_kind), count: count(row.n) };
    });
    const linkedReceipts = SqliteDecisionLedgerStore.hasLinkedPushbackReceipts(connection);
    const legacyAccepted = "EXISTS (SELECT 1 FROM json_each(d.trace_json, '$.notes') WHERE value='pushback_sent')";
    const legacySettled = `${legacyAccepted} AND EXISTS (SELECT 1 FROM json_each(d.trace_json, '$.notes') WHERE value='pushback_settled:completed:ok')`;
    const accepted = linkedReceipts
      ? `CASE WHEN s.decision_id IS NULL THEN ${legacyAccepted} ELSE s.status IN ('accepted', 'settled') END`
      : legacyAccepted;
    const settled = linkedReceipts
      ? `CASE WHEN s.decision_id IS NULL THEN ${legacySettled} ELSE s.status='settled' AND s.detail='pushback_settled:completed:ok' END`
      : legacySettled;
    const decisions = db.prepare(`
      SELECT d.host_kind, d.activation_id, d.artifact_id, d.mode, a.activated_at, d.rule_id,
        COUNT(*) AS n, MAX(d.decided_at) AS last_seen,
        COUNT(*) FILTER (WHERE d.expr_result='true') AS triggered,
        COUNT(*) FILTER (WHERE d.expr_result='unknown') AS uncertain,
        COUNT(*) FILTER (WHERE d.conclusion='block') AS blocks,
        COUNT(*) FILTER (WHERE d.conclusion='waived') AS waived,
        COUNT(*) FILTER (WHERE d.mode='live' AND (${accepted})) AS accepted,
        COUNT(*) FILTER (WHERE d.mode='live' AND (${settled})) AS settled,
        COUNT(*) FILTER (WHERE d.mode='live' AND d.conclusion='remind' AND d.advisory_delivered=1) AS delivered,
        COUNT(*) FILTER (WHERE EXISTS (
          SELECT 1 FROM json_each(d.trace_json, '$.notes') WHERE value='evaluation_point:turn_end'
        )) AS turn_end_rows,
        COUNT(*) FILTER (WHERE (
          d.conclusion IN ('block','remind') AND EXISTS (
            SELECT 1 FROM json_each(d.trace_json, '$.notes') WHERE value='evaluation_point:turn_end'
          )) OR (
          d.conclusion='observe' AND d.expr_result='true' AND EXISTS (
            SELECT 1 FROM json_each(d.trace_json, '$.notes') WHERE value LIKE 'enforcement_incompatible:%'
          ))) AS unexecutable
      FROM policy_decisions d
        ${linkedReceipts ? 'LEFT JOIN policy_pushback_sends s ON s.decision_id=d.decision_id' : ''}
        LEFT JOIN activations a ON a.activation_id=d.activation_id
        AND a.artifact_id=d.artifact_id AND d.decided_at >= a.activated_at
        AND (a.deactivated_at IS NULL OR d.decided_at < a.deactivated_at)
      WHERE d.decided_at BETWEEN ? AND ?
      GROUP BY d.host_kind, d.activation_id, d.artifact_id, d.mode, a.activated_at, d.rule_id
      ORDER BY last_seen DESC, d.activation_id, d.host_kind, d.mode
    `).all(since, until).map((row: unknown) => {
      if (!record(row)) throw new Error('invalid_decision_row');
      const observations = count(row.n);
      const turnEnd = count(row.turn_end_rows);
      return { host: key(row.host_kind), activation: key(row.activation_id), artifact: key(row.artifact_id),
        rule: key(row.rule_id), mode: key(row.mode), since: row.activated_at === null ? null : key(row.activated_at),
        observations, triggered: count(row.triggered), unknown: count(row.uncertain),
        accepted: count(row.accepted), settled: count(row.settled),
        // A `block` verdict is not proof of a stopped call; `blockVerdicts` keeps saying "verdict".
        blockVerdicts: count(row.blocks), waived: count(row.waived), delivered: count(row.delivered),
        // Verdicts reached after the turn had ended (or whose level could not act): nothing was intercepted.
        evaluationPoint: turnEnd === observations ? 'turn_end' : turnEnd === 0 ? 'tool_call' : 'mixed',
        turnEndVerdicts: turnEnd, unexecutable: count(row.unexecutable), lastSeen: key(row.last_seen) };
    });
    const inventory: unknown = db.prepare(`
      SELECT (SELECT COUNT(*) FROM principle_candidates WHERE status='pending') AS candidates,
        (SELECT COUNT(*) FROM approvals WHERE status='pending') AS approvals,
        (SELECT COUNT(*) FROM approvals WHERE decided_at BETWEEN ? AND ? AND decided_by IS NOT NULL) AS reviewed,
        (SELECT COUNT(*) FROM runs WHERE started_at BETWEEN ? AND ?) AS runs,
        (SELECT COUNT(*) FROM policy_labels WHERE created_at BETWEEN ? AND ?) AS labels
    `).get(since, until, since, until, since, until);
    if (!record(inventory)) throw new Error('invalid_pipeline_inventory');
    const pendingCandidateRows = db.prepare(`
      SELECT admission_json FROM principle_candidates WHERE status='pending'
    `).all();
    const candidateDispositions = {
      admitted: 0,
      waitingForEvidence: 0,
      reusePendingOwner: 0,
      needsEvidenceHistorical: 0,
      otherPending: 0,
      corrupt: 0,
    };
    for (const row of pendingCandidateRows) {
      if (!record(row)) continue;
      if (typeof row.admission_json !== 'string' || row.admission_json.trim() === '') {
        candidateDispositions.otherPending += 1;
        continue;
      }
      const parsed = parseAdmissionDocument(row.admission_json);
      if (!parsed.ok || !parsed.document) {
        candidateDispositions.corrupt += 1;
        continue;
      }
      const pState = parsed.document.processing?.state ?? 'not_started';
      const blocked = parsed.document.processing?.blockedReason ?? '';
      const ev = parsed.document.currentEvaluationId === null
        ? undefined
        : parsed.document.evaluations.find((entry) => entry.evaluationId === parsed.document?.currentEvaluationId);
      if (pState === 'awaiting_owner' && blocked === 'reuse_pending_owner') candidateDispositions.reusePendingOwner += 1;
      else if (pState === 'waiting_for_evidence') candidateDispositions.waitingForEvidence += 1;
      else if (pState === 'awaiting_owner' && ev?.decision === 'needs_evidence') candidateDispositions.needsEvidenceHistorical += 1;
      else if (ev?.decision === 'admitted') candidateDispositions.admitted += 1;
      else candidateDispositions.otherPending += 1;
    }
    return {
      since, until, queue, cohort, artifacts, decisions, reviewedApprovals: count(inventory.reviewed),
      modelCalls: null, modelCost: null, costUnavailableReason: 'run_records_do_not_identify_billable_requests', pendingCandidates: count(inventory.candidates),
      candidateDispositions,
      pendingApprovals: count(inventory.approvals), runs: count(inventory.runs), labels: count(inventory.labels),
      hostOutcome: 'INCONCLUSIVE', reason: 'independent_task_and_host_receipts_required',
    };
  })();
}
