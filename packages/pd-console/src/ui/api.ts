import { validateRecoveryPlan, type RecoveryPlanData } from './utils/validators/governance-queue.js';
import type { TargetAddress } from "./utils/console-target.js";
import { validateApprovalReview, type ApprovalReviewGuard, type ApprovalReviewData } from './utils/approval-review.js';
import type { ApiResponse } from "../types.js";
import type { OwnerDecisionsData, OwnerResolutionResultData, OwnerDecisionInboxData, OwnerDecisionLibraryData } from "./utils/validators.js";
import type { DesignGateAction, DesignGateDecision, DesignGateDeclaration, DesignGateScope } from "@principles/core/runtime/internalization/design-gate-facts";
import type { RuleBindingReviewView, RuleBindingQueueView } from '../shared/rule-candidate-binding-contract.js';
import type { RuleCandidateBindingRequest } from '@principles/core/runtime';
import { validateApprovedRuleRevisionPreview, validateApprovedRuleRevisionResult } from '../shared/approved-rule-revision-contract.js';
import type { ApprovedRuleRevisionPreview, ApprovedRuleRevisionRequest, ApprovedRuleRevisionResult } from '../shared/approved-rule-revision-contract.js';
import { validateBindingReview, validateBindingQueue, validateBindingMutation, validateBindingRevise } from './utils/rule-binding-validators.js';
import {
  validateFeedbackReport,
  validateFeedbackDraftsList,
  validateFeedbackDraftEnvelope,
  validateFeedbackChannels,
  validateFeedbackSubmitResult,
  validateDeleteEnvelope,
  validateWorkspaceEntry,
  validateWorkspaceList,
  validateRemovedEnvelope,
  validateSyncResult,
  validateIngestionHealth,
  validateConfigSummary,
  validateConfigCatalog,
  validateAgentBindingUpdate,
  validateDefaultRuntimeUpdate,
  validateFallbackRuntimeProfilesUpdate,
  validateRuntimeProfileMutation,
  validateReadinessCheck,
  validateFeatureFlagUpdate,
  validateOutputLanguage,
  validateAdaptiveActivationView,
  validateGovernanceQueue,
  validateRecoveryResult,
  validateFailedTaskDetail,
  validateOwnerDecisionsData,
  validateOwnerResolutionResult,
  validateActivations,
  validateDisableActivation,
  validateLifecycleMetrics,
  validateUpdateStatus,
  validateUpdateHistory,
  validateUpdateHistoryPruneResult,
  validateApplyUpdateResult,
  validateUpdateRecovery,
  validateUpdateTransaction,
  validateApprovalRecordDirect,
  validatePrinciplesList,
  validateCorePrinciples,
  validateApprovalsGrouped,
  validateEvidenceChain,
  validateAssistantTurn,
  validateTrajectoryData,
  validateIntentSummary,
  validateIntentDecisionList,
  validateIntentDecisionResult,
  validateIntentDecisionSummary,
  validateFollowUpResponse,
  validateIntentInitResult,
  validateIntentSaveResult,
  validateIntentRawContent,
  validateIntentVersions,
  validateIntentDraft,
  validateIntentProposals,
  validateIntentProposalAction,
  validateIntentEscalateRulehost,
  validateOwnerGovernanceView,
  validateOwnerDecisionViewCore,
  validateOwnerDecisionInbox,
  validateOwnerDecisionLibrary,
  validateGovernanceExperienceSnapshot,
  validateRuleCodeOwnerReview,
  validateRuleCodeMutation,
  validateOwnerIdentityView,
  validateOwnerIdentityRegister,
  validateOwnerIdentityUnregister,
  validateProviderCatalog,
  validateCredentialStatus,
  validateConnectionProbe,
} from "./utils/validators.js";
import {
  validateAlwaysOnPinsView,
  validateAlwaysOnPinMutation,
  type AlwaysOnPinsViewData,
  type AlwaysOnPinMutationData,
} from "./utils/validators/workspace-config.js";
import type { GovernanceExperienceSnapshot, OwnerGovernanceView, OwnerDecisionViewCore } from '@principles/core/runtime';
import type {
  OwnerIdentityViewData,
  OwnerIdentityRegisterData,
  OwnerIdentityUnregisterData,
  ProviderCatalogData,
  CredentialStatusData,
  ConnectionProbeData,
} from "./utils/validators.js";
import type {
  FeedbackReportData,
  FeedbackDraftSummaryData,
  FeedbackDraftEnvelopeData,
  FeedbackChannelsData,
  FeedbackSubmitResultData,
  DeleteEnvelopeData,
  WorkspaceEntryData,
  RemovedEnvelopeData,
  SyncResultData,
  IngestionHealthResultData,
  ConfigSummaryData,
  ConfigCatalogData,
  AgentBindingUpdateData,
  DefaultRuntimeUpdateData,
  FallbackRuntimeProfilesUpdateData,
  RuntimeProfileMutationData,
  ReadinessCheckData,
  FeatureFlagUpdateData,
  OutputLanguageData,
  GovernanceQueueData,
  RecoveryResultData,
  FailedTaskDetailData,
  ActivationsData,
  DisableActivationData,
  LifecycleMetricsData,
  UpdateStatusData,
  UpdateHistoryData,
  UpdateHistoryPruneResultData,
  ApplyUpdateResultData,
  UpdateRecoveryData,
  UpdateTransactionData,
  ApprovalRecordData,
  PrinciplesListData,
  CorePrinciplesData,
  ApprovalsGroupedData,
  EvidenceChainData,
  AssistantTurnData,
  TrajectoryData,
  IntentSummaryData,
  IntentDecisionRecordData,
  IntentDecisionResultData,
  IntentDecisionSummaryData,
  FollowUpResponseData,
  IntentInitResultData,
  IntentSaveResultData,
  IntentRawContentData,
  IntentVersionData,
  IntentDraftData,
  IntentProposalsData,
  IntentProposalActionData,
  IntentEscalateRulehostData,
  RuleCodeOwnerReviewData,
  RuleCodeMutationData,
  AdaptiveActivationViewData,
  AdaptiveActivationHostData,
} from "./utils/validators.js";
import { isPlainRecord, request } from './api-client.js';

// ── Workspaces ────────────────────────────────────────────────────────────────

export function fetchRuleBindingQueue(): Promise<ApiResponse<RuleBindingQueueView>> {
  return request('/api/governance/rule-candidate-bindings', undefined, validateBindingQueue);
}

export interface CandidateReuseMatchData {
  readonly principleId: string;
  readonly text: string;
  readonly status: string;
  readonly score: number;
  readonly reasons: readonly string[];
}

export interface CandidateReuseQueueItemData {
  readonly candidateId: string;
  readonly title: string;
  readonly description: string;
  readonly createdAt: string;
  readonly deferredAt: string | null;
  readonly recommendedAction: 'reuse' | 'create';
  readonly recommendationRationale: string;
  readonly matches: readonly CandidateReuseMatchData[];
  readonly impacts: {
    readonly reuse: string;
    readonly create: string;
    readonly defer: string;
  };
}

export interface CandidateReuseQueueUnavailableEntry {
  readonly source: string;
  readonly reason: string;
}

export interface CandidateReuseQueueResponseData {
  readonly checkedAt: string;
  readonly items: readonly CandidateReuseQueueItemData[];
  readonly total: number;
  readonly offset: number;
  readonly limit: number;
  readonly hasMore: boolean;
  readonly unavailable: readonly CandidateReuseQueueUnavailableEntry[];
}

function parseCandidateReuseMatch(raw: unknown): CandidateReuseMatchData {
  if (
    !isPlainRecord(raw)
    || typeof raw.principleId !== 'string'
    || typeof raw.text !== 'string'
    || typeof raw.score !== 'number'
    || typeof raw.category !== 'string'
  ) {
    throw new Error('Invalid candidate reuse match');
  }
  return {
    principleId: raw.principleId,
    text: raw.text,
    score: raw.score,
    category: raw.category,
  };
}

