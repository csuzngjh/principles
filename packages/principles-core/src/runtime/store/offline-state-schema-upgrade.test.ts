import {afterEach, describe, expect, it} from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import {SqliteConnection, getExpectedStateBaselineSql} from './sqlite-connection.js';
import {inspectOfflineStateSchema, upgradeOfflineStateSchema, snapshotOfflineStateSchema, restoreOfflineStateSchema} from './offline-state-schema-upgrade.js';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) fs.rmSync(dir, {recursive: true, force: true}); });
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
function seeded(kind: 'old004'|'new004'|'current'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-schema-upgrade-')); dirs.push(dir);
  const c = new SqliteConnection(dir); const db = c.getDb();
  if (kind !== 'current') db.exec("UPDATE schema_version SET version='004'");
  if (kind === 'old004') {
    db.exec('DROP TABLE mode_declarations');
    db.exec(OLD_TABLE);
    const baseline = getExpectedStateBaselineSql();
    for (const name of ['index:idx_mode_declarations_session','trigger:mode_declarations_no_delete','trigger:mode_declarations_no_update']) { const sql=baseline.get(name); if(!sql)throw new Error(`Missing fixture ${name}`); db.exec(sql); }
    db.exec(OLD_TRIGGER);
  }
  db.exec("INSERT INTO mode_declarations(sequence,record_kind,host_kind,project_workspace_path,host_session_id,revision,content_json,content_digest,act_registry_version,actor_kind,recorded_at) VALUES (5,'declaration','codex','project','session',1,'{}','abc',1,'host_agent','2026-12-01T00:00:00Z'); UPDATE sqlite_sequence SET seq=100 WHERE name='mode_declarations';");
  db.exec("CREATE TABLE additional_legacy_data(id INTEGER PRIMARY KEY, value TEXT); INSERT INTO additional_legacy_data VALUES (17,'preserve me')");
  c.close();
  return dir;
}
function dbPath(workspace: string): string {return path.join(workspace,'.pd','state.db');}
function rows(workspace: string): {mode: unknown; data: unknown; seq: unknown; versions: unknown} {
  const db = new Database(dbPath(workspace), {readonly:true});
  try { return {
    mode: db.prepare('SELECT * FROM mode_declarations').all(), data: db.prepare('SELECT * FROM additional_legacy_data').all(),
    seq: db.prepare("SELECT seq FROM sqlite_sequence WHERE name='mode_declarations'").get(),
    versions: db.prepare('SELECT version FROM schema_version ORDER BY version').all(),
  }; } finally { db.close(); }
}
describe('released 004 to strict 005 native upgrade', () => {
  it('converts exactly old table + trigger, retains historical row, sequence and unrelated tables', () => {
    const ws = seeded('old004'); const before = rows(ws);
    expect(inspectOfflineStateSchema(ws)).toBe('old004');
    expect(() => new SqliteConnection(ws).getDb()).toThrow(/schema baseline is incompatible/);
    expect(upgradeOfflineStateSchema(ws)).toBe('old004');
    expect(inspectOfflineStateSchema(ws)).toBe('current');
    const after = rows(ws);
    expect(after.mode).toEqual((before.mode as object[]).map(row=>({...row, source_invocation_key:null,source_request_digest:null})));
    expect(after.data).toEqual(before.data);
    expect(after.seq).toEqual({seq:100});
    expect(after.versions).toEqual([{version:'004'},{version:'005'}]);
    const c=new SqliteConnection(ws); expect(c.getSchemaVersion()).toBe('005'); c.close();
    expect(upgradeOfflineStateSchema(ws)).toBe('current'); expect(rows(ws)).toEqual(after);
  });
  it('only appends version for an already-correct 2.14.7 schema', () => {
    const ws=seeded('new004'); const before=rows(ws);
    expect(upgradeOfflineStateSchema(ws)).toBe('new004');
    expect(rows(ws)).toEqual({...before,versions:[{version:'004'},{version:'005'}]});
  });
  it('rejects an unknown drift instead of changing the database', () => {
    const ws=seeded('old004'); const db=new Database(dbPath(ws)); db.exec('DROP INDEX idx_mode_declarations_session'); db.close();
    const before=fs.readFileSync(dbPath(ws));
    expect(()=>upgradeOfflineStateSchema(ws)).toThrow(/Unrecognized state.db/);
    expect(fs.readFileSync(dbPath(ws))).toEqual(before);
  });
  it('restores the actual old snapshot and can retry', async () => {
    const ws=seeded('old004'); const before=rows(ws); const snap=path.join(ws,'.pd','fixture.snapshot');
    await snapshotOfflineStateSchema(ws,snap);
    upgradeOfflineStateSchema(ws);
    await restoreOfflineStateSchema(ws,snap);
    expect(inspectOfflineStateSchema(ws)).toBe('old004'); expect(rows(ws)).toEqual(before);
    upgradeOfflineStateSchema(ws); expect(inspectOfflineStateSchema(ws)).toBe('current');
  });
  it('never initializes absent state by maintenance', () => {
    const ws=fs.mkdtempSync(path.join(os.tmpdir(),'pd-state-missing-')); dirs.push(ws);
    expect(upgradeOfflineStateSchema(ws)).toBe('missing');
    expect(fs.readdirSync(ws)).toEqual([]);
  });
});
