/**
 * Source attribution of the shared Diagnostician candidate picker
 * (SPEC-PD-MULTI-HOST-GOVERNANCE-CONSOLE-001 §5.5, third bullet).
 *
 * In a multi-host SHARED workspace a host-specific consumer must only claim the
 * tasks whose ORIGINAL `diagnostic_json.hostKind` is its own (plus unattributed
 * tasks): a lease won for another host's task would be a diagnosis under the
 * wrong host semantics. The filter lives in the store query — before
 * ORDER BY/LIMIT — so a foreign task never displaces this host's candidate from
 * the bounded window. Both real stores must agree, and a crashed consumer's
 * expired lease must come back to its own host only.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { RuntimeStateManager } from '../store/runtime-state-manager.js';
import { MemoryTaskStore } from '../store/task/memory-task-store.js';
import { pickDiagnosticianCandidate } from '../diagnostician-candidate.js';
import type { DiagnosticianCandidateStatePort } from '../diagnostician-candidate.js';
import type { TaskStoreFilter, TaskStoreUpdatePatch } from '../store/task/task-store.js';
import type { TaskRecord } from '../task-status.js';

const NOW = '2026-12-28T10:00:00.000Z';
const PAST = new Date(Date.now() - 60 * 60 * 1000).toISOString();
const FUTURE = new Date(Date.now() + 60 * 60 * 1000).toISOString();

type Host = 'codex' | 'workbuddy' | 'openclaw' | 'none';

interface World {
  readonly port: DiagnosticianCandidateStatePort;
  /** Seeds a pending diagnostician task; creation order IS the updated_at order. */
  seed(taskId: string, host: Host): Promise<void>;
  /** A worker of `owner` holds the task (it is no longer a candidate). */
  lease(taskId: string, owner: string): Promise<void>;
  /** The worker died: its lease is expired but not yet recovered. */
  crash(taskId: string): Promise<void>;
  /** The recovery sweep every worker cycle runs. */
  recover(): Promise<void>;
  /** Make an elapsed retry backoff pickable again. */
  elapseBackoff(taskId: string): Promise<void>;
  read(taskId: string): Promise<{ status: string; leaseOwner: string | null; hostKind: string }>;
}

function diagnosticJson(host: Host): string {
  // An ordinary (non-MCP) governance task: nothing here makes the picker's
  // behavior-proof guard block it, so only the host filter decides.
  return JSON.stringify({ ...(host === 'none' ? {} : { hostKind: host }), source: 'user_correction' });
}

async function seedTask(
  writer: { createTask(record: Omit<TaskRecord, 'createdAt' | 'updatedAt'>): Promise<unknown> },
  taskId: string,
  host: Host,
): Promise<void> {
  await writer.createTask({
    taskId, taskKind: 'diagnostician', status: 'pending', attemptCount: 0, maxAttempts: 3,
    inputRef: `pain_${taskId}`, diagnosticJson: diagnosticJson(host),
  });
  // updated_at is the picker's ordering key and both stores stamp Date.now();
  // a distinct millisecond per row keeps "oldest" meaningful.
  await new Promise((resolve) => setTimeout(resolve, 4));
}

async function readTask(
  writer: { getTask(taskId: string): Promise<TaskRecord | null> },
  taskId: string,
): Promise<{ status: string; leaseOwner: string | null; hostKind: string }> {
  const task = await writer.getTask(taskId);
  const hostKind = task ? String(JSON.parse(task.diagnosticJson ?? '{}').hostKind ?? 'none') : 'missing';
  return { status: task?.status ?? 'missing', leaseOwner: task?.leaseOwner ?? null, hostKind };
}

function sqliteWorld(): { world: World; init: () => Promise<void>; dispose: () => Promise<void> } {
  let workspaceDir = '';
  let manager: RuntimeStateManager;
  let world: World;
  return {
    get world() { return world; },
    init: async () => {
      workspaceDir = mkdtempSync(join(tmpdir(), 'pd-pick-host-scope-'));
      manager = new RuntimeStateManager({ workspaceDir });
      await manager.initialize();
      const port: DiagnosticianCandidateStatePort = {
        workspaceDir,
        listTasks: (filter) => manager.listTasks(filter),
        getDiagnosticianServiceCursor: (scope) => manager.getDiagnosticianServiceCursor(scope),
        setDiagnosticianServiceCursor: (scope, value) => manager.setDiagnosticianServiceCursor(scope, value),
      };
      world = {
        port,
        seed: (taskId, host) => seedTask(manager, taskId, host),
        // The production lease authority mints the lease generation the DB
        // trigger demands — a plain UPDATE could never stand in for it.
        lease: async (taskId, owner) => {
          await manager.acquireLease({ taskId, owner, durationMs: 10 * 60_000, runtimeKind: 'test-double' });
        },
        crash: async (taskId) => {
          await manager.forceExpireLease(taskId);
        },
        recover: async () => {
          const sweep = await manager.runRecoverySweep();
          expect(sweep.errors).toEqual([]);
        },
        elapseBackoff: async (taskId) => {
          await manager.updateTask(taskId, { leaseExpiresAt: PAST });
        },
        read: (taskId) => readTask(manager, taskId),
      };
    },
    dispose: async () => {
      await manager.close();
      rmSync(workspaceDir, { recursive: true, force: true });
    },
  };
}

