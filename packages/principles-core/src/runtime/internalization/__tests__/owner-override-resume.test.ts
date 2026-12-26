/**
 * PRI-629 — Owner verdict override 的 runner 级集成测试（SPEC §10/§14/§30）。
 *
 * 验收矩阵对应:
 *   - Evaluator Accept: 不重新调用 LLM (runtimeAdapter.startRun 未被调用)
 *   - Evaluator Accept: machine verdict 仍是 needs_revision (INV-03)
 *   - Evaluator Accept: effective decision = approved → 任务 succeeded,
 *     principle bearer 被 validated (复用既有 approved side effects)
 *   - Evaluator Reject: 无 side effects、terminal
 *   - Rollout Accept low-risk: 经注入的 dispatchActivation 正常 activation
 *   - Rollout Accept high-risk (dispatcher 返回 queued_for_approval): completed
 *   - Rollout Reject: dispatch 未被调用
 *   - crash 窗口: applied-but-not-terminal 的 resolution 重放收敛 (无 LLM)
 *   - P0: orchestrator 的 repair reopen 使用 epoch-aware causeId
 */
import { describe, it, expect, vi } from 'vitest';
import { EvaluatorRunner } from '../evaluator-runner.js';
import { RolloutReviewerRunner } from '../rollout-reviewer-runner.js';
import { InternalizationOrchestrator } from '../internalization-orchestrator.js';
import { DefaultEvaluatorValidator } from '../evaluator-output.js';
import { DefaultRolloutReviewerValidator } from '../rollout-reviewer-output.js';
import { MemoryPIArtifactStore } from '../pi-artifact-store.js';
import { MemoryTaskStore } from '../../store/task/memory-task-store.js';
import { hydratePITaskRecord, createPITaskDiagnosticJson, type PITaskMetadata, type OwnerResolutionRecord, type HumanReviewContext } from '../pitask-metadata.js';
import { HUMAN_REVIEW_REASON } from '../owner-review.js';
import type { TaskRecord } from '../../task-status.js';
import { fencedStateManager as fenced, installVerdictCommitMock } from '../../__tests__/fixtures/fenced-state-manager.js';

const EVAL_ID = 'evaluator-001';
const ARTIFER_ID = 'artificer-repair-evaluator-001-r2';
const SCRIBE_ID = 'scribe-001';
const ROLLOUT_ID = 'rollout-reviewer-001';
const RUN_ID = 'run-evaluator-001';
const EVAL_ARTIFACT_ID = `pi-art-${EVAL_ID}-${RUN_ID}`;
const SCRIBE_ARTIFACT_ID = 'pi-art-scribe-001';
const ARTIFICER_ARTIFACT_ID = 'pi-art-artificer-current';

// PRI-1293 Phase 3: 血缘可证明的 dreamer 根 — 修复轮完成后的来源 evaluator
// reopen 走新的血缘门禁, 夹具链必须可回溯根 dreamer (taskId 非 UUID + seed
// 顶层 candidateId)。
const RESUME_DREAMER_ROOT = 'dreamer-resume-root';

function dreamerRootTask(): TaskRecord {
  return {
    taskId: RESUME_DREAMER_ROOT,
    taskKind: 'dreamer',
    status: 'succeeded',
    attemptCount: 1,
    maxAttempts: 3,
    createdAt: '2026-08-28T00:00:00.000Z',
    updatedAt: '2026-08-28T00:00:00.000Z',
    diagnosticJson: JSON.stringify({
      pi_metadata: {
        dependencyTaskIds: [], channel: 'prompt', timeoutMs: 300_000,
        inputArtifactRefs: [], outputArtifactRefs: [],
      },
      candidateId: 'cand-resume-root',
    }),
  };
}

function meta(overrides: Partial<PITaskMetadata> = {}): PITaskMetadata {
  return {
    dependencyTaskIds: [ARTIFER_ID],
    parentTaskId: RESUME_DREAMER_ROOT,
    channel: 'prompt',
    timeoutMs: 300_000,
    inputArtifactRefs: [],
    outputArtifactRefs: [],
    ...(overrides.repairPayload !== undefined ? { repairTaskRole: 'repair_artificer' as const } : {}),
    ...overrides,
  };
}

/** Narrow a nullable read: a missing row must fail the test, not silently pass. */
function mustGet<T>(value: T | null | undefined, label: string): T {
  if (value === null || value === undefined) throw new Error(`expected ${label} to exist`);
  return value;
}

function task(input: {
  taskId: string;
  taskKind: string;
  status: TaskRecord['status'];
  meta: PITaskMetadata;
}): TaskRecord {
  const { taskId, taskKind, status, meta: m } = input;
  return {
    taskId, taskKind, status, attemptCount: 0, maxAttempts: 3,
    createdAt: '2026-08-29T00:00:00.000Z', updatedAt: '2026-08-29T00:00:00.000Z',
    diagnosticJson: createPITaskDiagnosticJson(m),
  };
}

