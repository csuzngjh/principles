/**
 * auto-consumer-governance-wiring 单元/集成测试 (codecov patch 响应)。
 *
 * 该模块是 P0-D/E/F 的 plugin I/O 接线(flag 探针 / repair seeder /
 * rollout dispatch / revision reopen),此前 0% patch coverage。
 * 全部走真实对象: 临时 workspace + 真实 SqliteConnection + 真实
 * ActivationDispatcher(低风险 prompt 渠道冒烟激活)。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import {
  RuntimeStateManager,
  InternalizationOrchestrator,
  SqliteConnection,
  SqlitePIArtifactStore,
  PrincipleTreeLedgerAdapter,
} from '@principles/core/runtime';
// PRI-624: the wiring moved to the shared host-runtime module (one
// implementation for OpenClaw auto-consumer + Companion workspace worker);
// these tests now exercise the shared seam directly.
import { primeOpenclawTestDatabases } from '../test-utils.js';
import {
  createEvaluatorRepairDeps,
  createRolloutGovernanceDeps,
  dispatchRolloutActivation,
} from '@principles/host-runtime';

const logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };

let workspaceDir: string;
let stateManager: RuntimeStateManager;

// PRI-1293 Phase 3: seeder/reopen 的血缘门禁要求来源任务可回溯根 dreamer —
// 夹具补种子根（顶层 candidateId 与链 id 同值）+ parentTaskId 线性挂链。
async function seedProvableSourceEvaluator(): Promise<void> {
  await stateManager.createTask({
    taskId: 'dreamer-wire-src', taskKind: 'dreamer', status: 'succeeded', attemptCount: 1, maxAttempts: 3,
    diagnosticJson: JSON.stringify({ pi_metadata: { dependencyTaskIds: [], channel: 'prompt', timeoutMs: 300000, inputArtifactRefs: [], outputArtifactRefs: [] }, candidateId: 'cand-eval-1' }),
  });
  await stateManager.createTask({
    taskId: 'eval-1', taskKind: 'evaluator', status: 'succeeded', attemptCount: 1, maxAttempts: 3,
    diagnosticJson: JSON.stringify({ pi_metadata: { dependencyTaskIds: [], channel: 'prompt', timeoutMs: 300000, inputArtifactRefs: [], outputArtifactRefs: [], correlationId: 'cand-eval-1', parentTaskId: 'dreamer-wire-src' } }),
  });
}

beforeEach(async () => {
  workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-wiring-'));
  primeOpenclawTestDatabases(workspaceDir);
  stateManager = new RuntimeStateManager({ workspaceDir });
  await stateManager.initialize();
});

afterEach(async () => {
  await stateManager.close();
  try { fs.rmSync(workspaceDir, { recursive: true, force: true }); } catch { /* temp */ }
});

function writeConfig(features: Record<string, unknown> = {}, agents: Record<string, unknown> = {}): void {
  const pdDir = path.join(workspaceDir, '.pd');
  fs.mkdirSync(pdDir, { recursive: true });
  const lines = [
    'version: 1',
    'features:',
    ...(Object.keys(features).length === 0
      ? []  // 合法空段: loader 允许缺省 features
      : Object.entries(features).map(([k, v]) => `  ${k}: ${v}`)),
    'runtimeProfiles:',
    '  pd.default:',
    '    type: pi-ai',
    '    provider: ""',
    '    model: "test-model"',
    '    apiKeyEnv: TEST_KEY',
    'internalAgents:',
    '  defaultRuntime: pd.default',
    // 空 agents 段必须写 flow 空对象 — 裸 `agents:` 段解析为 null,
    // 校验器报 "must be an object, got object" (typeof null === 'object')
    '  agents: {}',
    ...(Object.keys(agents).length === 0
      ? []
      : Object.entries(agents).map(([k, v]) => `    ${k}: ${JSON.stringify(v)}`)),
  ];
  fs.writeFileSync(path.join(pdDir, 'config.yaml'), lines.join('\n'), 'utf-8');
}

