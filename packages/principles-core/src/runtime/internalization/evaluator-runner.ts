/**
 * EvaluatorRunner — Peer runner for principle evaluation (PRI-67).
 *
 * Migrated to extend BasePeerRunner (PRI-302). The shared lease → buildContext →
 * invoke → poll → fetch → validate → succeed/fail pipeline is now in the base
 * class. This file only contains Evaluator-specific logic.
 *
 * Key business semantics:
 *   - Evaluator approved → must validate the principle-bearing Scribe artifact,
 *     NOT the Artificer plan artifact. This is the critical lineage contract.
 *   - resolvePrincipleBearerArtifact uses sourceTrace.scribeArtifactId first,
 *     then falls back to lineage search. Ambiguous candidates → fail loud.
 *   - updateValidationStatus returning false → structured telemetry, no silent skip.
 *
 * ERR considerations:
 *   - ERR-001 / ERR-005: output is `unknown` until validateOutput passes.
 *   - ERR-004 / ERR-008: sourceTrace / scribeArtifactId / sourceArtificerArtifactId
 *     must be internally consistent.
 *   - ERR-018 / ERR-019: validationStatus update target must be the correct
 *     principle-bearing artifact, never stale or wrong.
 *   - ERR-025: tests must exercise real evaluator runner path.
 *   - ERR-048: activation write/read path must not break.
 *
 * @see docs/adr/0003-peer-agent-state-machine-orchestration.md
 * @see BasePeerRunner in runner/base-peer-runner.ts
 */
import type { RunHandle } from '../runtime-protocol.js';
import { RUNTIME_CONTRACT_SCHEMA_VERSION } from '../schema-version.js';
import { selectTaskRevisionArtifact } from './peer-runner-contracts.js';
import { verifyArtifactCandidateIdentity } from './candidate-identity.js';
import { attributionFromLayer } from './failure-attribution.js';
import type {
  EvaluatorOutputV1,
  EvaluatorOutputV2,
  EvaluatorValidator,
} from './evaluator-output.js';
import { isEvaluatorOutputV2 } from './evaluator-output.js';
import type { TaskRecord } from '../task-status.js';
import { PDRuntimeError, type PDErrorCategory } from '../error-categories.js';
import {
  hydratePITaskRecord,
  createPITaskDiagnosticJson,
  mergePITaskMetadata,
  type RepairPayload,
  type PITaskMetadata,
  type RunnerDecision,
  type RunnerCompletionIntent,
  type HumanReviewContext,
} from './pitask-metadata.js';
import { resolveEvaluatorArtificerDependencyIdentity } from './repair-task-identity.js';
import {
  HUMAN_REVIEW_REASON,
  planOwnerVerdictOverrideResume,
  markOwnerResolutionApplied,
  computeArtifactContentHash,
  type OwnerOverrideResumePlan,
} from './owner-review.js';
import { resolveEffectivePromptCap } from '../adapter/context-budget.js';
import type { HostToolCatalogFacts } from './evaluator-prompt-builder.js';
import type { ArtificerHostSemanticContext } from './artificer-context.js';
import {
  normalizePeerValidationResult,
  reconcileLineageEcho,
  type PITaskRecord,
} from './peer-runner-contracts.js';
import { BasePeerRunner } from '../runner/base-peer-runner.js';
import type {
  PeerRunnerResult,
  PeerRunnerValidationResult,
} from '../runner/peer-runner-types.js';
import { recoverSucceededPeerRunnerResult, type SucceededRunnerRecovery } from '../runner/succeeded-result-recovery.js';
import type { OutputLanguage } from '../language-directive.js';
import { validateRulePolicyArtifactContent } from './rule-policy/policy-artifact.js';
import {
  withoutAdversarialResult,
  hasPrinciplePainMismatchFinding,
  parseArtificerArtifactRecord,
  parseArtificerArtifact,
  PROMPT_NEAR_LIMIT_RATIO,
  type EvaluatorContext,
  type RuleAssemblyInput,
  type EvaluatorRunnerOptions,
  type EvaluatorRunnerDeps,
  type SeedArtificerRepairParams,
} from './evaluator-runner-types.js';
import {
  assembleEvaluatorRuleArtifact,
  resolvePrincipleBearerArtifact as resolvePrincipleBearerArtifactHelper,
} from './evaluator-rule-artifact-assembly.js';
import {
  resolveEvaluatorArtificerDependency as resolveEvaluatorArtificerDependencyHelper,
  resolvePriorRepairIteration as resolvePriorRepairIterationHelper,
  maybeSeedArtificerRepair as maybeSeedArtificerRepairHelper,
} from './evaluator-repair-seeder.js';
import {
  buildEvaluatorContext,
  buildEvaluatorPrompt as buildEvaluatorPromptHelper,
  resolvePreviousEvaluation as resolvePreviousEvaluationHelper,
} from './evaluator-context-builder.js';

// Verbatim re-exports preserve @principles/core public export surface (PRI-1359 P2-2).
export type {
  EvaluatorRunnerResultStatus,
  EvaluatorRunnerResult,
  EvaluatorRunnerOptions,
  ResolvedEvaluatorRunnerOptions,
  SeedArtificerRepairParams,
  EvaluatorRunnerDeps,
  IdentityStampFailureReason,
} from './evaluator-runner-types.js';
export {
  DEFAULT_EVALUATOR_RUNNER_OPTIONS,
  resolveEvaluatorRunnerOptions,
} from './evaluator-runner-types.js';

export class EvaluatorRunner extends BasePeerRunner<EvaluatorContext, EvaluatorOutputV1> {
  private readonly validator: EvaluatorValidator;
  /**
   * Optional RuleHost sandbox gate deps (PRI-426). When present and the output
   * is V2, succeedTask runs a single adversarial sandbox replay. Absent = no
   * replay (backward compatible).
   */
  /**
   * PRI-509: feature flag resolver for the evaluator→artificer repair loop.
   * Null when the deps did not inject the resolver (= disabled, legacy path).
   */
  private readonly repairLoopEnabledResolver: (() => boolean) | null;
  /**
   * PRI-509: seeder function for artificer repair tasks.
   * Null when the deps did not inject the seeder (= repair seeding unavailable).
   */
  private readonly repairTaskSeeder: ((params: SeedArtificerRepairParams) => Promise<string>) | null;
  /** PRI-630: runtime-authoritative tool facts; null = catalog unavailable (degraded rule in prompt) */
  private readonly hostToolCatalog: HostToolCatalogFacts | null;
  /** PRI-741: host semantic projection for the host-name parity replay case; null = skipped. */
  private readonly hostSemanticContext: ArtificerHostSemanticContext | null;
  /**
   * PRI-714: owner's preferred language for review fields, forwarded into
   * the evaluator prompt (language directive on summary/concerns/…).
   * Undefined = no directive (backward compatible).
   */
  private readonly outputLanguage: OutputLanguage | undefined;
  /** PRI-911A: ledger membership authority for the rule-assembly identity stamp; null = shape gate only. */
  private readonly ledgerIdentity:
    | NonNullable<EvaluatorRunnerDeps['ledgerIdentity']>
    | null;

  constructor(deps: EvaluatorRunnerDeps, options: EvaluatorRunnerOptions) {
    super(deps, options, {
      runnerName: 'evaluator',
      expectedTaskKind: 'evaluator',
      defaultAgentId: 'evaluator',
      resultRefPrefix: 'evaluator',
      // PR B: forward effectiveConfig so the flag helpers (progressive
      // evaluator / manifest budget) can actually read the config (ADR-0019).
      effectiveConfig: options.effectiveConfig,
    });
    this.validator = deps.validator;
    this.repairLoopEnabledResolver = deps.isRepairLoopEnabled ?? null;
    this.repairTaskSeeder = deps.seedArtificerRepairTask ?? null;
    this.hostToolCatalog = options.hostToolCatalog ?? null;
    this.hostSemanticContext = options.hostSemanticContext ?? null;
    this.outputLanguage = options.outputLanguage;
    this.ledgerIdentity = deps.ledgerIdentity ?? null;
  }

  /**
   * Returns true iff the evaluator→artificer repair loop feature flag is on.
   */
  private isRepairLoopEnabled(): boolean {
    return this.repairLoopEnabledResolver !== null && this.repairLoopEnabledResolver() === true;
  }

  // ── Abstract implementations ────────────────────────────────────────────────

  // eslint-disable-next-line @typescript-eslint/class-methods-use-this
  get permanentErrorCategories(): ReadonlySet<PDErrorCategory> {
    return new Set(['storage_unavailable', 'workspace_invalid', 'capability_missing', 'cancelled', 'input_invalid']);
  }

  async buildContext(taskId: string): Promise<EvaluatorContext> {
    return buildEvaluatorContext(
      {
        stateManager: this.stateManager,
        artifactStore: this.artifactStore,
        currentLeasedAttempt: this.currentLeasedAttempt,
        hashContextRefs: (refs) => EvaluatorRunner.hashContextRefs(refs),
        emitEvent: (event, id, payload) => this.emitEvent(event, id, payload),
      },
      taskId,
    );
  }

  async invokeRuntime(taskId: string, context: EvaluatorContext): Promise<RunHandle> {
    if (this.ledgerIdentity?.resolveForCandidate) {
      const source = context.sourceScribeArtifactId ? await this.artifactStore.getArtifactById(context.sourceScribeArtifactId) : null;
      if (!source) throw new PDRuntimeError('input_invalid', 'candidate_identity_unavailable:scribe_missing');
      await verifyArtifactCandidateIdentity(source, {
        ledger: { resolveForCandidate: this.ledgerIdentity.resolveForCandidate },
        getArtifactById: id => this.artifactStore.getArtifactById(id),
        getTaskDiagnosticJson: async id => (await this.stateManager.getTask(id))?.diagnosticJson ?? null,
      });
    }
    // Single-stage evaluation is the only path — the two-stage
    // progressive_evaluator branch was retired with PRI-819 R-06.
    let built: { readonly message: string; readonly systemPrompt: string };
    try {
      built = await this.buildEvaluatorPrompt(taskId, context);
    } catch (error) {
      this.emitPromptTooLargeEvent(taskId, error);
      // Same error object: base-peer-runner keeps classifying it (input_invalid,
      // permanent, one attempt, output_failure_details).
      throw error;
    }
    const { message, systemPrompt } = built;
    this.emitPromptSizeEvent(taskId, message, systemPrompt);
    return this.runtimeAdapter.startRun({
      agentSpec: { agentId: this.resolvedOptions.agentId, schemaVersion: RUNTIME_CONTRACT_SCHEMA_VERSION },
      taskRef: { taskId },
      inputPayload: message,
      contextItems: [],
      outputSchemaRef: 'evaluator-output',
      timeoutMs: this.resolvedOptions.timeoutMs,
      systemPrompt,
    });
  }

