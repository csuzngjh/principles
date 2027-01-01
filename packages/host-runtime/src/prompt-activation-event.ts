import { randomUUID, createHash } from 'node:crypto';
import type { HostEventEmitter } from '@principles/core/host';
import type { ActivePrinciplePromptResult } from './active-principle-prompt.js';

type RuntimePromptActivationsInjectedEventData = Parameters<HostEventEmitter['recordRuntimeActivationsInjected']>[0];

export interface BuildRuntimeActivationsInjectedEventInput {
  prompt: ActivePrinciplePromptResult;
  workspaceDir: string;
  sessionId: string;
  hostKind?: 'openclaw' | 'codex' | 'workbuddy';
  runId?: string;
  hookInvocationId?: string;
  eventId?: string;
  injectedCount?: number;
  injectedCharCount?: number;
  skippedWarnings?: string[];
  /** Round provenance is opt-in; the shared emitter did not record it. */
  selectionRoundOrdinal?: number;
  selectionRoundSource?: 'session_user_turn_ordinal';
  selectionOverrides?: {
    selectionPolicy?: ActivePrinciplePromptResult['selectionPolicy'];
    eligibleCount?: number;
    rotationStartIndex?: number;
    selectionRoundOrdinal?: number;
    droppedActivationIds?: string[];
    oversizedActivationIds?: string[];
  };
  includeEmptySkipReason?: boolean;
  /** SPEC-PD-INTENT-ACTIVATION-V2-001 §4.3: privacy-safe intent injection facts (no prose). */
  intent?: {
    readonly injected: boolean;
    readonly docHash?: string;
    readonly sectionCount?: number;
    readonly deliveryBasis?: NonNullable<RuntimePromptActivationsInjectedEventData['intentDelivery']>;
  };
}

