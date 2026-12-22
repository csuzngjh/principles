import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import * as path from 'path';

const VALID_DREAMER_CANDIDATES = [{ candidateIndex: 0, badDecision: 'Ignored validation', betterDecision: 'Validate inputs', rationale: 'Prevents errors', confidence: 0.9, riskLevel: 'low' as const, strategicPerspective: 'defensive-programming' }];

const mockWakeOnce = vi.fn();
const mockRun = vi.fn();
const mockCommitNextTaskProposal = vi.fn().mockResolvedValue({ decision: 'no_successor', sourceTaskId: '', reason: '' });
const mockClose = vi.fn().mockResolvedValue(undefined);
const mockInitialize = vi.fn().mockResolvedValue(undefined);
const mockGetTask = vi.fn().mockResolvedValue(null);
const mockPiArtifactStore = {
  createArtifact: vi.fn().mockResolvedValue({}),
  upsertArtifact: vi.fn().mockResolvedValue({}),
  getArtifactById: vi.fn().mockResolvedValue(null),
  listBySourceTaskId: vi.fn().mockResolvedValue([]),
  listLineage: vi.fn().mockResolvedValue([]),
};

vi.mock('../../src/resolve-workspace.js', () => ({
  resolveWorkspaceDir: vi.fn().mockReturnValue('/fake/workspace'),
}));

const { mockResolveRuntimeFromPdConfig } = vi.hoisted(() => {
  const mockResolveRuntimeFromPdConfig = vi.fn().mockReturnValue({
    result: {
      runtimeKind: 'pi-ai',
      provider: 'test-provider',
      model: 'test-model',
      apiKeyEnv: 'TEST_API_KEY',
      timeoutMs: 300_000,
      agentId: 'main',
    },
    legacyWarnings: [],
    configSource: '.pd/config.yaml',
    configLoadResult: { ok: true, effective: {}, defaults: {}, legacyFilesDetected: [] },
  });
  return { mockResolveRuntimeFromPdConfig };
});

vi.mock('../../src/services/resolve-runtime-from-pd-config.js', () => ({
  resolveRuntimeFromPdConfig: mockResolveRuntimeFromPdConfig,
}));

// PRI-460: Mock pd-config-loader so the shared resolver's L2 dreamer sub-branch
// doesn't call the real loadPdConfig (which needs fs access).
vi.mock('../../src/services/pd-config-loader.js', () => ({
  loadPdConfig: vi.fn().mockReturnValue({
    ok: true,
    effective: {},
    source: 'defaults',
    configPath: '/fake/workspace/.pd/config.yaml',
    warnings: [],
    legacyFilesDetected: [],
    legacyFileNextActions: [],
  }),
  computeFlagsFromLoadResult: vi.fn().mockReturnValue({
    flags: {},
    enabledChannels: [],
    warnings: [],
  }),
}));

vi.mock('@principles/core/runtime', async (importOriginal) => {
  // PRI-1293 Phase 2B: host-runtime 的真实共享执行器 (mock 透传) 会从 core
  // barrel 取余量导出 (如 RECOVERY_CONTROL_SURFACES) — mock 必须在覆盖项之
  // 外 spread 真实 barrel, 否则经 host-runtime dist 的传递导入会缺符号。
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
  RuntimeStateManager: vi.fn().mockImplementation(function () {
    return {
      initialize: mockInitialize,
      close: mockClose,
      getTask: mockGetTask,
      connection: {},
      taskStore: {},
      runStore: {},
      piArtifactStore: mockPiArtifactStore,
    };
  }),
  InternalizationOrchestrator: vi.fn().mockImplementation(function () {
    return { wakeOnce: mockWakeOnce, commitNextTaskProposal: mockCommitNextTaskProposal };
  }),
  DreamerRunner: vi.fn().mockImplementation(function () {
    return { run: mockRun };
  }),
  PhilosopherRunner: vi.fn().mockImplementation(function () {
    return { run: mockRun };
  }),
  ScribeRunner: vi.fn().mockImplementation(function () {
    return { run: mockRun };
  }),
  ArtificerRunner: vi.fn().mockImplementation(function () {
    return { run: mockRun };
  }),
  buildArtificerHostSemanticContext: (registry) => ({ hostKinds: [], tools: registry.hostMappings() }),
  // CodeRabbit review (PRI-1221): the auto-discovery probe reads the candidate
  // task to check its Artificer channel. Faithful mock of the production
  // hydrator's fail-closed shape: PI metadata travels inside diagnosticJson,
  // channel is a required envelope field (no silent 'prompt' default).
  hydratePITaskRecord: vi.fn().mockImplementation((task: Record<string, unknown>) => {
    if (typeof task.diagnosticJson !== 'string' || task.diagnosticJson.length === 0) return null;
    try {
      const meta = JSON.parse(task.diagnosticJson);
      if (typeof meta !== 'object' || meta === null || Array.isArray(meta)) return null;
      return {
        taskId: task.taskId,
        taskKind: task.taskKind,
        status: task.status,
        channel: meta.channel,
        dependencyTaskIds: meta.dependencyTaskIds ?? [],
      };
    } catch {
      return null;
    }
  }),
  // PRI-1284: faithful copy of the production candidate-chain membership
  // predicate (correlationId OR embedded taskId match) — the --only-candidates
  // allowlist the handler builds on top of it.
  piTaskBelongsToCandidates: vi.fn().mockImplementation(
    (piTask: { taskId: string; correlationId?: string }, candidateIds: readonly string[]) =>
      candidateIds.some((id) => id !== '' && (piTask.correlationId === id || piTask.taskId.includes(id))),
  ),
  EvaluatorRunner: vi.fn().mockImplementation(function () {
    return { run: mockRun };
  }),
  RolloutReviewerRunner: vi.fn().mockImplementation(function () {
    return { run: mockRun };
  }),
  PolicyRefinerRunner: vi.fn().mockImplementation(function () {
    return { run: mockRun };
  }),
  StoreEventEmitter: vi.fn().mockImplementation(function () {
    return { emitTelemetry: vi.fn() };
  }),
  PassThroughDreamerValidator: vi.fn().mockImplementation(function () {
    return { validate: vi.fn().mockResolvedValue({ valid: true, errors: [] }) };
  }),
  DefaultDreamerValidator: vi.fn().mockImplementation(function () {
    return { validate: vi.fn().mockResolvedValue({ valid: true, errors: [] }) };
  }),
  DefaultPhilosopherValidator: vi.fn().mockImplementation(function () {
    return { validate: vi.fn().mockResolvedValue({ valid: true, errors: [] }) };
  }),
  DefaultScribeValidator: vi.fn().mockImplementation(function () {
    return { validate: vi.fn().mockResolvedValue({ valid: true, errors: [] }) };
  }),
  DefaultArtificerValidator: vi.fn().mockImplementation(function () {
    return { validate: vi.fn().mockResolvedValue({ valid: true, errors: [] }) };
  }),
  DefaultEvaluatorValidator: vi.fn().mockImplementation(function () {
    return { validate: vi.fn().mockResolvedValue({ valid: true, errors: [] }) };
  }),
  DefaultRolloutReviewerValidator: vi.fn().mockImplementation(function () {
    return { validate: vi.fn().mockResolvedValue({ valid: true, errors: [] }) };
  }),
  TestDoubleRuntimeAdapter: vi.fn().mockImplementation(function () {
    return {
      kind: vi.fn().mockReturnValue('test-double'),
      getCapabilities: vi.fn(),
      healthCheck: vi.fn(),
      startRun: vi.fn().mockResolvedValue({ runId: 'run-test-001', runtimeKind: 'test-double', startedAt: new Date().toISOString() }),
      pollRun: vi.fn().mockResolvedValue({ runId: 'run-test-001', status: 'succeeded' }),
      cancelRun: vi.fn().mockResolvedValue(undefined),
      fetchOutput: vi.fn().mockResolvedValue({ runId: 'run-test-001', payload: {} }),
      fetchArtifacts: vi.fn().mockResolvedValue([]),
    };
  }),
  PiAiRuntimeAdapter: vi.fn().mockImplementation(function () {
    return {
      kind: vi.fn().mockReturnValue('pi-ai'),
      getCapabilities: vi.fn(),
      healthCheck: vi.fn(),
      startRun: vi.fn().mockResolvedValue({ runId: 'run-pi-001', runtimeKind: 'pi-ai', startedAt: new Date().toISOString() }),
      pollRun: vi.fn().mockResolvedValue({ runId: 'run-pi-001', status: 'succeeded' }),
      cancelRun: vi.fn().mockResolvedValue(undefined),
      fetchOutput: vi.fn().mockResolvedValue({ runId: 'run-pi-001', payload: {} }),
      fetchArtifacts: vi.fn().mockResolvedValue([]),
    };
  }),
  L2AgentLoopAdapter: vi.fn().mockImplementation(function () {
    return {
      kind: vi.fn().mockReturnValue('pi-ai-l2'),
      getCapabilities: vi.fn(),
      healthCheck: vi.fn(),
      startRun: vi.fn().mockResolvedValue({ runId: 'run-l2-001', runtimeKind: 'pi-ai-l2', startedAt: new Date().toISOString() }),
      pollRun: vi.fn().mockResolvedValue({ runId: 'run-l2-001', status: 'succeeded' }),
      cancelRun: vi.fn().mockResolvedValue(undefined),
      fetchOutput: vi.fn().mockResolvedValue({ runId: 'run-l2-001', payload: {} }),
      fetchArtifacts: vi.fn().mockResolvedValue([]),
    };
  }),
  // ADR-0029 retired the openclaw-cli backend: the barrel no longer exports
  // OpenClawCliRuntimeAdapter, so the factory mock dies with it.
  isRuntimeConfigError: vi.fn().mockImplementation((result: unknown) => result != null && typeof result === 'object' && Object.hasOwn(result, 'reason') && !Object.hasOwn(result, 'runtimeKind')),
  validateRuntimeConfig: vi.fn(),
  resolveRuntimeConfigFromPdConfig: vi.fn().mockReturnValue({ runtimeKind: 'pi-ai', provider: 'test-provider', model: 'test-model', apiKeyEnv: 'TEST_API_KEY', timeoutMs: 300_000, agentId: 'main' }),
  // PRI-719: run-once resolves the SELECTED runner's agent binding through
  // the per-agent variant — this is the seam the PRI-670 timeout tests mock.
  resolveRuntimeConfigForAgent: vi.fn().mockReturnValue({ runtimeKind: 'pi-ai', provider: 'test-provider', model: 'test-model', apiKeyEnv: 'TEST_API_KEY', timeoutMs: 300_000, agentId: 'main' }),
  // PRI-719: the real taskKind→agent mapping (stable constant, mirrored here
  // because the whole core module is mocked in this file).
  AGENT_NAME_FOR_TASK_KIND: {
    dreamer: 'dreamer',
    philosopher: 'philosopher',
    scribe: 'scribe',
    artificer: 'artificer',
    evaluator: 'evaluator',
    rollout_reviewer: 'rolloutReviewer',
    policy_refiner: 'artificer',
  },
  resolveOutputLanguage: vi.fn().mockReturnValue({ outputLanguage: 'zh-CN' }),
  };
});

vi.mock('../../src/config-reader.js', () => ({
  readOutputLanguageFromWorkspace: vi.fn().mockReturnValue({ outputLanguage: 'zh-CN' }),
}));

// PRI-661: run-once now builds the evaluator replay context through the ONE
// host-runtime builder. Mock just that seam here — the unit tests below prove
// dispatch wiring; the real resolver + declaration fixture path is proven by
// runtime-internalization-run-once-evaluator-parity.test.ts.
// PRI-708: same pattern for the canonical rollout governance factory — unit
// tests assert the run-once handler passes its reopen callback through to the
// runner deps; the real factory + real SQLite path is proven by
// runtime-internalization-run-once-rollout-parity.test.ts.
// PRI-713: dispatchActivation rides the same factory; the durable-provenance
// resolver seam is mocked the same way (real path in the parity test).
const { mockCreateEvaluatorRuntimeContext, mockCreateRolloutGovernanceDeps, mockResolveWorkspaceHostToolSemantics } = vi.hoisted(() => {
  const mockCreateEvaluatorRuntimeContext = vi.fn().mockReturnValue({
    ok: true,
    gateDeps: { evaluateInSandbox: vi.fn() },
    // PRI-741: the context resolution also carries the single registry
    // snapshot the parity projection derives from.
    registry: { resolve: vi.fn(), hostMappings: vi.fn().mockReturnValue([{ rawToolName: 'write', canonicalKind: 'write' }]) },
    hostKinds: ['openclaw'],
  });
  const mockCreateRolloutGovernanceDeps = vi.fn().mockReturnValue({
    dispatchActivation: vi.fn(),
    reopenRevisionTarget: vi.fn(),
  });
  const mockResolveWorkspaceHostToolSemantics = vi.fn().mockReturnValue({
    ok: true,
    // PRI-741: the projection reads the host layer via hostMappings() — the
    // mock registry carries it like a real buildToolSemanticRegistry product.
    registry: { resolve: vi.fn(), hostMappings: vi.fn().mockReturnValue([{ rawToolName: 'write', canonicalKind: 'write' }]) },
    hostKinds: ['openclaw'],
  });
  return { mockCreateEvaluatorRuntimeContext, mockCreateRolloutGovernanceDeps, mockResolveWorkspaceHostToolSemantics };
});
vi.mock('@principles/host-runtime', async (importOriginal) => {
  // PRI-1293 Phase 2B: runner 构造收编进 host-runtime 的共享执行器 — mock
  // 必须保留真实 executeSelectedInternalizationTask (core 层 Runner mock 经
  // 它触达), 只覆盖本文件关注的宿主接线。
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    createEvaluatorRuntimeContext: mockCreateEvaluatorRuntimeContext,
    createRolloutGovernanceDeps: mockCreateRolloutGovernanceDeps,
    resolveWorkspaceHostToolSemantics: mockResolveWorkspaceHostToolSemantics,
  };
});

