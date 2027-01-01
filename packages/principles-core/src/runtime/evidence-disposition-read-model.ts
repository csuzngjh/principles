/**
 * Unified Evidence Disposition Read Model (SPEC-PD-EVIDENCE-RECOVERY-001 FR-07 / FR-08).
 *
 * Pure domain classifier + read-only `state.db` projector shared by Console, CLI,
 * and (via Console HTTP API) Companion. It owns NO writes, NO LLM calls, NO
 * timers, and NO new durable state — every verdict is derived deterministically
 * from existing authoritative tables (`tasks`, `principle_candidates`,
 * `approvals`, `activations`, `source_rule_association_facts`, `fact_requests`).
 *
 * Priority order (SPEC §4.2):
 *   1. Revoked / forbidden / denied / conflict / corruption
 *   2. Missing source / capability / quality
 *   3. Legitimate Owner governance decision
 *
 * No `node:fs` or `node:path` imports — pure logic + caller-provided
 * `SqliteConnection` (respects `packages/principles-core/io-seam-registry.json`).
 */
import type { SqliteConnection } from './store/sqlite-connection.js';
import {
  currentEvaluation,
  parseAdmissionDocument,
  type AdmissionProcessingRecord,
  type CandidateAdmissionDocument,
} from './store/candidate/admission-document.js';
import { hydratePITaskRecord, parsePITaskMetadata } from './internalization/pitask-metadata.js';
import { EVIDENCE_WAIT_REASON_CODES } from './internalization/owner-evidence-recovery.js';
import {
  DECISION_CAPABLE_HUMAN_REVIEW_REASONS,
  HUMAN_REVIEW_REASON,
} from './internalization/owner-review.js';
import {
  withRecordedSourceRuleAssociation,
  type SourceRuleAssociationFact,
} from './store/candidate/sqlite-source-rule-association.js';
import type { SourceMaterialAuthorizationPort } from './source-material-authorization.js';

export type EvidenceDisposition =
  | 'ready'
  | 'wait_for_change'
  | 'not_applicable'
  | 'requires_owner'
  | 'requires_engineering'
  | 'restricted'
  | 'inconclusive';

export type BacklogRecoveryBucket =
  | 'auto_recoverable'
  | 'engineering_required'
  | 'owner_decision_required'
  | 'system_waiting'
  | 'terminal_or_ineligible';

export type DispositionSubjectKind =
  | 'approval'
  | 'task'
  | 'candidate'
  | 'signal_admission'
  | 'pain_inbox'
  | 'capability_gap';

export interface EvidenceDispositionOwnerAction {
  readonly actionId: string;
  readonly label: string;
  readonly surface: 'approvals' | 'owner_decisions' | 'artificer_evidence' | 'candidate_reuse' | 'pain_inbox' | 'authorization';
}

export interface EvidenceDispositionRecoveryPreview {
  readonly bucket: BacklogRecoveryBucket;
  readonly eligible: boolean;
  readonly reason: string;
  readonly commandHint?: string;
}

export interface EvidenceDispositionRecord {
  readonly subject: string;
  readonly subjectKind: DispositionSubjectKind;
  readonly hostKind?: string;
  readonly stage: string;
  readonly capability: string;
  readonly disposition: EvidenceDisposition;
  readonly reasonCode: string;
  readonly rawReason?: string;
  readonly missingFacts: readonly string[];
  readonly uncheckedStages?: readonly string[];
  readonly allowedNext: readonly string[];
  readonly wakeOn: readonly string[];
  readonly stopWhen: string;
  readonly evidenceRevision: string;
  readonly checkedAt: string;
  readonly nextAction: string;
  readonly ownerAction: EvidenceDispositionOwnerAction | null;
  readonly recoveryPreview?: EvidenceDispositionRecoveryPreview;
}

export interface EngineeringIssueGroup {
  readonly key: string;
  readonly hostKind: string;
  readonly purpose: string;
  readonly reasonCode: string;
  readonly count: number;
  readonly sampleSubjects: readonly string[];
  readonly nextAction: string;
}

export interface EvidenceDispositionSummaryCounts {
  readonly ownerActionRequired: number;
  readonly systemWaiting: number;
  readonly engineeringIssues: number;
  readonly recoverableBacklog: number;
  readonly inconclusiveOrEnded: number;
  readonly unreadableOrCorrupt: number;
  readonly dependencyBlockedPending: number;
  readonly runnablePending: number;
}

export interface EvidenceDispositionBreakdown {
  readonly approvalsPending: number;
  readonly evaluatorRolloutOwnerDecisions: number;
  readonly artificerOwnerEvidenceWaits: number;
  readonly candidateReusePendingOwner: number;
  readonly candidateWaitingForEvidence: number;
  readonly candidateHistoricalNeedsEvidence: number;
  readonly candidateInvalidKind: number;
  readonly scribeSourceRuleWaiting: number;
  readonly scribeLegacyBindingWaiting: number;
  readonly rolloutDispatchRefusedMissing: number;
  readonly artificerCapabilityGaps: number;
  readonly failedTasks: number;
  readonly dependencyFailedPending: number;
  readonly diagFamilyBlockedPending: number;
}

export interface StateEvidenceDispositionReport {
  readonly checkedAt: string;
  readonly readOnly: true;
  readonly summary: EvidenceDispositionSummaryCounts;
  readonly breakdown: EvidenceDispositionBreakdown;
  readonly engineeringGroups: readonly EngineeringIssueGroup[];
  readonly items: readonly EvidenceDispositionRecord[];
  readonly totalItems: number;
  readonly truncated: boolean;
  readonly unavailable: readonly { readonly source: string; readonly reason: string }[];
}

export interface ReadStateEvidenceDispositionOptions {
  readonly nowIso?: string;
  readonly maxItems?: number;
  readonly includeRecoveryPreview?: boolean;
  readonly sourceMaterialAuthorization?: SourceMaterialAuthorizationPort;
  readonly assessSourceRuleFact?: (fact: SourceRuleAssociationFact) => {
    readonly ok: boolean;
    readonly reason?: string;
    readonly quality?: string;
  };
}

const DEFAULT_MAX_ITEMS = 250;
const SCRIBE_SYSTEM_WAIT_REASONS: ReadonlySet<string> = new Set([
  'source_rule_waiting_for_evidence',
  'source_rule_dispatch_unconfirmed',
  'source_rule_awaiting_independent_quality',
  'awaiting_owner_binding',
]);

