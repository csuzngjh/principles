/**
 * M3 stateful harness — SPEC-PD-FORMAL-VERIFICATION-002 §4.4.
 *
 * Random command sequences over a disposable workspace: real file-backed
 * SQLite, two RuntimeStateManagers (the console/CLI cross-process shape),
 * one InternalizationOrchestrator each, M0 trigger log kept on for I1.
 *
 * Pinned seeds make CI deterministic; locally a failing seed replays exactly
 * with `fc.assert(..., { seed })`.
 */
import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { createRealSystem, initialModel, type RealSystem, type HarnessModel, type WorkerId } from './harness-real.js';
import {
  WakeOnceCommand,
  CommitNextTaskProposalCommand,
  PreviewCommitParityCommand,
  CommitReplayCommand,
  ReconcileSucceededTransitionsCommand,
  WakeAndExecuteCommand,
  SeedRepairCommand,
  CompleteRepairCommand,
  DirectRunnerLeaseCommand,
  CompleteTaskCommand,
  FailTaskCommand,
  TransientRetryCommand,
  ExhaustAttemptsCommand,
  ExpireLeaseCommand,
  CrashBetweenCommand,
  RunRecoverySweepCommand,
  RecoverFailedTaskCommand,
  OwnerRetryCommand,
  type CompletionVerdict,
} from './harness-commands.js';
import { checkI1ClosedWorld, checkI8a, checkI8aBypass } from './harness-invariants.js';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { resolvePdPath } from '../../../store/storage-paths.js';
import type { HarnessHostIO } from './harness-world.js';

/** The lint-exempt test-file home for all harness runtime I/O (core seam rule). */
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

const STATEFUL_SEEDS = [202612161, 202612162, 202612163, 202612164] as const;

const workerArb = fc.constantFrom<WorkerId>('worker-a', 'worker-b');
const indexArb = fc.integer({ min: 0, max: 9 });
const verdictArb = fc.constantFrom<CompletionVerdict>(
  'plain', 'plain', 'plain', // non-decision tasks dominate the chain
  'approved', 'needs_revision', 'rejected', 'approve_rollout', 'needs_human_review',
);

// Weights by repetition — fc.commands takes an array of command arbitraries.
const commandArbs = [
  // the production common path: wake + execute + completion dominates real operation
  fc.tuple(workerArb, verdictArb).map(([w, v]) => new WakeAndExecuteCommand(w, v)),
  fc.tuple(workerArb, verdictArb).map(([w, v]) => new WakeAndExecuteCommand(w, v)),
  fc.tuple(workerArb, verdictArb).map(([w, v]) => new WakeAndExecuteCommand(w, v)),
  fc.tuple(workerArb, verdictArb).map(([w, v]) => new WakeAndExecuteCommand(w, v)),
  fc.tuple(workerArb, verdictArb).map(([w, v]) => new WakeAndExecuteCommand(w, v)),
  fc.tuple(workerArb, verdictArb).map(([w, v]) => new WakeAndExecuteCommand(w, v)),
  // successor machinery — fires constantly in the consumer cycle
  fc.tuple(workerArb, indexArb).map(([w, i]) => new CommitNextTaskProposalCommand(w, i)),
  fc.tuple(workerArb, indexArb).map(([w, i]) => new CommitNextTaskProposalCommand(w, i)),
  fc.tuple(workerArb, indexArb).map(([w, i]) => new CommitNextTaskProposalCommand(w, i)),
  fc.tuple(workerArb, indexArb).map(([w, i]) => new PreviewCommitParityCommand(w, i)),
  fc.tuple(workerArb, indexArb).map(([w, i]) => new CommitReplayCommand(w, i)),
  workerArb.map((w) => new ReconcileSucceededTransitionsCommand(w)),
  // fine-grained interleavings — the adverse surface
  workerArb.map((w) => new WakeOnceCommand(w)),
  verdictArb.map((v) => new CompleteTaskCommand(v)),
  fc.tuple(workerArb, indexArb).map(([w, i]) => new DirectRunnerLeaseCommand(w, i)),
  // adverse events — real but exceptional
  fc.constant(new TransientRetryCommand()),
  fc.constant(new ExpireLeaseCommand()),
  fc.constant(new RunRecoverySweepCommand()),
  fc.constant(new FailTaskCommand()),
  fc.constant(new CrashBetweenCommand()),
  fc.constant(new ExhaustAttemptsCommand()),
  indexArb.map((i) => new RecoverFailedTaskCommand(i)),
  indexArb.map((i) => new OwnerRetryCommand(i)),
  indexArb.map((i) => new SeedRepairCommand(i)),
  workerArb.map((w) => new CompleteRepairCommand(w)),
  // OwnerReviseOnce intentionally absent: dead without artifact wiring (see class comment)
];

