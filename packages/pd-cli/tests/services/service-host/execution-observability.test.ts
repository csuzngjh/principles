/**
 * Per-workspace execution observability (P3 background throughput/execution
 * observability): the pure projection's strict semantics, and the readonly
 * store reader against REAL SQLite state.db fixtures in temp workspaces
 * (ERR-208 isolation: everything under os.tmpdir, nothing touches real
 * homes or host roots).
 *
 * The honesty contract under test:
 *   - missing state.db → explicit `unavailable/state_db_missing`, never a
 *     fake healthy zero, and the reader never creates the file;
 *   - an existing but EMPTY store → `ok` with true zero counts (the store
 *     WAS read — an empty queue, not a backlog);
 *   - unreadable/corrupt → `unavailable` with reason + nextAction;
 *   - pending is a status count, retry_wait splits due/backoff by the
 *     production backoff rule, leased ≠ executed, runs count verbatim
 *     execution statuses, runner durations are nearest-rank over usable
 *     samples only.
 */
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { RuntimeStateManager, createPITaskDiagnosticJson, getDefaultPdConfig } from '@principles/core/runtime';
import {
  projectExecutionObservability,
  readWorkspaceExecutionObservability,
  inspectStateDbPresence,
  EXECUTION_OBSERVABILITY_RUN_SAMPLE_LIMIT,
  type ExecutionObservabilityProjectionInput,
} from '../../../src/services/service-host/status/execution-observability.js';

const dirs: string[] = [];
function tempDir(prefix = 'pd-sh-obs-'): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const NOW = Date.parse('2026-11-30T12:00:00.000Z');
const iso = (ms: number): string => new Date(ms).toISOString();

// ── Pure projection fixtures ──

function projectionInput(overrides: Partial<ExecutionObservabilityProjectionInput> = {}): ExecutionObservabilityProjectionInput {
  return {
    nowMs: NOW,
    windowHours: 24,
    aggregate: {
      pendingCount: 0,
      oldestPendingCreatedAt: null,
      oldestPendingTaskKind: null,
      failedCount: 0,
      needsHumanReviewCount: 0,
      retryWaitCount: 0,
    },
    leasedTasks: [],
    retryWaitTasks: [],
    leasedScanReachedLimit: false,
    retryWaitScanReachedLimit: false,
    runSamples: [],
    runSampleLimit: EXECUTION_OBSERVABILITY_RUN_SAMPLE_LIMIT,
    ...overrides,
  };
}