const MECHANICAL_ADMISSION_WAIT_PREFIXES = [
  'confidence_below_threshold',
  'claim_evidence_insufficient',
  'input_evidence_empty',
  'evidence_array_empty',
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asNonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

function isMissingTableError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error);
  return msg.includes('no such table');
}

function safeJsonParse(raw: string | null | undefined): { ok: true; value: unknown } | { ok: false } {
  if (typeof raw !== 'string' || raw.trim().length === 0) return { ok: false };
  try {
    return { ok: true, value: JSON.parse(raw) };
  } catch {
    return { ok: false };
  }
}

function extractIdentityPreflightReason(diagnosticJson: string | null): string | null {
  const parsed = safeJsonParse(diagnosticJson);
  if (!parsed.ok || !isRecord(parsed.value)) return null;
  const preflight = parsed.value.identityPreflight;
  if (!isRecord(preflight)) return null;
  return asNonEmptyString(preflight.reason);
}

function extractHostKindFromDiagnostic(diagnosticJson: string | null): string | undefined {
  const parsed = safeJsonParse(diagnosticJson);
  if (!parsed.ok || !isRecord(parsed.value)) return undefined;
  const direct = asNonEmptyString(parsed.value.hostKind);
  if (direct) return direct;
  const target = parsed.value.diagnosisTarget;
  if (isRecord(target)) {
    const nested = asNonEmptyString(target.hostKind);
    if (nested) return nested;
  }
  return undefined;
}

function extractDependencyIds(diagnosticJson: string | null): readonly string[] {
  const meta = diagnosticJson !== null ? parsePITaskMetadata(diagnosticJson) : undefined;
  if (meta?.dependencyTaskIds && meta.dependencyTaskIds.length > 0) {
    return meta.dependencyTaskIds;
  }
  const parsed = safeJsonParse(diagnosticJson);
  if (!parsed.ok || !isRecord(parsed.value)) return [];
  const piMeta = parsed.value.pi_metadata;
  if (isRecord(piMeta) && Array.isArray(piMeta.dependencyTaskIds)) {
    return piMeta.dependencyTaskIds.filter((id): id is string => typeof id === 'string' && id.trim().length > 0);
  }
  return [];
}

function hasPendingCompletionIntent(diagnosticJson: string | null): boolean {
  const parsed = safeJsonParse(diagnosticJson);
  if (!parsed.ok || !isRecord(parsed.value)) return false;
  const piMeta = parsed.value.pi_metadata;
  if (!isRecord(piMeta)) return false;
  const intent = piMeta.completionIntent;
  return isRecord(intent) && intent.status === 'pending';
}

function isMechanicalNeedsEvidenceReason(reason: string): boolean {
  return MECHANICAL_ADMISSION_WAIT_PREFIXES.some((prefix) => reason.startsWith(prefix));
}

function extractCandidateIdFromScribeTaskId(taskId: string): string | null {
  if (!taskId.startsWith('scribe-')) return null;
  const suffix = '-code_tool_hook';
  if (!taskId.endsWith(suffix)) return null;
  const candidateId = taskId.slice('scribe-'.length, taskId.length - suffix.length);
  return candidateId.length > 0 ? candidateId : null;
}

function mapScribeAssociationReasonToDisposition(reason: string): {
  disposition: EvidenceDisposition;
  missingFacts: readonly string[];
  wakeOn: readonly string[];
  stopWhen: string;
  nextAction: string;
  bucket: BacklogRecoveryBucket;
} {
  switch (reason) {
    case 'source_principle_revision_unproved':
    case 'source_fact_no_longer_matches':
      return {
        disposition: 'wait_for_change',
        missingFacts: ['matching_principle_revision_digest'],
        wakeOn: ['verified_source_revision'],
        stopWhen: 'source_retention_ends',
        nextAction: '原则内容或触发条件已变更，旧来源摘要不再匹配。需由系统在新的合规修订轮次重新验证，无需 Owner 处理。',
        bucket: 'engineering_required',
      };
    case 'principle_not_in_context':
      return {
        disposition: 'inconclusive',
        missingFacts: ['target_principle_in_router_context'],
        wakeOn: ['verified_source_revision'],
        stopWhen: 'source_retention_ends',
        nextAction: '关联目标未出现在当时诊断上下文中。保留文字建议，不强制生成规则，无需 Owner 处理。',
        bucket: 'terminal_or_ineligible',
      };
    case 'principle_not_in_violated_principles':
      return {
        disposition: 'inconclusive',
        missingFacts: ['target_principle_marked_violated'],
        wakeOn: ['verified_source_revision'],
        stopWhen: 'source_retention_ends',
        nextAction: '目标原则在当时上下文内，但模型未判定其被违反。保留文字建议，无需 Owner 处理。',
        bucket: 'terminal_or_ineligible',
      };
    case 'missing':
      return {
        disposition: 'wait_for_change',
        missingFacts: ['target_principle_identity'],
        wakeOn: ['target_principle_recorded'],
        stopWhen: 'source_retention_ends',
        nextAction: '等待同轮或正式原则落账。落账前不启动规则生成，无需 Owner 处理。',
        bucket: 'system_waiting',
      };
    case 'source_material_unauthorized':
      return {
        disposition: 'restricted',
        missingFacts: ['host_source_material_consent'],
        wakeOn: ['consent_generation_changed'],
        stopWhen: 'consent_revoked_or_expired',
        nextAction: '来源授权缺失或已撤回，系统已停止读取与派发。',
        bucket: 'terminal_or_ineligible',
      };
    case 'scope_conflict':
      return {
        disposition: 'restricted',
        missingFacts: ['matching_forward_observation_purpose'],
        wakeOn: ['consent_generation_changed'],
        stopWhen: 'consent_revoked_or_expired',
        nextAction: '当前工作区授权用于其他试点用途，与规则独立质检用途不匹配。不降级、不读取。',
        bucket: 'engineering_required',
      };
    case 'native_scope_missing':
    case 'native_tool_call_not_unique':
      return {
        disposition: 'inconclusive',
        missingFacts: ['unique_native_tool_call_ref'],
        wakeOn: ['verified_source_revision'],
        stopWhen: 'source_retention_ends',
        nextAction: '缺少唯一、可验证的原生工具调用引用。仅保留文字原则，不伪造规则分支，无需 Owner 处理。',
        bucket: 'terminal_or_ineligible',
      };
    case 'native_host_ambiguous':
    case 'native_identity_ambiguous':
    case 'native_row_missing':
      return {
        disposition: 'requires_engineering',
        missingFacts: [reason],
        wakeOn: ['storage_recovered', 'native_trajectory_recovered'],
        stopWhen: 'engineering_resolved',
        nextAction: `原生工具引用或轨迹记录存在结构性缺口/歧义（${reason}），不能作为暂时等待，需由工程侧排查。`,
        bucket: 'engineering_required',
      };
    case 'schema_table_missing':
    case 'storage_unreadable':
      return {
        disposition: 'requires_engineering',
        missingFacts: ['valid_trajectory_schema'],
        wakeOn: ['storage_recovered'],
        stopWhen: 'engineering_resolved',
        nextAction: `轨迹库缺表或不可读（${reason}），属于结构性工程错误而非暂时等待。`,
        bucket: 'engineering_required',
      };
    case 'storage_busy':
      return {
        disposition: 'wait_for_change',
        missingFacts: ['unlocked_trajectory_store'],
        wakeOn: ['storage_recovered'],
        stopWhen: 'recovery_budget_exhausted',
        nextAction: '轨迹库短暂锁忙，系统将在后续周期自动重试，无需 Owner 处理。',
        bucket: 'system_waiting',
      };
    case 'independent_boundary_missing':
      return {
        disposition: 'wait_for_change',
        missingFacts: ['owner_reviewed_rule_boundary'],
        wakeOn: ['owner_boundary_reviewed'],
        stopWhen: 'source_retention_ends',
        nextAction: '独立质检试点模式下缺少已审阅规则边界；先完成文字原则审阅或等待边界落盘，无需额外手动操作。',
        bucket: 'system_waiting',
      };
    case 'storage_busy_or_unreadable':
      return {
        disposition: 'requires_engineering',
        missingFacts: ['readable_trajectory_store'],
        wakeOn: ['storage_recovered'],
        stopWhen: 'recovery_budget_exhausted',
        nextAction: '轨迹库不可读，需由工程侧排查。',
        bucket: 'engineering_required',
      };
    case 'ready_for_draft':
      return {
        disposition: 'wait_for_change',
        missingFacts: [],
        wakeOn: ['scribe_requeue'],
        stopWhen: 'source_retention_ends',
        nextAction: '来源事实与质量校验已通过，等待系统恢复起草。',
        bucket: 'auto_recoverable',
      };
    default:
      return {
        disposition: 'wait_for_change',
        missingFacts: [reason],
        wakeOn: ['verified_source_revision', 'consent_generation_changed'],
        stopWhen: 'source_retention_ends',
        nextAction: `规则来源校验暂未通过（${reason}），由系统在证据或授权变化后重新核查，无需 Owner 处理。`,
        bucket: 'system_waiting',
      };
  }
}

