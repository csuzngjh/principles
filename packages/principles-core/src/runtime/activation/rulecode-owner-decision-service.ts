import type { ActivationDecisionRecord } from './activation-control-types.js';
import { checkPolicyEnforcementCompatibility, ENFORCEMENT_STARTS, validatePolicyEnforcement, type EnforcementStart } from '../internalization/rule-policy/rule-policy.js';
import type { PolicyEnforcementConstraint } from '../internalization/rule-policy/policy-artifact.js';
import type { ChallengerTrialStatus } from '../internalization/rule-policy/policy-challenger.js';
import { PolicyEnforcementRefusedError } from './policy-enforcement-binding.js';

export interface PromotionEvidenceSnapshot {
  snapshotId: string;
  snapshotDigest: string;
  artifactDigest: string;
  lineageRefs: string[];
  hostRuntimeVersion: string;
  safetyGateResults: { checkId: string; status: 'passed' | 'failed'; reasonCode?: string }[];
  shadowSummary: {
    observed: number | null;
    matched: number | null;
    wouldBlock: number | null;
    wouldAllow: number | null;
    requireApproval: number | null;
    autoCorrect: number | null;
    errors: number | null;
    neutralControl: number | null;
    firstObservedAt: string | null;
    lastObservedAt: string | null;
    /** RulePolicy decision-ledger evidence: applicable judgments in the shadow trial window. */
    applicableJudgments?: number | null;
    /** RulePolicy decision-ledger evidence: triggered judgments / applicable judgments. */
    triggerRate?: number | null;
    /** RulePolicy decision-ledger evidence: unknown-expression judgments / applicable judgments. */
    unknownRate?: number | null;
    /** Challenger-style trial window state used for RulePolicy shadow evidence. */
    trial?: ChallengerTrialStatus;
    /** Why a null summary is unavailable (policy shape mismatch, missing telemetry source, ...). */
    unavailableReason?: string;
  };
  configurationVersion: string;
  redaction: { version: string; rawParametersStored: false };
  createdAt: string;
}

export interface PromotionFailedCheck {
  checkId: string;
  reasonCode: string;
}

/**
 * One line of the explainable promotion projection: either a required hard
 * check or a measurable evidence dimension. A consumer can show "which check"
 * and "how far" without re-reading the evaluator.
 */
export interface PromotionReadinessCriterion {
  /** Required check id, an extra failed binding (`evidence_binding`), or a numeric evidence id. */
  criterionId: string;
  kind: 'hard_check' | 'evidence';
  /** `not_evaluated` = the evaluation stopped before this check could run. */
  status: 'passed' | 'failed' | 'not_evaluated';
  /** Hard checks only: why it did not pass. */
  reasonCode?: string;
  /** Evidence only: the measured value (null when nothing was measured). */
  current?: number | null;
  /** Evidence only: the value the threshold requires. */
  threshold?: number;
  /** Evidence only: distance still to cover; absent once the threshold is met. */
  shortfall?: number;
}

export interface PromotionReadinessResult {
  status: 'ready' | 'evidence_insufficient' | 'blocked' | 'unavailable';
  evaluationId: string;
  artifactId: string;
  artifactDigest: string;
  evidenceSnapshot: PromotionEvidenceSnapshot;
  failedChecks: PromotionFailedCheck[];
  /** True when the bound artifact carries a RulePolicyV2 payload and therefore requires Owner-chosen policy enforcement. */
  requiresPolicyEnforcement?: boolean;
  /**
   * Where that policy is judged and which delivery channels its host has
   * proven. The Owner's enforcement is checked against it before anything is
   * written. Optional like `criteria`: an evaluator that cannot read the
   * artifact leaves it out, and the durable store still judges the evaluation point.
   */
  policyEnforcement?: PolicyEnforcementConstraint;
  /**
   * Explainable projection of the same evaluation (5B). Optional while 5C has
   * not promoted it to a required field, so existing callers that construct a
   * result by hand keep compiling.
   */
  criteria?: PromotionReadinessCriterion[];
}

export interface OwnerPromotionActor {
  principal: ActivationDecisionRecord['principal'];
  authentication: ActivationDecisionRecord['authentication'];
  operator?: ActivationDecisionRecord['operator'];
}

export interface PromotionRollbackActivationBinding {
  /** Current live activation the rollback replaces; revalidated atomically by the durable store. */
  readonly currentActivationId: string;
  readonly currentArtifactId: string;
  /** Target reference for the rollback activation row, derived from the target rule and artifact. */
  readonly targetRef: string;
}