describe('projectExecutionObservability — strict semantics (pure)', () => {
  it('zero input is an honest EMPTY queue: state ok, all counts zero, oldestWaiting null', () => {
    const out = projectExecutionObservability(projectionInput());
    expect(out.state).toBe('ok');
    if (out.state !== 'ok') return;
    expect(out.queue.statusPendingCount).toBe(0);
    expect(out.queue.retryWaitCount).toBe(0);
    expect(out.queue.leasedCount).toBe(0);
    expect(out.queue.failedCount).toBe(0);
    expect(out.queue.needsHumanReviewCount).toBe(0);
    expect(out.queue.oldestWaiting).toBeNull();
    expect(out.runs.attemptedCount).toBe(0);
    expect(out.runs.slowestRunner).toBeNull();
    expect(out.runs.runners).toHaveLength(0);
  });

  it('retry_wait splits due vs in-backoff by the production backoff rule (leaseExpiresAt witness)', () => {
    const out = projectExecutionObservability(projectionInput({
      aggregate: {
        pendingCount: 0, oldestPendingCreatedAt: null, oldestPendingTaskKind: null,
        failedCount: 0, needsHumanReviewCount: 0, retryWaitCount: 3,
      },
      retryWaitTasks: [
        { taskKind: 'dreamer', createdAt: iso(NOW - 5_000), leaseExpiresAt: iso(NOW - 1_000) }, // past → due
        { taskKind: 'scribe', createdAt: iso(NOW - 4_000), leaseExpiresAt: iso(NOW + 60_000) }, // future → backoff
        { taskKind: 'evaluator', createdAt: iso(NOW - 3_000), leaseExpiresAt: undefined }, // missing → due (production rule)
      ],
    }));
    if (out.state !== 'ok') throw new Error('expected ok');
    expect(out.queue.retryWaitCount).toBe(3);
    expect(out.queue.retryWaitDueCount).toBe(2);
    expect(out.queue.retryWaitInBackoffCount).toBe(1);
  });

  it('non-runner kinds never leak into runner-scoped queue/run metrics', () => {
    const out = projectExecutionObservability(projectionInput({
      retryWaitTasks: [
        { taskKind: 'diagnostician', createdAt: iso(NOW - 5_000), leaseExpiresAt: iso(NOW - 1_000) },
      ],
      leasedTasks: [
        { taskKind: 'diag_router', createdAt: iso(NOW - 5_000), leaseExpiresAt: iso(NOW - 1_000) },
      ],
      runSamples: [
        { taskKind: 'diag_rootcause', startedAt: iso(NOW - 2_000), endedAt: iso(NOW - 1_000), executionStatus: 'succeeded' },
      ],
    }));
    if (out.state !== 'ok') throw new Error('expected ok');
    expect(out.queue.retryWaitDueCount).toBe(0);
    expect(out.queue.leasedCount).toBe(0);
    expect(out.runs.attemptedCount).toBe(0);
    expect(out.runs.runners).toHaveLength(0);
  });

  it('leased counting: expired lease witness counts separately; missing/unparseable expiry is unknown, not expired', () => {
    const out = projectExecutionObservability(projectionInput({
      leasedTasks: [
        { taskKind: 'dreamer', createdAt: iso(NOW - 5_000), leaseExpiresAt: iso(NOW - 1) }, // expired
        { taskKind: 'scribe', createdAt: iso(NOW - 5_000), leaseExpiresAt: iso(NOW + 60_000) }, // active
        { taskKind: 'artificer', createdAt: iso(NOW - 5_000), leaseExpiresAt: undefined }, // unknown — not expired
        { taskKind: 'evaluator', createdAt: iso(NOW - 5_000), leaseExpiresAt: 'not-a-date' }, // unknown — not expired
      ],
    }));
    if (out.state !== 'ok') throw new Error('expected ok');
    expect(out.queue.leasedCount).toBe(4);
    expect(out.queue.expiredActiveLeaseCount).toBe(1);
  });

  it('oldest waiting spans pending AND retry_wait — the older of the two witnesses wins with its status/kind', () => {
    const out = projectExecutionObservability(projectionInput({
      aggregate: {
        pendingCount: 2,
        oldestPendingCreatedAt: iso(NOW - 3_600_000), // 1h pending dreamer
        oldestPendingTaskKind: 'dreamer',
        failedCount: 0, needsHumanReviewCount: 0, retryWaitCount: 1,
      },
      retryWaitTasks: [
        { taskKind: 'scribe', createdAt: iso(NOW - 7_200_000), leaseExpiresAt: iso(NOW + 60_000) }, // 2h retry scribe — older
      ],
    }));
    if (out.state !== 'ok') throw new Error('expected ok');
    expect(out.queue.oldestWaiting?.status).toBe('retry_wait');
    expect(out.queue.oldestWaiting?.taskKind).toBe('scribe');
    expect(out.queue.oldestWaiting?.ageMs).toBe(7_200_000);
  });

  it('run durations: nearest-rank percentiles over usable samples only; active/undated runs excluded but visible via the count gap', () => {
    const sample = (taskKind: string, durationMs: number, status = 'succeeded'): { taskKind: string; startedAt: string; endedAt: string | null; executionStatus: string } => ({
      taskKind,
      startedAt: iso(NOW - durationMs - 1_000),
      endedAt: iso(NOW - 1_000),
      executionStatus: status,
    });
    const out = projectExecutionObservability(projectionInput({
      runSamples: [
        sample('dreamer', 10_000),
        sample('dreamer', 20_000),
        sample('dreamer', 30_000),
        sample('dreamer', 40_000),
        { taskKind: 'dreamer', startedAt: iso(NOW - 5_000), endedAt: null, executionStatus: 'running' }, // active — no duration
        sample('evaluator', 400_000, 'failed'),
      ],
    }));
    if (out.state !== 'ok') throw new Error('expected ok');
    expect(out.runs.attemptedCount).toBe(6);
    expect(out.runs.activeRunCount).toBe(1);
    expect(out.runs.countsByExecutionStatus).toMatchObject({ succeeded: 4, failed: 1, running: 1 });
    const dreamer = out.runs.runners.find((r) => r.taskKind === 'dreamer');
    expect(dreamer?.sampleCount).toBe(5);
    expect(dreamer?.durationMs.sampleCount).toBe(4); // the running sample is visible as the gap
    expect(dreamer?.durationMs.p50Ms).toBe(20_000);
    expect(dreamer?.durationMs.maxMs).toBe(40_000);
    // slowest = highest max duration across runner kinds, measurement explicit
    expect(out.runs.slowestRunner).toEqual({ taskKind: 'evaluator', measurement: 'max_duration_ms', durationMs: 400_000 });
    const evaluator = out.runs.runners.find((r) => r.taskKind === 'evaluator');
    expect(evaluator?.failedCount).toBe(1);
    expect(evaluator?.succeededCount).toBe(0);
  });

  it('a run whose end precedes its start (clock skew) contributes no duration sample', () => {
    const out = projectExecutionObservability(projectionInput({
      runSamples: [
        { taskKind: 'scribe', startedAt: iso(NOW - 1_000), endedAt: iso(NOW - 5_000), executionStatus: 'succeeded' },
      ],
    }));
    if (out.state !== 'ok') throw new Error('expected ok');
    const scribe = out.runs.runners.find((r) => r.taskKind === 'scribe');
    expect(scribe?.sampleCount).toBe(1);
    expect(scribe?.durationMs.sampleCount).toBe(0);
    expect(scribe?.durationMs.maxMs).toBeNull();
    expect(out.runs.slowestRunner).toBeNull();
  });

  it('cap-hit flags propagate honestly (lower-bound semantics stay visible)', () => {
    const out = projectExecutionObservability(projectionInput({
      leasedScanReachedLimit: true,
      retryWaitScanReachedLimit: true,
      runSamples: Array.from({ length: EXECUTION_OBSERVABILITY_RUN_SAMPLE_LIMIT }, () => ({
        taskKind: 'dreamer', startedAt: iso(NOW - 2_000), endedAt: iso(NOW - 1_000), executionStatus: 'succeeded',
      })),
    }));
    if (out.state !== 'ok') throw new Error('expected ok');
    expect(out.queue.leasedScanReachedLimit).toBe(true);
    expect(out.queue.retryWaitScanReachedLimit).toBe(true);
    expect(out.runs.windowSampleCapHit).toBe(true);
  });

  it('the document carries its scope label and semantic caveats (strict readings are part of the contract)', () => {
    const out = projectExecutionObservability(projectionInput());
    expect(out.scope).toBe('internalization_runner_tasks');
    expect(out.runnerKinds).toEqual(['dreamer', 'philosopher', 'scribe', 'artificer', 'evaluator', 'rollout_reviewer']);
    const notes = out.notes.join('\n');
    expect(notes).toContain('not proof a task is dependency-ready');
    expect(notes).toContain('backoff');
    expect(notes).toContain('skip');
  });

  it('an unparseable createdAt still surfaces the witness with an honest null age (never a fabricated age)', () => {
    const out = projectExecutionObservability(projectionInput({
      aggregate: {
        pendingCount: 1,
        oldestPendingCreatedAt: 'not-a-timestamp',
        oldestPendingTaskKind: 'dreamer',
        failedCount: 0, needsHumanReviewCount: 0, retryWaitCount: 0,
      },
    }));
    if (out.state !== 'ok') throw new Error('expected ok');
    expect(out.queue.oldestWaiting?.createdAt).toBe('not-a-timestamp');
    expect(out.queue.oldestWaiting?.ageMs).toBeNull();
  });

  it('untrusted executionStatus strings (even "__proto__") count verbatim without prototype mutation', () => {
    const out = projectExecutionObservability(projectionInput({
      runSamples: [
        { taskKind: 'dreamer', startedAt: iso(NOW - 2_000), endedAt: iso(NOW - 1_000), executionStatus: '__proto__' },
        { taskKind: 'dreamer', startedAt: iso(NOW - 2_000), endedAt: iso(NOW - 1_000), executionStatus: 'timed_out' },
      ],
    }));
    if (out.state !== 'ok') throw new Error('expected ok');
    // NB: an object literal `{__proto__: 1}` would set the PROTOTYPE — assert
    // via own-property enumeration instead, which is the property safety itself.
    expect(Object.keys(out.runs.countsByExecutionStatus).sort()).toEqual(['__proto__', 'timed_out']);
    expect((out.runs.countsByExecutionStatus as Record<string, number>)['__proto__']).toBe(1);
    expect(out.runs.countsByExecutionStatus.timed_out).toBe(1);
    // exact-match semantics: neither key folds into succeeded/failed
    expect(out.runs.succeededCount).toBe(0);
    expect(out.runs.failedCount).toBe(0);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });
});

