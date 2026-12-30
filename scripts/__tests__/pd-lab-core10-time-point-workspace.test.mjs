// CORE-10 T04 — time-point workspace isolation (SPEC-PD-LAB-CORE-10 §4.3).
// The experiment snapshot is a whole capture taken later; a time-point sample
// must run against the per-event view visible at its cutoff, and that view is
// verified from the workspace's own read boundary (the SQLite files the arm
// runtime opens). Real trajectory schema, synthetic rows, no model.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  buildTimePointDatabase, verifyTimePointWorkspace, forbiddenTimePointTexts, toEpochMs, birthColumn, modificationColumns,
} from '../dev/pd-lab/time-point-workspace.mjs';
import { buildTimePointView, projectAtTime } from '../dev/pd-lab/time-point-projection.mjs';

const require = createRequire(import.meta.url);
const Database = require('better-sqlite3');
const here = path.dirname(fileURLToPath(import.meta.url));
const CORE_DIST = path.resolve(here, '..', '..', 'packages', 'principles-core', 'dist');

const CUTOFF = '2026-01-01T00:00:00Z';
const FUTURE_TEXT = 'T17-FUTURE-CORRECTION synthetic future session';

let tmpRoot = null;
let sourceDb = null;

beforeAll(async () => {
  let base = os.tmpdir();
  try { base = fs.realpathSync.native(base); } catch { /* lexical fallback */ }
  tmpRoot = fs.mkdtempSync(path.join(base, 'pd-lab-time-point-'));
  const { applyTrajectorySchemaBase, convergeTrajectorySchemaVersion } = await import(
    pathToFileURL(path.join(CORE_DIST, 'runtime', 'trajectory-schema.js')).href,
  );
  sourceDb = path.join(tmpRoot, 'snapshot.db');
  const db = new Database(sourceDb);
  try {
    applyTrajectorySchemaBase(db);
    convergeTrajectorySchemaVersion(db);
    const insSession = db.prepare('INSERT INTO sessions (session_id, started_at, updated_at) VALUES (?, ?, ?)');
    const insTurn = db.prepare('INSERT INTO user_turns (session_id, turn_index, raw_text, created_at) VALUES (?, ?, ?, ?)');
    // The event's own conversation …
    insSession.run('sess-past', '2025-12-15T00:00:00.000Z', '2025-12-15T00:00:00.000Z');
    insTurn.run('sess-past', 0, 'a turn the sample could already see', '2025-12-15T00:10:00.000Z');
    // … a turn of that same conversation that only happened after the cutoff …
    insTurn.run('sess-past', 1, 'the owner said this only in June', '2026-06-01T00:00:00.000Z');
    // … another event's conversation, already present before the cutoff …
    insSession.run('sess-other', '2025-11-01T00:00:00.000Z', '2025-11-01T00:00:00.000Z');
    insTurn.run('sess-other', 0, 'someone else talked about something else', '2025-11-01T00:10:00.000Z');
    // … and a session dated after the cutoff carrying the future sentinel.
    insSession.run('sess-future', '2026-11-20T00:00:00.000Z', '2026-11-20T00:00:00.000Z');
    insTurn.run('sess-future', 0, FUTURE_TEXT, '2026-11-20T00:10:00.000Z');
    db.exec('CREATE TABLE source_rule_worker_cursor (singleton INTEGER PRIMARY KEY, after_id TEXT, turn INTEGER)');
    db.prepare('INSERT INTO source_rule_worker_cursor (singleton, after_id, turn) VALUES (1, ?, ?)').run('turn-900', 12);
    // SQLite's own default timestamp shape (space separator, no zone).
    db.exec('CREATE TABLE space_form (id INTEGER PRIMARY KEY, note TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP)');
    db.prepare('INSERT INTO space_form (note, created_at) VALUES (?, ?)').run('before', '2025-06-01 12:00:00');
    db.prepare('INSERT INTO space_form (note, created_at) VALUES (?, ?)').run('after', '2026-06-01 12:00:00');
    db.prepare('INSERT INTO space_form (note, created_at) VALUES (?, ?)').run('undatable', 'not a date');
    db.exec('CREATE INDEX space_form_created ON space_form (created_at)');
    db.exec('CREATE TABLE untimed_facts (id INTEGER PRIMARY KEY, note TEXT)');
  } finally { db.close(); }
}, 60_000);

