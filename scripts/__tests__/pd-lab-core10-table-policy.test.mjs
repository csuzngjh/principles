// CORE-10 WP1 — per-table five-decision table policy (SPEC-PD-LAB-CORE-10
// v0.3 §4.2). Synthetic rows over REAL schemas: the trajectory database is
// built with the production trajectory schema base and the state database with
// the production SqliteConnection, so every decision is exercised against the
// table shapes the runtime actually creates. No model, no network, no real data.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  buildTablePolicy, writeTablePolicyCsv, parseTablePolicyCsv, assertCursorDropIsTerminal, verifyExclusionNeutrality,
  TABLE_POLICY_VERSION, TABLE_POLICY_DECISIONS, CORE10_CHECKPOINT_TABLES, CURSOR_TERMINAL_PROOF_MARKER, RULE_POLICY_TABLES_UNVERIFIED,
} from '../dev/pd-lab/core10-table-policy.mjs';
import { buildTimePointDatabase } from '../dev/pd-lab/time-point-workspace.mjs';
import { buildTimePointView, projectAtTime } from '../dev/pd-lab/time-point-projection.mjs';
import { createHash } from 'node:crypto';

const require = createRequire(import.meta.url);
const Database = require('better-sqlite3');
const here = path.dirname(fileURLToPath(import.meta.url));
const CORE_DIST = path.resolve(here, '..', '..', 'packages', 'principles-core', 'dist');

const CUTOFF = '2026-01-01T00:00:00Z';
const digest = (text) => `sha256:${createHash('sha256').update(text, 'utf8').digest('hex')}`;

let tmpRoot = null;
let stateDbPath = null;
let trajectoryDbPath = null;
let consumerMap = null;
let policy = null;

