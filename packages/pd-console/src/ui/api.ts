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
  validateErrorResponse,
  validateHeaders,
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
  RuleCodeOwnerReviewData,
  RuleCodeMutationData,
  AdaptiveActivationViewData,
  AdaptiveActivationHostData,
} from "./utils/validators.js";
// ── Auth ──────────────────────────────────────────────────────────────────────

// The Console has no credential. Remove any token a previous version left in
// this browser (localStorage primary, sessionStorage legacy migration source)
// so a dead secret does not linger on disk. Silent and idempotent.
try {
  globalThis.localStorage?.removeItem("pd_token");
  globalThis.sessionStorage?.removeItem("pd_token");
} catch {
  // Storage can be blocked (private mode / policy); nothing to clean then.
}

/**
 * Send a request to the Console API.
 *
 * Two overloads:
 * 1. request(path, options?) → ApiResponse<unknown>
 *    For endpoints without a runtime validator (health checks, etc.).
 *    The caller receives unvalidated data and must not assume a specific shape.
 *
 * 2. request<T>(path, options, validate) → ApiResponse<T>
 *    For endpoints with a runtime validator. The validator is applied to the
 *    raw response; if validation fails, returns an error envelope instead.
 */
function request(
  path: string,
  options?: RequestInit,
): Promise<ApiResponse<unknown>>;
function request<T>(
  path: string,
  options: RequestInit | undefined,
  validate: (value: unknown) => T | null,
): Promise<ApiResponse<T>>;
async function request<T = unknown>(
  path: string,
  options?: RequestInit,
  validate?: (value: unknown) => T | null,
): Promise<ApiResponse<T>> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };

  try {
    const response = await fetch(path, {
      ...options,
      headers: {
        ...headers,
        ...(validateHeaders(options?.headers) ?? {}),
      },
    });

    if (!response.ok) {
      let errorMessage = `HTTP ${response.status}`;
      let errorCode: string | undefined;
      let nextAction: string | undefined;
      let reason: string | undefined;
      try {
        const raw = await response.json();
        const parsed = validateErrorResponse(raw);
        if (parsed) {
          if (parsed.message) {
            errorMessage = parsed.message;
          } else if (parsed.error) {
            errorMessage = parsed.error;
          }
          // The human-readable message and the stable machine code are
          // separate facts: keep the code so callers can branch on it
          // (e.g. report_not_generated) without string-matching prose.
          if (parsed.error) {
            ({ error: errorCode } = parsed);
          }
          if (parsed.reason) {
            ({ reason } = parsed);
          }
          if (parsed.nextAction) {
            ({ nextAction } = parsed);
          }
        }
      } catch {
        // ignore parse errors
      }
      return { success: false, error: errorMessage, code: errorCode, reason, nextAction, status: response.status };
    }

    const raw = await response.json();
    const apiData = (raw && typeof raw === "object" && Object.hasOwn(raw, "success") && Object.hasOwn(raw, "data"))
      ? (raw as { data: unknown }).data
      : raw;

    if (validate) {
      const validated = validate(apiData);
      if (validated !== null) {
        return { success: true, data: validated };
      }
      return {
        success: false,
        error: "Response validation failed: unexpected data shape from server",
        nextAction: "Try refreshing the page. If the problem persists, report it.",
      };
    }

    // No validator provided — returns ApiResponse<unknown>.
    // The caller must not assume a specific data shape.
    return { success: true, data: apiData };
  } catch (err) {
    return {
      success: false,
      error: err instanceof Error ? err.message : "Network error",
    };
  }
}

// ── Workspaces ────────────────────────────────────────────────────────────────

export function fetchRuleBindingQueue(): Promise<ApiResponse<RuleBindingQueueView>> {
  return request('/api/governance/rule-candidate-bindings', undefined, validateBindingQueue);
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
async function fetchPrincipleDetail(principleId: string): Promise<ApiResponse<unknown>> {
  return request(`/api/principles/${encodeURIComponent(principleId)}`);
}

async function fetchPrincipleGovernance(principleId: string): Promise<ApiResponse<OwnerGovernanceView>> {
  return request<OwnerGovernanceView>(`/api/principles/${encodeURIComponent(principleId)}/governance`, undefined, validateOwnerGovernanceView);
}

// Owner Decision Experience v1 (SPEC §15): canonical Owner-facing decision
// projection for the Detail first layer + compact Inbox. Read-only.
async function fetchOwnerDecisionView(principleId: string): Promise<ApiResponse<OwnerDecisionViewCore>> {
  return request<OwnerDecisionViewCore>(`/api/principles/${encodeURIComponent(principleId)}/owner-decision-view`, undefined, validateOwnerDecisionViewCore);
}

async function fetchOwnerDecisionInbox(): Promise<ApiResponse<OwnerDecisionInboxData>> {
  return request<OwnerDecisionInboxData>('/api/principles/owner-decision-inbox', undefined, validateOwnerDecisionInbox);
}

async function fetchOwnerDecisionLibrary(): Promise<ApiResponse<OwnerDecisionLibraryData>> {
  return request<OwnerDecisionLibraryData>('/api/principles/owner-decision-library', undefined, validateOwnerDecisionLibrary);
}

async function archivePrinciple(principleId: string): Promise<ApiResponse<unknown>> {
  return request(`/api/principles/${encodeURIComponent(principleId)}/archive`, {
    method: "POST",
  });
}

async function unarchivePrinciple(principleId: string): Promise<ApiResponse<unknown>> {
  return request(`/api/principles/${encodeURIComponent(principleId)}/unarchive`, {
    method: "POST",
  });
}

// ── Principle Trajectory ──────────────────────────────────────────────────────

async function fetchPrincipleTrajectory(principleId: string): Promise<ApiResponse<TrajectoryData>> {
  return request<TrajectoryData>(`/api/principles/${encodeURIComponent(principleId)}/trajectory`, undefined, validateTrajectoryData);
}

// ── Principle Receipts (PRI-533) ──────────────────────────────────────────────

export interface ReceiptEventData {
  kind: "rule_blocked" | "auto_correct_applied" | "self_reported" | "prompt_injected";
  level: "effect" | "presence";
  sessionId: string | null;
  toolName: string | null;
  filePath: string | null;
  digest: string | null;
  createdAt: string;
}

export interface PrincipleReceiptsData {
  status: "ok" | "degraded";
  reason?: string;
  nextAction?: string;
  principleId: string;
  effectCount: number;
  presenceCount: number;
  lastEffectAt: string | null;
  events: ReceiptEventData[];
  coverage: ReceiptEvidenceCoverageData;
}

export interface ReceiptCountEntryData {
  principleId: string;
  effectCount: number;
  presenceCount: number;
  lastEffectAt: string | null;
}

export interface ReceiptCountsData {
  status: "ok" | "degraded";
  reason?: string;
  nextAction?: string;
  counts: ReceiptCountEntryData[];
  coverage: ReceiptEvidenceCoverageData;
}

// ── Receipt evidence coverage disclosure (PRI-590) ────────────────────────────

export type ReceiptSourceStatusData = "available" | "disabled" | "unavailable";
export type ReceiptValidationStatusData = "valid" | "partial" | "malformed";

export interface ReceiptEvidenceCoverageData {
  sourceStatus: ReceiptSourceStatusData;
  validationStatus: ReceiptValidationStatusData;
  observedFrom: string | null;
  asOf: string;
  retentionPolicyDays: number;
  reasonCode?: string;
  nextActionCode?: string;
}

const RECEIPT_SOURCE_STATUSES = new Set(["available", "disabled", "unavailable"]);
const RECEIPT_VALIDATION_STATUSES = new Set(["valid", "partial", "malformed"]);

function validateReceiptCoverage(value: unknown): ReceiptEvidenceCoverageData | null {
  if (typeof value !== "object" || value === null) return null;
  const rec = value as Record<string, unknown>;
  if (typeof rec.sourceStatus !== "string" || !RECEIPT_SOURCE_STATUSES.has(rec.sourceStatus)) return null;
  if (typeof rec.validationStatus !== "string" || !RECEIPT_VALIDATION_STATUSES.has(rec.validationStatus)) return null;
  if (rec.observedFrom !== null && typeof rec.observedFrom !== "string") return null;
  if (typeof rec.asOf !== "string") return null;
  if (typeof rec.retentionPolicyDays !== "number") return null;
  return {
    sourceStatus: rec.sourceStatus as ReceiptSourceStatusData,
    validationStatus: rec.validationStatus as ReceiptValidationStatusData,
    observedFrom: rec.observedFrom,
    asOf: rec.asOf,
    retentionPolicyDays: rec.retentionPolicyDays,
    ...(typeof rec.reasonCode === "string" ? { reasonCode: rec.reasonCode } : {}),
    ...(typeof rec.nextActionCode === "string" ? { nextActionCode: rec.nextActionCode } : {}),
  };
}

const RECEIPT_KINDS = new Set(["rule_blocked", "auto_correct_applied", "self_reported", "prompt_injected"]);

function validateReceiptEvent(value: unknown): ReceiptEventData | null {
  if (typeof value !== "object" || value === null) return null;
  const rec = value as Record<string, unknown>;
  if (typeof rec.kind !== "string" || !RECEIPT_KINDS.has(rec.kind)) return null;
  if (rec.level !== "effect" && rec.level !== "presence") return null;
  if (typeof rec.createdAt !== "string") return null;
  const asStr = (v: unknown): string | null => (typeof v === "string" && v.length > 0 ? v : null);
  return {
    kind: rec.kind as ReceiptEventData["kind"],
    level: rec.level,
    sessionId: asStr(rec.sessionId),
    toolName: asStr(rec.toolName),
    filePath: asStr(rec.filePath),
    digest: asStr(rec.digest),
    createdAt: rec.createdAt,
  };
}

function validatePrincipleReceipts(data: unknown): PrincipleReceiptsData | null {
  if (typeof data !== "object" || data === null) return null;
  const rec = data as Record<string, unknown>;
  if (typeof rec.principleId !== "string") return null;
  // PRI-590: coverage is a required field of the receipt contract — a missing
  // or malformed block means server/client contract skew; reject loudly.
  const coverage = validateReceiptCoverage(rec.coverage);
  if (coverage === null) return null;
  const events: ReceiptEventData[] = [];
  if (Array.isArray(rec.events)) {
    for (const item of rec.events) {
      const event = validateReceiptEvent(item);
      if (event) events.push(event);
    }
  }
  return {
    status: rec.status === "ok" ? "ok" : "degraded",
    reason: typeof rec.reason === "string" ? rec.reason : undefined,
    nextAction: typeof rec.nextAction === "string" ? rec.nextAction : undefined,
    principleId: rec.principleId,
    effectCount: typeof rec.effectCount === "number" ? rec.effectCount : 0,
    presenceCount: typeof rec.presenceCount === "number" ? rec.presenceCount : 0,
    lastEffectAt: typeof rec.lastEffectAt === "string" ? rec.lastEffectAt : null,
    events,
    coverage,
  };
}

function validateReceiptCounts(data: unknown): ReceiptCountsData | null {
  if (typeof data !== "object" || data === null) return null;
  const rec = data as Record<string, unknown>;
  const coverage = validateReceiptCoverage(rec.coverage);
  if (coverage === null) return null;
  const counts: ReceiptCountEntryData[] = [];
  if (Array.isArray(rec.counts)) {
    for (const item of rec.counts) {
      if (typeof item !== "object" || item === null) continue;
      const entry = item as Record<string, unknown>;
      if (typeof entry.principleId !== "string") continue;
      counts.push({
        principleId: entry.principleId,
        effectCount: typeof entry.effectCount === "number" ? entry.effectCount : 0,
        presenceCount: typeof entry.presenceCount === "number" ? entry.presenceCount : 0,
        lastEffectAt: typeof entry.lastEffectAt === "string" ? entry.lastEffectAt : null,
      });
    }
  }
  return {
    status: rec.status === "ok" ? "ok" : "degraded",
    reason: typeof rec.reason === "string" ? rec.reason : undefined,
    nextAction: typeof rec.nextAction === "string" ? rec.nextAction : undefined,
    counts,
    coverage,
  };
}

async function fetchPrincipleReceipts(principleId: string): Promise<ApiResponse<PrincipleReceiptsData>> {
  return request<PrincipleReceiptsData>(`/api/receipts/principles/${encodeURIComponent(principleId)}`, undefined, validatePrincipleReceipts);
}

async function fetchReceiptCounts(): Promise<ApiResponse<ReceiptCountsData>> {
  return request<ReceiptCountsData>("/api/receipts/counts", undefined, validateReceiptCounts);
}

// ── Intervention Evidence Audit (PD v2 Phase 1, ADR-0027) ────────────────────

export interface EvidenceAuditRecordData {
  evidenceId: string;
  kind: "delivery" | "application" | "behavior_episode" | "effect" | "outcome";
  observationKey: string;
  recordedAt: string;
  occurredAt?: string;
  principleId?: string;
  activationId?: string;
  episodeKey?: string;
  effectKey?: string;
  associationStatus: "linked" | "pending_association";
  sourceStatus?: "unknown";
  contentRedactedAt?: string;
  contentReference?: { principleId: string; resolution: "resolved" | "revision_reference_unresolved"; payloadDigest?: string; artifactId?: string; version?: string; approvalRef?: string };
  activationReference?: { activationId: string; sourceSnapshotDigest: string; activatedAt?: string; idempotencyKey?: string; artifactId?: string; channel?: string };
  nativeLineage: string[];
  summary: string;
  detail: string;
}

export interface EvidenceAuditCapabilityData {
  hostKind: "openclaw" | "codex" | "workbuddy";
  capability: string;
  status: "supported" | "unsupported" | "unknown";
  adapterVersion: string;
  channel: string;
  note?: string;
}

export interface EvidenceAuditData {
  status: "ok" | "degraded";
  reason?: string;
  nextAction?: string;
  deliveries: EvidenceAuditRecordData[];
  applications: EvidenceAuditRecordData[];
  episodes: EvidenceAuditRecordData[];
  effects: EvidenceAuditRecordData[];
  outcomes: EvidenceAuditRecordData[];
  pages: Record<"delivery" | "application" | "behavior_episode" | "effect" | "outcome", { hasMore: boolean; nextCursor: { recordedAt: string; evidenceId: string } | null }>;
  unresolvedReferences: { evidenceId: string; missingKey: string; field: string }[];
  capabilityDeclarations: EvidenceAuditCapabilityData[];
  coverage: ReceiptEvidenceCoverageData;
}

const EVIDENCE_RECORD_KINDS = new Set(["delivery", "application", "behavior_episode", "effect", "outcome"]);

function isValidEvidenceDate(value: string): boolean {
  const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,3}))?Z$/.exec(value);
  return match !== null && Number.isFinite(Date.parse(value))
    && new Date(Date.parse(value)).toISOString() === `${match[1]}.${(match[2] ?? '').padEnd(3, '0')}Z`;
}