function parseCandidateReuseQueueItem(raw: unknown): CandidateReuseQueueItemData {
  if (
    !isPlainRecord(raw)
    || typeof raw.candidateId !== 'string'
    || typeof raw.title !== 'string'
    || typeof raw.description !== 'string'
    || (raw.deferredAt !== null && typeof raw.deferredAt !== 'string')
    || (raw.recommendedAction !== 'reuse' && raw.recommendedAction !== 'create')
    || typeof raw.recommendationRationale !== 'string'
    || !Array.isArray(raw.matches)
    || !isPlainRecord(raw.impacts)
    || typeof raw.impacts.reuse !== 'string'
    || typeof raw.impacts.create !== 'string'
    || typeof raw.impacts.defer !== 'string'
  ) {
    throw new Error('Invalid candidate reuse queue item');
  }
  return {
    candidateId: raw.candidateId,
    title: raw.title,
    description: raw.description,
    deferredAt: raw.deferredAt,
    recommendedAction: raw.recommendedAction,
    recommendationRationale: raw.recommendationRationale,
    matches: raw.matches.map(parseCandidateReuseMatch),
    impacts: {
      reuse: raw.impacts.reuse,
      create: raw.impacts.create,
      defer: raw.impacts.defer,
    },
  };
}

function parseCandidateReuseMatch(raw: unknown): CandidateReuseMatchData {
  if (
    !isPlainRecord(raw)
    || typeof raw.principleId !== 'string'
    || typeof raw.text !== 'string'
    || typeof raw.status !== 'string'
    || typeof raw.score !== 'number'
    || !Array.isArray(raw.reasons)
  ) {
    throw new Error('Invalid candidate reuse match');
  }
  const reasons = raw.reasons.filter((entry): entry is string => typeof entry === 'string');
  return { principleId: raw.principleId, text: raw.text, status: raw.status, score: raw.score, reasons };
}

function parseCandidateReuseQueueItem(raw: unknown): CandidateReuseQueueItemData {
  if (
    !isPlainRecord(raw)
    || typeof raw.candidateId !== 'string'
    || typeof raw.title !== 'string'
    || typeof raw.description !== 'string'
    || typeof raw.createdAt !== 'string'
    || (raw.deferredAt !== null && typeof raw.deferredAt !== 'string')
    || (raw.recommendedAction !== 'reuse' && raw.recommendedAction !== 'create')
    || typeof raw.recommendationRationale !== 'string'
    || !Array.isArray(raw.matches)
    || !isPlainRecord(raw.impacts)
    || typeof raw.impacts.reuse !== 'string'
    || typeof raw.impacts.create !== 'string'
    || typeof raw.impacts.defer !== 'string'
  ) {
    throw new Error('Invalid candidate reuse queue item');
  }
  return {
    candidateId: raw.candidateId,
    title: raw.title,
    description: raw.description,
    createdAt: raw.createdAt,
    deferredAt: raw.deferredAt,
    recommendedAction: raw.recommendedAction,
    recommendationRationale: raw.recommendationRationale,
    matches: raw.matches.map(parseCandidateReuseMatch),
    impacts: {
      reuse: raw.impacts.reuse,
      create: raw.impacts.create,
      defer: raw.impacts.defer,
    },
  };
}

function validateCandidateReuseQueue(raw: unknown): CandidateReuseQueueResponseData {
  if (!isPlainRecord(raw) || typeof raw.checkedAt !== 'string' || !Array.isArray(raw.items)) {
    throw new Error('Invalid candidate reuse queue response');
  }
  const items = raw.items.map(parseCandidateReuseQueueItem);
  const unavailable: CandidateReuseQueueUnavailableEntry[] = [];
  if (Array.isArray(raw.unavailable)) {
    for (const entry of raw.unavailable) {
      if (isPlainRecord(entry) && typeof entry.source === 'string' && typeof entry.reason === 'string') {
        unavailable.push({ source: entry.source, reason: entry.reason });
      }
    }
  }
  return {
    checkedAt: raw.checkedAt,
    items,
    total: typeof raw.total === 'number' ? raw.total : items.length,
    offset: typeof raw.offset === 'number' ? raw.offset : 0,
    limit: typeof raw.limit === 'number' ? raw.limit : 50,
    hasMore: raw.hasMore === true,
    unavailable,
  };
}

export function fetchCandidateReuseQueue(options?: {
  offset?: number;
  limit?: number;
}): Promise<ApiResponse<CandidateReuseQueueResponseData>> {
  const params = new URLSearchParams();
  if (options?.offset !== undefined && options.offset > 0) params.set('offset', String(options.offset));
  if (options?.limit !== undefined && options.limit > 0) params.set('limit', String(options.limit));
  const qs = params.toString();
  return request(
    `/api/governance/evidence-disposition/reuse-queue${qs ? `?${qs}` : ''}`,
    undefined,
    validateCandidateReuseQueue,
  );
}

export function decideCandidateReuse(
  candidateId: string,
  body: { action: 'reuse' | 'create' | 'defer'; selectedPrincipleId?: string; reason?: string },
): Promise<ApiResponse<{ status: string; candidateId: string; principleId?: string; nextAction?: string }>> {
  return request(
    `/api/governance/evidence-disposition/reuse-queue/${encodeURIComponent(candidateId)}/decide`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    },
    (raw) => {
      if (!isPlainRecord(raw) || typeof raw.status !== 'string' || typeof raw.candidateId !== 'string') {
        throw new Error('Invalid candidate reuse decision response');
      }
      return {
        status: raw.status,
        candidateId: raw.candidateId,
        ...(typeof raw.principleId === 'string' ? { principleId: raw.principleId } : {}),
        ...(typeof raw.nextAction === 'string' ? { nextAction: raw.nextAction } : {}),
      };
    },
  );
}
export function fetchRuleBindingReview(candidateId: string, search = ''): Promise<ApiResponse<RuleBindingReviewView>> {
  return request(`/api/governance/rule-candidate-bindings/${encodeURIComponent(candidateId)}/review?search=${encodeURIComponent(search)}`, undefined, validateBindingReview);
}
export function mutateRuleBinding(candidateId: string, body: RuleCandidateBindingRequest) {
  return request(`/api/governance/rule-candidate-bindings/${encodeURIComponent(candidateId)}`, { method: 'POST', body: JSON.stringify(body) }, validateBindingMutation);
}
/** PRI-1048: consume the REAL backend revision capability (revise-once route);
 * eligibility was resolved server-side from the production resolver. */
export function reviseRuleBindingOnce(candidateId: string, body: { expectedBindingRevision: number; expectedScribeTaskId: string; expectedTaskRevisionEpoch: number; requestId: string }) {
  return request(`/api/governance/rule-candidate-bindings/${encodeURIComponent(candidateId)}/revise-once`, { method: 'POST', body: JSON.stringify(body) }, validateBindingRevise);
}

/** PRI-1048 R6 #4: the bounded one-shot SOURCE correction (PRI-1047) — the
 * capability that applies when the binding revision budget is spent and the
 * Artificer stopped for a source-material defect. CAS inputs come from the
 * server-computed sourceCorrection preview; the server re-validates all of it. */
export function correctRuleSource(candidateId: string, body: {
  expectedBindingRevision: number; expectedScribeTaskId: string; expectedArtificerTaskId: string;
  expectedScribeArtifactDigest: string; reason: string; requestId: string;
}) {
  return request(`/api/governance/rule-candidate-bindings/${encodeURIComponent(candidateId)}/source-correct-once`, { method: 'POST', body: JSON.stringify(body) }, validateBindingRevise);
}

async function fetchWorkspaces(): Promise<ApiResponse<WorkspaceEntryData[]>> {
  return request<WorkspaceEntryData[]>("/api/workspaces", undefined, validateWorkspaceList);
}

/** PRI-1171 ticket ⑦: unified three-host ingestion health (read-only status).
 * `forceRefresh` maps to `?refresh=1`, which bypasses the server's 5-minute
 * cache — used by the page's Refresh button (PR #2563 review). */
export function fetchIngestionHealth(forceRefresh = false): Promise<ApiResponse<IngestionHealthResultData>> {
  const path = forceRefresh ? '/api/health/ingestion?refresh=1' : '/api/health/ingestion';
  return request<IngestionHealthResultData>(path, undefined, validateIngestionHealth);
}

async function addWorkspace(name: string, path: string): Promise<ApiResponse<WorkspaceEntryData>> {
  return request<WorkspaceEntryData>("/api/workspaces", {
    method: "POST",
    body: JSON.stringify({ name, path }),
  }, validateWorkspaceEntry);
}

async function removeWorkspace(name: string): Promise<ApiResponse<RemovedEnvelopeData>> {
  return request<RemovedEnvelopeData>(`/api/workspaces/${encodeURIComponent(name)}`, { method: "DELETE" }, validateRemovedEnvelope);
}

async function syncWorkspace(name: string): Promise<ApiResponse<SyncResultData>> {
  return request<SyncResultData>(`/api/workspaces/${encodeURIComponent(name)}/sync`, { method: "POST" }, validateSyncResult);
}

