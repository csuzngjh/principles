import type { RuntimeStateManager } from '../store/runtime-state-manager.js';
import type {
  PDRuntimeAdapter,
  RunHandle,
  RunStatus,
  StartRunInput,
} from '../runtime-protocol.js';
import type { PeerRunnerTelemetryEmitter } from '../runner/peer-runner-types.js';
import type { RolloutReviewerModelOutput, RolloutReviewerOutputV1, RolloutReviewerSourceTrace, RolloutReviewerValidator, RolloutReviewMode } from './rollout-reviewer-output.js';
import type { PIArtifactStore } from './pi-artifact.js';
import type { TaskRecord } from '../task-status.js';
import { leaseFenceOf, type LeaseFence } from '../store/lifecycle/lease-fence.js';
import { resolveExecutionTiming } from '../config/execution-timing.js';
import { LeaseHeartbeat } from '../store/lifecycle/lease-heartbeat.js';
import type { VerdictAuthority } from '../store/lifecycle/verdict-authority.js';
import { settleVerdict } from './verdict-completion.js';
import type { PIArtifactRecord } from './pi-artifact.js';
import { PDRuntimeError, type PDErrorCategory } from '../error-categories.js';
import { RUNTIME_CONTRACT_SCHEMA_VERSION } from '../schema-version.js';
import type { TelemetryEvent } from '../../telemetry-event.js';
import { hydratePITaskRecord, createPITaskDiagnosticJson, mergePITaskMetadata, hasConsumedRevisionCause, type PITaskMetadata, type RolloutRevisionPayload, type RunnerDecision, type HumanReviewContext } from './pitask-metadata.js';
import {
  planOwnerVerdictOverrideResume,
  canonicalHumanReviewReasonCode,
  computeArtifactContentHash,
  type OwnerOverrideResumePlan,
} from './owner-review.js';
import { RunnerPhase } from '../runner/runner-phase.js';
import { RolloutReviewerPromptBuilder } from './rollout-reviewer-prompt-builder.js';
import type { PITaskRecord } from './peer-runner-contracts.js';
import { checkRuleActivationContent } from './rule-activation-contract.js';
import type { OutputLanguage } from '../language-directive.js';
// PRI-1301 (SPEC-PD-PIPELINE-SPINE-001 去重收编): 修订目标解析的唯一权威
// 实现 — 与 Owner revise_once 路由 (owner-resolution-service) 同一来源。
// 本 runner 此前的私有 resolveRevisionTarget 副本已删除; 私有副本声明过
// `viaArtifactId`, 但全历史从未赋值 (恒走 `?? ctx.taskId` fallback), 因此
// 不把该死字段扩进共享公开类型。现有值语义由回归测试钉住
// (rollout-revision-routing-convergence)。
import { resolveRolloutRevisionTarget } from './revision-reopen.js';

export type RolloutReviewerRunnerResultStatus = 'succeeded' | 'failed' | 'retried';

export interface RolloutReviewerRunnerResult {
  readonly status: RolloutReviewerRunnerResultStatus;
  readonly taskId: string;
  readonly runId?: string;
  readonly artifactId?: string;
  readonly resultRef?: string;
  readonly contextHash?: string;
  readonly output?: RolloutReviewerOutputV1;
  readonly errorCategory?: PDErrorCategory;
  readonly terminalReason?: 'max_attempts_exceeded';
  readonly failureReason?: string;
  readonly attemptCount: number;
}

export interface RolloutReviewerRunnerOptions {
  readonly pollIntervalMs?: number;
  readonly timeoutMs?: number;
  readonly defaultMaxAttempts?: number;
  readonly owner: string;
  readonly runtimeKind: string;
  readonly agentId?: string;
  /**
   * Owner's preferred language for review fields (PRI-714). Forwarded to
   * RolloutReviewerPromptBuilder so summary/requiredChanges/rolloutRisks/
   * safetyChecks follow the owner's language. Undefined = no directive
   * (backward compatible).
   */
  readonly outputLanguage?: OutputLanguage;
}

export interface ResolvedRolloutReviewerRunnerOptions {
  readonly pollIntervalMs: number;
  readonly timeoutMs: number;
  readonly defaultMaxAttempts: number;
  readonly owner: string;
  readonly runtimeKind: string;
  readonly agentId: string;
  /** Owner's preferred language for review fields (PRI-714). Undefined = no directive. */
  readonly outputLanguage?: OutputLanguage;
}

const DEFAULT_ROLLOUT_REVIEWER_RUNNER_OPTIONS: Readonly<Omit<ResolvedRolloutReviewerRunnerOptions, 'owner' | 'runtimeKind'>> = {
  pollIntervalMs: 5_000,
  timeoutMs: 300_000,
  defaultMaxAttempts: 3,
  agentId: 'rollout_reviewer',
} as const;

export function resolveRolloutReviewerRunnerOptions(options: RolloutReviewerRunnerOptions): ResolvedRolloutReviewerRunnerOptions {
  return {
    pollIntervalMs: options.pollIntervalMs ?? DEFAULT_ROLLOUT_REVIEWER_RUNNER_OPTIONS.pollIntervalMs,
    timeoutMs: options.timeoutMs ?? DEFAULT_ROLLOUT_REVIEWER_RUNNER_OPTIONS.timeoutMs,
    defaultMaxAttempts: options.defaultMaxAttempts ?? DEFAULT_ROLLOUT_REVIEWER_RUNNER_OPTIONS.defaultMaxAttempts,
    owner: options.owner,
    runtimeKind: options.runtimeKind,
    agentId: options.agentId ?? DEFAULT_ROLLOUT_REVIEWER_RUNNER_OPTIONS.agentId,
    outputLanguage: options.outputLanguage,
  };
}

export interface RolloutReviewerRunnerDeps {
  readonly stateManager: RuntimeStateManager;
  readonly runtimeAdapter: PDRuntimeAdapter;
  /**
   * PRI-1293 Phase 2B: 与其余五种 Peer Runner 对齐的遥测窄端口 (本 runner
   * 只调用 emitTelemetry)。此前声明为具体 StoreEventEmitter 类, 使
   * workspace-scoped sink (WorkspaceTelemetryEmitter) 无法注入 — 收编进共享
   * 执行器后统一为窄端口 (对既有具体 emitter 调用方完全兼容的结构放宽)。
   */
  readonly eventEmitter: PeerRunnerTelemetryEmitter;
  readonly validator: RolloutReviewerValidator;
  readonly artifactStore: PIArtifactStore;
  /**
   * P0-F (INV-06): approve_rollout → 自动 activation policy dispatch。
   * 核心 runner 保持纯编排 (架构边界,同 PRI-509 seeder 模式); 由 host
   * (auto-consumer / run-once) 注入真实的 ActivationDispatcher 调用。
   * 未注入 → 显式 degraded 事件 (rc-9), 不静默跳过。
   */
  readonly dispatchActivation?: (input: RolloutAutoDispatchInput) => Promise<RolloutAutoDispatchOutcome>;
  /**
   * P0-E (INV-04): needs_revision → reopen 最近可修复 stage (scribe/artificer)。
   * 未注入 → needs_human_review (Owner 注意队列, 不入 approval)。
   */
  readonly reopenRevisionTarget?: (input: RolloutRevisionRoutingInput) => Promise<{ ok: boolean; reason: string; reopenedTaskId?: string }>;
}

/** approve_rollout 自动 dispatch 的输入 (host 负责接线 ActivationDispatcher) */
export interface RolloutAutoDispatchInput {
  readonly verdictAuthority?: VerdictAuthority;
  /** 被评审且已 validated 的 principle/rule artifact (dispatch 目标) */
  readonly artifactId: string;
  readonly channel: string;
  readonly confidence?: number;
  readonly rolloutTaskId: string;
}

export interface RolloutAutoDispatchOutcome {
  readonly decision: string;
  readonly activationId?: string;
  readonly reason?: string;
}

/** needs_revision 修订路由输入 (host 层经 orchestrator 的 revision-reopen 能力实现,注入式) */
export interface RolloutRevisionRoutingInput {
  readonly verdictAuthority?: VerdictAuthority;
  readonly targetTaskId: string;
  readonly targetKind: 'scribe' | 'artificer';
  readonly revisionFeedback: string;
  readonly revisionIteration: number;
  readonly sourceRolloutTaskId: string;
  readonly sourceArtifactId: string;
}

// Do not surface model text, arbitrary JSON keys, or repair prompts in CLI
// output or task events. Paths are taken only from this review contract.
function reviewFailureHint(error: unknown): string {
  if (!(error instanceof PDRuntimeError) || error.category !== 'output_invalid') return '';
  const pack = error.details?.evidencePack;
  if (!pack || typeof pack !== 'object' || !Object.hasOwn(pack,'schemaRef')
    || Reflect.get(pack,'schemaRef') !== 'rollout-reviewer-output') return '';
  const reason: unknown = Reflect.get(pack,'finalFailureReason');
  if (reason !== 'repair_exhausted' && reason !== 'repair_skipped') return '';
  const errors: unknown = Reflect.get(pack,'validationErrors');
  const paths = new Set<string>();
  if (Array.isArray(errors)) {
    for (const entry of errors.slice(0,10)) {
      if (!entry || typeof entry !== 'object' || !Object.hasOwn(entry,'path')) continue;
      const path: unknown = Reflect.get(entry,'path');
      if (typeof path === 'string' && /^\/(?:risks|review(?:\/(?:decision|summary|confidence|requiredChanges|rolloutRisks|safetyChecks))?)(?:\/\d{1,4})?$/.test(path)) {
        paths.add(path);
      }
    }
  }
  return ` ${reason}. Check rollout-reviewer-output fields: ${[...paths].join(', ') || 'review, risks'}.`;
}

interface FailureContext {
  readonly taskId: string;
  readonly task: TaskRecord;
  readonly errorCategory: PDErrorCategory;
  readonly failureReason: string;
}

interface SucceedContext {
  readonly taskId: string;
  readonly runId: string;
  readonly output: RolloutReviewerOutputV1;
  readonly task: TaskRecord;
  readonly contextHash: string;
  /** 被评审的 evaluator artifact (code_chain dispatch 面) — 由 buildContext 解析 */
  readonly sourceEvaluatorArtifactId?: string;
  /** PRI-720 principle semantic mode: 被评审的 scribe principle artifact (reviewed=validated=approved identity) */
  readonly sourceScribeArtifactId?: string;
  /** PRI-720: 本任务的评审契约模式 (缺省 = code_chain) */
  readonly reviewMode?: RolloutReviewMode;
  /** 本 lineage 的 activation channel (路由修订目标 + dispatch 用) */
  readonly channel?: string;
  readonly ownerResolutionId?: string;
}

/**
 * PRI-720: resolves the review contract mode for a rollout task.
 *
 * - code_tool_hook/skill channels and any explicit `full_chain` override run
 *   the legacy code-chain review (byte-compatible).
 * - prompt/defer_archive chains in the STANDARD topology run the principle
 *   semantic review — recognized structurally by a scribe dependency and the
 *   ABSENCE of an evaluator dependency (the graph never creates one there).
 * - A legacy (pre-PRI-720) prompt chain carries an evaluator dep; AC12 forbids
 *   reinterpreting in-flight chains, so it keeps the code-chain contract.
 */
