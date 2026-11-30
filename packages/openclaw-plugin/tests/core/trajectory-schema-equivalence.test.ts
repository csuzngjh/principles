import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import Database from 'better-sqlite3';
import { TRAJECTORY_TABLES } from '@principles/core/runtime';
import { TrajectoryRegistry } from '../../src/core/trajectory.js';

const tempDirs: string[] = [];

function makeWorkspace(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-trajectory-equiv-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function tableNames(dbPath: string): string[] {
  const db = new Database(dbPath, { readonly: true });
  try {
    return (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as Array<{ name: string }>).map((r) => r.name);
  } finally {
    db.close();
  }
}

describe('plugin trajectory schema parity with the canonical clean-slate module', () => {
  it('runtime DB contains exactly the canonical base tables', () => {
    const workspaceDir = makeWorkspace();
    TrajectoryRegistry.use(workspaceDir, () => {});
    const tables = tableNames(path.join(workspaceDir, '.state', 'trajectory.db'));
    for (const table of TRAJECTORY_TABLES) expect(tables).toContain(table);
    expect(tables.filter((table) => !TRAJECTORY_TABLES.includes(table))).toEqual([]);
  });

  it('an unversioned legacy evolution_tasks database is rejected before any write', () => {
    const workspaceDir = makeWorkspace();
    const stateDir = path.join(workspaceDir, '.state');
    fs.mkdirSync(stateDir, { recursive: true });
    const dbPath = path.join(stateDir, 'trajectory.db');
    const raw = new Database(dbPath);
    raw.exec('CREATE TABLE evolution_tasks (id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT UNIQUE NOT NULL, trace_id TEXT NOT NULL, source TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)');
    raw.close();

    expect(() => TrajectoryRegistry.use(workspaceDir, () => {})).toThrow(/schema_version_incompatible/);

    const check = new Database(dbPath, { readonly: true });
    try {
      const cols = (check.prepare('PRAGMA table_info(evolution_tasks)').all() as Array<{ name: string }>).map((c) => c.name);
      expect(cols).not.toContain('task_kind');
      expect(check.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='schema_version'").get()).toBeUndefined();
    } finally {
      check.close();
    }
  });

  it('a populated unversioned DB is refused instead of rewritten', () => {
    const workspaceDir = makeWorkspace();
    const stateDir = path.join(workspaceDir, '.state');
    fs.mkdirSync(stateDir, { recursive: true });
    const dbPath = path.join(stateDir, 'trajectory.db');
    const raw = new Database(dbPath);
    raw.exec('CREATE TABLE pain_events (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, source TEXT NOT NULL, score REAL NOT NULL, reason TEXT, created_at TEXT NOT NULL)');
    raw.prepare('INSERT INTO pain_events (session_id, source, score, reason, created_at) VALUES (?, ?, ?, ?, ?)').run('session-keep', 'manual', 77, 'kept pain', '2026-06-02T00:00:00.000Z');
    const before = raw.prepare('SELECT * FROM pain_events').all();
    raw.close();

    expect(() => TrajectoryRegistry.use(workspaceDir, () => {})).toThrow(/schema_version_incompatible/);

    const check = new Database(dbPath, { readonly: true });
    try {
      expect(check.prepare('SELECT * FROM pain_events').all()).toEqual(before);
      expect(check.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='schema_version'").get()).toBeUndefined();
    } finally {
      check.close();
    }
  });
});
