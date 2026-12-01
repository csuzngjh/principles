import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import Database from 'better-sqlite3';
import {
  applyTrajectorySchemaBase,


  recordEnvironmentSnapshot,
  TRAJECTORY_REQUIRED_COLUMNS,
  TRAJECTORY_SCHEMA_VERSION,
  TRAJECTORY_TABLES,
  convergeTrajectorySchemaVersion,
} from '../trajectory-schema.js';

/**
 * PRI-774 guard: the canonical schema module (Profile A/B/C) is the single
 * DDL authority for trajectory.db. SPEC:
 * docs/archive/specs/trajectory-data-plane-single-truth.md
 */

describe('PRI-774: canonical trajectory schema module', () => {
  it('exports TRAJECTORY_TABLES matching a freshly applied Profile A database', () => {
    const db = new Database(':memory:');
    applyTrajectorySchemaBase(db);
    const actual = (
      db.prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
      ).all() as { name: string }[]
    ).map((r) => r.name);
    expect(actual).toEqual([...TRAJECTORY_TABLES].sort());
    db.close();
  });

  it('Profile A (views: false) creates no views; Profile B (views: true) creates exactly the three runtime-init views', () => {
    const a = new Database(':memory:');
    applyTrajectorySchemaBase(a);
    const aViews = (
      a.prepare("SELECT name FROM sqlite_master WHERE type = 'view' ORDER BY name").all() as { name: string }[]
    ).map((r) => r.name);
    a.close();

    const b = new Database(':memory:');
    applyTrajectorySchemaBase(b, { views: true });
    const bViews = (
      b.prepare("SELECT name FROM sqlite_master WHERE type = 'view' ORDER BY name").all() as { name: string }[]
    ).map((r) => r.name);
    b.close();

    expect(aViews).toEqual([]);
    expect(bViews).toEqual([
      'v_error_clusters',
      'v_principle_effectiveness',
      'v_sample_queue',
    ]);
  });

  it('views: true completes missing analytics views on explicit initialization and validates them', () => {
    const db = new Database(':memory:');
    applyTrajectorySchemaBase(db);
    expect((db.prepare("SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'view'").get() as { c: number }).c).toBe(0);

    applyTrajectorySchemaBase(db, { views: true });

    const views = (
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'view' ORDER BY name").all() as { name: string }[]
    ).map((row) => row.name);
    expect(views).toEqual(['v_error_clusters', 'v_principle_effectiveness', 'v_sample_queue']);
    expect(() => db.prepare('SELECT * FROM v_error_clusters LIMIT 1').all()).not.toThrow();
    db.close();
  });

  it('views: true rejects a mismatched analytics view instead of overwriting it', () => {
    const db = new Database(':memory:');
    applyTrajectorySchemaBase(db);
    db.exec("CREATE VIEW v_error_clusters AS SELECT 'wrong' AS tool_name");

    expect(() => applyTrajectorySchemaBase(db, { views: true })).toThrow(/schema_version_incompatible/);

    const definition = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'view' AND name = 'v_error_clusters'").get() as { sql: string };
    expect(definition.sql).toContain("'wrong'");
    db.close();
  });

  it('views: true also creates every index the base profile creates (no index drift)', () => {
    const noViews = new Database(':memory:');
    const withViews = new Database(':memory:');
    applyTrajectorySchemaBase(noViews);
    applyTrajectorySchemaBase(withViews, { views: true });
    const idxNames = (handle: typeof noViews) =>
      (
        handle
          .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name NOT LIKE 'sqlite_%' ORDER BY name")
          .all() as { name: string }[]
      ).map((r) => r.name);
    expect(idxNames(withViews)).toEqual(idxNames(noViews));
    noViews.close();
    withViews.close();
  });

  it('populated DB: applying the canonical schema never changes existing rows', () => {
    const db = new Database(':memory:');
    applyTrajectorySchemaBase(db);
    db.prepare('INSERT INTO pain_events (session_id, source, score, reason, created_at) VALUES (?, ?, ?, ?, ?)').run(
      'session-x',
      'manual',
      88,
      'kept',
      '2026-06-02T00:00:00.000Z',
    );
    const before = db.prepare('SELECT COUNT(*) AS c FROM pain_events').get() as { c: number };

    applyTrajectorySchemaBase(db);

    const after = db.prepare('SELECT COUNT(*) AS c FROM pain_events').get() as { c: number };
    expect(after.c).toBe(before.c);
    expect(after.c).toBe(1);
    db.close();
  });

  it('rejects an unversioned pre-baseline tool_calls database before any DDL', () => {
    const db = new Database(':memory:');
    db.exec('CREATE TABLE tool_calls (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, tool_name TEXT NOT NULL, outcome TEXT NOT NULL, params_json TEXT NOT NULL, created_at TEXT NOT NULL)');
    db.prepare("INSERT INTO tool_calls (session_id, tool_name, outcome, params_json, created_at) VALUES ('legacy-session', 'apply_patch', 'success', '{}', '2026-10-18T10:00:00.000Z')").run();
    const before = db.prepare('SELECT * FROM tool_calls').all();

    expect(() => applyTrajectorySchemaBase(db)).toThrow(/schema_version_incompatible/);

    const columns = db.prepare('PRAGMA table_info(tool_calls)').all() as { name: string }[];
    expect(columns.some((column) => column.name === 'project_dir')).toBe(false);
    expect(db.prepare('SELECT * FROM tool_calls').all()).toEqual(before);
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='schema_version'").get()).toBeUndefined();
    db.close();
  });
});

