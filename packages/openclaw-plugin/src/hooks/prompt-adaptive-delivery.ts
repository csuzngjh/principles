import { createHash, randomUUID } from 'node:crypto';
import type { PluginHookAgentContext, PluginHookBeforePromptBuildEvent } from '../openclaw-sdk.js';
import type { WorkspaceContext as WorkspaceContextType } from '../core/workspace-context.js';
import { WorkspaceContext } from '../core/workspace-context.js';
import {
  RUNTIME_PRINCIPLE_BUDGET,
  renderPrinciplesToDirectives,
  resolveTotalInjectionBudgetChars,
  type ActivatedPrinciple,
  type AdaptiveDeliveryRecord,
  type AdaptiveInterventionResult,
} from '@principles/core/runtime';
import { escapeXml, truncateInjectionToBudget } from '@principles/core/prompt-builder';
import {
  adaptiveReplacementPermission,
  revalidateAdaptivePrinciple,
  type ActivePrinciplePromptResult,
  type AdaptivePackingReport,
} from '@principles/host-runtime';
import {
  isPrincipleIdentityMapping,
  readAdaptiveActivationConfig,
  type AdaptiveActivationMapping,
} from './adaptive-activation-config.js';
import { takeAdaptivePrincipleResolution } from './adaptive-principle-resolution.js';
import {
  isControlledAdmissionConfigured,
  takeControlledAdmissionHandoff,
  type ControlledAdmissionClaim,
} from './controlled-admission.js';
import {
  buildAdaptiveConfigIdentitySnapshot,
  buildUnavailableAdaptiveConfigIdentity,
  forgetAdaptiveConfigIdentity,
  getRememberedAdaptiveConfigIdentity,
  rememberAdaptiveConfigIdentity,
  type AdaptiveConfigIdentitySnapshot,
} from '../core/adaptive-config-identity.js';
import { loadFeatureFlagFromConfig, loadPdConfigForPlugin } from '@principles/host-runtime';
import { getOwnValue } from './prompt-helpers.js';
import type { PromptHookApi } from './prompt-types.js';

type PromptHookContext = PluginHookAgentContext & { api?: PromptHookApi };
type AdaptiveTarget = { artifactId: string; activationId: string };
type AdaptiveOperatorAdmission = ControlledAdmissionClaim['identity'] & { claimId: string; status: 'claimed' };
type AdaptiveBaseline = { text: string; ids: string[] };
type AdaptiveJournalContext = Record<string, unknown>;

function adaptiveJournalFacts(
  ctx: PluginHookAgentContext,
  target: AdaptiveTarget | undefined,
  identity: AdaptiveConfigIdentitySnapshot,
): AdaptiveJournalContext {
  return target ? {
    host: identity.host, hostVersion: identity.hostVersion, runtimeMode: identity.runtimeMode,
    pluginVersion: identity.pluginVersion, effectiveHookSetFingerprint: identity.effectiveHookSetFingerprint,
    evidenceCoverage: identity.evidenceCoverage, configIdentityCoverage: identity.configIdentityCoverage,
    workspaceDir: ctx.workspaceDir,
    ...(ctx.sessionId ? { sessionId: ctx.sessionId } : {}), ...(ctx.runId ? { runId: ctx.runId } : {}),
    artifactId: target.artifactId, activationId: target.activationId,
  } : {};
}

function collectAdaptiveConfigIdentity(
  ctx: PromptHookContext,
  runtimeMode: string,
): AdaptiveConfigIdentitySnapshot {
  try {
    return buildAdaptiveConfigIdentitySnapshot({ runtimeMode, pluginRootDir: ctx.api?.rootDir });
  } catch (error) {
    // Identity collection must never block or alter prompt assembly.
    ctx.api?.logger?.warn?.(`[PD:AA] Config identity unavailable: ${String(error)}`);
    return buildUnavailableAdaptiveConfigIdentity(runtimeMode, 'identity_collection_failed');
  }
}