describe('createEvaluatorRepairDeps', () => {
  it('repair loop 无条件启用 (Wave 2G)', () => {
    writeConfig({ gfi: '{ category: quiet, enabled: false }' });
    const deps = createEvaluatorRepairDeps(workspaceDir, stateManager, logger);
    expect(deps.isRepairLoopEnabled()).toBe(true);
  });

  it('seedArtificerRepairTask 创建 pending repair 任务并携带 payload', async () => {
    writeConfig();
    await seedProvableSourceEvaluator();
    const deps = createEvaluatorRepairDeps(workspaceDir, stateManager, logger);
    const taskId = await deps.seedArtificerRepairTask({
      repairPayload: {
        requiredChanges: ['fix x'], concerns: [], previousScore: 0.4,
        repairIteration: 1, sourceArtificerArtifactId: 'pi-art-a', sourceEvaluatorTaskId: 'eval-1',
      },
      inheritedDependencyTaskIds: ['scribe-1'],
      inheritedChannel: 'prompt',
      inheritedTimeoutMs: 300_000,
      inheritedInputArtifactRefs: [],
    });
    expect(taskId.startsWith('artificer-repair-')).toBe(true);
    const task = await stateManager.getTask(taskId);
    expect(task?.taskKind).toBe('artificer');
    expect(task?.status).toBe('pending');
    const raw = task as unknown as { diagnosticJson?: string };
    const meta = JSON.parse(raw?.diagnosticJson ?? '{}').pi_metadata;
    expect(meta.repairPayload.repairIteration).toBe(1);
    expect(meta.dependencyTaskIds).toEqual(['scribe-1']);
  });

  // ── PRI-718 (revise ≠ resume): terminal repair rounds are not reusable ──────

  it('seedArtificerRepairTask: in-flight (pending) round → idempotent reuse', async () => {
    writeConfig();
    await seedProvableSourceEvaluator();
    const deps = createEvaluatorRepairDeps(workspaceDir, stateManager, logger);
    const params = {
      repairPayload: {
        requiredChanges: ['fix x'], concerns: [], previousScore: 0.4,
        repairIteration: 1, sourceArtificerArtifactId: 'pi-art-a', sourceEvaluatorTaskId: 'eval-1',
      },
      inheritedDependencyTaskIds: ['scribe-1'],
      inheritedChannel: 'prompt' as const,
      inheritedTimeoutMs: 300_000,
      inheritedInputArtifactRefs: [],
    };
    const id1 = await deps.seedArtificerRepairTask(params);
    const id2 = await deps.seedArtificerRepairTask(params);
    expect(id2).toBe(id1);
  });

  it('seedArtificerRepairTask: SUCCEEDED round → refuses reuse (no fake new corrective work)', async () => {
    writeConfig();
    await seedProvableSourceEvaluator();
    const deps = createEvaluatorRepairDeps(workspaceDir, stateManager, logger);
    const params = {
      repairPayload: {
        requiredChanges: ['fix x'], concerns: [], previousScore: 0.4,
        repairIteration: 2, sourceArtificerArtifactId: 'pi-art-a', sourceEvaluatorTaskId: 'eval-1',
      },
      inheritedDependencyTaskIds: ['scribe-1'],
      inheritedChannel: 'prompt' as const,
      inheritedTimeoutMs: 300_000,
      inheritedInputArtifactRefs: [],
    };
    const repairTaskId = await deps.seedArtificerRepairTask(params);
    // SPEC-002: terminal arrangement is impossible as a direct write — explicit fixture SQL.
    stateManager.connection.getDb().prepare("UPDATE tasks SET status = 'succeeded' WHERE task_id = ?").run(repairTaskId);
    await expect(deps.seedArtificerRepairTask(params)).rejects.toThrow(/terminal status succeeded/);
  });

  it('seedArtificerRepairTask: FAILED / NEEDS_HUMAN_REVIEW rounds → refuse reuse too', async () => {
    writeConfig();
    await seedProvableSourceEvaluator();
    const deps = createEvaluatorRepairDeps(workspaceDir, stateManager, logger);
    const makeParams = (iteration: number) => ({
      repairPayload: {
        requiredChanges: ['fix x'], concerns: [], previousScore: 0.4,
        repairIteration: iteration, sourceArtificerArtifactId: 'pi-art-a', sourceEvaluatorTaskId: 'eval-1',
      },
      inheritedDependencyTaskIds: ['scribe-1'],
      inheritedChannel: 'prompt' as const,
      inheritedTimeoutMs: 300_000,
      inheritedInputArtifactRefs: [],
    });
    const failedId = await deps.seedArtificerRepairTask(makeParams(1));
    // SPEC-002: terminal arrangement is impossible as a direct write — explicit fixture SQL.
    stateManager.connection.getDb().prepare("UPDATE tasks SET status = 'failed' WHERE task_id = ?").run(failedId);
    await expect(deps.seedArtificerRepairTask(makeParams(1))).rejects.toThrow(/terminal status failed/);

    const nhrId = await deps.seedArtificerRepairTask(makeParams(2));
    // SPEC-002: terminal arrangement is impossible as a direct write — explicit fixture SQL.
    stateManager.connection.getDb().prepare("UPDATE tasks SET status = 'needs_human_review' WHERE task_id = ?").run(nhrId);
    await expect(deps.seedArtificerRepairTask(makeParams(2))).rejects.toThrow(/terminal status needs_human_review/);
  });
});

