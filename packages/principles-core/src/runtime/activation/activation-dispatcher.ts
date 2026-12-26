import { PDRuntimeError } from '../error-categories.js';
import type { InternalizationChannel } from '../internalization/peer-runner-contracts.js';
import { computeArtifactDigest } from './promotion-evidence-snapshot.js';
import { validatePolicyEnforcement } from '../internalization/rule-policy/rule-policy.js';
import type { StoreEventEmitter } from '../store/event-emitter.js';
import type {
  ActivationArtifactReadModel,
  ActivationDecision,
  ActivationStateReadModel,
  ApprovalQueueStore,
  ApprovalRecord,
  CanActivateResult,
  ChannelWriter,
  DispatchInput,
  PIArtifactSnapshot,
  ShadowOwnerBinding,
  ActivationRiskLevel,
  ApprovalEnqueueInput,
  WriterInput,
  WriterResult,
} from './activation-types.js';
import {
  getChannelRiskLevel,
  makeIdempotencyKey,
} from './activation-types.js';
import { resolveActivationPrincipleId } from './low-risk-writers.js';
import { hasMachineSourceIdentityReceipt, resolveLedgerActivationId, type LedgerIdentityLookupDeps } from './ledger-identity.js';
import {
  detectPromptReplacementTarget, ownerPromptRevisionBaseId,
  PROMPT_REPLACEMENT_BASE_CHANGED, PROMPT_REPLACEMENT_BASE_NEXT_ACTION,
} from './prompt-replacement.js';
import { detectRuleReplacementTarget } from './rule-replacement.js';

/**
 * rc-2 type guard: narrow unknown to Record<string, unknown> without `as`.
 * Used for JSON.parse output where the shape is genuinely unknown at compile
 * time. Returns true only for plain objects (not null, not array).
 */
function isPlainObjectRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

async function checkCanActivate(
  writer: ChannelWriter,
  artifact: PIArtifactSnapshot,
  eventEmitter?: StoreEventEmitter,
): Promise<{ decision: ActivationDecision | null; result?: CanActivateResult }> {
  try {
    const result = await writer.canActivate(artifact);
    if (!result.ok) {
      return {
        decision: {
          decision: 'refused',
          reason: result.reason ?? 'can_activate_refused',
          riskLevel: result.riskLevel,
          channel: writer.channel,
          // PRI-634-F R2: preserve the structured reliability failure so
          // CLI/Console/operator surfaces see the layer without parsing the
          // flattened reason string.
          ...(result.failure ? { failure: result.failure } : {}),
        },
      };
    }
    return { decision: null, result };
  } catch (err) {
    // rc-9-no-silent-fallback: capture the original error message and carry it
    // in the refused decision's `details` field. The primary structured reason
    // lives on the returned decision; telemetry below is secondary observability
    // (ERR-002 / EP-03). No exception propagates to the caller.
    const originalError = err instanceof Error ? err.message : String(err);
    if (eventEmitter) {
      // Best-effort telemetry: a telemetry listener failure must not break the
      // dispatch path. The structured `details` on the returned decision is the
      // authoritative record; this emit only augments observability.
      try {
        eventEmitter.emitTelemetry({
          eventType: 'degradation_triggered',
          traceId: artifact.artifactId,
          timestamp: new Date().toISOString(),
          sessionId: 'activation-dispatcher',
          payload: {
            component: 'ActivationDispatcher',
            event: 'ACTIVATION_CAN_ACTIVATE_FAILED',
            trigger: 'can_activate_check_failed',
            channel: writer.channel,
            artifactId: artifact.artifactId,
            originalError,
            errorCategory: 'can_activate_check_failed',
            nextAction: 'Investigate the ChannelWriter.canActivate implementation for this channel; it threw during the pre-activation guard check.',
          },
        });
      } catch {
        /* telemetry failure must not propagate to the dispatch caller */
      }
    }
    return {
      decision: {
        decision: 'refused',
        reason: 'can_activate_check_failed',
        channel: writer.channel,
        details: {
          originalError,
          errorCategory: 'can_activate_check_failed',
        },
      },
    };
  }
}