export function resolveRolloutReviewMode(
  channel?: string,
  pipelineMode?: string,
  dependencyTaskKinds?: readonly string[],
): RolloutReviewMode {
  if (pipelineMode === 'full_chain') return 'code_chain';
  if (channel !== 'prompt' && channel !== 'defer_archive') return 'code_chain';
  const kinds = dependencyTaskKinds ?? [];
  const hasEvaluatorDep = kinds.includes('evaluator');
  const hasScribeDep = kinds.includes('scribe');
  return !hasEvaluatorDep && hasScribeDep ? 'principle_semantic' : 'code_chain';
}
interface ValidationErrorContext {
  readonly taskId: string;
  readonly task: TaskRecord;
  readonly errors: readonly string[];
  readonly errorCategory?: string;
}

const ROLLOUT_REVIEWER_PERMANENT_ERROR_CATEGORIES: ReadonlySet<PDErrorCategory> = new Set<PDErrorCategory>([
  'storage_unavailable', 'workspace_invalid', 'capability_missing', 'cancelled', 'input_invalid', 'output_invalid',
]);

export class RolloutReviewerRunner {
  private phase: RunnerPhase = RunnerPhase.Idle;
  private readonly resolvedOptions: ResolvedRolloutReviewerRunnerOptions;
  private readonly stateManager: RuntimeStateManager;
  private readonly runtimeAdapter: PDRuntimeAdapter;
  private readonly eventEmitter: PeerRunnerTelemetryEmitter;
  private readonly validator: RolloutReviewerValidator;
  private readonly artifactStore: PIArtifactStore;

  /** Identity of the acquisition this execution holds (SPEC §5.3). */
  private leaseFence: LeaseFence | null = null;
  private executionRunId: string | null = null;
  private deadline = 0;

  private readonly dispatchActivation?: RolloutReviewerRunnerDeps['dispatchActivation'];
  private readonly reopenRevisionTarget?: RolloutReviewerRunnerDeps['reopenRevisionTarget'];

  constructor(deps: RolloutReviewerRunnerDeps, options: RolloutReviewerRunnerOptions) {
    this.stateManager = deps.stateManager;
    this.runtimeAdapter = deps.runtimeAdapter;
    this.eventEmitter = deps.eventEmitter;
    this.validator = deps.validator;
    this.artifactStore = deps.artifactStore;
    this.dispatchActivation = deps.dispatchActivation;
    this.reopenRevisionTarget = deps.reopenRevisionTarget;
    this.resolvedOptions = resolveRolloutReviewerRunnerOptions(options);
  }

  get currentPhase(): RunnerPhase {
    return this.phase;
  }

  // eslint-disable-next-line @typescript-eslint/max-params -- a post-commit observer cannot invalidate the already committed verdict
  private emitRolloutReviewerEvent(
    eventType: string,
    taskId: string,
    payload: Record<string, unknown>,
    committed = false,
  ): void {
    try {
      this.eventEmitter.emitTelemetry({
        eventType: eventType as TelemetryEvent['eventType'],
        traceId: taskId,
        timestamp: new Date().toISOString(),
        sessionId: this.resolvedOptions.owner,
        agentId: this.resolvedOptions.agentId,
        payload,
      });
    } catch (error) {
      if (!committed) throw error;
      console.warn('[PD] Publication committed; telemetry delivery failed', taskId, error instanceof Error ? error.message : String(error));
    }
  }

  async run(taskId: string): Promise<RolloutReviewerRunnerResult> {
    this.phase = RunnerPhase.Idle;
    this.leaseFence = null;
    this.executionRunId = null;
    const timing = resolveExecutionTiming({ stageTimeoutMs: this.resolvedOptions.timeoutMs });
    this.deadline = performance.now() + timing.stageTimeoutMs;

    let leasedTask: TaskRecord;
    try {
      const acquisition = await this.stateManager.acquireLeaseDetailed({
        taskId,
        owner: this.resolvedOptions.owner,
        runtimeKind: this.resolvedOptions.runtimeKind, durationMs: timing.leaseTtlMs,
      });
      leasedTask = acquisition.task;
      this.executionRunId = acquisition.runId;
      this.leaseFence = leaseFenceOf(leasedTask);
    } catch (error) {
      return await this.handleLeaseOrPhaseError(taskId, error);
    }

    const fence = this.leaseFence;
    if (!fence) return this.handleLeaseOrPhaseError(taskId, new PDRuntimeError('lease_conflict', 'Rollout acquisition has no execution fence'));
    const heartbeat = new LeaseHeartbeat({
      taskId, owner: fence.owner, leaseGeneration: fence.leaseGeneration, leaseTtlMs: timing.leaseTtlMs,
      intervalMs: timing.heartbeatIntervalMs, renewLease: (f, ms) => { this.remainingBudget(); return this.stateManager.renewLease(f, ms); },
      readOwnership: async id => await this.stateManager.getTask(id),
      emit: event => {
        const payload = { owner: event.owner, renewalCount: event.renewalCount, detail: event.detail };
        if (event.type === 'renewed') this.emitRolloutReviewerEvent('lease_renewed', taskId, payload);
        else if (event.type === 'renewal_failed') this.emitRolloutReviewerEvent('lease_renewal_failed', taskId, payload);
        else this.emitRolloutReviewerEvent('lease_ownership_lost', taskId, payload);
      },
    });
    heartbeat.start();
    try {
    if (leasedTask.taskKind !== 'rollout_reviewer') {
      this.emitRolloutReviewerEvent('rollout_reviewer_wrong_task_kind', taskId, {
        expectedKind: 'rollout_reviewer',
        actualKind: leasedTask.taskKind,
      });
      return this.retryOrFail({
        taskId,
        task: leasedTask,
        errorCategory: 'input_invalid',
        failureReason: `Task kind must be 'rollout_reviewer', got '${leasedTask.taskKind}'`,
      });
    }

    this.emitRolloutReviewerEvent('rollout_reviewer_task_leased', taskId, {
      taskKind: 'rollout_reviewer',
      attemptCount: leasedTask.attemptCount,
    });

    // P0 (verdict drift) — pending completion intent 是 recovery authority:
    // 同 epoch 的 crash/retry 重跑必须 resume 其 effects,禁止重新调用 LLM
    // (非确定性重问可能产生 approve/reject 漂移,与已发生的 activation /
    // revision side effect 形成治理矛盾)。置于主 try 内:resume 的 transient
    // 失败走 retryOrFail → retry_wait → 下一轮继续 resume。
    try {
      const resumed = await this.maybeResumePendingIntent(taskId, leasedTask);
      if (resumed) {
        this.phase = RunnerPhase.Completed;
        return resumed;
      }

      const storeRunId = this.requireExecutionRunId();

      this.phase = RunnerPhase.BuildingContext;
      const { contextHash, sourceArtifact, sourceArtifactId, sourceLineageIds, reviewMode } = await this.buildContext(taskId);

      if (!sourceArtifact || !sourceArtifactId) {
        return this.retryOrFail({
          taskId,
          task: leasedTask,
          errorCategory: 'input_invalid',
          failureReason: reviewMode === 'principle_semantic'
            ? 'Scribe dependency artifact not found'
            : 'Evaluator dependency artifact not found',
        });
      }

      this.emitRolloutReviewerEvent('rollout_reviewer_context_built', taskId, { contextHash, reviewMode });

      this.phase = RunnerPhase.Invoking;
      let parsedSourceArtifact: unknown;
      try { parsedSourceArtifact = JSON.parse(sourceArtifact); }
      catch { parsedSourceArtifact = sourceArtifact; }
      const runHandle = await this.invokeRuntime({ taskId, contextHash, parsedSourceArtifact, sourceArtifactId, reviewMode });

      this.emitRolloutReviewerEvent('rollout_reviewer_run_started', taskId, {
        runtimeKind: this.resolvedOptions.runtimeKind,
      });

      this.phase = RunnerPhase.Polling;
      const finalStatus = await this.pollUntilTerminal(runHandle);

      if (finalStatus.status !== 'succeeded') {
        return await this.handleRuntimeFailure(taskId, leasedTask, finalStatus);
      }

      this.phase = RunnerPhase.FetchingOutput;
      const modelOutput = await this.fetchAndParseOutput(runHandle.runId);
      // The model judges; identity and time belong to this execution and the
      // exact artifact read in buildContext. Never echo model-supplied lineage.
      const output: RolloutReviewerOutputV1 = {
        taskId,
        ...(reviewMode === 'principle_semantic'
          ? { sourceScribeArtifactId: sourceArtifactId }
          : { sourceEvaluatorArtifactId: sourceArtifactId }),
        review: modelOutput.review,
        sourceTrace: RolloutReviewerRunner.buildSourceTrace({ reviewMode, sourceArtifactId, sourceArtifact: parsedSourceArtifact, sourceLineageIds }),
        risks: modelOutput.risks,
        generatedAt: new Date().toISOString(),
      };

      this.phase = RunnerPhase.Validating;
      const validationResult = await this.validator.validate(output, taskId, {
        expectedSourceArtifactId: sourceArtifactId,
        reviewMode,
      });
      if (!validationResult.valid) {
        return await this.handleValidationError({
          taskId,
          task: leasedTask,
          errors: validationResult.errors,
          errorCategory: validationResult.errorCategory,
        });
      }

      this.emitRolloutReviewerEvent('rollout_reviewer_output_validated', taskId, {
        reviewDecision: output.review.decision,
        reviewConfidence: output.review.confidence,
      });

      return await this.succeedTask({
        taskId,
        runId: storeRunId,
        output,
        task: leasedTask,
        contextHash,
        ...(reviewMode === 'principle_semantic'
          ? { reviewMode, sourceScribeArtifactId: sourceArtifactId }
          : { reviewMode, sourceEvaluatorArtifactId: sourceArtifactId }),
        channel: hydratePITaskRecord(leasedTask)?.channel,
      });
    } catch (error) {
      return await this.handlePostLeaseError(taskId, leasedTask, error);
    }
    } finally { await heartbeat.stop(); }
  }

  /**
   * Preserve optional ancestry only when the selected artifact's trace agrees
   * with its stored lineage. Unconfirmed/missing ids are not filled in. The
   * semantic channel never invents evaluator or artificer ancestry.
   */
  private static buildSourceTrace({ reviewMode, sourceArtifactId, sourceArtifact, sourceLineageIds }: {
    reviewMode: RolloutReviewMode;
    sourceArtifactId: string;
    sourceArtifact: unknown;
    sourceLineageIds: readonly string[];
  }): RolloutReviewerSourceTrace {
    const trace: unknown = typeof sourceArtifact === 'object' && sourceArtifact !== null
      ? Reflect.get(sourceArtifact, 'sourceTrace') : undefined;
    const confirmed = (field: keyof RolloutReviewerSourceTrace): string | undefined => {
      const value: unknown = typeof trace === 'object' && trace !== null ? Reflect.get(trace, field) : undefined;
      return typeof value === 'string' && value.trim() !== '' && sourceLineageIds.includes(value) ? value : undefined;
    };
    const philosopherArtifactId = confirmed('philosopherArtifactId');
    const dreamerArtifactId = confirmed('dreamerArtifactId');
    const ancestors = {
      ...(philosopherArtifactId !== undefined ? { philosopherArtifactId } : {}),
      ...(dreamerArtifactId !== undefined ? { dreamerArtifactId } : {}),
    };
    if (reviewMode === 'principle_semantic') {
      return { ...ancestors, scribeArtifactId: sourceArtifactId };
    }
    const artificerArtifactId = confirmed('artificerArtifactId');
    const scribeArtifactId = confirmed('scribeArtifactId');
    return {
      ...ancestors,
      evaluatorArtifactId: sourceArtifactId,
      ...(artificerArtifactId !== undefined ? { artificerArtifactId } : {}),
      ...(scribeArtifactId !== undefined ? { scribeArtifactId } : {}),
    };
  }

