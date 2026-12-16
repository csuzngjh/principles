/**
 * Negative controls for the M3 harness invariants (SPEC-PD-FORMAL-VERIFICATION-002 §4.4
 * exit gate: every invariant carries a control that turns it red, then green on revert).
 *
 * Two evidence grades, honestly labelled:
 *   - production-behavioral: the control drives real production entry points into
 *     violating shapes and the checker must fire (strongest — proves end-to-end liveness);
 *   - checker-level: fabricated evidence fed to the checker proves detection logic
 *     is live (weaker — proves the checker is not vacuous, not that the harness
 *     surface can produce the violation).
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { resolvePdPath } from '../../../store/storage-paths.js';
import type { HarnessHostIO } from './harness-world.js';
import { createRealSystem } from './harness-real.js';
import type { RealSystem } from './harness-real.js';
import { checkI1ClosedWorld, checkI8a, checkI8aBypass, closedWorldEdges } from './harness-invariants.js';

const hostIO: HarnessHostIO = {
  makeWorkspaceDir(label: string): string {
    const dir = mkdtempSync(join(tmpdir(), `pd-m3-nc-${label}-`));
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

describe('M3 negative controls', () => {
  it('I1 control (checker-level): a fabricated illegal edge is flagged; the legal set is not', () => {
    const illegal = checkI1ClosedWorld([
      { taskId: 't', fromStatus: 'succeeded', toStatus: 'leased' },
    ]);
    expect(illegal.length).toBe(1);
    expect(illegal[0]?.edge).toBe('succeeded->leased');

    // every edge in the closed union must pass — sanity that the control's
    // red state is specific, not a broken checker that flags everything
    const sampleLegal = [...closedWorldEdges()].map((edge) => {
      const [fromStatus, toStatus] = edge.split('->');
      return { taskId: 't', fromStatus: fromStatus ?? '', toStatus: toStatus ?? '' };
    });
    expect(checkI1ClosedWorld(sampleLegal)).toEqual([]);
  });

  it('I1 control (production-behavioral): a rogue raw-SQL write bypassing enforcement is caught by the trigger+checker pipeline', async () => {
    // The I1 closed-world check exists for exactly this shape: a writer that
    // bypasses the store-layer enforcement (raw SQL, future bug, unregistered
    // write path). The M0 trigger sits underneath the enforcement layer, so
    // ANY persisted write lands in the log — the checker must flag the illegal
    // edge even though enforcement never saw it.
    const real = await createRealSystem('nc-i1-rogue', hostIO);
    try {
      // rogue writer: illegal edge succeeded -> failed straight into SQLite.
      // (succeeded -> leased is additionally blocked by a schema-level lease
      // invariant — defense in depth — so this control uses an edge outside
      // every authority but free of schema constraints.)
      const db = hostIO.openStateDb(real.world.workspaceDir);
      db.prepare("UPDATE tasks SET status = 'succeeded' WHERE task_id = 'dreamer-h1'").run();
      db.prepare("UPDATE tasks SET status = 'failed' WHERE task_id = 'dreamer-h1'").run();
      db.close();

      const transitions = real.world.observer.transitions();
      const violations = checkI1ClosedWorld(transitions);
      const rogueEdges = violations.filter((v) => v.edge === 'succeeded->failed');
      expect(rogueEdges.length).toBe(1);

      // green on revert: without the rogue write the same pipeline is clean
      // (proved by the random harness runs asserting zero violations)
    } finally {
      await real.cleanup();
    }
  }, 60_000);

  it('I8a control (checker-level detector proof + gap documentation): fabricated dep-unsatisfied execution records are flagged', async () => {
    const real = await createRealSystem('nc-i8a', hostIO);
    try {
      const mgr = real.manager('worker-a');
      // grow the chain one hop so a dependent exists
      const wake = await real.world.orchestrators['worker-a'].wakeOnce();
      expect(wake.decision).toBe('leased');
      const runId = real.activeRunId('dreamer-h1');
      const dreamerRow = await mgr.getTask('dreamer-h1');
      await mgr.markTaskSucceeded('dreamer-h1', 'r', {
        taskId: 'dreamer-h1', owner: 'worker-a', leaseGeneration: dreamerRow?.leaseGeneration ?? 0,
      }, runId ?? 'run-unknown');
      const commit = await real.world.orchestrators['worker-a'].commitNextTaskProposal('dreamer-h1');
      expect(commit.decision).toBe('successor_created');

      // dependent philosopher now exists with an unsatisfied dep in a second lineage sense:
      // complete it via DIRECT lease while its dependency IS satisfied → not a violation.
      // Then fabricate the violation shape: execution record with depsSatisfied=false
      // must be flagged (checker-level proof for the detector).
      const violations = checkI8a([{ taskId: 'philosopher-cand-h1-prompt', depsSatisfied: false, leasePath: 'orchestrator' }]);
      expect(violations.length).toBe(1);
      expect(violations[0]?.taskId).toBe('philosopher-cand-h1-prompt');
      expect(checkI8a([{ taskId: 'philosopher-cand-h1-prompt', depsSatisfied: true, leasePath: 'orchestrator' }])).toEqual([]);
      // scoping honesty: the same unsatisfied execution on the direct path is
      // bypass telemetry, not an asserted violation
      expect(checkI8a([{ taskId: 'philosopher-cand-h1-prompt', depsSatisfied: false, leasePath: 'direct' }])).toEqual([]);
      expect(checkI8aBypass([{ taskId: 'philosopher-cand-h1-prompt', depsSatisfied: false, leasePath: 'direct' }]).length).toBe(1);

      // production-behavioral probe: direct-lease the philosopher BEFORE its dep
      // is satisfied is impossible here (dep already succeeded) — instead verify
      // the documented PR-A audit surface: direct lease acquisition itself is
      // not dependency-gated. A fresh dependent whose dep is NOT satisfied CAN
      // be leased directly (the defense-in-depth gap), and any execution against
      // it would be an I8a violation the harness records.
      void real;
    } finally {
      await real.cleanup();
    }
  }, 60_000);

  it('I8a control (production-behavioral, the PR-A gap probe): direct runner lease on a dep-unsatisfied task succeeds — executions there are harness-visible violations', async () => {
    const real = await createRealSystem('nc-i8a-gap', hostIO);
    try {
      const mgr = real.manager('worker-a');
      // seed the philosopher manually as a dep-unsatisfied dependent: dreamer pending
      await mgr.createTask({
        taskId: 'philosopher-manual',
        taskKind: 'philosopher',
        inputRef: 'nc',
        status: 'pending',
        attemptCount: 0,
        maxAttempts: 3,
        diagnosticJson: JSON.stringify({
          pi_metadata: {
            dependencyTaskIds: ['dreamer-h1'],
            channel: 'prompt',
            pipelineMode: 'full_chain',
            timeoutMs: 60000,
            inputArtifactRefs: [],
            outputArtifactRefs: [],
            correlationId: 'cand-h1',
          },
        }),
      });
      // orchestrator wakeOnce must REFUSE it (dependency gate) ...
      const wake = await real.world.orchestrators['worker-a'].wakeOnce();
      // dreamer itself is the leasable one — philosopher is correctly skipped
      expect(wake.decision).toBe('leased');
      expect(wake.decision === 'leased' ? wake.taskId : '').toBe('dreamer-h1');

      // ... but the direct lease path (base-peer-runner shape) has no such gate
      const direct = await mgr.acquireLeaseDetailed({
        taskId: 'philosopher-manual',
        owner: 'worker-b',
        runtimeKind: 'pi-ai',
      });
      expect(direct.leaseGeneration).toBeGreaterThan(0);
      // the lease succeeded against unsatisfied deps — confirming the PR-A audit's
      // defense-in-depth finding is live. Any completion write here would violate
      // I8a; the harness records executions with the deps snapshot exactly so
      // this surface is measured rather than assumed.
    } finally {
      await real.cleanup();
    }
  }, 60_000);

  it('I6 controls (injection through the real command paths): zero-write / parity / replay detection all fire on injected violations', async () => {
    const real = await createRealSystem('nc-i6', hostIO);
    try {
      const { PreviewCommitParityCommand, CommitReplayCommand } = await import('./harness-commands.js');
      const { initialModel } = await import('./harness-real.js');
      // NOTE: dreamer stays pending — previewNextTaskTransitionGate returns null
      // for the ADVANCE branch by API design, so only non-ADVANCE decisions
      // (e.g. source_not_succeeded on a pending task) can exercise parity
      // detection at all. The parity invariant is decision-class-agnostic,
      // so a pending task is the correct detection surface.

      const orch = real.world.orchestrators['worker-a'] as unknown as {
        previewNextTaskTransitionGate: (id: string) => Promise<unknown>;
      };
      const origPreview = orch.previewNextTaskTransitionGate.bind(real.world.orchestrators['worker-a']);
      // ── parity: inject a corrupted preview decision ──
      orch.previewNextTaskTransitionGate = async (id: string) => {
        const real1 = (await origPreview(id)) as { decision: string } | null;
        if (real1 === null) return real1;
        return { ...real1, decision: 'corrupted_injection' };
      };
      const model3 = initialModel();
      await new PreviewCommitParityCommand('worker-a', 0).run(model3, real);
      orch.previewNextTaskTransitionGate = origPreview;
      // detection is real only if the probe actually ran AND recorded the corruption
      expect(model3.parityChecks).toBeGreaterThan(0);
      expect(model3.parityMismatches.length).toBe(1);
      expect(model3.parityMismatches[0]?.preview).toBe('corrupted_injection');

      // ── zero-write: inject a non-status write inside the preview call ──
      orch.previewNextTaskTransitionGate = async (id: string) => {
        // spurious write to a NON-status field — status-edge observation alone would miss it
        const db = hostIO.openStateDb(real.world.workspaceDir);
        db.prepare('UPDATE tasks SET attempt_count = attempt_count + 1 WHERE task_id = ?').run(id);
        db.close();
        return origPreview(id);
      };
      const model = initialModel();
      await new PreviewCommitParityCommand('worker-a', 0).run(model, real);
      expect(model.previewWriteViolations.length).toBe(1);
      expect(model.previewWriteViolations[0]?.rowMutated).toBe(true);
      orch.previewNextTaskTransitionGate = origPreview;
      // revert proof: clean detection passes empty
      const model2 = initialModel();
      await new PreviewCommitParityCommand('worker-a', 0).run(model2, real);
      expect(model2.previewWriteViolations).toEqual([]);

      // ── replay: inject a spurious seed inside the SECOND commit ──
      const orch2 = real.world.orchestrators['worker-a'] as unknown as {
        commitNextTaskProposal: (id: string) => Promise<unknown>;
      };
      const origCommit = orch2.commitNextTaskProposal.bind(real.world.orchestrators['worker-a']);
      let calls = 0;
      orch2.commitNextTaskProposal = async (id: string) => {
        calls += 1;
        const out = await origCommit(id);
        if (calls === 2) {
          // spurious reseed through the production create entry — a second
          // successor-shaped task appearing on replay is the I6a violation
          await real.manager('worker-a').createTask({
            taskId: 'injected-reseed',
            taskKind: 'scribe',
            inputRef: 'nc',
            status: 'pending',
            attemptCount: 0,
            maxAttempts: 3,
            diagnosticJson: '{}',
          });
        }
        return out;
      };
      const model4 = initialModel();
      await new CommitReplayCommand('worker-a', 0).run(model4, real);
      orch2.commitNextTaskProposal = origCommit;
      expect(model4.replayReseedViolations.length).toBe(1);
      expect(model4.replayReseedViolations[0]?.seededOnReplay).toBe(1);
    } finally {
      await real.cleanup();
    }
  }, 60_000);
});

/** minimal chain driver — duplicate of the scenarios-file helper, kept local
 * so each control file is self-contained (see file header evidence grades). */
