/**
 * Context hydration, previous-evaluation resolution, and prompt assembly
 * extracted from EvaluatorRunner (PRI-1359 P2-2).
 *
 * @runner-telemetry-scope evaluator
 * Strictly acyclic: depends only on evaluator-runner-types.ts and narrow store
 * / telemetry callbacks — never on EvaluatorRunner.
 */
import { PDRuntimeError } from '../error-categories.js';
import {
  hydratePITaskRecord,
  parseLastValidatorErrors,
  isFreshForNextAttempt,
  type RepairPayload,
} from './pitask-metadata.js';
import { resolveEvaluatorArtificerDependencyIdentity } from './repair-task-identity.js';
import { selectTaskRevisionArtifact } from './peer-runner-contracts.js';
import {
  EvaluatorPromptBuilder,
  deriveRequirementLedger,
  type PreviousEvaluationContext,
  type HostToolCatalogFacts,
} from './evaluator-prompt-builder.js';
import { resolveFormationContext, type FormationTaskView } from './formation-context.js';
import type { ArtificerHostSemanticContext } from './artificer-context.js';
import type { PeerRunnerDeps } from '../runner/peer-runner-types.js';
import type { OutputLanguage } from '../language-directive.js';
import { extractIntentContract } from './intent-contract.js';
import { validateRulePolicyArtifactContent } from './rule-policy/policy-artifact.js';
import {
  extractScribeArtifactId,
  parseArtificerArtifactRecord,
  readDreamerArtifactIdFromScribeArtifact,
  type EvaluatorContext,
} from './evaluator-runner-types.js';

export interface EvaluatorContextBuilderPorts {
  readonly stateManager: PeerRunnerDeps['stateManager'];
  readonly artifactStore: PeerRunnerDeps['artifactStore'];
  readonly currentLeasedAttempt: number | undefined;
  readonly hashContextRefs: (refs: string[]) => string;
  readonly emitEvent: (event: string, taskId: string, payload: Record<string, unknown>) => void;
}

export async function lookupFormationTask(
  stateManager: PeerRunnerDeps['stateManager'],
  taskId: string,
): Promise<FormationTaskView | null> {
  const task = await stateManager.getTask(taskId);
  if (!task) return null;
  return {
    taskKind: task.taskKind,
    status: task.status,
    dependencyTaskIds: hydratePITaskRecord(task)?.dependencyTaskIds ?? [],
  };
}

export async function resolvePreviousEvaluation(
  ports: Pick<EvaluatorContextBuilderPorts, 'artifactStore' | 'emitEvent'>,
  args: {
    readonly taskId: string;
    readonly repairPayload: RepairPayload;
    readonly repairArtifactContentJson: string;
  },
): Promise<PreviousEvaluationContext | undefined> {
  const { taskId, repairPayload, repairArtifactContentJson } = args;
  const priorTaskId = repairPayload.sourceEvaluatorTaskId;
  const priorArtifactJson = await ports.artifactStore
    .listBySourceTaskId(priorTaskId)
    .then((artifacts) => {
      let latest = null as { updatedAt: string; contentJson: string } | null;
      for (const a of artifacts) {
        if (a.artifactKind !== 'principle') continue;
        if (!latest || a.updatedAt > latest.updatedAt) latest = a;
      }
      return latest?.contentJson ?? null;
    })
    .catch(() => null);
  if (priorArtifactJson === null) {
    ports.emitEvent('previous_evaluation_context_degraded', taskId, {
      priorEvaluatorTaskId: priorTaskId,
      reason: 'prior_evaluation_artifact_unavailable',
      repairIteration: repairPayload.repairIteration,
    });
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(priorArtifactJson);
  } catch {
    ports.emitEvent('previous_evaluation_context_degraded', taskId, {
      priorEvaluatorTaskId: priorTaskId,
      reason: 'prior_evaluation_artifact_unparseable',
    });
    return undefined;
  }
  if (typeof parsed !== 'object' || parsed === null) return undefined;
  // runtime-contract-exempt: ERR-001 object-guarded unknown property extraction; typeof guard follows immediately
  const { evaluation } = parsed as { evaluation?: unknown };
  if (typeof evaluation !== 'object' || evaluation === null) {
    ports.emitEvent('previous_evaluation_context_degraded', taskId, {
      priorEvaluatorTaskId: priorTaskId,
      reason: 'prior_evaluation_shape_invalid',
    });
    return undefined;
  }
  const ev = evaluation as Record<string, unknown>;
  const decision = typeof ev.decision === 'string' ? ev.decision : 'needs_revision';
  const score = typeof ev.score === 'number' && Number.isFinite(ev.score) ? Math.min(1, Math.max(0, ev.score)) : 0;
  const toStringArray = (v: unknown, cap: number): string[] => {
    if (!Array.isArray(v)) return [];
    const out: string[] = [];
    for (const item of v.slice(0, cap)) {
      if (typeof item === 'string' && item.trim() !== '') out.push(item.slice(0, 500));
    }
    return out;
  };
  const concerns = toStringArray(ev.concerns, 10);
  const requiredChanges = toStringArray(ev.requiredChanges, 10);
  let prevLedger: { id: string; statement: string; status: string }[] | undefined;
  if (Array.isArray(ev.requirementLedger)) {
    prevLedger = [];
    for (const entry of ev.requirementLedger) {
      if (entry === null || typeof entry !== 'object') continue;
      const rec = entry as { id?: unknown; statement?: unknown; status?: unknown };
      if (typeof rec.id !== 'string' || typeof rec.statement !== 'string') continue;
      if (rec.status !== 'resolved' && rec.status !== 'still_open' && rec.status !== 'regressed') continue;
      prevLedger.push({ id: rec.id, statement: rec.statement, status: rec.status });
    }
  }
  const requirements = deriveRequirementLedger(prevLedger, requiredChanges);
  let repairSummary: string | undefined;
  try {
    const art = JSON.parse(repairArtifactContentJson) as unknown;
    if (typeof art === 'object' && art !== null) {
      // runtime-contract-exempt: ERR-001 object-guarded unknown property extraction; typeof guard follows immediately
      const { implementationSummary } = art as { implementationSummary?: unknown };
      if (typeof implementationSummary === 'string' && implementationSummary.trim() !== '') {
        repairSummary = implementationSummary.slice(0, 800);
      }
    }
  } catch {
    repairSummary = undefined;
  }
  return {
    decision,
    score,
    concerns,
    requirements,
    repairIteration: repairPayload.repairIteration,
    ...(repairSummary !== undefined ? { repairSummary } : {}),
  };
}

