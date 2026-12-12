import { verifyPiArtifactRowDigest } from '@principles/core/runtime';
import { isPolicyArtifactContent, parseActivePolicy, policyModeOfAction } from './rule-policy-active.js';

/**
 * THE single definition of "which Owner decision binds this activation's
 * artifact digest". The production gate joins it for every enforcement pass and
 * `evaluateRuleActivation` (used by `pd activation list`) reads it for display,
 * so the operator view cannot drift from what the gate actually does.
 *
 * Expects the enclosing query to alias the activation table as `a`. A
 * challenger is bound only by its system_safety trial-start decision; every
 * other mode only by an Owner (`configured_owner`) decision.
 */
export const LATEST_APPROVED_DIGEST_DECISION_ROWID_SQL = `
          SELECT d2.rowid FROM activation_decisions d2
          WHERE d2.subject_kind = 'activation'
            AND d2.activation_id = a.activation_id
            AND d2.decision IN ('promote_live', 'continue_observing', 'recover_to_shadow')
            AND (
              (a.action = 'code_tool_hook_challenger_activate' AND d2.principal_kind = 'system_safety' AND d2.reason_code = 'policy_challenger_trial_start')
              OR (a.action <> 'code_tool_hook_challenger_activate' AND d2.principal_kind = 'configured_owner')
            )
          ORDER BY d2.decided_at DESC, d2.rowid DESC LIMIT 1
        `;

export type RuleActivationEvaluability =
  | { evaluable: true }
  | { evaluable: false; reason: string };

interface ReadonlyDb {
  prepare(sql: string): { get(...params: unknown[]): unknown };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Would the production gate evaluate this code_tool_hook activation? Answers
 * with the gate's own pieces: the shared decision join above,
 * `verifyPiArtifactRowDigest` (core) and `parseActivePolicy`. The gate checks
 * more per request (size budgets, control state, the host's fact catalog at
 * call time); this reports the persistent reasons an Owner can act on.
 */
export function evaluateRuleActivation(db: ReadonlyDb, activationId: string, artifactId: string): RuleActivationEvaluability {
  const row: unknown = db.prepare(`
    SELECT a.action AS activation_action,
           p.artifact_id, p.artifact_kind, p.source_task_id, p.source_principle_id, p.source_rule_id,
           p.lineage_artifact_ids, p.validation_status, p.content_json, p.created_at, p.updated_at,
           d.artifact_digest AS approved_artifact_digest,
           d.enforcement_json AS enforcement_json
    FROM activations a
    JOIN pi_artifacts p ON a.artifact_id = p.artifact_id
    LEFT JOIN activation_decisions d ON d.rowid = (${LATEST_APPROVED_DIGEST_DECISION_ROWID_SQL})
    WHERE a.activation_id = ? AND a.artifact_id = ? AND a.channel = 'code_tool_hook'
    LIMIT 1
  `).get(activationId, artifactId);
  if (!isRecord(row)) return { evaluable: false, reason: 'activation_artifact_missing' };
  const mode = policyModeOfAction(row.activation_action);
  if (mode === null) return { evaluable: false, reason: 'activation_action_not_evaluable' };
  const contentJson = row.content_json;
  if (typeof contentJson !== 'string') return { evaluable: false, reason: 'activation_artifact_invalid' };
  const approvedDigest = typeof row.approved_artifact_digest === 'string' ? row.approved_artifact_digest : null;
  const digest = verifyPiArtifactRowDigest(row, contentJson, approvedDigest);
  if (digest.outcome === 'unverifiable') return { evaluable: false, reason: 'activation_artifact_invalid' };
  if (digest.outcome === 'tampered') return { evaluable: false, reason: 'artifact_digest_mismatch' };
  let content: unknown;
  try {
    content = JSON.parse(contentJson);
  } catch {
    return { evaluable: false, reason: 'activation_artifact_invalid' };
  }
  if (!isPolicyArtifactContent(content)) {
    return { evaluable: false, reason: isRecord(content) && typeof content.implementationCode === 'string' && content.implementationCode.length > 0 ? 'legacy_rulecode_not_executable' : 'activation_artifact_invalid' };
  }
  if (digest.outcome !== 'verified') return { evaluable: false, reason: 'policy_digest_unbound' };
  const sourceRuleId = typeof row.source_rule_id === 'string' && row.source_rule_id.length > 0 ? row.source_rule_id : null;
  const parsed = parseActivePolicy({ activationId, artifactId, sourceRuleId, mode }, content, row.enforcement_json);
  return parsed.ok ? { evaluable: true } : { evaluable: false, reason: parsed.fault.reason };
}
