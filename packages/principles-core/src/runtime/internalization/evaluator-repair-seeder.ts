import { PDRuntimeError } from '../error-categories.js';
import type { VerdictAuthority } from '../store/lifecycle/verdict-authority.js';
/**
 * Artificer repair loop seeding & prior-iteration resolution extracted from
 * EvaluatorRunner (PRI-1359 P2-2).
 *
 * @runner-telemetry-scope evaluator
 * Strictly acyclic: depends only on evaluator-runner-types.ts and narrow store
 * / seeder / telemetry callbacks — never on EvaluatorRunner.
 */
import type { TaskRecord } from '../task-status.js';
import type { EvaluatorOutputV1 } from './evaluator-output.js';
import { isEvaluatorOutputV2 } from './evaluator-output.js';
import {
  hydratePITaskRecord,
  artificerRepairTaskId,
  type RepairPayload,
  type RunnerCompletionIntent,
} from './pitask-metadata.js';
import { resolveEvaluatorArtificerDependencyIdentity, verifyRepairTaskIdentity } from './repair-task-identity.js';
import type { InternalizationChannel, PITaskRecord } from './peer-runner-contracts.js';
import type { PeerRunnerDeps } from '../runner/peer-runner-types.js';
import { attributionFromLayer } from './failure-attribution.js';
import type { SeedArtificerRepairParams } from './evaluator-runner-types.js';

export interface RepairSeederPorts {
  readonly stateManager: PeerRunnerDeps['stateManager'];
  readonly repairTaskSeeder: ((params: SeedArtificerRepairParams) => Promise<string>) | null;
  readonly readPendingOrAppliedCompletionIntent: (taskId: string) => Promise<RunnerCompletionIntent | null>;
  readonly emitEvent: (event: string, taskId: string, payload: Record<string, unknown>) => void;
}

export async function resolveEvaluatorArtificerDependency(
  stateManager: PeerRunnerDeps['stateManager'],
  taskId: string,
): Promise<
  | { readonly kind: 'none' }
  | { readonly kind: 'resolved'; readonly task: TaskRecord; readonly piTask: PITaskRecord }
  | { readonly kind: 'invalid'; readonly reason: string }
> {
  const task = await stateManager.getTask(taskId);
  if (!task) return { kind: 'none' };
  const resolution = await resolveEvaluatorArtificerDependencyIdentity({
    evaluatorTask: task,
    store: stateManager,
  });
  if (resolution.kind === 'invalid') {
    return { kind: 'invalid', reason: resolution.reason };
  }
  if (resolution.kind === 'none') return { kind: 'none' };
  return { kind: 'resolved', task: resolution.task, piTask: resolution.piTask };
}

export async function resolvePriorRepairIteration(
  stateManager: PeerRunnerDeps['stateManager'],
  taskId: string,
  piArtificerTask?: PITaskRecord,
): Promise<
  | { readonly kind: 'ok'; readonly iteration: number }
  | { readonly kind: 'invalid'; readonly reason: string }
> {
  const repairPayload = piArtificerTask?.repairPayload;
  const depPrior = repairPayload && typeof repairPayload.repairIteration === 'number'
    ? repairPayload.repairIteration
    : 0;
  let durableMax = 0;
  for (let iteration = 1; iteration <= 5; iteration++) {
    const existing = await stateManager.getTask(artificerRepairTaskId(taskId, iteration));
    if (!existing) continue;
    const identity = await verifyRepairTaskIdentity(existing, taskId, iteration, stateManager);
    if (!identity.ok) {
      return { kind: 'invalid', reason: identity.reason };
    }
    durableMax = iteration;
  }
  return { kind: 'ok', iteration: Math.max(depPrior, durableMax) };
}

export async function invokeRepairTaskSeeder(
  ports: Pick<RepairSeederPorts, 'repairTaskSeeder' | 'emitEvent'>,
  args: {
    readonly evaluatorTaskId: string;
    readonly evaluatorRunId: string;
    readonly params: SeedArtificerRepairParams;
  },
): Promise<string | null> {
  const { evaluatorTaskId, evaluatorRunId, params } = args;
  if (!ports.repairTaskSeeder) {
    ports.emitEvent('repair_loop_seeder_missing', evaluatorTaskId, {
      runId: evaluatorRunId,
      reason: 'seed_artificer_repair_task_not_injected',
    });
    return null;
  }
  try {
    return await ports.repairTaskSeeder(params);
  } catch (seedErr) {
    // A verified source replacement is ordinary automatic retry/re-evaluation,
    // not a technical seed failure that needs an Owner to press Recover.
    if (seedErr instanceof PDRuntimeError && (seedErr.category === 'lease_conflict'
      || (seedErr.category === 'execution_failed' && seedErr.details?.reasonCode === 'verdict_source_stale'))) throw seedErr;
    ports.emitEvent('repair_task_seed_failed', evaluatorTaskId, {
      runId: evaluatorRunId,
      errorMessage: seedErr instanceof Error ? seedErr.message : String(seedErr),
    });
    return null;
  }
}