/** Called before shared priority packing, or at the local entry before its work begins. */
export function beginAdaptivePromptInvocation(
  ctx: PromptHookContext,
  target: AdaptiveTarget,
  runtimeMode: string,
  hookInvocationId: string = randomUUID(),
): string {
  // One frozen snapshot per invocation: the terminal record must reuse it even
  // if the environment changes while this invocation is in flight.
  const identity = collectAdaptiveConfigIdentity(ctx, runtimeMode);
  rememberAdaptiveConfigIdentity(hookInvocationId, identity);
  try {
    WorkspaceContext.fromHookContext(ctx).eventLog.recordAdaptiveDelivery(ctx.sessionId, {
      ...adaptiveJournalFacts(ctx, target, identity), hookInvocationId,
      receiptState: 'open', execution: 'unknown', payload: 'unknown', selection: 'unavailable', selectionPending: true, submission: 'unknown',
    });
  } catch (error) { ctx.api?.logger?.warn?.(`[PD:AA] Invocation journal unavailable: ${String(error)}`); }
  return hookInvocationId;
}

/** The Runtime principle budget actually applied to this build. */
export function appliedPrincipleBudgetChars(shared: ActivePrinciplePromptResult | undefined): number {
  return shared?.budget ?? RUNTIME_PRINCIPLE_BUDGET;
}

export interface PrepareAdaptiveDeliveryInput {
  ctx: PromptHookContext;
  wctx: WorkspaceContextType;
  workspaceDir: string;
  adaptiveStartedAt: number;
  sharedActivePrinciplePrompt?: ActivePrinciplePromptResult;
}

export interface PreparedAdaptiveDelivery {
  sharedActivePrinciplePrompt?: ActivePrinciplePromptResult;
  adaptiveMapping: AdaptiveActivationMapping | null;
  mappingTarget?: AdaptiveTarget;
  principleMappingChanged: boolean;
  adaptiveInvocationId?: string;
  recordAdaptive: (record: AdaptiveDeliveryRecord) => void;
  adaptiveJournalContext: AdaptiveJournalContext;
}

/** Resolve the invocation's mapping, target identity, journal snapshot and any pre-selection packing replacement. */
export function prepareAdaptiveDelivery(input: PrepareAdaptiveDeliveryInput): PreparedAdaptiveDelivery {
  const { ctx, wctx, workspaceDir, adaptiveStartedAt } = input;
  const logger = ctx.api?.logger;
  let sharedActivePrinciplePrompt = input.sharedActivePrinciplePrompt;
  const adaptiveMapping = readAdaptiveActivationConfig(ctx.api?.pluginConfig, workspaceDir, adaptiveStartedAt);
  const principleResolution = takeAdaptivePrincipleResolution(sharedActivePrinciplePrompt?.adaptivePacking?.hookInvocationId);
  const principleMappingChanged = adaptiveMapping !== null && isPrincipleIdentityMapping(adaptiveMapping)
    && principleResolution !== undefined && principleResolution.principleId !== adaptiveMapping.principleId;
  const mappingTarget: AdaptiveTarget | undefined = !adaptiveMapping
    ? undefined
    : isPrincipleIdentityMapping(adaptiveMapping)
      ? (principleResolution && !principleMappingChanged
        ? { artifactId: principleResolution.artifactId, activationId: principleResolution.activationId }
        : undefined)
      : adaptiveMapping;
  const preparedPacking = sharedActivePrinciplePrompt?.adaptivePacking;
  if (preparedPacking?.nativeBaseline && (preparedPacking.source === 'native_gap'
    ? adaptiveMapping !== null || !loadFeatureFlagFromConfig(workspaceDir, 'host.openclaw.adaptive_activation').enabled
    : (!mappingTarget
    || preparedPacking.targetActivationId !== mappingTarget.activationId
    || preparedPacking.targetSnapshot?.artifactId !== mappingTarget.artifactId))) {
    sharedActivePrinciplePrompt = preparedPacking.nativeBaseline;
  }
  const adaptiveInvocationId = preparedPacking?.hookInvocationId
    ?? (mappingTarget ? beginAdaptivePromptInvocation(ctx, mappingTarget, sharedActivePrinciplePrompt ? 'shared' : 'plugin_local') : undefined);
  const recordAdaptive = (record: AdaptiveDeliveryRecord) => {
    try { wctx.eventLog.recordAdaptiveDelivery(ctx.sessionId, record); } catch (error) {
      logger?.warn?.(`[PD:AA] Invocation journal unavailable: ${String(error)}`);
    }
  };
  const journalTarget = preparedPacking?.hookInvocationId && preparedPacking.targetArtifactId
    ? { artifactId: preparedPacking.targetArtifactId, activationId: preparedPacking.targetActivationId } : mappingTarget ?? undefined;
  const journalRuntimeMode = sharedActivePrinciplePrompt ? 'shared' : 'plugin_local';
  const journalIdentity = adaptiveInvocationId
    ? getRememberedAdaptiveConfigIdentity(adaptiveInvocationId)
      ?? buildUnavailableAdaptiveConfigIdentity(journalRuntimeMode, 'invocation_snapshot_unavailable')
    : buildUnavailableAdaptiveConfigIdentity(journalRuntimeMode, 'no_invocation');
  const adaptiveJournalContext = adaptiveJournalFacts(ctx, journalTarget, journalIdentity);

  return {
    ...(sharedActivePrinciplePrompt !== undefined ? { sharedActivePrinciplePrompt } : {}),
    adaptiveMapping,
    ...(mappingTarget !== undefined ? { mappingTarget } : {}),
    principleMappingChanged,
    ...(adaptiveInvocationId !== undefined ? { adaptiveInvocationId } : {}),
    recordAdaptive,
    adaptiveJournalContext,
  };
}

