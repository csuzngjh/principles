/* eslint-disable @typescript-eslint/class-methods-use-this --
 * fast-check's AsyncCommand is interface-driven polymorphism: stateless commands
 * (ExpireLease, CrashBetween, sweeps) legitimately implement run/check/toString
 * without touching instance state. Per-line disables would add noise to every
 * stateless command without information. */
/**
 * fast-check command implementations for the M3 stateful harness
 * (SPEC-PD-FORMAL-VERIFICATION-002 §4.4). Every command drives production
 * entry points only; drive-only manipulations (lease aging) model wall-clock
 * passage, never state-machine edges.
 */
import type { AsyncCommand } from 'fast-check';
import { PDRuntimeError } from '../../../error-categories.js';
import type { LeaseFence } from '../../../store/lifecycle/lease-fence.js';
import { recoverFailedTask } from '../../../recovery-sweep-service.js';
import { ownerRetryNeedsHumanReviewTask } from '../../owner-retry.js';
import { hydratePITaskRecord, type RepairPayload } from '../../pitask-metadata.js';
import { createRepairTask } from '../../repair-create.js';
import { applyOwnerResolution } from '../../owner-resolution-service.js';
import type { RealSystem, HarnessModel, WorkerId } from './harness-real.js';

function isPdRuntimeError(err: unknown, category?: string): boolean {
  return err instanceof PDRuntimeError && (category === undefined || err.category === category);
}

/**
 * The ONLY error categories a harness command may tolerate: fencing working
 * as designed. Everything else — input_invalid, invalid_task_metadata,
 * storage_unavailable — is a real write-path regression and must fail the run.
 */
function isLegitimateRace(err: unknown): boolean {
  return isPdRuntimeError(err, 'lease_conflict') || isPdRuntimeError(err, 'lease_expired');
}

/** statuses a runner may pick up for execution in the harness model */
const EXECUTABLE_STATUSES = new Set(['pending', 'retry_wait']);

async function dependencySatisfaction(real: RealSystem, taskId: string): Promise<boolean | null> {
  const raw = await real.manager('worker-a').getTask(taskId);
  if (!raw) return null;
  const pi = hydratePITaskRecord(raw);
  if (!pi) return null;
  for (const dep of pi.dependencyTaskIds) {
    const depRow = await real.manager('worker-a').getTask(dep);
    if (!depRow || depRow.status !== 'succeeded') return false;
  }
  return true;
}

// ── WakeOnce ────────────────────────────────────────────────────────────────

export class WakeOnceCommand implements AsyncCommand<HarnessModel, RealSystem> {
  constructor(readonly worker: WorkerId) {}
  check(): boolean {
    return true;
  }
  async run(m: HarnessModel, r: RealSystem): Promise<void> {
    const result = await r.world.orchestrators[this.worker].wakeOnce();
    if (result.decision !== 'leased') return;
    // wakeOnce leased: the harness now owns an active lease for a runner to execute.
    // Re-acquire through the manager to obtain the fence material (wakeOnce's
    // LeasedResult intentionally carries identity only).
    const task = await r.manager(this.worker).getTask(result.taskId);
    if (!task || task.status !== 'leased') return;
    if (r.leases.has(result.taskId)) return;
    const fence: LeaseFence = {
      taskId: result.taskId,
      owner: this.worker,
      leaseGeneration: task.leaseGeneration ?? 0,
    };
    const runId = r.activeRunId(result.taskId);
    if (runId === null) return;
    r.leases.set(result.taskId, {
      taskId: result.taskId,
      worker: this.worker,
      fence,
      runId,
      completionStarted: false,
      leasePath: 'orchestrator',
    });
    m.activeLeaseCount = r.leases.size;
  }
  toString(): string {
    return `WakeOnce(${this.worker})`;
  }
}

// ── DirectRunnerLease ───────────────────────────────────────────────────────
// base-peer-runner shape (PR A I8 audit): direct acquireLeaseDetailed with NO
// orchestrator dependency gate. This is the lease path whose executions I8a
// watches most closely.

