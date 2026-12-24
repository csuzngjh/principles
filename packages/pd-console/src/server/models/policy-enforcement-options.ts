/**
 * Owner enforcement options and refusals for the Console
 * (SPEC-PD-RULE-POLICY-IMPACT-001 R1, D02).
 *
 * What the Owner may choose for one rule is derived here, on the server, from
 * the artifact's evaluation point and the delivery channels the workspace has
 * proven. The page renders the result and judges nothing itself, so a level
 * the server would refuse can never be offered, and a refused one is shown
 * with the reason and the levels offered instead.
 *
 * The check has two halves by design. This module owns the workspace-aware
 * half; core's durable store repeats the evaluation-point half inside its own
 * write transaction, where it can see the artifact but not the workspace.
 */
import {
  checkPolicyEnforcementCompatibility,
  policyEnforcementConstraintOf,
  validatePolicyEnforcement,
  type PolicyEnforcement,
  type PolicyEnforcementConstraint,
  type PolicyEnforcementHost,
} from '@principles/core/runtime/internalization/rule-policy-gate';

const ALL_STARTS: readonly PolicyEnforcement['start'][] = ['observe', 'remind', 'block', 'pushback'];

export interface PolicyEnforcementOptions {
  readonly evaluationPoint: PolicyEnforcementConstraint['evaluationPoint'];
  /** Levels the server accepts for this rule, in a fixed order. */
  readonly allowedStarts: readonly PolicyEnforcement['start'][];
  /** Levels that are not offered, each with why. */
  readonly unavailable: readonly { readonly start: PolicyEnforcement['start']; readonly reason: string; readonly message: string }[];
}

/** Every level, sorted into offered and refused by the same judgement that will refuse the decision. */
export function policyEnforcementOptionsOf(constraint: PolicyEnforcementConstraint | undefined): PolicyEnforcementOptions | undefined {
  if (constraint === undefined) return undefined;
  const allowedStarts: PolicyEnforcement['start'][] = [];
  const unavailable: { start: PolicyEnforcement['start']; reason: string; message: string }[] = [];
  for (const start of ALL_STARTS) {
    const result = checkPolicyEnforcementCompatibility(start, constraint.appliesTo, constraint.host);
    if (result.ok) allowedStarts.push(start);
    else unavailable.push({ start, reason: result.reason, message: result.message });
  }
  return { evaluationPoint: constraint.evaluationPoint, allowedStarts, unavailable };
}

export type PolicyEnforcementRefusalCode = 'policy_enforcement_incompatible' | 'policy_enforcement_change_requires_reapproval';

/**
 * The shape of core's `PolicyEnforcementRefusedError` and of the refusals this
 * module raises. It is read structurally: core keeps its class internal, and a
 * route must recognise either without importing the other package's identity.
 */
export interface PolicyEnforcementRefusal {
  readonly code: PolicyEnforcementRefusalCode;
  readonly detail: {
    readonly reason: string;
    readonly allowedStarts: readonly PolicyEnforcement['start'][];
    readonly message: string;
  };
}

class PolicyEnforcementRefusalError extends Error implements PolicyEnforcementRefusal {
  constructor(readonly code: PolicyEnforcementRefusalCode, readonly detail: PolicyEnforcementRefusal['detail']) {
    super(`${code}: ${detail.message}`);
    this.name = 'PolicyEnforcementRefusalError';
  }
}

function isStart(value: unknown): value is PolicyEnforcement['start'] {
  return ALL_STARTS.some((start) => start === value);
}

/** The refusal carried by an error, or null when the error is something else. */
export function policyEnforcementRefusalOf(error: unknown): PolicyEnforcementRefusal | null {
  if (typeof error !== 'object' || error === null) return null;
  const code: unknown = Reflect.get(error, 'code');
  if (code !== 'policy_enforcement_incompatible' && code !== 'policy_enforcement_change_requires_reapproval') return null;
  const detail: unknown = Reflect.get(error, 'detail');
  if (typeof detail !== 'object' || detail === null) return null;
  const reason: unknown = Reflect.get(detail, 'reason');
  const message: unknown = Reflect.get(detail, 'message');
  const allowedStarts: unknown = Reflect.get(detail, 'allowedStarts');
  if (typeof reason !== 'string' || typeof message !== 'string') return null;
  if (!Array.isArray(allowedStarts) || !allowedStarts.every(isStart)) return null;
  return { code, detail: { reason, message, allowedStarts } };
}

export type PolicyEnforcementOperation = 'approve' | 'continue_observing' | 'recover';

const nothingRecorded = 'No decision was recorded.';

/**
 * The fixed next step for a refused level. It names the one path that can actually
 * succeed for this operation: an approval or a restarted observation may pick another
 * offered level; continuing an observation may not, so an approved level that cannot
 * act there leaves revising or re-approving the rule.
 */
export function policyEnforcementNextAction(operation: PolicyEnforcementOperation, refusal: PolicyEnforcementRefusal): string {
  const offered = refusal.detail.allowedStarts.join(', ');
  if (offered.length === 0) return `This rule cannot run at either evaluation point; revise it instead. ${nothingRecorded}`;
  if (refusal.code === 'policy_enforcement_change_requires_reapproval') {
    return `Continuing the observation keeps the approved level (${offered}); send that level or leave the level out. ${nothingRecorded}`;
  }
  if (operation === 'continue_observing') {
    return `The approved level cannot act on this rule. Revise or re-approve it with one of: ${offered}. ${nothingRecorded}`;
  }
  return operation === 'recover'
    ? `Restart the observation with one of the offered levels (${offered}). ${nothingRecorded}`
    : `Choose one of the offered levels (${offered}). ${nothingRecorded}`;
}

/**
 * Refuse an Owner level that cannot act where the artifact is judged, on the
 * channels this workspace has proven (the artifact's own snapshot stands in
 * while no host has declared itself). A malformed value keeps the historical
 * message the route already maps to a validation error.
 */
export function assertOwnerEnforcementActs(
  input: { readonly enforcement?: unknown; readonly operationLabel: string },
  artifactContentJson: string,
  workspaceHost: PolicyEnforcementHost | null,
): void {
  if (input.enforcement === undefined) return;
  const validated = validatePolicyEnforcement(input.enforcement);
  if (!validated.ok) throw new Error(`${input.operationLabel} requires a valid policy enforcement`);
  let content: unknown;
  try {
    content = JSON.parse(artifactContentJson);
  } catch {
    return; // the readiness review reports an unreadable artifact; nothing here could act
  }
  const constraint = policyEnforcementConstraintOf(content);
  if (constraint === null) return;
  const compatibility = checkPolicyEnforcementCompatibility(validated.enforcement.start, constraint.appliesTo, workspaceHost ?? constraint.host);
  if (compatibility.ok) return;
  throw new PolicyEnforcementRefusalError('policy_enforcement_incompatible', {
    reason: compatibility.reason,
    allowedStarts: compatibility.allowedStarts,
    message: compatibility.message,
  });
}