export interface ResolveAdaptiveDeliveryStateInput {
  event: PluginHookBeforePromptBuildEvent;
  sessionId?: string;
  adaptiveStartedAt: number;
  isUserInteraction: boolean;
  isAgentToAgent: boolean;
  isMinimalMode: boolean;
  sharedActivePrinciplePrompt: ActivePrinciplePromptResult;
  adaptiveMapping: AdaptiveActivationMapping | null;
  mappingTarget?: AdaptiveTarget;
  principleMappingChanged: boolean;
}

export interface AdaptiveDeliveryState {
  sharedActivePrinciplePrompt: ActivePrinciplePromptResult;
  adaptiveDirectiveText?: string;
  adaptiveOutcome?: AdaptiveInterventionResult;
  adaptiveAdmissionId?: string;
  adaptiveOperatorAdmission?: AdaptiveOperatorAdmission;
  adaptiveExpectedTarget?: ActivatedPrinciple;
  adaptiveDisplaced?: ActivatedPrinciple;
  adaptiveTargetBody?: string;
  adaptiveDeadlineAt: number;
  adaptiveBaseline?: AdaptiveBaseline;
  adaptiveSafeFallback?: AdaptiveBaseline;
}

/** Resolve the adaptive packing state and controlled-admission handoff for the current invocation. */
export function resolveAdaptiveDeliveryState(input: ResolveAdaptiveDeliveryStateInput): AdaptiveDeliveryState {
  const {
    event,
    sessionId,
    adaptiveStartedAt,
    isUserInteraction,
    isAgentToAgent,
    isMinimalMode,
    adaptiveMapping,
    mappingTarget,
    principleMappingChanged,
  } = input;
  let sharedActivePrinciplePrompt = input.sharedActivePrinciplePrompt;
  let adaptiveDirectiveText: string | undefined;
  let adaptiveOutcome: AdaptiveInterventionResult | undefined;
  let adaptiveAdmissionId: string | undefined;
  let adaptiveOperatorAdmission: AdaptiveOperatorAdmission | undefined;
  let admissionHandoffMissing = false;
  let adaptiveExpectedTarget: ActivatedPrinciple | undefined;
  let adaptiveDisplaced: ActivatedPrinciple | undefined;
  let adaptiveTargetBody: string | undefined;
  let adaptiveDeadlineAt = 0;
  let adaptiveBaseline: AdaptiveBaseline | undefined;
  let adaptiveSafeFallback: AdaptiveBaseline | undefined;

  const packing = sharedActivePrinciplePrompt.adaptivePacking;
  if (packing?.source === 'native_gap' && packing.status === 'prioritized'
    && packing.targetSnapshot && packing.targetBody && packing.nativeBaseline && packing.deadlineAt !== undefined) {
    const baseline = { text: packing.nativeBaseline.additionalContext, ids: packing.nativeBaseline.principleIds };
    adaptiveDeadlineAt = packing.deadlineAt;
    adaptiveExpectedTarget = packing.targetSnapshot;
    adaptiveDisplaced = packing.displacedSnapshot;
    adaptiveTargetBody = packing.targetBody;
    adaptiveSafeFallback = baseline;
    adaptiveBaseline = baseline;
    adaptiveDirectiveText = sharedActivePrinciplePrompt.additionalContext;
    adaptiveOutcome = {
      text: adaptiveDirectiveText, reason: 'target_prioritized', addedTarget: true,
      displacedActivationIds: packing.displacedActivationIds, selectedPrincipleIds: sharedActivePrinciplePrompt.principleIds,
      targetBodySha256: createHash('sha256').update(packing.targetBody, 'utf8').digest('hex'),
    };
  } else if (adaptiveMapping && mappingTarget && packing?.targetSnapshot && packing.targetBody && packing.nativeBaseline
    && packing.targetActivationId === mappingTarget.activationId
    && packing.targetSnapshot.artifactId === mappingTarget.artifactId) {
    const baseline = packing.nativeBaseline;
    adaptiveDeadlineAt = Math.min(packing.deadlineAt ?? adaptiveStartedAt + adaptiveMapping.softTimeoutMs, adaptiveMapping.expiresAtMs);
    const handedOff = takeControlledAdmissionHandoff(event, packing.hookInvocationId);
    if (handedOff) {
      adaptiveOperatorAdmission = { ...handedOff.identity, claimId: handedOff.claimId, status: 'claimed' };
    } else {
      const admitted = getOwnValue(event, 'currentUserMessageId');
      if (typeof admitted === 'string') adaptiveAdmissionId = admitted;
      else admissionHandoffMissing = isControlledAdmissionConfigured();
    }
    adaptiveSafeFallback = { text: baseline.principleIds.filter(id => id !== packing.targetSnapshot?.principleId).length
      ? baseline.additionalContext.replace(packing.targetBody, '') : '', ids: baseline.principleIds.filter(id => id !== packing.targetSnapshot?.principleId) };
    if (!admissionHandoffMissing) {
      adaptiveExpectedTarget = packing.targetSnapshot;
      adaptiveTargetBody = packing.targetBody;
      if (packing.status === 'prioritized') adaptiveBaseline = { text: baseline.additionalContext, ids: baseline.principleIds };
      adaptiveDirectiveText = sharedActivePrinciplePrompt.additionalContext;
      adaptiveOutcome = { text: adaptiveDirectiveText, reason: packing.status === 'prioritized' ? 'target_prioritized' : 'native_already_contains_target',
        addedTarget: packing.status === 'prioritized', displacedActivationIds: packing.displacedActivationIds,
        selectedPrincipleIds: sharedActivePrinciplePrompt.principleIds,
        targetBodySha256: createHash('sha256').update(packing.targetBody, 'utf8').digest('hex') };
    } else {
      adaptiveDirectiveText = baseline.additionalContext;
      adaptiveOutcome = { text: baseline.additionalContext, reason: 'admission_handoff_missing',
        addedTarget: false, displacedActivationIds: [], selectedPrincipleIds: baseline.principleIds };
    }
  } else if (adaptiveMapping && packing) {
    adaptiveOutcome = { text: sharedActivePrinciplePrompt.additionalContext, reason: packing.reason ?? 'target_unavailable', addedTarget: false, displacedActivationIds: [], selectedPrincipleIds: sharedActivePrinciplePrompt.principleIds };
  } else if (adaptiveMapping && isUserInteraction && !isAgentToAgent && !isMinimalMode) {
    const text = getOwnValue(event, 'currentUserMessage');
    const id = getOwnValue(event, 'currentUserMessageId');
    if (typeof text === 'string' && typeof id === 'string' && id.trim() && sessionId) {
      adaptiveAdmissionId = id;
      adaptiveOutcome = { text: sharedActivePrinciplePrompt.additionalContext,
        reason: principleMappingChanged ? 'adaptive_mapping_changed'
          : text.split(/\r?\n/, 1)[0] === '[PD-AA:delivery-review:v1]' ? 'shared_priority_unavailable' : 'scene_not_matched',
        addedTarget: false, displacedActivationIds: [], selectedPrincipleIds: sharedActivePrinciplePrompt.principleIds };
    }
  }
  if (admissionHandoffMissing && sharedActivePrinciplePrompt.adaptivePacking?.nativeBaseline) {
    sharedActivePrinciplePrompt = sharedActivePrinciplePrompt.adaptivePacking.nativeBaseline;
  }

  return {
    sharedActivePrinciplePrompt,
    ...(adaptiveDirectiveText !== undefined ? { adaptiveDirectiveText } : {}),
    ...(adaptiveOutcome !== undefined ? { adaptiveOutcome } : {}),
    ...(adaptiveAdmissionId !== undefined ? { adaptiveAdmissionId } : {}),
    ...(adaptiveOperatorAdmission !== undefined ? { adaptiveOperatorAdmission } : {}),
    ...(adaptiveExpectedTarget !== undefined ? { adaptiveExpectedTarget } : {}),
    ...(adaptiveDisplaced !== undefined ? { adaptiveDisplaced } : {}),
    ...(adaptiveTargetBody !== undefined ? { adaptiveTargetBody } : {}),
    adaptiveDeadlineAt,
    ...(adaptiveBaseline !== undefined ? { adaptiveBaseline } : {}),
    ...(adaptiveSafeFallback !== undefined ? { adaptiveSafeFallback } : {}),
  };
}