function nhrContext(reasonCode: string): HumanReviewContext {
  return {
    reasonCode, sourceRunId: RUN_ID, sourceArtifactId: EVAL_ARTIFACT_ID,
    sourceArtifactHash: 'a'.repeat(64), revisionEpoch: 0, createdAt: '2026-08-30T00:00:00.000Z',
  };
}

function resolution(action: 'accept_current' | 'reject_current', effectiveDecision: string, status: 'pending' | 'applied'): OwnerResolutionRecord {
  return {
    resolutionId: 'ores_test1', reviewKey: 'odk_test', action, status,
    ownerId: 'owner-1', decidedAt: '2026-08-30T01:00:00.000Z',
    ...(status === 'applied' ? { appliedAt: '2026-08-30T01:00:05.000Z' } : {}),
    sourceRunId: RUN_ID, sourceArtifactId: EVAL_ARTIFACT_ID, sourceArtifactHash: 'a'.repeat(64),
    revisionEpoch: 0, machineDecision: 'needs_revision',
    effectiveDecision: effectiveDecision as OwnerResolutionRecord['effectiveDecision'],
  };
}

const evaluatorOutput = {
  taskId: EVAL_ID,
  sourceArtificerArtifactId: ARTIFICER_ARTIFACT_ID,
  evaluation: {
    decision: 'needs_revision', summary: 'gaps remain', score: 0.72,
    strengths: ['clear structure'], concerns: ['c1'], requiredChanges: ['fix timeout'],
  },
  sourceTrace: { artificerArtifactId: ARTIFICER_ARTIFACT_ID, scribeArtifactId: SCRIBE_ARTIFACT_ID },
  risks: [], generatedAt: '2026-08-30T00:00:00.000Z',
};

function makeArtifacts(output: unknown = evaluatorOutput): MemoryPIArtifactStore {
  const store = new MemoryPIArtifactStore();
  void store.upsertArtifact({
    artifactId: SCRIBE_ARTIFACT_ID, artifactKind: 'principle', sourceTaskId: SCRIBE_ID,
    lineageArtifactIds: [], validationStatus: 'pending',
    contentJson: JSON.stringify({ principleDraft: { title: 't', statement: 's' }, generatedAt: 'x' }),
    createdAt: '2026-08-29T00:00:00.000Z', updatedAt: '2026-08-29T00:00:00.000Z',
  });
  void store.upsertArtifact({
    artifactId: ARTIFICER_ARTIFACT_ID, artifactKind: 'principle', sourceTaskId: ARTIFER_ID,
    lineageArtifactIds: [SCRIBE_ARTIFACT_ID], validationStatus: 'pending',
    contentJson: JSON.stringify({ implementationSummary: 'current implementation', affectedTools: ['read'], generatedAt: 'x' }),
    createdAt: '2026-08-29T00:00:00.000Z', updatedAt: '2026-08-29T00:00:00.000Z',
  });
  void store.upsertArtifact({
    artifactId: EVAL_ARTIFACT_ID, artifactKind: 'principle', sourceTaskId: EVAL_ID,
    lineageArtifactIds: [], validationStatus: 'pending',
    contentJson: JSON.stringify(output),
    createdAt: '2026-08-29T00:00:00.000Z', updatedAt: '2026-08-29T00:00:00.000Z',
  });
  return store;
}

/** MemoryTaskStore 支撑的忠实 in-memory stateManager(读写语义与 SQLite 一致) */
function makeHarness(tasks: TaskRecord[], artifacts: MemoryPIArtifactStore, runOutput: unknown = evaluatorOutput) {
  const [firstTask] = tasks;
  if (!firstTask) throw new Error('makeHarness requires at least one task');
  const store = new MemoryTaskStore();
  const rows = tasks.some((entry) => entry.taskId === RESUME_DREAMER_ROOT)
    ? tasks
    : [dreamerRootTask(), ...tasks];
  for (const t of rows) void store.createTask({ ...t });
  const runs = new Map([
    [RUN_ID, { runId: RUN_ID, taskId: EVAL_ID, runtimeKind: 'evaluator', outputPayload: JSON.stringify(runOutput) }],
  ]);
  const startRun = vi.fn();
  const stateManager = fenced({
    piArtifactStore: artifacts,
    // SPEC-002 harness fidelity: production leasing flips pending → leased and
    // completion writes are fenced leased-terminal edges. The fake used to skip
    // the flip, so completion wrote pending → succeeded — an edge no production
    // path can take. The flip mirrors the real lifecycle point.
    async acquireLease() {
      const row = await store.getTask(firstTask.taskId);
      if (row !== null && row.status === 'pending') await store.updateTask(firstTask.taskId, { status: 'leased' });
      return store.getTask(firstTask.taskId);
    },
    async getTask(id: string) { return store.getTask(id); },
    async listTasks() { return [] as TaskRecord[]; },
    async getRunsByTask(id: string) { return [...runs.values()].filter((r) => r.taskId === id); },
    async updateRunOutput() { return undefined; },
    async updateTask(id: string, patch: Parameters<MemoryTaskStore['updateTask']>[1], options?: Parameters<MemoryTaskStore['updateTask']>[2]) { return store.updateTask(id, patch, options); },
    async updateTaskDiagnosticJson(id: string, json: string) { await store.updateTask(id, { diagnosticJson: json }); },
    // eslint-disable-next-line @typescript-eslint/max-params -- 镜像生产 stateManager CAS 签名 (第4参为前提)。
    async updateTaskIfDiagnosticJsonUnchanged(id: string, expected: string | null, patch: Parameters<MemoryTaskStore['updateTask']>[1], options?: Record<string, unknown>) {
      return store.updateTaskIfDiagnosticJsonUnchanged(id, expected, patch, options);
    },
    async markTaskSucceeded(id: string, resultRef: string) { await store.updateTask(id, { status: 'succeeded', resultRef }); },
    async markTaskFailed(id: string, lastError: TaskRecord['lastError']) { await store.updateTask(id, { status: 'failed' as const, lastError }); },
    getRetryPolicy: () => ({ shouldRetry: () => false }),
  });
  installVerdictCommitMock(stateManager, artifacts);
  const runtimeAdapter = {
    startRun,
    pollRun: vi.fn(),
    fetchOutput: vi.fn(),
    cancelRun: vi.fn(),
  };
  const eventEmitter = { emitTelemetry: vi.fn() };
  return { stateManager, runtimeAdapter, eventEmitter, store, startRun };
}