export class DirectRunnerLeaseCommand implements AsyncCommand<HarnessModel, RealSystem> {
  constructor(readonly worker: WorkerId, readonly taskIndex: number) {}
  check(): boolean {
    return true;
  }
  async run(m: HarnessModel, r: RealSystem): Promise<void> {
    const ids = await r.allTaskIds();
    if (ids.length === 0) return;
    const taskId = ids[this.taskIndex % ids.length];
    if (taskId === undefined || r.leases.has(taskId)) return;
    const task = await r.manager(this.worker).getTask(taskId);
    if (!task || !EXECUTABLE_STATUSES.has(task.status)) return;
    try {
      const acq = await r.manager(this.worker).acquireLeaseDetailed({
        taskId,
        owner: this.worker,
        runtimeKind: 'pi-ai',
      });
      r.leases.set(taskId, {
        taskId,
        worker: this.worker,
        fence: { taskId, owner: this.worker, leaseGeneration: acq.leaseGeneration },
        runId: acq.runId,
        completionStarted: false,
        leasePath: 'direct',
      });
      m.activeLeaseCount = r.leases.size;
    } catch (err) {
      // lease_conflict / precondition failures are legitimate outcomes — the
      // command models an attempt, not a guaranteed acquisition.
      if (isLegitimateRace(err)) return;
      throw err;
    }
  }
  toString(): string {
    return `DirectRunnerLease(${this.worker},${this.taskIndex})`;
  }
}

// ── CompleteTask ────────────────────────────────────────────────────────────
// The production runner-completion write path: verdict metadata persisted
// first (decision runners), then the fenced terminal write. Executions record
// the dependency-satisfaction snapshot for I8a.

export type CompletionVerdict = 'plain' | 'approved' | 'needs_revision' | 'rejected' | 'approve_rollout' | 'needs_human_review';

export class CompleteTaskCommand implements AsyncCommand<HarnessModel, RealSystem> {
  constructor(readonly verdict: CompletionVerdict) {}
  check(m: Readonly<HarnessModel>): boolean {
    return m.activeLeaseCount > 0;
  }
  async run(m: HarnessModel, r: RealSystem): Promise<void> {
    const [lease] = [...r.leases.values()];
    if (!lease) return;
    const task = await r.manager(lease.worker).getTask(lease.taskId);
    if (!task || task.status !== 'leased') {
      r.leases.delete(lease.taskId);
      m.activeLeaseCount = r.leases.size;
      return;
    }
    // conservative default: unhydratable metadata means we cannot prove
    // satisfaction — record unsatisfied rather than look away
    const depsSatisfied = (await dependencySatisfaction(r, lease.taskId)) ?? false;
    m.executions.push({ taskId: lease.taskId, depsSatisfied, leasePath: lease.leasePath });
    m.touched.add(lease.taskId);

    if (this.verdict === 'needs_human_review') {
      try {
        await r.needsHumanReview(lease, 'harness governance effect');
      } catch (err) {
        if (!isLegitimateRace(err)) throw err;
        r.leases.delete(lease.taskId);
      }
      m.activeLeaseCount = r.leases.size;
      return;
    }
    if (this.verdict !== 'plain') {
      try {
        await r.persistVerdict(lease.worker, lease.taskId, this.verdict);
      } catch (err) {
        if (!isLegitimateRace(err)) throw err;
      }
    }
    try {
      await r.completeTask(lease, `result-${lease.taskId}`);
    } catch (err) {
      // Fence refusals are the fencing working as designed: an expired or
      // generation-stale lease must not complete. A production runner host
      // observes the same refusal and abandons the run — legitimate outcome.
      if (!isLegitimateRace(err)) throw err;
      r.leases.delete(lease.taskId);
    }
    m.activeLeaseCount = r.leases.size;
  }
  toString(): string {
    return `CompleteTask(${this.verdict})`;
  }
}

// ── FailTask / RetryWait / ExhaustAttempts ──────────────────────────────────

export class FailTaskCommand implements AsyncCommand<HarnessModel, RealSystem> {
  check(m: Readonly<HarnessModel>): boolean {
    return m.activeLeaseCount > 0;
  }
  async run(m: HarnessModel, r: RealSystem): Promise<void> {
    const [lease] = [...r.leases.values()];
    if (!lease) return;
    m.touched.add(lease.taskId);
    try {
      await r.failTask(lease, 'harness permanent failure');
    } catch (err) {
      // attempt budget may convert to retry_wait inside production logic;
      // fenced-write rejections after state drift are legitimate.
      if (isLegitimateRace(err)) {
        r.leases.delete(lease.taskId);
        m.activeLeaseCount = r.leases.size;
        return;
      }
      throw err;
    }
    m.activeLeaseCount = r.leases.size;
  }
  toString(): string {
    return 'FailTask';
  }
}