export function buildRuntimeActivationsInjectedEvent(
  input: BuildRuntimeActivationsInjectedEventInput,
): RuntimePromptActivationsInjectedEventData {
  const { prompt } = input;
  const injectedCount = input.injectedCount ?? prompt.principleIds.length;
  const selection: {
    selectionPolicy?: ActivePrinciplePromptResult['selectionPolicy'];
    eligibleCount?: number;
    rotationStartIndex?: number;
    selectionRoundOrdinal?: number;
    droppedActivationIds?: string[];
    oversizedActivationIds?: string[];
  } = {
    selectionPolicy: prompt.selectionPolicy,
    eligibleCount: prompt.eligibleCount,
    rotationStartIndex: prompt.rotationStartIndex,
    selectionRoundOrdinal: input.selectionRoundOrdinal,
    droppedActivationIds: prompt.droppedActivationIds,
    oversizedActivationIds: prompt.oversizedActivationIds,
  };

  if (input.selectionOverrides) {
    const overrides = input.selectionOverrides;
    if (Object.hasOwn(overrides, 'selectionPolicy')) selection.selectionPolicy = overrides.selectionPolicy;
    if (Object.hasOwn(overrides, 'eligibleCount')) selection.eligibleCount = overrides.eligibleCount;
    if (Object.hasOwn(overrides, 'rotationStartIndex')) selection.rotationStartIndex = overrides.rotationStartIndex;
    if (Object.hasOwn(overrides, 'selectionRoundOrdinal')) selection.selectionRoundOrdinal = overrides.selectionRoundOrdinal;
    if (Object.hasOwn(overrides, 'droppedActivationIds')) selection.droppedActivationIds = overrides.droppedActivationIds;
    if (Object.hasOwn(overrides, 'oversizedActivationIds')) selection.oversizedActivationIds = overrides.oversizedActivationIds;
  }

  const event: RuntimePromptActivationsInjectedEventData = {
    eventId: input.eventId ?? randomUUID(),
    sessionId: input.sessionId,
    workspaceDir: input.workspaceDir,
    principleIds: prompt.principleIds,
    activationIds: prompt.activationIds,
    artifactIds: prompt.artifactIds,
    injectedCount,
    skippedWarnings: input.skippedWarnings ?? prompt.warnings,
    injectedCharCount: input.injectedCharCount ?? prompt.additionalContext.length,
    budget: prompt.budget,
  };

  if (input.hostKind !== undefined) event.hostKind = input.hostKind;
  if (input.runId !== undefined) event.runId = input.runId;
  if (input.hookInvocationId !== undefined) event.hookInvocationId = input.hookInvocationId;
  if (prompt.truncated !== undefined) event.v2Truncated = prompt.truncated;
  if (selection.selectionPolicy !== undefined) event.selectionPolicy = selection.selectionPolicy;
  if (prompt.tieredSelection?.scorerBackend !== undefined) event.scorerBackend = prompt.tieredSelection.scorerBackend;
  if (prompt.tieredSelection?.inheritedContinuation !== undefined) event.inheritedContinuation = prompt.tieredSelection.inheritedContinuation;
  if (selection.eligibleCount !== undefined) event.eligibleCount = selection.eligibleCount;
  if (selection.rotationStartIndex !== undefined) event.rotationStartIndex = selection.rotationStartIndex;
  if (selection.selectionRoundOrdinal !== undefined) {
    event.selectionRoundOrdinal = selection.selectionRoundOrdinal;
    if (input.selectionRoundSource !== undefined) event.selectionRoundSource = input.selectionRoundSource;
  }
  if (selection.droppedActivationIds !== undefined && selection.droppedActivationIds.length > 0) {
    event.droppedActivationIds = selection.droppedActivationIds;
  }
  if (selection.oversizedActivationIds !== undefined && selection.oversizedActivationIds.length > 0) {
    event.oversizedActivationIds = selection.oversizedActivationIds;
  }
  if (prompt.budgetPolicyVersion !== undefined) event.budgetPolicyVersion = prompt.budgetPolicyVersion;
  if (prompt.budgetCapacitySource !== undefined) event.budgetCapacitySource = prompt.budgetCapacitySource;
  if (prompt.budgetCapacityStatus !== undefined) event.budgetCapacityStatus = prompt.budgetCapacityStatus;
  if (prompt.budgetContextWindowTokens != null) event.budgetContextWindowTokens = prompt.budgetContextWindowTokens;
  if (prompt.budgetFallbackReason !== undefined) event.budgetFallbackReason = prompt.budgetFallbackReason;
  if (input.includeEmptySkipReason === true && injectedCount === 0) {
    event.skipReason = 'no_validated_activations';
    event.nextAction = 'check activations table for prompt channel rows with validated artifacts';
  }
  if (input.intent !== undefined) {
    event.intentInjected = input.intent.injected;
    if (input.intent.injected) {
      if (input.intent.deliveryBasis !== undefined) event.intentDelivery = input.intent.deliveryBasis;
      if (typeof input.intent.docHash === 'string' && input.intent.docHash.length > 0) {
        event.intentDocHash = input.intent.docHash;
      }
      if (typeof input.intent.sectionCount === 'number' && Number.isFinite(input.intent.sectionCount)) {
        event.intentSectionCount = input.intent.sectionCount;
      }
    }
  }

  return event;
}

/** At the actual host return boundary only. The digest proves the original
 * complete rendered block survived; it is not a receipt from the model. */
export function finalizeIntentDeliveryEvent(
  data: RuntimePromptActivationsInjectedEventData, additionalContext: unknown,
): RuntimePromptActivationsInjectedEventData {
  const basis = data.intentDelivery;
  if (!basis || typeof additionalContext !== 'string' || !data.runId?.trim() || data.runId === 'unknown' || !data.sessionId.trim() || data.sessionId === 'unknown' || !data.eventId) return data;
  return { ...data, intentDelivery: { ...basis, final: matchesIntentOutputDigest(additionalContext, basis.blockDigest) } };
}

/** An encoded block is eligible for deduplication only if exactly that block survived assembly. */
export function matchesIntentOutputDigest(additionalContext: unknown, digest: string | undefined): boolean {
  if (typeof additionalContext !== 'string' || !digest) return false;
  const blocks = [...additionalContext.matchAll(/<intent_anchor>\n[\s\S]*?<\/intent_anchor>\n\n<intent_doc>\n[\s\S]*?\n<\/intent_doc>/g)];
  const block = blocks[0]?.[0];
  return blocks.length === 1 && typeof block === 'string' && createHash('sha256').update(block).digest('hex') === digest;
}