export interface FinalizeAdaptiveDeliveryInput {
  workspaceDir: string;
  adaptiveOutcome?: AdaptiveInterventionResult;
  adaptiveExpectedTarget?: ActivatedPrinciple;
  adaptiveDisplaced?: ActivatedPrinciple;
  adaptiveTargetBody?: string;
  adaptiveDeadlineAt: number;
  adaptiveBaseline?: AdaptiveBaseline;
  adaptiveSafeFallback?: AdaptiveBaseline;
  adaptivePrefix: string;
  sharedActivePrinciplePrompt?: ActivePrinciplePromptResult;
  runtimePrincipleIds: string[];
  runtimePrinciplesContent: string;
  prependSystemContext: string;
  prependContext: string;
  appendSystemContext: string;
  beforeSizeGuard: { prependContext: string; appendSystemContext: string };
  intentBlockContent?: string;
}

export interface FinalizedAdaptiveDelivery {
  sharedActivePrinciplePrompt?: ActivePrinciplePromptResult;
  adaptiveOutcome?: AdaptiveInterventionResult;
  selectionMetadataCleared: boolean;
  runtimePrincipleIds: string[];
  runtimePrinciplesContent: string;
  prependSystemContext: string;
  prependContext: string;
  appendSystemContext: string;
}

