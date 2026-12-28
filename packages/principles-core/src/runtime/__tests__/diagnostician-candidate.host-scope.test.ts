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
/** Seeds a task with an arbitrary `diagnostic_json` document (malformed values included). */
seedRaw(taskId: string, diagnosticJsonText: string): Promise<void>;
  /** A worker of `owner` holds the task (it is no longer a candidate). */
  lease(taskId: string, owner: string): Promise<void>;
  /** The worker died: its lease is expired but not yet recovered. */
  crash(taskId: string): Promise<void>;
  /** The recovery sweep every worker cycle runs. */
  recover(): Promise<void>;
  /** Make an elapsed retry backoff pickable again. */
  elapseBackoff(taskId: string): Promise<void>;
  /** Put a free task straight into `retry_wait` with an ELAPSED backoff (the fair-share "retry" class). */
  toRetry(taskId: string): Promise<void>;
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

async function seedRawTask(
  writer: { createTask(record: Omit<TaskRecord, 'createdAt' | 'updatedAt'>): Promise<unknown> },
  taskId: string,
  diagnosticJsonText: string,
): Promise<void> {
  await writer.createTask({
    taskId, taskKind: 'diagnostician', status: 'pending', attemptCount: 0, maxAttempts: 3,
    inputRef: `pain_${taskId}`, diagnosticJson: diagnosticJsonText,
  });
  await new Promise((resolve) => setTimeout(resolve, 4));
}