// ── Principles ────────────────────────────────────────────────────────────────

async function fetchPrinciples(filter?: 'all' | 'actionable'): Promise<ApiResponse<PrinciplesListData>> {
  const query = filter === undefined ? '' : `?filter=${filter}`;
  return request<PrinciplesListData>(`/api/principles${query}`, undefined, validatePrinciplesList);
}

// PRI-641: read-only PD Core Principles reference. Served from the canonical
// registry by the server; validated here for network shape only.
async function fetchCorePrinciples(): Promise<ApiResponse<CorePrinciplesData>> {
  return request<CorePrinciplesData>("/api/principles/core", undefined, validateCorePrinciples);
}

// Principle detail is deeply nested; for now we accept unvalidated until a
// dedicated validator is added (the page already handles missing fields gracefully).
// This endpoint is marked legacy/deferred for full validation.
async function fetchPrincipleDetail(principleId: string, target?: TargetAddress | null): Promise<ApiResponse<unknown>> {
  return request(`/api/principles/${encodeURIComponent(principleId)}`, { target: target ?? undefined });
}

async function fetchPrincipleGovernance(principleId: string): Promise<ApiResponse<OwnerGovernanceView>> {
  return request<OwnerGovernanceView>(`/api/principles/${encodeURIComponent(principleId)}/governance`, undefined, validateOwnerGovernanceView);
}

// Owner Decision Experience v1 (SPEC §15): canonical Owner-facing decision
// projection for the Detail first layer + compact Inbox. Read-only.
async function fetchOwnerDecisionView(principleId: string, target?: TargetAddress | null): Promise<ApiResponse<OwnerDecisionViewCore>> {
  return request<OwnerDecisionViewCore>(`/api/principles/${encodeURIComponent(principleId)}/owner-decision-view`, { target: target ?? undefined }, validateOwnerDecisionViewCore);
}

async function fetchOwnerDecisionInbox(): Promise<ApiResponse<OwnerDecisionInboxData>> {
  return request<OwnerDecisionInboxData>('/api/principles/owner-decision-inbox', undefined, validateOwnerDecisionInbox);
}

async function fetchOwnerDecisionLibrary(): Promise<ApiResponse<OwnerDecisionLibraryData>> {
  return request<OwnerDecisionLibraryData>('/api/principles/owner-decision-library', undefined, validateOwnerDecisionLibrary);
}

async function archivePrinciple(principleId: string, target?: TargetAddress | null): Promise<ApiResponse<unknown>> {
  return request(`/api/principles/${encodeURIComponent(principleId)}/archive`, {
    target: target ?? undefined,
    method: "POST",
  });
}

async function unarchivePrinciple(principleId: string, target?: TargetAddress | null): Promise<ApiResponse<unknown>> {
  return request(`/api/principles/${encodeURIComponent(principleId)}/unarchive`, {
    target: target ?? undefined,
    method: "POST",
  });
}

// ── Principle Trajectory ──────────────────────────────────────────────────────

async function fetchPrincipleTrajectory(principleId: string): Promise<ApiResponse<TrajectoryData>> {
  return request<TrajectoryData>(`/api/principles/${encodeURIComponent(principleId)}/trajectory`, undefined, validateTrajectoryData);
}


export function fetchApprovalReview(approvalId: string, target?: TargetAddress | null): Promise<ApiResponse<ApprovalReviewData>> {
  return request('/api/approvals/' + encodeURIComponent(approvalId), { target: target ?? undefined }, validateApprovalReview);
}

import { validateBrief, type BriefResponse } from '../shared/owner-brief.js';
export function fetchApprovalBrief(id:string) {
  return request<BriefResponse>('/api/approvals/' + encodeURIComponent(id) + '/brief', undefined, validateBrief);
}

// ── Approvals ─────────────────────────────────────────────────────────────────

async function approveApproval(approvalId: string, note?: string, options?: { briefReceipt?: string; expectedReview?: ApprovalReviewGuard; targetHost?: 'openclaw' | 'codex' | 'workbuddy'; intentReviewed?: boolean; reviewedArtifactId?: string; retryActivation?: true; target?: TargetAddress | null }): Promise<ApiResponse<ApprovalRecordData>> {
  return request<ApprovalRecordData>('/api/approvals/' + encodeURIComponent(approvalId) + '/approve', {
    target: options?.target ?? undefined,
    method: 'POST',
    body: JSON.stringify({ note, briefReceipt: options?.briefReceipt, ...(options?.expectedReview === undefined ? {} : { expectedReview: options.expectedReview }), ...(options?.targetHost !== undefined ? { host: options.targetHost } : {}), ...(options?.intentReviewed !== undefined ? { intentReviewed: options.intentReviewed, reviewedArtifactId: options.reviewedArtifactId } : {}), ...(options?.retryActivation === true ? { retryActivation: true } : {}) }),
  }, validateApprovalRecordDirect);
}

async function rejectApproval(approvalId: string, reason: string, options?: { expectedReview?: ApprovalReviewGuard; briefReceipt?: string; target?: TargetAddress | null }): Promise<ApiResponse<ApprovalRecordData>> {
  return request<ApprovalRecordData>('/api/approvals/' + encodeURIComponent(approvalId) + '/reject', {
    target: options?.target ?? undefined,
    method: 'POST',
    body: JSON.stringify({ reason, briefReceipt: options?.briefReceipt, ...(options?.expectedReview === undefined ? {} : { expectedReview: options.expectedReview }) }),
  }, validateApprovalRecordDirect);
}

async function editApproval(
  approvalId: string,
  newArtifactId: string,
  editReason: string | { reason: string; expectedReview: ApprovalReviewGuard },
): Promise<ApiResponse<ApprovalRecordData>> {
  return request<ApprovalRecordData>('/api/approvals/' + encodeURIComponent(approvalId) + '/edit', {
    method: 'POST',
    body: JSON.stringify({ newArtifactId, editReason: typeof editReason === 'string' ? editReason : editReason.reason, ...(typeof editReason === 'string' ? {} : { expectedReview: editReason.expectedReview }) }),
  }, validateApprovalRecordDirect);
}

// ── MVP seed feedback report drafts (PRI-285) ────────────────────────────────

async function createFeedbackReport(
  input: unknown,
  diagnostics: unknown,
  target?: TargetAddress | null,
): Promise<ApiResponse<FeedbackReportData>> {
  // Ensure diagnostics is always present in the serialized body — when
  // undefined, JSON.stringify drops the field entirely, leaving the server
  // with `{ input }` and no diagnostics. Coerce to `{}` so the server's
  // `obj.diagnostics ?? {}` fallback still receives an explicit object.
  // rc-9: the empty object is the explicit "no diagnostics collected" shape;
  // the server's collectDiagnostics records `unavailableReason` for each field.
  return request<FeedbackReportData>('/api/feedback/reports', {
    method: 'POST',
    target: target ?? undefined,
    body: JSON.stringify({ input, diagnostics: diagnostics ?? {} }),
  }, validateFeedbackReport);
}

async function listFeedbackReports(): Promise<ApiResponse<{ drafts: FeedbackDraftSummaryData[] }>> {
  // The API returns { drafts: [...] } — validate the drafts array inside
  return request<{ drafts: FeedbackDraftSummaryData[] }>('/api/feedback/reports', undefined, (v): { drafts: FeedbackDraftSummaryData[] } | null => {
    const drafts = validateFeedbackDraftsList(v);
    if (drafts === null) return null;
    return { drafts };
  });
}

async function getFeedbackReport(id: string): Promise<ApiResponse<FeedbackDraftEnvelopeData>> {
  return request<FeedbackDraftEnvelopeData>('/api/feedback/reports/' + encodeURIComponent(id), undefined, validateFeedbackDraftEnvelope);
}

async function deleteFeedbackReport(id: string): Promise<ApiResponse<DeleteEnvelopeData>> {
  return request<DeleteEnvelopeData>('/api/feedback/reports/' + encodeURIComponent(id), {
    method: 'DELETE',
  }, validateDeleteEnvelope);
}

// ── Feedback submit ladder (Slice 3, spec §8) ─────────────────────────────────

async function fetchFeedbackChannels(): Promise<ApiResponse<FeedbackChannelsData>> {
  return request<FeedbackChannelsData>('/api/feedback/submit/channels', undefined, validateFeedbackChannels);
}

async function submitFeedbackReport(
  id: string,
  channel: 'ingest' | 'github',
): Promise<ApiResponse<FeedbackSubmitResultData>> {
  return request<FeedbackSubmitResultData>('/api/feedback/reports/' + encodeURIComponent(id) + '/submit', {
    method: 'POST',
    body: JSON.stringify({ channel }),
  }, validateFeedbackSubmitResult);
}

