/**
 * P0 (verdict drift) — durable completion intent 是 recovery authority。
 *
 * 外部复核反例 (第 5 轮): runner 在 side effect 已部分发生、task 未 terminal
 * 时 crash,retry/restart 重跑会重新调用 LLM;非确定性下新 verdict 覆盖旧
 * runnerDecision,与已发生副作用形成治理矛盾:
 *   T1 rollout revision drift — pending r1 不得被新 approve 漂移;
 *   T2 activation drift — 已 activated 后不得漂移为 reject;
 *   T3 evaluator repair drift — 已 seed repair 后不得漂移为 approved;
 *   T4 evaluator validation drift — 已 validate bearer 后不得漂移为 needs_revision;
 *   T5 new epoch — 真正 revision reopen 后允许不同 verdict (禁止过度封锁)。
 *
 * 每个 drift 测试的 adapter 均带调用计数: 断言 resume 路径根本未调用 LLM。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { RuntimeStateManager } from '../../store/runtime-state-manager.js';
import { InternalizationOrchestrator } from '../internalization-orchestrator.js';
import { RolloutReviewerRunner } from '../rollout-reviewer-runner.js';
import { EvaluatorRunner } from '../evaluator-runner.js';
import { createRepairTask } from '../repair-create.js';
import { DefaultRolloutReviewerValidator } from '../rollout-reviewer-output.js';
import { DefaultEvaluatorValidator } from '../evaluator-output.js';
import type { EvaluatorOutputV1 } from '../evaluator-output.js';
import type { RolloutReviewerOutputV1 } from '../rollout-reviewer-output.js';
import type { PDRuntimeAdapter } from '../../runtime-protocol.js';
import { SqliteConnection } from '../../store/sqlite-connection.js';
import { SqlitePIArtifactStore } from '../../store/artifact/sqlite-pi-artifact-store.js';
import { storeEmitter } from '../../store/event-emitter.js';
import { ActivationDispatcher } from '../../activation/activation-dispatcher.js';
import { SqliteActivationStateStore } from '../../activation/sqlite-activation-state-store.js';
import { SqliteApprovalQueueStore } from '../../activation/sqlite-approval-store.js';
import { RuleHostWriter } from '../../activation/writers/rule-host-writer.js';
import { collectOwnerDecisionFacts, deriveOwnerDecisionCapability, markOwnerResolutionApplied } from '../owner-review.js';
import { applyOwnerResolution, factStoreFromStateManager, reviewStoreFromStateManager } from '../owner-resolution-service.js';
import { buildOwnerDecisionReview } from '../owner-decision-review.js';
import { hydratePITaskRecord, createPITaskDiagnosticJson, mergePITaskMetadata } from '../pitask-metadata.js';
import type { RolloutRevisionPayload } from '../pitask-metadata.js';
import { ownerRetryNeedsHumanReviewTask } from '../owner-retry.js';
import { validPolicyArtifact } from './policy-artifact-test-fixture.js';

let workspaceDir: string;
let stateManager: RuntimeStateManager;
let orchestrator: InternalizationOrchestrator;

const SCRIBE_ID = 'scribe-d1-prompt';
const ARTIFICER_ID = 'artificer-d1-prompt';
const EVAL_ID = 'evaluator-d1-prompt';
const ROLLOUT_ID = 'rollout_reviewer-d1-prompt';
const SCRIBE_ART = 'pi-art-scribe-d1';
const ARTIFICER_ART = 'pi-art-artificer-d1';

beforeEach(async () => {
  workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-drift-'));
  stateManager = new RuntimeStateManager({ workspaceDir });
  await stateManager.initialize();
  orchestrator = new InternalizationOrchestrator(
    { stateManager }, { owner: 'drift', runtimeKind: 'test-double', dryRun: true },
  );
});

afterEach(async () => {
  await stateManager.close();
  try { fs.rmSync(workspaceDir, { recursive: true, force: true }); } catch { /* temp */ }
});

function meta(o: Record<string, unknown> = {}): string {
  return createPITaskDiagnosticJson({
    // PRI-720: full-chain topology — drift journeys run the evaluator chain.
    dependencyTaskIds: [], channel: 'prompt', pipelineMode: 'full_chain', timeoutMs: 300_000,
    inputArtifactRefs: [], outputArtifactRefs: [],
    ...(o.repairPayload !== undefined ? { repairTaskRole: 'repair_artificer' as const } : {}),
    ...o,
  });
}

async function mkTask(id: string, kind: string, deps: string[]): Promise<void> {
  // PRI-1293 Phase 3: 链挂 dreamer 根 — reopen/commit 血缘门禁要求任务可
  // 回溯根 dreamer。scribe 挂种子根 (seed candidateId 'd1'), 其余挂首个依赖。
  if (kind === 'scribe') {
    const dreamerId = 'dreamer-d1-src';
    const existing = await stateManager.getTask(dreamerId);
    if (!existing) {
      await stateManager.createTask({
        taskId: dreamerId, taskKind: 'dreamer', status: 'succeeded', attemptCount: 1, maxAttempts: 3,
        diagnosticJson: JSON.stringify({
          pi_metadata: { dependencyTaskIds: [], channel: 'prompt', timeoutMs: 300_000, inputArtifactRefs: [], outputArtifactRefs: [] },
          candidateId: 'd1',
        }),
      });
    }
  }
  const parentTaskId = kind === 'scribe' ? 'dreamer-d1-src' : deps[0];
  await stateManager.createTask({ taskId: id, taskKind: kind, status: 'pending', attemptCount: 0, maxAttempts: 3, diagnosticJson: meta({ correlationId: 'd1', dependencyTaskIds: deps, parentTaskId }) });
}

async function succeed(id: string): Promise<void> {
  const __lease1 = await stateManager.acquireLeaseDetailed({ taskId: id, owner: 'drift', runtimeKind: 'test-double' });
  await stateManager.markTaskSucceeded(id, undefined, { taskId: id, owner: 'drift', leaseGeneration: __lease1.leaseGeneration }, __lease1.runId);
}

/** scribe(validated bearer) → artificer → evaluator(succeeded+approved) → rollout(pending) + 依赖 artifacts */
async function seedLineage(): Promise<SqlitePIArtifactStore> {
  await mkTask(SCRIBE_ID, 'scribe', []);
  await succeed(SCRIBE_ID);
  await mkTask(ARTIFICER_ID, 'artificer', [SCRIBE_ID]);
  await succeed(ARTIFICER_ID);
  await mkTask(EVAL_ID, 'evaluator', [ARTIFICER_ID]);
  await succeed(EVAL_ID);
  const evalRaw = await stateManager.getTask(EVAL_ID);
  if (!evalRaw) throw new Error('seed: evaluator missing');
  const evalPi = hydratePITaskRecord(evalRaw);
  if (!evalPi) throw new Error('seed: evaluator not hydratable');
  await stateManager.updateTaskDiagnosticJson(EVAL_ID, createPITaskDiagnosticJson(mergePITaskMetadata(evalPi, { runnerDecision: 'approved' })));
  await mkTask(ROLLOUT_ID, 'rollout_reviewer', [EVAL_ID]);

  const conn = new SqliteConnection(workspaceDir);
  const store = new SqlitePIArtifactStore(conn);
  await store.upsertArtifact({
    artifactId: 'pi-art-eval-d1', artifactKind: 'principle', sourceTaskId: EVAL_ID,
    lineageArtifactIds: [], validationStatus: 'pending',
    contentJson: JSON.stringify({ evaluation: { decision: 'approved', score: 0.9, strengths: [], concerns: [], requiredChanges: [] } }),
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  });
  await store.upsertArtifact({
    artifactId: SCRIBE_ART, artifactKind: 'principle', sourceTaskId: SCRIBE_ID,
    lineageArtifactIds: [], validationStatus: 'validated',
    contentJson: JSON.stringify({ principleId: 'd1-p', text: '原则', principleDraft: { title: 'd1-p', statement: '原则' } }),
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  });
  conn.close();
  return store;
}

function rolloutOutput(decision: 'needs_revision' | 'approve_rollout' | 'reject'): RolloutReviewerOutputV1 {
  return {
    taskId: ROLLOUT_ID, sourceEvaluatorArtifactId: 'pi-art-eval-d1',
    review: { decision, summary: 'd1', confidence: 0.9, requiredChanges: decision === 'needs_revision' ? ['必须改 X'] : [], rolloutRisks: [], safetyChecks: [] },
    sourceTrace: { evaluatorArtifactId: 'pi-art-eval-d1' }, risks: [], generatedAt: new Date().toISOString(),
  };
}

function evaluatorOutput(decision: 'approved' | 'needs_revision'): EvaluatorOutputV1 {
  return {
    taskId: EVAL_ID, sourceArtificerArtifactId: ARTIFICER_ART,
    evaluation: { decision, summary: 'd1', score: 0.9, strengths: [], concerns: [], requiredChanges: decision === 'needs_revision' ? ['必须改 X'] : [] },
    sourceTrace: { artificerArtifactId: ARTIFICER_ART, scribeArtifactId: SCRIBE_ART },
    risks: [], generatedAt: new Date().toISOString(),
  };
}

/** 带 LLM 调用计数的 scripted adapter — drift 场景的"第二次"回答 */
function driftAdapter(payload: unknown, spy: { llmCalls: number }): PDRuntimeAdapter {
  return {
    startRun: async () => { spy.llmCalls += 1; return { runId: 'run-drift-2', runtimeKind: 'test-double', startedAt: new Date().toISOString() }; },
    pollRun: async () => ({ status: 'succeeded', runId: 'run-drift-2' }),
    fetchOutput: async () => ({ runId: 'run-drift-2', payload }),
    cancelRun: async () => undefined,
  } as unknown as PDRuntimeAdapter;
}

/**
 * 手工构造真实 crash 态 (与生产原子写等价):
 * run 行携带原 output → metadata 落 runnerDecision + pending completionIntent
 * → 任务回到 pending (模拟 lease 过期回收)。
 */
async function craftRolloutCrashState(decision: 'needs_revision' | 'approve_rollout', options?: {
  revisionIteration?: number;
  rolloutRevisionPayload?: RolloutRevisionPayload;
  effect?: 'needs_human_review';
}): Promise<string> {
  const __lease2 = await stateManager.acquireLeaseDetailed({ taskId: ROLLOUT_ID, owner: 'drift', runtimeKind: 'test-double' });
  const runs = await stateManager.getRunsByTask(ROLLOUT_ID);
  const runId = runs[runs.length - 1]?.runId;
  if (!runId) throw new Error('craft: no run row after lease');
  await stateManager.runStore.updateRun(runId, { outputPayload: JSON.stringify(rolloutOutput(decision)), executionStatus: 'succeeded', reason: 'output_captured', endedAt: new Date().toISOString() });
  const raw = await stateManager.getTask(ROLLOUT_ID);
  if (!raw) throw new Error('craft: rollout missing');
  const pi = hydratePITaskRecord(raw);
  if (!pi) throw new Error('craft: rollout not hydratable');
  await stateManager.updateTaskDiagnosticJson(ROLLOUT_ID, createPITaskDiagnosticJson(mergePITaskMetadata(pi, {
    runnerDecision: decision,
    completionIntent: {
      decision, sourceRunId: runId, revisionEpoch: pi.revisionCount ?? 0, status: 'pending',
      ...(options?.revisionIteration !== undefined ? { revisionIteration: options.revisionIteration } : {}),
      ...(options?.effect ? { effect: options.effect } : {}),
    },
    ...(options?.rolloutRevisionPayload ? { rolloutRevisionPayload: options.rolloutRevisionPayload } : {}),
  })));
  await stateManager.updateTask(ROLLOUT_ID, { status: 'pending', attemptCount: 0 }, { transitionAuthority: 'revision_reopen' });
  return runId;
}

async function craftEvaluatorCrashState(decision: 'approved' | 'needs_revision', outputOverride?: unknown): Promise<string> {
  // seedLineage 后 evaluator 是 succeeded;crash 叙事里它当时 leased — 先回 pending
  await stateManager.updateTask(EVAL_ID, { status: 'pending', attemptCount: 0 }, { transitionAuthority: 'revision_reopen' });
  const __lease3 = await stateManager.acquireLeaseDetailed({ taskId: EVAL_ID, owner: 'drift', runtimeKind: 'test-double' });
  const runs = await stateManager.getRunsByTask(EVAL_ID);
  const runId = runs[runs.length - 1]?.runId;
  if (!runId) throw new Error('craft: no run row after lease');
  await stateManager.runStore.updateRun(runId, { outputPayload: JSON.stringify(outputOverride ?? evaluatorOutput(decision)), executionStatus: 'succeeded', reason: 'output_captured', endedAt: new Date().toISOString() });
  const raw = await stateManager.getTask(EVAL_ID);
  if (!raw) throw new Error('craft: evaluator missing');
  const pi = hydratePITaskRecord(raw);
  if (!pi) throw new Error('craft: evaluator not hydratable');
  await stateManager.updateTaskDiagnosticJson(EVAL_ID, createPITaskDiagnosticJson(mergePITaskMetadata(pi, {
    runnerDecision: decision,
    completionIntent: { decision, sourceRunId: runId, revisionEpoch: pi.revisionCount ?? 0, status: 'pending' },
  })));
  await stateManager.updateTask(EVAL_ID, { status: 'pending', attemptCount: 0 }, { transitionAuthority: 'revision_reopen' });
  return runId;
}

