/** Explicit one-time maintenance (004 => 005). Never invoked by normal runtime opens. */
import * as fs from 'node:fs';
import * as path from 'node:path';
import type Database from 'better-sqlite3';
import { getExpectedStateBaselineSql, normalizeSchemaSql, STATE_DB_SCHEMA_VERSION } from './sqlite-connection.js';
import { openCoreSqliteDatabase } from './sqlite-open.js';
import { resolveStateDbPath } from '../storage-paths.js';

// Frozen two changed objects from the released 2.14.6 (90a5d49c) baseline.
// All other baseline objects must be identical to the current strict baseline.
const OLD_TABLE = `CREATE TABLE IF NOT EXISTS mode_declarations (
        sequence INTEGER PRIMARY KEY AUTOINCREMENT,
        record_kind TEXT NOT NULL CHECK (record_kind IN ('declaration','waiver')),
        host_kind TEXT NOT NULL,
        project_workspace_path TEXT NOT NULL,
        host_session_id TEXT NOT NULL CHECK (length(trim(host_session_id)) > 0),
        revision INTEGER NOT NULL CHECK (revision >= 1),
        content_json TEXT NOT NULL,
        content_digest TEXT NOT NULL,
        act_ids_json TEXT,
        scope_json TEXT,
        situation_class TEXT,
        waived_rule_id TEXT,
        cross_check_json TEXT,
        act_registry_version INTEGER NOT NULL,
        actor_kind TEXT NOT NULL CHECK (actor_kind = 'host_agent'),
        recorded_at TEXT NOT NULL,
        UNIQUE (host_kind, project_workspace_path, host_session_id, revision)
      );`;
const OLD_TRIGGER = `CREATE TRIGGER IF NOT EXISTS mode_declarations_no_replace
        BEFORE INSERT ON mode_declarations
        WHEN EXISTS (
          SELECT 1 FROM mode_declarations
          WHERE host_kind = NEW.host_kind
            AND project_workspace_path = NEW.project_workspace_path
            AND host_session_id = NEW.host_session_id
            AND revision = NEW.revision
        )
        BEGIN SELECT RAISE(ABORT, 'mode declaration records are immutable'); END;`;

export type StateSchemaUpgradeKind = 'missing' | 'current' | 'old004' | 'new004';

type SchemaObject = {type: string; name: string; tbl_name: string; sql: string};
function isSchemaObject(row: unknown): row is SchemaObject {
  return row !== null && typeof row === 'object'
    && typeof Reflect.get(row, 'type') === 'string'
    && typeof Reflect.get(row, 'name') === 'string'
    && typeof Reflect.get(row, 'tbl_name') === 'string'
    && typeof Reflect.get(row, 'sql') === 'string';
}
function objects(db: Database.Database): SchemaObject[] {
  const rows = db.prepare("SELECT type, name, tbl_name, sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%'").all();
  return rows.filter(isSchemaObject);
}
function oldBaseline(): Map<string, string> {
  const old = new Map(getExpectedStateBaselineSql());
  // sqlite_master removes IF NOT EXISTS. Apply the same normalization as the strict reader.
  old.set('table:mode_declarations', normalizeSchemaSql(OLD_TABLE.replace(/;$/, '')));
  old.set('trigger:mode_declarations_no_replace', normalizeSchemaSql(OLD_TRIGGER.replace(/;$/, '')));
  return old;
}
function matches(actual: Map<string, string>, expected: ReadonlyMap<string, string>): boolean {
  return [...expected].every(([key, sql]) => actual.get(key) === sql);
}
function classify(db: Database.Database): Exclude<StateSchemaUpgradeKind, 'missing'> {
  const rows = objects(db);
  const actual = new Map(rows.map(row => [`${row.type}:${row.name}`, normalizeSchemaSql(row.sql)]));
  const versionRow = db.prepare('SELECT version FROM schema_version ORDER BY version DESC LIMIT 1').get() as {version: string} | undefined;
  if (versionRow?.version === STATE_DB_SCHEMA_VERSION && matches(actual, getExpectedStateBaselineSql())) return 'current';
  if (versionRow?.version === '004') {
    if (matches(actual, getExpectedStateBaselineSql())) return 'new004';
    if (matches(actual, oldBaseline())) {
      // Do not accidentally destroy additional/custom objects attached to the changed
      // table or rewrite referencing schema when SQLite renames it.
      const known = oldBaseline();
      for (const row of rows) {
        if (!known.has(`${row.type}:${row.name}`) && /\bmode_declarations\b/i.test(row.sql)) {
          throw new Error('Unknown schema object references mode_declarations; state.db preserved.');
        }
      }
      return 'old004';
    }
  }
  throw new Error('Unrecognized state.db baseline; only exact released 004 or current 005 may be upgraded. Source preserved.');
}