/**
 * Deterministic depth prefix (SPEC-001 pattern): drive the chain to evaluator
 * depth so the revision-round invariants (I7) are exercised in every run;
 * the random tail then explores adverse interleavings AT depth. Each hop is
 * wake+execute (consumer cycle) then commit-on-tip (index 0 collapses onto
 * the furthest-along succeeded task).
 */
const requiredPrefix = [
  new WakeAndExecuteCommand('worker-a', 'plain'),
  new CommitNextTaskProposalCommand('worker-a', 0),
  new WakeAndExecuteCommand('worker-a', 'plain'),
  new CommitNextTaskProposalCommand('worker-a', 0),
  new WakeAndExecuteCommand('worker-a', 'plain'),
  new CommitNextTaskProposalCommand('worker-a', 0),
  new WakeAndExecuteCommand('worker-a', 'plain'),
  new CommitNextTaskProposalCommand('worker-a', 0),
];

const sequences = fc.commands(commandArbs, { maxCommands: 120, size: 'xlarge' }).map(
  (tail) => [...requiredPrefix, ...tail],
);

async function runSequence(seed: number): Promise<{ real: RealSystem; model: HarnessModel }> {
  let outcome: { real: RealSystem; model: HarnessModel } | null = null;
  await fc.assert(
    fc.asyncProperty(sequences, async (commands) => {
      const real = await createRealSystem(`s${seed}`, hostIO);
      const model = initialModel();
      try {
        await fc.asyncModelRun(() => ({ model, real }), commands);
        outcome = { real, model };
      } catch (err) {
        await real.cleanup();
        throw err;
      }
    }),
    { numRuns: 1, seed },
  );
  if (!outcome) throw new Error('harness produced no outcome');
  return outcome;
}

describe('SPEC-PD-FORMAL-VERIFICATION-002 M3 — stateful transition harness', () => {
  for (const seed of STATEFUL_SEEDS) {
    it(`seed ${seed}: I1 closed-world + I8a dependency safety hold across interleavings`, async () => {
            const { real, model } = await runSequence(seed);
      try {
        const transitions = real.world.observer.transitions();
        const i1 = checkI1ClosedWorld(transitions);
        expect(
          i1,
          `I1 violations: ${i1.map((v) => `${v.transition.taskId}:${v.edge}`).join(', ')}`,
        ).toEqual([]);
        const i8a = checkI8a(model.executions);
        expect(
          i8a,
          `I8a violations (executions against unsatisfied deps): ${i8a.map((v) => v.taskId).join(', ')}`,
        ).toEqual([]);
        expect(
          model.previewWriteViolations,
          `I6b zero-write violations: ${JSON.stringify(model.previewWriteViolations)}`,
        ).toEqual([]);
        expect(
          model.parityMismatches,
          `I6b parity mismatches: ${JSON.stringify(model.parityMismatches)}`,
        ).toEqual([]);
        expect(
          model.replayReseedViolations,
          `I6a replay reseed violations: ${JSON.stringify(model.replayReseedViolations)}`,
        ).toEqual([]);
        // I9 owner-retry discipline: a requeue may ONLY ever land on a task
        // that was needs_human_review immediately before the retry
        const illegalRequeues = model.ownerRetryOutcomes.filter(
          (o) => o.outcome === 'requeued' && o.previousStatus !== 'needs_human_review',
        );
        expect(
          illegalRequeues,
          `I9 violations (requeue from non-NHR state): ${JSON.stringify(illegalRequeues)}`,
        ).toEqual([]);
        // accepted-risk telemetry — NOT asserted (PR-A defense-in-depth acceptance):
        // dep-unsatisfied executions on the ungated direct lease path are measured
        // so the surface is visible, not hidden. A non-zero count is expected in
        // deep runs and is not a failure; what it means is documented in checkI8a.
        const bypass = checkI8aBypass(model.executions);
        if (bypass.length > 0) {
          console.info(`[seed ${seed}] I8a accepted-risk bypass executions measured: ${bypass.length}`);
        }
      } finally {
        await real.cleanup();
      }
    }, 120_000);
  }
});