/** A task the picker's behavior-proof guard BLOCKS: an MCP-assisted report with no proven target. */
const blockedReport = (host: Host): string =>
  JSON.stringify({ ...(host === 'none' ? {} : { hostKind: host }), source: 'mcp_agent_assisted' });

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
        seedRaw: (taskId, diagnosticJsonText) => seedRawTask(manager, taskId, diagnosticJsonText),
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
        toRetry: async (taskId) => {
          // The production transition authority (a fenced run that asks for a
          // retry) — `pending → retry_wait` is not a plain update.
          const owner = 'retry-worker';
          const lease = await manager.acquireLeaseDetailed({ taskId, owner, runtimeKind: 'test-double' });
          await manager.markTaskRetryWait(taskId, 'execution_failed', 'test: bounded retry', { taskId, owner, leaseGeneration: lease.leaseGeneration }, lease.runId);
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
      seedRaw: (taskId, diagnosticJsonText) => seedRawTask(store, taskId, diagnosticJsonText),
      lease: (taskId, owner) => patch(taskId, { status: 'leased', leaseOwner: owner, leaseExpiresAt: FUTURE }),
      crash: (taskId) => patch(taskId, { leaseExpiresAt: PAST }),
      // No lease manager exists over the bare in-memory store: the sweep is
      // modeled by the state it would leave behind (store parity only).
      recover: async () => undefined,
      elapseBackoff: (taskId) => patch(taskId, { status: 'retry_wait', leaseOwner: null, leaseExpiresAt: PAST }),
      toRetry: (taskId) => patch(taskId, { status: 'retry_wait', leaseOwner: null, leaseExpiresAt: PAST }),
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

    it('a malformed host value reads as unattributed in BOTH stores (the filter\u2019s stated contract)', async () => {
      const { world } = built;
      // The contract on `diagnosticHostKinds`: "a missing/malformed value
      // reads as the empty string". A number and a boolean are malformed —
      // never another host's attribution, and never invisible either.
      await world.seedRaw('numeric-host', JSON.stringify({ hostKind: 7, source: 'user_correction' }));
      await world.seedRaw('boolean-host', JSON.stringify({ hostKind: true, source: 'user_correction' }));
      await world.seed('foreign', 'codex');
      const unattributed = ['numeric-host', 'boolean-host'];
      // A document that is not JSON at all cannot be WRITTEN to the SQLite
      // store (an expression index over diagnostic_json evaluates on insert);
      // the in-memory store keeps it and reads it as unattributed.
      const notJson = world.seedRaw('not-json', 'this is not a json document');
      if (label.includes('Sqlite')) await expect(notJson).rejects.toThrow(/malformed JSON/);
      else {
        await notJson;
        unattributed.push('not-json');
      }
      for (let pick = 0; pick < unattributed.length; pick += 1) {
        const picked = await pickDiagnosticianCandidate(world.port, 1, NOW, 'workbuddy');
        expect(picked, `pick ${pick}`).not.toBeNull();
        expect(unattributed, `pick ${pick}`).toContain(picked?.taskId);
        if (picked !== null) await world.lease(picked.taskId, 'workbuddy-worker');
      }
      await expect(pickDiagnosticianCandidate(world.port, 1, NOW, 'workbuddy')).resolves.toBeNull();
      expect((await world.read('foreign')).status).toBe('pending');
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

describe('shared SQLite ledger — per-consumer cursor progress', () => {
  let dir: string;
  let cx: RuntimeStateManager;
  let wb: RuntimeStateManager;
  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'pd-cursor-consumers-'));
    cx = new RuntimeStateManager({ workspaceDir: dir });
    wb = new RuntimeStateManager({ workspaceDir: dir });
    await cx.initialize();
    await wb.initialize();
  });
  afterEach(async () => {
    await wb.close();
    await cx.close();
    rmSync(dir, { recursive: true, force: true });
  });

  async function seed(taskId: string, hostKind: Host, { status, blocked }: { status: 'pending' | 'retry_wait'; blocked?: boolean }) {
    await cx.createTask({
      taskId, taskKind: 'diagnostician', status, attemptCount: status === 'retry_wait' ? 1 : 0, maxAttempts: 3,
      inputRef: 'pain_' + taskId,
      diagnosticJson: blocked
        ? JSON.stringify({ hostKind, source: 'mcp_agent_assisted', recovery: { state: 'ready_for_diagnosis' } })
        : diagnosticJson(hostKind),
    });
  }

  async function claim(manager: RuntimeStateManager, host?: 'codex' | 'workbuddy') {
    const task = await pickDiagnosticianCandidate(manager, 1, NOW, host);
    if (!task) return null;
    const lease = await manager.acquireLeaseDetailed({ taskId: task.taskId, owner: host ?? 'openclaw', runtimeKind: 'test-double' });
    expect(lease.leaseGeneration).toBe(1);
    // The claim and its run are visible to the other connection.
    expect(await (manager === cx ? wb : cx).getRun(lease.runId)).toMatchObject({ taskId: task.taskId });
    return task;
  }

  it('one retry-only stream cannot starve retries in another stream with both classes eligible', async () => {
    for (let n = 0; n < 4; n++) {
      await seed('cx-r' + n, 'codex', { status: 'retry_wait' });
      await seed('wb-r' + n, 'workbuddy', { status: 'retry_wait' });
      await seed('wb-p' + n, 'workbuddy', { status: 'pending' });
    }
    const selected = [];
    for (let n = 0; n < 4; n++) {
      expect((await claim(cx, 'codex'))?.status).toBe('retry_wait');
      selected.push((await claim(wb, 'workbuddy'))?.status);
    }
    expect(selected).toEqual(['retry_wait', 'pending', 'retry_wait', 'pending']);
  });

  it.each(['pending', 'retry_wait'] as const)('each host reaches its own eligible %s after two blocked pages', async (status) => {
    // One host's candidates precede all of the other's, so sharing the same
    // continuation can either skip the first set entirely or reset the second.
    for (const [prefix, host] of [['A', 'codex'], ['B', 'workbuddy']] as const) {
      await seed(prefix + '0', host, { status, blocked: true });
      await seed(prefix + '1', host, { status, blocked: true });
      await seed(prefix + '2', host, { status });
    }
    expect(await claim(cx, 'codex')).toBeNull();
    expect(await claim(wb, 'workbuddy')).toBeNull();
    expect((await claim(cx, 'codex'))?.taskId).toBe('A2');
    expect((await claim(wb, 'workbuddy'))?.taskId).toBe('B2');
  });

  it('retains the existing neutral rotation and does not limit it to one host', async () => {
    await seed('cx-due', 'codex', { status: 'retry_wait' });
    await seed('wb-pending', 'workbuddy', { status: 'pending' });
    await cx.setDiagnosticianServiceCursor('diagnostician-fair-share', { lastUpdatedAt: NOW, lastTaskId: 'retry_wait' });
    expect((await claim(cx))?.taskId).toBe('wb-pending');
    expect((await claim(cx))?.taskId).toBe('cx-due');
  });
});

