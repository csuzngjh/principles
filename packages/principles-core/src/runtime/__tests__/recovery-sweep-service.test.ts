import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createRecoverySweepService, recoverFailedTask } from '../recovery-sweep-service.js';
import type { TaskRecord } from '../task-status.js';

const mockDetectExpiredLeases = vi.fn();
const mockRecoverTask = vi.fn();
const mockStateManagerClose = vi.fn();
const mockInitialize = vi.fn();
const mockAssertInitialized = vi.fn();
const mockListTasks = vi.fn();
const mockGetTask = vi.fn();
const mockRecoverFailedDiagnosticianFamilyAtomic = vi.fn();
const mockUpdateTask = vi.fn();
const mockUpdateTaskIfDiagnosticJsonUnchanged = vi.fn();

vi.mock('../store/runtime-state-manager.js', () => ({
  RuntimeStateManager: vi.fn().mockImplementation(function (this: Record<string, unknown>) {
    this.initialize = mockInitialize;
    this.close = mockStateManagerClose;
    this.detectExpiredLeases = mockDetectExpiredLeases;
    this.recoverTask = mockRecoverTask;
    this.assertInitialized = mockAssertInitialized;
    this.isInitialized = true;
    this.listTasks = mockListTasks;
    this.getTask = mockGetTask;
    this.recoverFailedDiagnosticianFamilyAtomic = mockRecoverFailedDiagnosticianFamilyAtomic;
    this.updateTask = mockUpdateTask;
    this.updateTaskIfDiagnosticJsonUnchanged = mockUpdateTaskIfDiagnosticJsonUnchanged;
  }),
}));

function makeTask(overrides: Partial<TaskRecord> = {}): TaskRecord {
  return {
    taskId: 'task-x',
    taskKind: 'dreamer',
    status: 'failed',
    createdAt: '2026-09-08T00:00:00.000Z',
    updatedAt: '2026-09-08T00:00:00.000Z',
    attemptCount: 1,
    maxAttempts: 3,
    ...overrides,
  };
}

describe('createRecoverySweepService', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.restoreAllMocks();
    mockInitialize.mockResolvedValue(undefined);
    mockDetectExpiredLeases.mockResolvedValue([]);
    mockRecoverTask.mockResolvedValue(null);
    mockStateManagerClose.mockResolvedValue(undefined);
    mockAssertInitialized.mockReturnValue(undefined);
  });

  it('creates service with stateManager and close handle', async () => {
    const handle = await createRecoverySweepService({ workspaceDir: '/tmp/test-ws' });
    expect(handle.service).toBeDefined();
    expect(typeof handle.close).toBe('function');
  });

  it('detectExpiredLeases delegates to stateManager', async () => {
    mockDetectExpiredLeases.mockResolvedValue(['task-1', 'task-2']);
    const handle = await createRecoverySweepService({ workspaceDir: '/tmp/test-ws' });
    const expired = await handle.service.detectExpiredLeases();
    expect(expired).toEqual(['task-1', 'task-2']);
    expect(mockDetectExpiredLeases).toHaveBeenCalledTimes(1);
  });

  it('recoverTask delegates to stateManager and returns full RecoveryResult', async () => {
    mockRecoverTask.mockResolvedValue({
      taskId: 'task-1',
      recoveredAt: '2026-05-21T00:00:00.000Z',
      previousStatus: 'leased',
      newStatus: 'retry_wait',
      wasLeaseExpired: true,
    });
    const handle = await createRecoverySweepService({ workspaceDir: '/tmp/test-ws' });
    const result = await handle.service.recoverTask('task-1');
    expect(result).toEqual({
      taskId: 'task-1',
      recoveredAt: '2026-05-21T00:00:00.000Z',
      previousStatus: 'leased',
      newStatus: 'retry_wait',
      wasLeaseExpired: true,
    });
    expect(mockRecoverTask).toHaveBeenCalledWith('task-1');
  });

  it('close is idempotent via RuntimeStateHandle', async () => {
    const handle = await createRecoverySweepService({ workspaceDir: '/tmp/test-ws' });
    await handle.close();
    await handle.close();
    await handle.close();
    expect(mockStateManagerClose).toHaveBeenCalledTimes(1);
  });

  it('recoverTask returns null when stateManager returns null', async () => {
    mockRecoverTask.mockResolvedValue(null);
    const handle = await createRecoverySweepService({ workspaceDir: '/tmp/test-ws' });
    const result = await handle.service.recoverTask('nonexistent-task');
    expect(result).toBeNull();
  });

  it('service close is no-op (managed by handle)', async () => {
    const handle = await createRecoverySweepService({ workspaceDir: '/tmp/test-ws' });
    await handle.service.close();
    expect(mockStateManagerClose).not.toHaveBeenCalled();
  });

  it('propagates initialization failure from RuntimeStateManager', async () => {
    mockInitialize.mockRejectedValueOnce(new Error('DB init failed'));
    await expect(createRecoverySweepService({ workspaceDir: '/tmp/test-ws' }))
      .rejects.toThrow('DB init failed');
  });
});

