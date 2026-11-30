/**
 * Service-status composition of per-workspace execution observability (P3):
 * the additive clause stays workspace-isolated and backward compatible, a
 * corrupt store degrades ONLY its own workspace clause (never the whole
 * composition), and two workspaces never mix facts. Real SQLite fixtures in
 * temp workspaces (ERR-208 isolation — nothing touches real homes).
 */
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { RuntimeStateManager } from '@principles/core/runtime';
import { composeServiceHostStatus } from '../../../src/services/service-host/scheduler/service-status.js';
import type { SchedulerCommandRunner, SchedulerFileIo } from '../../../src/services/service-host/scheduler/contract.js';
import { schedulerIdentityFor } from '../../../src/services/service-host/scheduler/contract.js';

const dirs: string[] = [];
function tempHome(prefix = 'pd-sh-status-obs-'): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fakeRunner(script: (args: readonly string[]) => { code: number; stdout: string; stderr: string }): SchedulerCommandRunner {
  return {
    async run(_command, args) {
      const reply = script(args);
      return { code: reply.code, stdout: reply.stdout, stderr: reply.stderr };
    },
  };
}

function mapFileIo(files: Map<string, string>): SchedulerFileIo {
  return {
    readIfExists(file) {
      const content = files.get(file);
      if (content === undefined) return { ok: false, reason: 'missing' };
      return { ok: true, content };
    },
    writeAtomic(file, content) {
      files.set(file, content);
      return { ok: true };
    },
    remove(file) {
      files.delete(file);
      return { ok: true };
    },
    exists(file) {
      return files.has(file);
    },
    mkdirs() {
      return { ok: true };
    },
  };
}

function activeRecord(): Record<string, unknown> {
  return {
    schemaVersion: 1, generation: 5, releaseId: 'bundled-9.9.9-status-obs',
    releaseMetadataDigest: 'a'.repeat(64), previousReleaseId: null,
    transactionId: 'txn-status-obs-1', productVersion: '9.9.9',
  };
}

function installSandbox(home: string, workspaces: string[], backgroundExecutions: Record<string, unknown> = {}): string {
  const pdDir = path.join(home, '.pd');
  mkdirSync(pdDir, { recursive: true });
  writeFileSync(path.join(pdDir, 'install.json'), JSON.stringify({
    layoutVersion: 1, mode: 'canonical', hosts: ['codex'], workspaces, backgroundExecutions,
  }), 'utf8');
  writeFileSync(path.join(pdDir, 'active.json'), JSON.stringify(activeRecord()), 'utf8');
  return pdDir;
}

function statusOptions(home: string, runner: SchedulerCommandRunner, files: Map<string, string>): Parameters<typeof composeServiceHostStatus>[0] {
  const identity = schedulerIdentityFor(path.join(home, '.pd'));
  const ours = `cli-entry-for-${identity.installKey}`;
  return {
    trustedHomeDir: home,
    probes: {
      platform: 'win32',
      runner,
      fileIo: mapFileIo(files),
      nodePath: 'C:\\node\\node.exe',
      resolveCliEntry: () => ({ kind: 'entry', entry: ours, source: 'canonical' as const }),
    },
  };
}

function registeredRunner(): SchedulerCommandRunner {
  return fakeRunner(() => ({
    code: 0,
    stdout: JSON.stringify({ found: true, state: 'Ready', xml: '<Task><Actions><Command>C:\\node\\node.exe</Command><Arguments>"cli" --pd-home x</Arguments><Interval>PT2M</Interval></Actions></Task>' }),
    stderr: '',
  }));
}

function ownerOwned(ws: string): Record<string, unknown> {
  return {
    [ws]: { state: 'service_host_owned', effectiveOwner: 'service_host', generation: 1, operationId: null, previousOwner: null, targetOwner: null, updatedAt: '2026-11-20T00:00:00.000Z' },
  };
}

async function seedTasks(workspaceDir: string, rows: readonly { taskId: string; taskKind: string; status: string }[]): Promise<void> {
  mkdirSync(workspaceDir, { recursive: true });
  const mgr = new RuntimeStateManager({ workspaceDir });
  await mgr.initialize();
  try {
    const db = mgr.connection.getDb();
    for (const row of rows) {
      await mgr.createTask({ taskId: row.taskId, taskKind: row.taskKind, status: 'pending', attemptCount: 0, maxAttempts: 3 });
      if (row.status !== 'pending') {
        db.prepare('UPDATE tasks SET status = ?, lease_generation = ? WHERE task_id = ?')
          .run(row.status, row.status === 'leased' ? 1 : 0, row.taskId);
      }
    }
  } finally {
    await mgr.close();
  }
}

