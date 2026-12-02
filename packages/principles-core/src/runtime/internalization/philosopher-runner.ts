/**
 * PhilosopherRunner — Second peer runner for the Internalization Engine (PRI-90).
 *
 * Migrated to extend BasePeerRunner (PRI-new). The shared lease → buildContext →
 * invoke → poll → fetch → validate → succeed/fail pipeline is now in the base
 * class. This file only contains Philosopher-specific logic.
 *
 * Key constraints (ADR-0003):
 *   - Uses PDRuntimeAdapter for all LLM execution (no direct SDK calls)
 *   - Does NOT directly invoke Scribe (host layer enqueues next task)
 *   - No plugin-layer imports (core is infrastructure-agnostic)
 *   - No timer-based scheduling (sleep via setTimeout is polling-only)
 *   - Uses RuntimeStateManager for all state operations
 *
 * Pipeline:
 *   1. acquireLease — isolated try/catch, lease_conflict is non-mutating
 *   2. resolve Dreamer dependency from dependencyTaskIds
 *   3. fetch Dreamer artifact via PIArtifactStore
 *   4. startRun with outputSchemaRef: 'philosopher-output'
 *   5. pollUntilTerminal
 *   6. fetchOutput → validate as unknown → cast to PhilosopherOutputV1
 *   7. updateRunOutput → persist serialized output
 *   8. write PIArtifact → markTaskSucceeded with philosopher:// resultRef
 *
 * @see docs/adr/0003-peer-agent-state-machine-orchestration.md
 * @see BasePeerRunner in runner/base-peer-runner.ts
 */
import type { RunHandle } from '../runtime-protocol.js';
import { RUNTIME_CONTRACT_SCHEMA_VERSION } from '../schema-version.js';
import type { PhilosopherOutputV1, PhilosopherValidator } from './philosopher-output.js';
import type { TaskRecord } from '../task-status.js';
import type { OutputLanguage } from '../language-directive.js';
import { PDRuntimeError, type PDErrorCategory, isPDErrorCategory } from '../error-categories.js';
import { hydratePITaskRecord } from './pitask-metadata.js';
import { PhilosopherPromptBuilder } from './philosopher-prompt-builder.js';
import {
  partitionDiagnosisEvidenceByVisibility,
  resolveDiagnosisDependency,
  stripStrategicDiagnosisKeys,
} from './formation-context.js';
import type { FormationTaskView } from './formation-context.js';
import {
  denyAllSourceMaterialAuthorization,
  type SourceMaterialAuthorizationPort,
} from '../source-material-authorization.js';
import {
  assertArtifactEvidenceAuthorized,
  collectArtifactEvidenceSourceRefs,
} from './source-authorization-boundary.js';
import { isIntentAnchoringEnabled } from '../config/pd-config-feature-flags.js';
import type { EffectivePdConfig } from '../config/pd-config-types.js';
import { reconcileLineageEcho } from './peer-runner-contracts.js';
import { BasePeerRunner } from '../runner/base-peer-runner.js';
import type {
  PeerRunnerOptions,
  PeerRunnerDeps,
  PeerRunnerResult,
  PeerRunnerValidationResult,
} from '../runner/peer-runner-types.js';

// ── Philosopher-specific context ──────────────────────────────────────────────

/** Context built by PhilosopherRunner.buildContext() and consumed by invokeRuntime(). */
interface PhilosopherContext {
  readonly contextHash: string;
  readonly dreamerArtifact: string;
  readonly sourceDreamerArtifactId: string;
  /**
   * SIA v1.2 (TECH §6.2): the Stage A/C diagnosis the formation came from.
   * Absent when the diagnostic stage is not reachable — the prompt then keeps
   * its pre-SIA shape and the degradation is emitted as an event (rc-9).
   */
  readonly diagnosisArtifactId?: string;
  readonly diagnosisArtifact?: string;
  /**
   * Non-null when a succeeded diagnostic dependency existed on the dreamer
   * chain, yet its persisted artifact was missing/purged — authorization of
   * upstream source evidence cannot be verified (fail closed before startRun).
   */
  readonly diagnosisAuthorizationUnverifiableReason?: string;
}

// ── Result Types (backward-compatible exports) ───────────────────────────────