describe('PRI-1135: single schema truth + single version-row writer', () => {
  it('TRAJECTORY_REQUIRED_COLUMNS only lists columns the real DDL produces, with the listed type', () => {
    const db = new Database(':memory:');
    applyTrajectorySchemaBase(db);
    for (const [table, required] of Object.entries(TRAJECTORY_REQUIRED_COLUMNS)) {
      const rows = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string; type: string }[];
      const actual = new Map(rows.map((r) => [r.name, r.type.toUpperCase()]));
      for (const [name, type] of Object.entries(required)) {
        expect(actual.get(name), `${table}.${name}`).toBe(type);
      }
    }
    db.close();
  });

  it('TRAJECTORY_REQUIRED_COLUMNS is frozen so a consumer cannot rewrite the gate in place', () => {
    expect(Object.isFrozen(TRAJECTORY_REQUIRED_COLUMNS)).toBe(true);
    for (const table of Object.values(TRAJECTORY_REQUIRED_COLUMNS)) {
      expect(Object.isFrozen(table)).toBe(true);
    }
  });

  it('convergeTrajectorySchemaVersion rejects a missing row without repairing it, rejects a stale row, and is idempotent', () => {
    const readVersion = (handle: Database.Database): unknown =>
      (handle.prepare('SELECT version FROM schema_version LIMIT 1').get() as { version?: unknown } | undefined)?.version;

    const db = new Database(':memory:');
    applyTrajectorySchemaBase(db);
    db.prepare('DELETE FROM schema_version').run();
    expect(() => convergeTrajectorySchemaVersion(db)).toThrow(/schema_version_incompatible/);
    expect(readVersion(db)).toBeUndefined();

    db.prepare('INSERT INTO schema_version (version) VALUES (?)').run(1);
    expect(() => convergeTrajectorySchemaVersion(db)).toThrow(/schema_version_incompatible/);
    db.prepare('UPDATE schema_version SET version = ?').run(TRAJECTORY_SCHEMA_VERSION);

    convergeTrajectorySchemaVersion(db);
    expect(readVersion(db)).toBe(TRAJECTORY_SCHEMA_VERSION);
    expect((db.prepare('SELECT COUNT(*) AS c FROM schema_version').get() as { c: number }).c).toBe(1);
    db.close();
  });

  it('convergeTrajectorySchemaVersion rejects when the version table is absent', () => {
    const db = new Database(':memory:');
    expect(() => convergeTrajectorySchemaVersion(db)).toThrow(/schema_version_incompatible/);
    db.close();
  });
});

// ── PD Phase 1.5: forward evidence schema + environment snapshot writer ────