  private async buildContext(taskId: string): Promise<{
    contextHash: string;
    sourceArtifact: string | null;
    sourceArtifactId: string | null;
    sourceLineageIds: readonly string[];
    reviewMode: RolloutReviewMode;
  }> {
    const task = await this.stateManager.getTask(taskId);
    if (!task) {
      throw new PDRuntimeError('input_invalid', `Task ${taskId} not found`);
    }

    const piTask = hydratePITaskRecord(task);
    const deps = piTask?.dependencyTaskIds ?? [];

    if (deps.length === 0) {
      const emptyMode = resolveRolloutReviewMode(piTask?.channel, piTask?.pipelineMode);
      this.emitRolloutReviewerEvent('rollout_reviewer_no_dependencies', taskId, { reviewMode: emptyMode });
      return { contextHash: 'empty', sourceArtifact: null, sourceArtifactId: null, sourceLineageIds: [], reviewMode: emptyMode };
    }

    // Fetch dep tasks once; the review mode is structural (PRI-720/AC12):
    // a scribe dep without an evaluator dep = principle semantic review; an
    // evaluator dep (legacy or full_chain chain) = code-chain review.
    const depEntries: { depId: string; task: TaskRecord }[] = [];
    for (const depId of deps) {
      const depTask = await this.stateManager.getTask(depId);
      if (depTask) depEntries.push({ depId, task: depTask });
    }
    const reviewMode = resolveRolloutReviewMode(
      piTask?.channel,
      piTask?.pipelineMode,
      depEntries.map((d) => d.task.taskKind),
    );
    const wantedDepKind = reviewMode === 'principle_semantic' ? 'scribe' : 'evaluator';

    for (const { depId, task: depTask } of depEntries) {
      if (depTask.taskKind !== wantedDepKind) continue;
      if (depTask.status !== 'succeeded') {
        this.emitRolloutReviewerEvent('rollout_reviewer_dependency_not_succeeded', taskId, {
          depTaskId: depId,
          depStatus: depTask.status,
        });
        continue;
      }

      const artifacts = (await this.artifactStore.listBySourceTaskId(depId)).filter(artifact => artifact.artifactKind === 'principle');
      if (artifacts.length > 0) {
        const [firstArtifact] = artifacts;
        if (!firstArtifact) continue;
        if (reviewMode === 'principle_semantic') {
          this.emitRolloutReviewerEvent('rollout_reviewer_scribe_dep_selected', taskId, {
            depTaskId: depId,
            artifactId: firstArtifact.artifactId,
          });
        } else {
          this.emitRolloutReviewerEvent('rollout_reviewer_evaluator_dep_selected', taskId, {
            depTaskId: depId,
            artifactId: firstArtifact.artifactId,
          });
        }
        return {
          contextHash: RolloutReviewerRunner.hashContextRefs([firstArtifact.artifactId]),
          sourceArtifact: firstArtifact.contentJson,
          sourceArtifactId: firstArtifact.artifactId,
          sourceLineageIds: firstArtifact.lineageArtifactIds,
          reviewMode,
        };
      }
    }

    if (reviewMode === 'principle_semantic') {
      this.emitRolloutReviewerEvent('rollout_reviewer_no_scribe_artifact', taskId, { reviewMode });
    } else {
      this.emitRolloutReviewerEvent('rollout_reviewer_no_evaluator_artifact', taskId, { reviewMode });
    }
    return { contextHash: 'empty', sourceArtifact: null, sourceArtifactId: null, sourceLineageIds: [], reviewMode };
  }

  private static hashContextRefs(refs: readonly string[]): string {
    if (refs.length === 0) return 'empty';
    const str = refs.join('|');
    let hash = 0;
    for (let i = 0; i < str.length; i++) {
      hash = (Math.imul(31, hash) + str.charCodeAt(i)) | 0;
    }
    return `ctx-${Math.abs(hash).toString(16)}`;
  }

  private requireLeaseFence(): LeaseFence {
    if (!this.leaseFence) {
      throw new PDRuntimeError('lease_conflict', 'No lease fence bound to this rollout-reviewer execution');
    }
    return this.leaseFence;
  }

  private requireExecutionRunId(): string {
    if (!this.executionRunId) {
      throw new PDRuntimeError('execution_failed', 'No execution runId bound to this rollout-reviewer execution');
    }
    return this.executionRunId;
  }

  private async invokeRuntime(params: {
    taskId: string;
    contextHash: string;
    parsedSourceArtifact: unknown;
    sourceArtifactId: string;
    reviewMode: RolloutReviewMode;
  }): Promise<RunHandle> {
    const builder = new RolloutReviewerPromptBuilder();
    const { message, systemPrompt } = builder.buildPrompt({
      taskId: params.taskId,
      contextHash: params.contextHash,
      reviewMode: params.reviewMode,
      ...(params.reviewMode === 'principle_semantic'
        ? { sourceScribeArtifactId: params.sourceArtifactId, scribeArtifact: params.parsedSourceArtifact }
        : { sourceEvaluatorArtifactId: params.sourceArtifactId, evaluatorArtifact: params.parsedSourceArtifact }),
      // PRI-714: language directive for review fields (undefined = none).
      outputLanguage: this.resolvedOptions.outputLanguage,
    });

    const startInput: StartRunInput = {
      agentSpec: { agentId: this.resolvedOptions.agentId, schemaVersion: RUNTIME_CONTRACT_SCHEMA_VERSION },
      taskRef: { taskId: params.taskId },
      inputPayload: message,
      contextItems: [],
      outputSchemaRef: 'rollout-reviewer-output',
      timeoutMs: this.remainingBudget(),
      systemPrompt,
    };

    return this.runtimeAdapter.startRun(startInput);
  }

  private async pollUntilTerminal(runHandle: RunHandle): Promise<RunStatus> {
    const { deadline } = this;
    const terminalStatuses: readonly string[] = ['succeeded', 'failed', 'timed_out', 'cancelled'];

    while (performance.now() < deadline) {
      const status = await this.runtimeAdapter.pollRun(runHandle.runId);
      if (terminalStatuses.includes(status.status)) {
        return status;
      }
      await this.sleep(this.resolvedOptions.pollIntervalMs);
    }

    try {
      const finalPoll = await this.runtimeAdapter.pollRun(runHandle.runId);
      if (terminalStatuses.includes(finalPoll.status)) {
        return finalPoll;
      }
    } catch { /* fall through to cancel/timeout */ }

    let cancelFailed = false;
    try {
      await this.runtimeAdapter.cancelRun(runHandle.runId);
    } catch (cancelErr) {
      cancelFailed = true;
      this.emitRolloutReviewerEvent('rollout_reviewer_cancel_run_failed', runHandle.runId, {
        runId: runHandle.runId,
        errorMessage: cancelErr instanceof Error ? cancelErr.message : String(cancelErr),
      });
    }
    const cancelNote = cancelFailed ? ' (cancelRun also failed)' : '';
    throw new PDRuntimeError('timeout', `Run ${runHandle.runId} timed out after ${this.resolvedOptions.timeoutMs}ms${cancelNote}`);
  }

  private remainingBudget(): number {
    const remaining = Math.floor(this.deadline - performance.now());
    if (remaining <= 0) throw new PDRuntimeError('timeout', 'Rollout review execution budget exhausted');
    return remaining;
  }

  private async fetchAndParseOutput(runId: string): Promise<RolloutReviewerModelOutput> {
    const result = await this.runtimeAdapter.fetchOutput(runId);
    if (!result || !result.payload) {
      throw new PDRuntimeError('output_invalid', `No output available for run ${runId}`);
    }
    const payload = result.payload as Record<string, unknown>;
    if (typeof payload !== 'object' || payload === null) {
      throw new PDRuntimeError('output_invalid', `Output payload is not an object for run ${runId}`);
    }
    if (typeof payload.review !== 'object' || payload.review === null) {
      throw new PDRuntimeError('output_invalid', `Output payload missing review object for run ${runId}`);
    }
    // Final semantic validator checks the model fields before persistence.
    const modelOutput = result.payload as RolloutReviewerModelOutput;
    return { review: modelOutput.review, risks: modelOutput.risks };
  }

  private async succeedTask(ctx: SucceedContext): Promise<RolloutReviewerRunnerResult> {
    this.remainingBudget();
    const artifactId = `pi-art-${ctx.taskId}-${ctx.runId}`;
    const now = new Date().toISOString();

    let lineageArtifactIds: string[] = [];
    try {
      const piTask = hydratePITaskRecord(ctx.task);
      const deps = piTask?.dependencyTaskIds ?? [];
      const results = await Promise.allSettled(
        deps.map((depId) => this.artifactStore.listBySourceTaskId(depId)),
      );
      for (const result of results) {
        if (result.status === 'fulfilled') {
          for (const artifact of result.value) {
            lineageArtifactIds.push(artifact.artifactId);
          }
        }
      }
    } catch { /* lineage resolution failure is non-fatal */ }

    const resultRef = `rollout-reviewer://${ctx.runId}`;

    // ── P0 (verdict drift): decision + completion intent 原子落库 ──
    // 同一事务保存 output、artifact、verdict 和 completionIntent。
    // 同 epoch crash/retry 重跑经入口门 resume 此 intent,不再
    // 调用 LLM。needs_revision 的 iteration 在此锁定,resume 据此继续同一轮。
    const { decision } = ctx.output.review;
    const recorded = await this.recordCompletionOrThrow(ctx.taskId, ctx.runId, { decision, artifact: {
      artifactId, artifactKind: 'principle', sourceTaskId: ctx.taskId, lineageArtifactIds,
      validationStatus: 'pending', contentJson: JSON.stringify(ctx.output), createdAt: now, updatedAt: now,
    }, output: ctx.output, reviewedArtifactId: ctx.sourceScribeArtifactId ?? ctx.sourceEvaluatorArtifactId ?? '' });
    if (recorded.kind === 'budget_exhausted') {
      // P0-A: verdict + completion intent (effect=needs_human_review) 已
      // durable;执行终态效果后标 applied — crash 窗口内 resume 会重写
      // needs_human_review,绝不重问 LLM。
      await this.markNeedsHumanReviewOrThrow(ctx.taskId, `rollout_revision_budget_exhausted_applied_${recorded.appliedCount}`, {
        runId: ctx.runId,
        detail: RolloutReviewerRunner.describeRevisionBudgetExhaustion(recorded.appliedCount), intentApplied: true,
      });
      this.phase = RunnerPhase.Completed;
      return RolloutReviewerRunner.buildSucceededResult(ctx, artifactId, resultRef);
    }

    // ── P0-2 (外部复核): dispatch/routing 是 governance transition 的组成
    // 部分,在 markTaskSucceeded 之前执行;transient 失败 throw → retry →
    // 入口门 resume (幂等 effects,无 LLM 重问)。
    const effect = await this.applyDecisionEffects(ctx, recorded.kind === 'intent' ? recorded.iteration : undefined);
    if (effect.kind === 'human_review') {
      // 任务已转入 needs_human_review — 不得再 markTaskSucceeded 覆盖
      this.phase = RunnerPhase.Completed;
      return RolloutReviewerRunner.buildSucceededResult(ctx, artifactId, resultRef);
    }

    // ── P0 invariant 5: intent APPLIED 后才允许 terminal ──

    try {
      await this.settleSuccess(ctx.runId, resultRef);
    } catch (stateErr) {
      this.emitRolloutReviewerEvent('rollout_reviewer_mark_succeeded_failed', ctx.taskId, {
        taskId: ctx.taskId,
        runId: ctx.runId,
        errorMessage: stateErr instanceof Error ? stateErr.message : String(stateErr),
      });
      throw stateErr;
    }

    this.emitRolloutReviewerEvent('rollout_reviewer_task_succeeded', ctx.taskId, {
      attemptCount: ctx.task.attemptCount,
      resultRef,
      reviewDecision: ctx.output.review.decision,
      reviewConfidence: ctx.output.review.confidence,
      ...(effect.dispatchArtifactId ? { dispatchedArtifactId: effect.dispatchArtifactId } : {}),
    }, true);

    this.phase = RunnerPhase.Completed;
    return RolloutReviewerRunner.buildSucceededResult(ctx, artifactId, resultRef);
  }