afterAll(() => {
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* best effort */ }
});

// The event under test is bound to `sess-past`.
const EVENT = 'sess-past';
const buildTo = (name, eventSession = EVENT) => buildTimePointDatabase({ source: sourceDb, target: path.join(tmpRoot, name), cutoff: CUTOFF, eventSession });
const built = (name) => path.join(tmpRoot, name);

it('rebuilds runs before tasks but refuses an orphan after cutoff filtering', () => {
  const source = built('runs-before-tasks.db');
  const db = new Database(source);
  try {
    db.exec(`CREATE TABLE runs(task_id TEXT REFERENCES tasks(task_id), created_at TEXT);
      CREATE TABLE tasks(task_id TEXT PRIMARY KEY, created_at TEXT);
      INSERT INTO tasks VALUES ('t','2025-12-01T00:00:00Z');
      INSERT INTO runs VALUES ('t','2025-12-02T00:00:00Z');`);
    const rebuild = target => buildTimePointDatabase({source, target, cutoff:CUTOFF, eventSession:null});
    expect(rebuild(built('valid-links.db')).kept).toBe(2);
    db.exec("UPDATE tasks SET created_at='2026-02-01T00:00:00Z'");
    const target = built('invalid-links.db');
    expect(() => rebuild(target)).toThrow(/FOREIGN KEY/);
    expect(fs.existsSync(target)).toBe(false);
  } finally { db.close(); }
});
const table = (dbFile, sql) => {
  const db = new Database(dbFile, { readonly: true });
  try { return db.prepare(sql).all(); } finally { db.close(); }
};

