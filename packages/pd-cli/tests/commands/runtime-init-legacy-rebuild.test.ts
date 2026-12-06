import { describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { SqliteConnection } from '@principles/core/runtime';
import { resolveStateDbPath } from '@principles/core/runtime/storage-paths';
import { buildRuntimeInitOutput } from '../../src/commands/runtime-init.js';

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
