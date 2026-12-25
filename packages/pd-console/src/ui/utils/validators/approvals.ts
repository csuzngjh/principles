/**
 * Principle approval records, approve blocks, strategic conflicts and approval groups.
 *
 * One domain slice of the validators barrel: ../validators.ts owns the module's
 * Runtime Contract rules and re-exports everything here, so consumers keep
 * importing from `../validators.js`.
 */

import type { PromptInjectionBudgetStatus } from '../../../shared/prompt-injection-contract.js';
import { isBoolean, isNumber, isObject, isString, validateArray } from './primitives.js';
import { validatePromptInjectionBudgetStatus } from './prompt-injection.js';

// ── Approvals validators ──────────────────────────────────────────────────────

export interface ApprovalRecordData {
  approvalId: string;
  artifactId: string;
  channel: string;
  riskLevel: string;
  status: string;
  confidence: number | undefined;
  requestedAt: string;
  decidedAt: string | undefined;
  decidedBy: string | undefined;
  decisionNote: string | undefined;
  rejectionReason: string | undefined;
  summary: string | undefined;
  triggerReason: string | undefined;
  confidenceLabel: string | undefined;
  confidenceExplanation: string | undefined;
  effectDescription: string | undefined;
  rejectionEffect: string | undefined;
  isMvpProven?: boolean;
  /** PRI-890: non-fatal server warnings on the approve response (e.g. prompt
   * injection budget exclusion). Absent means no warning. */
  warning?: string;
  briefAuditFailed?: boolean;
}

function validateApprovalRecord(v: unknown): ApprovalRecordData | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'approvalId') || !isString(v.approvalId)) return null;
  if (!Object.hasOwn(v, 'artifactId') || !isString(v.artifactId)) return null;
  if (!Object.hasOwn(v, 'channel') || !isString(v.channel)) return null;
  if (!Object.hasOwn(v, 'riskLevel') || !isString(v.riskLevel)) return null;
  if (!Object.hasOwn(v, 'status') || !isString(v.status)) return null;
  if (Object.hasOwn(v, 'confidence') && !isNumber(v.confidence)) return null;
  if (!Object.hasOwn(v, 'requestedAt') || !isString(v.requestedAt)) return null;

  const result: ApprovalRecordData = {
    approvalId: v.approvalId, artifactId: v.artifactId, channel: v.channel,
    riskLevel: v.riskLevel, status: v.status,
    confidence: Object.hasOwn(v, 'confidence') && isNumber(v.confidence) ? v.confidence : undefined,
    requestedAt: v.requestedAt,
    decidedAt: Object.hasOwn(v, 'decidedAt') && isString(v.decidedAt) ? v.decidedAt : undefined,
    decidedBy: Object.hasOwn(v, 'decidedBy') && isString(v.decidedBy) ? v.decidedBy : undefined,
    decisionNote: Object.hasOwn(v, 'decisionNote') && isString(v.decisionNote) ? v.decisionNote : undefined,
    rejectionReason: Object.hasOwn(v, 'rejectionReason') && isString(v.rejectionReason) ? v.rejectionReason : undefined,
    summary: Object.hasOwn(v, 'summary') && isString(v.summary) ? v.summary : undefined,
    triggerReason: Object.hasOwn(v, 'triggerReason') && isString(v.triggerReason) ? v.triggerReason : undefined,
    confidenceLabel: Object.hasOwn(v, 'confidenceLabel') && isString(v.confidenceLabel) ? v.confidenceLabel : undefined,
    confidenceExplanation: Object.hasOwn(v, 'confidenceExplanation') && isString(v.confidenceExplanation) ? v.confidenceExplanation : undefined,
    effectDescription: Object.hasOwn(v, 'effectDescription') && isString(v.effectDescription) ? v.effectDescription : undefined,
    rejectionEffect: Object.hasOwn(v, 'rejectionEffect') && isString(v.rejectionEffect) ? v.rejectionEffect : undefined,
  };
  if (Object.hasOwn(v, 'isMvpProven') && isBoolean(v.isMvpProven)) result.isMvpProven = v.isMvpProven;
  if (v.briefAuditFailed === true) result.briefAuditFailed = true;
  if (Object.hasOwn(v, 'warning') && isString(v.warning)) result.warning = v.warning;
  return result;
}

