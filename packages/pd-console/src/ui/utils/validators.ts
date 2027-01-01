/**
 * Runtime validators for untrusted API response data.
 *
 * These validators follow the Runtime Contract Rules (ERR-001/005/009/013):
 * - All input is treated as `unknown` (Rule 1)
 * - No `as` type assertions to bypass validation (Rule 2)
 * - Required fields fail loud when missing (Rule 3)
 * - Uses `Object.hasOwn()` for untrusted object keys (Rule 5)
 * - Graceful degradation includes a reason (Rule 9)
 *
 * Barrel. The validators live in ./validators/*.ts, one module per business domain
 * (a pure structural split: every declaration moved verbatim). Everything is
 * re-exported below, so consumers keep importing from `../utils/validators.js`.
 * Add a validator to the domain module it belongs to and re-export it here.
 */

// primitives.ts — shared primitive guards, nullable readers, generic helpers, error/headers envelope
export { validateErrorResponse, validateHeaders } from './validators/primitives.js';
export type { ErrorResponse } from './validators/primitives.js';

// governance.ts — owner governance view, owner-decision inbox and library, governance experience snapshot
export {
  validateOwnerGovernanceView,
  isOwnerDecisionViewCore,
  validateOwnerDecisionViewCore,
  isOwnerDecisionInbox,
  validateOwnerDecisionInbox,
  isOwnerDecisionLibrary,
  validateOwnerDecisionLibrary,
  validateGovernanceExperienceSnapshot,
} from './validators/governance.js';
export type { OwnerDecisionInboxData, OwnerDecisionLibraryData } from './validators/governance.js';

// feedback.ts — feedback report, drafts, channel status and submit ladder
export {
  validateFeedbackReport,
  validateFeedbackDraftsList,
  validateFeedbackDraftEnvelope,
  validateDeleteEnvelope,
  validateFeedbackChannels,
  validateFeedbackSubmitResult,
} from './validators/feedback.js';
export type {
  FeedbackChannelId,
  FeedbackChannelStatus,
  FeedbackChannelsData,
  FeedbackSubmitResult,
  FeedbackReportData,
  FeedbackDraftSummaryData,
  FeedbackDraftEnvelopeData,
  DeleteEnvelopeData,
  FeedbackChannelStatusData,
  FeedbackSubmitResultData,
} from './validators/feedback.js';

// workspace-config.ts — workspace entries, readiness, runtime profiles, feature flags, provider presets and credentials
export {
  validateWorkspaceEntry,
  validateWorkspaceList,
  validateRemovedEnvelope,
  validateSyncResult,
  validateConfigSummary,
  validateConfigCatalog,
  validateAgentBindingUpdate,
  validateFeatureFlagUpdate,
  validateReadinessCheck,
  validateDefaultRuntimeUpdate,
  validateFallbackRuntimeProfilesUpdate,
  validateRuntimeProfileMutation,
  validateProviderCatalog,
  validateCredentialStatus,
  validateConnectionProbe,
  validateConfigReadiness,
} from './validators/workspace-config.js';
export type {
  WorkspaceEntryData,
  RemovedEnvelopeData,
  SyncResultData,
  ReadinessStatus,
  RedactedRuntimeProfileSummaryData,
  RedactedFeatureSummaryData,
  RedactedAgentSummaryData,
  ConfigSource,
  ConfigSummaryData,
  ConfigSummaryWorkspaceIdentity,
  ConfigCatalogData,
  AgentBindingUpdateData,
  FeatureFlagUpdateData,
  ReadinessCheckData,
  DefaultRuntimeUpdateData,
  FallbackRuntimeProfilesUpdateData,
  RuntimeProfileMutationData,
  ProviderModelPresetData,
  ProviderPresetData,
  ProviderCatalogData,
  CredentialSourceData,
  CredentialStatusData,
  ConnectionProbeKindData,
  ConnectionProbeData,
  ConfigReadinessData,
} from './validators/workspace-config.js';