function flippedEvaluatorTask(res: OwnerResolutionRecord): TaskRecord {
  return task({
    taskId: EVAL_ID,
    taskKind: 'evaluator',
    status: 'pending',
    meta: meta({
      runnerDecision: 'needs_revision',
      completionIntent: { decision: 'needs_revision', sourceRunId: RUN_ID, revisionEpoch: 0, status: 'pending' },
      humanReviewContext: nhrContext(HUMAN_REVIEW_REASON.evaluatorRepairBudgetExhausted),
      ownerResolutions: [res],
    }),
  });
}

const artificerR2 = task({
  taskId: ARTIFER_ID,
  taskKind: 'artificer',
  status: 'succeeded',
  meta: meta({
    dependencyTaskIds: [SCRIBE_ID],
    parentTaskId: EVAL_ID,
    correlationId: 'cand-resume-root',
    repairPayload: {
      requiredChanges: ['fix timeout'], concerns: ['c1'], previousScore: 0.7,
      repairIteration: 2, sourceArtificerArtifactId: 'pi-art-artificer-old', sourceEvaluatorTaskId: EVAL_ID,
    },
  }),
});

const scribeTask = task({
  taskId: SCRIBE_ID,
  taskKind: 'scribe',
  status: 'succeeded',
  meta: meta({ dependencyTaskIds: [] }),
});

// ── Evaluator ─────────────────────────────────────────────────────────────────