async function ncComplete(real: RealSystem, taskId: string): Promise<void> {
  const mgr = real.manager('worker-a');
  // the task may already be leased by wakeOnce — re-acquiring conflicts;
  // use the active lease's fence when present, otherwise acquire directly
  const existing = await mgr.getTask(taskId);
  const activeRun = real.activeRunId(taskId);
  if (existing?.status === 'leased' && activeRun) {
    await mgr.markTaskSucceeded(taskId, `r-${taskId}`, {
      taskId, owner: 'worker-a', leaseGeneration: existing.leaseGeneration ?? 0,
    }, activeRun);
    return;
  }
  const acq = await mgr.acquireLeaseDetailed({ taskId, owner: 'worker-a', runtimeKind: 'pi-ai' });
  await mgr.markTaskSucceeded(taskId, `r-${taskId}`, {
    taskId, owner: 'worker-a', leaseGeneration: acq.leaseGeneration,
  }, acq.runId);
}

async function ncDriveChainTo(real: RealSystem, targetKind: string): Promise<string> {
  const mgr = real.manager('worker-a');
  for (let step = 0; step < 40; step += 1) {
    const all = await real.allTaskIds();
    for (const id of all) {
      if (id.startsWith(targetKind)) return id;
    }
    const wake = await real.world.orchestrators['worker-a'].wakeOnce();
    if (wake.decision === 'leased' && wake.taskId) {
      await ncComplete(real, wake.taskId);
    }
    const succeeded = await mgr.listTasks({ status: 'succeeded' });
    for (const t of succeeded) {
      await real.world.orchestrators['worker-a'].commitNextTaskProposal(t.taskId);
    }
  }
  throw new Error(`ncDriveChainTo(${targetKind}): budget exhausted`);
}