/**
 * Manually mark a draft as sent (mailto/export channels, spec §11.4). The
 * console cannot server-confirm delivery for these channels, so this is an
 * honest user-declared status write-back — never a fake acknowledgement.
 */
async function markFeedbackReportSent(
  id: string,
  via: 'email' | 'file',
): Promise<ApiResponse<FeedbackSubmitResultData>> {
  return request<FeedbackSubmitResultData>('/api/feedback/reports/' + encodeURIComponent(id) + '/mark-sent', {
    method: 'POST',
    body: JSON.stringify({ via }),
  }, validateFeedbackSubmitResult);
}

// ── Config / Control Center API (PRI-303, PRI-309) ───────────────────────────

async function fetchConfigSummary(target?: TargetAddress | null): Promise<ApiResponse<ConfigSummaryData>> {
  return request<ConfigSummaryData>('/api/config/summary', { target: target ?? undefined }, validateConfigSummary);
}

async function fetchConfigCatalog(): Promise<ApiResponse<ConfigCatalogData>> {
  return request<ConfigCatalogData>('/api/config/catalog', undefined, validateConfigCatalog);
}

async function updateAgentBinding(
  agentName: string,
  runtimeProfile: string,
  enabled: boolean,
): Promise<ApiResponse<AgentBindingUpdateData>> {
  return request<AgentBindingUpdateData>(
    `/api/config/agents/${encodeURIComponent(agentName)}/binding`,
    {
      method: 'PATCH',
      body: JSON.stringify({ runtimeProfile, enabled }),
    },
    validateAgentBindingUpdate,
  );
}

async function updateDefaultRuntime(defaultRuntime: string): Promise<ApiResponse<DefaultRuntimeUpdateData>> {
  return request<DefaultRuntimeUpdateData>(
    '/api/config/default-runtime',
    {
      method: 'PATCH',
      body: JSON.stringify({ defaultRuntime }),
    },
    validateDefaultRuntimeUpdate,
  );
}

async function updateFallbackRuntimeProfiles(fallbackRuntimeProfiles: string[]): Promise<ApiResponse<FallbackRuntimeProfilesUpdateData>> {
  return request<FallbackRuntimeProfilesUpdateData>(
    '/api/config/fallback-runtime-profiles',
    { method: 'PATCH', body: JSON.stringify({ fallbackRuntimeProfiles }) },
    validateFallbackRuntimeProfilesUpdate,
  );
}

// ── Owner identity (ADR-0022 / PRI-578) ──────────────────────────────────────

export async function fetchOwnerIdentity(): Promise<ApiResponse<OwnerIdentityViewData>> {
  return request<OwnerIdentityViewData>('/api/owner-identity', undefined, validateOwnerIdentityView);
}

export async function registerOwnerIdentity(
  ownerId: string,
  credentialId: string,
): Promise<ApiResponse<OwnerIdentityRegisterData>> {
  return request<OwnerIdentityRegisterData>(
    '/api/owner-identity',
    {
      method: 'POST',
      body: JSON.stringify({ ownerId, credentialId }),
    },
    validateOwnerIdentityRegister,
  );
}

export async function unregisterOwnerIdentity(): Promise<ApiResponse<OwnerIdentityUnregisterData>> {
  return request<OwnerIdentityUnregisterData>(
    '/api/owner-identity',
    { method: 'DELETE' },
    validateOwnerIdentityUnregister,
  );
}

// ── Runtime Profile CRUD (POST/PATCH/DELETE /api/config/profiles) ──────────

/**
 * Create a new runtime profile.
 *
 * Body shape: `{ id: string, profile: { type, provider?, model?, ... } }`.
 * Server validates per-type requirements (pi-ai needs provider/model/apiKeyEnv)
 * and returns 400 with a message on validation failure. The server response is
 * `{ profileId, profile }`; we validate the contract fields and rely on the
 * caller to re-fetch the catalog for display.
 *
 * rc-9: server-side validation errors surface as `result.error` (no silent
 * fallback) — the request() helper extracts the message from the error envelope.
 */
async function createRuntimeProfile(
  id: string,
  profile: Record<string, unknown>,
): Promise<ApiResponse<RuntimeProfileMutationData>> {
  return request<RuntimeProfileMutationData>(
    '/api/config/profiles',
    {
      method: 'POST',
      body: JSON.stringify({ id, profile }),
    },
    validateRuntimeProfileMutation,
  );
}

/**
 * Update an existing runtime profile (partial patch).
 *
 * Body shape: a partial profile object (e.g. `{ model: 'new-model' }`).
 * The server rejects type changes with 400; other fields are merged.
 */
async function updateRuntimeProfile(
  profileId: string,
  patch: Record<string, unknown>,
): Promise<ApiResponse<RuntimeProfileMutationData>> {
  return request<RuntimeProfileMutationData>(
    `/api/config/profiles/${encodeURIComponent(profileId)}`,
    {
      method: 'PATCH',
      body: JSON.stringify(patch),
    },
    validateRuntimeProfileMutation,
  );
}

/**
 * Delete a runtime profile.
 *
 * The server rejects deletion with 400 when the profile is the defaultRuntime
 * or is referenced by any agent (error message lists the agent names). The
 * caller must surface this error to the user (rc-9: no silent fallback).
 */
async function deleteRuntimeProfile(
  profileId: string,
): Promise<ApiResponse<RuntimeProfileMutationData>> {
  return request<RuntimeProfileMutationData>(
    `/api/config/profiles/${encodeURIComponent(profileId)}`,
    { method: 'DELETE' },
    validateRuntimeProfileMutation,
  );
}

// ── Provider presets / local credentials (PRI-1213) ─────────────────────────

async function fetchProviderCatalog(): Promise<ApiResponse<ProviderCatalogData>> {
  return request<ProviderCatalogData>('/api/config/provider-catalog', undefined, validateProviderCatalog);
}

async function fetchProviderCredentialStatus(
  envName: string,
): Promise<ApiResponse<CredentialStatusData>> {
  return request<CredentialStatusData>(
    `/api/config/credentials/${encodeURIComponent(envName)}`,
    undefined,
    validateCredentialStatus,
  );
}

/**
 * Save a provider key into the local credentials file.
 *
 * The key travels in the JSON body only — never in the URL. The response is a
 * status object (source + last4); the key is never echoed back.
 */
async function saveProviderCredential(
  envName: string,
  apiKey: string,
): Promise<ApiResponse<CredentialStatusData>> {
  return request<CredentialStatusData>(
    `/api/config/credentials/${encodeURIComponent(envName)}`,
    {
      method: 'PUT',
      body: JSON.stringify({ apiKey }),
    },
    validateCredentialStatus,
  );
}

async function deleteProviderCredential(
  envName: string,
): Promise<ApiResponse<CredentialStatusData>> {
  return request<CredentialStatusData>(
    `/api/config/credentials/${encodeURIComponent(envName)}`,
    { method: 'DELETE' },
    validateCredentialStatus,
  );
}

/**
 * Optional live connection check. This is the only console call that reaches a
 * provider endpoint; the server bounds it and redacts the key from any error.
 */
async function testProviderConnection(input: {
  provider: string;
  model: string;
  apiKeyEnv: string;
  baseUrl?: string;
}): Promise<ApiResponse<ConnectionProbeData>> {
  return request<ConnectionProbeData>(
    '/api/config/connection-test',
    {
      method: 'POST',
      body: JSON.stringify(input),
    },
    validateConnectionProbe,
  );
}

/**
 * Fetch dynamic readiness for a single agent (GET /api/config/readiness/:name).
 *
 * The summary/catalog endpoints return a static, pessimistic readiness that
 * doesn't probe the actual provider. This endpoint performs a live check
 * (e.g. testing whether the API key env var is set and the provider responds).
 *
 * Used by AgentCard when L2 is expanded and the static readiness is 'unknown'
 * — the pessimistic value is replaced with the live result. On failure the
 * caller falls back to the static value (rc-9: the error is surfaced via the
 * ApiResponse error envelope, not silently swallowed).
 */
async function fetchAgentReadiness(
  agentName: string,
): Promise<ApiResponse<ReadinessCheckData>> {
  return request<ReadinessCheckData>(
    `/api/config/readiness/${encodeURIComponent(agentName)}`,
    undefined,
    validateReadinessCheck,
  );
}

