/**
 * §7 / §9.1 — 锁忙: a workspace whose database is held under a lock is given
 * up on within the all-hosts budget; the other workspaces are not held back,
 * the locked one is never shown as empty, and once the lock is gone the same
 * reads answer again — the Console is not restarted.
 *
 * A SQLite read waits on a lock INSIDE the call, so a timer cannot cut it
 * short: the whole server (one thread, every workspace) waits with it. What
 * bounds the wait is the connection's own busy timeout — this test measures
 * the REAL handler against a REAL locked database.
 */
import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import Database from 'better-sqlite3';
import {
  cleanupConsoleFixtures,
  createAggregateFixture,
  send,
  type AggregateConsoleFixture,
} from './helpers/aggregate-console-fixture.js';
import { WORKSPACE_REF_HEADER } from '../../src/server/console-targets.js';
import { SCOPE_ALL, SCOPE_HEADER, SINGLE_SOURCE_TIMEOUT_MS } from '../../src/server/merged-read.js';

const ALL_HOSTS = { [SCOPE_HEADER]: SCOPE_ALL };
/** Nothing here should ever be slow again; the bound itself is asserted below, this only fails a hang. */
const TEST_TIMEOUT_MS = 20_000;

interface Merged {
  readonly partial: boolean;
  readonly read: { ok: number; total: number };
  readonly sources: { workspaceRef: string; status: string; reason?: string; message?: string | null }[];
}

const ledgerPath = (workspaceDir: string): string => path.join(workspaceDir, '.pd', 'state.db');

/** Holds a workspace's state.db so that no other connection can read it. */
function holdExclusive(workspaceDir: string): Database.Database {
  const db = new Database(ledgerPath(workspaceDir));
  db.pragma('locking_mode = EXCLUSIVE');
  db.exec('BEGIN EXCLUSIVE');
  return db;
}

/** Removes a workspace's ledger and its WAL sidecars — a reset, or a workspace bound and never initialized. */
function removeLedger(workspaceDir: string): void {
  for (const suffix of ['', '-wal', '-shm']) fs.rmSync(`${ledgerPath(workspaceDir)}${suffix}`, { force: true });
}