export class TransientRetryCommand implements AsyncCommand<HarnessModel, RealSystem> {
  check(m: Readonly<HarnessModel>): boolean {
    return m.activeLeaseCount > 0;
  }
  async run(m: HarnessModel, r: RealSystem): Promise<void> {
    const [lease] = [...r.leases.values()];
    if (!lease) return;
    m.touched.add(lease.taskId);
    try {
      await r.retryWaitTask(lease, 'harness transient failure');
    } catch (err) {
      if (isLegitimateRace(err)) {
        r.leases.delete(lease.taskId);
        m.activeLeaseCount = r.leases.size;
        return;
      }
      throw err;
    }
    m.activeLeaseCount = r.leases.size;
  }
  toString(): string {
    return 'TransientRetry';
  }
}

export class ExhaustAttemptsCommand implements AsyncCommand<HarnessModel, RealSystem> {
  check(m: Readonly<HarnessModel>): boolean {
    return m.activeLeaseCount > 0;
  }
  async run(m: HarnessModel, r: RealSystem): Promise<void> {
    const [initial] = [...r.leases.values()];
    if (!initial) return;
    m.touched.add(initial.taskId);
    // burn remaining budget through the production failure path, re-leasing
    // between burns exactly as production retry execution does
    let {fence} = initial;
    let {runId} = initial;
    for (let i = 0; i < 4; i += 1) {
      try {
        await r.manager(initial.worker).markTaskRetryWait(initial.taskId, 'execution_failed', 'harness burn attempt', fence, runId);
      } catch (err) {
        if (isLegitimateRace(err)) break;
        throw err;
      }
      const task = await r.manager(initial.worker).getTask(initial.taskId);
      if (!task || (task.status !== 'retry_wait' && task.status !== 'pending')) break;
      // retry_wait backoff blocks immediate re-lease — production retry
      // execution happens after wall-clock backoff passage; model exactly that
      r.ageLease(initial.taskId);
      try {
        const acq = await r.manager(initial.worker).acquireLeaseDetailed({
          taskId: initial.taskId,
          owner: initial.worker,
          runtimeKind: 'pi-ai',
        });
        fence = { taskId: initial.taskId, owner: initial.worker, leaseGeneration: acq.leaseGeneration };
        ({ runId } = acq);
      } catch (err) {
        if (isLegitimateRace(err)) break;
        throw err;
      }
    }
    // keep the tracking entry consistent with the live DB lease: if the loop
    // ended right after a successful re-acquisition, the lease is still active
    // and later commands must be able to complete/expire it
    const finalTask = await r.manager(initial.worker).getTask(initial.taskId);
    if (finalTask?.status === 'leased') {
      r.leases.set(initial.taskId, { ...initial, fence, runId });
    } else {
      r.leases.delete(initial.taskId);
    }
    m.activeLeaseCount = r.leases.size;
  }
  toString(): string {
    return 'ExhaustAttempts';
  }
}

// ── ExpireLease / CrashBetween / RunRecoverySweep ───────────────────────────

export class ExpireLeaseCommand implements AsyncCommand<HarnessModel, RealSystem> {
  check(m: Readonly<HarnessModel>): boolean {
    return m.activeLeaseCount > 0;
  }
  async run(_m: HarnessModel, r: RealSystem): Promise<void> {
    const [lease] = [...r.leases.values()];
    if (!lease) return;
    r.ageLease(lease.taskId);
  }
  toString(): string {
    return 'ExpireLease';
  }
}

/**
 * CrashBetween(step): the runner dies mid-completion. In this batch the crash
 * window is "lease acquired, terminal write never lands" — the lease is
 * abandoned in-place (harness forgets the fence), modeling process death.
 * Recovery is exclusively through lease expiry + sweep.
 */