// ── Feature Flag Toggle (spec 2026-06-27 §13.5) ─────────────────────────────

async function patchFeatureFlag(
  featureName: string,
  enabled: boolean,
): Promise<ApiResponse<FeatureFlagUpdateData>> {
  return request<FeatureFlagUpdateData>(
    `/api/config/features/${encodeURIComponent(featureName)}`,
    {
      method: 'PATCH',
      body: JSON.stringify({ enabled }),
    },
    validateFeatureFlagUpdate,
  );
}

// ── Principles Output Language (PRI-332 P1-1) ────────────────────────────────

async function fetchOutputLanguage(): Promise<ApiResponse<OutputLanguageData>> {
  return request<OutputLanguageData>('/api/config/principles/output-language', undefined, validateOutputLanguage);
}

async function updateOutputLanguage(outputLanguage: string): Promise<ApiResponse<OutputLanguageData>> {
  return request<OutputLanguageData>(
    '/api/config/principles/output-language',
    {
      method: 'PATCH',
      body: JSON.stringify({ outputLanguage }),
    },
    validateOutputLanguage,
  );
}

// ── Session Selection Always-On Pins (SPEC-PD-EVOLUTIONARY-PRINCIPLE-DELIVERY-001 §6.3) ──

// Local config writes are normally synchronous server-side. Bound waiting on
// the HTTP connection as well, and never equate a timeout with a refused write.
const ALWAYS_ON_PIN_REQUEST_TIMEOUT_MS = 15_000;
export function fetchAlwaysOnPins(target?: TargetAddress | null): Promise<ApiResponse<AlwaysOnPinsViewData>> {
  return request<AlwaysOnPinsViewData>(
    '/api/config/session-selection/always-on',
    { target: target ?? undefined, signal: AbortSignal.timeout(ALWAYS_ON_PIN_REQUEST_TIMEOUT_MS) },
    validateAlwaysOnPinsView,
  );
}

export async function setPrincipleAlwaysOnPin(
  principleId: string, pinned: boolean, target?: TargetAddress | null,
): Promise<ApiResponse<AlwaysOnPinMutationData>> {
  const signal = AbortSignal.timeout(ALWAYS_ON_PIN_REQUEST_TIMEOUT_MS);
  const result = await request<AlwaysOnPinMutationData>(
    `/api/config/session-selection/always-on/${encodeURIComponent(principleId)}`,
    { method: 'PUT', body: JSON.stringify({ pinned }), target: target ?? undefined, signal },
    validateAlwaysOnPinMutation,
  );
  return !result.success && signal.aborted ? { ...result, code: 'request_timeout' } : result;
}

export type { AlwaysOnPinsViewData, AlwaysOnPinMutationData };

// ── Adaptive Activation (append-only, host-scoped: Codex / WorkBuddy) ────────

/** Read THIS workspace's state for ONE host. Omitting host keeps Codex. */
async function fetchAdaptiveActivation(host?: AdaptiveActivationHostData): Promise<ApiResponse<AdaptiveActivationViewData>> {
  const path = host === undefined
    ? '/api/config/adaptive-activation'
    : `/api/config/adaptive-activation?host=${encodeURIComponent(host)}`;
  return request<AdaptiveActivationViewData>(
    path,
    undefined,
    validateAdaptiveActivationView,
  );
}

/**
 * Save the workspace Adaptive Activation settings for ONE host. `service` is
 * the fixed preset id — the entry accepts no arbitrary endpoint or environment
 * name. `host` selects the existing switch to write and nothing else. Saving
 * never triggers a scoring request.
 */
async function updateAdaptiveActivation(payload: {
  sharedModelId?: string;
  contextServiceId?: string;
  enabled?: boolean;
  service?: 'decisions-openrouter-respan';
  catalogProvider?: string;
  model?: string;
  timing?: 'sync' | 'background';
  sendPrincipleContext?: boolean;
  host?: AdaptiveActivationHostData;
}): Promise<ApiResponse<AdaptiveActivationViewData>> {
  return request<AdaptiveActivationViewData>(
    '/api/config/adaptive-activation',
    {
      method: 'PATCH',
      body: JSON.stringify(payload),
    },
    validateAdaptiveActivationView,
  );
}

// ── CR8: Backend Data Contract (G.1) ─────────────────────────────────────────

async function fetchGovernanceQueue(): Promise<ApiResponse<GovernanceQueueData>> {
  return request<GovernanceQueueData>('/api/governance/queue', undefined, validateGovernanceQueue);
}

// PRI-586: read-only governance experience snapshot (unconditionally enabled).
async function fetchGovernanceExperience(): Promise<ApiResponse<GovernanceExperienceSnapshot>> {
  return request<GovernanceExperienceSnapshot>('/api/governance/experience', undefined, validateGovernanceExperienceSnapshot);
}

// Governance Recovery Actions v1: Owner-triggered recovery of a failed /
// needs_human_review internalization task (failed→pending | needs_human_review→pending).
// force=true recovers a task whose attempt budget is exhausted (core raises
// its maxAttempts); it only affects the failed path.
async function fetchRecoveryPlan(taskId: string, target?: TargetAddress | null): Promise<ApiResponse<RecoveryPlanData>> {
  return request<RecoveryPlanData>('/api/failed-tasks/' + encodeURIComponent(taskId) + '/recover', {
    target: target ?? undefined,
  }, validateRecoveryPlan);
}

async function recoverFailedTask(taskId: string, reason?: string, options?: { force?: boolean; target?: TargetAddress | null; snapshot?: string }): Promise<ApiResponse<RecoveryResultData>> {
  const body: Record<string, string | boolean> = {};
  if (reason !== undefined && reason.length > 0) {
    body.reason = reason;
  }
  if (options?.force === true) {
    body.force = true;
  }
  if (options?.snapshot !== undefined) body.snapshot = options.snapshot;
  return request<RecoveryResultData>('/api/failed-tasks/' + encodeURIComponent(taskId) + '/recover', {
    target: options?.target ?? undefined,
    method: 'POST',
    body: JSON.stringify(body),
  }, validateRecoveryResult);
}

// PRI-747 F22 / PRI-749: consume the existing single-task detail endpoint
// (task record + run history). The server route and
// SqliteTaskStore.getFailedTaskDetail already existed; this wrapper is the
// missing UI-side consumer the Failed Tasks page expands into.
async function fetchFailedTaskDetail(taskId: string, target?: TargetAddress | null): Promise<ApiResponse<FailedTaskDetailData>> {
  return request<FailedTaskDetailData>('/api/failed-tasks/' + encodeURIComponent(taskId), { target: target ?? undefined }, validateFailedTaskDetail);
}

// PRI-629: unified Owner Decision inbox — read projection + resolution.
async function fetchOwnerDecisions(): Promise<ApiResponse<OwnerDecisionsData>> {
  return request<OwnerDecisionsData>('/api/governance/owner-decisions', undefined, validateOwnerDecisionsData);
}

async function resolveOwnerDecision(taskId: string, body: {
  action: 'accept_current' | 'revise_once' | 'reject_current';
  reviewKey: string;
  expectedRevisionEpoch: number;
  expectedSourceRunId: string;
  expectedSourceArtifactId: string;
  expectedSourceArtifactHash: string;
  expectedEvidenceDigest: string;
  acknowledgement?: { kind: 'partial_evidence'; acknowledged: true };
  ownerInstruction?: string | null;
}, target?: TargetAddress | null): Promise<ApiResponse<OwnerResolutionResultData>> {
  return request<OwnerResolutionResultData>(
    '/api/governance/owner-decisions/' + encodeURIComponent(taskId) + '/resolve',
    { target: target ?? undefined, method: 'POST', body: JSON.stringify(body) },
    validateOwnerResolutionResult,
  );
}

async function fetchApprovalsGrouped(targetHost?: 'openclaw' | 'codex' | 'workbuddy'): Promise<ApiResponse<ApprovalsGroupedData>> {
  const query = targetHost !== undefined ? `?host=${targetHost}` : '';
  return request<ApprovalsGroupedData>(`/api/approvals/grouped${query}`, undefined, validateApprovalsGrouped);
}

async function fetchAllActivations(targetHost?: 'openclaw' | 'codex' | 'workbuddy', view?: 'reviewed-prompts'): Promise<ApiResponse<ActivationsData>> {
  const params = new URLSearchParams();
  if (targetHost) params.set('host', targetHost);
  if (view) params.set('view', view);
  const query = params.size ? `?${params.toString()}` : '';
  return request<ActivationsData>(`/api/activations${query}`, undefined, validateActivations);
}