  private static buildSucceededResult(
    ctx: SucceedContext,
    artifactId: string,
    resultRef: string,
  ): RolloutReviewerRunnerResult {
    return {
      status: 'succeeded',
      taskId: ctx.taskId,
      runId: ctx.runId,
      artifactId,
      resultRef,
      contextHash: ctx.contextHash,
      output: ctx.output,
      attemptCount: ctx.task.attemptCount,
    };
  }

  /**
   * P0-1 (外部复核): 解析 activation 候选 artifact — 与 review source 分离。
   *
   * 事实基线 (evaluator-runner 产物形状):
   *   - evaluator 任务名下存在 kind='principle' 但 **pending** 的 evaluation
   *     输出 artifact (pi-art-<evalTask>-<run>),其 contentJson 是 EvaluatorOutputV1,
   *     不含可激活的 principleId/text —— 不是合法 activation 目标。
   *   - prompt/defer_archive 渠道的合法目标 = **scribe** 的 validated principle
   *     artifact (evaluator approved 时被 updateValidationStatus 翻 validated)。
   *   - code_tool_hook 渠道的合法目标 = evaluator assemble 的 validated **rule**
   *     artifact，其内容必须是当前 RulePolicyV2 envelope。
   *
   * PRI-634 (内容契约): kind+validated 不足以证明产物可激活 —— 数据修复或历史
   * 脏数据可以造出 kind='rule'+validated 但内容不是当前 RulePolicyV2 envelope
   * 的伪候选。放行它只会让失败推迟到 activation writer，Owner 侧只剩一个无
   * 解释力的 rollout_dispatch_refused。因此 rule 候选在此按
   * checkRuleActivationContent 过滤,并把被筛掉的产物与缺口字段一并返回,
   * 进入事件与 humanReviewContext.detail。
   *
   * 解析策略: 沿 dep 链 (rollout→evaluator→artificer→scribe) 收集各 source task
   * 的 artifacts,按 channel 期望的 kind+validated 过滤;恰好一个候选才接受;
   * 零候选或多个候选 (历史脏数据) 一律 unresolved → needs_human_review,
   * 禁止 firstArtifact/created_at 猜测。
   */
  private async resolveActivationCandidate(ctx: SucceedContext): Promise<{
    candidateId: string | null;
    rejectionDetail?: string;
  }> {
    const channel = ctx.channel ?? 'prompt';
    const wantKind = channel === 'code_tool_hook' ? 'rule' : 'principle';

    const chainIds = await this.collectLineageSourceTaskIds(ctx.taskId, [ctx.taskId], 0);
    const matches: string[] = [];
    /** PRI-634: kind+validated 匹配但内容契约不通过的伪候选 (可观测,不静默丢弃) */
    const rejected: { artifactId: string; missingFields: readonly string[] }[] = [];
    for (const taskId of chainIds) {
      // P0-1 加固: prompt/defer 渠道排除决策型 runner 名下的 artifacts —
      // evaluator 名下的 principle 是评审输出(即使历史脏数据把它翻成
      // validated 也不是可激活的原则文本;合法 bearer 属于 scribe)。
      if (wantKind === 'principle') {
        const ownerTask = await this.stateManager.getTask(taskId);
        if (ownerTask?.taskKind === 'evaluator' || ownerTask?.taskKind === 'rollout_reviewer') {
          continue;
        }
      }
      const artifacts = await this.artifactStore.listBySourceTaskId(taskId).catch(() => null);
      if (!artifacts) continue;
      for (const a of artifacts) {
        if (a.artifactKind === wantKind && a.validationStatus === 'validated') {
          // PRI-634: rule 候选按内容契约过滤 —— 只接受当前 RulePolicyV2 产物。
          // principle 渠道不变 (其合法性已由 owner taskKind 排除保证)。
          if (wantKind === 'rule') {
            const contentCheck = checkRuleActivationContent(a.contentJson);
            if (!contentCheck.ok) {
              rejected.push({ artifactId: a.artifactId, missingFields: contentCheck.missingFields });
              continue;
            }
          }
          matches.push(a.artifactId);
        }
      }
    }

    if (matches.length === 1) {
      const [candidateId] = matches;
      this.emitRolloutReviewerEvent('rollout_activation_candidate_resolved', ctx.taskId, {
        artifactId: candidateId ?? '',
        channel,
        kind: wantKind,
        searchedTaskIds: chainIds,
      });
      return { candidateId: candidateId ?? null };
    }
    // PRI-634: 被内容契约筛掉的伪候选写进事件与 detail —— 这类失败的根因在
    // 产物生产侧 (evaluator 未执行 rule assembly / 数据修复误标 kind),
    // Owner 需要看到缺口字段才能判断,而不是只拿到一个候选数为 0 的结论。
    const rejectionDetail = rejected.length === 0
      ? undefined
      : `${rejected.length} ${wantKind}/validated artifact(s) rejected by activation content contract: `
        + rejected.map((r) => `${r.artifactId} (missing: ${r.missingFields.join(', ')})`).join('; ');
    this.emitRolloutReviewerEvent('rollout_activation_candidate_unresolved', ctx.taskId, {
      channel,
      kind: wantKind,
      matchCount: matches.length,
      matchedArtifactIds: matches,
      ...(rejected.length > 0 ? { rejectedCandidates: rejected } : {}),
      reason: matches.length === 0
        ? (rejected.length > 0 ? 'no_content_valid_candidate_in_lineage' : 'no_validated_candidate_in_lineage')
        : 'ambiguous_validated_candidates',
      nextAction: rejected.length > 0 && matches.length === 0
        ? 'rejected candidates are not current RulePolicyV2 artifacts; fix artifact production or dispatch a valid RulePolicy artifact manually'
        : 'inspect lineage artifacts; dispatch manually via pd activation dispatch after fixing',
    });
    return { candidateId: null, ...(rejectionDetail !== undefined ? { rejectionDetail } : {}) };
  }

  /** 收集 lineage 上所有 source task id (BFS 沿 dependencyTaskIds, 有界深度)。 */
  private static readonly LINEAGE_MAX_DEPTH = 5;

  /**
   * Hard cap on APPLIED rollout revisions. Reaching it is a terminal
   * needs_human_review outcome — never an unbounded retry loop.
   */
  private static readonly ROLLOUT_REVISION_HARD_CAP = 2;

  /**
   * P1-3: the budget outcome must explain itself. Without this detail the
   * Owner only saw `rollout_revision_budget_exhausted` with an empty detail
   * (production: 4 tasks) and could not tell what happened or what to do.
   * The cap stays enforced; this only reports the stage, the count and the
   * allowed next step.
   */
  private static describeRevisionBudgetExhaustion(appliedCount: number): string {
    return `stage=rollout_reviewer appliedRevisions=${appliedCount} cap=${RolloutReviewerRunner.ROLLOUT_REVISION_HARD_CAP} `
      + 'lastDecision=needs_revision; the revision hard cap is reached, so the runner refuses another revision round '
      + '(no unbounded retry). nextAction=Owner reviews the rollout evidence and decides accept_current / reject_current; '
      + 'retrying does not raise the cap.';
  }

  private async collectLineageSourceTaskIds(
    rootTaskId: string,
    acc: string[],
    depth: number,
  ): Promise<string[]> {
    if (depth > RolloutReviewerRunner.LINEAGE_MAX_DEPTH) return acc;
    const task = await this.stateManager.getTask(rootTaskId);
    if (!task) return acc;
    const piTask = hydratePITaskRecord(task);
    for (const depId of piTask?.dependencyTaskIds ?? []) {
      if (acc.includes(depId)) continue;
      acc.push(depId);
      await this.collectLineageSourceTaskIds(depId, acc, depth + 1);
    }
    return acc;
  }

  /**
   * PRI-720 C3: flip the exact reviewed scribe principle artifact to
   * `validated` on semantic approve. Mirrors the evaluator's approved-path
   * behavior (evaluator-runner.ts): idempotent updateValidationStatus;
   * a `false` return is a deterministic store inconsistency surfaced via
   * structured telemetry (the activation resolver then fails closed to
   * needs_human_review); a store throw retries (the write is a required
   * effect of the approve verdict — resume replays it, never a second LLM
   * verdict).
   */
  private async validateReviewedScribeArtifactOrThrow(ctx: SucceedContext): Promise<void> {
    const principleArtifactId = ctx.sourceScribeArtifactId;
    if (!principleArtifactId) {
      // No reviewed scribe artifact on the context — the validator already
      // required it, so this is an invariant breach; fail loud (retryOrFail
      // treats input_invalid as permanent and the approval queue stays honest).
      throw new PDRuntimeError('input_invalid', `principle semantic approve requires sourceScribeArtifactId on task ${ctx.taskId}`);
    }
    try {
      const updated = await this.artifactStore.updateValidationStatus(principleArtifactId, 'validated', this.effectAuthority(ctx));
      if (!updated) {
        this.emitRolloutReviewerEvent('rollout_principle_validation_update_not_found', ctx.taskId, {
          runId: ctx.runId,
          sourceArtifactId: principleArtifactId,
          reason: 'scribe_principle_artifact_not_found_in_store',
          nextAction: 'verify_artifact_lineage_and_store_consistency',
        });
        return;
      }
      this.emitRolloutReviewerEvent('rollout_principle_validated', ctx.taskId, {
        runId: ctx.runId,
        sourceArtifactId: principleArtifactId,
        validatedBy: 'rollout_reviewer_principle_semantic_approve',
      });
    } catch (updateErr) {
      this.emitRolloutReviewerEvent('rollout_principle_validation_update_failed', ctx.taskId, {
        runId: ctx.runId,
        sourceArtifactId: principleArtifactId,
        errorMessage: updateErr instanceof Error ? updateErr.message : String(updateErr),
        nextAction: 'task_will_retry; repeated validated write is idempotent',
      });
      throw updateErr;
    }
  }