describe('detectFailedTasks — recovery discovery (PRI-674)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.restoreAllMocks();
    mockInitialize.mockResolvedValue(undefined);
    mockStateManagerClose.mockResolvedValue(undefined);
    mockAssertInitialized.mockReturnValue(undefined);
    mockListTasks.mockResolvedValue([]);
  });

  it('returns failed diagnostician parent and diag_* stage tasks (GAP-1 regression)', async () => {
    mockListTasks.mockResolvedValue([
      makeTask({ taskId: 'diag-parent', taskKind: 'diagnostician', inputRef: 'pain-001' }),
      makeTask({ taskId: 'diag-a', taskKind: 'diag_rootcause', inputRef: 'diag-parent' }),
      makeTask({ taskId: 'diag-b', taskKind: 'diag_distiller', inputRef: 'diag-parent' }),
      makeTask({ taskId: 'diag-c', taskKind: 'diag_router', inputRef: 'diag-parent' }),
    ]);

    const handle = await createRecoverySweepService({ workspaceDir: '/tmp/test-ws' });
    const results = await handle.service.detectFailedTasks();

    expect(results.map((r) => r.taskId).sort())
      .toEqual(['diag-a', 'diag-b', 'diag-c', 'diag-parent']);
    // inputRef is the persisted stage→parent linkage consumed by CLI
    // execution guidance (PRI-674 review P2).
    expect(results.find((r) => r.taskId === 'diag-a')?.inputRef).toBe('diag-parent');
    expect(results.find((r) => r.taskId === 'diag-parent')?.inputRef).toBe('pain-001');
  });

  it('returns inputRef null when the task record has none', async () => {
    mockListTasks.mockResolvedValue([
      makeTask({ taskId: 'no-ref', taskKind: 'diag_router', inputRef: undefined }),
    ]);

    const handle = await createRecoverySweepService({ workspaceDir: '/tmp/test-ws' });
    const results = await handle.service.detectFailedTasks();

    expect(results).toHaveLength(1);
    expect(results[0]?.inputRef).toBeNull();
  });

  it('exposes the persisted lastError category for the CLI pre-reset snapshot (PRI-1192)', async () => {
    mockListTasks.mockResolvedValue([
      makeTask({ taskId: 'with-error', taskKind: 'dreamer', lastError: 'runtime_unavailable' }),
      makeTask({ taskId: 'without-error', taskKind: 'scribe', lastError: null }),
    ]);

    const handle = await createRecoverySweepService({ workspaceDir: '/tmp/test-ws' });
    const results = await handle.service.detectFailedTasks();

    expect(results.find((r) => r.taskId === 'with-error')?.lastError).toBe('runtime_unavailable');
    expect(results.find((r) => r.taskId === 'without-error')?.lastError).toBeNull();
  });

  it('still returns peer runner kinds with isExhausted computed', async () => {
    mockListTasks.mockResolvedValue([
      makeTask({ taskId: 'peer-dreamer', taskKind: 'dreamer', attemptCount: 1, maxAttempts: 3 }),
      makeTask({ taskId: 'peer-rollout', taskKind: 'rollout_reviewer', attemptCount: 3, maxAttempts: 3 }),
    ]);

    const handle = await createRecoverySweepService({ workspaceDir: '/tmp/test-ws' });
    const results = await handle.service.detectFailedTasks();

    expect(results.map((r) => r.taskId).sort()).toEqual(['peer-dreamer', 'peer-rollout']);
    expect(results.find((r) => r.taskId === 'peer-dreamer')?.isExhausted).toBe(false);
    expect(results.find((r) => r.taskId === 'peer-rollout')?.isExhausted).toBe(true);
  });

  it('excludes failed tasks of unrelated kinds', async () => {
    mockListTasks.mockResolvedValue([
      makeTask({ taskId: 'other', taskKind: 'principle_candidate_intake' }),
    ]);

    const handle = await createRecoverySweepService({ workspaceDir: '/tmp/test-ws' });
    const results = await handle.service.detectFailedTasks();

    expect(results).toEqual([]);
  });
});

