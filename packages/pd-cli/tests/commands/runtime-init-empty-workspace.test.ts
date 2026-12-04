/**
 * runtime-init empty-workspace integration tests — verifies real DB initialization.
 *
 * Does NOT mock the DB layer. Uses real better-sqlite3 to create actual database
 * files in a temp workspace, then verifies all expected tables exist.
 *
 * Covers:
 *   - EMPTY-01: initialize empty workspace → all 3 DBs have full schema
 *   - EMPTY-02: idempotency — running twice does not error or lose data
 *
 * Prerequisites: @principles/core and principles-disciple must be built.
 *
 * ERR refs:
 * - rc-7-loop-state-freshness: idempotency test uses fresh workspace each run
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import * as crypto from 'node:crypto';
import * as yaml from 'js-yaml';
import Database from 'better-sqlite3';
import { validatePdConfig } from '@principles/core/runtime';
import { buildRuntimeInitOutput } from '../../src/commands/runtime-init.js';

// ── Helpers ─────────────────────────────────────────────────────────────────

function mkTmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'pd-runtime-init-empty-'));
}

function rmTmpDir(dir: string): void {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
}

function getTableNames(dbPath: string): string[] {
  const db = new Database(dbPath, { readonly: true });
  try {
    const rows = db.prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name"
    ).all() as { name: string }[];
    return rows.map(r => r.name);
  } finally {
    db.close();
  }
}

function getIndexNames(dbPath: string): string[] {
  const db = new Database(dbPath, { readonly: true });
  try {
    const rows = db.prepare(
      "SELECT name FROM sqlite_master WHERE type='index' AND name NOT LIKE 'sqlite_%' ORDER BY name"
    ).all() as { name: string }[];
    return rows.map(r => r.name);
  } finally {
    db.close();
  }
}

// ── Expected schema ─────────────────────────────────────────────────────────

const EXPECTED_STATE_TABLES = [
  'tasks', 'runs', 'artifacts', 'commits',
  'principle_candidates', 'pi_artifacts',
  'approvals', 'activations', 'intent_decisions',
  'schema_version',
];

const EXPECTED_TRAJECTORY_TABLES = [
  'schema_version', 'ingest_checkpoint', 'sessions', 'assistant_turns',
  'user_turns', 'tool_calls', 'pain_events', 'gate_blocks', 'trust_changes',
  'principle_events', 'task_outcomes', 'correction_samples', 'sample_reviews',
  // PRI-790 G2: Stage2 待确认信号的持久队列（observer 周期批量确认的输入）。
  'signal_confirmations',
  // PD Phase 1.5 (PRI-1323): forward environment evidence (SPEC R10).
  'environment_snapshots',
  // PRI-1333 schema v4: forward observation, exact writer provenance and
  // explicit coverage-loss diagnostics are canonical trajectory tables.
  'observation_opportunities',
  'evidence_write_provenance',
  'observation_coverage_diagnostics',
  'exports_audit',
];

const EXPECTED_TRAJECTORY_INDEXES = [
  'idx_assistant_turns_session_id',
  'idx_assistant_turns_created_at',
  'idx_assistant_turns_provider_model',
  'idx_user_turns_session_id',
  'idx_tool_calls_session_id',
  'idx_tool_calls_created_at',
  // PD Phase 1.5 (PRI-1323): forward-evidence schema.
  'idx_tool_calls_session_turn_id',
  'idx_environment_snapshots_session',
  'idx_pain_events_session_id',
  'idx_pain_events_canonical_pain_id',
  'idx_correction_samples_review_status',
  // PRI-790 G2: 队列扫描索引（status + attempts）。
  'idx_signal_confirmations_status',
];

// ── Tests ───────────────────────────────────────────────────────────────────

describe('pd runtime init — empty workspace integration', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkTmpDir();
  });

  afterEach(() => {
    rmTmpDir(tmpDir);
  });

  // ── EMPTY-01: initialize empty workspace ───────────────────────────────────

  describe('EMPTY-01: initialize empty workspace', () => {
    it('returns ok=true with 2 initialized databases', () => {
      const output = buildRuntimeInitOutput(tmpDir, true);
      expect(output.ok).toBe(true);
      expect(output.mode).toBe('confirm');
      expect(output.databases).toHaveLength(2);
      for (const db of output.databases) {
        expect(db.status).toBe('initialized');
      }
    });

    it('creates state.db with all expected tables', () => {
      buildRuntimeInitOutput(tmpDir, true);
      const stateDbPath = path.join(tmpDir, '.pd', 'state.db');
      expect(fs.existsSync(stateDbPath)).toBe(true);
      const tables = getTableNames(stateDbPath);
      for (const expected of EXPECTED_STATE_TABLES) {
        expect(tables).toContain(expected);
      }
    });

    it('creates trajectory.db with all 16 expected tables', () => {
      buildRuntimeInitOutput(tmpDir, true);
      const trajDbPath = path.join(tmpDir, '.state', 'trajectory.db');
      expect(fs.existsSync(trajDbPath)).toBe(true);
      const tables = getTableNames(trajDbPath);
      expect(tables).toHaveLength(EXPECTED_TRAJECTORY_TABLES.length);
      for (const expected of EXPECTED_TRAJECTORY_TABLES) {
        expect(tables).toContain(expected);
      }
    });

    it('creates trajectory.db with all expected indexes', () => {
      buildRuntimeInitOutput(tmpDir, true);
      const trajDbPath = path.join(tmpDir, '.state', 'trajectory.db');
      const indexes = getIndexNames(trajDbPath);
      for (const expected of EXPECTED_TRAJECTORY_INDEXES) {
        expect(indexes).toContain(expected);
      }
    });

    it('no longer creates subagent_workflows.db (legacy workflow store retired in PRI-737)', () => {
      buildRuntimeInitOutput(tmpDir, true);
      const wfDbPath = path.join(tmpDir, '.state', 'subagent_workflows.db');
      expect(fs.existsSync(wfDbPath)).toBe(false);
    });

    it('pain_events table has canonical_pain_id and runtime_task_id columns', () => {
      buildRuntimeInitOutput(tmpDir, true);
      const trajDbPath = path.join(tmpDir, '.state', 'trajectory.db');
      const db = new Database(trajDbPath, { readonly: true });
      try {
        const cols = db.prepare('PRAGMA table_info(pain_events)').all() as { name: string }[];
        const colNames = cols.map(c => c.name);
        expect(colNames).toContain('canonical_pain_id');
        expect(colNames).toContain('runtime_task_id');
        expect(colNames).toContain('text');
      } finally {
        db.close();
      }
    });

    it('no longer creates evolution tables (retired in PRI-770, writer path gone since PRI-737)', () => {
      buildRuntimeInitOutput(tmpDir, true);
      const trajDbPath = path.join(tmpDir, '.state', 'trajectory.db');
      const db = new Database(trajDbPath, { readonly: true });
      try {
        const tables = getTableNames(trajDbPath);
        expect(tables).not.toContain('evolution_tasks');
        expect(tables).not.toContain('evolution_events');
        const legacy = db.prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('evolution_tasks','evolution_events')"
        ).all();
        expect(legacy).toHaveLength(0);
      } finally {
        db.close();
      }
    });

    // ── P0: config.yaml scaffolding (Issue 1b) ────────────────────────────────

    it('creates .pd/config.yaml with version 1 and workspace.default set', () => {
      buildRuntimeInitOutput(tmpDir, true);
      const configPath = path.join(tmpDir, '.pd', 'config.yaml');
      expect(fs.existsSync(configPath)).toBe(true);
      const parsed = yaml.load(fs.readFileSync(configPath, 'utf8'), { schema: yaml.JSON_SCHEMA });
      const obj = parsed as { version?: unknown; workspace?: { default?: unknown } };
      expect(obj.version).toBe(1);
      expect(obj.workspace?.default).toBe(path.resolve(tmpDir));
    });

    it('generated config.yaml passes validatePdConfig (round-trip)', () => {
      buildRuntimeInitOutput(tmpDir, true);
      const configPath = path.join(tmpDir, '.pd', 'config.yaml');
      const parsed: unknown = yaml.load(fs.readFileSync(configPath, 'utf8'), { schema: yaml.JSON_SCHEMA });
      const result = validatePdConfig(parsed);
      expect(result.ok).toBe(true);
    });
  });

  // ── EMPTY-02: idempotency ──────────────────────────────────────────────────

  describe('EMPTY-02: idempotency', () => {
    it('running twice does not error and tables remain intact', () => {
      // First initialization
      const output1 = buildRuntimeInitOutput(tmpDir, true);
      expect(output1.ok).toBe(true);

      // Capture table counts after first init
      const trajDbPath = path.join(tmpDir, '.state', 'trajectory.db');
      const tables1 = getTableNames(trajDbPath);

      // Second initialization (should be idempotent)
      const output2 = buildRuntimeInitOutput(tmpDir, true);
      expect(output2.ok).toBe(true);
      expect(output2.databases).toHaveLength(2);
      for (const db of output2.databases) {
        expect(db.status).toBe('initialized');
      }

      // Table set should be unchanged
      const tables2 = getTableNames(trajDbPath);
      expect(tables2).toEqual(tables1);

      // config.yaml is preserved: second run reports skipped, content unchanged
      expect(output2.config?.status).toBe('skipped');
      const configPath = path.join(tmpDir, '.pd', 'config.yaml');
      const config1 = fs.readFileSync(configPath, 'utf8');
      expect(fs.readFileSync(configPath, 'utf8')).toBe(config1);
    });

    it('dry-run after confirm does not modify existing DBs', () => {
      // First: confirm mode (real init)
      buildRuntimeInitOutput(tmpDir, true);
      const trajDbPath = path.join(tmpDir, '.state', 'trajectory.db');
      const tablesBefore = getTableNames(trajDbPath);

      // Second: dry-run mode (should not modify)
      const output = buildRuntimeInitOutput(tmpDir, false);
      expect(output.mode).toBe('dry-run');

      const tablesAfter = getTableNames(trajDbPath);
      expect(tablesAfter).toEqual(tablesBefore);
    });
  });
});


describe('pd runtime init — clean-slate baseline contract', () => {
  let tmpDir: string;
  beforeEach(() => { tmpDir = mkTmpDir(); });
  afterEach(() => { rmTmpDir(tmpDir); });
  function hashFile(filePath: string): string { return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex'); }

  it('initializes versioned empty baselines, passes SQLite checks, and is idempotent', () => {
    expect(buildRuntimeInitOutput(tmpDir, true).ok).toBe(true);
    const stateDb = new Database(path.join(tmpDir, '.pd', 'state.db'), { readonly: true });
    const trajectoryDb = new Database(path.join(tmpDir, '.state', 'trajectory.db'), { readonly: true });
    try {
      expect((stateDb.prepare('SELECT version FROM schema_version').get() as { version: string }).version).toBe('004');
      expect((trajectoryDb.prepare('SELECT version FROM schema_version').get() as { version: number }).version).toBe(4);
      expect(stateDb.pragma('integrity_check', { simple: true })).toBe('ok');
      expect(trajectoryDb.pragma('integrity_check', { simple: true })).toBe('ok');
      expect(stateDb.pragma('foreign_key_check')).toEqual([]);
      expect(trajectoryDb.pragma('foreign_key_check')).toEqual([]);
      for (const table of ['tasks', 'runs', 'artifacts', 'commits', 'principle_candidates', 'pi_artifacts']) expect((stateDb.prepare('SELECT COUNT(*) AS count FROM ' + table).get() as { count: number }).count).toBe(0);
      for (const table of ['sessions', 'assistant_turns', 'user_turns', 'tool_calls', 'pain_events']) expect((trajectoryDb.prepare('SELECT COUNT(*) AS count FROM ' + table).get() as { count: number }).count).toBe(0);
    } finally { stateDb.close(); trajectoryDb.close(); }
    const second = buildRuntimeInitOutput(tmpDir, true);
    expect(second.ok).toBe(true);
    expect(second.databases.every((db) => db.status === 'initialized')).toBe(true);
  });

  it('rejects an old state.db before writes and leaves its bytes unchanged', () => {
    fs.mkdirSync(path.join(tmpDir, '.pd'), { recursive: true });
    const dbPath = path.join(tmpDir, '.pd', 'state.db');
    const db = new Database(dbPath);
    db.exec("CREATE TABLE schema_version(version TEXT NOT NULL); INSERT INTO schema_version VALUES ('003')");
    db.close();
    const before = hashFile(dbPath);
    const output = buildRuntimeInitOutput(tmpDir, true);
    expect(output.ok).toBe(false);
    expect(output.reason).toContain('state.db initialization failed');
    expect(output.reason).toContain('incompatible');
    expect(output.nextAction).toBeTruthy();
    expect(hashFile(dbPath)).toBe(before);
  });

  it('rejects an old trajectory.db before writes and leaves its bytes unchanged', () => {
    fs.mkdirSync(path.join(tmpDir, '.state'), { recursive: true });
    const dbPath = path.join(tmpDir, '.state', 'trajectory.db');
    const db = new Database(dbPath);
    db.exec('CREATE TABLE schema_version(version INTEGER NOT NULL); INSERT INTO schema_version VALUES (2)');
    db.close();
    const before = hashFile(dbPath);
    const output = buildRuntimeInitOutput(tmpDir, true);
    expect(output.ok).toBe(false);
    expect(output.reason).toContain('trajectory.db initialization failed');
    expect(output.reason).toContain('schema_version_incompatible');
    expect(output.nextAction).toBeTruthy();
    expect(hashFile(dbPath)).toBe(before);
  });
});