  /**
   * P0-2 (外部复核): dispatch + 结果分类。
   * 返回 true = governance transition 完成 (activated / already_activated /
   * queued_for_approval);false = 已转入 needs_human_review。
   * transient 异常直接冒泡 (caller → retryOrFail → retry_wait 自动重试)。
   */
  private effectAuthority(ctx: SucceedContext): VerdictAuthority {
    this.remainingBudget();
    return { fence: this.requireLeaseFence(), executionRunId: this.requireExecutionRunId(), sourceRunId: ctx.runId,
      reviewedArtifactId: ctx.sourceScribeArtifactId ?? ctx.sourceEvaluatorArtifactId ?? '', ownerResolutionId: ctx.ownerResolutionId };
  }

  private async dispatchOrRouteFailure(ctx: SucceedContext, candidateArtifactId: string): Promise<boolean> {
    if (!this.dispatchActivation) {
      this.emitRolloutReviewerEvent('rollout_dispatch_not_wired', ctx.taskId, {
        reason: 'dispatch_activation_dep_not_injected',
        nextAction: 'wire_activation_dispatcher_in_auto_consumer_or_run_once',
      });
      await this.markNeedsHumanReviewOrThrow(ctx.taskId, 'rollout_dispatch_not_wired', ctx);
      return false;
    }
    // throw 在此冒泡: transient (db locked / network) → retry_wait,由消费循环重试
    const outcome = await this.dispatchActivation({
      artifactId: candidateArtifactId,
      channel: ctx.channel ?? 'prompt',
      confidence: ctx.output.review.confidence,
      rolloutTaskId: ctx.taskId, verdictAuthority: this.effectAuthority(ctx),
    });

    const completed = outcome.decision === 'activated'
      || outcome.decision === 'already_activated'
      || outcome.decision === 'queued_for_approval';
    this.emitRolloutReviewerEvent(
      completed ? 'rollout_activation_dispatched' : 'rollout_activation_dispatch_refused',
      ctx.taskId,
      {
        artifactId: candidateArtifactId,
        channel: ctx.channel ?? 'prompt',
        decision: outcome.decision,
        activationId: outcome.activationId ?? null,
        reason: outcome.reason ?? null,
        nextAction: completed ? null : 'owner_inspect_artifact_then_manual_dispatch_or_archive',
      },
    );
    if (!completed) {
      // PRI-634: outcome.reason 是 dispatcher/writer 给出的具体拒绝原因
      // (如 no_golden_trace、gate_decision_not_accepted_shadow)。此前它被丢弃,
      // Owner 只拿到规范化的 rollout_dispatch_refused,无法自助定位。
      await this.markNeedsHumanReviewOrThrow(ctx.taskId, `rollout_dispatch_${outcome.decision}`, {
        runId: ctx.runId, ownerResolutionId: ctx.ownerResolutionId,
        ...(outcome.reason !== undefined ? { detail: outcome.reason } : {}),
      });
      return false;
    }
    return true;
  }

  /**
   * P0-E: needs_revision → reopen 最近可修复 stage (INV-04, 禁止入 approval)。
   * 路由: code_tool_hook → artificer (规则实现); 其他 channel → scribe (原则措辞)。
   *
   * P0 (verdict drift): iteration 由 completion intent 注入 — record 阶段已按
   * "已 APPLIED 的 rolloutRevisionPayload" 锁定本轮 N。同一 completion 的
   * fresh 执行与 crash resume 使用同一 N,消除"applied 载荷属于上一轮还是
   * 本轮"的歧义;budget 判定不在本方法内。
   *
   * 返回 true = revision transition 完成 (target 已 reopen);false = 任务已
   * 转入 needs_human_review。transient 错误 throw → retryOrFail → retry_wait
   * → 入口门 resume 同一 completion (无 LLM 重问)。
   */
  private async handleRevisionRouting(ctx: SucceedContext, iteration: number): Promise<boolean> {
    // PRI-1301: 唯一权威实现 (revision-reopen.ts) — 绑定 stateManager.getTask
    // 调用, 与被删除的私有副本逐行等价 (同一遍历序/同一路由判决)。
    const target = await resolveRolloutRevisionTarget(
      this.stateManager,
      ctx.taskId,
      ctx.channel ?? 'prompt',
    );
    if (!target) {
      await this.markNeedsHumanReviewOrThrow(ctx.taskId, 'rollout_revision_target_unresolved', ctx);
      return false;
    }
    if (!this.reopenRevisionTarget) {
      this.emitRolloutReviewerEvent('rollout_revision_not_wired', ctx.taskId, {
        reason: 'reopen_revision_target_dep_not_injected',
        nextAction: 'wire_revision_routing_in_auto_consumer_or_run_once',
      });
      await this.markNeedsHumanReviewOrThrow(ctx.taskId, 'rollout_revision_routing_not_wired', ctx);
      return false;
    }

    const feedback = RolloutReviewerRunner.formatRevisionFeedback(ctx.output);
    // intent 载荷先持久化 (status=pending, N): 失败 = transient 存储错误 →
    // throw (B4: 无 reopen、budget 不增;重试经入口门 resume,不重问 LLM)。
    await this.recordRolloutRevisionRoutingOrThrow(ctx.taskId, ctx.runId, {
      requiredChanges: [...ctx.output.review.requiredChanges],
      revisionIteration: iteration,
      sourceRolloutTaskId: ctx.taskId,
      sourceArtifactId: ctx.taskId,
      targetTaskKind: target.kind,
      status: 'pending',
    });
    try {
      const causeId = `rollout-${ctx.taskId}-r${iteration}`;
      // materialize 检查: target 已携带本 cause → 这轮 reopen 已发生过
      // (crash before rollout succeeded 的重放) — 不得再次 reopen
      const targetTask = await this.stateManager.getTask(target.taskId);
      const targetPi = targetTask ? hydratePITaskRecord(targetTask) : null;
      if (targetPi && hasConsumedRevisionCause(targetPi, causeId)) {
        this.emitRolloutReviewerEvent('rollout_revision_already_materialized', ctx.taskId, {
          targetTaskId: target.taskId,
          revisionIteration: iteration,
          causeId,
        });
      } else {
        const outcome = await this.reopenRevisionTarget({
          targetTaskId: target.taskId,
          targetKind: target.kind,
          revisionFeedback: feedback,
          revisionIteration: iteration,
          sourceRolloutTaskId: ctx.taskId,
          sourceArtifactId: ctx.taskId, verdictAuthority: this.effectAuthority(ctx),
        });
        if (!outcome.ok) {
          await this.markNeedsHumanReviewOrThrow(ctx.taskId, `rollout_revision_reopen_failed_${outcome.reason}`, ctx);
          return false;
        }
      }
      // transition materialized → 载荷标 applied (写失败 fail loud,
      // 重放经上面的 materialize 检查安全收敛)
      await this.markRevisionIntentAppliedOrThrow(ctx.taskId, ctx.runId, { revisionIteration: iteration,
        requiredChanges: [...ctx.output.review.requiredChanges],
        sourceRolloutTaskId: ctx.taskId,
        sourceArtifactId: ctx.taskId,
        targetTaskKind: target.kind,
      });
      this.emitRolloutReviewerEvent('rollout_revision_routed', ctx.taskId, {
        targetTaskId: target.taskId,
        targetKind: target.kind,
        revisionIteration: iteration,
      });
      return true;
    } catch (err) {
      this.emitRolloutReviewerEvent('rollout_revision_route_failed', ctx.taskId, {
        errorMessage: err instanceof Error ? err.message : String(err),
        nextAction: 'task_will_retry_then_resume_completion_intent_without_llm',
      });
      throw err;
    }
  }

  private static formatRevisionFeedback(output: RolloutReviewerOutputV1): string {
    const lines = ['Rollout review 判定 needs_revision,请修订后重新走验证链:'];
    for (const change of output.review.requiredChanges) {
      lines.push(`- 必须修改: ${change}`);
    }
    for (const risk of output.review.rolloutRisks) {
      lines.push(`- 风险: ${risk}`);
    }
    return lines.join('\n');
  }

  /**
   * P0 (INV-2): needs_human_review 是 completion effect 的 materialize 操作 —
   * fail-closed。写失败/读回不一致必须 throw (→ retry_wait → 入口门 resume
   * 同一 effect,不问 LLM),禁止 catch+swallow 后让 caller 把 intent 标
   * applied (intent applied ⇔ 其 durable effect 已 materialize)。
   */
  /**
   * @param review.detail PRI-634: 规范 reasonCode 之外的具体原因,写入
   *   humanReviewContext.detail 供 Owner 展示;不参与 reviewKey 计算。
   */
  private async markNeedsHumanReviewOrThrow(
    taskId: string,
    reason: string,
    review: { runId: string; detail?: string; intentApplied?: boolean; ownerResolutionId?: string },
  ): Promise<void> {
    try {
      // PRI-629: status + humanReviewContext 同一次 task-row mutation 原子落库。
      const raw = await this.stateManager.getTask(taskId);
      if (!raw) throw new Error(`task ${taskId} not found`);
      const piTask = hydratePITaskRecord(raw);
      if (!piTask) throw new Error(`task ${taskId} not hydratable`);
      const sourceArtifactId = `pi-art-${taskId}-${review.runId}`;
      let sourceArtifactHash;
      try {
        const artifact = await this.artifactStore.getArtifactById(sourceArtifactId);
        if (artifact) sourceArtifactHash = computeArtifactContentHash(artifact.contentJson);
      } catch {
        sourceArtifactHash = undefined;
      }
      const context: HumanReviewContext = {
        reasonCode: canonicalHumanReviewReasonCode(reason),
        sourceRunId: review.runId,
        sourceArtifactId,
        ...(sourceArtifactHash !== undefined ? { sourceArtifactHash } : {}),
        revisionEpoch: piTask.revisionCount ?? 0,
        ...(typeof review.detail === 'string' && review.detail.length > 0 ? { detail: review.detail } : {}),
        createdAt: new Date().toISOString(),
      };
      this.remainingBudget();
      await settleVerdict({ stateManager: this.stateManager, fence: this.requireLeaseFence(), executionRunId: this.requireExecutionRunId(),
        sourceRunId: review.runId, resultRef: `rollout-reviewer://${review.runId}`, ownerResolutionId: review.ownerResolutionId,
        humanReview: context, intentApplied: review.intentApplied ?? false });
    } catch (err) {
      this.emitRolloutReviewerEvent('rollout_mark_human_review_failed', taskId, {
        errorMessage: err instanceof Error ? err.message : String(err),
        reason,
        nextAction: 'task_will_retry_then_resume_completion_intent_without_llm',
      });
      throw err;
    }
    this.emitRolloutReviewerEvent('rollout_reviewer_task_needs_human_review', taskId, {
      reason,
      nextAction: 'owner_inspect_retry_or_archive',
    }, true);
  }

  /** B: 读取已持久化的 revision intent (无 → null;旧形状缺 status 视为 applied) */
  private async readRolloutRevisionPayload(taskId: string): Promise<RolloutRevisionPayload | null> {
    const raw = await this.stateManager.getTask(taskId);
    if (!raw) return null;
    const piTask = hydratePITaskRecord(raw);
    return piTask?.rolloutRevisionPayload ?? null;
  }

  // ── P0 (verdict drift): completion intent — record / effects / applied / resume ──