function makeRolloutRunner(adapter: PDRuntimeAdapter, deps: {
  dispatch?: (input: { artifactId: string }) => Promise<{ decision: string; reason?: string; activationId?: string }>;
  reopen?: (input: { targetTaskId: string; revisionIteration: number }) => Promise<{ ok: boolean; reason: string }>;
}): RolloutReviewerRunner {
  return new RolloutReviewerRunner({
    stateManager, runtimeAdapter: adapter, eventEmitter: storeEmitter,
    artifactStore: new SqlitePIArtifactStore(new SqliteConnection(workspaceDir)),
    validator: new DefaultRolloutReviewerValidator(),
    ...(deps.dispatch ? { dispatchActivation: deps.dispatch } : {}),
    ...(deps.reopen ? { reopenRevisionTarget: deps.reopen } : {}),
  }, { owner: 'drift', runtimeKind: 'test-double', pollIntervalMs: 5, timeoutMs: 5_000 });
}

async function readMeta(id: string): Promise<ReturnType<typeof hydratePITaskRecord>> {
  const raw = await stateManager.getTask(id);
  return raw ? hydratePITaskRecord(raw) : null;
}

describe('P0 verdict drift — completion intent 是 recovery authority', () => {
  it('T1 rollout revision drift: pending r1 之后 LLM 返回 approve 也不得成为 authority', async () => {
    await seedLineage();
    await craftRolloutCrashState('needs_revision', { revisionIteration: 1 });

    const spy = { llmCalls: 0 };
    const dispatchCalls: string[] = [];
    const runner = makeRolloutRunner(driftAdapter(rolloutOutput('approve_rollout'), spy), {
      dispatch: async (input) => { dispatchCalls.push(input.artifactId); return { decision: 'activated' }; },
      reopen: async (input) => {
        const r = await orchestrator.reopenTaskForRevision(input.targetTaskId, {
          revisionCauseId: `rollout-${ROLLOUT_ID}-r${input.revisionIteration}`,
          revisionFeedback: 'feedback',
        });
        return r.ok ? { ok: true, reason: r.reason } : { ok: false, reason: r.reason };
      },
    });

    const result = await runner.run(ROLLOUT_ID);
    expect(result.status).toBe('succeeded');

    // LLM 根本未被调用 — 第二个 adapter 不是 authority
    expect(spy.llmCalls).toBe(0);
    // r1 被继续 materialize: scribe 被 reopen 一次
    expect((await stateManager.getTask(SCRIBE_ID))?.status).toBe('pending');
    const scribePi = await readMeta(SCRIBE_ID);
    expect(scribePi?.revisionCauseId).toBe(`rollout-${ROLLOUT_ID}-r1`);
    // activation = 0
    expect(dispatchCalls).toEqual([]);
    // 终态与 intent 一致
    expect((await stateManager.getTask(ROLLOUT_ID))?.status).toBe('succeeded');
    const rolloutPi = await readMeta(ROLLOUT_ID);
    expect(rolloutPi?.runnerDecision).toBe('needs_revision');
    expect(rolloutPi?.rolloutRevisionPayload?.status).toBe('applied');
    expect(rolloutPi?.rolloutRevisionPayload?.revisionIteration).toBe(1);
    expect(rolloutPi?.completionIntent?.status).toBe('applied');
  });

  it('T2 activation drift: activated 后 crash,LLM 返回 reject 也不得漂移 (无 reject+active)', async () => {
    await seedLineage();
    const savedRunId = await craftRolloutCrashState('approve_rollout');
    const saved = JSON.parse((await stateManager.runStore.getRun(savedRunId))?.outputPayload ?? '{}');

    const spy = { llmCalls: 0 };
    const dispatchCalls: number[] = [];
    const runner = makeRolloutRunner(driftAdapter(rolloutOutput('reject'), spy), {
      // run-1 已 activated 的 durable 效果 → 重放 dispatch = already_activated
      dispatch: async () => { dispatchCalls.push(1); return { decision: 'already_activated', reason: 'idempotent_redispatch' }; },
      reopen: async () => { throw new Error('T2: reopen must not be called'); },
    });

    const result = await runner.run(ROLLOUT_ID);
    expect(result.status).toBe('succeeded');

    expect(result.output).toEqual(saved);               // durable V1 + original time are not regenerated
    expect(spy.llmCalls).toBe(0);                       // LLM 未被调用
    expect(dispatchCalls.length).toBe(1);               // activation 恰好一条 (幂等重放)
    expect((await stateManager.getTask(ROLLOUT_ID))?.status).toBe('succeeded');
    const pi = await readMeta(ROLLOUT_ID);
    expect(pi?.runnerDecision).toBe('approve_rollout'); // final verdict 与 activation 一致
    expect(pi?.completionIntent?.status).toBe('applied');
  });

  it('T3 evaluator repair drift: repair 已 seed 后 LLM 返回 approved 也不得绕过 repair', async () => {
    await seedLineage();
    const conn = new SqliteConnection(workspaceDir);
    const artifactStore = new SqlitePIArtifactStore(conn);
    // artificer 依赖产物 (repair seed lineage 用)
    await artifactStore.upsertArtifact({
      artifactId: ARTIFICER_ART, artifactKind: 'principle', sourceTaskId: ARTIFICER_ID,
      lineageArtifactIds: [], validationStatus: 'validated',
      contentJson: JSON.stringify({ plan: 'p' }),
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    });
    conn.close();
    await craftEvaluatorCrashState('needs_revision');

    // run-1 的 durable 副作用: 确定性 ID 的 repair 任务已 seed (crash 前发生)
    const repairTaskId = `artificer-repair-${EVAL_ID}-r1`;
    await stateManager.createTask({
      taskId: repairTaskId, taskKind: 'artificer', status: 'pending', attemptCount: 0, maxAttempts: 3,
      diagnosticJson: meta({
        correlationId: 'd1', dependencyTaskIds: [SCRIBE_ID], parentTaskId: EVAL_ID,
        repairPayload: {
          requiredChanges: ['必须改 X'], concerns: [], previousScore: 0.9,
          repairIteration: 1, sourceArtificerArtifactId: ARTIFICER_ART, sourceEvaluatorTaskId: EVAL_ID,
        },
      }),
    });

    const spy = { llmCalls: 0 };
    const seedCalls: number[] = [];
    const evaluator = new EvaluatorRunner({
      stateManager, runtimeAdapter: driftAdapter(evaluatorOutput('approved'), spy),
      eventEmitter: storeEmitter, artifactStore: new SqlitePIArtifactStore(new SqliteConnection(workspaceDir)),
      validator: new DefaultEvaluatorValidator(),
      isRepairLoopEnabled: () => true,
      seedArtificerRepairTask: async (params) => {
        seedCalls.push(1);
        // 生产接线语义: 确定性 ID 已存在 → 复用
        const existing = await stateManager.getTask(repairTaskId);
        if (existing) return repairTaskId;
        await stateManager.createTask({
          taskId: repairTaskId, taskKind: 'artificer', status: 'pending', attemptCount: 0, maxAttempts: 3,
          diagnosticJson: meta({
            correlationId: 'd1', dependencyTaskIds: [SCRIBE_ID], parentTaskId: EVAL_ID, repairPayload: params.repairPayload,
          }),
        });
        return repairTaskId;
      },
    }, { owner: 'drift', runtimeKind: 'test-double', pollIntervalMs: 5, timeoutMs: 5_000 });

    const result = await evaluator.run(EVAL_ID);
    expect(result.status).toBe('succeeded');

    expect(spy.llmCalls).toBe(0);                        // LLM 未被调用
    expect((await stateManager.getTask(EVAL_ID))?.status).toBe('succeeded');
    const pi = await readMeta(EVAL_ID);
    expect(pi?.runnerDecision).toBe('needs_revision');   // 原 intent 被恢复
    expect(pi?.completionIntent?.status).toBe('applied');
    // repair 恰好一个 (确定性 ID 复用)
    expect(await stateManager.getTask(repairTaskId)).not.toBeNull();
    expect(seedCalls.length).toBe(1);
    // approved 不得正常推进: commit 门 fail-closed (无 rollout 后继)
    const commit = await orchestrator.commitNextTaskProposal(EVAL_ID);
    expect(commit.decision).toBe('blocked_by_revision');
  });

  it('does not resume a pending evaluator intent from retired replay evidence', async () => {
    await seedLineage();
    await stateManager.piArtifactStore.upsertArtifact({
      artifactId: ARTIFICER_ART, artifactKind: 'principle', sourceTaskId: ARTIFICER_ID,
      lineageArtifactIds: [], validationStatus: 'validated', contentJson: JSON.stringify({ plan: 'p' }),
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    });
    await craftEvaluatorCrashState('approved', {
      ...evaluatorOutput('approved'),
      adversarialResult: {
        passed: false,
        failedCases: [{ caseId: 'legacy-case', attackType: 'boundary', expectedDecision: 'block',
          actualDecision: 'runtime_error', rationale: 'sandbox failed' }],
      },
    });

    const spy = { llmCalls: 0 };
    const evaluator = new EvaluatorRunner({
      stateManager, runtimeAdapter: driftAdapter(evaluatorOutput('approved'), spy),
      eventEmitter: storeEmitter, artifactStore: stateManager.piArtifactStore,
      validator: new DefaultEvaluatorValidator(),
    }, { owner: 'drift', runtimeKind: 'test-double', pollIntervalMs: 5, timeoutMs: 5_000 });

    const result = await evaluator.run(EVAL_ID);
    expect(result.status).not.toBe('succeeded');
    expect(result).toMatchObject({ failureReason: expect.stringContaining('malformed adversarial replay evidence') });
    expect(spy.llmCalls).toBe(0);
    expect((await readMeta(EVAL_ID))?.completionIntent?.status).toBe('pending');
  });

  it('T4 evaluator validation drift: bearer 已 validated 后 LLM 返回 needs_revision 也不得漂移', async () => {
    await seedLineage();
    const inputConn = new SqliteConnection(workspaceDir);
    const inputArtifactStore = new SqlitePIArtifactStore(inputConn);
    await inputArtifactStore.upsertArtifact({
      artifactId: ARTIFICER_ART, artifactKind: 'principle', sourceTaskId: ARTIFICER_ID,
      lineageArtifactIds: [], validationStatus: 'validated',
      contentJson: JSON.stringify({ plan: 'p' }),
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    });
    inputConn.close();
    await craftEvaluatorCrashState('approved');

    const spy = { llmCalls: 0 };
    const seedCalls: number[] = [];
    const evaluator = new EvaluatorRunner({
      stateManager, runtimeAdapter: driftAdapter(evaluatorOutput('needs_revision'), spy),
      eventEmitter: storeEmitter, artifactStore: new SqlitePIArtifactStore(new SqliteConnection(workspaceDir)),
      validator: new DefaultEvaluatorValidator(),
      isRepairLoopEnabled: () => true,
      seedArtificerRepairTask: async () => { seedCalls.push(1); throw new Error('T4: seed must not be called'); },
    }, { owner: 'drift', runtimeKind: 'test-double', pollIntervalMs: 5, timeoutMs: 5_000 });

    const result = await evaluator.run(EVAL_ID);
    expect(result.status).toBe('succeeded');

    expect(spy.llmCalls).toBe(0);
    expect((await stateManager.getTask(EVAL_ID))?.status).toBe('succeeded');
    const pi = await readMeta(EVAL_ID);
    expect(pi?.runnerDecision).toBe('approved');         // 原 intent 恢复
    expect(pi?.completionIntent?.status).toBe('applied');
    // 无 "validated + needs_revision" 矛盾: bearer 维持 validated,无 repair
    expect(seedCalls).toEqual([]);
    const conn = new SqliteConnection(workspaceDir);
    const store = new SqlitePIArtifactStore(conn);
    const bearer = await store.getArtifactById(SCRIBE_ART);
    conn.close();
    expect(bearer?.validationStatus).toBe('validated');
    // approved 正常推进 (lineage 已预建 rollout 任务 → successor_exists 同为 ADVANCE)
    const commit = await orchestrator.commitNextTaskProposal(EVAL_ID);
    expect(commit.decision).not.toBe('blocked_by_revision');
    expect(['successor_created', 'successor_exists']).toContain(commit.decision);
  });

  it('T5 new epoch: 真正 revision reopen 后允许不同 verdict (LLM 被调用)', async () => {
    await seedLineage();
    // 构造 r1 已 applied 且 rollout 被 reopen (revisionCount=1,intent/decision 已清空)
    const raw = await stateManager.getTask(ROLLOUT_ID);
    if (!raw) throw new Error('T5: rollout missing');
    const pi = hydratePITaskRecord(raw);
    if (!pi) throw new Error('T5: rollout not hydratable');
    const payload: RolloutRevisionPayload = {
      requiredChanges: ['x'], revisionIteration: 1, sourceRolloutTaskId: ROLLOUT_ID,
      sourceArtifactId: SCRIBE_ART, targetTaskKind: 'scribe', status: 'applied',
    };
    await stateManager.updateTaskDiagnosticJson(ROLLOUT_ID, createPITaskDiagnosticJson(mergePITaskMetadata(pi, {
      runnerDecision: undefined,
      completionIntent: undefined,
      revisionCount: 1,
      rolloutRevisionPayload: payload,
    })));

    const spy = { llmCalls: 0 };
    const dispatchCalls: number[] = [];
    const runner = makeRolloutRunner(driftAdapter(rolloutOutput('approve_rollout'), spy), {
      dispatch: async () => { dispatchCalls.push(1); return { decision: 'activated', activationId: 'act-t5' }; },
      reopen: async () => { throw new Error('T5: reopen must not be called'); },
    });

    const result = await runner.run(ROLLOUT_ID);
    expect(result.status).toBe('succeeded');

    // 新 epoch 允许新 verdict: LLM 被调用,与上一轮 needs_revision 不同
    expect(spy.llmCalls).toBe(1);
    expect(dispatchCalls.length).toBe(1);
    const finalPi = await readMeta(ROLLOUT_ID);
    expect(finalPi?.runnerDecision).toBe('approve_rollout');
    expect(finalPi?.completionIntent?.status).toBe('applied');
    expect(finalPi?.completionIntent?.revisionEpoch).toBe(1);
  });

  it('T6 budget exhausted resume: crash before needs_human_review 写入,LLM 返回 approve 也不得漂移', async () => {
    await seedLineage();
    // 前置: r1/r2 已 materialized (applied iteration=2) — 新 verdict 需 budget
    await craftRolloutCrashState('needs_revision', {
      effect: 'needs_human_review',
      rolloutRevisionPayload: {
        requiredChanges: ['前两轮'], revisionIteration: 2, sourceRolloutTaskId: ROLLOUT_ID,
        sourceArtifactId: SCRIBE_ART, targetTaskKind: 'scribe', status: 'applied',
      },
    });

    const spy = { llmCalls: 0 };
    const runner = makeRolloutRunner(driftAdapter(rolloutOutput('approve_rollout'), spy), {
      dispatch: async () => { throw new Error('T6: dispatch must not be called'); },
      reopen: async () => { throw new Error('T6: reopen must not be called'); },
    });

    const result = await runner.run(ROLLOUT_ID);
    expect(result.status).toBe('succeeded');

    // 同 epoch retry: resume needs_human_review 效果,LLM/activation/路由全禁
    expect(spy.llmCalls).toBe(0);
    expect((await stateManager.getTask(ROLLOUT_ID))?.status).toBe('needs_human_review');
    const pi = await readMeta(ROLLOUT_ID);
    expect(pi?.runnerDecision).toBe('needs_revision');
    // budget 仍为 2 (未产生新修订轮)
    expect(pi?.rolloutRevisionPayload?.revisionIteration).toBe(2);
    expect(pi?.rolloutRevisionPayload?.status).toBe('applied');
    expect(pi?.completionIntent?.status).toBe('applied');
    expect(pi?.completionIntent?.effect).toBe('needs_human_review');
  });
});