describe('PRI-629 evaluator owner override resume (no LLM, INV-03)', () => {
  it('accept_current: resumes durable output, approves via override, never calls the LLM', async () => {
    const artifacts = makeArtifacts();
    const h = makeHarness([flippedEvaluatorTask(resolution('accept_current', 'approved', 'pending')), artificerR2, scribeTask], artifacts);
    const runner = new EvaluatorRunner(
      { stateManager: h.stateManager, runtimeAdapter: h.runtimeAdapter as never, eventEmitter: h.eventEmitter, artifactStore: artifacts, validator: new DefaultEvaluatorValidator() },
      { owner: 'test', runtimeKind: 'evaluator' },
    );
    const result = await runner.run(EVAL_ID);
    expect(result.status).toBe('succeeded');
    // SPEC §33: 不重新调用 LLM
    expect(h.startRun).not.toHaveBeenCalled();
    const after = hydratePITaskRecord(mustGet(await h.stateManager.getTask(EVAL_ID), 'evaluator task'));
    // INV-03: 机器判定永久保留
    expect(after?.runnerDecision).toBe('needs_revision');
    expect(after?.status).toBe('succeeded');
    expect(after?.ownerResolutions?.[0]?.status).toBe('applied');
    expect(after?.completionIntent?.status).toBe('applied');
    // approved side effect: principle bearer 被 validated (复用既有 effects)
    expect((await artifacts.getArtifactById(SCRIBE_ARTIFACT_ID))?.validationStatus).toBe('validated');
  });

  it('applied-but-not-terminal crash window replays the same resolution (still no LLM)', async () => {
    const artifacts = makeArtifacts();
    const h = makeHarness([flippedEvaluatorTask(resolution('accept_current', 'approved', 'applied')), artificerR2, scribeTask], artifacts);
    const runner = new EvaluatorRunner(
      { stateManager: h.stateManager, runtimeAdapter: h.runtimeAdapter as never, eventEmitter: h.eventEmitter, artifactStore: artifacts, validator: new DefaultEvaluatorValidator() },
      { owner: 'test', runtimeKind: 'evaluator' },
    );
    const result = await runner.run(EVAL_ID);
    expect(result.status).toBe('succeeded');
    expect(h.startRun).not.toHaveBeenCalled();
    expect((await h.stateManager.getTask(EVAL_ID))?.status).toBe('succeeded');
  });

  it('reject_current: terminal without side effects and without LLM', async () => {
    const artifacts = makeArtifacts();
    const h = makeHarness([flippedEvaluatorTask(resolution('reject_current', 'rejected', 'pending')), artificerR2, scribeTask], artifacts);
    const runner = new EvaluatorRunner(
      { stateManager: h.stateManager, runtimeAdapter: h.runtimeAdapter as never, eventEmitter: h.eventEmitter, artifactStore: artifacts, validator: new DefaultEvaluatorValidator() },
      { owner: 'test', runtimeKind: 'evaluator' },
    );
    const result = await runner.run(EVAL_ID);
    expect(result.status).toBe('succeeded');
    expect(h.startRun).not.toHaveBeenCalled();
    expect((await artifacts.getArtifactById(SCRIBE_ARTIFACT_ID))?.validationStatus).toBe('pending');
    const after = hydratePITaskRecord(mustGet(await h.stateManager.getTask(EVAL_ID), 'evaluator task'));
    expect(after?.ownerResolutions?.[0]?.effectiveDecision).toBe('rejected');
    expect(after?.runnerDecision).toBe('needs_revision');
  });

  it('supersedes a stale owner resolution and evaluates the revised artificer input instead of failing permanently', async () => {
    const staleOutput = {
      ...evaluatorOutput,
      sourceArtificerArtifactId: 'pi-art-artificer-old',
      sourceTrace: { ...evaluatorOutput.sourceTrace, artificerArtifactId: 'pi-art-artificer-old' },
    };
    const artifacts = makeArtifacts(staleOutput);
    const h = makeHarness(
      [flippedEvaluatorTask(resolution('accept_current', 'approved', 'pending')), artificerR2, scribeTask],
      artifacts,
      staleOutput,
    );
    h.startRun.mockResolvedValue({ runId: 'run-evaluator-current' });
    h.runtimeAdapter.pollRun.mockResolvedValue({ runId: 'run-evaluator-current', status: 'succeeded' });
    const freshOutput = {
      ...evaluatorOutput,
      evaluation: {
        ...evaluatorOutput.evaluation,
        priorRequirementStatuses: [{ id: 'req-1', status: 'resolved' }],
        requirementLedger: [{ id: 'req-1', statement: 'fix timeout', status: 'resolved' }],
      },
    };
    h.runtimeAdapter.fetchOutput.mockResolvedValue({ payload: freshOutput });
    const runner = new EvaluatorRunner(
      { stateManager: h.stateManager, runtimeAdapter: h.runtimeAdapter as never, eventEmitter: h.eventEmitter, artifactStore: artifacts, validator: new DefaultEvaluatorValidator() },
      { owner: 'test', runtimeKind: 'evaluator' },
    );

    const result = await runner.run(EVAL_ID);

    expect(result.status).toBe('succeeded');
    expect(h.startRun).toHaveBeenCalledTimes(1);
    const after = hydratePITaskRecord(mustGet(await h.stateManager.getTask(EVAL_ID), 'evaluator task'));
    expect(after?.status).toBe('succeeded');
    expect(after?.ownerResolutions?.[0]?.status).toBe('superseded');
    expect(after?.ownerResolutions?.[0]?.supersededReason).toBe('input_artifact_stale');
  });
});

// ── Rollout ───────────────────────────────────────────────────────────────────

const rolloutOutput = {
  taskId: ROLLOUT_ID,
  sourceEvaluatorArtifactId: EVAL_ARTIFACT_ID,
  review: {
    decision: 'needs_revision', confidence: 0.8, summary: 'rollout gaps',
    requiredChanges: ['improve wording'], rolloutRisks: ['r'], safetyChecks: ['s'],
  },
  sourceTrace: { evaluatorArtifactId: EVAL_ARTIFACT_ID },
  risks: [],
  generatedAt: '2026-08-30T00:00:00.000Z',
};