// ── Real-store reader fixtures ──

interface SeedTask {
  readonly taskId: string;
  readonly taskKind: string;
  readonly status: string;
  readonly createdAt?: string;
  readonly leaseOwner?: string | null;
  readonly leaseExpiresAt?: string | null;
}

/**
 * Seed a REAL state.db through the production write path, then normalize the
 * fixture rows with direct SQL (test-setup only — status/lease timestamps
 * cannot otherwise be controlled; the lease-fencing triggers still apply,
 * so leased fixtures mint a generation like the production acquisition does).
 */
async function seedWorkspace(workspaceDir: string, tasks: readonly SeedTask[]): Promise<void> {
  mkdirSync(workspaceDir, { recursive: true });
  const mgr = new RuntimeStateManager({ workspaceDir });
  await mgr.initialize();
  try {
    for (const task of tasks) {
      await mgr.createTask({
        taskId: task.taskId,
        taskKind: task.taskKind,
        status: 'pending',
        attemptCount: 0,
        maxAttempts: 3,
        diagnosticJson: createPITaskDiagnosticJson({
          dependencyTaskIds: [],
          channel: 'prompt',
          timeoutMs: 300_000,
          inputArtifactRefs: [],
          outputArtifactRefs: [],
          correlationId: 'corr-observability',
        }),
      });
    }
    const db = mgr.connection.getDb();
    for (const task of tasks) {
      const leased = task.status === 'leased';
      db.prepare(
        `UPDATE tasks SET status = ?, created_at = COALESCE(?, created_at), lease_owner = ?, lease_expires_at = ?, lease_generation = ? WHERE task_id = ?`,
      ).run(
        task.status,
        task.createdAt ?? null,
        task.leaseOwner ?? null,
        task.leaseExpiresAt ?? null,
        leased ? 1 : 0,
        task.taskId,
      );
    }
  } finally {
    await mgr.close();
  }
}