export type PhilosopherRunnerResultStatus = 'succeeded' | 'failed' | 'retried';

export interface PhilosopherRunnerResult {
  readonly status: PhilosopherRunnerResultStatus;
  readonly taskId: string;
  readonly runId?: string;
  readonly artifactId?: string;
  readonly resultRef?: string;
  readonly contextHash?: string;
  readonly output?: PhilosopherOutputV1;
  readonly errorCategory?: PDErrorCategory;
  readonly failureReason?: string;
  readonly attemptCount: number;
}

// ── Constructor Options (backward-compatible exports) ────────────────────────

export interface PhilosopherRunnerOptions extends PeerRunnerOptions {
  /**
   * P1-2: `intent_engineering` must gate what reaches the Philosopher prompt,
   * so the runner owns the read exactly like the Scribe does.
   */
  readonly effectiveConfig?: EffectivePdConfig;
}

export interface ResolvedPhilosopherRunnerOptions {
  readonly pollIntervalMs: number;
  readonly timeoutMs: number;
  readonly defaultMaxAttempts: number;
  readonly owner: string;
  readonly runtimeKind: string;
  readonly agentId: string;
  /**
   * Owner's preferred language for principle candidate fields (PRI-336/PRI-714).
   * Forwarded to PhilosopherPromptBuilder so thesis/principleCandidate fields
   * follow the owner's language. Undefined = no directive (backward compatible).
   */
  readonly outputLanguage?: OutputLanguage;
  /** Whether to inject CORE_PRINCIPLES into the philosopher prompt (default: true). */
  readonly coreGrounding: boolean;
}

export const DEFAULT_PHILOSOPHER_RUNNER_OPTIONS: Readonly<Omit<ResolvedPhilosopherRunnerOptions, 'owner' | 'runtimeKind'>> = {
  pollIntervalMs: 5_000,
  timeoutMs: 300_000,
  defaultMaxAttempts: 3,
  agentId: 'philosopher',
  coreGrounding: true,
} as const;

export function resolvePhilosopherRunnerOptions(options: PhilosopherRunnerOptions): ResolvedPhilosopherRunnerOptions {
  return {
    pollIntervalMs: options.pollIntervalMs ?? DEFAULT_PHILOSOPHER_RUNNER_OPTIONS.pollIntervalMs,
    timeoutMs: options.timeoutMs ?? DEFAULT_PHILOSOPHER_RUNNER_OPTIONS.timeoutMs,
    defaultMaxAttempts: options.defaultMaxAttempts ?? DEFAULT_PHILOSOPHER_RUNNER_OPTIONS.defaultMaxAttempts,
    owner: options.owner,
    runtimeKind: options.runtimeKind,
    outputLanguage: options.outputLanguage,
    agentId: options.agentId ?? DEFAULT_PHILOSOPHER_RUNNER_OPTIONS.agentId,
    coreGrounding: options.coreGrounding ?? DEFAULT_PHILOSOPHER_RUNNER_OPTIONS.coreGrounding,
  };
}

// ── Dependencies (backward-compatible; extends PeerRunnerDeps) ───────────────

export interface PhilosopherRunnerDeps extends PeerRunnerDeps {
  readonly validator: PhilosopherValidator;
  /**
   * Step 3 (Exp-2): model-boundary authorization re-verification port
   * (PRI-1283 R2). Absent defaults to fail-closed `denyAllSourceMaterialAuthorization`
   * for consent-governed sourceRefs.
   */
  readonly sourceMaterialAuthorization?: SourceMaterialAuthorizationPort;
}

// ── PhilosopherRunner ────────────────────────────────────────────────────────

export class PhilosopherRunner extends BasePeerRunner<PhilosopherContext, PhilosopherOutputV1> {
  private readonly validator: PhilosopherValidator;
  private readonly sourceMaterialAuthorization: SourceMaterialAuthorizationPort;