function extractHumanReviewContext(
  diagnosticJson: string | null,
): { readonly reasonCode: string; readonly detail?: string } | null {
  if (diagnosticJson === null) return null;
  const meta = parsePITaskMetadata(diagnosticJson);
  if (meta?.humanReviewContext?.reasonCode) {
    return {
      reasonCode: meta.humanReviewContext.reasonCode,
      ...(meta.humanReviewContext.detail !== undefined ? { detail: meta.humanReviewContext.detail } : {}),
    };
  }
  const parsed = safeJsonParse(diagnosticJson);
  if (!parsed.ok || !isRecord(parsed.value)) return null;
  const piMeta = Object.hasOwn(parsed.value, 'pi_metadata') ? parsed.value.pi_metadata : undefined;
  if (!isRecord(piMeta)) return null;
  const ctx = Object.hasOwn(piMeta, 'humanReviewContext') ? piMeta.humanReviewContext : undefined;
  if (!isRecord(ctx)) return null;
  const reasonCode = asNonEmptyString(Object.hasOwn(ctx, 'reasonCode') ? ctx.reasonCode : undefined);
  if (!reasonCode) return null;
  const detail = asNonEmptyString(Object.hasOwn(ctx, 'detail') ? ctx.detail : undefined);
  return { reasonCode, ...(detail ? { detail } : {}) };
}

export function isScribeSystemWaitTask(taskKind: string, diagnosticJson: string | null): boolean {
  if (taskKind !== 'scribe') return false;
  const preflightReason = extractIdentityPreflightReason(diagnosticJson);
  if (preflightReason !== null && SCRIBE_SYSTEM_WAIT_REASONS.has(preflightReason)) {
    return true;
  }
  const reviewContext = extractHumanReviewContext(diagnosticJson);
  return reviewContext !== null && SCRIBE_SYSTEM_WAIT_REASONS.has(reviewContext.reasonCode);
}

export function isOwnerActionableNeedsHumanReviewTask(input: {
  readonly taskKind: string;
  readonly diagnosticJson: string | null;
}): boolean {
  if (isScribeSystemWaitTask(input.taskKind, input.diagnosticJson)) {
    return false;
  }
  const reviewContext = extractHumanReviewContext(input.diagnosticJson);
  const reasonCode = reviewContext?.reasonCode;
  if (!reasonCode) return false;
  if (input.taskKind === 'artificer' && EVIDENCE_WAIT_REASON_CODES.has(reasonCode)) {
    return true;
  }
  if ((input.taskKind === 'evaluator' || input.taskKind === 'rollout_reviewer')
    && DECISION_CAPABLE_HUMAN_REVIEW_REASONS.has(reasonCode)) {
    return true;
  }
  return false;
}

/**
 * Classify a single `principle_candidates` row's admission state into the
 * unified disposition contract. Pure function (zero I/O).
 */