describe('P0-B verdict drift — rule assembly 纳入 completion effect', () => {
  /** Approved evaluator output used by the durable completion-effect tests. */
  function evaluatorV2Output(): unknown {
    return {
      taskId: EVAL_ID, sourceArtificerArtifactId: ARTIFICER_ART,
      evaluation: { decision: 'approved', summary: 'v2', score: 0.9, strengths: [], concerns: [], requiredChanges: [] },
      sourceTrace: { artificerArtifactId: ARTIFICER_ART, scribeArtifactId: SCRIBE_ART },
      risks: [], generatedAt: new Date().toISOString(),
      codeReview: {
        intentConsistency: { aligned: true, explanation: 'ok' },
        scopePrecision: { verdict: 'precise', explanation: 'ok' },
        traceCoverage: { sufficient: true, gaps: [], explanation: 'ok' },
      },
      adversarialCases: [{ caseId: 'adv-1', attackType: 'boundary', toolName: 'write_file', params: { path: '/x' }, expectedDecision: 'block', rationale: 'r' }],
      adversarialResult: { passed: true, failedCases: [] },
    };
  }

  /** Artificer RulePolicy artifact used by the durable completion-effect tests. */
  async function seedArtificerV2Artifact(): Promise<void> {
    const conn = new SqliteConnection(workspaceDir);
    const store = new SqlitePIArtifactStore(conn);
    await store.upsertArtifact({
      artifactId: ARTIFICER_ART, artifactKind: 'principle', sourceTaskId: ARTIFICER_ID,
      lineageArtifactIds: [SCRIBE_ART], validationStatus: 'validated',
      contentJson: JSON.stringify(validPolicyArtifact()),
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    });
    conn.close();
  }

  async function listRules(): Promise<{ artifactId: string; validationStatus: string }[]> {
    const conn = new SqliteConnection(workspaceDir);
    const store = new SqlitePIArtifactStore(conn);
    const all = await store.listBySourceTaskId(EVAL_ID);
    conn.close();
    return all.filter((a) => a.artifactKind === 'rule')
      .map((a) => ({ artifactId: a.artifactId, validationStatus: a.validationStatus }));
  }

  function makeV2Evaluator(spy: { llmCalls: number }, payload: unknown, seedRepair?: () => Promise<string>): EvaluatorRunner {
    return new EvaluatorRunner({
      stateManager, runtimeAdapter: driftAdapter(payload, spy),
      eventEmitter: storeEmitter, artifactStore: new SqlitePIArtifactStore(new SqliteConnection(workspaceDir)),
      validator: new DefaultEvaluatorValidator(),
      isRepairLoopEnabled: () => true,
      ...(seedRepair ? { seedArtificerRepairTask: seedRepair } : {}),
    }, { owner: 'drift', runtimeKind: 'test-double', pollIntervalMs: 5, timeoutMs: 5_000 });
  }

  async function setRuleChannel(taskId: string): Promise<void> {
    const pi = await readMeta(taskId);
    if (!pi) throw new Error('rule read regression: task metadata missing');
    await stateManager.updateTaskDiagnosticJson(taskId, createPITaskDiagnosticJson(
      mergePITaskMetadata(pi, { channel: 'code_tool_hook' }),
    ));
  }

  it('PR2: prior Reviewer approval never applies to a different current Evaluator artifact', async () => {
    await seedLineage();
    await seedArtificerV2Artifact();
    await setRuleChannel(EVAL_ID); await setRuleChannel(ROLLOUT_ID);
    const seedReopen = await orchestrator.reopenTaskForRevision(EVAL_ID, {revisionCauseId:'evidence-initial', reason:'upstream_revision_cascade'});
    expect(seedReopen.ok).toBe(true);
    const a = await makeV2Evaluator({llmCalls:0}, evaluatorV2Output()).run(EVAL_ID);
    expect(a.status).toBe('succeeded');
    const oldRule = `pi-rule-${EVAL_ID}-${a.runId}`;
    expect(await listRules()).toEqual([{artifactId:oldRule,validationStatus:'validated'}]);
    const oldSource = `pi-art-${EVAL_ID}-${a.runId}`;
    const spyA={llmCalls:0};
    const reviewA = {...rolloutOutput('approve_rollout'),sourceEvaluatorArtifactId:oldSource,sourceTrace:{evaluatorArtifactId:oldSource}};
    const interrupted=await makeRolloutRunner(driftAdapter(reviewA,spyA),{dispatch:async()=>{throw new Error('synthetic interrupted before approval enqueue')}}).run(ROLLOUT_ID);
    expect(interrupted.status).toBe('retried');
    const before=await readMeta(ROLLOUT_ID);
    expect(before?.completionIntent?.decision).toBe('approve_rollout');
    expect((await stateManager.getTask(ROLLOUT_ID))?.status).toBe('retry_wait');
    const re=await orchestrator.reopenTaskForRevision(EVAL_ID,{revisionCauseId:'evidence-upstream-revision',reason:'upstream_revision_cascade'});
    expect(re.ok).toBe(true);
    const b=await makeV2Evaluator({llmCalls:0},evaluatorV2Output()).run(EVAL_ID);
    expect(b.status).toBe('succeeded');
    const newRule=`pi-rule-${EVAL_ID}-${b.runId}`;
    expect(newRule).not.toBe(oldRule);
    expect(await listRules()).toEqual([{artifactId:newRule,validationStatus:'validated'}]);
    await orchestrator.commitNextTaskProposal(EVAL_ID);
    expect((await stateManager.getTask(ROLLOUT_ID))?.status).toEqual(expect.stringMatching(/pending|retry_wait/));
    const conn=new SqliteConnection(workspaceDir);
    try {
      const approvals=new SqliteApprovalQueueStore(conn);
      const dispatcher=new ActivationDispatcher(stateManager.piArtifactStore,new SqliteActivationStateStore(conn),{writers:[new RuleHostWriter()],approvalQueueStore:approvals});
      const spy={llmCalls:0}; const dispatched:string[]=[];
      const result=await makeRolloutRunner(driftAdapter(rolloutOutput('reject'),spy),{dispatch:async(input)=>{
        dispatched.push(input.artifactId);
        const outcome=await dispatcher.dispatch({artifactId:input.artifactId,channel:'code_tool_hook',rolloutDecision:'auto_activate',actor:{kind:'system',source:'rollout_reviewer'},now:new Date().toISOString(),confirm:true});
        return {decision:outcome.decision};
      }}).run(ROLLOUT_ID);
      const pending=await approvals.listPending();
      expect({ llmCalls: spy.llmCalls, dispatched, pending }).toEqual({ llmCalls: 1, dispatched: [], pending: [] });
      expect(result.status).toBe('succeeded');
      expect((await readMeta(ROLLOUT_ID))?.completionIntent).toMatchObject({ decision: 'reject', status: 'applied' });
      expect((await readMeta(ROLLOUT_ID))?.completionIntent?.sourceRunId).not.toBe(before?.completionIntent?.sourceRunId);
    } finally {conn.close();}
  });

  function signal<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>(r => { resolve = r; });
    return { resolve, promise };
  }

  it.each(['code_chain', 'principle_semantic'] as const)('PR2: Reviewer reads only current principle artifact in %s mode even if rule sorts first', async mode => {
    await seedLineage();
    const sourceTask = mode === 'code_chain' ? EVAL_ID : SCRIBE_ID;
    const sourceArtifact = mode === 'code_chain' ? 'pi-art-eval-d1' : SCRIBE_ART;
    const olderRule = 'fixture-earlier-rule';
    const existing = await readMeta(ROLLOUT_ID);
    if (!existing) throw Error('Reviewer metadata missing');
    await stateManager.updateTaskDiagnosticJson(ROLLOUT_ID, createPITaskDiagnosticJson(mergePITaskMetadata(existing, {
      dependencyTaskIds: [sourceTask], channel: mode === 'code_chain' ? 'code_tool_hook' : 'prompt', pipelineMode: 'standard',
    })));
    await stateManager.piArtifactStore.upsertArtifact({
      artifactId: olderRule, artifactKind: 'rule', sourceTaskId: sourceTask, lineageArtifactIds: [],
      validationStatus: 'validated', contentJson: JSON.stringify({ fixture: 'not a review output' }),
      createdAt: '2000-01-01T00:00:00.000Z', updatedAt: '2000-01-01T00:00:00.000Z',
    });
    // Real store ordering, not a mocked list result.
    expect((await stateManager.piArtifactStore.listBySourceTaskId(sourceTask)).map(a => a.artifactId)).toEqual([olderRule, sourceArtifact]);
    const raw = rolloutOutput('reject');
    const output = { review: raw.review, risks: raw.risks };
    const calls = { llmCalls: 0 };
    const result = await makeRolloutRunner(driftAdapter(output, calls), { dispatch: async () => { throw Error('reject must not dispatch'); } }).run(ROLLOUT_ID);
    expect(result.status).toBe('succeeded');
    expect(calls.llmCalls).toBe(1);
    const stored = await stateManager.runStore.getRun(result.runId ?? '');
    const saved = JSON.parse(stored?.outputPayload ?? '{}');
    expect(saved).toMatchObject(mode === 'code_chain'
      ? { sourceEvaluatorArtifactId: sourceArtifact, sourceTrace: { evaluatorArtifactId: sourceArtifact } }
      : { sourceScribeArtifactId: sourceArtifact, sourceTrace: { scribeArtifactId: sourceArtifact } });
    expect(stored?.outputPayload).not.toContain(olderRule);
    expect(saved).toMatchObject({ taskId: ROLLOUT_ID, review: raw.review, risks: raw.risks });
    expect(new Date(saved.generatedAt).toISOString()).toBe(saved.generatedAt);
    expect(result.output).toEqual(saved);
    expect((await readMeta(ROLLOUT_ID))?.completionIntent).toMatchObject({ decision: 'reject', status: 'applied' });
  });

  it.each(['within budget', 'over budget'] as const)('PR2: Reviewer renews real lease across prior expiry and settles only %s', async outcome => {
    await seedLineage();
    const entered = signal<void>();
    const release = signal<void>();
    const calls = { llmCalls: 0 };
    const conn = new SqliteConnection(workspaceDir);
    const adapter = driftAdapter(rolloutOutput('reject'), calls);
    adapter.pollRun = async () => {
      entered.resolve(undefined);
      await release.promise;
      return { status: 'succeeded', runId: 'run-drift-2' };
    };
    const runner = new RolloutReviewerRunner({
      stateManager, runtimeAdapter: adapter, eventEmitter: storeEmitter, artifactStore: new SqlitePIArtifactStore(conn),
      validator: new DefaultRolloutReviewerValidator(),
    }, { owner: 'drift', runtimeKind: 'test-double', pollIntervalMs: 5, timeoutMs: 360_000 });
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
    const work = runner.run(ROLLOUT_ID);
    try {
      await Promise.race([entered.promise, work.then(r => { throw Error('Reviewer never reached poll: ' + JSON.stringify(r)); })]);
      const first = await stateManager.getTask(ROLLOUT_ID);
      expect(first?.status).toBe('leased');
      const generation = first?.leaseGeneration;
      const originalExpiry = Date.parse(first?.leaseExpiresAt ?? '');
      for (const elapsed of [70_000, 70_000, 170_000]) {
        await vi.advanceTimersByTimeAsync(elapsed);
      }
      // 310s exceeds the original 300s lease but is within the 360s stage budget.
      // The actual sweep must see the same live acquisition, not reclaim it.
      expect(await stateManager.runRecoverySweep()).toEqual({ recovered: 0, errors: [] });
      const live = await stateManager.getTask(ROLLOUT_ID);
      expect(live).toMatchObject({ status: 'leased', leaseGeneration: generation, leaseOwner: 'drift' });
      expect(Date.parse(live?.leaseExpiresAt ?? '')).toBeGreaterThan(originalExpiry);
      expect(Date.parse(live?.leaseExpiresAt ?? '')).toBeGreaterThan(Date.now());
      if (outcome === 'over budget') await vi.advanceTimersByTimeAsync(60_000);
      release.resolve(undefined);
      const final = await work;
      expect(calls.llmCalls).toBe(1);
      if (outcome === 'within budget') {
        expect(final.status).toBe('succeeded');
        expect((await stateManager.getTask(ROLLOUT_ID))?.status).toBe('succeeded');
        expect((await stateManager.getRunsByTask(ROLLOUT_ID)).at(-1)).toMatchObject({ executionStatus: 'succeeded', reason: 'task_completed' });
      } else {
        expect(final.status).not.toBe('succeeded');
        expect((await stateManager.getTask(ROLLOUT_ID))?.status).not.toBe('succeeded');
        expect((await stateManager.getRunsByTask(ROLLOUT_ID)).at(-1)?.outputPayload ?? null).toBeNull();
        expect(await stateManager.piArtifactStore.listBySourceTaskId(ROLLOUT_ID)).toEqual([]);
        expect((await readMeta(ROLLOUT_ID))?.completionIntent).toBeUndefined();
      }
    } finally {
      release.resolve(undefined); await work.catch(() => undefined);
      vi.useRealTimers(); conn.close();
    }
  }, 20_000);


  it('PR2: superseded current-input repair intent retries automatically instead of parking a technical NHR', async () => {
    await seedLineage();
    await seedArtificerV2Artifact();
    await setRuleChannel(EVAL_ID); await setRuleChannel(ARTIFICER_ID);
    expect((await orchestrator.reopenTaskForRevision(EVAL_ID, { revisionCauseId: 'evidence-repair-start', reason: 'upstream_revision_cascade' })).ok).toBe(true);
    const entered = signal<void>(); const release = signal<void>();
    const conn = new SqliteConnection(workspaceDir);
    const calls = { llmCalls: 0 };
    const receiver = { called: false, refused: undefined as unknown };
    const runner = new EvaluatorRunner({
      stateManager, runtimeAdapter: driftAdapter(evaluatorOutput('needs_revision'), calls),
      eventEmitter: storeEmitter, artifactStore: new SqlitePIArtifactStore(conn), validator: new DefaultEvaluatorValidator(),
      isRepairLoopEnabled: () => true,
      seedArtificerRepairTask: async params => {
        entered.resolve(undefined); await release.promise; receiver.called = true;
        try {
          const result = await createRepairTask(stateManager, params);
          if (result.outcome === 'created' || result.outcome === 'adopted_existing') return result.task.taskId;
          throw Error(JSON.stringify(result));
        } catch (error) { receiver.refused = error; throw error; }
      },
    }, { owner: 'drift', runtimeKind: 'test-double', pollIntervalMs: 5, timeoutMs: 10_000 });
    const work = runner.run(EVAL_ID);
    try {
      await Promise.race([entered.promise, work.then(r => { throw Error('Evaluator never reached real repair seeding: '+JSON.stringify(r)); })]);
      const before = await stateManager.getTask(EVAL_ID);
      const oldIntent = await readMeta(EVAL_ID);
      expect(before?.status).toBe('leased');
      expect(oldIntent?.completionIntent).toMatchObject({ decision: 'needs_revision', status: 'pending' });
      expect((await orchestrator.reopenTaskForRevision(ARTIFICER_ID, { revisionCauseId: 'evidence-new-artificer', reason: 'upstream_revision_cascade' })).ok).toBe(true);
      const b = await stateManager.acquireLeaseDetailed({ taskId: ARTIFICER_ID, owner: 'upstream-B', runtimeKind: 'test-double' });
      const idB = `pi-art-${ARTIFICER_ID}-${b.runId}`;
      const body = JSON.stringify(validPolicyArtifact());
      const now = new Date().toISOString();
      await stateManager.commitPIArtifactAndFinalize({
        fence: { taskId: ARTIFICER_ID, owner: 'upstream-B', leaseGeneration: b.leaseGeneration },
        runId: b.runId, resultRef: 'artificer://'+b.runId, outputPayload: body,
        artifact: { artifactId: idB, artifactKind: 'principle', sourceTaskId: ARTIFICER_ID, lineageArtifactIds: [SCRIBE_ART],
          validationStatus: 'pending', contentJson: body, createdAt: now, updatedAt: now },
      });
      expect((await stateManager.piArtifactStore.listBySourceTaskId(ARTIFICER_ID)).map(a => a.artifactId)).toEqual([idB]);
      const transition = await orchestrator.commitNextTaskProposal(ARTIFICER_ID);
      expect(transition.decision).toBe('successor_exists');
      expect((await stateManager.getTask(EVAL_ID))?.leaseGeneration).toBe(before?.leaseGeneration);
      release.resolve(undefined);
      const result = await work;
      expect(receiver.called).toBe(true);
      expect(receiver.refused).toMatchObject({ category: 'execution_failed', details: { reasonCode: 'verdict_source_stale' }, message: expect.stringContaining('Prepared verdict no longer authorizes this effect') });
      const after = await readMeta(EVAL_ID);
      expect(await stateManager.getTask('artificer-repair-'+EVAL_ID+'-r1')).toBeNull();
      expect({ task: after?.status, result: result.status, humanReview: after?.humanReviewContext?.reasonCode ?? null, intent: after?.completionIntent?.status })
        .toEqual({ task: 'retry_wait', result: 'retried', humanReview: null, intent: 'pending' });
      expect(calls.llmCalls).toBe(1);
      // Scheduler can retry by itself. A genuinely revised B may receive a
      // fresh judgment; the stale A decision is never applied to it.
      const waiting = await stateManager.getTask(EVAL_ID);
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(Date.parse(waiting?.leaseExpiresAt ?? '') + 1);
      const freshCalls = { llmCalls: 0 };
      const fresh = await makeV2Evaluator(freshCalls, evaluatorV2Output()).run(EVAL_ID);
      expect(fresh.status).toBe('succeeded');
      expect(freshCalls.llmCalls).toBe(1);
      expect(fresh.output?.sourceArtificerArtifactId).toBe(idB);
      expect((await readMeta(EVAL_ID))?.completionIntent).toMatchObject({ decision: 'approved', status: 'applied', sourceRunId: fresh.runId });
    } finally { release.resolve(undefined); await work.catch(() => undefined); vi.useRealTimers(); conn.close(); }
  }, 20_000);


  it.each(['evaluator', 'reviewer'] as const)('PR2: stale %s cannot overwrite winning artifact, verdict, intent or governance effect', async kind => {
    await seedLineage();
    await seedArtificerV2Artifact();
    const id = kind === 'evaluator' ? EVAL_ID : ROLLOUT_ID;
    if (kind === 'evaluator') {
      await stateManager.updateTask(EVAL_ID, { status: 'pending', attemptCount: 0 }, { transitionAuthority: 'revision_reopen' });
      await setRuleChannel(EVAL_ID);
    }
    const aCalls = { llmCalls: 0 }; const bCalls = { llmCalls: 0 };
    const effects: string[] = [];
    const a = kind === 'evaluator'
      ? makeV2Evaluator(aCalls, evaluatorOutput('needs_revision'), async () => { effects.push('stale repair'); return 'stale-repair'; })
      : makeRolloutRunner(driftAdapter(rolloutOutput('approve_rollout'), aCalls), { dispatch: async input => { effects.push(input.artifactId); return { decision: 'queued_for_approval' }; } });
    const b = kind === 'evaluator'
      ? makeV2Evaluator(bCalls, evaluatorV2Output())
      : makeRolloutRunner(driftAdapter(rolloutOutput('reject'), bCalls), { dispatch: async input => { effects.push(input.artifactId); return { decision: 'queued_for_approval' }; } });
    // Pause the actual writer's entry *after* validation and pre-write
    // ownership check. All real storage operations still run unmocked.
    const writer = a as unknown as { succeedTask(...args: unknown[]): Promise<unknown> };
    const publishVerdict = writer.succeedTask.bind(writer);
    const arrived = signal<void>(); const release = signal<void>();
    vi.spyOn(writer, 'succeedTask').mockImplementation(async (...args) => {
      arrived.resolve(undefined); await release.promise; return publishVerdict(...args);
    });
    const work = a.run(id);
    let cold: RuntimeStateManager | undefined;
    try {
      await Promise.race([arrived.promise, work.then(r => { throw Error('A never reached real publication: ' + JSON.stringify(r)); })]);
      const first = await stateManager.getTask(id);
      expect(first?.status).toBe('leased');
      const oldRunId = (await stateManager.getRunsByTask(id)).at(-1)?.runId;
      if (!oldRunId) throw Error('no old run');
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(Date.parse(first?.leaseExpiresAt ?? '') + 1);
      expect(await stateManager.runRecoverySweep()).toEqual({ recovered: 1, errors: [] });
      const waiting = await stateManager.getTask(id);
      vi.setSystemTime(Date.parse(waiting?.leaseExpiresAt ?? '') + 1);
      const winning = await b.run(id);
      expect(winning.status).toBe('succeeded');
      expect(winning.runId).toBeDefined();
      const winnerTask = await stateManager.getTask(id);
      const winnerMeta = await readMeta(id);
      expect(winnerMeta?.completionIntent).toMatchObject({ sourceRunId: winning.runId,
        status: 'applied', decision: kind === 'evaluator' ? 'approved' : 'reject' });
      const winnerArtifacts = await stateManager.piArtifactStore.listBySourceTaskId(id);
      const abandoned = await stateManager.runStore.getRun(oldRunId);
      expect(abandoned).toMatchObject({ executionStatus: 'failed', reason: 'lease_expired' });
      release.resolve(undefined);
      const late = await work;
      cold = new RuntimeStateManager({ workspaceDir }); await cold.initialize();
      expect({ task: await cold.getTask(id), artifacts: await cold.piArtifactStore.listBySourceTaskId(id), effects,
        run: await cold.runStore.getRun(oldRunId) }).toEqual({ task: winnerTask, artifacts: winnerArtifacts, effects: [], run: abandoned });
      expect(late).toMatchObject({ status: 'failed', errorCategory: 'lease_conflict' });
      expect(aCalls.llmCalls).toBe(1); expect(bCalls.llmCalls).toBe(1);
    } finally {
      release.resolve(undefined); await work.catch(() => undefined); vi.useRealTimers(); vi.restoreAllMocks(); await cold?.close();
    }
  }, 20_000);

  it('PR2: durable Reviewer checkpoint is not terminal success; cold same-source retry reuses the verdict and queues one approval', async () => {
    await seedLineage(); await seedArtificerV2Artifact();
    await setRuleChannel(EVAL_ID); await setRuleChannel(ROLLOUT_ID);
    expect((await orchestrator.reopenTaskForRevision(EVAL_ID, { revisionCauseId: 'checkpoint-fixture', reason: 'upstream_revision_cascade' })).ok).toBe(true);
    const evaluation = await makeV2Evaluator({ llmCalls: 0 }, evaluatorV2Output()).run(EVAL_ID);
    expect(evaluation.status).toBe('succeeded');
    const rule = `pi-rule-${EVAL_ID}-${evaluation.runId}`;
    const calls = { llmCalls: 0 };
    let observed: unknown;
    const rawReview = rolloutOutput('approve_rollout');
    const first = await makeRolloutRunner(driftAdapter({ review: rawReview.review, risks: rawReview.risks }, calls), { dispatch: async () => {
      const pi = await readMeta(ROLLOUT_ID);
      const run = (await stateManager.getRunsByTask(ROLLOUT_ID)).at(-1);
      observed = { task: (await stateManager.getTask(ROLLOUT_ID))?.status, intent: pi?.completionIntent?.status,
        execution: run?.executionStatus, reason: run?.reason, ended: run?.endedAt ?? null,
        hasResponse: !!run?.outputPayload, artifact: !!await stateManager.piArtifactStore.getArtifactById(`pi-art-${ROLLOUT_ID}-${run?.runId}`) };
      throw Error('synthetic queue write fault after checkpoint');
    } }).run(ROLLOUT_ID);
    expect(first.status).toBe('retried');
    const pending = await readMeta(ROLLOUT_ID);
    const source = pending?.completionIntent?.sourceRunId;
    if (!source) throw Error('durable verdict missing');
    expect(pending?.completionIntent).toMatchObject({ decision: 'approve_rollout', status: 'pending' });
    const savedOutput = JSON.parse((await stateManager.runStore.getRun(source))?.outputPayload ?? '{}');
    expect(savedOutput).toMatchObject({ review: rawReview.review, risks: rawReview.risks, taskId: ROLLOUT_ID });
    expect(new Date(savedOutput.generatedAt).toISOString()).toBe(savedOutput.generatedAt);
    // Checkpoint is a recoverable response, NOT a successfully completed run.
    expect(observed).toEqual({ task: 'leased', intent: 'pending', execution: 'running', reason: 'output_captured', ended: null, hasResponse: true, artifact: true });
    const waiting = await stateManager.getTask(ROLLOUT_ID);
    expect(waiting?.status).toBe('retry_wait');
    await stateManager.close();
    stateManager = new RuntimeStateManager({ workspaceDir }); await stateManager.initialize();
    const conn = new SqliteConnection(workspaceDir);
    try {
      const approvals = new SqliteApprovalQueueStore(conn);
      const dispatcher = new ActivationDispatcher(stateManager.piArtifactStore, new SqliteActivationStateStore(conn), { writers: [new RuleHostWriter()], approvalQueueStore: approvals });
      const newCalls = { llmCalls: 0 };
      vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(Date.parse(waiting?.leaseExpiresAt ?? '') + 1);
      const recovered = await makeRolloutRunner(driftAdapter(rolloutOutput('reject'), newCalls), { dispatch: async input => {
        const outcome = await dispatcher.dispatch({ artifactId: input.artifactId, channel: 'code_tool_hook', rolloutDecision: 'auto_activate', actor: { kind: 'system', source: 'rollout_reviewer' }, now: new Date().toISOString(), confirm: true });
        return { decision: outcome.decision };
      } }).run(ROLLOUT_ID);
      expect(recovered.status).toBe('succeeded'); expect(calls.llmCalls).toBe(1); expect(newCalls.llmCalls).toBe(0);
      expect(recovered.output).toEqual(savedOutput);
      const final = await readMeta(ROLLOUT_ID);
      expect(final?.completionIntent).toMatchObject({ decision: 'approve_rollout', sourceRunId: source, status: 'applied' });
      expect(await stateManager.runStore.getRun(source)).toMatchObject({ executionStatus: 'failed', outputPayload: expect.stringContaining('approve_rollout') });
      const execution = (await stateManager.getRunsByTask(ROLLOUT_ID)).at(-1);
      expect(execution?.runId).not.toBe(source);
      expect(execution).toMatchObject({ executionStatus: 'succeeded', reason: 'task_completed' });
      expect(await approvals.listPending()).toEqual([expect.objectContaining({ artifactId: rule, status: 'pending' })]);
    } finally { vi.useRealTimers(); conn.close(); }
  });

  it.each(['evaluator', 'rollout_reviewer'] as const)('PR3: %s NHR notification failure cannot reverse the settled technical wait', async role => {
    await seedLineage();
    const calls = { llmCalls: 0 };
    const taskId = role === 'evaluator' ? EVAL_ID : ROLLOUT_ID;
    const effects = vi.fn();
    let runner: EvaluatorRunner | RolloutReviewerRunner;
    if (role === 'evaluator') {
      await seedArtificerV2Artifact();
      await setRuleChannel(EVAL_ID);
      await stateManager.updateTask(EVAL_ID, { status: 'pending', attemptCount: 0 }, { transitionAuthority: 'revision_reopen' });
      runner = makeV2Evaluator(calls, evaluatorOutput('needs_revision'), async () => {
        effects(); throw Error('synthetic ordinary seed failure');
      });
    } else {
      runner = makeRolloutRunner(driftAdapter(rolloutOutput('approve_rollout'), calls), {
        dispatch: async () => { effects(); return { decision: 'refused', reason: 'synthetic ordinary dispatch refusal' }; },
      });
    }
    const eventType = role === 'evaluator' ? 'evaluator_task_needs_human_review' : 'rollout_reviewer_task_needs_human_review';
    const listener = vi.fn(() => { throw Error('synthetic NHR notification failure'); });
    storeEmitter.on(eventType, listener);
    try {
      const result = await runner.run(taskId);
      expect(listener).toHaveBeenCalledOnce(); expect(calls.llmCalls).toBe(1); expect(effects).toHaveBeenCalledOnce();
      // Result signifies that this review/decision was handled; the durable
      // task and execution are intentionally NHR/failed, never business success.
      const task = await stateManager.getTask(taskId);
      expect(task?.status).toBe('needs_human_review');
      const pi = await readMeta(taskId);
      expect(pi?.completionIntent).toMatchObject({ status: 'pending', decision: role === 'evaluator' ? 'needs_revision' : 'approve_rollout' });
      expect(pi?.humanReviewContext?.reasonCode).toBe(role === 'evaluator' ? 'evaluator_repair_seed_failed' : 'rollout_dispatch_refused');
      const run = (await stateManager.getRunsByTask(taskId)).at(-1);
      expect(run).toMatchObject({ executionStatus: 'failed' }); expect(run?.endedAt).toBeTruthy();
      expect(result.status).toBe('succeeded');
    } finally { storeEmitter.off(eventType, listener); }
  });

  it('PR2: technical Reviewer NHR keeps the decision pending but closes the current execution truthfully', async () => {
    await seedLineage();
    const spy = { llmCalls: 0 };
    const result = await makeRolloutRunner(driftAdapter(rolloutOutput('approve_rollout'), spy), {
      dispatch: async () => ({ decision: 'refused', reason: 'fixture temporary dispatch refusal' }),
    }).run(ROLLOUT_ID);
    expect(spy.llmCalls).toBe(1);
    const task = await stateManager.getTask(ROLLOUT_ID);
    const pi = await readMeta(ROLLOUT_ID);
    const run = (await stateManager.getRunsByTask(ROLLOUT_ID)).at(-1);
    expect({ status: task?.status, intent: pi?.completionIntent?.status, run: run?.executionStatus })
      .toEqual({ status: 'needs_human_review', intent: 'pending', run: 'failed' });
    expect(pi?.humanReviewContext?.sourceRunId).toBe(result.runId);
    expect(run?.endedAt).toBeTruthy();
  });

  it('PR2: budget NHR is applied, an accepted Owner override may enter technical NHR then Recover without another model verdict', async () => {
    await seedLineage();
    await seedArtificerV2Artifact();
    await setRuleChannel(EVAL_ID); await setRuleChannel(ROLLOUT_ID);
    expect((await orchestrator.reopenTaskForRevision(EVAL_ID, { revisionCauseId: 'nhr-fixture', reason: 'upstream_revision_cascade' })).ok).toBe(true);
    const evaluation = await makeV2Evaluator({ llmCalls: 0 }, evaluatorV2Output()).run(EVAL_ID);
    expect(evaluation.status).toBe('succeeded');
    const ruleId = `pi-rule-${EVAL_ID}-${evaluation.runId}`;
    const metaBefore = await readMeta(ROLLOUT_ID);
    if (!metaBefore) throw Error('missing reviewer metadata');
    await stateManager.updateTaskDiagnosticJson(ROLLOUT_ID, createPITaskDiagnosticJson(mergePITaskMetadata(metaBefore, {
      rolloutRevisionPayload: { requiredChanges: ['fixture revisions'], revisionIteration: 2,
        sourceRolloutTaskId: ROLLOUT_ID, sourceArtifactId: ARTIFICER_ART, targetTaskKind: 'artificer', status: 'applied' },
    })));
    const calls = { llmCalls: 0 };
    const review = await makeRolloutRunner(driftAdapter(rolloutOutput('needs_revision'), calls), {
      dispatch: async () => { throw Error('must not dispatch while waiting Owner'); },
    }).run(ROLLOUT_ID);
    const budget = await readMeta(ROLLOUT_ID);
    expect(budget?.status).toBe('needs_human_review');
    expect(budget?.completionIntent).toMatchObject({ status: 'applied', effect: 'needs_human_review', sourceRunId: review.runId });
    const facts = await collectOwnerDecisionFacts(factStoreFromStateManager(stateManager), ROLLOUT_ID);
    if (!facts) throw Error('missing actual Owner facts');
    const capability = deriveOwnerDecisionCapability(facts);
    expect(capability.allowedActions).toContain('accept_current');
    if (!capability.reviewKey) throw Error('missing Owner review key');
    const binding = await buildOwnerDecisionReview(reviewStoreFromStateManager(stateManager), ROLLOUT_ID);
    if (!binding) throw Error('missing actual Owner review binding');
    const accepted = await applyOwnerResolution({ stateManager }, { taskId: ROLLOUT_ID, identity: { ownerId: 'fixture-owner' },
      request: { action: 'accept_current', reviewKey: capability.reviewKey, ...binding.staleBinding } });
    expect(accepted).toMatchObject({ status: 'resolved', effectiveDecision: 'approve_rollout', runnerWillApply: true });
    const reviewCalls = { llmCalls: 0 };
    await makeRolloutRunner(driftAdapter(rolloutOutput('reject'), reviewCalls), {
      dispatch: async () => ({ decision: 'refused', reason: 'fixture temporary approval queue fault' }),
    }).run(ROLLOUT_ID);
    const technical = await readMeta(ROLLOUT_ID);
    expect(technical?.status).toBe('needs_human_review');
    expect(technical?.ownerResolutions?.at(-1)).toMatchObject({ status: 'applied', sourceRunId: review.runId });
    expect(reviewCalls.llmCalls).toBe(0);
    expect((await stateManager.getRunsByTask(ROLLOUT_ID)).at(-1)?.executionStatus).toBe('failed');
    expect(await ownerRetryNeedsHumanReviewTask(stateManager, ROLLOUT_ID)).toMatchObject({ status: 'requeued' });
    const conn = new SqliteConnection(workspaceDir);
    try {
      const approvals = new SqliteApprovalQueueStore(conn);
      const dispatcher = new ActivationDispatcher(stateManager.piArtifactStore, new SqliteActivationStateStore(conn), { writers: [new RuleHostWriter()], approvalQueueStore: approvals });
      const final = await makeRolloutRunner(driftAdapter(rolloutOutput('reject'), reviewCalls), { dispatch: async input => {
        const outcome = await dispatcher.dispatch({ artifactId: input.artifactId, channel: 'code_tool_hook', rolloutDecision: 'auto_activate', actor: { kind: 'system', source: 'rollout_reviewer' }, now: new Date().toISOString(), confirm: true });
        return { decision: outcome.decision };
      } }).run(ROLLOUT_ID);
      expect(final.status).toBe('succeeded');
      expect(reviewCalls.llmCalls).toBe(0); expect(calls.llmCalls).toBe(1);
      expect(await approvals.listPending()).toEqual([expect.objectContaining({ artifactId: ruleId, status: 'pending' })]);
    } finally { conn.close(); }
  });

  it('PR2: a superseded Owner decision can never be resurrected by a late applied receipt', async () => {
    await seedLineage();
    const raw = await readMeta(ROLLOUT_ID);
    if (!raw) throw Error('missing reviewer');
    const prior = { resolutionId: 'fixture-old', reviewKey: 'fixture-review', action: 'accept_current' as const,
      status: 'superseded' as const, ownerId: 'fixture-owner', decidedAt: new Date().toISOString(),
      supersededAt: new Date().toISOString(), supersededReason: 'upstream changed', sourceRunId: 'old-run',
      sourceArtifactId: 'old-artifact', sourceArtifactHash: 'a'.repeat(64), revisionEpoch: 0,
      machineDecision: 'needs_revision' as const, effectiveDecision: 'approve_rollout' as const };
    const { supersededAt: _time, supersededReason: _reason, ...withoutSuperseded } = prior;
    const current = { ...withoutSuperseded, resolutionId: 'fixture-current', reviewKey: 'fixture-review-current',
      status: 'pending' as const, sourceRunId: 'new-run', sourceArtifactId: 'new-artifact' };
    await stateManager.updateTaskDiagnosticJson(ROLLOUT_ID, createPITaskDiagnosticJson(mergePITaskMetadata(raw, { ownerResolutions: [prior, current] })));
    const before = await stateManager.getTask(ROLLOUT_ID);
    await markOwnerResolutionApplied({ getTask: id => stateManager.getTask(id), updateDiagnosticJson: (id, json) => stateManager.updateTaskDiagnosticJson(id, json), taskId: ROLLOUT_ID, resolutionId: prior.resolutionId, appliedAt: new Date().toISOString() });
    expect(await stateManager.getTask(ROLLOUT_ID)).toEqual(before);
  });

  it('T7 assembly 完成后 crash before terminal: LLM 返回 needs_revision 也不得漂移,rule 恰一个', async () => {
    await seedLineage();
    await seedArtificerV2Artifact();
    const runId = await craftEvaluatorCrashState('approved', evaluatorV2Output());

    // run-1 的 durable 副作用: rule 已 assembled + validated,crash before terminal
    const expectedRuleId = `pi-rule-${EVAL_ID}-${runId}`;
    const conn = new SqliteConnection(workspaceDir);
    const store = new SqlitePIArtifactStore(conn);
    await store.upsertArtifact({
      artifactId: expectedRuleId, artifactKind: 'rule', sourceTaskId: EVAL_ID,
      sourcePrincipleId: 'd1-p', sourceRuleId: `rule-${EVAL_ID}`,
      lineageArtifactIds: [], validationStatus: 'validated',
      contentJson: JSON.stringify(validPolicyArtifact()),
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    });
    conn.close();

    const spy = { llmCalls: 0 };
    const seedCalls: number[] = [];
    const result = await makeV2Evaluator(spy, evaluatorV2Output(), async () => { seedCalls.push(1); throw new Error('T7: repair must not be seeded'); }).run(EVAL_ID);
    expect(result.status).toBe('succeeded');

    expect(spy.llmCalls).toBe(0);                          // LLM 未被调用
    const pi = await readMeta(EVAL_ID);
    expect(pi?.runnerDecision).toBe('approved');           // final verdict 不漂移
    expect(pi?.completionIntent?.status).toBe('applied');
    expect(seedCalls).toEqual([]);                         // 无 repair
    // validated rule 恰好一个,id 与 fresh run 相同 (deterministic)
    const rules = await listRules();
    expect(rules.length).toBe(1);
    expect(rules[0]?.artifactId).toBe(expectedRuleId);
    expect(rules[0]?.validationStatus).toBe('validated');
  });

  it('T8 intent 持久化后、rule validated 前 crash: resume 自动恢复 assembly', async () => {
    await seedLineage();
    await seedArtificerV2Artifact();
    const runId = await craftEvaluatorCrashState('approved', evaluatorV2Output());
    // crash between intent and rule assembly — 无 rule 产物
    expect((await listRules()).length).toBe(0);

    const spy = { llmCalls: 0 };
    const result = await makeV2Evaluator(spy, evaluatorV2Output()).run(EVAL_ID);
    expect(result.status).toBe('succeeded');

    expect(spy.llmCalls).toBe(0);                          // 不调用 LLM
    // rule assembly 自动恢复: 最终 validated,evaluator succeeded
    const rules = await listRules();
    expect(rules.length).toBe(1);
    expect(rules[0]?.artifactId).toBe(`pi-rule-${EVAL_ID}-${runId}`);
    expect(rules[0]?.validationStatus).toBe('validated');
    expect((await stateManager.getTask(EVAL_ID))?.status).toBe('succeeded');
    const pi = await readMeta(EVAL_ID);
    expect(pi?.runnerDecision).toBe('approved');
    expect(pi?.completionIntent?.status).toBe('applied');
  });

  it.each(['fresh', 'pending-intent'] as const)('rule-only SQLite write failure (%s) retries the same intent through rollout approval', async (start) => {
    await seedLineage();
    await seedArtificerV2Artifact();
    if (start === 'pending-intent') {
      const sourceRunId = await craftEvaluatorCrashState('approved', evaluatorV2Output());
      // Fresh completion persists the evaluator artifact before its intent.
      const now = new Date().toISOString();
      await stateManager.piArtifactStore.upsertArtifact({
        artifactId: `pi-art-${EVAL_ID}-${sourceRunId}`, artifactKind: 'principle', sourceTaskId: EVAL_ID,
        lineageArtifactIds: [ARTIFICER_ART, SCRIBE_ART], validationStatus: 'pending',
        contentJson: JSON.stringify(evaluatorV2Output()), createdAt: now, updatedAt: now,
      });
    } else {
      await stateManager.updateTask(EVAL_ID, { status: 'pending', attemptCount: 0 }, { transitionAuthority: 'revision_reopen' });
    }

    const evaluatorMeta = await readMeta(EVAL_ID);
    if (!evaluatorMeta) throw new Error('rule write regression: evaluator metadata missing');
    await stateManager.updateTaskDiagnosticJson(EVAL_ID, createPITaskDiagnosticJson(
      mergePITaskMetadata(evaluatorMeta, {
        channel: 'code_tool_hook',
        ...(start === 'fresh' ? { runnerDecision: undefined, completionIntent: undefined } : {}),
      }),
    ));

    const conn = new SqliteConnection(workspaceDir);
    try {
      const db = conn.getDb();
      const approvals = new SqliteApprovalQueueStore(conn);
      // A genuine SQLite write error on ONLY the final rule artifact. The
      // evaluation output, intent and bearer validation must still persist.
      db.exec(`
        CREATE TRIGGER injected_rule_commit_failure BEFORE INSERT ON pi_artifacts
        WHEN NEW.artifact_kind = 'rule' AND NEW.source_task_id = 'evaluator-d1-prompt'
        BEGIN SELECT RAISE(ABORT, 'injected rule artifact write failure'); END
      `);
      const spy = { llmCalls: 0 };
      const createRunner = () => new EvaluatorRunner({
        stateManager, runtimeAdapter: driftAdapter(evaluatorV2Output(), spy),
        eventEmitter: storeEmitter, artifactStore: stateManager.piArtifactStore,
        validator: new DefaultEvaluatorValidator(),
        isRepairLoopEnabled: () => true,
        seedArtificerRepairTask: async () => { throw new Error('approved rule must not seed repair'); },
      }, { owner: 'drift', runtimeKind: 'test-double', pollIntervalMs: 5, timeoutMs: 5_000 });

      const failed = await createRunner().run(EVAL_ID);
      expect(failed).toMatchObject({
        status: 'retried', errorCategory: 'artifact_commit_failed',
        failureReason: expect.stringContaining('injected rule artifact write failure'),
      });
      expect((await stateManager.getTask(EVAL_ID))?.status).toBe('retry_wait');
      const pending = (await readMeta(EVAL_ID))?.completionIntent;
      expect(pending).toMatchObject({ decision: 'approved', status: 'pending' });
      if (!pending) throw new Error('rule write regression: intent missing');
      const evaluatorArtifactId = `pi-art-${EVAL_ID}-${pending.sourceRunId}`;
      const expectedRuleId = `pi-rule-${EVAL_ID}-${pending.sourceRunId}`;
      expect(await stateManager.piArtifactStore.getArtifactById(evaluatorArtifactId)).not.toBeNull();
      expect((await stateManager.piArtifactStore.getArtifactById(SCRIBE_ART))?.validationStatus).toBe('validated');
      const llmCalls = start === 'fresh' ? 1 : 0;
      expect(spy.llmCalls).toBe(llmCalls);
      expect(await listRules()).toEqual([]);
      expect(await approvals.listPending()).toEqual([]);
      expect((await stateManager.getTask(ROLLOUT_ID))?.status).toBe('pending');

      db.exec('DROP TRIGGER injected_rule_commit_failure');
      const recovered = await createRunner().run(EVAL_ID);
      expect(recovered).toMatchObject({ status: 'succeeded', runId: pending.sourceRunId });
      expect(spy.llmCalls).toBe(llmCalls); // same durable verdict, no new LLM call
      expect((await readMeta(EVAL_ID))?.completionIntent).toMatchObject({
        ...pending, status: 'applied',
      });
      expect((await stateManager.getTask(EVAL_ID))?.status).toBe('succeeded');
      expect(await listRules()).toEqual([{ artifactId: expectedRuleId, validationStatus: 'validated' }]);

      // Use the real rule writer, dispatcher and SQLite approval queue, not
      // a fabricated dispatch success. A rollout recommendation queues one
      // Owner approval for exactly the recovered rule, never activates it.
      const rolloutMeta = await readMeta(ROLLOUT_ID);
      if (!rolloutMeta) throw new Error('rule write regression: rollout metadata missing');
      await stateManager.updateTaskDiagnosticJson(ROLLOUT_ID, createPITaskDiagnosticJson(
        mergePITaskMetadata(rolloutMeta, { channel: 'code_tool_hook' }),
      ));
      const rolloutRunId = await craftRolloutCrashState('approve_rollout');
      await stateManager.runStore.updateRun(rolloutRunId, { outputPayload: JSON.stringify({
        ...rolloutOutput('approve_rollout'),
        sourceEvaluatorArtifactId: evaluatorArtifactId,
        sourceTrace: { evaluatorArtifactId },
      }), executionStatus: 'succeeded', reason: 'output_captured', endedAt: new Date().toISOString() });
      const dispatcher = new ActivationDispatcher(
        stateManager.piArtifactStore, new SqliteActivationStateStore(conn),
        { writers: [new RuleHostWriter()], approvalQueueStore: approvals },
      );
      const rolloutSpy = { llmCalls: 0 };
      const rollout = new RolloutReviewerRunner({
        stateManager, runtimeAdapter: driftAdapter(rolloutOutput('reject'), rolloutSpy),
        eventEmitter: storeEmitter, artifactStore: stateManager.piArtifactStore,
        validator: new DefaultRolloutReviewerValidator(),
        dispatchActivation: async (input) => {
          expect(input.artifactId).toBe(expectedRuleId);
          expect(input.channel).toBe('code_tool_hook');
          const outcome = await dispatcher.dispatch({
            artifactId: input.artifactId, channel: 'code_tool_hook',
            rolloutDecision: 'auto_activate', actor: { kind: 'system', source: 'rollout_reviewer' },
            now: new Date().toISOString(), confirm: true,
            ...(input.confidence !== undefined ? { confidence: input.confidence } : {}),
          });
          expect(outcome.decision).toBe('queued_for_approval');
          return { decision: outcome.decision };
        },
      }, { owner: 'drift', runtimeKind: 'test-double', pollIntervalMs: 5, timeoutMs: 5_000 });
      expect((await rollout.run(ROLLOUT_ID)).status).toBe('succeeded');
      expect(rolloutSpy.llmCalls).toBe(0);
      expect((await stateManager.getTask(ROLLOUT_ID))?.status).toBe('succeeded');
      expect(await approvals.listPending()).toEqual([
        expect.objectContaining({ artifactId: expectedRuleId, channel: 'code_tool_hook', status: 'pending' }),
      ]);
      expect(await new SqliteActivationStateStore(conn).listAllActivations()).toEqual([]);
    } finally {
      conn.close();
    }
  });

  async function seedRuleReadIntent(output: unknown): Promise<string> {
    await seedLineage();
    await seedArtificerV2Artifact();
    const runId = await craftEvaluatorCrashState('approved', output);
    const now = new Date().toISOString();
    await stateManager.piArtifactStore.upsertArtifact({
      artifactId: `pi-art-${EVAL_ID}-${runId}`, artifactKind: 'principle', sourceTaskId: EVAL_ID,
      lineageArtifactIds: [ARTIFICER_ART, SCRIBE_ART], validationStatus: 'pending',
      contentJson: JSON.stringify(output), createdAt: now, updatedAt: now,
    });
    await setRuleChannel(EVAL_ID);
    return runId;
  }

  /** A real closed SQLite handle only for the injected read. Other reads,
   * including legitimate rule lineage reads during the effect, stay real. */
  function makeSourceReadFaultStore(failInitialList = false) {
    const connection = new SqliteConnection(workspaceDir);
    const disconnected = new SqliteConnection(workspaceDir);
    disconnected.getDb().close();
    const store = new SqlitePIArtifactStore(connection);
    const disconnectedStore = new SqlitePIArtifactStore(disconnected);
    const get = store.getArtifactById.bind(store);
    const list = store.listBySourceTaskId.bind(store);
    const validate = store.updateValidationStatus.bind(store);
    let effectsStarted = false;
    const observed = { redundantReads: 0, initialReadFaults: 0 };
    store.getArtifactById = async (artifactId) => {
      // In this lineage the first approved effect validates SCRIBE_ART.
      // The old redundant assembly-input read happened before that effect;
      // later genuine lineage reads must remain available.
      if (artifactId === ARTIFICER_ART && !effectsStarted) {
        observed.redundantReads += 1;
        return disconnectedStore.getArtifactById(artifactId);
      }
      return get(artifactId);
    };
    store.listBySourceTaskId = async (taskId) => {
      if (taskId === ARTIFICER_ID && failInitialList && observed.initialReadFaults === 0) {
        observed.initialReadFaults += 1;
        return disconnectedStore.listBySourceTaskId(taskId);
      }
      return list(taskId);
    };
    store.updateValidationStatus = async (artifactId, status) => {
      if (artifactId === SCRIBE_ART && status === 'validated') effectsStarted = true;
      return validate(artifactId, status);
    };
    return {
      store, observed,
      close: () => { disconnected.close(); connection.close(); },
    };
  }

  function makeSourceReadRunner(spy: { llmCalls: number }, store: SqlitePIArtifactStore, output: unknown = evaluatorOutput('approved')): EvaluatorRunner {
    return new EvaluatorRunner({
      stateManager, runtimeAdapter: driftAdapter(output, spy),
      eventEmitter: storeEmitter, artifactStore: store, validator: new DefaultEvaluatorValidator(),
    }, { owner: 'drift', runtimeKind: 'test-double', pollIntervalMs: 5, timeoutMs: 5_000 });
  }

  async function assertReadRecoveredRuleApproval(runId: string): Promise<void> {
    const ruleId = `pi-rule-${EVAL_ID}-${runId}`;
    expect(await listRules()).toEqual([{ artifactId: ruleId, validationStatus: 'validated' }]);
    await setRuleChannel(ROLLOUT_ID);
    const rolloutRunId = await craftRolloutCrashState('approve_rollout');
    const evaluatorArtifactId = `pi-art-${EVAL_ID}-${runId}`;
    await stateManager.runStore.updateRun(rolloutRunId, { outputPayload: JSON.stringify({
      ...rolloutOutput('approve_rollout'),
      sourceEvaluatorArtifactId: evaluatorArtifactId,
      sourceTrace: { evaluatorArtifactId },
    }), executionStatus: 'succeeded', reason: 'output_captured', endedAt: new Date().toISOString() });
    const conn = new SqliteConnection(workspaceDir);
    try {
      const approvals = new SqliteApprovalQueueStore(conn);
      const activationState = new SqliteActivationStateStore(conn);
      const dispatcher = new ActivationDispatcher(
        stateManager.piArtifactStore, activationState,
        { writers: [new RuleHostWriter()], approvalQueueStore: approvals },
      );
      const spy = { llmCalls: 0 };
      const rollout = new RolloutReviewerRunner({
        stateManager, runtimeAdapter: driftAdapter(rolloutOutput('reject'), spy),
        eventEmitter: storeEmitter, artifactStore: stateManager.piArtifactStore,
        validator: new DefaultRolloutReviewerValidator(),
        dispatchActivation: async (input) => {
          expect(input).toMatchObject({ artifactId: ruleId, channel: 'code_tool_hook' });
          const outcome = await dispatcher.dispatch({
            artifactId: input.artifactId, channel: 'code_tool_hook',
            rolloutDecision: 'auto_activate', actor: { kind: 'system', source: 'rollout_reviewer' },
            now: new Date().toISOString(), confirm: true,
            ...(input.confidence !== undefined ? { confidence: input.confidence } : {}),
          });
          return { decision: outcome.decision };
        },
      }, { owner: 'drift', runtimeKind: 'test-double', pollIntervalMs: 5, timeoutMs: 5_000 });
      expect((await rollout.run(ROLLOUT_ID)).status).toBe('succeeded');
      expect(spy.llmCalls).toBe(0);
      expect((await stateManager.getTask(ROLLOUT_ID))?.status).toBe('succeeded');
      expect(await approvals.listPending()).toEqual([
        expect.objectContaining({ artifactId: ruleId, channel: 'code_tool_hook', status: 'pending' }),
      ]);
      expect(await activationState.listAllActivations()).toEqual([]);
    } finally { conn.close(); }
  }

  it.each(['v1', 'historical-v2'] as const)('pending rule intent (%s) reuses matched source despite unavailable redundant read', async (variant) => {
    const runId = await seedRuleReadIntent(variant === 'v1' ? evaluatorOutput('approved') : evaluatorV2Output());
    const fault = makeSourceReadFaultStore();
    try {
      const spy = { llmCalls: 0 };
      const result = await makeSourceReadRunner(spy, fault.store).run(EVAL_ID);
      expect(result).toMatchObject({ status: 'succeeded', runId });
      expect(spy.llmCalls).toBe(0);
      expect(fault.observed.redundantReads).toBe(0);
      expect((await readMeta(EVAL_ID))?.completionIntent).toMatchObject({ sourceRunId: runId, status: 'applied' });
      await assertReadRecoveredRuleApproval(runId);
    } finally { fault.close(); }
  });

  it('an actual failure of the initial Artificer list still retries the original intent', async () => {
    const runId = await seedRuleReadIntent(evaluatorOutput('approved'));
    const fault = makeSourceReadFaultStore(true);
    try {
      const spy = { llmCalls: 0 };
      expect(await makeSourceReadRunner(spy, fault.store).run(EVAL_ID)).toMatchObject({
        status: 'retried', errorCategory: 'execution_failed',
      });
      expect(fault.observed.initialReadFaults).toBe(1);
      expect((await stateManager.getTask(EVAL_ID))?.status).toBe('retry_wait');
      expect((await readMeta(EVAL_ID))?.completionIntent).toMatchObject({ sourceRunId: runId, status: 'pending' });
      expect(await listRules()).toEqual([]);
      expect(await makeSourceReadRunner(spy, fault.store).run(EVAL_ID)).toMatchObject({ status: 'succeeded', runId });
      expect(spy.llmCalls).toBe(0);
      expect(fault.observed.redundantReads).toBe(0);
      expect(await listRules()).toEqual([{ artifactId: `pi-rule-${EVAL_ID}-${runId}`, validationStatus: 'validated' }]);
    } finally { fault.close(); }
  });

  it('actually missing current Artificer artifact remains invalid, not an applied intent', async () => {
    await seedLineage();
    const runId = await craftEvaluatorCrashState('approved', evaluatorOutput('approved'));
    await setRuleChannel(EVAL_ID);
    const conn = new SqliteConnection(workspaceDir);
    try {
      const spy = { llmCalls: 0 };
      expect(await makeSourceReadRunner(spy, new SqlitePIArtifactStore(conn)).run(EVAL_ID)).toMatchObject({
        status: 'failed', errorCategory: 'input_invalid',
        failureReason: expect.stringContaining('current artificer artifact missing'),
      });
      expect((await readMeta(EVAL_ID))?.completionIntent).toMatchObject({ sourceRunId: runId, status: 'pending' });
      expect(spy.llmCalls).toBe(0);
      expect(await listRules()).toEqual([]);
    } finally { conn.close(); }
  });

  it('a genuinely different current input still gets a fresh verdict', async () => {
    const staleRunId = await seedRuleReadIntent({
      ...evaluatorOutput('approved'), sourceArtificerArtifactId: 'superseded-artificer',
      sourceTrace: { artificerArtifactId: 'superseded-artificer', scribeArtifactId: SCRIBE_ART },
    });
    const conn = new SqliteConnection(workspaceDir);
    try {
      const spy = { llmCalls: 0 };
      const result = await makeSourceReadRunner(spy, new SqlitePIArtifactStore(conn)).run(EVAL_ID);
      expect(result.status).toBe('succeeded');
      expect(spy.llmCalls).toBe(1);
      const intent = (await readMeta(EVAL_ID))?.completionIntent;
      expect(intent?.status).toBe('applied');
      expect(intent?.sourceRunId).not.toBe(staleRunId);
      expect(await listRules()).toEqual([{ artifactId: `pi-rule-${EVAL_ID}-${intent?.sourceRunId}`, validationStatus: 'validated' }]);
    } finally { conn.close(); }
  });

  it.each([
    { variant: 'modern-v1', action: 'accept_current' },
    { variant: 'modern-v1', action: 'reject_current' },
    { variant: 'historical-v2', action: 'accept_current' },
    { variant: 'hard-gate-failed', action: 'reject_current' },
  ] as const)('Owner $action ($variant) uses the matched source and preserves the approval boundary', async ({ variant, action }) => {
    await seedLineage();
    await seedArtificerV2Artifact();
    await stateManager.updateTask(EVAL_ID, { status: 'pending', attemptCount: 0 }, { transitionAuthority: 'revision_reopen' });
    await setRuleChannel(EVAL_ID);
    const lease = await stateManager.acquireLeaseDetailed({ taskId: EVAL_ID, owner: 'drift', runtimeKind: 'test-double' });
    const { runId } = lease;
    const artifactId = `pi-art-${EVAL_ID}-${runId}`;
    const original = evaluatorOutput('needs_revision');
    // Modern validated RulePolicy output has no replay field; durable historical
    // output can include replay evidence. The machine judgment is never rewritten.
    const output = {
      ...original,
      evaluation: { ...original.evaluation, mismatchFindings: ['[principle_pain_mismatch] synthetic formation evidence'] },
      ...(variant === 'modern-v1' ? {} : { adversarialResult: { passed: variant === 'historical-v2', failedCases: [] } }),
    };
    await stateManager.runStore.updateRun(runId, { outputPayload: JSON.stringify(output), executionStatus: 'succeeded', reason: 'output_captured', endedAt: new Date().toISOString() });
    const now = new Date().toISOString();
    await stateManager.piArtifactStore.upsertArtifact({
      artifactId, artifactKind: 'principle', sourceTaskId: EVAL_ID,
      lineageArtifactIds: [ARTIFICER_ART, SCRIBE_ART], validationStatus: 'pending',
      contentJson: JSON.stringify(output), createdAt: now, updatedAt: now,
    });
    const pi = await readMeta(EVAL_ID);
    if (!pi) throw new Error('rule read regression: evaluator metadata missing');
    await stateManager.markTaskNeedsHumanReview({
      taskId: EVAL_ID, runId,
      fence: { taskId: EVAL_ID, owner: 'drift', leaseGeneration: lease.leaseGeneration },
      diagnosticJson: createPITaskDiagnosticJson(mergePITaskMetadata(pi, {
        runnerDecision: 'needs_revision',
        completionIntent: {
          decision: 'needs_revision', sourceRunId: runId, revisionEpoch: 0, status: 'pending',
          selectedEffect: 'needs_human_review', effectReasonCode: 'principle_pain_mismatch',
        },
        humanReviewContext: {
          reasonCode: 'principle_pain_mismatch', sourceRunId: runId, sourceArtifactId: artifactId,
          revisionEpoch: 0, createdAt: now,
        },
      })),
    });
    const facts = await collectOwnerDecisionFacts(factStoreFromStateManager(stateManager), EVAL_ID);
    if (!facts?.decisionArtifact) throw new Error('rule read regression: Owner facts missing');
    const capability = deriveOwnerDecisionCapability(facts);
    if (variant === 'hard-gate-failed') {
      expect(capability.allowedActions).not.toContain('accept_current');
      expect(capability.blockers).toContain('deterministic_hard_gate_failed');
    } else {
      expect(capability.allowedActions).toContain('accept_current');
    }
    expect(capability.allowedActions).toContain(action);
    if (!capability.reviewKey) throw new Error('rule read regression: Owner review key missing');
    const review = await buildOwnerDecisionReview(reviewStoreFromStateManager(stateManager), EVAL_ID);
    if (!review) throw new Error('Owner decision review missing');
    expect(review.evidence.completeness).toBe('complete');
    const request = { action, reviewKey: capability.reviewKey, ...review.staleBinding };
    if (action === 'accept_current') {
      expect(review.capability.acceptRequirement.kind).toBe('none');
      expect(await applyOwnerResolution({ stateManager }, {
        taskId: EVAL_ID, identity: { ownerId: 'fixture-owner' },
        request: { ...request, expectedEvidenceDigest: request.expectedEvidenceDigest.slice(0, -1) + (request.expectedEvidenceDigest.endsWith('a') ? 'b' : 'a') },
      })).toMatchObject({ status: 'stale_owner_decision' });
      expect((await stateManager.getTask(EVAL_ID))?.status).toBe('needs_human_review');
      expect(await listRules()).toEqual([]);
    }
    expect(await applyOwnerResolution({ stateManager }, {
      taskId: EVAL_ID, identity: { ownerId: 'fixture-owner' },
      request,
    })).toMatchObject({ status: 'resolved', effectiveDecision: action === 'accept_current' ? 'approved' : 'rejected', runnerWillApply: true });
    const fault = makeSourceReadFaultStore();
    try {
      const spy = { llmCalls: 0 };
      expect(await makeSourceReadRunner(spy, fault.store).run(EVAL_ID)).toMatchObject({ status: 'succeeded', runId });
      expect(spy.llmCalls).toBe(0);
      expect(fault.observed.redundantReads).toBe(0);
      const applied = await readMeta(EVAL_ID);
      expect(applied?.runnerDecision).toBe('needs_revision');
      expect(applied?.ownerResolutions?.[0]).toMatchObject({ status: 'applied', effectiveDecision: action === 'accept_current' ? 'approved' : 'rejected', sourceRunId: runId });
      expect(applied?.completionIntent).toMatchObject({ sourceRunId: runId, status: 'applied' });
      if (action === 'accept_current') {
        await assertReadRecoveredRuleApproval(runId);
      } else {
        expect(await listRules()).toEqual([]);
        const conn = new SqliteConnection(workspaceDir);
        try {
          expect(await new SqliteApprovalQueueStore(conn).listPending()).toEqual([]);
          expect(await new SqliteActivationStateStore(conn).listAllActivations()).toEqual([]);
        } finally { conn.close(); }
      }
    } finally { fault.close(); }
  });

  it('T8-reverse (approved V2 真实 fixture) intent 持久化前 crash: 无任何治理副作用落库', async () => {
    await seedLineage();
    await seedArtificerV2Artifact();
    await stateManager.updateTask(EVAL_ID, { status: 'pending', attemptCount: 0 }, { transitionAuthority: 'revision_reopen' });
    // seedLineage 为 rollout 链预置了 runnerDecision='approved' — 清空以证明
    // "失败写不留痕" (assert 的 undefined 只能来自本次 abandoned attempt)
    const preRaw = await stateManager.getTask(EVAL_ID);
    if (!preRaw) throw new Error('T8-reverse: evaluator missing');
    const prePi = hydratePITaskRecord(preRaw);
    if (!prePi) throw new Error('T8-reverse: evaluator not hydratable');
    await stateManager.updateTaskDiagnosticJson(EVAL_ID, createPITaskDiagnosticJson(
      mergePITaskMetadata(prePi, { runnerDecision: undefined, completionIntent: undefined }),
    ));
    // bearer 起始 pending: 若 approved effects 在 intent 前执行过,会被翻 validated
    const conn0 = new SqliteConnection(workspaceDir);
    const store0 = new SqlitePIArtifactStore(conn0);
    await store0.updateValidationStatus(SCRIBE_ART, 'pending');
    conn0.close();

    // Inject the actual SQLite metadata write, not a legacy manager method.
    // The checkpoint transaction must roll back its earlier output/artifact too.
    const beforeArtifacts = await stateManager.piArtifactStore.listBySourceTaskId(EVAL_ID);
    stateManager.connection.getDb().exec(`
      CREATE TRIGGER fixture_completion_intent_failure BEFORE UPDATE OF diagnostic_json ON tasks
      WHEN NEW.task_id = '${EVAL_ID}' AND json_extract(NEW.diagnostic_json, '$.pi_metadata.completionIntent') IS NOT NULL
      BEGIN SELECT RAISE(ABORT, 'injected completion intent write failure'); END;
    `);

    const spy = { llmCalls: 0 };
    const seedCalls: number[] = [];
    const result = await makeV2Evaluator(spy, evaluatorV2Output(), async () => {
      seedCalls.push(1);
      throw new Error('T8-reverse: repair must not be seeded');
    }).run(EVAL_ID);

    // evaluator 不得 succeeded
    expect(result.status).not.toBe('succeeded');
    const pi = await readMeta(EVAL_ID);
    // 原子写失败 ⇒ decision + intent 均未落库,无 durable completion
    expect(pi?.completionIntent).toBeUndefined();
    expect(pi?.runnerDecision).toBeUndefined();
    expect(await stateManager.piArtifactStore.listBySourceTaskId(EVAL_ID)).toEqual(beforeArtifacts);
    const abandoned = (await stateManager.getRunsByTask(EVAL_ID)).at(-1);
    expect(abandoned?.outputPayload ?? null).toBeNull();
    // validated rule 数量 = 0 (rule assembly 在 intent 后,intent 未落则绝不执行)
    expect((await listRules()).filter((r) => r.validationStatus === 'validated')).toEqual([]);
    // scribe bearer 不得因本次 abandoned completion 获得治理状态变化
    const conn = new SqliteConnection(workspaceDir);
    const store = new SqlitePIArtifactStore(conn);
    const bearer = await store.getArtifactById(SCRIBE_ART);
    conn.close();
    expect(bearer?.validationStatus).toBe('pending');
    // repair task = 0
    expect(seedCalls).toEqual([]);
  });

  it('T6b needs_human_review materialization 失败: intent 不 applied,恢复后 resume 同一 effect (零 LLM)', async () => {
    await seedLineage();
    await craftRolloutCrashState('needs_revision', {
      effect: 'needs_human_review',
      rolloutRevisionPayload: {
        requiredChanges: ['前两轮'], revisionIteration: 2, sourceRolloutTaskId: ROLLOUT_ID,
        sourceArtifactId: SCRIBE_ART, targetTaskKind: 'scribe', status: 'applied',
      },
    });

    // Trigger the real terminal status write; metadata and the run must roll
    // back with it. Remove the trigger before the next lawful acquisition.
    stateManager.connection.getDb().exec(`
      CREATE TRIGGER fixture_human_review_failure BEFORE UPDATE OF status ON tasks
      WHEN NEW.task_id = '${ROLLOUT_ID}' AND NEW.status = 'needs_human_review'
      BEGIN SELECT RAISE(ABORT, 'injected needs_human_review write failure'); END;
    `);

    const spy = { llmCalls: 0 };
    const runner1 = makeRolloutRunner(driftAdapter(rolloutOutput('approve_rollout'), spy), {
      dispatch: async () => { throw new Error('T6b: dispatch must not be called'); },
      reopen: async () => { throw new Error('T6b: reopen must not be called'); },
    });

    // 第一次 resume: materialize 失败 → 不正常完成
    const r1 = await runner1.run(ROLLOUT_ID);
    expect(r1.status).not.toBe('succeeded');
    // intent 仍 pending (INV-2: effect 未 durable 不得 applied)
    const pi1 = await readMeta(ROLLOUT_ID);
    expect(pi1?.completionIntent?.status).toBe('pending');
    expect((await stateManager.getTask(ROLLOUT_ID))?.status).not.toBe('needs_human_review');
    expect(spy.llmCalls).toBe(0);

    expect(pi1?.humanReviewContext).toBeUndefined();
    stateManager.connection.getDb().exec('DROP TRIGGER fixture_human_review_failure');
    // 第二次 run: DB 恢复 → resume 同一 effect,LLM 总数仍 0
    const runner2 = makeRolloutRunner(driftAdapter(rolloutOutput('approve_rollout'), spy), {
      dispatch: async () => { throw new Error('T6b: dispatch must not be called'); },
      reopen: async () => { throw new Error('T6b: reopen must not be called'); },
    });
    const waiting = await stateManager.getTask(ROLLOUT_ID);
    vi.useFakeTimers({ toFake: ['Date'] });
    if (waiting?.leaseExpiresAt) vi.setSystemTime(Date.parse(waiting.leaseExpiresAt) + 1);
    const r2 = await runner2.run(ROLLOUT_ID).finally(() => vi.useRealTimers());
    expect(r2.status).toBe('succeeded');
    expect(spy.llmCalls).toBe(0);
    expect((await stateManager.getTask(ROLLOUT_ID))?.status).toBe('needs_human_review');
    const pi2 = await readMeta(ROLLOUT_ID);
    expect(pi2?.runnerDecision).toBe('needs_revision');
    expect(pi2?.completionIntent?.status).toBe('applied');
    // revision budget 保持不变
    expect(pi2?.rolloutRevisionPayload?.revisionIteration).toBe(2);
  });
});