export async function maybeSeedArtificerRepair(
  ports: RepairSeederPorts,
  evaluatorTaskId: string,
  ctx: {
    verdictAuthority?: VerdictAuthority;
    runId: string;
    output: EvaluatorOutputV1;
    sourceArtificerArtifactId: string | null;
    diagnosticReplayEvidence?: { ran: true; passed: boolean; failedCaseCount: number } | undefined;
  },
): Promise<
  | { kind: 'repair_seeded'; taskId: string }
  | { kind: 'max_iterations_reached'; detail: 'budget_exhausted' | 'seed_failed' | 'test_out_of_scope' }
> {
  const { runId: evaluatorRunId, output } = ctx;
  const artificerDependency = await resolveEvaluatorArtificerDependency(ports.stateManager, evaluatorTaskId);
  if (artificerDependency.kind === 'invalid') {
    ports.emitEvent('repair_loop_seeding_refused', evaluatorTaskId, {
      runId: evaluatorRunId,
      reason: artificerDependency.reason,
      nextAction: 'inspect_evaluator_artificer_dependency_metadata',
    });
    return { kind: 'max_iterations_reached', detail: 'seed_failed' };
  }
  const inheritedArtificerPi = artificerDependency.kind === 'resolved' ? artificerDependency.piTask : undefined;
  const priorRepairResolution = await resolvePriorRepairIteration(ports.stateManager, evaluatorTaskId, inheritedArtificerPi);
  if (priorRepairResolution.kind === 'invalid') {
    ports.emitEvent('repair_loop_seeding_refused', evaluatorTaskId, {
      runId: evaluatorRunId,
      reason: priorRepairResolution.reason,
      nextAction: 'inspect_deterministic_repair_task_identity',
    });
    return { kind: 'max_iterations_reached', detail: 'seed_failed' };
  }
  const priorRepairIteration = priorRepairResolution.iteration;
  const inheritedDeps = inheritedArtificerPi ? [...inheritedArtificerPi.dependencyTaskIds] : [];
  const inheritedChannel: InternalizationChannel = inheritedArtificerPi?.channel ?? 'prompt';
  const inheritedPipelineMode = inheritedArtificerPi?.pipelineMode;
  const inheritedTimeoutMs = inheritedArtificerPi?.timeoutMs ?? 300_000;
  const inheritedInputArtifactRefs = inheritedArtificerPi ? [...inheritedArtificerPi.inputArtifactRefs] : [];
  const ownerEvidenceSelection = inheritedArtificerPi?.ownerEvidenceSelection;

  const completionIntent = await ports.readPendingOrAppliedCompletionIntent(evaluatorTaskId);
  {
    const intent = completionIntent;
    if ((intent?.selectedEffect ?? intent?.effect) === 'needs_human_review'
      && intent?.effectReasonCode === 'evaluator_test_out_of_scope') {
      ports.emitEvent('repair_loop_test_out_of_scope', evaluatorTaskId, {
        runId: evaluatorRunId,
        attribution: attributionFromLayer('test'),
        source: 'persisted_completion_intent',
        nextAction: 'owner_decision_required_channel_upgrade_or_principle_revision',
      });
      return { kind: 'max_iterations_reached', detail: 'test_out_of_scope' };
    }
  }

  for (let iteration = 1; iteration <= priorRepairIteration; iteration++) {
    const existing = await ports.stateManager.getTask(artificerRepairTaskId(evaluatorTaskId, iteration));
    if (!existing) continue;
    const piExisting = hydratePITaskRecord(existing);
    if (!piExisting) continue;
    const existingPayload = piExisting.repairPayload;
    if (existingPayload && existingPayload.sourceEvaluatorRunId === evaluatorRunId) {
      const payloadIdentityMatches = existingPayload.sourceEvaluatorTaskId === evaluatorTaskId
        && existingPayload.repairIteration === iteration
        && artificerRepairTaskId(existingPayload.sourceEvaluatorTaskId, existingPayload.repairIteration) === existing.taskId;
      if (!payloadIdentityMatches) {
        ports.emitEvent('repair_loop_seeding_refused', evaluatorTaskId, {
          runId: evaluatorRunId,
          reason: 'repair_payload_identity_mismatch',
          nextAction: 'inspect_deterministic_repair_task_payload',
        });
        return { kind: 'max_iterations_reached', detail: 'seed_failed' };
      }
      const repairTaskId = await invokeRepairTaskSeeder(ports, { evaluatorTaskId, evaluatorRunId, params: {
        verdictAuthority: ctx.verdictAuthority, repairPayload: existingPayload,
        inheritedDependencyTaskIds: inheritedDeps,
        inheritedChannel,
        inheritedPipelineMode,
        inheritedTimeoutMs,
        inheritedInputArtifactRefs,
        ownerEvidenceSelection,
      }});
      if (repairTaskId === null) {
        return { kind: 'max_iterations_reached', detail: 'seed_failed' };
      }
      ports.emitEvent('repair_loop_idempotent_reuse', evaluatorTaskId, {
        runId: evaluatorRunId,
        repairTaskId,
        repairIteration: iteration,
      });
      return { kind: 'repair_seeded', taskId: repairTaskId };
    }
  }

  if (priorRepairIteration >= 2) {
    ports.emitEvent('repair_loop_max_iterations', evaluatorTaskId, {
      reason: 'max_repair_iterations_exceeded',
      nextAction: 'owner_manual_review_required',
      priorRepairIteration,
    });
    return { kind: 'max_iterations_reached', detail: 'budget_exhausted' };
  }

  const sourceArtificerArtifactId = ctx.sourceArtificerArtifactId ?? output.sourceArtificerArtifactId;
  if (!sourceArtificerArtifactId) {
    ports.emitEvent('repair_loop_lineage_missing', evaluatorTaskId, {
      runId: evaluatorRunId,
      reason: 'source_artificer_artifact_id_unresolved',
    });
    return { kind: 'max_iterations_reached', detail: 'seed_failed' };
  }

  const systemReplayChanges = ctx.diagnosticReplayEvidence?.passed === false
    && output.evaluation.requiredChanges.length === 0 && isEvaluatorOutputV2(output)
    ? [`[system deterministic replay] Repair the RuleCode against the executed failure evidence without inventing Owner facts: ${(output.adversarialResult?.failedCases ?? []).slice(0, 8).map((failure) =>
      `${failure.caseId}: expected=${failure.expectedDecision}, actual=${failure.actualDecision ?? 'no decision'}, error=${failure.errorType ?? 'unknown'}; ${(failure.message ?? failure.rationale).slice(0, 160)}`).join(' | ') || 'deterministic replay failed; inspect the referenced evaluator artifact for the execution failure and restore the supported contract.'}`]
    : [];
  const repairPayload: RepairPayload = {
    requiredChanges: completionIntent?.transitionOverrideReason === 'owner_golden_trace_provenance_missing'
      ? [
          ...output.evaluation.requiredChanges,
          'Regenerate this RuleCode from the current validated Owner BehaviorExamplePack so the persisted artifact carries the system-owned ownerGoldenTraceCases; preserve the approved principle semantics.',
        ]
      : [...output.evaluation.requiredChanges, ...systemReplayChanges],
    concerns: [...output.evaluation.concerns],
    previousScore: output.evaluation.score,
    repairIteration: priorRepairIteration + 1,
    sourceArtificerArtifactId,
    sourceEvaluatorTaskId: evaluatorTaskId,
    sourceEvaluatorRunId: evaluatorRunId,
    ...(ctx.diagnosticReplayEvidence ? { diagnosticReplay: ctx.diagnosticReplayEvidence } : {}),
  };

  const repairTaskId = await invokeRepairTaskSeeder(ports, { evaluatorTaskId, evaluatorRunId, params: {
    verdictAuthority: ctx.verdictAuthority, repairPayload,
    inheritedDependencyTaskIds: inheritedDeps,
    inheritedChannel,
    inheritedPipelineMode,
    inheritedTimeoutMs,
    inheritedInputArtifactRefs,
    ownerEvidenceSelection,
  }});
  if (repairTaskId === null) {
    return { kind: 'max_iterations_reached', detail: 'seed_failed' };
  }
  ports.emitEvent('repair_task_seeded', evaluatorTaskId, {
    repairTaskId,
    repairIteration: repairPayload.repairIteration,
    sourceArtificerArtifactId,
  });
  return { kind: 'repair_seeded', taskId: repairTaskId };
}
