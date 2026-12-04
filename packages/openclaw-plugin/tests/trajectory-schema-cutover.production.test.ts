import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import Database from 'better-sqlite3';
import {
  convergeTrajectorySchemaVersion,
  migrateTrajectorySchemaV3ToV4,
  recordEnvironmentSnapshot,
} from '@principles/core/runtime/trajectory-schema';
import { TRAJECTORY_V3_BASELINE_SCHEMA_SQL } from '../../principles-core/src/runtime/trajectory-schema-v3-baseline.js';
import { initTrajectorySchema } from '../src/core/trajectory.js';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(testDir, '..', '..', '..');
const PRE_CUTOVER_COMMIT = 'dae683f407729b0caaf4ad7ddd03ba406af90f5e';

function materializeOldV3Artifact(dir: string): void {
  const source = spawnSync('git', ['show', `${PRE_CUTOVER_COMMIT}:packages/principles-core/src/runtime/trajectory-schema.ts`], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
  if (source.status !== 0 || source.stdout.length === 0) {
    throw new Error(`pre-cutover artifact source unavailable: ${source.stderr}`);
  }
  const transpile = spawnSync(process.execPath, [
    '-e',
    'const ts=require("typescript");let input="";process.stdin.on("data",(c)=>input+=c);process.stdin.on("end",()=>{process.stdout.write(ts.transpileModule(input,{compilerOptions:{target:9,module:7},fileName:"trajectory-schema.ts"}).outputText)});',
  ], { input: source.stdout, cwd: repoRoot, encoding: 'utf8' });
  if (transpile.status !== 0 || transpile.stdout.length === 0) {
    throw new Error(`pre-cutover artifact transpile failed: ${transpile.stderr}`);
  }
  const transpiled = transpile.stdout;
  fs.writeFileSync(path.join(dir, 'old-trajectory-schema.mjs'), transpiled);
  fs.writeFileSync(path.join(dir, 'old-probe.mjs'), `
import Database from 'better-sqlite3';
import { convergeTrajectorySchemaVersion } from './old-trajectory-schema.mjs';
const db = new Database(process.argv[2]);
try {
  convergeTrajectorySchemaVersion(db);
  console.log(JSON.stringify({ ok: true }));
} catch (error) {
  console.log(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) }));
} finally {
  db.close();
}
`);
}

function runOldV3Probe(dir: string, dbPath: string): { ok: boolean; error?: string } {
  const run = spawnSync(process.execPath, [path.join(dir, 'old-probe.mjs'), dbPath], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
  expect(run.status).toBe(0);
  return JSON.parse(run.stdout.trim().split(/\r?\n/).at(-1) ?? '{}') as { ok: boolean; error?: string };
}

function createV3Database(dbPath: string): void {
  const db = new Database(dbPath);
  try {
    db.exec(TRAJECTORY_V3_BASELINE_SCHEMA_SQL);
    db.prepare('INSERT INTO schema_version(version) VALUES (3)').run();
    db.prepare('INSERT INTO ingest_checkpoint(source_key, imported_at) VALUES (?, ?)').run('legacy-transcript-a', '2026-01-01T00:00:00.000Z');
    db.prepare("INSERT INTO tool_calls(session_id, tool_name, outcome, params_json, created_at) VALUES ('s-cutover', 'write_file', 'success', '{}', '2026-01-01T00:00:01.000Z')").run();
  } finally {
    db.close();
  }
}

function tableCounts(dbPath: string): Record<string, number> {
  const db = new Database(dbPath, { readonly: true });
  try {
    return {
      checkpoints: (db.prepare('SELECT COUNT(*) AS n FROM ingest_checkpoint').get() as { n: number }).n,
      toolCalls: (db.prepare('SELECT COUNT(*) AS n FROM tool_calls').get() as { n: number }).n,
    };
  } finally {
    db.close();
  }
}

describe('PRI-1333 schema v3/v4 coordinated binary cutover', () => {
  it('uses the exact pre-cutover artifact and upgraded entry point to fail closed without checkpoint or evidence loss', () => {
    fs.mkdirSync(path.join(repoRoot, '.tmp'), { recursive: true });
    const root = fs.mkdtempSync(path.join(repoRoot, '.tmp', 'pri1333-cutover-'));
    try {
      materializeOldV3Artifact(root);
      const workspace = path.join(root, 'workspace');
      const stateDir = path.join(workspace, '.state');
      fs.mkdirSync(stateDir, { recursive: true });
      const dbPath = path.join(stateDir, 'trajectory.db');
      createV3Database(dbPath);

      // The exact pre-cutover v3 artifact accepts the unmigrated v3 fixture;
      // this proves the negative v4 result below is a version mismatch, not a
      // broken artifact or broken fixture.
      expect(runOldV3Probe(root, dbPath)).toEqual({ ok: true });

      // Upgraded v4-aware production initialization refuses unmigrated v3
      // before opening a writable handle. Neither evidence nor checkpoints move.
      expect(() => initTrajectorySchema(workspace)).toThrow(/schema_version_incompatible/);
      expect(tableCounts(dbPath)).toEqual({ checkpoints: 1, toolCalls: 1 });

      const backupPath = path.join(root, 'trajectory-v3-backup.db');
      fs.copyFileSync(dbPath, backupPath);
      const backupDb = new Database(backupPath, { readonly: true, fileMustExist: true });
      const migrateDb = new Database(dbPath);
      try {
        migrateTrajectorySchemaV3ToV4(migrateDb, { backupDb });
      } finally {
        migrateDb.close();
        backupDb.close();
      }
      expect(tableCounts(dbPath)).toEqual({ checkpoints: 1, toolCalls: 1 });

      // The same exact old artifact now fails closed against v4. It does not
      // silently degrade or reinterpret the new schema.
      const oldAfterMigration = runOldV3Probe(root, dbPath);
      expect(oldAfterMigration.ok).toBe(false);
      expect(oldAfterMigration.error).toContain('schema_version_incompatible');
      expect(oldAfterMigration.error).toContain('required=3');
      expect(tableCounts(dbPath)).toEqual({ checkpoints: 1, toolCalls: 1 });

      // The upgraded binary reopens after migration and performs a smoke
      // write/read through the canonical evidence writer. The pre-existing
      // checkpoint is preserved rather than skipped, reset, or duplicated.
      expect(() => initTrajectorySchema(workspace)).not.toThrow();
      const smokeDb = new Database(dbPath);
      try {
        convergeTrajectorySchemaVersion(smokeDb);
        expect(recordEnvironmentSnapshot(smokeDb, {
          sessionId: 's-cutover',
          captureKind: 'after_tool_call',
          hostKind: 'openclaw',
          captureSchemaVersion: 'pd-environment-snapshot.v2',
          capturedAt: '2026-01-01T00:00:02.000Z',
          payload: {},
        })).toBe(1);
      } finally {
        smokeDb.close();
      }
      expect(tableCounts(dbPath)).toEqual({ checkpoints: 1, toolCalls: 1 });
      const verify = new Database(dbPath, { readonly: true });
      try {
        expect((verify.prepare('SELECT COUNT(*) AS n FROM environment_snapshots').get() as { n: number }).n).toBe(1);
        expect(verify.prepare('SELECT * FROM ingest_checkpoint WHERE source_key = ?').get('legacy-transcript-a')).toMatchObject({
          imported_at: '2026-01-01T00:00:00.000Z',
        });
      } finally {
        verify.close();
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 20000);
});