/** Run the terminal adaptive revalidation and apply the same late fallback semantics to the final prompt state. */
export async function finalizeAdaptiveDelivery(input: FinalizeAdaptiveDeliveryInput): Promise<FinalizedAdaptiveDelivery> {
  let sharedActivePrinciplePrompt = input.sharedActivePrinciplePrompt;
  let adaptiveOutcome = input.adaptiveOutcome;
  let runtimePrincipleIds = [...input.runtimePrincipleIds];
  let runtimePrinciplesContent = input.runtimePrinciplesContent;
  let prependSystemContext = input.prependSystemContext;
  let prependContext = input.prependContext;
  let appendSystemContext = input.appendSystemContext;
  let selectionMetadataCleared = false;

  if (adaptiveOutcome?.targetBodySha256 && input.adaptiveExpectedTarget && input.adaptiveSafeFallback) {
    const adaptiveExpectedTarget = input.adaptiveExpectedTarget;
    const adaptiveSafeFallback = input.adaptiveSafeFallback;
    const restore = (fallback: AdaptiveBaseline, reason: string) => {
      selectionMetadataCleared = true;
      const guarded = truncateInjectionToBudget(input.adaptivePrefix + fallback.text, input.beforeSizeGuard.prependContext, input.beforeSizeGuard.appendSystemContext, {
        totalBudgetChars: resolveTotalInjectionBudgetChars(appliedPrincipleBudgetChars(sharedActivePrinciplePrompt)),
        blocks: { intentBlockContent: input.intentBlockContent },
      });
      prependSystemContext = guarded.prependSystemContext;
      prependContext = guarded.prependContext;
      appendSystemContext = guarded.appendSystemContext;
      runtimePrincipleIds = [...fallback.ids];
      runtimePrinciplesContent = fallback.text;
      if (sharedActivePrinciplePrompt) {
        const baseline = sharedActivePrinciplePrompt.adaptivePacking?.nativeBaseline;
        const sources = [sharedActivePrinciplePrompt, ...(baseline ? [baseline] : [])];
        const refs = new Map(sources.flatMap(source => source.principleIds.map((id, i) =>
          [id, { activationId: source.activationIds[i]!, artifactId: source.artifactIds[i]! }] as const)));
        sharedActivePrinciplePrompt = { ...sharedActivePrinciplePrompt, additionalContext: fallback.text,
          principleIds: fallback.ids, activationIds: fallback.ids.map(id => refs.get(id)!.activationId), artifactIds: fallback.ids.map(id => refs.get(id)!.artifactId) };
      }
      adaptiveOutcome = { text: fallback.text, reason, addedTarget: false, displacedActivationIds: [], selectedPrincipleIds: fallback.ids };
    };
    const expected = renderPrinciplesToDirectives([adaptiveExpectedTarget], new Set([adaptiveExpectedTarget.principleId]), { escapeFn: escapeXml });
    const body = input.adaptiveTargetBody ?? expected.slice(expected.indexOf('<directive '), expected.indexOf('</directive>') + '</directive>'.length);
    if (!prependSystemContext.includes(body)) {
      restore(adaptiveSafeFallback, 'final_target_incomplete');
    } else if (Date.now() >= input.adaptiveDeadlineAt) {
      restore(adaptiveSafeFallback, 'deadline');
    } else {
      const signal = AbortSignal.timeout(Math.max(1, Math.min(input.adaptiveDeadlineAt - Date.now(), 15000)));
      const [valid, outgoingOutcome] = await Promise.all([
        revalidateAdaptivePrinciple(input.workspaceDir, adaptiveExpectedTarget, signal),
        input.adaptiveDisplaced ? revalidateAdaptivePrinciple(input.workspaceDir, {
          ...input.adaptiveDisplaced,
          requireLowRisk: sharedActivePrinciplePrompt?.adaptivePacking?.replacementPermission === 'fair_rotation',
        }, signal) : Promise.resolve('valid' as const),
      ]);
      const replacementConfig = input.adaptiveDisplaced ? loadPdConfigForPlugin(input.workspaceDir) : undefined;
      if (valid !== 'valid' || Date.now() >= input.adaptiveDeadlineAt) {
        restore(adaptiveSafeFallback, signal.aborted || Date.now() >= input.adaptiveDeadlineAt ? 'deadline' : 'target_changed');
      } else if (outgoingOutcome === 'low_risk_unqualified') {
        // A risk upgrade on the outgoing directive is its own restore reason,
        // never folded into content drift (rc-9; F3 remediation).
        restore(adaptiveSafeFallback, 'replacement_low_risk_changed');
      } else if (outgoingOutcome !== 'valid') {
        restore(adaptiveSafeFallback, 'replacement_changed');
      } else if (input.adaptiveDisplaced && (!replacementConfig || !sharedActivePrinciplePrompt?.adaptivePacking?.replacementPermission
        || adaptiveReplacementPermission(replacementConfig, sharedActivePrinciplePrompt.selectionPolicy,
          {activationId: input.adaptiveDisplaced.activationId, hostKind: 'openclaw'}) !== sharedActivePrinciplePrompt.adaptivePacking.replacementPermission)) {
        restore(adaptiveSafeFallback, 'replacement_permission_changed');
      } else if (adaptiveOutcome?.addedTarget && input.adaptiveBaseline
        && prependSystemContext.length + prependContext.length + appendSystemContext.length
          > resolveTotalInjectionBudgetChars(appliedPrincipleBudgetChars(sharedActivePrinciplePrompt))) {
        restore(input.adaptiveBaseline, 'final_budget_exceeded');
      }
    }
  }

  return {
    ...(sharedActivePrinciplePrompt !== undefined ? { sharedActivePrinciplePrompt } : {}),
    ...(adaptiveOutcome !== undefined ? { adaptiveOutcome } : {}),
    selectionMetadataCleared,
    runtimePrincipleIds,
    runtimePrinciplesContent,
    prependSystemContext,
    prependContext,
    appendSystemContext,
  };
}

