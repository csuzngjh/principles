/**
 * `pd trajectory maintain | retention status | vacuum` — SPEC-PD-TR-001.
 *
 * CLI contract:
 * - `--json` writes exactly one JSON document to stdout (cli-1);
 * - refusals carry a structured `reason` + `nextAction` and exit non-zero
 *   without mutating anything (cli-5, cli-6);
 * - `vacuum` is dry-run unless `--yes` (cli-4).
 */
import fs from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { openSqliteDatabase } from '@principles/host-runtime/workspace-database';
import { migrateTrajectorySchemaV3ToV4 } from '@principles/core/runtime/trajectory-schema';
import { forwardObservationScopeAuthorized } from '@principles/core/runtime/forward-observation-scope';
import {
  readTrajectoryRetentionStatus,
  runTrajectoryRetention,
  vacuumTrajectoryDatabase,
} from '@principles/host-runtime';
import type {
  TrajectoryRetentionReport,
  TrajectoryRetentionStatus,
  TrajectoryVacuumReport,
} from '@principles/host-runtime';
import { resolveWorkspaceDir } from '../resolve-workspace.js';

export interface TrajectoryMaintainOptions {
  workspace?: string;
  json?: boolean;
}

export interface TrajectoryStatusOptions {
  workspace?: string;
  json?: boolean;
}

export interface TrajectoryVacuumOptions {
  workspace?: string;
  json?: boolean;
  yes?: boolean;
}

function printMaintain(report: TrajectoryRetentionReport): void {
  if (report.outcome === 'skipped') {
    console.log(`Retention skipped: ${report.reason ?? 'unknown'}`);
    if (report.nextAction !== undefined) console.log(`Next: ${report.nextAction}`);
    return;
  }
  const deleted = Object.entries(report.deletedByTable)
    .filter(([, count]) => count > 0)
    .map(([table, count]) => `${table}=${count}`)
    .join(' ');
  console.log(
    `Retention ${report.outcome} (cutoff ${report.cutoff ?? 'n/a'}, ${report.batches} batch(es), `
    + `${report.totalDurationMs} ms total, max batch ${report.maxBatchDurationMs} ms)`
    + (deleted === '' ? ', deleted 0 rows' : `: ${deleted}`),
  );
  if (report.partial) console.log('Partial: the run budget or batch budget was exhausted; the next run continues.');
  if (report.backoffUntil !== null) console.log(`Backoff until ${report.backoffUntil}`);
  if (report.nextAction !== undefined) console.log(`Next: ${report.nextAction}`);
}

/**
 * Reasons that mean "this run was supposed to delete but could not" and that a
 * human/automation must act on. Deliberately EXCLUDES the designed yields —
 * `deferred:busy`, `deadline`, `run_budget_exhausted`, `no_progress:*`,
 * `batch_over_budget`, `locked`, `not_due:*`, `backoff:*` — because a healthy
 * cron must not page on the budget doing its job.
 *
 * Included:
 * - `failed:`            unhandled error, deletion stopped;
 * - `audit_failed:`      fail-closed: the batch was NOT deleted because the
 *                        audit list could not be written;
 * - `config_invalid:` /  config refuses to load or degrades: nothing is deleted;
 *   `degraded:`
 * - `journal_mode_not_wal` the database can never be swept in this mode;
 * - `clock_*` / `marker_timestamp_invalid` the clock/marker guard skipped the
 *                        run (forward/invalid self-heals next run, backwards
 *                        persists while the clock is wrong);
 * - `index_failed:`      sweeping works but the plan is degraded; persistent
 *                        until repaired;
 * - `invariant_violation` row counts did not reconcile.
 */
const OPERATOR_FAILURE_REASON_PREFIXES: readonly string[] = Object.freeze([
  'failed:',
  'audit_failed:',
  'config_invalid:',
  'degraded:',
  'journal_mode_not_wal',
  'clock_',
  'marker_timestamp_invalid',
  'index_failed:',
]);

/**
 * Exit code for `pd trajectory maintain`: 1 only when the run needs a human,
 * 0 for success, intentional-off states and designed budget/busy yields.
 */
export function retentionExitCode(report: TrajectoryRetentionReport): 0 | 1 {
  if (report.outcome === 'invariant_violation') return 1;
  const reason = report.reason ?? '';
  return OPERATOR_FAILURE_REASON_PREFIXES.some((prefix) => reason.startsWith(prefix)) ? 1 : 0;
}

export async function handleTrajectoryMaintain(opts: TrajectoryMaintainOptions): Promise<void> {
  const workspaceDir = resolveWorkspaceDir(opts.workspace);
  // Manual invocations are the fallback for workspaces with no running worker,
  // so they ignore `intervalHours`; lock, clock guards, budgets and the
  // fail-closed config rules all still apply.
  const report = runTrajectoryRetention({ workspaceDir, trigger: 'manual' });

  if (opts.json === true) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    printMaintain(report);
  }

  const exitCode = retentionExitCode(report);
  if (exitCode !== 0) process.exitCode = exitCode;
}