describe('Phase 1.5: forward evidence schema (SPEC R9/R10)', () => {
  it('a fresh schema carries tool_calls.turn_id + the environment_snapshots table', () => {
    const db = new Database(':memory:');
    applyTrajectorySchemaBase(db);
    const toolColumns = (db.prepare('PRAGMA table_info(tool_calls)').all() as Record<string, unknown>[]).map((row) => row.name);
    expect(toolColumns).toContain('turn_id');
    expect(TRAJECTORY_TABLES).toContain('environment_snapshots');
    const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Record<string, unknown>[]).map((row) => row.name);
    expect(tables).toContain('environment_snapshots');
    db.close();
  });

  it('rejects a pre-Phase-1.5 database instead of converging it additively', () => {
    const db = new Database(':memory:');
    db.exec('CREATE TABLE tool_calls (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, tool_name TEXT NOT NULL, outcome TEXT NOT NULL, params_json TEXT NOT NULL, result_preview TEXT, created_at TEXT NOT NULL)');
    db.prepare("INSERT INTO tool_calls (session_id, tool_name, outcome, params_json, created_at) VALUES ('s1', 'legacy', 'success', '{}', '2026-01-01T00:00:00.000Z')").run();
    const before = db.prepare('SELECT * FROM tool_calls').all();

    expect(() => applyTrajectorySchemaBase(db)).toThrow(/schema_version_incompatible/);

    const columns = db.prepare('PRAGMA table_info(tool_calls)').all() as { name: string }[];
    expect(columns.some((column) => column.name === 'turn_id')).toBe(false);
    expect(db.prepare('SELECT * FROM tool_calls').all()).toEqual(before);
    db.close();
  });

  it('recordEnvironmentSnapshot persists an allow-listed payload with a binding sha256', () => {
    const db = new Database(':memory:');
    applyTrajectorySchemaBase(db);
    const changes = recordEnvironmentSnapshot(db, {
      sessionId: 'sess-env',
      captureKind: 'after_tool_call',
      hostKind: 'codex',
      hostVersion: 'codex-cli-1.0',
      captureSchemaVersion: 'pd-environment-snapshot.v1',
      capturedAt: '2026-11-29T00:00:00.000Z',
      payload: {},
    });
    expect(changes).toBe(1);
    const row = db.prepare('SELECT * FROM environment_snapshots WHERE session_id = ?').get('sess-env') as Record<string, unknown>;
    expect(row.host_kind).toBe('codex');
    expect(row.host_version).toBe('codex-cli-1.0');
    expect(row.runtime_version).toBeNull(); // unknown stays NULL
    expect(row.payload_sha256).toBe(createHash('sha256').update(String(row.payload_json), 'utf8').digest('hex'));
    db.close();
  });

  it('recordEnvironmentSnapshot refuses a non-allow-listed payload value type (secrets excluded by construction)', () => {
    const db = new Database(':memory:');
    applyTrajectorySchemaBase(db);
    expect(() => recordEnvironmentSnapshot(db, {
      sessionId: 's',
      captureKind: 'after_tool_call',
      captureSchemaVersion: 'pd-environment-snapshot.v1',
      capturedAt: '2026-11-29T00:00:00.000Z',
      payload: { repoCommit: 12345 as unknown as string }, // non-string is a contract violation, never coerced
    })).toThrow(/repoCommit/);
    db.close();
  });

  it('recordEnvironmentSnapshot rejects a NON-STRING top-level value instead of silently recording NULL (review round 2, rc-9)', () => {
    const db = new Database(':memory:');
    applyTrajectorySchemaBase(db);
    expect(() => recordEnvironmentSnapshot(db, {
      sessionId: 's',
      captureKind: 'after_tool_call',
      repoCommit: 12345 as unknown as string, // malformed adapter value
      captureSchemaVersion: 'pd-environment-snapshot.v1',
      capturedAt: '2026-11-29T00:00:00.000Z',
      payload: {},
    })).toThrow(/repoCommit/);
    const rows = db.prepare('SELECT COUNT(*) AS n FROM environment_snapshots').get() as { n: number };
    expect(rows.n).toBe(0); // nothing recorded as unknown behind the caller's back
    db.close();
  });

  it('recordEnvironmentSnapshot is IDEMPOTENT per (session, host, capture kind) — DB-enforced across handlers (review round 2)', () => {
    const db = new Database(':memory:');
    applyTrajectorySchemaBase(db);
    const input = {
      sessionId: 'sess-idem',
      captureKind: 'after_tool_call',
      hostKind: 'codex',
      hostVersion: 'v1',
      captureSchemaVersion: 'pd-environment-snapshot.v1',
      capturedAt: '2026-11-29T00:00:00.000Z',
      payload: {},
    };
    expect(recordEnvironmentSnapshot(db, input)).toBe(1);
    expect(recordEnvironmentSnapshot(db, input)).toBe(0); // second handler process sees the first capture
    const rows = db.prepare('SELECT COUNT(*) AS n FROM environment_snapshots').get() as { n: number };
    expect(rows.n).toBe(1);
    db.close();
  });

  it('recordEnvironmentSnapshot validates captureKind, captureSchemaVersion and capturedAt (rc-3 fail loud)', () => {
    const db = new Database(':memory:');
    applyTrajectorySchemaBase(db);
    const base = { sessionId: 's', captureKind: 'after_tool_call', captureSchemaVersion: 'pd-environment-snapshot.v1', capturedAt: '2026-11-29T00:00:00.000Z', payload: {} };
    expect(() => recordEnvironmentSnapshot(db, { ...base, captureKind: '' })).toThrow(/captureKind/);
    expect(() => recordEnvironmentSnapshot(db, { ...base, captureSchemaVersion: '' })).toThrow(/captureSchemaVersion/);
    expect(() => recordEnvironmentSnapshot(db, { ...base, capturedAt: 'not-a-timestamp' })).toThrow(/capturedAt/);
    db.close();
  });
});