export interface CloseAdaptiveDeliveryJournalInput {
  adaptiveInvocationId?: string;
  adaptiveOutcome?: AdaptiveInterventionResult;
  adaptiveAdmissionId?: string;
  adaptiveOperatorAdmission?: AdaptiveOperatorAdmission;
  /**
   * F1 remediation (PR #3242 review): the authority under which an outgoing
   * directive was displaced (`listed` = explicit Owner list,
   * `fair_rotation` = the guarded automatic rotation grant). Written on the
   * terminal receipt so an applied swap is Owner-visible governance evidence,
   * not an in-memory-only fact.
   */
  replacementPermission?: AdaptivePackingReport['replacementPermission'];
  adaptiveJournalContext: AdaptiveJournalContext;
  recordAdaptive: (record: AdaptiveDeliveryRecord) => void;
}

/** Close the invocation journal from the final adaptive outcome and release its config snapshot. */
export function closeAdaptiveDeliveryJournal(input: CloseAdaptiveDeliveryJournalInput): void {
  const {
    adaptiveInvocationId,
    adaptiveOutcome,
    adaptiveAdmissionId,
    adaptiveOperatorAdmission,
    replacementPermission,
    adaptiveJournalContext,
    recordAdaptive,
  } = input;
  if (!adaptiveInvocationId) return;
  const selected = !!adaptiveOutcome?.targetBodySha256;
  const notApplicable = adaptiveOutcome?.reason === 'scene_not_matched';
  recordAdaptive({ ...adaptiveJournalContext, hookInvocationId: adaptiveInvocationId, receiptState: 'closed',
    execution: !adaptiveOutcome || selected || notApplicable ? 'completed' : 'degraded',
    payload: selected ? 'prepared' : 'none', selection: selected ? 'selected' : notApplicable ? 'none_applicable' : adaptiveOutcome ? 'unavailable' : 'skipped',
    submission: 'unknown', reason: adaptiveOutcome?.reason ?? 'native_entry_preserved',
    addedTarget: adaptiveOutcome?.addedTarget ?? false,
    ...(replacementPermission ? { replacementPermission } : {}),
    ...(adaptiveAdmissionId ? { nativeAdmissionId: adaptiveAdmissionId } : {}),
    ...(adaptiveOperatorAdmission ? { operatorAdmission: adaptiveOperatorAdmission } : {}),
    ...(adaptiveOutcome?.targetBodySha256 ? { targetBodySha256: adaptiveOutcome.targetBodySha256 } : {}),
  });
  forgetAdaptiveConfigIdentity(adaptiveInvocationId);
}