import { handleRuntimeInternalizationRunOnce } from '../../src/commands/runtime-internalization-run-once.js';

const WS = '/fake/workspace';

describe('handleRuntimeInternalizationRunOnce', () => {
  let consoleLogSpy: ReturnType<typeof vi.spyOn>;
  let consoleErrorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    process.exitCode = 0;
    consoleLogSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    process.exitCode = 0;
    consoleLogSpy.mockRestore();
    consoleErrorSpy.mockRestore();
  });

  it('test-double without --allow-test-double: refuses to execute and exits 1', async () => {
    await handleRuntimeInternalizationRunOnce({ workspace: WS, runtime: 'test-double', allowTestDouble: false });

    expect(process.exitCode).toBe(1);
    expect(consoleErrorSpy.mock.calls.some((c: string[]) => c[0].includes('test-double runtime mutates real queue state'))).toBe(true);
    expect(mockWakeOnce).not.toHaveBeenCalled();
  });

  it('default runtime (config) does not require --allow-test-double', async () => {
    mockWakeOnce.mockResolvedValue({
      decision: 'would_lease',
      taskId: 'task-dreamer-001',
      taskKind: 'dreamer',
    });

    mockRun.mockResolvedValue({
      status: 'succeeded',
      taskId: 'task-dreamer-001',
      runId: 'run-001',
      artifactId: 'pi-art-task-dreamer-001-run-001',
      resultRef: 'dreamer://run-001',
      contextHash: 'ctx-abc',
      output: { valid: true, taskId: 'task-dreamer-001', candidates: VALID_DREAMER_CANDIDATES, contextRefs: [], generatedAt: new Date().toISOString() },
      attemptCount: 1,
    });

    await handleRuntimeInternalizationRunOnce({ workspace: WS, json: true });

    expect(mockWakeOnce).toHaveBeenCalled();
  });

  it('test-double with --allow-test-double: proceeds normally', async () => {
    mockWakeOnce.mockResolvedValue({
      decision: 'would_lease',
      taskId: 'task-dreamer-001',
      taskKind: 'dreamer',
    });

    mockRun.mockResolvedValue({
      status: 'succeeded',
      taskId: 'task-dreamer-001',
      runId: 'run-001',
      artifactId: 'pi-art-task-dreamer-001-run-001',
      resultRef: 'dreamer://run-001',
      contextHash: 'ctx-abc',
      output: { valid: true, taskId: 'task-dreamer-001', candidates: VALID_DREAMER_CANDIDATES, contextRefs: [], generatedAt: new Date().toISOString() },
      attemptCount: 1,
    });

    await handleRuntimeInternalizationRunOnce({ workspace: WS, runtime: 'test-double', allowTestDouble: true, json: true });

    expect(mockWakeOnce).toHaveBeenCalled();
  });

  it('unsupported runner kind: exits 1 with error', async () => {
    await handleRuntimeInternalizationRunOnce({ workspace: WS, runner: 'invalid-runner', runtime: 'test-double', allowTestDouble: true });

    expect(process.exitCode).toBe(1);
    expect(consoleErrorSpy.mock.calls.some((c: string[]) => c[0].includes('unsupported runner kind'))).toBe(true);
  });

  it('no_ready_tasks: reports no leasable task and exits 1', async () => {
    mockWakeOnce.mockResolvedValue({
      decision: 'no_ready_tasks',
      inspectedCount: 3,
      reason: 'all_blocked',
    });

    await handleRuntimeInternalizationRunOnce({ workspace: WS, runtime: 'test-double', allowTestDouble: true, json: true });

    const output = JSON.parse(consoleLogSpy.mock.calls[0][0]);
    expect(output.decision).toBe('no_ready_tasks');
    expect(process.exitCode).toBe(1);
  });

  it('would_lease dreamer task: uses dryRun wakeOnce then DreamerRunner.run leases and executes', async () => {
    mockWakeOnce.mockResolvedValue({
      decision: 'would_lease',
      taskId: 'task-dreamer-001',
      taskKind: 'dreamer',
    });

    mockRun.mockResolvedValue({
      status: 'succeeded',
      taskId: 'task-dreamer-001',
      runId: 'run-001',
      artifactId: 'pi-art-task-dreamer-001-run-001',
      resultRef: 'dreamer://run-001',
      contextHash: 'ctx-abc',
      output: { valid: true, taskId: 'task-dreamer-001', candidates: VALID_DREAMER_CANDIDATES, contextRefs: [], generatedAt: new Date().toISOString() },
      attemptCount: 1,
    });

    await handleRuntimeInternalizationRunOnce({ workspace: WS, runtime: 'test-double', allowTestDouble: true, json: true });

    expect(mockRun).toHaveBeenCalledWith('task-dreamer-001');

    const output = JSON.parse(consoleLogSpy.mock.calls[0][0]);
    expect(output.decision).toBe('would_lease');
    expect(output.taskId).toBe('task-dreamer-001');
    expect(output.runId).toBe('run-001');
    expect(output.artifactId).toBe('pi-art-task-dreamer-001-run-001');
    expect(output.resultRef).toBe('dreamer://run-001');
    expect(output.runnerResult.status).toBe('succeeded');
  });

  it('would_lease dreamer task with runner failure: reports failed result', async () => {
    mockWakeOnce.mockResolvedValue({
      decision: 'would_lease',
      taskId: 'task-dreamer-002',
      taskKind: 'dreamer',
    });

    mockRun.mockResolvedValue({
      status: 'failed',
      taskId: 'task-dreamer-002',
      errorCategory: 'execution_failed',
      failureReason: 'Runtime unavailable',
      attemptCount: 1,
    });

    await handleRuntimeInternalizationRunOnce({ workspace: WS, runtime: 'test-double', allowTestDouble: true, json: true });

    const output = JSON.parse(consoleLogSpy.mock.calls[0][0]);
    expect(output.runnerResult.status).toBe('failed');
    expect(output.runnerResult.errorCategory).toBe('execution_failed');
  });

  it('text output for succeeded dreamer run includes runId/artifactId/resultRef', async () => {
    mockWakeOnce.mockResolvedValue({
      decision: 'would_lease',
      taskId: 'task-dreamer-003',
      taskKind: 'dreamer',
    });

    mockRun.mockResolvedValue({
      status: 'succeeded',
      taskId: 'task-dreamer-003',
      runId: 'run-003',
      artifactId: 'pi-art-task-dreamer-003-run-003',
      resultRef: 'dreamer://run-003',
      contextHash: 'ctx-def',
      output: { valid: true, taskId: 'task-dreamer-003', candidates: VALID_DREAMER_CANDIDATES, contextRefs: [], generatedAt: new Date().toISOString() },
      attemptCount: 1,
    });

    await handleRuntimeInternalizationRunOnce({ workspace: WS, runtime: 'test-double', allowTestDouble: true, json: false });

    const text = consoleLogSpy.mock.calls.map((c: string[]) => c[0]).join('\n');
    expect(text).toContain('task-dreamer-003');
    expect(text).toContain('succeeded');
    expect(text).toContain('runId: run-003');
    expect(text).toContain('artifactId: pi-art-task-dreamer-003-run-003');
    expect(text).toContain('resultRef: dreamer://run-003');
  });

  it('lease_conflict: reports conflict and exits 1', async () => {
    mockWakeOnce.mockResolvedValue({
      decision: 'lease_conflict',
      taskId: 'task-dreamer-004',
      conflictReason: 'Already leased by another runner',
    });

    await handleRuntimeInternalizationRunOnce({ workspace: WS, runtime: 'test-double', allowTestDouble: true, json: true });

    const output = JSON.parse(consoleLogSpy.mock.calls[0][0]);
    expect(output.decision).toBe('lease_conflict');
    expect(process.exitCode).toBe(1);
  });

  it('orchestrator error: exits 1 with error message', async () => {
    mockWakeOnce.mockRejectedValue(new Error('store unavailable'));

    await handleRuntimeInternalizationRunOnce({ workspace: WS, runtime: 'test-double', allowTestDouble: true, json: true });

    expect(process.exitCode).toBe(1);
  });

  it('uses stateManager.piArtifactStore (durable SQLite) not MemoryPIArtifactStore', async () => {
    mockWakeOnce.mockResolvedValue({
      decision: 'would_lease',
      taskId: 'task-dreamer-005',
      taskKind: 'dreamer',
    });

    mockRun.mockResolvedValue({
      status: 'succeeded',
      taskId: 'task-dreamer-005',
      runId: 'run-005',
      artifactId: 'pi-art-task-dreamer-005-run-005',
      resultRef: 'dreamer://run-005',
      attemptCount: 1,
    });

    await handleRuntimeInternalizationRunOnce({ workspace: WS, runtime: 'test-double', allowTestDouble: true, json: true });

    const DreamerRunnerMock = vi.mocked(
      await import('@principles/core/runtime').then(m => m.DreamerRunner),
    );
    const lastCall = DreamerRunnerMock.mock.calls[DreamerRunnerMock.mock.calls.length - 1];
    if (lastCall) {
      const deps = lastCall[0] as { artifactStore?: unknown };
      expect(deps.artifactStore).toBe(mockPiArtifactStore);
    }
  });

  it('--runtime pi-ai resolves L2AgentLoopAdapter for dreamer and PiAiRuntimeAdapter for non-dreamer', async () => {
    mockWakeOnce.mockResolvedValue({
      decision: 'would_lease',
      taskId: 'task-dreamer-006',
      taskKind: 'dreamer',
    });

    mockRun.mockResolvedValue({
      status: 'succeeded',
      taskId: 'task-dreamer-006',
      runId: 'run-006',
      artifactId: 'pi-art-task-dreamer-006-run-006',
      resultRef: 'dreamer://run-006',
      attemptCount: 1,
    });

    await handleRuntimeInternalizationRunOnce({ workspace: WS, runtime: 'pi-ai', json: true });

    const L2Mock = vi.mocked(
      await import('@principles/core/runtime').then(m => m.L2AgentLoopAdapter),
    );
    expect(L2Mock).toHaveBeenCalled();

    mockWakeOnce.mockResolvedValue({
      decision: 'would_lease',
      taskId: 'task-philosopher-006',
      taskKind: 'philosopher',
    });
    mockRun.mockResolvedValue({
      status: 'succeeded',
      taskId: 'task-philosopher-006',
      runId: 'run-p-006',
      artifactId: 'pi-art-task-philosopher-006-run-p-006',
      resultRef: 'philosopher://run-p-006',
      attemptCount: 1,
    });

    await handleRuntimeInternalizationRunOnce({ workspace: WS, runner: 'philosopher', runtime: 'pi-ai', json: true });

    const PiAiMock = vi.mocked(
      await import('@principles/core/runtime').then(m => m.PiAiRuntimeAdapter),
    );
    expect(PiAiMock).toHaveBeenCalled();
  });

  it('--runtime openclaw-cli is refused as retired (ADR-0029) with a config_error decision', async () => {
    mockResolveRuntimeFromPdConfig.mockReturnValueOnce({
      result: {
        runtimeKind: 'openclaw-cli',
        openclawMode: 'local',
        timeoutMs: 300_000,
        agentId: 'main',
      },
      legacyWarnings: [],
      configSource: '.pd/config.yaml',
      configLoadResult: { ok: true, effective: {}, defaults: {}, legacyFilesDetected: [] },
    });

    mockWakeOnce.mockResolvedValue({
      decision: 'would_lease',
      taskId: 'task-dreamer-007',
      taskKind: 'dreamer',
    });

    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as () => never);

    await handleRuntimeInternalizationRunOnce({ workspace: WS, runtime: 'openclaw-cli', json: true });

    const jsonCall = logSpy.mock.calls.find((call) => {
      try { JSON.parse(call[0] as string); return true; } catch { return false; }
    });
    expect(jsonCall).toBeDefined();
    const output = JSON.parse(jsonCall![0] as string);
    expect(output.decision).toBe('config_error');
    expect(output.reason).toContain('retired (ADR-0029)');
    expect(output.nextAction).toContain('--runtime pi-ai');

    logSpy.mockRestore();
    exitSpy.mockRestore();
  });

  it('--runtime config resolves adapter from .pd/config.yaml with workspace path (PRI-393)', async () => {
    mockWakeOnce.mockResolvedValue({
      decision: 'would_lease',
      taskId: 'task-dreamer-009',
      taskKind: 'dreamer',
    });

    mockRun.mockResolvedValue({
      status: 'succeeded',
      taskId: 'task-dreamer-009',
      runId: 'run-009',
      artifactId: 'pi-art-task-dreamer-009-run-009',
      resultRef: 'dreamer://run-009',
      attemptCount: 1,
    });

    const customWs = '/tmp/test-workspace';
    await handleRuntimeInternalizationRunOnce({ workspace: customWs, runtime: 'config', json: true });

    // PRI-393 + PRI-719 (+review): resolveRuntimeFromPdConfig is called with
    // the workspace dir AND the selected runner's agent binding under the
    // PEER ignoreAgentEnabled semantics (same as the auto-consumer).
    expect(mockResolveRuntimeFromPdConfig).toHaveBeenCalledWith(
      expect.stringContaining('test-workspace'),
      { agentName: 'dreamer', ignoreAgentEnabled: true },
    );
  });

  it('--runner philosopher dispatches PhilosopherRunner', async () => {
    mockWakeOnce.mockResolvedValue({
      decision: 'would_lease',
      taskId: 'task-phil-001',
      taskKind: 'philosopher',
    });

    mockRun.mockResolvedValue({
      status: 'succeeded',
      taskId: 'task-phil-001',
      runId: 'run-phil-001',
      artifactId: 'pi-art-task-phil-001-run-phil-001',
      resultRef: 'philosopher://run-phil-001',
      contextHash: 'ctx-phil-abc',
      output: {
        taskId: 'task-phil-001',
        sourceDreamerArtifactId: 'pi-art-dreamer-001',
        thesis: 'Test thesis',
        principleCandidate: { title: 'T', rationale: 'R', scope: 'S', confidence: 0.9 },
        risks: [],
        generatedAt: new Date().toISOString(),
      },
      attemptCount: 1,
    });

    await handleRuntimeInternalizationRunOnce({ workspace: WS, runner: 'philosopher', runtime: 'test-double', allowTestDouble: true, json: true });

    const PhilosopherRunnerMock = vi.mocked(
      await import('@principles/core/runtime').then(m => m.PhilosopherRunner),
    );
    expect(PhilosopherRunnerMock).toHaveBeenCalled();
    expect(mockRun).toHaveBeenCalledWith('task-phil-001');

    const output = JSON.parse(consoleLogSpy.mock.calls[0][0]);
    expect(output.runnerKind).toBe('philosopher');
    expect(output.taskId).toBe('task-phil-001');
    expect(output.runId).toBe('run-phil-001');
    expect(output.artifactId).toBe('pi-art-task-phil-001-run-phil-001');
    expect(output.resultRef).toBe('philosopher://run-phil-001');
    expect(output.runnerResult.status).toBe('succeeded');
  });

  it('--runner philosopher with text output includes key IDs', async () => {
    mockWakeOnce.mockResolvedValue({
      decision: 'would_lease',
      taskId: 'task-phil-002',
      taskKind: 'philosopher',
    });

    mockRun.mockResolvedValue({
      status: 'succeeded',
      taskId: 'task-phil-002',
      runId: 'run-phil-002',
      artifactId: 'pi-art-task-phil-002-run-phil-002',
      resultRef: 'philosopher://run-phil-002',
      contextHash: 'ctx-phil-def',
      output: {
        taskId: 'task-phil-002',
        sourceDreamerArtifactId: 'pi-art-dreamer-002',
        thesis: 'Test thesis',
        principleCandidate: { title: 'T', rationale: 'R', scope: 'S', confidence: 0.9 },
        risks: [],
        generatedAt: new Date().toISOString(),
      },
      attemptCount: 1,
    });

    await handleRuntimeInternalizationRunOnce({ workspace: WS, runner: 'philosopher', runtime: 'test-double', allowTestDouble: true, json: false });

    const text = consoleLogSpy.mock.calls.map((c: string[]) => c[0]).join('\n');
    expect(text).toContain('task-phil-002');
    expect(text).toContain('succeeded');
    expect(text).toContain('runId: run-phil-002');
    expect(text).toContain('artifactId: pi-art-task-phil-002-run-phil-002');
    expect(text).toContain('resultRef: philosopher://run-phil-002');
  });

  it('auto-enqueue: successful dreamer returns successor info by default', async () => {
    mockWakeOnce.mockResolvedValue({
      decision: 'would_lease',
      taskId: 'task-dreamer-enq-001',
      taskKind: 'dreamer',
    });

    mockRun.mockResolvedValue({
      status: 'succeeded',
      taskId: 'task-dreamer-enq-001',
      runId: 'run-enq-001',
      artifactId: 'pi-art-enq-001',
      resultRef: 'dreamer://run-enq-001',
      contextHash: 'ctx-enq',
      output: { valid: true, taskId: 'task-dreamer-enq-001', candidates: VALID_DREAMER_CANDIDATES, contextRefs: [], generatedAt: new Date().toISOString() },
      attemptCount: 1,
    });

    mockCommitNextTaskProposal.mockResolvedValue({
      decision: 'successor_created',
      sourceTaskId: 'task-dreamer-enq-001',
      successorTaskId: 'task-phil-enq-001',
      successorKind: 'philosopher',
    });

    await handleRuntimeInternalizationRunOnce({ workspace: WS, runner: 'dreamer', runtime: 'test-double', allowTestDouble: true, enqueueNext: true, json: true });

    const output = JSON.parse(consoleLogSpy.mock.calls[0][0]);
    expect(output.enqueueDecision).toBe('successor_created');
    expect(output.successorTaskIds![0]).toBe('task-phil-enq-001');
    expect(output.successorKind).toBe('philosopher');
  });

  it('auto-enqueue: repeated run returns existing successorTaskId', async () => {
    mockWakeOnce.mockResolvedValue({
      decision: 'would_lease',
      taskId: 'task-dreamer-enq-002',
      taskKind: 'dreamer',
    });

    mockRun.mockResolvedValue({
      status: 'succeeded',
      taskId: 'task-dreamer-enq-002',
      runId: 'run-enq-002',
      artifactId: 'pi-art-enq-002',
      resultRef: 'dreamer://run-enq-002',
      contextHash: 'ctx-enq2',
      output: { valid: true, taskId: 'task-dreamer-enq-002', candidates: VALID_DREAMER_CANDIDATES, contextRefs: [], generatedAt: new Date().toISOString() },
      attemptCount: 1,
    });

    mockCommitNextTaskProposal.mockResolvedValue({
      decision: 'successor_exists',
      sourceTaskId: 'task-dreamer-enq-002',
      successorTaskId: 'task-phil-enq-002',
      successorKind: 'philosopher',
    });

    await handleRuntimeInternalizationRunOnce({ workspace: WS, runner: 'dreamer', runtime: 'test-double', allowTestDouble: true, enqueueNext: true, json: true });

    const output = JSON.parse(consoleLogSpy.mock.calls[0][0]);
    expect(output.enqueueDecision).toBe('successor_exists');
    expect(output.successorTaskIds![0]).toBe('task-phil-enq-002');
    expect(output.successorKind).toBe('philosopher');
  });

  it('auto-enqueue: no_successor does not set successor info', async () => {
    mockWakeOnce.mockResolvedValue({
      decision: 'would_lease',
      taskId: 'task-dreamer-enq-003',
      taskKind: 'dreamer',
    });

    mockRun.mockResolvedValue({
      status: 'succeeded',
      taskId: 'task-dreamer-enq-003',
      runId: 'run-enq-003',
      artifactId: 'pi-art-enq-003',
      resultRef: 'dreamer://run-enq-003',
      contextHash: 'ctx-enq3',
      output: { valid: true, taskId: 'task-dreamer-enq-003', candidates: VALID_DREAMER_CANDIDATES, contextRefs: [], generatedAt: new Date().toISOString() },
      attemptCount: 1,
    });

    mockCommitNextTaskProposal.mockResolvedValue({
      decision: 'no_successor',
      sourceTaskId: 'task-dreamer-enq-003',
      reason: 'terminal runner',
    });

    await handleRuntimeInternalizationRunOnce({ workspace: WS, runner: 'dreamer', runtime: 'test-double', allowTestDouble: true, enqueueNext: true, json: true });

    const output = JSON.parse(consoleLogSpy.mock.calls[0][0]);
    expect(output.enqueueDecision).toBe('no_successor');
    expect(output.successorTaskIds).toEqual([]);
  });

  it('auto-enqueue: lineage_refused surfaces the structured refusal — never folded into Unexpected decision, never advised to skip enqueue', async () => {
    mockWakeOnce.mockResolvedValue({
      decision: 'would_lease',
      taskId: 'task-dreamer-enq-lineage',
      taskKind: 'dreamer',
    });

    mockRun.mockResolvedValue({
      status: 'succeeded',
      taskId: 'task-dreamer-enq-lineage',
      runId: 'run-enq-lineage',
      artifactId: 'pi-art-enq-lineage',
      resultRef: 'dreamer://run-enq-lineage',
      contextHash: 'ctx-enq-lineage',
      output: { valid: true, taskId: 'task-dreamer-enq-lineage', candidates: VALID_DREAMER_CANDIDATES, contextRefs: [], generatedAt: new Date().toISOString() },
      attemptCount: 1,
    });

    mockCommitNextTaskProposal.mockResolvedValue({
      decision: 'lineage_refused',
      sourceTaskId: 'task-dreamer-enq-lineage',
      reason: 'conflicting_parent_correlation_id',
      detail: 'chain_values:[cand-a,cand-b]',
    });

    await handleRuntimeInternalizationRunOnce({ workspace: WS, runner: 'dreamer', runtime: 'test-double', allowTestDouble: true, enqueueNext: true, json: true });

    const output = JSON.parse(consoleLogSpy.mock.calls[0][0]);
    expect(output.enqueueDecision).toBe('lineage_refused');
    expect(output.enqueueReason).toContain('lineage_refused: conflicting_parent_correlation_id');
    expect(output.enqueueReason).toContain('chain_values:[cand-a,cand-b]');
    expect(output.enqueueReason).not.toContain('Unexpected commitNextTaskProposal decision');
    expect(output.nextAction).toContain('parentTaskId');
    expect(output.nextAction).not.toContain('--no-enqueue-next');
    expect(output.successorTasksCreated).toBe(0);
    expect(output.successorTaskIds).toEqual([]);
  });

  it('auto-enqueue: failed run does not call commitNextTaskProposal', async () => {
    mockWakeOnce.mockResolvedValue({
      decision: 'would_lease',
      taskId: 'task-dreamer-enq-004',
      taskKind: 'dreamer',
    });

    mockRun.mockResolvedValue({
      status: 'failed',
      taskId: 'task-dreamer-enq-004',
      errorCategory: 'execution_failed',
      failureReason: 'Runtime unavailable',
      attemptCount: 1,
    });

    await handleRuntimeInternalizationRunOnce({ workspace: WS, runner: 'dreamer', runtime: 'test-double', allowTestDouble: true, enqueueNext: true, json: true });

    expect(mockCommitNextTaskProposal).not.toHaveBeenCalled();
  });

  it('auto-enqueue without --allow-test-double still blocked', async () => {
    await handleRuntimeInternalizationRunOnce({ workspace: WS, runner: 'dreamer', runtime: 'test-double', enqueueNext: true });

    expect(process.exitCode).toBe(1);
    expect(mockWakeOnce).not.toHaveBeenCalled();
  });

  it('test-double with --runner philosopher requires --allow-test-double', async () => {
    await handleRuntimeInternalizationRunOnce({ workspace: WS, runner: 'philosopher', runtime: 'test-double' });

    expect(process.exitCode).toBe(1);
    expect(consoleErrorSpy.mock.calls.some((c: string[]) => c[0].includes('test-double runtime mutates real queue state'))).toBe(true);
    expect(mockWakeOnce).not.toHaveBeenCalled();
  });

  it('JSON output includes runnerKind field', async () => {
    mockWakeOnce.mockResolvedValue({
      decision: 'would_lease',
      taskId: 'task-dreamer-rk',
      taskKind: 'dreamer',
    });

    mockRun.mockResolvedValue({
      status: 'succeeded',
      taskId: 'task-dreamer-rk',
      runId: 'run-rk',
      artifactId: 'pi-art-rk',
      resultRef: 'dreamer://run-rk',
      contextHash: 'ctx-rk',
      output: { valid: true, taskId: 'task-dreamer-rk', candidates: VALID_DREAMER_CANDIDATES, contextRefs: [], generatedAt: new Date().toISOString() },
      attemptCount: 1,
    });

    await handleRuntimeInternalizationRunOnce({ workspace: WS, runner: 'dreamer', runtime: 'test-double', allowTestDouble: true, json: true });

    const output = JSON.parse(consoleLogSpy.mock.calls[0][0]);
    expect(output.runnerKind).toBe('dreamer');
    expect(output.decision).toBe('would_lease');
    expect(output.taskId).toBe('task-dreamer-rk');
    expect(output.runId).toBe('run-rk');
    expect(output.artifactId).toBe('pi-art-rk');
    expect(output.resultRef).toBe('dreamer://run-rk');
  });

  it('--timeout-ms passes effectiveTimeoutMs to DreamerRunner and output', async () => {
    mockWakeOnce.mockResolvedValue({
      decision: 'would_lease',
      taskId: 'task-dreamer-tm',
      taskKind: 'dreamer',
    });

    mockRun.mockResolvedValue({
      status: 'succeeded',
      taskId: 'task-dreamer-tm',
      runId: 'run-tm',
      artifactId: 'pi-art-tm',
      resultRef: 'dreamer://run-tm',
      contextHash: 'ctx-tm',
      output: { valid: true, taskId: 'task-dreamer-tm', candidates: VALID_DREAMER_CANDIDATES, contextRefs: [], generatedAt: new Date().toISOString() },
      attemptCount: 1,
    });

    await handleRuntimeInternalizationRunOnce({ workspace: WS, runner: 'dreamer', runtime: 'test-double', allowTestDouble: true, timeoutMs: 180_000, json: true });

    const DreamerRunnerMock = vi.mocked(
      await import('@principles/core/runtime').then(m => m.DreamerRunner),
    );
    const lastCall = DreamerRunnerMock.mock.calls[DreamerRunnerMock.mock.calls.length - 1];
    if (lastCall) {
      const opts = lastCall[1] as { timeoutMs?: number };
      expect(opts.timeoutMs).toBe(180_000);
    }

    const output = JSON.parse(consoleLogSpy.mock.calls[0][0]);
    expect(output.effectiveTimeoutMs).toBe(180_000);
  });

  it('default timeoutMs is 300000 when --timeout-ms not provided', async () => {
    mockWakeOnce.mockResolvedValue({
      decision: 'would_lease',
      taskId: 'task-dreamer-dt',
      taskKind: 'dreamer',
    });

    mockRun.mockResolvedValue({
      status: 'succeeded',
      taskId: 'task-dreamer-dt',
      runId: 'run-dt',
      artifactId: 'pi-art-dt',
      resultRef: 'dreamer://run-dt',
      contextHash: 'ctx-dt',
      output: { valid: true, taskId: 'task-dreamer-dt', candidates: VALID_DREAMER_CANDIDATES, contextRefs: [], generatedAt: new Date().toISOString() },
      attemptCount: 1,
    });

    await handleRuntimeInternalizationRunOnce({ workspace: WS, runner: 'dreamer', runtime: 'test-double', allowTestDouble: true, json: true });

    const DreamerRunnerMock = vi.mocked(
      await import('@principles/core/runtime').then(m => m.DreamerRunner),
    );
    const lastCall = DreamerRunnerMock.mock.calls[DreamerRunnerMock.mock.calls.length - 1];
    if (lastCall) {
      const opts = lastCall[1] as { timeoutMs?: number };
      expect(opts.timeoutMs).toBe(300_000);
    }

    const output = JSON.parse(consoleLogSpy.mock.calls[0][0]);
    expect(output.effectiveTimeoutMs).toBe(300_000);
  });

  it('PRI-670: profile timeoutMs is the runner deadline when --timeout-ms not provided', async () => {
    // The shared resolver returns the diagnostician binding's runtimeProfile
    // timeout (mocked here to 600_000 — the local-llamacpp lab shape). Without
    // the PRI-670 fix the runner deadline stayed hardcoded at 300s and the
    // profile value only reached the adapter as a per-request timeout.
    const coreModule = await import('@principles/core/runtime');
    vi.mocked(coreModule.resolveRuntimeConfigForAgent).mockReturnValue({
      runtimeKind: 'pi-ai', provider: 'test-provider', model: 'test-model',
      apiKeyEnv: 'TEST_API_KEY', timeoutMs: 600_000, agentId: 'main',
    } as never);

    mockWakeOnce.mockResolvedValue({
      decision: 'would_lease',
      taskId: 'task-dreamer-pt',
      taskKind: 'dreamer',
    });
    mockRun.mockResolvedValue({
      status: 'succeeded',
      taskId: 'task-dreamer-pt',
      runId: 'run-pt',
      artifactId: 'pi-art-pt',
      resultRef: 'dreamer://run-pt',
      contextHash: 'ctx-pt',
      output: { valid: true, taskId: 'task-dreamer-pt', candidates: VALID_DREAMER_CANDIDATES, contextRefs: [], generatedAt: new Date().toISOString() },
      attemptCount: 1,
    });

    try {
      await handleRuntimeInternalizationRunOnce({ workspace: WS, runner: 'dreamer', runtime: 'test-double', allowTestDouble: true, json: true });

      const DreamerRunnerMock = vi.mocked(coreModule.DreamerRunner);
      const lastCall = DreamerRunnerMock.mock.calls[DreamerRunnerMock.mock.calls.length - 1];
      if (lastCall) {
        const opts = lastCall[1] as { timeoutMs?: number };
        expect(opts.timeoutMs).toBe(600_000);
      }
      const output = JSON.parse(consoleLogSpy.mock.calls[0][0]);
      expect(output.effectiveTimeoutMs).toBe(600_000);
    } finally {
      vi.mocked(coreModule.resolveRuntimeConfigForAgent).mockReturnValue({
        runtimeKind: 'pi-ai', provider: 'test-provider', model: 'test-model',
        apiKeyEnv: 'TEST_API_KEY', timeoutMs: 300_000, agentId: 'main',
      } as never);
    }
  });

  it('PRI-670: --timeout-ms still wins over the profile timeoutMs', async () => {
    const coreModule = await import('@principles/core/runtime');
    vi.mocked(coreModule.resolveRuntimeConfigForAgent).mockReturnValue({
      runtimeKind: 'pi-ai', provider: 'test-provider', model: 'test-model',
      apiKeyEnv: 'TEST_API_KEY', timeoutMs: 600_000, agentId: 'main',
    } as never);

    mockWakeOnce.mockResolvedValue({
      decision: 'would_lease',
      taskId: 'task-dreamer-pt2',
      taskKind: 'dreamer',
    });
    mockRun.mockResolvedValue({
      status: 'succeeded',
      taskId: 'task-dreamer-pt2',
      runId: 'run-pt2',
      artifactId: 'pi-art-pt2',
      resultRef: 'dreamer://run-pt2',
      contextHash: 'ctx-pt2',
      output: { valid: true, taskId: 'task-dreamer-pt2', candidates: VALID_DREAMER_CANDIDATES, contextRefs: [], generatedAt: new Date().toISOString() },
      attemptCount: 1,
    });

    try {
      await handleRuntimeInternalizationRunOnce({ workspace: WS, runner: 'dreamer', runtime: 'test-double', allowTestDouble: true, timeoutMs: 120_000, json: true });
      const output = JSON.parse(consoleLogSpy.mock.calls[0][0]);
      expect(output.effectiveTimeoutMs).toBe(120_000);
    } finally {
      vi.mocked(coreModule.resolveRuntimeConfigForAgent).mockReturnValue({
        runtimeKind: 'pi-ai', provider: 'test-provider', model: 'test-model',
        apiKeyEnv: 'TEST_API_KEY', timeoutMs: 300_000, agentId: 'main',
      } as never);
    }
  });

  it('timeout source extracted from failureReason on timeout', async () => {
    mockWakeOnce.mockResolvedValue({
      decision: 'would_lease',
      taskId: 'task-dreamer-ts',
      taskKind: 'dreamer',
    });

    mockRun.mockResolvedValue({
      status: 'failed',
      taskId: 'task-dreamer-ts',
      errorCategory: 'timeout',
      failureReason: '[timeout] LLM request timed out after 300000ms (timeoutSource=provider_request)',
      attemptCount: 1,
    });

    await handleRuntimeInternalizationRunOnce({ workspace: WS, runner: 'dreamer', runtime: 'test-double', allowTestDouble: true, timeoutMs: 300_000, json: true });

    const output = JSON.parse(consoleLogSpy.mock.calls[0][0]);
    expect(output.timeoutSource).toBe('provider_request');
    expect(output.effectiveTimeoutMs).toBe(300_000);
  });

  it('timeout source extracted as runner_poll from abort timeout', async () => {
    mockWakeOnce.mockResolvedValue({
      decision: 'would_lease',
      taskId: 'task-dreamer-rp',
      taskKind: 'dreamer',
    });

    mockRun.mockResolvedValue({
      status: 'failed',
      taskId: 'task-dreamer-rp',
      errorCategory: 'timeout',
      failureReason: '[timeout] LLM request timed out after 300000ms (timeoutSource=runner_poll)',
      attemptCount: 1,
    });

    await handleRuntimeInternalizationRunOnce({ workspace: WS, runner: 'dreamer', runtime: 'test-double', allowTestDouble: true, json: true });

    const output = JSON.parse(consoleLogSpy.mock.calls[0][0]);
    expect(output.timeoutSource).toBe('runner_poll');
  });

  it('--timeout-ms overrides .pd/config.yaml timeoutMs for PiAiRuntimeAdapter (PRI-393)', async () => {
    mockWakeOnce.mockResolvedValue({
      decision: 'would_lease',
      taskId: 'task-dreamer-ov',
      taskKind: 'dreamer',
    });

    mockRun.mockResolvedValue({
      status: 'succeeded',
      taskId: 'task-dreamer-ov',
      runId: 'run-ov',
      artifactId: 'pi-art-ov',
      resultRef: 'dreamer://run-ov',
      contextHash: 'ctx-ov',
      output: { valid: true, taskId: 'task-dreamer-ov', candidates: VALID_DREAMER_CANDIDATES, contextRefs: [], generatedAt: new Date().toISOString() },
      attemptCount: 1,
    });

    await handleRuntimeInternalizationRunOnce({ workspace: WS, runner: 'dreamer', runtime: 'config', timeoutMs: 240_000, json: true });

    const PiAiMock = vi.mocked(
      await import('@principles/core/runtime').then(m => m.PiAiRuntimeAdapter),
    );
    const lastCall = PiAiMock.mock.calls[PiAiMock.mock.calls.length - 1];
    if (lastCall) {
      const config = lastCall[0] as { timeoutMs?: number };
      expect(config.timeoutMs).toBe(240_000);
    }

    const output = JSON.parse(consoleLogSpy.mock.calls[0][0]);
    expect(output.effectiveTimeoutMs).toBe(240_000);
  });

  // Budget, not a behaviour change: the body is pure mocks, but it performs the
  // file's FIRST `await import('@principles/core/runtime')`, which loads the
  // whole core runtime graph. Measured 5.0 s+ on Windows with 4 workers (it hit
  // the 5 s default and failed) versus ~0.1 s for every later test in this file,
  // which reuses the cached module. 30 s is bounded and only absorbs module
  // load, never a hanging assertion.
  it('--runner scribe dispatches ScribeRunner', { timeout: 30_000 }, async () => {
    mockWakeOnce.mockResolvedValue({
      decision: 'would_lease',
      taskId: 'task-scribe-001',
      taskKind: 'scribe',
    });

    mockRun.mockResolvedValue({
      status: 'succeeded',
      taskId: 'task-scribe-001',
      runId: 'run-scribe-001',
      artifactId: 'pi-art-task-scribe-001-run-scribe-001',
      resultRef: 'scribe://run-scribe-001',
      contextHash: 'ctx-scribe-abc',
      output: {
        taskId: 'task-scribe-001',
        sourcePhilosopherArtifactId: 'pi-art-phil-001',
        principleDraft: { title: 'T', statement: 'S', rationale: 'R', applicability: [], antiPatterns: [], confidence: 0.9 },
        sourceTrace: { philosopherArtifactId: 'pi-art-phil-001' },
        risks: [],
        generatedAt: new Date().toISOString(),
      },
      attemptCount: 1,
    });

    await handleRuntimeInternalizationRunOnce({ workspace: WS, runner: 'scribe', runtime: 'test-double', allowTestDouble: true, json: true });

    const ScribeRunnerMock = vi.mocked(
      await import('@principles/core/runtime').then(m => m.ScribeRunner),
    );
    expect(ScribeRunnerMock).toHaveBeenCalled();
    expect(mockRun).toHaveBeenCalledWith('task-scribe-001');

    const output = JSON.parse(consoleLogSpy.mock.calls[0][0]);
    expect(output.runnerKind).toBe('scribe');
    expect(output.taskId).toBe('task-scribe-001');
    expect(output.runId).toBe('run-scribe-001');
    expect(output.artifactId).toBe('pi-art-task-scribe-001-run-scribe-001');
    expect(output.resultRef).toBe('scribe://run-scribe-001');
    expect(output.runnerResult.status).toBe('succeeded');

    // Inspect the actual run-once test-double payload builder through the
    // adapter constructor, then use the real strict Scribe parser/validator.
    const testDouble = vi.mocked(
      await import('@principles/core/runtime').then(m => m.TestDoubleRuntimeAdapter),
    );
    const adapterArgs: unknown = testDouble.mock.calls.at(-1)?.[0];
    const onStartRun: unknown = adapterArgs && typeof adapterArgs === 'object' ? Reflect.get(adapterArgs, 'onStartRun') : undefined;
    const onFetchOutput: unknown = adapterArgs && typeof adapterArgs === 'object' ? Reflect.get(adapterArgs, 'onFetchOutput') : undefined;
    expect(onStartRun).toBeTypeOf('function');
    expect(onFetchOutput).toBeTypeOf('function');
    if (typeof onStartRun !== 'function' || typeof onFetchOutput !== 'function') throw new Error('Scribe test-double callbacks are unavailable');
    Reflect.apply(onStartRun, undefined, [{ inputPayload: JSON.stringify({ sourcePhilosopherArtifactId: 'pi-art-resolved-philosopher' }) }]);
    const wrappedOutput: unknown = Reflect.apply(onFetchOutput, undefined, ['run-scribe-001']);
    const payload: unknown = wrappedOutput && typeof wrappedOutput === 'object' ? Reflect.get(wrappedOutput, 'payload') : undefined;
    const actualCore = await vi.importActual<typeof import('@principles/core/runtime')>('@principles/core/runtime');
    const strictValidator = new actualCore.DefaultScribeValidator({ requireRuleCodeContracts: true });
    expect(payload).toMatchObject({
      sourcePhilosopherArtifactId: 'pi-art-resolved-philosopher',
      sourceTrace: { philosopherArtifactId: 'pi-art-resolved-philosopher' },
    });
    expect(await strictValidator.validate(payload, 'task-scribe-001', 'pi-art-resolved-philosopher'))
      .toMatchObject({ valid: true });

    if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) throw new Error('Scribe test-double payload is not an object');
    const missingContracts: Record<string, unknown> = { ...payload };
    delete missingContracts['intentContract'];
    delete missingContracts['executionConditions'];
    const rejected = await strictValidator.validate(missingContracts, 'task-scribe-001', 'pi-art-resolved-philosopher');
    expect(rejected.valid).toBe(false);
    expect(rejected.errors).toContain('intentContract is required for new RuleCode generation');
    expect(rejected.errors).toContain('executionConditions is required for new RuleCode generation');
  });

  it('auto-enqueue: --runner scribe creates artificer successor', async () => {
    mockWakeOnce.mockResolvedValue({
      decision: 'would_lease',
      taskId: 'task-scribe-enq-001',
      taskKind: 'scribe',
    });

    mockRun.mockResolvedValue({
      status: 'succeeded',
      taskId: 'task-scribe-enq-001',
      runId: 'run-scribe-enq-001',
      artifactId: 'pi-art-scribe-enq-001',
      resultRef: 'scribe://run-scribe-enq-001',
      contextHash: 'ctx-enq',
      output: {
        taskId: 'task-scribe-enq-001',
        sourcePhilosopherArtifactId: 'pi-art-phil-enq-001',
        principleDraft: { title: 'T', statement: 'S', rationale: 'R', applicability: [], antiPatterns: [], confidence: 0.9 },
        sourceTrace: { philosopherArtifactId: 'pi-art-phil-enq-001' },
        risks: [],
        generatedAt: new Date().toISOString(),
      },
      attemptCount: 1,
    });

    mockCommitNextTaskProposal.mockResolvedValue({
      decision: 'successor_created',
      sourceTaskId: 'task-scribe-enq-001',
      successorTaskId: 'task-artificer-enq-001',
      successorKind: 'artificer',
    });

    await handleRuntimeInternalizationRunOnce({ workspace: WS, runner: 'scribe', runtime: 'test-double', allowTestDouble: true, enqueueNext: true, json: true });

    const output = JSON.parse(consoleLogSpy.mock.calls[0][0]);
    expect(output.enqueueDecision).toBe('successor_created');
    expect(output.successorTaskIds![0]).toBe('task-artificer-enq-001');
    expect(output.successorKind).toBe('artificer');
  });

  it('run-once source imports EvaluatorRunner for dispatch', async () => {
    const { existsSync, readFileSync } = await import('node:fs');
    const { resolve } = await import('node:path');
    const srcPath = resolve(__dirname, '../../src/commands/runtime-internalization-run-once.ts');
    if (!existsSync(srcPath)) return;
    const src = readFileSync(srcPath, 'utf-8');
    expect(src).toContain('EvaluatorRunner');
    expect(src).toContain('DefaultEvaluatorValidator');
  });

  it('--runner artificer dispatches ArtificerRunner', async () => {
    mockWakeOnce.mockResolvedValue({
      decision: 'would_lease',
      taskId: 'task-artificer-001',
      taskKind: 'artificer',
    });

    mockRun.mockResolvedValue({
      status: 'succeeded',
      taskId: 'task-artificer-001',
      runId: 'run-artificer-001',
      artifactId: 'pi-art-task-artificer-001-run-artificer-001',
      resultRef: 'artificer://run-artificer-001',
      contextHash: 'ctx-artificer-abc',
      output: {
        taskId: 'task-artificer-001',
        sourceScribeArtifactId: 'pi-art-scribe-001',
        implementationPlan: {
          summary: 'Test implementation summary',
          targetSurface: 'src/test/*.ts',
          changes: ['Add validation'],
          tests: ['Unit test for validation'],
          rolloutNotes: ['Deploy behind feature flag'],
          confidence: 0.8,
        },
        sourceTrace: { scribeArtifactId: 'pi-art-scribe-001' },
        risks: [],
        generatedAt: new Date().toISOString(),
      },
      attemptCount: 1,
    });

    await handleRuntimeInternalizationRunOnce({ workspace: WS, runner: 'artificer', runtime: 'test-double', allowTestDouble: true, json: true });

    const ArtificerRunnerMock = vi.mocked(
      await import('@principles/core/runtime').then(m => m.ArtificerRunner),
    );
    expect(ArtificerRunnerMock).toHaveBeenCalled();
    expect(mockRun).toHaveBeenCalledWith('task-artificer-001');

    const output = JSON.parse(consoleLogSpy.mock.calls[0][0]);
    expect(output.runnerKind).toBe('artificer');
    expect(output.taskId).toBe('task-artificer-001');
    expect(output.runId).toBe('run-artificer-001');
    expect(output.artifactId).toBe('pi-art-task-artificer-001-run-artificer-001');
    expect(output.resultRef).toBe('artificer://run-artificer-001');
    expect(output.runnerResult.status).toBe('succeeded');
  });

  it('auto-enqueue: --runner artificer returns successor decision', async () => {
    mockWakeOnce.mockResolvedValue({
      decision: 'would_lease',
      taskId: 'task-artificer-enq-001',
      taskKind: 'artificer',
    });

    mockRun.mockResolvedValue({
      status: 'succeeded',
      taskId: 'task-artificer-enq-001',
      runId: 'run-artificer-enq-001',
      artifactId: 'pi-art-artificer-enq-001',
      resultRef: 'artificer://run-artificer-enq-001',
      contextHash: 'ctx-enq',
      output: {
        taskId: 'task-artificer-enq-001',
        sourceScribeArtifactId: 'pi-art-scribe-enq-001',
        implementationPlan: {
          summary: 'Test implementation summary',
          targetSurface: 'src/test/*.ts',
          changes: ['Add validation'],
          tests: ['Unit test for validation'],
          rolloutNotes: ['Deploy behind feature flag'],
          confidence: 0.8,
        },
        sourceTrace: { scribeArtifactId: 'pi-art-scribe-enq-001' },
        risks: [],
        generatedAt: new Date().toISOString(),
      },
      attemptCount: 1,
    });

    mockCommitNextTaskProposal.mockResolvedValue({
      decision: 'successor_created',
      sourceTaskId: 'task-artificer-enq-001',
      successorTaskId: 'task-evaluator-enq-001',
      successorKind: 'evaluator',
    });

    await handleRuntimeInternalizationRunOnce({ workspace: WS, runner: 'artificer', runtime: 'test-double', allowTestDouble: true, enqueueNext: true, json: true });

    const output = JSON.parse(consoleLogSpy.mock.calls[0][0]);
    expect(output.enqueueDecision).toBe('successor_created');
    expect(output.successorTaskIds![0]).toBe('task-evaluator-enq-001');
    expect(output.successorKind).toBe('evaluator');
  });

  it('wakeOnce is called with runnerKind as taskKind filter', async () => {
    mockWakeOnce.mockResolvedValue({
      decision: 'would_lease',
      taskId: 'task-artificer-filter',
      taskKind: 'artificer',
    });

    mockRun.mockResolvedValue({
      status: 'succeeded',
      taskId: 'task-artificer-filter',
      runId: 'run-filter',
      artifactId: 'pi-art-filter',
      resultRef: 'artificer://run-filter',
      contextHash: 'ctx-filter',
      output: {
        taskId: 'task-artificer-filter',
        sourceScribeArtifactId: 'pi-art-scribe-filter',
        implementationPlan: {
          summary: 'Test',
          targetSurface: 'src/test.ts',
          changes: [],
          tests: [],
          rolloutNotes: [],
          confidence: 0.8,
        },
        sourceTrace: { scribeArtifactId: 'pi-art-scribe-filter' },
        risks: [],
        generatedAt: new Date().toISOString(),
      },
      attemptCount: 1,
    });

    await handleRuntimeInternalizationRunOnce({ workspace: WS, runner: 'artificer', runtime: 'test-double', allowTestDouble: true, json: true });

    // Explicit --runner: no candidate filter is passed (second arg undefined) —
    // the structured Code Rule refusal below stays reachable.
    expect(mockWakeOnce).toHaveBeenCalledWith('artificer', undefined);
  });

  it('--runner evaluator dispatches EvaluatorRunner', async () => {
    mockWakeOnce.mockResolvedValue({
      decision: 'would_lease',
      taskId: 'task-evaluator-001',
      taskKind: 'evaluator',
    });

    mockRun.mockResolvedValue({
      status: 'succeeded',
      taskId: 'task-evaluator-001',
      runId: 'run-evaluator-001',
      artifactId: 'pi-art-task-evaluator-001-run-evaluator-001',
      resultRef: 'evaluator://run-evaluator-001',
      contextHash: 'ctx-evaluator-abc',
      output: {
        taskId: 'task-evaluator-001',
        sourceArtificerArtifactId: 'pi-art-artificer-001',
        evaluation: {
          decision: 'approved',
          summary: 'Test evaluation summary',
          score: 0.85,
          strengths: ['Well-structured plan'],
          concerns: [],
          requiredChanges: [],
        },
        sourceTrace: { artificerArtifactId: 'pi-art-artificer-001' },
        risks: [],
        generatedAt: new Date().toISOString(),
      },
      attemptCount: 1,
    });

    await handleRuntimeInternalizationRunOnce({ workspace: WS, runner: 'evaluator', runtime: 'test-double', allowTestDouble: true, json: true });

    const EvaluatorRunnerMock = vi.mocked(
      await import('@principles/core/runtime').then(m => m.EvaluatorRunner),
    );
    expect(EvaluatorRunnerMock).toHaveBeenCalled();
    expect(mockRun).toHaveBeenCalledWith('task-evaluator-001');

    const output = JSON.parse(consoleLogSpy.mock.calls[0][0]);
    expect(output.runnerKind).toBe('evaluator');
    expect(output.taskId).toBe('task-evaluator-001');
    expect(output.runId).toBe('run-evaluator-001');
    expect(output.artifactId).toBe('pi-art-task-evaluator-001-run-evaluator-001');
    expect(output.resultRef).toBe('evaluator://run-evaluator-001');
    expect(output.runnerResult.status).toBe('succeeded');
  });

  it('--runner evaluator refuses BEFORE leasing when the runtime context is unresolvable (PRI-661)', async () => {
    mockCreateEvaluatorRuntimeContext.mockReturnValueOnce({
      ok: false,
      reason: 'host_tool_declaration_missing',
      nextAction: 'start a host (OpenClaw/Codex) once so it persists its tool declaration',
    });

    await handleRuntimeInternalizationRunOnce({ workspace: WS, runner: 'evaluator', runtime: 'test-double', allowTestDouble: true, json: true });

    // cli-5: refusal must not lease/advance any task.
    expect(mockWakeOnce).not.toHaveBeenCalled();
    const EvaluatorRunnerMock = vi.mocked(
      await import('@principles/core/runtime').then(m => m.EvaluatorRunner),
    );
    expect(EvaluatorRunnerMock).not.toHaveBeenCalled();

    const output = JSON.parse(consoleLogSpy.mock.calls[0][0]);
    expect(output.decision).toBe('refused');
    expect(output.reason).toBe('host_tool_declaration_missing');
    expect(output.nextAction).toContain('host');
  });

  it('auto-enqueue: --runner evaluator returns successor decision', async () => {
    mockWakeOnce.mockResolvedValue({
      decision: 'would_lease',
      taskId: 'task-evaluator-enq-001',
      taskKind: 'evaluator',
    });

    mockRun.mockResolvedValue({
      status: 'succeeded',
      taskId: 'task-evaluator-enq-001',
      runId: 'run-evaluator-enq-001',
      artifactId: 'pi-art-evaluator-enq-001',
      resultRef: 'evaluator://run-evaluator-enq-001',
      contextHash: 'ctx-enq',
      output: {
        taskId: 'task-evaluator-enq-001',
        sourceArtificerArtifactId: 'pi-art-artificer-enq-001',
        evaluation: {
          decision: 'approved',
          summary: 'Test evaluation summary',
          score: 0.85,
          strengths: ['Well-structured plan'],
          concerns: [],
          requiredChanges: [],
        },
        sourceTrace: { artificerArtifactId: 'pi-art-artificer-enq-001' },
        risks: [],
        generatedAt: new Date().toISOString(),
      },
      attemptCount: 1,
    });

    mockCommitNextTaskProposal.mockResolvedValue({
      decision: 'successor_created',
      sourceTaskId: 'task-evaluator-enq-001',
      successorTaskId: 'task-rollout-reviewer-enq-001',
      successorKind: 'rollout_reviewer',
    });

    await handleRuntimeInternalizationRunOnce({ workspace: WS, runner: 'evaluator', runtime: 'test-double', allowTestDouble: true, enqueueNext: true, json: true });

    const output = JSON.parse(consoleLogSpy.mock.calls[0][0]);
    expect(output.enqueueDecision).toBe('successor_created');
    expect(output.successorTaskIds![0]).toBe('task-rollout-reviewer-enq-001');
    expect(output.successorKind).toBe('rollout_reviewer');
  });

  it('--runner rollout_reviewer dispatches RolloutReviewerRunner', async () => {
    mockWakeOnce.mockResolvedValue({
      decision: 'would_lease',
      taskId: 'task-rollout-reviewer-001',
      taskKind: 'rollout_reviewer',
    });

    mockRun.mockResolvedValue({
      status: 'succeeded',
      taskId: 'task-rollout-reviewer-001',
      runId: 'run-rollout-reviewer-001',
      artifactId: 'pi-art-task-rollout-reviewer-001-run-rollout-reviewer-001',
      resultRef: 'rollout-reviewer://run-rollout-reviewer-001',
      contextHash: 'ctx-rr-abc',
      output: {
        taskId: 'task-rollout-reviewer-001',
        sourceEvaluatorArtifactId: 'pi-art-evaluator-001',
        review: {
          decision: 'approve_rollout',
          summary: 'Test rollout review summary',
          confidence: 0.9,
          requiredChanges: [],
          rolloutRisks: [],
          safetyChecks: ['Verify feature flag is properly configured'],
        },
        sourceTrace: { evaluatorArtifactId: 'pi-art-evaluator-001' },
        risks: [],
        generatedAt: new Date().toISOString(),
      },
      attemptCount: 1,
    });

    await handleRuntimeInternalizationRunOnce({ workspace: WS, runner: 'rollout_reviewer', runtime: 'test-double', allowTestDouble: true, json: true });

    const RolloutReviewerRunnerMock = vi.mocked(
      await import('@principles/core/runtime').then(m => m.RolloutReviewerRunner),
    );
    expect(RolloutReviewerRunnerMock).toHaveBeenCalled();
    expect(mockRun).toHaveBeenCalledWith('task-rollout-reviewer-001');

    // PRI-708: the run-once rollout entry must wire the canonical revision
    // routing callback from the ONE host-runtime factory (the same builder the
    // consumer cycle spreads).
    // PRI-713: the same factory now also supplies the canonical
    // dispatchActivation (approve_rollout → ActivationDispatcher with the
    // Owner gate intact) — wired from the durable workspace provenance
    // resolver, exactly as the consumer cycle injects it.
    expect(mockCreateRolloutGovernanceDeps).toHaveBeenCalledTimes(1);
    expect(mockResolveWorkspaceHostToolSemantics).toHaveBeenCalledWith(path.resolve(WS));
    const rolloutDeps = RolloutReviewerRunnerMock.mock.calls[0][0];
    expect(rolloutDeps.reopenRevisionTarget).toBeTypeOf('function');
    expect(rolloutDeps.dispatchActivation).toBeTypeOf('function');

    const output = JSON.parse(consoleLogSpy.mock.calls[0][0]);
    expect(output.runnerKind).toBe('rollout_reviewer');
    expect(output.taskId).toBe('task-rollout-reviewer-001');
    expect(output.runId).toBe('run-rollout-reviewer-001');
    expect(output.artifactId).toBe('pi-art-task-rollout-reviewer-001-run-rollout-reviewer-001');
    expect(output.resultRef).toBe('rollout-reviewer://run-rollout-reviewer-001');
    expect(output.runnerResult.status).toBe('succeeded');
  });


  it('--runner policy_refiner dispatches PolicyRefinerRunner through the shared executor', async () => {
    mockWakeOnce.mockResolvedValue({
      decision: 'would_lease',
      taskId: 'task-policy-refiner-001',
      taskKind: 'policy_refiner',
    });
    mockRun.mockResolvedValue({
      status: 'succeeded',
      taskId: 'task-policy-refiner-001',
      runId: 'run-policy-refiner-001',
      resultRef: 'policy_refiner://run-policy-refiner-001',
      contextHash: 'ctx-policy-refiner',
      output: { kind: 'no_change', reason: 'Test-double refiner has no evidence-backed revision.', factRequest: null },
      attemptCount: 1,
    });

    await handleRuntimeInternalizationRunOnce({ workspace: WS, runner: 'policy_refiner', runtime: 'test-double', allowTestDouble: true, json: true });

    const PolicyRefinerRunnerMock = vi.mocked(
      await import('@principles/core/runtime').then(m => m.PolicyRefinerRunner),
    );
    expect(PolicyRefinerRunnerMock).toHaveBeenCalled();
    expect(mockRun).toHaveBeenCalledWith('task-policy-refiner-001');
    const output = JSON.parse(consoleLogSpy.mock.calls[0][0]);
    expect(output.runnerKind).toBe('policy_refiner');
    expect(output.taskId).toBe('task-policy-refiner-001');
    expect(output.resultRef).toBe('policy_refiner://run-policy-refiner-001');
    expect(output.runnerResult.status).toBe('succeeded');
  });

  it('auto-enqueue: --runner rollout_reviewer returns no_successor for prompt channel', async () => {
    mockWakeOnce.mockResolvedValue({
      decision: 'would_lease',
      taskId: 'task-rollout-reviewer-enq-001',
      taskKind: 'rollout_reviewer',
    });

    mockRun.mockResolvedValue({
      status: 'succeeded',
      taskId: 'task-rollout-reviewer-enq-001',
      runId: 'run-rollout-reviewer-enq-001',
      artifactId: 'pi-art-rollout-reviewer-enq-001',
      resultRef: 'rollout-reviewer://run-rollout-reviewer-enq-001',
      contextHash: 'ctx-enq',
      output: {
        taskId: 'task-rollout-reviewer-enq-001',
        sourceEvaluatorArtifactId: 'pi-art-evaluator-enq-001',
        review: {
          decision: 'approve_rollout',
          summary: 'Test rollout review summary',
          confidence: 0.9,
          requiredChanges: [],
          rolloutRisks: [],
          safetyChecks: ['Verify feature flag is properly configured'],
        },
        sourceTrace: { evaluatorArtifactId: 'pi-art-evaluator-enq-001' },
        risks: [],
        generatedAt: new Date().toISOString(),
      },
      attemptCount: 1,
    });

    mockCommitNextTaskProposal.mockResolvedValue({
      decision: 'no_successor',
      sourceTaskId: 'task-rollout-reviewer-enq-001',
      reason: 'No valid successor in job graph for this task kind and channel',
    });

    await handleRuntimeInternalizationRunOnce({ workspace: WS, runner: 'rollout_reviewer', runtime: 'test-double', allowTestDouble: true, enqueueNext: true, json: true });

    const output = JSON.parse(consoleLogSpy.mock.calls[0][0]);
    expect(output.enqueueDecision).toBe('no_successor');
  });

  it('--runtime config with missing config outputs structured JSON error', async () => {
    // PRI-393: mock resolveRuntimeFromPdConfig to return config error
    mockResolveRuntimeFromPdConfig.mockReturnValueOnce({
      result: {
        reason: 'explicit_config_missing',
        message: 'runtime=config requested but no .pd/config.yaml runtime binding found',
        nextAction: 'Add runtime binding to .pd/config.yaml',
      },
      legacyWarnings: [],
      configSource: '.pd/config.yaml',
      configLoadResult: { ok: false, effective: {}, defaults: {}, legacyFilesDetected: [] },
    });

    mockWakeOnce.mockResolvedValue({
      decision: 'would_lease',
      taskId: 'task-dreamer-cfg-err',
      taskKind: 'dreamer',
    });

    await handleRuntimeInternalizationRunOnce({ workspace: WS, runtime: 'config', json: true });

    const output = JSON.parse(consoleLogSpy.mock.calls[0][0]);
    expect(output.decision).toBe('config_error');
    expect(output.reason).toContain('explicit_config_missing');
    expect(output.nextAction).toBeTruthy();
    expect(process.exitCode).toBe(1);
  });

  it('--runtime config with missing config outputs text error', async () => {
    // PRI-393: mock resolveRuntimeFromPdConfig to return config error
    mockResolveRuntimeFromPdConfig.mockReturnValueOnce({
      result: {
        reason: 'explicit_config_missing',
        message: 'runtime=config requested but no .pd/config.yaml runtime binding found',
        nextAction: 'Add runtime binding to .pd/config.yaml',
      },
      legacyWarnings: [],
      configSource: '.pd/config.yaml',
      configLoadResult: { ok: false, effective: {}, defaults: {}, legacyFilesDetected: [] },
    });

    mockWakeOnce.mockResolvedValue({
      decision: 'would_lease',
      taskId: 'task-dreamer-cfg-err2',
      taskKind: 'dreamer',
    });

    await handleRuntimeInternalizationRunOnce({ workspace: WS, runtime: 'config', json: false });

    expect(consoleErrorSpy.mock.calls.some((c: string[]) => c[0].includes('explicit_config_missing'))).toBe(true);
    expect(process.exitCode).toBe(1);
  });

  it('runtime execution error outputs runtime_error in JSON mode', async () => {
    mockWakeOnce.mockResolvedValue({
      decision: 'would_lease',
      taskId: 'task-dreamer-rt-err',
      taskKind: 'dreamer',
    });
    mockRun.mockRejectedValueOnce(new Error('artifact write failed: disk full'));

    await handleRuntimeInternalizationRunOnce({ workspace: WS, runner: 'dreamer', runtime: 'test-double', allowTestDouble: true, json: true });

    const output = JSON.parse(consoleLogSpy.mock.calls[0][0]);
    expect(output.decision).toBe('runtime_error');
    expect(output.reason).toContain('artifact write failed');
    expect(output.nextAction).toBeTruthy();
    expect(process.exitCode).toBe(1);
  });

  // === Default enqueue successor tests ===

  it('default behavior (no --no-enqueue-next) auto-enqueues successor on runner success', async () => {
    mockWakeOnce.mockResolvedValue({
      decision: 'would_lease',
      taskId: 'task-dreamer-auto-001',
      taskKind: 'dreamer',
    });

    mockRun.mockResolvedValue({
      status: 'succeeded',
      taskId: 'task-dreamer-auto-001',
      runId: 'run-auto-001',
      artifactId: 'pi-art-auto-001',
      resultRef: 'dreamer://run-auto-001',
      contextHash: 'ctx-auto',
      output: { valid: true, taskId: 'task-dreamer-auto-001', candidates: VALID_DREAMER_CANDIDATES, contextRefs: [], generatedAt: new Date().toISOString() },
      attemptCount: 1,
    });

    mockCommitNextTaskProposal.mockResolvedValue({
      decision: 'successor_created',
      sourceTaskId: 'task-dreamer-auto-001',
      successorTaskId: 'task-phil-auto-001',
      successorKind: 'philosopher',
    });

    // No enqueueNext specified — default should auto-enqueue
    await handleRuntimeInternalizationRunOnce({ workspace: WS, runner: 'dreamer', runtime: 'test-double', allowTestDouble: true, json: true });

    const output = JSON.parse(consoleLogSpy.mock.calls[0][0]);
    expect(output.successorEnqueueAttempted).toBe(true);
    expect(output.successorTasksCreated).toBe(1);
    expect(output.successorTaskIds).toContain('task-phil-auto-001');
    expect(output.enqueueDecision).toBe('successor_created');
    expect(output.successorKind).toBe('philosopher');
    expect(mockCommitNextTaskProposal).toHaveBeenCalledWith('task-dreamer-auto-001');
  });

  it('--no-enqueue-next (enqueueNext: false) skips successor enqueue', async () => {
    mockWakeOnce.mockResolvedValue({
      decision: 'would_lease',
      taskId: 'task-dreamer-skip-001',
      taskKind: 'dreamer',
    });

    mockRun.mockResolvedValue({
      status: 'succeeded',
      taskId: 'task-dreamer-skip-001',
      runId: 'run-skip-001',
      artifactId: 'pi-art-skip-001',
      resultRef: 'dreamer://run-skip-001',
      contextHash: 'ctx-skip',
      output: { valid: true, taskId: 'task-dreamer-skip-001', candidates: VALID_DREAMER_CANDIDATES, contextRefs: [], generatedAt: new Date().toISOString() },
      attemptCount: 1,
    });

    await handleRuntimeInternalizationRunOnce({ workspace: WS, runner: 'dreamer', runtime: 'test-double', allowTestDouble: true, enqueueNext: false, json: true });

    const output = JSON.parse(consoleLogSpy.mock.calls[0][0]);
    expect(output.successorEnqueueAttempted).toBe(false);
    expect(output.nextAction).toContain('--no-enqueue-next');
    expect(mockCommitNextTaskProposal).not.toHaveBeenCalled();
  });

  it('successor enqueue failure outputs partial_success with reason and nextAction', async () => {
    mockWakeOnce.mockResolvedValue({
      decision: 'would_lease',
      taskId: 'task-dreamer-fail-001',
      taskKind: 'dreamer',
    });

    mockRun.mockResolvedValue({
      status: 'succeeded',
      taskId: 'task-dreamer-fail-001',
      runId: 'run-fail-001',
      artifactId: 'pi-art-fail-001',
      resultRef: 'dreamer://run-fail-001',
      contextHash: 'ctx-fail',
      output: { valid: true, taskId: 'task-dreamer-fail-001', candidates: VALID_DREAMER_CANDIDATES, contextRefs: [], generatedAt: new Date().toISOString() },
      attemptCount: 1,
    });

    mockCommitNextTaskProposal.mockRejectedValue(new Error('database locked'));

    await handleRuntimeInternalizationRunOnce({ workspace: WS, runner: 'dreamer', runtime: 'test-double', allowTestDouble: true, json: true });

    const output = JSON.parse(consoleLogSpy.mock.calls[0][0]);
    expect(output.decision).toBe('partial_success');
    expect(output.successorEnqueueAttempted).toBe(true);
    expect(output.enqueueDecision).toBe('enqueue_failed');
    expect(output.enqueueReason).toContain('database locked');
    expect(output.nextAction).toContain('enqueue-successors');
    expect(output.successorTasksCreated).toBe(0);
    expect(output.successorTaskIds).toEqual([]);
  });

  it('runner failure never enqueues successor (default behavior)', async () => {
    mockWakeOnce.mockResolvedValue({
      decision: 'would_lease',
      taskId: 'task-dreamer-nofail-001',
      taskKind: 'dreamer',
    });

    mockRun.mockResolvedValue({
      status: 'failed',
      taskId: 'task-dreamer-nofail-001',
      errorCategory: 'execution_failed',
      failureReason: 'Runtime unavailable',
      attemptCount: 1,
    });

    // Default behavior (no --no-enqueue-next)
    await handleRuntimeInternalizationRunOnce({ workspace: WS, runner: 'dreamer', runtime: 'test-double', allowTestDouble: true, json: true });

    expect(mockCommitNextTaskProposal).not.toHaveBeenCalled();
    const output = JSON.parse(consoleLogSpy.mock.calls[0][0]);
    expect(output.successorEnqueueAttempted).toBeUndefined();
  });

  it('JSON output is single parseable JSON with successor fields', async () => {
    mockWakeOnce.mockResolvedValue({
      decision: 'would_lease',
      taskId: 'task-dreamer-json-001',
      taskKind: 'dreamer',
    });

    mockRun.mockResolvedValue({
      status: 'succeeded',
      taskId: 'task-dreamer-json-001',
      runId: 'run-json-001',
      artifactId: 'pi-art-json-001',
      resultRef: 'dreamer://run-json-001',
      contextHash: 'ctx-json',
      output: { valid: true, taskId: 'task-dreamer-json-001', candidates: VALID_DREAMER_CANDIDATES, contextRefs: [], generatedAt: new Date().toISOString() },
      attemptCount: 1,
    });

    mockCommitNextTaskProposal.mockResolvedValue({
      decision: 'successor_created',
      sourceTaskId: 'task-dreamer-json-001',
      successorTaskId: 'task-phil-json-001',
      successorKind: 'philosopher',
    });

    await handleRuntimeInternalizationRunOnce({ workspace: WS, runner: 'dreamer', runtime: 'test-double', allowTestDouble: true, json: true });

    const rawOutput = consoleLogSpy.mock.calls[0][0];
    // Must be single parseable JSON
    const output = JSON.parse(rawOutput);
    expect(output).toHaveProperty('successorEnqueueAttempted');
    expect(output).toHaveProperty('successorTasksCreated');
    expect(output).toHaveProperty('successorTaskIds');
    // nextAction may be undefined when successor is successfully created
    // but must be present on partial_success / no_successor / skipped
  });

  it('text output for auto-enqueue shows successor info', async () => {
    mockWakeOnce.mockResolvedValue({
      decision: 'would_lease',
      taskId: 'task-dreamer-text-001',
      taskKind: 'dreamer',
    });

    mockRun.mockResolvedValue({
      status: 'succeeded',
      taskId: 'task-dreamer-text-001',
      runId: 'run-text-001',
      artifactId: 'pi-art-text-001',
      resultRef: 'dreamer://run-text-001',
      contextHash: 'ctx-text',
      output: { valid: true, taskId: 'task-dreamer-text-001', candidates: VALID_DREAMER_CANDIDATES, contextRefs: [], generatedAt: new Date().toISOString() },
      attemptCount: 1,
    });

    mockCommitNextTaskProposal.mockResolvedValue({
      decision: 'successor_created',
      sourceTaskId: 'task-dreamer-text-001',
      successorTaskId: 'task-phil-text-001',
      successorKind: 'philosopher',
    });

    await handleRuntimeInternalizationRunOnce({ workspace: WS, runner: 'dreamer', runtime: 'test-double', allowTestDouble: true, json: false });

    const text = consoleLogSpy.mock.calls.map((c: string[]) => c[0]).join('\n');
    expect(text).toContain('successor: task-phil-text-001');
    expect(text).toContain('enqueue_attempted: true');
    expect(text).toContain('successors_created: 1');
  });
});

