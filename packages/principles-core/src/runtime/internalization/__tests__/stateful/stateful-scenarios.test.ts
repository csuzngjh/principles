/**
 * Deterministic scenario depth for the M3 harness (SPEC-PD-FORMAL-VERIFICATION-002 §4.4).
 *
 * The random harness covers breadth; these scenarios drive the deep paths that
 * random walks reach too sparsely to verify: the evaluator revision-round
 * round-trip (I7), revise_once extra-round semantics (I7), and the
 * dependency-recovery liveness shape (I8b). They use the same production
 * entry points as the random harness — no shortcuts.
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { resolvePdPath } from '../../../store/storage-paths.js';
import type { HarnessHostIO } from './harness-world.js';
import { createRealSystem, type RealSystem } from './harness-real.js';
import { hydratePITaskRecord } from '../../pitask-metadata.js';
import { createRepairTask } from '../../repair-create.js';
import type { RepairPayload } from '../../pitask-metadata.js';

const hostIO: HarnessHostIO = {
  makeWorkspaceDir(label: string): string {
    const dir = mkdtempSync(join(tmpdir(), `pd-m3-${label}-`));
    mkdirSync(join(dir, '.pd'), { recursive: true });
    return dir;
  },
  removeWorkspaceDir(dir: string): void {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      // Windows SQLite file-lock release is occasionally asynchronous beyond
      // the retry window; the temp-lifecycle reaper owns test-runs residue.
    }
  },
  openStateDb(workspaceDir: string, opts?: { readonly?: boolean }): Database.Database {
    return new Database(resolvePdPath(workspaceDir, 'STATE_DB'), opts ?? {});
  },
  stateDbPath(workspaceDir: string): string {
    return resolvePdPath(workspaceDir, 'STATE_DB');
  },
};

/**
 * Drive the chain forward: repeatedly wake+complete the leasable tip and
 * commit the furthest succeeded task, until a task of targetKind exists or
 * the step budget runs out. Returns the target task id.
 */
async function driveChainTo(real: RealSystem, targetKind: string, maxSteps = 30): Promise<string> {
  const mgr = real.manager('worker-a');
  for (let step = 0; step < maxSteps; step += 1) {
    const all = await mgr.listTasks();
    const target = all.find((t) => t.taskKind === targetKind);
    if (target) return target.taskId;

    // wake + complete the leasable tip through the orchestrator
    const wake = await real.world.orchestrators['worker-a'].wakeOnce();
    if (wake.decision === 'leased') {
      const task = await mgr.getTask(wake.taskId);
      const runId = real.activeRunId(wake.taskId);
      if (task && runId) {
        await mgr.markTaskSucceeded(wake.taskId, `result-${wake.taskId}`, {
          taskId: wake.taskId,
          owner: 'worker-a',
          leaseGeneration: task.leaseGeneration ?? 0,
        }, runId);
      }
    }
    // commit every succeeded task that can advance (tip-first ordering is
    // unnecessary here — committing a non-tip is a legitimate no-op)
    const succeeded = await mgr.listTasks({ status: 'succeeded' });
    for (const t of succeeded) {
      await real.world.orchestrators['worker-a'].commitNextTaskProposal(t.taskId);
    }
  }
  throw new Error(`driveChainTo(${targetKind}): step budget exhausted`);
}

/** lease + verdict-persist + complete one task through the production completion path */
async function completeWithVerdict(real: RealSystem, taskId: string, verdict: string): Promise<void> {
  const mgr = real.manager('worker-a');
  const acq = await mgr.acquireLeaseDetailed({ taskId, owner: 'worker-a', runtimeKind: 'pi-ai' });
  const fence = { taskId, owner: 'worker-a' as const, leaseGeneration: acq.leaseGeneration };
  if (verdict !== 'plain') {
    await real.persistVerdict('worker-a', taskId, verdict);
  }
  await mgr.markTaskSucceeded(taskId, `result-${taskId}`, fence, acq.runId);
}