// eslint-disable-next-line @typescript-eslint/max-params
function buildApprovalContext(
  artifact: PIArtifactSnapshot,
  channel: InternalizationChannel,
  riskLevel: ActivationRiskLevel,
  confidence: number | undefined,
): Pick<ApprovalEnqueueInput, 'summary' | 'triggerReason' | 'confidenceExplanation' | 'effectDescription' | 'rejectionEffect'> {
  let principleText = '';
  try {
    const parsed: unknown = JSON.parse(artifact.contentJson);
    // rc-2: use a type guard predicate instead of `as` to narrow unknown.
    if (isPlainObjectRecord(parsed)) {
      principleText = String(parsed.text ?? parsed.description ?? '');
    }
  } catch { /* best-effort */ }

  const kindLabel = artifact.artifactKind ?? 'artifact';
  const confidencePct = confidence !== undefined ? Math.round(confidence * 100) + '%' : 'unknown';

  const CHANNEL_EFFECTS: Record<string, string> = {
    skill: 'This principle will be activated as a skill that monitors and influences agent behavior in real-time.',
    code_tool_hook: 'This principle will be injected as a code tool hook that intercepts and validates tool calls before execution.',
  };

  return {
    summary: principleText
      ? `Activate ${kindLabel}: "${principleText.slice(0, 200)}"`
      : `Activate ${kindLabel} artifact ${artifact.artifactId}`,
    triggerReason: `Rollout reviewer recommended activation via ${channel} channel (risk: ${riskLevel}).`,
    confidenceExplanation: confidence !== undefined
      ? `Confidence score: ${confidencePct}. ` + (confidence >= 0.8 ? 'High confidence based on multiple validations.' : confidence >= 0.5 ? 'Moderate confidence, additional review recommended.' : 'Low confidence, manual review strongly recommended.')
      : 'Confidence score not available.',
    effectDescription: CHANNEL_EFFECTS[channel] ?? `This artifact will be activated via the ${channel} channel.`,
    rejectionEffect: `The artifact will remain inactive and will not be deployed to the ${channel} channel. You can request activation again later.`,
  };
}

export interface DispatcherConfig {
  writers: Iterable<ChannelWriter>;
  approvalQueueStore?: ApprovalQueueStore;
  /**
   * Optional telemetry sink for observable degradation. When provided, the
   * dispatcher emits a `degradation_triggered` event when
   * `ChannelWriter.canActivate` throws, carrying the artifactId and original
   * error message (rc-9-no-silent-fallback; ERR-002). Optional so existing
   * callers continue to work; the structured `details` field on the returned
   * refused decision is the authoritative record regardless.
   */
  eventEmitter?: StoreEventEmitter;
  /**
   * I3 upgrade (Owner review of PR #1856, P1 ×3) — ledger-aware identity
   * resolution. When provided, BOTH dispatch paths (enqueueForApproval and
   * activateArtifact) verify the artifact's principle identity against the
   * LEDGER before the approval record is enqueued and before the activation
   * commit: a UUID-shaped `source_principle_id` must also be present in the
   * ledger (`hasPrinciple`), and an unstamped artifact may resolve through
   * candidate lineage (dreamer artifact → dreamer task seed candidateId →
   * ledger principle). When omitted, the dispatcher falls back to the strict
   * UUID-shape-only boundary (legacy callers, unchanged behavior).
   */
  ledgerIdentity?: LedgerIdentityLookupDeps;
}

export class ActivationDispatcher {
  private readonly writers: Map<InternalizationChannel, ChannelWriter>;
  private readonly approvalQueueStore?: ApprovalQueueStore;
  private readonly eventEmitter?: StoreEventEmitter;
  private readonly ledgerIdentity?: LedgerIdentityLookupDeps;

  constructor(
    private readonly artifactReadModel: ActivationArtifactReadModel,
    private readonly stateReadModel: ActivationStateReadModel,
    config: DispatcherConfig,
  ) {
    this.approvalQueueStore = config.approvalQueueStore;
    this.eventEmitter = config.eventEmitter;
    this.ledgerIdentity = config.ledgerIdentity;
    this.writers = new Map<InternalizationChannel, ChannelWriter>();
    for (const writer of config.writers) {
      this.writers.set(writer.channel, writer);
    }
  }

  /**
   * Resolve the principle identity an activation may carry, BEFORE any state
   * change (approval enqueue or activation commit).
   *
   * With `ledgerIdentity` deps: the identity must resolve against the ledger —
   * either a stamped UUID that the ledger actually contains
   * (`direct_validated`) or an unstamped artifact's candidate lineage. A
   * stamped-but-unknown UUID is data drift (`principle_not_in_ledger`) and is
   * refused — it never falls through to lineage guessing.
   *
   * Without `ledgerIdentity` deps (legacy callers): strict UUID shape only.
   */
  private async resolveActivationIdentity(artifact: PIArtifactSnapshot): Promise<{ principleId: string } | { error: { decision: 'invalid_artifact'; reason: string; nextAction?: string } }> {
    if (!this.ledgerIdentity) {
      if (hasMachineSourceIdentityReceipt(artifact.contentJson)) {
        return { error: { decision: 'invalid_artifact', reason: 'source_association_authority_missing' } };
      }
      const strict = resolveActivationPrincipleId(artifact);
      return strict
        ? { principleId: strict }
        : { error: { decision: 'invalid_artifact', reason: 'no_principle_id_in_artifact' } };
    }
    const resolution = await resolveLedgerActivationId(artifact, this.ledgerIdentity);
    if (resolution.status === 'resolved') {
      return { principleId: resolution.principleId };
    }
    // PRI-915: an unreadable ledger must not inherit the intake-minting
    // guidance — the repair is to the ledger FILE, not to the intake pipeline.
    let nextAction = 'ensure_intake_minted_a_ledger_principle_for_this_candidate_before_internalization';
    if (hasMachineSourceIdentityReceipt(artifact.contentJson)) {
      nextAction = 'wait_for_current_verified_rule_evidence_no_manual_association';
    } else if (resolution.reason.startsWith('ledger_unavailable')) {
      nextAction = 'repair_or_restore_the_principle_ledger_then_retry_activation';
    } else if (resolution.reason.startsWith('principle_not_in_ledger')) {
      nextAction = 'check_pi_artifacts_source_principle_id_against_ledger_or_run_identity_reconciliation';
    }
    return {
      error: {
        decision: 'invalid_artifact',
        reason: resolution.reason,
        nextAction,
      },
    };
  }

