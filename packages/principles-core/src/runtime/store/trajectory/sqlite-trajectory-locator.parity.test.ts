import { DatabaseSync } from 'node:sqlite';
import { expect, it, vi } from 'vitest';
import type { TrajectoryLocateQuery } from '../../context-payload.js';
import type { SqliteConnection } from '../sqlite-connection.js';
import { SqliteTrajectoryLocator } from './sqlite-trajectory-locator.js';

function fixture(...responses: unknown[]) {
  const calls: unknown[][] = [];
  const getDb = vi.fn(() => ({
    prepare(sql: string) {
      const invoke = (method: string) => (...args: unknown[]) => {
        calls.push([method, sql, ...args]);
        const result = responses.shift();
        if (result instanceof Error) throw result;
        return result;
      };
      return { get: invoke('get'), all: invoke('all') };
    },
  }));
  return { locator: new SqliteTrajectoryLocator({ getDb } as unknown as SqliteConnection), calls, getDb };
}

const byRun = 'SELECT task_id FROM runs WHERE run_id = ?';
const byTask = 'SELECT run_id FROM runs WHERE task_id = ? ORDER BY started_at ASC';
const byTime = 'SELECT DISTINCT task_id FROM runs WHERE started_at >= ? AND started_at <= ?';
const bySession = `SELECT DISTINCT task_id FROM tasks
           WHERE json_extract(diagnostic_json, '$.sessionIdHint') = ?
             AND task_kind NOT IN ('diagnostician', 'diag_rootcause', 'diag_distiller', 'diag_router')`;
const byStatus = 'SELECT DISTINCT task_id FROM runs WHERE execution_status = ?';
const status = { executionStatus: 'done' };
const range = { ...status, timeRange: Object.freeze({ start: 'a', end: 'z' }) };
const session = { ...range, sessionId: 's', workspace: 'w' };
const run = { ...session, runId: 'r' };
const task = { ...run, taskId: 't' };
const alias = { ...task, painId: 'alias' };
const row = Object.freeze({ task_id: 'b' });
const rows = Object.freeze([row, Object.freeze({ task_id: 'a' }), row]);
const runs = [{ run_id: '1' }, { run_id: '2' }];
const timeCalls = [['all', byTime, 'a', 'z']];
const sessionCalls = [['all', bySession, 's']];
const taskCall = ['all', byTask, 'b'];
const statusCalls = [['all', byStatus, 'done']];
const aliasCalls = [['get', byRun, 'alias']];
const runCall = ['get', byRun, 'r'];

function transient(withRange: boolean) {
  let first = true;
  return {
    ...(withRange ? range : status), workspace: 'w',
    get sessionId() {
      if (!first) return undefined;
      first = false;
      return 's';
    },
  };
}

const cases = [
  [() => alias, [row], aliasCalls, ['b'], 0.95, 'run_alias_lookup'],
  [() => task, [runs], [['all', byTask, 't']], ['t'], 1, 'task_id_lookup'],
  [() => run, [row, runs], [runCall, taskCall], ['b'], 0.95, 'run_id_to_task_id'],
  [() => session, [rows], sessionCalls, ['b', 'a', 'b'], 0.8, 'session_id_json_extract', 'tasks_table'],
  [() => range, [rows], timeCalls, ['b', 'a', 'b'], 0.7, 'date_range_match'],
  [() => transient(true), [rows], timeCalls, ['b', 'a', 'b'], 0.7, 'date_range_match'],
  [() => status, [rows], statusCalls, ['b', 'a', 'b'], 0.8, 'status_filter'],
] as const;