export class CrashBetweenCommand implements AsyncCommand<HarnessModel, RealSystem> {
  check(m: Readonly<HarnessModel>): boolean {
    return m.activeLeaseCount > 0;
  }
  async run(_m: HarnessModel, r: RealSystem): Promise<void> {
    const [lease] = [...r.leases.values()];
    if (!lease) return;
    // process death: forget the fence WITHOUT any terminal write. The lease
    // row stays in the store until wall-clock expiry + sweep.
    r.leases.delete(lease.taskId);
    _m.activeLeaseCount = r.leases.size;
    // crash almost always means the clock moves on before anyone notices
    r.ageLease(lease.taskId);
  }
  toString(): string {
    return 'CrashBetween(lease-acquired)';
  }
}

export class RunRecoverySweepCommand implements AsyncCommand<HarnessModel, RealSystem> {
  check(): boolean {
    return true;
  }
  async run(m: HarnessModel, r: RealSystem): Promise<void> {
    await r.runSweep();
    m.activeLeaseCount = r.leases.size;
  }
  toString(): string {
    return 'RunRecoverySweep';
  }
}

// ── RecoverFailedTask / OwnerRetry ──────────────────────────────────────────

export class RecoverFailedTaskCommand implements AsyncCommand<HarnessModel, RealSystem> {
  constructor(readonly taskIndex: number) {}
  check(): boolean {
    return true;
  }
  async run(_m: HarnessModel, r: RealSystem): Promise<void> {
    const ids = await r.allTaskIds();
    if (ids.length === 0) return;
    const taskId = ids[this.taskIndex % ids.length];
    if (taskId === undefined) return;
    // production entry: recoverFailedTask refuses non-failed tasks itself —
    // the refusal IS the I9 boundary under test, so no pre-filtering here.
    const before = await r.manager('worker-a').getTask(taskId);
    try {
      await recoverFailedTask(r.manager('worker-a'), taskId);
    } catch (err) {
      // budget-exhaustion refusal is correct production protection (input_invalid,
      // NOT a fencing race) — tolerate it locally, never in the global whitelist,
      // and prove the refusal was non-mutating
      if (err instanceof PDRuntimeError && err.category === 'input_invalid' && /exhausted max attempts/.test(err.message)) {
        const after = await r.manager('worker-a').getTask(taskId);
        if (after?.status !== before?.status || after?.attemptCount !== before?.attemptCount) {
          throw new Error(`budget-exhaustion refusal mutated task ${taskId}`, { cause: err });
        }
        return;
      }
      throw err;
    }
  }
  toString(): string {
    return `RecoverFailedTask(${this.taskIndex})`;
  }
}

export class OwnerRetryCommand implements AsyncCommand<HarnessModel, RealSystem> {
  constructor(readonly taskIndex: number) {}
  check(): boolean {
    return true;
  }
  async run(m: HarnessModel, r: RealSystem): Promise<void> {
    const ids = await r.allTaskIds();
    if (ids.length === 0) return;
    const taskId = ids[this.taskIndex % ids.length];
    if (taskId === undefined) return;
    const before = await r.manager('worker-a').getTask(taskId);
    const outcome = await ownerRetryNeedsHumanReviewTask(r.manager('worker-a'), taskId);
    m.ownerRetryOutcomes.push({
      taskId,
      previousStatus: before?.status ?? 'missing',
      outcome: outcome.status,
    });
    if (outcome.status !== 'requeued') {
      m.ownerRetryRefusals += 1;
    }
  }
  toString(): string {
    return `OwnerRetry(${this.taskIndex})`;
  }
}


const CHAIN_RANK: Record<string, number> = {
  dreamer: 0,
  philosopher: 1,
  scribe: 2,
  artificer: 3,
  evaluator: 4,
  rollout_reviewer: 5,
};

/** pick a task id by index, preferring succeeded tasks — the production
 * consumer cycle fires commit right after completion, so commit-shaped
 * commands target succeeded tasks when any exist. Among them, bias toward
 * the furthest-along chain kinds: the commit that grows the chain is the
 * interesting one (index still provides variety). */