  constructor(deps: PhilosopherRunnerDeps, options: PhilosopherRunnerOptions) {
    super(deps, options, {
      runnerName: 'philosopher',
      expectedTaskKind: 'philosopher',
      defaultAgentId: 'philosopher',
      resultRefPrefix: 'philosopher',
      // P1-2: same flag plumbing as the other peers — the runner resolves
      // `intent_engineering` itself instead of relying on a prompt builder.
      effectiveConfig: options.effectiveConfig,
    });
    this.validator = deps.validator;
    this.sourceMaterialAuthorization = deps.sourceMaterialAuthorization ?? denyAllSourceMaterialAuthorization;
  }

  // ── Abstract implementations ───────────────────────────────────────────────

  // eslint-disable-next-line @typescript-eslint/class-methods-use-this
  get permanentErrorCategories(): ReadonlySet<PDErrorCategory> {
    return new Set(['storage_unavailable', 'workspace_invalid', 'capability_missing', 'cancelled', 'input_invalid']);
  }

  async buildContext(taskId: string): Promise<PhilosopherContext> {
    const task = await this.stateManager.getTask(taskId);
    if (!task) {
      throw new PDRuntimeError('input_invalid', `Task ${taskId} not found`);
    }

    const piTask = hydratePITaskRecord(task);
    const deps = piTask?.dependencyTaskIds ?? [];

    if (deps.length === 0) {
      throw new PDRuntimeError('input_invalid', 'Dreamer dependency artifact not found');
    }

    for (const depId of deps) {
      const depTask = await this.stateManager.getTask(depId);
      if (!depTask) continue;
      if (depTask.status !== 'succeeded') {
        this.emitEvent('dependency_not_succeeded', taskId, {
          depTaskId: depId,
          depStatus: depTask.status,
        });
        continue;
      }

      const depPiTask = hydratePITaskRecord(depTask);
      const artifacts = await this.artifactStore.listBySourceTaskId(depId);
      if (artifacts.length > 0) {
        const [firstArtifact] = artifacts;
        if (!firstArtifact) continue;
        const artifactRef = depPiTask?.outputArtifactRefs?.[0]?.ref ?? `pi-artifact://${depId}`;
        // SIA v1.2 (TECH §6.2): the Philosopher must see the same Stage A
        // strategic basis the Scribe will use. The diagnosis is reachable only
        // through the dreamer's dependency set — a peer-runner task may not
        // declare a diagnostician-stage dependency (validateInternalizationGraph
        // rejects that edge), so this resolves the existing chain instead of
        // adding a dependency at every seeding entry point.
        const diagnosis = await this.resolveDiagnosisArtifact(firstArtifact.sourceTaskId, taskId);
        const contextRefs = diagnosis.status !== 'ok'
          ? [artifactRef]
          : [artifactRef, diagnosis.artifactId];
        return {
          contextHash: BasePeerRunner.hashContextRefs(contextRefs),
          dreamerArtifact: firstArtifact.contentJson,
          sourceDreamerArtifactId: firstArtifact.artifactId,
          ...(diagnosis.status === 'ok'
            ? { diagnosisArtifactId: diagnosis.artifactId, diagnosisArtifact: diagnosis.contentJson }
            : diagnosis.status === 'purged_or_missing'
              ? { diagnosisAuthorizationUnverifiableReason: diagnosis.reason }
              : {}),
        };
      }
    }

    throw new PDRuntimeError('input_invalid', 'Dreamer dependency artifact not found');
  }

