/**
 * Narrow public subpath entry for `@principles/core/runtime/sqlite-open`
 * (PRI-1360 P3-1).
 *
 * Exposes only the canonical SQLite open/close primitives needed by
 * `@principles/host-runtime/workspace-database` without leaking internal
 * read-only planning helpers (`planReadonlyOpen` / `ReadonlyOpenPlan`).
 */
export {
  DEFAULT_CORE_SQLITE_BUSY_TIMEOUT_MS,
  openCoreSqliteDatabase,
  safeCloseCoreSqliteDatabase,
  type OpenCoreSqliteDatabaseOptions,
} from './store/sqlite-open.js';