beforeAll(async () => {
  let base = os.tmpdir();
  try { base = fs.realpathSync.native(base); } catch { /* lexical fallback */ }
  tmpRoot = fs.mkdtempSync(path.join(base, 'pd-lab-table-policy-'));
  const { applyTrajectorySchemaBase, convergeTrajectorySchemaVersion } = await import(
    pathToFileURL(path.join(CORE_DIST, 'runtime', 'trajectory-schema.js')).href,
  );

  // ── the REAL trajectory schema + per-decision synthetic tables ──────────
  trajectoryDbPath = path.join(tmpRoot, 'trajectory.db');
  const db = new Database(trajectoryDbPath);
  try {
    applyTrajectorySchemaBase(db);
    convergeTrajectorySchemaVersion(db);
    const insSession = db.prepare('INSERT INTO sessions (session_id, started_at, updated_at) VALUES (?, ?, ?)');
    const insTurn = db.prepare('INSERT INTO user_turns (session_id, turn_index, raw_text, created_at) VALUES (?, ?, ?, ?)');
    insSession.run('sess-a', '2025-12-01T00:00:00.000Z', '2025-12-01T00:00:00.000Z');
    insTurn.run('sess-a', 0, 'a turn visible at the cutoff', '2025-12-01T00:10:00.000Z');
    // a legal time-placed table
    db.exec('CREATE TABLE lab_notes (id INTEGER PRIMARY KEY, note TEXT, created_at TEXT)');
    const insNote = db.prepare('INSERT INTO lab_notes (note, created_at) VALUES (?, ?)');
    insNote.run('note one', '2025-06-01T00:00:00.000Z');
    insNote.run('note two', '2025-07-01T00:00:00.000Z');
    // a row born before the cutoff but REWRITTEN after it
    db.exec('CREATE TABLE mutable_fact (id INTEGER PRIMARY KEY, note TEXT, created_at TEXT, updated_at TEXT)');
    db.prepare('INSERT INTO mutable_fact (note, created_at, updated_at) VALUES (?, ?, ?)').run('rewritten', '2025-06-01T00:00:00.000Z', '2026-06-01T00:00:00.000Z');
    // an order-sensitive table with TWO rows sharing one birth instant
    db.exec('CREATE TABLE ordered_events (id INTEGER PRIMARY KEY, kind TEXT, created_at TEXT)');
    const insOrdered = db.prepare('INSERT INTO ordered_events (kind, created_at) VALUES (?, ?)');
    insOrdered.run('first', '2025-05-01T12:00:00.000Z');
    insOrdered.run('second', '2025-05-01T12:00:00.000Z');
    insOrdered.run('later', '2025-05-02T12:00:00.000Z');
    // registered but no birth column, populated
    db.exec('CREATE TABLE untimed_registered (id INTEGER PRIMARY KEY, note TEXT)');
    db.prepare('INSERT INTO untimed_registered (note) VALUES (?)').run('a fact with no time');
    // NOT registered, populated (purpose unknown)
    db.exec('CREATE TABLE orphan_table (id INTEGER PRIMARY KEY, note TEXT)');
    db.prepare('INSERT INTO orphan_table (note) VALUES (?)').run('nobody claimed me');
    // registered, empty, no birth column
    db.exec('CREATE TABLE untimed_empty (id INTEGER PRIMARY KEY, note TEXT)');
    // registered, empty, with birth column
    db.exec('CREATE TABLE lab_empty_timed (id INTEGER PRIMARY KEY, note TEXT, created_at TEXT)');
    // rewritten rows WITH a declared immutable parent -> the remedy branch
    db.exec('CREATE TABLE mutable_restored (id INTEGER PRIMARY KEY, note TEXT, created_at TEXT, updated_at TEXT)');
    db.prepare('INSERT INTO mutable_restored (note, created_at, updated_at) VALUES (?, ?, ?)').run('restored', '2025-06-01T00:00:00.000Z', '2026-06-01T00:00:00.000Z');
    // a declared authorized time version -> REBUILD
    db.exec('CREATE TABLE rebuild_metrics (id INTEGER PRIMARY KEY, value TEXT, created_at TEXT)');
    db.prepare('INSERT INTO rebuild_metrics (value, created_at) VALUES (?, ?)').run('v1', '2025-06-01T00:00:00.000Z');
    // all three runtime cursors of the projection's drop list; the trajectory
    // schema base already creates ingest_checkpoint (source_key, imported_at)
    db.exec('CREATE TABLE source_rule_worker_cursor (singleton INTEGER PRIMARY KEY, after_id TEXT, turn INTEGER)');
    db.prepare('INSERT INTO source_rule_worker_cursor (singleton, after_id, turn) VALUES (1, ?, ?)').run('turn-900', 12);
    db.prepare('INSERT INTO ingest_checkpoint (source_key, imported_at) VALUES (?, ?)').run('trajectory', '2026-06-01T00:00:00.000Z');
    db.exec('CREATE TABLE reconciliation_cursor (scope TEXT PRIMARY KEY, last_updated_at TEXT, last_task_id TEXT, updated_at TEXT)');
    db.prepare('INSERT INTO reconciliation_cursor VALUES (?, ?, ?, ?)').run('fair-share', '2026-06-01T00:00:00.000Z', 'task-9', '2026-06-01T00:00:00.000Z');
  } finally { db.close(); }

  // ── the REAL state schema via the production connection ──────────────────
  const wsRoot = path.join(tmpRoot, 'state-ws');
  const { SqliteConnection } = await import(pathToFileURL(path.join(CORE_DIST, 'runtime', 'store', 'sqlite-connection.js')).href);
  const live = new SqliteConnection(wsRoot);
  live.getDb().close();
  stateDbPath = path.join(wsRoot, '.pd', 'state.db');

  consumerMap = [
    { db: 'trajectory', table: 'sessions', consumer: 'host conversation scope (event binding)' },
    { db: 'trajectory', table: 'user_turns', consumer: 'conversation turn text' },
    { db: 'trajectory', table: 'lab_notes', consumer: 'study notes' },
    { db: 'trajectory', table: 'mutable_fact', consumer: 'mutable fact store' },
    { db: 'trajectory', table: 'ordered_events', consumer: 'ordered event stream', orderSensitive: true },
    { db: 'trajectory', table: 'untimed_registered', consumer: 'untimed notes' },
    { db: 'trajectory', table: 'untimed_empty', consumer: 'untimed scratch' },
    { db: 'trajectory', table: 'lab_empty_timed', consumer: 'timed scratch' },
    { db: 'trajectory', table: 'mutable_restored', consumer: 'mutable fact with immutable parent', immutableParent: 'parent-log-v3' },
    { db: 'trajectory', table: 'rebuild_metrics', consumer: 'metrics with authorized version', rebuildFrom: 'authorized-version-2026-01-01' },
    { db: 'trajectory', table: 'source_rule_worker_cursor', consumer: 'runtime worker cursor' },
    { db: 'trajectory', table: 'ingest_checkpoint', consumer: 'runtime ingest checkpoint' },
    { db: 'trajectory', table: 'reconciliation_cursor', consumer: 'runtime reconciliation cursor' },
    // the REAL state schema also carries reconciliation_cursor: same runtime
    // bookkeeping, same disposition
    { db: 'state', table: 'reconciliation_cursor', consumer: 'runtime reconciliation cursor' },
    { db: 'state', table: 'schema_version', consumer: 'schema bookkeeping' },
    { db: 'state', table: 'tasks', consumer: 'runtime task rows' },
  ];

  policy = buildTablePolicy({
    databases: [
      { label: 'state', path: stateDbPath },
      { label: 'trajectory', path: trajectoryDbPath },
    ],
    consumerMap,
    now: CUTOFF,
  });
}, 60_000);