export async function handleTrajectoryRetentionStatus(opts: TrajectoryStatusOptions): Promise<void> {
  const workspaceDir = resolveWorkspaceDir(opts.workspace);
  const status: TrajectoryRetentionStatus = readTrajectoryRetentionStatus(workspaceDir);

  if (opts.json === true) {
    console.log(JSON.stringify(status, null, 2));
    return;
  }

  console.log(`Workspace: ${status.workspaceDir}`);
  console.log(`Database:  ${status.dbPath} (${status.dbExists ? 'present' : 'missing'})`);
  console.log(
    `Policy:    enabled=${status.policy.enabled} retentionDays=${status.policy.retentionDays} `
    + `intervalHours=${status.policy.intervalHours} batchSize=${status.policy.batchSize} `
    + `runBudgetMs=${status.policy.runBudgetMs}`
    + (status.policy.degradedReason === undefined ? '' : ` [degraded: ${status.policy.degradedReason}]`),
  );
  console.log(`Last run:  ${status.marker.lastRunAt ?? 'never'} (${status.marker.lastOutcome ?? 'n/a'})`);
  console.log(`Cutoff:    ${status.marker.lastCutoff ?? 'n/a'}`);
  console.log(`Next run:  cutoff ${status.nextCutoff ?? 'n/a (no sweep scheduled)'}`);
  if (status.marker.backoffUntil !== null) console.log(`Backoff:   ${status.marker.backoffUntil}`);
  if (status.markerError !== null) console.log(`Marker:    unreadable (${status.markerError})`);
  if (status.dbError !== null) console.log(`Database:  unreadable (${status.dbError})`);
  if (status.indexesMissing.length > 0) {
    console.log(`Indexes:   missing ${status.indexesMissing.join(', ')} — run \`pd trajectory vacuum --yes\``);
  }
  if (status.expiredByTable !== null) {
    const counts = Object.entries(status.expiredByTable)
      .map(([table, count]) => `${table}=${count}`)
      .join(' ');
    // Same cutoff the next run will use, so this is a projection, not a
    // different definition of "expired" (F4).
    console.log(`Next delete: ${counts}`);
  }
}

function printVacuum(report: TrajectoryVacuumReport): void {
  if (report.refusedReason !== null) {
    console.log(`VACUUM refused: ${report.refusedReason}`);
    console.log(
      `Size ${report.sizeBeforeBytes} bytes, free ${report.freeBytes ?? 'unknown'}, `
      + `required ${report.requiredBytes ?? 'unknown'} (2 x size + 10%)`,
    );
    if (report.nextAction !== undefined) console.log(`Next: ${report.nextAction}`);
    return;
  }
  if (!report.applied) {
    console.log(
      `VACUUM dry run: size ${report.sizeBeforeBytes} bytes, freelist ${report.freelistBefore ?? 'unknown'} pages, `
      + `free ${report.freeBytes ?? 'unknown'}, required ${report.requiredBytes ?? 'unknown'}`,
    );
    if (report.nextAction !== undefined) console.log(`Next: ${report.nextAction}`);
    return;
  }
  console.log(
    `VACUUM done in ${report.durationMs} ms: ${report.sizeBeforeBytes} -> ${report.sizeAfterBytes ?? 'unknown'} bytes, `
    + `freelist ${report.freelistBefore ?? 'unknown'} -> ${report.freelistAfter ?? 'unknown'} pages`,
  );
  if (report.indexes !== null) {
    console.log(
      `Indexes:   ${report.indexes.applied.length} applied, ${report.indexes.skipped.length} skipped`,
    );
  }
}

export async function handleTrajectoryVacuum(opts: TrajectoryVacuumOptions): Promise<void> {
  const workspaceDir = resolveWorkspaceDir(opts.workspace);
  const report = vacuumTrajectoryDatabase({ workspaceDir, apply: opts.yes === true });

  if (opts.json === true) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    printVacuum(report);
  }

  if (report.refusedReason !== null) {
    process.exitCode = 1;
  }
}

export interface TrajectoryMigrateV4Options {
  workspace?: string;
  json?: boolean;
  confirm?: boolean;
  backup?: string;
}

export interface TrajectoryMigrateV4Report {
  ok: boolean;
  status: 'migrated' | 'already_current' | 'refused' | 'failed';
  workspaceDir: string;
  dbPath: string;
  reason?: string;
  nextAction?: string;
  backupPath?: string;
}

function samePhysicalFile(left: string, right: string): boolean {
  try {
    const leftStat = fs.statSync(left);
    const rightStat = fs.statSync(right);
    return leftStat.dev === rightStat.dev && leftStat.ino === rightStat.ino;
  } catch {
    return false;
  }
}