  /**
   * verdict + completion intent 原子落库 (单次 metadata 写)。
   * needs_revision 同时锁定本轮 iteration:
   *   - stored payload pending → 沿用其 iteration (同 epoch 在途修订继续,
   *     兼容旧形状 crash 态,B1);
   *   - stored applied → iteration + 1;appliedCount ≥ 2 → budget_exhausted
   *     (P0-A: 也必须记 completion intent,effect=needs_human_review —
   *     decision durable 而 crash before needs_human_review 写入时,retry
   *     不得重问 LLM 漂移 verdict)。
   */
  private async recordCompletionOrThrow(
    taskId: string,
    runId: string,
    input: { decision: string; artifact: PIArtifactRecord; output: RolloutReviewerOutputV1; reviewedArtifactId: string },
  ): Promise<
    | { kind: 'intent'; iteration?: number }
    | { kind: 'budget_exhausted'; appliedCount: number }
  > {
    const { decision, artifact, output, reviewedArtifactId } = input;
    const stored = await this.readRolloutRevisionPayload(taskId);
    let iteration: number | undefined;
    let budgetExhausted = false;
    let appliedCount = 0;
    if (decision === 'needs_revision') {
      appliedCount = stored && stored.status !== 'pending' ? stored.revisionIteration : 0;
      if (appliedCount >= RolloutReviewerRunner.ROLLOUT_REVISION_HARD_CAP) {
        budgetExhausted = true;
      } else {
        iteration = stored && stored.status === 'pending' ? stored.revisionIteration : appliedCount + 1;
      }
    }
    try {
      const raw = await this.stateManager.getTask(taskId);
      if (!raw) throw new Error(`task ${taskId} not found`);
      const pi = hydratePITaskRecord(raw);
      if (!pi) throw new Error(`task ${taskId} not hydratable`);
      const merged: PITaskMetadata = mergePITaskMetadata(pi, {
        runnerDecision: decision === 'approve_rollout' || decision === 'needs_revision' || decision === 'reject'
          ? decision
          : pi.runnerDecision,
        completionIntent: {
          decision: decision as RunnerDecision,
          sourceRunId: runId,
          revisionEpoch: pi.revisionCount ?? 0,
          status: 'pending',
          ...(iteration !== undefined ? { revisionIteration: iteration } : {}),
          ...(budgetExhausted ? { effect: 'needs_human_review' as const } : {}),
        },
      });
      await this.stateManager.commitVerdictIntent({ fence: this.requireLeaseFence(), runId, artifact,
        outputPayload: JSON.stringify(output), reviewedArtifactId, expectedDiagnosticJson: raw.diagnosticJson ?? null,
        diagnosticJson: createPITaskDiagnosticJson(merged) });
    } catch (err) {
      this.emitRolloutReviewerEvent('rollout_completion_record_failed', taskId, {
        errorMessage: err instanceof Error ? err.message : String(err),
        nextAction: 'task_will_retry; record is idempotent overwrite',
      });
      throw err;
    }
    if (budgetExhausted) {
      return { kind: 'budget_exhausted', appliedCount };
    }
    return { kind: 'intent', iteration };
  }

  /**
   * 执行 decision 的治理效果 (fresh 与 resume 共用,幂等):
   * approve → activation dispatch (幂等 key,重放 already_activated);
   * needs_revision → revision routing (iteration 由 intent 注入);
   * reject → 无效果 (terminal)。
   */
  private async applyDecisionEffects(
    ctx: SucceedContext,
    iteration?: number,
    /** PRI-629 Owner verdict override — 见方法头注释;机器 verdict 不变 (INV-03) */
    decisionOverride?: 'approve_rollout' | 'reject',
  ): Promise<{ kind: 'completed'; dispatchArtifactId?: string } | { kind: 'human_review' }> {
    const decision = decisionOverride ?? ctx.output.review.decision;
    if (decision === 'approve_rollout') {
      // ── PRI-720 C3: validated 翻转归属转移 ──
      // In principle semantic mode the evaluator (the legacy validated writer,
      // evaluator-runner.ts approved path) does not exist on the chain, so the
      // semantic review's approve owns flipping the EXACT reviewed scribe
      // artifact to validated. Idempotent (crash-resume re-applies without
      // contradiction) and identity-preserving: reviewed = validated = approved
      // = PromptWriter-consumed artifact. Runs inside applyDecisionEffects so
      // resume replays it as part of the same governance effects.
      if (ctx.reviewMode === 'principle_semantic') {
        await this.validateReviewedScribeArtifactOrThrow(ctx);
      }
      const { candidateId, rejectionDetail } = await this.resolveActivationCandidate(ctx);
      if (!candidateId) {
        // PRI-634: rejectionDetail 透传给 Owner —— 说明候选为何不合格
        await this.markNeedsHumanReviewOrThrow(ctx.taskId, 'rollout_activation_candidate_unresolved', {
          runId: ctx.runId, ownerResolutionId: ctx.ownerResolutionId,
          ...(rejectionDetail !== undefined ? { detail: rejectionDetail } : {}),
        });
        return { kind: 'human_review' };
      }
      const completed = await this.dispatchOrRouteFailure(ctx, candidateId);
      return completed ? { kind: 'completed', dispatchArtifactId: candidateId } : { kind: 'human_review' };
    }
    if (decision === 'needs_revision') {
      if (iteration === undefined) {
        // intent 缺 iteration 却走到 needs_revision 效果 — authority 记录损坏
        await this.markNeedsHumanReviewOrThrow(ctx.taskId, 'rollout_revision_iteration_missing', ctx);
        return { kind: 'human_review' };
      }
      const completed = await this.handleRevisionRouting(ctx, iteration);
      return completed ? { kind: 'completed' } : { kind: 'human_review' };
    }
    // 'reject' → terminal: 无 dispatch、无 approval、无后继 (INV-04)
    return { kind: 'completed' };
  }

  /** intent APPLIED 后才允许 terminal (P0 invariant 5)。写失败 fail loud。 */
  private async settleSuccess(sourceRunId: string, resultRef: string, ownerResolutionId?: string): Promise<void> {
    this.remainingBudget();
    await settleVerdict({ stateManager: this.stateManager, fence: this.requireLeaseFence(), executionRunId: this.requireExecutionRunId(),
      sourceRunId, resultRef, ownerResolutionId, intentApplied: true });
  }

  private async resolveReviewModeForTask(piTask?: PITaskRecord): Promise<RolloutReviewMode> {
    if (!piTask) return 'code_chain';
    const kinds: string[] = [];
    for (const depId of piTask.dependencyTaskIds) {
      const dep = await this.stateManager.getTask(depId);
      if (dep) kinds.push(dep.taskKind);
    }
    return resolveRolloutReviewMode(piTask.channel, piTask.pipelineMode, kinds);
  }

  /**
   * 入口恢复门: pending completion intent (同 epoch) 是 recovery authority。
   * 返回非 null = 本次 run 以 resume 完成 (LLM 未被调用);
   * 返回 null = 走正常 LLM 管线。epoch 不匹配的残留 intent 视为 stale。
   */
  private async matchesCurrentSource(taskId: string, sourceRunId: string): Promise<boolean> {
    const current = await this.buildContext(taskId);
    const output = await this.recoverIntentOutput(taskId, sourceRunId);
    return current.sourceArtifactId !== null && (current.reviewMode === 'principle_semantic'
      ? output.sourceScribeArtifactId : output.sourceEvaluatorArtifactId) === current.sourceArtifactId;
  }

  private async maybeResumePendingIntent(
    taskId: string,
    leasedTask: TaskRecord,
  ): Promise<RolloutReviewerRunnerResult | null> {
    const piTask = hydratePITaskRecord(leasedTask);

    // PRI-629: pending Owner Resolution 优先于一切 (SPEC §10/§30) — 应用
    // override,不重新调用 LLM;applied 未 terminal 的 crash 窗口同样收敛。
    const ownerOverride = piTask ? planOwnerVerdictOverrideResume(piTask) : null;
    if (ownerOverride) {
      if (!await this.matchesCurrentSource(taskId, ownerOverride.resolution.sourceRunId)) {
        const id = ownerOverride.resolution.resolutionId;
        await this.stateManager.applyFencedDiagnosticJson(this.requireLeaseFence(), diagnostic => {
          const pi = hydratePITaskRecord({ ...leasedTask, diagnosticJson: diagnostic ?? undefined });
          const current = pi && planOwnerVerdictOverrideResume(pi);
          if (!pi || !current || current.resolution.resolutionId !== id || current.resolution.status !== 'pending') {
            throw new PDRuntimeError('execution_failed', 'Owner resolution no longer matches current source');
          }
          return createPITaskDiagnosticJson(mergePITaskMetadata(pi, { ownerResolutions: pi.ownerResolutions?.map(r => r.resolutionId === id
            ? { ...r, status: 'superseded', supersededAt: new Date().toISOString(), supersededReason: 'input_artifact_stale' } : r) }));
        });
        return null;
      }
      this.phase = RunnerPhase.Completed;
      return await this.applyOwnerVerdictOverrideAndFinalize(taskId, leasedTask, ownerOverride);
    }

    const intent = piTask?.completionIntent;
    if (!piTask || !intent || intent.status !== 'pending') {
      // P0 (INV-1/INV-5): applied 但任务未 terminal (标 applied 后、
      // markTaskSucceeded 写失败/crash 的窗口) — effects 已 materialize,
      // 不重问 LLM,直接补 terminal,消除 "applied+非终态" 的 LLM 重开窗口。
      if (piTask && intent && intent.status === 'applied'
        && intent.revisionEpoch === (piTask.revisionCount ?? 0)
        && leasedTask.status !== 'needs_human_review') {
        if (intent.decision !== 'needs_revision' && !await this.matchesCurrentSource(taskId, intent.sourceRunId)) return null;
        return await this.finalizeAppliedIntentTerminal(taskId, intent.sourceRunId, leasedTask);
      }
      return null;
    }
    if (intent.revisionEpoch !== (piTask.revisionCount ?? 0)) {
      this.emitRolloutReviewerEvent('rollout_completion_intent_stale_epoch', taskId, {
        intentEpoch: intent.revisionEpoch,
        currentEpoch: piTask.revisionCount ?? 0,
        nextAction: 'reopen should have cleared intent; verify reopenTaskForRevision path',
      });
      return null;
    }
    if (!await this.matchesCurrentSource(taskId, intent.sourceRunId)) {
      if (intent.decision !== 'needs_revision' || intent.revisionIteration === undefined) return null;
      const target = await resolveRolloutRevisionTarget(this.stateManager, taskId, piTask.channel);
      const targetTask = target ? await this.stateManager.getTask(target.taskId) : null;
      const targetPi = targetTask ? hydratePITaskRecord(targetTask) : null;
      if (!targetPi || !hasConsumedRevisionCause(targetPi, `rollout-${taskId}-r${intent.revisionIteration}`)) return null;
      // This exact revision effect happened before the receipt/terminal commit;
      // its own action may retire the reviewed Scribe. Resume the old receipt,
      // rather than spend another model call on the newly opened target.
    }
    this.emitRolloutReviewerEvent('rollout_completion_intent_resumed', taskId, {
      decision: intent.decision,
      sourceRunId: intent.sourceRunId,
    });

    // P0-A: needs_human_review 效果 (budget exhausted 等) 的 resume —
    // 恢复 durable output (intent 落库前已持久),重写终态人工裁决状态,
    // 不路由、不 dispatch、不问 LLM。
    if (intent.effect === 'needs_human_review') {
      const budgetOutput = await this.recoverIntentOutput(taskId, intent.sourceRunId);
      const stored = await this.readRolloutRevisionPayload(taskId);
      const appliedCount = stored && stored.status !== 'pending' ? stored.revisionIteration : RolloutReviewerRunner.ROLLOUT_REVISION_HARD_CAP;
      await this.markNeedsHumanReviewOrThrow(taskId, `rollout_revision_budget_exhausted_applied_${appliedCount}`, {
        runId: intent.sourceRunId,
        detail: RolloutReviewerRunner.describeRevisionBudgetExhaustion(appliedCount), intentApplied: true,
      });
      this.phase = RunnerPhase.Completed;
      return RolloutReviewerRunner.buildResumeResult({
        taskId,
        runId: intent.sourceRunId,
        artifactId: `pi-art-${taskId}-${intent.sourceRunId}`,
        resultRef: `rollout-reviewer://${intent.sourceRunId}`,
        output: budgetOutput,
        attemptCount: leasedTask.attemptCount,
      });
    }

    const output = await this.recoverIntentOutput(taskId, intent.sourceRunId);
    const reviewMode = await this.resolveReviewModeForTask(piTask);
    const ctx: SucceedContext = {
      taskId,
      runId: intent.sourceRunId,
      output,
      task: leasedTask,
      contextHash: `resume-${intent.sourceRunId}`,
      ...(reviewMode === 'principle_semantic'
        ? { reviewMode, sourceScribeArtifactId: output.sourceScribeArtifactId }
        : { reviewMode, sourceEvaluatorArtifactId: output.sourceEvaluatorArtifactId }),
      channel: piTask.channel,
    };
    const artifactId = `pi-art-${taskId}-${intent.sourceRunId}`;
    const resultRef = `rollout-reviewer://${intent.sourceRunId}`;

    const effect = await this.applyDecisionEffects(ctx, intent.revisionIteration);
    if (effect.kind === 'human_review') {
      this.phase = RunnerPhase.Completed;
      return RolloutReviewerRunner.buildResumeResult({ taskId, runId: intent.sourceRunId, artifactId, resultRef, output, attemptCount: leasedTask.attemptCount });
    }
    try {
      await this.settleSuccess(intent.sourceRunId, resultRef);
    } catch (stateErr) {
      this.emitRolloutReviewerEvent('rollout_reviewer_mark_succeeded_failed', taskId, {
        taskId,
        runId: intent.sourceRunId,
        errorMessage: stateErr instanceof Error ? stateErr.message : String(stateErr),
      });
      throw stateErr;
    }
    this.emitRolloutReviewerEvent('rollout_reviewer_task_succeeded', taskId, {
      attemptCount: leasedTask.attemptCount,
      resultRef,
      reviewDecision: intent.decision,
      reviewConfidence: output.review.confidence,
      resumedFromCompletionIntent: true,
      ...(effect.dispatchArtifactId ? { dispatchedArtifactId: effect.dispatchArtifactId } : {}),
    }, true);
    this.phase = RunnerPhase.Completed;
    return RolloutReviewerRunner.buildResumeResult({ taskId, runId: intent.sourceRunId, artifactId, resultRef, output, attemptCount: leasedTask.attemptCount });
  }