export interface ApprovalListResultData {
  items: ApprovalRecordData[];
  total: number;
  stats: { pending: number; approved: number; rejected: number; cancelled: number };
}

export function validateApprovalListResult(v: unknown): ApprovalListResultData | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'items') || !Array.isArray(v.items)) return null;
  if (!Object.hasOwn(v, 'total') || !isNumber(v.total)) return null;
  if (!Object.hasOwn(v, 'stats') || !isObject(v.stats)) return null;
  const { stats } = v;
  if (!Object.hasOwn(stats, 'pending') || !isNumber(stats.pending)) return null;
  if (!Object.hasOwn(stats, 'approved') || !isNumber(stats.approved)) return null;
  if (!Object.hasOwn(stats, 'rejected') || !isNumber(stats.rejected)) return null;
  if (!Object.hasOwn(stats, 'cancelled') || !isNumber(stats.cancelled)) return null;
  const items = validateArray(v.items, validateApprovalRecord);
  if (items === null) return null;
  return { items, total: v.total, stats: { pending: stats.pending, approved: stats.approved, rejected: stats.rejected, cancelled: stats.cancelled } };
}

// Re-export the private validateApprovalRecord for direct use
export { validateApprovalRecord as validateApprovalRecordDirect };

// ── Approval group validators ─────────────────────────────────────────────────

export interface ApprovalApproveBlockData {
  code: 'identity_unresolved' | 'artifact_unavailable' | 'budget_exceeded' | 'route_unconfirmed' | 'authority_unreadable' | 'content_unconfirmed' | 'strategic_conflict_unconfirmed' | 'owner_boundary_conflict' | 'core_principle_conflict';
  reason: string;
  nextAction: string;
}

const APPROVE_BLOCK_CODES: readonly ApprovalApproveBlockData['code'][] = [
  'identity_unresolved',
  'artifact_unavailable',
  'budget_exceeded',
  'route_unconfirmed',
  'authority_unreadable',
  'content_unconfirmed',
  'strategic_conflict_unconfirmed',
  // PRI-1238: the strategic gate refuses boundary (non-negotiables /
  // stop-escalation) and core-principle conflicts with these codes. Dropping
  // them here would hide a REAL server fence and offer a button the server
  // rejects (the P2-1 bug class).
  'owner_boundary_conflict',
  'core_principle_conflict',
];

function validateApproveBlock(value: unknown): ApprovalApproveBlockData | undefined {
  if (!isObject(value)) return undefined;
  const { code } = value;
  if (!isString(code) || !APPROVE_BLOCK_CODES.includes(code as ApprovalApproveBlockData['code'])) return undefined;
  if (!isString(value.reason) || !isString(value.nextAction)) return undefined;
  return { code: code as ApprovalApproveBlockData['code'], reason: value.reason, nextAction: value.nextAction };
}

export interface StrategicConflictData {
  isV2: boolean;
  relevance: string | null;
  conflictStatus: string | null;
  conflicts: { against: string; ref: string; status: string }[];
  resolved: boolean;
  blockCode: string | null;
  reason: string | null;
  nextAction: string | null;
}

/**
 * rc-1/rc-2: the verdict is server data, so every field is re-validated. A
 * malformed verdict is dropped entirely — the card then falls back to its
 * existing readiness rules instead of rendering an unverified claim.
 */
export function validateStrategicConflict(v: unknown): StrategicConflictData | undefined {
  if (!isObject(v)) return undefined;
  if (typeof v.isV2 !== 'boolean' || typeof v.resolved !== 'boolean') return undefined;
  const nullableString = (key: string): string | null | undefined => {
    if (!Object.hasOwn(v, key)) return null;
    const value = v[key];
    return typeof value === 'string' ? value : value === null ? null : undefined;
  };
  const relevance = nullableString('relevance');
  const conflictStatus = nullableString('conflictStatus');
  const blockCode = nullableString('blockCode');
  const reason = nullableString('reason');
  const nextAction = nullableString('nextAction');
  if (relevance === undefined || conflictStatus === undefined || blockCode === undefined || reason === undefined || nextAction === undefined) {
    return undefined;
  }
  const conflicts: StrategicConflictData['conflicts'] = [];
  if (Object.hasOwn(v, 'conflicts')) {
    if (!Array.isArray(v.conflicts)) return undefined;
    for (const entry of v.conflicts) {
      if (!isObject(entry)) return undefined;
      if (typeof entry.against !== 'string' || typeof entry.ref !== 'string' || typeof entry.status !== 'string') return undefined;
      conflicts.push({ against: entry.against, ref: entry.ref, status: entry.status });
    }
  }
  return { isV2: v.isV2, relevance, conflictStatus, conflicts, resolved: v.resolved, blockCode, reason, nextAction };
}

