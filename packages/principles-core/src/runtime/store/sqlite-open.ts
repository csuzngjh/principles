/**
 * Canonical unified SQLite connection helper for @principles/core and
 * `@principles/host-runtime` (PRI-1360 P3-1).
 *
 * Keeps direct `new Database(...)` calls inside the canonical store boundary
 * (`sqlite-connection.ts` and `sqlite-open.ts`):
 * - Enforces `guardWorkspaceLeak` on test workspace paths without mutating
 *   `:memory:`, `file:` URIs, or normal production / `os.tmpdir()` paths.
 * - Enforces uniform `busy_timeout` (default 5000ms) on both read-write and
 *   read-only opens to prevent transient `SQLITE_BUSY` under WAL contention.
 * - Runs `convergeTrajectorySchemaVersion` BEFORE `busy_timeout` PRAGMA and
 *   `journal_mode = WAL` so Clean-Slate baseline validation executes before
 *   any file mutation.
 * - Never mutates `journal_mode` on `readonly: true` connections.
 * - Guarantees half-opened handles are closed if any schema check, PRAGMA, or
 *   `onOpen` callback throws.
 * - Preserves injectable `factory` support for deterministic unit tests.
 * - Owns the strict read-only open plan (`planReadonlyOpen`, internal only).
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import Database from 'better-sqlite3';
import { convergeTrajectorySchemaVersion } from '../trajectory-schema.js';
import { guardWorkspaceLeak } from './workspace-leak-guard.js';

export const DEFAULT_CORE_SQLITE_BUSY_TIMEOUT_MS = 5000;

/** How a database may be opened without violating the strict read-only contract. */
export type ReadonlyOpenPlan = 'direct' | 'stage' | 'unverifiable';

/**
 * Decide how a database may be opened without violating the strict read-only
 * contract. Classification is a plain 100-byte file-header read — no SQLite
 * involvement, no side effects. Any WAL-mode header routes to 'stage': a
 * readonly open of a WAL database can create or rewrite workspace sidecars
 * (missing `-shm`, quiet `-wal`, WAL-index recovery), so the workspace
 * original is never opened directly. A file whose header cannot be read is
 * 'unverifiable' (fail closed); a non-SQLite file is 'direct' so the real
 * open fails exactly as before.
 */
export function planReadonlyOpen(dbPath: string): ReadonlyOpenPlan {
  let header: Buffer;
  try {
    const fd = fs.openSync(dbPath, 'r');
    try {
      header = Buffer.alloc(100);
      if (fs.readSync(fd, header, 0, 100, 0) < 100) return 'unverifiable';
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return 'unverifiable';
  }
  if (header.subarray(0, 16).toString('latin1') !== 'SQLite format 3\u0000') {
    return 'direct'; // not a SQLite file: let the real open fail exactly as before
  }
  // Header bytes 18/19 (file format write/read version): 2 = WAL, 1 = rollback journal.
  const walMode = header[18] === 2 || header[19] === 2;
  return walMode ? 'stage' : 'direct';
}

export interface OpenCoreSqliteDatabaseOptions {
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
  readonly factory?: (dbPath: string) => Database.Database;
  /**
   * Optional callback executed immediately after PRAGMAs.
   * If `onOpen` throws, the opened handle is closed automatically before rethrowing.
   */
  readonly onOpen?: (db: Database.Database) => void;
}

export function safeCloseCoreSqliteDatabase(db: Database.Database | undefined): void {
  if (!db) return;
  try {
    db.close();
  } catch {
    /* best-effort cleanup of a SQLite handle */
  }
}

function resolveGuardedSqlitePath(
  dbPath: string,
  options: { readonly: boolean; fileMustExist: boolean },
): string {
  if (dbPath === '' || dbPath === ':memory:' || dbPath.startsWith('file:')) {
    return dbPath;
  }
  const dir = path.dirname(dbPath);
  const base = path.basename(dbPath);
  const guardedDir = guardWorkspaceLeak(dir);
  if (guardedDir === dir) {
    return dbPath;
  }
  if (!options.readonly && !options.fileMustExist) {
    fs.mkdirSync(guardedDir, { recursive: true });
  }
  return path.join(guardedDir, base);
}

export function openCoreSqliteDatabase(
  dbPath: string,
  options: OpenCoreSqliteDatabaseOptions = {},
): Database.Database {
  const readonly = options.readonly === true;
  const fileMustExist = options.fileMustExist ?? readonly;
  const rawTimeout = options.busyTimeoutMs === undefined
    ? DEFAULT_CORE_SQLITE_BUSY_TIMEOUT_MS
    : options.busyTimeoutMs;
  const busyTimeoutMs = rawTimeout === null
    ? null
    : Number.isFinite(rawTimeout)
      ? Math.max(0, Math.trunc(rawTimeout))
      : DEFAULT_CORE_SQLITE_BUSY_TIMEOUT_MS;
  const enableWal = !readonly && (options.wal ?? true);
  const effectiveDbPath = resolveGuardedSqlitePath(dbPath, { readonly, fileMustExist });

  let db: Database.Database | undefined;
  try {
    if (options.factory) {
      db = options.factory(effectiveDbPath);
    } else if (readonly) {
      db = new Database(effectiveDbPath, {
        readonly: true,
        fileMustExist,
        ...(busyTimeoutMs !== null ? { timeout: busyTimeoutMs } : {}),
      });
    } else {
      db = new Database(effectiveDbPath, {
        ...(fileMustExist ? { fileMustExist: true } : {}),
        ...(busyTimeoutMs !== null ? { timeout: busyTimeoutMs } : {}),
      });
    }

    // Clean-Slate discipline: prove the trajectory schema baseline BEFORE
    // WAL or DDL can mutate the database file.
    if (options.convergeTrajectorySchema === true && !readonly) {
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
    safeCloseCoreSqliteDatabase(db);
    throw error;
  }
}