async function disableActivation(activationId: string, target?: TargetAddress | null): Promise<ApiResponse<DisableActivationData>> {
  return request<DisableActivationData>(
    `/api/activations/${encodeURIComponent(activationId)}/disable`,
    {
      target: target ?? undefined,
      method: 'POST',
      body: JSON.stringify({ confirmed: true }),
    },
    validateDisableActivation,
  );
}

async function fetchRuleCodeOwnerReview(activationId: string): Promise<ApiResponse<RuleCodeOwnerReviewData>> {
  return request(`/api/activations/${encodeURIComponent(activationId)}/owner-review`, undefined, validateRuleCodeOwnerReview);
}

export async function fetchApprovedRuleRevisionPreview(activationId: string): Promise<ApiResponse<ApprovedRuleRevisionPreview>> {
  return request(`/api/activations/${encodeURIComponent(activationId)}/rule-revision-preview`, undefined, validateApprovedRuleRevisionPreview);
}

export async function reviseApprovedRuleOnce(activationId: string, input: ApprovedRuleRevisionRequest): Promise<ApiResponse<ApprovedRuleRevisionResult>> {
  return request(`/api/activations/${encodeURIComponent(activationId)}/revise-rule-once`, {
    method: 'POST', body: JSON.stringify(input),
  }, validateApprovedRuleRevisionResult);
}

// PD_PROMPT_CAPACITY_V1 R-B3: Owner-initiated "modify to injectable version" —
// raw JSON payload (rc-1: the UI validates the fields it renders).
export interface ProposeRevisionData {
  ok: boolean;
  alreadyPending?: boolean;
  newArtifactId?: string;
  approvalId?: string;
  supersededActivationId?: string;
  oldStatement?: string;
  newStatement?: string;
  title?: string;
  reason?: string;
  nextAction?: string;
  error?: string;
}

async function proposePromptRevision(
  activationId: string,
  statement: string,
  targetHost?: 'openclaw' | 'codex' | 'workbuddy',
): Promise<ApiResponse<ProposeRevisionData>> {
  return request<ProposeRevisionData>(
    `/api/activations/${encodeURIComponent(activationId)}/propose-revision`,
    {
      method: 'POST',
      body: JSON.stringify({ statement, ...(targetHost !== undefined ? { host: targetHost } : {}) }),
    },
    (v: unknown): ProposeRevisionData | null => {
      if (typeof v !== 'object' || v === null || Array.isArray(v)) return null;
      const rec = v as Record<string, unknown>;
      if (rec.ok !== true && rec.ok !== false) return null;
      const result: ProposeRevisionData = { ok: rec.ok };
      if (typeof rec.alreadyPending === 'boolean') result.alreadyPending = rec.alreadyPending;
      if (typeof rec.newArtifactId === 'string') result.newArtifactId = rec.newArtifactId;
      if (typeof rec.approvalId === 'string') result.approvalId = rec.approvalId;
      if (typeof rec.supersededActivationId === 'string') result.supersededActivationId = rec.supersededActivationId;
      if (typeof rec.oldStatement === 'string') result.oldStatement = rec.oldStatement;
      if (typeof rec.newStatement === 'string') result.newStatement = rec.newStatement;
      if (typeof rec.title === 'string') result.title = rec.title;
      if (typeof rec.reason === 'string') result.reason = rec.reason;
      if (typeof rec.nextAction === 'string') result.nextAction = rec.nextAction;
      if (typeof rec.error === 'string') result.error = rec.error;
      return result;
    },
  );
}

async function mutateRuleCode(path: string, body: Record<string, unknown>, target?: TargetAddress | null): Promise<ApiResponse<RuleCodeMutationData>> {
  return request(path, { target: target ?? undefined, method: 'POST', body: JSON.stringify(body) }, validateRuleCodeMutation);
}

function ruleCodeDecision(activationId: string, action: 'continue-observing' | 'reject-after-shadow' | 'emergency-deactivate' | 'promote' | 'recover-to-shadow', body: Record<string, unknown>): Promise<ApiResponse<RuleCodeMutationData>> {
  return mutateRuleCode(`/api/activations/${encodeURIComponent(activationId)}/${action}`, body);
}

function pauseAllRuleCode(body: Record<string, unknown>, target?: TargetAddress | null): Promise<ApiResponse<RuleCodeMutationData>> { return mutateRuleCode('/api/activations/emergency-pause', body, target); }
function releaseRuleCodePause(pauseId: string, body: Record<string, unknown>, target?: TargetAddress | null): Promise<ApiResponse<RuleCodeMutationData>> { return mutateRuleCode(`/api/activations/emergency-pause/${encodeURIComponent(pauseId)}/release`, body, target); }

async function fetchLifecycleMetrics(principleId: string): Promise<ApiResponse<LifecycleMetricsData>> {
  return request<LifecycleMetricsData>(`/api/lifecycle/principles/${encodeURIComponent(principleId)}`, undefined, validateLifecycleMetrics);
}

// ── Updates (CR9) ─────────────────────────────────────────────────────────────

async function fetchUpdateStatus(): Promise<ApiResponse<UpdateStatusData>> {
  return request<UpdateStatusData>('/api/update/check', undefined, validateUpdateStatus);
}

async function fetchUpdateHistory(): Promise<ApiResponse<UpdateHistoryData>> {
  return request<UpdateHistoryData>('/api/update/history', undefined, validateUpdateHistory);
}

// Owner history cleanup: keep the newest `keep` entries, remove the rest.
async function pruneUpdateHistory(keep: number): Promise<ApiResponse<UpdateHistoryPruneResultData>> {
  return request<UpdateHistoryPruneResultData>(`/api/update/history/prune?keep=${keep}`, {
    method: 'POST',
  }, validateUpdateHistoryPruneResult);
}

async function applyFullUpdate(): Promise<ApiResponse<ApplyUpdateResultData>> {
  return request<ApplyUpdateResultData>('/api/update/apply-full', {
    method: 'POST',
    body: JSON.stringify({}),
  }, validateApplyUpdateResult);
}

// PRI-848 (SPEC §12.1): recovery/continuation surface — the page attaches to an
// unfinished transaction instead of starting a duplicate update.
async function fetchUpdateRecovery(): Promise<ApiResponse<UpdateRecoveryData>> {
  return request<UpdateRecoveryData>('/api/update/recovery', undefined, validateUpdateRecovery);
}

/**
 * `timeoutMs` bounds how long one poll may wait for an answer. A poll that is
 * not answered inside the budget fails — the caller simply polls again —
 * instead of holding a connection open for as long as the server stays silent.
 */
async function fetchUpdateTransaction(transactionId: string, timeoutMs?: number): Promise<ApiResponse<UpdateTransactionData>> {
  // AbortSignal.timeout accepts only a positive safe integer and throws on
  // anything else; a value outside its domain means "no bound", never a
  // request that cannot be made.
  const options: RequestInit | undefined = timeoutMs !== undefined && Number.isSafeInteger(timeoutMs) && timeoutMs > 0
    ? { signal: AbortSignal.timeout(timeoutMs) }
    : undefined;
  return request<UpdateTransactionData>(`/api/update/transaction/${encodeURIComponent(transactionId)}`, options, validateUpdateTransaction);
}

// ── Evidence Chain (PRI-331) ──────────────────────────────────────────────────

async function fetchEvidenceChain(target?: TargetAddress | null): Promise<ApiResponse<EvidenceChainData>> {
  return request<EvidenceChainData>('/api/evidence-chain', { target: target ?? undefined }, validateEvidenceChain);
}

/**
 * P1-2: fetch the assistant turn referenced by correction evidence, verbatim.
 * The session id is passed along so the server can refuse a mismatched turn.
 */
async function fetchAssistantTurn(
  turnId: number,
  sessionId?: string,
  target?: TargetAddress | null): Promise<ApiResponse<AssistantTurnData>> {
  const params = new URLSearchParams({ id: String(turnId) });
  if (sessionId) params.set('session', sessionId);
  return request<AssistantTurnData>(
    `/api/evidence-chain/assistant-turn?${params.toString()}`, { target: target ?? undefined },
    validateAssistantTurn,
  );
}


// ── Intent Summary (PRI-466) ─────────────────────────────────────────────────

async function fetchIntentSummary(lang: 'zh-CN' | 'en' = 'zh-CN'): Promise<ApiResponse<IntentSummaryData>> {
  return request<IntentSummaryData>(`/api/intent?lang=${lang}`, undefined, validateIntentSummary);
}