  /**
   * Requirement 5.1/5.2/5.4: report how close the assembled prompt is to the
   * Effective_Cap BEFORE the adapter call. The adapter's Capacity_Preflight
   * stays the model-capacity authority; this only observes.
   *
   * `getModelInfo` is optional and swallows its own resolution errors (it never
   * throws), so an unknown window arrives as "no window" and is recorded as
   * `capSource: 'runaway_ceiling'` (rc-9: the fallback is visible in the event).
   *
   * `ratio` is `promptChars / effectiveCapChars`; it is `null` when the cap is 0
   * (exhausted budget) because the quotient is undefined and `Infinity` is not
   * JSON-serializable. A zero cap always reports `nearLimit: true`.
   */
  private emitPromptSizeEvent(taskId: string, message: string, systemPrompt: string): void {
    const cap = resolveEffectivePromptCap(this.runtimeAdapter.getModelInfo?.() ?? null, systemPrompt);
    const promptChars = message.length;
    const ratio = cap.capChars > 0 ? promptChars / cap.capChars : null;
    this.emitEvent('prompt_size', taskId, {
      promptChars,
      effectiveCapChars: cap.capChars,
      capSource: cap.capSource,
      contextWindowTokens: cap.contextWindowTokens,
      ratio,
      nearLimit: ratio === null || ratio >= PROMPT_NEAR_LIMIT_RATIO,
    });
  }

  /**
   * Requirement 5.3: a prompt above the runaway ceiling never reaches
   * `message`; the serializer's structured error carries the sizes. Emits the
   * event for that error only; any other error is left to the caller untouched.
   */
  private emitPromptTooLargeEvent(taskId: string, error: unknown): void {
    if (!(error instanceof PDRuntimeError) || error.details?.finalFailureReason !== 'prompt_too_large') return;
    const { actualChars, limitChars, capSource } = error.details;
    this.emitEvent('prompt_size', taskId, {
      actualChars: typeof actualChars === 'number' ? actualChars : null,
      limitChars: typeof limitChars === 'number' ? limitChars : null,
      capSource: capSource === 'runaway_ceiling' || capSource === 'model_window' ? capSource : null,
      nearLimit: true,
    });
  }

  /**
   * Build the evaluator prompt from the full predecessor artifacts.
   */
  private async buildEvaluatorPrompt(
    taskId: string,
    context: EvaluatorContext,
  ): Promise<{ readonly message: string; readonly systemPrompt: string }> {
    return buildEvaluatorPromptHelper({
      taskId,
      context,
      hostToolCatalog: this.hostToolCatalog,
      hostSemanticContext: this.hostSemanticContext,
      outputLanguage: this.outputLanguage,
    });
  }

  async validateOutput(output: unknown, taskId: string, context: EvaluatorContext): Promise<PeerRunnerValidationResult> {
    // PRI-630 P1 评审修复: 修复轮把上轮 requirement ids 传入做完整覆盖校验
    // (缺 priorRequirementStatuses 或漏 id → output_invalid),不再仅靠 prompt。
    const convergence = context.previousEvaluation
      ? { expectedRequirements: context.previousEvaluation.requirements.map((r) => ({ id: r.id, statement: r.statement })) }
      : undefined;
    const result = await this.validator.validate(output, taskId, context.sourceArtificerArtifactId ?? undefined, convergence);

    return normalizePeerValidationResult(result);
  }

  /**
   * Resolve the current input artifact an evaluator would read if it were
   * built now. Recovery and completion-intent resume must use the same input
   * authority as fresh execution; internally consistent stale output is not
   * evidence for the current artifact epoch.
   */
  private async resolveCurrentArtificerInput(task: TaskRecord): Promise<{
    readonly artifactId: string;
    readonly contentJson: string;
    readonly repairPayload?: RepairPayload;
  }> {
    const piTask = hydratePITaskRecord(task);
    if (!piTask) {
      throw new PDRuntimeError('input_invalid', `evaluator task ${task.taskId} metadata is malformed`);
    }
    const dependencyIdentity = await resolveEvaluatorArtificerDependencyIdentity({
      evaluatorTask: task,
      store: this.stateManager,
    });
    if (dependencyIdentity.kind === 'invalid') {
      throw new PDRuntimeError('input_invalid', `artificer dependency identity invalid: ${dependencyIdentity.reason}`);
    }
    let selected: {
      artifactId: string;
      contentJson: string;
      repairPayload?: RepairPayload;
    } | null = null;
    let artificerDependencyCount = 0;
    for (const dependencyTaskId of piTask.dependencyTaskIds) {
      const dependency = await this.stateManager.getTask(dependencyTaskId);
      if (!dependency || dependency.taskKind !== 'artificer') continue;
      artificerDependencyCount += 1;
      const dependencyPi = hydratePITaskRecord(dependency);
      if (!dependencyPi) {
        throw new PDRuntimeError('input_invalid', `artificer dependency ${dependencyTaskId} metadata is malformed`);
      }
      if (dependency.status !== 'succeeded') {
        throw new PDRuntimeError('input_invalid', `artificer dependency ${dependencyTaskId} is not succeeded (status: ${dependency.status})`);
      }
      const artifacts = await this.artifactStore.listBySourceTaskId(dependencyTaskId);
      let artifact;
      try {
        artifact = selectTaskRevisionArtifact(dependency, artifacts, dependencyPi.revisionCount ?? 0);
      } catch (err) {
        throw new PDRuntimeError('input_invalid', `current artificer revision artifact unavailable for ${dependencyTaskId}: ${err instanceof Error ? err.message : String(err)}`);
      }
      if (!artifact) {
        throw new PDRuntimeError('input_invalid', `current artificer artifact missing for ${dependencyTaskId}`);
      }
      selected = {
        artifactId: artifact.artifactId,
        contentJson: artifact.contentJson,
        ...(dependencyPi.repairPayload !== undefined ? { repairPayload: dependencyPi.repairPayload } : {}),
      };
    }
    if (artificerDependencyCount !== 1 || !selected) {
      throw new PDRuntimeError('input_invalid', `evaluator task ${task.taskId} must have exactly one artificer dependency (found ${artificerDependencyCount})`);
    }
    return selected;
  }

  /**
   * A completion intent is recovery authority only for the input artifact it
   * actually evaluated. If an upstream revision advanced before the terminal
   * write completed, the incomplete evaluation must not be finalized as a
   * verdict for the new artifact; returning false lets the normal execution
   * path build fresh context and overwrite the nonterminal intent.
   */
  private async completionIntentMatchesCurrentInput(
    taskId: string,
    intent: RunnerCompletionIntent,
  ): Promise<boolean> {
    const task = await this.stateManager.getTask(taskId);
    if (!task) throw new PDRuntimeError('storage_unavailable', `task ${taskId} missing during completion-intent input validation`);
    const currentInput = await this.resolveCurrentArtificerInput(task);
    const output = await this.recoverIntentOutput(taskId, intent.sourceRunId, intent.decision);
    return output.sourceArtificerArtifactId === currentInput.artifactId;
  }

  private async ownerResolutionMatchesCurrentInput(
    taskId: string,
    resolution: { readonly sourceRunId: string; readonly machineDecision: RunnerDecision },
    leasedTask: TaskRecord,
  ): Promise<boolean> {
    const currentInput = await this.resolveCurrentArtificerInput(leasedTask);
    const output = await this.recoverIntentOutput(taskId, resolution.sourceRunId, resolution.machineDecision);
    return output.sourceArtificerArtifactId === currentInput.artifactId;
  }

