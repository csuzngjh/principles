/**
 * RuntimeStateManager integration tests — task/run truth alignment.
 *
 * Verifies:
 *   - acquireLease increments task.attemptCount and creates run with attemptNumber
 *   - markTaskSucceeded updates latest run to succeeded with endedAt
 *   - markTaskFailed updates latest run to failed with errorCategory
 *   - recovery uses correct task.attemptCount for maxAttempts enforcement
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { RuntimeStateManager } from './runtime-state-manager.js';
import type { TaskRecord } from '../task-status.js';
import { storeEmitter } from './event-emitter.js';

function makeTaskInput(taskId: string, overrides: Partial<Omit<TaskRecord, 'createdAt' | 'updatedAt'>> = {}): Omit<TaskRecord, 'createdAt' | 'updatedAt'> {
  return {
    taskId,
    taskKind: 'diagnostician',
    status: 'pending',
    attemptCount: 0,
    maxAttempts: 3,
    ...overrides,
  };
}

describe('RuntimeStateManager task/run truth alignment', () => {
  const tmpDir = path.join(os.tmpdir(), `pd-rsm-test-${process.pid}-${Date.now()}`);
   
  let mgr: RuntimeStateManager;

  beforeEach(async () => {
    const testDir = path.join(tmpDir, `test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    fs.mkdirSync(testDir, { recursive: true });
    mgr = new RuntimeStateManager({ workspaceDir: testDir });
    await mgr.initialize();
  });

  afterEach(() => {
    mgr.close();
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore cleanup errors on Windows
    }
  });

  // ── acquireLease increments task.attemptCount ────────────────────────────────

  it('first acquireLease sets task.attemptCount=1 and run.attemptNumber=1', async () => {
    await mgr.createTask(makeTaskInput('task-attempt-1'));
    const __lease1 = await mgr.acquireLeaseDetailed({ taskId: 'task-attempt-1', owner: 'agent-1', runtimeKind: 'openclaw' });
    expect(__lease1.task.attemptCount).toBe(1);
    const runs = await mgr.getRunsByTask('task-attempt-1');
    expect(runs).toHaveLength(1);
    const [run0] = runs;
    if (!run0) return;
    expect(run0.attemptNumber).toBe(1);
    expect(run0.executionStatus).toBe('running');
    expect(run0.endedAt).toBeUndefined();
  });

  it('second acquireLease (after expired lease) sets task.attemptCount=2 and run.attemptNumber=2', async () => {
    await mgr.createTask(makeTaskInput('task-attempt-2'));
    const __lease2 = await mgr.acquireLeaseDetailed({ taskId: 'task-attempt-2', owner: 'agent-1', runtimeKind: 'openclaw' });
    const taskAfter1 = await mgr.getTask('task-attempt-2');
    if (!taskAfter1) return;
    expect(taskAfter1.attemptCount).toBe(1);
    await mgr.updateTask('task-attempt-2', { leaseExpiresAt: new Date(Date.now() - 60_000).toISOString() });
    const sweep = await mgr.runRecoverySweep();
    expect(sweep.recovered).toBe(1);
    const taskAfterSweep = await mgr.getTask('task-attempt-2');
    if (!taskAfterSweep) return;
    expect(taskAfterSweep.status).toBe('retry_wait');

    const __lease3 = await mgr.acquireLeaseDetailed({ taskId: 'task-attempt-2', owner: 'agent-2', runtimeKind: 'openclaw' });
    expect(__lease3.task.attemptCount).toBe(2);
    const runs = await mgr.getRunsByTask('task-attempt-2');
    expect(runs).toHaveLength(2);
    const [r0, r1] = runs;
    if (!r0 || !r1) return;
    expect(r0.attemptNumber).toBe(1);
    expect(r1.attemptNumber).toBe(2);
    expect(r1.executionStatus).toBe('running');
  });

  // ── markTaskSucceeded updates run to terminal state ──────────────────────────

  it('markTaskSucceeded updates latest run to succeeded with endedAt', async () => {
    await mgr.createTask(makeTaskInput('task-succeeded'));
    const __lease4 = await mgr.acquireLeaseDetailed({ taskId: 'task-succeeded', owner: 'agent-1', runtimeKind: 'openclaw' });
    await mgr.markTaskSucceeded('task-succeeded', 'output-ref-abc', { taskId: 'task-succeeded', owner: 'agent-1', leaseGeneration: __lease4.leaseGeneration }, __lease4.runId);
    const runs = await mgr.getRunsByTask('task-succeeded');
    expect(runs).toHaveLength(1);
    const [run0] = runs;
    if (!run0) return;
    expect(run0.executionStatus).toBe('succeeded');
    expect(run0.endedAt).toBeTruthy();
    expect(run0.reason).toBe('task_completed');
    // SPEC §5.3: the fenced terminal writer owns task/run STATUS only. The
    // runner publishes the authoritative run output with its artifact;
    // the durable completion reference lives on the task row.
    expect(run0.outputRef).toBeUndefined();
    const task = await mgr.getTask('task-succeeded');
    if (!task) return;
    expect(task.status).toBe('succeeded');
    expect(task.resultRef).toBe('output-ref-abc');
  });

  it('captures output only for the current fenced run and preserves the swept run and telemetry', async () => {
    const taskId = 'task-fenced-output-capture';
    const owner = 'same-worker-role';
    const telemetry = vi.spyOn(storeEmitter, 'emitTelemetry');
    let cold: RuntimeStateManager | undefined;
    try {
      await mgr.createTask(makeTaskInput(taskId));
      const first = await mgr.acquireLeaseDetailed({ taskId, owner, runtimeKind: 'openclaw' });
      const original = { taskId, owner, leaseGeneration: first.leaseGeneration };
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(Date.parse(first.task.leaseExpiresAt ?? '') + 1);
      cold = new RuntimeStateManager({ workspaceDir: mgr.workspaceDir, retryPolicyConfig: {
        baseDelayMs: 20, maxDelayMs: 100, jitterFactor: 0,
      } });
      await cold.initialize();
      expect(await cold.runRecoverySweep()).toEqual({ recovered: 1, errors: [] });
      const abandoned = await cold.runStore.getRun(first.runId);
      expect(abandoned).toMatchObject({ executionStatus: 'failed', reason: 'lease_expired' });
      vi.setSystemTime(Date.parse((await cold.getTask(taskId))?.leaseExpiresAt ?? '') + 1);
      const second = await cold.acquireLeaseDetailed({ taskId, owner, runtimeKind: 'openclaw' });
      const current = { taskId, owner, leaseGeneration: second.leaseGeneration };
      telemetry.mockClear();

      const time = new Date().toISOString();
      const artifact = { artifactId: 'fixture-capture', artifactKind: 'principle' as const, sourceTaskId: taskId, lineageArtifactIds: [], validationStatus: 'pending' as const, contentJson: '{}', createdAt: time, updatedAt: time };
      await expect(mgr.commitPIArtifactAndFinalize({ fence: original, runId: first.runId, outputPayload: '{"late":true}', resultRef: 'fixture://stale', artifact }))
        .rejects.toMatchObject({ category: 'lease_conflict' });
      await expect(cold.commitPIArtifactAndFinalize({ fence: current, runId: first.runId, outputPayload: '{"wrongRun":true}', resultRef: 'fixture://wrong-run', artifact }))
        .rejects.toMatchObject({ category: 'lease_conflict' });
      expect(await cold.piArtifactStore.getArtifactById(artifact.artifactId)).toBeNull();
      expect(await cold.runStore.getRun(first.runId)).toEqual(abandoned);
      expect(telemetry).not.toHaveBeenCalled();

      const outputPayload = '{"winner":true}';
      await cold.commitPIArtifactAndFinalize({
        fence: current, runId: second.runId, resultRef: 'fixture://successful-publication', outputPayload,
        artifact: { artifactId: 'fixture-capture', artifactKind: 'principle', sourceTaskId: taskId, lineageArtifactIds: [], validationStatus: 'pending', contentJson: outputPayload, createdAt: time, updatedAt: time },
      });
      expect((await cold.getTask(taskId))?.status).toBe('succeeded');
      expect(telemetry.mock.calls.filter(([event]) => event.eventType === 'run_completed')).toEqual([[expect.objectContaining({
        eventType: 'run_completed', payload: expect.objectContaining({ runId: second.runId }),
      })]]);
      expect(await cold.runStore.getRun(second.runId)).toMatchObject({
        outputPayload, executionStatus: 'succeeded', reason: 'task_completed',
      });
      expect(await cold.runStore.getRun(first.runId)).toEqual(abandoned);
    } finally {
      vi.useRealTimers();
      telemetry.mockRestore();
      await cold?.close();
    }
  });

  // ── markTaskFailed updates run to terminal state ─────────────────────────────

  it('markTaskFailed updates latest run to failed with errorCategory', async () => {
    await mgr.createTask(makeTaskInput('task-failed'));
    const __lease5 = await mgr.acquireLeaseDetailed({ taskId: 'task-failed', owner: 'agent-1', runtimeKind: 'openclaw' });
    await mgr.markTaskFailed('task-failed', 'lease_conflict', undefined, { taskId: 'task-failed', owner: 'agent-1', leaseGeneration: __lease5.leaseGeneration }, __lease5.runId);
    const runs = await mgr.getRunsByTask('task-failed');
    expect(runs).toHaveLength(1);
    const [run0] = runs;
    if (!run0) return;
    expect(run0.executionStatus).toBe('failed');
    expect(run0.endedAt).toBeTruthy();
    expect(run0.reason).toBe('task_failed');
    expect(run0.errorCategory).toBe('lease_conflict');
    const task = await mgr.getTask('task-failed');
    if (!task) return;
    expect(task.status).toBe('failed');
    expect(task.lastError).toBe('lease_conflict');
  });

  // ── attemptCount + maxAttempts enforcement ───────────────────────────────────

  it('recovery uses task.attemptCount to enforce maxAttempts termination', async () => {
    // maxAttempts=3: after 3 lease expirations, recovery moves to failed
    await mgr.createTask(makeTaskInput('task-max-attempts', { attemptCount: 0, maxAttempts: 3 }));

    const __lease6 = await mgr.acquireLeaseDetailed({ taskId: 'task-max-attempts', owner: 'agent-1', runtimeKind: 'openclaw' });
    let task = await mgr.getTask('task-max-attempts');
    if (!task) return;
    expect(task.attemptCount).toBe(1);
    await mgr.updateTask('task-max-attempts', { leaseExpiresAt: new Date(Date.now() - 60_000).toISOString() });
    let sweep = await mgr.runRecoverySweep();
    expect(sweep.recovered).toBe(1);
    task = await mgr.getTask('task-max-attempts');
    if (!task) return;
    expect(task.status).toBe('retry_wait');

    const __lease7 = await mgr.acquireLeaseDetailed({ taskId: 'task-max-attempts', owner: 'agent-2', runtimeKind: 'openclaw' });
    task = await mgr.getTask('task-max-attempts');
    if (!task) return;
    expect(task.attemptCount).toBe(2);
    await mgr.updateTask('task-max-attempts', { leaseExpiresAt: new Date(Date.now() - 60_000).toISOString() });
    sweep = await mgr.runRecoverySweep();
    expect(sweep.recovered).toBe(1);
    task = await mgr.getTask('task-max-attempts');
    if (!task) return;
    expect(task.status).toBe('retry_wait');

    const __lease8 = await mgr.acquireLeaseDetailed({ taskId: 'task-max-attempts', owner: 'agent-3', runtimeKind: 'openclaw' });
    task = await mgr.getTask('task-max-attempts');
    if (!task) return;
    expect(task.attemptCount).toBe(3);
    await mgr.updateTask('task-max-attempts', { leaseExpiresAt: new Date(Date.now() - 60_000).toISOString() });
    sweep = await mgr.runRecoverySweep();
    expect(sweep.recovered).toBe(1);

    task = await mgr.getTask('task-max-attempts');
    if (!task) return;
    expect(task.status).toBe('failed');
    expect(task.lastError).toBe('max_attempts_exceeded');
    const runs = await mgr.getRunsByTask('task-max-attempts');
    expect(runs).toHaveLength(3);
  });

  // ── retry_wait preserves attemptCount across recovery ───────────────────────

  it('retry_wait preserves attemptCount after recovery', async () => {
    await mgr.createTask(makeTaskInput('task-retry-preserve', { attemptCount: 1, maxAttempts: 3 }));
    const __lease9 = await mgr.acquireLeaseDetailed({ taskId: 'task-retry-preserve', owner: 'agent-1', runtimeKind: 'openclaw' });
    // Simulate expired lease
    await mgr.updateTask('task-retry-preserve', { leaseExpiresAt: new Date(Date.now() - 60_000).toISOString() });
    await mgr.runRecoverySweep();

    let task = await mgr.getTask('task-retry-preserve');
    if (!task) return;
    expect(task.status).toBe('retry_wait');
    // SPEC-PRI-1047 epoch-local counting: the seeded counter (1) + the consumed
    // lease attempt = 2; the sweep must preserve THAT, not reset or re-derive it.
    expect(task.attemptCount).toBe(2);

    const __lease10 = await mgr.acquireLeaseDetailed({ taskId: 'task-retry-preserve', owner: 'agent-2', runtimeKind: 'openclaw' });
    task = await mgr.getTask('task-retry-preserve');
    if (!task) return;
    // SPEC-PRI-1047: attempt_count is the task's own (epoch-local) budget counter —
    // each lease consumes one attempt ON TOP of it (never overwritten by the
    // global run ordinal). Seeded 1 + lease + re-lease = 3.
    expect(task.attemptCount).toBe(3);
    expect(task.status).toBe('leased');
  });

  // ── markTaskSucceeded clears stale lastError ──────────────────────────────

  it('markTaskSucceeded clears lastError from previous failed attempt', async () => {
    // Simulate: task fails → retry_wait → re-lease → succeed
    await mgr.createTask(makeTaskInput('task-retry-clear-error', { attemptCount: 0, maxAttempts: 3 }));

    // First attempt: lease → fail → retry_wait
    const __lease11 = await mgr.acquireLeaseDetailed({ taskId: 'task-retry-clear-error', owner: 'agent-1', runtimeKind: 'openclaw' });
    await mgr.markTaskRetryWait('task-retry-clear-error', 'output_invalid', undefined, { taskId: 'task-retry-clear-error', owner: 'agent-1', leaseGeneration: __lease11.leaseGeneration }, __lease11.runId);

    let task = await mgr.getTask('task-retry-clear-error');
    if (!task) return;
    expect(task.status).toBe('retry_wait');
    expect(task.lastError).toBe('output_invalid');

    // Second attempt: lease → succeed
    const __lease12 = await mgr.acquireLeaseDetailed({ taskId: 'task-retry-clear-error', owner: 'agent-2', runtimeKind: 'openclaw' });
    await mgr.markTaskSucceeded('task-retry-clear-error', 'commit://abc123', { taskId: 'task-retry-clear-error', owner: 'agent-2', leaseGeneration: __lease12.leaseGeneration }, __lease12.runId);

    task = await mgr.getTask('task-retry-clear-error');
    if (!task) return;
    expect(task.status).toBe('succeeded');
    expect(task.lastError).toBeNull(); // stale error cleared (implementation sets lastError: null)

    // Verify old run still has its error_category (history preserved)
    const runs = await mgr.getRunsByTask('task-retry-clear-error');
    expect(runs).toHaveLength(2);
    // First run: failed
    const [run0, run1] = runs;
    if (!run0) return;
    expect(run0.executionStatus).toBe('failed');
    expect(run0.errorCategory).toBe('output_invalid');
    // Second run: succeeded
    if (!run1) return;
    expect(run1.executionStatus).toBe('succeeded');
  });
});
