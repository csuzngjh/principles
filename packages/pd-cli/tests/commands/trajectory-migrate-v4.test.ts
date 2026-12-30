import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { handleTrajectoryMigrateV4 } from '../../src/commands/trajectory-retention.js';
import {
  FORWARD_SYNTHETIC_NONCE_ENV,
  formatForwardObservationAuthorizationFixture,
} from '../../../../tests/helpers/forward-authorization-fixture.js';
import { TRAJECTORY_V3_BASELINE_SCHEMA_SQL } from '../../../principles-core/src/runtime/trajectory-schema-v3-baseline.js';

const tempDirs: string[] = [];
const NONCE = 'pri1333-e0-migration-nonce-012345';
let priorNonce: string | undefined;

function createV3Workspace(options: { authorized: boolean }): { workspaceDir: string; dbPath: string } {
  const workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-migrate-v4-'));
  tempDirs.push(workspaceDir);
  const stateDir = path.join(workspaceDir, '.state');
  fs.mkdirSync(stateDir, { recursive: true });
  const dbPath = path.join(stateDir, 'trajectory.db');
  const db = new Database(dbPath);
  try {
    db.exec(TRAJECTORY_V3_BASELINE_SCHEMA_SQL);
    db.prepare('INSERT INTO schema_version(version) VALUES (3)').run();
    db.prepare("INSERT INTO tool_calls(session_id,tool_name,outcome,params_json,created_at) VALUES('s','write_file','success','{}','2026-01-01T00:00:00Z')").run();
  } finally {
    db.close();
  }
  if (options.authorized) {
    fs.writeFileSync(
      path.join(stateDir, 'forward-observation-authorization.json'),
      formatForwardObservationAuthorizationFixture(workspaceDir, NONCE, '2099-01-01T00:00:00.000Z'),
    );
  }
  return { workspaceDir, dbPath };
}

async function runMigration(opts: Parameters<typeof handleTrajectoryMigrateV4>[0]): Promise<Record<string, unknown>> {
  const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const priorExitCode = process.exitCode;
  process.exitCode = 0;
  try {
    await handleTrajectoryMigrateV4(opts);
    const output = log.mock.calls.map((call) => String(call[0])).join('\n');
    return { ...JSON.parse(output), exitCode: process.exitCode, stderr: error.mock.calls.map((call) => String(call[0])).join('\n') };
  } finally {
    process.exitCode = priorExitCode;
    log.mockRestore();
    error.mockRestore();
  }
}

function schemaVersion(dbPath: string): number {
  const db = new Database(dbPath, { readonly: true });
  try {
    return (db.prepare('SELECT version FROM schema_version').get() as { version: number }).version;
  } finally {
    db.close();
  }
}

beforeEach(() => {
  priorNonce = process.env[FORWARD_SYNTHETIC_NONCE_ENV];
  process.env[FORWARD_SYNTHETIC_NONCE_ENV] = NONCE;
});

afterEach(() => {
  if (priorNonce === undefined) delete process.env[FORWARD_SYNTHETIC_NONCE_ENV];
  else process.env[FORWARD_SYNTHETIC_NONCE_ENV] = priorNonce;
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 });
});

describe('pd trajectory migrate-v4 E0 migration boundary', () => {
  it('refuses a disabled v3 workspace even when the backup is valid', async () => {
    const { workspaceDir, dbPath } = createV3Workspace({ authorized: false });
    fs.writeFileSync(path.join(workspaceDir, '.state', 'forward-observation-disabled'), '1\n');
    const backupPath = path.join(workspaceDir, 'backup.db');
    fs.copyFileSync(dbPath, backupPath);

    const report = await runMigration({ workspace: workspaceDir, confirm: true, backup: backupPath, json: true });

    expect(report).toMatchObject({ ok: false, status: 'refused', reason: 'migration_scope_not_authorized', exitCode: 1 });
    expect(schemaVersion(dbPath)).toBe(3);
  });

  it('rejects a hard-linked backup as not physically independent and leaves v3 untouched', async () => {
    const { workspaceDir, dbPath } = createV3Workspace({ authorized: true });
    const backupPath = path.join(workspaceDir, 'backup-hardlink.db');
    fs.linkSync(dbPath, backupPath);

    const report = await runMigration({ workspace: workspaceDir, confirm: true, backup: backupPath, json: true });

    expect(report).toMatchObject({ ok: false, status: 'refused', reason: 'backup_same_as_database', exitCode: 1 });
    expect(schemaVersion(dbPath)).toBe(3);
  });

  it('migrates an authorized synthetic v3 workspace only with an independent exact backup', async () => {
    const { workspaceDir, dbPath } = createV3Workspace({ authorized: true });
    const backupPath = path.join(workspaceDir, 'backup-independent.db');
    fs.copyFileSync(dbPath, backupPath);

    const report = await runMigration({ workspace: workspaceDir, confirm: true, backup: backupPath, json: true });

    expect(report).toMatchObject({ ok: true, status: 'migrated', exitCode: 0 });
    expect(schemaVersion(dbPath)).toBe(4);
    expect(schemaVersion(backupPath)).toBe(3);
  });
});
