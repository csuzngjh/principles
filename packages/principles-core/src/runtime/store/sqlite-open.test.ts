import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_CORE_SQLITE_BUSY_TIMEOUT_MS,
  openCoreSqliteDatabase,
  safeCloseCoreSqliteDatabase,
} from './sqlite-open.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-core-sqlite-open-'));
  tempDirs.push(dir);
  return dir;
}

function collectProductionTsFiles(dir: string): string[] {
  const results: string[] = [];
  if (!fs.existsSync(dir)) return results;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === '__tests__' || entry.name === 'tests') continue;
      results.push(...collectProductionTsFiles(fullPath));
    } else if (
      entry.isFile()
      && entry.name.endsWith('.ts')
      && !entry.name.endsWith('.test.ts')
      && !entry.name.endsWith('.spec.ts')
      && !entry.name.endsWith('.d.ts')
    ) {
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

describe('sqlite-open canonical SQLite factory & monorepo guard (PRI-1360 P3-1)', () => {
  it('opens read-write databases with WAL and default busy_timeout', () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, 'rw.db');
    const db = openCoreSqliteDatabase(dbPath);
    try {
      expect(String(db.pragma('journal_mode', { simple: true })).toLowerCase()).toBe('wal');
      expect(db.pragma('busy_timeout', { simple: true })).toBe(DEFAULT_CORE_SQLITE_BUSY_TIMEOUT_MS);
    } finally {
      safeCloseCoreSqliteDatabase(db);
    }
  });

  it('opens existing databases in readonly mode without mutating journal_mode', () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, 'ro.db');
    const seed = new Database(dbPath);
    seed.exec('CREATE TABLE t (id INTEGER PRIMARY KEY)');
    seed.close();

    const ro = openCoreSqliteDatabase(dbPath, { readonly: true });
    try {
      expect(ro.readonly).toBe(true);
      expect(() => ro.exec('INSERT INTO t VALUES (1)')).toThrow();
    } finally {
      safeCloseCoreSqliteDatabase(ro);
    }
  });

  it('closes the opened handle automatically when onOpen throws', () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, 'onopen-fail.db');
    let captured: Database.Database | undefined;
    expect(() =>
      openCoreSqliteDatabase(dbPath, {
        onOpen: (conn) => {
          captured = conn;
          throw new Error('boom');
        },
      }),
    ).toThrow('boom');
    expect(captured?.open).toBe(false);
  });

  it('supports injectable factory and sets busy_timeout even when factory + readonly', () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, 'factory.db');
    const inner = new Database(dbPath);
    const closeSpy = vi.spyOn(inner, 'close');
    const pragmaSpy = vi.spyOn(inner, 'pragma');

    const db = openCoreSqliteDatabase(dbPath, {
      readonly: true,
      factory: () => inner,
    });
    try {
      expect(db).toBe(inner);
      expect(pragmaSpy).toHaveBeenCalledWith(`busy_timeout = ${String(DEFAULT_CORE_SQLITE_BUSY_TIMEOUT_MS)}`);
      expect(pragmaSpy).not.toHaveBeenCalledWith('journal_mode = WAL');
    } finally {
      safeCloseCoreSqliteDatabase(db);
    }
    expect(closeSpy).toHaveBeenCalledTimes(1);
  });

  it('closes the handle before setting WAL when convergeTrajectorySchema fails on a corrupt file', () => {
    const dir = makeTempDir();
    const corruptPath = path.join(dir, 'corrupt.db');
    fs.writeFileSync(corruptPath, 'this is not a valid sqlite database file', 'utf8');

    expect(() =>
      openCoreSqliteDatabase(corruptPath, { convergeTrajectorySchema: true }),
    ).toThrow();
    expect(fs.existsSync(`${corruptPath}-wal`)).toBe(false);
  });

  it('supports :memory: and redirects fake test workspace paths via guardWorkspaceLeak', () => {
    const mem = openCoreSqliteDatabase(':memory:');
    try {
      mem.exec('CREATE TABLE t (id INTEGER PRIMARY KEY)');
      expect(mem.prepare('SELECT count(*) AS c FROM t').get()).toEqual({ c: 0 });
    } finally {
      safeCloseCoreSqliteDatabase(mem);
    }

    const fakeReadWrite = '/fake/workspace/.state/trajectory.db';
    const rw = openCoreSqliteDatabase(fakeReadWrite);
    try {
      expect(rw.open).toBe(true);
    } finally {
      safeCloseCoreSqliteDatabase(rw);
    }

    expect(() =>
      openCoreSqliteDatabase('/fake/workspace/missing-ro/test.db', { readonly: true }),
    ).toThrow();
  });

  it('architecture guard: enforces zero raw new Database() or runtime better-sqlite3 imports across principles-core, host-runtime, pd-cli, pd-console, and openclaw-plugin', () => {
    const packagesDir = fileURLToPath(new URL('../../../../', import.meta.url));
    const allowedBoundaries = new Set([
      path.resolve(packagesDir, 'principles-core/src/runtime/store/sqlite-connection.ts'),
      path.resolve(packagesDir, 'principles-core/src/runtime/store/sqlite-open.ts'),
    ]);
    const auditedPackages = [
      'principles-core',
      'host-runtime',
      'pd-cli',
      'pd-console',
      'openclaw-plugin',
    ];
    const violations: string[] = [];

    for (const pkg of auditedPackages) {
      const srcDir = path.join(packagesDir, pkg, 'src');
      for (const filePath of collectProductionTsFiles(srcDir)) {
        if (allowedBoundaries.has(path.resolve(filePath))) continue;
        const rel = path.relative(packagesDir, filePath).replace(/\\/g, '/');
        const raw = fs.readFileSync(filePath, 'utf8');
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
    }

    expect(violations).toEqual([]);
  });
});