/**
 * PR #3350 review convergence. The host filter narrowed the QUERY, but the
 * picker's two persistent cursors were still keyed by status alone, so two
 * hosts scanning different sets pushed one cursor around. Both cases below
 * starve a host's executable work on the real cursor authority (SqliteTaskStore)
 * and pass only once each cursor carries its consuming host.
 */
describe('pickDiagnosticianCandidate host scope — cursors are keyed by the consuming host (SqliteTaskStore)', () => {
  let built: ReturnType<typeof sqliteWorld>;
  beforeEach(async () => {
    built = sqliteWorld();
    await built.init();
  });
  afterEach(async () => {
    await built.dispose();
  });

  it('the proof-scan page cursor: one host cannot page past every row of another host', async () => {
    const { world } = built;
    // Creation order = updated_at order. limit 1: every first page is one
    // BLOCKED row, so each host must page forward to reach its executable task.
    await world.seedRaw('wb-blocked', blockedReport('workbuddy'));
    await world.seed('wb-usable', 'workbuddy');
    await world.seedRaw('cx-blocked-1', blockedReport('codex'));
    await world.seedRaw('cx-blocked-2', blockedReport('codex'));
    await world.seed('cx-usable', 'codex');

    const reached = { codex: null as string | null, workbuddy: null as string | null };
    for (let round = 0; round < 3 && (reached.codex === null || reached.workbuddy === null); round += 1) {
      for (const host of ['codex', 'workbuddy'] as const) {
        const picked = await pickDiagnosticianCandidate(world.port, 1, NOW, host);
        if (picked !== null) reached[host] = picked.taskId;
      }
    }
    // With a shared cursor Codex parked it behind both its blocked rows, which
    // lie beyond EVERY WorkBuddy row: WorkBuddy always paged into emptiness
    // and cleared it, and neither host ever reached its usable task.
    expect(reached).toEqual({ codex: 'cx-usable', workbuddy: 'wb-usable' });
  });

  it('the fair-share cursor: a host\u2019s due retry is not starved by another host\u2019s rotation', async () => {
    const { world } = built;
    await world.seed('cx-pending', 'codex');
    await world.seed('wb-pending', 'workbuddy');
    await world.seed('wb-retry', 'workbuddy');
    await world.seed('cx-retry', 'codex');
    for (const id of ['wb-retry', 'cx-retry']) {
      await world.toRetry(id);
      expect((await world.read(id)).status, id).toBe('retry_wait');
    }

    const served = { codex: new Set<string>(), workbuddy: new Set<string>() };
    for (let round = 0; round < 3; round += 1) {
      // Codex always cycles first, as it does on the Owner's machine.
      for (const host of ['codex', 'workbuddy'] as const) {
        const picked = await pickDiagnosticianCandidate(world.port, 10, NOW, host);
        if (picked !== null) served[host].add(picked.taskId);
      }
    }
    // With a shared cursor each host read the mark the OTHER one just wrote:
    // WorkBuddy always saw "retry was just served" and served pending every
    // round (its due retry never ran), while Codex always saw the opposite and
    // served only retries (its pending work never ran).
    expect([...served.workbuddy].sort()).toEqual(['wb-pending', 'wb-retry']);
    expect([...served.codex].sort()).toEqual(['cx-pending', 'cx-retry']);
  });
});