export function inspectOfflineStateSchema(workspace: string): StateSchemaUpgradeKind {
  const dbPath = resolveStateDbPath(workspace);
  try { if (!fs.lstatSync(dbPath).isFile()) throw new Error('state.db is not a regular file.'); }
  catch (error) { if ((error as {code?: string}).code === 'ENOENT') return 'missing'; throw error; }
  const db = openCoreSqliteDatabase(dbPath, {readonly: true});
  try { return classify(db); } finally { db.close(); }
}

function upgradeOldTable(db: Database.Database): void {
  const schema = getExpectedStateBaselineSql();
  const requiredSql = (key: string): string => {
    const sql = schema.get(key);
    if (!sql) throw new Error(`Required 005 schema object missing: ${key}`);
    return sql;
  };
  db.exec('ALTER TABLE mode_declarations RENAME TO pd_mode_declarations_004');
  db.exec(requiredSql('table:mode_declarations'));
  db.exec(`INSERT INTO mode_declarations (sequence,record_kind,host_kind,project_workspace_path,host_session_id,revision,content_json,content_digest,act_ids_json,scope_json,situation_class,waived_rule_id,cross_check_json,act_registry_version,actor_kind,recorded_at) SELECT sequence,record_kind,host_kind,project_workspace_path,host_session_id,revision,content_json,content_digest,act_ids_json,scope_json,situation_class,waived_rule_id,cross_check_json,act_registry_version,actor_kind,recorded_at FROM pd_mode_declarations_004`);
  const difference = db.prepare(`SELECT 1 FROM (SELECT sequence,record_kind,host_kind,project_workspace_path,host_session_id,revision,content_json,content_digest,act_ids_json,scope_json,situation_class,waived_rule_id,cross_check_json,act_registry_version,actor_kind,recorded_at FROM pd_mode_declarations_004 EXCEPT SELECT sequence,record_kind,host_kind,project_workspace_path,host_session_id,revision,content_json,content_digest,act_ids_json,scope_json,situation_class,waived_rule_id,cross_check_json,act_registry_version,actor_kind,recorded_at FROM mode_declarations) UNION ALL SELECT 1 FROM (SELECT sequence,record_kind,host_kind,project_workspace_path,host_session_id,revision,content_json,content_digest,act_ids_json,scope_json,situation_class,waived_rule_id,cross_check_json,act_registry_version,actor_kind,recorded_at FROM mode_declarations EXCEPT SELECT sequence,record_kind,host_kind,project_workspace_path,host_session_id,revision,content_json,content_digest,act_ids_json,scope_json,situation_class,waived_rule_id,cross_check_json,act_registry_version,actor_kind,recorded_at FROM pd_mode_declarations_004) LIMIT 1`).get();
  if (difference) throw new Error('State schema upgrade changed historical mode records.');
  // Preserve SQLite's integer high-water mark natively (even above JS safe
  // integer precision). The rename kept its old sqlite_sequence entry.
  db.exec("INSERT INTO sqlite_sequence(name,seq) SELECT 'mode_declarations',seq FROM sqlite_sequence WHERE name='pd_mode_declarations_004' AND NOT EXISTS(SELECT 1 FROM sqlite_sequence WHERE name='mode_declarations')");
  db.exec("UPDATE sqlite_sequence SET seq=max(seq,COALESCE((SELECT seq FROM sqlite_sequence WHERE name='pd_mode_declarations_004'),seq)) WHERE name='mode_declarations'");
  db.exec('DROP TABLE pd_mode_declarations_004');
  for (const name of ['index:idx_mode_declarations_session','trigger:mode_declarations_no_delete','trigger:mode_declarations_no_replace','trigger:mode_declarations_no_update']) db.exec(requiredSql(name));
}