async function pickTaskId(r: RealSystem, taskIndex: number, preferStatus?: string): Promise<string | null> {
  const mgr = r.manager('worker-a');
  if (preferStatus !== undefined) {
    const preferred = await mgr.listTasks({ status: preferStatus as never });
    if (preferred.length > 0) {
      const ranked = [...preferred].sort(
        (a, b) => (CHAIN_RANK[b.taskKind] ?? 99) - (CHAIN_RANK[a.taskKind] ?? 99),
      );
      // index 0-2 collapse onto the chain tip; larger indexes spread for variety
      const slot = taskIndex < 3 ? 0 : taskIndex % ranked.length;
      return ranked[slot]?.taskId ?? null;
    }
  }
  const ids = await r.allTaskIds();
  if (ids.length === 0) return null;
  return ids[taskIndex % ids.length] ?? null;
}

// ── CommitNextTaskProposal / Preview / Reconcile (I6 surface) ───────────────

export class CommitNextTaskProposalCommand implements AsyncCommand<HarnessModel, RealSystem> {
  constructor(readonly worker: WorkerId, readonly taskIndex: number) {}
  check(): boolean {
    return true;
  }
  async run(m: HarnessModel, r: RealSystem): Promise<void> {
    const taskId = await pickTaskId(r, this.taskIndex, 'succeeded');
    if (taskId === null) return;
    const result = await r.world.orchestrators[this.worker].commitNextTaskProposal(taskId);
    m.commitOutcomes.push({ taskId, decision: result.decision });
  }
  toString(): string {
    return `CommitNextTaskProposal(${this.worker},${this.taskIndex})`;
  }
}

/**
 * I6b preview parity probe: preview then commit the SAME task back-to-back
 * (commands are sequential — no interleaving can mutate state in between).
 *   - zero-write: the observer log length AND the task count must be identical
 *     before/after the preview;
 *   - parity: the preview's decision class must equal the commit's decision
 *     class on the same pre-state.
 */
export class PreviewCommitParityCommand implements AsyncCommand<HarnessModel, RealSystem> {
  constructor(readonly worker: WorkerId, readonly taskIndex: number) {}
  check(): boolean {
    return true;
  }
  async run(m: HarnessModel, r: RealSystem): Promise<void> {
    const taskId = await pickTaskId(r, this.taskIndex, 'succeeded');
    if (taskId === null) return;
    const logBefore = r.observerLogLength();
    const countBefore = (await r.allTaskIds()).length;
    // full-row snapshot: status-edge observation alone cannot see writes to
    // non-status fields (attemptCount, diagnosticJson) — SPEC I6 zero-write
    // means ZERO writes, so the whole persisted row is compared
    const rowBefore = JSON.stringify(await r.manager(this.worker).getTask(taskId));
    const preview = await r.world.orchestrators[this.worker].previewNextTaskTransitionGate(taskId);
    const logAfter = r.observerLogLength();
    const countAfter = (await r.allTaskIds()).length;
    const rowAfter = JSON.stringify(await r.manager(this.worker).getTask(taskId));
    if (logAfter !== logBefore || countAfter !== countBefore || rowAfter !== rowBefore) {
      m.previewWriteViolations.push({
        taskId,
        logDelta: logAfter - logBefore,
        taskDelta: countAfter - countBefore,
        rowMutated: rowAfter !== rowBefore,
      });
      return;
    }
    if (preview === null) return;
    const commit = await r.world.orchestrators[this.worker].commitNextTaskProposal(taskId);
    m.parityChecks += 1;
    if (preview.decision !== commit.decision) {
      m.parityMismatches.push({ taskId, preview: preview.decision, commit: commit.decision });
    }
  }
  toString(): string {
    return `PreviewCommitParity(${this.worker},${this.taskIndex})`;
  }
}

/**
 * Commit twice back-to-back: I6a idempotency probe. The second commit must
 * NOT seed a fresh successor — it either agrees the successor already exists
 * or reaches the same non-seeding decision.
 */
export class CommitReplayCommand implements AsyncCommand<HarnessModel, RealSystem> {
  constructor(readonly worker: WorkerId, readonly taskIndex: number) {}
  check(): boolean {
    return true;
  }
  async run(m: HarnessModel, r: RealSystem): Promise<void> {
    const taskId = await pickTaskId(r, this.taskIndex, 'succeeded');
    if (taskId === null) return;
    const first = await r.world.orchestrators[this.worker].commitNextTaskProposal(taskId);
    const countMid = (await r.allTaskIds()).length;
    const second = await r.world.orchestrators[this.worker].commitNextTaskProposal(taskId);
    const countAfter = (await r.allTaskIds()).length;
    if (countAfter !== countMid) {
      m.replayReseedViolations.push({
        taskId,
        first: first.decision,
        second: second.decision,
        seededOnReplay: countAfter - countMid,
      });
    }
  }
  toString(): string {
    return `CommitReplay(${this.worker},${this.taskIndex})`;
  }
}