describe('PR3: a failed post-commit observer does not reverse a verdict', () => {
  it.each(['evaluator', 'rollout_reviewer'] as const)('%s returns the committed result even when its success listener throws', async (role) => {
    await seedLineage();
    const calls = { llmCalls: 0 };
    const taskId = role === 'evaluator' ? EVAL_ID : ROLLOUT_ID;
    const dispatch = vi.fn(async () => ({ decision: 'already_activated', reason: 'idempotent_redispatch' }));
    let runner: EvaluatorRunner | RolloutReviewerRunner;
    if (role === 'evaluator') {
      await stateManager.piArtifactStore.upsertArtifact({
        artifactId: ARTIFICER_ART, artifactKind: 'principle', sourceTaskId: ARTIFICER_ID,
        lineageArtifactIds: [], validationStatus: 'validated', contentJson: JSON.stringify({ plan: 'p' }),
        createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
      });
      await craftEvaluatorCrashState('approved');
      runner = new EvaluatorRunner({
        stateManager, runtimeAdapter: driftAdapter(evaluatorOutput('needs_revision'), calls), eventEmitter: storeEmitter,
        artifactStore: stateManager.piArtifactStore, validator: new DefaultEvaluatorValidator(),
      }, { owner: 'drift', runtimeKind: 'test-double', pollIntervalMs: 5, timeoutMs: 5_000 });
    } else {
      await craftRolloutCrashState('approve_rollout');
      runner = makeRolloutRunner(driftAdapter(rolloutOutput('reject'), calls), {
        dispatch,
      });
    }
    const listener = vi.fn(() => { throw new Error('synthetic post-commit observer failure'); });
    const eventType = role === 'evaluator' ? 'evaluator_task_succeeded' : 'rollout_reviewer_task_succeeded';
    storeEmitter.on(eventType, listener);
    try {
      const result = await runner.run(taskId);
      expect(listener).toHaveBeenCalledTimes(1);
      expect((await stateManager.getTask(taskId))?.status).toBe('succeeded');
      expect((await readMeta(taskId))?.completionIntent?.status).toBe('applied');
      expect((await stateManager.getRunsByTask(taskId)).at(-1)?.executionStatus).toBe('succeeded');
      expect(calls.llmCalls).toBe(0);
      expect(dispatch).toHaveBeenCalledTimes(role === 'evaluator' ? 0 : 1);
      if (role === 'evaluator') expect((await stateManager.piArtifactStore.getArtifactById(SCRIBE_ART))?.validationStatus).toBe('validated');
      expect(result.status).toBe('succeeded');
    } finally {
      storeEmitter.off(eventType, listener);
    }
  });
});
