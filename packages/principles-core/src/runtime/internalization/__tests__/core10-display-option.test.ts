// CORE-10 (SPEC-PD-LAB-CORE-10-v0.2 §4.1/§4.2): the E-stage runners
// (DiagRootCauseRunner / DiagDistillerRunner) honor the constructor-level
// `coreGrounding` option exactly like Dreamer/Philosopher/Scribe already did.
// Production behavior is unchanged: no option keeps the production axiom
// block; an E-suppressing arm build passes false and the final model request
// (verified through the real runtimeAdapter.startRun boundary) no longer
// carries the block. The retired `internalization_core_grounding` FLAG is not
// revived — this is the option the base resolver always carried.
import { describe, expect, it, vi } from 'vitest';
import { DiagRootCauseRunner } from '../diag-rootcause-runner.js';
import type { DiagRootCauseRunnerDeps } from '../diag-rootcause-runner.js';
import { DiagDistillerRunner } from '../diag-distiller-runner.js';
import type { DiagDistillerRunnerDeps } from '../diag-distiller-runner.js';
import { DefaultDiagRootCauseValidator } from '../../diagnostician/diag-rootcause-output.js';
import type { DiagRootCauseOutputV1 } from '../../diagnostician/diag-rootcause-output.js';
import { DefaultDiagDistillerValidator } from '../../diagnostician/diag-distiller-output.js';
import type { DiagDistillerOutputV1 } from '../../diagnostician/diag-distiller-output.js';
import { MemoryPIArtifactStore } from '../pi-artifact-store.js';
import { fencedStateManager as fenced, installPIArtifactCommitMock } from '../../__tests__/fixtures/fenced-state-manager.js';
import { MOCK_ROOT_CAUSE_OUTPUTS, MOCK_DISTILLER_OUTPUTS } from '../../adapter/split-pipeline-fixtures.js';
import type { RunHandle, RunStatus } from '../../runtime-protocol.js';
import type { TaskRecord } from '../../task-status.js';
import { createPITaskDiagnosticJson } from '../pitask-metadata.js';

const OWNER = 'core10-owner';
const RUNTIME_KIND = 'test-double';
const ROOTCAUSE_TASK_ID = 'diag_rootcause-core10';
const DISTILLER_TASK_ID = 'diag_distiller-core10';
const ROOTCAUSE_ARTIFACT_ID = 'pi-art-core10-rc';

let lastSystemPrompt = '';

function makeTask(taskId: string, taskKind: string, dependencyTaskIds: string[] = []): TaskRecord {
  return {
    taskId,
    taskKind,
    status: 'pending',
    attemptCount: 0,
    maxAttempts: 3,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    diagnosticJson: createPITaskDiagnosticJson({
      dependencyTaskIds,
      channel: 'prompt',
      timeoutMs: 300_000,
      inputArtifactRefs: [],
      outputArtifactRefs: [],
    }),
  };
}

function makeRootCauseOutput(): DiagRootCauseOutputV1 {
  return { ...MOCK_ROOT_CAUSE_OUTPUTS.R6, diagnosisId: 'diag-core10', taskId: ROOTCAUSE_TASK_ID };
}

function makeDistillerOutput(): DiagDistillerOutputV1 {
  return { ...MOCK_DISTILLER_OUTPUTS.R6, taskId: DISTILLER_TASK_ID, sourceRootCauseArtifactId: ROOTCAUSE_ARTIFACT_ID };
}

function makeContextPayload() {
  return {
    sourceRefs: ['ref-1', 'ref-2', 'owner_reported:cli'],
    conversationWindow: [],
    trajectorySummary: '',
    painSignal: { painId: 'pain-core10', painType: 'tool_failure', source: 'test', reason: 'synthetic', score: 70 },
  };
}