describe('console server — a workspace whose database is locked', () => {
  let f: AggregateConsoleFixture | undefined;
  let held: Database.Database | undefined;

  afterEach(() => {
    try { held?.exec('ROLLBACK'); } catch { /* already released */ }
    try { held?.close(); } catch { /* already closed */ }
    held = undefined;
    f?.catalog.stop();
    f = undefined;
    cleanupConsoleFixtures();
  });

  it('the all-hosts read answers within one source budget: the locked workspace is named unread and the other one answered', async () => {
    f = await createAggregateFixture({ withLedgers: true });
    const alpha = f.target(f.alpha).workspaceRef;
    const beta = f.target(f.beta).workspaceRef;
    held = holdExclusive(f.beta);

    const startedAt = Date.now();
    const { status, body } = await send(f.handler, { method: 'GET', url: '/api/approvals/grouped', headers: ALL_HOSTS });
    const elapsed = Date.now() - startedAt;

    expect(status, body).toBe(200);
    const data = (JSON.parse(body) as { data: Merged }).data;
    expect(data.partial).toBe(true);
    expect(data.read).toEqual({ ok: 1, total: 2 });
    const sourceOf = (ref: string) => data.sources.find((source) => source.workspaceRef === ref);
    expect(sourceOf(alpha)?.status, body).toBe('ok');
    expect(sourceOf(beta)?.status, body).not.toBe('ok');
    // The wait is the fact under test: one source's budget bounds the whole read.
    expect(elapsed, `the merged read took ${elapsed}ms with one locked source`).toBeLessThan(SINGLE_SOURCE_TIMEOUT_MS);
  }, TEST_TIMEOUT_MS);

  it('a ledger read that opens its stores through the runtime handle is bounded too — and a locked workspace is that route\'s own "degraded", never an empty list (activations)', async () => {
    f = await createAggregateFixture({ withLedgers: true });
    const alpha = f.target(f.alpha).workspaceRef;
    const beta = f.target(f.beta).workspaceRef;
    held = holdExclusive(f.beta);

    const startedAt = Date.now();
    const { status, body } = await send(f.handler, { method: 'GET', url: '/api/activations', headers: ALL_HOSTS });
    const elapsed = Date.now() - startedAt;

    expect(status, body).toBe(200);
    const data = (JSON.parse(body) as { data: Merged & { sources: { data?: { status?: string; reason?: string } }[] } }).data;
    // This route degrades inside its own answer: the workspace answered "degraded" with the reason, and the merged read keeps it.
    expect(data.sources.find((source) => source.workspaceRef === alpha)?.data?.status, body).toBe('ok');
    expect(data.sources.find((source) => source.workspaceRef === beta)).toMatchObject({ status: 'ok', data: { status: 'degraded' } });
    expect(data.sources.find((source) => source.workspaceRef === beta)?.data?.reason).toMatch(/locked/i);
    expect(elapsed, `the merged activations read took ${elapsed}ms`).toBeLessThan(SINGLE_SOURCE_TIMEOUT_MS);
  }, TEST_TIMEOUT_MS);

  it('a read addressed to the locked workspace alone is not waited on — it fails within the budget and says so', async () => {
    f = await createAggregateFixture({ withLedgers: true });
    const beta = f.target(f.beta).workspaceRef;
    held = holdExclusive(f.beta);

    const startedAt = Date.now();
    const { body } = await send(f.handler, { method: 'GET', url: '/api/pipeline-health', headers: { [WORKSPACE_REF_HEADER]: beta } });
    const elapsed = Date.now() - startedAt;

    expect((JSON.parse(body) as { success: boolean }).success, body).toBe(false);
    expect(elapsed, `the addressed read took ${elapsed}ms`).toBeLessThan(SINGLE_SOURCE_TIMEOUT_MS);
  }, TEST_TIMEOUT_MS);

  it('once the lock is gone the same reads answer again — nothing is restarted', async () => {
    f = await createAggregateFixture({ withLedgers: true });
    const beta = f.target(f.beta).workspaceRef;
    held = holdExclusive(f.beta);
    const during = await send(f.handler, { method: 'GET', url: '/api/approvals/grouped', headers: ALL_HOSTS });
    expect((JSON.parse(during.body) as { data: Merged }).data.read).toEqual({ ok: 1, total: 2 });

    held.exec('ROLLBACK');
    held.close();
    held = undefined;

    const { status, body } = await send(f.handler, { method: 'GET', url: '/api/approvals/grouped', headers: ALL_HOSTS });
    expect(status, body).toBe(200);
    const data = (JSON.parse(body) as { data: Merged }).data;
    expect(data.read).toEqual({ ok: 2, total: 2 });
    expect(data.sources.find((source) => source.workspaceRef === beta)?.status).toBe('ok');
  }, TEST_TIMEOUT_MS);

  it('a workspace with no ledger at all is named — not answered for with an empty list, and not waited on', async () => {
    f = await createAggregateFixture({ withLedgers: true });
    const beta = f.target(f.beta).workspaceRef;
    removeLedger(f.beta);

    const startedAt = Date.now();
    const { status, body } = await send(f.handler, { method: 'GET', url: '/api/approvals/grouped', headers: ALL_HOSTS });
    const elapsed = Date.now() - startedAt;

    expect(status, body).toBe(200);
    const data = (JSON.parse(body) as { data: Merged }).data;
    expect(data.sources.find((source) => source.workspaceRef === beta)).toMatchObject({ status: 'unavailable', reason: 'ledger_missing' });
    expect(data.read).toEqual({ ok: 1, total: 2 });
    expect(data.partial).toBe(true);
    expect(elapsed).toBeLessThan(SINGLE_SOURCE_TIMEOUT_MS);
  }, TEST_TIMEOUT_MS);
});