function rolloutHarness(res: OwnerResolutionRecord, dispatchDecision: string | null, scribeValidated = true) {
  const artifacts = makeArtifacts();
  if (scribeValidated) {
    void artifacts.updateValidationStatus(SCRIBE_ARTIFACT_ID, 'validated');
  }
  const rolloutTask = task({
    taskId: ROLLOUT_ID,
    taskKind: 'rollout_reviewer',
    status: 'pending',
    meta: meta({
      dependencyTaskIds: [EVAL_ID],
      runnerDecision: 'needs_revision',
      completionIntent: { decision: 'needs_revision', sourceRunId: RUN_ID, revisionEpoch: 0, status: 'applied', effect: 'needs_human_review' },
      humanReviewContext: nhrContext(HUMAN_REVIEW_REASON.rolloutRevisionBudgetExhausted),
      ownerResolutions: [res],
    }),
  });
  // evaluator 依赖存在 (lineage 可解析)
  const evalSucceeded = task({
    taskId: EVAL_ID,
    taskKind: 'evaluator',
    status: 'succeeded',
    meta: meta({
      dependencyTaskIds: [ARTIFER_ID], runnerDecision: 'approved',
    }),
  });
  const store = new MemoryTaskStore();
  for (const t of [rolloutTask, evalSucceeded, artificerR2, scribeTask]) void store.createTask({ ...t });
  const runs = new Map([
    [RUN_ID, { runId: RUN_ID, taskId: ROLLOUT_ID, runtimeKind: 'rollout_reviewer', outputPayload: JSON.stringify(rolloutOutput) }],
  ]);
  const startRun = vi.fn();
  const dispatchActivation = vi.fn().mockResolvedValue({
    decision: dispatchDecision, activationId: 'act-1', reason: null,
  });
  const stateManager = fenced({
    piArtifactStore: artifacts,
    async acquireLease() {
      const row = await store.getTask(ROLLOUT_ID);
      if (row !== null && row.status === 'pending') await store.updateTask(ROLLOUT_ID, { status: 'leased' });
      return store.getTask(ROLLOUT_ID);
    },
    async getTask(id: string) { return store.getTask(id); },
    async listTasks() { return [] as TaskRecord[]; },
    async getRunsByTask(id: string) { return [...runs.values()].filter((r) => r.taskId === id); },
    async updateTask(id: string, patch: Parameters<MemoryTaskStore['updateTask']>[1], options?: Parameters<MemoryTaskStore['updateTask']>[2]) { return store.updateTask(id, patch, options); },
    async updateTaskDiagnosticJson(id: string, json: string) { await store.updateTask(id, { diagnosticJson: json }); },
    // eslint-disable-next-line @typescript-eslint/max-params -- 镜像生产 stateManager CAS 签名 (第4参为前提)。
    async updateTaskIfDiagnosticJsonUnchanged(id: string, expected: string | null, patch: Parameters<MemoryTaskStore['updateTask']>[1], options?: Record<string, unknown>) {
      return store.updateTaskIfDiagnosticJsonUnchanged(id, expected, patch, options);
    },
    async markTaskSucceeded(id: string, resultRef: string) { await store.updateTask(id, { status: 'succeeded', resultRef }); },
    getRetryPolicy: () => ({ shouldRetry: () => false }),
  });
  installVerdictCommitMock(stateManager, artifacts);
  const runner = new RolloutReviewerRunner(
    {
      stateManager: stateManager,
      runtimeAdapter: { startRun, pollRun: vi.fn(), fetchOutput: vi.fn(), cancelRun: vi.fn() } as never,
      eventEmitter: { emitTelemetry: vi.fn() },
      artifactStore: artifacts,
      validator: new DefaultRolloutReviewerValidator(),
      ...(dispatchDecision !== null ? { dispatchActivation } : {}),
    },
    { owner: 'test', runtimeKind: 'rollout_reviewer' },
  );
  return { runner, startRun, dispatchActivation, stateManager, artifacts };
}

describe('PRI-629 rollout owner override resume (INV-08)', () => {
  it('accept_current low-risk: dispatches through the injected dispatcher (activated)', async () => {
    const h = rolloutHarness(resolution('accept_current', 'approve_rollout', 'pending'), 'activated');
    const result = await h.runner.run(ROLLOUT_ID);
    expect(result.status).toBe('succeeded');
    expect(h.startRun).not.toHaveBeenCalled();
    expect(h.dispatchActivation).toHaveBeenCalledTimes(1);
    expect((await h.stateManager.getTask(ROLLOUT_ID))?.status).toBe('succeeded');
    const after = hydratePITaskRecord(mustGet(await h.stateManager.getTask(ROLLOUT_ID), 'rollout task'));
    expect(after?.runnerDecision).toBe('needs_revision');
    expect(after?.ownerResolutions?.[0]?.status).toBe('applied');
  });

  it('accept_current high-risk (dispatcher queues approval): completed, no direct activation', async () => {
    const h = rolloutHarness(resolution('accept_current', 'approve_rollout', 'pending'), 'queued_for_approval');
    const result = await h.runner.run(ROLLOUT_ID);
    expect(result.status).toBe('succeeded');
    expect(h.startRun).not.toHaveBeenCalled();
    expect(h.dispatchActivation).toHaveBeenCalledTimes(1);
    // 高风险路径: dispatcher 决定 queued — approval 仍是独立门 (INV-08)
    expect((await h.stateManager.getTask(ROLLOUT_ID))?.status).toBe('succeeded');
  });

  it('P0 review: accept downstream dispatch refusal → recovery NHR but resolution APPLIED (no dead-end)', async () => {
    const h = rolloutHarness(resolution('accept_current', 'approve_rollout', 'pending'), 'refused');
    const result = await h.runner.run(ROLLOUT_ID);
    expect(result.status).toBe('succeeded');
    expect(h.startRun).not.toHaveBeenCalled();
    // 任务进入 recovery 类 NHR (dispatch 拒绝是技术故障)
    const after = hydratePITaskRecord(mustGet(await h.stateManager.getTask(ROLLOUT_ID), 'rollout task'));
    expect(after?.status).toBe('needs_human_review');
    expect(after?.humanReviewContext?.reasonCode).toContain('rollout_dispatch');
    // P0 核心: Owner 裁决已被执行 — resolution 必须标 applied,不得停留 pending
    expect(after?.ownerResolutions?.[0]?.status).toBe('applied');
  });

  it('reject_current: no dispatch, terminal, machine verdict preserved', async () => {
    const h = rolloutHarness(resolution('reject_current', 'reject', 'pending'), 'activated');
    const result = await h.runner.run(ROLLOUT_ID);
    expect(result.status).toBe('succeeded');
    expect(h.startRun).not.toHaveBeenCalled();
    expect(h.dispatchActivation).not.toHaveBeenCalled();
    const after = hydratePITaskRecord(mustGet(await h.stateManager.getTask(ROLLOUT_ID), 'rollout task'));
    expect(after?.ownerResolutions?.[0]?.effectiveDecision).toBe('reject');
    expect(after?.runnerDecision).toBe('needs_revision');
  });
});

