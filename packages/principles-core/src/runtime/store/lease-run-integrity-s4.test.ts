import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { RuntimeStateManager } from './runtime-state-manager.js';
import { InternalizationChainIntegrityReadModel } from '../internalization-chain-integrity-read-model.js';
import { InternalizationIntegrityRemediation } from '../internalization-integrity-remediation.js';
import type { SqliteConnection } from './sqlite-connection.js';
import { bindAcquiredLeaseRun } from './lifecycle/lease-run-binding.js';
import { InternalizationOrchestrator } from '../internalization/internalization-orchestrator.js';
import { InternalizationQueueReadModel } from '../internalization-queue-read-model.js';

const TASK = 's4-d-diagnosis';
const OWNER = 'shared-owner';

describe('S4-D lease/run integrity in real state.db', () => {
  let workspace: string;
  let first: RuntimeStateManager;
  let second: RuntimeStateManager;
  beforeEach(async () => {
    workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-s4d-'));
    first = new RuntimeStateManager({ workspaceDir: workspace });
    second = new RuntimeStateManager({ workspaceDir: workspace });
    await first.initialize();
    await second.initialize();
    await first.createTask({ taskId: TASK, taskKind: 'diagnostician', status: 'pending', attemptCount: 0, maxAttempts: 3 });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await first.close();
    await second.close();
    fs.rmSync(workspace, { recursive: true, force: true });
  });

  function expire(): void {
    first.connection.getDb().prepare('UPDATE tasks SET lease_expires_at = ? WHERE task_id = ?')
      .run(new Date(Date.now() - 60_000).toISOString(), TASK);
  }

  async function insertLegacyRun(runId: string): Promise<void> {
    await first.runStore.createRun({
      taskId: TASK, runId, runtimeKind: 'pi-ai', executionStatus: 'running', startedAt: '2025-01-01T00:00:00.000Z', attemptNumber: 0,
    });
  }

  it('normal expiry closes exactly the acquired run, re-acquisition settles once, and legacy rows stay unverified', async () => {
    await insertLegacyRun('legacy-running');
    const firstLease = await first.acquireLeaseDetailed({ taskId: TASK, owner: OWNER, runtimeKind: 'pi-ai' });
    expire();
    expect(await second.recoverTask(TASK)).toMatchObject({ newStatus: 'retry_wait' });
    expect(await second.recoverTask(TASK)).toBeNull();
    expect(await first.getRun(firstLease.runId)).toMatchObject({ executionStatus: 'failed', errorCategory: 'lease_expired' });
    expect(await first.getRun('legacy-running')).toMatchObject({ executionStatus: 'running' });
    expire();
    const next = await second.acquireLeaseDetailed({ taskId: TASK, owner: OWNER, runtimeKind: 'pi-ai' });
    const activeLinks = new InternalizationChainIntegrityReadModel({ workspaceDir: workspace }).check().brokenLinks;
    expect(activeLinks).toContainEqual(expect.objectContaining({ type: 'running_run_unverified', runId: 'legacy-running' }));
    expect(activeLinks.some(link => link.runId === next.runId)).toBe(false);
    const oldFence = { taskId: TASK, owner: OWNER, leaseGeneration: firstLease.leaseGeneration };
    await expect(first.markTaskSucceeded(TASK, 'old', oldFence, firstLease.runId)).rejects.toMatchObject({ category: 'lease_conflict' });
    await expect(first.markTaskSucceeded(TASK, 'old', oldFence, next.runId)).rejects.toMatchObject({ category: 'lease_conflict' });
    const currentFence = { taskId: TASK, owner: OWNER, leaseGeneration: next.leaseGeneration };
    await second.markTaskSucceeded(TASK, 'current', currentFence, next.runId);
    await expect(second.markTaskSucceeded(TASK, 'duplicate', currentFence, next.runId)).rejects.toMatchObject({ category: 'lease_conflict' });
    expect((await second.getTask(TASK))?.resultRef).toBe('current');
    expect(await second.getRun(next.runId)).toMatchObject({ executionStatus: 'succeeded' });

    const after = new InternalizationChainIntegrityReadModel({ workspaceDir: workspace }).check();
    expect(after.brokenLinks).toContainEqual(expect.objectContaining({ type: 'running_run_unverified', runId: 'legacy-running' }));
    new InternalizationIntegrityRemediation({ workspaceDir: workspace }).repair({ dryRun: false });
    expect(await first.getRun('legacy-running')).toMatchObject({ executionStatus: 'running' });
    expect((await second.getTask(TASK))?.resultRef).toBe('current');
  });

  it('reports a due reviewer blocked by its failed parent and leases an independent ready retry', async () => {
    const dependency = 'scribe-parent';
    const reviewer = 'reviewer-retry';
    const metadata = (dependencyTaskIds: string[]) => JSON.stringify({
      pi_metadata: { channel: 'prompt', timeoutMs: 60_000, dependencyTaskIds, inputArtifactRefs: [], outputArtifactRefs: [] },
    });
    await first.createTask({ taskId: dependency, taskKind: 'scribe', status: 'failed', attemptCount: 3, maxAttempts: 3 });
    await first.createTask({
      taskId: reviewer, taskKind: 'rollout_reviewer', status: 'retry_wait', attemptCount: 1, maxAttempts: 3,
      leaseExpiresAt: '2025-01-01T00:00:00.000Z', lastError: 'lease_expired', diagnosticJson: metadata([dependency]),
    });
    const readModel = new InternalizationQueueReadModel(first);
    expect((await readModel.getSnapshot()).dependencyFailedSummary).toEqual({
      count: 1, samples: [{ taskId: reviewer, taskKind: 'rollout_reviewer', failedDependencies: [dependency] }],
    });
    const orchestrator = new InternalizationOrchestrator({ stateManager: first }, { owner: OWNER, runtimeKind: 'pi-ai' });
    expect(await orchestrator.wakeOnce('rollout_reviewer')).toMatchObject({ decision: 'no_ready_tasks', reason: 'all_dependency_failed' });
    expect((await first.getTask(reviewer))?.status).toBe('retry_wait');
    expect(await first.getRunsByTask(reviewer)).toHaveLength(0);
    const ready = 'reviewer-ready';
    await first.createTask({ taskId: 'scribe-complete', taskKind: 'scribe', status: 'succeeded', attemptCount: 1, maxAttempts: 3 });
    await first.createTask({
      taskId: ready, taskKind: 'rollout_reviewer', status: 'retry_wait', attemptCount: 1, maxAttempts: 3,
      leaseExpiresAt: '2025-01-01T00:00:00.000Z', diagnosticJson: metadata(['scribe-complete']),
    });
    expect((await readModel.getSnapshot()).readyTasks).toContainEqual(expect.objectContaining({ taskId: ready }));
    expect(await orchestrator.wakeOnce('rollout_reviewer')).toMatchObject({ decision: 'leased', taskId: ready, attemptCount: 2 });
    expect(await first.getRunsByTask(ready)).toHaveLength(1);
    expect((await first.getTask(reviewer))?.status).toBe('retry_wait');
  });

  it('schema quarantine does not turn a malformed unbound running row into a known outcome', async () => {
    await insertLegacyRun('legacy-malformed');
    const d = first.connection.getDb();
    d.prepare('UPDATE runs SET error_category = ? WHERE run_id = ?').run('unrecognized', 'legacy-malformed');
    const before = d.prepare('SELECT * FROM runs WHERE run_id = ?').get('legacy-malformed');
    const result = new InternalizationIntegrityRemediation({ workspaceDir: workspace }).repair({ dryRun: false });
    expect(result.actions).toContainEqual(expect.objectContaining({ targetId: 'legacy-malformed', type: 'running_run_unverified', action: 'refuse_repair' }));
    expect(result.actions).toContainEqual(expect.objectContaining({ targetId: 'legacy-malformed', type: 'malformed_run_row', action: 'refuse_repair' }));
    expect(d.prepare('SELECT * FROM runs WHERE run_id = ?').get('legacy-malformed')).toEqual(before);
  });

  it('integrity repair cannot guess the latest running row even when its timestamp is later', async () => {
    const lease = await first.acquireLeaseDetailed({ taskId: TASK, owner: OWNER, runtimeKind: 'pi-ai' });
    await insertLegacyRun('legacy-latest');
    first.connection.getDb().prepare('UPDATE runs SET started_at = ? WHERE run_id = ?')
      .run('2099-01-01T00:00:00.000Z', 'legacy-latest');
    expire();
    const repaired = new InternalizationIntegrityRemediation({ workspaceDir: workspace }).repair({ dryRun: false });
    expect(repaired.actions).toContainEqual(expect.objectContaining({ type: 'lease_stuck', recommendedAction: 'force_expire_lease' }));
    expect(await first.getRun(lease.runId)).toMatchObject({ executionStatus: 'failed', errorCategory: 'lease_expired' });
    expect(await first.getRun('legacy-latest')).toMatchObject({ executionStatus: 'running' });
    expect((await first.getTask(TASK))?.status).toBe('pending');
  });

  it('integrity repair refuses an expired snapshot after a new live acquisition', async () => {
    const lease = await first.acquireLeaseDetailed({ taskId: TASK, owner: OWNER, runtimeKind: 'pi-ai' });
    expire();
    const repair = new InternalizationIntegrityRemediation({ workspaceDir: workspace });
    const privateRepair = repair as unknown as { openWriteConnection(): SqliteConnection };
    const realOpen = privateRepair.openWriteConnection.bind(repair);
    vi.spyOn(privateRepair, 'openWriteConnection').mockImplementationOnce(() => {
      const db = second.connection.getDb();
      db.transaction(() => {
        const now = new Date().toISOString();
        const generation = lease.leaseGeneration + 2;
        db.prepare("UPDATE tasks SET status = 'retry_wait', lease_owner = NULL, lease_expires_at = ?, lease_generation = ? WHERE task_id = ?")
          .run(now, generation - 1, TASK);
        db.prepare("UPDATE runs SET execution_status = 'failed', ended_at = ? WHERE run_id = ?").run(now, lease.runId);
        db.prepare("UPDATE tasks SET status = 'leased', lease_owner = ?, lease_expires_at = ?, lease_generation = ?, attempt_count = 2 WHERE task_id = ?")
          .run(OWNER, new Date(Date.now() + 60_000).toISOString(), generation, TASK);
        db.prepare("INSERT INTO runs (run_id, task_id, runtime_kind, execution_status, started_at, attempt_number, created_at, updated_at) VALUES ('new-live', ?, 'pi-ai', 'running', ?, 2, ?, ?)")
          .run(TASK, now, now, now);
        bindAcquiredLeaseRun(db, { taskId: TASK, owner: OWNER, leaseGeneration: generation, runId: 'new-live' });
      }).immediate();
      return realOpen();
    });
    const result = repair.repair({ dryRun: false });
    expect(result.actions).toContainEqual(expect.objectContaining({ type: 'lease_stuck', recommendedAction: 'manual_intervention' }));
    expect(result.repairedCount).toBe(0);
    expect(await second.getTask(TASK)).toMatchObject({ status: 'leased', leaseGeneration: lease.leaseGeneration + 2 });
    expect(await second.getRun('new-live')).toMatchObject({ executionStatus: 'running' });
  });
});
