/**
 * RealSystem facade for the M3 stateful harness (SPEC-PD-FORMAL-VERIFICATION-002 §4.4).
 *
 * Wraps the dual-manager world with the production-operation helpers the
 * commands drive. Every write the harness performs goes through a production
 * entry point — the only exceptions are drive-only manipulations that model
 * wall-clock passage (lease aging) or external crashes, never state-machine
 * edges.
 */
import type { RuntimeStateManager } from '../../../store/runtime-state-manager.js';
import type { LeaseFence } from '../../../store/lifecycle/lease-fence.js';
import { createRecoverySweepService } from '../../../recovery-sweep-service.js';
import {
  mergePITaskMetadata,
  hydratePITaskRecord,
  serializePITaskMetadata,
} from '../../pitask-metadata.js';
import { makeHarnessWorld, ageLeaseIntoPast, type HarnessWorld, type HarnessHostIO, type WorkerId } from './harness-world.js';

export type { WorkerId } from './harness-world.js';

export type LeasePath = 'orchestrator' | 'direct';

export interface ActiveLease {
  readonly taskId: string;
  readonly worker: WorkerId;
  readonly fence: LeaseFence;
  readonly runId: string;
  /** true when the harness simulates a runner mid-completion (crash window open) */
  completionStarted: boolean;
  /**
   * Which acquisition path created this lease. I8a is scoped by this: the
   * orchestrator gate is the enforcement the system actually promises; the
   * direct path (base-peer-runner shape) is the PR-A-accepted ungated surface
   * — executions there are measured as bypass telemetry, not asserted zero.
   */
  readonly leasePath: LeasePath;
}

export interface RealSystem {
  readonly world: HarnessWorld;
  /**
   * Leases the harness currently believes are active. A lease is removed when
   * a fenced terminal write lands or when the sweep converts it. Crash windows
   * leave entries here until expiry+recovery.
   */
  readonly leases: Map<string, ActiveLease>;
  /** observer-log length snapshot, used by preview zero-write parity checks */
  observerLogLength(): number;
  manager(worker: WorkerId): RuntimeStateManager;
  /** Write runner-verdict metadata the way production runners do (pre-completion). */
  persistVerdict(worker: WorkerId, taskId: string, verdict: string): Promise<void>;
  /** Fenced terminal completion — the production runner-completion write path. */
  completeTask(lease: ActiveLease, resultRef: string): Promise<void>;
  failTask(lease: ActiveLease, reason: string): Promise<void>;
  retryWaitTask(lease: ActiveLease, reason: string): Promise<void>;
  needsHumanReview(lease: ActiveLease, reason: string): Promise<void>;
  /** Run one production recovery sweep over expired leases. */
  runSweep(): Promise<void>;
  ageLease(taskId: string): void;
  /** read-only lookup of the running run-id for a leased task (see impl note) */
  activeRunId(taskId: string): string | null;
  /** All task ids currently in the store (lineage grows dynamically). */
  allTaskIds(): Promise<string[]>;
  cleanup(): Promise<void>;
}