describe('readWorkspaceExecutionObservability — real state.db, readonly', () => {
  it('missing state.db → explicit unavailable/state_db_missing, never a fake zero, and the file is NOT created', async () => {
    const workspace = tempDir();
    const out = await readWorkspaceExecutionObservability(workspace);
    expect(out.state).toBe('unavailable');
    if (out.state !== 'unavailable') return;
    expect(out.reason).toBe('state_db_missing');
    expect(out.nextAction.length).toBeGreaterThan(0);
    expect(existsSync(path.join(workspace, '.pd', 'state.db'))).toBe(false);
  });

  it('presence inspection preserves EACCES/EPERM as unreadable instead of missing', () => {
    const permissionError = Object.assign(new Error('permission denied'), { code: 'EACCES' });
    expect(inspectStateDbPresence('/workspace/.pd/state.db', () => { throw permissionError; })).toBe('unreadable');
    const enoent = Object.assign(new Error('missing'), { code: 'ENOENT' });
    expect(inspectStateDbPresence('/workspace/.pd/state.db', () => { throw enoent; })).toBe('missing');
  });

  it('an unreadable state.db parent/path degrades as unreadable, never as no-history missing', async () => {
    const workspace = tempDir();
    mkdirSync(path.join(workspace, '.pd'), { recursive: true });
    // A directory at the state.db path is a real non-file witness. It proves
    // the reader does not use existsSync-style false => "no history" semantics.
    mkdirSync(path.join(workspace, '.pd', 'state.db'));
    const out = await readWorkspaceExecutionObservability(workspace);
    expect(out.state).toBe('unavailable');
    if (out.state !== 'unavailable') return;
    expect(out.reason).toBe('state_db_unreadable');
    expect(out.detail).not.toContain('no persisted runtime facts');
    expect(out.nextAction).toContain('permissions');
  });

  it('an existing EMPTY store is a true empty queue: state ok, zero counts — not unavailable, not a backlog', async () => {
    const workspace = tempDir();
    await seedWorkspace(workspace, []);
    const out = await readWorkspaceExecutionObservability(workspace);
    expect(out.state).toBe('ok');
    if (out.state !== 'ok') return;
    expect(out.queue.statusPendingCount).toBe(0);
    expect(out.queue.retryWaitCount).toBe(0);
    expect(out.queue.leasedCount).toBe(0);
    expect(out.queue.failedCount).toBe(0);
    expect(out.queue.needsHumanReviewCount).toBe(0);
    expect(out.queue.oldestWaiting).toBeNull();
    expect(out.queue.readiness.available).toBe(true);
    expect(out.queue.readiness.readyCount).toBe(0);
    expect(out.queue.readiness.noReadyReason).toBe('no_candidates');
    expect(out.runs.attemptedCount).toBe(0);
  });

  it('counts a persisted output checkpoint as active until its execution actually settles', async () => {
    const workspace = tempDir();
    await seedWorkspace(workspace, [{ taskId: 'verdict', taskKind: 'evaluator', status: 'pending' }]);
    const manager = new RuntimeStateManager({ workspaceDir: workspace });
    await manager.initialize();
    try {
      const acquired = await manager.acquireLeaseDetailed({ taskId: 'verdict', owner: 'fixture', runtimeKind: 'test-double' });
      await manager.runStore.updateRun(acquired.runId, {
        executionStatus: 'running', reason: 'output_captured', outputPayload: '{"validated":true}',
      });
      const pending = await readWorkspaceExecutionObservability(workspace);
      expect(pending.state).toBe('ok');
      if (pending.state !== 'ok') throw Error('checkpoint read failed');
      expect(pending.runs).toMatchObject({ attemptedCount: 1, activeRunCount: 1, succeededCount: 0 });
      expect(pending.runs.runners.find(row => row.taskKind === 'evaluator')?.succeededCount).toBe(0);
      await manager.markTaskSucceeded('verdict', 'fixture://verdict',
        { taskId: 'verdict', owner: 'fixture', leaseGeneration: acquired.leaseGeneration }, acquired.runId);
      const complete = await readWorkspaceExecutionObservability(workspace);
      expect(complete.state).toBe('ok');
      if (complete.state !== 'ok') throw Error('terminal read failed');
      expect(complete.runs).toMatchObject({ attemptedCount: 1, activeRunCount: 0, succeededCount: 1 });
      expect(complete.runs.runners.find(row => row.taskKind === 'evaluator')?.succeededCount).toBe(1);
    } finally { await manager.close(); }
  });

  it('mixed task statuses produce exact counts, the retry split, expired leases and the oldest waiting witness', async () => {
    const workspace = tempDir();
    const twoHoursAgo = iso(Date.now() - 7_200_000);
    const oneHourAgo = iso(Date.now() - 3_600_000);
    await seedWorkspace(workspace, [
      { taskId: 't-pending-1', taskKind: 'dreamer', status: 'pending', createdAt: twoHoursAgo },
      { taskId: 't-pending-2', taskKind: 'scribe', status: 'pending', createdAt: oneHourAgo },
      { taskId: 't-retry-due', taskKind: 'evaluator', status: 'retry_wait', createdAt: iso(Date.now() - 5_400_000), leaseExpiresAt: iso(Date.now() - 60_000) },
      { taskId: 't-retry-backoff', taskKind: 'artificer', status: 'retry_wait', createdAt: iso(Date.now() - 900_000), leaseExpiresAt: iso(Date.now() + 3_600_000) },
      { taskId: 't-leased-active', taskKind: 'philosopher', status: 'leased', leaseOwner: 'worker-a', leaseExpiresAt: iso(Date.now() + 60_000) },
      { taskId: 't-leased-expired', taskKind: 'rollout_reviewer', status: 'leased', leaseOwner: 'worker-a', leaseExpiresAt: iso(Date.now() - 60_000) },
      { taskId: 't-failed-1', taskKind: 'dreamer', status: 'failed' },
      { taskId: 't-review-1', taskKind: 'scribe', status: 'needs_human_review' },
      // Non-runner kinds must not enter runner-scoped metrics.
      { taskId: 't-diag-pending', taskKind: 'diagnostician', status: 'pending' },
    ]);
    const out = await readWorkspaceExecutionObservability(workspace);
    expect(out.state).toBe('ok');
    if (out.state !== 'ok') return;
    // aggregate counts are runner-scoped (the diagnostician task is invisible here)
    expect(out.queue.statusPendingCount).toBe(2);
    expect(out.queue.retryWaitCount).toBe(2);
    expect(out.queue.retryWaitDueCount).toBe(1);
    expect(out.queue.retryWaitInBackoffCount).toBe(1);
    expect(out.queue.leasedCount).toBe(2);
    expect(out.queue.expiredActiveLeaseCount).toBe(1);
    expect(out.queue.failedCount).toBe(1);
    expect(out.queue.needsHumanReviewCount).toBe(1);
    // oldest waiting: the 2h pending dreamer beats the 1.5h retry evaluator
    expect(out.queue.oldestWaiting?.status).toBe('pending');
    expect(out.queue.oldestWaiting?.taskKind).toBe('dreamer');
    expect(out.queue.oldestWaiting?.ageMs).toBeGreaterThanOrEqual(7_200_000);
    // exact actionable readiness: two dependency-free pending tasks plus the
    // retry_wait row whose backoff has elapsed are ready; the future-backoff
    // retry row is explicitly retry-wait-pending, not failed and not ready.
    expect(out.queue.readiness.available).toBe(true);
    expect(out.queue.readiness.readyCount).toBe(3);
    expect(out.queue.readiness.retryWaitPendingCount).toBe(1);
    expect(out.queue.readiness.failedCount).toBeUndefined();
    expect(out.queue.readiness.invalidMetadataCount).toBe(0);
    // The diagnostician fixture is outside the six-runner observability scope;
    // it must not inflate the in-scope suppressed count.
    expect(out.queue.readiness.suppressedCount).toBe(0);
  });

  it('exact readiness honors a workspace channel emergency-disable instead of the hardcoded default channel set', async () => {
    const workspace = tempDir();
    await seedWorkspace(workspace, [
      { taskId: 't-pending-disabled-channel', taskKind: 'dreamer', status: 'pending' },
    ]);
    const config = getDefaultPdConfig();
    config.features.prompt = { category: 'core', enabled: false };
    writeFileSync(path.join(workspace, '.pd', 'config.yaml'), JSON.stringify(config));

    const out = await readWorkspaceExecutionObservability(workspace);
    expect(out.state).toBe('ok');
    if (out.state !== 'ok') return;
    expect(out.queue.statusPendingCount).toBe(1);
    expect(out.queue.readiness.available).toBe(true);
    expect(out.queue.readiness.readyCount).toBe(0);
    expect(out.queue.readiness.suppressedCount).toBe(1);
  });

  it('runs across multiple runner kinds produce counts, durations and the slowest runner — with no payloads in the output', async () => {
    const workspace = tempDir();
    mkdirSync(workspace, { recursive: true });
    const mgr = new RuntimeStateManager({ workspaceDir: workspace });
    await mgr.initialize();
    try {
      for (const [taskId, taskKind] of [['task-dreamer', 'dreamer'], ['task-scribe', 'scribe'], ['task-evaluator', 'evaluator']] as const) {
        await mgr.createTask({ taskId, taskKind, status: 'pending', attemptCount: 0, maxAttempts: 3 });
      }
      const dreamerLease = await mgr.acquireLeaseDetailed({ taskId: 'task-dreamer', owner: 'worker-a', runtimeKind: 'pi-ai' });
      const scribeLease = await mgr.acquireLeaseDetailed({ taskId: 'task-scribe', owner: 'worker-a', runtimeKind: 'pi-ai' });
      const evaluatorLease = await mgr.acquireLeaseDetailed({ taskId: 'task-evaluator', owner: 'worker-a', runtimeKind: 'pi-ai' });
      const db = mgr.connection.getDb();
      const nowMs = Date.now();
      const fixRun = (runId: string, durationMs: number, status: string): void => {
        db.prepare('UPDATE runs SET started_at = ?, ended_at = ?, execution_status = ? WHERE run_id = ?')
          .run(iso(nowMs - durationMs - 5_000), iso(nowMs - 5_000), status, runId);
      };
      fixRun(dreamerLease.runId, 30_000, 'succeeded');
      fixRun(scribeLease.runId, 10_000, 'failed');
      fixRun(evaluatorLease.runId, 420_000, 'succeeded');
    } finally {
      await mgr.close();
    }

    const out = await readWorkspaceExecutionObservability(workspace);
    expect(out.state).toBe('ok');
    if (out.state !== 'ok') return;
    expect(out.runs.attemptedCount).toBe(3);
    expect(out.runs.succeededCount).toBe(2);
    expect(out.runs.failedCount).toBe(1);
    expect(out.runs.countsByExecutionStatus).toEqual({ succeeded: 2, failed: 1 });
    expect(out.runs.slowestRunner).toEqual({ taskKind: 'evaluator', measurement: 'max_duration_ms', durationMs: 420_000 });
    const dreamer = out.runs.runners.find((r) => r.taskKind === 'dreamer');
    expect(dreamer?.durationMs.maxMs).toBe(30_000);
    expect(dreamer?.durationMs.sampleCount).toBe(1);
    // no task ids, no payloads: the document must not carry content-bearing fields
    const serialized = JSON.stringify(out);
    expect(serialized).not.toContain('task-dreamer');
    expect(serialized).not.toContain('inputPayload');
    expect(serialized).not.toContain('outputPayload');
  });

  it('an old run outside the 24h window does not count', async () => {
    const workspace = tempDir();
    mkdirSync(workspace, { recursive: true });
    const mgr = new RuntimeStateManager({ workspaceDir: workspace });
    await mgr.initialize();
    try {
      await mgr.createTask({ taskId: 'task-old', taskKind: 'dreamer', status: 'pending', attemptCount: 0, maxAttempts: 3 });
      const lease = await mgr.acquireLeaseDetailed({ taskId: 'task-old', owner: 'worker-a', runtimeKind: 'pi-ai' });
      mgr.connection.getDb().prepare('UPDATE runs SET started_at = ?, ended_at = ?, execution_status = ? WHERE run_id = ?')
        .run(iso(Date.now() - 26 * 3_600_000), iso(Date.now() - 25 * 3_600_000), 'succeeded', lease.runId);
    } finally {
      await mgr.close();
    }
    const out = await readWorkspaceExecutionObservability(workspace);
    expect(out.state).toBe('ok');
    if (out.state !== 'ok') return;
    expect(out.runs.attemptedCount).toBe(0);
  });

  it('a corrupt state.db degrades to unavailable with a reason — never a fake zero, never a throw', async () => {
    const workspace = tempDir();
    mkdirSync(path.join(workspace, '.pd'), { recursive: true });
    writeFileSync(path.join(workspace, '.pd', 'state.db'), 'this is not a sqlite database at all');
    const out = await readWorkspaceExecutionObservability(workspace);
    expect(out.state).toBe('unavailable');
    if (out.state !== 'unavailable') return;
    expect(['state_db_corrupt', 'state_db_unreadable']).toContain(out.reason);
    expect(out.detail.length).toBeGreaterThan(0);
    expect(out.nextAction).toContain('state.db');
  });

  it('multi-workspace isolation: two workspaces never mix facts', async () => {
    const wsA = tempDir();
    const wsB = tempDir();
    await seedWorkspace(wsA, [
      { taskId: 'a-pending', taskKind: 'dreamer', status: 'pending' },
      { taskId: 'a-failed', taskKind: 'scribe', status: 'failed' },
    ]);
    await seedWorkspace(wsB, [
      { taskId: 'b-review', taskKind: 'evaluator', status: 'needs_human_review' },
    ]);
    const [outA, outB] = await Promise.all([
      readWorkspaceExecutionObservability(wsA),
      readWorkspaceExecutionObservability(wsB),
    ]);
    if (outA.state !== 'ok' || outB.state !== 'ok') throw new Error('expected both ok');
    expect(outA.queue.statusPendingCount).toBe(1);
    expect(outA.queue.failedCount).toBe(1);
    expect(outA.queue.needsHumanReviewCount).toBe(0);
    expect(outB.queue.statusPendingCount).toBe(0);
    expect(outB.queue.failedCount).toBe(0);
    expect(outB.queue.needsHumanReviewCount).toBe(1);
  });

  it('the read never writes: state.db bytes are byte-identical before and after the observation', async () => {
    const workspace = tempDir();
    await seedWorkspace(workspace, [
      { taskId: 't1', taskKind: 'dreamer', status: 'pending' },
    ]);
    const dbPath = path.join(workspace, '.pd', 'state.db');
    const before = readFileSync(dbPath);
    const out = await readWorkspaceExecutionObservability(workspace);
    expect(out.state).toBe('ok');
    // The main database file must be untouched. (SQLite may create -shm/-wal
    // bookkeeping files for WAL-mode readonly access — OS-level artifacts the
    // production progress-evidence reader also produces, never logical writes.)
    expect(readFileSync(dbPath).equals(before)).toBe(true);
  });
});
