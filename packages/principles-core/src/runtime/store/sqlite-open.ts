/**
 * Internal unified SQLite connection helper for @principles/core (PRI-1360).
 *
 * Keeps direct `new Database(...)` calls inside the canonical store boundary
 * (`sqlite-connection.ts` and `sqlite-open.ts`) without expanding the frozen
 * public export surface of `@principles/core`:
 * - Enforces uniform `busy_timeout` (default 5000ms) on both read-write and
 *   read-only opens to prevent transient `SQLITE_BUSY` under WAL contention.
 * - Never mutates `journal_mode` on `readonly: true` connections.
 * - Guarantees half-opened handles are closed if any PRAGMA or `onOpen`
 *   callback throws.
 * - Owns the strict read-only open plan (`planReadonlyOpen`): whether a
 *   database may be opened in place or must be read through a staged snapshot.
 */
import * as fs from 'fs';
import Database from 'better-sqlite3';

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

  let db: Database.Database | undefined;
  try {
    if (readonly) {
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

    if (busyTimeoutMs !== null && !readonly) {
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