export interface OwnerPromotionRequest {
  activationId: string;
  expectedArtifactId: string;
  expectedArtifactDigest: string;
  expectedControlVersion: number;
  idempotencyKey: string;
  reasonCode: string;
  note?: string;
  confirmed: boolean;
  /** Owner-chosen enforcement for a RulePolicy artifact. Validated here; the durable store refuses a policy promotion without it. */
  enforcement?: unknown;
  /** Present only for a rollback to a previously approved RulePolicy version: the store seeds the target activation inside the same atomic promotion commit. */
  rollbackActivation?: PromotionRollbackActivationBinding;
  dryRun?: boolean;
}

export interface PromotionCommitInput {
  decision: ActivationDecisionRecord;
  evidenceSnapshot: PromotionEvidenceSnapshot;
  readinessEvaluationId: string;
  evidenceSnapshotDigest: string;
  expectedControlVersion: number;
  idempotencyKey: string;
  readonly rollbackActivation?: PromotionRollbackActivationBinding;
}

/** What the Owner must change when an enforcement was refused: the field, why, and the levels offered instead. */
export interface PolicyEnforcementRefusalView {
  readonly field: 'enforcement.start';
  readonly reason: string;
  readonly allowedStarts: readonly EnforcementStart[];
}

export type OwnerPromotionResult =
  | { ok: true; decision: 'promoted'; activationId: string; decisionId: string; promotedAt: string }
  | { ok: true; decision: 'would_promote'; activationId: string; readinessEvaluationId: string; evidenceSnapshotDigest: string; criteria?: PromotionReadinessCriterion[] }
  | { ok: false; reasonCode: string; summary: string; failedChecks: PromotionFailedCheck[]; nextAction: string; criteria?: PromotionReadinessCriterion[]; enforcement?: PolicyEnforcementRefusalView };

export interface PromotionReceiptQuery {
  request: Pick<OwnerPromotionRequest, 'activationId' | 'expectedArtifactId' | 'expectedArtifactDigest' | 'expectedControlVersion' | 'idempotencyKey' | 'reasonCode' | 'note'>;
  actor: OwnerPromotionActor;
  enforcement: ActivationDecisionRecord['enforcement'];
}

export type PromotionReceipt =
  | { status: 'missing' | 'conflict' }
  | { status: 'matched'; activationId: string; decisionId: string; promotedAt: string };

export interface RuleCodeOwnerDecisionServiceDeps {
  ownerLiveDecisionEnabled(): boolean;
  safetyControlsEnabled(): boolean;
  evaluateReadiness(input: OwnerPromotionRequest): Promise<PromotionReadinessResult>;
  /** Read-only recovery of an exact, already-committed ordinary promotion. */
  readPromotionReceipt?(input: PromotionReceiptQuery): Promise<PromotionReceipt>;
  commitPromotion(input: PromotionCommitInput): Promise<{ activationId: string; decisionId: string; promotedAt: string }>;
  newDecisionId(): string;
  now(): string;
}

function refused(input: { reasonCode: string; summary: string; nextAction: string; failedChecks?: PromotionFailedCheck[]; criteria?: PromotionReadinessCriterion[]; enforcement?: PolicyEnforcementRefusalView }): OwnerPromotionResult {
  return { ok: false, ...input, failedChecks: input.failedChecks ?? [] };
}

function offeredStarts(constraint: PolicyEnforcementConstraint | undefined): string {
  if (constraint === undefined) return 'observe, remind, block or pushback';
  return ENFORCEMENT_STARTS.filter((start) => checkPolicyEnforcementCompatibility(start, constraint.appliesTo, constraint.host).ok).join(', ');
}

export class RuleCodeOwnerDecisionService {
  constructor(private readonly deps: RuleCodeOwnerDecisionServiceDeps) {}

  private async recoverPromotionReceipt(query: PromotionReceiptQuery): Promise<OwnerPromotionResult | null> {
    if (!this.deps.readPromotionReceipt) return null;
    try {
      const receipt = await this.deps.readPromotionReceipt(query);
      if (receipt.status === 'matched') {
        return { ok: true, decision: 'promoted', activationId: receipt.activationId, decisionId: receipt.decisionId, promotedAt: receipt.promotedAt };
      }
      if (receipt.status === 'conflict') {
        return refused({ reasonCode: 'promotion_receipt_conflict', summary: 'The recorded promotion no longer matches this request and current activation.', nextAction: 'Refresh the Owner review to see the recorded decision and current activation state.' });
      }
      return null;
    } catch (error) {
      return refused({ reasonCode: 'promotion_receipt_unavailable', summary: `Could not read the recorded promotion: ${error instanceof Error ? error.message : String(error)}`, nextAction: 'Check the durable decision store, then retry the same request.' });
    }
  }