afterAll(() => {
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* best effort */ }
});

const rowOf = (db, table) => policy.rows.find((r) => r.db === db && r.table === table);

describe('CORE-10 WP1 table policy — the five-decision cascade (V03)', () => {
  it('builds one row per table over both databases with the closed decision set and full proof fields', () => {
    expect(policy.version).toBe(TABLE_POLICY_VERSION);
    expect(policy.now).toBe(CUTOFF);
    const stateTables = policy.rows.filter((r) => r.db === 'state');
    const trajectoryTables = policy.rows.filter((r) => r.db === 'trajectory');
    expect(stateTables.length).toBeGreaterThan(25); // the real state schema
    expect(trajectoryTables.map((r) => r.table)).toContain('sessions');
    for (const row of policy.rows) {
      expect(TABLE_POLICY_DECISIONS).toContain(row.decision);
      expect(row.proofRef.trim()).not.toBe('');
      expect(row.impact.trim()).not.toBe('');
      expect(['mechanical-default', 'pending-owner']).toContain(row.reviewer);
      expect(row.schemaDigest).toMatch(/^sha256:[0-9a-f]{64}$/);
    }
    const decisionSum = Object.values(policy.summary.decisions).reduce((sum, n) => sum + n, 0);
    expect(decisionSum).toBe(policy.summary.tableCount);
    expect(policy.summary.tableCount).toBe(policy.rows.length);
    // schemaDigest really is the CREATE TABLE sql digest
    const db = new Database(trajectoryDbPath, { readonly: true });
    try {
      const sql = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'lab_notes'").get().sql;
      expect(rowOf('trajectory', 'lab_notes').schemaDigest).toBe(digest(sql));
    } finally { db.close(); }
  });

  it('REJECTs a populated table whose consumer purpose is not registered, before any softer decision', () => {
    for (const table of ['orphan_table', 'pain_events', 'assistant_turns', 'tool_calls']) {
      const row = rowOf('trajectory', table);
      expect(row.decision).toBe('REJECT');
      expect(row.proofRef).toContain('CONSUMER_UNREGISTERED');
      expect(row.consumer).toBe('');
      expect(row.reviewer).toBe('mechanical-default');
    }
    // the whole real state schema is unregistered here except four tables:
    const registeredState = ['schema_version', 'tasks', 'reconciliation_cursor', 'source_rule_worker_cursor'];
    const unregisteredState = policy.rows.filter((r) => r.db === 'state' && !registeredState.includes(r.table));
    expect(unregisteredState.length).toBeGreaterThan(20);
    expect(unregisteredState.every((r) => r.decision === 'REJECT')).toBe(true);
    // every unregistered trajectory table (real schema + the orphan fixture) is rejected too
    const unregisteredTrajectory = policy.rows.filter((r) => r.db === 'trajectory' && r.consumer === '');
    expect(unregisteredTrajectory.every((r) => r.decision === 'REJECT' && r.proofRef.includes('CONSUMER_UNREGISTERED'))).toBe(true);
    expect(policy.summary.rejectReasons.CONSUMER_UNREGISTERED).toBe(unregisteredState.length + unregisteredTrajectory.length);
  });

  it('KEEPs a registered, time-placed, unrewritten table as a pending-owner research-input row', () => {
    const row = rowOf('trajectory', 'lab_notes');
    expect(row.decision).toBe('KEEP');
    expect(row.reviewer).toBe('pending-owner');
    expect(row.birth).toBe('created_at');
    expect(row.proofRef).toContain('time-placed at cutoff');
    expect(row.impact).toContain('research input');
    expect(row.sessionKey).toBe('');
    // the real conversation-scoped table carries its session column into the row
    const sessions = rowOf('trajectory', 'sessions');
    expect(sessions.decision).toBe('KEEP');
    expect(sessions.sessionKey).toBe('session_id');
    expect(sessions.reviewer).toBe('pending-owner');
  });

  it('REJECTs a table whose rows were rewritten after the cutoff (no history to project)', () => {
    const row = rowOf('trajectory', 'mutable_fact');
    expect(row.decision).toBe('REJECT');
    expect(row.proofRef).toContain('MODIFIED_AFTER_CUTOFF');
    expect(row.modification).toBe('updated_at');
    expect(row.impact).toContain('cannot be causally compared');
  });

  it('REJECTs an order-sensitive table with same-instant rows and demands a native sequence', () => {
    const row = rowOf('trajectory', 'ordered_events');
    expect(row.decision).toBe('REJECT');
    expect(row.proofRef).toContain('ORDER_CONFLICT');
    expect(row.proofRef).toContain('native sequence');
    expect(row.proofRef).toContain('2025-05-01T12:00:00.000Z');
  });

  it('EXCLUDEs the runtime cursor tables as non-causal with the terminal proof phrase, in both databases', () => {
    for (const table of CORE10_CHECKPOINT_TABLES) {
      const row = rowOf('trajectory', table);
      expect(row.decision).toBe('EXCLUDE_AS_NON_CAUSAL');
      expect(row.reviewer).toBe('mechanical-default');
      expect(row.proofRef).toContain(CURSOR_TERMINAL_PROOF_MARKER);
      expect(row.proofRef).toContain(`rowcount=`);
    }
    // the real state baseline carries reconciliation_cursor AND
    // source_rule_worker_cursor: the same runtime bookkeeping, the same
    // disposition — cursor purpose is owned by the projection, registered or not
    expect(rowOf('state', 'reconciliation_cursor').decision).toBe('EXCLUDE_AS_NON_CAUSAL');
    expect(rowOf('state', 'source_rule_worker_cursor').decision).toBe('EXCLUDE_AS_NON_CAUSAL');
    expect(policy.summary.decisions.EXCLUDE_AS_NON_CAUSAL).toBe(CORE10_CHECKPOINT_TABLES.length + 2);
  });

  it('KEEPs zero-row tables with rowcount=0 proof — even without a birth column', () => {
    for (const table of ['untimed_empty', 'lab_empty_timed']) {
      const row = rowOf('trajectory', table);
      expect(row.decision).toBe('KEEP');
      expect(row.proofRef).toContain('rowcount=0');
      expect(row.reviewer).toBe('mechanical-default');
      expect(row.impact).toContain('no research input');
    }
  });

  it('KEEPs schema bookkeeping verbatim as a mechanical row, not a research-input trade-off', () => {
    const row = rowOf('state', 'schema_version');
    expect(row.decision).toBe('KEEP');
    expect(row.reviewer).toBe('mechanical-default');
    expect(row.proofRef).toContain('schema bookkeeping');
  });

  it('RESTOREs from a declared immutable parent and REBUILDs from a declared authorized version, both pending-owner', () => {
    const restored = rowOf('trajectory', 'mutable_restored');
    expect(restored.decision).toBe('RESTORE_FROM_IMMUTABLE_PARENT');
    expect(restored.parentKey).toBe('parent-log-v3');
    expect(restored.reviewer).toBe('pending-owner');
    expect(restored.proofRef).toContain('parent-log-v3');
    expect(restored.proofRef).toContain('rewritten after the cutoff');
    const rebuilt = rowOf('trajectory', 'rebuild_metrics');
    expect(rebuilt.decision).toBe('REBUILD');
    expect(rebuilt.sourceVersion).toBe('authorized-version-2026-01-01');
    expect(rebuilt.reviewer).toBe('pending-owner');
  });

  it('fails loudly on a malformed time point, a missing database and consumer-map defects', () => {
    const databases = [{ label: 'state', path: stateDbPath }];
    expect(() => buildTablePolicy({ databases, consumerMap, now: 'bogus' })).toThrow(TypeError);
    let caught = null;
    try {
      buildTablePolicy({ databases: [{ label: 'state', path: path.join(tmpRoot, 'missing.db') }], consumerMap, now: CUTOFF });
    } catch (error) { caught = error; }
    expect(caught?.code).toBe('TABLE_POLICY_DB_MISSING');
    expect(() => buildTablePolicy({ databases, consumerMap, now: CUTOFF, requiredConsumerEntries: [{ db: 'state' }] })).toThrow(TypeError);
    expect(() => buildTablePolicy({ databases, consumerMap: [{ db: 'state', table: 'tasks', consumer: 'x' }, { db: 'state', table: 'tasks', consumer: 'y' }], now: CUTOFF })).toThrow(/duplicate consumerMap/);
    const stateOnly = buildTablePolicy({ databases, consumerMap, now: CUTOFF });
    expect(stateOnly.rows.every((r) => r.db === 'state')).toBe(true);
  });
});