// ── P0: orchestrator repair reopen uses epoch-aware causeId ──────────────────

describe('PRI-629 P0: epoch-aware repair reopen (SPEC §12)', () => {
  function orchestratorHarness(evaluatorCauseId: string | undefined, artificerRevisionCount?: number) {
    const evalTask = task({
      taskId: EVAL_ID,
      taskKind: 'evaluator',
      status: 'needs_human_review',
      meta: meta({
        runnerDecision: 'needs_revision',
        revisionCount: 1,
        ...(evaluatorCauseId !== undefined ? { revisionCauseId: evaluatorCauseId } : {}),
      }),
    });
    const repair = task({
      taskId: ARTIFER_ID,
      taskKind: 'artificer',
      status: 'succeeded',
      meta: meta({
        dependencyTaskIds: [SCRIBE_ID],
        parentTaskId: EVAL_ID,
        correlationId: 'cand-resume-root',
        revisionCount: artificerRevisionCount,
        repairPayload: {
          requiredChanges: ['fix'], concerns: [], previousScore: 0.7, repairIteration: 2,
          sourceArtificerArtifactId: 'pi-art-old', sourceEvaluatorTaskId: EVAL_ID,
        },
      }),
    });
    const store = new MemoryTaskStore();
    for (const t of [dreamerRootTask(), evalTask, repair, scribeTask]) void store.createTask({ ...t });
    const stateManager = {
      async getTask(id: string) { return store.getTask(id); },
      async listTasks() { return [] as TaskRecord[]; },
      async updateTask(id: string, patch: Parameters<MemoryTaskStore['updateTask']>[1], options?: Parameters<MemoryTaskStore['updateTask']>[2]) { return store.updateTask(id, patch, options); },
      async updateTaskDiagnosticJson(id: string, json: string) { await store.updateTask(id, { diagnosticJson: json }); },
      // eslint-disable-next-line @typescript-eslint/max-params -- 镜像生产 stateManager CAS 签名 (第4参为前提)。
      async updateTaskIfDiagnosticJsonUnchanged(id: string, expected: string | null, patch: Parameters<MemoryTaskStore['updateTask']>[1], options?: Record<string, unknown>) {
        return store.updateTaskIfDiagnosticJsonUnchanged(id, expected, patch, options);
      },
      async getRunsByTask() { return []; },
    };
    return { orchestrator: new InternalizationOrchestrator({ stateManager: stateManager as never }, { owner: 'test', runtimeKind: 'test' }), store };
  }

  it('rc0 completion with evaluator already carrying `repair-<id>` → no-op replay', async () => {
    const { orchestrator, store } = orchestratorHarness(`repair-${ARTIFER_ID}`);
    const result = await orchestrator.commitNextTaskProposal(ARTIFER_ID);
    expect(result.decision).toBe('revision_reopen_noop');
    expect(hydratePITaskRecord(mustGet(await store.getTask(EVAL_ID), 'evaluator task'))?.revisionCount).toBe(1);
  });

  it('owner revision epoch (rc1) completion → NEW causeId → real reopen (revisionCount +1)', async () => {
    const { orchestrator, store } = orchestratorHarness(`repair-${ARTIFER_ID}`, 1);
    const result = await orchestrator.commitNextTaskProposal(ARTIFER_ID);
    expect(result.decision).toBe('revision_reopened');
    const after = hydratePITaskRecord(mustGet(await store.getTask(EVAL_ID), 'evaluator task'));
    expect(after?.revisionCount).toBe(2);
    expect(after?.revisionCauseId).toBe(`repair-${ARTIFER_ID}-rc1`);
    // 新 epoch: 旧 verdict/intent 被清空 — evaluator 将重新评估
    expect(after?.runnerDecision).toBeUndefined();
    expect(after?.completionIntent).toBeUndefined();
  });
});

