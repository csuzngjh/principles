import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { SqliteConnection } from '../store/sqlite-connection.js';

function workspace(): string { return fs.mkdtempSync(path.join(os.tmpdir(), 'pd-sqlite-readonly-')); }

describe('SqliteConnection readonly clean-slate behavior', () => {
  it('creates and reopens a baseline database readonly', () => {
    const dir = workspace();
    const writable = new SqliteConnection({ workspaceDir: dir });
    writable.getDb();
    writable.close();
    const readonly = new SqliteConnection({ workspaceDir: dir, readonly: true });
    expect(readonly.getSchemaVersion()).toBe('004');
    readonly.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('refuses to create a missing database in readonly mode', () => {
    const dir = workspace();
    const readonly = new SqliteConnection({ workspaceDir: dir, readonly: true });
    expect(() => readonly.getDb()).toThrow(/readonly access will not create it/);
    expect(fs.existsSync(path.join(dir, '.pd', 'state.db'))).toBe(false);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('initializes a missing database in writable mode', () => {
    const dir = workspace();
    const writable = new SqliteConnection({ workspaceDir: dir });
    writable.getDb();
    expect(writable.getSchemaVersion()).toBe('004');
    writable.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