describe('dispatchRolloutActivation (真实 dispatcher 冒烟)', () => {
  // I3 fail-closed: the rollout dispatch resolves the artifact identity against
  // the LEDGER before queuing. A UUID shape alone is not membership — the test
  // must seed the ledger entry too, exactly like production intake does.
  const WIRE_PRINCIPLE_ID = 'd1a50000-0000-4000-8000-000000000011';

  it('PRI-811 Phase B: validated principle artifact → prompt 推荐入 approval 队列（不直接激活）', async () => {
    writeConfig();
    // Seed the durable ledger identity the artifact declares (production intake
    // mints this before internalization; the dispatch gate refuses otherwise).
    new PrincipleTreeLedgerAdapter({ stateDir: path.join(workspaceDir, '.state') }).writeProbationEntry({
      id: WIRE_PRINCIPLE_ID,
      title: 'wiring smoke principle',
      status: 'probation',
      sourceRef: 'candidate://wire-candidate-1',
      artifactRef: 'pi-art-wire-1',
      taskRef: 'eval-wire',
      text: 'wiring smoke principle',
      triggerPattern: 'on-wire',
      action: 'wiring smoke principle',
      evaluability: 'weak_heuristic',
      createdAt: new Date().toISOString(),
    });
    // 准备 validated artifact (dispatch 目标)
    const conn = new SqliteConnection(workspaceDir);
    try {
      const store = new SqlitePIArtifactStore(conn);
      await store.upsertArtifact({
        artifactId: 'pi-art-wire-1', artifactKind: 'principle', sourceTaskId: 'eval-wire',
        lineageArtifactIds: [], validationStatus: 'validated',
        // I3 fail-closed: activation identity must be a ledger-shaped UUID.
        sourcePrincipleId: WIRE_PRINCIPLE_ID,
        contentJson: JSON.stringify({ principleId: 'wire-p1', text: 'wiring smoke principle' }),
        createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
      });
    } finally {
      try { conn.close(); } catch { /* best-effort */ }
    }

    const outcome = await dispatchRolloutActivation(workspaceDir, {
      artifactId: 'pi-art-wire-1', channel: 'prompt', confidence: 0.9, rolloutTaskId: 'rollout-wire',
    }, logger);

    // Phase B: rollout 推荐只入队,reason = approvalId
    expect(outcome.decision).toBe('queued_for_approval');
    expect(String(outcome.reason)).toBeTruthy();

    // 正向断言: approval 队列恰好一条 pending,activations 零行
    const probe = new SqliteConnection(workspaceDir);
    try {
      const db = probe.getDb();
      const approvals = db.prepare(
        "SELECT status, channel FROM approvals WHERE artifact_id = 'pi-art-wire-1'"
      ).all() as unknown;
      expect(Array.isArray(approvals) ? approvals.length : 0).toBe(1);
      const row = Array.isArray(approvals) ? approvals[0] as Record<string, unknown> : undefined;
      expect(row?.['status']).toBe('pending');
      expect(row?.['channel']).toBe('prompt');
      const activations = db.prepare('SELECT activation_id FROM activations').all() as unknown;
      expect(Array.isArray(activations) ? activations.length : 0).toBe(0);
    } finally {
      try { probe.close(); } catch { /* best-effort */ }
    }

    // 幂等重放 → 审批确定性 id 去重,仍是 queued_for_approval（不产生第二行）
    const replay = await dispatchRolloutActivation(workspaceDir, {
      artifactId: 'pi-art-wire-1', channel: 'prompt', confidence: 0.9, rolloutTaskId: 'rollout-wire',
    }, logger);
    expect(replay.decision).toBe('queued_for_approval');
  });

  it('artifact 不存在 → invalid_artifact 带 reason,不抛', async () => {
    writeConfig({ gfi: '{ category: quiet, enabled: false }' });
    const outcome = await dispatchRolloutActivation(workspaceDir, {
      artifactId: 'pi-art-missing', channel: 'prompt', rolloutTaskId: 'r',
    }, logger);
    expect(outcome.decision).toBe('invalid_artifact');
    expect(String(outcome.reason)).toBeTruthy();
  });
});

