/**
 * Public subpath entry for `@principles/core/runtime/internalization/rule-policy-modes`.
 *
 * The minimum surface `pd mode declare | waive | show` consumes
 * (SPEC-PD-RULE-POLICY-001 v0.4, phase 2). Types are deliberately not exported:
 * the command derives them from these signatures. `extractScopeInScope`,
 * `summarizeActIds`, `COGNITIVE_ACTS` and the registry version stay core-internal
 * because the store already returns acts and scope on every record.
 */
export { normalizeDecisionRegistration, decisionRegistrationSchema } from './decision-registration.js';
export { STATE_PRESETS } from './cognitive-acts.js';
export {
  validateModeDeclarationV2,
  validateWaiverV1,
  isDeclarationFilePath,
  isWaiverReasonFilePath,
  MODE_DECLARATION_MAX_BYTES,
  MODE_DECLARATION_DIR_KEY,
  MODE_DECLARATION_EXEMPT_PREFIXES,
} from './mode-declaration.js';
export type {
  ModeDeclarationV2,
  DecisionBasisV1,
  PrincipleReference,
} from './mode-declaration.js';
export { SqliteDecisionLedgerStore } from '../../store/rule-policy/sqlite-decision-ledger-store.js';
export { SqliteFactRequestStore } from '../../store/rule-policy/sqlite-fact-request-store.js';
export type { FactRequestRecorder, FactRequestWrite } from '../../store/rule-policy/sqlite-fact-request-store.js';
export {
  SqliteModeDeclarationStore,
  ModeDeclarationStoreError,
  checkHostSessionId,
  inspectModeDeclarationSchemaReadiness,
} from '../../store/mode-declaration/sqlite-mode-declaration-store.js';
export type {
  ModeCrossCheck,
  ModeDeclarationSchemaReadiness,
  PrincipleCrossCheckResult,
  PrincipleCrossCheckStatus,
} from '../../store/mode-declaration/sqlite-mode-declaration-store.js';

// SPEC-PD-RULE-POLICY-001 task 27: refinement trigger metrics. The pure functions
// stay side-effect free; host runtime supplies ledger rows and strictness budgets.
export { computePolicyMetrics, shouldRefine } from './policy-metrics.js';
export { STRICTNESS_TRIGGER_BUDGETS } from '../artificer-policy-generation.js';
export type { PolicyMetrics, ShouldRefineResult } from './policy-metrics.js';

export {
  compareChallengerDecisions,
  describePolicyChallengerRuleDiff,
  evaluateChallengerTrial,
} from './policy-challenger.js';
export type {
  ChallengerRuleDiff,
  ChallengerTrialStatus,
  PolicyChallengerComparison,
} from './policy-challenger.js';

// SPEC-PD-RULE-PRECONDITION-EVIDENCE task 28: deterministic declaration evidence
// cross-check. Pure input/output; pd-cli owns the read-only trajectory adapter.
export { computeDeclarationCrossCheck } from './credibility.js';
export type { CredibilityToolCall, DeclarationCrossCheck } from './credibility.js';