export class ReconcileSucceededTransitionsCommand implements AsyncCommand<HarnessModel, RealSystem> {
  constructor(readonly worker: WorkerId) {}
  check(): boolean {
    return true;
  }
  async run(m: HarnessModel, r: RealSystem): Promise<void> {
    const result = await r.world.orchestrators[this.worker].reconcileSucceededTransitions({ limit: 50 });
    m.reconcileScans += result.scanned;
    m.reconcileRecovered += result.recovered;
  }
  toString(): string {
    return `ReconcileSucceededTransitions(${this.worker})`;
  }
}

/**
 * WakeAndExecute — the production consumer-cycle shape: wakeOnce then execute
 * the lease in the same cycle. In production the runner fires immediately
 * after leasing; the fine-grained commands model the adverse interleavings,
 * this compound command models the common path so sequences reach depth.
 */
export class WakeAndExecuteCommand implements AsyncCommand<HarnessModel, RealSystem> {
  constructor(readonly worker: WorkerId, readonly verdict: CompletionVerdict) {}
  check(): boolean {
    return true;
  }
  async run(m: HarnessModel, r: RealSystem): Promise<void> {
    const wake = new WakeOnceCommand(this.worker);
    await wake.run(m, r);
    if (r.leases.size === 0) return;
    const complete = new CompleteTaskCommand(this.verdict);
    await complete.run(m, r);
  }
  toString(): string {
    return `WakeAndExecute(${this.worker},${this.verdict})`;
  }
}

// ── SeedRepair / CompleteRepair / OwnerReviseOnce (I7 surface) ─────────────

/**
 * SeedRepair — the runner-side repair seeding step (in production the
 * evaluator runner seeds via the plugin delegate; the core authority is
 * createRepairTask). Harness-side cap discipline mirrors the runner: at most
 * 2 system rounds per evaluator — the cap enforcement under test lives in
 * the round machinery, not in this command.
 */
export class SeedRepairCommand implements AsyncCommand<HarnessModel, RealSystem> {
  constructor(readonly taskIndex: number) {}
  check(): boolean {
    return true;
  }
  async run(m: HarnessModel, r: RealSystem): Promise<void> {
    const mgr = r.manager('worker-a');
    const all = await mgr.listTasks();
    const evaluators = all.filter((t) => t.taskKind === 'evaluator' && !t.taskId.startsWith('artificer-repair-'));
    if (evaluators.length === 0) return;
    const evaluator = evaluators[this.taskIndex % evaluators.length];
    if (evaluator === undefined) return;
    const pi = hydratePITaskRecord(evaluator);
    if (!pi) return;
    if (pi.runnerDecision !== 'needs_revision') return;
    const existingRounds = all.filter((t) => t.taskId.startsWith(`artificer-repair-${evaluator.taskId}-r`)).length;
    const ownerExtraRounds = m.ownerReviseRounds.get(evaluator.taskId) ?? 0;
    // cap discipline: 2 system rounds + exactly one extra per owner revise_once
    if (existingRounds >= 2 + ownerExtraRounds) {
      m.repairCapRefusals += 1;
      return;
    }
    const iteration = existingRounds + 1;
    const repairPayload: RepairPayload = {
      requiredChanges: ['harness required change'],
      concerns: ['harness concern'],
      previousScore: 0.4,
      repairIteration: iteration,
      sourceArtificerArtifactId: `pi-art-${evaluator.taskId}`,
      sourceEvaluatorTaskId: evaluator.taskId,
    };
    const result = await createRepairTask(mgr, {
      repairPayload,
      inheritedDependencyTaskIds: pi.dependencyTaskIds,
      inheritedChannel: pi.channel,
      inheritedPipelineMode: pi.pipelineMode,
      inheritedTimeoutMs: pi.timeoutMs,
      inheritedInputArtifactRefs: pi.inputArtifactRefs,
    });
    if (result.outcome === 'created' || result.outcome === 'adopted_existing') {
      m.repairSeeds.push({ evaluatorTaskId: evaluator.taskId, iteration });
    } else {
      m.repairSeedRefusals.push({ evaluatorTaskId: evaluator.taskId, iteration, reason: result.outcome });
    }
  }
  toString(): string {
    return `SeedRepair(${this.taskIndex})`;
  }
}