export interface ApprovalGroupRecordData {
  id: string;
  artifactId: string;
  channel: string;
  createdAt: string;
  status: string;
  /** Server-proven reason THIS record cannot be approved right now. */
  initialPromptPending?: true;
  approveBlock?: ApprovalApproveBlockData;
  /** This record's own revision review is incomplete; absent = no such defect. */
  revisionReviewUnavailable?: boolean;
  /**
   * SIA v1.2: this record's OWN strategic-conflict verdict. Per-approval, never
   * per-group — sibling records can carry different conflict states.
   */
  strategicConflict?: StrategicConflictData;
}

function validateApprovalGroupRecord(v: unknown): ApprovalGroupRecordData | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'id') || !isString(v.id)) return null;
  if (!Object.hasOwn(v, 'artifactId') || !isString(v.artifactId)) return null;
  if (!Object.hasOwn(v, 'channel') || !isString(v.channel)) return null;
  if (!Object.hasOwn(v, 'createdAt') || !isString(v.createdAt)) return null;
  if (!Object.hasOwn(v, 'status') || !isString(v.status)) return null;
  const record: ApprovalGroupRecordData = { id: v.id, artifactId: v.artifactId, channel: v.channel, createdAt: v.createdAt, status: v.status };
  // The fence is per record: a malformed value is dropped (the card then keeps
  // its previous approve-enabled behavior), never trusted via `as` (rc-1/rc-2).
  if (v.initialPromptPending === true && record.status === 'approved' && record.channel === 'prompt') record.initialPromptPending=true;
  if (Object.hasOwn(v, 'approveBlock')) {
    const block = validateApproveBlock(v.approveBlock);
    if (block !== undefined) record.approveBlock = block;
  }
  if (Object.hasOwn(v, 'revisionReviewUnavailable')) {
    if (typeof v.revisionReviewUnavailable !== 'boolean') return null;
    record.revisionReviewUnavailable = v.revisionReviewUnavailable;
  }
  if (Object.hasOwn(v, 'strategicConflict')) {
    const conflict = validateStrategicConflict(v.strategicConflict);
    if (conflict !== undefined) record.strategicConflict = conflict;
  }
  return record;
}

export interface ApprovalGroupData {
  principleId: string;
  principleTitle: string;
  /** Wave 7: human-readable principle text from artifact contentJson, if available */
  candidateDescription?: string;
  /**
   * PR-1894: whether this candidate's own serialized prompt entry fits the
   * injection budget alone. Absent = unknown, which the badge treats as
   * "do not promise rotation".
   */
  revisionReviewUnavailable?: boolean;
  revisionReview?: { artifactId?: string; artifactDigest?: string; oldStatement: string; newStatement: string; intentFields: Record<string, string> };
  fitsPromptBudget?: boolean;
  /**
   * SPEC-PD-MODEL-AWARE-PROMPT-BUDGET-001: honest tier classification of the
   * candidate's own entry vs the supported budget range. `model_dependent`
   * qualifies the rotation promise (fits only on larger-context models).
   */
  promptBudgetTierFit?: 'fits_all_tiers' | 'model_dependent' | 'exceeds_max_tier' | 'unconfirmed';
  /**
   * PRI-940: the pinned artifact is missing from the store, so the card has no
   * human-readable payload and `principleTitle` carries the synthesized
   * `unlinked:<artifactId>` machine id, which must never render as a title.
   */
  artifactUnavailable?: boolean;
  status: string;
  records: ApprovalGroupRecordData[];
}