export async function buildEvaluatorContext(
  ports: EvaluatorContextBuilderPorts,
  taskId: string,
): Promise<EvaluatorContext> {
  const task = await ports.stateManager.getTask(taskId);
  if (!task) {
    throw new PDRuntimeError('input_invalid', `Task ${taskId} not found`);
  }

  const piTask = hydratePITaskRecord(task);
  const deps = piTask?.dependencyTaskIds ?? [];

  const priorValidatorErrors = parseLastValidatorErrors(task.diagnosticJson);
  const attemptIsFresh = priorValidatorErrors !== null
    && isFreshForNextAttempt(priorValidatorErrors, ports.currentLeasedAttempt);
  if (priorValidatorErrors !== null && !attemptIsFresh) {
    ports.emitEvent('prior_validator_errors_suppressed', taskId, {
      recordedAt: priorValidatorErrors.recordedAt,
      errorCount: priorValidatorErrors.errors.length,
      sourceAttemptCount: priorValidatorErrors.sourceAttemptCount,
      currentAttempt: ports.currentLeasedAttempt,
      reason: ports.currentLeasedAttempt === undefined
        ? 'no_lease_context'
        : 'stale_source_attempt',
    });
  }

  if (deps.length === 0) {
    ports.emitEvent('no_dependencies', taskId, {});
    throw new PDRuntimeError('input_invalid', 'Artificer dependency artifact ID not resolved');
  }

  const dependencyIdentity = await resolveEvaluatorArtificerDependencyIdentity({
    evaluatorTask: task,
    store: ports.stateManager,
  });
  if (dependencyIdentity.kind === 'invalid') {
    ports.emitEvent('repair_dependency_identity_refused', taskId, {
      reason: dependencyIdentity.reason,
      detail: dependencyIdentity.detail,
    });
    throw new PDRuntimeError('input_invalid', `artificer dependency identity invalid: ${dependencyIdentity.reason}`);
  }

  for (const depId of deps) {
    const depTask = await ports.stateManager.getTask(depId);
    if (!depTask) continue;
    if (depTask.taskKind !== 'artificer') continue;
    if (depTask.status !== 'succeeded') {
      ports.emitEvent('dependency_not_succeeded', taskId, {
        depTaskId: depId,
        depStatus: depTask.status,
      });
      continue;
    }

    const depPi = hydratePITaskRecord(depTask);
    const dependencyRepairPayload = depPi?.repairPayload;
    const artifacts = await ports.artifactStore.listBySourceTaskId(depId);
    if (artifacts.length > 0) {
      const firstArtifact = selectTaskRevisionArtifact(depTask, artifacts, depPi?.revisionCount ?? 0);
      if (!firstArtifact) continue;
      const artifactRef = firstArtifact.artifactId;
      ports.emitEvent('artificer_dep_selected', taskId, {
        depTaskId: depId,
        artifactId: firstArtifact.artifactId,
      });

      let scribeRef = extractScribeArtifactId(firstArtifact.contentJson);
      if (scribeRef === null) {
        const parsedArtificer = parseArtificerArtifactRecord(firstArtifact.contentJson);
        if (parsedArtificer !== null && validateRulePolicyArtifactContent(parsedArtificer).ok) {
          for (const lineageId of firstArtifact.lineageArtifactIds) {
            const lineageArtifact = await ports.artifactStore.getArtifactById(lineageId);
            if (lineageArtifact?.artifactKind === 'principle') {
              scribeRef = lineageId;
              break;
            }
          }
        }
      }
      let scribeContent: string | null = null;
      if (scribeRef) {
        const scribeArtifact = await ports.artifactStore.getArtifactById(scribeRef);
        if (scribeArtifact && scribeArtifact.artifactKind === 'principle') {
          scribeContent = scribeArtifact.contentJson;
        } else {
          ports.emitEvent('scribe_artifact_unresolvable', taskId, {
            scribeArtifactId: scribeRef,
            reason: scribeArtifact ? `wrong kind: ${scribeArtifact.artifactKind}` : 'not found',
            nextAction: 'code_review_degraded_without_principle_text',
          });
        }
      }

      const sourceDreamerArtifactId = readDreamerArtifactIdFromScribeArtifact(scribeContent);
      const formationContext = await resolveFormationContext({
        sourceDreamerArtifactId,
        artifactStore: ports.artifactStore,
        lookupTask: (id) => lookupFormationTask(ports.stateManager, id),
        emitEvent: (eventName, eventTaskId, payload) => ports.emitEvent(eventName, eventTaskId, payload),
        taskId,
      });

      const contextRefs: string[] = [
        ...(scribeContent && scribeRef ? [artifactRef, scribeRef] : [artifactRef]),
        ...(formationContext !== undefined
          ? [
              formationContext.provenance.sourceDreamerArtifactId,
              ...(formationContext.provenance.sourceDiagnosisArtifactId !== null
                ? [formationContext.provenance.sourceDiagnosisArtifactId]
                : []),
            ]
          : []),
      ];
      let previousEvaluation: PreviousEvaluationContext | undefined;
      if (dependencyRepairPayload) {
        previousEvaluation = await resolvePreviousEvaluation(ports, {
          taskId,
          repairPayload: dependencyRepairPayload,
          repairArtifactContentJson: firstArtifact.contentJson,
        });
      }
      return {
        contextHash: ports.hashContextRefs(contextRefs),
        artificerArtifact: firstArtifact.contentJson,
        sourceArtificerArtifactId: firstArtifact.artifactId,
        scribeArtifact: scribeContent,
        sourceScribeArtifactId: scribeRef,
        ...(dependencyRepairPayload !== undefined ? { dependencyRepairPayload } : {}),
        ...(previousEvaluation !== undefined ? { previousEvaluation } : {}),
        ...(formationContext !== undefined ? { formationContext } : {}),
        ...(priorValidatorErrors !== null && attemptIsFresh ? { priorValidatorErrors } : {}),
      };
    }
  }

  ports.emitEvent('no_artificer_artifact', taskId, {});
  throw new PDRuntimeError('input_invalid', 'Artificer dependency artifact not found');
}