describe('CORE-10 T04 — per-event, per-time-point database views', () => {
  it('keeps only the event\'s own conversation and only what was born at or before the cutoff', () => {
    const report = buildTo('view.db');
    const view = built('view.db');
    expect(table(view, 'SELECT session_id FROM sessions ORDER BY session_id').map((r) => r.session_id)).toEqual(['sess-past']);
    expect(table(view, 'SELECT raw_text FROM user_turns').map((r) => r.raw_text)).toEqual(['a turn the sample could already see']);
    expect(table(view, 'SELECT note FROM space_form ORDER BY id').map((r) => r.note)).toEqual(['before']);
    // sessions: the other event's and the future session are not this event's
    // conversation; turns: the same two, plus the event's own later turn.
    expect(report.tables.sessions).toEqual({ birthColumn: 'started_at', sessionColumn: 'session_id', kept: 1, dropped: 2, undatable: 0, foreignSession: 2, modifiedAfterCutoff: 0 });
    expect(report.tables.user_turns).toMatchObject({ kept: 1, dropped: 3, foreignSession: 2 });
    // space_form has no session column: the pure time filter — after the
    // cutoff dropped, and the row whose birth value cannot be placed in time.
    expect(report.tables.space_form).toMatchObject({ kept: 1, dropped: 2, undatable: 1 });
    expect(report.undatable).toBe(1);
    expect(report.tablesWithoutBirth).toEqual([]); // untimed_facts is empty here
    // A worker's resume position is runtime bookkeeping, not world state.
    expect(report.tables.source_rule_worker_cursor).toMatchObject({ kept: 0, dropped: 1 });
    expect(table(view, 'SELECT singleton FROM source_rule_worker_cursor')).toEqual([]);
    // The schema travels with the view (tables, the hand-built index, the version row).
    const objects = table(view, "SELECT type, name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name").map((r) => `${r.type}:${r.name}`);
    expect(objects).toContain('index:space_form_created');
    expect(objects).toContain('table:untimed_facts');
    expect(objects).toContain('table:schema_version');
    expect(objects).toContain('table:source_rule_worker_cursor');
  });

  it('an UNBOUND event owns no conversation at all', () => {
    const report = buildTo('unbound.db', null);
    expect(table(built('unbound.db'), 'SELECT session_id FROM sessions')).toEqual([]);
    expect(table(built('unbound.db'), 'SELECT raw_text FROM user_turns')).toEqual([]);
    expect(table(built('unbound.db'), 'SELECT note FROM space_form')).toEqual([{ note: 'before' }]); // unscoped rows still time-filtered
    expect(report.foreignSession).toBe(7); // three sessions + four turns
    expect(() => buildTimePointDatabase({ source: sourceDb, target: built('bad.db'), cutoff: CUTOFF })).toThrow(TypeError('buildTimePointDatabase: eventSession must be the event\'s session id or null for an unbound event'));
    expect(fs.existsSync(built('bad.db'))).toBe(false);
  });

  it('refuses the sample (retrospective analysis only) when a populated table cannot be placed in time, and leaves no target behind', () => {
    const db = new Database(sourceDb);
    try { db.prepare('INSERT INTO untimed_facts (note) VALUES (?)').run('a fact with no time'); } finally { db.close(); }
    let caught = null;
    try { buildTo('refused.db'); } catch (error) { caught = error; }
    expect(caught?.code).toBe('TIME_POINT_ISOLATION_IMPOSSIBLE');
    expect(caught?.problems.join(' ')).toContain('untimed_facts');
    expect(fs.existsSync(built('refused.db'))).toBe(false);
    const db2 = new Database(sourceDb);
    try { db2.exec('DELETE FROM untimed_facts'); } finally { db2.close(); }
  });

  it('refuses a row born before the cutoff that was REWRITTEN after it, while expiry-style future values stay legitimate', () => {
    // UPDATE in place leaves no history: a kept row carrying a modification
    // column parsed past the cutoff cannot be projected back to its cutoff
    // state, so the sample is refused — but an expiry-style future value set
    // FROM BIRTH is not a rewrite, and runtime cursors are dropped outright.
    const src = path.join(tmpRoot, 'mut-source.db');
    const db = new Database(src);
    try {
      db.exec('CREATE TABLE mutable (id INTEGER PRIMARY KEY, note TEXT, created_at TEXT, updated_at TEXT)');
      const ins = db.prepare('INSERT INTO mutable (note, created_at, updated_at) VALUES (?, ?, ?)');
      ins.run('rewritten after the cutoff', '2025-06-01T00:00:00.000Z', '2026-06-01T00:00:00.000Z');
      ins.run('untouched', '2025-06-01T00:00:00.000Z', '2025-06-01T00:00:00.000Z');
      db.exec('CREATE TABLE drafts (id INTEGER PRIMARY KEY, note TEXT, created_at TEXT, expires_at TEXT)');
      db.prepare('INSERT INTO drafts (note, created_at, expires_at) VALUES (?, ?, ?)').run('expires next week', '2025-06-01T00:00:00.000Z', '2026-06-01T00:00:00.000Z');
      db.exec('CREATE TABLE reconciliation_cursor (scope TEXT PRIMARY KEY, last_updated_at TEXT, last_task_id TEXT, updated_at TEXT)');
      db.prepare('INSERT INTO reconciliation_cursor VALUES (?, ?, ?, ?)').run('fair-share', '2026-06-01T00:00:00.000Z', 'task-9', '2026-06-01T00:00:00.000Z');
      db.exec('CREATE TABLE ingest_checkpoint (id INTEGER PRIMARY KEY, imported_at TEXT)');
      db.prepare('INSERT INTO ingest_checkpoint (imported_at) VALUES (?)').run('2026-06-01T00:00:00.000Z');
    } finally { db.close(); }
    let caught = null;
    try {
      buildTimePointDatabase({ source: src, target: path.join(tmpRoot, 'mut-view.db'), cutoff: CUTOFF, eventSession: null });
    } catch (error) { caught = error; }
    expect(caught?.code).toBe('TIME_POINT_ISOLATION_IMPOSSIBLE');
    expect(caught?.problems.join(' ')).toContain('mutable');
    expect(fs.existsSync(path.join(tmpRoot, 'mut-view.db'))).toBe(false);
    // Without the rewritten table the same source builds: the expiry-style
    // future value is kept, the cursors are dropped whatever they carry.
    const db2 = new Database(src);
    try { db2.exec('DELETE FROM mutable'); } finally { db2.close(); }
    const report = buildTimePointDatabase({ source: src, target: path.join(tmpRoot, 'mut-view-2.db'), cutoff: CUTOFF, eventSession: null });
    expect(table(path.join(tmpRoot, 'mut-view-2.db'), 'SELECT note FROM drafts')).toEqual([{ note: 'expires next week' }]);
    expect(report.tables.drafts).toMatchObject({ kept: 1, modifiedAfterCutoff: 0 });
    expect(report.tables.reconciliation_cursor).toMatchObject({ kept: 0, dropped: 1 });
    expect(report.tables.ingest_checkpoint).toMatchObject({ kept: 0, dropped: 1 });
    expect(report.tablesModifiedAfterCutoff).toEqual([]);
  });

  it('the read-boundary verification reports a kept row rewritten after the cutoff', () => {
    // A workspace built by hand (bypassing the builder) still cannot pass:
    // the materialized-phase verification mirrors the builder's rewrite rule.
    const ws = path.join(tmpRoot, 'ws-mutated');
    fs.mkdirSync(path.join(ws, '.pd'), { recursive: true });
    fs.mkdirSync(path.join(ws, '.state'), { recursive: true });
    const db = new Database(path.join(ws, '.pd', 'state.db'));
    try {
      db.exec('CREATE TABLE mutable (id INTEGER PRIMARY KEY, note TEXT, created_at TEXT, updated_at TEXT)');
      db.prepare('INSERT INTO mutable (note, created_at, updated_at) VALUES (?, ?, ?)').run('rewritten', '2025-06-01T00:00:00.000Z', '2026-06-01T00:00:00.000Z');
    } finally { db.close(); }
    new Database(path.join(ws, '.state', 'trajectory.db')).close(); // present, no tables
    const v = verifyTimePointWorkspace({ workspace: ws, cutoff: CUTOFF, eventSession: null });
    expect(v.ok).toBe(false);
    expect(v.problems.some((p) => p.startsWith('ROW_MODIFIED_AFTER_CUTOFF:') && p.includes('mutable'))).toBe(true);
    // And a row that was not rewritten passes: the finding is about the rewrite.
    const fix = new Database(path.join(ws, '.pd', 'state.db'));
    try { fix.prepare('UPDATE mutable SET updated_at = ?').run('2025-06-01T00:00:00.000Z'); } finally { fix.close(); }
    expect(verifyTimePointWorkspace({ workspace: ws, cutoff: CUTOFF, eventSession: null }).problems).toEqual([]);
  });

  it('reads the cutoff as an instant, not as a string prefix', () => {
    expect(toEpochMs('2026-01-01T00:00:00Z')).toBe(toEpochMs('2026-01-01 00:00:00'));
    expect(toEpochMs('2025-12-31T23:59:59.999Z')).toBeLessThan(toEpochMs(CUTOFF));
    expect(toEpochMs('bogus')).toBeNull();
    expect(birthColumn(['lease_expires_at', 'updated_at', 'created_at'])).toBe('created_at');
    expect(birthColumn(['expires_at'])).toBeNull();
    // Rewrite tracking: time-like, not the birth column, expiry-style exempt.
    expect(modificationColumns(['created_at', 'updated_at', 'expires_at', 'lease_expires_at', 'decided_at'], 'created_at'))
      .toEqual(['updated_at', 'decided_at']);
    expect(modificationColumns(['created_at'], 'created_at')).toEqual([]);
  });

  it('carries schema bookkeeping verbatim even when its own time column is dated after the cutoff', () => {
    // A time-point view cannot undo a migration: a database without its
    // version row is refused by the runtime as "unversioned" (red on the first
    // implementation, which time-filtered schema_version like a data table).
    const metaSource = path.join(tmpRoot, 'meta-source.db');
    const db = new Database(metaSource);
    try {
      db.exec('CREATE TABLE schema_version (version TEXT NOT NULL, applied_at TEXT NOT NULL)');
      db.prepare('INSERT INTO schema_version VALUES (?, ?)').run('004', '2026-06-01T00:00:00.000Z');
      db.exec('CREATE TABLE facts (id INTEGER PRIMARY KEY, note TEXT, created_at TEXT)');
      db.prepare('INSERT INTO facts (note, created_at) VALUES (?, ?)').run('old fact', '2025-01-01T00:00:00.000Z');
      db.prepare('INSERT INTO facts (note, created_at) VALUES (?, ?)').run('new fact', '2026-06-01T00:00:00.000Z');
    } finally { db.close(); }
    const target = path.join(tmpRoot, 'meta-view.db');
    const report = buildTimePointDatabase({ source: metaSource, target, cutoff: CUTOFF, eventSession: null });
    expect(table(target, 'SELECT version FROM schema_version').map((r) => r.version)).toEqual(['004']);
    expect(table(target, 'SELECT note FROM facts').map((r) => r.note)).toEqual(['old fact']);
    expect(report.tables.schema_version).toMatchObject({ kept: 1, dropped: 0 });
    expect(report.tables.facts).toMatchObject({ kept: 1, dropped: 1 });
  });

  it('rebuilds a REAL runtime state.db into a view the runtime itself still opens', async () => {
    // The real read boundary: the production connection refuses an
    // "unversioned" database, so the carried schema_version row is what makes
    // the isolated view usable at all.
    const { SqliteConnection } = await import(pathToFileURL(path.join(CORE_DIST, 'runtime', 'store', 'sqlite-connection.js')).href);
    const scratch = path.join(tmpRoot, 'scratch-ws');
    const live = new SqliteConnection(scratch);
    live.getDb().close();
    const source = path.join(scratch, '.pd', 'state.db');
    const target = path.join(tmpRoot, 'ws-runtime', '.pd', 'state.db');
    fs.mkdirSync(path.dirname(target), { recursive: true });
    buildTimePointDatabase({ source, target, cutoff: CUTOFF, eventSession: null });
    const before = table(source, 'SELECT * FROM schema_version');
    expect(before.length).toBeGreaterThan(0);
    expect(table(target, 'SELECT * FROM schema_version')).toEqual(before);
    const reopened = new SqliteConnection(path.join(tmpRoot, 'ws-runtime'));
    try { expect(reopened.getDb().prepare('SELECT count(*) AS c FROM schema_version').get().c).toBe(before.length); } finally { reopened.getDb().close(); }
  }, 60_000);
});