// === Commander parser-level tests for --no-enqueue-next ===
// These tests verify that Commander correctly maps --no-enqueue-next to opts.enqueueNext.
// They exercise the real Commander parsing path, NOT the handler directly.
// See ERR-063: previous code used opts.noEnqueueNext (always undefined) instead of opts.enqueueNext.

describe('Commander --no-enqueue-next parser wiring', () => {
  function buildRunOnceCommand(capturedOpts: Record<string, unknown>) {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { Command } = require('commander') as typeof import('commander');
    const program = new Command();
    program.exitOverride(); // prevent process.exit during tests

    const internalizationCmd = program.command('internalization');
    internalizationCmd
      .command('run-once')
      .description('Wake-and-run: lease the next PI task and execute it')
      .option('-w, --workspace <path>', 'Workspace directory')
      .option('--runner <kind>', 'Runner kind to execute (omit to auto-select the next ready peer task)')
      .option('--runtime <kind>', 'Runtime adapter kind', 'config')
      .option('--allow-test-double', 'Acknowledge test-double runtime')
      .option('--no-enqueue-next', 'Skip successor enqueue after successful runner')
      .option('--timeout-ms <ms>', 'Runner timeout', parseInt)
      .option('--json', 'Output raw JSON')
      .action(async (opts) => {
        Object.assign(capturedOpts, opts);
      });

    return program;
  }

  it('with --no-enqueue-next, Commander sets enqueueNext=false', async () => {
    const captured: Record<string, unknown> = {};
    const program = buildRunOnceCommand(captured);

    await program.parseAsync([
      'node', 'pd', 'internalization', 'run-once',
      '--no-enqueue-next',
      '--workspace', '/tmp/test',
      '--runtime', 'test-double',
      '--allow-test-double',
      '--json',
    ]);

    expect(captured).toHaveProperty('enqueueNext', false);
    expect(captured).not.toHaveProperty('noEnqueueNext');
  });

  it('without --no-enqueue-next, Commander sets enqueueNext=true (default)', async () => {
    const captured: Record<string, unknown> = {};
    const program = buildRunOnceCommand(captured);

    await program.parseAsync([
      'node', 'pd', 'internalization', 'run-once',
      '--workspace', '/tmp/test',
      '--runtime', 'test-double',
      '--allow-test-double',
      '--json',
    ]);

    expect(captured).toHaveProperty('enqueueNext', true);
  });

  it('opts has no noEnqueueNext property regardless of flag presence', async () => {
    const capturedWith: Record<string, unknown> = {};
    const programWith = buildRunOnceCommand(capturedWith);
    await programWith.parseAsync([
      'node', 'pd', 'internalization', 'run-once',
      '--no-enqueue-next', '--workspace', '/tmp/test',
    ]);

    const capturedWithout: Record<string, unknown> = {};
    const programWithout = buildRunOnceCommand(capturedWithout);
    await programWithout.parseAsync([
      'node', 'pd', 'internalization', 'run-once',
      '--workspace', '/tmp/test',
    ]);

    expect(capturedWith).not.toHaveProperty('noEnqueueNext');
    expect(capturedWithout).not.toHaveProperty('noEnqueueNext');
  });

  // PRI-1221 (cli-7): omitting --runner must leave opts.runner undefined so the
  // handler auto-discovers the next ready kind; an explicit --runner narrows.
  it('PRI-1221: without --runner, Commander leaves runner undefined (auto-discovery)', async () => {
    const captured: Record<string, unknown> = {};
    const program = buildRunOnceCommand(captured);
    await program.parseAsync(['node', 'pd', 'internalization', 'run-once', '--workspace', '/tmp/test']);
    expect(captured.runner).toBeUndefined();
  });

  it('PRI-1221: with --runner philosopher, Commander sets runner=philosopher', async () => {
    const captured: Record<string, unknown> = {};
    const program = buildRunOnceCommand(captured);
    await program.parseAsync(['node', 'pd', 'internalization', 'run-once', '--runner', 'philosopher', '--workspace', '/tmp/test']);
    expect(captured.runner).toBe('philosopher');
  });
});