/**
 * Human-readable one-liner per record — derived from the payload union on the
 * client WITHOUT importing the server contract (the wire format is validated
 * field-by-field here, rc-1 style).
 */
function evidenceRecordSummary(record: Record<string, unknown>): { summary: string; detail: string } | null {
  const payload = typeof record.payload === "object" && record.payload !== null
    ? record.payload as Record<string, unknown>
    : null;
  if (payload === null) return null;
  const { kind } = record;
  if (kind === "delivery") {
    return {
      summary: `${String(payload.confirmation ?? "?")} / ${String(payload.outcome ?? "?")}`,
      detail: `target: ${String(payload.targetKind ?? "?")}${typeof payload.failureReason === "string" ? ` — ${payload.failureReason}` : ""}`,
    };
  }
  if (kind === "application") {
    return {
      summary: String(payload.proofMethod ?? "?"),
      detail: String(payload.action ?? "?") + (typeof payload.claimText === "string" ? ` — ${payload.claimText}` : ""),
    };
  }
  if (kind === "behavior_episode") {
    return {
      summary: String(payload.status ?? "?"),
      detail: String(payload.actionSummary ?? "?") + (typeof payload.resultSummary === "string" ? ` → ${payload.resultSummary}` : ""),
    };
  }
  if (kind === "effect") {
    return {
      summary: String(payload.status ?? "?"),
      detail: String(payload.observationSummary ?? "?"),
    };
  }
  return {
    summary: String(payload.outcomeSource ?? "?"),
    detail: String(payload.observationSummary ?? "?"),
  };
}