describe('CORE-10 T04 — verification from the workspace read boundary', () => {
  const materialize = (name) => {
    const ws = path.join(tmpRoot, name);
    fs.mkdirSync(path.join(ws, '.pd'), { recursive: true });
    fs.mkdirSync(path.join(ws, '.state'), { recursive: true });
    buildTimePointDatabase({ source: sourceDb, target: path.join(ws, '.state', 'trajectory.db'), cutoff: CUTOFF, eventSession: EVENT });
    buildTimePointDatabase({ source: sourceDb, target: path.join(ws, '.pd', 'state.db'), cutoff: CUTOFF, eventSession: EVENT });
    fs.writeFileSync(path.join(ws, '.pd', 'config.yaml'), 'workspace: {}\n', 'utf8');
    return ws;
  };
  const verify = (ws, overrides = {}) => verifyTimePointWorkspace({ workspace: ws, cutoff: CUTOFF, forbiddenTexts: [FUTURE_TEXT], eventSession: EVENT, ...overrides });

  it('accepts a freshly materialized workspace that holds nothing from after the cutoff or from another conversation', () => {
    const ws = materialize('ws-clean');
    const check = verify(ws);
    expect(check.problems).toEqual([]);
    expect(check.ok).toBe(true);
    expect(check.eventSession).toBe(EVENT);
    expect(check.scanned.databases.sort()).toEqual(['.pd/state.db', '.state/trajectory.db']);
  });

  it('reports a future row, a future text in a cell and a future text in a file, and skips harness bookkeeping', () => {
    const ws = materialize('ws-dirty');
    const db = new Database(path.join(ws, '.state', 'trajectory.db'));
    try {
      db.prepare('INSERT INTO sessions (session_id, started_at, updated_at) VALUES (?, ?, ?)').run('sess-leak', '2026-11-20T00:00:00.000Z', '2026-11-20T00:00:00.000Z');
      db.prepare('INSERT INTO user_turns (session_id, turn_index, raw_text, created_at) VALUES (?, ?, ?, ?)').run('sess-past', 2, `owner wrote ${FUTURE_TEXT}`, '2025-12-16T00:00:00.000Z');
    } finally { db.close(); }
    fs.mkdirSync(path.join(ws, 'memory'), { recursive: true });
    fs.writeFileSync(path.join(ws, 'memory', 'notes.md'), `memory carries ${FUTURE_TEXT}\n`, 'utf8');
    fs.writeFileSync(path.join(ws, 'unit-task.json'), JSON.stringify({ note: FUTURE_TEXT }), 'utf8');
    const fresh = verify(ws);
    expect(fresh.ok).toBe(false);
    expect(fresh.problems).toEqual(expect.arrayContaining([
      'ROW_AFTER_CUTOFF: .state/trajectory.db/sessions (started_at=2026-11-20T00:00:00.000Z)',
      'FOREIGN_SESSION_ROW: .state/trajectory.db/sessions',
      'FORBIDDEN_TEXT: .state/trajectory.db/user_turns/raw_text',
      'FORBIDDEN_TEXT: memory/notes.md',
    ]));
    expect(fresh.problems.some((p) => p.includes('unit-task.json'))).toBe(false); // harness bookkeeping
    // After the run the arm's own rows are dated by the real clock and carry
    // its own sessions: the time and session checks no longer apply, the
    // future-text scan still does.
    const afterRun = verify(ws, { phase: 'after-run' });
    expect(afterRun.ok).toBe(false);
    expect(afterRun.problems.some((p) => p.startsWith('ROW_AFTER_CUTOFF') || p.startsWith('FOREIGN_SESSION_ROW'))).toBe(false);
    expect(afterRun.problems).toContain('FORBIDDEN_TEXT: memory/notes.md');
  });

  it('reports ANOTHER conversation that predates the cutoff — in time, but not this event\'s', () => {
    const ws = materialize('ws-foreign');
    const db = new Database(path.join(ws, '.state', 'trajectory.db'));
    try {
      db.prepare('INSERT INTO sessions (session_id, started_at, updated_at) VALUES (?, ?, ?)').run('sess-other', '2025-11-01T00:00:00.000Z', '2025-11-01T00:00:00.000Z');
    } finally { db.close(); }
    const bound = verify(ws);
    expect(bound.ok).toBe(false);
    expect(bound.problems).toEqual(['FOREIGN_SESSION_ROW: .state/trajectory.db/sessions']);
    // Seen from yet another event — or from an unbound one — this event's own
    // conversation is foreign too (both databases of the workspace are scanned).
    const everyConversation = [
      'FOREIGN_SESSION_ROW: .pd/state.db/sessions', 'FOREIGN_SESSION_ROW: .pd/state.db/user_turns',
      'FOREIGN_SESSION_ROW: .state/trajectory.db/sessions', 'FOREIGN_SESSION_ROW: .state/trajectory.db/user_turns',
    ];
    expect(verify(ws, { eventSession: 'sess-other' }).problems).toEqual(everyConversation);
    expect(verify(ws, { eventSession: null }).problems).toEqual(everyConversation);
    expect(verify(ws, { phase: 'after-run' }).problems).toEqual([]);
  });

  it('reports a missing workspace database instead of passing on absence', () => {
    const ws = materialize('ws-missing');
    fs.rmSync(path.join(ws, '.pd', 'state.db'));
    const check = verify(ws);
    expect(check.ok).toBe(false);
    expect(check.problems).toEqual(['DATABASE_MISSING: .pd/state.db']);
    expect(check.scanned.databases).toEqual(['.state/trajectory.db']);
  });

  it('derives the forbidden texts from the same projection that decides what the model sees', () => {
    // Well-formed view entries (the projection validates them; malformed
    // entries are refused rather than silently skipped).
    const entry = (key, content, availableAt) => ({
      store: 'trajectory', key, content, availableAt, contentDigest: `sha256:${'a'.repeat(64)}`,
    });
    const timePoint = {
      cutoff: CUTOFF,
      entries: [
        entry('turn-0', 'legal past fact', '2025-12-01T00:00:00Z'),
        entry('turn-1', FUTURE_TEXT, '2026-02-01T00:00:00Z'),
        entry('turn-2', '   ', '2026-03-01T00:00:00Z'),
      ],
    };
    expect(forbiddenTimePointTexts(timePoint)).toEqual([FUTURE_TEXT]);
    const view = buildTimePointView(timePoint.entries);
    expect(projectAtTime(view, { cutoff: CUTOFF }).excludedFuture.map((e) => e.key)).toEqual(['turn-1', 'turn-2']);
    expect(() => forbiddenTimePointTexts({ cutoff: CUTOFF, entries: [{ content: FUTURE_TEXT, availableAt: '2026-02-01T00:00:00Z' }] })).toThrow(/key/);
  });
});