export function classifyCandidateAdmissionDisposition(input: {
  readonly candidateId: string;
  readonly status: string;
  readonly recommendationKind: string;
  readonly admissionDocument: CandidateAdmissionDocument;
  readonly checkedAt: string;
  readonly hostKind?: string;
}): EvidenceDispositionRecord | null {
  if (input.status !== 'pending') return null;
  const processing: AdmissionProcessingRecord | undefined = input.admissionDocument.processing;
  const evalRec = currentEvaluation(input.admissionDocument);
  const state = processing?.state ?? 'not_started';
  const blockedReason = processing?.blockedReason ?? evalRec?.reason ?? 'unknown';
  const revision = evalRec?.materialFingerprint ?? evalRec?.evaluationId ?? 'none';

  if (state === 'awaiting_owner' && blockedReason === 'reuse_pending_owner') {
    const deferred = typeof processing?.deferredAt === 'string' && Number.isFinite(Date.parse(processing.deferredAt));
    return {
      subject: `candidate/${input.candidateId}`,
      subjectKind: 'candidate',
      ...(input.hostKind ? { hostKind: input.hostKind } : {}),
      stage: 'candidate_reuse',
      capability: input.recommendationKind === 'rule' ? 'code_tool_hook' : 'text_principle',
      disposition: deferred ? 'wait_for_change' : 'requires_owner',
      reasonCode: deferred ? 'reuse_deferred' : 'reuse_pending_owner',
      rawReason: blockedReason,
      missingFacts: ['owner_reuse_or_create_decision'],
      allowedNext: ['approve_reuse', 'approve_create'],
      wakeOn: ['owner_decision'],
      stopWhen: 'owner_decision_recorded',
      evidenceRevision: revision,
      checkedAt: input.checkedAt,
      nextAction: deferred ? '已暂缓，可在工作台的暂缓列表中继续处理。' : '请在复用现有原则与新建原则之间做出选择。',
      ownerAction: deferred ? null : {
        actionId: 'decide_reuse_or_create',
        label: '决定复用或新建',
        surface: 'candidate_reuse',
      },
      recoveryPreview: {
        bucket: 'owner_decision_required',
        eligible: false,
        reason: 'reuse_pending_owner_requires_explicit_choice',
      },
    };
  }

  if (blockedReason.startsWith('candidate_kind_invalid')) {
    return {
      subject: `candidate/${input.candidateId}`,
      subjectKind: 'candidate',
      ...(input.hostKind ? { hostKind: input.hostKind } : {}),
      stage: 'candidate_admission',
      capability: 'text_principle',
      disposition: 'requires_engineering',
      reasonCode: 'candidate_kind_invalid',
      rawReason: blockedReason,
      missingFacts: ['valid_recommendation_kind'],
      allowedNext: ['engineering_repair'],
      wakeOn: ['none'],
      stopWhen: 'repaired_or_archived',
      evidenceRevision: revision,
      checkedAt: input.checkedAt,
      nextAction: '候选类型元数据异常，需工程侧核查后决定修复或归档，无需 Owner 处理。',
      ownerAction: null,
      recoveryPreview: {
        bucket: 'engineering_required',
        eligible: false,
        reason: blockedReason,
      },
    };
  }

  if (state === 'waiting_for_evidence') {
    const isLowConfidence = blockedReason.includes('confidence_below_threshold');
    return {
      subject: `candidate/${input.candidateId}`,
      subjectKind: 'candidate',
      ...(input.hostKind ? { hostKind: input.hostKind } : {}),
      stage: 'candidate_admission',
      capability: input.recommendationKind === 'rule' ? 'code_tool_hook' : 'text_principle',
      disposition: 'wait_for_change',
      reasonCode: isLowConfidence ? 'confidence_below_threshold' : blockedReason,
      rawReason: blockedReason,
      missingFacts: isLowConfidence ? ['new_verified_diagnosis_evidence'] : ['sufficient_admission_evidence'],
      allowedNext: ['wait_for_new_material'],
      wakeOn: isLowConfidence
        ? ['new_verified_diagnosis_round']
        : ['verified_source_revision', 'consent_generation_changed'],
      stopWhen: 'source_retention_ends',
      evidenceRevision: revision,
      checkedAt: input.checkedAt,
      nextAction: isLowConfidence
        ? '当前诊断置信度低于准入门槛。相同材料不会重复调用模型，出现可验证的新证据后系统会自动开启新轮次评估。'
        : '等待可验证的新证据到达后系统自动重新评估，无需 Owner 处理。',
      ownerAction: null,
      recoveryPreview: {
        bucket: isLowConfidence ? 'system_waiting' : 'auto_recoverable',
        eligible: !isLowConfidence,
        reason: blockedReason,
      },
    };
  }

  if (state === 'awaiting_owner' && evalRec?.decision === 'needs_evidence') {
    const isLowConfidence = isMechanicalNeedsEvidenceReason(evalRec.reason)
      && evalRec.reason.includes('confidence_below_threshold');
    return {
      subject: `candidate/${input.candidateId}`,
      subjectKind: 'candidate',
      ...(input.hostKind ? { hostKind: input.hostKind } : {}),
      stage: 'candidate_admission',
      capability: input.recommendationKind === 'rule' ? 'code_tool_hook' : 'text_principle',
      disposition: isLowConfidence ? 'inconclusive' : 'wait_for_change',
      reasonCode: isLowConfidence ? 'historical_low_confidence_hold' : 'historical_needs_evidence_hold',
      rawReason: `${evalRec.decision}:${evalRec.reason}`,
      missingFacts: isLowConfidence ? ['new_verified_diagnosis_evidence'] : ['claim_evidence'],
      allowedNext: ['preserve_historical_authority', 'retain_as_clue'],
      wakeOn: ['none'],
      stopWhen: 'historical_hold_preserved',
      evidenceRevision: revision,
      checkedAt: input.checkedAt,
      nextAction: isLowConfidence
        ? '历史记录：因低置信度停留在 awaiting_owner。原权威状态保持不变；未出现新证据时不重复消耗模型。'
        : '历史记录：因主张证据不足停留在 awaiting_owner。原权威状态保持不变，仅可通过新材料或治理决定解除。',
      ownerAction: null,
      recoveryPreview: {
        bucket: 'terminal_or_ineligible',
        eligible: false,
        reason: 'historical_awaiting_owner_authority_preserved',
      },
    };
  }

  if (state === 'exhausted') {
    return {
      subject: `candidate/${input.candidateId}`,
      subjectKind: 'candidate',
      ...(input.hostKind ? { hostKind: input.hostKind } : {}),
      stage: 'candidate_admission',
      capability: 'text_principle',
      disposition: 'requires_engineering',
      reasonCode: 'candidate_processing_exhausted',
      rawReason: blockedReason,
      missingFacts: ['post_processing_recovery'],
      allowedNext: ['engineering_inspect'],
      wakeOn: ['none'],
      stopWhen: 'retry_budget_exhausted',
      evidenceRevision: revision,
      checkedAt: input.checkedAt,
      nextAction: '候选后处理重试预算已耗尽，需工程侧排查原因。',
      ownerAction: null,
      recoveryPreview: {
        bucket: 'engineering_required',
        eligible: false,
        reason: blockedReason,
      },
    };
  }

  return null;
}

/**
 * Pure read-only scan over `state.db` producing the unified disposition report.
 * Never writes, never calls LLMs, never swallows corruption silently.
 */