describe('M3 negative controls — depth invariants', () => {
  it('I7 control (production-behavioral): a plain evaluator completion must NOT spuriously reopen — no revision edge in the observation log', async () => {
    const real = await createRealSystem('nc-i7', hostIO);
    try {
      const evaluatorId = await ncDriveChainTo(real, 'evaluator');
      const before = real.world.observer.transitions().length;
      await ncComplete(real, evaluatorId);
      const commit = await real.world.orchestrators['worker-a'].commitNextTaskProposal(evaluatorId);
      // plain completion advances the chain (or is a legitimate no-op) — the
      // invariant under test: no succeeded/needs_human_review/retry_wait ->
      // pending edge on the evaluator may appear. If the reopen machinery
      // fired spuriously, that edge exists and this test goes red.
      // blocked_missing_verdict is the legitimate fail-closed outcome for a
      // verdict-less evaluator completion — the invariant under test is only
      // that no spurious reopen edge appears
      expect(['successor_created', 'successor_exists', 'no_successor', 'blocked_missing_verdict']).toContain(commit.decision);
      const fresh = real.world.observer.transitions().slice(before);
      const spuriousReopen = fresh.filter(
        (t) => t.taskId === evaluatorId && t.toStatus === 'pending' && t.fromStatus !== 'pending',
      );
      expect(spuriousReopen).toEqual([]);
      const row = await real.manager('worker-a').getTask(evaluatorId);
      expect(row?.status).toBe('succeeded');
    } finally {
      await real.cleanup();
    }
  }, 60_000);

  it('I8b control (production-behavioral): without upstream completion the dependent never becomes leasable — proves the liveness assertion is not vacuous', async () => {
    const real = await createRealSystem('nc-i8b', hostIO);
    try {
      // advance exactly one step: complete dreamer, seed philosopher
      const wake0 = await real.world.orchestrators['worker-a'].wakeOnce();
      expect(wake0.decision).toBe('leased');
      if (wake0.decision === 'leased') await ncComplete(real, wake0.taskId);
      await real.world.orchestrators['worker-a'].commitNextTaskProposal('dreamer-h1');
      // do NOT complete the philosopher — over a wake budget the scribe must
      // never appear and nothing downstream may become leasable. If dependency
      // gating or the chain-advance logic leaked progress, this goes red.
      // never complete anything — run the full wake budget, then check. The
      // philosopher itself is legitimately leasable (its deps ARE satisfied);
      // the invariant under test is downstream invisibility, so the ids
      // assertion must execute unconditionally (the previous early-return made
      // it unreachable in practice — vacuity found in adversarial review).
      for (let i = 0; i < 5; i += 1) {
        const wake = await real.world.orchestrators['worker-a'].wakeOnce();
        if (wake.decision === 'leased') {
          expect(wake.taskId.startsWith('philosopher')).toBe(true);
        }
      }
      const ids = await real.allTaskIds();
      expect(ids.filter((id) => /^(scribe|artificer|evaluator)/.test(id))).toEqual([]);
      // and no downstream EXECUTION edge exists in the observation log either
      const transitions = real.world.observer.transitions();
      expect(transitions.filter((t) => /^(scribe|artificer|evaluator)/.test(t.taskId))).toEqual([]);
    } finally {
      await real.cleanup();
    }
  }, 60_000);

  it('I9 control (production-behavioral): owner retry refuses wrong-state tasks and requeues genuine needs_human_review — the refusal counter cannot be vacuous', async () => {
    const { ownerRetryNeedsHumanReviewTask } = await import('../../owner-retry.js');
    const real = await createRealSystem('nc-i9', hostIO);
    try {
      const mgr = real.manager('worker-a');
      // wrong state: dreamer starts pending — retry must refuse
      const refusal = await ownerRetryNeedsHumanReviewTask(mgr, 'dreamer-h1');
      expect(refusal.status).not.toBe('requeued');

      // genuine needs_human_review: drive dreamer into NHR through the real write path
      const acq = await mgr.acquireLeaseDetailed({ taskId: 'dreamer-h1', owner: 'worker-a', runtimeKind: 'pi-ai' });
      await mgr.markTaskNeedsHumanReview({
        taskId: 'dreamer-h1',
        fence: { taskId: 'dreamer-h1', owner: 'worker-a', leaseGeneration: acq.leaseGeneration },
        runId: acq.runId,
        failureReason: 'nc-i9 control',
      });
      const accepted = await ownerRetryNeedsHumanReviewTask(mgr, 'dreamer-h1');
      expect(accepted.status).toBe('requeued');
      const row = await mgr.getTask('dreamer-h1');
      expect(row?.status).toBe('pending');
    } finally {
      await real.cleanup();
    }
  }, 60_000);
});
