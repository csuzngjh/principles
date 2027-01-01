import type { PluginLogger } from '../openclaw-sdk.js';
import type { WorkspaceContext } from '../core/workspace-context.js';
import { setInjectedPrincipleIds } from '../core/session-tracker.js';
import { recordInjectionPresence } from '../core/principle-application-ledger.js';
import { recordPromptDeliveryEvidence } from '../core/intervention-evidence-recorder.js';
import {
  buildRuntimeActivationsInjectedEvent,
  type ActivePrinciplePromptResult,
  type BuildRuntimeActivationsInjectedEventInput,
} from '@principles/host-runtime';

export interface CommitOpenClawRuntimeEvidenceInput {
  wctx: WorkspaceContext;
  workspaceDir: string;
  sessionId?: string;
  runId?: string;
  logger?: PluginLogger;
  sharedPrompt?: ActivePrinciplePromptResult;
  runtimePrincipleIds: ReadonlySet<string>;
  runtimePrinciplesContent: string;
  skippedWarnings: string[];
  adaptiveInvocationId?: string;
  selection: NonNullable<BuildRuntimeActivationsInjectedEventInput['selectionOverrides']>;
  intent?: BuildRuntimeActivationsInjectedEventInput['intent'];
  occurredAt?: string;
}

/** Commit the four independent fail-open Runtime evidence side channels for one final prompt state. */
export function commitOpenClawRuntimeEvidence(input: CommitOpenClawRuntimeEvidenceInput): void {
  const {
    wctx,
    workspaceDir,
    sessionId,
    runId,
    logger,
    sharedPrompt,
    runtimePrincipleIds,
    runtimePrinciplesContent,
    skippedWarnings,
    adaptiveInvocationId,
    selection,
    intent,
    occurredAt,
  } = input;
  if (!sharedPrompt) return;

  try {
    wctx.eventLog.recordRuntimeActivationsInjected(buildRuntimeActivationsInjectedEvent({
      prompt: sharedPrompt,
      hostKind: 'openclaw',
      ...(adaptiveInvocationId ? { hookInvocationId: adaptiveInvocationId } : {}),
      sessionId: sessionId ?? 'unknown',
      workspaceDir: wctx.workspaceDir,
      ...(runId ? { runId } : {}),
      injectedCount: runtimePrincipleIds.size,
      skippedWarnings,
      injectedCharCount: runtimePrinciplesContent.length,
      selectionRoundSource: 'session_user_turn_ordinal',
      selectionOverrides: selection,
      includeEmptySkipReason: true,
      ...(intent !== undefined ? { intent } : {}),
    }));
  } catch (logErr) {
    logger?.warn?.(`[PD:Runtime] Failed to emit activation observability event: ${String(logErr)}`);
  }

  const alignedActivationIds = sharedPrompt.activationIds;
  try {
    if (sessionId) {
      setInjectedPrincipleIds(sessionId, [...runtimePrincipleIds], workspaceDir, alignedActivationIds);
    }
  } catch (sessionErr) {
    logger?.warn?.(`[PD:Runtime] Session receipt tracking failed: ${String(sessionErr)}`);
  }

  try {
    if (runtimePrincipleIds.size > 0) {
      const written = recordInjectionPresence(
        workspaceDir,
        [...runtimePrincipleIds],
        sessionId,
        alignedActivationIds,
        logger,
      );
      if (written === 0) {
        logger?.info?.('[PD:Runtime] Receipt ledger presence rows: all already recorded for this session');
      }
    }
  } catch (ledgerErr) {
    logger?.warn?.(`[PD:Runtime] Receipt ledger presence write failed: ${String(ledgerErr)}`);
  }

  try {
    const evidenceInjected = sharedPrompt.principleIds
      .map((principleId, index) => ({
        principleId,
        activationId: sharedPrompt.activationIds[index] ?? '',
        artifactId: sharedPrompt.artifactIds[index],
      }))
      .filter((entry) => entry.activationId.length > 0);
    if (evidenceInjected.length > 0) {
      recordPromptDeliveryEvidence({
        workspaceDir,
        sessionId,
        ...(runId ? { runId } : {}),
        injected: evidenceInjected,
        ...(occurredAt ? { occurredAt } : {}),
        logger,
      });
    }
  } catch (evidenceErr) {
    logger?.warn?.(`[PD:Runtime] Evidence delivery recording failed: ${String(evidenceErr)}`);
  }
}