export function buildEvaluatorPrompt(args: {
  readonly taskId: string;
  readonly context: EvaluatorContext;
  readonly hostToolCatalog: HostToolCatalogFacts | null;
  readonly hostSemanticContext: ArtificerHostSemanticContext | null;
  readonly outputLanguage: OutputLanguage | undefined;
}): { readonly message: string; readonly systemPrompt: string } {
  const { taskId, context, hostToolCatalog, hostSemanticContext, outputLanguage } = args;
  let parsedArtificerArtifact: unknown = null;
  if (context.artificerArtifact) {
    try { parsedArtificerArtifact = JSON.parse(context.artificerArtifact); } catch { parsedArtificerArtifact = context.artificerArtifact; }
  }
  let parsedScribeArtifact: unknown = undefined;
  if (context.scribeArtifact) {
    try { parsedScribeArtifact = JSON.parse(context.scribeArtifact); } catch { parsedScribeArtifact = context.scribeArtifact; }
  }
  const builder = new EvaluatorPromptBuilder();
  const { message, systemPrompt } = builder.buildPrompt({
    taskId,
    contextHash: context.contextHash,
    artificerArtifact: parsedArtificerArtifact,
    scribeArtifact: parsedScribeArtifact,
    sourceArtificerArtifactId: context.sourceArtificerArtifactId ?? '',
    previousEvaluation: context.previousEvaluation,
    hostToolCatalog: hostToolCatalog ?? undefined,
    hostToolKinds: hostSemanticContext && hostSemanticContext.tools.length > 0
      ? hostSemanticContext.tools.map((tool) => ({ rawToolName: tool.rawToolName, canonicalKind: tool.canonicalKind }))
      : undefined,
    outputLanguage,
    intentContract: extractIntentContract(parsedScribeArtifact) ?? undefined,
    formationContext: context.formationContext,
    priorValidatorErrors: context.priorValidatorErrors,
  });
  return { message, systemPrompt };
}
