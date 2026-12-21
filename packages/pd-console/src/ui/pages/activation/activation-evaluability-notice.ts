import type { ActivationEvaluabilityData } from '../../utils/validators/activation.js';

/**
 * What the activation card says about an ACTIVE rule's running state.
 *
 * `none` covers both "not applicable" (field absent) and "running". `unknown`
 * is its own state on purpose: a state we cannot read must never look like
 * "running" (Requirement 3.3).
 */
export type EvaluabilityNotice =
  | { kind: 'none' }
  | { kind: 'unknown' }
  | { kind: 'not_running'; reasonKey: string; nextActionKey: string; rawCode?: string };

const NS = 'pages.activation.evaluability';
const GENERIC_NEXT = `${NS}.next.generic`;

/**
 * Every reason code `evaluateRuleActivation` (host-runtime) can return, mapped
 * to an Owner-readable reason and next step. A code missing here falls to the
 * generic branch, which shows the raw code.
 */
const REASONS: Readonly<Record<string, { reasonKey: string; nextActionKey: string }>> = {
  enforcement_missing: { reasonKey: `${NS}.reason.enforcementMissing`, nextActionKey: `${NS}.next.enforcementMissing` },
  enforcement_invalid: { reasonKey: `${NS}.reason.enforcementInvalid`, nextActionKey: `${NS}.next.enforcementInvalid` },
  policy_digest_unbound: { reasonKey: `${NS}.reason.policyDigestUnbound`, nextActionKey: `${NS}.next.policyDigestUnbound` },
  artifact_digest_mismatch: { reasonKey: `${NS}.reason.artifactDigestMismatch`, nextActionKey: `${NS}.next.artifactDigestMismatch` },
  activation_artifact_missing: { reasonKey: `${NS}.reason.artifactUnreadable`, nextActionKey: `${NS}.next.artifactUnreadable` },
  activation_artifact_invalid: { reasonKey: `${NS}.reason.artifactUnreadable`, nextActionKey: `${NS}.next.artifactUnreadable` },
  policy_artifact_invalid: { reasonKey: `${NS}.reason.artifactUnreadable`, nextActionKey: `${NS}.next.artifactUnreadable` },
  catalog_version_unsupported: { reasonKey: `${NS}.reason.catalogVersionUnsupported`, nextActionKey: `${NS}.next.catalogVersionUnsupported` },
  activation_action_not_evaluable: { reasonKey: `${NS}.reason.actionNotEvaluable`, nextActionKey: GENERIC_NEXT },
};

export const EVALUABILITY_REASON_CODES: readonly string[] = Object.keys(REASONS);

/** "Continue observing" exists only on shadow cards, so a live activation must not be sent there. */
const LIVE_ACTION = 'code_tool_hook_live_activate';
export function projectEvaluabilityNotice(evaluability: ActivationEvaluabilityData | undefined, action?: string): EvaluabilityNotice {
  if (evaluability === undefined || evaluability.evaluable === true) return { kind: 'none' };
  if (evaluability.evaluable === 'unknown') return { kind: 'unknown' };
  const mapped = Object.hasOwn(REASONS, evaluability.reasonCode) ? REASONS[evaluability.reasonCode] : undefined;
  if (mapped !== undefined) {
    const liveWithoutRestart = action === LIVE_ACTION && evaluability.reasonCode === 'enforcement_missing';
    return { kind: 'not_running', ...mapped, ...(liveWithoutRestart ? { nextActionKey: GENERIC_NEXT } : {}) };
  }
  return { kind: 'not_running', reasonKey: `${NS}.reason.unmapped`, nextActionKey: GENERIC_NEXT, rawCode: evaluability.reasonCode };
}