describe('composeServiceHostStatus — execution observability clause', () => {
  it('a workspace with real task facts reports its own queue counts; backward-compatible fields stay intact', async () => {
    const home = tempHome();
    const ws = path.join(home, 'ws-a');
    await seedTasks(ws, [
      { taskId: 't1', taskKind: 'dreamer', status: 'pending' },
      { taskId: 't2', taskKind: 'scribe', status: 'failed' },
    ]);
    installSandbox(home, [ws], ownerOwned(ws));
    const result = await composeServiceHostStatus(statusOptions(home, registeredRunner(), new Map()));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // Backward compatibility: every pre-existing clause still present and unchanged in kind.
    expect(result.status.schemaVersion).toBe('pd.service-status.v1');
    expect(result.status.scheduler.registered).toBe(true);
    expect(result.status.lastRunRead).toBe('missing');
    expect(result.status.installation.pdHome.length).toBeGreaterThan(0);
    expect(Array.isArray(result.status.degradedReasons)).toBe(true);
    const row = result.status.workspaces.find((w) => w.canonicalDir === ws);
    expect(row, 'workspace row present').toBeDefined();
    expect(row?.ownerState).toBe('service_host_owned');
    expect(row?.hostBindingState).toBeDefined();
    // The additive observability clause.
    const obs = row?.executionObservability;
    expect(obs, 'observability attached').toBeDefined();
    expect(obs?.state).toBe('ok');
    if (obs?.state !== 'ok') return;
    expect(obs.scope).toBe('internalization_runner_tasks');
    expect(obs.queue.statusPendingCount).toBe(1);
    expect(obs.queue.failedCount).toBe(1);
    expect(obs.runs.windowHours).toBe(24);
  });

  it('a workspace WITHOUT state.db reports unavailable/state_db_missing — never fake zero — and the composition is NOT degraded', async () => {
    const home = tempHome();
    const ws = path.join(home, 'ws-fresh');
    mkdirSync(path.join(ws, '.pd'), { recursive: true });
    installSandbox(home, [ws], ownerOwned(ws));
    const result = await composeServiceHostStatus(statusOptions(home, registeredRunner(), new Map()));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const row = result.status.workspaces.find((w) => w.canonicalDir === ws);
    const obs = row?.executionObservability;
    expect(obs?.state).toBe('unavailable');
    if (obs?.state !== 'unavailable') return;
    expect(obs.reason).toBe('state_db_missing');
    expect(obs.nextAction.length).toBeGreaterThan(0);
    // Missing facts are absence, not witness failure — no degraded reason.
    expect(result.status.degradedReasons.join(' ')).not.toContain('observability');
  });

  it('a CORRUPT state.db degrades only that workspace clause — composition stays ok and the witness failure is explicit', async () => {
    const home = tempHome();
    const ws = path.join(home, 'ws-corrupt');
    mkdirSync(path.join(ws, '.pd'), { recursive: true });
    writeFileSync(path.join(ws, '.pd', 'state.db'), 'definitely not sqlite');
    installSandbox(home, [ws], ownerOwned(ws));
    const result = await composeServiceHostStatus(statusOptions(home, registeredRunner(), new Map()));
    expect(result.ok, 'one corrupt workspace must not fail the whole status read').toBe(true);
    if (!result.ok) return;
    const row = result.status.workspaces.find((w) => w.canonicalDir === ws);
    const obs = row?.executionObservability;
    expect(obs?.state).toBe('unavailable');
    if (obs?.state !== 'unavailable') return;
    expect(['state_db_corrupt', 'state_db_unreadable']).toContain(obs.reason);
    expect(result.status.degradedReasons.join(' ')).toContain('observability');
    expect(result.status.degradedReasons.join(' ')).toContain(obs.reason);
  });

  it('two workspaces never mix facts: each clause comes from its OWN state.db', async () => {
    const home = tempHome();
    const wsA = path.join(home, 'ws-aaa');
    const wsB = path.join(home, 'ws-bbb');
    await seedTasks(wsA, [
      { taskId: 'a1', taskKind: 'dreamer', status: 'pending' },
      { taskId: 'a2', taskKind: 'dreamer', status: 'pending' },
    ]);
    await seedTasks(wsB, [
      { taskId: 'b1', taskKind: 'evaluator', status: 'needs_human_review' },
    ]);
    installSandbox(home, [wsA, wsB], { ...ownerOwned(wsA), ...ownerOwned(wsB) });
    const result = await composeServiceHostStatus(statusOptions(home, registeredRunner(), new Map()));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const rowA = result.status.workspaces.find((w) => w.canonicalDir === wsA);
    const rowB = result.status.workspaces.find((w) => w.canonicalDir === wsB);
    const obsA = rowA?.executionObservability;
    const obsB = rowB?.executionObservability;
    if (obsA?.state !== 'ok' || obsB?.state !== 'ok') throw new Error('expected both observability clauses ok');
    expect(obsA.queue.statusPendingCount).toBe(2);
    expect(obsA.queue.needsHumanReviewCount).toBe(0);
    expect(obsB.queue.statusPendingCount).toBe(0);
    expect(obsB.queue.needsHumanReviewCount).toBe(1);
  });

  it('observability carries no payload/error/content fields — counts, timestamps, kinds only', async () => {
    const home = tempHome();
    const ws = path.join(home, 'ws-privacy');
    await seedTasks(ws, [{ taskId: 'secret-task-id-xyz', taskKind: 'dreamer', status: 'pending' }]);
    installSandbox(home, [ws], ownerOwned(ws));
    const result = await composeServiceHostStatus(statusOptions(home, registeredRunner(), new Map()));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const row = result.status.workspaces.find((w) => w.canonicalDir === ws);
    const serialized = JSON.stringify(row?.executionObservability);
    expect(serialized).not.toContain('secret-task-id-xyz');
    expect(serialized).not.toContain('Payload');
    expect(serialized).not.toContain('prompt');
  });
});