for (const [make, replies, calls, ids, confidence, reason, source = 'runs_table'] of cases) {
  it(`preserves route and ownership: ${reason} (${Object.keys(make())})`, async () => {
    const db = fixture(...replies, ...replies);
    const owned = new Set<unknown>();
    for (let i = 0; i < 2; i++) {
      const query = Object.freeze(make());
      const keys = Object.keys(query);
      const result = await db.locator.locate(query);
      expect(Object.keys(query)).toEqual(keys);
      expect(result.query).toBe(query);
      expect(Object.keys(result)).toEqual(['query', 'candidates']);
      expect(result.candidates).toStrictEqual(ids.map(trajectoryRef => ({
        trajectoryRef, confidence, reasons: [reason], sourceTypes: [source],
      })));
      owned.add(result.candidates);
      for (const c of result.candidates) {
        expect(Object.keys(c)).toEqual(['trajectoryRef', 'confidence', 'reasons', 'sourceTypes']);
        owned.add(c).add(c.reasons).add(c.sourceTypes);
      }
      result.candidates[0]?.reasons.push('edit');
      result.candidates[0]?.sourceTypes?.push('edit');
      for (const c of result.candidates.slice(1)) {
        expect(c.reasons).toEqual([reason]);
        expect(c.sourceTypes).toEqual([source]);
      }
    }
    expect(owned.size).toBe(2 * (1 + 3 * ids.length));
    expect(db.calls).toEqual([...calls, ...calls]);
    expect(db.getDb).toHaveBeenCalledTimes(2);
  });
}

it('keeps misses empty without mapping or trying lower priority filters', async () => {
  const empty = { length: 0, map: vi.fn() };
  for (const [query, replies, calls] of [
    [{}, [], []], [{ taskId: undefined }, [], []], [transient(false), [], []],
    [alias, [null], aliasCalls], [alias, [undefined], aliasCalls],
    [run, [null], [runCall]], [run, [undefined], [runCall]], [run, [row, []], [runCall, taskCall]],
    [task, [[]], [['all', byTask, 't']]], [session, [empty], sessionCalls],
    [range, [empty], timeCalls], [transient(true), [empty], timeCalls], [status, [empty], statusCalls],
  ] as const) {
    const db = fixture(...replies);
    const result = await db.locator.locate(query);
    expect(result.query).toBe(query);
    expect(result.candidates).toEqual([]);
    expect(db.calls).toEqual(calls);
    expect(db.getDb).toHaveBeenCalledTimes(Object.hasOwn(query, 'workspace') || calls.length ? 1 : 0);
  }
  expect(empty.map).not.toHaveBeenCalled();
});

it('distinguishes malformed values from misses and propagates DB failures', async () => {
  const invalid = { category: 'storage_unavailable' };
  await expect(fixture().locator.locate({ taskId: '' })).rejects.toMatchObject(invalid);
  for (const bad of [{}, { task_id: null }, { task_id: '' }]) {
    await expect(fixture(bad).locator.locate(alias)).rejects.toMatchObject(invalid);
    await expect(fixture([bad]).locator.locate(status)).rejects.toMatchObject(invalid);
    const db = fixture(bad, runs);
    await expect(db.locator.locate(run)).rejects.toMatchObject(invalid);
    expect(db.calls).toStrictEqual([runCall, ['all', byTask, bad.task_id]]);
  }
  const error = new Error('fixture');
  await expect(fixture(row, error).locator.locate(run)).rejects.toBe(error);
});

it('isolates connections and includes both bounds with DISTINCT', async () => {
  const left = new DatabaseSync(':memory:');
  const right = new DatabaseSync(':memory:');
  try {
    for (const db of [left, right]) {
      db.exec('CREATE TABLE runs (task_id TEXT, started_at TEXT)');
    }
    left.exec("INSERT INTO runs VALUES ('first','a'), ('first','b'), ('last','z'), ('outside','zz')");
    const locate = async (db: DatabaseSync, query: TrajectoryLocateQuery) =>
      new SqliteTrajectoryLocator({ getDb: () => db } as unknown as SqliteConnection).locate(query);
    expect((await locate(left, range)).candidates.map(c => c.trajectoryRef)).toEqual(['first', 'last']);
    expect((await locate(right, range)).candidates).toEqual([]);
  } finally {
    left.close();
    right.close();
  }
});