describe('recoverFailedTask — reset semantics unchanged (PRI-674)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.restoreAllMocks();
    mockInitialize.mockResolvedValue(undefined);
    mockStateManagerClose.mockResolvedValue(undefined);
    mockAssertInitialized.mockReturnValue(undefined);
  });

  it('single-row primitive resets a failed task with lease/attempts/result cleared (CAS-guarded, PRI-990)', async () => {
    mockGetTask.mockResolvedValue(null).mockResolvedValueOnce(makeTask({
      taskId: 'diag-parent',
      taskKind: 'diagnostician',
      attemptCount: 1,
      maxAttempts: 3,
      lastError: 'max_attempts_exceeded',
      leaseOwner: 'runner-1',
      leaseExpiresAt: '2026-09-08T01:00:00.000Z',
      resultRef: 'artifact://partial',
      diagnosticJson: '{"reason":"failed"}',
    }));
    mockUpdateTaskIfDiagnosticJsonUnchanged.mockImplementation(async (
      taskId: string,
      _expected: string | null,
      patch: Partial<TaskRecord>,
    ) => makeTask({ taskId, taskKind: 'diagnostician', ...patch }));

    const result = await recoverFailedTask({ getTask: mockGetTask, updateTaskIfDiagnosticJsonUnchanged: mockUpdateTaskIfDiagnosticJsonUnchanged }, 'diag-parent');

    expect(mockUpdateTaskIfDiagnosticJsonUnchanged).toHaveBeenCalledWith(
      'diag-parent',
      '{"reason":"failed"}',
      {
        status: 'pending',
        attemptCount: 0,
        maxAttempts: 3,
        lastError: null,
        leaseOwner: null,
        leaseExpiresAt: null,
        resultRef: null,
      },
      {
        expectedStatus: 'failed',
        expectedAttemptCount: 1,
        expectedMaxAttempts: 3,
        expectedLeaseOwner: 'runner-1',
        expectedLeaseExpiresAt: '2026-09-08T01:00:00.000Z',
        // SPEC-002 §4.3: the recovery authority must be declared at the store —
        // this assertion pins the routing.
        transitionAuthority: 'failed_task_recovery',
      },
    );
    expect(result).toMatchObject({
      taskId: 'diag-parent',
      previousStatus: 'failed',
      newStatus: 'pending',
      forceApplied: false,
      previousAttemptCount: 1,
      previousMaxAttempts: 3,
    });
  });

  it('refuses an exhausted task without force (retry guard unchanged)', async () => {
    mockGetTask.mockResolvedValue(null).mockResolvedValueOnce(makeTask({
      taskId: 'diag-exhausted',
      taskKind: 'diagnostician',
      attemptCount: 3,
      maxAttempts: 3,
    }));

    await expect(recoverFailedTask({ getTask: mockGetTask, updateTaskIfDiagnosticJsonUnchanged: mockUpdateTaskIfDiagnosticJsonUnchanged }, 'diag-exhausted'))
      .rejects.toThrow(/exhausted max attempts/);
    expect(mockUpdateTask).not.toHaveBeenCalled();
  });

  it('routes a failed diagnosis parent through the atomic family action and reports child budget extension', async () => {
    mockGetTask.mockResolvedValue(makeTask({ taskId: 'diag-parent', taskKind: 'diagnostician' }));
    mockRecoverFailedDiagnosticianFamilyAtomic.mockResolvedValue([
      { taskId: 'diag-parent', previousStatus: 'failed', newStatus: 'pending', attemptCount: 0, maxAttempts: 3, forceApplied: false },
      { taskId: 'diag_router-diag-parent', previousStatus: 'failed', newStatus: 'pending', attemptCount: 0, maxAttempts: 6, forceApplied: true },
    ]);
    const handle = await createRecoverySweepService({ workspaceDir: '/tmp/test-ws' });
    expect(await handle.service.recoverFailedTask('diag-parent', true)).toMatchObject({ taskId: 'diag-parent', newStatus: 'pending', forceApplied: true });
    expect(mockRecoverFailedDiagnosticianFamilyAtomic).toHaveBeenCalledExactlyOnceWith('diag-parent', true, {expectedFamily:undefined});
    expect(mockUpdateTaskIfDiagnosticJsonUnchanged).not.toHaveBeenCalled();
  });

  it('returns null for a task that is not failed', async () => {
    mockGetTask.mockResolvedValue(makeTask({ taskId: 'diag-ok', status: 'succeeded' }));

    const handle = await createRecoverySweepService({ workspaceDir: '/tmp/test-ws' });
    const result = await handle.service.recoverFailedTask('diag-ok');

    expect(result).toBeNull();
    expect(mockUpdateTask).not.toHaveBeenCalled();
  });
});