// ── PRI-718: superseded-repair downgrade guard ───────────────────────────────

describe('PRI-718: stale repair completion must not downgrade the evaluator dep', () => {
  const R1_ID = 'artificer-repair-evaluator-001-r1';
  const R2_ID = 'artificer-repair-evaluator-001-r2';

  function guardHarness(completingRepairId: string, evaluatorDepIds: string[], evaluatorCauseId = `repair-${R2_ID}`) {
    const repairPayloadFor = (iteration: number) => ({
      requiredChanges: ['fix'], concerns: [], previousScore: 0.7, repairIteration: iteration,
      sourceArtificerArtifactId: 'pi-art-old', sourceEvaluatorTaskId: EVAL_ID,
    });
    const evalTask = task({
      taskId: EVAL_ID,
      taskKind: 'evaluator',
      status: 'succeeded',
      meta: meta({
        dependencyTaskIds: evaluatorDepIds,
        runnerDecision: 'needs_revision',
        revisionCount: 1,
        revisionCauseId: evaluatorCauseId,
      }),
    });
    const r1 = task({
      taskId: R1_ID,
      taskKind: 'artificer',
      status: 'succeeded',
      meta: meta({
        dependencyTaskIds: [SCRIBE_ID], parentTaskId: EVAL_ID, correlationId: 'cand-resume-root', repairPayload: repairPayloadFor(1),
      }),
    });
    const r2 = task({
      taskId: R2_ID,
      taskKind: 'artificer',
      status: 'succeeded',
      meta: meta({
        dependencyTaskIds: [SCRIBE_ID], parentTaskId: EVAL_ID, correlationId: 'cand-resume-root', repairPayload: repairPayloadFor(2),
      }),
    });
    const store = new MemoryTaskStore();
    for (const t of [dreamerRootTask(), evalTask, r1, r2, scribeTask]) void store.createTask({ ...t });
    const stateManager = {
      async getTask(id: string) { return store.getTask(id); },
      async listTasks() { return [] as TaskRecord[]; },
      async updateTask(id: string, patch: Parameters<MemoryTaskStore['updateTask']>[1], options?: Parameters<MemoryTaskStore['updateTask']>[2]) { return store.updateTask(id, patch, options); },
      async updateTaskDiagnosticJson(id: string, json: string) { await store.updateTask(id, { diagnosticJson: json }); },
      // eslint-disable-next-line @typescript-eslint/max-params -- 镜像生产 stateManager CAS 签名 (第4参为前提)。
      async updateTaskIfDiagnosticJsonUnchanged(id: string, expected: string | null, patch: Parameters<MemoryTaskStore['updateTask']>[1], options?: Record<string, unknown>) {
        return store.updateTaskIfDiagnosticJsonUnchanged(id, expected, patch, options);
      },
      async getRunsByTask() { return []; },
    };
    return {
      orchestrator: new InternalizationOrchestrator({ stateManager: stateManager as never }, { owner: 'test', runtimeKind: 'test' }),
      store,
      completingRepairId,
    };
  }

  it('older repair (r1) completion recovery while evaluator dep is r2 → noop, dep not downgraded', async () => {
    // EP002-R2 F3: reconciliation recovered r1's transition after the chain
    // had already advanced to r2. Re-pointing the evaluator back at r1 made
    // it re-evaluate the superseded artifact forever.
    const h = guardHarness(R1_ID, [R2_ID]);
    const result = await h.orchestrator.commitNextTaskProposal(h.completingRepairId);
    expect(result.decision).toBe('revision_reopen_noop');
    if (result.decision === 'revision_reopen_noop') expect(result.reason).toBe('stale_repair_transition_superseded');
    const after = hydratePITaskRecord(mustGet(await h.store.getTask(EVAL_ID), 'evaluator task'));
    expect(after?.dependencyTaskIds).toEqual([R2_ID]);
    expect(after?.revisionCount).toBe(1);
    expect(after?.revisionCauseId).toBe(`repair-${R2_ID}`);
  });

  it('newer repair (r2) completion while evaluator dep is r1 → real reopen with dep upgrade', async () => {
    // The evaluator was last reopened by r1's completion (cause repair-r1);
    // r2 completing now is a NEWER round → real reopen, dep upgraded to r2.
    const h = guardHarness(R2_ID, [R1_ID], `repair-${R1_ID}`);
    const result = await h.orchestrator.commitNextTaskProposal(h.completingRepairId);
    expect(result.decision).toBe('revision_reopened');
    const after = hydratePITaskRecord(mustGet(await h.store.getTask(EVAL_ID), 'evaluator task'));
    expect(after?.dependencyTaskIds).toEqual([R2_ID]);
    expect(after?.revisionCount).toBe(2);
  });

  it('completing the CURRENT dep repair (owner revise epoch) still reopens', async () => {
    // revise_once reopens the evaluator's own dep repair; its re-completion
    // (revisionCount advanced → new causeId) must NOT be misread as stale.
    const h = guardHarness(R2_ID, [R2_ID]);
    // Advance the completing repair's epoch so the causeId differs (rc1).
    const r2Raw = await h.store.getTask(R2_ID);
    const r2Pi = hydratePITaskRecord(mustGet(r2Raw, 'repair r2 task'));
    await h.store.updateTask(R2_ID, {
      diagnosticJson: createPITaskDiagnosticJson({
        ...mustGet(r2Pi, 'repair r2 metadata'),
        dependencyTaskIds: [SCRIBE_ID],
        revisionCount: 1,
      }),
    });
    const result = await h.orchestrator.commitNextTaskProposal(h.completingRepairId);
    expect(result.decision).toBe('revision_reopened');
    const after = hydratePITaskRecord(mustGet(await h.store.getTask(EVAL_ID), 'evaluator task'));
    expect(after?.dependencyTaskIds).toEqual([R2_ID]);
    expect(after?.revisionCount).toBe(2);
  });

  function ordinaryArtificerDependency(): TaskRecord {
    return task({
      taskId: 'artificer-ordinary-stale-guard',
      taskKind: 'artificer',
      status: 'succeeded',
      meta: meta({
        dependencyTaskIds: [SCRIBE_ID],
        parentTaskId: EVAL_ID,
        correlationId: 'cand-resume-root',
      }),
    });
  }

  it.each([
    ['ordinary before newer repair', (ordinaryId: string) => [ordinaryId, R2_ID]],
    ['ordinary after newer repair', (ordinaryId: string) => [R2_ID, ordinaryId]],
  ])('%s: scan is complete and preview/commit agree on stale supersession', async (_label, dependencyOrder) => {
    const ordinary = ordinaryArtificerDependency();
    const dependencies = dependencyOrder(ordinary.taskId);
    const h = guardHarness(R1_ID, dependencies);
    void h.store.createTask({ ...ordinary });

    const preview = await h.orchestrator.previewNextTaskTransitionGate(h.completingRepairId);
    expect(preview?.decision).toBe('revision_reopen_noop');
    if (preview?.decision === 'revision_reopen_noop') expect(preview.reason).toBe('stale_repair_transition_superseded');

    const result = await h.orchestrator.commitNextTaskProposal(h.completingRepairId);
    expect(result.decision).toBe('revision_reopen_noop');
    if (result.decision === 'revision_reopen_noop') expect(result.reason).toBe('stale_repair_transition_superseded');
    const after = hydratePITaskRecord(mustGet(await h.store.getTask(EVAL_ID), 'evaluator task'));
    expect(after?.dependencyTaskIds).toEqual(dependencies);
    expect(after?.revisionCount).toBe(1);
  });

  it('role-only repair evidence vetoes reopen in both preview and commit even when newer valid repair exists', async () => {
    const h = guardHarness(R1_ID, [R2_ID]);
    const r2Raw = mustGet(await h.store.getTask(R2_ID), 'repair r2 task');
    const parsed = JSON.parse(r2Raw.diagnosticJson ?? '{}') as { pi_metadata: Record<string, unknown> };
    delete parsed.pi_metadata.repairPayload;
    parsed.pi_metadata.repairTaskRole = 'repair_artificer';
    await h.store.updateTask(R2_ID, { diagnosticJson: JSON.stringify(parsed) });

    const preview = await h.orchestrator.previewNextTaskTransitionGate(h.completingRepairId);
    expect(preview?.decision).toBe('lineage_refused');
    const result = await h.orchestrator.commitNextTaskProposal(h.completingRepairId);
    expect(result.decision).toBe('lineage_refused');
    const after = hydratePITaskRecord(mustGet(await h.store.getTask(EVAL_ID), 'evaluator task'));
    expect(after?.dependencyTaskIds).toEqual([R2_ID]);
    expect(after?.revisionCount).toBe(1);
  });

  it('malformed repair evidence vetoes reopen in both preview and commit without downgrading dependencies', async () => {
    const h = guardHarness(R1_ID, [R2_ID]);
    await h.store.updateTask(R2_ID, { diagnosticJson: '{bad-json' });

    const preview = await h.orchestrator.previewNextTaskTransitionGate(h.completingRepairId);
    expect(preview?.decision).toBe('lineage_refused');
    const result = await h.orchestrator.commitNextTaskProposal(h.completingRepairId);
    expect(result.decision).toBe('lineage_refused');
    const after = hydratePITaskRecord(mustGet(await h.store.getTask(EVAL_ID), 'evaluator task'));
    expect(after?.dependencyTaskIds).toEqual([R2_ID]);
    expect(after?.revisionCount).toBe(1);
  });
});
