/**
 * ERR-067 fix: SplitDiagnosticianRunner retry chain tests.
 *
 * Verifies that when a sub-runner returns `retried`, the orchestrator
 * waits for backoff and re-runs the stage instead of treating it as failure.
 *
 * ERR entries considered:
 *   - ERR-067: Orchestrator treats `retried` status as failure
 *   - ERR-009: Required fields must fail loud
 *   - ERR-015: Retry/repair loops must distinguish current/next/recorded state
 */
import { describe, it, expect, vi, type Mock } from 'vitest';
import type { PeerRunnerResult } from '../../runner/peer-runner-types.js';
import type { DiagRootCauseOutputV1 } from '../../diagnostician/diag-rootcause-output.js';
import type { DiagDistillerOutputV1 } from '../../diagnostician/diag-distiller-output.js';
import type { DiagnosticianOutputV2 } from '../../diagnostician-output.js';
import { SplitDiagnosticianRunner } from '../split-diagnostician-runner.js';
import { PDRuntimeError } from '../../error-categories.js';
import type { TaskRecord } from '../../task-status.js';
import { fencedStateManager as fenced } from '../../__tests__/fixtures/fenced-state-manager.js';
import type { RetryPolicy } from '../../store/lifecycle/retry-policy.js';

// ── Fixtures ──────────────────────────────────────────────────────────────────

const PARENT_TASK_ID = 'diagnosis_pain-err067';
const STAGE_A_TASK_ID = `diag_rootcause-${PARENT_TASK_ID}`;
const STAGE_B_TASK_ID = `diag_distiller-${PARENT_TASK_ID}`;
const STAGE_C_TASK_ID = `diag_router-${PARENT_TASK_ID}`;

function makeTask(taskId: string, overrides: Partial<TaskRecord> = {}): TaskRecord {
  return {
    taskId,
    taskKind: 'diag_rootcause',
    status: 'pending',
    attemptCount: 0,
    maxAttempts: 3,
    inputRef: PARENT_TASK_ID,
    diagnosticJson: '{}',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ...overrides,
  };
}

function makeSucceededResult<T>(taskId: string): PeerRunnerResult<T> {
  return { status: 'succeeded', taskId, attemptCount: 1 };
}

function makeRetriedResult<T>(taskId: string, failureReason: string): PeerRunnerResult<T> {
  return { status: 'retried', taskId, errorCategory: 'output_invalid', failureReason, attemptCount: 1 };
}

function makeFailedResult<T>(taskId: string, failureReason: string): PeerRunnerResult<T> {
  return { status: 'failed', taskId, errorCategory: 'output_invalid', failureReason, attemptCount: 3 };
}

// ── Mock factories ────────────────────────────────────────────────────────────

