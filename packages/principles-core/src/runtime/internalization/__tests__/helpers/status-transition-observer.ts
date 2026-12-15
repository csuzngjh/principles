/**
 * Status-transition observer (SPEC-PD-FORMAL-VERIFICATION-002 §4.1 M0).
 *
 * Installs a SQLite AFTER UPDATE OF status trigger on the `tasks` table of a
 * disposable workspace state.db, through a SECOND connection to the same file.
 * Because the trigger is a schema object (not a TEMP trigger), it captures
 * writes from EVERY connection and every writer — raw SQL lifecycle writers
 * included — which is exactly what the M0 dynamic census needs. Test scope only.
 */
import type Database from 'better-sqlite3';

export interface ObservedTransition {
  readonly taskId: string;
  readonly fromStatus: string;
  readonly toStatus: string;
}

const LOG_TABLE = '_census_transition_log';
const TRIGGER_NAME = '_census_tasks_status_trg';

export class StatusTransitionObserver {
  private readonly db: Database.Database;

  private constructor(db: Database.Database) {
    this.db = db;
  }

  /**
   * Install the trigger through the given connection. The caller opens the
   * second connection to the workspace state.db (the RuntimeStateManager must
   * already exist, so the db file is present). The type-only import keeps this
   * helper outside the core I/O seam registry; the runtime I/O lives in the
   * importing .test.ts files, which the lint config exempts.
   */
  static install(db: Database.Database): StatusTransitionObserver {
    db.exec(`
      CREATE TABLE IF NOT EXISTS ${LOG_TABLE} (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        task_id TEXT NOT NULL,
        from_status TEXT NOT NULL,
        to_status TEXT NOT NULL
      );
    `);
    db.exec(`
      CREATE TRIGGER IF NOT EXISTS ${TRIGGER_NAME}
      AFTER UPDATE OF status ON tasks
      FOR EACH ROW WHEN OLD.status <> NEW.status
      BEGIN
        INSERT INTO ${LOG_TABLE} (task_id, from_status, to_status)
        VALUES (OLD.task_id, OLD.status, NEW.status);
      END;
    `);
    return new StatusTransitionObserver(db);
  }

  transitions(): ObservedTransition[] {
    const rows = this.db
      .prepare(`SELECT task_id AS taskId, from_status AS fromStatus, to_status AS toStatus FROM ${LOG_TABLE} ORDER BY seq`)
      .all();
    return rows.filter((x): x is ObservedTransition => {
      if (typeof x !== 'object' || x === null) return false;
      const r = x as Record<string, unknown>;
      return typeof r.taskId === 'string' && typeof r.fromStatus === 'string' && typeof r.toStatus === 'string';
    });
  }

  /** Distinct edges observed, in first-appearance order. */
  edges(): { from: string; to: string }[] {
    const seen = new Map<string, { from: string; to: string }>();
    for (const t of this.transitions()) {
      const key = `${t.fromStatus}→${t.toStatus}`;
      if (!seen.has(key)) seen.set(key, { from: t.fromStatus, to: t.toStatus });
    }
    return [...seen.values()];
  }

  reset(): void {
    this.db.prepare(`DELETE FROM ${LOG_TABLE}`).run();
  }

  close(): void {
    this.db.exec(`DROP TRIGGER IF EXISTS ${TRIGGER_NAME}`);
    this.db.exec(`DROP TABLE IF EXISTS ${LOG_TABLE}`);
    this.db.close();
  }
}