  /**
   * PRI-629: 应用 Owner verdict override 并收敛 terminal。
   *
   * accept_current → effectiveDecision='approve_rollout' — 仍走
   * resolveActivationCandidate → dispatchActivation → ActivationDispatcher
   * 的完整通道风险门:低风险正常 policy,高风险 queued_for_approval
   * (INV-08: Owner review ≠ deployment approval,安全边界不穿透)。
   * reject_current → 'reject' — terminal,无 dispatch、无 approval、无 activation。
   * 顺序: 恢复 durable output → 幂等效果 → intent applied → resolution
   * applied → markTaskSucceeded;任何 crash 窗口重放同一 resolution,无 LLM。
   */
  private async applyOwnerVerdictOverrideAndFinalize(
    taskId: string,
    leasedTask: TaskRecord,
    plan: OwnerOverrideResumePlan,
  ): Promise<RolloutReviewerRunnerResult> {
    const { resolution, overrideDecision } = plan;
    this.emitRolloutReviewerEvent('rollout_owner_resolution_applying', taskId, {
      resolutionId: resolution.resolutionId,
      action: resolution.action,
      machineDecision: resolution.machineDecision,
      effectiveDecision: overrideDecision,
      sourceRunId: resolution.sourceRunId,
    });

    // 恢复裁决时的 durable output — 机器判定必须与 resolution 记录一致
    const output = await this.recoverIntentOutput(taskId, resolution.sourceRunId);
    if (output.review.decision !== resolution.machineDecision) {
      throw new PDRuntimeError(
        'storage_unavailable',
        `owner resolution output mismatch for task ${taskId}: recovered decision '${output.review.decision}' != recorded machine decision '${resolution.machineDecision}'`,
      );
    }

    const overridePiTask = hydratePITaskRecord(leasedTask);
    const overrideReviewMode = await this.resolveReviewModeForTask(overridePiTask ?? undefined);
    const ctx: SucceedContext = {
      taskId,
      runId: resolution.sourceRunId,
      output,
      task: leasedTask,
      contextHash: `owner-override-${resolution.resolutionId}`,
      ...(overrideReviewMode === 'principle_semantic'
        ? { reviewMode: overrideReviewMode, sourceScribeArtifactId: output.sourceScribeArtifactId }
        : { reviewMode: overrideReviewMode, sourceEvaluatorArtifactId: output.sourceEvaluatorArtifactId }),
      channel: overridePiTask?.channel, ownerResolutionId: resolution.resolutionId,
    };
    const artifactId = `pi-art-${taskId}-${resolution.sourceRunId}`;
    const resultRef = `rollout-reviewer://${resolution.sourceRunId}`;

    const effect = await this.applyDecisionEffects(
      ctx,
      undefined,
      overrideDecision === 'approve_rollout' ? 'approve_rollout' : 'reject',
    );
    if (effect.kind === 'human_review') {
      this.phase = RunnerPhase.Completed;
      return RolloutReviewerRunner.buildResumeResult({ taskId, runId: resolution.sourceRunId, artifactId, resultRef, output, attemptCount: leasedTask.attemptCount });
    }
    try {
      await this.settleSuccess(resolution.sourceRunId, resultRef, resolution.resolutionId);
    } catch (stateErr) {
      this.emitRolloutReviewerEvent('rollout_reviewer_mark_succeeded_failed', taskId, {
        taskId,
        runId: resolution.sourceRunId,
        errorMessage: stateErr instanceof Error ? stateErr.message : String(stateErr),
      });
      throw stateErr;
    }
    this.emitRolloutReviewerEvent('rollout_reviewer_task_succeeded', taskId, {
      attemptCount: leasedTask.attemptCount,
      resultRef,
      reviewDecision: output.review.decision,
      reviewConfidence: output.review.confidence,
      ownerResolutionApplied: resolution.resolutionId,
      effectiveDecision: overrideDecision,
      ...(effect.dispatchArtifactId ? { dispatchedArtifactId: effect.dispatchArtifactId } : {}),
    }, true);
    this.phase = RunnerPhase.Completed;
    return RolloutReviewerRunner.buildResumeResult({
      taskId, runId: resolution.sourceRunId, artifactId, resultRef, output,
      attemptCount: leasedTask.attemptCount,
    });
  }

  /**
   * P0 (INV-1/INV-5): applied intent 的补 terminal — effects 已 materialize
   * (applied ⇒ INV-2 保证),仅 markTaskSucceeded 缺失。不调用 LLM。
   */
  private async finalizeAppliedIntentTerminal(
    taskId: string,
    sourceRunId: string,
    leasedTask: TaskRecord,
  ): Promise<RolloutReviewerRunnerResult> {
    this.emitRolloutReviewerEvent('rollout_completion_intent_finalize_terminal', taskId, {
      sourceRunId,
      taskStatus: leasedTask.status,
    });
    const output = await this.recoverIntentOutput(taskId, sourceRunId);
    const resultRef = `rollout-reviewer://${sourceRunId}`;
    try {
      await this.settleSuccess(sourceRunId, resultRef);
    } catch (stateErr) {
      this.emitRolloutReviewerEvent('rollout_reviewer_mark_succeeded_failed', taskId, {
        taskId,
        runId: sourceRunId,
        errorMessage: stateErr instanceof Error ? stateErr.message : String(stateErr),
      });
      throw stateErr;
    }
    this.phase = RunnerPhase.Completed;
    return RolloutReviewerRunner.buildResumeResult({
      taskId,
      runId: sourceRunId,
      artifactId: `pi-art-${taskId}-${sourceRunId}`,
      resultRef,
      output,
      attemptCount: leasedTask.attemptCount,
    });
  }

  /**
   * 从 runs 表恢复 intent 落库前已持久化的 validated output。
   * intent 的存在保证 裁决原子捕获曾成功 (顺序: output → artifact →
   * decision+intent);缺失/损坏 = authority 记录的存储腐坏 → fail loud
   * (storage_unavailable → retryOrFail → max attempts → failed,人工介入)。
   */
  private async recoverIntentOutput(taskId: string, sourceRunId: string): Promise<RolloutReviewerOutputV1> {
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
    // rc-1: 提取 echo 的 lineage 供验证器交叉核对 (持久化前已经过完整
    // validate + lineage echo reconciliation,这里是对存储腐坏的防御)
    let echoedArtifactId: string | undefined;
    if (typeof parsed === 'object' && parsed !== null) {
      const v = (parsed as Record<string, unknown>).sourceEvaluatorArtifactId
        ?? (parsed as Record<string, unknown>).sourceScribeArtifactId;
      if (typeof v === 'string') echoedArtifactId = v;
    }
    // runtime-contract-exempt: ERR-001 minimal shape check then full validator.validate — same pattern as fetchAndParseOutput; the cast only narrows post-validation
    const candidate = parsed as RolloutReviewerOutputV1;
    const rawTask = await this.stateManager.getTask(taskId);
    const reviewMode = await this.resolveReviewModeForTask(rawTask ? hydratePITaskRecord(rawTask) ?? undefined : undefined);
    const vr = await this.validator.validate(candidate, taskId, {
      expectedSourceArtifactId: echoedArtifactId,
      reviewMode,
    });
    if (!vr.valid) {
      throw new PDRuntimeError('storage_unavailable', `completion intent output unrecoverable: run ${sourceRunId} of task ${taskId} failed revalidation (${vr.errors.join('; ')})`);
    }
    return candidate;
  }

  private static buildResumeResult(r: {
    taskId: string;
    runId: string;
    artifactId: string;
    resultRef: string;
    output: RolloutReviewerOutputV1;
    attemptCount: number;
  }): RolloutReviewerRunnerResult {
    return {
      status: 'succeeded',
      taskId: r.taskId,
      runId: r.runId,
      artifactId: r.artifactId,
      resultRef: r.resultRef,
      contextHash: `resume-${r.runId}`,
      output: r.output,
      attemptCount: r.attemptCount,
    };
  }