  async dispatch(input: DispatchInput): Promise<ActivationDecision> {
    const artifactResult = await this.readArtifact(input.artifactId);
    if (artifactResult.decision) return artifactResult.decision;
    const { artifact } = artifactResult;

    if (!artifact.artifactId || typeof artifact.artifactKind !== 'string') {
      return { decision: 'invalid_artifact', reason: 'malformed_artifact' };
    }

    const idempotencyKey = input.idempotencyKey ?? makeIdempotencyKey(input.artifactId, input.channel);

    const resumeInitial = input.shadowOwnerDecision?.resumeInitialMachineShadow !== undefined;
    if (resumeInitial && (input.channel !== 'code_tool_hook' || input.rolloutDecision !== 'approved'
      || input.supersedeActivationId !== undefined || !hasMachineSourceIdentityReceipt(artifact.contentJson)
      || typeof this.stateReadModel.recordShadowActivationWithOwnerDecision !== 'function')) {
      return { decision: 'refused', channel: input.channel, reason: 'first_machine_shadow_resume_unavailable' };
    }
    if (input.supersedeActivationId !== undefined) {
      const capability = this.replacementCapability(input.channel);
      if (capability === null) {
        return input.channel === 'prompt'
          ? { decision: 'refused', channel: input.channel, reason: 'prompt_replacement_not_supported', nextAction: 'use a store supporting atomic prompt replacement' }
          : { decision: 'refused', channel: input.channel, reason: 'rule_replacement_not_supported', nextAction: 'use a store supporting atomic activation replacement' };
      }
    }
    const existingResult = await this.checkIdempotency(idempotencyKey, input.artifactId);
    if (existingResult.decision) {
      if (resumeInitial && existingResult.decision.decision === 'already_activated') {
        return { decision: 'refused', channel: input.channel, reason: 'first_machine_shadow_already_started' };
      }
      if (existingResult.decision.decision === 'already_activated' && input.channel === 'prompt'
        && input.supersedeActivationId === undefined && artifact.lineageArtifactIds.length > 0) {
        const replacementEras = this.stateReadModel.listPromptReplacementSupersedeActivationIds?.bind(this.stateReadModel);
        const detection = await detectPromptReplacementTarget({
          approvalArtifactId: artifact.artifactId,
          getArtifactById: (id) => this.artifactReadModel.getArtifactById(id),
          listPromptActivations: () => this.stateReadModel.listPromptActivations(true),
          ...(replacementEras !== undefined ? { listReplacementSupersedeActivationIds: replacementEras } : {}),
          includeHistoricalTargets: true,
        });
        if (!detection.ok) return { decision: 'refused', channel: input.channel, reason: detection.error, nextAction: detection.nextAction };
        if (detection.target !== null) {
          input = { ...input, supersedeActivationId: detection.target.supersededActivationId, supersedeArtifactId: detection.target.supersededArtifactId };
          if (typeof this.stateReadModel.replacePromptActivation !== 'function') return { decision: 'refused', channel: input.channel, reason: 'prompt_replacement_not_supported', nextAction: 'use a store supporting atomic prompt replacement' };
        }
      }
      // SPEC-RULECODE-APPROVED-REVISION-001 §B: the same recovery for a revised
      // RuleCode artifact — the new version may already be live from a plain
      // activation, while its superseded shadow is still armed.
      if (existingResult.decision.decision === 'already_activated' && input.channel === 'code_tool_hook'
        && input.supersedeActivationId === undefined) {
        const detection = await detectRuleReplacementTarget({
          approvalArtifactId: artifact.artifactId,
          getArtifactById: (id) => this.artifactReadModel.getArtifactById(id),
          listRuleActivations: () => this.stateReadModel.listCodeToolHookActivations(),
        });
        if (!detection.ok) return { decision: 'refused', channel: input.channel, reason: detection.error, nextAction: detection.nextAction };
        if (detection.target !== null) {
          input = { ...input, supersedeActivationId: detection.target.supersededActivationId, supersedeArtifactId: detection.target.supersededArtifactId };
        }
      }
      // PD_PROMPT_CAPACITY_V1 R-B3 recovery: the new artifact is already live
      // (e.g. it was activated earlier through a non-replacement path) but the
      // supersede has not completed. Finish it atomically instead of returning
      // a half-replaced state as plain already_activated.
      if (existingResult.decision.decision === 'already_activated'
        && input.supersedeActivationId !== undefined
        && this.replacementCapability(input.channel) !== null) {
        if (input.rolloutDecision !== 'approved') {
          return { decision: 'refused', channel: input.channel, reason: `${input.channel === 'prompt' ? 'prompt' : 'rule'}_replacement_requires_approved_dispatch`, nextAction: 'complete replacement through the approved artifact workflow' };
        }
        const refusal = await this.verifyApprovedDispatch(input);
        if (refusal !== null) return refusal;
        const recoveryArtifactId = await this.readSupersededArtifactId(input.supersedeActivationId, input.supersedeArtifactId, input.channel);
        if (recoveryArtifactId === null) {
          return {
            decision: 'refused',
            reason: `prompt_replacement_target_unreadable: cannot resolve artifact of activation ${input.supersedeActivationId}`,
            nextAction: 'check activations/pi_artifacts consistency for the superseded version, then retry',
            channel: input.channel,
          };
        }
        const recoveryBinding = this.buildShadowOwnerBinding(input, artifact, existingResult.decision);
        if (recoveryBinding.refusal !== undefined) return recoveryBinding.refusal;
        try {
          // Call through the store: an unbound method reference loses `this`.
          const replace = input.channel === 'prompt' ? this.stateReadModel.replacePromptActivation : this.stateReadModel.replaceRuleActivation;
          if (replace === undefined) throw new Error('replacement_capability_vanished');
          const outcome = await replace.call(this.stateReadModel, {
            newRecord: {
              activationId: existingResult.decision.activationId,
              idempotencyKey,
              artifactId: input.artifactId,
              channel: input.channel,
              action: existingResult.decision.action,
              targetRef: existingResult.decision.targetRef,
              activatedAt: input.now,
              deactivatedAt: null,
            },
            supersededActivationId: input.supersedeActivationId,
            supersededArtifactId: recoveryArtifactId,
            decidedBy: await this.readSupersedeApprovalOwner(input),
            decidedAt: input.now,
            reasonCode: input.channel === 'prompt' ? 'prompt_revision_replacement' : 'rule_revision_replacement',
            note: `Superseded by ${existingResult.decision.activationId} (artifact ${input.artifactId}).`,
            ...(recoveryBinding.binding === null ? {} : { newOwnerBinding: recoveryBinding.binding }),
          });
          return { ...existingResult.decision, supersededActivationId: outcome.supersededActivationId };
        } catch {
          return {
            decision: 'refused',
            reason: `prompt_replacement_recovery_failed: new activation ${existingResult.decision.activationId} is live but superseding ${input.supersedeActivationId} failed`,
            nextAction: 'inspect activation_decisions/activations consistency, then re-run the approval',
            channel: input.channel,
          };
        }
      }
      return existingResult.decision;
    }

    if (input.rolloutDecision === 'reject') {
      return { decision: 'refused', reason: 'rollout_rejected', channel: input.channel };
    }

    // 'approved' = approval already granted externally (ApprovalCompletionService).
    // Bypass the approval queue check and activate directly. This is the
    // post-approval dispatch path for high-risk channels (code_tool_hook).
    //
    // Security boundary (P1 fix): the dispatcher independently verifies the
    // approval record — it does NOT trust the caller's rolloutDecision alone.
    // Any caller passing rolloutDecision='approved' must also supply an
    // approvalId that resolves to an approved record matching the artifact
    // and channel. This prevents bypassing the owner approval boundary.
    if (input.rolloutDecision === 'approved') {
      const refusal = await this.verifyApprovedDispatch(input);
      if (refusal !== null) return refusal;
      if (input.channel === 'prompt' && ownerPromptRevisionBaseId(artifact) !== undefined) {
        const replacementEras = this.stateReadModel.listPromptReplacementSupersedeActivationIds?.bind(this.stateReadModel);
        const detection = await detectPromptReplacementTarget({
          approvalArtifactId: artifact.artifactId,
          getArtifactById: (id) => this.artifactReadModel.getArtifactById(id),
          listPromptActivations: () => this.stateReadModel.listPromptActivations(),
          ...(replacementEras !== undefined ? { listReplacementSupersedeActivationIds: replacementEras } : {}),
        });
        if (!detection.ok) {
          return { decision: 'refused', channel: input.channel, reason: detection.error, nextAction: detection.nextAction };
        }
        if (detection.target === null || (input.supersedeActivationId !== undefined
          && input.supersedeActivationId !== detection.target.supersededActivationId)
          || (input.supersedeArtifactId !== undefined && input.supersedeArtifactId !== detection.target.supersededArtifactId)) {
          return { decision: 'refused', channel: input.channel, reason: PROMPT_REPLACEMENT_BASE_CHANGED, nextAction: PROMPT_REPLACEMENT_BASE_NEXT_ACTION };
        }
        if (typeof this.stateReadModel.replacePromptActivation !== 'function') {
          return { decision: 'refused', channel: input.channel, reason: 'prompt_replacement_not_supported', nextAction: 'use a store supporting atomic prompt replacement' };
        }
        input = { ...input, supersedeActivationId: detection.target.supersededActivationId, supersedeArtifactId: detection.target.supersededArtifactId };
      }
      return this.activateArtifact(input, artifact, idempotencyKey);
    }

    // PRI-811 Phase B (Owner governance): rollout recommendations NEVER
    // self-execute. 'auto_activate' (reviewer recommends activation) and
    // 'require_approval' both enqueue for Owner approval; only a verified
    // 'approved' record (above) may create an activation fact. This closes the
    // former low-risk prompt/defer_archive auto-activation path and the
    // high-confidence skill auto-promotion bypass — an LLM rollout reviewer
    // can no longer create an activation directly.
    return this.enqueueForApproval(input, artifact, idempotencyKey);
  }