async function seedRepairRound(real: RealSystem, evaluatorTaskId: string, iteration: number): Promise<string> {
  const mgr = real.manager('worker-a');
  const evaluator = await mgr.getTask(evaluatorTaskId);
  if (!evaluator) throw new Error(`evaluator ${evaluatorTaskId} missing`);
  const pi = hydratePITaskRecord(evaluator);
  if (!pi) throw new Error(`evaluator ${evaluatorTaskId} not hydratable`);
  const repairPayload: RepairPayload = {
    requiredChanges: ['scenario required change'],
    concerns: ['scenario concern'],
    previousScore: 0.4,
    repairIteration: iteration,
    sourceArtificerArtifactId: `pi-art-${evaluatorTaskId}`,
    sourceEvaluatorTaskId: evaluatorTaskId,
  };
  const result = await createRepairTask(mgr, {
    repairPayload,
    inheritedDependencyTaskIds: pi.dependencyTaskIds,
    inheritedChannel: pi.channel,
    inheritedPipelineMode: pi.pipelineMode,
    inheritedTimeoutMs: pi.timeoutMs,
    inheritedInputArtifactRefs: pi.inputArtifactRefs,
  });
  if (result.outcome !== 'created' && result.outcome !== 'adopted_existing') {
    throw new Error(`repair seed refused: ${result.outcome}`);
  }
  return `artificer-repair-${evaluatorTaskId}-r${iteration}`;
}

describe('M3 deterministic scenarios — I7 revision rounds', () => {
  it('repair round-trip: needs_revision → seed → complete → commit reopens evaluator with consumed causeId; replay is a no-op', async () => {
    const real = await createRealSystem('scen-i7', hostIO);
    try {
      const mgr = real.manager('worker-a');
      const evaluatorId = await driveChainTo(real, 'evaluator');

      // round 1: evaluator completes needs_revision → seed + complete repair → commit reopens
      await completeWithVerdict(real, evaluatorId, 'needs_revision');
      const repair1 = await seedRepairRound(real, evaluatorId, 1);
      await completeWithVerdict(real, repair1, 'plain');
      const commit1 = await real.world.orchestrators['worker-a'].commitNextTaskProposal(repair1);
      expect(commit1.decision).toBe('revision_reopened');

      const afterReopen = hydratePITaskRecord(await mgr.getTask(evaluatorId) as never);
      expect(afterReopen?.revisionCount).toBe(1);
      expect(afterReopen?.consumedRevisionCauseIds?.length).toBeGreaterThan(0);
      const evaluatorRow = await mgr.getTask(evaluatorId);
      expect(evaluatorRow?.status).toBe('pending');

      // idempotent replay of the same repair completion: no second round
      const replay = await real.world.orchestrators['worker-a'].commitNextTaskProposal(repair1);
      expect(replay.decision).toBe('revision_reopen_noop');
      const afterReplay = hydratePITaskRecord(await mgr.getTask(evaluatorId) as never);
      expect(afterReplay?.revisionCount).toBe(1);

      // round 2 seeds and reopens independently (distinct causeId)
      await completeWithVerdict(real, evaluatorId, 'needs_revision');
      const repair2 = await seedRepairRound(real, evaluatorId, 2);
      await completeWithVerdict(real, repair2, 'plain');
      const commit2 = await real.world.orchestrators['worker-a'].commitNextTaskProposal(repair2);
      expect(commit2.decision).toBe('revision_reopened');
      const afterRound2 = hydratePITaskRecord(await mgr.getTask(evaluatorId) as never);
      expect(afterRound2?.revisionCount).toBe(2);

      // the round-1 cause stays consumed: re-completing repair1's commit never reopens again
      const staleReplay = await real.world.orchestrators['worker-a'].commitNextTaskProposal(repair1);
      expect(staleReplay.decision).toBe('revision_reopen_noop');
      const finalPi = hydratePITaskRecord(await mgr.getTask(evaluatorId) as never);
      expect(finalPi?.revisionCount).toBe(2);

      // stronger replay shape (adversarial review): replay the stale cause AFTER
      // the evaluator has completed the new round with a fresh verdict applied —
      // verdict, completion state and revisionCount must all survive undisturbed
      await completeWithVerdict(real, evaluatorId, 'approved');
      const settledRow = await mgr.getTask(evaluatorId);
      expect(settledRow?.status).toBe('succeeded');
      const settledPi = hydratePITaskRecord(settledRow as never);
      const postVerdictReplay = await real.world.orchestrators['worker-a'].commitNextTaskProposal(repair1);
      expect(postVerdictReplay.decision).toBe('revision_reopen_noop');
      const afterAll = hydratePITaskRecord(await mgr.getTask(evaluatorId) as never);
      expect(afterAll?.revisionCount).toBe(2);
      expect(afterAll?.runnerDecision).toBe(settledPi?.runnerDecision);
      const finalRow = await mgr.getTask(evaluatorId);
      expect(finalRow?.status).toBe('succeeded');
    } finally {
      await real.cleanup();
    }
  }, 60_000);
});

