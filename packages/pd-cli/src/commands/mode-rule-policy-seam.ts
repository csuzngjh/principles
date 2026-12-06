/**
 * Seam between `pd mode` and the active rule policy (SPEC-PD-RULE-POLICY-001
 * v0.4, design.md §3).
 *
 * Phase 2 has no active RulePolicyV2, so both functions answer "none":
 *   - no rule attaches follow-up questions to any act;
 *   - no rule exists that accepts a waiver.
 *
 * Phase 3 replaces the bodies of exactly these two functions with reads of the
 * active (live and shadow) policies from the governance workspace. Their
 * signatures and `mode.ts` stay unchanged. A failure to read the active
 * policies must throw; `mode.ts` turns it into a `rule_policy_unavailable`
 * refusal instead of treating it as "no rules".
 */
import type { validateModeDeclarationV1 } from '@principles/core/runtime/internalization/rule-policy-modes';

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

/** Phase 2: no active RulePolicyV2 exists. Replaced in phase 3. */
export const PHASE2_NO_ACTIVE_POLICY: ModePolicySeam = {
  loadRequiredCustomCheckIds(): RequiredCustomCheckIds {
    return undefined;
  },
  loadWaiverPolicy(): WaiverPolicy | null {
    return null;
  },
};