function emitMigrateV4(report: TrajectoryMigrateV4Report, json: boolean): void {
  if (json) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }
  if (report.ok) {
    console.log(`Trajectory schema migration: ${report.status}`);
    return;
  }
  console.error(`Trajectory schema migration ${report.status}: ${report.reason ?? 'unknown'}`);
  if (report.nextAction !== undefined) console.error(`Next: ${report.nextAction}`);
}

/**
 * Explicit one-time v3→v4 operator entry. This command never runs implicitly
 * from a hook. It requires --confirm and an already-created backup file so the
 * migration cannot be triggered as a casual maintenance side effect.
 */
export async function handleTrajectoryMigrateV4(opts: TrajectoryMigrateV4Options): Promise<void> {
  const workspaceDir = resolveWorkspaceDir(opts.workspace);
  const dbPath = path.join(workspaceDir, '.state', 'trajectory.db');
  const refuse = (reason: string, nextAction: string): void => {
    emitMigrateV4({ ok: false, status: 'refused', workspaceDir, dbPath, reason, nextAction }, opts.json === true);
    process.exitCode = 1;
  };
  if (opts.confirm !== true) {
    refuse('confirmation_required', 'Re-run with --confirm and --backup <verified-backup-file>; this is the explicit one-time schema migration entry.');
    return;
  }
  if (typeof opts.backup !== 'string' || opts.backup.trim().length === 0) {
    refuse('backup_required', 'Create and verify a consistent backup first, then pass --backup <file>.');
    return;
  }
  const backupPath = path.resolve(opts.backup);
  let backupDb: Database.Database | undefined;
  try {
    const header = Buffer.alloc(16);
    // Validate through one open descriptor. A separate exists/stat probe followed
    // by open would be a filesystem check/use race and could validate a different
    // backup image than the byte header actually read.
    const fd = fs.openSync(backupPath, 'r');
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || stat.size === 0) {
        refuse('backup_not_verified', 'The backup path must be an existing non-empty regular file created before migration.');
        return;
      }
      if (fs.readSync(fd, header, 0, 16, 0) !== 16 || header.toString('utf8', 0, 15) !== 'SQLite format 3') {
        refuse('backup_not_verified', 'The backup file is not a SQLite database image; create a real consistent trajectory.db backup before migration.');
        return;
      }
    } finally {
      fs.closeSync(fd);
    }
    backupDb = openSqliteDatabase(backupPath, { readonly: true });
    const quickCheck = backupDb.prepare('PRAGMA quick_check').get() as { quick_check?: unknown } | undefined;
    if (quickCheck?.quick_check !== 'ok') {
      refuse('backup_not_verified', 'The backup SQLite image failed quick_check; do not use it as the migration backup.');
      return;
    }
  } catch {
    refuse('backup_not_verified', 'The backup file could not be opened as a valid SQLite database image.');
    return;
  } finally {
    try { backupDb?.close(); } catch { /* validation cleanup only */ }
  }
  if (!fs.existsSync(dbPath)) {
    refuse('trajectory_db_not_found', 'Initialize or restore the workspace trajectory database before migration.');
    return;
  }
  const canonicalBackupPath = fs.realpathSync.native(backupPath).split(path.sep).join('/');
  const canonicalDbPath = fs.realpathSync.native(dbPath).split(path.sep).join('/');
  if (canonicalBackupPath === canonicalDbPath || samePhysicalFile(backupPath, dbPath)) {
    refuse('backup_same_as_database', 'The backup must be a separate physical file, never the live trajectory.db path, an alias, or a hard link to it.');
    return;
  }

  if (!forwardObservationScopeAuthorized(workspaceDir)) {
    refuse('migration_scope_not_authorized', 'E0 permits schema migration only inside an explicitly authorized synthetic fixture workspace; real trajectory migration remains outside E0.');
    return;
  }

  let db: Database.Database | undefined;
  let migrationBackupDb: Database.Database | undefined;
  try {
    db = openSqliteDatabase(dbPath, { wal: false });
    migrationBackupDb = openSqliteDatabase(backupPath, { readonly: true });
    const result = migrateTrajectorySchemaV3ToV4(db, { backupDb: migrationBackupDb });
    emitMigrateV4({ ok: true, status: result.status, workspaceDir, dbPath, backupPath }, opts.json === true);
  } catch (error) {
    const reason = error instanceof Error ? error.message.slice(0, 240) : String(error).slice(0, 240);
    emitMigrateV4({
      ok: false,
      status: 'failed',
      workspaceDir,
      dbPath,
      backupPath,
      reason,
      nextAction: 'Stop host writers, restore/verify the backup if needed, and inspect the migration preconditions; the migration is transactional and must not be partially applied.',
    }, opts.json === true);
    process.exitCode = 1;
  } finally {
    try { db?.close(); } catch { /* report already determined */ }
    try { migrationBackupDb?.close(); } catch { /* report already determined */ }
  }
}