// governance-queue.ts — governance queue with stagnation and degraded signals, failed-task detail, recovery result
export {
  validateFailedTaskDetail,
  validateRecoveryResult,
  validateGovernanceQueue,
} from './validators/governance-queue.js';
export type {
  StagnationSignalData,
  DegradedSignalData,
  GovernanceQueueData,
  FailedTaskDetailRun,
  FailedStageProjection,
  FailedHumanReviewProjection,
  FailedIdentityPreflightProjection,
  FailedTaskDiagnostics,
  FailedOutputFailureProjection,
  FailedTaskDetailData,
  RecoveryResultData,
} from './validators/governance-queue.js';

// prompt-injection.ts — prompt-injection budget status and its wire-contract guards
export { validatePromptInjectionBudgetStatus } from './validators/prompt-injection.js';
export type { PromptInjectionBudgetStatus } from './validators/prompt-injection.js';

// activation.ts — activations, enforcement status, RuleCode owner review and mutation, lifecycle metrics
export {
  validateActivations,
  validateActivationRecord,
  validateRuleCodeOwnerReview,
  validateRuleCodeMutation,
  validateDisableActivation,
  validateLifecycleMetrics,
} from './validators/activation.js';
export type {
  ActivationRecordData,
  EnforcementStatusData,
  ActivationsData,
  DisableActivationData,
  RuleCodePromotionCriterionData,
  RuleCodeOwnerReviewData,
  RuleCodeMutationData,
  LifecycleAdherenceData,
  LifecycleRuleMetricData,
  LifecycleMetricsData,
} from './validators/activation.js';

// update.ts — update status and history, apply/recovery/transaction results, rule compatibility scan
export {
  validateUpdateStatus,
  UPDATE_HISTORY_KINDS,
  validateUpdateHistoryEntry,
  validateUpdateHistory,
  validateUpdateHistoryPruneResult,
  isProcessId,
  validateApplyUpdateResult,
  validateUpdateRecovery,
  validateUpdateTransaction,
} from './validators/update.js';
export type {
  UpdateStatusData,
  UpdateHistoryEntryData,
  UpdateHistoryKind,
  UpdateHistoryData,
  UpdateHistoryPruneResultData,
  ApplyUpdateResultData,
  UpdateRecoveryItem,
  UpdateRecoverySuperseded,
  UpdateRecoveryData,
  UpdateTransactionProgress,
  UpdateHandoverOwner,
  UpdateTransactionData,
  UpdatePostInstallGuidanceData,
  UpdatePostInstallHostGuidanceData,
} from './validators/update.js';

// approvals.ts — principle approval records, approve blocks, strategic conflicts, approval groups
export {
  validateApprovalListResult,
  validateApprovalRecordDirect,
  validateStrategicConflict,
  validateApprovalsGrouped,
} from './validators/approvals.js';
export type {
  ApprovalRecordData,
  ApprovalListResultData,
  ApprovalApproveBlockData,
  StrategicConflictData,
  ApprovalGroupRecordData,
  ApprovalGroupData,
  ApprovalsGroupedData,
} from './validators/approvals.js';

// principles.ts — principles list, core principles, output language, principle trajectory
export {
  validateCorePrinciples,
  validatePrinciplesList,
  validateOutputLanguage,
  validateTrajectoryData,
} from './validators/principles.js';
export type {
  PrincipleListItemData,
  PrinciplesListData,
  CorePrincipleLayerData,
  CorePrincipleData,
  CorePrinciplesData,
  OutputLanguageData,
  TrajectoryStageData,
  TrajectoryData,
} from './validators/principles.js';

// evidence-chain.ts — evidence chain records and data
export {
  validateAssistantTurn,
  EVIDENCE_CHAIN_HOST_KINDS,
  validateEvidenceChain,
} from './validators/evidence-chain.js';
export type {
  EvidenceChainStateData,
  EvidenceChainRecordData,
  CorrectionEvidenceData,
  AssistantTurnData,
  EvidenceChainHostKindData,
  EvidenceChainProvenanceData,
  EvidenceChainData,
} from './validators/evidence-chain.js';