  /**
   * SIA v1.2: resolve the diagnostic artifact that started this formation.
   * Never throws — a missing diagnosis degrades to "no strategic context" with
   * an observable event (rc-9), never a fabricated one.
   */
  private async resolveDiagnosisArtifact(
    dreamerTaskId: string,
    taskId: string,
  ): Promise<
    | { readonly status: 'ok'; readonly artifactId: string; readonly contentJson: string }
    | { readonly status: 'purged_or_missing'; readonly reason: string }
    | { readonly status: 'no_stage' }
  > {
    const dreamerTask = await this.lookupFormationTask(dreamerTaskId);
    if (!dreamerTask) {
      this.emitEvent('diagnosis_unavailable', taskId, {
        reason: 'dreamer_task_unresolvable',
        dreamerTaskId,
        nextAction: 'Inspect the dreamer lineage; the Philosopher ran without the Stage A strategic basis.',
      });
      return { status: 'no_stage' };
    }
    const diagnosisDep = await resolveDiagnosisDependency(dreamerTask, (id) => this.lookupFormationTask(id));
    if (!diagnosisDep) {
      this.emitEvent('diagnosis_unavailable', taskId, {
        reason: 'no_diagnostic_stage_among_dreamer_dependencies',
        dreamerTaskId,
        nextAction: 'Inspect the seeded chain; the Philosopher ran without the Stage A strategic basis.',
      });
      return { status: 'no_stage' };
    }
    const artifacts = await this.artifactStore.listBySourceTaskId(diagnosisDep.taskId);
    const [artifact] = artifacts;
    if (!artifact) {
      this.emitEvent('diagnosis_unavailable', taskId, {
        reason: 'diagnosis_artifact_missing',
        diagnosisTaskId: diagnosisDep.taskId,
        diagnosisStage: diagnosisDep.taskKind,
        nextAction: 'Repair the diagnosis artifact and re-run the Philosopher; no strategic basis was available.',
      });
      return {
        status: 'purged_or_missing',
        reason: `diagnosis artifact for succeeded stage ${diagnosisDep.taskKind} (${diagnosisDep.taskId}) is missing or purged`,
      };
    }
    return { status: 'ok', artifactId: artifact.artifactId, contentJson: artifact.contentJson };
  }

  /** Narrow task view for diagnosis resolution (phase identity lives on the task row). */
  private async lookupFormationTask(taskId: string): Promise<FormationTaskView | null> {
    const task = await this.stateManager.getTask(taskId);
    if (!task) return null;
    return {
      taskKind: task.taskKind,
      status: task.status,
      dependencyTaskIds: hydratePITaskRecord(task)?.dependencyTaskIds ?? [],
    };
  }

  async invokeRuntime(taskId: string, context: PhilosopherContext): Promise<RunHandle> {
    const {coreGrounding, outputLanguage} = this.resolvedOptions;

    if (context.diagnosisAuthorizationUnverifiableReason !== undefined) {
      throw new PDRuntimeError(
        'input_invalid',
        `source_authorization_unverifiable: ${context.diagnosisAuthorizationUnverifiableReason}; Philosopher model input for task ${taskId} is blocked.`,
      );
    }

    let parsedDreamerArtifact: unknown;
    try {
      parsedDreamerArtifact = JSON.parse(context.dreamerArtifact);
    } catch {
      parsedDreamerArtifact = context.dreamerArtifact;
    }

    let parsedDiagnosisArtifact: unknown;
    if (context.diagnosisArtifact !== undefined) {
      try {
        parsedDiagnosisArtifact = JSON.parse(context.diagnosisArtifact);
      } catch {
        // Fail closed: raw unparseable diagnosis JSON cannot be checked by
        // assertArtifactEvidenceAuthorized and must not reach the LLM.
        throw new PDRuntimeError(
          'input_invalid',
          `source_authorization_unverifiable: diagnosis artifact ${context.diagnosisArtifactId ?? 'unknown'} contains unparseable JSON; Philosopher model input for task ${taskId} is blocked.`,
        );
      }
      // P1-2: with `intent_engineering` off the strategic half of Stage A's
      // artifact must not reach the Philosopher prompt; root cause / evidence /
      // recommendations are preserved.
      if (!isIntentAnchoringEnabled(this.config.effectiveConfig)) {
        parsedDiagnosisArtifact = stripStrategicDiagnosisKeys(parsedDiagnosisArtifact);
      }
    }

    // Step 3 (Exp-2): model-boundary authorization re-verification before LLM invocation.
    assertArtifactEvidenceAuthorized({
      stage: 'philosopher',
      taskId,
      evidenceSourceRefs: collectArtifactEvidenceSourceRefs({
        diagnosisContent: parsedDiagnosisArtifact,
        dreamerContent: parsedDreamerArtifact,
      }),
      port: this.sourceMaterialAuthorization,
    });

    const evidenceTimeline = partitionDiagnosisEvidenceByVisibility(parsedDiagnosisArtifact);
    const builder = new PhilosopherPromptBuilder({ coreGrounding, outputLanguage });
    const { message, systemPrompt } = builder.buildPrompt({
      taskId,
      contextHash: context.contextHash,
      dreamerArtifact: parsedDreamerArtifact,
      sourceDreamerArtifactId: context.sourceDreamerArtifactId,
      ...(context.diagnosisArtifact !== undefined ? { diagnosisArtifact: parsedDiagnosisArtifact } : {}),
      ...(evidenceTimeline !== undefined ? { evidenceTimeline } : {}),
      coreGrounding,
      outputLanguage,
    });

    return this.runtimeAdapter.startRun({
      agentSpec: { agentId: this.resolvedOptions.agentId, schemaVersion: RUNTIME_CONTRACT_SCHEMA_VERSION },
      taskRef: { taskId },
      inputPayload: message,
      contextItems: [],
      outputSchemaRef: 'philosopher-output',
      timeoutMs: this.resolvedOptions.timeoutMs,
      systemPrompt,
    });
  }

