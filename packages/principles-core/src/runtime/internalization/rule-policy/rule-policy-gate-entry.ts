/**
 * Public subpath entry for `@principles/core/runtime/internalization/rule-policy-gate`.
 *
 * The minimum surface the RuleHost gate and `pd mode` consume to run a RulePolicyV2
 * in-process (SPEC-PD-RULE-POLICY-001 Requirement 10.13, 10.14, 13; design.md §13):
 * validate the artifact and the Owner's enforcement decision, judge one tool call,
 * and turn the judgement into the host contract with the real message renderer.
 * Everything else (`FACT_CATALOG`, the expression checker, the minimal renderer,
 * message builders) stays core-internal.
 */
export { evaluatePolicy, toRuleHostResult } from './policy-evaluator.js';
export type { PolicyEvaluation, PolicyEvaluationRequest } from './policy-evaluator.js';
export { createPolicyMessageRenderer } from './policy-messages.js';
export {
  validateRulePolicyV2,
  validatePolicyEnforcement,
  referencedFactIds,
  effectiveExemptPrefixes,
} from './rule-policy.js';
export type { RulePolicyV2, PolicyEnforcement } from './rule-policy.js';
export { RULE_HOST_ADVISORY_MAX } from '../rule-host-contracts.js';
export { FACT_CATALOG_VERSION } from './fact-catalog.js';
export { COGNITIVE_ACT_REGISTRY_VERSION } from './cognitive-acts.js';
export type { PdLocale } from './cognitive-acts.js';