describe('createRolloutGovernanceDeps', () => {
  it('reopenRevisionTarget 经 orchestrator reopen succeeded 任务', async () => {
    writeConfig();
    await seedProvableSourceEvaluator();
    await stateManager.createTask({
      taskId: 'scribe-wire', taskKind: 'scribe', status: 'pending', attemptCount: 0, maxAttempts: 3,
      diagnosticJson: JSON.stringify({ pi_metadata: { dependencyTaskIds: [], channel: 'prompt', timeoutMs: 300000, inputArtifactRefs: [], outputArtifactRefs: [], correlationId: 'cand-eval-1', parentTaskId: 'dreamer-wire-src' } }),
    });
    // SPEC §5.3: the terminal write requires the fence + runId minted by the
    // acquisition, so the seed keeps the real acquisition.
    const acquired = await stateManager.acquireLeaseDetailed({ taskId: 'scribe-wire', owner: 't', runtimeKind: 'test-double' });
    await stateManager.markTaskSucceeded(
      'scribe-wire',
      undefined,
      { taskId: 'scribe-wire', owner: 't', leaseGeneration: acquired.leaseGeneration },
      acquired.runId,
    );

    const orchestrator = new InternalizationOrchestrator(
      { stateManager }, { owner: 'wire-test', runtimeKind: 'test-double', dryRun: true },
    );
    const deps = createRolloutGovernanceDeps(workspaceDir, orchestrator, logger);
    const result = await deps.reopenRevisionTarget({
      targetTaskId: 'scribe-wire', targetKind: 'scribe',
      revisionFeedback: '措辞修订', revisionIteration: 1,
      sourceRolloutTaskId: 'rollout-wire', sourceArtifactId: 'pi-art-wire-1',
    });
    expect(result.ok).toBe(true);
    expect((await stateManager.getTask('scribe-wire'))?.status).toBe('pending');
  });
});