  async validateOutput(output: unknown, taskId: string): Promise<PeerRunnerValidationResult> {
    const result = await this.validator.validate(output, taskId);

    // Trust-boundary: validator is an injected dependency returning `string | undefined`
    // for errorCategory. We must not `as`-cast; validate at runtime (ERR-001, ERR-005).
    const rawCategory = result.errorCategory;
    let errorCategory: PDErrorCategory | undefined;
    if (rawCategory == null) {
      errorCategory = undefined;
    } else if (isPDErrorCategory(rawCategory)) {
      errorCategory = rawCategory;
    } else {
      // Invalid errorCategory from validator — fail loud, do not pass through
      return {
        valid: false,
        errors: [...result.errors, `invalid errorCategory: ${rawCategory}`],
        errorCategory: 'output_invalid',
      };
    }

    return {
      valid: result.valid,
      errors: result.errors,
      errorCategory,
    };
  }

  // eslint-disable-next-line @typescript-eslint/max-params
  async succeedTask(
    taskId: string,
    runId: string,
    output: PhilosopherOutputV1,
    task: TaskRecord,
    contextHash: string,
    context: PhilosopherContext,
  ): Promise<PeerRunnerResult<PhilosopherOutputV1>> {
    // Lineage consistency: sourceDreamerArtifactId must match buildContext result (ERR-004).
    if (output.sourceDreamerArtifactId !== context.sourceDreamerArtifactId) {
      throw new PDRuntimeError(
        'output_invalid',
        `sourceDreamerArtifactId mismatch: expected ${context.sourceDreamerArtifactId}, got ${output.sourceDreamerArtifactId}`,
      );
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

    // Mark task succeeded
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
      principleTitle: output.principleCandidate.title,
    });

    return {
      status: 'succeeded',
      taskId,
      runId,
      artifactId,
      resultRef,
      contextHash,
      output,
      attemptCount: task.attemptCount,
    };
  }

  // ── Optional hooks ─────────────────────────────────────────────────────────

  /**
   * Re-inject taskId if stripped by stripLineageFields (PRI-272 / ERR-008).
   * Only fill when absent via Object.hasOwn — present-but-falsy values
   * must reach validation and fail loud (Runtime Contract Rule 3).
   *
   * The generatedAt override is handled by the base class via
   * super.postFetchTransform().
   */
  protected override postFetchTransform(taskId: string, untrustedOutput: unknown, _context: PhilosopherContext): void {
    super.postFetchTransform(taskId, untrustedOutput, _context);
    // Shared lineage echo gate (PRI-541): a truncated/altered echo of the
    // dreamer artifact ID previously failed succeedTask lineage validation
    // as output_invalid (permanent, no retry) — now reconciled from the
    // authoritative context value before validation, with telemetry (rc-9).
    const correctedFields = reconcileLineageEcho(untrustedOutput, {
      topFields: [
        { field: 'taskId', authoritativeValue: taskId },
        { field: 'sourceDreamerArtifactId', authoritativeValue: _context.sourceDreamerArtifactId },
      ],
    });
    if (correctedFields.length > 0) {
      this.emitEvent('lineage_echo_corrected', taskId, { correctedFields });
    }
  }

  protected override emitSuccessTelemetry(taskId: string, output: PhilosopherOutputV1): void {
    this.emitEvent('principle_candidate_generated', taskId, {
      principleTitle: output.principleCandidate.title,
      confidence: output.principleCandidate.confidence,
    });
  }
}
