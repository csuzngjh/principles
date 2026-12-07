/**
 * Public subpath entry for `@principles/core/runtime/internalization/rule-policy-gate`.
 *
 * The minimum surface consumers use to run a RulePolicyV2 in-process
 * (SPEC-PD-RULE-POLICY-001 Requirement 10.13, 10.14, 13, 14; design.md §13, §15):
 * validate the artifact and the Owner's enforcement decision, judge one tool call,
 * turn the judgement into the host contract with the real message renderer, and run
 * the offline artifact tests/replay used before approval. Everything else
 * (`FACT_CATALOG`, the expression checker, the minimal renderer, message builders)
 * stays core-internal.
 */
export { evaluatePolicy, toRuleHostResult } from './policy-evaluator.js';
export type { PolicyEnv, PolicyEvaluation, PolicyEvaluationRequest } from './policy-evaluator.js';
export { createPolicyMessageRenderer, renderSituationGuidance } from './policy-messages.js';
export type { SituationGuidanceArgs } from './policy-messages.js';
export {
  validateRulePolicyV2,
  validatePolicyEnforcement,
  referencedFactIds,
  effectiveExemptPrefixes,
} from './rule-policy.js';
export type { RulePolicyV2, PolicyEnforcement } from './rule-policy.js';
export { RULE_HOST_ADVISORY_MAX } from '../rule-host-contracts.js';
export { simulatePolicyReplay, reconstructSourcePolicyTestCase } from './policy-replay.js';
export type { ReplayReport, ReplayTimelineCall, SessionTimeline } from './policy-replay.js';
export { FACT_CATALOG, FACT_CATALOG_VERSION } from './fact-catalog.js';
export { COGNITIVE_ACT_REGISTRY_VERSION } from './cognitive-acts.js';
export type { PdLocale } from './cognitive-acts.js';
export { runPolicyTests, buildPolicyCaseMatrix, runPolicyCaseMatrix } from './policy-testing.js';
export type { PolicyTestReport, PolicyTestCaseResult, MatrixCase, MatrixCaseResult, HostPolicyDefaults } from './policy-testing.js';
export { buildPolicyLabelCase, policyLabelCaseExpectation } from './policy-testing.js';
export type { PolicyLabelCaseSpec, PolicyLabelCaseExpectation } from './policy-testing.js';
export { computePolicyMetrics, shouldRefine, STRICTNESS_TRIGGER_BUDGETS, POLICY_METRICS_DEFAULT_WINDOW_DAYS } from './policy-metrics.js';
export type { PolicyMetrics, PolicyMetricsInput, ShouldRefineInput, ShouldRefineResult, RefineReason, StrictnessLevel } from './policy-metrics.js';
export { renderRulePolicyCard, rulePolicyCardHostFromArtifact } from './rule-policy-card.js';
export type { RulePolicyCard, RulePolicyCardHost } from './rule-policy-card.js';
export { validateRulePolicyArtifactContent, isRulePolicyArtifactContent } from './policy-artifact.js';
export type { RulePolicyArtifactContent, PolicyArtifactGenerationReport } from './policy-artifact.js';

export type {
  PolicyGenerationEvidence,
  PolicyGenerationEvidenceProvider,
  PolicyGenerationSourceEvidence,
} from '../artificer-policy-generation.js';