/**
 * CompleteRepair — lease and complete an existing repair task through the
 * normal production completion path. The commit-on-repair (already in the
 * command set) then drives REOPEN_SOURCE_EVALUATOR.
 */
export class CompleteRepairCommand implements AsyncCommand<HarnessModel, RealSystem> {
  constructor(readonly worker: WorkerId) {}
  check(): boolean {
    return true;
  }
  async run(m: HarnessModel, r: RealSystem): Promise<void> {
    const mgr = r.manager(this.worker);
    const all = await mgr.listTasks();
    const repair = all.find(
      (t) => t.taskId.startsWith('artificer-repair-') && (t.status === 'pending' || t.status === 'retry_wait'),
    );
    if (!repair) return;
    if (r.leases.has(repair.taskId)) return;
    try {
      const acq = await mgr.acquireLeaseDetailed({
        taskId: repair.taskId,
        owner: this.worker,
        runtimeKind: 'pi-ai',
      });
      const lease = {
        taskId: repair.taskId,
        worker: this.worker,
        fence: { taskId: repair.taskId, owner: this.worker, leaseGeneration: acq.leaseGeneration },
        runId: acq.runId,
        completionStarted: false,
        leasePath: 'direct' as const,
      };
      // honest dep snapshot — repair tasks inherit the evaluator's deps
      const repairDepsSatisfied = (await dependencySatisfaction(r, repair.taskId)) ?? false;
      m.executions.push({ taskId: repair.taskId, depsSatisfied: repairDepsSatisfied, leasePath: 'direct' });
      await mgr.markTaskSucceeded(repair.taskId, `result-${repair.taskId}`, lease.fence, lease.runId);
    } catch (err) {
      if (isLegitimateRace(err)) return;
      throw err;
    } finally {
      r.leases.delete(repair.taskId);
      m.activeLeaseCount = r.leases.size;
    }
  }
  toString(): string {
    return `CompleteRepair(${this.worker})`;
  }
}

/**
 * OwnerReviseOnce — RETIRED FROM THE COMMAND ROSTER (kept for the follow-up
 * that wires piArtifactStore artifacts). As written it can never resolve:
 * the harness seeds no artifacts, so the empty-string expected artifact facts
 * fail capability derivation on every invocation — even the refusal diversity
 * is zero. A command that is mathematically dead is worse than no command:
 * it fake-covers the revise_once surface. See PR description honest scoping.
 */
export class OwnerReviseOnceCommand implements AsyncCommand<HarnessModel, RealSystem> {
  constructor(readonly taskIndex: number) {}
  check(): boolean {
    return true;
  }
  async run(m: HarnessModel, r: RealSystem): Promise<void> {
    const mgr = r.manager('worker-a');
    const all = await mgr.listTasks();
    const candidates = all.filter((t) => t.status === 'needs_human_review');
    if (candidates.length === 0) return;
    const task = candidates[this.taskIndex % candidates.length];
    if (task === undefined) return;
    const pi = hydratePITaskRecord(task);
    if (!pi) return;
    const outcome = await applyOwnerResolution(
      { stateManager: mgr },
      {
        taskId: task.taskId,
        request: {
          action: 'revise_once',
          reviewKey: `harness-review-${task.taskId}`,
          expectedRevisionEpoch: pi.revisionCount ?? 0,
          expectedSourceRunId: pi.completionIntent?.sourceRunId ?? '',
          expectedSourceArtifactId: '',
          expectedSourceArtifactHash: '',
        },
        identity: { ownerId: 'harness-owner' },
      },
    );
    if (outcome.status === 'resolved') {
      m.ownerReviseRounds.set(task.taskId, (m.ownerReviseRounds.get(task.taskId) ?? 0) + 1);
    } else {
      m.ownerReviseRefusals.push({ taskId: task.taskId, status: outcome.status });
    }
  }
  toString(): string {
    return `OwnerReviseOnce(${this.taskIndex})`;
  }
}
