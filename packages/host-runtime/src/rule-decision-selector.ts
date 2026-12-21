/**
 * THE single definition of "which Owner decision binds this activation's
 * artifact digest and enforcement". The production gate and
 * `evaluateRuleActivation` (used by `pd activation list`) join it per request,
 * and `loadActivePolicies` (used by `pd mode`) joins it for the read-only view,
 * so no reader can drift from what the gate actually does.
 *
 * Leaf module: it imports nothing, so both `rule-policy-active.ts` and
 * `rule-activation-evaluability.ts` (which imports the former) can share it
 * without a cycle.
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