// ── Intent Init / Edit (PRI-477 onboarding) ──────────────────────────────────

/**
 * Fetch raw INTENT.md content for editing via GET /api/intent/content.
 */
async function fetchIntentContent(lang: 'zh-CN' | 'en' = 'zh-CN'): Promise<ApiResponse<IntentRawContentData>> {
  return request<IntentRawContentData>(
    `/api/intent/content?lang=${lang}`,
    undefined,
    validateIntentRawContent,
  );
}

/**
 * Create INTENT.md from the SPEC §7 template via POST /api/intent/init.
 * Does NOT overwrite an existing file unless force=true.
 */
async function createIntentTemplate(force = false, lang: 'zh-CN' | 'en' = 'zh-CN'): Promise<ApiResponse<IntentInitResultData>> {
  return request<IntentInitResultData>(
    `/api/intent/init?lang=${lang}`,
    {
      method: 'POST',
      body: JSON.stringify({ force }),
    },
    validateIntentInitResult,
  );
}

/**
 * Save user-edited INTENT.md content via PUT /api/intent/content.
 */
async function saveIntentContent(
  content: string,
  lang: 'zh-CN' | 'en' = 'zh-CN',
  options?: { expectedContentHash?: string; confirmCooldownOverride?: boolean },
): Promise<ApiResponse<IntentSaveResultData>> {
  return request<IntentSaveResultData>(
    `/api/intent/content?lang=${lang}`,
    {
      method: 'PUT',
      body: JSON.stringify({
        content,
        ...(options?.expectedContentHash !== undefined ? { expectedContentHash: options.expectedContentHash } : {}),
        ...(options?.confirmCooldownOverride === true ? { confirmCooldownOverride: true } : {}),
      }),
    },
    validateIntentSaveResult,
  );
}

async function generateIntentDraft(
  lang: 'zh-CN' | 'en' = 'zh-CN',
  includeRecentPainDays = 30,
): Promise<ApiResponse<IntentDraftData>> {
  return request<IntentDraftData>(
    `/api/intent/draft?lang=${lang}`,
    {
      method: 'POST',
      body: JSON.stringify({ includeRecentPainDays }),
    },
    validateIntentDraft,
  );
}

async function fetchIntentProposals(
  lang: 'zh-CN' | 'en' = 'zh-CN',
): Promise<ApiResponse<IntentProposalsData>> {
  return request<IntentProposalsData>(
    `/api/intent/proposals?lang=${lang}`,
    undefined,
    validateIntentProposals,
  );
}

async function dismissIntentProposal(proposalId: string): Promise<ApiResponse<IntentProposalActionData>> {
  return request<IntentProposalActionData>(
    `/api/intent/proposals/${encodeURIComponent(proposalId)}/dismiss`,
    { method: 'POST', body: JSON.stringify({}) },
    validateIntentProposalAction,
  );
}

async function applyIntentProposal(
  proposalId: string,
  payload: {
    lang: 'zh-CN' | 'en';
    reason?: string;
    expectedContentHash?: string;
    confirmCooldownOverride?: boolean;
    mergeMode?: 'append' | 'replace';
  },
): Promise<ApiResponse<IntentProposalActionData>> {
  return request<IntentProposalActionData>(
    `/api/intent/proposals/${encodeURIComponent(proposalId)}/apply`,
    { method: 'POST', body: JSON.stringify(payload) },
    validateIntentProposalAction,
  );
}

async function rollbackIntentVersion(
  versionId: string,
  payload: { lang: 'zh-CN' | 'en'; expectedContentHash?: string },
): Promise<ApiResponse<IntentSaveResultData>> {
  return request<IntentSaveResultData>(
    `/api/intent/versions/${encodeURIComponent(versionId)}/rollback`,
    { method: 'POST', body: JSON.stringify(payload) },
    validateIntentSaveResult,
  );
}

async function escalateIntentToRulehost(payload: {
  mode: 'manual' | 'audit';
  expectedContentHash: string;
  sectionKey: 'nonNegotiables' | 'stopEscalation';
  lang: 'zh-CN' | 'en';
  excerpt: string;
  driftedVerdictIds?: readonly string[];
}): Promise<ApiResponse<IntentEscalateRulehostData>> {
  return request<IntentEscalateRulehostData>(
    '/api/intent/escalate-rulehost',
    { method: 'POST', body: JSON.stringify(payload) },
    validateIntentEscalateRulehost,
  );
}

async function fetchIntentVersions(lang: 'zh-CN' | 'en' = 'zh-CN'): Promise<ApiResponse<IntentVersionData>> {
  return request<IntentVersionData>(
    `/api/intent/versions?lang=${lang}`,
    undefined,
    validateIntentVersions,
  );
}

// ── Intent Decisions (PRI-470) ───────────────────────────────────────────────

/**
 * Frontend-friendly payload for recording an Owner decision on an intent tension.
 * Field names match the server's `IntentDecisionInput` contract (SPEC §21.7).
 */
export interface IntentDecisionInputPayload {
  id: string;
  taskId: string;
  source: string;
  evidenceStrength: string;
  relatedIntentFields: string[];
  evidenceRefs: string[];
  ownerAction: string;
  painId?: string;
  intentDocHash?: string;
  /**
   * P0-2: the candidate the Owner decision is about. The server verifies it
   * against persisted lineage and resolves the Scribe artifact itself; this is
   * a selector hint, never an approval credential.
   */
  candidateId?: string;
  note?: string;
}

async function recordIntentDecision(
  payload: IntentDecisionInputPayload, target?: TargetAddress | null): Promise<ApiResponse<IntentDecisionResultData>> {
  return request<IntentDecisionResultData>(
    '/api/intent-decisions',
    {
      target: target ?? undefined,
      method: 'POST',
      body: JSON.stringify(payload),
    },
    validateIntentDecisionResult,
  );
}

async function listIntentDecisionsByPainId(
  painId: string, target?: TargetAddress | null): Promise<ApiResponse<IntentDecisionRecordData[]>> {
  return request<IntentDecisionRecordData[]>(
    `/api/intent-decisions?painId=${encodeURIComponent(painId)}`, { target: target ?? undefined },
    validateIntentDecisionList,
  );
}

async function listIntentDecisionsByTaskId(
  taskId: string, target?: TargetAddress | null): Promise<ApiResponse<IntentDecisionRecordData[]>> {
  return request<IntentDecisionRecordData[]>(
    `/api/intent-decisions?taskId=${encodeURIComponent(taskId)}`, { target: target ?? undefined },
    validateIntentDecisionList,
  );
}

async function fetchIntentDecisionSummary(): Promise<ApiResponse<IntentDecisionSummaryData>> {
  return request<IntentDecisionSummaryData>(
    '/api/intent-decisions/summary',
    undefined,
    validateIntentDecisionSummary,
  );
}

// ── Intent Decision Follow-up (PRI-471) ──────────────────────────────────────

/**
 * Payload for dispatching a governed follow-up action after an Owner decision
 * has been persisted (SPEC §22.1.4).
 *
 * - `link_candidate`: link an existing principle candidate to this decision.
 *   `candidateId` is required.
 * - `guide_rulehost`: get CLI guidance for promoting to RuleHost. No DB write.
 * - `generate_patch_proposal`: generate a read-only Intent Patch Proposal.
 *
 * The server validates `type` and `candidateId` (when required); the frontend
 * trusts the server to fail loud on invalid input (Rule 3).
 */
export interface FollowUpPayload {
  type: 'link_candidate' | 'guide_rulehost' | 'generate_patch_proposal';
  candidateId?: string;
}

async function dispatchFollowUp(
  decisionId: string,
  payload: FollowUpPayload, target?: TargetAddress | null): Promise<ApiResponse<FollowUpResponseData>> {
  return request<FollowUpResponseData>(
    `/api/intent-decisions/${encodeURIComponent(decisionId)}/follow-up`,
    {
      target: target ?? undefined,
      method: 'POST',
      body: JSON.stringify(payload),
    },
    validateFollowUpResponse,
  );
}


// ── Exports ───────────────────────────────────────────────────────────────────

