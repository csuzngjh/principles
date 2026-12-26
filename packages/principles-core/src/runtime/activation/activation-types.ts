import type { VerdictAuthority } from '../store/lifecycle/verdict-authority.js';
import type { ApprovalReviewGuard } from './approval-review-guard.js';
import type { ActivationDecisionRecord } from './activation-control-types.js';
import type { InternalizationChannel, PIArtifactKind, PIArtifactValidationStatus } from '../internalization/peer-runner-contracts.js';
import type { RuleReliabilityFailure } from '../internalization/failure-attribution.js';

export type { InternalizationChannel, PIArtifactKind, PIArtifactValidationStatus };

export type ActivationRiskLevel = 'low' | 'medium' | 'high' | 'critical';

export const LOW_RISK_CHANNELS: readonly InternalizationChannel[] = ['prompt', 'defer_archive'] as const;

export const HIGH_RISK_CHANNEL_MAP: Readonly<Record<string, ActivationRiskLevel>> = {
  skill: 'medium',
  code_tool_hook: 'high',
} as const;

export const AUTO_PROMOTION_CONFIDENCE_THRESHOLD = 0.95;

export const AUTO_PROMOTABLE_CHANNELS: readonly InternalizationChannel[] = ['skill'] as const;

export type ActivationActor =
  | { kind: 'system'; source: 'rollout_reviewer' | 'recovery_sweep' }
  | { kind: 'agent'; agentId: string }
  | { kind: 'human'; userId: string };

/**
 * Owner identity for the shadow-approval digest binding. When the Owner
 * approves a RulePolicy artifact into shadow (initial approval or an approved
 * revision replacement), the activation commit must carry the Owner principal
 * so the approving "continue_observing" decision row (artifact digest +
 * approved enforcement) is written in the SAME transaction. Without it the
 * production gate can never bind the artifact digest and the rule is silently
 * skipped (policy_digest_unbound).
 */
export interface ShadowOwnerDecisionInput {
  /** Authenticated Console-only continuation of a never-started machine shadow. */
  resumeInitialMachineShadow?: {
    /** Current hosts read from the installed workspace, not from a POST body. */
    readonly declaredWorkspaceHosts: readonly string[];
    /** Optional request assertion; never a selector or source of authority. */
    readonly assertedHost?: 'openclaw' | 'codex' | 'workbuddy';
  };
  ownerId: string;
  authenticationMethod: 'console_token' | 'cli_owner_credential' | 'local_owner_session';
  credentialId: string;
  note?: string | null;
}
/** The digest-binding decision row content, built by the dispatcher. */
export interface ShadowOwnerBinding {
  decisionId: string;
  decisionIdempotencyKey: string;
  artifactDigest: string;
  enforcement: ActivationDecisionRecord['enforcement'];
  ownerId: string;
  authenticationMethod: ShadowOwnerDecisionInput['authenticationMethod'];
  credentialId: string;
  reasonCode: string;
  note: string | null;
  decidedAt: string;
}
/** Atomic commit input for the shadow-activation-with-owner-decision seam. */
export interface ShadowActivationOwnerDecisionCommit extends ShadowOwnerBinding {
  record: ActivationStatusRecord;
  /** For a machine-source shadow, bind the existing actual approved row in the write transaction. */
  sourceApprovalId?: string;
  resumeInitialMachineShadow?: ShadowOwnerDecisionInput['resumeInitialMachineShadow'];
}
/**
 * Rollout activation decision from the rollout reviewer.
 * - 'auto_activate': reviewer recommends activation; the dispatcher routes it
 *   to the Owner approval queue — it never self-executes (PRI-811 Phase B)
 * - 'require_approval': enqueue for owner approval
 * - 'reject': refuse activation
 * - 'approved': approval already granted externally (ApprovalCompletionService).
 *   The dispatcher independently verifies the approval record before
 *   activating. This is the only decision that can create an activation.
 */
export type RolloutActivationDecision = 'auto_activate' | 'require_approval' | 'reject' | 'approved';