describe('CORE-10 WP1 table policy — RulePolicy subtable verification (V04)', () => {
  it('reports RULE_POLICY_TABLES_UNVERIFIED when required entries are missing from the consumer map', () => {
    const required = [
      { db: 'state', table: 'rule_policy_a' }, { db: 'state', table: 'rule_policy_b' },
      { db: 'trajectory', table: 'rule_policy_c' }, { db: 'trajectory', table: 'rule_policy_d' },
      { db: 'trajectory', table: 'rule_policy_e' }, { db: 'trajectory', table: 'rule_policy_f' },
    ];
    const p = buildTablePolicy({
      databases: [{ label: 'trajectory', path: trajectoryDbPath }],
      consumerMap,
      now: CUTOFF,
      requiredConsumerEntries: required,
    });
    expect(p.summary.rulePolicy.status).toBe(RULE_POLICY_TABLES_UNVERIFIED);
    expect(p.summary.rulePolicy.required).toBe(6);
    expect(p.summary.rulePolicy.notInConsumerMap).toEqual(required);
    expect(p.summary.rulePolicy.nextAction).toContain('Measure');
    // and the verified path: only entries that exist in the measured database
    const verified = buildTablePolicy({
      databases: [{ label: 'trajectory', path: trajectoryDbPath }],
      consumerMap,
      now: CUTOFF,
      requiredConsumerEntries: [
        { db: 'trajectory', table: 'sessions' },
        { db: 'trajectory', table: 'user_turns' },
        { db: 'trajectory', table: 'lab_notes' },
        { db: 'trajectory', table: 'mutable_fact' },
        { db: 'trajectory', table: 'ordered_events' },
        { db: 'trajectory', table: 'source_rule_worker_cursor' },
      ],
    });
    expect(verified.summary.rulePolicy.status).toBe('VERIFIED');
    expect(verified.summary.rulePolicy.notInConsumerMap).toEqual([]);
  });

  it('reports a required entry that is registered but absent from the measured database', () => {
    const p = buildTablePolicy({
      databases: [{ label: 'trajectory', path: trajectoryDbPath }],
      consumerMap: [...consumerMap, { db: 'trajectory', table: 'rule_policy_claimed_but_absent', consumer: 'claimed subtable' }],
      now: CUTOFF,
      requiredConsumerEntries: [{ db: 'trajectory', table: 'rule_policy_claimed_but_absent' }],
    });
    expect(p.summary.rulePolicy.status).toBe(RULE_POLICY_TABLES_UNVERIFIED);
    expect(p.summary.rulePolicy.notInDatabase).toEqual([{ db: 'trajectory', table: 'rule_policy_claimed_but_absent' }]);
    expect(p.summary.rulePolicy.notInConsumerMap).toEqual([]);
  });
});