  private async enqueueForApproval(input: DispatchInput, artifact: PIArtifactSnapshot, idempotencyKey: string): Promise<ActivationDecision> {
    const riskLevel = getChannelRiskLevel(input.channel);

    if (!this.approvalQueueStore) {
      return {
        decision: 'refused',
        reason: 'requires_approval',
        channel: input.channel,
        riskLevel,
      };
    }

    // Identity gate BEFORE the approval record exists: the ledger membership
    // (when ledgerIdentity deps are wired) or at least the strict UUID shape
    // must hold here too — a pending approval for an artifact that can never
    // be activated is a poisoned queue entry (Owner review of PR #1856, P1:
    // "明确在激活提交前如何验证 Ledger 成员关系" — the approval record IS the
    // pre-commit state change).
    const identity = await this.resolveActivationIdentity(artifact);
    if ('error' in identity) return identity.error;
    const machineAssociation = hasMachineSourceIdentityReceipt(artifact.contentJson);

    const writer = this.writers.get(input.channel);
    if (writer) {
      const canActivateResult = await checkCanActivate(writer, artifact, this.eventEmitter);
      if (canActivateResult.decision) return canActivateResult.decision;
    }

    // Dry-run: preview what would be queued without persisting
    if (!input.confirm) {
      return {
        decision: 'queued_for_approval',
        approvalId: 'apr_' + input.channel + '_' + input.artifactId,
        queuedAt: input.now,
        channel: input.channel,
        riskLevel,
      };
    }

    try {
      const writerContext = writer?.buildApprovalContext?.(
        {
          artifactId: input.artifactId,
          channel: input.channel,
          principleId: identity.principleId,
          idempotencyKey: idempotencyKey,
          now: input.now,
        },
        artifact,
        input.confidence,
      );

      // Re-check after the writer's awaited validation. The SQLite queue
      // separately compares the exact artifact inside its insert transaction.
      if (machineAssociation) {
        const current = await this.resolveActivationIdentity(artifact);
        if ('error' in current) return current.error;
        if (current.principleId !== identity.principleId) {
          return { decision: 'invalid_artifact', reason: 'source_relation_stale' };
        }
      }
      const record = await this.approvalQueueStore.enqueue(
        {
          artifactId: input.artifactId,
          ...(machineAssociation || input.verdictAuthority ? { expectedArtifactDigest: computeArtifactDigest(artifact) } : {}),
          verdictAuthority: input.verdictAuthority,
          channel: input.channel,
          riskLevel,
          confidence: input.confidence,
          ...(writerContext ?? buildApprovalContext(artifact, input.channel, riskLevel, input.confidence)),
        },
        input.now,
      );
      return {
        decision: 'queued_for_approval',
        approvalId: record.approvalId,
        queuedAt: record.requestedAt,
        channel: input.channel,
        riskLevel,
      };
    } catch (error) {
      if (input.verdictAuthority && error instanceof PDRuntimeError) throw error;
      return { decision: 'refused', reason: 'approval_enqueue_failed', channel: input.channel, riskLevel };
    }
  }