export async function createRealSystem(label: string, io: HarnessHostIO): Promise<RealSystem> {
  const world = await makeHarnessWorld(label, io);
  const leases = new Map<string, ActiveLease>();

  const manager = (worker: WorkerId): RuntimeStateManager => world.managers[worker];

  return {
    world,
    leases,

    observerLogLength(): number {
      return world.observer.transitions().length;
    },

    manager,

    async persistVerdict(worker: WorkerId, taskId: string, verdict: string): Promise<void> {
      const mgr = world.managers[worker];
      const raw = await mgr.getTask(taskId);
      if (!raw) throw new Error(`persistVerdict: task ${taskId} not found`);
      const piTask = hydratePITaskRecord(raw);
      if (!piTask) throw new Error(`persistVerdict: task ${taskId} not hydratable`);
      const merged = mergePITaskMetadata(piTask, {
        runnerDecision: verdict as never,
        completionIntent: {
          decision: verdict as never,
          sourceRunId: leases.get(taskId)?.runId ?? 'run-unknown',
          revisionEpoch: piTask.revisionCount ?? 0,
          status: 'applied',
        },
      });
      await mgr.updateTaskDiagnosticJson(taskId, serializePITaskMetadata(merged));
    },

    async completeTask(lease: ActiveLease, resultRef: string): Promise<void> {
      await world.managers[lease.worker].markTaskSucceeded(lease.taskId, resultRef, lease.fence, lease.runId);
      leases.delete(lease.taskId);
    },

    async failTask(lease: ActiveLease, reason: string): Promise<void> {
      await world.managers[lease.worker].markTaskFailed(lease.taskId, 'execution_failed', reason, lease.fence, lease.runId);
      leases.delete(lease.taskId);
    },

    async retryWaitTask(lease: ActiveLease, reason: string): Promise<void> {
      await world.managers[lease.worker].markTaskRetryWait(lease.taskId, 'execution_failed', reason, lease.fence, lease.runId);
      leases.delete(lease.taskId);
    },

    async needsHumanReview(lease: ActiveLease, reason: string): Promise<void> {
      await world.managers[lease.worker].markTaskNeedsHumanReview({
        taskId: lease.taskId,
        fence: lease.fence,
        runId: lease.runId,
        failureReason: reason,
      });
      leases.delete(lease.taskId);
    },

    async runSweep(): Promise<void> {
      const handle = await createRecoverySweepService({ workspaceDir: world.workspaceDir });
      try {
        const expired = await handle.service.detectExpiredLeases();
        for (const taskId of expired) {
          await handle.service.recoverTask(taskId);
          leases.delete(taskId);
        }
      } finally {
        await handle.close();
      }
    },

    ageLease(taskId: string): void {
      ageLeaseIntoPast(io, world.workspaceDir, taskId);
    },

    activeRunId(taskId: string): string | null {
      // Read-only lookup through a second connection: wakeOnce deliberately
      // does not expose the run identity it created, but the fenced completion
      // write validates run membership, so the harness must recover it the way
      // a production runner host would — from the runs table.
      const db = io.openStateDb(world.workspaceDir, { readonly: true });
      try {
        const row = db
          .prepare("SELECT run_id AS runId FROM runs WHERE task_id = ? AND execution_status = 'running' ORDER BY started_at DESC LIMIT 1")
          .get(taskId) as { runId: string } | undefined;
        return row?.runId ?? null;
      } finally {
        db.close();
      }
    },

    async allTaskIds(): Promise<string[]> {
      const tasks = await world.managers['worker-a'].listTasks();
      return tasks.map((t) => t.taskId);
    },

    cleanup: () => world.cleanup(),
  };
}

/**
 * Lightweight harness model. The heavy invariant checking runs against the
 * real database; the model tracks only what the DB cannot know — harness
 * intent and execution history.
 */
export interface HarnessModel {
  /** mirror of r.leases.size — fast-check check() sees only the model */
  activeLeaseCount: number;
  /**
   * Executions the harness performed (completion writes), with the dependency
   * satisfaction snapshot at execution time. I8a: no entry may exist with
   * depsSatisfied === false.
   */
  executions: { taskId: string; depsSatisfied: boolean; leasePath: LeasePath }[];
  /**
   * owner retry outcomes with the pre-retry status — the asserted I9 shape:
   * every 'requeued' outcome must have been needs_human_review before.
   */
  ownerRetryOutcomes: { taskId: string; previousStatus: string; outcome: string }[];
  /** commit/preview parity observations for I6b */
  parityChecks: number;
  /** owner retry refusals witnessed (I9 negative space is live) */
  ownerRetryRefusals: number;
  /** tasks the harness has driven to a terminal-or-recoverable state at least once */
  touched: Set<string>;
  /** commit decision history (I6a evidence) */
  commitOutcomes: { taskId: string; decision: string }[];
  /** previews that wrote state (I6b zero-write violations) */
  previewWriteViolations: { taskId: string; logDelta: number; taskDelta: number; rowMutated?: boolean }[];
  /** preview/commit decision-class mismatches on identical pre-state (I6b) */
  parityMismatches: { taskId: string; preview: string; commit: string }[];
  /** replayed commits that seeded again (I6a idempotency violations) */
  replayReseedViolations: { taskId: string; first: string; second: string; seededOnReplay: number }[];
  reconcileScans: number;
  reconcileRecovered: number;
  /** repair seeds per evaluator (I7 round accounting) */
  repairSeeds: { evaluatorTaskId: string; iteration: number }[];
  /** harness-side cap discipline engagements */
  repairCapRefusals: number;
  /** createRepairTask authority refusals — the production enforcement under test */
  repairSeedRefusals: { evaluatorTaskId: string; iteration: number; reason: string }[];
  /** owner revise_once rounds actually opened, per task (I7 extra-round accounting) */
  ownerReviseRounds: Map<string, number>;
  ownerReviseRefusals: { taskId: string; status: string }[];
}

export function initialModel(): HarnessModel {
  return {
    activeLeaseCount: 0,
    executions: [],
    ownerRetryOutcomes: [],
    parityChecks: 0,
    ownerRetryRefusals: 0,
    touched: new Set(),
    commitOutcomes: [],
    previewWriteViolations: [],
    parityMismatches: [],
    replayReseedViolations: [],
    reconcileScans: 0,
    reconcileRecovered: 0,
    repairSeeds: [],
    repairCapRefusals: 0,
    repairSeedRefusals: [],
    ownerReviseRounds: new Map(),
    ownerReviseRefusals: [],
  };
}