// === PRI-1221: handler auto-discovery default (no --runner) ===
// Before the fix, omitting --runner silently inspected only dreamer tasks, so a
// manual formation chain stalled once dreamer finished (philosopher/scribe ready
// tasks were filtered out). These prove the handler now discovers the next ready
// task of ANY kind, while an explicit --runner still narrows to that kind.
describe('PRI-1221: run-once auto-discovery when --runner omitted', () => {
  let consoleLogSpy: ReturnType<typeof vi.spyOn>;
  let consoleErrorSpy: ReturnType<typeof vi.spyOn>;

  const SUPPORTED = new Set(['dreamer', 'philosopher', 'scribe', 'artificer', 'evaluator', 'rollout_reviewer', 'policy_refiner']);
  const idle = { decision: 'no_ready_tasks', inspectedCount: 0, reason: 'no_candidates' };

  beforeEach(() => {
    vi.clearAllMocks();
    process.exitCode = 0;
    consoleLogSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    process.exitCode = 0;
    consoleLogSpy.mockRestore();
    consoleErrorSpy.mockRestore();
  });

  it('no --runner: discovers a ready philosopher task and dispatches PhilosopherRunner', async () => {
    // dreamer idle, philosopher ready — the per-kind probe picks philosopher.
    mockWakeOnce.mockImplementation(async (kind?: string) =>
      kind === 'philosopher' ? { decision: 'would_lease', taskId: 'task-phil-auto', taskKind: 'philosopher' } : idle);
    mockRun.mockResolvedValue({
      status: 'succeeded',
      taskId: 'task-phil-auto',
      runId: 'run-phil-auto',
      artifactId: 'pi-art-phil-auto',
      resultRef: 'philosopher://run-phil-auto',
      contextHash: 'ctx-phil-auto',
      output: { taskId: 'task-phil-auto', sourceDreamerArtifactId: 'pi-art-dreamer', thesis: 'T', principleCandidate: { title: 'T', rationale: 'R', scope: 'S', confidence: 0.9 }, risks: [], generatedAt: new Date().toISOString() },
      attemptCount: 1,
    });

    await handleRuntimeInternalizationRunOnce({ workspace: WS, runtime: 'test-double', allowTestDouble: true, json: true });

    const PhilosopherRunnerMock = vi.mocked(await import('@principles/core/runtime').then(m => m.PhilosopherRunner));
    expect(PhilosopherRunnerMock).toHaveBeenCalled();
    expect(mockRun).toHaveBeenCalledWith('task-phil-auto');
    // Per-kind probe: never kind-agnostic, only supported peer kinds. Under
    // test-double runtime no candidate filter is attached (second arg undefined).
    expect(mockWakeOnce).not.toHaveBeenCalledWith();
    expect(mockWakeOnce).toHaveBeenCalledWith('dreamer', undefined);
    expect(mockWakeOnce).toHaveBeenCalledWith('philosopher', undefined);
    const output = JSON.parse(consoleLogSpy.mock.calls[0][0]);
    expect(output.runnerKind).toBe('philosopher');
    expect(output.taskKind).toBe('philosopher');
  });

  it('no --runner: discovers a ready scribe task and dispatches ScribeRunner', async () => {
    mockWakeOnce.mockImplementation(async (kind?: string) =>
      kind === 'scribe' ? { decision: 'would_lease', taskId: 'task-scribe-auto', taskKind: 'scribe' } : idle);
    mockRun.mockResolvedValue({
      status: 'succeeded',
      taskId: 'task-scribe-auto',
      runId: 'run-scribe-auto',
      artifactId: 'pi-art-scribe-auto',
      resultRef: 'scribe://run-scribe-auto',
      contextHash: 'ctx-scribe-auto',
      output: { taskId: 'task-scribe-auto', sourcePhilosopherArtifactId: 'pi-art-phil', principleDraft: { title: 'T', statement: 'S', rationale: 'R', applicability: [], antiPatterns: [], confidence: 0.9 }, sourceTrace: { philosopherArtifactId: 'pi-art-phil' }, risks: [], generatedAt: new Date().toISOString() },
      attemptCount: 1,
    });

    await handleRuntimeInternalizationRunOnce({ workspace: WS, runtime: 'test-double', allowTestDouble: true, json: true });

    const ScribeRunnerMock = vi.mocked(await import('@principles/core/runtime').then(m => m.ScribeRunner));
    expect(ScribeRunnerMock).toHaveBeenCalled();
    expect(mockRun).toHaveBeenCalledWith('task-scribe-auto');
    const output = JSON.parse(consoleLogSpy.mock.calls[0][0]);
    expect(output.runnerKind).toBe('scribe');
    expect(output.taskKind).toBe('scribe');
  });

  it('no --runner: probe only queries supported peer kinds, never a diagnostician stage (P1 shadowing)', async () => {
    // A diag_rootcause task may be the oldest candidate. The kind-agnostic
    // wakeOnce() domain includes diag stages, which run-once cannot dispatch —
    // selecting one would no-op (no_runner_implemented, exit 0) and shadow a
    // ready peer task. Per-kind probing must restrict every query to a supported
    // peer kind. Here dreamer/philosopher are idle and scribe is ready.
    mockWakeOnce.mockImplementation(async (kind?: string) =>
      kind === 'scribe' ? { decision: 'would_lease', taskId: 'task-scribe-shadow', taskKind: 'scribe' } : idle);
    mockRun.mockResolvedValue({
      status: 'succeeded',
      taskId: 'task-scribe-shadow',
      runId: 'run-scribe-shadow',
      artifactId: 'pi-art-scribe-shadow',
      resultRef: 'scribe://run-scribe-shadow',
      contextHash: 'ctx',
      output: { taskId: 'task-scribe-shadow', sourcePhilosopherArtifactId: 'pi-art-phil', principleDraft: { title: 'T', statement: 'S', rationale: 'R', applicability: [], antiPatterns: [], confidence: 0.9 }, sourceTrace: { philosopherArtifactId: 'pi-art-phil' }, risks: [], generatedAt: new Date().toISOString() },
      attemptCount: 1,
    });

    await handleRuntimeInternalizationRunOnce({ workspace: WS, runtime: 'test-double', allowTestDouble: true, json: true });

    expect(mockWakeOnce).not.toHaveBeenCalledWith();
    for (const [kind] of mockWakeOnce.mock.calls) {
      expect(SUPPORTED.has(kind)).toBe(true);
    }
    const output = JSON.parse(consoleLogSpy.mock.calls[0][0]);
    expect(output.runnerKind).toBe('scribe');
    expect(output.skipReason).toBeUndefined();
    expect(process.exitCode).toBe(0);
  });

  it('no --runner: probe failure degrades observably to dreamer (rc-9)', async () => {
    // The probe's first wakeOnce throws; the handler must note the fallback on
    // stderr and still dispatch dreamer (the legacy default), not crash.
    let calls = 0;
    mockWakeOnce.mockImplementation(async () => {
      calls += 1;
      if (calls === 1) throw new Error('probe store unavailable');
      return { decision: 'would_lease', taskId: 'task-dreamer-fb', taskKind: 'dreamer' };
    });
    mockRun.mockResolvedValue({
      status: 'succeeded',
      taskId: 'task-dreamer-fb',
      runId: 'run-dreamer-fb',
      artifactId: 'pi-art-dreamer-fb',
      resultRef: 'dreamer://run-dreamer-fb',
      contextHash: 'ctx',
      output: { valid: true, taskId: 'task-dreamer-fb', candidates: VALID_DREAMER_CANDIDATES, contextRefs: [], generatedAt: new Date().toISOString() },
      attemptCount: 1,
    });

    await handleRuntimeInternalizationRunOnce({ workspace: WS, runtime: 'test-double', allowTestDouble: true, json: true });

    const stderr = consoleErrorSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(stderr).toContain('auto-discovery probe failed');
    expect(stderr).toContain('falling back to dreamer');
    expect(mockRun).toHaveBeenCalledWith('task-dreamer-fb');
    const output = JSON.parse(consoleLogSpy.mock.calls[0][0]);
    expect(output.runnerKind).toBe('dreamer');
  });

  it('explicit --runner dreamer still narrows to dreamer (no auto-discovery probe)', async () => {
    mockWakeOnce.mockResolvedValue({ decision: 'would_lease', taskId: 'task-dreamer-narrow', taskKind: 'dreamer' });
    mockRun.mockResolvedValue({
      status: 'succeeded',
      taskId: 'task-dreamer-narrow',
      runId: 'run-dreamer-narrow',
      artifactId: 'pi-art-dreamer-narrow',
      resultRef: 'dreamer://run-dreamer-narrow',
      contextHash: 'ctx',
      output: { valid: true, taskId: 'task-dreamer-narrow', candidates: VALID_DREAMER_CANDIDATES, contextRefs: [], generatedAt: new Date().toISOString() },
      attemptCount: 1,
    });

    await handleRuntimeInternalizationRunOnce({ workspace: WS, runner: 'dreamer', runtime: 'test-double', allowTestDouble: true, json: true });

    // Explicit --runner dreamer: no auto-discovery probe, no candidate filter.
    expect(mockWakeOnce).toHaveBeenCalledWith('dreamer', undefined);
    expect(mockWakeOnce).not.toHaveBeenCalledWith();
    expect(mockWakeOnce).not.toHaveBeenCalledWith('philosopher');
    const output = JSON.parse(consoleLogSpy.mock.calls[0][0]);
    expect(output.runnerKind).toBe('dreamer');
  });

  it('explicit --runner with filtered_out: surfaces a next action pointing to auto-select', async () => {
    mockWakeOnce.mockResolvedValue({ decision: 'no_ready_tasks', inspectedCount: 5, reason: 'filtered_out' });

    await handleRuntimeInternalizationRunOnce({ workspace: WS, runner: 'dreamer', runtime: 'test-double', allowTestDouble: true, json: true });

    const output = JSON.parse(consoleLogSpy.mock.calls[0][0]);
    expect(output.decision).toBe('no_ready_tasks');
    expect(output.reason).toBe('filtered_out');
    expect(output.nextAction).toContain('Omit --runner');
    expect(process.exitCode).toBe(1);
  });

  it('no --runner with filtered_out: no misleading "omit --runner" hint (auto mode already considered every kind)', async () => {
    // Auto mode: the probe finds nothing ready, dispatch dreamer returns
    // filtered_out because other-kind candidates exist. The hint must NOT tell
    // the operator to omit a --runner they never passed.
    mockWakeOnce.mockResolvedValue({ decision: 'no_ready_tasks', inspectedCount: 0, reason: 'filtered_out' });

    await handleRuntimeInternalizationRunOnce({ workspace: WS, runtime: 'test-double', allowTestDouble: true, json: true });

    const output = JSON.parse(consoleLogSpy.mock.calls[0][0]);
    expect(output.reason).toBe('filtered_out');
    expect(output.nextAction ?? '').not.toContain('Omit --runner');
  });

  it('no --runner: a ready Code Rule artificer task does NOT shadow a ready prompt task of the SAME kind (CodeRabbit r2)', async () => {
    // Candidate-level exclusion: the CLI passes a skipCandidate filter to BOTH
    // the discovery probe and the dispatch wake. The emulated wakeOnce applies
    // it like the real orchestrator: candidate A (code_tool_hook) is excluded,
    // so candidate B (prompt) behind it is selected and dispatched.
    const idle = { decision: 'no_ready_tasks', inspectedCount: 0, reason: 'no_candidates' };
    type SkipOpt = { skipCandidate?: (piTask: { taskKind: string; channel: string }) => boolean };
    mockWakeOnce.mockImplementation(async (kind?: string, options?: SkipOpt) => {
      if (kind !== 'artificer') return idle;
      const candidates = [
        { taskId: 'task-code-rule-A', channel: 'code_tool_hook' },
        { taskId: 'task-artificer-prompt-B', channel: 'prompt' },
      ];
      for (const c of candidates) {
        if (options?.skipCandidate?.({ taskKind: 'artificer', channel: c.channel })) continue;
        return { decision: 'would_lease', taskId: c.taskId, taskKind: kind };
      }
      return { decision: 'no_ready_tasks', inspectedCount: candidates.length, reason: 'all_skipped_by_caller' };
    });
    // The dispatch gate re-reads the SELECTED task (B, prompt channel) — accepted.
    mockGetTask.mockResolvedValue({
      taskId: 'task-artificer-prompt-B',
      taskKind: 'artificer',
      status: 'ready',
      diagnosticJson: JSON.stringify({ channel: 'prompt', dependencyTaskIds: [] }),
    });
    mockRun.mockResolvedValue({
      status: 'succeeded',
      taskId: 'task-artificer-prompt-B',
      runId: 'run-artificer-prompt-B',
      artifactId: 'pi-art-artificer-prompt-B',
      resultRef: 'artificer://run-artificer-prompt-B',
      contextHash: 'ctx-artificer-prompt-B',
      output: {
        taskId: 'task-artificer-prompt-B',
        sourceScribeArtifactId: 'pi-art-scribe-001',
        implementationPlan: { summary: 'S', targetSurface: 'src/*.ts', changes: [], tests: [], rolloutNotes: [], confidence: 0.8 },
        sourceTrace: { scribeArtifactId: 'pi-art-scribe-001' },
        risks: [],
        generatedAt: new Date().toISOString(),
      },
      attemptCount: 1,
    });

    await handleRuntimeInternalizationRunOnce({ workspace: WS, runtime: 'config', json: true });

    // B was dispatched; A was never run.
    expect(mockRun).toHaveBeenCalledWith('task-artificer-prompt-B');
    expect(mockRun).not.toHaveBeenCalledWith('task-code-rule-A');
    const output = JSON.parse(consoleLogSpy.mock.calls[0][0]);
    expect(output.runnerKind).toBe('artificer');
    expect(output.taskId).toBe('task-artificer-prompt-B');
    // The SAME filter reached the dispatch wake (re-confirmation cannot re-select A).
    const artificerCalls = mockWakeOnce.mock.calls.filter((c) => c[0] === 'artificer');
    expect(artificerCalls.length).toBeGreaterThanOrEqual(2);
    for (const call of artificerCalls) {
      expect(typeof (call[1] as SkipOpt | undefined)?.skipCandidate).toBe('function');
    }
  });

  it('no --runner: an artificer kind with ONLY Code Rule candidates is skipped observably and discovery continues (CodeRabbit r2)', async () => {
    // All artificer candidates excluded → the probe reports all_skipped_by_caller,
    // the handler surfaces it on stderr (rc-9) and keeps probing later kinds;
    // with nothing else ready the dreamer fallback honestly reports no_ready_tasks.
    const idle = { decision: 'no_ready_tasks', inspectedCount: 0, reason: 'no_candidates' };
    type SkipOpt = { skipCandidate?: (piTask: { taskKind: string; channel: string }) => boolean };
    mockWakeOnce.mockImplementation(async (kind?: string, options?: SkipOpt) => {
      if (kind !== 'artificer') return idle;
      const candidates = [{ taskId: 'task-code-rule-A', channel: 'code_tool_hook' }];
      for (const c of candidates) {
        if (options?.skipCandidate?.({ taskKind: 'artificer', channel: c.channel })) continue;
        return { decision: 'would_lease', taskId: c.taskId, taskKind: kind };
      }
      return { decision: 'no_ready_tasks', inspectedCount: candidates.length, reason: 'all_skipped_by_caller' };
    });

    await handleRuntimeInternalizationRunOnce({ workspace: WS, runtime: 'config', json: true });

    // Discovery continued past artificer — every supported kind was probed.
    expect(mockWakeOnce).toHaveBeenCalledWith('dreamer', expect.objectContaining({ skipCandidate: expect.any(Function) }));
    expect(mockWakeOnce).toHaveBeenCalledWith('philosopher', expect.objectContaining({ skipCandidate: expect.any(Function) }));
    expect(mockWakeOnce).toHaveBeenCalledWith('scribe', expect.objectContaining({ skipCandidate: expect.any(Function) }));
    expect(mockWakeOnce).toHaveBeenCalledWith('artificer', expect.objectContaining({ skipCandidate: expect.any(Function) }));
    expect(mockWakeOnce).toHaveBeenCalledWith('evaluator', expect.objectContaining({ skipCandidate: expect.any(Function) }));
    expect(mockWakeOnce).toHaveBeenCalledWith('rollout_reviewer', expect.objectContaining({ skipCandidate: expect.any(Function) }));
    expect(mockRun).not.toHaveBeenCalledWith('task-code-rule-A');
    const stderr = consoleErrorSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(stderr).toContain('auto-discovery');
    expect(stderr).toContain('none executable by run-once');
    const output = JSON.parse(consoleLogSpy.mock.calls[0][0]);
    expect(output.runnerKind).toBe('dreamer');
    expect(output.decision).toBe('no_ready_tasks');
    // no_ready_tasks is a designed non-zero exit (nothing dispatchable was found).
    expect(process.exitCode).toBe(1);
  });

  it('no --runner under test-double: NO candidate filter is passed (any channel executable)', async () => {
    // test-double runtimes may execute every Artificer channel, so the CLI must
    // not restrict selection — the wake is called WITHOUT skipCandidate.
    const idle = { decision: 'no_ready_tasks', inspectedCount: 0, reason: 'no_candidates' };
    mockWakeOnce.mockImplementation(async (kind?: string, options?: unknown) => {
      if (kind === 'artificer') {
        expect(options).toBeUndefined();
        return { decision: 'would_lease', taskId: 'task-artificer-td', taskKind: 'artificer' };
      }
      return idle;
    });
    mockRun.mockResolvedValue({
      status: 'succeeded',
      taskId: 'task-artificer-td',
      runId: 'run-artificer-td',
      artifactId: 'pi-art-artificer-td',
      resultRef: 'artificer://run-artificer-td',
      contextHash: 'ctx-artificer-td',
      output: {
        taskId: 'task-artificer-td',
        sourceScribeArtifactId: 'pi-art-scribe-001',
        implementationPlan: { summary: 'S', targetSurface: 'src/*.ts', changes: [], tests: [], rolloutNotes: [], confidence: 0.8 },
        sourceTrace: { scribeArtifactId: 'pi-art-scribe-001' },
        risks: [],
        generatedAt: new Date().toISOString(),
      },
      attemptCount: 1,
    });

    await handleRuntimeInternalizationRunOnce({ workspace: WS, runtime: 'test-double', allowTestDouble: true, json: true });

    expect(mockRun).toHaveBeenCalledWith('task-artificer-td');
    const output = JSON.parse(consoleLogSpy.mock.calls[0][0]);
    expect(output.runnerKind).toBe('artificer');
    expect(output.taskId).toBe('task-artificer-td');
  });
});