/** The maintenance installer must have verified all writers stopped and retained a
 * recoverable precommit snapshot. The table conversion and version write are one
 * SQLite transaction; there is no runtime fallback, dual write, or legacy reader. */
export function upgradeOfflineStateSchema(workspace: string): StateSchemaUpgradeKind {
  const dbPath = resolveStateDbPath(workspace);
  try { if (!fs.lstatSync(dbPath).isFile()) throw new Error('state.db is not a regular file.'); }
  catch (error) { if ((error as {code?: string}).code === 'ENOENT') return 'missing'; throw error; }
  const db = openCoreSqliteDatabase(dbPath, {wal: false, fileMustExist: true});
  try {
    db.pragma('foreign_keys = ON');
    return db.transaction(() => {
      const kind = classify(db);
      if (kind === 'current') return kind;
      if (kind === 'old004') upgradeOldTable(db);
      db.prepare('INSERT INTO schema_version(version) VALUES (?)').run(STATE_DB_SCHEMA_VERSION);
      if (classify(db) !== 'current') throw new Error('Upgraded state.db baseline was not verified.');
      if (db.pragma('integrity_check', {simple: true}) !== 'ok' || (db.pragma('foreign_key_check') as unknown[]).length) {
        throw new Error('Upgraded state.db integrity verification failed; state.db preserved.');
      }
      return kind;
    }).immediate();
  } finally { db.close(); }
}

/** A temporary SQLite-native rollback snapshot, including committed WAL rows.
 * Only the maintenance installer calls this API, with a unique adjacent path. */
export async function snapshotOfflineStateSchema(workspace: string, snapshot: string): Promise<void> {
  const dbPath = resolveStateDbPath(workspace);
  if (path.dirname(snapshot) !== path.dirname(dbPath) || fs.existsSync(snapshot)) throw new Error('State schema snapshot path invalid or occupied.');
  const db = openCoreSqliteDatabase(dbPath, {readonly: true});
  try {
    const sourceKind = classify(db);
    if (sourceKind !== 'old004' && sourceKind !== 'new004') throw new Error('Expected a released 004 state.db for snapshot.');
    fs.closeSync(fs.openSync(snapshot,'wx',0o600));
    await db.backup(snapshot);
    const backup = openCoreSqliteDatabase(snapshot, {readonly: true});
    try {
      if (classify(backup) !== sourceKind || backup.pragma('integrity_check', {simple: true}) !== 'ok') {
        throw new Error('State schema rollback snapshot could not be verified.');
      }
    } finally { backup.close(); }
  } finally { db.close(); }
}

/** Restore only from the installer-owned temporary snapshot, under the same
 * stopped-writer contract. SQLite's backup transaction includes WAL state. */
export async function restoreOfflineStateSchema(workspace: string, snapshot: string): Promise<void> {
  const dbPath = resolveStateDbPath(workspace);
  if (path.dirname(snapshot) !== path.dirname(dbPath)) throw new Error('State schema snapshot path invalid.');
  if (!fs.lstatSync(snapshot).isFile() || fs.lstatSync(snapshot).isSymbolicLink()) throw new Error('Rollback snapshot is not a regular file.');
  const backup = openCoreSqliteDatabase(snapshot, {readonly: true});
  try {
    const kind = classify(backup);
    if ((kind !== 'old004' && kind !== 'new004') || backup.pragma('integrity_check', {simple: true}) !== 'ok') throw new Error('State schema rollback snapshot invalid.');
    await backup.backup(dbPath);
    if (inspectOfflineStateSchema(workspace) !== kind) throw new Error('Restored state.db baseline could not be verified.');
  } finally { backup.close(); }
}