export interface DispatchInput {
  verdictAuthority?: VerdictAuthority;
  artifactId: string;
  channel: InternalizationChannel;
  rolloutDecision: RolloutActivationDecision;
  actor: ActivationActor;
  idempotencyKey?: string;
  now: string;
  confirm: boolean;
  confidence?: number;
  /**
   * Required when rolloutDecision === 'approved'.
   * The dispatcher independently verifies this approval record exists,
   * is in 'approved' status, and matches the artifactId + channel.
   * This prevents callers from bypassing the owner approval boundary.
   */
  approvalId?: string;
  /**
   * PD_PROMPT_CAPACITY_V1 R-B3: prompt-channel version replacement. When set,
   * committing the NEW activation atomically deactivates this live prompt
   * activation of a prior artifact version (same principle) and appends an
   * immutable `supersede` decision row — one transaction, no stop-old-then-
   * start-new window. Detected by the approve entry points via
   * `detectPromptReplacementTarget`; the dispatcher keeps its own artifact /
   * approval / identity verification unchanged.
   */
  supersedeActivationId?: string;
  supersedeArtifactId?: string;
  /** R-B3: the Owner actor recorded on the supersede decision row. */
  supersedeDecidedBy?: string;
  /**
   * Initial shadow-approval digest binding: required when the dispatched
   * artifact activates as a code_tool_hook shadow. The approving decision row
   * (digest binding + enforcement from the approved artifact) commits
   * atomically with the activation; without it the gate can never evaluate
   * the rule (policy_digest_unbound).
   */
  shadowOwnerDecision?: ShadowOwnerDecisionInput;
}

export type ActivationDecision =
  | { decision: 'would_activate'; activationId: string; action: string; targetRef: string }
  | { decision: 'activated'; activationId: string; action: string; targetRef: string; supersededActivationId?: string }
  | { decision: 'already_activated'; activationId: string; action: string; targetRef: string; supersededActivationId?: string }
  | { decision: 'queued_for_approval'; approvalId: string; queuedAt: string; channel: InternalizationChannel; riskLevel: ActivationRiskLevel }
  | { decision: 'refused'; reason: string; nextAction?: string; riskLevel?: ActivationRiskLevel; channel?: InternalizationChannel; details?: { originalError: string; errorCategory: string }; /** PRI-634-F R2: structured reliability failure (layer/reasonCode/evidence/nextAction) preserved from the writer's gate/reliability result. */ failure?: RuleReliabilityFailure }
  | { decision: 'invalid_artifact'; reason: string; nextAction?: string };

export interface PIArtifactSnapshot {
  artifactId: string;
  artifactKind: PIArtifactKind;
  sourceTaskId: string;
  sourcePrincipleId?: string;
  sourceRuleId?: string;
  lineageArtifactIds: string[];
  validationStatus: PIArtifactValidationStatus;
  contentJson: string;
  createdAt: string;
  updatedAt: string;
}

export interface ActivationArtifactReadModel {
  getArtifactById(artifactId: string): Promise<PIArtifactSnapshot | null>;
}

export interface ActivationStatusRecord {
  activationId: string;
  idempotencyKey: string;
  artifactId: string;
  channel: InternalizationChannel;
  action: string;
  targetRef: string;
  activatedAt: string;
  promotedAt?: string | null;
  deactivatedAt: string | null;
}

export interface ActivationStateReadModel {
  getActivationStatus(idempotencyKey: string): Promise<ActivationStatusRecord | null>;
  recordActivation(record: ActivationStatusRecord): Promise<void>;
  listPromptActivations(includeDeactivated?: boolean): Promise<ActivationStatusRecord[]>;
  listCodeToolHookActivations(includeDeactivated?: boolean): Promise<ActivationStatusRecord[]>;
  listAllActivations(): Promise<ActivationStatusRecord[]>;
  deactivateActivation(activationId: string, deactivatedAt: string): Promise<boolean>;
  /**
   * PD_PROMPT_CAPACITY_V1 R-B3 (optional seam — real variation: prompt-channel
   * version replacement): commit the new activation, deactivate the superseded
   * one, and append the immutable supersede decision in ONE transaction.
   * Absent on stores without the capability (memory fakes in tests).
   */
  replacePromptActivation?(input: PromptReplacementCommit): Promise<PromptReplacementOutcome>;
  /**
   * Replacement-era facts (optional seam): activation ids that a
   * `prompt_revision_replacement` supersede decision created — the durable
   * record that the live prompt version displaced an earlier one. Absent on
   * stores without the capability; replacement detection then leaves the
   * reviewed-base decision to the transaction guard.
   */
  listPromptReplacementSupersedeActivationIds?(): Promise<string[]>;
  /**
   * SPEC-RULECODE-APPROVED-REVISION-001 §B (optional seam — real variation:
   * RuleCode version replacement): commit the revised artifact's activation,
   * deactivate the superseded shadow, and append the immutable supersede
   * decision in ONE transaction. Absent on stores without the capability.
   */
  replaceRuleActivation?(input: ActivationReplacementCommit): Promise<ActivationReplacementOutcome>;
  /**
   * Shadow-approval digest binding (optional seam — real variation: initial
   * Owner approval into shadow): commit the shadow activation AND the Owner's
   * initial "continue_observing" decision (artifact digest binding + approved
   * enforcement) in ONE transaction — no window where the activation exists
   * without its digest binding, which the production gate requires before
   * evaluation. Absent on stores without the capability (memory fakes).
   */
  recordShadowActivationWithOwnerDecision?(input: ShadowActivationOwnerDecisionCommit): Promise<{ decisionId: string }>;
}