function memoryWorld(): { world: World; init: () => Promise<void>; dispose: () => Promise<void> } {
  const store = new MemoryTaskStore();
  const port: DiagnosticianCandidateStatePort = {
    listTasks: (filter?: TaskStoreFilter) => store.listTasks(filter),
    getDiagnosticianServiceCursor: async () => null,
    setDiagnosticianServiceCursor: async () => undefined,
  };
  const patch = async (taskId: string, next: TaskStoreUpdatePatch) => {
    await store.updateTask(taskId, next);
  };
  return {
    world: {
      port,
      seed: (taskId, host) => seedTask(store, taskId, host),
      lease: (taskId, owner) => patch(taskId, { status: 'leased', leaseOwner: owner, leaseExpiresAt: FUTURE }),
      crash: (taskId) => patch(taskId, { leaseExpiresAt: PAST }),
      // No lease manager exists over the bare in-memory store: the sweep is
      // modeled by the state it would leave behind (store parity only).
      recover: async () => undefined,
      elapseBackoff: (taskId) => patch(taskId, { status: 'retry_wait', leaseOwner: null, leaseExpiresAt: PAST }),
      read: (taskId) => readTask(store, taskId),
    },
    init: async () => undefined,
    dispose: async () => undefined,
  };
}

const worlds = [
  { label: 'SqliteTaskStore (production)', make: sqliteWorld },
  { label: 'MemoryTaskStore', make: memoryWorld },
] as const;