  /**
   * Retire a pending Owner resolution whose evidence input was superseded
   * before application. The authority log row remains durable; the lease-
   * fenced conditional metadata write only changes its lifecycle status.
   */
  private async supersedeStaleOwnerResolution(
    taskId: string,
    leasedTask: TaskRecord,
    resolutionId: string,
  ): Promise<void> {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const raw = await this.stateManager.getTask(taskId);
      const piTask = raw ? hydratePITaskRecord(raw) : null;
      if (!raw || !piTask?.ownerResolutions) {
        throw new PDRuntimeError('execution_failed', `owner resolution ${resolutionId} metadata unavailable`);
      }
      const target = piTask.ownerResolutions.find((resolution) => resolution.resolutionId === resolutionId);
      if (!target || target.status === 'superseded') return;
      if (target.status !== 'pending') {
        throw new PDRuntimeError('execution_failed', `owner resolution ${resolutionId} is no longer pending`);
      }
      const updatedResolutions = piTask.ownerResolutions.map((resolution) => (
        resolution.resolutionId === resolutionId
          ? {
              ...resolution,
              status: 'superseded' as const,
              supersededAt: new Date().toISOString(),
              supersededReason: 'input_artifact_stale',
            }
          : resolution
      ));
      const updated = await this.stateManager.updateTaskIfDiagnosticJsonUnchanged(
        taskId,
        raw.diagnosticJson ?? null,
        { diagnosticJson: createPITaskDiagnosticJson(mergePITaskMetadata(piTask, { ownerResolutions: updatedResolutions })) },
        {
          expectedLeaseOwner: this.resolvedOptions.owner,
          ...(leasedTask.leaseGeneration !== undefined ? { expectedLeaseGeneration: leasedTask.leaseGeneration } : {}),
        },
      );
      if (updated) return;
    }
    throw new PDRuntimeError('execution_failed', `failed to supersede stale owner resolution ${resolutionId}`);
  }

  /** Prove that durable nonterminal review evidence already belongs to the current input artifact. */
  async hasCurrentInputEvidence(task: TaskRecord): Promise<boolean> {
    try {
      const piTask = hydratePITaskRecord(task);
      const sourceRunId = piTask?.completionIntent?.sourceRunId;
      if (!piTask || !sourceRunId) return false;
      const currentInput = await this.resolveCurrentArtificerInput(task);
      const run = (await this.stateManager.getRunsByTask(task.taskId)).find((candidate) => candidate.runId === sourceRunId);
      if (!run?.outputPayload) return false;
      const parsed: unknown = JSON.parse(run.outputPayload);
      const validation = await this.validator.validate(parsed, task.taskId, currentInput.artifactId);
      return validation.valid;
    } catch {
      return false;
    }
  }

  /**
   * Recover an already-succeeded evaluator execution from durable evidence.
   * The run output is authoritative for execution-time replay evidence; the
   * principle artifact may legitimately lack a late best-effort replay update,
   * so consistency is checked on stable verdict/lineage fields rather than by
   * requiring byte equality.
   */
  async recoverSucceededResult(task: TaskRecord): Promise<SucceededRunnerRecovery<EvaluatorOutputV1>> {
    let currentInput: Awaited<ReturnType<EvaluatorRunner['resolveCurrentArtificerInput']>>;
    try {
      currentInput = await this.resolveCurrentArtificerInput(task);
    } catch (err) {
      return { outcome: 'invalid', reason: `current_input_unavailable:${err instanceof Error ? err.message : String(err)}` };
    }
    let convergence: Parameters<EvaluatorValidator['validate']>[3];
    if (currentInput.repairPayload) {
      const previousEvaluation = await resolvePreviousEvaluationHelper({ artifactStore: this.artifactStore, emitEvent: (event, id, payload) => this.emitEvent(event, id, payload) }, { taskId: task.taskId, repairPayload: currentInput.repairPayload, repairArtifactContentJson: currentInput.contentJson });
      if (!previousEvaluation) {
        return { outcome: 'invalid', reason: 'repair_convergence_context_unavailable' };
      }
      convergence = { expectedRequirements: previousEvaluation.requirements.map((requirement) => ({ id: requirement.id, statement: requirement.statement })) };
    }
    return recoverSucceededPeerRunnerResult<EvaluatorOutputV1>({
      task,
      expectedTaskKind: 'evaluator',
      resultRefPrefix: this.config.resultRefPrefix,
      stateManager: this.stateManager,
      artifactStore: this.artifactStore,
      validateOutput: (output, taskId) => this.validator.validate(output, taskId, currentInput.artifactId, convergence),
      validateIncompleteAuthoritativeRun: ({ task: terminalTask, authoritativeRun, runs }) => {
        const piTask = hydratePITaskRecord(terminalTask);
        const intent = piTask?.completionIntent;
        if (!piTask || !intent) return 'authoritative_run_incomplete_without_completion_intent';
        if (intent.sourceRunId !== authoritativeRun.runId) return 'completion_intent_run_mismatch';
        if (intent.status !== 'applied') return `completion_intent_not_applied:${intent.status}`;
        if (intent.revisionEpoch !== (piTask.revisionCount ?? 0)) {
          return `completion_intent_epoch_mismatch:${intent.revisionEpoch}!=${piTask.revisionCount ?? 0}`;
        }
        const completionRuns = runs.filter((candidate) => (
          candidate.taskId === terminalTask.taskId
          && candidate.attemptNumber > authoritativeRun.attemptNumber
          && candidate.executionStatus === 'succeeded'
          && candidate.reason === 'task_completed'
          && candidate.errorCategory === undefined
        ));
        if (completionRuns.length !== 1) return `completion_run_not_unique:${completionRuns.length}`;
        if (typeof completionRuns[0]?.outputPayload === 'string' && completionRuns[0].outputPayload.length > 0) {
          return 'completion_run_carries_independent_output';
        }
        return null;
      },
      verifyRecoveredEvidence: ({ task: terminalTask, output, artifactOutput, runId }) => {
        if (output.taskId !== terminalTask.taskId) return 'output_task_id_mismatch';
        if (output.evaluation.decision !== artifactOutput.evaluation.decision) {
          return 'artifact_evaluation_decision_mismatch';
        }
        if ((output.sourceArtificerArtifactId ?? null) !== (artifactOutput.sourceArtificerArtifactId ?? null)) {
          return 'artifact_source_artificer_mismatch';
        }
        if (isEvaluatorOutputV2(output) && isEvaluatorOutputV2(artifactOutput)) {
          const runHasReplay = output.adversarialResult !== undefined;
          const artifactHasReplay = artifactOutput.adversarialResult !== undefined;
          if (runHasReplay !== artifactHasReplay) return 'artifact_adversarial_result_presence_mismatch';
          if (runHasReplay && artifactHasReplay
            && JSON.stringify(output.adversarialResult) !== JSON.stringify(artifactOutput.adversarialResult)) {
            return 'artifact_adversarial_result_conflicts_run_output';
          }
        }
        const piTask = hydratePITaskRecord(terminalTask);
        if (piTask) {
          const rawDecision = output.evaluation.decision;
          if (piTask.runnerDecision !== undefined && piTask.runnerDecision !== rawDecision) {
            return `runner_decision_mismatch:${piTask.runnerDecision}!=${rawDecision}`;
          }
          if (piTask.completionIntent !== undefined) {
            if (piTask.completionIntent.sourceRunId !== runId) return 'completion_intent_run_mismatch';
            if (piTask.completionIntent.status !== 'applied') {
              return `completion_intent_not_applied:${piTask.completionIntent.status}`;
            }
            if (piTask.completionIntent.revisionEpoch !== (piTask.revisionCount ?? 0)) {
              return `completion_intent_epoch_mismatch:${piTask.completionIntent.revisionEpoch}!=${piTask.revisionCount ?? 0}`;
            }
            if (piTask.completionIntent.decision !== rawDecision) {
              return `completion_intent_decision_mismatch:${piTask.completionIntent.decision}!=${rawDecision}`;
            }
          }
        }
        return null;
      },
    });
  }

  // eslint-disable-next-line @typescript-eslint/max-params
  async succeedTask(
    taskId: string,
    runId: string,
    output: EvaluatorOutputV1,
    task: TaskRecord,
    contextHash: string,
    context: EvaluatorContext,
  ): Promise<PeerRunnerResult<EvaluatorOutputV1>> {
    // Lineage consistency: sourceArtificerArtifactId must match buildContext result (ERR-004).
    if (context.sourceArtificerArtifactId && output.sourceArtificerArtifactId !== context.sourceArtificerArtifactId) {
      throw new PDRuntimeError(
        'output_invalid',
        `sourceArtificerArtifactId mismatch: expected ${context.sourceArtificerArtifactId}, got ${output.sourceArtificerArtifactId}`,
      );
    }

    // PRI-634 R4 (P1): adversarialResult is a RUNTIME-OWNED field — the LLM
    // may emit it for backward compatibility (validator tolerates the shape),
    // but it MUST be stripped before the FIRST durable persistence. Only
    // executeDeterministicReplay writes it back. This prevents an LLM-forged
    // passed=true from being treated as a hard-gate authority by
    // buildOwnerDecisionReview (deterministicStatus reads the durable artifact).
    if (Object.hasOwn(output, 'adversarialResult')) {
      if (!isEvaluatorOutputV2(output)) {
        throw new PDRuntimeError('output_invalid', 'Malformed adversarialResult cannot be persisted');
      }
      const { adversarialResult: _stripped, ...authoritativeOutput } = output;
      output = authoritativeOutput;
    }

    // Store output before marking succeeded
    try {
      await this.stateManager.updateRunOutput(runId, JSON.stringify(output));
    } catch (updateErr) {
      this.emitEvent('update_output_failed', taskId, {
        runId,
        errorMessage: updateErr instanceof Error ? updateErr.message : String(updateErr),
      });
      throw updateErr;
    }

    // Resolve lineage artifact IDs
    let lineageArtifactIds: string[] = [];
    let lineageHasRejected = false;
    try {
      const lineageResult = await this.resolveLineageArtifactIds(taskId);
      lineageArtifactIds = lineageResult.ids;
      lineageHasRejected = lineageResult.hasRejected;
    } catch (lineageErr) {
      this.emitEvent('lineage_resolve_failed', taskId, {
        runId,
        errorMessage: lineageErr instanceof Error ? lineageErr.message : String(lineageErr),
      });
    }

    if (lineageHasRejected) {
      this.emitEvent('lineage_partial', taskId, {
        runId,
        resolvedCount: lineageArtifactIds.length,
        warning: 'Some dependency artifact queries were rejected; lineage may be incomplete',
      });
    }

    // Write PIArtifact via artifactStore (idempotent upsert)
    const artifactId = `pi-art-${taskId}-${runId}`;
    const now = new Date().toISOString();
    try {
      await this.artifactStore.upsertArtifact({
        artifactId,
        artifactKind: 'principle',
        sourceTaskId: taskId,
        lineageArtifactIds,
        validationStatus: 'pending',
        contentJson: JSON.stringify(output),
        createdAt: now,
        updatedAt: now,
      });
    } catch (artifactErr) {
      this.emitEvent('artifact_write_failed', taskId, {
        runId,
        errorMessage: artifactErr instanceof Error ? artifactErr.message : String(artifactErr),
      });
      return this.retryOrFail({
        taskId,
        task,
        errorCategory: 'artifact_commit_failed',
        failureReason: `PIArtifact write failed: ${artifactErr instanceof Error ? artifactErr.message : String(artifactErr)}`,
      });
    }

    // Legacy executable RuleCode admission is retired. RulePolicyV2 artifacts
    // continue through the deterministic policy path; historical or malformed
    // code-bearing artifacts fail closed with a structured permanent error
    // instead of entering a JavaScript sandbox.
    let finalOutput: EvaluatorOutputV1 = output;
    const artificerRecordForPolicy = context.artificerArtifact ? parseArtificerArtifactRecord(context.artificerArtifact) : null;
    const policyArtifact = artificerRecordForPolicy === null ? null : validateRulePolicyArtifactContent(artificerRecordForPolicy);
    const policyArtifactOk = policyArtifact?.ok === true;
    if (policyArtifactOk) finalOutput = withoutAdversarialResult(finalOutput);

    const diagnosticReplayEvidence: { ran: true; passed: boolean; failedCaseCount: number } | undefined = undefined;
    const ownerStampRecoveryRequired = false;

    const artificerParsedForRetirement = context.artificerArtifact ? parseArtificerArtifact(context.artificerArtifact) : null;
    const legacyCodeBearing = artificerParsedForRetirement !== null
      && typeof artificerParsedForRetirement.implementationCode === 'string'
      && artificerParsedForRetirement.implementationCode.trim().length > 0;
    const outputWantsLegacyGate = !policyArtifactOk && isEvaluatorOutputV2(output);
    if (!policyArtifactOk && (legacyCodeBearing || outputWantsLegacyGate)) {
      const taskChannel = hydratePITaskRecord(task)?.channel;
      if (taskChannel === 'prompt') {
        finalOutput = withoutAdversarialResult(finalOutput);
        await this.stateManager.updateRunOutput(runId, JSON.stringify(finalOutput));
        this.emitEvent('prompt_code_artifact_ignored', taskId, {
          runId,
          sourceArtificerArtifactId: context.sourceArtificerArtifactId,
          reason: 'legacy_rulecode_not_executable',
          nextAction: 'prompt channel output remains a prompt artifact; executable RuleCode is retired',
        });
      } else {
        return this.retryOrFail({
          taskId,
          task,
          errorCategory: 'input_invalid',
          failureReason: `legacy_rulecode_not_executable: Artificer artifact ${context.sourceArtificerArtifactId ?? '(unknown)'} is code-bearing, but executable RuleCode generation and replay are retired. Regenerate the rule as a RulePolicyV2 artifact.`,
        });
      }
    }

    // ── Round-2 R2 (Owner 指令 2026-09-08): 出界处置先于 intent 落库派生 ──
    // deriveGovernanceEffect 只读 durable 事实 (重放已 updateRunOutput 持久化
    // 的 adversarialResult + durable artificer 工件 + durable repair 轮次)，
    // 不依赖任何瞬时变量。派生结果随 intent 持久化 —— fresh 与 resume 由同
    // 一 durable 判据得到同一处置，重启不改变已选定的治理动作 (R2 复现的
    // 治理漂移断点)。
    const governanceEffect = await this.deriveGovernanceEffect(taskId, {
      output: finalOutput,
      formationContextPresent: context.formationContext !== undefined,
    });

    // ── P0 (verdict drift): verdict + completion intent 原子落库 ──
    // 必须先于一切治理 side effect (validate bearer / seed repair / rule
    // assembly):side effect 已发生而 intent 未落 = crash 后重跑会重新问
    // LLM,新 verdict 与已发生副作用形成治理矛盾 (repair drift /
    // validation drift / validated-rule drift)。同 epoch crash/retry 重跑经
    // maybeResumePendingIntent resume,不重问。
    // ── PRI-758: effective transition decision ──
    // An `approved` semantic verdict whose deterministic adversarial replay
    // FAILED must not advance a code_tool_hook chain. The intent records the
    // TRUTHFUL semantic verdict (resume consistency: recoverIntentOutput
    // validates intent.decision against the durable run output); the ADVANCE
    // block lives in the transition layer via
    // TransitionDecisionInput.adversarialReplayFailed (orchestrator derives
    // it from the durable run output). Repair loop on → the finalize routes
    // this case into repair via transitionDecisionOverride. Raw semantic
    // verdict stays preserved on the durable evaluator artifact for audit.
    const approvedReplayFailed = isEvaluatorOutputV2(finalOutput)
      && finalOutput.evaluation.decision === 'approved'
      && finalOutput.adversarialResult?.passed === false
      && this.isRepairLoopEnabled();
    const approvedOwnerStampRecovery = ownerStampRecoveryRequired
      && finalOutput.evaluation.decision === 'approved';

    await this.recordCompletionOrThrow(taskId, runId, {
      decision: finalOutput.evaluation.decision,
      governanceEffect,
      ...(approvedOwnerStampRecovery
        ? { transitionOverrideReason: 'owner_golden_trace_provenance_missing' as const }
        : {}),
    });

    const ruleAssemblyInput = {
      artificerArtifact: context.artificerArtifact ?? null,
      sourceArtificerArtifactId: context.sourceArtificerArtifactId ?? null,
    };
    const sourceArtificerArtifactId = context.sourceArtificerArtifactId
      ?? finalOutput.sourceArtificerArtifactId
      ?? null;
    const effectResult = await this.applyEvaluatorDecisionEffects({
      taskId, runId, finalOutput, task, artifactId, contextHash, sourceArtificerArtifactId, ruleAssemblyInput,
      // 执行时权威事实：仅本次 succeedTask 真正运行了诊断重放才存在
      diagnosticReplayEvidence,
      // PRI-843: mismatch 处置在效果层先于一切 decision 分支执行
      ...(governanceEffect !== undefined ? { governanceEffect } : {}),
      ...(approvedReplayFailed || approvedOwnerStampRecovery
        ? { transitionDecisionOverride: 'needs_revision' as const }
        : {}),
    });
    if (effectResult.kind === 'human_review') {
      return effectResult.result;
    }

    // ── P0 invariant 5: intent APPLIED 后才允许 terminal ──
    await this.markCompletionIntentAppliedOrThrow(taskId);

    const resultRef = `${this.config.resultRefPrefix}://${runId}`;

    try {
      await this.markSucceededFenced(taskId, resultRef);
    } catch (stateErr) {
      this.emitEvent('mark_succeeded_failed', taskId, {
        taskId,
        runId,
        errorMessage: stateErr instanceof Error ? stateErr.message : String(stateErr),
      });
      throw stateErr;
    }

    this.emitEvent('task_succeeded', taskId, {
      attemptCount: task.attemptCount,
      resultRef,
      evaluationDecision: finalOutput.evaluation.decision,
      evaluationScore: finalOutput.evaluation.score,
      ruleArtifactId: effectResult.ruleArtifactId,
    });

    return {
      status: 'succeeded',
      taskId,
      runId,
      artifactId,
      resultRef,
      contextHash,
      output: finalOutput,
      attemptCount: task.attemptCount,
    };
  }

  /**
   * P0 (verdict drift): 执行 decision 的治理效果 (fresh 与 resume 共用,
   * 幂等): approved → validate principle bearer;needs_revision (repair loop
   * on) → deterministic repair seed / max-iterations needs_human_review;
   * rejected → 无效果。
   *
   * 返回非 null = terminal 结果 (needs_human_review 族,caller 直接返回,
   * 不得 markTaskSucceeded);null = effects 完成,caller 标 intent applied
   * 后 markSucceeded。
   */
  private async applyEvaluatorDecisionEffects(args: {
    taskId: string;
    runId: string;
    finalOutput: EvaluatorOutputV1;
    task: TaskRecord;
    artifactId: string;
    contextHash: string;
    sourceArtificerArtifactId: string | null;
    ruleAssemblyInput: RuleAssemblyInput;
    /**
     * PRI-629 Owner verdict override (accept_current→approved /
     * reject_current→rejected)。提供时以 override 为效果分派依据 — 机器
     * verdict (finalOutput.evaluation.decision) 保持不变 (INV-03)。
     */
    decisionOverride?: 'approved' | 'rejected';
    /**
     * PRI-634 R4 (P1 provenance): 本次 succeedTask 执行中由
     * executeDeterministicReplay 真正产生的诊断重放 evidence。来自执行控制流
     * 的权威事实,绝不从 LLM 可伪造的 finalOutput.adversarialResult 反推。
     * resume / owner-override 路径无 live replay → undefined (fail-closed)。
     */
    diagnosticReplayEvidence?: { ran: true; passed: boolean; failedCaseCount: number } | undefined;
    /**
     * PRI-758: effective transition decision — an approved semantic verdict
     * whose deterministic replay failed is routed to the repair loop as
     * needs_revision, so the durable transition decision blocks ADVANCE
     * instead of silently advancing without the mandatory rule artifact.
     * The raw semantic verdict stays preserved on the durable artifact.
     */
    transitionDecisionOverride?: 'needs_revision';
    /**
     * PRI-843: the governance effect derived from durable facts (fresh path
     * only — resume reads it back from the persisted completion intent).
     * Consumed for principle_pain_mismatch routing, which must preempt EVERY
     * decision effect: approved validation/assembly and repair seeding are
     * both wrong exits for a Principle-level finding.
     */
    governanceEffect?: { selectedEffect?: 'needs_human_review'; effectReasonCode?: string };
  }): Promise<
    | { kind: 'human_review'; result: PeerRunnerResult<EvaluatorOutputV1> }
    | { kind: 'completed'; ruleArtifactId: string | null }
  > {
    const { taskId, runId, finalOutput, task, artifactId, contextHash, sourceArtificerArtifactId, diagnosticReplayEvidence } = args;
    const assemblyArtificerRecord = args.ruleAssemblyInput.artificerArtifact
      ? parseArtificerArtifactRecord(args.ruleAssemblyInput.artificerArtifact)
      : null;
    const policyArtifactOk = assemblyArtificerRecord !== null
      && validateRulePolicyArtifactContent(assemblyArtificerRecord).ok;

    // ── PRI-843: Principle↔Pain mismatch preempts all decision effects ──
    // Both exits below are wrong for a Principle-level finding: `approved`
    // would validate the bearer and assemble a rule for a chain whose
    // principle misses the source pain, and `needs_revision` would seed a
    // rule repair that can never satisfy a principle-level demand (the SPEC's
    // death loop). The Owner is the only meaningful exit — the PRI-703
    // evaluator_test_out_of_scope precedent applied BEFORE the decision
    // branches. Owner verdict override (decisionOverride path) never passes a
    // governanceEffect, so an Owner accept/reject after review still works.
    if (args.governanceEffect?.selectedEffect === 'needs_human_review'
      && args.governanceEffect.effectReasonCode === HUMAN_REVIEW_REASON.principlePainMismatch) {
      const resultRef = `${this.config.resultRefPrefix}://${runId}`;
      // Fail loud (rc-9): NHR is this completion's materialize operation —
      // same contract as the repair-loop NHR paths below.
      await this.markNeedsHumanReviewOrThrow(taskId, {
        runId,
        reasonCode: HUMAN_REVIEW_REASON.principlePainMismatch,
        sourceArtifactId: artifactId,
      });
      this.emitEvent('task_needs_human_review', taskId, {
        attemptCount: task.attemptCount,
        resultRef,
        evaluationDecision: finalOutput.evaluation.decision,
        evaluationScore: finalOutput.evaluation.score,
        ruleArtifactId: null,
        reason: HUMAN_REVIEW_REASON.principlePainMismatch,
      });
      return {
        kind: 'human_review',
        result: {
          status: 'succeeded',
          taskId,
          runId,
          artifactId,
          resultRef,
          contextHash,
          output: finalOutput,
          attemptCount: task.attemptCount,
        },
      };
    }

    // PRI-758: transitionDecisionOverride routes approved+replay-failed into
    // the needs_revision repair branch (see the caller). Owner override
    // (decisionOverride) still takes precedence over both.
    const decision = args.decisionOverride ?? args.transitionDecisionOverride ?? finalOutput.evaluation.decision;

    // ── Evaluator-specific: validate principle-bearing Scribe artifact ──
    // This is the critical business logic: approved evaluator must validate
    // the Scribe principle artifact, NOT the Artificer plan artifact.
    // Idempotent: repeated updateValidationStatus('validated') is safe —
    // crash-resume re-applies without contradiction.
    if (decision === 'approved') {
      const principleArtifactId = await this.resolvePrincipleBearerArtifact(finalOutput, taskId);
      if (principleArtifactId) {
        try {
          const updated = await this.artifactStore.updateValidationStatus(
            principleArtifactId,
            'validated',
          );
          if (!updated) {
            // updateValidationStatus returned false — deterministic store
            // inconsistency (bearer 不在 store);结构化降级 (telemetry +
            // rollout 侧 resolveActivationCandidate 兜底 needs_human_review)。
            this.emitEvent('source_validation_update_not_found', taskId, {
              runId,
              sourceArtifactId: principleArtifactId,
              reason: 'principle_artifact_not_found_in_store',
              nextAction: 'verify_artifact_lineage_and_store_consistency',
            });
          }
        } catch (updateErr) {
          this.emitEvent('source_validation_update_failed', taskId, {
            runId,
            sourceArtifactId: principleArtifactId,
            errorMessage: updateErr instanceof Error ? updateErr.message : String(updateErr),
            nextAction: 'task_will_retry; repeated validated write is idempotent',
          });
          // P0 (INV-2): bearer validated 是 approved 的 required effect —
          // 存储写失败必须重试 (resume 幂等重放),不得吞掉后标 intent applied。
          throw updateErr;
        }
      }

      // ── P0-B (verdict drift 完整性): rule assembly 是治理 side effect ──
      // validated rule 会被 RuleHostWriter.canActivate 消费,必须在 durable
      // completion intent 之后执行 (原顺序: assembly 在 intent 前 → crash 后
      // 新 verdict 可与已 validated rule 冲突)。fresh 与 resume 共用本路径;
      // resume 的 assembly 输入由 durable lineage 重建 (store 按
      // sourceArtificerArtifactId 取 contentJson),deterministic
      // pi-rule-<taskId>-<runId> 保证重放不重复。
      // ── PRI-758: transitionDecisionOverride 已把 approved+replay-failed
      // 路由为 needs_revision (上方分支处理 repair/NHR)。能到达本分支的
      // approved 必然 replay PASSED —— 强制 rule 工件组装,绝不静默跳过。
      if ((isEvaluatorOutputV2(finalOutput) && finalOutput.adversarialResult?.passed === true) || (policyArtifactOk && finalOutput.evaluation.decision === 'approved')) {
        let lineageIds: readonly string[] = [];
        try {
          lineageIds = (await this.resolveLineageArtifactIds(taskId)).ids;
        } catch (lineageErr) {
          this.emitEvent('lineage_resolve_failed', taskId, {
            runId,
            errorMessage: lineageErr instanceof Error ? lineageErr.message : String(lineageErr),
          });
        }
        const ruleArtifactId = await this.assembleRuleArtifact({
          output: finalOutput,
          taskId,
          runId,
          assemblyInput: args.ruleAssemblyInput,
          lineageArtifactIds: lineageIds,
        });
        return { kind: 'completed', ruleArtifactId };
      }
      return { kind: 'completed', ruleArtifactId: null };
    }

    // ── PRI-509: Evaluator→Artificer Repair Loop ──
    // needs_revision 且 repair loop 开启: seed 确定性 ID 的 repair 任务
    // (幂等,crash-resume 不重复);max iterations (2) → needs_human_review。
    if (decision === 'needs_revision' && this.isRepairLoopEnabled()) {
      const repairOutcome = await this.maybeSeedArtificerRepair(
        taskId,
        { runId, output: finalOutput, sourceArtificerArtifactId, diagnosticReplayEvidence },
      );
      if (repairOutcome.kind === 'max_iterations_reached') {
        // PRI-629: budget 耗尽(decision-capable)与 seed 失败(recovery)拆分原因码。
        // PRI-703 Phase 2: test_out_of_scope 是 FAILED_TEST 归因 — v2-context
        // case 对 v1 规则的通道设计限制,decision-capable(Owner 裁决是唯一出口)。
        const reasonCode = repairOutcome.detail === 'budget_exhausted'
          ? HUMAN_REVIEW_REASON.evaluatorRepairBudgetExhausted
          : repairOutcome.detail === 'test_out_of_scope'
            ? HUMAN_REVIEW_REASON.evaluatorTestOutOfScope
            : HUMAN_REVIEW_REASON.evaluatorRepairSeedFailed;
        // Fail loud (rc-9, EP-03, ERR-002): mark the task needs_human_review
        // so it does NOT stay in 'leased' state (which would cause the lease
        // to expire and the evaluator to re-run the same verdict infinitely).
        // P0 (INV-2): needs_human_review 是本 completion 的 materialize 操作 —
        // fail-closed: 写失败 throw → retry_wait → 入口门 resume 同一效果,
        // 不问 LLM;禁止吞错后继续 (intent applied ⇔ effect 已 durable)。
        const resultRef = `${this.config.resultRefPrefix}://${runId}`;
        await this.markNeedsHumanReviewOrThrow(taskId, { runId, reasonCode, sourceArtifactId: artifactId });
        this.emitEvent('task_needs_human_review', taskId, {
          attemptCount: task.attemptCount,
          resultRef,
          evaluationDecision: finalOutput.evaluation.decision,
          evaluationScore: finalOutput.evaluation.score,
          ruleArtifactId: null,
          reason: `repair_loop_${reasonCode}`,
        });
        return {
          kind: 'human_review',
          result: {
            status: 'succeeded',
            taskId,
            runId,
            artifactId,
            resultRef,
            contextHash,
            output: finalOutput,
            attemptCount: task.attemptCount,
          },
        };
      }
      // repairOutcome.kind === 'repair_seeded' → fall through (completed)
    }
    // rejected / needs_revision (repair loop off): 无治理效果 — commit 门的
    // transition decision 依据 durable runnerDecision fail-closed。
    return { kind: 'completed', ruleArtifactId: null };
  }

  /**
   * PRI-509: Resolve the prior repair iteration by reading the dependency
   * artificer task's repairPayload (rc-7: written at task creation, never
   * inferred at read). Returns 0 when the dependency artificer has no
   * repairPayload (Round-1 evaluator → first repair).
   *
   * Loop state freshness (EP-05, ERR-015/018/019): each evaluator round reads
   * the CURRENT dependency artificer's repairPayload — never a cached value.
   *
   * PRI-718: the dep-derived value alone is NOT the durable truth — the dep
   * chain can be stale (e.g. an older repair's recovered transition re-pointed
   * the evaluator at a superseded artifact). The iteration budget must reflect
   * every durable repair round for THIS evaluator, so the result is the max of
   * the dep-derived value and the highest existing deterministic repair id
   * (probe is bounded: the budget gate stops at 2; the cap only guards against
   * pathological id growth).
   */
  private async resolveEvaluatorArtificerDependency(taskId: string): Promise<
    | { readonly kind: 'none' }
    | { readonly kind: 'resolved'; readonly task: TaskRecord; readonly piTask: PITaskRecord }
    | { readonly kind: 'invalid'; readonly reason: string }
  > {
    return resolveEvaluatorArtificerDependencyHelper(this.stateManager, taskId);
  }

  private async resolvePriorRepairIteration(taskId: string, piArtificerTask?: PITaskRecord): Promise<
    | { readonly kind: 'ok'; readonly iteration: number }
    | { readonly kind: 'invalid'; readonly reason: string }
  > {
    return resolvePriorRepairIterationHelper(this.stateManager, taskId, piArtificerTask);
  }

  // ── P0 (verdict drift): completion intent — record / applied / resume ──

  /**
   * P0 (INV-2): needs_human_review 是 completion effect 的 materialize 操作 —
   * fail-closed + read-back。写失败 throw → retry_wait → 入口门 resume 同一
   * effect,不问 LLM;禁止吞错后让 caller 标 intent applied
   * (intent applied ⇔ 其 durable effect 已 materialize)。
   */
  private async markNeedsHumanReviewOrThrow(
    taskId: string,
    review: { runId: string; reasonCode: string; sourceArtifactId: string },
  ): Promise<void> {
    const { runId, reasonCode, sourceArtifactId } = review;
    try {
      // PRI-629: status + humanReviewContext 同一次 task-row mutation 原子落库
      // (SPEC §4 — context 缺失的 NHR 只允许 recovery)。
      const raw = await this.stateManager.getTask(taskId);
      if (!raw) throw new Error(`task ${taskId} not found`);
      const piTask = hydratePITaskRecord(raw);
      if (!piTask) throw new Error(`task ${taskId} not hydratable`);
      let sourceArtifactHash: string | undefined;
      try {
        const artifact = await this.artifactStore.getArtifactById(sourceArtifactId);
        if (artifact) sourceArtifactHash = computeArtifactContentHash(artifact.contentJson);
      } catch {
        sourceArtifactHash = undefined; // hash 可选 — capability 侧要求 artifact 存在,届时重算
      }
      const context: HumanReviewContext = {
        reasonCode,
        sourceRunId: runId,
        sourceArtifactId,
        ...(sourceArtifactHash !== undefined ? { sourceArtifactHash } : {}),
        revisionEpoch: piTask.revisionCount ?? 0,
        createdAt: new Date().toISOString(),
      };
      const merged: PITaskMetadata = mergePITaskMetadata(piTask, { humanReviewContext: context });
      await this.stateManager.updateTask(taskId, {
        status: 'needs_human_review',
        diagnosticJson: createPITaskDiagnosticJson(merged),
      });
      // read-back invariant (INV-2): 只有 effect durable 才允许 caller 标 applied
      const current = await this.stateManager.getTask(taskId);
      if (!current || current.status !== 'needs_human_review') {
        throw new PDRuntimeError(
          'storage_unavailable',
          `needs_human_review effect not durable for task ${taskId} (read-back status: ${current?.status ?? 'task_missing'})`,
        );
      }
    } catch (err) {
      this.emitEvent('repair_loop_mark_review_failed', taskId, {
        runId,
        reason: reasonCode,
        errorMessage: err instanceof Error ? err.message : String(err),
        nextAction: 'task_will_retry_then_resume_completion_intent_without_llm',
      });
      throw err;
    }
  }

  /**
   * verdict + completion intent 原子落库 (单次 metadata 写)。intent 的存在
   * 证明 output 已 durable (updateRunOutput 在 succeedTask 最前)。
   * 同 epoch crash/retry 重跑经 maybeResumePendingIntent resume,不重问 LLM。
   */
  private async recordCompletionOrThrow(
    taskId: string,
    runId: string,
    decisionAndEffect: {
      readonly decision: string;
      /** Round-2 R2: deriveGovernanceEffect 的结论；record 只持久化不判断。 */
      readonly governanceEffect?: { selectedEffect?: 'needs_human_review'; effectReasonCode?: string };
      readonly transitionOverrideReason?: 'owner_golden_trace_provenance_missing';
    },
  ): Promise<void> {
    const { decision, governanceEffect, transitionOverrideReason } = decisionAndEffect;
    try {
      const raw = await this.stateManager.getTask(taskId);
      if (!raw) throw new Error(`task ${taskId} not found`);
      const piTask = hydratePITaskRecord(raw);
      if (!piTask) throw new Error(`task ${taskId} not hydratable`);
      const merged: PITaskMetadata = mergePITaskMetadata(piTask, {
        runnerDecision: decision === 'approved' || decision === 'needs_revision' || decision === 'rejected'
          ? decision
          : piTask.runnerDecision,
        completionIntent: {
          decision: decision as RunnerDecision,
          sourceRunId: runId,
          revisionEpoch: piTask.revisionCount ?? 0,
          status: 'pending',
          ...(governanceEffect?.selectedEffect !== undefined
            ? { selectedEffect: governanceEffect.selectedEffect }
            : {}),
          ...(governanceEffect?.effectReasonCode !== undefined
            ? { effectReasonCode: governanceEffect.effectReasonCode }
            : {}),
          ...(transitionOverrideReason !== undefined ? { transitionOverrideReason } : {}),
        },
      });
      await this.stateManager.updateTaskDiagnosticJson(taskId, createPITaskDiagnosticJson(merged));
    } catch (err) {
      // P0-3 (外部复核): 吞掉写失败 = succeeded 任务无 durable verdict,
      // commit 门退化为不可判定 — fail loud,由重试机制重写 (verdict 仍在 runs)。
      this.emitEvent('completion_record_failed', taskId, {
        errorMessage: err instanceof Error ? err.message : String(err),
        decision,
        nextAction: 'task_will_retry; record is idempotent overwrite',
      });
      throw err;
    }
  }

  /** intent APPLIED 后才允许 terminal (P0 invariant 5)。写失败 fail loud。 */
  private async markCompletionIntentAppliedOrThrow(taskId: string): Promise<void> {
    try {
      const raw = await this.stateManager.getTask(taskId);
      if (!raw) throw new Error(`task ${taskId} not found`);
      const piTask = hydratePITaskRecord(raw);
      if (!piTask?.completionIntent) return;
      const merged: PITaskMetadata = mergePITaskMetadata(piTask, {
        completionIntent: { ...piTask.completionIntent, status: 'applied' },
      });
      await this.stateManager.updateTaskDiagnosticJson(taskId, createPITaskDiagnosticJson(merged));
    } catch (err) {
      this.emitEvent('completion_mark_applied_failed', taskId, {
        errorMessage: err instanceof Error ? err.message : String(err),
        nextAction: 'task_will_retry; effects are idempotent on resume',
      });
      throw err;
    }
  }

  /**
   * 入口恢复门 (BasePeerRunner hook): pending completion intent (同 epoch)
   * 是 recovery authority。返回非 null = 本次 run 以 resume 完成 (LLM 未被
   * 调用);返回 null = 走正常 LLM 管线。真正的 revision reopen 已清空
   * intent (新 epoch 允许新 verdict);epoch 不匹配的残留视为 stale。
   */
  protected override async maybeResumePendingIntent(
    taskId: string,
    leasedTask: TaskRecord,
  ): Promise<PeerRunnerResult<EvaluatorOutputV1> | null> {
    const piTask = hydratePITaskRecord(leasedTask);

    // ── PRI-629: pending Owner Resolution 优先于一切 (SPEC §10) ──
    // Owner accept_current / reject_current 已 durable 记录且任务被翻回
    // pending — 本次 run 应用 override,绝不重新调用 LLM。applied 但未
    // terminal 的 crash 窗口同样由此收敛 (SPEC §30)。
    const ownerOverride = piTask ? planOwnerVerdictOverrideResume(piTask) : null;
    if (ownerOverride) {
      if (!await this.ownerResolutionMatchesCurrentInput(taskId, ownerOverride.resolution, leasedTask)) {
        this.emitEvent('owner_resolution_stale_input', taskId, {
          resolutionId: ownerOverride.resolution.resolutionId,
          sourceRunId: ownerOverride.resolution.sourceRunId,
          nextAction: 'supersede_stale_resolution_and_evaluate_current_input',
        });
        await this.supersedeStaleOwnerResolution(taskId, leasedTask, ownerOverride.resolution.resolutionId);
        return null;
      }
      return await this.applyOwnerVerdictOverrideAndFinalize(taskId, leasedTask, ownerOverride);
    }

    const intent = piTask?.completionIntent;
    if (!piTask || !intent || intent.status !== 'pending') {
      // P0 (INV-1/INV-5): applied 但任务未 terminal (标 applied 后、
      // markTaskSucceeded 写失败/crash 的窗口) — effects 已 materialize,
      // 不重问 LLM,直接补 terminal。
      if (piTask && intent && intent.status === 'applied'
        && intent.revisionEpoch === (piTask.revisionCount ?? 0)
        && leasedTask.status !== 'needs_human_review') {
        if (!await this.completionIntentMatchesCurrentInput(taskId, intent)) {
          this.emitEvent('completion_intent_stale_input', taskId, {
            sourceRunId: intent.sourceRunId,
            nextAction: 'discard_incomplete_intent_and_evaluate_current_input',
          });
          return null;
        }
        return await this.finalizeAppliedIntentTerminal({ taskId, decision: intent.decision, sourceRunId: intent.sourceRunId, leasedTask });
      }
      return null;
    }
    if (intent.revisionEpoch !== (piTask.revisionCount ?? 0)) {
      this.emitEvent('completion_intent_stale_epoch', taskId, {
        intentEpoch: intent.revisionEpoch,
        currentEpoch: piTask.revisionCount ?? 0,
        nextAction: 'reopen should have cleared intent; verify reopenTaskForRevision path',
      });
      return null;
    }
    if (!await this.completionIntentMatchesCurrentInput(taskId, intent)) {
      this.emitEvent('completion_intent_stale_input', taskId, {
        sourceRunId: intent.sourceRunId,
        nextAction: 'discard_incomplete_intent_and_evaluate_current_input',
      });
      return null;
    }
    this.emitEvent('completion_intent_resumed', taskId, {
      decision: intent.decision,
      sourceRunId: intent.sourceRunId,
    });

    // ── Round-2 R2 (Owner 指令 2026-09-08): 选定 NHR 效果的恢复直通 ──
    // fresh 路径在 intent 落库前已把 deriveGovernanceEffect 的结论
    // (selectedEffect='needs_human_review' + effectReasonCode) 持久化;恢复
    // 执行读同一 durable intent,直接重放 NHR 效果 — 禁止重问 LLM、禁止
    // 再 seed repair、禁止重新判责 (R2 复现的治理漂移断点)。照抄
    // rollout-reviewer-runner 的 intent.effect resume 模板,零新状态源。
    if ((intent.selectedEffect ?? intent.effect) === 'needs_human_review') {
      const output2 = await this.recoverIntentOutput(taskId, intent.sourceRunId, intent.decision);
      const artifactId2 = `pi-art-${taskId}-${intent.sourceRunId}`;
      const reasonCode = intent.effectReasonCode ?? HUMAN_REVIEW_REASON.evaluatorRepairSeedFailed;
      if (reasonCode === 'evaluator_test_out_of_scope') {
        this.emitEvent('repair_loop_test_out_of_scope', taskId, {
          runId: intent.sourceRunId,
          attribution: attributionFromLayer('test'),
          source: 'resume_from_persisted_intent',
          nextAction: 'owner_decision_required_channel_upgrade_or_principle_revision',
        });
      }
      await this.markNeedsHumanReviewOrThrow(taskId, {
        runId: intent.sourceRunId,
        reasonCode,
        sourceArtifactId: artifactId2,
      });
      await this.markCompletionIntentAppliedOrThrow(taskId);
      this.emitEvent('task_needs_human_review', taskId, {
        attemptCount: leasedTask.attemptCount,
        resultRef: `${this.config.resultRefPrefix}://${intent.sourceRunId}`,
        evaluationDecision: output2.evaluation?.decision,
        evaluationScore: output2.evaluation?.score,
        ruleArtifactId: null,
        reason: `repair_loop_${reasonCode}`,
      });
      return {
        status: 'succeeded',
        taskId,
        runId: intent.sourceRunId,
        artifactId: artifactId2,
        resultRef: `${this.config.resultRefPrefix}://${intent.sourceRunId}`,
        contextHash: `resume-${intent.sourceRunId}`,
        output: output2,
        attemptCount: leasedTask.attemptCount,
      };
    }

    const output = await this.recoverIntentOutput(taskId, intent.sourceRunId, intent.decision);
    const artifactId = `pi-art-${taskId}-${intent.sourceRunId}`;
    const contextHash = `resume-${intent.sourceRunId}`;
    // P0-B: rule assembly 输入由 durable lineage 重建 (fresh 路径来自内存
    // context;resume 不得依赖瞬时内存) — store 按 output 的
    // sourceArtificerArtifactId 取 artificer contentJson。
    const assemblySourceId = output.sourceArtificerArtifactId ?? null;
    let artificerContent: string | null = null;
    if (assemblySourceId) {
      try {
        const rec = await this.artifactStore.getArtifactById(assemblySourceId);
        artificerContent = rec?.contentJson ?? null;
      } catch {
        artificerContent = null; // assembly 将结构化降级 (rule_assembly_failed)
      }
    }
    const effectResult = await this.applyEvaluatorDecisionEffects({
      taskId,
      runId: intent.sourceRunId,
      finalOutput: output,
      task: leasedTask,
      artifactId,
      contextHash,
      sourceArtificerArtifactId: assemblySourceId,
      ruleAssemblyInput: { artificerArtifact: artificerContent, sourceArtificerArtifactId: assemblySourceId },
      ...(intent.transitionOverrideReason === 'owner_golden_trace_provenance_missing'
        ? { transitionDecisionOverride: 'needs_revision' as const }
        : {}),
    });
    if (effectResult.kind === 'human_review') {
      return effectResult.result;
    }
    await this.markCompletionIntentAppliedOrThrow(taskId);
    const resultRef = `${this.config.resultRefPrefix}://${intent.sourceRunId}`;
    try {
      await this.markSucceededFenced(taskId, resultRef);
    } catch (stateErr) {
      this.emitEvent('mark_succeeded_failed', taskId, {
        taskId,
        runId: intent.sourceRunId,
        errorMessage: stateErr instanceof Error ? stateErr.message : String(stateErr),
      });
      throw stateErr;
    }
    this.emitEvent('task_succeeded', taskId, {
      attemptCount: leasedTask.attemptCount,
      resultRef,
      evaluationDecision: output.evaluation.decision,
      evaluationScore: output.evaluation.score,
      ruleArtifactId: effectResult.ruleArtifactId,
      resumedFromCompletionIntent: true,
    });
    return {
      status: 'succeeded',
      taskId,
      runId: intent.sourceRunId,
      artifactId,
      resultRef,
      contextHash,
      output,
      attemptCount: leasedTask.attemptCount,
    };
  }

  /**
   * P0 (INV-1/INV-5): applied intent 的补 terminal — effects 已 materialize
   * (applied ⇒ INV-2 保证),仅 markTaskSucceeded 缺失。不调用 LLM。
   */
  private async finalizeAppliedIntentTerminal(args: {
    taskId: string;
    decision: RunnerDecision;
    sourceRunId: string;
    leasedTask: TaskRecord;
  }): Promise<PeerRunnerResult<EvaluatorOutputV1>> {
    const { taskId, decision, sourceRunId, leasedTask } = args;
    this.emitEvent('completion_intent_finalize_terminal', taskId, {
      sourceRunId,
      taskStatus: leasedTask.status,
    });
    const output = await this.recoverIntentOutput(taskId, sourceRunId, decision);
    const resultRef = `${this.config.resultRefPrefix}://${sourceRunId}`;
    try {
      await this.markSucceededFenced(taskId, resultRef);
    } catch (stateErr) {
      this.emitEvent('mark_succeeded_failed', taskId, {
        taskId,
        runId: sourceRunId,
        errorMessage: stateErr instanceof Error ? stateErr.message : String(stateErr),
      });
      throw stateErr;
    }
    this.emitEvent('task_succeeded', taskId, {
      attemptCount: leasedTask.attemptCount,
      resultRef,
      evaluationDecision: output.evaluation.decision,
      evaluationScore: output.evaluation.score,
      ruleArtifactId: null,
      finalizedFromAppliedIntent: true,
    });
    return {
      status: 'succeeded',
      taskId,
      runId: sourceRunId,
      artifactId: `pi-art-${taskId}-${sourceRunId}`,
      resultRef,
      contextHash: `resume-${sourceRunId}`,
      output,
      attemptCount: leasedTask.attemptCount,
    };
  }

  /**
   * PRI-629: 应用 Owner verdict override 并收敛 terminal。
   *
   * 顺序 (SPEC §10/§30): 恢复 durable output → 幂等效果 (override decision)
   * → completion intent 标 applied → resolution 标 applied → markTaskSucceeded。
   * 任何 crash 窗口重放同一 resolution,不重新调用 LLM。机器 verdict
   * (runnerDecision) 永不改写。
   */
  private async applyOwnerVerdictOverrideAndFinalize(
    taskId: string,
    leasedTask: TaskRecord,
    plan: OwnerOverrideResumePlan,
  ): Promise<PeerRunnerResult<EvaluatorOutputV1>> {
    const { resolution, overrideDecision } = plan;
    this.emitEvent('owner_resolution_applying', taskId, {
      resolutionId: resolution.resolutionId,
      action: resolution.action,
      machineDecision: resolution.machineDecision,
      effectiveDecision: overrideDecision,
      sourceRunId: resolution.sourceRunId,
    });

    // 恢复裁决时的 durable output — decision 必须与 resolution 记录的机器判定一致
    const output = await this.recoverIntentOutput(taskId, resolution.sourceRunId, resolution.machineDecision);
    const currentInput = await this.resolveCurrentArtificerInput(leasedTask);
    if (output.sourceArtificerArtifactId !== currentInput.artifactId) {
      this.emitEvent('owner_resolution_stale_input', taskId, {
        resolutionId: resolution.resolutionId,
        sourceRunId: resolution.sourceRunId,
        resolutionArtifactId: output.sourceArtificerArtifactId,
        currentArtifactId: currentInput.artifactId,
        nextAction: 'formal_upstream_revision_required_before_owner_resolution',
      });
      throw new PDRuntimeError('execution_failed', 'owner_resolution_input_stale');
    }

    // SPEC §20 纵深防御: 确定性对抗门失败不允许 approved override (capability
    // 层已挡一道;此处防事实漂移窗口)。
    if (overrideDecision === 'approved'
      && isEvaluatorOutputV2(output)
      && output.adversarialResult
      && output.adversarialResult.passed === false) {
      this.emitEvent('owner_resolution_rejected_by_policy', taskId, {
        resolutionId: resolution.resolutionId,
        reason: 'deterministic_hard_gate_failed',
        nextAction: 'owner_may_choose_revise_once_or_reject_current',
      });
      throw new PDRuntimeError(
        'input_invalid',
        `Owner accept_current refused for task ${taskId}: deterministic adversarial gate failed (owner cannot override hard safety)`,
      );
    }

    const artifactId = resolution.sourceArtifactId;
    const contextHash = `owner-override-${resolution.resolutionId}`;
    // rule assembly 输入由 durable lineage 重建 (与 intent resume 相同)
    const assemblySourceId = output.sourceArtificerArtifactId ?? null;
    let artificerContent: string | null = null;
    if (assemblySourceId) {
      try {
        const rec = await this.artifactStore.getArtifactById(assemblySourceId);
        artificerContent = rec?.contentJson ?? null;
      } catch {
        artificerContent = null;
      }
    }
    const effectResult = await this.applyEvaluatorDecisionEffects({
      taskId,
      runId: resolution.sourceRunId,
      finalOutput: output,
      task: leasedTask,
      artifactId,
      contextHash,
      sourceArtificerArtifactId: assemblySourceId,
      ruleAssemblyInput: { artificerArtifact: artificerContent, sourceArtificerArtifactId: assemblySourceId },
      decisionOverride: overrideDecision === 'approved' ? 'approved' : 'rejected',
    });
    if (effectResult.kind === 'human_review') {
      // P0 评审修复: 与 rollout 对称——override 驱动的 effects 落入 recovery
      // NHR 时,Owner 裁决已被执行,resolution 标 applied (否则 pending 残留
      // + Recover guard 拒绝 = 死胡同)。applied 后 Recover 放行,resume 门
      // 确定性重放。
      await markOwnerResolutionApplied({
        updateDiagnosticJson: (tid: string, json: string) => this.stateManager.updateTaskDiagnosticJson(tid, json),
        getTask: (tid: string) => this.stateManager.getTask(tid),
        taskId,
        resolutionId: resolution.resolutionId,
        appliedAt: new Date().toISOString(),
      });
      return effectResult.result;
    }
    await this.markCompletionIntentAppliedOrThrow(taskId);
    await markOwnerResolutionApplied({
      updateDiagnosticJson: (tid: string, json: string) => this.stateManager.updateTaskDiagnosticJson(tid, json),
      getTask: (tid: string) => this.stateManager.getTask(tid),
      taskId,
      resolutionId: resolution.resolutionId,
      appliedAt: new Date().toISOString(),
    });
    const resultRef = `${this.config.resultRefPrefix}://${resolution.sourceRunId}`;
    try {
      await this.markSucceededFenced(taskId, resultRef);
    } catch (stateErr) {
      this.emitEvent('mark_succeeded_failed', taskId, {
        taskId,
        runId: resolution.sourceRunId,
        errorMessage: stateErr instanceof Error ? stateErr.message : String(stateErr),
      });
      throw stateErr;
    }
    this.emitEvent('task_succeeded', taskId, {
      attemptCount: leasedTask.attemptCount,
      resultRef,
      evaluationDecision: output.evaluation.decision,
      evaluationScore: output.evaluation.score,
      ruleArtifactId: effectResult.ruleArtifactId,
      ownerResolutionApplied: resolution.resolutionId,
      effectiveDecision: overrideDecision,
    });
    return {
      status: 'succeeded',
      taskId,
      runId: resolution.sourceRunId,
      artifactId,
      resultRef,
      contextHash,
      output,
      attemptCount: leasedTask.attemptCount,
    };
  }

  /**
   * 从 runs 表恢复 intent 落库前已持久化的 validated output,并交叉核对
   * decision 与 intent 一致 (authority 记录一致性)。intent 的存在保证
   * updateRunOutput 曾成功;缺失/损坏/漂移 = 存储腐坏 → fail loud。
   */
  private async recoverIntentOutput(
    taskId: string,
    sourceRunId: string,
    expectedDecision: RunnerDecision,
  ): Promise<EvaluatorOutputV1> {
    const runs = await this.stateManager.getRunsByTask(taskId);
    const run = runs.find((r) => r.runId === sourceRunId);
    const raw = run?.outputPayload;
    if (typeof raw !== 'string' || raw.length === 0) {
      throw new PDRuntimeError('storage_unavailable', `completion intent output unrecoverable: run ${sourceRunId} of task ${taskId} has no outputPayload`);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new PDRuntimeError('storage_unavailable', `completion intent output unrecoverable: run ${sourceRunId} of task ${taskId} has unparseable outputPayload`);
    }
    if (typeof parsed !== 'object' || parsed === null) {
      throw new PDRuntimeError('storage_unavailable', `completion intent output unrecoverable: run ${sourceRunId} of task ${taskId} payload is not an object`);
    }
    if (Object.hasOwn(parsed, 'adversarialResult') && !isEvaluatorOutputV2(parsed)) {
      throw new PDRuntimeError('storage_unavailable', `completion intent output unrecoverable: run ${sourceRunId} of task ${taskId} has malformed adversarial replay evidence`);
    }
    // runtime-contract-exempt: ERR-001 field access on object-guarded unknown; the decision value is typeof-checked immediately below and must equal the durable intent's decision
    const {evaluation} = (parsed as Record<string, unknown>);
    const decision = typeof evaluation === 'object' && evaluation !== null
      // runtime-contract-exempt: ERR-001 same object-guarded field access pattern as above; value compared against the expected decision, never trusted
      ? (evaluation as Record<string, unknown>).decision
      : undefined;
    if (decision !== expectedDecision) {
      throw new PDRuntimeError('storage_unavailable', `completion intent output unrecoverable: run ${sourceRunId} of task ${taskId} decision '${String(decision)}' does not match intent '${expectedDecision}'`);
    }
    // runtime-contract-exempt: ERR-001 output passed the full validate pipeline before persistence (run() trust boundary); this cast only narrows stored-not-fresh data whose decision was cross-checked above
    return parsed as EvaluatorOutputV1;
  }

  /**
   * PRI-509: Seed an artificer repair task or mark the evaluator task
   * needs_human_review when max iterations (2) are reached.
   *
   * Returns:
   *   - { kind: 'repair_seeded', taskId } — a new artificer repair task was created.
   *   - { kind: 'max_iterations_reached' } — task marked needs_human_review (fail loud).
   *
   * Trust boundary (rc-1, rc-2): evaluator output is already validated by
   * validateOutput before succeedTask is called. requiredChanges / concerns
   * are typed as readonly string[] on EvaluatorEvaluation, so element-level
   * re-validation is not required here (rc-4 N/A — not unknown at this point).
   */
  /**
   * Round-2 R2 (Owner 指令 2026-09-08): 从 durable 证据派生本 verdict 的治理
   * 效果。fresh 与 resume 调用同一派生 —— 输入全部是 durable 事实:
   *   - output: intent 落库前已由 executeDeterministicReplay 持久化的
   *     adversarialResult（resume 时 recoverIntentOutput 从 run.outputPayload
   *     恢复同一对象）;
   *   - sourceArtificerArtifactId → durable 工件的 requiresContextVersion;
   *   - priorRepairIteration → durable dependency repairPayload。
   * record 只持久化本函数的结论，不做判断 (指令要求: 禁止把复杂判断逻辑
   * 塞进 recordCompletionOrThrow)。返回 undefined = governance_transition
   * (正常效果由 applyEvaluatorDecisionEffects 执行,无需特判)。
   *
   * fresh 路径的 diagnosticReplayEvidence 仅用于验证"重放确实执行过"这一
   * 控制流事实 (P1 provenance); resume 路径不传时, 以 durable adversarialResult
   * 的形态 (passed === false 且 failedCases 非空) 为等价判据 —— intent 存在
   * 本身即证明 fresh 侧重放已执行并持久化。
   */
  /**
   * Round-2 R2: 读取当前 durable completion intent (pending 或 applied 均可读 —
   * applied 意味着效果已 materialize, 读侧只用于一致性核对, 不会改变路由)。
   * 解析失败/缺 intent 返回 null — 出界判定回退到 fresh 快路径判定
   * (fail-closed, 绝不因读不到 intent 而静默 seed)。
   */
  private async readPendingOrAppliedCompletionIntent(
    taskId: string,
  ): Promise<PITaskMetadata['completionIntent'] | null> {
    try {
      const raw = await this.stateManager.getTask(taskId);
      if (!raw) return null;
      const piTask = hydratePITaskRecord(raw);
      return piTask?.completionIntent ?? null;
    } catch (err) {
      this.emitEvent('completion_intent_read_failed', taskId, {
        errorMessage: err instanceof Error ? err.message : String(err),
        nextAction: 'out_of_scope_disposition_falls_back_to_fresh_path_derivation',
      });
      return null;
    }
  }

  private async deriveGovernanceEffect(
    evaluatorTaskId: string,
    ctx: {
      output: EvaluatorOutputV1;
      /** PRI-843: whether formation evidence was actually injected into the prompt. */
      formationContextPresent: boolean;
    },
  ): Promise<{ selectedEffect?: 'needs_human_review'; effectReasonCode?: string } | undefined> {
    // ── PRI-843: Principle↔Pain mismatch → Owner review ──
    if (ctx.formationContextPresent && hasPrinciplePainMismatchFinding(ctx.output)) {
      this.emitEvent('governance_effect_principle_pain_mismatch_selected', evaluatorTaskId, {
        nextAction: 'owner_decision_required_principle_pain_mismatch',
      });
      return {
        selectedEffect: 'needs_human_review',
        effectReasonCode: HUMAN_REVIEW_REASON.principlePainMismatch,
      };
    }
    return undefined;
  }

  private async maybeSeedArtificerRepair(
    evaluatorTaskId: string,
    ctx: {
      runId: string;
      output: EvaluatorOutputV1;
      sourceArtificerArtifactId: string | null;
      diagnosticReplayEvidence?: { ran: true; passed: boolean; failedCaseCount: number } | undefined;
    },
  ): Promise<
    | { kind: 'repair_seeded'; taskId: string }
    | { kind: 'max_iterations_reached'; detail: 'budget_exhausted' | 'seed_failed' | 'test_out_of_scope' }
  > {
    return maybeSeedArtificerRepairHelper(
      {
        stateManager: this.stateManager,
        repairTaskSeeder: this.repairTaskSeeder,
        readPendingOrAppliedCompletionIntent: async (id) => (await this.readPendingOrAppliedCompletionIntent(id)) ?? null,
        emitEvent: (event, id, payload) => this.emitEvent(event, id, payload),
      },
      evaluatorTaskId,
      ctx,
    );
  }

  /**
   * Re-inject taskId if stripped by stripLineageFields (PRI-272 / ERR-008).
   * Only fill when absent via Object.hasOwn — present-but-falsy values
   * must reach validation and fail loud (Runtime Contract Rule 3).
   *
   * generatedAt override is handled by the base class — subclasses must call
   * super.postFetchTransform() to inherit it.
   */
  protected override postFetchTransform(taskId: string, untrustedOutput: unknown, _context: EvaluatorContext): void {
    super.postFetchTransform(taskId, untrustedOutput, _context);
    // Shared lineage echo gate (PRI-541). sourceArtificerArtifactId is
    // nullable (rule-plan candidates with no artificer predecessor): when
    // null there is no authoritative value, so only taskId is enforced.
    // This runs BEFORE checkLineageIntegrity, so a reconciled echo no longer
    // triggers the lineage_integrity_violation telemetry.
    const topFields = [{ field: 'taskId', authoritativeValue: taskId }];
    const traceFields = [] as { field: string; authoritativeValue: string }[];
    if (_context.sourceArtificerArtifactId !== null) {
      topFields.push({ field: 'sourceArtificerArtifactId', authoritativeValue: _context.sourceArtificerArtifactId });
      traceFields.push({ field: 'artificerArtifactId', authoritativeValue: _context.sourceArtificerArtifactId });
    }
    const correctedFields = reconcileLineageEcho(untrustedOutput, {
      topFields,
      ...(traceFields.length > 0 ? { trace: { traceField: 'sourceTrace', fields: traceFields } } : {}),
    });
    if (correctedFields.length > 0) {
      this.emitEvent('lineage_echo_corrected', taskId, { correctedFields });
    }
  }

  protected override emitSuccessTelemetry(taskId: string, output: EvaluatorOutputV1): void {
    this.emitEvent('decision_recorded', taskId, {
      evaluationDecision: output.evaluation.decision,
      evaluationScore: output.evaluation.score,
    });
  }

  /**
   * Check lineage strip contract after validation passes.
   * Validates sourceTrace.scribeArtifactId consistency (ERR-004, ERR-008).
   */
  protected override checkLineageIntegrity(taskId: string, output: EvaluatorOutputV1, _context: EvaluatorContext): void {
    // sourceTrace.artificerArtifactId must match sourceArtificerArtifactId
    if (output.sourceTrace.artificerArtifactId !== output.sourceArtificerArtifactId) {
      this.emitEvent('lineage_integrity_violation', taskId, {
        sourceArtificerArtifactId: output.sourceArtificerArtifactId,
        traceArtificerArtifactId: output.sourceTrace.artificerArtifactId,
        reason: 'sourceArtificerArtifactId_and_sourceTrace_artificerArtifactId_mismatch',
      });
    }
  }

  private async assembleRuleArtifact(args: {
    readonly output: EvaluatorOutputV2;
    readonly taskId: string;
    readonly runId: string;
    readonly assemblyInput: RuleAssemblyInput;
    readonly lineageArtifactIds: readonly string[];
  }): Promise<string | null> {
    return assembleEvaluatorRuleArtifact(
      {
        artifactStore: this.artifactStore,
        stateManager: this.stateManager,
        ledgerIdentity: this.ledgerIdentity,
        resolveLineageArtifactIds: (id) => this.resolveLineageArtifactIds(id),
        emitEvent: (event, id, payload) => this.emitEvent(event, id, payload),
      },
      args,
    );
  }

  private async resolvePrincipleBearerArtifact(
    output: EvaluatorOutputV1,
    taskId: string,
  ): Promise<string | null> {
    return resolvePrincipleBearerArtifactHelper(
      {
        artifactStore: this.artifactStore,
        resolveLineageArtifactIds: (id) => this.resolveLineageArtifactIds(id),
        emitEvent: (event, id, payload) => this.emitEvent(event, id, payload),
      },
      output,
      taskId,
    );
  }
}
