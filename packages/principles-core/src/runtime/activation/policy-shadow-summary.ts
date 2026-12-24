import { SqliteConnection } from '../store/sqlite-connection.js';
import type { PromotionEvidenceSnapshot } from './rulecode-owner-decision-service.js';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function unavailable(reason: string): PromotionEvidenceSnapshot['shadowSummary'] {
  return {
    observed: null, matched: null, wouldBlock: null, wouldAllow: null,
    requireApproval: null, autoCorrect: null, errors: null, neutralControl: null,
    firstObservedAt: null, lastObservedAt: null,
    applicableJudgments: null, triggerRate: null, unknownRate: null,
    unavailableReason: reason,
  };
}

/** First promotion is cumulative within one activation. Counters never supply a control. */
export function readPolicyShadowSummary(input: {
  readonly workspaceDir: string;
  readonly activationId: string;
  readonly now?: string;
  readonly targetHostKind?: string | undefined;
}): PromotionEvidenceSnapshot['shadowSummary'] {
  const host = input.targetHostKind;
  if (host !== 'openclaw' && host !== 'codex' && host !== 'workbuddy') {
    return unavailable('policy_shadow_target_host_unresolved');
  }
  let connection: SqliteConnection | null = null;
  try {
    connection = new SqliteConnection({ workspaceDir: input.workspaceDir, readonly: true, bootstrapIfMissing: false });
    const db = connection.getDb();
    return db.transaction(() => {
      const activation: unknown = db.prepare('SELECT artifact_id, activated_at, deactivated_at FROM activations WHERE activation_id = ?').get(input.activationId);
      if (!isRecord(activation) || typeof activation.artifact_id !== 'string' || typeof activation.activated_at !== 'string') {
        return unavailable('policy_shadow_activation_missing');
      }
      const artifact: unknown = db.prepare('SELECT content_json FROM pi_artifacts WHERE artifact_id = ?').get(activation.artifact_id);
      if (!isRecord(artifact) || typeof artifact.content_json !== 'string') return unavailable('policy_shadow_artifact_missing');
      let ruleId: string | null = null;
      try {
        const content: unknown = JSON.parse(artifact.content_json);
        if (isRecord(content)) {
          const { ruleId: parsedRuleId } = content;
          if (typeof parsedRuleId === 'string') ruleId = parsedRuleId;
        }
      } catch {
        return unavailable('policy_shadow_artifact_malformed');
      }
      if (ruleId === null) return unavailable('policy_shadow_rule_id_missing');

      const since = new Date(activation.activated_at).toISOString();
      const now = new Date(input.now ?? Date.now()).toISOString();
      const until = typeof activation.deactivated_at === 'string' ? new Date(activation.deactivated_at).toISOString() : null;
      const upper = until !== null && until < now ? until : now;
      const hasPriorShadowActivation = db.prepare(`
        SELECT 1 FROM activations
        WHERE artifact_id = ? AND activation_id <> ?
          AND action = 'code_tool_hook_shadow_activate' AND activated_at < ?
        LIMIT 1
      `).get(activation.artifact_id, input.activationId, since) !== undefined;
      // New retention-aware workspaces can prove that a cumulative counter gap
      // consists solely of deletions before this activation, regardless of whether
      // its predecessor is still labelled shadow or was promoted to live. Keep
      // the legacy gap rules when accounting is absent, uncertain or incomplete.
      const retentionAccounting = db.prepare(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'policy_decision_retention'",
      ).get() !== undefined;
      // Any missing per-event history in this activation precludes exact reconstruction,
      // while retention pruning of a prior shadow activation must not block a fresh one.
      // Counters cannot prove host ownership, so retain the conservative gap check.
      // For a session that began earlier, the check is that the session's latest decision still
      // has a detail row for THIS artifact, under any activation of it: a host that still holds the
      // pre-restart policy list can record one more decision against the activation that was just
      // closed, and that row is the session's latest decision, not a gap in the fresh window.
      const gapQuery = db.prepare(`
        SELECT c.host_session_id, c.applicable_count FROM policy_session_counters c
        WHERE c.rule_id = ? AND c.mode = 'shadow' AND c.last_at >= ? AND c.first_at <= ?
          AND (
            (
              (c.first_at >= ? OR ? = 0)
              AND c.applicable_count > (
                SELECT COUNT(*) FROM policy_decisions d WHERE d.rule_id = c.rule_id
                  AND d.mode = c.mode AND d.host_session_id = c.host_session_id
                  AND (c.first_at < ? OR d.decided_at >= ?)
              )
            )
            OR (
              c.first_at < ? AND ? = 1 AND c.last_at <= ?
              AND NOT EXISTS (
                SELECT 1 FROM policy_decisions d WHERE d.artifact_id = ?
                  AND d.rule_id = c.rule_id AND d.mode = c.mode AND d.host_session_id = c.host_session_id
                  AND d.decided_at = c.last_at
              )
            )
          )
      `);
      const gapParameters = [
        ruleId, since, upper,
        since, hasPriorShadowActivation ? 1 : 0, since, since,
        since, hasPriorShadowActivation ? 1 : 0, upper,
        activation.artifact_id,
      ];
      if (retentionAccounting) {
        const accountedPriorDeletion = db.prepare(`
          SELECT 1 FROM policy_decision_retention p
          WHERE p.rule_id = ? AND p.mode = 'shadow' AND p.host_session_id = ?
            AND p.uncertain = 0 AND p.deleted_count > 0
            AND p.first_deleted_at <= p.last_deleted_at AND p.last_deleted_at < ?
            AND ? = p.deleted_count + (
              SELECT COUNT(*) FROM policy_decisions d WHERE d.rule_id = p.rule_id
                AND d.mode = p.mode AND d.host_session_id = p.host_session_id
            )
        `);
        const unexplained = gapQuery.all(...gapParameters).some(gap =>
          !isRecord(gap) || typeof gap.host_session_id !== 'string' || typeof gap.applicable_count !== 'number'
          || accountedPriorDeletion.get(ruleId, gap.host_session_id, since, gap.applicable_count) === undefined,
        );
        if (unexplained) return unavailable('policy_shadow_aggregate_only');
      } else if (gapQuery.get(...gapParameters) !== undefined) {
        return unavailable('policy_shadow_aggregate_only');
      }
      const row: unknown = db.prepare(`
        SELECT COUNT(*) AS n, COUNT(*) FILTER (WHERE expr_result = 'true') AS matched,
          COUNT(*) FILTER (WHERE expr_result = 'unknown') AS uncertain,
          COUNT(*) FILTER (WHERE conclusion = 'block') AS blocked,
          COUNT(*) FILTER (WHERE conclusion IN ('satisfied','waived','observe')) AS allowed,
          COUNT(*) FILTER (WHERE expr_result = 'false' AND conclusion = 'observe'
            AND EXISTS (SELECT 1 FROM json_each(trace_json, '$.notes') WHERE value = 'policy_conclusion:not_triggered')) AS neutral,
          MIN(decided_at) AS first_at, MAX(decided_at) AS last_at
        FROM policy_decisions WHERE activation_id = ? AND artifact_id = ? AND rule_id = ?
          AND mode = 'shadow' AND host_kind = ? AND decided_at >= ? AND decided_at <= ? AND (? IS NULL OR decided_at < ?)
      `).get(input.activationId, activation.artifact_id, ruleId, host, since, now, until, until);
      if (!isRecord(row) || typeof row.n !== 'number' || typeof row.matched !== 'number'
        || typeof row.uncertain !== 'number' || typeof row.blocked !== 'number'
        || typeof row.allowed !== 'number' || typeof row.neutral !== 'number') {
        return unavailable('policy_shadow_decision_invalid');
      }
      return {
        observed: row.n, matched: row.matched, wouldBlock: row.blocked, wouldAllow: row.allowed,
        requireApproval: 0, autoCorrect: 0, errors: 0, neutralControl: row.neutral,
        firstObservedAt: typeof row.first_at === 'string' ? row.first_at : null,
        lastObservedAt: typeof row.last_at === 'string' ? row.last_at : null,
        applicableJudgments: row.n,
        triggerRate: row.n > 0 ? row.matched / row.n : 0,
        unknownRate: row.n > 0 ? row.uncertain / row.n : 0,
      };
    })();
  } catch {
    return unavailable('policy_shadow_decision_ledger_unavailable');
  } finally {
    connection?.close();
  }
}
