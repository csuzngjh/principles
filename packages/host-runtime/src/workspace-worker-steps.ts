/**
 * Shared workspace worker cycle step helpers for Codex, WorkBuddy, and OpenClaw.
 *
 * Converges the three identical bounded worker tail steps while keeping each
 * host's cycle order, failure-handling policy, and host-specific declarations
 * in its own adapter:
 * - `runWorkerStage2CorrectionStep` (Codex + WorkBuddy)
 * - `runWorkerIdleTurnAuditStep` (Codex + WorkBuddy + OpenClaw)
 * - `runWorkerCorrectionObserverTail` (Codex + WorkBuddy)
 */
import path from 'node:path';
import { createSignalClassifierForWorkspace, type SignalLlmClassifier } from './signal-classifier.js';
import { runStage2CorrectionCycle, type Stage2CorrectionCycleReport } from './signal-stage2-cycle.js';
import { createIdleTurnAuditorForWorkspace } from './idle-turn-auditor.js';
import { runIdleTurnAuditCycle, type IdleTurnAuditor, type RunIdleTurnAuditCycleReport } from './idle-turn-audit.js';
import { runCorrectionObserverOptimizationCycle } from './correction-observer-cycle.js';
import { openGovernanceCorrectionTrajectory } from './correction-trajectory-reader.js';
import { updateSignalHealth } from './signal-health.js';
import type { CorrectionObserverLogger } from './keyword-optimization-service.js';
import type { SourceMaterialAuthorizationPort } from './source-material-authorization.js';

const DEFAULT_CORRECTION_OBSERVER_MIN_INTERVAL_MS = 15 * 60_000;

export interface RunWorkerStage2CorrectionStepInput {
  readonly discoveryHost?: 'codex' | 'workbuddy';
  readonly workspaceDir: string;
  readonly stage2Classifier?: SignalLlmClassifier | null;
  /**
   * When true, passes `contextDeferral: {}` so transiently missing transcript
   * context waits for catch-up instead of failing immediately.
   */
  readonly enableContextDeferral: boolean;
  readonly aggregateBudgetMs?: number;
  readonly now?: Date;
  readonly onEvent?: (event: string, detail: string) => void;
}

export async function runWorkerStage2CorrectionStep(
  input: RunWorkerStage2CorrectionStepInput,
): Promise<Stage2CorrectionCycleReport> {
  const stage2Resolution = input.stage2Classifier === undefined
    ? createSignalClassifierForWorkspace(input.workspaceDir)
    : null;
  const stage2Classifier = input.stage2Classifier !== undefined
    ? input.stage2Classifier
    : (stage2Resolution?.ok === true ? stage2Resolution.classifier : null);
  const stage2ClassifierState = input.stage2Classifier === null
    ? 'disabled'
    : stage2Classifier === null
      ? (stage2Resolution !== null && !stage2Resolution.ok && stage2Resolution.readiness === 'disabled' ? 'disabled' : 'unavailable')
      : 'used';
  return runStage2CorrectionCycle({
    ...(input.discoveryHost !== undefined ? { discoveryHost: input.discoveryHost } : {}),
    workspaceDir: input.workspaceDir,
    classifier: stage2Classifier,
    classifierState: stage2ClassifierState,
    ...(input.enableContextDeferral ? { contextDeferral: {} } : {}),
    ...(input.aggregateBudgetMs !== undefined ? { aggregateBudgetMs: input.aggregateBudgetMs } : {}),
    ...(input.now !== undefined ? { now: input.now } : {}),
    ...(input.onEvent !== undefined ? { onEvent: input.onEvent } : {}),
  });
}

export interface RunWorkerIdleTurnAuditStepInput {
  readonly workspaceDir: string;
  readonly idleTurnAuditor?: IdleTurnAuditor | null;
  readonly emitEvent: (event: string, detail: string) => void;
}

export async function runWorkerIdleTurnAuditStep(
  input: RunWorkerIdleTurnAuditStepInput,
): Promise<RunIdleTurnAuditCycleReport> {
  const idleResolution = input.idleTurnAuditor === undefined
    ? createIdleTurnAuditorForWorkspace(input.workspaceDir, {
        log: input.emitEvent,
      })
    : null;
  const idleAuditor = input.idleTurnAuditor !== undefined
    ? input.idleTurnAuditor
    : (idleResolution?.ok === true ? idleResolution.auditor : null);
  if (idleResolution !== null && !idleResolution.ok) {
    input.emitEvent('IDLE_AUDIT_AUDITOR_UNAVAILABLE', JSON.stringify({ readiness: idleResolution.readiness }));
  }
  return runIdleTurnAuditCycle({
    workspaceDir: input.workspaceDir,
    auditor: idleAuditor,
    ...(idleResolution?.ok === false ? { auditorReadiness: idleResolution.readiness } : {}),
  });
}

export interface RunWorkerCorrectionObserverTailInput {
  readonly workspaceDir: string;
  readonly hostKind: 'codex' | 'workbuddy';
  readonly logger?: CorrectionObserverLogger;
  readonly sourceMaterialAuthorization?: SourceMaterialAuthorizationPort;
  readonly minIntervalMs?: number;
  readonly timeoutMs?: number;
  readonly remainingParentBudgetMs?: number;
  readonly now?: Date;
}

export async function runWorkerCorrectionObserverTail(
  input: RunWorkerCorrectionObserverTailInput,
): Promise<void> {
  const stateDir = path.join(input.workspaceDir, '.state');
  const fixedNow = input.now;
  try {
    await runCorrectionObserverOptimizationCycle({
      workspaceDir: input.workspaceDir,
      stateDir,
      hostKind: input.hostKind,
      logger: input.logger,
      openTrajectory: () => openGovernanceCorrectionTrajectory({
        workspaceDir: input.workspaceDir,
        hostKind: input.hostKind,
        sourceMaterialAuthorization: input.sourceMaterialAuthorization,
      }),
      minIntervalMs: input.minIntervalMs ?? DEFAULT_CORRECTION_OBSERVER_MIN_INTERVAL_MS,
      ...(input.timeoutMs === undefined ? {} : {timeoutMs: input.timeoutMs}),
      ...(input.remainingParentBudgetMs === undefined ? {} : {remainingParentBudgetMs: input.remainingParentBudgetMs}),
      ...(fixedNow === undefined ? {} : { now: () => fixedNow }),
    });
  } catch {
    // Shared cycle owns ordinary failures; also isolate an unexpected
    // exception (including a failed optional diagnostic logger).
    updateSignalHealth(stateDir, (health) => { health.observerConsecutiveFailures += 1; });
  }
}
