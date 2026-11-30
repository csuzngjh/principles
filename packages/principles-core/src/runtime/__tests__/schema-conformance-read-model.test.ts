import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import Database from 'better-sqlite3';
import { SchemaConformanceReadModel } from '../schema-conformance-read-model.js';
import { SqliteConnection } from '../store/sqlite-connection.js';

function workspace(): string { return fs.mkdtempSync(path.join(os.tmpdir(), 'pd-schema-conformance-')); }
function cleanup(dir: string): void { fs.rmSync(dir, { recursive: true, force: true }); }

describe('SchemaConformanceReadModel clean-slate baseline', () => {
  it('returns error when DB does not exist', () => {
    const dir = workspace();
    const result = new SchemaConformanceReadModel({ workspaceDir: dir }).check();
    expect(result.overallStatus).toBe('error');
    expect(result.migrationsNeeded).toEqual(['initialize_database']);
    cleanup(dir);
  });

  it('returns ok for a fresh baseline database', () => {
    const dir = workspace();
    const conn = new SqliteConnection({ workspaceDir: dir });
    conn.getDb();
    conn.close();
    const result = new SchemaConformanceReadModel({ workspaceDir: dir }).check();
    expect(result.overallStatus).toBe('ok');
    expect(result.migrationsNeeded).toEqual([]);
    expect(result.indexes.missingIndexes).toEqual([]);
    cleanup(dir);
  });

  it('reports a missing baseline table without proposing column backfills', () => {
    const dir = workspace();
    const conn = new SqliteConnection({ workspaceDir: dir });
    conn.getDb().prepare('DROP TABLE tasks').run();
    conn.close();
    const result = new SchemaConformanceReadModel({ workspaceDir: dir }).check();
    expect(result.overallStatus).toBe('error');
    expect(result.tables.tasks?.exists).toBe(false);
    expect(result.migrationsNeeded).toContain('initialize_database');
    expect(result.migrationsNeeded.some((item) => item.startsWith('add_'))).toBe(false);
    cleanup(dir);
  });

  it('returns error for a pre-baseline versioned database', () => {
    const dir = workspace();
    fs.mkdirSync(path.join(dir, '.pd'), { recursive: true });
    const dbPath = path.join(dir, '.pd', 'state.db');
    const db = new Database(dbPath);
    db.exec("CREATE TABLE schema_version(version TEXT NOT NULL); INSERT INTO schema_version VALUES ('003')");
    db.close();
    const result = new SchemaConformanceReadModel({ workspaceDir: dir }).check();
    expect(result.overallStatus).toBe('error');
    expect(result.migrationsNeeded).toEqual(['initialize_database']);
    cleanup(dir);
  });
});
