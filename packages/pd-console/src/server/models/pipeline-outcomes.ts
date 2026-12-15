import type { SqliteConnection } from '@principles/core/runtime';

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
    const artifacts = db.prepare(`
      SELECT p.artifact_kind, p.validation_status, t.task_kind, COUNT(*) AS n
      FROM pi_artifacts p LEFT JOIN tasks t ON p.source_task_id = t.task_id
      WHERE p.created_at BETWEEN ? AND ? GROUP BY p.artifact_kind, p.validation_status, t.task_kind
      ORDER BY p.artifact_kind, p.validation_status, t.task_kind
    `).all(since, until).map((row: unknown) => {
      if (!record(row)) throw new Error('invalid_artifact_row');
      return { kind: key(row.artifact_kind), status: key(row.validation_status), source: row.task_kind === null ? 'unresolved' : key(row.task_kind), count: count(row.n) };
    });
    const decisions = db.prepare(`
      SELECT d.host_kind, d.activation_id, d.artifact_id, d.mode, a.activated_at, d.rule_id,
        COUNT(*) AS n, MAX(d.decided_at) AS last_seen,
        COUNT(*) FILTER (WHERE d.expr_result='true') AS triggered,
        COUNT(*) FILTER (WHERE d.expr_result='unknown') AS uncertain,
        COUNT(*) FILTER (WHERE d.conclusion='block') AS blocks,
        COUNT(*) FILTER (WHERE d.conclusion='waived') AS waived,
        COUNT(*) FILTER (WHERE d.mode='live' AND EXISTS (
          SELECT 1 FROM json_each(d.trace_json, '$.notes') WHERE value='pushback_sent'
        )) AS accepted,
        COUNT(*) FILTER (WHERE d.mode='live' AND EXISTS (
          SELECT 1 FROM json_each(d.trace_json, '$.notes') WHERE value='pushback_sent'
        ) AND EXISTS (
          SELECT 1 FROM json_each(d.trace_json, '$.notes') WHERE value='pushback_settled:completed:ok'
        )) AS settled,
        COUNT(*) FILTER (WHERE d.mode='live' AND d.conclusion='remind' AND d.advisory_delivered=1) AS delivered
      FROM policy_decisions d LEFT JOIN activations a ON a.activation_id=d.activation_id
        AND a.artifact_id=d.artifact_id AND d.decided_at >= a.activated_at
        AND (a.deactivated_at IS NULL OR d.decided_at < a.deactivated_at)
      WHERE d.decided_at BETWEEN ? AND ?
      GROUP BY d.host_kind, d.activation_id, d.artifact_id, d.mode, a.activated_at, d.rule_id
      ORDER BY last_seen DESC, d.activation_id, d.host_kind, d.mode
    `).all(since, until).map((row: unknown) => {
      if (!record(row)) throw new Error('invalid_decision_row');
      return { host: key(row.host_kind), activation: key(row.activation_id), artifact: key(row.artifact_id),
        rule: key(row.rule_id), mode: key(row.mode), since: row.activated_at === null ? null : key(row.activated_at),
        observations: count(row.n), triggered: count(row.triggered), unknown: count(row.uncertain),
        accepted: count(row.accepted), settled: count(row.settled),
        blockVerdicts: count(row.blocks), waived: count(row.waived), delivered: count(row.delivered), lastSeen: key(row.last_seen) };
    });
    const inventory: unknown = db.prepare(`
      SELECT (SELECT COUNT(*) FROM principle_candidates WHERE status='pending') AS candidates,
        (SELECT COUNT(*) FROM approvals WHERE status='pending') AS approvals,
        (SELECT COUNT(*) FROM runs WHERE started_at BETWEEN ? AND ?) AS runs,
        (SELECT COUNT(*) FROM policy_labels WHERE created_at BETWEEN ? AND ?) AS labels
    `).get(since, until, since, until);
    if (!record(inventory)) throw new Error('invalid_pipeline_inventory');
    return {
      since, until, queue, artifacts, decisions, pendingCandidates: count(inventory.candidates),
      pendingApprovals: count(inventory.approvals), runs: count(inventory.runs), labels: count(inventory.labels),
      hostOutcome: 'INCONCLUSIVE', reason: 'independent_task_and_host_receipts_required',
    };
  })();
}
