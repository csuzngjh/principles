/**
 * Thin `@principles/host-runtime` delegation wrapper over the canonical
 * `@principles/core/runtime/sqlite-open` primitive (PRI-1360 P3-1).
 *
 * Preserves existing public exports and types for downstream callers in
 * `host-runtime`, `pd-cli`, `pd-console`, and `openclaw-plugin` with zero
 * duplicate `new Database(...)` logic.
 */
import type Database from 'better-sqlite3';
import {
  DEFAULT_CORE_SQLITE_BUSY_TIMEOUT_MS,
  openCoreSqliteDatabase,
  safeCloseCoreSqliteDatabase,
  type OpenCoreSqliteDatabaseOptions,
} from '@principles/core/runtime/sqlite-open';
import { resolveTrajectoryDbPath } from '@principles/core/runtime/storage-paths';

export const DEFAULT_SQLITE_BUSY_TIMEOUT_MS = DEFAULT_CORE_SQLITE_BUSY_TIMEOUT_MS;

export type SqliteDatabaseFactory = (dbPath: string) => Database.Database;

export type OpenSqliteDatabaseOptions = OpenCoreSqliteDatabaseOptions;

/**
 * Best-effort, exception-safe close helper for SQLite handles in cleanup paths.
 */
export function safeCloseSqliteDatabase(db: Database.Database | undefined): void {
  safeCloseCoreSqliteDatabase(db);
}

/**
 * Open a SQLite database with uniform PRAGMA, `guardWorkspaceLeak`,
 * schema-convergence, and half-open-handle cleanup guarantees.
 */
export function openSqliteDatabase(
  dbPath: string,
  options: OpenSqliteDatabaseOptions = {},
): Database.Database {
  return openCoreSqliteDatabase(dbPath, options);
}

/**
 * Open the canonical workspace `trajectory.db` via `resolveTrajectoryDbPath`.
 */
export function openWorkspaceTrajectoryDatabase(
  workspaceDir: string,
  options: OpenSqliteDatabaseOptions = {},
): Database.Database {
  return openSqliteDatabase(resolveTrajectoryDbPath(workspaceDir), options);
}
