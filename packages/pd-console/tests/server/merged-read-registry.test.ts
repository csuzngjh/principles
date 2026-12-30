/**
 * The all-hosts read registry against the REAL route handlers
 * (SPEC-PD-MULTI-HOST-GOVERNANCE-CONSOLE-001 §4.2 "列表响应").
 *
 * `merged-read.test.ts` pins what a merge means with scripted answers;
 * `console-target-dispatch.test.ts` proves the wiring with a recorded route.
 * Nothing is mocked here: every read the registry lists is sent through the
 * real `handleRequest` to the real handler of two real (empty) workspaces,
 * and the answer each workspace gives is held to the registry's declaration
 * of it. A route that grows a top-level key fails here until its entry says
 * whether that key is merged or kept per source — an unlisted key would
 * otherwise be dropped from the merged answer without anyone deciding so.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { MERGED_READS, SCOPE_ALL, SCOPE_HEADER } from '../../src/server/merged-read.js';
import { isTargetDispatchable, TARGET_DISPATCHABLE_PREFIXES } from '../../src/server/console-targets.js';
import { cleanupConsoleFixtures, createAggregateFixture, initStateDb, send, type AggregateConsoleFixture } from './helpers/aggregate-console-fixture.js';

interface ReadData {
  readonly scope: string;
  readonly partial: boolean;
  readonly read: { ok: number; total: number };
  readonly sources: { workspaceRef: string; status: string; data?: Record<string, unknown> }[];
  readonly merged: Record<string, unknown>;
}

const ALL_HOSTS = { [SCOPE_HEADER]: SCOPE_ALL };

describe('merged read registry — every listed read, answered by the real handlers', () => {
  let f: AggregateConsoleFixture | undefined;

  afterEach(() => {
    f = undefined;
    cleanupConsoleFixtures();
  });

  it.each(MERGED_READS.map((spec) => [spec.path, spec] as const))('%s', async (_path, spec) => {
    f = await createAggregateFixture({ withLedgers: true });
    const { status, body } = await send(f.handler, { method: 'GET', url: spec.path, headers: ALL_HOSTS });
    expect(status, body).toBe(200);
    const data = (JSON.parse(body) as { data: ReadData }).data;
    expect(data.scope).toBe('all');
    expect(data.read).toEqual({ ok: 2, total: 2 });
    expect(data.partial).toBe(false);

    const mergedFields = spec.collections.map((collection) => collection.field);
    const declared = new Set([...mergedFields, ...spec.sums, ...(spec.sumMaps ?? []), ...spec.perSource]);
    // A declaration names no key twice: a key is merged or kept per source, never both.
    expect(declared.size, `${spec.path} declares a key twice`).toBe(spec.collections.length + spec.sums.length + (spec.sumMaps ?? []).length + spec.perSource.length);

    const presentCounts = new Set<string>();
    for (const source of data.sources) {
      expect(source.status, `${spec.path}: ${source.workspaceRef}`).toBe('ok');
      const answered = source.data ?? {};
      for (const key of Object.keys(answered)) {
        expect(declared.has(key), `${spec.path}: the real answer carries '${key}', which the registry does not name`).toBe(true);
        if (spec.sums.includes(key) || (spec.sumMaps ?? []).includes(key)) presentCounts.add(key);
      }
      for (const collection of spec.collections) {
        expect(Object.hasOwn(answered, collection.field), `${spec.path}: '${collection.field}' is not in the real answer`).toBe(true);
        expect(Array.isArray(answered[collection.field])).toBe(true);
      }
    }
    // The merged part is exactly the lists and the counts that were answered.
    expect(Object.keys(data.merged).sort()).toEqual([...new Set([...mergedFields, ...presentCounts])].sort());
    for (const collection of spec.collections) {
      const records = data.merged[collection.field];
      expect(Array.isArray(records)).toBe(true);
    }
  });

  it('a bound workspace that was never initialized has no ledger: it is named, not answered for with an empty list — the other one is read', async () => {
    f = await createAggregateFixture();
    await initStateDb(f.alpha);
    for (const spec of MERGED_READS.filter((entry) => entry.ledger === true)) {
      const { status, body } = await send(f.handler, { method: 'GET', url: spec.path, headers: ALL_HOSTS });
      expect(status, `${spec.path}: ${body}`).toBe(200);
      const data = (JSON.parse(body) as { data: ReadData & { partial: boolean } }).data;
      expect(data.partial, spec.path).toBe(true);
      expect(data.read, spec.path).toEqual({ ok: 1, total: 2 });
      const byRef = new Map(data.sources.map((source) => [source.workspaceRef, source]));
      expect(byRef.get(f.target(f.alpha).workspaceRef)?.status, spec.path).toBe('ok');
      expect(byRef.get(f.target(f.beta).workspaceRef), spec.path).toMatchObject({ status: 'unavailable', reason: 'ledger_missing' });
    }
    // The pain inbox is not in the ledger: a workspace without one is still asked.
    const inbox = await send(f.handler, { method: 'GET', url: '/api/pain-inbox', headers: ALL_HOSTS });
    expect(inbox.status, inbox.body).toBe(200);
    expect((JSON.parse(inbox.body) as { data: ReadData }).data.read).toEqual({ ok: 2, total: 2 });
  });

  it('every listed read is a dispatchable GET mount, and the target list publishes exactly the registry', async () => {
    for (const spec of MERGED_READS) {
      expect(isTargetDispatchable(spec.path, TARGET_DISPATCHABLE_PREFIXES), spec.path).toBe(true);
      expect(spec.path.includes('?'), spec.path).toBe(false);
    }
    f = await createAggregateFixture();
    const { body } = await send(f.handler, { method: 'GET', url: '/api/console/targets' });
    expect((JSON.parse(body) as { data: { allScopeReads: string[] } }).data.allScopeReads).toEqual(MERGED_READS.map((spec) => spec.path));
  });

  it('the lists the workbench shows are listed', () => {
    expect(MERGED_READS.map((spec) => spec.path)).toEqual([
      '/api/pain-inbox', '/api/approvals/grouped', '/api/principles', '/api/governance/queue', '/api/governance/owner-decisions',
      '/api/activations', '/api/failed-tasks', '/api/evidence-chain',
    ]);
  });

  it('a malformed page bound on a paged read is refused with the route\'s own bounds, before any source is read', async () => {
    f = await createAggregateFixture({ withLedgers: true });
    const refused = await send(f.handler, { method: 'GET', url: '/api/failed-tasks?limit=abc', headers: ALL_HOSTS });
    expect(refused.status).toBe(400);
    expect((JSON.parse(refused.body) as { error: string }).error).toBe('bad_request');
    // The route's own default page is also the merged read's.
    const paged = await send(f.handler, { method: 'GET', url: '/api/failed-tasks', headers: ALL_HOSTS });
    expect(paged.status).toBe(200);
    const data = (JSON.parse(paged.body) as { data: ReadData }).data;
    expect(data.merged.tasks).toEqual([]);
    expect(data.merged.total).toBe(0);
  });

  it('the registry is read by one owner: a source that answers a key the registry names as a count, but is not one, is invalid', async () => {
    // `findSourceViolation` is pinned in merged-read.test.ts; this pins that the
    // all-hosts refusal for a route NOT in the registry is what the server answers.
    f = await createAggregateFixture();
    const notListed = await send(f.handler, { method: 'GET', url: '/api/governance/experience', headers: ALL_HOSTS });
    expect(notListed.status).toBe(400);
    expect((JSON.parse(notListed.body) as { error: string }).error).toBe('scope_all_not_mergeable');
  });
});
