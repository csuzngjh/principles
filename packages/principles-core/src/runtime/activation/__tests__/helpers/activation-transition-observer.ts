/**
 * Activation & Approval transition observer (SPEC-PD-FORMAL-VERIFICATION-003 §4.1 M0).
 *
 * Installs schema-level SQLite AFTER INSERT / AFTER UPDATE triggers on the 4
 * mutable governance tables (`activations`, `activation_control_states`,
 * `global_rulecode_pauses`, `approvals`) of a disposable workspace state.db.
 * Captures every write from every connection and writer — raw SQL included.
 * Test scope only.
 */
import type Database from 'better-sqlite3';

export interface ObservedActivationEvent {
  readonly seq: number;
  readonly tableName: 'activations' | 'activation_control_states' | 'global_rulecode_pauses' | 'approvals';
  readonly op: 'INSERT' | 'UPDATE';
  readonly entityId: string;
  readonly fromState: string;
  readonly toState: string;
}

const LOG_TABLE = '_census_activation_log';

export class ActivationTransitionObserver {
  private readonly db: Database.Database;

  private constructor(db: Database.Database) {
    this.db = db;
  }

  static install(db: Database.Database): ActivationTransitionObserver {
    db.exec(`
      CREATE TABLE IF NOT EXISTS ${LOG_TABLE} (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        table_name TEXT NOT NULL,
        op TEXT NOT NULL,
        entity_id TEXT NOT NULL,
        from_state TEXT NOT NULL,
        to_state TEXT NOT NULL
      );

      CREATE TRIGGER IF NOT EXISTS _census_activations_ins
      AFTER INSERT ON activations
      BEGIN
        INSERT INTO ${LOG_TABLE} (table_name, op, entity_id, from_state, to_state)
        VALUES (
          'activations',
          'INSERT',
          NEW.activation_id,
          '∅',
          NEW.channel || ':' || NEW.action || ':' || CASE WHEN NEW.deactivated_at IS NULL THEN 'active' ELSE 'deactivated' END
        );
      END;

      CREATE TRIGGER IF NOT EXISTS _census_activations_upd
      AFTER UPDATE ON activations
      WHEN OLD.action <> NEW.action
        OR IFNULL(OLD.deactivated_at, '') <> IFNULL(NEW.deactivated_at, '')
        OR IFNULL(OLD.promoted_at, '') <> IFNULL(NEW.promoted_at, '')
      BEGIN
        INSERT INTO ${LOG_TABLE} (table_name, op, entity_id, from_state, to_state)
        VALUES (
          'activations',
          'UPDATE',
          NEW.activation_id,
          OLD.channel || ':' || OLD.action || ':' || CASE WHEN OLD.deactivated_at IS NULL THEN 'active' ELSE 'deactivated' END,
          NEW.channel || ':' || NEW.action || ':' || CASE WHEN NEW.deactivated_at IS NULL THEN 'active' ELSE 'deactivated' END
        );
      END;

      CREATE TRIGGER IF NOT EXISTS _census_control_ins
      AFTER INSERT ON activation_control_states
      BEGIN
        INSERT INTO ${LOG_TABLE} (table_name, op, entity_id, from_state, to_state)
        VALUES ('activation_control_states', 'INSERT', NEW.activation_id, '∅', NEW.enforcement || '@v' || NEW.version);
      END;

      CREATE TRIGGER IF NOT EXISTS _census_control_upd
      AFTER UPDATE ON activation_control_states
      WHEN OLD.enforcement <> NEW.enforcement OR OLD.version <> NEW.version
      BEGIN
        INSERT INTO ${LOG_TABLE} (table_name, op, entity_id, from_state, to_state)
        VALUES ('activation_control_states', 'UPDATE', NEW.activation_id, OLD.enforcement || '@v' || OLD.version, NEW.enforcement || '@v' || NEW.version);
      END;

      CREATE TRIGGER IF NOT EXISTS _census_pause_ins
      AFTER INSERT ON global_rulecode_pauses
      BEGIN
        INSERT INTO ${LOG_TABLE} (table_name, op, entity_id, from_state, to_state)
        VALUES ('global_rulecode_pauses', 'INSERT', NEW.pause_id, '∅', NEW.status || '@v' || NEW.version);
      END;

      CREATE TRIGGER IF NOT EXISTS _census_pause_upd
      AFTER UPDATE ON global_rulecode_pauses
      WHEN OLD.status <> NEW.status OR OLD.version <> NEW.version
      BEGIN
        INSERT INTO ${LOG_TABLE} (table_name, op, entity_id, from_state, to_state)
        VALUES ('global_rulecode_pauses', 'UPDATE', NEW.pause_id, OLD.status || '@v' || OLD.version, NEW.status || '@v' || NEW.version);
      END;

      CREATE TRIGGER IF NOT EXISTS _census_approvals_ins
      AFTER INSERT ON approvals
      BEGIN
        INSERT INTO ${LOG_TABLE} (table_name, op, entity_id, from_state, to_state)
        VALUES ('approvals', 'INSERT', NEW.approval_id, '∅', NEW.status);
      END;

      CREATE TRIGGER IF NOT EXISTS _census_approvals_upd
      AFTER UPDATE OF status ON approvals
      WHEN OLD.status <> NEW.status
      BEGIN
        INSERT INTO ${LOG_TABLE} (table_name, op, entity_id, from_state, to_state)
        VALUES ('approvals', 'UPDATE', NEW.approval_id, OLD.status, NEW.status);
      END;
    `);
    return new ActivationTransitionObserver(db);
  }

  events(): ObservedActivationEvent[] {
    const rows = this.db
      .prepare(`SELECT seq, table_name AS tableName, op, entity_id AS entityId, from_state AS fromState, to_state AS toState FROM ${LOG_TABLE} ORDER BY seq`)
      .all();
    return rows as ObservedActivationEvent[];
  }

  distinctEdges(): string[] {
    const seen = new Set<string>();
    for (const e of this.events()) {
      seen.add(`[${e.tableName}/${e.op}] ${e.fromState} → ${e.toState}`);
    }
    return [...seen];
  }

  reset(): void {
    this.db.prepare(`DELETE FROM ${LOG_TABLE}`).run();
  }
}
