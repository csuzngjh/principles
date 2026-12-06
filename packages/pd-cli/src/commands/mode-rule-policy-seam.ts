/**
 * Seam between `pd mode` and the active rule policies (SPEC-PD-RULE-POLICY-001
 * v0.4, design.md §3).
 *
 * Both functions read the live set of RulePolicyV2 rules (live, shadow and
 * challenger) of the governance workspace through host-runtime's
 * `loadActivePolicies`, the same reading the RuleHost gate applies, so the
 * follow-up questions `pd mode declare` asks and the waivers `pd mode waive`
 * accepts are exactly those of the rules that are being enforced:
 *   - an act's follow-up questions are the union of the `customChecks` of every
 *     active policy attached to that act;
 *   - a waiver is accepted for an active rule whose Owner-decided
 *     `waiverQuota` is at least 1.
 *
 * A failure to read the active policies throws; `mode.ts` turns it into a
 * `rule_policy_unavailable` refusal instead of treating it as "no rules".
 * Policies the gate would not enforce (tampered digest, no Owner enforcement,
 * unsupported catalog version) are not returned by the loader, so they impose
 * no questions and accept no waivers; the gate reports each of them as an
 * evaluation fault on every call.
 */
import { SqliteConnection } from '@principles/core/runtime';
import type { validateModeDeclarationV1 } from '@principles/core/runtime/internalization/rule-policy-modes';
import { loadActivePolicies, type ActivePolicy } from '@principles/host-runtime/rule-policy-active';

/** Follow-up question ids per act that the active rules require; undefined means none. */
export type RequiredCustomCheckIds = Parameters<typeof validateModeDeclarationV1>[1]['requiredCustomCheckIds'];

export interface WaiverPolicy {
  /** What the rule asks for, in the words shown to the host in the waiver result (P-10). */
  obligationLabel: { 'zh-CN': string; en: string };
  /** Waivers allowed per session for this rule; at least 1. */
  quota: number;
}

export interface ModePolicySeam {
  loadRequiredCustomCheckIds(scope: { governanceWorkspace: string; projectWorkspace: string }): RequiredCustomCheckIds;
  /** The policy of an active RulePolicyV2 that allows waivers, or null when the rule is unknown or allows none. */
  loadWaiverPolicy(scope: { governanceWorkspace: string; ruleId: string }): WaiverPolicy | null;
}

type ActId = keyof NonNullable<RequiredCustomCheckIds>;

function readActivePolicies(governanceWorkspace: string): readonly ActivePolicy[] {
  const connection = new SqliteConnection({ workspaceDir: governanceWorkspace, readonly: true, bootstrapIfMissing: false });
  try {
    return loadActivePolicies(connection).active;
  } finally {
    connection.close();
  }
}

/** Only live policies may impose mandatory declaration checks or accept waivers; shadow/challenger never affect live CLI behavior. */
function livePolicies(policies: readonly ActivePolicy[]): ActivePolicy[] {
  return policies.filter((policy) => policy.mode === 'live');
}

export const ACTIVE_POLICY_SEAM: ModePolicySeam = {
  loadRequiredCustomCheckIds({ governanceWorkspace }): RequiredCustomCheckIds {
    const required: Record<ActId, string[]> = {
      clarify: [], investigate: [], weigh: [], anticipate: [], diagnose: [], scope: [], verify: [], escalate: [],
    };
    let any = false;
    for (const { policy } of livePolicies(readActivePolicies(governanceWorkspace))) {
      for (const check of policy.obligation.customChecks) {
        const { [check.act]: ids } = required;
        if (!ids.includes(check.id)) ids.push(check.id);
        any = true;
      }
    }
    return any ? required : undefined;
  },
  loadWaiverPolicy({ governanceWorkspace, ruleId }): WaiverPolicy | null {
    const match = livePolicies(readActivePolicies(governanceWorkspace)).find((active) => active.ruleId === ruleId);
    if (match === undefined || match.enforcement.waiverQuota < 1) return null;
    const { label } = match.policy.obligation;
    return { obligationLabel: { 'zh-CN': label, en: label }, quota: match.enforcement.waiverQuota };
  },
};
