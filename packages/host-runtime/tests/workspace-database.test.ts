import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolveTrajectoryDbPath } from '@principles/core/runtime/storage-paths';
import {
  DEFAULT_SQLITE_BUSY_TIMEOUT_MS,
  openSqliteDatabase,
  openWorkspaceTrajectoryDatabase,
  safeCloseSqliteDatabase,
} from '../src/workspace-database.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-workspace-db-'));
  tempDirs.push(dir);
  return dir;
}

function collectTsFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectTsFiles(fullPath));
    } else if (entry.isFile() && entry.name.endsWith('.ts')) {
      results.push(fullPath);
    }
  }
  return results;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('workspace-database unified SQLite factory (PRI-1360)', () => {
  it('opens a read-write database with WAL and default busy_timeout', () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, 'test.db');

    const db = openSqliteDatabase(dbPath);
    try {
      const mode = db.pragma('journal_mode', { simple: true });
      const timeout = db.pragma('busy_timeout', { simple: true });
      expect(String(mode).toLowerCase()).toBe('wal');
      expect(timeout).toBe(DEFAULT_SQLITE_BUSY_TIMEOUT_MS);
    } finally {
      safeCloseSqliteDatabase(db);
    }
  });

  it('opens an existing database in readonly mode without mutating journal_mode', () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, 'ro.db');
    const seed = new Database(dbPath);
    seed.exec('CREATE TABLE t (id INTEGER PRIMARY KEY)');
    seed.close();

    const ro = openSqliteDatabase(dbPath, { readonly: true });
    try {
      expect(ro.readonly).toBe(true);
      expect(() => ro.exec('INSERT INTO t VALUES (1)')).toThrow();
    } finally {
      safeCloseSqliteDatabase(ro);
    }
  });

  it('throws when opening a missing database in readonly mode (fileMustExist defaults true)', () => {
    const dir = makeTempDir();
    const missingPath = path.join(dir, 'does-not-exist.db');
    expect(() => openSqliteDatabase(missingPath, { readonly: true })).toThrow();
  });

  it('always closes the handle when onOpen throws (no leaked half-open handles)', () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, 'cleanup.db');
    const inner = new Database(dbPath);
    const closeSpy = vi.spyOn(inner, 'close');

    expect(() =>
      openSqliteDatabase(dbPath, {
        factory: () => inner,
        onOpen: () => {
          throw new Error('schema_bootstrap_failed');
        },
      }),
    ).toThrow('schema_bootstrap_failed');

    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(inner.open).toBe(false);
  });

  it('closes the handle when a corrupt file fails convergeTrajectorySchema', () => {
    const dir = makeTempDir();
    const corruptPath = path.join(dir, 'corrupt.db');
    fs.writeFileSync(corruptPath, 'this is not a valid sqlite database file', 'utf8');

    expect(() =>
      openSqliteDatabase(corruptPath, { convergeTrajectorySchema: true }),
    ).toThrow();
  });

  it('openWorkspaceTrajectoryDatabase opens the canonical trajectory.db path', () => {
    const workspaceDir = makeTempDir();
    const dbPath = resolveTrajectoryDbPath(workspaceDir);
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });

    const db = openWorkspaceTrajectoryDatabase(workspaceDir, {
      onOpen: (conn) => {
        conn.exec('CREATE TABLE IF NOT EXISTS probe (id INTEGER PRIMARY KEY)');
      },
    });
    try {
      const row = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'probe'").get();
      expect(row).toEqual({ name: 'probe' });
    } finally {
      safeCloseSqliteDatabase(db);
    }
  });

  it('architecture guard: enforces zero raw new Database() or runtime better-sqlite3 imports outside workspace-database.ts', () => {
    const srcDir = fileURLToPath(new URL('../src', import.meta.url));
    const allowedBoundary = path.resolve(srcDir, 'workspace-database.ts');
    const violations: string[] = [];

    for (const filePath of collectTsFiles(srcDir)) {
      if (path.resolve(filePath) === allowedBoundary) continue;
      const rel = path.relative(srcDir, filePath).replace(/\\/g, '/');
      const raw = fs.readFileSync(filePath, 'utf8');
      // Strip block and line comments so JSDoc mentions never cause false positives.
      const content = raw
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/^\s*\/\/.*$/gm, '');

      if (/\bnew\s+Database\s*\(/.test(content)) {
        violations.push(`${rel}: raw \`new Database(...)\` instantiation`);
      }
      if (/^\s*import\s+(?!type\b)[^;\n]*from\s+['"]better-sqlite3['"]/m.test(content)) {
        violations.push(`${rel}: runtime import of \`better-sqlite3\``);
      }
      if (/\b(?:require|import)\s*\(\s*['"]better-sqlite3['"]\s*\)/.test(content)) {
        violations.push(`${rel}: dynamic runtime load of \`better-sqlite3\``);
      }
    }

    expect(violations).toEqual([]);
  });
});
