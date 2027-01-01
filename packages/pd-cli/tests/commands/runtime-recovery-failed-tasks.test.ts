import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockDetectFailedTasks = vi.hoisted(() => vi.fn());
const mockRecoverFailedTask = vi.hoisted(() => vi.fn());
const mockServiceClose = vi.hoisted(() => vi.fn());

vi.mock('../../src/resolve-workspace.js', () => ({
  resolveWorkspaceDir: vi.fn().mockReturnValue('/fake/workspace'),
}));

vi.mock('@principles/core/runtime', async (importOriginal) => {
  // Keep the real kind guards (isPeerRunnerKind / isDiagnosticianStageKind):
  // the per-kind execution guidance under test must exercise the actual
  // classification, not a test-local reimplementation. Only the I/O-bearing
  // service factory is replaced.
  const actual = await importOriginal<typeof import('@principles/core/runtime')>();
  return {
    ...actual,
    createRecoverySweepService: vi.fn().mockResolvedValue({
      service: {
        detectFailedTasks: mockDetectFailedTasks,
        recoverFailedTask: mockRecoverFailedTask,
        inspectFailedTaskRecovery: vi.fn().mockResolvedValue({ eligible: true }),
        inspectFailedRecoveryPlan: vi.fn(async (taskId: string) => {
          const tasks = await mockDetectFailedTasks();
          return { snapshot: 'test-plan', members: tasks.filter((task: { taskId: string }) => task.taskId === taskId) };
        }),
        inspectFailedDiagnosisRecoveryPlan: vi.fn(async (taskId: string) => {
          const tasks = await mockDetectFailedTasks();
          return { snapshot: 'test-plan', members: tasks.filter((task: { taskId: string; inputRef?: string }) =>
            task.taskId === taskId || task.inputRef === taskId) };
        }),
        recoverFailedTaskGroup: vi.fn(async (_taskId: string, options: { force: boolean; authorizedFailedTaskIds: string[] }) => {
          const results = [];
          for (const memberId of options.authorizedFailedTaskIds) {
            const result = await mockRecoverFailedTask(memberId, options.force);
            if (result) results.push({ ...result, taskId: memberId });
          }
          return results;
        }),
      },
      close: mockServiceClose,
    }),
  };
});

import { handleRuntimeRecoveryFailedTasks } from '../../src/commands/runtime-recovery-failed-tasks.js';