function makeMockStateManager(tasks: TaskRecord[]) {
  const byId = new Map(tasks.map((t) => [t.taskId, t]));
  return fenced({
    acquireLease: vi.fn().mockImplementation((params: { taskId: string }) => Promise.resolve(byId.get(params.taskId))),
    getTask: vi.fn().mockImplementation((id: string) => Promise.resolve(byId.get(id))),
    getRunsByTask: vi.fn().mockImplementation((taskId: string) => Promise.resolve([{ runId: `run-${taskId}`, taskId }])),
    getValidRunsByTaskTolerant: vi.fn().mockImplementation((taskId: string) =>
      Promise.resolve({ runs: [{ runId: `run-${taskId}`, taskId }], degradedRuns: [] })),
    updateRunOutput: vi.fn().mockResolvedValue(undefined),
    runStore: { updateRun: vi.fn().mockResolvedValue(undefined) },
    markTaskSucceeded: vi.fn().mockResolvedValue(undefined),
    markTaskFailed: vi.fn().mockResolvedValue(undefined),
    markTaskRetryWait: vi.fn().mockResolvedValue(undefined),
    getRetryPolicy: vi.fn().mockReturnValue({ shouldRetry: () => false }),
    createTask: vi.fn().mockImplementation((record: Omit<TaskRecord, 'createdAt' | 'updatedAt'>) => {
      const task: TaskRecord = { ...record, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
      byId.set(task.taskId, task);
      return Promise.resolve(task);
    }),
  });
}

function makeRuntimeAdapter() {
  return {
    kind: vi.fn().mockReturnValue(RUNTIME_KIND),
    getCapabilities: vi.fn(),
    healthCheck: vi.fn(),
    startRun: vi.fn().mockImplementation(async (input: { systemPrompt?: string }) => {
      lastSystemPrompt = input.systemPrompt ?? '';
      const handle: RunHandle = { runId: 'run-core10', runtimeKind: RUNTIME_KIND, startedAt: new Date().toISOString() };
      return handle;
    }),
    pollRun: vi.fn().mockImplementation((): Promise<RunStatus> => Promise.resolve({ status: 'succeeded', runId: 'run-core10' })),
    fetchOutput: vi.fn(),
    cancelRun: vi.fn().mockResolvedValue(undefined),
    fetchArtifacts: vi.fn(),
  };
}

function makeEventEmitter() {
  return { emitTelemetry: vi.fn(), on: vi.fn(), emit: vi.fn() };
}

async function runRootCause(coreGrounding: boolean | undefined): Promise<string> {
  lastSystemPrompt = '';
  const stateManager = makeMockStateManager([makeTask(ROOTCAUSE_TASK_ID, 'diag_rootcause')]);
  const runtimeAdapter = makeRuntimeAdapter();
  runtimeAdapter.fetchOutput.mockResolvedValue({ payload: makeRootCauseOutput() });
  const deps: DiagRootCauseRunnerDeps = {
    stateManager,
    runtimeAdapter,
    eventEmitter: makeEventEmitter(),
    artifactStore: new MemoryPIArtifactStore(),
    validator: new DefaultDiagRootCauseValidator(),
    contextAssembler: { assemble: vi.fn().mockResolvedValue(makeContextPayload()) },
  };
  installPIArtifactCommitMock(stateManager, deps.artifactStore);
  const runner = new DiagRootCauseRunner(deps, {
    owner: OWNER, runtimeKind: RUNTIME_KIND, pollIntervalMs: 10, timeoutMs: 1000,
    ...(coreGrounding === undefined ? {} : { coreGrounding }),
  });
  const result = await runner.run(ROOTCAUSE_TASK_ID);
  expect(result.status).toBe('succeeded');
  return lastSystemPrompt;
}

describe('CORE-10 §4.2 — E-stage runners honor the coreGrounding option at the final model request', () => {
  it('DiagRootCauseRunner: default keeps the production axiom block; false removes it', async () => {
    const productionPrompt = await runRootCause(undefined);
    expect(productionPrompt).toContain('PHASE 3.5');
    expect(productionPrompt).toContain('T-01');

    const suppressedPrompt = await runRootCause(false);
    expect(suppressedPrompt).not.toContain('PHASE 3.5');
    expect(suppressedPrompt).not.toContain('T-01');
    expect(suppressedPrompt.length).toBeGreaterThan(0);
  });

  it('DiagDistillerRunner: default keeps CORE AXIOMS; false removes them from the final request', async () => {
    const runDistiller = async (coreGrounding: boolean | undefined): Promise<string> => {
      lastSystemPrompt = '';
      const artifactStore = new MemoryPIArtifactStore();
      await artifactStore.upsertArtifact({
        artifactId: ROOTCAUSE_ARTIFACT_ID,
        sourceTaskId: ROOTCAUSE_TASK_ID,
        artifactKind: 'principle',
        contentJson: JSON.stringify(makeRootCauseOutput()),
        lineageArtifactIds: [], validationStatus: 'validated', updatedAt: new Date().toISOString(),
        createdAt: new Date().toISOString(),
      });
      const stateManager = makeMockStateManager([
        makeTask(DISTILLER_TASK_ID, 'diag_distiller', [ROOTCAUSE_TASK_ID]),
        { ...makeTask(ROOTCAUSE_TASK_ID, 'diag_rootcause'), status: 'succeeded' },
      ]);
      const runtimeAdapter = makeRuntimeAdapter();
      runtimeAdapter.fetchOutput.mockResolvedValue({ payload: makeDistillerOutput() });
      const deps: DiagDistillerRunnerDeps = {
        stateManager, runtimeAdapter, eventEmitter: makeEventEmitter(), artifactStore,
        validator: new DefaultDiagDistillerValidator(),
      };
      installPIArtifactCommitMock(stateManager, deps.artifactStore);
      const runner = new DiagDistillerRunner(deps, {
        owner: OWNER, runtimeKind: RUNTIME_KIND, pollIntervalMs: 10, timeoutMs: 1000,
        ...(coreGrounding === undefined ? {} : { coreGrounding }),
      });
      const result = await runner.run(DISTILLER_TASK_ID);
      expect(result.status).toBe('succeeded');
      return lastSystemPrompt;
    };

    const productionPrompt = await runDistiller(undefined);
    expect(productionPrompt).toContain('CORE AXIOMS:');
    expect(productionPrompt).toContain('T-10');

    const suppressedPrompt = await runDistiller(false);
    expect(suppressedPrompt).not.toContain('CORE AXIOMS:');
    expect(suppressedPrompt).not.toContain('T-1');
    expect(suppressedPrompt.length).toBeGreaterThan(0);
  });
});