  private async activateArtifact(input: DispatchInput, artifact: PIArtifactSnapshot, idempotencyKey: string): Promise<ActivationDecision> {
    // Resolve the principle ID for WriterInput.principleId. Rule artifacts
    // (code_tool_hook channel) MUST carry a resolvable identity — without it,
    // the activated rule cannot be traced back to the owner-approved principle,
    // producing an untraceable behavior change (P1 #3 fix: removed the
    // sourceRuleId/artifactId fallback that allowed untraceable activation).
    //
    // I3 — ACTIVATION IDENTITY BOUNDARY (Phase 3 Option A′, upgraded per Owner
    // review of PR #1856): with ledgerIdentity deps the identity must be a
    // ledger MEMBER — either the stamped `source_principle_id` UUID present in
    // the ledger (`direct_validated`) or an unstamped artifact resolved through
    // candidate lineage (dreamer artifact → dreamer task seed candidateId →
    // ledger principle). UUID shape alone never proves membership. Without
    // ledgerIdentity deps the legacy strict shape boundary applies
    // (see docs/architecture/principle-identity-reconciliation.md).
    const identity = await this.resolveActivationIdentity(artifact);
    if ('error' in identity) return identity.error;
    const { principleId } = identity;

    const writer = this.writers.get(input.channel);
    if (!writer) {
      return { decision: 'refused', reason: 'no_writer_for_channel_' + input.channel, channel: input.channel };
    }

    const canActivateResult = await checkCanActivate(writer, artifact, this.eventEmitter);
    if (canActivateResult.decision) return canActivateResult.decision;

    const writerInput: WriterInput = {
      artifactId: input.artifactId,
      channel: input.channel,
      principleId,
      idempotencyKey,
      now: input.now,
    };

     
    let writerResult: WriterResult;
    try {
      writerResult = await writer.activate(writerInput, artifact);
    } catch {
      return { decision: 'refused', reason: 'activation_write_failed', channel: input.channel };
    }

    if (!input.confirm) {
      return {
        decision: 'would_activate',
        activationId: writerResult.activationId,
        action: writerResult.action,
        targetRef: writerResult.targetRef,
      };
    }

    try {
      // PD_PROMPT_CAPACITY_V1 R-B3: prompt-channel version replacement — one
      // transaction commits the new activation, the immutable supersede
      // decision, and the old version's deactivation (no stop-old-start-new
      // window). Falls through to plain recordActivation when no supersede
      // target was detected or the store lacks the seam.
      if (input.supersedeActivationId !== undefined && this.replacementCapability(input.channel) !== null) {
        const supersededArtifactId = await this.readSupersededArtifactId(input.supersedeActivationId, input.supersedeArtifactId, input.channel);
        if (supersededArtifactId === null) {
          return {
            decision: 'refused',
            reason: `${input.channel === 'prompt' ? 'prompt' : 'rule'}_replacement_target_unreadable: cannot resolve artifact of activation ${input.supersedeActivationId}`,
            nextAction: 'check activations/pi_artifacts consistency for the superseded version, then retry',
            channel: input.channel,
          };
        }
        const replacementBinding = this.buildShadowOwnerBinding(input, artifact, writerResult);
        if (replacementBinding.refusal !== undefined) return replacementBinding.refusal;
        let outcome;
        try {
          const replace = input.channel === 'prompt' ? this.stateReadModel.replacePromptActivation : this.stateReadModel.replaceRuleActivation;
          if (replace === undefined) throw new Error('replacement_capability_vanished');
          outcome = await replace.call(this.stateReadModel, {
            newRecord: {
              activationId: writerResult.activationId,
              idempotencyKey,
              artifactId: input.artifactId,
              channel: input.channel,
              action: writerResult.action,
              targetRef: writerResult.targetRef,
              activatedAt: input.now,
              deactivatedAt: null,
            },
            supersededActivationId: input.supersedeActivationId,
            supersededArtifactId,
            decidedBy: await this.readSupersedeApprovalOwner(input),
            decidedAt: input.now,
            reasonCode: input.channel === 'prompt' ? 'prompt_revision_replacement' : 'rule_revision_replacement',
            note: `Superseded by ${writerResult.activationId} (artifact ${input.artifactId}).`,
            ...(replacementBinding.binding === null ? {} : { newOwnerBinding: replacementBinding.binding }),
          });
        } catch (replacementError) {
          // The transaction already rolled back; carry WHY so the Owner/operator
          // is not left with an opaque "failed" (rc-9: no silent swallow).
          const cause = replacementError instanceof Error ? replacementError.message.slice(0, 300) : String(replacementError).slice(0, 300);
          return { decision: 'refused', channel: input.channel, reason: `${input.channel === 'prompt' ? 'prompt' : 'rule'}_replacement_failed`, nextAction: `inspect activations and version lineage, then retry completion; the prior activation is preserved. cause=${cause}` };
        }
        return {
          decision: 'activated',
          activationId: writerResult.activationId,
          action: writerResult.action,
          targetRef: writerResult.targetRef,
          supersededActivationId: outcome.supersededActivationId,
        };
      }
      const activationRecord = {
        activationId: writerResult.activationId,
        idempotencyKey,
        artifactId: input.artifactId,
        channel: input.channel,
        action: writerResult.action,
        targetRef: writerResult.targetRef,
        activatedAt: input.now,
        deactivatedAt: null,
      };
      const initialBinding = this.buildShadowOwnerBinding(input, artifact, writerResult);
      if (initialBinding.refusal !== undefined) return initialBinding.refusal;
      if (initialBinding.binding !== null && typeof this.stateReadModel.recordShadowActivationWithOwnerDecision === 'function') {
        // The activation and its Owner-approved digest binding commit in ONE
        // transaction (see buildShadowOwnerBinding for why).
        await this.stateReadModel.recordShadowActivationWithOwnerDecision({ record: activationRecord, ...initialBinding.binding,
          ...(input.approvalId===undefined?{}:{sourceApprovalId:input.approvalId}),
          ...(input.shadowOwnerDecision?.resumeInitialMachineShadow === undefined ? {}
            : { resumeInitialMachineShadow: input.shadowOwnerDecision.resumeInitialMachineShadow }) });
      } else {
        await this.stateReadModel.recordActivation(activationRecord);
      }
    } catch (recordError) {
      // rc-9: carry WHY the record was refused (e.g. the store's structured
      // prompt-replacement guard reason) instead of an opaque failure — the
      // same cause contract as the replacement path above.
      const cause = recordError instanceof Error ? recordError.message.slice(0, 300) : String(recordError).slice(0, 300);
      return { decision: 'refused', reason: 'activation_record_failed', channel: input.channel, nextAction: `inspect activations and the persisted guard reason, then retry completion; cause=${cause}` };
    }

    return {
      decision: 'activated',
      activationId: writerResult.activationId,
      action: writerResult.action,
      targetRef: writerResult.targetRef,
    };
  }