function makeMockStateManager(tasks: Record<string, TaskRecord> = {}) {
  return fenced({
    getTask: vi.fn().mockImplementation((id: string) => {
      return Promise.resolve(tasks[id] ?? null);
    }),
    createTask: vi.fn().mockImplementation((record: Omit<TaskRecord, 'createdAt' | 'updatedAt'>) => {
      const task: TaskRecord = {
        ...record,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      tasks[record.taskId] = task;
      return Promise.resolve(task);
    }),
    updateTask: vi.fn().mockImplementation((taskId: string, patch: Partial<TaskRecord>) => {
      if (tasks[taskId]) {
        Object.assign(tasks[taskId], patch);
      }
      return Promise.resolve(true);
    }),
    markTaskSucceeded: vi.fn().mockImplementation((taskId: string, resultRef?: string) => {
      if (tasks[taskId]) {
        Object.assign(tasks[taskId], { status: 'succeeded', leaseOwner: undefined, resultRef: resultRef ?? null });
      }
      return Promise.resolve(undefined);
    }),
    markTaskFailed: vi.fn().mockImplementation((taskId: string, lastError: string) => {
      if (tasks[taskId]) {
        Object.assign(tasks[taskId], { status: 'failed', leaseOwner: undefined, lastError });
      }
      return Promise.resolve(undefined);
    }),
    markTaskRetryWait: vi.fn().mockImplementation((taskId: string, lastError: string) => {
      if (tasks[taskId]) {
        Object.assign(tasks[taskId], { status: 'retry_wait', leaseOwner: undefined, lastError });
      }
      return Promise.resolve(undefined);
    }),
    renewLease: vi.fn().mockResolvedValue(undefined),
    getRetryPolicy: vi.fn().mockReturnValue({
      shouldRetry: () => true,
      calculateBackoff: () => 10, // 10ms for fast tests
      markRetryWait: vi.fn().mockResolvedValue({ taskId: '', errorCategory: 'output_invalid' }),
      markFailed: vi.fn().mockResolvedValue({ taskId: '', errorCategory: 'output_invalid' }),
    } satisfies RetryPolicy),
    getRunsByTask: vi.fn().mockResolvedValue([]),
    acquireLease: vi.fn().mockImplementation((params: { taskId: string; owner?: string }) => {
      let task = tasks[params.taskId];
      // In production the bridge creates the parent diagnosis task before the
      // orchestrator runs. Mirror that so ownership is observable at commit
      // time (SPEC-PD-PIPELINE-RELIABILITY-AND-EFFICIENCY-001 §5.3).
      if (!task) {
        task = makeTask(params.taskId, { taskKind: 'diagnostician', status: 'pending' });
        tasks[params.taskId] = task;
      }
      // PRI-818 review (818-3): mirror DefaultLeaseManager faithfully — only
      // pending/retry_wait may be leased. A permissive mock here previously
      // hid that the cache-reject rerun dead-ends on a `succeeded` task.
      if (task.status !== 'pending' && task.status !== 'retry_wait') {
        return Promise.reject(
          new PDRuntimeError('lease_conflict', `Task ${params.taskId} is ${task.status}, expected pending/retry_wait`),
        );
      }
      // SPEC-PD-PIPELINE-RELIABILITY-AND-EFFICIENCY-001 §5.3: the parent's
      // ownership must be observable so the commit-time fence can verify it.
      Object.assign(task, {
        status: 'leased',
        leaseOwner: params.owner ?? 'test-owner',
        leaseExpiresAt: new Date(Date.now() + 60_000).toISOString(),
      });
      return Promise.resolve(task);
    }),
  });
}

function makeMockRunner<T>() {
  const mock: { run: Mock; runWithDeadline: Mock } = {
    run: vi.fn().mockResolvedValue(makeSucceededResult<T>('')),
    runWithDeadline: vi.fn(),
  };
  // SPEC §5.3: stage sub-runners are driven through the deadline-aware entry
  // point; the double delegates so existing `run` expectations still hold.
  mock.runWithDeadline.mockImplementation((taskId: string) => mock.run(taskId));
  return mock;
}

/** Per-stage runner mocks, keyed the way SplitDiagnosticianRunner consumes them. */
interface StageRunners {
  rootCauseRunner: { run: Mock; runWithDeadline: Mock };
  distillerRunner: { run: Mock; runWithDeadline: Mock };
  routerRunner: { run: Mock; runWithDeadline: Mock };
}

function makeMockCommitter() {
  return {
    commit: vi.fn().mockResolvedValue({ commitId: 'commit-1', artifactId: 'art-1' } as const),
  };
}

// ── Tests ─────────────────────────────────────────────────────────────────────

describe('ERR-067: SplitDiagnosticianRunner retry chain', () => {
  // ERR-067 regression (PRI-888 parameterized): one scenario per stage — the
  // target stage returns `retried` once, then succeeds; the orchestrator must
  // re-run it (run called twice) instead of treating `retried` as failure.
  it.each([
    {
      stage: 'A',
      stageRunnerKey: 'rootCauseRunner',
      taskId: STAGE_A_TASK_ID,
      seed: (runners: StageRunners) => {
        // Stage A is first: nothing precedes it.
        runners.rootCauseRunner.run
          .mockResolvedValueOnce(makeRetriedResult<DiagRootCauseOutputV1>(STAGE_A_TASK_ID, 'Schema validation failed'))
          .mockResolvedValueOnce(makeSucceededResult<DiagRootCauseOutputV1>(STAGE_A_TASK_ID));
      },
    },
    {
      stage: 'B',
      stageRunnerKey: 'distillerRunner',
      taskId: STAGE_B_TASK_ID,
      seed: (runners: StageRunners) => {
        runners.rootCauseRunner.run.mockResolvedValue(makeSucceededResult<DiagRootCauseOutputV1>(STAGE_A_TASK_ID));
        runners.distillerRunner.run
          .mockResolvedValueOnce(makeRetriedResult<DiagDistillerOutputV1>(STAGE_B_TASK_ID, 'Schema validation failed'))
          .mockResolvedValueOnce(makeSucceededResult<DiagDistillerOutputV1>(STAGE_B_TASK_ID));
      },
    },
    {
      stage: 'C',
      stageRunnerKey: 'routerRunner',
      taskId: STAGE_C_TASK_ID,
      seed: (runners: StageRunners) => {
        runners.rootCauseRunner.run.mockResolvedValue(makeSucceededResult<DiagRootCauseOutputV1>(STAGE_A_TASK_ID));
        runners.distillerRunner.run.mockResolvedValue(makeSucceededResult<DiagDistillerOutputV1>(STAGE_B_TASK_ID));
        runners.routerRunner.run
          .mockResolvedValueOnce(makeRetriedResult<DiagnosticianOutputV2>(STAGE_C_TASK_ID, 'Schema validation failed'))
          .mockResolvedValueOnce(makeSucceededResult<DiagnosticianOutputV2>(STAGE_C_TASK_ID));
      },
    },
  ] as const)('should retry Stage $stage when sub-runner returns retried, then succeed', async ({ stageRunnerKey, seed }) => {
    const tasks: Record<string, TaskRecord> = {};
    const stateManager = makeMockStateManager(tasks);
    const runners: StageRunners = {
      rootCauseRunner: makeMockRunner<DiagRootCauseOutputV1>(),
      distillerRunner: makeMockRunner<DiagDistillerOutputV1>(),
      routerRunner: makeMockRunner<DiagnosticianOutputV2>(),
    };

    seed(runners);

    const runner = new SplitDiagnosticianRunner({
      rootCauseRunner: runners.rootCauseRunner as never,
      distillerRunner: runners.distillerRunner as never,
      routerRunner: runners.routerRunner as never,
      stateManager: stateManager,
      committer: makeMockCommitter(),
      perStageTimeoutMs: 30_000,
    });

    const result = await runner.run(PARENT_TASK_ID);

    expect(result.status).toBe('succeeded');
    expect(runners[stageRunnerKey].run).toHaveBeenCalledTimes(2);
  });

  it('should retry Stage A multiple times, then fail after max attempts', async () => {
    const tasks: Record<string, TaskRecord> = {};
    const stateManager = makeMockStateManager(tasks);
    const rootCauseRunner = makeMockRunner<DiagRootCauseOutputV1>();

    // Stage A: always returns retried (simulates persistent schema failure)
    rootCauseRunner.run.mockResolvedValue(
      makeRetriedResult<DiagRootCauseOutputV1>(STAGE_A_TASK_ID, 'Schema validation failed'),
    );

    const runner = new SplitDiagnosticianRunner({
      rootCauseRunner: rootCauseRunner as never,
      distillerRunner: makeMockRunner<DiagDistillerOutputV1>() as never,
      routerRunner: makeMockRunner<DiagnosticianOutputV2>() as never,
      stateManager: stateManager,
      committer: makeMockCommitter(),
      perStageTimeoutMs: 30_000,
    });

    const result = await runner.run(PARENT_TASK_ID);

    expect(result.status).toBe('failed');
    expect(rootCauseRunner.run.mock.calls.length).toBeGreaterThan(1);
  });

  it('should NOT reset attemptCount when transitioning retry_wait task to pending', async () => {
    const tasks: Record<string, TaskRecord> = {
      [STAGE_A_TASK_ID]: makeTask(STAGE_A_TASK_ID, {
        status: 'retry_wait',
        attemptCount: 2,
        lastError: 'output_invalid',
      }),
    };
    const stateManager = makeMockStateManager(tasks);
    const rootCauseRunner = makeMockRunner<DiagRootCauseOutputV1>();

    rootCauseRunner.run.mockResolvedValue(makeSucceededResult<DiagRootCauseOutputV1>(STAGE_A_TASK_ID));

    const runner = new SplitDiagnosticianRunner({
      rootCauseRunner: rootCauseRunner as never,
      distillerRunner: makeMockRunner<DiagDistillerOutputV1>() as never,
      routerRunner: makeMockRunner<DiagnosticianOutputV2>() as never,
      stateManager: stateManager,
      committer: makeMockCommitter(),
      perStageTimeoutMs: 30_000,
    });

    await runner.run(PARENT_TASK_ID);

    // Verify updateTask was called WITHOUT attemptCount: 0
    const updateCalls = vi.mocked(stateManager.updateTask).mock.calls;
    const stageAUpdate = updateCalls.find((c: unknown[]) => c[0] === STAGE_A_TASK_ID);
    if (stageAUpdate) {
      const patch = stageAUpdate[1] as Partial<TaskRecord>;
      expect(patch).not.toHaveProperty('attemptCount', 0);
    }
  });

  it('should return failed when sub-runner returns failed (not retried)', async () => {
    const tasks: Record<string, TaskRecord> = {};
    const stateManager = makeMockStateManager(tasks);
    const rootCauseRunner = makeMockRunner<DiagRootCauseOutputV1>();

    // Stage A: returns failed (not retried) — should not retry
    rootCauseRunner.run.mockResolvedValue(
      makeFailedResult<DiagRootCauseOutputV1>(STAGE_A_TASK_ID, 'Max attempts exceeded'),
    );

    const runner = new SplitDiagnosticianRunner({
      rootCauseRunner: rootCauseRunner as never,
      distillerRunner: makeMockRunner<DiagDistillerOutputV1>() as never,
      routerRunner: makeMockRunner<DiagnosticianOutputV2>() as never,
      stateManager: stateManager,
      committer: makeMockCommitter(),
      perStageTimeoutMs: 30_000,
    });

    const result = await runner.run(PARENT_TASK_ID);

    expect(result.status).toBe('failed');
    expect(rootCauseRunner.run).toHaveBeenCalledTimes(1);
  });

  // PRI-983 E2E recovery: a partial run can leave Stage A succeeded while a
  // later stage failed. Recovery must reuse Stage A instead of re-leasing a
  // `succeeded` task, which dead-ends the parent with lease_conflict.
  it('should reuse an already-succeeded Stage A instead of re-leasing it', async () => {
    const tasks: Record<string, TaskRecord> = {
      [PARENT_TASK_ID]: makeTask(PARENT_TASK_ID, { taskKind: 'diagnostician', status: 'pending' }),
      [STAGE_A_TASK_ID]: makeTask(STAGE_A_TASK_ID, { status: 'succeeded', attemptCount: 1 }),
      [STAGE_B_TASK_ID]: makeTask(STAGE_B_TASK_ID, {
        taskKind: 'diag_distiller',
        status: 'retry_wait',
        attemptCount: 1,
      }),
      [STAGE_C_TASK_ID]: makeTask(STAGE_C_TASK_ID, { taskKind: 'diag_router', status: 'pending' }),
    };
    const stateManager = makeMockStateManager(tasks);
    const rootCauseRunner = makeMockRunner<DiagRootCauseOutputV1>();
    const distillerRunner = makeMockRunner<DiagDistillerOutputV1>();
    const routerRunner = makeMockRunner<DiagnosticianOutputV2>();
    distillerRunner.run.mockResolvedValue(makeSucceededResult<DiagDistillerOutputV1>(STAGE_B_TASK_ID));
    routerRunner.run.mockResolvedValue(makeSucceededResult<DiagnosticianOutputV2>(STAGE_C_TASK_ID));

    const runner = new SplitDiagnosticianRunner({
      rootCauseRunner: rootCauseRunner as never,
      distillerRunner: distillerRunner as never,
      routerRunner: routerRunner as never,
      stateManager: stateManager,
      committer: makeMockCommitter(),
      perStageTimeoutMs: 30_000,
    });

    const result = await runner.run(PARENT_TASK_ID);

    expect(result.status).toBe('succeeded');
    expect(rootCauseRunner.run).not.toHaveBeenCalled();
    expect(distillerRunner.run).toHaveBeenCalledTimes(1);
    expect(routerRunner.run).toHaveBeenCalledTimes(1);
  });
});

// ── Bug-N fix: parent task lease acquisition ─────────────────────────────────
//
// Bug-N: SplitDiagnosticianRunner marked parent task succeeded but had no
// corresponding run record (8 diagnosis_manual_* tasks hit this in production).
// Fix: call acquireLease on the parent task at the start of run() so the
// runs table has a record to update when markTaskSucceeded is called.
//
// ERR entries considered:
//   - ERR-009/ERR-010: fail loud on missing required state — lease failure must surface, not silently skip
//   - ERR-015/ERR-018/ERR-019: stale loop state — without lease, markTaskSucceeded silently no-ops on runs
//   - ERR-002: silent degradation — lease_conflict must be observable, not swallowed

describe('Bug-N: SplitDiagnosticianRunner parent task lease acquisition', () => {
  it('should call acquireLease on parent task at the start of run()', async () => {
    const tasks: Record<string, TaskRecord> = {
      [PARENT_TASK_ID]: makeTask(PARENT_TASK_ID, { taskKind: 'diagnostician', status: 'pending' }),
    };
    const stateManager = makeMockStateManager(tasks);
    const rootCauseRunner = makeMockRunner<DiagRootCauseOutputV1>();
    const distillerRunner = makeMockRunner<DiagDistillerOutputV1>();
    const routerRunner = makeMockRunner<DiagnosticianOutputV2>();

    rootCauseRunner.run.mockResolvedValue(makeSucceededResult<DiagRootCauseOutputV1>(STAGE_A_TASK_ID));
    distillerRunner.run.mockResolvedValue(makeSucceededResult<DiagDistillerOutputV1>(STAGE_B_TASK_ID));
    routerRunner.run.mockResolvedValue(makeSucceededResult<DiagnosticianOutputV2>(STAGE_C_TASK_ID));

    const runner = new SplitDiagnosticianRunner({
      rootCauseRunner: rootCauseRunner as never,
      distillerRunner: distillerRunner as never,
      routerRunner: routerRunner as never,
      stateManager: stateManager,
      committer: makeMockCommitter(),
      perStageTimeoutMs: 30_000,
    });

    const result = await runner.run(PARENT_TASK_ID);

    expect(result.status).toBe('succeeded');
    // Bug-N core assertion: acquireLeaseDetailed must be called with the parent
    // task ID. PRI-1266: without an explicit deps.runtimeKind the historical
    // 'openclaw' literal stays (compatibility for callers that cannot resolve).
    expect(stateManager.acquireLeaseDetailed).toHaveBeenCalledWith(
      expect.objectContaining({
        taskId: PARENT_TASK_ID,
        owner: 'split-diagnostician-orchestrator',
        runtimeKind: 'openclaw',
      }),
    );
    // markTaskSucceeded must be called for the parent task (with the ownership
    // fence added in SPEC-PD-PIPELINE-RELIABILITY-AND-EFFICIENCY-001 §5.3).
    expect(stateManager.markTaskSucceeded).toHaveBeenCalledWith(
      PARENT_TASK_ID,
      expect.any(String),
      expect.objectContaining({ taskId: PARENT_TASK_ID, owner: 'split-diagnostician-orchestrator', leaseGeneration: 1 }),
      expect.any(String),
    );
  });

  it('should return failed with lease_conflict when parent task is already leased', async () => {
    const tasks: Record<string, TaskRecord> = {
      [PARENT_TASK_ID]: makeTask(PARENT_TASK_ID, { taskKind: 'diagnostician', status: 'leased' }),
    };
    const stateManager = makeMockStateManager(tasks);
    // Override acquireLease to throw lease_conflict (matches real DefaultLeaseManager behavior)
    stateManager.acquireLease = vi.fn().mockRejectedValue(
      new PDRuntimeError('lease_conflict', `Task ${PARENT_TASK_ID} is leased, expected pending/retry_wait`),
    );

    const rootCauseRunner = makeMockRunner<DiagRootCauseOutputV1>();
    const runner = new SplitDiagnosticianRunner({
      rootCauseRunner: rootCauseRunner as never,
      distillerRunner: makeMockRunner<DiagDistillerOutputV1>() as never,
      routerRunner: makeMockRunner<DiagnosticianOutputV2>() as never,
      stateManager: stateManager,
      committer: makeMockCommitter(),
      perStageTimeoutMs: 30_000,
    });

    const result = await runner.run(PARENT_TASK_ID);

    expect(result.status).toBe('failed');
    expect(result.errorCategory).toBe('lease_conflict');
    expect(result.failureReason).toContain(PARENT_TASK_ID);
    // Sub-runners must NOT be called when lease acquisition fails (non-mutating)
    expect(rootCauseRunner.run).not.toHaveBeenCalled();
    // Mutation methods must NOT be called for lease_conflict
    expect(stateManager.markTaskFailed).not.toHaveBeenCalled();
    expect(stateManager.markTaskRetryWait).not.toHaveBeenCalled();
  });

  it('should return failed with execution_failed when acquireLease throws non-lease error', async () => {
    const tasks: Record<string, TaskRecord> = {};
    const stateManager = makeMockStateManager(tasks);
    // Override acquireLease to throw storage_unavailable (task doesn't exist)
    stateManager.acquireLease = vi.fn().mockRejectedValue(
      new PDRuntimeError('storage_unavailable', `Task not found: ${PARENT_TASK_ID}`),
    );

    const rootCauseRunner = makeMockRunner<DiagRootCauseOutputV1>();
    const runner = new SplitDiagnosticianRunner({
      rootCauseRunner: rootCauseRunner as never,
      distillerRunner: makeMockRunner<DiagDistillerOutputV1>() as never,
      routerRunner: makeMockRunner<DiagnosticianOutputV2>() as never,
      stateManager: stateManager,
      committer: makeMockCommitter(),
      perStageTimeoutMs: 30_000,
    });

    const result = await runner.run(PARENT_TASK_ID);

    expect(result.status).toBe('failed');
    expect(result.errorCategory).toBe('execution_failed');
    expect(result.failureReason).toContain('storage_unavailable');
    // Sub-runners must NOT be called
    expect(rootCauseRunner.run).not.toHaveBeenCalled();
  });

  it('should propagate sub-stage failure correctly even with parent lease acquired', async () => {
    // Regression: ensure acquireLease change does not affect error propagation
    const tasks: Record<string, TaskRecord> = {
      [PARENT_TASK_ID]: makeTask(PARENT_TASK_ID, { taskKind: 'diagnostician', status: 'pending' }),
    };
    const stateManager = makeMockStateManager(tasks);
    const rootCauseRunner = makeMockRunner<DiagRootCauseOutputV1>();

    // Stage A fails — should propagate as parent failure
    rootCauseRunner.run.mockResolvedValue(
      makeFailedResult<DiagRootCauseOutputV1>(STAGE_A_TASK_ID, 'Stage A failed'),
    );

    const runner = new SplitDiagnosticianRunner({
      rootCauseRunner: rootCauseRunner as never,
      distillerRunner: makeMockRunner<DiagDistillerOutputV1>() as never,
      routerRunner: makeMockRunner<DiagnosticianOutputV2>() as never,
      stateManager: stateManager,
      committer: makeMockCommitter(),
      perStageTimeoutMs: 30_000,
    });

    const result = await runner.run(PARENT_TASK_ID);

    expect(result.status).toBe('failed');
    // Parent task must be marked failed (via failParent helper). P1-3: the
    // classified stage category is preserved and the stage facts travel in the
    // failure reason, so the parent is not left with only the budget marker.
    expect(stateManager.markTaskFailed).toHaveBeenCalledWith(
      PARENT_TASK_ID,
      'output_invalid',
      expect.stringContaining('Stage A failed'),
      expect.objectContaining({ taskId: PARENT_TASK_ID, owner: 'split-diagnostician-orchestrator', leaseGeneration: 1 }),
      expect.any(String),
    );
  });

  // ── P1-3: parent-task projection of the failed stage ─────────────────────
  //
  // Root cause (lab evidence 2026-11-12): the parent diagnosis task reported
  // attempt_count=1, last_error=max_attempts_exceeded and NO failure details,
  // while every fact lived on the child diag_router task. An Owner looking at
  // the parent could not tell which stage failed or why.
  it('projects the failed stage taskKind, errorCategory and latest validator error onto the parent', async () => {
    const validatorError = 'recommendations[0].abstractedPrinciple is required when kind is "principle"';
    const tasks: Record<string, TaskRecord> = {
      [PARENT_TASK_ID]: makeTask(PARENT_TASK_ID, {
        taskKind: 'diagnostician',
        status: 'pending',
        diagnosticJson: '{"pi_metadata":{"channel":"prompt"}}',
      }),
      [STAGE_A_TASK_ID]: makeTask(STAGE_A_TASK_ID, {
        status: 'failed',
        attemptCount: 3,
        maxAttempts: 3,
        lastError: 'output_invalid',
        diagnosticJson: JSON.stringify({
          pi_metadata: { channel: 'prompt' },
          lastValidatorErrors: { errorCategory: 'output_invalid', errors: [validatorError], sourceAttemptCount: 3 },
          terminal_failure: { reason: 'max_attempts_exceeded', errorCategory: 'output_invalid', attemptCount: 3, maxAttempts: 3 },
        }),
      }),
    };
    const stateManager = makeMockStateManager(tasks);
    const rootCauseRunner = makeMockRunner<DiagRootCauseOutputV1>();
    rootCauseRunner.run.mockResolvedValue(makeFailedResult<DiagRootCauseOutputV1>(STAGE_A_TASK_ID, 'Stage A failed'));

    const runner = new SplitDiagnosticianRunner({
      rootCauseRunner: rootCauseRunner as never,
      distillerRunner: makeMockRunner<DiagDistillerOutputV1>() as never,
      routerRunner: makeMockRunner<DiagnosticianOutputV2>() as never,
      stateManager: stateManager,
      committer: makeMockCommitter(),
      perStageTimeoutMs: 30_000,
    });

    const result = await runner.run(PARENT_TASK_ID);

    expect(result.status).toBe('failed');
    expect(result.errorCategory).toBe('output_invalid');
    expect(stateManager.markTaskFailed).toHaveBeenCalledWith(
      PARENT_TASK_ID,
      'output_invalid',
      expect.stringContaining(validatorError),
      expect.objectContaining({ taskId: PARENT_TASK_ID, owner: 'split-diagnostician-orchestrator', leaseGeneration: 1 }),
      expect.any(String),
    );

    const parent = tasks[PARENT_TASK_ID];
    if (!parent) throw new Error('parent task missing');
    const parsed = JSON.parse(parent.diagnosticJson ?? '{}') as {
      pi_metadata?: unknown;
      failed_stage?: Record<string, unknown>;
    };
    // The parent's own metadata survives the projection merge.
    expect(parsed.pi_metadata).toEqual({ channel: 'prompt' });
    expect(parsed.failed_stage).toMatchObject({
      stageTaskId: STAGE_A_TASK_ID,
      stageTaskKind: 'diag_rootcause',
      errorCategory: 'output_invalid',
      terminalReason: 'max_attempts_exceeded',
      attemptCount: 3,
      maxAttempts: 3,
      validatorErrors: [validatorError],
    });
  });
});

// ── Terminal-state persistence must fail loud ─────────────────────────────
//
// ERR entries considered:
//   - ERR-002: never silently degrade when a required state transition fails
//   - ERR-015/ERR-018/ERR-019: report the current terminal-state failure, not
//     the earlier stage result, so callers do not mistake a leased task for a
//     completed one
//   - ERR-025: exercise the runner's RuntimeStateManager boundary directly
//   - ERR-088: assert the specific storage failure rather than only `failed`

describe('SplitDiagnosticianRunner terminal-state persistence', () => {
  it('reports storage_unavailable when it cannot persist a failed parent terminal state', async () => {
    const tasks: Record<string, TaskRecord> = {
      [PARENT_TASK_ID]: makeTask(PARENT_TASK_ID, { taskKind: 'diagnostician', status: 'pending' }),
    };
    const stateManager = makeMockStateManager(tasks);
    stateManager.markTaskFailed = vi.fn().mockRejectedValue(new Error('database write failed'));
    const rootCauseRunner = makeMockRunner<DiagRootCauseOutputV1>();
    rootCauseRunner.run.mockResolvedValue(
      makeFailedResult<DiagRootCauseOutputV1>(STAGE_A_TASK_ID, 'Root-cause output was invalid'),
    );

    const runner = new SplitDiagnosticianRunner({
      rootCauseRunner: rootCauseRunner as never,
      distillerRunner: makeMockRunner<DiagDistillerOutputV1>() as never,
      routerRunner: makeMockRunner<DiagnosticianOutputV2>() as never,
      stateManager: stateManager,
      committer: makeMockCommitter(),
      perStageTimeoutMs: 30_000,
    });

    const result = await runner.run(PARENT_TASK_ID);

    expect(result).toMatchObject({
      status: 'failed',
      taskId: PARENT_TASK_ID,
      errorCategory: 'storage_unavailable',
    });
    expect(result.failureReason).toContain('failed to persist parent task failure');
    // ERR-088: assert the injected persistence error is surfaced, not just a
    // generic banner — a future refactor that drops the persist error message
    // must fail this test.
    expect(result.failureReason).toContain('database write failed');
    // ERR-015/ERR-088: the original stage outcome must be preserved in the
    // reason so operators can see why the stage failed AND why it stuck.
    expect(result.failureReason).toContain('Root-cause output was invalid');
    expect(result.failureReason).toContain('Original stage outcome: output_invalid');
  });

  it('reports lease_conflict when the parent lease was reclaimed before the failure write', async () => {
    const tasks: Record<string, TaskRecord> = {
      [PARENT_TASK_ID]: makeTask(PARENT_TASK_ID, { taskKind: 'diagnostician', status: 'pending' }),
    };
    const stateManager = makeMockStateManager(tasks);
    // Another worker reclaimed the parent while Stage A was executing. The
    // fenced terminal writer refuses the write; the orchestrator must report
    // the lost lease, not a generic storage fault, and leave the row alone.
    stateManager.markTaskFailed = vi.fn().mockRejectedValue(
      new PDRuntimeError('lease_conflict', 'parent lease reclaimed by another worker'),
    );
    const rootCauseRunner = makeMockRunner<DiagRootCauseOutputV1>();
    rootCauseRunner.run.mockResolvedValue(
      makeFailedResult<DiagRootCauseOutputV1>(STAGE_A_TASK_ID, 'Root-cause output was invalid'),
    );

    const runner = new SplitDiagnosticianRunner({
      rootCauseRunner: rootCauseRunner as never,
      distillerRunner: makeMockRunner<DiagDistillerOutputV1>() as never,
      routerRunner: makeMockRunner<DiagnosticianOutputV2>() as never,
      stateManager: stateManager,
      committer: makeMockCommitter(),
      perStageTimeoutMs: 30_000,
    });

    const result = await runner.run(PARENT_TASK_ID);

    expect(result).toMatchObject({
      status: 'failed',
      taskId: PARENT_TASK_ID,
      errorCategory: 'lease_conflict',
    });
    expect(result.failureReason).toContain('stale failure rejected');
    expect(tasks[PARENT_TASK_ID]?.status).not.toBe('failed');
    expect(tasks[PARENT_TASK_ID]?.lastError ?? null).toBeNull();
  });

  it('does not report success when it cannot persist a succeeded parent terminal state', async () => {
    const tasks: Record<string, TaskRecord> = {
      [PARENT_TASK_ID]: makeTask(PARENT_TASK_ID, { taskKind: 'diagnostician', status: 'pending' }),
    };
    const stateManager = makeMockStateManager(tasks);
    stateManager.markTaskSucceeded = vi.fn().mockRejectedValue(new Error('database write failed'));

    const runner = new SplitDiagnosticianRunner({
      rootCauseRunner: makeMockRunner<DiagRootCauseOutputV1>() as never,
      distillerRunner: makeMockRunner<DiagDistillerOutputV1>() as never,
      routerRunner: makeMockRunner<DiagnosticianOutputV2>() as never,
      stateManager: stateManager,
      committer: makeMockCommitter(),
      perStageTimeoutMs: 30_000,
    });

    const result = await runner.run(PARENT_TASK_ID);

    expect(result).toMatchObject({
      status: 'failed',
      taskId: PARENT_TASK_ID,
      errorCategory: 'storage_unavailable',
    });
    expect(result.failureReason).toContain('failed to persist parent task success');
    // ERR-088: assert the injected persistence error is surfaced.
    expect(result.failureReason).toContain('database write failed');
  });

  it('reports lease_conflict (not storage failure) when the success write lost the parent lease', async () => {
    const tasks: Record<string, TaskRecord> = {
      [PARENT_TASK_ID]: makeTask(PARENT_TASK_ID, { taskKind: 'diagnostician', status: 'pending' }),
    };
    const stateManager = makeMockStateManager(tasks);
    stateManager.markTaskSucceeded = vi.fn().mockRejectedValue(
      new PDRuntimeError('lease_conflict', 'parent lease reclaimed before commit'),
    );

    const runner = new SplitDiagnosticianRunner({
      rootCauseRunner: makeMockRunner<DiagRootCauseOutputV1>() as never,
      distillerRunner: makeMockRunner<DiagDistillerOutputV1>() as never,
      routerRunner: makeMockRunner<DiagnosticianOutputV2>() as never,
      stateManager: stateManager,
      committer: makeMockCommitter(),
      perStageTimeoutMs: 30_000,
    });

    const result = await runner.run(PARENT_TASK_ID);

    expect(result).toMatchObject({
      status: 'failed',
      taskId: PARENT_TASK_ID,
      errorCategory: 'lease_conflict',
    });
    expect(result.failureReason).toContain('lease was reclaimed before commit');
  });

  it('rejects a success when the commit-time ownership probe says the lease moved', async () => {
    const tasks: Record<string, TaskRecord> = {
      [PARENT_TASK_ID]: makeTask(PARENT_TASK_ID, { taskKind: 'diagnostician', status: 'pending' }),
    };
    const stateManager = makeMockStateManager(tasks);
    const fencedGetTask = stateManager.getTask;
    // The pipeline finishes its stages, but by commit time another acquisition
    // owns the parent row. The heartbeat probe must veto the success.
    stateManager.getTask = vi.fn(async (id: string) => {
      const observed = await fencedGetTask(id);
      if (id !== PARENT_TASK_ID || observed === null) return observed;
      return { ...observed, leaseOwner: 'another-worker' };
    });

    const runner = new SplitDiagnosticianRunner({
      rootCauseRunner: makeMockRunner<DiagRootCauseOutputV1>() as never,
      distillerRunner: makeMockRunner<DiagDistillerOutputV1>() as never,
      routerRunner: makeMockRunner<DiagnosticianOutputV2>() as never,
      stateManager: stateManager,
      committer: makeMockCommitter(),
      perStageTimeoutMs: 30_000,
    });

    const result = await runner.run(PARENT_TASK_ID);

    expect(result).toMatchObject({
      status: 'failed',
      taskId: PARENT_TASK_ID,
      errorCategory: 'lease_conflict',
    });
    expect(result.failureReason).toContain('lease lost before commit');
    expect(stateManager.markTaskSucceeded).not.toHaveBeenCalled();
  });

  it('rejects a success when the commit-time ownership probe cannot read the parent row', async () => {
    const tasks: Record<string, TaskRecord> = {
      [PARENT_TASK_ID]: makeTask(PARENT_TASK_ID, { taskKind: 'diagnostician', status: 'pending' }),
    };
    const stateManager = makeMockStateManager(tasks);
    const fencedGetTask = stateManager.getTask;
    stateManager.getTask = vi.fn(async (id: string) => {
      if (id === PARENT_TASK_ID) return null;
      return fencedGetTask(id);
    });

    const runner = new SplitDiagnosticianRunner({
      rootCauseRunner: makeMockRunner<DiagRootCauseOutputV1>() as never,
      distillerRunner: makeMockRunner<DiagDistillerOutputV1>() as never,
      routerRunner: makeMockRunner<DiagnosticianOutputV2>() as never,
      stateManager: stateManager,
      committer: makeMockCommitter(),
      perStageTimeoutMs: 30_000,
    });

    const result = await runner.run(PARENT_TASK_ID);

    expect(result).toMatchObject({
      status: 'failed',
      taskId: PARENT_TASK_ID,
      errorCategory: 'lease_conflict',
    });
    expect(result.failureReason).toContain('lease lost before commit');
    expect(stateManager.markTaskSucceeded).not.toHaveBeenCalled();
  });

  it('refuses an unfenced parent write when the acquisition minted no lease identity', async () => {
    const tasks: Record<string, TaskRecord> = {
      [PARENT_TASK_ID]: makeTask(PARENT_TASK_ID, { taskKind: 'diagnostician', status: 'pending' }),
    };
    const stateManager = makeMockStateManager(tasks);
    stateManager.acquireLeaseDetailed = vi.fn().mockResolvedValue({
      task: makeTask(PARENT_TASK_ID, { taskKind: 'diagnostician', status: 'leased' }),
      runId: 'run-unfenced',
      leaseGeneration: 0,
    });

    const runner = new SplitDiagnosticianRunner({
      rootCauseRunner: makeMockRunner<DiagRootCauseOutputV1>() as never,
      distillerRunner: makeMockRunner<DiagDistillerOutputV1>() as never,
      routerRunner: makeMockRunner<DiagnosticianOutputV2>() as never,
      stateManager: stateManager,
      committer: makeMockCommitter(),
      perStageTimeoutMs: 30_000,
    });

    const result = await runner.run(PARENT_TASK_ID);

    expect(result).toMatchObject({ status: 'failed', errorCategory: 'lease_conflict' });
    expect(stateManager.markTaskSucceeded).not.toHaveBeenCalled();
  });

  it('refuses a success write without a bound execution runId', async () => {
    const tasks: Record<string, TaskRecord> = {
      [PARENT_TASK_ID]: makeTask(PARENT_TASK_ID, { taskKind: 'diagnostician', status: 'pending' }),
    };
    const stateManager = makeMockStateManager(tasks);
    const acquire = vi.fn(async (params: { taskId: string; owner?: string }) => {
      const task = makeTask(PARENT_TASK_ID, {
        taskKind: 'diagnostician',
        status: 'leased',
        leaseOwner: params.owner,
        leaseGeneration: 1,
        leaseExpiresAt: new Date(Date.now() + 60_000).toISOString(),
      });
      tasks[PARENT_TASK_ID] = task;
      return task;
    });
    stateManager.acquireLease = acquire;
    stateManager.acquireLeaseDetailed = vi.fn().mockImplementation(async (params: { taskId: string; owner?: string }) => ({
      task: await acquire(params),
      runId: '',
      leaseGeneration: 1,
    }));

    const runner = new SplitDiagnosticianRunner({
      rootCauseRunner: makeMockRunner<DiagRootCauseOutputV1>() as never,
      distillerRunner: makeMockRunner<DiagDistillerOutputV1>() as never,
      routerRunner: makeMockRunner<DiagnosticianOutputV2>() as never,
      stateManager: stateManager,
      committer: makeMockCommitter(),
      perStageTimeoutMs: 30_000,
    });

    const result = await runner.run(PARENT_TASK_ID);

    expect(result).toMatchObject({ status: 'failed', errorCategory: 'storage_unavailable' });
    expect(result.failureReason).toContain('failed to persist parent task success');
    expect(stateManager.markTaskSucceeded).not.toHaveBeenCalled();
  });

  it('fails loud when the already-spent budget cannot be persisted', async () => {
    const tasks: Record<string, TaskRecord> = {
      [PARENT_TASK_ID]: makeTask(PARENT_TASK_ID, { taskKind: 'diagnostician', status: 'pending' }),
    };
    const stateManager = makeMockStateManager(tasks);
    stateManager.updateTask = vi.fn().mockRejectedValue(new Error('database is locked'));
    let reads = 0;
    const runner = new SplitDiagnosticianRunner({
      rootCauseRunner: makeMockRunner<DiagRootCauseOutputV1>() as never,
      distillerRunner: makeMockRunner<DiagDistillerOutputV1>() as never,
      routerRunner: makeMockRunner<DiagnosticianOutputV2>() as never,
      stateManager: stateManager,
      committer: makeMockCommitter(),
      perStageTimeoutMs: 5_000,
      parentBudgetMs: 10_000,
      monotonicClock: () => {
        reads += 1;
        return reads === 1 ? 0 : 10_000;
      },
    });

    const result = await runner.run(PARENT_TASK_ID);

    expect(result).toMatchObject({ status: 'failed', errorCategory: 'storage_unavailable' });
    expect(result.failureReason).toContain('database is locked');
    expect(stateManager.acquireLeaseDetailed).not.toHaveBeenCalled();
  });
});

// ── Stage C cache fallback on corrupt JSON ────────────────────────────────
//
// ERR entries considered:
//   - ERR-001 / rc-1: no unguarded `JSON.parse` on trusted-boundary-crossing
//     data (runs.outputPayload is persisted DB content, not TypeScript-guarded)
//   - ERR-002 / PRI-520: never leave parent task leased because of an
//     unhandled native SyntaxError
//   - EP-01 / rc-2: treat persisted content as unknown — defensively parse

describe('SplitDiagnosticianRunner Stage C corrupt outputPayload', () => {
  it('falls through to re-run Stage C when cached outputPayload is corrupt JSON', async () => {
    const tasks: Record<string, TaskRecord> = {
      [PARENT_TASK_ID]: makeTask(PARENT_TASK_ID, { taskKind: 'diagnostician', status: 'pending' }),
      [STAGE_C_TASK_ID]: makeTask(STAGE_C_TASK_ID, {
        taskKind: 'diag_router',
        status: 'succeeded',
        attemptCount: 2,
      }),
    };
    const stateManager = makeMockStateManager(tasks);
    // Return a succeeded run whose outputPayload is NOT valid JSON.
    // Previously this threw SyntaxError uncaught through run() → bridge,
    // leaving the parent task leased (stuck, consistent with PRI-518/520).
    // With the fix, cache is declared unusable and Stage C is re-run.
    stateManager.getRunsByTask = vi.fn().mockResolvedValue([
      {
        runId: 'run-sc-corrupt',
        executionStatus: 'succeeded',
        outputPayload: '{ this is not: [valid json, }',
      },
    ]);

    const validOutput: DiagnosticianOutputV2 = {
      schemaVersion: 'diagnostician-output-v2',
      valid: true,
      diagnosisId: 'fallback-diag',
      summary: 'Fallback diagnosis after cache unreadable',
      rootCause: 'Fallback: corrupt cache',
      violatedPrinciples: [],
      evidence: [{ sourceRef: 'rerun', note: 'Rerun produced valid output' }],
      recommendations: [{ kind: 'defer', description: 'Cache was corrupt; reran Stage C', recommendationRef: 'defer-1' }],
      confidence: 0.8,
    };
    const routerRunner = makeMockRunner<DiagnosticianOutputV2>();
    routerRunner.run.mockResolvedValue({
      status: 'succeeded',
      taskId: STAGE_C_TASK_ID,
      attemptCount: 1,
      contextHash: 'ctx-rerun',
      output: validOutput,
    });

    const runner = new SplitDiagnosticianRunner({
      rootCauseRunner: makeMockRunner<DiagRootCauseOutputV1>() as never,
      distillerRunner: makeMockRunner<DiagDistillerOutputV1>() as never,
      routerRunner: routerRunner as never,
      stateManager: stateManager,
      committer: makeMockCommitter(),
      perStageTimeoutMs: 30_000,
    });

    // run() must resolve with succeeded — not throw SyntaxError.
    await expect(runner.run(PARENT_TASK_ID)).resolves.toBeDefined();
    // Because cache was unusable, routerRunner.run must have been invoked
    // (Stage C re-run path). Previously the test would throw before reaching
    // this assertion.
    expect(routerRunner.run).toHaveBeenCalledWith(STAGE_C_TASK_ID);
  });

  it('uses cached succeeded output when outputPayload is valid JSON', async () => {
    // Positive counterpart: valid JSON cache is used and Stage C is NOT rerun.
    const tasks: Record<string, TaskRecord> = {
      [PARENT_TASK_ID]: makeTask(PARENT_TASK_ID, { taskKind: 'diagnostician', status: 'pending' }),
      [STAGE_C_TASK_ID]: makeTask(STAGE_C_TASK_ID, {
        taskKind: 'diag_router',
        status: 'succeeded',
        attemptCount: 1,
      }),
    };
    const stateManager = makeMockStateManager(tasks);
    const cachedOutput: DiagnosticianOutputV2 = {
      schemaVersion: 'diagnostician-output-v2',
      valid: true,
      diagnosisId: 'cached-001',
      summary: 'Cached diagnosis',
      rootCause: 'From previous successful run',
      violatedPrinciples: [],
      evidence: [],
      recommendations: [{ kind: 'defer', description: 'Cached: no action', recommendationRef: 'defer-1' }],
      confidence: 0.9,
    };
    stateManager.getRunsByTask = vi.fn().mockResolvedValue([
      {
        runId: 'run-sc-ok',
        executionStatus: 'succeeded',
        outputPayload: JSON.stringify(cachedOutput),
      },
    ]);

    const routerRunner = makeMockRunner<DiagnosticianOutputV2>();

    const runner = new SplitDiagnosticianRunner({
      rootCauseRunner: makeMockRunner<DiagRootCauseOutputV1>() as never,
      distillerRunner: makeMockRunner<DiagDistillerOutputV1>() as never,
      routerRunner: routerRunner as never,
      stateManager: stateManager,
      committer: makeMockCommitter(),
      perStageTimeoutMs: 30_000,
    });

    const result = await runner.run(PARENT_TASK_ID);

    expect(result.status).toBe('succeeded');
    // Stage C was cached — routerRunner.run should NOT be invoked
    expect(routerRunner.run).not.toHaveBeenCalled();
  });

  // ── PRI-818 (R-04): parseable ≠ valid — cache must pass Stage C's own ──
  // semantic validation before it may skip the router stage. Previously a
  // payload that survived JSON.parse but failed DefaultDiagnosticianValidator
  // reached admission/persistence as a diagnosis via a raw `as` cast.
  describe('PRI-818: Stage C cache must pass semantic validation', () => {
    it('re-runs Stage C when cached payload is parseable but semantically invalid', async () => {
      const tasks: Record<string, TaskRecord> = {
        [PARENT_TASK_ID]: makeTask(PARENT_TASK_ID, { taskKind: 'diagnostician', status: 'pending' }),
        [STAGE_C_TASK_ID]: makeTask(STAGE_C_TASK_ID, {
          taskKind: 'diag_router',
          status: 'succeeded',
          attemptCount: 1,
        }),
      };
      const stateManager = makeMockStateManager(tasks);
      // Valid JSON, but confidence 5 violates the [0, 1] closed interval —
      // exactly the class of payload the old raw cast let through.
      stateManager.getRunsByTask = vi.fn().mockResolvedValue([
        {
          runId: 'run-sc-invalid',
          executionStatus: 'succeeded',
          outputPayload: JSON.stringify({
            valid: true,
            diagnosisId: 'bad-001',
            summary: 'Semantically invalid cached diagnosis',
            rootCause: 'confidence out of range',
            violatedPrinciples: [],
            evidence: [{ sourceRef: 'src', note: 'note' }],
            recommendations: [{ kind: 'defer', description: 'd' }],
            confidence: 5,
          }),
        },
      ]);

      const routerRunner = makeMockRunner<DiagnosticianOutputV2>();
      routerRunner.run.mockResolvedValue({
        status: 'succeeded',
        taskId: STAGE_C_TASK_ID,
        attemptCount: 1,
        contextHash: 'ctx-rerun-invalid',
        output: {
          schemaVersion: 'diagnostician-output-v2',
          valid: true,
          diagnosisId: 'rerun-diag',
          summary: 'Rerun after invalid cache',
          rootCause: 'Rerun root cause',
          violatedPrinciples: [],
          evidence: [{ sourceRef: 'rerun', note: 'note' }],
          recommendations: [{ kind: 'defer', description: 'rerun defer', recommendationRef: 'defer-1' }],
          confidence: 0.7,
        },
      });

      const runner = new SplitDiagnosticianRunner({
        rootCauseRunner: makeMockRunner<DiagRootCauseOutputV1>() as never,
        distillerRunner: makeMockRunner<DiagDistillerOutputV1>() as never,
        routerRunner: routerRunner as never,
        stateManager: stateManager,
        committer: makeMockCommitter(),
        perStageTimeoutMs: 30_000,
      });

      const result = await runner.run(PARENT_TASK_ID);

      expect(result.status).toBe('succeeded');
      // Cache was rejected by validation — the sub-task must have been reset
      // to pending BEFORE the rerun (a succeeded task cannot be leased —
      // R1 review 818-1), and Stage C must have been re-run. The parent
      // result must carry the RERUN output, not the cached one.
      expect(stateManager.updateTask).toHaveBeenCalledWith(
        STAGE_C_TASK_ID,
        expect.objectContaining({ status: 'pending' }),
        // SPEC-002 §4.3: the cache-invalidation re-run is the pipeline's own
        // exceptional edge — the assertion pins the authority routing.
        { transitionAuthority: 'diagnostician_pipeline' },
      );
      expect(routerRunner.run).toHaveBeenCalledWith(STAGE_C_TASK_ID);
      if (result.status === 'succeeded') {
        expect((result.output as DiagnosticianOutputV2).diagnosisId).toBe('rerun-diag');
      }
    });

    it('re-runs Stage C when the validator itself throws on a malformed field type (R4 F-1)', async () => {
      // The validator's semantic checks assume string fields; a truthy
      // non-string summary makes `summary.trim()` throw TypeError inside
      // validate(). Unlike the live path, the cache-side call is not wrapped
      // by BasePeerRunner's catch — without the try/catch the error escapes
      // run() and strands the parent leased.
      const tasks: Record<string, TaskRecord> = {
        [PARENT_TASK_ID]: makeTask(PARENT_TASK_ID, { taskKind: 'diagnostician', status: 'pending' }),
        [STAGE_C_TASK_ID]: makeTask(STAGE_C_TASK_ID, {
          taskKind: 'diag_router',
          status: 'succeeded',
          attemptCount: 1,
        }),
      };
      const stateManager = makeMockStateManager(tasks);
      stateManager.getRunsByTask = vi.fn().mockResolvedValue([
        {
          runId: 'run-sc-throws',
          executionStatus: 'succeeded',
          outputPayload: JSON.stringify({
            valid: true,
            diagnosisId: 'throws-001',
            summary: { malicious: 'object instead of string' },
            rootCause: 'r',
            violatedPrinciples: [],
            evidence: [],
            recommendations: [{ kind: 'defer', description: 'd' }],
            confidence: 0.8,
          }),
        },
      ]);

      const routerRunner = makeMockRunner<DiagnosticianOutputV2>();
      routerRunner.run.mockResolvedValue({
        status: 'succeeded',
        taskId: STAGE_C_TASK_ID,
        attemptCount: 1,
        contextHash: 'ctx-rerun-throws',
        output: {
          schemaVersion: 'diagnostician-output-v2',
          valid: true,
          diagnosisId: 'rerun-after-throw',
          summary: 'Rerun after validator throw',
          rootCause: 'Rerun root cause',
          violatedPrinciples: [],
          evidence: [{ sourceRef: 'rerun', note: 'note' }],
          recommendations: [{ kind: 'defer', description: 'rerun defer', recommendationRef: 'defer-1' }],
          confidence: 0.7,
        },
      });

      const runner = new SplitDiagnosticianRunner({
        rootCauseRunner: makeMockRunner<DiagRootCauseOutputV1>() as never,
        distillerRunner: makeMockRunner<DiagDistillerOutputV1>() as never,
        routerRunner: routerRunner as never,
        stateManager: stateManager,
        committer: makeMockCommitter(),
        perStageTimeoutMs: 30_000,
      });

      const result = await runner.run(PARENT_TASK_ID);

      expect(result.status).toBe('succeeded');
      expect(stateManager.updateTask).toHaveBeenCalledWith(
        STAGE_C_TASK_ID,
        expect.objectContaining({ status: 'pending' }),
        // SPEC-002 §4.3: the cache-invalidation re-run is the pipeline's own
        // exceptional edge — the assertion pins the authority routing.
        { transitionAuthority: 'diagnostician_pipeline' },
      );
      expect(routerRunner.run).toHaveBeenCalledWith(STAGE_C_TASK_ID);
    });

    it('prefers the LATEST succeeded run when an older invalid cache exists (convergence)', async () => {
      // R1 review 818-2: runs arrive started_at ASC — an older superseded
      // succeeded run (written before cache validation) must never shadow a
      // newer valid one, or every pipeline run would reject-and-rerun again.
      const tasks: Record<string, TaskRecord> = {
        [PARENT_TASK_ID]: makeTask(PARENT_TASK_ID, { taskKind: 'diagnostician', status: 'pending' }),
        [STAGE_C_TASK_ID]: makeTask(STAGE_C_TASK_ID, {
          taskKind: 'diag_router',
          status: 'succeeded',
          attemptCount: 2,
        }),
      };
      const stateManager = makeMockStateManager(tasks);
      const oldInvalid = {
        runId: 'run-sc-old-invalid',
        executionStatus: 'succeeded',
        outputPayload: JSON.stringify({
          valid: true, diagnosisId: 'bad-old', summary: 's', rootCause: 'r',
          violatedPrinciples: [], evidence: [], recommendations: [{ kind: 'defer', description: 'd' }],
          confidence: 5,
        }),
      };
      const newerValid = {
        runId: 'run-sc-new-valid',
        executionStatus: 'succeeded',
        outputPayload: JSON.stringify({
          schemaVersion: 'diagnostician-output-v2', valid: true, diagnosisId: 'good-new', summary: 'Newest cached diagnosis', rootCause: 'r',
          violatedPrinciples: [], evidence: [], recommendations: [{ kind: 'defer', description: 'd', recommendationRef: 'defer-1' }],
          confidence: 0.9,
        }),
      };
      stateManager.getRunsByTask = vi.fn().mockResolvedValue([oldInvalid, newerValid]);

      const routerRunner = makeMockRunner<DiagnosticianOutputV2>();
      const runner = new SplitDiagnosticianRunner({
        rootCauseRunner: makeMockRunner<DiagRootCauseOutputV1>() as never,
        distillerRunner: makeMockRunner<DiagDistillerOutputV1>() as never,
        routerRunner: routerRunner as never,
        stateManager: stateManager,
        committer: makeMockCommitter(),
        perStageTimeoutMs: 30_000,
      });

      const result = await runner.run(PARENT_TASK_ID);

      expect(result.status).toBe('succeeded');
      // Newest cache is valid — no rerun, no state reset.
      expect(routerRunner.run).not.toHaveBeenCalled();
      expect(stateManager.updateTask).not.toHaveBeenCalled();
      if (result.status === 'succeeded') {
        expect((result.output as DiagnosticianOutputV2).diagnosisId).toBe('good-new');
      }
    });

    it('re-runs Stage C when the cached succeeded run has no outputPayload at all', async () => {
      // Previously a succeeded run with a null/undefined payload produced
      // `output: undefined as DiagnosticianOutputV2` — a succeeded diagnosis
      // with no content flowing to the bridge.
      const tasks: Record<string, TaskRecord> = {
        [PARENT_TASK_ID]: makeTask(PARENT_TASK_ID, { taskKind: 'diagnostician', status: 'pending' }),
        [STAGE_C_TASK_ID]: makeTask(STAGE_C_TASK_ID, {
          taskKind: 'diag_router',
          status: 'succeeded',
          attemptCount: 1,
        }),
      };
      const stateManager = makeMockStateManager(tasks);
      stateManager.getRunsByTask = vi.fn().mockResolvedValue([
        {
          runId: 'run-sc-empty',
          executionStatus: 'succeeded',
          outputPayload: undefined,
        },
      ]);

      const routerRunner = makeMockRunner<DiagnosticianOutputV2>();
      routerRunner.run.mockResolvedValue({
        status: 'succeeded',
        taskId: STAGE_C_TASK_ID,
        attemptCount: 1,
        contextHash: 'ctx-rerun-empty',
        output: {
          schemaVersion: 'diagnostician-output-v2',
          valid: true,
          diagnosisId: 'rerun-empty-diag',
          summary: 'Rerun after empty cache',
          rootCause: 'Rerun root cause',
          violatedPrinciples: [],
          evidence: [{ sourceRef: 'rerun', note: 'note' }],
          recommendations: [{ kind: 'defer', description: 'rerun defer', recommendationRef: 'defer-1' }],
          confidence: 0.7,
        },
      });

      const runner = new SplitDiagnosticianRunner({
        rootCauseRunner: makeMockRunner<DiagRootCauseOutputV1>() as never,
        distillerRunner: makeMockRunner<DiagDistillerOutputV1>() as never,
        routerRunner: routerRunner as never,
        stateManager: stateManager,
        committer: makeMockCommitter(),
        perStageTimeoutMs: 30_000,
      });

      const result = await runner.run(PARENT_TASK_ID);

      expect(result.status).toBe('succeeded');
      expect(routerRunner.run).toHaveBeenCalledWith(STAGE_C_TASK_ID);
    });
  });

  // SPEC-PD-PIPELINE-RELIABILITY-AND-EFFICIENCY-001 §5.2 — the parent lease
  // must outlive the whole A→B→C window. Before the heartbeat, a parent
  // pipeline longer than its lease was reclaimed by the per-cycle sweep while
  // still executing.
  it('renews the parent lease while the pipeline runs past one TTL window', async () => {
    const tasks: Record<string, TaskRecord> = {
      [PARENT_TASK_ID]: makeTask(PARENT_TASK_ID, { taskKind: 'diagnostician', status: 'pending' }),
    };
    const stateManager = makeMockStateManager(tasks);
    const rootCauseRunner = makeMockRunner<DiagRootCauseOutputV1>();
    const distillerRunner = makeMockRunner<DiagDistillerOutputV1>();
    const routerRunner = makeMockRunner<DiagnosticianOutputV2>();

    // Each stage takes longer than several heartbeat intervals.
    const slow = async <T>(result: PeerRunnerResult<T>): Promise<PeerRunnerResult<T>> => {
      await new Promise((resolve) => setTimeout(resolve, 25));
      return result;
    };
    rootCauseRunner.run.mockImplementation(() => slow(makeSucceededResult<DiagRootCauseOutputV1>(STAGE_A_TASK_ID)));
    distillerRunner.run.mockImplementation(() => slow(makeSucceededResult<DiagDistillerOutputV1>(STAGE_B_TASK_ID)));
    routerRunner.run.mockImplementation(() => slow(makeSucceededResult<DiagnosticianOutputV2>(STAGE_C_TASK_ID)));

    const runner = new SplitDiagnosticianRunner({
      rootCauseRunner: rootCauseRunner as never,
      distillerRunner: distillerRunner as never,
      routerRunner: routerRunner as never,
      stateManager: stateManager,
      committer: makeMockCommitter(),
      perStageTimeoutMs: 200,
      parentBudgetMs: 5_000,
      leaseTtlMs: 60,
      heartbeatIntervalMs: 10,
    });

    const result = await runner.run(PARENT_TASK_ID);

    expect(result.status).toBe('succeeded');
    expect(vi.mocked(stateManager.renewLease).mock.calls.length).toBeGreaterThanOrEqual(2);
    for (const call of vi.mocked(stateManager.renewLease).mock.calls as unknown as [{ owner: string; taskId: string; leaseGeneration: number }, number][]) {
      expect(call[0]).toMatchObject({ taskId: PARENT_TASK_ID, owner: 'split-diagnostician-orchestrator', leaseGeneration: 1 });
      expect(call[1]).toBe(60);
    }
  });

  // ── PRI-1266: the parent run records the ACTUAL execution runtime ─────────

  it('PRI-1266: parent lease records the injected runtimeKind (e.g. pi-ai), not a hardcoded label', async () => {
    const tasks: Record<string, TaskRecord> = {
      [PARENT_TASK_ID]: makeTask(PARENT_TASK_ID, { taskKind: 'diagnostician', status: 'pending' }),
    };
    const stateManager = makeMockStateManager(tasks);
    const rootCauseRunner = makeMockRunner<DiagRootCauseOutputV1>();
    const distillerRunner = makeMockRunner<DiagDistillerOutputV1>();
    const routerRunner = makeMockRunner<DiagnosticianOutputV2>();
    rootCauseRunner.run.mockResolvedValue(makeSucceededResult<DiagRootCauseOutputV1>(STAGE_A_TASK_ID));
    distillerRunner.run.mockResolvedValue(makeSucceededResult<DiagDistillerOutputV1>(STAGE_B_TASK_ID));
    routerRunner.run.mockResolvedValue(makeSucceededResult<DiagnosticianOutputV2>(STAGE_C_TASK_ID));

    const runner = new SplitDiagnosticianRunner({
      rootCauseRunner: rootCauseRunner as never,
      distillerRunner: distillerRunner as never,
      routerRunner: routerRunner as never,
      stateManager: stateManager,
      committer: makeMockCommitter(),
      runtimeKind: 'pi-ai',
      perStageTimeoutMs: 30_000,
    });

    const result = await runner.run(PARENT_TASK_ID);
    expect(result.status).toBe('succeeded');
    expect(stateManager.acquireLeaseDetailed).toHaveBeenCalledWith(
      expect.objectContaining({
        taskId: PARENT_TASK_ID,
        owner: 'split-diagnostician-orchestrator',
        runtimeKind: 'pi-ai',
      }),
    );
  });
});