/** R-B3: one-shot atomic replacement commit (see replacePromptActivation). */
export interface PromptReplacementCommit {
  /** The new activation row exactly as the writer produced it. */
  newRecord: ActivationStatusRecord;
  /** Live activation of the PRIOR artifact version being replaced. */
  supersededActivationId: string;
  supersededArtifactId: string;
  /** Owner identity recorded on the immutable supersede decision row. */
  decidedBy: string;
  decidedAt: string;
  reasonCode: string;
  note: string;
}

/** Same commit shape for the RuleCode channel; the store validates the channel. */
export interface ActivationReplacementCommit extends PromptReplacementCommit {
  /** RuleCode only: the new shadow activation's digest-binding Owner decision, committed in the same transaction. */
  newOwnerBinding?: ShadowOwnerBinding;
}
export type ActivationReplacementOutcome = PromptReplacementOutcome;

export type PromptReplacementOutcome =
  | { status: 'replaced'; newActivationId: string; supersededActivationId: string; supersedeDecisionId: string }
  /** Replay / recovery: new version already live; old deactivation completed if needed. */
  | { status: 'already_replaced'; newActivationId: string; supersededActivationId: string; supersedeDecisionId: string };

export interface WriterInput {
  artifactId: string;
  channel: InternalizationChannel;
  principleId: string;
  idempotencyKey: string;
  now: string;
}

export interface WriterResult {
  activationId: string;
  action: string;
  targetRef: string;
}

export interface CanActivateResult {
  ok: boolean;
  reason?: string;
  riskLevel: ActivationRiskLevel;
  /**
   * PRI-634-F R2 (review P2): structured reliability failure
   * ({layer, reasonCode, evidence, nextAction}) from the reliability
   * validation or the replay gate — surfaced alongside the flattened reason
   * so CLI/Console/operator surfaces can consume the layer without parsing
   * strings.
   */
  failure?: RuleReliabilityFailure;
}

export interface ChannelWriter {
  readonly channel: InternalizationChannel;
  canActivate(artifact: PIArtifactSnapshot): Promise<CanActivateResult>;
  activate(input: WriterInput, artifact: PIArtifactSnapshot): Promise<WriterResult>;
  buildApprovalContext?(
    input: WriterInput,
    artifact: PIArtifactSnapshot,
    confidence?: number,
  ): Pick<ApprovalEnqueueInput, 'summary' | 'triggerReason' | 'confidenceExplanation' | 'effectDescription' | 'rejectionEffect'>;
}

// ── Approval Queue Types ──────────────────────────────────────────────────

export type ApprovalStatus = 'pending' | 'approved' | 'rejected' | 'cancelled';

export interface ApprovalRecord {
  approvalId: string;
  artifactId: string;
  /** Digest of the PI artifact snapshot present when the Owner approved it; absent for legacy rows. */
  artifactDigest?: string;
  channel: InternalizationChannel;
  riskLevel: ActivationRiskLevel;
  status: ApprovalStatus;
  confidence?: number;
  requestedAt: string;
  decidedAt?: string;
  decidedBy?: string;
  decisionNote?: string;
  rejectionReason?: string;
  summary?: string;
  triggerReason?: string;
  confidenceExplanation?: string;
  effectDescription?: string;
  rejectionEffect?: string;
  /** Story A (PRI-408): Edit tracking — when owner edits the principle/rule before approving */
  editedAt?: string;
  editedBy?: string;
  editReason?: string;
  /** The previous artifactId before the edit (for lineage tracking) */
  previousArtifactId?: string;
}

export type ConfidenceLabel = 'high' | 'medium' | 'low';

export function mapConfidenceToLabel(confidence: number | undefined): ConfidenceLabel {
  if (confidence === undefined || confidence === null) return 'medium';
  if (confidence >= 0.8) return 'high';
  if (confidence >= 0.5) return 'medium';
  return 'low';
}

export interface ApprovalWithContext extends ApprovalRecord {
  summary?: string;
  triggerReason?: string;
  confidenceLabel: ConfidenceLabel;
  confidenceExplanation?: string;
  effectDescription?: string;
  rejectionEffect?: string;
}