  /** R-B3: resolve the artifact of a live prompt activation (supersede target). */

  private async verifyApprovedDispatch(input: DispatchInput): Promise<ActivationDecision | null> {
    if (!input.approvalId) {
      return {
        decision: 'refused',
        reason: 'approved_dispatch_requires_approval_id',
        nextAction: 'provide approvalId from a verified owner approval record',
        channel: input.channel,
      };
    }
    if (!this.approvalQueueStore) {
      return {
        decision: 'refused',
        reason: 'approved_dispatch_without_approval_store',
        nextAction: 'configure dispatcher with approvalQueueStore to verify approvals',
        channel: input.channel,
      };
    }
    let approvalRecord: ApprovalRecord | null;
    try {
      approvalRecord = await this.approvalQueueStore.getById(input.approvalId);
    } catch {
      return {
        decision: 'refused',
        reason: 'approval_record_read_failed',
        nextAction: 'check_approval_store_availability',
        channel: input.channel,
      };
    }
    if (!approvalRecord) {
      return {
        decision: 'refused',
        reason: `approval_record_not_found: ${input.approvalId}`,
        nextAction: 'verify_approval_id',
        channel: input.channel,
      };
    }
    if (approvalRecord.status !== 'approved') {
      return {
        decision: 'refused',
        reason: `approval_status_is_${approvalRecord.status}_expected_approved`,
        nextAction: approvalRecord.status === 'pending'
          ? 'owner_must_approve_before_dispatch'
          : 'rejected_or_expired_approvals_cannot_be_activated',
        channel: input.channel,
      };
    }
    if (approvalRecord.artifactId !== input.artifactId) {
      return {
        decision: 'refused',
        reason: `approval_artifact_mismatch: approval=${approvalRecord.artifactId} dispatch=${input.artifactId}`,
        nextAction: 'ensure_dispatch_artifact_matches_approved_artifact',
        channel: input.channel,
      };
    }
    if (approvalRecord.channel !== input.channel) {
      return {
        decision: 'refused',
        reason: `approval_channel_mismatch: approval=${approvalRecord.channel} dispatch=${input.channel}`,
        nextAction: 'ensure_dispatch_channel_matches_approved_channel',
        channel: input.channel,
      };
    }
    return null;
  }
  private async readSupersedeApprovalOwner(input: DispatchInput): Promise<string> {
    const record = input.approvalId === undefined ? null : await this.approvalQueueStore?.getById(input.approvalId);
    if (!record || record.status !== 'approved' || record.artifactId !== input.artifactId || record.channel !== input.channel) {
      throw new Error(`${input.channel === 'prompt' ? 'prompt' : 'rule'} replacement requires the matching approved decision`);
    }
    return record.decidedBy ?? 'unknown';
  }