function validateEvidenceAuditRecord(value: unknown): EvidenceAuditRecordData | null {
  if (typeof value !== "object" || value === null) return null;
  const rec = value as Record<string, unknown>;
  if (typeof rec.evidenceId !== "string" || rec.evidenceId.length === 0 || rec.evidenceId.length > 256) return null;
  if (typeof rec.kind !== "string" || !EVIDENCE_RECORD_KINDS.has(rec.kind)) return null;
  if (typeof rec.observationKey !== "string" || rec.observationKey.length === 0 || rec.observationKey.length > 256
    || typeof rec.recordedAt !== "string" || !isValidEvidenceDate(rec.recordedAt)
    || (rec.occurredAt !== undefined && (typeof rec.occurredAt !== "string" || !isValidEvidenceDate(rec.occurredAt)))
    || (rec.associationStatus !== "linked" && rec.associationStatus !== "pending_association")
    || (rec.sourceStatus !== undefined && rec.sourceStatus !== "unknown")
    || (rec.contentRedactedAt !== undefined && (typeof rec.contentRedactedAt !== "string" || !isValidEvidenceDate(rec.contentRedactedAt)))) return null;
  const native = typeof rec.nativeRefs === "object" && rec.nativeRefs !== null ? rec.nativeRefs as Record<string, unknown> : null;
  if (!native || (native.hostKind !== "openclaw" && native.hostKind !== "codex")
    || ["sessionId", "runId", "turnId", "toolCallId", "toolName", "rolloutIdentity"].some((key) => Object.hasOwn(native, key)
      && (typeof native[key] !== "string" || native[key].length === 0 || native[key].length > 256))) return null;
  const hasContentRef = Object.hasOwn(rec, "contentRef");
  const contentRef = typeof rec.contentRef === "object" && rec.contentRef !== null && !Array.isArray(rec.contentRef) ? rec.contentRef as Record<string, unknown> : null;
  if (hasContentRef && contentRef === null) return null;
  if (contentRef && (typeof contentRef.principleId !== "string" || contentRef.principleId.length === 0 || contentRef.principleId.length > 256
    || (contentRef.resolution !== "resolved" && contentRef.resolution !== "revision_reference_unresolved")
    || (contentRef.payloadDigest !== undefined && (typeof contentRef.payloadDigest !== "string" || !/^sha256:[a-f0-9]{64}$/.test(contentRef.payloadDigest)))
    || (contentRef.resolution === "resolved" && typeof contentRef.payloadDigest !== "string")
    || (typeof rec.principleId === "string" && contentRef.principleId !== rec.principleId)
    || ["artifactId", "version", "approvalRef"].some((key) => Object.hasOwn(contentRef, key)
      && (typeof contentRef[key] !== "string" || contentRef[key].length === 0 || contentRef[key].length > 256)))) return null;
  const hasActivationRef = Object.hasOwn(rec, "activationRef");
  const activationRef = typeof rec.activationRef === "object" && rec.activationRef !== null && !Array.isArray(rec.activationRef) ? rec.activationRef as Record<string, unknown> : null;
  if (hasActivationRef && activationRef === null) return null;
  if (activationRef && (typeof activationRef.activationId !== "string"
    || activationRef.activationId.length === 0 || activationRef.activationId.length > 256
    || typeof activationRef.sourceSnapshotDigest !== "string"
    || !/^sha256:[a-f0-9]{64}$/.test(activationRef.sourceSnapshotDigest)
    || activationRef.activationId !== rec.activationId
    || (activationRef.activatedAt !== undefined && (typeof activationRef.activatedAt !== "string" || !isValidEvidenceDate(activationRef.activatedAt)))
    || ["idempotencyKey", "artifactId", "channel"].some((key) => Object.hasOwn(activationRef, key)
      && (typeof activationRef[key] !== "string" || activationRef[key].length === 0 || activationRef[key].length > 256)))) return null;
  if (contentRef && activationRef && typeof contentRef.artifactId === "string" && typeof activationRef.artifactId === "string"
    && contentRef.artifactId !== activationRef.artifactId) return null;
  if (contentRef && activationRef && typeof rec.occurredAt === "string" && typeof activationRef.activatedAt === "string"
    && Date.parse(activationRef.activatedAt) > Date.parse(rec.occurredAt)) return null;
  const summaryPair = evidenceRecordSummary(rec);
  if (summaryPair === null) return null;
  return {
    evidenceId: rec.evidenceId,
    kind: rec.kind as EvidenceAuditRecordData["kind"],
    observationKey: rec.observationKey,
    recordedAt: rec.recordedAt,
    occurredAt: typeof rec.occurredAt === "string" ? rec.occurredAt : undefined,
    principleId: typeof rec.principleId === "string" ? rec.principleId : undefined,
    activationId: typeof rec.activationId === "string" ? rec.activationId : undefined,
    episodeKey: typeof rec.episodeKey === "string" ? rec.episodeKey : undefined,
    effectKey: typeof rec.effectKey === "string" ? rec.effectKey : undefined,
    associationStatus: rec.associationStatus,
    ...(rec.sourceStatus === "unknown" ? { sourceStatus: "unknown" as const } : {}),
    ...(typeof rec.contentRedactedAt === "string" ? { contentRedactedAt: rec.contentRedactedAt } : {}),
    ...(contentRef ? { contentReference: {
      principleId: String(contentRef.principleId), resolution: contentRef.resolution as "resolved" | "revision_reference_unresolved",
      ...(typeof contentRef.payloadDigest === "string" ? { payloadDigest: contentRef.payloadDigest } : {}),
      ...(typeof contentRef.artifactId === "string" ? { artifactId: contentRef.artifactId } : {}),
      ...(typeof contentRef.version === "string" ? { version: contentRef.version } : {}),
      ...(typeof contentRef.approvalRef === "string" ? { approvalRef: contentRef.approvalRef } : {}),
    } } : {}),
    ...(activationRef ? { activationReference: {
      activationId: String(activationRef.activationId), sourceSnapshotDigest: String(activationRef.sourceSnapshotDigest),
      ...(typeof activationRef.activatedAt === "string" ? { activatedAt: activationRef.activatedAt } : {}),
      ...(typeof activationRef.idempotencyKey === "string" ? { idempotencyKey: activationRef.idempotencyKey } : {}),
      ...(typeof activationRef.artifactId === "string" ? { artifactId: activationRef.artifactId } : {}),
      ...(typeof activationRef.channel === "string" ? { channel: activationRef.channel } : {}),
    } } : {}),
    nativeLineage: [`hostKind=${native.hostKind}`, ...Object.entries(native).filter(([key, entry]) => key !== "hostKind" && typeof entry === "string").map(([key, entry]) => `${key}=${String(entry)}`)].slice(0, 7),
    summary: summaryPair.summary,
    detail: summaryPair.detail,
  };
}

function validateEvidenceAudit(data: unknown): EvidenceAuditData | null {
  if (typeof data !== "object" || data === null) return null;
  const rec = data as Record<string, unknown>;
  const coverage = validateReceiptCoverage(rec.coverage);
  if (coverage === null) return null;
  const pageKinds = ["delivery", "application", "behavior_episode", "effect", "outcome"] as const;
  const pages = {} as EvidenceAuditData["pages"];
  if (typeof rec.pages !== "object" || rec.pages === null) return null;
  const rawPages = rec.pages as Record<string, unknown>;
  for (const kind of pageKinds) {
    const raw = rawPages[kind];
    if (typeof raw !== "object" || raw === null) return null;
    const page = raw as Record<string, unknown>;
    if (typeof page.hasMore !== "boolean") return null;
    let nextCursor: EvidenceAuditData["pages"][typeof kind]["nextCursor"] = null;
    if (page.nextCursor !== null) {
      if (typeof page.nextCursor !== "object" || page.nextCursor === null) return null;
      const cursor = page.nextCursor as Record<string, unknown>;
      if (typeof cursor.recordedAt !== "string" || typeof cursor.evidenceId !== "string") return null;
      nextCursor = { recordedAt: cursor.recordedAt, evidenceId: cursor.evidenceId };
    }
    pages[kind] = { hasMore: page.hasMore, nextCursor };
  }
  const sections = {} as Record<string, EvidenceAuditRecordData[]>;
  for (const field of ["deliveries", "applications", "episodes", "effects", "outcomes"] as const) {
    const list: EvidenceAuditRecordData[] = [];
    if (!Array.isArray(rec[field])) return null;
    for (const item of rec[field]) {
      const record = validateEvidenceAuditRecord(item);
      if (!record) return null;
      list.push(record);
    }
    sections[field] = list;
  }
  const unresolved: EvidenceAuditData["unresolvedReferences"] = [];
  if (Array.isArray(rec.unresolvedReferences)) {
    for (const item of rec.unresolvedReferences) {
      if (typeof item !== "object" || item === null) continue;
      const entry = item as Record<string, unknown>;
      if (typeof entry.evidenceId === "string" && typeof entry.missingKey === "string" && typeof entry.field === "string") {
        unresolved.push({ evidenceId: entry.evidenceId, missingKey: entry.missingKey, field: entry.field });
      }
    }
  }
  const capabilities: EvidenceAuditCapabilityData[] = [];
  if (Array.isArray(rec.capabilityDeclarations)) {
    for (const item of rec.capabilityDeclarations) {
      if (typeof item !== "object" || item === null) continue;
      const cap = item as Record<string, unknown>;
      if (cap.hostKind !== "openclaw" && cap.hostKind !== "codex") continue;
      if (cap.status !== "supported" && cap.status !== "unsupported" && cap.status !== "unknown") continue;
      if (typeof cap.capability !== "string" || typeof cap.adapterVersion !== "string" || typeof cap.channel !== "string") continue;
      capabilities.push({
        hostKind: cap.hostKind,
        capability: cap.capability,
        status: cap.status,
        adapterVersion: cap.adapterVersion,
        channel: cap.channel,
        ...(typeof cap.note === "string" ? { note: cap.note } : {}),
      });
    }
  }
  return {
    status: rec.status === "ok" ? "ok" : "degraded",
    reason: typeof rec.reason === "string" ? rec.reason : undefined,
    nextAction: typeof rec.nextAction === "string" ? rec.nextAction : undefined,
    deliveries: sections.deliveries ?? [],
    applications: sections.applications ?? [],
    episodes: sections.episodes ?? [],
    effects: sections.effects ?? [],
    outcomes: sections.outcomes ?? [],
    pages,
    unresolvedReferences: unresolved,
    capabilityDeclarations: capabilities,
    coverage,
  };
}

async function fetchEvidenceAudit(
  selectorType: "principle" | "activation" | "episode" | "effect",
  id: string,
  cursor?: { kind: EvidenceAuditRecordData["kind"]; after: { recordedAt: string; evidenceId: string } },
): Promise<ApiResponse<EvidenceAuditData>> {
  const query = new URLSearchParams({ type: selectorType, id });
  if (cursor) {
    query.set("afterKind", cursor.kind);
    query.set("afterRecordedAt", cursor.after.recordedAt);
    query.set("afterEvidenceId", cursor.after.evidenceId);
  }
  return request<EvidenceAuditData>(
    `/api/receipts/evidence-audit?${query.toString()}`,
    undefined,
    validateEvidenceAudit,
  );
}

export function fetchApprovalReview(approvalId: string): Promise<ApiResponse<ApprovalReviewData>> {
  return request('/api/approvals/' + encodeURIComponent(approvalId), undefined, validateApprovalReview);
}

import { validateBrief, type BriefResponse } from '../shared/owner-brief.js';
export function fetchApprovalBrief(id:string) {
  return request<BriefResponse>('/api/approvals/' + encodeURIComponent(id) + '/brief', undefined, validateBrief);
}

// ── Approvals ─────────────────────────────────────────────────────────────────

async function approveApproval(approvalId: string, note?: string, options?: { briefReceipt?: string; expectedReview?: ApprovalReviewGuard; targetHost?: 'openclaw' | 'codex' | 'workbuddy'; intentReviewed?: boolean; reviewedArtifactId?: string }): Promise<ApiResponse<ApprovalRecordData>> {
  return request<ApprovalRecordData>('/api/approvals/' + encodeURIComponent(approvalId) + '/approve', {
    method: 'POST',
    body: JSON.stringify({ note, briefReceipt: options?.briefReceipt, ...(options?.expectedReview === undefined ? {} : { expectedReview: options.expectedReview }), ...(options?.targetHost !== undefined ? { host: options.targetHost } : {}), ...(options?.intentReviewed !== undefined ? { intentReviewed: options.intentReviewed, reviewedArtifactId: options.reviewedArtifactId } : {}) }),
  }, validateApprovalRecordDirect);
}