export function readStateEvidenceDisposition(
  connection: SqliteConnection,
  options: ReadStateEvidenceDispositionOptions = {},
): StateEvidenceDispositionReport {
  const checkedAt = options.nowIso ?? new Date().toISOString();
  const maxItems = Math.max(1, Math.min(options.maxItems ?? DEFAULT_MAX_ITEMS, 2000));
  const db = connection.getDb();
  const items: EvidenceDispositionRecord[] = [];
  const unavailable: { source: string; reason: string }[] = [];
  const groupMap = new Map<string, {
    hostKind: string;
    purpose: string;
    reasonCode: string;
    count: number;
    sampleSubjects: string[];
    nextAction: string;
  }>();

  let approvalsPending = 0;
  let evaluatorRolloutOwnerDecisions = 0;
  let artificerOwnerEvidenceWaits = 0;
  let candidateReusePendingOwner = 0;
  let candidateWaitingForEvidence = 0;
  let candidateHistoricalNeedsEvidence = 0;
  let candidateInvalidKind = 0;
  let scribeSourceRuleWaiting = 0;
  let scribeLegacyBindingWaiting = 0;
  let rolloutDispatchRefusedMissing = 0;
  let artificerCapabilityGaps = 0;
  let failedTasks = 0;
  let dependencyFailedPending = 0;
  let diagFamilyBlockedPending = 0;
  let runnablePending = 0;
  let unreadableOrCorrupt = 0;
  let ownerActionRequired = 0;
  let systemWaiting = 0;
  let engineeringIssues = 0;
  let recoverableBacklog = 0;
  let inconclusiveOrEnded = 0;

  const recordGroup = (input: {
    hostKind: string;
    purpose: string;
    reasonCode: string;
    subject: string;
    nextAction: string;
  }): void => {
    const { hostKind, purpose, reasonCode, subject, nextAction } = input;
    const key = `${hostKind}::${purpose}::${reasonCode}`;
    const existing = groupMap.get(key);
    if (existing) {
      existing.count += 1;
      if (existing.sampleSubjects.length < 5) existing.sampleSubjects.push(subject);
      return;
    }
    groupMap.set(key, { hostKind, purpose, reasonCode, count: 1, sampleSubjects: [subject], nextAction });
  };

  const pushItem = (rec: EvidenceDispositionRecord): void => {
    items.push(rec);
    switch (rec.disposition) {
      case 'requires_owner':
        ownerActionRequired += 1;
        break;
      case 'wait_for_change':
      case 'ready':
        systemWaiting += 1;
        break;
      case 'requires_engineering':
      case 'restricted':
        engineeringIssues += 1;
        break;
      case 'inconclusive':
      case 'not_applicable':
        inconclusiveOrEnded += 1;
        break;
    }
    if (rec.recoveryPreview?.bucket === 'auto_recoverable') {
      recoverableBacklog += 1;
    }
  };

  // 1. Pending approvals (preserve existing Owner authority & order).
  try {
    const approvalRows = db.prepare(`
      SELECT approval_id, artifact_id, channel, requested_at
      FROM approvals
      WHERE status = 'pending'
      ORDER BY requested_at ASC, approval_id ASC
    `).all();
    for (const raw of approvalRows) {
      if (!isRecord(raw)) continue;
      const approvalId = asNonEmptyString(raw.approval_id);
      if (!approvalId) continue;
      const channel = asNonEmptyString(raw.channel) ?? 'unknown';
      const artifactId = asNonEmptyString(raw.artifact_id) ?? 'unknown';
      approvalsPending += 1;
      pushItem({
        subject: `approval/${approvalId}`,
        subjectKind: 'approval',
        stage: 'approval',
        capability: channel,
        disposition: 'requires_owner',
        reasonCode: 'pending_approval',
        missingFacts: ['owner_approval_decision'],
        allowedNext: ['approve', 'reject', 'defer'],
        wakeOn: ['owner_decision'],
        stopWhen: 'owner_decision_recorded',
        evidenceRevision: artifactId,
        checkedAt,
        nextAction: `等待 Owner 审批（通道：${channel}）。`,
        ownerAction: {
          actionId: 'review_approval',
          label: '前往审批',
          surface: 'approvals',
        },
        recoveryPreview: {
          bucket: 'owner_decision_required',
          eligible: false,
          reason: 'pending_owner_approval',
        },
      });
    }
  } catch (err) {
    if (!isMissingTableError(err)) {
      unavailable.push({ source: 'approvals', reason: err instanceof Error ? err.message : 'query_failed' });
    }
  }

  // 2. Tasks: status map for dependency checks + classification of failed / NHR / pending.
  try {
    const taskRows = db.prepare(`
      SELECT task_id, task_kind, status, input_ref, last_error, diagnostic_json, created_at, updated_at, attempt_count, max_attempts
      FROM tasks
      WHERE status IN ('pending', 'retry_wait', 'leased', 'needs_human_review', 'failed')
      ORDER BY created_at ASC, task_id ASC
    `).all();
    const statusById = new Map<string, string>();
    const lastErrorById = new Map<string, string>();
    for (const raw of taskRows) {
      if (!isRecord(raw)) continue;
      const taskId = asNonEmptyString(raw.task_id);
      const status = asNonEmptyString(raw.status);
      if (taskId && status) statusById.set(taskId, status);
      const lastError = asNonEmptyString(raw.last_error);
      if (taskId && lastError) lastErrorById.set(taskId, lastError);
    }

    // Completed parents are deliberately omitted from the displayed task rows.
    // Resolve just the referenced dependencies missing from that projection.
    const dependencyStatus = db.prepare('SELECT status FROM tasks WHERE task_id = ?');
    const getDependencyStatus = (depId: string): string => {
      const known = statusById.get(depId);
      if (known !== undefined) return known;
      const row = dependencyStatus.get(depId);
      const status = isRecord(row) ? asNonEmptyString(row.status) ?? 'missing' : 'missing';
      statusById.set(depId, status);
      return status;
    };

    for (const raw of taskRows) {
      if (!isRecord(raw)) continue;
      const taskId = asNonEmptyString(raw.task_id);
      const taskKind = asNonEmptyString(raw.task_kind);
      const status = asNonEmptyString(raw.status);
      if (!taskId || !taskKind || !status) continue;
      const diagnosticJson = typeof raw.diagnostic_json === 'string' ? raw.diagnostic_json : null;
      const lastError = asNonEmptyString(raw.last_error) ?? undefined;
      const hostKind = extractHostKindFromDiagnostic(diagnosticJson);
      const updatedAt = asNonEmptyString(raw.updated_at) ?? checkedAt;

      if (status === 'pending' || status === 'retry_wait') {
        const deps = extractDependencyIds(diagnosticJson);
        const blockingDeps = deps.filter((depId) => getDependencyStatus(depId) !== 'succeeded');
        if (blockingDeps.length > 0) {
          dependencyFailedPending += 1;
          const isDiagChild = taskKind === 'diag_distiller' || taskKind === 'diag_router';
          if (isDiagChild) diagFamilyBlockedPending += 1;
          const failedDeps = blockingDeps.filter((depId) => getDependencyStatus(depId) === 'failed');
          const primaryDep = failedDeps[0] ?? blockingDeps[0] ?? 'unknown';
          const primaryDepStatus = getDependencyStatus(primaryDep);
          const isFailedDep = primaryDepStatus === 'failed';
          const parentErr = isFailedDep
            ? (lastErrorById.get(primaryDep) ?? 'parent_failed')
            : primaryDepStatus;
          const reasonCode = isFailedDep ? 'upstream_dependency_failed' : 'upstream_dependency_blocked';
          pushItem({
            subject: `task/${taskId}`,
            subjectKind: 'task',
            ...(hostKind ? { hostKind } : {}),
            stage: taskKind,
            capability: isDiagChild ? 'diagnosis' : 'internalization',
            disposition: 'wait_for_change',
            reasonCode,
            rawReason: parentErr,
            missingFacts: blockingDeps.map((depId) => `upstream_succeeded:${depId}`),
            allowedNext: ['wait_for_upstream_recovery'],
            wakeOn: ['dependency_completed'],
            stopWhen: 'upstream_terminal_unrecoverable',
            evidenceRevision: `${primaryDep}:${parentErr}`,
            checkedAt,
            nextAction: isFailedDep
              ? `上游任务 ${primaryDep} 失败（${parentErr}），本子任务不会进入可运行队列，也不会抢占正常任务。`
              : `上游任务 ${primaryDep} 尚未成功（当前状态：${parentErr}），本子任务等待上游完成后再运行。`,
            ownerAction: null,
            recoveryPreview: {
              bucket: isFailedDep ? 'engineering_required' : 'system_waiting',
              eligible: false,
              reason: isFailedDep ? `blocked_by_failed_parent:${primaryDep}` : `blocked_by_upstream:${primaryDep}:${parentErr}`,
              ...(isFailedDep
                ? {
                    commandHint: isDiagChild
                      ? 'pd runtime recovery failed-task --task-id <diagnostician-parent>'
                      : `pd runtime recovery failed-task --task-id ${primaryDep}`,
                  }
                : {}),
            },
          });
          if (isFailedDep) {
            recordGroup({ hostKind: hostKind ?? 'workspace', purpose: taskKind, reasonCode, subject: `task/${taskId}`, nextAction: '先排查并恢复失败的上游父任务。' });
          }
        } else if (status === 'pending') {
          runnablePending += 1;
        }
        continue;
      }

      if (status === 'failed') {
        failedTasks += 1;
        const isUnbound = diagnosticJson !== null && diagnosticJson.includes('evidence_ref_unbound');
        const reasonCode = isUnbound
          ? 'evidence_ref_unbound'
          : lastError === 'rate_limit'
            ? 'rate_limit'
            : lastError && lastError.startsWith('policy_source_tool_call_missing:')
              ? 'policy_source_tool_call_missing'
              : (lastError ?? 'execution_failed');
        const isTransient = reasonCode === 'rate_limit';
        pushItem({
          subject: `task/${taskId}`,
          subjectKind: 'task',
          ...(hostKind ? { hostKind } : {}),
          stage: taskKind,
          capability: taskKind.startsWith('diag') ? 'diagnosis' : 'internalization',
          disposition: isTransient ? 'wait_for_change' : 'requires_engineering',
          reasonCode,
          ...(lastError ? { rawReason: lastError } : {}),
          missingFacts: isUnbound ? ['valid_bound_evidence_refs'] : [reasonCode],
          allowedNext: ['inspect_failure_diagnostics'],
          wakeOn: isTransient ? ['retry_window'] : ['none'],
          stopWhen: 'retry_budget_exhausted',
          evidenceRevision: updatedAt,
          checkedAt,
          nextAction: isTransient
            ? '模型限流导致的失败，可在限流缓解后按受控恢复入口重试。'
            : isUnbound
              ? '诊断输出引用了未绑定证据，需核查输入可见证据与引用校验逻辑。'
              : `任务执行失败（${reasonCode}），请通过失败任务详情或只读恢复预览排查。`,
          ownerAction: null,
          recoveryPreview: {
            bucket: isTransient ? 'auto_recoverable' : 'engineering_required',
            eligible: isTransient,
            reason: reasonCode,
            commandHint: `pd runtime recovery failed-task --task-id ${taskId}`,
          },
        });
        recordGroup({ hostKind: hostKind ?? 'workspace', purpose: taskKind, reasonCode, subject: `task/${taskId}`, nextAction: '查看失败详情与恢复预览。' });
        continue;
      }

      if (status !== 'needs_human_review') continue;

      const piTask = hydratePITaskRecord({
        taskId,
        taskKind,
        status: 'needs_human_review',
        attemptCount: typeof raw.attempt_count === 'number' ? raw.attempt_count : 0,
        maxAttempts: typeof raw.max_attempts === 'number' ? raw.max_attempts : 0,
        createdAt: asNonEmptyString(raw.created_at) ?? checkedAt,
        updatedAt,
        diagnosticJson: diagnosticJson ?? undefined,
      });
      const reviewContext = piTask?.humanReviewContext ?? extractHumanReviewContext(diagnosticJson);
      const preflightReason = extractIdentityPreflightReason(diagnosticJson);
      const reviewReason = reviewContext?.reasonCode ?? preflightReason ?? 'needs_human_review';

      if (taskKind === 'scribe' && isScribeSystemWaitTask(taskKind, diagnosticJson)) {
        const isLegacyBinding = preflightReason === 'awaiting_owner_binding';
        if (isLegacyBinding) scribeLegacyBindingWaiting += 1;
        else scribeSourceRuleWaiting += 1;

        let effectiveReason = preflightReason ?? reviewReason;
        const isDispatchUnconfirmed = effectiveReason === 'source_rule_dispatch_unconfirmed'
          || reviewReason === 'source_rule_dispatch_unconfirmed';
        const candidateId = extractCandidateIdFromScribeTaskId(taskId);
        if (candidateId && options.sourceMaterialAuthorization && !isDispatchUnconfirmed) {
          try {
            const assoc = withRecordedSourceRuleAssociation(
              {
                connection,
                candidateId,
                sourceMaterialAuthorization: options.sourceMaterialAuthorization,
              },
              (res) => {
                if (res.status === 'waiting') return { reason: res.reason };
                if (options.assessSourceRuleFact) {
                  const assessed = options.assessSourceRuleFact(res.fact);
                  if (!assessed.ok) return { reason: assessed.reason ?? 'source_quality_unavailable' };
                  return { reason: 'ready_for_draft', quality: assessed.quality };
                }
                return { reason: 'already_recorded' };
              },
            );
            effectiveReason = assoc.reason;
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            effectiveReason = /no such table|no such column/i.test(msg)
              ? 'schema_table_missing'
              : /SQLITE_BUSY|database is locked/i.test(msg)
                ? 'storage_busy'
                : 'storage_unreadable';
          }
        }
        const mapped = mapScribeAssociationReasonToDisposition(effectiveReason);
        pushItem({
          subject: `task/${taskId}`,
          subjectKind: 'task',
          ...(hostKind ? { hostKind } : {}),
          stage: 'source_quality',
          capability: 'code_tool_hook',
          disposition: mapped.disposition,
          reasonCode: effectiveReason,
          rawReason: preflightReason ?? reviewReason,
          missingFacts: mapped.missingFacts,
          allowedNext: ['retain_prompt_result'],
          wakeOn: mapped.wakeOn,
          stopWhen: mapped.stopWhen,
          evidenceRevision: updatedAt,
          checkedAt,
          nextAction: mapped.nextAction,
          ownerAction: null,
          recoveryPreview: {
            bucket: mapped.bucket,
            eligible: effectiveReason === 'ready_for_draft',
            reason: effectiveReason,
          },
        });
        if (mapped.disposition === 'requires_engineering' || mapped.disposition === 'restricted') {
          recordGroup({ hostKind: hostKind ?? 'workspace', purpose: 'code_tool_hook', reasonCode: effectiveReason, subject: `task/${taskId}`, nextAction: mapped.nextAction });
        }
        continue;
      }

      if (taskKind === 'artificer' && EVIDENCE_WAIT_REASON_CODES.has(reviewReason)) {
        artificerOwnerEvidenceWaits += 1;
        pushItem({
          subject: `task/${taskId}`,
          subjectKind: 'task',
          ...(hostKind ? { hostKind } : {}),
          stage: 'artificer_evidence',
          capability: 'code_tool_hook',
          disposition: 'requires_owner',
          reasonCode: reviewReason,
          missingFacts: ['owner_behavior_examples'],
          allowedNext: ['attach_behavior_examples', 'resume_after_attach'],
          wakeOn: ['owner_evidence_attached'],
          stopWhen: 'owner_evidence_resumed',
          evidenceRevision: updatedAt,
          checkedAt,
          nextAction: '请补充正反行为示例后恢复规则编译。',
          ownerAction: {
            actionId: 'attach_owner_evidence',
            label: '补充行为示例',
            surface: 'artificer_evidence',
          },
          recoveryPreview: {
            bucket: 'owner_decision_required',
            eligible: false,
            reason: reviewReason,
            commandHint: `pd runtime internalization evidence list --json`,
          },
        });
        continue;
      }

      if (taskKind === 'artificer'
        && (reviewReason === 'trusted_fact_provider_absent' || reviewReason === 'unsupported:fact_unavailable')) {
        artificerCapabilityGaps += 1;
        pushItem({
          subject: `task/${taskId}`,
          subjectKind: 'task',
          ...(hostKind ? { hostKind } : {}),
          stage: 'artificer_preflight',
          capability: 'code_tool_hook',
          disposition: 'requires_engineering',
          reasonCode: reviewReason,
          missingFacts: reviewReason === 'trusted_fact_provider_absent'
            ? ['host_trusted_fact_provider']
            : ['observable_runtime_fact'],
          allowedNext: ['retain_prompt_result'],
          wakeOn: ['host_capability_updated'],
          stopWhen: 'capability_matrix_unchanged',
          evidenceRevision: updatedAt,
          checkedAt,
          nextAction: '当前宿主缺少所需的可信事实提供方，属于宿主能力缺口。无需 Owner 补造一次性证明。',
          ownerAction: null,
          recoveryPreview: {
            bucket: 'engineering_required',
            eligible: false,
            reason: reviewReason,
          },
        });
        recordGroup({ hostKind: hostKind ?? 'workspace', purpose: 'artificer_fact_provider', reasonCode: reviewReason, subject: `task/${taskId}`, nextAction: '补齐宿主可信事实提供方，或仅保留文字原则。' });
        continue;
      }

      if (taskKind === 'rollout_reviewer' && reviewReason === HUMAN_REVIEW_REASON.rolloutDispatchRefused) {
        const detail = asNonEmptyString(reviewContext?.detail) ?? 'unknown';
        if (detail === 'missing') rolloutDispatchRefusedMissing += 1;
        const canResumeIntent = hasPendingCompletionIntent(diagnosticJson);
        pushItem({
          subject: `task/${taskId}`,
          subjectKind: 'task',
          ...(hostKind ? { hostKind } : {}),
          stage: 'rollout_dispatch',
          capability: piTask?.channel ?? 'prompt',
          disposition: 'wait_for_change',
          reasonCode: detail === 'missing' ? 'rollout_target_principle_missing' : 'rollout_dispatch_refused',
          rawReason: `${reviewReason}:${detail}`,
          missingFacts: detail === 'missing' ? ['canonical_principle_identity'] : [detail],
          allowedNext: canResumeIntent ? ['resume_dispatch_when_identity_resolved'] : ['inspect_dispatch_refusal'],
          wakeOn: ['target_principle_recorded'],
          stopWhen: 'target_archived_or_conflicted',
          evidenceRevision: updatedAt,
          checkedAt,
          nextAction: detail === 'missing'
            ? '产物已形成但缺少正式原则身份，派发被安全拦截。目标原则落账后系统可仅恢复派发步骤（不重跑模型）。'
            : `派发被安全拦截（${detail}），无需 Owner 猜测。`,
          ownerAction: null,
          recoveryPreview: {
            bucket: canResumeIntent ? 'auto_recoverable' : 'engineering_required',
            eligible: false,
            reason: `rollout_dispatch_refused:${detail}`,
          },
        });
        recordGroup({ hostKind: hostKind ?? 'workspace', purpose: piTask?.channel ?? 'prompt', reasonCode: 'rollout_dispatch_refused', subject: `task/${taskId}`, nextAction: '等待目标原则落账后安全恢复派发。' });
        continue;
      }

      if (isOwnerActionableNeedsHumanReviewTask({ taskKind, diagnosticJson })) {
        evaluatorRolloutOwnerDecisions += 1;
        pushItem({
          subject: `task/${taskId}`,
          subjectKind: 'task',
          ...(hostKind ? { hostKind } : {}),
          stage: taskKind,
          capability: piTask?.channel ?? 'unknown',
          disposition: 'requires_owner',
          reasonCode: reviewReason,
          missingFacts: ['owner_governance_verdict'],
          allowedNext: ['accept_current', 'revise_once', 'reject_current'],
          wakeOn: ['owner_decision'],
          stopWhen: 'owner_decision_recorded',
          evidenceRevision: updatedAt,
          checkedAt,
          nextAction: '机器评审需要 Owner 做出明确裁决。',
          ownerAction: {
            actionId: 'review_owner_decision',
            label: '前往裁决',
            surface: 'owner_decisions',
          },
          recoveryPreview: {
            bucket: 'owner_decision_required',
            eligible: false,
            reason: reviewReason,
          },
        });
        continue;
      }

      // Remaining uncategorized NHR tasks are treated as engineering/recovery items, NEVER Owner spam.
      pushItem({
        subject: `task/${taskId}`,
        subjectKind: 'task',
        ...(hostKind ? { hostKind } : {}),
        stage: taskKind,
        capability: piTask?.channel ?? 'unknown',
        disposition: 'requires_engineering',
        reasonCode: reviewReason,
        missingFacts: ['technical_review'],
        allowedNext: ['inspect_failure_diagnostics'],
        wakeOn: ['none'],
        stopWhen: 'resolved_by_operator',
        evidenceRevision: updatedAt,
        checkedAt,
        nextAction: `任务停留在 needs_human_review（${reviewReason}），不属于 Owner 审批决策，需工程侧核查。`,
        ownerAction: null,
        recoveryPreview: {
          bucket: 'engineering_required',
          eligible: false,
          reason: reviewReason,
        },
      });
    }
  } catch (err) {
    if (!isMissingTableError(err)) {
      unavailable.push({ source: 'tasks', reason: err instanceof Error ? err.message : 'query_failed' });
    }
  }

  // 3. Pending principle candidates (parse admission_json strictly; fail loud on corruption).
  try {
    const candidateRows = db.prepare(`
      SELECT candidate_id, status, recommendation_kind, admission_json
      FROM principle_candidates
      WHERE status = 'pending'
      ORDER BY created_at ASC, candidate_id ASC
    `).all();
    for (const raw of candidateRows) {
      if (!isRecord(raw)) continue;
      const candidateId = asNonEmptyString(raw.candidate_id);
      const status = asNonEmptyString(raw.status);
      if (!candidateId || !status) continue;
      const recommendationKind = asNonEmptyString(raw.recommendation_kind) ?? 'unknown';
      const admissionJson = typeof raw.admission_json === 'string' ? raw.admission_json : null;
      if (!admissionJson) continue;
      const parsed = parseAdmissionDocument(admissionJson);
      if (!parsed.ok || !parsed.document) {
        const parseReason = parsed.ok ? 'admission_json_empty' : parsed.reason;
        unreadableOrCorrupt += 1;
        pushItem({
          subject: `candidate/${candidateId}`,
          subjectKind: 'candidate',
          stage: 'candidate_admission',
          capability: recommendationKind,
          disposition: 'requires_engineering',
          reasonCode: 'admission_json_corrupt',
          rawReason: parseReason,
          missingFacts: ['valid_admission_document'],
          allowedNext: ['engineering_inspect'],
          wakeOn: ['none'],
          stopWhen: 'repaired_or_archived',
          evidenceRevision: 'corrupt',
          checkedAt,
          nextAction: `候选准入记录损坏（${parseReason}），未当作“无待办”处理，需工程排查。`,
          ownerAction: null,
          recoveryPreview: {
            bucket: 'engineering_required',
            eligible: false,
            reason: parseReason,
          },
        });
        continue;
      }
      const classified = classifyCandidateAdmissionDisposition({
        candidateId,
        status,
        recommendationKind,
        admissionDocument: parsed.document,
        checkedAt,
      });
      if (!classified) continue;
      if (classified.reasonCode === 'reuse_pending_owner') candidateReusePendingOwner += 1;
      else if (classified.reasonCode === 'candidate_kind_invalid') candidateInvalidKind += 1;
      else if (classified.reasonCode.startsWith('historical_')) candidateHistoricalNeedsEvidence += 1;
      else candidateWaitingForEvidence += 1;
      pushItem(classified);
    }
  } catch (err) {
    if (!isMissingTableError(err)) {
      unavailable.push({ source: 'principle_candidates', reason: err instanceof Error ? err.message : 'query_failed' });
    }
  }

  // Preserve the Owner review list before consumer pagination. Deferred
  // reuse remains a passive wait and does not count as active Owner work.
  const isReviewItem = (item: EvidenceDispositionRecord): boolean =>
    item.disposition === 'requires_owner' || item.reasonCode === 'reuse_deferred';
  const reviewItems = items.filter(isReviewItem);
  const diagnosticItems = items.filter((item) => !isReviewItem(item));
  const remainingBudget = Math.max(0, maxItems - reviewItems.length);
  const boundedItems = [...reviewItems, ...diagnosticItems.slice(0, remainingBudget)];
  return {
    checkedAt,
    readOnly: true,
    summary: {
      ownerActionRequired,
      systemWaiting,
      engineeringIssues,
      recoverableBacklog,
      inconclusiveOrEnded,
      unreadableOrCorrupt,
      dependencyBlockedPending: dependencyFailedPending,
      runnablePending,
    },
    breakdown: {
      approvalsPending,
      evaluatorRolloutOwnerDecisions,
      artificerOwnerEvidenceWaits,
      candidateReusePendingOwner,
      candidateWaitingForEvidence,
      candidateHistoricalNeedsEvidence,
      candidateInvalidKind,
      scribeSourceRuleWaiting,
      scribeLegacyBindingWaiting,
      rolloutDispatchRefusedMissing,
      artificerCapabilityGaps,
      failedTasks,
      dependencyFailedPending,
      diagFamilyBlockedPending,
    },
    engineeringGroups: [...groupMap.entries()].map(([key, group]) => ({ key, ...group })),
    items: boundedItems,
    totalItems: items.length,
    truncated: items.length > maxItems,
    unavailable,
  };
}