  /**
   * Digest-binding decision for a RulePolicy shadow activation (initial approval
   * AND approved-revision replacement). The production gate evaluates a policy
   * rule only when an Owner decision row binds the artifact digest; a shadow
   * activation committed without it is skipped forever (policy_digest_unbound).
   * So when the wired store can commit the binding atomically, the caller MUST
   * carry the authenticated Owner principal — otherwise refuse fail-closed
   * before any write. Returns binding=null when not applicable (other channels,
   * non-shadow actions, stores without the seam).
   */
  private buildShadowOwnerBinding(
    input: DispatchInput,
    artifact: PIArtifactSnapshot,
    activation: { activationId: string; action: string },
  ): { binding: ShadowOwnerBinding | null; refusal?: ActivationDecision } {
    const { activationId, action } = activation;
    if (input.channel !== 'code_tool_hook' || action !== 'code_tool_hook_shadow_activate'
      || typeof this.stateReadModel.recordShadowActivationWithOwnerDecision !== 'function') {
      return { binding: null };
    }
    if (input.shadowOwnerDecision === undefined) {
      return {
        binding: null,
        refusal: {
          decision: 'refused',
          reason: 'shadow_owner_decision_required',
          channel: input.channel,
          nextAction: 'the approving caller must pass shadowOwnerDecision (ownerId, credentialId, authenticationMethod) so the digest-binding decision commits atomically with the shadow activation',
        },
      };
    }
    let enforcement: ShadowOwnerBinding['enforcement'];
    try {
      const parsedContent: unknown = JSON.parse(artifact.contentJson);
      const policy = isPlainObjectRecord(parsedContent) ? parsedContent.rulePolicy : undefined;
      const validated = validatePolicyEnforcement(isPlainObjectRecord(policy) ? policy.suggestedEnforcement : undefined);
      if (!validated.ok) {
        return { binding: null, refusal: { decision: 'refused', reason: 'shadow_owner_decision_enforcement_unreadable', channel: input.channel,
          nextAction: 'the artifact rulePolicy.suggestedEnforcement is missing or invalid; repair the artifact before approval' } };
      }
      ({ enforcement } = validated);
    } catch {
      return { binding: null, refusal: { decision: 'refused', reason: 'shadow_owner_decision_enforcement_unreadable', channel: input.channel,
        nextAction: 'the artifact contentJson did not parse; repair the artifact before approval' } };
    }
    return {
      binding: {
        decisionId: `dec-shadow-init-${activationId}`,
        decisionIdempotencyKey: `shadow-initial:${activationId}`,
        artifactDigest: computeArtifactDigest(artifact),
        enforcement,
        ownerId: input.shadowOwnerDecision.ownerId,
        authenticationMethod: input.shadowOwnerDecision.authenticationMethod,
        credentialId: input.shadowOwnerDecision.credentialId,
        reasonCode: 'initial_shadow_approval',
        note: input.shadowOwnerDecision.note ?? null,
        decidedAt: input.now,
      },
    };
  }
  /** Which atomic-replacement seam (if any) the wired store offers for this channel. */
  private replacementCapability(channel: DispatchInput['channel']): 'prompt' | 'rule' | null {
    if (channel === 'prompt') return typeof this.stateReadModel.replacePromptActivation === 'function' ? 'prompt' : null;
    if (channel === 'code_tool_hook') return typeof this.stateReadModel.replaceRuleActivation === 'function' ? 'rule' : null;
    return null;
  }