describe('M3 deterministic scenarios — I8b dependency recovery liveness', () => {
  it('a dependent that EXISTS during the upstream failure stays blocked-but-alive and is leased within one cycle after recovery', async () => {
    const real = await createRealSystem('scen-i8b', hostIO);
    try {
      const mgr = real.manager('worker-a');
      // complete the dreamer, seed philosopher
      const wake0 = await real.world.orchestrators['worker-a'].wakeOnce();
      expect(wake0.decision).toBe('leased');
      const dreamerRow = await mgr.getTask('dreamer-h1');
      const runId0 = real.activeRunId('dreamer-h1');
      await mgr.markTaskSucceeded('dreamer-h1', 'r', {
        taskId: 'dreamer-h1', owner: 'worker-a', leaseGeneration: dreamerRow?.leaseGeneration ?? 0,
      }, runId0 ?? 'unknown');
      const seed = await real.world.orchestrators['worker-a'].commitNextTaskProposal('dreamer-h1');
      expect(seed.decision).toBe('successor_created');
      const philosopherId = 'philosopher-cand-h1-prompt';

      // pre-create the dependent BEFORE the failure (adversarial review: the
      // previous version only created the scribe after recovery, so nothing was
      // actually "stalled" during the blocked phase). Manual seeding uses the
      // production createTask entry — the dependent now exists with a
      // soon-to-be-unsatisfied dep.
      const scribeId = 'scribe-cand-h1-prompt';
      const philRow = await mgr.getTask(philosopherId);
      await mgr.createTask({
        taskId: scribeId,
        taskKind: 'scribe',
        inputRef: 'scen-i8b',
        status: 'pending',
        attemptCount: 0,
        maxAttempts: 3,
        diagnosticJson: philRow?.diagnosticJson
          ? philRow.diagnosticJson.replace(philosopherId, scribeId).replace('"dreamer-h1"', `"${philosopherId}"`)
          : '{}',
      });

      // philosopher fails terminally
      const acq = await mgr.acquireLeaseDetailed({ taskId: philosopherId, owner: 'worker-a', runtimeKind: 'pi-ai' });
      await mgr.markTaskFailed(philosopherId, 'execution_failed', 'scenario permanent failure', {
        taskId: philosopherId, owner: 'worker-a', leaseGeneration: acq.leaseGeneration,
      }, acq.runId);
      const failedRow = await mgr.getTask(philosopherId);
      expect(['failed', 'retry_wait']).toContain(failedRow?.status);
      if (failedRow?.status === 'retry_wait') {
        for (let i = 0; i < 4; i += 1) {
          const t = await mgr.getTask(philosopherId);
          if (!t || t.status !== 'retry_wait') break;
          real.ageLease(philosopherId);
          const a2 = await mgr.acquireLeaseDetailed({ taskId: philosopherId, owner: 'worker-a', runtimeKind: 'pi-ai' });
          await mgr.markTaskFailed(philosopherId, 'execution_failed', 'burn', {
            taskId: philosopherId, owner: 'worker-a', leaseGeneration: a2.leaseGeneration,
          }, a2.runId);
        }
      }

      // blocked phase: the dependent EXISTS but must never be leased nor terminal
      const scribeBlocked = await mgr.getTask(scribeId);
      expect(scribeBlocked).toBeTruthy();
      expect(['pending', 'retry_wait']).toContain(scribeBlocked?.status);
      for (let i = 0; i < 3; i += 1) {
        const wakeBlocked = await real.world.orchestrators['worker-a'].wakeOnce();
        if (wakeBlocked.decision === 'leased') {
          expect(wakeBlocked.taskId).not.toBe(scribeId);
        }
      }
      const stillAlive = await mgr.getTask(scribeId);
      expect(['pending', 'retry_wait']).toContain(stillAlive?.status);

      // recover the failed upstream through the production recovery path
      const { recoverSingleFailedTask } = await import('../../../recovery-sweep-service.js');
      const recovery = await recoverSingleFailedTask(mgr, philosopherId, {});
      expect(recovery.status).not.toBe('not_found');
      const recoveredRow = await mgr.getTask(philosopherId);
      expect(recoveredRow?.status).toBe('pending');

      // complete the upstream again — the SAME pre-existing dependent must then
      // become leasable within exactly one orchestrator cycle
      await completeWithVerdict(real, philosopherId, 'plain');
      const wakeAfter = await real.world.orchestrators['worker-a'].wakeOnce();
      expect(wakeAfter.decision).toBe('leased');
      if (wakeAfter.decision === 'leased') {
        expect(wakeAfter.taskId).toBe(scribeId);
      }
    } finally {
      await real.cleanup();
    }
  }, 60_000);
});
