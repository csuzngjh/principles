import { describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { SqliteConnection } from '@principles/core/runtime';
import { resolveStateDbPath } from '@principles/core/runtime/storage-paths';
import { buildRuntimeInitOutput, handleRuntimeInit, type RuntimeInitOutput } from '../../src/commands/runtime-init.js';

async function runRuntimeInitProductionEntry(workspace: string): Promise<RuntimeInitOutput> {
  const stdout: string[] = [];
  const previousExitCode = process.exitCode;
  const logSpy = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    stdout.push(args.map(String).join(' '));
  });
  try {
    await handleRuntimeInit({ workspace, confirm: true, rebuildPreserveData: true, json: true });
    return JSON.parse(stdout.join('\n'));
  } finally {
    logSpy.mockRestore();
    process.exitCode = previousExitCode;
  }
}

describe('pd runtime init schema-004 data-preserving rebuild', () => {
  it('archives a legacy 004 state.db without mode_declarations, rebuilds the baseline, and imports rows', () => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-runtime-rebuild-'));
    try {
      const connection = new SqliteConnection({ workspaceDir: workspace, bootstrapIfMissing: true });
      connection.getDb().prepare('INSERT INTO intervention_evidence_scope (scope_id, established_at) VALUES (?, ?)').run('scope-1', '2026-12-06T00:00:00.000Z');
      connection.close();

      const statePath = resolveStateDbPath(workspace);
      const legacy = new Database(statePath);
      legacy.exec('DROP TABLE mode_declarations');
      legacy.close();

      const output = buildRuntimeInitOutput(workspace, true, true);
      expect(output.ok).toBe(true);
      expect(output.rebuild).toBeDefined();
      expect(fs.existsSync(output.rebuild?.backupPath ?? '')).toBe(true);
      expect(fs.existsSync(output.rebuild?.archivedPath ?? '')).toBe(true);
      expect(output.rebuild?.copiedRows).toBeGreaterThan(0);

      const rebuilt = new Database(statePath, { readonly: true });
      try {
        expect(rebuilt.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='mode_declarations'").get()).toBeDefined();
        expect(rebuilt.prepare('SELECT scope_id FROM intervention_evidence_scope').get()).toEqual({ scope_id: 'scope-1' });
      } finally {
        rebuilt.close();
      }
    } finally {
      fs.rmSync(workspace, { recursive: true, force: true });
    }
  });

  it('archives a same-version baseline drift with mode_declarations present, rebuilds the baseline, and imports rows', async () => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-runtime-rebuild-drift-'));
    try {
      const connection = new SqliteConnection({ workspaceDir: workspace, bootstrapIfMissing: true });
      connection.getDb().prepare('INSERT INTO intervention_evidence_scope (scope_id, established_at) VALUES (?, ?)').run('scope-drift', '2026-12-06T00:00:00.000Z');
      connection.close();

      const statePath = resolveStateDbPath(workspace);
      const drifted = new Database(statePath);
      drifted.exec('ALTER TABLE activation_decisions DROP COLUMN enforcement_json');
      drifted.close();

      expect(() => new SqliteConnection({ workspaceDir: workspace, readonly: true, bootstrapIfMissing: false }).getDb()).toThrow(/drifted object: table:activation_decisions/);

      const output = await runRuntimeInitProductionEntry(workspace);
      expect(output.ok).toBe(true);
      expect(output.rebuild).toBeDefined();
      expect(fs.existsSync(output.rebuild?.backupPath ?? '')).toBe(true);
      expect(fs.existsSync(output.rebuild?.archivedPath ?? '')).toBe(true);
      expect(output.rebuild?.copiedRows).toBeGreaterThan(0);

      const rebuilt = new Database(statePath, { readonly: true });
      try {
        expect(rebuilt.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='mode_declarations'").get()).toBeDefined();
        expect(rebuilt.prepare('PRAGMA table_info(activation_decisions)').all().map((row) => (row as { name: string }).name)).toContain('enforcement_json');
        expect(rebuilt.prepare('SELECT scope_id FROM intervention_evidence_scope').get()).toEqual({ scope_id: 'scope-drift' });
      } finally {
        rebuilt.close();
      }
    } finally {
      fs.rmSync(workspace, { recursive: true, force: true });
    }
  });

  it('does not rebuild a healthy current schema-004 database merely because the flag is present', () => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-runtime-rebuild-healthy-'));
    try {
      const connection = new SqliteConnection({ workspaceDir: workspace, bootstrapIfMissing: true });
      connection.getDb().prepare('INSERT INTO intervention_evidence_scope (scope_id, established_at) VALUES (?, ?)').run('scope-healthy', '2026-12-06T00:00:00.000Z');
      connection.close();

      const output = buildRuntimeInitOutput(workspace, true, true);
      expect(output.ok).toBe(true);
      expect(output.rebuild).toBeUndefined();

      const db = new Database(resolveStateDbPath(workspace), { readonly: true });
      try {
        expect(db.prepare('SELECT scope_id FROM intervention_evidence_scope').get()).toEqual({ scope_id: 'scope-healthy' });
      } finally {
        db.close();
      }
    } finally {
      fs.rmSync(workspace, { recursive: true, force: true });
    }
  });

  it('refuses a non-004 database even with the explicit rebuild flag', () => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-runtime-rebuild-old-version-'));
    try {
      const statePath = resolveStateDbPath(workspace);
      fs.mkdirSync(path.dirname(statePath), { recursive: true });
      const seed = new Database(statePath);
      seed.exec("CREATE TABLE schema_version(version TEXT NOT NULL); INSERT INTO schema_version VALUES ('003')");
      seed.close();
      const before = fs.readFileSync(statePath);

      const output = buildRuntimeInitOutput(workspace, true, true);
      expect(output.ok).toBe(false);
      expect(output.rebuild).toBeUndefined();
      expect(fs.readFileSync(statePath)).toEqual(before);
    } finally {
      fs.rmSync(workspace, { recursive: true, force: true });
    }
  });

  it('leaves a legacy 004 database untouched without the explicit rebuild flag', () => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-runtime-rebuild-refuse-'));
    try {
      const connection = new SqliteConnection({ workspaceDir: workspace, bootstrapIfMissing: true });
      connection.getDb();
      connection.close();
      const statePath = resolveStateDbPath(workspace);
      const legacy = new Database(statePath);
      legacy.exec('DROP TABLE mode_declarations');
      legacy.close();

      const output = buildRuntimeInitOutput(workspace, true, false);
      expect(output.ok).toBe(false);
      expect(fs.existsSync(statePath)).toBe(true);
      expect(output.rebuild).toBeUndefined();
    } finally {
      fs.rmSync(workspace, { recursive: true, force: true });
    }
  });
});
