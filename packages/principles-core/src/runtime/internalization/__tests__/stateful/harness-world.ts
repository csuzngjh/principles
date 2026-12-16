/**
 * Stateful harness world (SPEC-PD-FORMAL-VERIFICATION-002 §4.4 M3).
 *
 * One disposable workspace with real file-backed SQLite, TWO RuntimeStateManagers
 * on the same state.db (the console/CLI cross-process shape), one
 * InternalizationOrchestrator each, and the M0 StatusTransitionObserver kept
 * on for the I1 closed-world check. Tasks are seeded as one bounded lineage
 * of peer-runner kinds with real pi_metadata dependency wiring.
 */
import type Database from 'better-sqlite3';
import { RuntimeStateManager } from '../../../store/runtime-state-manager.js';
import { InternalizationOrchestrator } from '../../internalization-orchestrator.js';
import { serializePITaskMetadata } from '../../pitask-metadata.js';
import type { PeerRunnerKind } from '../../peer-runner-contracts.js';
import { StatusTransitionObserver } from '../helpers/status-transition-observer.js';

/**
 * Host I/O capabilities the harness needs. The helpers stay pure-logic
 * (core I/O seam rule); the .test.ts file implements these with real fs /
 * better-sqlite3 imports, which lint exempts there.
 */
export interface HarnessHostIO {
  /** create a fresh disposable workspace dir (with .pd present) and return its path */
  makeWorkspaceDir(label: string): string;
  removeWorkspaceDir(dir: string): void;
  /** open a SECOND connection to the workspace state.db (the managers hold their own) */
  openStateDb(workspaceDir: string, opts?: { readonly?: boolean }): Database.Database;
  /** resolve the workspace state.db path for the observer install */
  stateDbPath(workspaceDir: string): string;
}

export type WorkerId = 'worker-a' | 'worker-b';

export interface LineageTaskSeed {
  readonly taskId: string;
  readonly taskKind: PeerRunnerKind;
  readonly dependencyTaskIds: readonly string[];
}

/**
 * The canonical peer chain shape, bounded to 6 tasks (≤ 8 per SPEC §4.4).
 * dreamer → philosopher → scribe → artificer → evaluator → rollout_reviewer
 */
export function canonicalLineage(): readonly LineageTaskSeed[] {
  const ids = {
    dreamer: 'dreamer-h1',
    philosopher: 'philosopher-h1',
    scribe: 'scribe-h1',
    artificer: 'artificer-h1',
    evaluator: 'evaluator-h1',
    rollout: 'rollout-reviewer-h1',
  } as const;
  return [
    { taskId: ids.dreamer, taskKind: 'dreamer', dependencyTaskIds: [] },
    { taskId: ids.philosopher, taskKind: 'philosopher', dependencyTaskIds: [ids.dreamer] },
    { taskId: ids.scribe, taskKind: 'scribe', dependencyTaskIds: [ids.philosopher] },
    { taskId: ids.artificer, taskKind: 'artificer', dependencyTaskIds: [ids.scribe] },
    { taskId: ids.evaluator, taskKind: 'evaluator', dependencyTaskIds: [ids.artificer] },
    { taskId: ids.rollout, taskKind: 'rollout_reviewer', dependencyTaskIds: [ids.evaluator] },
  ];
}

export interface HarnessWorld {
  readonly workspaceDir: string;
  readonly managers: Record<WorkerId, RuntimeStateManager>;
  readonly orchestrators: Record<WorkerId, InternalizationOrchestrator>;
  readonly observer: StatusTransitionObserver;
  readonly lineage: readonly LineageTaskSeed[];
  cleanup(): Promise<void>;
}

function piJson(dependencyTaskIds: readonly string[], correlationId: string): string {
  return serializePITaskMetadata({
    dependencyTaskIds: [...dependencyTaskIds],
    channel: 'prompt',
    // full_chain: the evaluator + revision-round machinery (I7) exists only
    // on the full linear graph — channel-native 'prompt' edges route
    // scribe → rollout_reviewer directly, skipping the RuleCode sub-chain.
    pipelineMode: 'full_chain',
    timeoutMs: 60_000,
    inputArtifactRefs: [],
    outputArtifactRefs: [],
    correlationId,
  });
}

export async function makeHarnessWorld(label: string, io: HarnessHostIO): Promise<HarnessWorld> {
  const workspaceDir = io.makeWorkspaceDir(label);

  const managerA = new RuntimeStateManager({ workspaceDir });
  await managerA.initialize();
  const managerB = new RuntimeStateManager({ workspaceDir });
  await managerB.initialize();

  const observer = StatusTransitionObserver.install(io.openStateDb(workspaceDir));

  const lineage = canonicalLineage();
  // Seed ONLY the lineage root: in production every successor is created by
  // the commit path (commitNextTaskProposal). Pre-seeding the chain would
  // bypass the very seeding machinery I6 exists to verify.
  const [root] = lineage;
  if (root === undefined) throw new Error('canonical lineage is empty');
  await managerA.createTask({
    taskId: root.taskId,
    taskKind: root.taskKind,
    inputRef: 'm3-harness',
    status: 'pending',
    attemptCount: 0,
    maxAttempts: 3,
    diagnosticJson: piJson(root.dependencyTaskIds, 'cand-h1'),
  });

  const managers: Record<WorkerId, RuntimeStateManager> = { 'worker-a': managerA, 'worker-b': managerB };
  const orchestrators: Record<WorkerId, InternalizationOrchestrator> = {
    'worker-a': new InternalizationOrchestrator(
      { stateManager: managerA },
      { owner: 'worker-a', runtimeKind: 'pi-ai' },
    ),
    'worker-b': new InternalizationOrchestrator(
      { stateManager: managerB },
      { owner: 'worker-b', runtimeKind: 'pi-ai' },
    ),
  };

  return {
    workspaceDir,
    managers,
    orchestrators,
    observer,
    lineage,
    cleanup: async () => {
      observer.close();
      await managerA.close();
      await managerB.close();
      io.removeWorkspaceDir(workspaceDir);
    },
  };
}

/**
 * Drive-only manipulation: age a lease deadline into the past so the sweep
 * sees it expired. Not a production write path — lease expiry in production
 * is wall-clock passage (same device as the M0 census).
 */
export function ageLeaseIntoPast(io: HarnessHostIO, workspaceDir: string, taskId: string): void {
  const db = io.openStateDb(workspaceDir);
  db.prepare("UPDATE tasks SET lease_expires_at = ? WHERE task_id = ?").run('2020-01-01T00:00:00.000Z', taskId);
  db.close();
}