function validateApprovalGroup(v: unknown): ApprovalGroupData | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'principleId') || !isString(v.principleId)) return null;
  if (!Object.hasOwn(v, 'principleTitle') || !isString(v.principleTitle)) return null;
  if (!Object.hasOwn(v, 'status') || !isString(v.status)) return null;
  if (!Object.hasOwn(v, 'records') || !Array.isArray(v.records)) return null;
  const records = validateArray(v.records, validateApprovalGroupRecord);
  if (records === null) return null;
  const result: ApprovalGroupData = { principleId: v.principleId, principleTitle: v.principleTitle, status: v.status, records };
  if (Object.hasOwn(v, 'revisionReviewUnavailable')) {
    if (typeof v.revisionReviewUnavailable !== 'boolean') return null;
    result.revisionReviewUnavailable = v.revisionReviewUnavailable;
  }
  if (Object.hasOwn(v, 'revisionReview')) {
    const review = v.revisionReview;
    if (!isObject(review) || typeof review.oldStatement !== 'string' || typeof review.newStatement !== 'string' || !isObject(review.intentFields)) return null;
    const intentFields: Record<string, string> = {};
    for (const key of ['ownerIntent', 'targetBehavior', 'forbiddenBehavior', 'evidenceSource', 'validationExpectation']) {
      const value = review.intentFields[key];
      if (value !== undefined && typeof value !== 'string') return null;
      if (typeof value === 'string') intentFields[key] = value;
    }
    result.revisionReview = { oldStatement: review.oldStatement, newStatement: review.newStatement, intentFields,
      ...(typeof review.artifactId === 'string' ? { artifactId: review.artifactId } : {}),
      ...(typeof review.artifactDigest === 'string' && /^sha256:[a-f0-9]{64}$/.test(review.artifactDigest) ? { artifactDigest: review.artifactDigest } : {}) };
  }
  // Wave 7: optional candidateDescription from artifact contentJson
  if (Object.hasOwn(v, 'candidateDescription') && isString(v.candidateDescription) && v.candidateDescription.length > 0) {
    result.candidateDescription = v.candidateDescription;
  }
  // PR-1894: optional fitsPromptBudget. Only a real boolean is propagated; a
  // present-but-wrong value is dropped (rc-1/rc-2) so the badge falls back to
  // copy that promises nothing rather than rendering an unverified claim.
  if (Object.hasOwn(v, 'fitsPromptBudget') && typeof v.fitsPromptBudget === 'boolean') {
    result.fitsPromptBudget = v.fitsPromptBudget;
  }
  // SPEC-PD-MODEL-AWARE-PROMPT-BUDGET-001: optional tier fit, whitelist +
  // drop-on-invalid (same rule). Absent keeps the boolean-only behavior.
  if (
    Object.hasOwn(v, 'promptBudgetTierFit')
    && (v.promptBudgetTierFit === 'fits_all_tiers' || v.promptBudgetTierFit === 'model_dependent'
      || v.promptBudgetTierFit === 'exceeds_max_tier' || v.promptBudgetTierFit === 'unconfirmed')
  ) {
    result.promptBudgetTierFit = v.promptBudgetTierFit;
  }
  // PRI-940: optional artifactUnavailable. Only a real boolean is propagated; a
  // present-but-wrong value is dropped so the card keeps its plain untitled
  // fallback rather than rendering an unverified claim.
  if (Object.hasOwn(v, 'artifactUnavailable') && typeof v.artifactUnavailable === 'boolean') {
    result.artifactUnavailable = v.artifactUnavailable;
  }
  return result;
}

export interface ApprovalsGroupedData {
  groups: ApprovalGroupData[];
  generatedAt: string;
  note?: string;
  /** PRI-908: prompt-channel injection budget status for the pre-approval forecast. */
  promptInjection?: PromptInjectionBudgetStatus;
}

export function validateApprovalsGrouped(v: unknown): ApprovalsGroupedData | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'groups') || !Array.isArray(v.groups)) return null;
  if (!Object.hasOwn(v, 'generatedAt') || !isString(v.generatedAt)) return null;
  const groups = validateArray(v.groups, validateApprovalGroup);
  if (groups === null) return null;
  const result: ApprovalsGroupedData = { groups, generatedAt: v.generatedAt };
  if (Object.hasOwn(v, 'note') && isString(v.note)) result.note = v.note;
  // PRI-908: additive optional field — malformed/absent forecast degrades to
  // "no badge" (the approve-time warning from PRI-890 remains the fail-loud
  // exclusion report), never to a rejected payload.
  if (Object.hasOwn(v, 'promptInjection')) {
    const promptInjection = validatePromptInjectionBudgetStatus(v.promptInjection);
    if (promptInjection !== null) result.promptInjection = promptInjection;
  }
  return result;
}