// intent-decisions.ts — intent tension, intent decision records, follow-up action responses
export {
  validateIntentTension,
  validateIntentDecisionRecord,
  validateIntentDecisionList,
  validateIntentDecisionResult,
  validateIntentDecisionSummary,
  validateFollowUpResponse,
} from './validators/intent-decisions.js';
export type {
  IntentTensionData,
  IntentDecisionRecordData,
  IntentDecisionResultData,
  IntentDecisionSummaryData,
  FollowUpResponseType,
  LinkCandidateFollowUpData,
  GuideRulehostFollowUpData,
  GeneratePatchProposalFollowUpData,
  FollowUpResponseData,
} from './validators/intent-decisions.js';

// adaptive-activation.ts — adaptive activation settings view
export { validateAdaptiveActivationView } from './validators/adaptive-activation.js';
export type {
  AdaptiveCandidateEmptyStateData,
  AdaptiveEvidenceStatusData,
  AdaptiveEvidenceReasonData,
  AdaptiveEvidenceData,
  AdaptiveInjectionRecordData,
  AdaptiveActivationHostData,
  AdaptiveActivationViewData,
} from './validators/adaptive-activation.js';

// intent-doc.ts — intent page document: warnings, sections, summary, raw content, init/save results, versions
export {
  validateIntentWarning,
  validateIntentSections,
  validateIntentSummary,
  validateIntentRawContent,
  validateIntentInitResult,
  validateIntentSaveResult,
  validateIntentVersions,
  validateSlowLayerCooldown,
  validateRulehostEscalationCandidate,
  validateIntentDraft,
  validateIntentProposals,
  validateIntentProposalAction,
  validateIntentEscalateRulehost,
} from './validators/intent-doc.js';
export type {
  IntentDocWarningData,
  IntentSectionsData,
  IntentSectionStateData,
  IntentSummaryData,
  IntentRawContentData,
  IntentInitResultData,
  IntentSaveResultData,
  IntentVersionEntry,
  IntentVersionData,
  SlowLayerCooldownData,
  RulehostEscalationCandidateData,
  IntentDraftData,
  IntentProposalItemData,
  IntentProposalsData,
  IntentProposalActionData,
  IntentEscalateRulehostData,
} from './validators/intent-doc.js';

// owner-identity.ts — owner identity view, register and unregister payloads
export {
  validateOwnerIdentityView,
  validateOwnerIdentityRegister,
  validateOwnerIdentityUnregister,
} from './validators/owner-identity.js';
export type {
  OwnerIdentityResolvedData,
  OwnerIdentityRecordData,
  OwnerGovernanceReadinessData,
  OwnerIdentityViewData,
  OwnerIdentityRegisterData,
  OwnerIdentityUnregisterData,
} from './validators/owner-identity.js';

// owner-decisions.ts — unified Owner Decision inbox and resolution result
export {
  validateOwnerDecisionItem,
  validateOwnerDecisionsData,
  validateOwnerResolutionResult,
} from './validators/owner-decisions.js';
export type {
  OwnerDecisionItemData,
  OwnerDecisionReviewData,
  OwnerFormationDiagnosisData,
  OwnerFormationEvidenceData,
  OwnerDecisionReadIssueData,
  OwnerDecisionsData,
  OwnerResolutionResultData,
} from './validators/owner-decisions.js';

// ingestion.ts — unified three-host ingestion health
export { validateIngestionHealth } from './validators/ingestion.js';
export type {
  IngestionFlagViewData,
  IngestionConsentViewData,
  IngestionCheckpointSessionData,
  IngestionCheckpointSummaryData,
  IngestionLiveOnlyData,
  IngestionMonitoredHostData,
  IngestionNotWiredHostData,
  IngestionHealthSectionData,
  IngestionHealthResultData,
} from './validators/ingestion.js';