export interface ApprovalListFilter {
  status?: ApprovalStatus;
  channel?: InternalizationChannel;
  page?: number;
  pageSize?: number;
}

export interface ApprovalStats {
  pending: number;
  approved: number;
  rejected: number;
  cancelled: number;
}

export interface ApprovalListResult {
  items: ApprovalWithContext[];
  total: number;
  stats: ApprovalStats;
}

export interface ApprovalEnqueueInput {
  verdictAuthority?: VerdictAuthority;
  artifactId: string;
  /** For a verified machine source: compare inside the SQLite enqueue transaction. */
  expectedArtifactDigest?: string;
  channel: InternalizationChannel;
  riskLevel: ActivationRiskLevel;
  confidence?: number;
  summary?: string;
  triggerReason?: string;
  confidenceExplanation?: string;
  effectDescription?: string;
  rejectionEffect?: string;
}

export interface ApprovalFilter {
  channel?: InternalizationChannel;
  riskLevel?: ActivationRiskLevel;
}

export type ApprovalDecisionResult =
  | { ok: true; record: ApprovalRecord }
  | { ok: false; error: 'already_decided'; status: ApprovalStatus }
  | { ok: false; error: 'not_found' }
  | { ok: false; error: 'stale_review'; reason: string; nextAction: string; status?: never }
  // SIA v1.2 (SPEC §10.3): a confirmed but unresolved strategic conflict is a
  // server-side refusal, not a UI hint.
  | { ok: false; error: 'strategic_conflict_unconfirmed'; reason: string; nextAction: string; status?: never };

export interface ApprovalQueueStore {
  enqueue(input: ApprovalEnqueueInput, now: string): Promise<ApprovalRecord>;
  getById(approvalId: string): Promise<ApprovalRecord | null>;
  listPending(filter?: ApprovalFilter): Promise<ApprovalRecord[]>;
  listAll(filter?: ApprovalListFilter): Promise<ApprovalRecord[]>;
  countByStatus(): Promise<ApprovalStats>;
  approve(approvalId: string, decidedBy: string, note?: string, expectedReview?: ApprovalReviewGuard): Promise<ApprovalDecisionResult>;
  reject(approvalId: string, decidedBy: string, reason: string, expectedReview?: ApprovalReviewGuard): Promise<ApprovalDecisionResult>;
  /** Roll back an approved approval to pending so it can be re-approved. Used when post-approval activation dispatch fails. */
  resetToPending(approvalId: string): Promise<{ ok: true } | { ok: false; error: 'not_found' | 'not_approved' }>;
  /**
   * Story A (PRI-408): Edit a pending approval's artifact to a new version.
   * Updates artifactId, records edit metadata, keeps status as pending.
   * The caller is responsible for creating the new artifact and performing
   * schema validation + sandbox replay BEFORE calling this method.
   * Returns error if the approval is not in 'pending' status.
   */
  edit(input: ApprovalEditInput): Promise<ApprovalDecisionResult>;
}

export interface ApprovalEditInput {
  /** Captured by the service after validating the proposed replacement, never trusted from UI text. */
  expectedNewArtifactDigest?: string;
  expectedReview?: ApprovalReviewGuard;
  approvalId: string;
  editedBy: string;
  newArtifactId: string;
  editReason: string;
  now: string;
}

export interface ArtifactLineageIdentity {
  artifactId: string;
  sourceTaskId: string;
  sourcePrincipleId?: string;
  lineageArtifactIds: string[];
}

export function isArtifactRevisionOf(candidate: ArtifactLineageIdentity, original: ArtifactLineageIdentity): boolean {
  const referencesOriginal = candidate.lineageArtifactIds.includes(original.artifactId);
  const samePrinciple = Boolean(candidate.sourcePrincipleId)
    && candidate.sourcePrincipleId === original.sourcePrincipleId;
  return candidate.sourceTaskId === original.sourceTaskId || referencesOriginal || samePrinciple;
}
export function makeIdempotencyKey(artifactId: string, channel: InternalizationChannel): string {
  return `${artifactId}::${channel}`;
}

export function isLowRiskChannel(channel: InternalizationChannel): boolean {
  return LOW_RISK_CHANNELS.includes(channel);
}

export function getChannelRiskLevel(channel: InternalizationChannel): ActivationRiskLevel {
  if (isLowRiskChannel(channel)) return 'low';
  return HIGH_RISK_CHANNEL_MAP[channel] ?? 'high';
}
