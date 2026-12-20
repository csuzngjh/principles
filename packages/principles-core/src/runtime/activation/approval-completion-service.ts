/**
 * Approval Completion Service — Story A (PRI-408)
 *
 * Formal production service that orchestrates activation AFTER an owner
 * approves an approval record. Replaces the demo "approve → direct writer"
 * pattern with a structured, idempotent, validated completion path.
 *
 * Product Contract B requirements:
 * - Reads the approved approval record
 * - Validates artifact/version/channel consistency
 * - Prevents unapproved, rejected, or expired records from activating
 * - Idempotent activation (duplicate submissions = no duplicate activation)
 * - Calls the ActivationDispatcher with rolloutDecision='approved'
 * - Records activation state (via dispatcher)
 * - Returns structured decision/reason/nextAction
 *
 * ERR checklist:
 * - ERR-001: Approval record fields validated at runtime, not via `as`
 * - ERR-002: Every failure path carries reason + nextAction
 * - ERR-009: Required fields fail loud when missing
 * - ERR-015: Idempotency state distinguished from current dispatch state
 * - ERR-025: Production-path service, not demo helper
 */

import type {
  ActivationActor,
  ActivationDecision,
  ActivationStateReadModel,
  ApprovalQueueStore,
  ApprovalRecord,
  ShadowOwnerDecisionInput,
} from './activation-types.js';
import { makeIdempotencyKey } from './activation-types.js';
import type { ActivationDispatcher } from './activation-dispatcher.js';

export interface ApprovalCompletionInput {
  approvalId: string;
  actor: ActivationActor;
  now: string;
  /**
   * PD_PROMPT_CAPACITY_V1 R-B3: when the approved artifact is a revision of a
   * live prompt activation (detected by the entry point via
   * detectPromptReplacementTarget), pass the supersede target so the
   * activation commit replaces the old version atomically.
   */
  supersedeActivationId?: string;
  supersedeArtifactId?: string;
  supersedeDecidedBy?: string;
  /**
   * The authenticated Owner principal for a RulePolicy shadow approval. The
   * dispatcher commits the artifact-digest binding decision with the activation
   * and refuses (`shadow_owner_decision_required`) when a code_tool_hook
   * approval arrives without it. Never fabricated: callers pass the identity
   * resolved by resolveOwnerIdentity.
   */
  shadowOwnerDecision?: ShadowOwnerDecisionInput;
}

export type ApprovalCompletionResult =
  | {
      ok: true;
      decision: ActivationDecision;
      activationId?: string;
      approvalId: string;
    }
  | {
      ok: false;
      error: 'not_found' | 'not_approved' | 'already_activated';
      reason: string;
      nextAction: string;
      approvalId: string;
    };

export class ApprovalCompletionService {
  constructor(
    private readonly approvalStore: ApprovalQueueStore,
    private readonly dispatcher: ActivationDispatcher,
    private readonly stateReadModel: ActivationStateReadModel,
  ) {}

  async completeApproval(input: ApprovalCompletionInput): Promise<ApprovalCompletionResult> {
    // 1. Read the approval record
    let record: ApprovalRecord | null;
    try {
      record = await this.approvalStore.getById(input.approvalId);
    } catch {
      return {
        ok: false,
        error: 'not_found',
        reason: 'approval_record_read_failed',
        nextAction: 'check_approval_store_or_retry',
        approvalId: input.approvalId,
      };
    }

    if (!record) {
      return {
        ok: false,
        error: 'not_found',
        reason: `approval record ${input.approvalId} not found`,
        nextAction: 'verify_approval_id_or_check_store',
        approvalId: input.approvalId,
      };
    }

    // 2. Validate the approval is in 'approved' status
    if (record.status !== 'approved') {
      return {
        ok: false,
        error: 'not_approved',
        reason: `approval status is ${record.status}, expected approved`,
        nextAction: record.status === 'pending'
          ? 'owner_must_approve_before_completion'
          : record.status === 'rejected'
            ? 'rejected_approvals_cannot_be_activated'
            : 'check_approval_status',
        approvalId: input.approvalId,
      };
    }

    // 2b. Validate required fields before generating idempotency key (EP-01)
    if (!record.artifactId || typeof record.artifactId !== 'string') {
      return {
        ok: false,
        error: 'not_approved',
        reason: 'approval record has missing or invalid artifactId',
        nextAction: 'check_artifact_store_integrity',
        approvalId: input.approvalId,
      };
    }
    if (!record.channel || typeof record.channel !== 'string') {
      return {
        ok: false,
        error: 'not_approved',
        reason: 'approval record has missing or invalid channel',
        nextAction: 'check_approval_store_integrity',
        approvalId: input.approvalId,
      };
    }

    // 3. Check idempotency — has this already been activated?
    const idempotencyKey = makeIdempotencyKey(record.artifactId, record.channel);
    let existingActivation;
    try {
      existingActivation = await this.stateReadModel.getActivationStatus(idempotencyKey);
    } catch (err: unknown) {
      // If state read fails, proceed to dispatch — the dispatcher will
      // also check idempotency and handle errors. Log the failure for
      // observability (ERR-002: graceful degradation must include a reason).
      const readErr = err instanceof Error ? err.message : String(err);
      console.warn(`[ApprovalCompletionService] idempotency state read failed for key ${idempotencyKey}: ${readErr}; proceeding to dispatch`);
      existingActivation = null;
    }

    if (existingActivation && input.supersedeActivationId === undefined && record.channel !== 'prompt' && record.channel !== 'code_tool_hook') {
      return {
        ok: true,
        decision: {
          decision: 'already_activated',
          activationId: existingActivation.activationId,
          action: existingActivation.action,
          targetRef: existingActivation.targetRef,
        },
        activationId: existingActivation.activationId,
        approvalId: input.approvalId,
      };
    }

    // 4. Dispatch with 'approved' — the dispatcher independently verifies
    // the approval record via approvalId (security boundary, P1 #3 fix).
    let dispatchDecision: ActivationDecision;
    try {
      dispatchDecision = await this.dispatcher.dispatch({
        artifactId: record.artifactId,
        channel: record.channel,
        rolloutDecision: 'approved',
        approvalId: input.approvalId,
        actor: input.actor,
        now: input.now,
        confirm: true,
        ...(input.shadowOwnerDecision !== undefined ? { shadowOwnerDecision: input.shadowOwnerDecision } : {}),
        ...(input.supersedeActivationId !== undefined ? { supersedeActivationId: input.supersedeActivationId } : {}),
        ...(input.supersedeArtifactId !== undefined ? { supersedeArtifactId: input.supersedeArtifactId } : {}),
        ...(input.supersedeActivationId !== undefined ? { supersedeDecidedBy: record.decidedBy ?? 'unknown' } : {}),
      });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        error: 'not_approved',
        reason: `dispatch_failed: ${message}`,
        nextAction: 'check_dispatcher_writers_and_artifact_store',
        approvalId: input.approvalId,
      };
    }

    // 5. Return structured result
    if (dispatchDecision.decision === 'activated' || dispatchDecision.decision === 'already_activated') {
      return {
        ok: true,
        decision: dispatchDecision,
        activationId: dispatchDecision.activationId,
        approvalId: input.approvalId,
      };
    }

    // The dispatch returned a non-activation decision (refused, invalid_artifact, etc.)
    // This is not a service-level failure — the caller gets the dispatch decision.
    return {
      ok: true,
      decision: dispatchDecision,
      approvalId: input.approvalId,
    };
  }
}