  async promote(request: OwnerPromotionRequest, actor: OwnerPromotionActor): Promise<OwnerPromotionResult> {
    if (!this.deps.ownerLiveDecisionEnabled()) {
      return refused({ reasonCode: 'feature_not_enabled', summary: 'Owner live decisions are disabled.', nextAction: 'Enable rulecode_owner_live_decision after completing its rollout gate.' });
    }
    if (!this.deps.safetyControlsEnabled()) {
      return refused({ reasonCode: 'safety_controls_unavailable', summary: 'Durable RuleCode safety controls are unavailable.', nextAction: 'Restore rulecode_safety_controls or disable code_tool_hook enforcement.' });
    }
    const authenticatedOwner = actor.principal.kind === 'configured_owner'
      && (actor.authentication.method === 'console_token' || actor.authentication.method === 'cli_owner_credential'
        || actor.authentication.method === 'local_owner_session');
    if (!authenticatedOwner) {
      return refused({ reasonCode: 'owner_authentication_required', summary: 'Promotion requires a registered Owner identity (local OS session).', nextAction: 'Register the Owner identity (PD_OWNER_ID + PD_OWNER_CREDENTIAL_ID) and retry; local break-glass authority may only stop enforcement.' });
    }
    if (actor.authentication.method === 'cli_owner_credential' && (!request.note || request.note.trim().length === 0)) {
      return refused({ reasonCode: 'cli_owner_note_required', summary: 'CLI promotion requires an Owner review note.', nextAction: 'Provide a concise --note explaining the live decision.' });
    }
    if (!request.confirmed && request.dryRun !== true) {
      return refused({ reasonCode: 'confirmation_required', summary: 'Live enforcement was not confirmed.', nextAction: 'Refresh the review evidence and explicitly confirm promotion.' });
    }
    if (!request.activationId || !request.expectedArtifactId || !request.expectedArtifactDigest || !request.idempotencyKey || !request.reasonCode) {
      return refused({ reasonCode: 'promotion_request_invalid', summary: 'Required promotion binding fields are missing.', nextAction: 'Refresh the Owner review and submit all optimistic preconditions.' });
    }

    let enforcement: ActivationDecisionRecord['enforcement'];
    if (request.enforcement !== undefined) {
      const validated = validatePolicyEnforcement(request.enforcement);
      if (!validated.ok) {
        return refused({
          reasonCode: 'policy_enforcement_invalid',
          summary: `The Owner enforcement decision is invalid: ${validated.errors.map(error => `${error.path}: ${error.message}`).join('; ')}`,
          nextAction: 'Choose a start level with a valid escalation count and waiver quota, then retry promotion.',
        });
      }
      ({ enforcement } = validated);
    }

    // Recover the original response before readiness: an already-promoted
    // activation is no longer shadow, so re-evaluating would falsely fail.
    // Dry runs and rollback retain their existing readiness contract.
    const recoverReceipt = request.dryRun !== true && request.rollbackActivation === undefined;
    const receiptQuery = { request, actor, enforcement };
    if (recoverReceipt) {
      const receipt = await this.recoverPromotionReceipt(receiptQuery);
      if (receipt !== null) return receipt;
    }
    const readiness = await this.deps.evaluateReadiness(request);
    // A concurrent identical request may commit after the first lookup
    // missed but before readiness read the now-live activation. Only that
    // exact structural refusal permits a second read of the durable receipt.
    if (recoverReceipt && readiness.status === 'blocked' && readiness.failedChecks.length === 1
      && readiness.failedChecks[0]?.checkId === 'activation_eligibility'
      && readiness.failedChecks[0]?.reasonCode === 'active_shadow_activation_required') {
      const receipt = await this.recoverPromotionReceipt(receiptQuery);
      if (receipt !== null) return receipt;
    }
    if (readiness.status === 'blocked' || readiness.status === 'unavailable') {
      return refused({
        reasonCode: readiness.status === 'blocked' ? 'promotion_safety_gate_blocked' : 'promotion_readiness_unavailable',
        summary: readiness.status === 'blocked' ? 'One or more hard promotion checks failed.' : 'Promotion readiness could not be established.',
        nextAction: 'Review the failed checks, repair them, and refresh the Owner review before retrying.',
        failedChecks: readiness.failedChecks,
        criteria: readiness.criteria,
      });
    }
    if (readiness.requiresPolicyEnforcement === true && enforcement === undefined) {
      return refused({
        reasonCode: 'policy_enforcement_required',
        summary: 'This RulePolicy promotion requires the Owner to choose an enforcement level.',
        nextAction: `Review the suggested enforcement, then choose among ${offeredStarts(readiness.policyEnforcement)} and retry promotion.`,
      });
    }
    if (readiness.requiresPolicyEnforcement === false && enforcement !== undefined) {
      return refused({
        reasonCode: 'policy_enforcement_not_applicable',
        summary: 'Policy enforcement was supplied for an artifact that is not a RulePolicy.',
        nextAction: 'Remove the policy enforcement fields and retry the RuleCode promotion.',
      });
    }
    if (readiness.artifactId !== request.expectedArtifactId || readiness.artifactDigest !== request.expectedArtifactDigest
      || readiness.evidenceSnapshot.artifactDigest !== readiness.artifactDigest) {
      return refused({ reasonCode: 'promotion_snapshot_stale', summary: 'The activation artifact changed during review.', nextAction: 'Refresh the Owner review and evaluate the current artifact version.' });
    }
    // Judged here, before a dry run can report success and before the store's own
    // evaluation-point check: the chosen level must be able to act where this policy
    // is judged, on the host the workspace has proven (SPEC-PD-RULE-POLICY-IMPACT-001 R1).
    if (enforcement !== undefined && readiness.policyEnforcement !== undefined) {
      const compatibility = checkPolicyEnforcementCompatibility(enforcement.start, readiness.policyEnforcement.appliesTo, readiness.policyEnforcement.host);
      if (!compatibility.ok) {
        return refused({
          reasonCode: 'policy_enforcement_incompatible',
          summary: `The chosen enforcement cannot act on this rule: ${compatibility.message} (${compatibility.reason}).`,
          nextAction: compatibility.allowedStarts.length === 0
            ? 'This rule cannot run at either evaluation point; revise it instead of promoting it.'
            : `Choose one of the offered levels (${compatibility.allowedStarts.join(', ')}), then retry promotion.`,
          enforcement: { field: compatibility.field, reason: compatibility.reason, allowedStarts: compatibility.allowedStarts },
        });
      }
    }
    if (readiness.status === 'evidence_insufficient') {
      const allowedOverrideReasons = new Set(['rare_behavior', 'controlled_rollout', 'owner_accepts_limited_evidence']);
      if (!allowedOverrideReasons.has(request.reasonCode)) {
        return refused({ reasonCode: 'evidence_override_reason_required', summary: 'Evidence-insufficient promotion requires a predefined Owner reason.', nextAction: 'Choose rare_behavior, controlled_rollout, or owner_accepts_limited_evidence.' });
      }
      if (!request.note || request.note.trim().length === 0) {
        return refused({ reasonCode: 'evidence_override_note_required', summary: 'Evidence-insufficient promotion requires an Owner note.', nextAction: 'Explain why promotion is acceptable despite insufficient evidence.' });
      }
    }
    if (request.dryRun === true) {
      return {
        ok: true, decision: 'would_promote', activationId: request.activationId,
        readinessEvaluationId: readiness.evaluationId,
        evidenceSnapshotDigest: readiness.evidenceSnapshot.snapshotDigest,
        criteria: readiness.criteria,
      };
    }

    const decidedAt = this.deps.now();
    const decision: ActivationDecisionRecord = {
      decisionId: this.deps.newDecisionId(),
      subject: {
        kind: 'activation', activationId: request.activationId,
        artifactId: readiness.artifactId, artifactDigest: readiness.artifactDigest,
      },
      decision: 'promote_live',
      principal: actor.principal,
      authentication: actor.authentication,
      operator: actor.operator,
      reasonCode: request.reasonCode,
      note: request.note?.trim() || null,
      evidenceSnapshotId: readiness.evidenceSnapshot.snapshotId,
      ...(enforcement !== undefined ? { enforcement } : {}),
      decidedAt,
    };
    try {
      const committed = await this.deps.commitPromotion({
        decision,
        evidenceSnapshot: readiness.evidenceSnapshot,
        readinessEvaluationId: readiness.evaluationId,
        evidenceSnapshotDigest: readiness.evidenceSnapshot.snapshotDigest,
        expectedControlVersion: request.expectedControlVersion,
        idempotencyKey: request.idempotencyKey,
        ...(request.rollbackActivation === undefined ? {} : { rollbackActivation: request.rollbackActivation }),
      });
      return { ok: true, decision: 'promoted', ...committed };
    } catch (error) {
      if (error instanceof PolicyEnforcementRefusedError) {
        return refused({
          reasonCode: error.code,
          summary: `The chosen enforcement cannot act on this rule: ${error.detail.message}`,
          nextAction: `Choose one of the offered levels (${error.detail.allowedStarts.join(', ')}), then retry promotion.`,
          enforcement: { field: 'enforcement.start', reason: error.detail.reason, allowedStarts: error.detail.allowedStarts },
        });
      }
      return refused({
        reasonCode: 'promotion_commit_failed',
        summary: `Failed to record the promotion decision in the durable safety store: ${error instanceof Error ? error.message : String(error)}`,
        nextAction: 'Resolve the reported store error (refresh the control version if it changed), then retry the Owner review.',
      });
    }
  }
}
