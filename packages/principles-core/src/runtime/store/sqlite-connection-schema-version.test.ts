import { describe, it, expect, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import {
  SqliteConnection,
  STATE_DB_SCHEMA_VERSION,
  STATE_SCHEMA_BASELINE_INCOMPATIBLE_REASON_CODE,
} from './sqlite-connection.js';
import { PDRuntimeError } from '../error-categories.js';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length) {
    const dir = tempDirs.pop();
    if (dir) {
      try { fs.rmSync(dir, { force: true, recursive: true }); } catch { /* ignore cleanup errors */ }
    }
  }
});

function makeWorkspace(label: string): string {
  const dir = path.join(os.tmpdir(), `pd-schema-${label}-${process.pid}-${Date.now()}-${tempDirs.length}`);
  fs.mkdirSync(dir, { recursive: true });
  tempDirs.push(dir);
  return dir;
}

function makeConnection(): SqliteConnection {
  return new SqliteConnection(makeWorkspace('version'));
}

function hashFile(filePath: string): string {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function stateDbPath(workspaceDir: string): string {
  return path.join(workspaceDir, '.pd', 'state.db');
}

describe('schema_version clean-slate baseline', () => {
  it('creates schema_version table on init', () => {
    const conn = makeConnection();
    conn.getDb();
    const tables = conn.getDb().prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name='schema_version'"
    ).all();
    expect(tables).toHaveLength(1);
    conn.close();
  });

  it('returns the single clean-slate baseline version for a fresh database', () => {
    const conn = makeConnection();
    conn.getDb();
    expect(conn.getSchemaVersion()).toBe(STATE_DB_SCHEMA_VERSION);
    expect(STATE_DB_SCHEMA_VERSION).toBe('004');
    conn.close();
  });

  it('creates exactly one baseline version row and remains idempotent across reopen', () => {
    const dir = makeWorkspace('persist');
    const conn1 = new SqliteConnection(dir);
    conn1.getDb();
    conn1.close();

    const conn2 = new SqliteConnection(dir);
    conn2.getDb();
    const rows = conn2.getDb().prepare('SELECT version FROM schema_version ORDER BY version').all() as { version: string }[];
    expect(rows).toEqual([{ version: STATE_DB_SCHEMA_VERSION }]);
    expect(conn2.getSchemaVersion()).toBe(STATE_DB_SCHEMA_VERSION);
    conn2.close();
  });

  it('includes Owner artifact binding in the baseline approvals DDL', () => {
    const conn = makeConnection();
    const db = conn.getDb();
    const columns = db.prepare('PRAGMA table_info(approvals)').all() as { name: string; notnull: number }[];
    expect(columns.find((column) => column.name === 'artifact_digest')?.notnull).toBe(0);
    conn.close();
  });

  it('rejects an old versioned database before writes and leaves its bytes unchanged', () => {
    const dir = makeWorkspace('old-version');
    fs.mkdirSync(path.join(dir, '.pd'), { recursive: true });
    const dbPath = stateDbPath(dir);
    const seed = new Database(dbPath);
    seed.exec("CREATE TABLE schema_version(version TEXT NOT NULL); INSERT INTO schema_version VALUES ('003')");
    seed.close();
    const before = hashFile(dbPath);

    expect(() => new SqliteConnection(dir).getDb()).toThrow(/schema baseline is incompatible/);
    expect(hashFile(dbPath)).toBe(before);
  });

  it('rejects an unversioned database before writes and leaves its bytes unchanged', () => {
    const dir = makeWorkspace('unversioned');
    fs.mkdirSync(path.join(dir, '.pd'), { recursive: true });
    const dbPath = stateDbPath(dir);
    const seed = new Database(dbPath);
    seed.exec('CREATE TABLE orphaned_legacy_data(id TEXT)');
    seed.close();
    const before = hashFile(dbPath);

    expect(() => new SqliteConnection(dir).getDb()).toThrow(/schema baseline is incompatible/);
    expect(hashFile(dbPath)).toBe(before);
  });

  it('rejects a same-version database whose baseline DDL drifted', () => {
    const dir = makeWorkspace('drifted');
    const first = new SqliteConnection(dir);
    const firstDb = first.getDb();
    firstDb.exec('ALTER TABLE approvals DROP COLUMN artifact_digest');
    first.close();
    const dbPath = stateDbPath(dir);
    const before = hashFile(dbPath);

    let reasonCode: unknown;
    expect(() => {
      try {
        new SqliteConnection(dir).getDb();
      } catch (err) {
        if (err instanceof PDRuntimeError) reasonCode = err.details?.reasonCode;
        throw err;
      }
    }).toThrow(/drifted object|schema baseline is incompatible/);
    expect(reasonCode).toBe(STATE_SCHEMA_BASELINE_INCOMPATIBLE_REASON_CODE);
    expect(hashFile(dbPath)).toBe(before);
  });

  it('does not implicitly create a missing database when bootstrapIfMissing is false', () => {
    const dir = makeWorkspace('missing-no-bootstrap');
    const conn = new SqliteConnection({ workspaceDir: dir, bootstrapIfMissing: false });
    expect(() => conn.getDb()).toThrow(/will not create it implicitly/);
    expect(fs.existsSync(stateDbPath(dir))).toBe(false);
  });
});
