import { describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { SqliteConnection, recoverTaskIdentityFromReceipt, validatePainSubmitReceipt } from '@principles/core/runtime';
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
      legacy.exec("UPDATE schema_version SET version='004'; DROP TABLE mode_declarations");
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

  it('does not rebuild a healthy current schema-005 database merely because the flag is present', () => {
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

  it('refuses a unknown-version database even with the explicit rebuild flag', () => {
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
      legacy.exec("UPDATE schema_version SET version='004'; DROP TABLE mode_declarations");
      legacy.close();

      const output = buildRuntimeInitOutput(workspace, true, false);
      expect(output.ok).toBe(false);
      expect(fs.existsSync(statePath)).toBe(true);
      expect(output.rebuild).toBeUndefined();
    } finally {
      fs.rmSync(workspace, { recursive: true, force: true });
    }
  });
  it('preserves a late receipt observation and the original root when the explicit rebuild copies state', async () => {
    const workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-t22-rebuild-'));
    try {
      const painId = 'mcp_1700000000094_ab000094';
      const taskId = 'diagnosis_' + painId;
      const diagnostic = JSON.stringify({
        source: 'mcp_agent_assisted', sourcePainId: painId, workspaceDir, hostKind: 'codex',
        sessionIdHint: null, evidence: [],
        painIngress: {
          version: 'v1', origin: { kind: 'owner_manual', channel: 'mcp_agent_assisted' },
          correlation: { status: 'unbound', reason: 'missing_host_session' },
          evidenceClass: { status: 'unavailable', reason: 'not_applicable_unbound' },
        },
      });
      const connection = new SqliteConnection(workspaceDir);
      try {
        connection.getDb().prepare(`
          INSERT INTO tasks (task_id, task_kind, status, input_ref, diagnostic_json, created_at, updated_at)
          VALUES (?, 'diagnostician', 'succeeded', ?, ?, ?, ?)
        `).run(taskId, painId, diagnostic, new Date().toISOString(), new Date().toISOString());
      } finally {
        connection.close();
      }
      const receipt = validatePainSubmitReceipt({
        schemaVersion: 'pd.pain-submit-receipt.v1', capability: 'pd_submit_pain', status: 'submitted',
        painId, taskId, workspaceDir,
        sessionAssociation: { status: 'unverified', detail: 'codex_host_metadata_missing' },
      }, { workspaceDir });
      if (!receipt.ok) throw new Error(receipt.reasonCode);
      const replay = () => recoverTaskIdentityFromReceipt({
        workspaceDir, hostKind: 'codex', receipt: receipt.receipt,
        identity: { sessionId: 'synthetic-session', submissionTurnId: 'synthetic-report-turn', toolCallId: 'synthetic-call', targetTurnId: 'synthetic-target' },
        authorization: { minimalMetadataGranted: true },
        sourceMaterialAuthorization: { isHostSourceMaterialAuthorized: () => ({ authorized: true }) },
      });
      expect(await replay()).toMatchObject({ status: 'fact_recorded', inserted: true });
      const sqlitePath = resolveStateDbPath(workspaceDir);
      const syntheticLegacy = new Database(sqlitePath);
      let previousObservation: unknown;
      try {
        previousObservation = syntheticLegacy.prepare('SELECT * FROM pain_late_receipts WHERE task_id = ?').get(taskId);
        syntheticLegacy.prepare('DROP TABLE mode_declarations').run();
      } finally {
        syntheticLegacy.close();
      }

      const outcome = await runRuntimeInitProductionEntry(workspaceDir);
      expect(outcome.ok).toBe(true);
      expect(outcome.rebuild?.copiedRows).toBeGreaterThanOrEqual(2);
      const rebuilt = new Database(sqlitePath, { readonly: true, fileMustExist: true });
      try {
        expect(rebuilt.prepare('SELECT status, diagnostic_json FROM tasks WHERE task_id = ?').get(taskId))
          .toEqual({ status: 'succeeded', diagnostic_json: diagnostic });
        expect(rebuilt.prepare('SELECT * FROM pain_late_receipts WHERE task_id = ?').get(taskId)).toEqual(previousObservation);
        expect(rebuilt.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
      } finally {
        rebuilt.close();
      }
      expect(await replay()).toMatchObject({ status: 'fact_recorded', inserted: false });
    } finally {
      fs.rmSync(workspaceDir, { recursive: true, force: true });
    }
  });

});