for (const { label, make } of worlds) {
  describe(`pickDiagnosticianCandidate host scope — ${label}`, () => {
    let built: ReturnType<typeof make>;
    beforeEach(async () => {
      built = make();
      await built.init();
    });
    afterEach(async () => {
      await built.dispose();
    });

    it('a host consumer never claims another host\u2019s OLDER task, even with a one-row window', async () => {
      const { world } = built;
      await world.seed('wb-oldest', 'workbuddy');
      await world.seed('cx-own', 'codex');
      // limit 1: without the in-query filter the WorkBuddy row would fill the
      // window and the Codex consumer would see "no candidate".
      await expect(pickDiagnosticianCandidate(world.port, 1, NOW, 'codex')).resolves.toMatchObject({ taskId: 'cx-own' });
      expect((await world.read('wb-oldest')).status).toBe('pending');

      // Symmetric: the WorkBuddy task is now leased by ITS worker, a Codex task
      // is the oldest free row, and WorkBuddy still only sees its own new one.
      await world.lease('wb-oldest', 'workbuddy-worker');
      await world.seed('cx-foreign', 'codex');
      await world.seed('wb-own', 'workbuddy');
      await expect(pickDiagnosticianCandidate(world.port, 1, NOW, 'workbuddy')).resolves.toMatchObject({ taskId: 'wb-own' });
      expect((await world.read('cx-foreign')).status).toBe('pending');
    });

    it('an unattributed task stays claimable by any host consumer', async () => {
      const { world } = built;
      await world.seed('wb-only', 'workbuddy');
      await world.seed('unattributed', 'none');
      await expect(pickDiagnosticianCandidate(world.port, 1, NOW, 'codex')).resolves.toMatchObject({ taskId: 'unattributed' });
      expect((await world.read('wb-only')).status).toBe('pending');
    });

    it('a third host\u2019s task is invisible to both consumers and is left untouched', async () => {
      const { world } = built;
      await world.seed('oc-only', 'openclaw');
      for (const host of ['codex', 'workbuddy'] as const) {
        await expect(pickDiagnosticianCandidate(world.port, 5, NOW, host), host).resolves.toBeNull();
      }
      expect(await world.read('oc-only')).toEqual({ status: 'pending', leaseOwner: null, hostKind: 'openclaw' });
    });

    it('without a consuming host the scan stays host-neutral (oldest across all hosts)', async () => {
      const { world } = built;
      await world.seed('wb-oldest', 'workbuddy');
      await world.seed('cx-newer', 'codex');
      await expect(pickDiagnosticianCandidate(world.port, 1, NOW)).resolves.toMatchObject({ taskId: 'wb-oldest' });
    });

    it('two host workers interleave over one shared store: each advances only its own (or unattributed) work', async () => {
      const { world } = built;
      await world.seed('wb-1', 'workbuddy');
      await world.seed('cx-1', 'codex');
      await world.seed('unattributed-1', 'none');

      // Cycle 1 — both consumers find their own task in the same shared store.
      const codexFirst = await pickDiagnosticianCandidate(world.port, 10, NOW, 'codex');
      const wbFirst = await pickDiagnosticianCandidate(world.port, 10, NOW, 'workbuddy');
      expect(codexFirst?.taskId).toBe('cx-1');
      expect(wbFirst?.taskId).toBe('wb-1');
      await world.lease('cx-1', 'codex-worker');
      await world.lease('wb-1', 'workbuddy-worker');

      // Cycle 2 — nothing of their own is free; both fall through to the one
      // unattributed task. Whoever leases it first wins; the other sees none.
      const codexSecond = await pickDiagnosticianCandidate(world.port, 10, NOW, 'codex');
      expect(codexSecond?.taskId).toBe('unattributed-1');
      await world.lease('unattributed-1', 'codex-worker');
      await expect(pickDiagnosticianCandidate(world.port, 10, NOW, 'workbuddy')).resolves.toBeNull();
      await expect(pickDiagnosticianCandidate(world.port, 10, NOW, 'codex')).resolves.toBeNull();

      // No task was claimed by a consumer of another host.
      expect(await world.read('cx-1')).toMatchObject({ leaseOwner: 'codex-worker' });
      expect(await world.read('wb-1')).toMatchObject({ leaseOwner: 'workbuddy-worker' });
    });

    it('a recovered (retry_wait or pending) task of another host is never picked as this host\u2019s work', async () => {
      const { world } = built;
      await world.seed('wb-retry', 'workbuddy');
      await world.lease('wb-retry', 'workbuddy-worker');
      await world.crash('wb-retry');
      await world.recover();
      await world.elapseBackoff('wb-retry');
      // Free again (retry_wait, or pending once the attempt budget is spent).
      expect(['retry_wait', 'pending']).toContain((await world.read('wb-retry')).status);

      await expect(pickDiagnosticianCandidate(world.port, 5, NOW, 'codex')).resolves.toBeNull();
      await expect(pickDiagnosticianCandidate(world.port, 5, NOW, 'workbuddy')).resolves.toMatchObject({ taskId: 'wb-retry' });
    });
  });
}

describe('pickDiagnosticianCandidate host scope — crash recovery (SqliteTaskStore)', () => {
  let built: ReturnType<typeof sqliteWorld>;
  beforeEach(async () => {
    built = sqliteWorld();
    await built.init();
  });
  afterEach(async () => {
    await built.dispose();
  });

  it('a crashed consumer\u2019s expired lease returns the task to ITS host only — never to the other host', async () => {
    const { world } = built;
    await world.seed('cx-crashed', 'codex');
    await world.lease('cx-crashed', 'codex-worker');

    // The other host's worker cycles first: the leased Codex task is invisible.
    await expect(pickDiagnosticianCandidate(world.port, 10, NOW, 'workbuddy')).resolves.toBeNull();
    expect((await world.read('cx-crashed')).status).toBe('leased');

    // The worker dies; the shared recovery sweep (each worker cycle runs it)
    // settles the dead lease — back to retry_wait, or to pending once the
    // attempt budget is spent. Either way the row is free again and its
    // ORIGINAL host attribution is untouched.
    await world.crash('cx-crashed');
    await world.recover();
    const recovered = await world.read('cx-crashed');
    expect(['retry_wait', 'pending']).toContain(recovered.status);
    expect(recovered).toMatchObject({ leaseOwner: null, hostKind: 'codex' });

    // Still this host's task only: the original host attribution survived.
    await world.elapseBackoff('cx-crashed');
    await expect(pickDiagnosticianCandidate(world.port, 10, NOW, 'workbuddy')).resolves.toBeNull();

    // The Codex consumer claims it again once its retry backoff has elapsed.
    await expect(pickDiagnosticianCandidate(world.port, 10, NOW, 'codex')).resolves.toMatchObject({ taskId: 'cx-crashed' });
  });
});
