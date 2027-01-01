import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { SqliteConnection } from '../sqlite-connection.js';
import { SqliteFactRequestStore } from './sqlite-fact-request-store.js';

const NOW = new Date('2026-12-08T12:00:00.000Z');

let workspace = '';
let connection: SqliteConnection;

function input(overrides: Record<string, unknown> = {}) {
  return {
    observe: 'Whether the command exited successfully',
    why: 'The trigger depends on command failure',
    possibleSource: 'execute tool result exit code',
    principleId: 'principle-a',
    now: NOW,
    ...overrides,
  };
}

beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-fact-requests-'));
  connection = new SqliteConnection(workspace);
  connection.getDb();
});

afterEach(() => {
  connection.close();
  fs.rmSync(workspace, { recursive: true, force: true });
});

describe('SqliteFactRequestStore', () => {
  it('creates the Requirement 21 fact_requests table and inserts an open request', () => {
    const store = new SqliteFactRequestStore(connection);
    const record = store.recordFactRequest(input());
    expect(record).toMatchObject({
      observe: input().observe,
      why: input().why,
      possibleSource: input().possibleSource,
      principleIds: ['principle-a'],
      requestCount: 1,
      status: 'open',
      createdAt: NOW.toISOString(),
      updatedAt: NOW.toISOString(),
    });
    expect(record.requestId).toMatch(/^fr_[0-9a-f-]{36}$/);
    expect(record.fingerprint).toMatch(/^[0-9a-f]{64}$/);
  });

  it('merges the same normalized observe fingerprint, increments count and appends distinct principle ids', () => {
    const store = new SqliteFactRequestStore(connection);
    const first = store.recordFactRequest(input());
    const merged = store.recordFactRequest(input({
      observe: '  whether   the COMMAND exited successfully\n',
      principleId: 'principle-b',
      now: new Date('2026-12-08T12:05:00.000Z'),
    }));
    expect(merged.requestId).toBe(first.requestId);
    expect(merged.fingerprint).toBe(first.fingerprint);
    expect(merged.observe).toBe(first.observe);
    expect(merged.principleIds).toEqual(['principle-a', 'principle-b']);
    expect(merged.requestCount).toBe(2);
    expect(merged.createdAt).toBe(first.createdAt);
    expect(merged.updatedAt).toBe('2026-12-08T12:05:00.000Z');
  });

  it('does not duplicate an already-linked principle id but still counts the repeated need', () => {
    const store = new SqliteFactRequestStore(connection);
    store.recordFactRequest(input());
    const merged = store.recordFactRequest(input({ now: new Date('2026-12-08T12:05:00.000Z') }));
    expect(merged.principleIds).toEqual(['principle-a']);
    expect(merged.requestCount).toBe(2);
  });

  it('does not count the same task twice even after its fact falls outside the 1000-item display window', () => {
    const store = new SqliteFactRequestStore(connection);
    const first = store.recordFactRequest(input({ observe: 'trusted_fact_provider_absent:old-task' }), { countDuplicate: false });
    for (let i = 0; i < 1000; i += 1) {
      store.recordFactRequest(input({ observe: 'trusted_fact_provider_absent:new-' + i, now: new Date(NOW.getTime() + i + 1) }), { countDuplicate: false });
    }
    expect(store.listFactRequests({ limit: 1000 }).some(record => record.requestId === first.requestId)).toBe(false);
    const replay = store.recordFactRequest(input({ observe: first.observe, now: new Date(NOW.getTime() + 2000) }), { countDuplicate: false });
    expect(replay).toEqual(first);
    expect(store.recordFactRequest(input({ observe: first.observe })).requestCount).toBe(2); // ordinary aggregation is unchanged
  });

  it('keeps different observe text as different requests', () => {
    const store = new SqliteFactRequestStore(connection);
    const one = store.recordFactRequest(input());
    const two = store.recordFactRequest(input({ observe: 'Whether the file existed before the edit' }));
    expect(two.requestId).not.toBe(one.requestId);
    expect(two.requestCount).toBe(1);
  });

  it('lists durable requests newest-first for Owner/Console inspection without exposing a runner status write path', () => {
    const store = new SqliteFactRequestStore(connection);
    store.recordFactRequest(input({ observe: 'first need', now: new Date('2026-12-08T12:00:00.000Z') }));
    store.recordFactRequest(input({ observe: 'second need', now: new Date('2026-12-08T12:05:00.000Z') }));
    expect(store.listFactRequests().map((record) => record.observe)).toEqual(['second need', 'first need']);
    expect(store.listFactRequests({ status: 'open' })).toHaveLength(2);
    expect(store.listFactRequests({ status: 'ticketed' })).toEqual([]);
  });

  it.each([
    ['observe', ''],
    ['why', ''],
    ['possibleSource', ''],
    ['principleId', ''],
  ])('rejects an empty %s without writing', (field, value) => {
    const store = new SqliteFactRequestStore(connection);
    expect(() => store.recordFactRequest(input({ [field]: value }))).toThrow(/must be a non-empty string/);
    const row = connection.getDb().prepare('SELECT COUNT(*) AS n FROM fact_requests').get() as { n: number };
    expect(row.n).toBe(0);
  });
});