describe('CORE-10 WP1 table policy — CSV artifact round trip (V03)', () => {
  it('writes the fixed header and re-parses to the identical rows', () => {
    const outPath = path.join(tmpRoot, 'table-policy.csv');
    writeTablePolicyCsv(policy, outPath);
    const text = fs.readFileSync(outPath, 'utf8');
    expect(text.split('\n')[0]).toBe('db,table,schemaDigest,consumer,sessionKey,parentKey,birth,modification,sourceVersion,decision,proofRef,impact,reviewer');
    const parsed = parseTablePolicyCsv(text);
    expect(parsed.length).toBe(policy.rows.length);
    const columns = ['db', 'table', 'schemaDigest', 'consumer', 'sessionKey', 'parentKey', 'birth', 'modification', 'sourceVersion', 'decision', 'proofRef', 'impact', 'reviewer'];
    for (let i = 0; i < parsed.length; i += 1) {
      for (const column of columns) {
        expect(parsed[i][column]).toBe(policy.rows[i][column] ?? '');
      }
    }
    expect(parsed.filter((r) => r.decision === 'REJECT').length).toBe(policy.summary.decisions.REJECT);
  });

  it('escapes commas, quotes and newlines in proof/impact text so the round trip is lossless', () => {
    const crafted = {
      version: TABLE_POLICY_VERSION,
      rows: [{
        db: 'state', table: 'tricky, "table"', schemaDigest: digest('x'), consumer: 'a, "b"',
        sessionKey: '', parentKey: '', birth: 'created_at', modification: 'updated_at, decided_at',
        sourceVersion: '', decision: 'REJECT', proofRef: 'line1\nline2, with "quotes"', impact: ' commas " everywhere ', reviewer: 'mechanical-default',
      }],
    };
    const outPath = path.join(tmpRoot, 'tricky.csv');
    writeTablePolicyCsv(crafted, outPath);
    const parsed = parseTablePolicyCsv(fs.readFileSync(outPath, 'utf8'));
    expect(parsed.length).toBe(1);
    expect(parsed[0]).toEqual(crafted.rows[0]);
    expect(() => writeTablePolicyCsv({ version: 'nope', rows: [] }, outPath)).toThrow(TypeError);
    expect(() => parseTablePolicyCsv('wrong,header\n1')).toThrow(/header/);
  });
});