  /**
   * B: intent 标 APPLIED — transition 已 materialize 后的持久化确认。
   * 写失败 throw (fail loud): 重放会经 materialize 检查安全收敛。
   */
  private async markRevisionIntentAppliedOrThrow(
    taskId: string,
    sourceRunId: string,
    payload: { revisionIteration: number; requiredChanges: string[]; sourceRolloutTaskId: string; sourceArtifactId: string; targetTaskKind: 'scribe' | 'artificer' },
  ): Promise<void> {
    await this.recordRolloutRevisionRouting(taskId, sourceRunId, {
      requiredChanges: payload.requiredChanges,
      revisionIteration: payload.revisionIteration,
      sourceRolloutTaskId: payload.sourceRolloutTaskId,
      sourceArtifactId: payload.sourceArtifactId,
      targetTaskKind: payload.targetTaskKind,
      status: 'applied',
    });
  }

  /** 记录修订路由 (budget 依据) */
  private async recordRolloutRevisionRouting(
    taskId: string,
    sourceRunId: string,
    payload: { requiredChanges: string[]; revisionIteration: number; sourceRolloutTaskId: string; sourceArtifactId: string; targetTaskKind: 'scribe' | 'artificer'; status?: 'pending' | 'applied' },
  ): Promise<void> {
    try {
      const raw = await this.stateManager.getTask(taskId);
      if (!raw) throw new PDRuntimeError('storage_unavailable', 'Rollout verdict metadata missing');
      await this.stateManager.applyFencedDiagnosticJson(this.requireLeaseFence(), diagnosticJson => {
        const piTask = hydratePITaskRecord({ ...raw, diagnosticJson: diagnosticJson ?? undefined });
        if (!piTask || piTask.completionIntent?.sourceRunId !== sourceRunId || piTask.completionIntent?.revisionIteration !== payload.revisionIteration) {
          throw new PDRuntimeError('execution_failed', 'Rollout revision intent changed before receipt write');
        }
        return createPITaskDiagnosticJson(mergePITaskMetadata(piTask, { rolloutRevisionPayload: payload }));
      });
    } catch (err) {
      // C (外部复核): routing intent 持久化失败必须 fail loud (caller 已把
      // record 前置于 reopen — 此 throw 阻止无 budget 记录的 reopen 发生)
      this.emitRolloutReviewerEvent('rollout_revision_record_failed', taskId, {
        errorMessage: err instanceof Error ? err.message : String(err),
        nextAction: 'task_will_retry; record is idempotent overwrite',
      });
      throw err;
    }
  }

  /** C: 显式 fail-loud 包装 — routing intent 是 transition 的组成部分。 */
  private async recordRolloutRevisionRoutingOrThrow(
    taskId: string,
    sourceRunId: string,
    payload: { requiredChanges: string[]; revisionIteration: number; sourceRolloutTaskId: string; sourceArtifactId: string; targetTaskKind: 'scribe' | 'artificer'; status?: 'pending' | 'applied' },
  ): Promise<void> {
    await this.recordRolloutRevisionRouting(taskId, sourceRunId, payload);
  }

  private async handleRuntimeFailure(
    taskId: string,
    task: TaskRecord,
    runStatus: RunStatus,
  ): Promise<RolloutReviewerRunnerResult> {
    const errorCategory = this.mapRunStatusToErrorCategory(runStatus.status);

    this.emitRolloutReviewerEvent('rollout_reviewer_run_failed', taskId, {
      runStatus: runStatus.status,
      errorCategory,
    });

    return this.retryOrFail({
      taskId,
      task,
      errorCategory,
      failureReason: `Runtime execution ended with status: ${runStatus.status}`,
    });
  }

  private async handleValidationError(ctx: ValidationErrorContext): Promise<RolloutReviewerRunnerResult> {
    const category = (ctx.errorCategory ?? 'output_invalid') as PDErrorCategory;

    this.emitRolloutReviewerEvent('rollout_reviewer_output_invalid', ctx.taskId, {
      errorCount: ctx.errors.length,
      errorCategory: category,
    });

    return this.retryOrFail({
      taskId: ctx.taskId,
      task: ctx.task,
      errorCategory: category,
      failureReason: `Validation failed: ${ctx.errors.join('; ')}`,
    });
  }

  private async handleLeaseOrPhaseError(
    taskId: string,
    error: unknown,
  ): Promise<RolloutReviewerRunnerResult> {
    const classified = this.classifyError(error);

    if (classified.category === 'lease_conflict') {
      this.emitRolloutReviewerEvent('rollout_reviewer_run_failed', taskId, {
        errorCategory: 'lease_conflict',
        errorMessage: classified.message,
      });
      return {
        status: 'failed',
        taskId,
        errorCategory: 'lease_conflict',
        failureReason: classified.message,
        attemptCount: 1,
      };
    }

    this.emitRolloutReviewerEvent('rollout_reviewer_run_failed', taskId, {
      errorCategory: classified.category,
      errorMessage: classified.message,
    });

    const task: TaskRecord = {
      taskId,
      taskKind: 'rollout_reviewer',
      status: 'leased',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      attemptCount: 1,
      maxAttempts: this.resolvedOptions.defaultMaxAttempts,
    };
    return this.retryOrFail({ taskId, task, errorCategory: classified.category, failureReason: classified.message });
  }

  private async handlePostLeaseError(
    taskId: string,
    task: TaskRecord,
    error: unknown,
  ): Promise<RolloutReviewerRunnerResult> {
    const { category } = this.classifyError(error);
    if (category === 'lease_conflict' || !await this.stateManager.assertLeaseOwned(this.requireLeaseFence())) {
      return { status: 'failed', taskId, errorCategory: 'lease_conflict', failureReason: 'Rollout lease no longer owned', attemptCount: task.attemptCount };
    }


    this.emitRolloutReviewerEvent('rollout_reviewer_run_failed', taskId, {
      errorCategory: category,
    });

    // The adapter may include provider response text in a thrown error. Only
    // classified codes and validated schema paths cross the telemetry boundary.
    return this.retryOrFail({
      taskId,
      task,
      errorCategory: category,
      failureReason: `Rollout reviewer attempt failed (${category}).${reviewFailureHint(error)}`,
    });
  }

  private async retryOrFail(ctx: FailureContext): Promise<RolloutReviewerRunnerResult> {
    if (this.isPermanentError(ctx.errorCategory)) {
      try {
        await this.stateManager.markTaskFailed(ctx.taskId, ctx.errorCategory, undefined, this.requireLeaseFence(), this.requireExecutionRunId());
      } catch (stateErr) {
        this.emitRolloutReviewerEvent('rollout_reviewer_mark_failed_error', ctx.taskId, {
          errorCategory: 'storage_unavailable',
          attemptCount: ctx.task.attemptCount,
          errorMessage: stateErr instanceof Error ? stateErr.message : String(stateErr),
        });
        return {
          status: 'failed',
          taskId: ctx.taskId,
          errorCategory: 'storage_unavailable',
          failureReason: `State manager error: ${ctx.failureReason}`,
          attemptCount: ctx.task.attemptCount,
        };
      }
      this.emitRolloutReviewerEvent('rollout_reviewer_task_failed', ctx.taskId, {
        errorCategory: ctx.errorCategory,
        attemptCount: ctx.task.attemptCount,
        failureReason: ctx.failureReason,
      });
      this.phase = RunnerPhase.Failed;
      return {
        status: 'failed',
        taskId: ctx.taskId,
        errorCategory: ctx.errorCategory,
        failureReason: ctx.failureReason,
        attemptCount: ctx.task.attemptCount,
      };
    }

    const shouldRetry = this.stateManager.getRetryPolicy().shouldRetry(ctx.task);
    if (shouldRetry) {
      try {
        await this.stateManager.markTaskRetryWait(
          ctx.taskId, ctx.errorCategory, `rollout_reviewer_retry_wait:${ctx.errorCategory}`,
          this.requireLeaseFence(), this.requireExecutionRunId(),
        );
      } catch (stateErr) {
        this.emitRolloutReviewerEvent('rollout_reviewer_mark_retry_error', ctx.taskId, {
          errorCategory: 'storage_unavailable',
          attemptCount: ctx.task.attemptCount,
          errorMessage: stateErr instanceof Error ? stateErr.message : String(stateErr),
        });
        return {
          status: 'failed',
          taskId: ctx.taskId,
          errorCategory: 'storage_unavailable',
          failureReason: `State manager error: ${ctx.failureReason}`,
          attemptCount: ctx.task.attemptCount,
        };
      }
      this.emitRolloutReviewerEvent('rollout_reviewer_task_retried', ctx.taskId, {
        errorCategory: ctx.errorCategory,
        attemptCount: ctx.task.attemptCount,
      });
      this.phase = RunnerPhase.RetryWaiting;
      return {
        status: 'retried',
        taskId: ctx.taskId,
        errorCategory: ctx.errorCategory,
        failureReason: ctx.failureReason,
        attemptCount: ctx.task.attemptCount,
      };
    }

    // Exhaustion explains why the scheduler stopped, not why the run failed.
    // The fenced store should keep the classified cause in both task and run.
    const terminalReason = 'max_attempts_exceeded';
    const failureReason = `Max attempts exceeded: rollout reviewer failed (${ctx.errorCategory}).`;
    try {
      await this.stateManager.markTaskFailed(ctx.taskId, ctx.errorCategory, undefined, this.requireLeaseFence(), this.requireExecutionRunId());
    } catch (stateErr) {
      this.emitRolloutReviewerEvent('rollout_reviewer_mark_failed_error', ctx.taskId, {
        errorCategory: 'storage_unavailable',
        attemptCount: ctx.task.attemptCount,
        errorMessage: stateErr instanceof Error ? stateErr.message : String(stateErr),
      });
      return {
        status: 'failed',
        taskId: ctx.taskId,
        errorCategory: 'storage_unavailable',
        failureReason: `State manager error: ${ctx.failureReason}`,
        attemptCount: ctx.task.attemptCount,
      };
    }
    this.emitRolloutReviewerEvent('rollout_reviewer_task_failed', ctx.taskId, {
      errorCategory: ctx.errorCategory,
      terminalReason,
      attemptCount: ctx.task.attemptCount,
      failureReason,
    });
    this.phase = RunnerPhase.Failed;
    return {
      status: 'failed',
      taskId: ctx.taskId,
      errorCategory: ctx.errorCategory,
      terminalReason,
      failureReason,
      attemptCount: ctx.task.attemptCount,
    };
  }

  // eslint-disable-next-line @typescript-eslint/class-methods-use-this
  private isPermanentError(category: PDErrorCategory): boolean {
    return ROLLOUT_REVIEWER_PERMANENT_ERROR_CATEGORIES.has(category);
  }

  // eslint-disable-next-line @typescript-eslint/class-methods-use-this
  private classifyError(error: unknown): { category: PDErrorCategory; message: string } {
    if (error instanceof PDRuntimeError) {
      return { category: error.category, message: error.message };
    }
    if (error instanceof Error) {
      return { category: 'execution_failed', message: error.message };
    }
    return { category: 'execution_failed', message: String(error) };
  }

  // eslint-disable-next-line @typescript-eslint/class-methods-use-this
  private mapRunStatusToErrorCategory(status: string): PDErrorCategory {
    switch (status) {
      case 'failed': return 'execution_failed';
      case 'timed_out': return 'timeout';
      case 'cancelled': return 'cancelled';
      default: return 'execution_failed';
    }
  }

  // eslint-disable-next-line @typescript-eslint/class-methods-use-this
  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}

export { DEFAULT_ROLLOUT_REVIEWER_RUNNER_OPTIONS };