describe('pd runtime recovery failed-tasks command contract', () => {
  let consoleLogSpy: ReturnType<typeof vi.spyOn>;
  let consoleErrorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    mockDetectFailedTasks.mockResolvedValue([]);
    mockRecoverFailedTask.mockResolvedValue({
      taskId: 'task-1',
      previousStatus: 'failed',
      newStatus: 'pending',
      attemptCount: 0,
      maxAttempts: 3,
      forceApplied: false,
    });
    mockServiceClose.mockResolvedValue(undefined);
    process.exitCode = 0;
    consoleLogSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it('dry-run JSON does not recover tasks and lists them as would_recover', async () => {
    mockDetectFailedTasks.mockResolvedValue([
      {
        taskId: 'task-1',
        taskKind: 'dreamer',
        attemptCount: 1,
        maxAttempts: 3,
        isExhausted: false,
        status: 'failed',
      },
    ]);

    await handleRuntimeRecoveryFailedTasks({ workspace: '/fake/workspace', dryRun: true, json: true });

    const output = JSON.parse(consoleLogSpy.mock.calls[0][0] as string);
    expect(output).toMatchObject({
      ok: true,
      mode: 'dry_run',
      recoveredCount: 1,
      skippedCount: 0,
    });
    expect(output.tasks[0]).toMatchObject({
      taskId: 'task-1',
      action: 'would_recover',
      reason: expect.stringContaining('attempts remain'),
    });
    expect(mockRecoverFailedTask).not.toHaveBeenCalled();
    expect(mockServiceClose).toHaveBeenCalledTimes(1);
    expect(process.exitCode).toBe(1); // exitCode 1 on dry-run when tasks are found
  });

  it('confirm JSON reports recovered tasks and mutates state', async () => {
    mockDetectFailedTasks.mockResolvedValue([
      {
        taskId: 'task-1',
        taskKind: 'dreamer',
        attemptCount: 1,
        maxAttempts: 3,
        isExhausted: false,
        status: 'failed',
      },
    ]);

    await handleRuntimeRecoveryFailedTasks({ workspace: '/fake/workspace', confirm: true, json: true });

    const output = JSON.parse(consoleLogSpy.mock.calls[0][0] as string);
    expect(output).toMatchObject({
      ok: true,
      mode: 'confirm',
      recoveredCount: 1,
      skippedCount: 0,
    });
    expect(output.tasks[0]).toMatchObject({
      taskId: 'task-1',
      action: 'recovered',
    });
    expect(mockRecoverFailedTask).toHaveBeenCalledWith('task-1', false);
    expect(mockServiceClose).toHaveBeenCalledTimes(1);
    expect(process.exitCode).toBe(0);
  });

  it('dry-run JSON skips exhausted tasks without force', async () => {
    mockDetectFailedTasks.mockResolvedValue([
      {
        taskId: 'task-exhausted',
        taskKind: 'dreamer',
        attemptCount: 3,
        maxAttempts: 3,
        isExhausted: true,
        status: 'failed',
      },
    ]);

    await handleRuntimeRecoveryFailedTasks({ workspace: '/fake/workspace', dryRun: true, json: true });

    const output = JSON.parse(consoleLogSpy.mock.calls[0][0] as string);
    expect(output).toMatchObject({
      ok: true,
      mode: 'dry_run',
      recoveredCount: 0,
      skippedCount: 1,
    });
    expect(output.tasks[0]).toMatchObject({
      taskId: 'task-exhausted',
      action: 'skipped',
      reason: expect.stringContaining('exhausted max attempts'),
    });
    expect(mockRecoverFailedTask).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(0); // exitCode 0 since recoveredCount is 0
  });

  it('confirm with force recovers exhausted tasks', async () => {
    mockDetectFailedTasks.mockResolvedValue([
      {
        taskId: 'task-exhausted',
        taskKind: 'dreamer',
        attemptCount: 3,
        maxAttempts: 3,
        isExhausted: true,
        status: 'failed',
      },
    ]);

    await handleRuntimeRecoveryFailedTasks({ workspace: '/fake/workspace', confirm: true, force: true, json: true });

    const output = JSON.parse(consoleLogSpy.mock.calls[0][0] as string);
    expect(output).toMatchObject({
      ok: true,
      mode: 'confirm',
      recoveredCount: 1,
      skippedCount: 0,
    });
    expect(mockRecoverFailedTask).toHaveBeenCalledWith('task-exhausted', true);
  });

  it('rejects mutual exclusion of dry-run and confirm in JSON mode', async () => {
    await handleRuntimeRecoveryFailedTasks({ workspace: '/fake/workspace', dryRun: true, confirm: true, json: true });

    expect(mockRecoverFailedTask).not.toHaveBeenCalled();
    expect(mockServiceClose).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);

    const output = JSON.parse(consoleLogSpy.mock.calls[0][0] as string);
    expect(output).toMatchObject({
      ok: false,
      reason: expect.stringContaining('mutually exclusive'),
    });
  });

  it('confirm JSON handles concurrent task modification gracefully (null result)', async () => {
    mockDetectFailedTasks.mockResolvedValue([
      {
        taskId: 'task-concurrent',
        taskKind: 'dreamer',
        attemptCount: 1,
        maxAttempts: 3,
        isExhausted: false,
        status: 'failed',
        inputRef: null,
      },
    ]);
    mockRecoverFailedTask.mockResolvedValue(null);

    await handleRuntimeRecoveryFailedTasks({ workspace: '/fake/workspace', confirm: true, json: true });

    const output = JSON.parse(consoleLogSpy.mock.calls[0][0] as string);
    expect(output).toMatchObject({
      ok: true,
      mode: 'confirm',
      recoveredCount: 0,
      skippedCount: 1,
    });
    expect(output.tasks[0]).toMatchObject({
      taskId: 'task-concurrent',
      action: 'skipped',
      reason: expect.stringContaining('no longer failed or concurrently modified'),
    });
  });

  // ── PRI-674 review P2: per-kind execution guidance ────────────────────────
  // Guidance must name commands that actually support the task kind:
  // internalization → run-once; diagnostician parent / diag_* stage → diagnose run.

  describe('per-kind execution nextAction (review P2)', () => {
    it('diagnostician parent task points at pd diagnose run', async () => {
      mockDetectFailedTasks.mockResolvedValue([
        { taskId: 'diagnosis_pain-001', taskKind: 'diagnostician', attemptCount: 1, maxAttempts: 3, isExhausted: false, status: 'failed', inputRef: 'pain-001' },
      ]);

      await handleRuntimeRecoveryFailedTasks({ workspace: '/fake/workspace', confirm: true, json: true });

      const output = JSON.parse(consoleLogSpy.mock.calls[0][0] as string);
      const nextAction: string = output.tasks[0].nextAction;
      expect(nextAction).toContain('pd diagnose run --task-id diagnosis_pain-001');
      expect(nextAction).not.toContain('internalization run-once');
      // Summary must not claim a single internalization command executes everything
      expect(output.nextAction).toContain('pd diagnose run');
      expect(output.nextAction).not.toContain('run-once to execute recovered tasks');
    });

    it('diag_* stage task resolves parent from inputRef linkage', async () => {
      mockDetectFailedTasks.mockResolvedValue([
        { taskId: 'diag_rootcause-diagnosis_pain-001', taskKind: 'diag_rootcause', attemptCount: 1, maxAttempts: 3, isExhausted: false, status: 'failed', inputRef: 'diagnosis_pain-001' },
      ]);

      await handleRuntimeRecoveryFailedTasks({ workspace: '/fake/workspace', confirm: true, json: true });

      const output = JSON.parse(consoleLogSpy.mock.calls[0][0] as string);
      expect(output.tasks[0].action).toBe('failed');
      expect(output.tasks[0].reason).toContain('no authorized failed diagnosis parent');
      expect(mockRecoverFailedTask).not.toHaveBeenCalled();
    });

    it('diag_* stage task falls back to diag_<stage>-<parent> ID convention when inputRef is null', async () => {
      mockDetectFailedTasks.mockResolvedValue([
        { taskId: 'diag_router-diagnosis_pain-007', taskKind: 'diag_router', attemptCount: 1, maxAttempts: 3, isExhausted: false, status: 'failed', inputRef: null },
      ]);

      await handleRuntimeRecoveryFailedTasks({ workspace: '/fake/workspace', confirm: true, json: true });

      const output = JSON.parse(consoleLogSpy.mock.calls[0][0] as string);
      expect(output.tasks[0].action).toBe('failed');
      expect(output.tasks[0].reason).toContain('no authorized failed diagnosis parent');
      expect(mockRecoverFailedTask).not.toHaveBeenCalled();
    });

    it('diag_* stage task with no inputRef and non-conventional ID reports unresolved parent instead of a guessed command', async () => {
      mockDetectFailedTasks.mockResolvedValue([
        { taskId: 'weird-stage-id', taskKind: 'diag_distiller', attemptCount: 1, maxAttempts: 3, isExhausted: false, status: 'failed', inputRef: null },
      ]);

      await handleRuntimeRecoveryFailedTasks({ workspace: '/fake/workspace', confirm: true, json: true });

      const output = JSON.parse(consoleLogSpy.mock.calls[0][0] as string);
      expect(output.tasks[0].action).toBe('failed');
      expect(output.tasks[0].reason).toContain('no authorized failed diagnosis parent');
      expect(mockRecoverFailedTask).not.toHaveBeenCalled();
    });

    it('internalization task points at run-once with its runner kind', async () => {
      mockDetectFailedTasks.mockResolvedValue([
        { taskId: 'pi-task-1', taskKind: 'scribe', attemptCount: 1, maxAttempts: 3, isExhausted: false, status: 'failed', inputRef: null },
      ]);

      await handleRuntimeRecoveryFailedTasks({ workspace: '/fake/workspace', confirm: true, json: true });

      const output = JSON.parse(consoleLogSpy.mock.calls[0][0] as string);
      const nextAction: string = output.tasks[0].nextAction;
      expect(nextAction).toContain('pd runtime internalization run-once --runner scribe');
      expect(nextAction).not.toContain('pd diagnose run');
    });

    it('mixed recovery summary splits guidance per executor instead of one command for all', async () => {
      mockDetectFailedTasks.mockResolvedValue([
        { taskId: 'diagnosis_pain-001', taskKind: 'diagnostician', attemptCount: 1, maxAttempts: 3, isExhausted: false, status: 'failed', inputRef: 'pain-001' },
        { taskId: 'diag_rootcause-diagnosis_pain-001', taskKind: 'diag_rootcause', attemptCount: 1, maxAttempts: 3, isExhausted: false, status: 'failed', inputRef: 'diagnosis_pain-001' },
        { taskId: 'pi-task-1', taskKind: 'dreamer', attemptCount: 1, maxAttempts: 3, isExhausted: false, status: 'failed', inputRef: null },
        { taskId: 'pi-task-2', taskKind: 'rollout_reviewer', attemptCount: 1, maxAttempts: 3, isExhausted: false, status: 'failed', inputRef: null },
      ]);

      await handleRuntimeRecoveryFailedTasks({ workspace: '/fake/workspace', confirm: true, json: true });

      const output = JSON.parse(consoleLogSpy.mock.calls[0][0] as string);
      expect(output.recoveredCount).toBe(4);
      const summary: string = output.nextAction;
      expect(summary).toContain('diagnostician parent task(s) (diagnosis_pain-001)');
      expect(summary).toContain('pd diagnose run --task-id <taskId>');
      expect(summary).toContain('diag_* stage task(s)');
      expect(summary).toContain('internalization task(s) (pi-task-1, pi-task-2)');
      expect(summary).toContain('run-once --runner <kind>');
      // No stale single-command claim
      expect(summary).not.toContain('Run pd runtime internalization run-once to execute recovered tasks');
    });

    it('guidance matches real command registrations (help wiring contract)', async () => {
      // cli-7-test-wiring: the commands we recommend must actually be
      // registered with the flags we name. Check the built CLI's help.
      const { execFileSync } = await import('node:child_process');
      const { getBuiltPdCliPath } = await import('../helpers/pd-cli-path.js');
      const cliPath = getBuiltPdCliPath();

      const diagnoseHelp = execFileSync('node', [cliPath, 'diagnose', 'run', '--help'], { encoding: 'utf8' });
      expect(diagnoseHelp).toContain('--task-id');
      expect(diagnoseHelp).toContain('--workspace');

      const runOnceHelp = execFileSync('node', [cliPath, 'runtime', 'internalization', 'run-once', '--help'], { encoding: 'utf8' });
      expect(runOnceHelp).toContain('--runner');
      // run-once must NOT advertise diagnostician support: the supported list
      // comes from SUPPORTED_RUNNERS (peer runners only). Since PRI-1221 the
      // help advertises peer auto-selection instead of enumerating kinds.
      expect(runOnceHelp).toMatch(/auto-select/);
      expect(runOnceHelp).toMatch(/peer/);
      expect(runOnceHelp).not.toMatch(/diag_|diagnostician/);
    });
  });

  // ── PRI-1192: machine-consumable pre-reset snapshot (Owner decision B) ─────
  // No durable ledger: the snapshot on stdout IS the record. Schema version,
  // key order, recoveredTaskIds and partial-failure reporting are the contract.

  describe('pre-reset snapshot (PRI-1192)', () => {
    it('confirm JSON emits a versioned, fixed-key-order snapshot of the previous state', async () => {
      mockDetectFailedTasks.mockResolvedValue([
        {
          taskId: 'task-err',
          taskKind: 'dreamer',
          attemptCount: 2,
          maxAttempts: 3,
          isExhausted: false,
          status: 'failed',
          inputRef: null,
          lastError: 'runtime_unavailable',
        },
        {
          taskId: 'task-noerr',
          taskKind: 'scribe',
          attemptCount: 1,
          maxAttempts: 3,
          isExhausted: false,
          status: 'failed',
          inputRef: null,
          lastError: null,
        },
      ]);

      await handleRuntimeRecoveryFailedTasks({ workspace: '/fake/workspace', confirm: true, json: true });

      const output = JSON.parse(consoleLogSpy.mock.calls[0][0] as string);
      // Top-level key order is part of the machine contract.
      expect(Object.keys(output)).toEqual([
        'schemaVersion',
        'ok',
        'mode',
        'recoveredCount',
        'skippedCount',
        'failedCount',
        'recoveredTaskIds',
        'tasks',
        'reason',
        'nextAction',
      ]);
      expect(output.schemaVersion).toBe('runtime_recovery_failed_tasks.v1');
      expect(output.ok).toBe(true);
      expect(output.recoveredTaskIds).toEqual(['task-err', 'task-noerr']);

      const withError = output.tasks.find((t: { taskId: string }) => t.taskId === 'task-err');
      expect(withError).toMatchObject({
        previousStatus: 'failed',
        previousAttemptCount: 2,
        previousMaxAttempts: 3,
        previousLastError: 'runtime_unavailable',
      });
      expect(Object.keys(withError)).toEqual([
        'taskId',
        'taskKind',
        'action',
        'previousStatus',
        'previousAttemptCount',
        'previousMaxAttempts',
        'previousLastError',
        'forceApplied',
        'reason',
        'nextAction',
      ]);

      // "有则给": the key is absent when the task had no persisted error.
      const withoutError = output.tasks.find((t: { taskId: string }) => t.taskId === 'task-noerr');
      expect(withoutError).not.toHaveProperty('previousLastError');
      expect(Object.keys(withoutError)).toEqual([
        'taskId',
        'taskKind',
        'action',
        'previousStatus',
        'previousAttemptCount',
        'previousMaxAttempts',
        'forceApplied',
        'reason',
        'nextAction',
      ]);
    });

    it('a mid-sweep failure keeps already-recovered tasks and exits non-zero with a nextAction', async () => {
      mockDetectFailedTasks.mockResolvedValue([
        {
          taskId: 'task-ok',
          taskKind: 'dreamer',
          attemptCount: 1,
          maxAttempts: 3,
          isExhausted: false,
          status: 'failed',
          inputRef: null,
          lastError: null,
        },
        {
          taskId: 'task-boom',
          taskKind: 'scribe',
          attemptCount: 1,
          maxAttempts: 3,
          isExhausted: false,
          status: 'failed',
          inputRef: null,
          lastError: null,
        },
      ]);
      mockRecoverFailedTask.mockImplementation(async (taskId: string) => {
        if (taskId === 'task-boom') throw new Error('database is locked');
        return {
          taskId,
          previousStatus: 'failed',
          newStatus: 'pending',
          attemptCount: 0,
          maxAttempts: 3,
          forceApplied: false,
        };
      });

      await handleRuntimeRecoveryFailedTasks({ workspace: '/fake/workspace', confirm: true, json: true });

      const output = JSON.parse(consoleLogSpy.mock.calls[0][0] as string);
      // cli-5: the successful reset is reported, never swallowed by the error.
      expect(output.ok).toBe(false);
      expect(output.recoveredCount).toBe(1);
      expect(output.failedCount).toBe(1);
      expect(output.recoveredTaskIds).toEqual(['task-ok']);
      expect(output.tasks.map((t: { action: string }) => t.action)).toEqual(['recovered', 'failed']);
      expect(output.tasks[1].reason).toContain('database is locked');
      // cli-6: the operator gets the recovery path for the task that failed.
      expect(output.nextAction).toContain('Inspect the');
      expect(process.exitCode).toBe(1);
    });

    it('--json keeps stdout to one JSON document and does not emit human text', async () => {
      mockDetectFailedTasks.mockResolvedValue([
        {
          taskId: 'task-1',
          taskKind: 'dreamer',
          attemptCount: 1,
          maxAttempts: 3,
          isExhausted: false,
          status: 'failed',
          inputRef: null,
          lastError: null,
        },
      ]);

      await handleRuntimeRecoveryFailedTasks({ workspace: '/fake/workspace', confirm: true, json: true });

      // cli-1: exactly one machine document, no human summary on either
      // stream (a captured stderr line becomes a second record for callers
      // that treat both streams as "one JSON per invocation").
      expect(consoleLogSpy).toHaveBeenCalledTimes(1);
      expect(() => JSON.parse(consoleLogSpy.mock.calls[0][0] as string)).not.toThrow();
      expect(consoleErrorSpy).not.toHaveBeenCalled();
    });
  });

  it('error outputs declare their own schema version, not the snapshot schema (PRI-1192)', async () => {
    await handleRuntimeRecoveryFailedTasks({ workspace: '/fake/workspace', dryRun: true, confirm: true, json: true });

    const output = JSON.parse(consoleLogSpy.mock.calls[0][0] as string);
    expect(output.schemaVersion).toBe('runtime_recovery_failed_tasks.error.v1');
    expect(Object.keys(output)).toEqual(['schemaVersion', 'ok', 'reason', 'nextAction']);
    expect(output).not.toHaveProperty('tasks');
  });
});