describe('CORE-10 WP1 table policy — cursor drop terminality and exclusion neutrality (V04)', () => {
  it('asserts cursor-drop terminality on the policy and rejects a tampered policy', () => {
    const ok = assertCursorDropIsTerminal(policy);
    expect(ok.ok).toBe(true);
    expect(ok.verified.sort()).toEqual([...CORE10_CHECKPOINT_TABLES].sort());
    const tampered = {
      ...policy,
      rows: policy.rows.map((r) => (r.table === 'ingest_checkpoint' ? { ...r, decision: 'KEEP' } : r)),
    };
    let caught = null;
    try { assertCursorDropIsTerminal(tampered); } catch (error) { caught = error; }
    expect(caught?.code).toBe('CURSOR_DROP_NOT_TERMINAL');
    expect(caught?.problems.join(' ')).toContain('ingest_checkpoint');
    const strippedProof = {
      ...policy,
      rows: policy.rows.map((r) => (r.table === 'reconciliation_cursor' ? { ...r, proofRef: 'excluded, trust me' } : r)),
    };
    expect(() => assertCursorDropIsTerminal(strippedProof)).toThrow(/CURSOR_TERMINAL|terminal/i);
    expect(() => assertCursorDropIsTerminal({ version: 'nope', rows: [] })).toThrow(TypeError);
  });

  it('proves on the synthetic database that inserted cursor rows never enter any time-point view and trigger no new writes', () => {
    const source = path.join(tmpRoot, 'cursor-source.db');
    const build = new Database(source);
    let baselineDigest = null;
    try {
      build.exec('CREATE TABLE sessions (session_id TEXT PRIMARY KEY, started_at TEXT, updated_at TEXT)');
      build.exec('CREATE TABLE user_turns (id INTEGER PRIMARY KEY, session_id TEXT, raw_text TEXT, created_at TEXT)');
      build.prepare('INSERT INTO sessions VALUES (?, ?, ?)').run('sess-a', '2025-12-01T00:00:00.000Z', '2025-12-01T00:00:00.000Z');
      build.prepare('INSERT INTO user_turns (session_id, raw_text, created_at) VALUES (?, ?, ?)').run('sess-a', 'visible turn', '2025-12-01T00:10:00.000Z');
      for (const [table, ddl] of Object.entries({
        source_rule_worker_cursor: '(singleton INTEGER PRIMARY KEY, after_id TEXT, turn INTEGER)',
        ingest_checkpoint: '(id INTEGER PRIMARY KEY, imported_at TEXT, note TEXT)',
        reconciliation_cursor: '(scope TEXT PRIMARY KEY, last_updated_at TEXT, updated_at TEXT)',
      })) {
        build.exec(`CREATE TABLE ${table} ${ddl}`);
        build.prepare(`INSERT INTO ${table} VALUES (?, ?, ?)`).run(1, 'cursor-state-1', '2026-06-01T00:00:00.000Z');
      }
    } finally { build.close(); }

    const view = (name) => path.join(tmpRoot, name);
    // bound to the event's own session, so its conversation rows are kept
    buildTimePointDatabase({ source, target: view('cursor-view.db'), cutoff: CUTOFF, eventSession: 'sess-a' });
    const cursorRows = (dbFile) => {
      const db = new Database(dbFile, { readonly: true });
      try {
        return CORE10_CHECKPOINT_TABLES.map((t) => db.prepare(`SELECT count(*) AS c FROM ${t}`).get().c);
      } finally { db.close(); }
    };
    expect(cursorRows(view('cursor-view.db'))).toEqual([0, 0, 0]);

    const projectionDigestOf = (dbFile) => {
      const db = new Database(dbFile, { readonly: true });
      try {
        const entries = db.prepare('SELECT id, raw_text, created_at FROM user_turns ORDER BY id').all()
          .map((r) => ({ store: 'trajectory', key: `turn-${r.id}`, content: r.raw_text, contentDigest: digest(r.raw_text), availableAt: new Date(r.created_at).toISOString() }));
        return projectAtTime(buildTimePointView(entries), { cutoff: CUTOFF }).inputDigest;
      } finally { db.close(); }
    };
    baselineDigest = projectionDigestOf(view('cursor-view.db'));

    // MORE cursor rows appear at capture time; the projection must neither
    // admit them nor need any new write to stay isolated.
    const more = new Database(source);
    try {
      more.prepare('INSERT INTO source_rule_worker_cursor VALUES (?, ?, ?)').run(2, 'cursor-state-2', '2026-07-01T00:00:00.000Z');
      more.prepare('INSERT INTO ingest_checkpoint (imported_at) VALUES (?)').run('2026-07-01T00:00:00.000Z');
    } finally { more.close(); }
    fs.rmSync(view('cursor-view.db'), { force: true });
    expect(() => buildTimePointDatabase({ source, target: view('cursor-view.db'), cutoff: CUTOFF, eventSession: 'sess-a' })).not.toThrow();
    expect(cursorRows(view('cursor-view.db'))).toEqual([0, 0, 0]);
    expect(projectionDigestOf(view('cursor-view.db'))).toBe(baselineDigest);
  });

  it('verifies exclusion neutrality through the projection: checkpoint exclusions are mechanically neutral', () => {
    // The candidate's entry set INCLUDES the cursor rows (marked at capture
    // time, i.e. after the cutoff): injecting them must not move the digest,
    // whether or not they are omitted.
    const contentEntries = [
      { store: 'trajectory', key: 'turn-0', content: 'visible turn', contentDigest: digest('visible turn'), availableAt: '2025-12-01T00:10:00Z' },
      { store: 'state', key: 'cursor-1', content: 'cursor-state-1', contentDigest: digest('cursor-state-1'), availableAt: '2026-06-01T00:00:00Z' },
      { store: 'state', key: 'cursor-2', content: 'cursor-state-2', contentDigest: digest('cursor-state-2'), availableAt: '2026-07-01T00:00:00Z' },
    ];
    const projectFn = (omittedTables) => {
      const view = buildTimePointView(contentEntries.filter((entry) => {
        if (omittedTables.includes('source_rule_worker_cursor') && entry.key === 'cursor-1') return false;
        if (omittedTables.includes('source_rule_worker_cursor') && entry.key === 'cursor-2') return false;
        return true;
      }));
      return { inputDigest: projectAtTime(view, { cutoff: CUTOFF }).inputDigest };
    };
    const result = verifyExclusionNeutrality({ policy, projectFn });
    expect(result.version).toBe(TABLE_POLICY_VERSION);
    const mechanical = result.results.filter((r) => r.method === 'mechanical-projection');
    // every excluded row in this policy is a checkpoint-named cursor (three
    // trajectory + the two the real state baseline carries)
    expect(mechanical.length).toBe(policy.rows.filter((r) => r.decision === 'EXCLUDE_AS_NON_CAUSAL').length);
    expect(mechanical.every((r) => CORE10_CHECKPOINT_TABLES.includes(r.table))).toBe(true);
    expect(result.allNeutral).toBe(true);
    expect(result.needsManualProof).toBe(0);
    for (const row of mechanical) expect(row.neutral).toBe(true);

    // A non-checkpoint EXCLUDE row has no mechanical proof here.
    const withCustomExclusion = {
      ...policy,
      rows: [...policy.rows, {
        db: 'state', table: 'custom_excluded', schemaDigest: digest('y'), consumer: 'claimed',
        sessionKey: '', parentKey: '', birth: '', modification: '', sourceVersion: '',
        decision: 'EXCLUDE_AS_NON_CAUSAL', proofRef: 'claimed exclusion', impact: 'claimed', reviewer: 'mechanical-default',
      }],
    };
    const manual = verifyExclusionNeutrality({ policy: withCustomExclusion, projectFn });
    expect(manual.needsManualProof).toBe(1);
    expect(manual.results.find((r) => r.table === 'custom_excluded')).toMatchObject({ method: 'needs-manual-proof', neutral: null });
    expect(manual.allNeutral).toBe(false); // an unproven exclusion is not neutral yet

    // A projectFn failure is a finding, not a crash.
    const failing = verifyExclusionNeutrality({
      policy,
      projectFn: (omitted) => { if (omitted.includes('ingest_checkpoint')) throw new Error('projection exploded'); return projectFn(omitted); },
    });
    const failedRow = failing.results.find((r) => r.table === 'ingest_checkpoint');
    expect(failedRow.neutral).toBe(false);
    expect(failedRow.problem).toContain('PROJECT_FN_FAILED');
    expect(() => verifyExclusionNeutrality({ policy, projectFn: 'nope' })).toThrow(TypeError);
  });
});
