/**
 * Unified SQLite Connection Factory for @principles/host-runtime (PRI-1360).
 *
 * Single canonical `new Database(...)` boundary for workspace databases
 * (`trajectory.db`, `.pd/state.db`, and read-only host transcript DBs):
 * - Enforces consistent `busy_timeout` (default 5000ms) on both read-write and
 *   read-only connections to eliminate transient `SQLITE_BUSY` failures under
 *   multi-process WAL contention.
 * - Proves the Clean-Slate schema baseline (`convergeTrajectorySchemaVersion`)
 *   BEFORE `journal_mode = WAL` or DDL can mutate the database file.
 * - Guarantees half-opened handles are always closed if any initialization
 *   step (`convergeTrajectorySchemaVersion`, PRAGMA, or `onOpen`) throws.
 * - Preserves injectable `factory` support for deterministic unit tests.
 */
import Database from 'better-sqlite3';
import { convergeTrajectorySchemaVersion } from '@principles/core/runtime/trajectory-schema';
import { resolveTrajectoryDbPath } from '@principles/core/runtime/storage-paths';

export const DEFAULT_SQLITE_BUSY_TIMEOUT_MS = 5000;

export type SqliteDatabaseFactory = (dbPath: string) => Database.Database;

export interface OpenSqliteDatabaseOptions {
  /** Open the database in read-only mode (never sets WAL). Defaults to false. */
  readonly readonly?: boolean;
  /** Require the database file to already exist. Defaults to `readonly`. */
  readonly fileMustExist?: boolean;
  /**
   * SQLite busy timeout in milliseconds. Defaults to 5000ms.
   * Pass `null` to skip setting a busy timeout.
   */
  readonly busyTimeoutMs?: number | null;
  /**
   * Enable WAL journal mode on read-write connections.
   * Defaults to `true` when `readonly` is false, and always skipped when `readonly` is true.
   */
  readonly wal?: boolean;
  /**
   * Run `convergeTrajectorySchemaVersion(db)` BEFORE WAL/DDL so Clean-Slate
   * baseline validation executes before any file mutation. Defaults to false.
   */
  readonly convergeTrajectorySchema?: boolean;
  /** Optional test/override factory (e.g. ObservationDatabaseFactory / PainDatabaseFactory). */
  readonly factory?: SqliteDatabaseFactory;
  /**
   * Optional schema/bootstrap callback executed immediately after PRAGMAs.
   * If `onOpen` throws, the opened handle is closed automatically before rethrowing.
   */
  readonly onOpen?: (db: Database.Database) => void;
}

/**
 * Best-effort, exception-safe close helper for SQLite handles in cleanup paths.
 */
export function safeCloseSqliteDatabase(db: Database.Database | undefined): void {
  if (!db) return;
  try {
    db.close();
  } catch {
    /* best-effort cleanup of a SQLite handle */
  }
}

/**
 * Open a SQLite database with uniform PRAGMA, schema-convergence, and
 * half-open-handle cleanup guarantees.
 */
export function openSqliteDatabase(
  dbPath: string,
  options: OpenSqliteDatabaseOptions = {},
): Database.Database {
  const readonly = options.readonly === true;
  const fileMustExist = options.fileMustExist ?? readonly;
  const rawTimeout = options.busyTimeoutMs === undefined
    ? DEFAULT_SQLITE_BUSY_TIMEOUT_MS
    : options.busyTimeoutMs;
  const busyTimeoutMs = rawTimeout === null
    ? null
    : Number.isFinite(rawTimeout)
      ? Math.max(0, Math.trunc(rawTimeout))
      : DEFAULT_SQLITE_BUSY_TIMEOUT_MS;
  const enableWal = !readonly && (options.wal ?? true);

  let db: Database.Database | undefined;
  try {
    if (options.factory) {
      db = options.factory(dbPath);
    } else if (readonly) {
      db = new Database(dbPath, {
        readonly: true,
        fileMustExist,
        ...(busyTimeoutMs !== null ? { timeout: busyTimeoutMs } : {}),
      });
    } else {
      db = new Database(dbPath, {
        ...(fileMustExist ? { fileMustExist: true } : {}),
        ...(busyTimeoutMs !== null ? { timeout: busyTimeoutMs } : {}),
      });
    }

    // Clean-Slate discipline: prove the trajectory schema baseline BEFORE
    // WAL or DDL can mutate the database file.
    if (options.convergeTrajectorySchema === true) {
      convergeTrajectorySchemaVersion(db);
    }

    if (busyTimeoutMs !== null && (!readonly || options.factory !== undefined)) {
      db.pragma(`busy_timeout = ${String(busyTimeoutMs)}`);
    }
    if (enableWal) {
      const currentMode = db.pragma('journal_mode', { simple: true });
      if (String(currentMode).toLowerCase() !== 'wal') {
        try {
          db.pragma('journal_mode = WAL');
        } catch {
          // Concurrent processes can race on the exclusive lock required to
          // switch journal_mode; whoever wins performs the switch.
        }
      }
    }

    options.onOpen?.(db);
    return db;
  } catch (error) {
    safeCloseSqliteDatabase(db);
    throw error;
  }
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