export {
  request,
  approveApproval,
  rejectApproval,
  editApproval,
  fetchPrinciples,
  fetchCorePrinciples,
  fetchPrincipleDetail,
  fetchPrincipleGovernance,
  fetchOwnerDecisionView,
  fetchOwnerDecisionInbox,
  fetchOwnerDecisionLibrary,
  fetchPrincipleTrajectory,
  archivePrinciple,
  unarchivePrinciple,
  createFeedbackReport,
  listFeedbackReports,
  getFeedbackReport,
  deleteFeedbackReport,
  // Feedback submit ladder (Slice 3, spec §8)
  fetchFeedbackChannels,
  submitFeedbackReport,
  markFeedbackReportSent,
  fetchConfigSummary,
  fetchConfigCatalog,
  updateAgentBinding,
  updateDefaultRuntime,
  updateFallbackRuntimeProfiles,
  createRuntimeProfile,
  updateRuntimeProfile,
  deleteRuntimeProfile,
  fetchProviderCatalog,
  fetchProviderCredentialStatus,
  saveProviderCredential,
  deleteProviderCredential,
  testProviderConnection,
  fetchAgentReadiness,
  patchFeatureFlag,
  fetchOutputLanguage,
  updateOutputLanguage,
  fetchAdaptiveActivation,
  updateAdaptiveActivation,
  fetchWorkspaces,
  addWorkspace,
  removeWorkspace,
  syncWorkspace,
  fetchGovernanceQueue,
  fetchGovernanceExperience,
  recoverFailedTask,
  fetchRecoveryPlan,
  fetchFailedTaskDetail,
  fetchOwnerDecisions,
  resolveOwnerDecision,
  fetchApprovalsGrouped,
  fetchAllActivations,
  disableActivation,
  proposePromptRevision,
  fetchRuleCodeOwnerReview,
  ruleCodeDecision,
  pauseAllRuleCode,
  releaseRuleCodePause,
  fetchLifecycleMetrics,
  fetchUpdateStatus,
  fetchUpdateHistory,
  pruneUpdateHistory,
  applyFullUpdate,
  fetchUpdateRecovery,
  fetchUpdateTransaction,
  fetchEvidenceChain,
  fetchAssistantTurn,
  fetchIntentSummary,
  fetchIntentContent,
  createIntentTemplate,
  saveIntentContent,
  fetchIntentVersions,
  generateIntentDraft,
  fetchIntentProposals,
  dismissIntentProposal,
  applyIntentProposal,
  rollbackIntentVersion,
  escalateIntentToRulehost,
  recordIntentDecision,
  listIntentDecisionsByPainId,
  listIntentDecisionsByTaskId,
  fetchIntentDecisionSummary,
  dispatchFollowUp,
};

export type { DesignGateAction, DesignGateDecision, DesignGateDeclaration, DesignGateScope };

// ── Type re-exports (consumer-facing aliases) ─────────────────────────────────
// These types are imported by page components. They are defined in validators.ts
// and re-exported here under both the canonical name and the consumer-facing alias.

export type {
  FeedbackReportData,
  FeedbackDraftSummaryData,
  FeedbackDraftEnvelopeData,
  FeedbackChannelsData,
  FeedbackSubmitResultData,
  DeleteEnvelopeData,
  WorkspaceEntryData,
  RemovedEnvelopeData,
  SyncResultData,
  ConfigSummaryData,
  ConfigCatalogData,
  AgentBindingUpdateData,
  DefaultRuntimeUpdateData,
  FallbackRuntimeProfilesUpdateData,
  RuntimeProfileMutationData,
  ReadinessCheckData,
  FeatureFlagUpdateData,
  OutputLanguageData,
  GovernanceQueueData,
  RecoveryResultData,
  ActivationsData,
  DisableActivationData,
  RuleCodeOwnerReviewData,
  RuleCodeMutationData,
  FailedTaskDetailData,
  LifecycleMetricsData,
  UpdateStatusData,
  UpdateHistoryData,
  UpdateHistoryPruneResultData,
  ApplyUpdateResultData,
  UpdateRecoveryData,
  UpdateTransactionProgress,
  ApprovalRecordData,
  PrinciplesListData,
  CorePrinciplesData,
  CorePrincipleData,
  ApprovalsGroupedData,
  EvidenceChainData,
  EvidenceChainRecordData,
  EvidenceChainStateData,
  TrajectoryData,
  TrajectoryStageData,
  IntentSummaryData,
  IntentSectionsData,
  IntentDocWarningData,
  IntentDecisionRecordData,
  IntentDecisionResultData,
  IntentDecisionSummaryData,
  FollowUpResponseData,
  LinkCandidateFollowUpData,
  GuideRulehostFollowUpData,
  GeneratePatchProposalFollowUpData,
  IntentVersionEntry,
  IntentVersionData,
  IntentDraftData,
  IntentProposalsData,
  IntentProposalItemData,
  IntentProposalActionData,
  IntentEscalateRulehostData,
  SlowLayerCooldownData,
  RulehostEscalationCandidateData,
} from "./utils/validators.js";

// Consumer-facing type aliases (old names that pages import)
export type { ActivationRecordData as ActivationRecord } from "./utils/validators.js";
export type { OwnerDecisionInboxData, OwnerDecisionLibraryData } from "./utils/validators.js";
export type { ApprovalRecordData as ApprovalRecord } from "./utils/validators.js";
export type { WorkspaceEntryData as WorkspaceEntry } from "./utils/validators.js";
export type { PrincipleListItemData as PrincipleListItem } from "./utils/validators.js";
export type { StagnationSignalData as StagnationSignal } from "./utils/validators.js";
export type { DegradedSignalData as DegradedSignal } from "./utils/validators.js";
export type { ApprovalGroupData as ApprovalGroup } from "./utils/validators.js";
export type { LifecycleAdherenceData as LifecycleAdherence } from "./utils/validators.js";
export type { LifecycleRuleMetricData as LifecycleRuleMetric } from "./utils/validators.js";
export type { RedactedRuntimeProfileSummaryData as RedactedRuntimeProfileSummary } from "./utils/validators.js";
export type { ProviderPresetData as ProviderPreset, ProviderModelPresetData as ProviderModelPreset } from "./utils/validators.js";
export type { CredentialStatusData as CredentialStatus, ConnectionProbeData as ConnectionProbe } from "./utils/validators.js";
export type { RedactedFeatureSummaryData as RedactedFeatureSummary } from "./utils/validators.js";
export type { RedactedAgentSummaryData as RedactedAgentSummary } from "./utils/validators.js";
export type { UpdateHistoryEntryData as UpdateHistoryEntry } from "./utils/validators.js";
export type { ReadinessStatus } from "./utils/validators.js";
export type { OwnerIdentityViewData, OwnerIdentityRegisterData, OwnerIdentityUnregisterData } from "./utils/validators.js";
export type { ConfigSource } from "./utils/validators.js";

// PrincipleDetail and PrincipleDetailData are deeply nested types
// used only by PrincipleDetailPage. They are not validated at the API level
// (fetchPrincipleDetail returns unknown). Define them locally for the page.
// PrincipleDetail represents the validated principle data used by PrincipleDetailPage.
// The page's own validatePrincipleDetail() handles runtime validation and
// normalizes the API response into this shape.
export interface PrincipleDetail {
  id: string;
  text: string;
  triggerPattern: string;
  action: string;
  status: string;
  priority: string;
  scope: string;
  domain: string | null;
  evaluability: string;
  valueScore: number;
  adherenceRate: number;
  painPreventedCount: number;
  ruleCount: number;
  conflictsWith: string[];
  supersedes: string[] | null;
  coreAxiom: string | null;
  createdAt: string;
  updatedAt: string;
  channels: string[];
  confidence: number | undefined;
  rules: unknown[];
  painIds: string[];
  derivedFromPainIds: string[];
  [key: string]: unknown;
}

export interface PrincipleDetailRule {
  ruleId: string;
  condition: string;
  action: string;
  scope: string;
}

export interface PrincipleDetailData {
  principle: PrincipleDetail;
}


// Verbatim facade re-exports preserving the full ui/api.ts public surface (PRI-1359 P2-5).
export * from './api-receipts-audit.js';
export * from './api-design-gate.js';
export * from './api-examiner.js';
export * from './api-pain-perception.js';

export async function fetchRulePolicyOverview(): Promise<ApiResponse<unknown>> {
  return request<unknown>('/api/rule-policy/overview', undefined, (raw) => (isPlainRecord(raw) ? raw : null));
}

export async function fetchRuleActivitySummary(): Promise<ApiResponse<unknown>> {
  return request<unknown>('/api/rule-policy/activity', undefined, (raw) => (isPlainRecord(raw) ? raw : null));
}

export async function mutateRulePolicy(path: string, body: Record<string, unknown>): Promise<ApiResponse<unknown>> {
  return request<unknown>(`/api/rule-policy${path}`, { method: 'POST', body: JSON.stringify(body) }, (raw) => (isPlainRecord(raw) ? raw : null));
}