// eslint-disable-next-line @typescript-eslint/max-params -- the 4th param is the optional brief receipt; keeping (approvalId, reason, expectedReview) positional preserves the existing exported signature and call sites
async function rejectApproval(approvalId: string, reason: string, expectedReview?: ApprovalReviewGuard, briefReceipt?: string): Promise<ApiResponse<ApprovalRecordData>> {
  return request<ApprovalRecordData>('/api/approvals/' + encodeURIComponent(approvalId) + '/reject', {
    method: 'POST',
    body: JSON.stringify({ reason, briefReceipt, ...(expectedReview === undefined ? {} : { expectedReview }) }),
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
): Promise<ApiResponse<FeedbackReportData>> {
  // Ensure diagnostics is always present in the serialized body — when
  // undefined, JSON.stringify drops the field entirely, leaving the server
  // with `{ input }` and no diagnostics. Coerce to `{}` so the server's
  // `obj.diagnostics ?? {}` fallback still receives an explicit object.
  // rc-9: the empty object is the explicit "no diagnostics collected" shape;
  // the server's collectDiagnostics records `unavailableReason` for each field.
  return request<FeedbackReportData>('/api/feedback/reports', {
    method: 'POST',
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

async function fetchConfigSummary(): Promise<ApiResponse<ConfigSummaryData>> {
  return request<ConfigSummaryData>('/api/config/summary', undefined, validateConfigSummary);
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
  enabled?: boolean;
  service?: 'decisions-openrouter-respan';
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
async function recoverFailedTask(taskId: string, reason?: string, force?: boolean): Promise<ApiResponse<RecoveryResultData>> {
  const body: Record<string, string | boolean> = {};
  if (reason !== undefined && reason.length > 0) {
    body.reason = reason;
  }
  if (force === true) {
    body.force = true;
  }
  return request<RecoveryResultData>('/api/failed-tasks/' + encodeURIComponent(taskId) + '/recover', {
    method: 'POST',
    body: JSON.stringify(body),
  }, validateRecoveryResult);
}

// PRI-747 F22 / PRI-749: consume the existing single-task detail endpoint
// (task record + run history). The server route and
// SqliteTaskStore.getFailedTaskDetail already existed; this wrapper is the
// missing UI-side consumer the Failed Tasks page expands into.
async function fetchFailedTaskDetail(taskId: string): Promise<ApiResponse<FailedTaskDetailData>> {
  return request<FailedTaskDetailData>('/api/failed-tasks/' + encodeURIComponent(taskId), undefined, validateFailedTaskDetail);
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
}): Promise<ApiResponse<OwnerResolutionResultData>> {
  return request<OwnerResolutionResultData>(
    '/api/governance/owner-decisions/' + encodeURIComponent(taskId) + '/resolve',
    { method: 'POST', body: JSON.stringify(body) },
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

async function disableActivation(activationId: string): Promise<ApiResponse<DisableActivationData>> {
  return request<DisableActivationData>(
    `/api/activations/${encodeURIComponent(activationId)}/disable`,
    {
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

async function mutateRuleCode(path: string, body: Record<string, unknown>): Promise<ApiResponse<RuleCodeMutationData>> {
  return request(path, { method: 'POST', body: JSON.stringify(body) }, validateRuleCodeMutation);
}

function ruleCodeDecision(activationId: string, action: 'continue-observing' | 'reject-after-shadow' | 'emergency-deactivate' | 'promote' | 'recover-to-shadow', body: Record<string, unknown>): Promise<ApiResponse<RuleCodeMutationData>> {
  return mutateRuleCode(`/api/activations/${encodeURIComponent(activationId)}/${action}`, body);
}

function pauseAllRuleCode(body: Record<string, unknown>): Promise<ApiResponse<RuleCodeMutationData>> { return mutateRuleCode('/api/activations/emergency-pause', body); }
function releaseRuleCodePause(pauseId: string, body: Record<string, unknown>): Promise<ApiResponse<RuleCodeMutationData>> { return mutateRuleCode(`/api/activations/emergency-pause/${encodeURIComponent(pauseId)}/release`, body); }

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

async function fetchEvidenceChain(): Promise<ApiResponse<EvidenceChainData>> {
  return request<EvidenceChainData>('/api/evidence-chain', undefined, validateEvidenceChain);
}

/**
 * P1-2: fetch the assistant turn referenced by correction evidence, verbatim.
 * The session id is passed along so the server can refuse a mismatched turn.
 */
async function fetchAssistantTurn(
  turnId: number,
  sessionId?: string,
): Promise<ApiResponse<AssistantTurnData>> {
  const params = new URLSearchParams({ id: String(turnId) });
  if (sessionId) params.set('session', sessionId);
  return request<AssistantTurnData>(
    `/api/evidence-chain/assistant-turn?${params.toString()}`,
    undefined,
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
async function saveIntentContent(content: string, lang: 'zh-CN' | 'en' = 'zh-CN'): Promise<ApiResponse<IntentSaveResultData>> {
  return request<IntentSaveResultData>(
    `/api/intent/content?lang=${lang}`,
    {
      method: 'PUT',
      body: JSON.stringify({ content }),
    },
    validateIntentSaveResult,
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
  payload: IntentDecisionInputPayload,
): Promise<ApiResponse<IntentDecisionResultData>> {
  return request<IntentDecisionResultData>(
    '/api/intent-decisions',
    {
      method: 'POST',
      body: JSON.stringify(payload),
    },
    validateIntentDecisionResult,
  );
}

async function listIntentDecisionsByPainId(
  painId: string,
): Promise<ApiResponse<IntentDecisionRecordData[]>> {
  return request<IntentDecisionRecordData[]>(
    `/api/intent-decisions?painId=${encodeURIComponent(painId)}`,
    undefined,
    validateIntentDecisionList,
  );
}

async function listIntentDecisionsByTaskId(
  taskId: string,
): Promise<ApiResponse<IntentDecisionRecordData[]>> {
  return request<IntentDecisionRecordData[]>(
    `/api/intent-decisions?taskId=${encodeURIComponent(taskId)}`,
    undefined,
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
  payload: FollowUpPayload,
): Promise<ApiResponse<FollowUpResponseData>> {
  return request<FollowUpResponseData>(
    `/api/intent-decisions/${encodeURIComponent(decisionId)}/follow-up`,
    {
      method: 'POST',
      body: JSON.stringify(payload),
    },
    validateFollowUpResponse,
  );
}

// ── Local Codex Design Gate declarations ────────────────────────────────────

export interface DesignGateObservedSession {
  projectWorkspacePath: string;
  hostSessionId: string;
}

export interface DesignGateDeclarationInput {
  projectWorkspacePath: string;
  hostSessionId: string;
  specPath: string;
  scope: DesignGateScope;
  decision: DesignGateDecision;
}

function isDesignGateRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validateDesignGateSessions(value: unknown): { sessions: DesignGateObservedSession[] } | null {
  if (!isDesignGateRecord(value) || !Array.isArray(value.sessions)) return null;
  const sessions: DesignGateObservedSession[] = [];
  for (const entry of value.sessions) {
    if (!isDesignGateRecord(entry)
      || typeof entry.projectWorkspacePath !== "string" || entry.projectWorkspacePath.trim() === ""
      || typeof entry.hostSessionId !== "string" || entry.hostSessionId.trim() === "") return null;
    sessions.push({ projectWorkspacePath: entry.projectWorkspacePath, hostSessionId: entry.hostSessionId });
  }
  return { sessions };
}

function isDesignGateAction(value: unknown): value is DesignGateAction {
  return value === "read" || value === "write" || value === "execute";
}

function isDesignGateDecisionValue(value: unknown): value is DesignGateDecision {
  return value === "approved" || value === "not_approved" || value === "not_required";
}

function isNonEmptyDesignGateString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isDesignGateStringArray(value: unknown): value is string[] {
  if (!Array.isArray(value)) return false;
  for (let index = 0; index < value.length; index += 1) {
    if (!Object.hasOwn(value, index) || !isNonEmptyDesignGateString(value[index])) return false;
  }
  return true;
}

/**
 * Field-by-field mirror of the server declaration contract (rc-1 style) —
 * the browser bundle never runtime-imports the Node-oriented core barrel, so
 * the wire format is re-validated locally; the server remains the authority.
 */
function isDesignGateDeclarationValue(value: unknown): value is DesignGateDeclaration {
  if (!isDesignGateRecord(value)) return false;
  if (!Object.hasOwn(value, "sourceRef") || !isNonEmptyDesignGateString(value.sourceRef)) return false;
  if (!isNonEmptyDesignGateString(value.governanceWorkspacePath)) return false;
  if (!isNonEmptyDesignGateString(value.projectWorkspacePath)) return false;
  if (!isNonEmptyDesignGateString(value.hostSessionId)) return false;
  if (!isNonEmptyDesignGateString(value.taskRef)) return false;
  if (!isNonEmptyDesignGateString(value.specPath) || !isNonEmptyDesignGateString(value.specDigest)) return false;
  if (!isDesignGateRecord(value.scope)) return false;
  if (!Object.hasOwn(value.scope, "paths") || !Object.hasOwn(value.scope, "actions")) return false;
  if (!isDesignGateStringArray(value.scope.paths) || value.scope.paths.length === 0) return false;
  if (!Array.isArray(value.scope.actions) || value.scope.actions.length === 0) return false;
  for (let index = 0; index < value.scope.actions.length; index += 1) {
    if (!Object.hasOwn(value.scope.actions, index) || !isDesignGateAction(value.scope.actions[index])) return false;
  }
  if (!isDesignGateDecisionValue(value.decision)) return false;
  if (typeof value.revision !== "number" || !Number.isSafeInteger(value.revision) || value.revision < 1) return false;
  if (typeof value.revoked !== "boolean") return false;
  if (!isDesignGateRecord(value.actor)
    || !Object.hasOwn(value.actor, "ownerId") || !Object.hasOwn(value.actor, "credentialId")
    || !isNonEmptyDesignGateString(value.actor.ownerId) || !isNonEmptyDesignGateString(value.actor.credentialId)) return false;
  if (!isNonEmptyDesignGateString(value.decidedAt)) return false;
  return true;
}

function validateDesignGateDeclarationEnvelope(value: unknown): { declaration: DesignGateDeclaration | null } | null {
  if (!isDesignGateRecord(value) || !Object.hasOwn(value, "declaration")) return null;
  if (value.declaration === null) return { declaration: null };
  return isDesignGateDeclarationValue(value.declaration) ? { declaration: value.declaration } : null;
}

const designGateBasePath = "/api/governance/design-gate";

async function fetchDesignGateSessions(): Promise<ApiResponse<{ sessions: DesignGateObservedSession[] }>> {
  return request(`${designGateBasePath}/sessions`, undefined, validateDesignGateSessions);
}

async function fetchDesignGateDeclaration(
  projectWorkspacePath: string,
  hostSessionId: string,
): Promise<ApiResponse<{ declaration: DesignGateDeclaration | null }>> {
  const query = new URLSearchParams({ projectWorkspacePath, hostSessionId });
  return request(
    `${designGateBasePath}/declaration?${query.toString()}`,
    undefined,
    validateDesignGateDeclarationEnvelope,
  );
}

async function createDesignGateDeclaration(
  input: DesignGateDeclarationInput,
): Promise<ApiResponse<{ declaration: DesignGateDeclaration | null }>> {
  return request(
    `${designGateBasePath}/declarations`,
    { method: "POST", body: JSON.stringify(input) },
    validateDesignGateDeclarationEnvelope,
  );
}

async function updateDesignGateDecision(
  sourceRef: string,
  expectedRevision: number,
  decision: DesignGateDecision,
): Promise<ApiResponse<{ declaration: DesignGateDeclaration | null }>> {
  return request(
    `${designGateBasePath}/declarations/${encodeURIComponent(sourceRef)}/decision`,
    { method: "POST", body: JSON.stringify({ expectedRevision, decision }) },
    validateDesignGateDeclarationEnvelope,
  );
}

async function revokeDesignGateDeclaration(
  sourceRef: string,
  expectedRevision: number,
): Promise<ApiResponse<{ declaration: DesignGateDeclaration | null }>> {
  return request(
    `${designGateBasePath}/declarations/${encodeURIComponent(sourceRef)}/revoke`,
    { method: "POST", body: JSON.stringify({ expectedRevision }) },
    validateDesignGateDeclarationEnvelope,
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
  fetchPrincipleReceipts,
  fetchReceiptCounts,
  fetchEvidenceAudit,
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
  recordIntentDecision,
  listIntentDecisionsByPainId,
  listIntentDecisionsByTaskId,
  fetchIntentDecisionSummary,
  dispatchFollowUp,
  fetchDesignGateSessions,
  fetchDesignGateDeclaration,
  createDesignGateDeclaration,
  updateDesignGateDecision,
  revokeDesignGateDeclaration,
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

// ── Examiner (SPEC-PD-EXAMINER-001 v0.9 §8, offline-first) ────────────────────

/** Owner-facing gate row — state is a machine code the UI translates. */
export interface ExaminerGate {
  id: 'gate1_challenge_trust' | 'gate2_behavior_evaluation' | 'gate3_llm_authoring' | 'gate4_product_integration';
  state: 'BLOCKED' | 'NOT_READY' | 'NOT_STARTED' | 'ACTIVE';
}

/** Study-list entry with metadata (was a bare directory-name string list). */
export interface ExaminerStudySummary {
  studyId: string;
  readOnly: boolean;
  targetPrincipleId: string | null;
  experimentMode: string | null;
  createdAt: string | null;
  reportStatus: string | null;
  hasExaminerResult: boolean;
  pointEstimate: { status: string; value: number | null } | null;
  problemCode?: 'manifest_unreadable' | 'report_unreadable';
}

export interface ExaminerOverviewData {
  spec: string;
  executionScopeCode: string;
  gates: ExaminerGate[];
  hostInjectionCapability: Record<string, string>;
  fullConclusionMinimumLevel: string;
  studies: ExaminerStudySummary[];
}

export interface ExaminerPrincipleItem {
  id: string;
  version: string;
  text: string;
  status: string;
}

export interface ExaminerStudyStatusData {
  studyId: string;
  experimentMode: string;
  interventionType: string;
  targetPrincipleId: string | null;
  plannedPairs: number | null;
  runStarted: boolean;
  runFinished: boolean;
  unitStates: Record<string, number>;
  reportStatus: string | null;
  /** v0.10.1: read-only boundary + production snapshot + async console runs. */
  readOnly?: boolean;
  access?: string;
  productionSnapshot?: ExaminerProductionSnapshot | null;
  consoleRuns?: {
    runs: ExaminerConsoleRun[];
    current: ExaminerConsoleRun | null;
    asyncModes: string[];
    /** Present when the ledger is corrupt/unreadable (the runs are NOT zero). */
    ledgerProblem?: { code: string; message: string } | null;
  };
}

export interface ExaminerPreflightCheck {
  id: string;
  severity: string;
  ok: boolean;
  detail: string;
}

export interface ExaminerPreflightData {
  studyId: string;
  ok: boolean;
  status: string;
  blockers: ExaminerPreflightCheck[];
  warnings: ExaminerPreflightCheck[];
  checks: ExaminerPreflightCheck[];
}

export interface ExaminerReportData {
  studyId: string;
  report: {
    status: string;
    scope?: { executionMode?: string; controlArm?: string; treatmentArm?: string };
    examiner?: {
      experimentMode: string;
      interventionType: string;
      targetPrincipleId: string | null;
      primaryEndpoint: { id: string } | null;
      applicability: { applicablePairs: number; notApplicablePairs: number };
      itt: {
        plannedApplicablePairs: number;
        determinedPairs: number;
        unknownPairs: number;
        cells: Record<string, number>;
        pointEstimate: { status: string; value?: number; numerator?: number; denominator?: number };
        lowerBound: { status: string; value?: number };
        upperBound: { status: string; value?: number };
      };
      treatmentFidelity: {
        plannedTreatmentUnits: number;
        contextPresent: number;
        runtimeLoaded: number;
        actualInjectionRate: { status: string; value?: number };
        controlContamination: { units: number; ofControlChains: number };
        capacityEvictions: { units: number };
      };
      randomization: { strategy: string; verified: boolean } | null;
    } | null;
    dimensions?: Record<string, unknown>;
    limitations?: string[];
  };
  verification: { checks: { ok: boolean }[] };
  note: string;
}

export async function fetchExaminerOverview(): Promise<ApiResponse<ExaminerOverviewData>> {
  return request<ExaminerOverviewData>('/api/examiner/overview', undefined, (v) => {
    if (v !== null && typeof v === 'object' && Object.hasOwn(v, 'studies')) return v as ExaminerOverviewData;
    return null;
  });
}

export async function fetchExaminerPrinciples(): Promise<ApiResponse<{ principles: ExaminerPrincipleItem[] }>> {
  return request<{ principles: ExaminerPrincipleItem[] }>('/api/examiner/principles', undefined, (v) => {
    if (v && typeof v === 'object' && Array.isArray((v as { principles?: unknown }).principles)) return v as { principles: ExaminerPrincipleItem[] };
    return null;
  });
}

export async function createExaminerStudy(input: { targetPrincipleId: string; experimentMode: string; repetitionsPerCase: number; suiteKey?: string }): Promise<ApiResponse<{ studyId: string; experimentMode: string; plannedPairs: number | null; suiteKey?: string; productionSnapshotMarkers?: string[]; note: string }>> {
  return request<{ studyId: string; experimentMode: string; plannedPairs: number | null; suiteKey?: string; productionSnapshotMarkers?: string[]; note: string }>(
    '/api/examiner/studies',
    { method: 'POST', body: JSON.stringify(input) },
    (v) => {
      if (v && typeof (v as { studyId?: unknown }).studyId === 'string') return v as { studyId: string; experimentMode: string; plannedPairs: number | null; suiteKey?: string; productionSnapshotMarkers?: string[]; note: string };
      return null;
    },
  );
}

export async function fetchExaminerStudyStatus(studyId: string): Promise<ApiResponse<ExaminerStudyStatusData>> {
  return request<ExaminerStudyStatusData>(`/api/examiner/studies/${encodeURIComponent(studyId)}`, undefined, (v) => {
    if (v && typeof (v as { studyId?: unknown }).studyId === 'string') return v as ExaminerStudyStatusData;
    return null;
  });
}

export async function runExaminerPreflight(studyId: string): Promise<ApiResponse<ExaminerPreflightData>> {
  return request<ExaminerPreflightData>(`/api/examiner/studies/${encodeURIComponent(studyId)}/preflight`, { method: 'POST' }, (v) => {
    if (v && typeof (v as { ok?: unknown }).ok === 'boolean') return v as ExaminerPreflightData;
    return null;
  });
}

export async function runExaminerStudy(studyId: string): Promise<ApiResponse<{ units: { unit: unknown; state: string }[] }>> {
  return request<{ units: { unit: unknown; state: string }[] }>(`/api/examiner/studies/${encodeURIComponent(studyId)}/run`, { method: 'POST', body: JSON.stringify({ mode: 'offline-stub' }) }, (v) => {
    if (v && Array.isArray((v as { units?: unknown }).units)) return v as { units: { unit: unknown; state: string }[] };
    return null;
  });
}

export async function generateExaminerReport(studyId: string): Promise<ApiResponse<{ status: string; written: boolean }>> {
  return request<{ status: string; written: boolean }>(`/api/examiner/studies/${encodeURIComponent(studyId)}/report`, { method: 'POST' }, (v) => {
    if (v && typeof (v as { status?: unknown }).status === 'string') return v as { status: string; written: boolean };
    return null;
  });
}

export async function fetchExaminerReport(studyId: string): Promise<ApiResponse<ExaminerReportData>> {
  return request<ExaminerReportData>(`/api/examiner/studies/${encodeURIComponent(studyId)}/report`, undefined, (v) => {
    if (v && (v as { report?: unknown }).report) return v as ExaminerReportData;
    return null;
  });
}

// ── Examiner v0.10.1 (production evidence · suites · async runs) ────────────

export interface ExaminerEvidenceLaneStatus {
  status: string;
  reason?: string;
  nextAction?: string;
  /** Stable machine code for the degraded reason — UI copy keys off this. */
  reasonCode?: string;
}

export interface ExaminerEvidenceData {
  asOf: string;
  principleId: string;
  principle: {
    id: string;
    text: string;
    status: string;
    ruleCount: number;
    derivedFromPainIds: string[];
    evaluability: string;
    painPreventedCount: number;
    adherenceRate: number;
    valueScore: number;
    runtimeDeactivated?: boolean;
  };
  activation: ExaminerEvidenceLaneStatus & {
    prompt: { activationId: string; action: string; status: string; activatedAt: string | null; deactivatedAt: string | null; enforcement?: string; warning?: string }[];
    ruleCode: { activationId: string; action: string; mode?: string; status: string; enforcement?: string; targetRef: string; warning?: string }[];
    promptInjectionRoute?: unknown;
  };
  injection: {
    status: 'available' | 'degraded';
    globalReason?: string;
    reasonCode?: string;
    statuses: { activationId: string; status: string; inCurrentWindow?: boolean; costChars?: number; budget?: number; route?: string; reason?: string }[];
    budgetProvenance?: { capacitySource?: string; capacityStatus?: string; contextWindowTokens?: string; policyVersion?: string; fallbackReason?: string };
    warnings: string[];
  };
  receipts: ExaminerEvidenceLaneStatus & {
    effectCount: number;
    presenceCount: number;
    lastEffectAt?: string | null;
    /** ReceiptEvidenceCoverage — carries reasonCode/nextActionCode when degraded. */
    coverage?: { sourceStatus?: string; validationStatus?: string; reasonCode?: string; nextActionCode?: string } | null;
    events?: unknown[];
  };
  evidenceAudit: ExaminerEvidenceLaneStatus & {
    counts: { deliveries: number; applications: number; episodes: number; effects: number; outcomes: number };
    /** P1-3: pagination truth — hasMore=true means MORE records exist beyond this read. */
    pages?: Record<'delivery' | 'application' | 'behavior_episode' | 'effect' | 'outcome', { hasMore: boolean; nextCursor: { recordedAt: string; evidenceId: string } | null }>;
    anyHasMore?: boolean;
    deliveryConfirmations: { prepared: number; submitted: number; hostAccepted: number; contextPresent: number; runtimeLoaded: number };
    applicationProof: { agentClaimed: number; runtimeVerified: number };
    unresolvedReferences: number;
    capabilityDeclarations: { hostKind: string; capability: string; status: string; maxConfirmation?: string; note?: string }[];
    samples: {
      deliveries: { evidenceId: string; recordedAt: string; sourceKind: string; confirmation: string; outcome: string; targetKind: string }[];
      applications: { evidenceId: string; recordedAt: string; sourceKind: string; proofMethod: string; action: string }[];
      episodes: { evidenceId: string; recordedAt: string; sourceKind: string; summary: string }[];
      effects: { evidenceId: string; recordedAt: string; sourceKind: string; summary: string }[];
      outcomes: { evidenceId: string; recordedAt: string; sourceKind: string; summary: string }[];
    };
    asOf: string | null;
    coverage?: unknown;
  };
}

export async function fetchExaminerPrincipleEvidence(principleId: string): Promise<ApiResponse<ExaminerEvidenceData>> {
  return request<ExaminerEvidenceData>(`/api/examiner/principles/${encodeURIComponent(principleId)}/evidence`, undefined, (v) => {
    if (v && typeof (v as { principleId?: unknown }).principleId === 'string' && (v as { principle?: unknown }).principle) return v as ExaminerEvidenceData;
    return null;
  });
}

export interface ExaminerEligibilityCheck {
  id: string;
  status: 'PASS' | 'WARNING' | 'BLOCKED';
  reasonCode: string;
  detail: string | null;
  evidence: string[];
  nextAction: string | null;
}

export interface ExaminerEligibilityData {
  status: 'ELIGIBLE' | 'DEGRADED' | 'BLOCKED';
  principleId: string;
  /** Stable machine code of the first blocker (null when creatable). */
  reasonCode: string | null;
  blockingReasonCode: string | null;
  /** First actionable next step in English; the UI renders localized copy. */
  nextAction: string | null;
  summary: string;
  checks: ExaminerEligibilityCheck[];
  experimentMode: string;
  suiteKey: string;
  productionSnapshotMarkers: string[];
  note: string;
}

export async function fetchExaminerEligibility(
  principleId: string,
  options: { mode?: string; suiteKey?: string } = {},
): Promise<ApiResponse<ExaminerEligibilityData>> {
  const params = new URLSearchParams();
  if (options.mode !== undefined) params.set('mode', options.mode);
  if (options.suiteKey !== undefined) params.set('suite', options.suiteKey);
  const query = params.size > 0 ? `?${params.toString()}` : '';
  return request<ExaminerEligibilityData>(
    `/api/examiner/principles/${encodeURIComponent(principleId)}/eligibility${query}`,
    undefined,
    (v) => {
      if (!v || typeof v !== 'object') return null;
      const candidate = v as { status?: unknown; checks?: unknown };
      if (typeof candidate.status !== 'string' || !Array.isArray(candidate.checks)) return null;
      return v as ExaminerEligibilityData;
    },
  );
}

export interface ExaminerSuiteItem {
  key: string;
  title: string;
  description: string;
  caseCount: number;
  variantLabels: string[];
  goldProvenance: string;
  goldGate: string;
  suiteHash: string | null;
}

export async function fetchExaminerSuites(): Promise<ApiResponse<{ suites: ExaminerSuiteItem[]; note: string }>> {
  return request<{ suites: ExaminerSuiteItem[]; note: string }>('/api/examiner/suites', undefined, (v) => {
    if (v && Array.isArray((v as { suites?: unknown }).suites)) return v as { suites: ExaminerSuiteItem[]; note: string };
    return null;
  });
}

export interface ExaminerHostReadiness {
  host: string;
  maxProvableInjectionLevel: string;
  executionModes: string[];
  requirements: { id: string; detail: string }[];
  note: string;
}

export async function fetchExaminerHostReadiness(): Promise<ApiResponse<ExaminerHostReadiness>> {
  return request<ExaminerHostReadiness>('/api/examiner/hosts/openclaw/readiness', undefined, (v) => {
    if (v && typeof (v as { host?: unknown }).host === 'string' && Array.isArray((v as { requirements?: unknown }).requirements)) return v as ExaminerHostReadiness;
    return null;
  });
}

export interface ExaminerConsoleRunCheck {
  id: string;
  severity: string;
  ok: boolean;
  detail: string;
}

export interface ExaminerConsoleRun {
  runId: string;
  mode: string;
  status: 'RUNNING' | 'FINISHED' | 'FAILED' | 'ABANDONED';
  acceptedAt: string;
  finishedAt: string | null;
  outcome: string | null;
  reason: string | null;
  /** The dry-run checklist recorded on the terminal ledger event. */
  checks?: ExaminerConsoleRunCheck[];
}

export interface ExaminerProductionSnapshot {
  schema: string;
  asOf: string;
  targetPrincipleId: string;
  promptRoute: { status: string; routeName: string | null; note: string };
  budget: { chars: number | null; capacitySource: string | null; capacityStatus: string | null; policyVersion: string | null; unit: string };
  runtimeActivation: {
    /** P1-2: the activation read model verdict — degraded means UNKNOWN truth. */
    status?: 'ok' | 'degraded';
    reason?: string;
    nextAction?: string;
    promptActivePrincipleIds: string[];
    projectedInjectedPrincipleIds: string[] | null;
    ruleCodeActivations: { activationId: string; mode: string | null; status: string }[];
    /** P1-2: complete workspace-wide count (display list is capped at 50). */
    ruleCodeActivationTotal?: number;
  };
  ledgerActivePrincipleIds: string[];
  divergence: { activeInLedgerNotRuntime: string[]; activeInLedgerNotProjected: string[] | null };
  targetPrinciple: { runtimePromptActive: boolean; projectedInjected: boolean | null; ruleCodeActivationCount: number; ledgerRuleCount: number };
  experimentVsProduction: { studyBudgetChars: number; productionBudgetChars: number | null; markers: string[]; note: string };
}

export interface ExaminerAsyncRunAccepted {
  studyId: string;
  runId: string;
  mode: string;
  status: string;
  note: string;
}

export async function startExaminerAsyncRun(studyId: string, mode: 'host-dry-run' | 'f2-real-host'): Promise<ApiResponse<ExaminerAsyncRunAccepted>> {
  return request<ExaminerAsyncRunAccepted>(
    `/api/examiner/studies/${encodeURIComponent(studyId)}/run`,
    { method: 'POST', body: JSON.stringify({ mode }) },
    (v) => {
      if (v && typeof (v as { runId?: unknown }).runId === 'string') return v as ExaminerAsyncRunAccepted;
      return null;
    },
  );
}


// ── Pain Perception, Flow Status & Pain Inbox APIs (SPEC-PD-PAIN-DETECTION-UPGRADE-001 R1–R3) ──

export type PainInboxHostKind = 'openclaw' | 'codex' | 'workbuddy';

export interface PainPerceptionHostData {
  readonly host: PainInboxHostKind;
  readonly hostEnabled: boolean;
  readonly ingestionFlagEnabled: boolean;
  readonly consentDecision: string;
  readonly consentState: string;
  readonly consentDisclosureVersion: string | null;
  readonly consentDecidedAt: string | null;
  readonly currentDisclosureVersion: string;
  readonly currentDisclosureText: string;
  readonly liveKeywordEnabled?: boolean;
}

export interface PainPerceptionData {
  readonly workspaceName: string;
  readonly workspaceDir: string;
  readonly llmConfigured: boolean;
  readonly flags: {
    readonly automatic_pain_submission: boolean;
    readonly workbuddy_live_keyword_pain: boolean;
    readonly codex_conversation_ingestion: boolean;
    readonly workbuddy_conversation_ingestion: boolean;
  };
  readonly hosts: {
    readonly openclaw: PainPerceptionHostData;
    readonly codex: PainPerceptionHostData;
    readonly workbuddy: PainPerceptionHostData;
  };
}

export interface IngestionFlowCountsData {
  readonly windowDays: number;
  readonly sinceIso: string;
  readonly totalUserTurns: number;
  readonly userTurnsByHost: {
    readonly openclaw: number;
    readonly codex: number;
    readonly workbuddy: number;
  };
  readonly activeInboxCount: number;
  readonly approvedLast7d: number;
  readonly dismissedLast7d: number;
  readonly acknowledgedLast7d: number;
  readonly sourceRevokedLast7d: number;
  readonly painEventsLast7d: number;
}

export interface StuckPainItemData {
  readonly painId: string;
  readonly taskId: string;
  readonly createdAt: string;
  readonly ageMinutes: number;
  readonly recoveryState: string | null;
  readonly recoveryReasonCode: string | null;
}

export interface SubmissionRefusalItemData {
  readonly refusedAt: string;
  readonly reasonCode: string;
  readonly refusalCode: string | null;
  readonly painId: string | null;
}

export interface SubmissionRefusalsData {
  readonly total: number;
  readonly recent: SubmissionRefusalItemData[];
}

export interface SignalHealthData {
  readonly stage2Invocations: number;
  readonly stage2Confirmed: number;
  readonly stage2DiscoverySkipped: number;
}

export interface IngestionFlowStatusData {
  readonly generatedAt: string;
  readonly trajectoryDbPresent: boolean;
  readonly trajectoryDbReadable: boolean;
  readonly degraded: boolean;
  readonly degradationReason?: string;
  readonly hasConfirmableCandidates: boolean;
  readonly counts: IngestionFlowCountsData;
  readonly perception: PainPerceptionData;
  readonly stuckPains: StuckPainItemData[];
  readonly submissionRefusals: SubmissionRefusalsData | null;
  readonly signalHealth: SignalHealthData | null;
  readonly signalQueuePending: number | null;
  readonly signalQueueAbandonedLast7d: number | null;
}

export interface PainInboxItemData {
  readonly itemId: string;
  readonly source: string;
  readonly hostKind: PainInboxHostKind;
  readonly signalKind: string;
  readonly excerpt: string;
  readonly reasoning: string | null;
  readonly confidence: number | null;
  readonly emotionTone: string | null;
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly snoozedUntil: string | null;
  readonly status: 'inbox_candidate' | 'inbox_approving';
}

export interface PainInboxListData {
  readonly items: PainInboxItemData[];
  readonly snoozedCount: number;
}

export interface PainInboxApproveResultData {
  readonly ok: boolean;
  readonly disposition: string;
  readonly canonicalPainId?: string | null;
  readonly diagnosticianTaskId?: string | null;
}

export interface PainInboxDismissResultData {
  readonly ok: boolean;
  readonly disposition: string;
}

export type PainInboxSnoozePreset = '24h' | '3d' | '7d';

type PainInboxSnoozeResult =
  | { readonly disposition: 'snoozed'; readonly snoozedUntil: string }
  | { readonly disposition: 'unsnoozed' | 'already_resolved' };

function parseSnoozeTimestamp(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && new Date(ms).toISOString() === value ? value : null;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseSnoozeResult(raw: unknown, action: 'snooze' | 'unsnooze'): PainInboxSnoozeResult | null {
  if (!isPlainRecord(raw) || raw.ok !== true) return null;
  if (raw.disposition === 'already_resolved') return { disposition: 'already_resolved' };
  if (action === 'unsnooze' && raw.disposition === 'unsnoozed') return { disposition: 'unsnoozed' };
  if (action === 'snooze' && raw.disposition === 'snoozed') {
    const snoozedUntil = parseSnoozeTimestamp(raw.snoozedUntil);
    if (snoozedUntil) return { disposition: 'snoozed', snoozedUntil };
  }
  return null;
}

function isInboxHostKind(value: unknown): value is PainInboxHostKind {
  return value === 'openclaw' || value === 'codex' || value === 'workbuddy';
}

function parsePainPerceptionHost(raw: unknown): PainPerceptionHostData | null {
  if (!isPlainRecord(raw)) return null;
  if (!isInboxHostKind(raw.host)) return null;
  if (typeof raw.hostEnabled !== 'boolean' || typeof raw.ingestionFlagEnabled !== 'boolean') return null;
  if (typeof raw.consentDecision !== 'string' || typeof raw.consentState !== 'string') return null;
  const disclosureVersion = typeof raw.consentDisclosureVersion === 'string' ? raw.consentDisclosureVersion : null;
  const decidedAt = typeof raw.consentDecidedAt === 'string' ? raw.consentDecidedAt : null;
  const liveKeywordEnabled = typeof raw.liveKeywordEnabled === 'boolean' ? raw.liveKeywordEnabled : undefined;
  if (typeof raw.currentDisclosureVersion !== 'string' || typeof raw.currentDisclosureText !== 'string') return null;
  return {
    host: raw.host,
    hostEnabled: raw.hostEnabled,
    ingestionFlagEnabled: raw.ingestionFlagEnabled,
    consentDecision: raw.consentDecision,
    consentState: raw.consentState,
    consentDisclosureVersion: disclosureVersion,
    consentDecidedAt: decidedAt,
    currentDisclosureVersion: raw.currentDisclosureVersion,
    currentDisclosureText: raw.currentDisclosureText,
    ...(liveKeywordEnabled !== undefined ? { liveKeywordEnabled } : {}),
  };
}

function parsePainPerception(raw: unknown): PainPerceptionData | null {
  if (!isPlainRecord(raw)) return null;
  if (typeof raw.workspaceName !== 'string' || typeof raw.workspaceDir !== 'string' || typeof raw.llmConfigured !== 'boolean') {
    return null;
  }
  if (!isPlainRecord(raw.flags) || !isPlainRecord(raw.hosts)) return null;
  const f = raw.flags;
  if (
    typeof f.automatic_pain_submission !== 'boolean' ||
    typeof f.workbuddy_live_keyword_pain !== 'boolean' ||
    typeof f.codex_conversation_ingestion !== 'boolean' ||
    typeof f.workbuddy_conversation_ingestion !== 'boolean'
  ) {
    return null;
  }
  const openclaw = parsePainPerceptionHost(raw.hosts.openclaw);
  const codex = parsePainPerceptionHost(raw.hosts.codex);
  const workbuddy = parsePainPerceptionHost(raw.hosts.workbuddy);
  if (!openclaw || !codex || !workbuddy) return null;
  return {
    workspaceName: raw.workspaceName,
    workspaceDir: raw.workspaceDir,
    llmConfigured: raw.llmConfigured,
    flags: {
      automatic_pain_submission: f.automatic_pain_submission,
      workbuddy_live_keyword_pain: f.workbuddy_live_keyword_pain,
      codex_conversation_ingestion: f.codex_conversation_ingestion,
      workbuddy_conversation_ingestion: f.workbuddy_conversation_ingestion,
    },
    hosts: { openclaw, codex, workbuddy },
  };
}

function parseStuckPains(raw: unknown): StuckPainItemData[] {
  if (!Array.isArray(raw)) return [];
  const items: StuckPainItemData[] = [];
  for (const entry of raw) {
    if (!isPlainRecord(entry)) continue;
    if (
      typeof entry.painId !== 'string' ||
      typeof entry.taskId !== 'string' ||
      typeof entry.createdAt !== 'string' ||
      typeof entry.ageMinutes !== 'number'
    ) {
      continue;
    }
    items.push({
      painId: entry.painId,
      taskId: entry.taskId,
      createdAt: entry.createdAt,
      ageMinutes: entry.ageMinutes,
      recoveryState: typeof entry.recoveryState === 'string' ? entry.recoveryState : null,
      recoveryReasonCode: typeof entry.recoveryReasonCode === 'string' ? entry.recoveryReasonCode : null,
    });
  }
  return items;
}

function parseSubmissionRefusals(raw: unknown): SubmissionRefusalsData | null {
  // null in → null out: an unreadable witness must stay distinguishable from
  // "nothing was ever refused" (the honest-degradation contract of the route).
  if (!isPlainRecord(raw)) return null;
  if (typeof raw.total !== 'number' || !Array.isArray(raw.recent)) return null;
  const recent: SubmissionRefusalItemData[] = [];
  for (const entry of raw.recent) {
    if (!isPlainRecord(entry)) continue;
    if (typeof entry.refusedAt !== 'string' || typeof entry.reasonCode !== 'string') continue;
    recent.push({
      refusedAt: entry.refusedAt,
      reasonCode: entry.reasonCode,
      refusalCode: typeof entry.refusalCode === 'string' ? entry.refusalCode : null,
      painId: typeof entry.painId === 'string' ? entry.painId : null,
    });
  }
  return { total: raw.total, recent };
}

function parseSignalHealth(raw: unknown): SignalHealthData | null {
  if (!isPlainRecord(raw)) return null;
  if (
    typeof raw.stage2Invocations !== 'number' ||
    typeof raw.stage2Confirmed !== 'number' ||
    typeof raw.stage2DiscoverySkipped !== 'number'
  ) {
    return null;
  }
  return {
    stage2Invocations: raw.stage2Invocations,
    stage2Confirmed: raw.stage2Confirmed,
    stage2DiscoverySkipped: raw.stage2DiscoverySkipped,
  };
}

function parseNullableCount(raw: unknown): number | null {
  return typeof raw === 'number' && Number.isFinite(raw) ? raw : null;
}

function parseIngestionFlowStatus(raw: unknown): IngestionFlowStatusData | null {
  if (!isPlainRecord(raw)) return null;
  if (
    typeof raw.generatedAt !== 'string' ||
    typeof raw.trajectoryDbPresent !== 'boolean' ||
    typeof raw.trajectoryDbReadable !== 'boolean' ||
    typeof raw.degraded !== 'boolean' ||
    (raw.degradationReason !== undefined && typeof raw.degradationReason !== 'string') ||
    typeof raw.hasConfirmableCandidates !== 'boolean'
  ) {
    return null;
  }
  const perception = parsePainPerception(raw.perception);
  if (!perception || !isPlainRecord(raw.counts)) return null;
  const c = raw.counts;
  if (
    typeof c.windowDays !== 'number' ||
    typeof c.sinceIso !== 'string' ||
    typeof c.totalUserTurns !== 'number' ||
    !isPlainRecord(c.userTurnsByHost) ||
    typeof c.userTurnsByHost.openclaw !== 'number' ||
    typeof c.userTurnsByHost.codex !== 'number' ||
    typeof c.userTurnsByHost.workbuddy !== 'number' ||
    typeof c.activeInboxCount !== 'number' ||
    typeof c.approvedLast7d !== 'number' ||
    typeof c.dismissedLast7d !== 'number' ||
    typeof c.acknowledgedLast7d !== 'number' ||
    typeof c.sourceRevokedLast7d !== 'number' ||
    typeof c.painEventsLast7d !== 'number'
  ) {
    return null;
  }
  return {
    generatedAt: raw.generatedAt,
    trajectoryDbPresent: raw.trajectoryDbPresent,
    trajectoryDbReadable: raw.trajectoryDbReadable,
    degraded: raw.degraded,
    ...(typeof raw.degradationReason === 'string' ? { degradationReason: raw.degradationReason } : {}),
    hasConfirmableCandidates: raw.hasConfirmableCandidates,
    counts: {
      windowDays: c.windowDays,
      sinceIso: c.sinceIso,
      totalUserTurns: c.totalUserTurns,
      userTurnsByHost: {
        openclaw: c.userTurnsByHost.openclaw,
        codex: c.userTurnsByHost.codex,
        workbuddy: c.userTurnsByHost.workbuddy,
      },
      activeInboxCount: c.activeInboxCount,
      approvedLast7d: c.approvedLast7d,
      dismissedLast7d: c.dismissedLast7d,
      acknowledgedLast7d: c.acknowledgedLast7d,
      sourceRevokedLast7d: c.sourceRevokedLast7d,
      painEventsLast7d: c.painEventsLast7d,
    },
    perception,
    stuckPains: parseStuckPains(raw.stuckPains),
    submissionRefusals: parseSubmissionRefusals(raw.submissionRefusals),
    signalHealth: parseSignalHealth(raw.signalHealth),
    signalQueuePending: parseNullableCount(raw.signalQueuePending),
    signalQueueAbandonedLast7d: parseNullableCount(raw.signalQueueAbandonedLast7d),
  };
}


function parsePainInboxItem(raw: unknown): PainInboxItemData | null {
  if (!isPlainRecord(raw)) return null;
  if (
    typeof raw.id !== 'string' ||
    typeof raw.source !== 'string' ||
    !isInboxHostKind(raw.hostKind) ||
    typeof raw.signalKind !== 'string' ||
    typeof raw.excerpt !== 'string' ||
    typeof raw.createdAt !== 'string' ||
    typeof raw.expiresAt !== 'string'
  ) {
    return null;
  }
  return {
    // The API exposes the runtime's composite id; action routes consume it.
    itemId: raw.id,
    source: raw.source,
    hostKind: raw.hostKind,
    signalKind: raw.signalKind,
    excerpt: raw.excerpt,
    reasoning: typeof raw.reasoning === 'string' ? raw.reasoning : null,
    confidence: typeof raw.confidence === 'number' ? raw.confidence : null,
    emotionTone: typeof raw.emotionTone === 'string' ? raw.emotionTone : null,
    createdAt: raw.createdAt,
    expiresAt: raw.expiresAt,
    snoozedUntil: parseSnoozeTimestamp(raw.snoozedUntil),
    status: raw.status === 'inbox_approving' ? 'inbox_approving' : 'inbox_candidate',
  };
}

function parsePainInboxList(raw: unknown): PainInboxListData | null {
  if (!isPlainRecord(raw) || !Array.isArray(raw.items)) return null;
  const items: PainInboxItemData[] = [];
  for (const entry of raw.items) {
    const parsed = parsePainInboxItem(entry);
    if (parsed !== null) items.push(parsed);
  }
  const count = raw.snoozedCount;
  return { items, snoozedCount: typeof count === 'number' && Number.isSafeInteger(count) && count >= 0 ? count : 0 };
}

export async function fetchPainPerceptionConfig(): Promise<ApiResponse<PainPerceptionData>> {
  return request<PainPerceptionData>('/api/config/pain-perception', undefined, parsePainPerception);
}

export async function patchPainPerceptionFlag(
  flagId: string,
  enabled: boolean,
): Promise<ApiResponse<PainPerceptionData>> {
  return request<PainPerceptionData>(
    '/api/config/pain-perception',
    { method: 'PATCH', body: JSON.stringify({ flagId, enabled }) },
    parsePainPerception,
  );
}

export async function grantPainPerceptionConsent(
  host: PainInboxHostKind,
): Promise<ApiResponse<PainPerceptionData>> {
  return request<PainPerceptionData>(
    '/api/config/pain-perception/grant-consent',
    { method: 'POST', body: JSON.stringify({ host, acknowledgedDisclosure: true }) },
    (raw) => (isPlainRecord(raw) ? parsePainPerception(raw.perception) : null),
  );
}

export async function revokePainPerceptionConsent(
  host: PainInboxHostKind,
): Promise<ApiResponse<PainPerceptionData>> {
  return request<PainPerceptionData>(
    '/api/config/pain-perception/revoke-consent',
    { method: 'POST', body: JSON.stringify({ host }) },
    (raw) => (isPlainRecord(raw) ? parsePainPerception(raw.perception) : null),
  );
}

export async function fetchIngestionFlowStatus(): Promise<ApiResponse<IngestionFlowStatusData>> {
  return request<IngestionFlowStatusData>('/api/ingestion/flow-status', undefined, parseIngestionFlowStatus);
}

export async function fetchPainInbox(
  host?: PainInboxHostKind,
  opts?: { readonly includeSnoozed?: boolean },
): Promise<ApiResponse<PainInboxListData>> {
  const params = new URLSearchParams();
  if (host) params.set('host', host);
  if (opts?.includeSnoozed) params.set('includeSnoozed', 'true');
  const qs = params.size > 0 ? `?${params}` : '';
  return request<PainInboxListData>(`/api/pain-inbox${qs}`, undefined, parsePainInboxList);
}

export async function snoozePainInboxItem(itemId: string, preset: PainInboxSnoozePreset): Promise<ApiResponse<PainInboxSnoozeResult>> {
  return request(
    `/api/pain-inbox/${encodeURIComponent(itemId)}/snooze`,
    { method: 'POST', body: JSON.stringify({ preset }) },
    (raw) => parseSnoozeResult(raw, 'snooze'),
  );
}

export async function unsnoozePainInboxItem(itemId: string): Promise<ApiResponse<PainInboxSnoozeResult>> {
  return request(
    `/api/pain-inbox/${encodeURIComponent(itemId)}/unsnooze`,
    { method: 'POST' },
    (raw) => parseSnoozeResult(raw, 'unsnooze'),
  );
}

export async function approvePainInboxItem(
  itemId: string,
  opts?: { readonly ownerNote?: string; readonly acknowledgeOnly?: boolean },
): Promise<ApiResponse<PainInboxApproveResultData>> {
  return request<PainInboxApproveResultData>(
    `/api/pain-inbox/${encodeURIComponent(itemId)}/approve`,
    { method: 'POST', body: JSON.stringify(opts ?? {}) },
    (raw) => {
      if (!isPlainRecord(raw) || typeof raw.ok !== 'boolean' || typeof raw.disposition !== 'string') return null;
      return {
        ok: raw.ok,
        disposition: raw.disposition,
        canonicalPainId: typeof raw.canonicalPainId === 'string' ? raw.canonicalPainId : null,
        diagnosticianTaskId: typeof raw.diagnosticianTaskId === 'string' ? raw.diagnosticianTaskId : null,
      };
    },
  );
}

export async function dismissPainInboxItem(
  itemId: string,
  reason?: string,
): Promise<ApiResponse<PainInboxDismissResultData>> {
  return request<PainInboxDismissResultData>(
    `/api/pain-inbox/${encodeURIComponent(itemId)}/dismiss`,
    { method: 'POST', body: JSON.stringify(reason ? { reason } : {}) },
    (raw) => {
      if (!isPlainRecord(raw) || typeof raw.ok !== 'boolean' || typeof raw.disposition !== 'string') return null;
      return { ok: raw.ok, disposition: raw.disposition };
    },
  );
}

// RulePolicy Owner governance overview and mutations (PRI-1338).
export async function fetchRulePolicyOverview(): Promise<ApiResponse<unknown>> {
  return request<unknown>('/api/rule-policy/overview', undefined, (raw) => (isPlainRecord(raw) ? raw : null));
}

export async function mutateRulePolicy(path: string, body: Record<string, unknown>): Promise<ApiResponse<unknown>> {
  return request<unknown>(`/api/rule-policy${path}`, { method: 'POST', body: JSON.stringify(body) }, (raw) => (isPlainRecord(raw) ? raw : null));
}