  private async readSupersededArtifactId(activationId: string, artifactId?: string, channel: DispatchInput['channel'] = 'prompt'): Promise<string | null> {
    try {
      const activations = channel === 'prompt'
        ? await this.stateReadModel.listPromptActivations(true)
        : await this.stateReadModel.listCodeToolHookActivations(true);
      const matchingId = activations.filter((activation) => activation.activationId === activationId);
      const liveMatches = matchingId.filter((activation) => activation.deactivatedAt === null);
      const matches = artifactId !== undefined
        ? matchingId.filter((activation) => activation.artifactId === artifactId)
        : liveMatches.length > 0 ? liveMatches : matchingId;
      return matches.length === 1 ? matches[0]?.artifactId ?? null : null;
    } catch {
      return null;
    }
  }
  private async readArtifact(artifactId: string): Promise<{ artifact: PIArtifactSnapshot; decision: null } | { artifact: null; decision: ActivationDecision }> {
    try {
      const result = await this.artifactReadModel.getArtifactById(artifactId);
      if (!result) {
        return {
          artifact: null,
          decision: {
            decision: 'invalid_artifact',
            reason: 'artifact_not_found',
            nextAction: 'check_pi_artifacts_table_or_remove_stale_activation',
          },
        };
      }
      return { artifact: result, decision: null };
    } catch {
      return { artifact: null, decision: { decision: 'refused', reason: 'artifact_read_failed' } };
    }
  }

  private async checkIdempotency(
    idempotencyKey: string,
    inputArtifactId: string,
  ): Promise<{ decision: ActivationDecision | null }> {
    // Bug-Q fix: getActivationStatus (both SQLite and Memory stores) now filters out
    // deactivated records. So `existing` is non-null ONLY for currently-active activations.
    // When a record is deactivated, getActivationStatus returns null, allowing re-activation.
    // recordActivation's INSERT OR REPLACE then overwrites the old deactivated row under
    // the UNIQUE INDEX on idempotency_key — this is intended behavior (latest activation wins).
    try {
      const existing = await this.stateReadModel.getActivationStatus(idempotencyKey);
      if (existing) {
        // F9-3: Validate that the existing activation's artifactId matches the
        // input artifactId. The idempotency key is derived from
        // ${artifactId}::${channel}, so if the DB row's artifact_id was
        // UPDATEd to a corrupted/different value post-activation, the key
        // stays the same but the lineage is broken. Detect and refuse rather
        // than silently returning already_activated (rc-6-lineage-consistency;
        // related ERR: ERR-004, ERR-008).
        if (existing.artifactId !== inputArtifactId) {
          return {
            decision: {
              decision: 'refused',
              reason: `idempotency_artifact_mismatch: existing=${existing.artifactId} input=${inputArtifactId}`,
              nextAction: 'Investigate data corruption. The existing activation references a different artifact_id than the dispatch input. Run `pd runtime internalization integrity` for full chain diagnostics.',
            },
          };
        }
        return {
          decision: {
            decision: 'already_activated',
            activationId: existing.activationId,
            action: existing.action,
            targetRef: existing.targetRef,
          },
        };
      }
      return { decision: null };
    } catch {
      return { decision: { decision: 'refused', reason: 'activation_state_read_failed' } };
    }
  }
}
