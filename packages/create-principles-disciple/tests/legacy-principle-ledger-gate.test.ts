import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { inspectLegacyLedgerUpgrade } from '../src/installer/legacy-principle-ledger-gate.js';

const roots: string[] = [];
function workspace(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-ledger-upgrade-gate-'));
  roots.push(dir);
  return dir;
}
function writeOldLedger(dir: string, bytes = '{"_tree":{"principles":{}}}'): string {
  const stateDir = path.join(dir, '.state');
  fs.mkdirSync(stateDir);
  const file = path.join(stateDir, 'principle_training_state.json');
  fs.writeFileSync(file, bytes);
  return file;
}
afterEach(() => {
  for (const dir of roots.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('packaged upgrade legacy ledger preflight', () => {
  it('does not affect an ordinary fresh or SQLite-only install', () => {
    const dir = workspace();
    const oldWorkspace = workspace();
    const result = inspectLegacyLedgerUpgrade({ workspaceDir: dir, manifest: { workspaces: [oldWorkspace] }, bindings: [] });
    expect(result).toEqual({ ok: true, workspaces: [dir, oldWorkspace] });
    expect(fs.readdirSync(dir)).toEqual([]);
    expect(fs.readdirSync(oldWorkspace)).toEqual([]);
  });

  it('refuses even when the old ledger belongs to an unselected manifest workspace', () => {
    const requested = workspace();
    const historical = workspace();
    const source = writeOldLedger(historical);
    const before = fs.readFileSync(source);
    const result = inspectLegacyLedgerUpgrade({ workspaceDir: requested, manifest: { workspaces: [historical] }, bindings: [] });
    expect(result).toMatchObject({ ok: false, reason: 'legacy_ledger_writer_quiescence_unavailable', pendingWorkspaces: [historical] });
    expect(fs.readFileSync(source)).toEqual(before);
    expect(fs.readdirSync(requested)).toEqual([]);
    expect(fs.existsSync(path.join(historical, '.pd', 'state.db'))).toBe(false);
  });

  it('discovers a host-bound workspace that was omitted from the manifest and deduplicates it', () => {
    const requested = workspace();
    const host = workspace();
    const source = writeOldLedger(host, '');
    const result = inspectLegacyLedgerUpgrade({
      workspaceDir: requested, manifest: { workspaces: [host] },
      bindings: [{ state: 'bound', workspaceDir: host }, { state: 'unbound', reason: 'not yet installed' }],
    });
    expect(result).toMatchObject({ ok: false, pendingWorkspaces: [host] });
    expect(fs.statSync(source).size).toBe(0);
  });

  it('does not claim success when manifest or binding coverage cannot be verified', () => {
    const result = inspectLegacyLedgerUpgrade({
      workspaceDir: workspace(), manifest: { workspaces: [], warning: 'unreadable' },
      bindings: [{ state: 'unverifiable', reason: 'binding unreadable' }],
    });
    expect(result).toMatchObject({ ok: false, reason: 'legacy_ledger_workspace_scope_unverifiable' });
  });
});

// Native SQLite, not an in-memory migration mock. Scheduler/process signals
// are controlled because this test must never stop a real user's hosts.
import { LegacyLedgerMaintenance, hasLedgerMaintenanceMarker } from '../src/installer/legacy-principle-ledger-gate.js';
import { cutoverOfflinePrincipleLedger } from '../../principles-core/src/runtime/store/offline-principle-ledger-cutover.js';
import { scanLegacyLedgerWriters } from '../src/service-host-provisioning.js';

const canonical = JSON.stringify({ _tree: { principles: {}, rules: {}, implementations: {}, metrics: {}, lastUpdated: '2026-12-26T00:00:00.000Z' } });
function maintenanceFixture() {
  const pdHome = workspace(), historical = workspace();
  const source = writeOldLedger(historical, canonical);
  let enabled = true;
  let writers: number[] = [];
  let failConfirm = false;
  const events: string[] = [];
  const ports = {
    async scheduler(op: 'status' | 'disable' | 'enable') {
      events.push(op);
      if (op === 'disable') enabled = false;
      if (op === 'enable') enabled = true;
      return { ok: true, registered: true, enabled };
    },
    scan() { return { ok: true, writerPids: writers }; },
    migrate(dir: string, mode: 'dry-run' | 'confirmOffline') {
      events.push(mode);
      if (failConfirm && mode === 'confirmOffline') throw new Error('simulated import interruption');
      return cutoverOfflinePrincipleLedger(dir, mode);
    },
  };
  const newMaintenance = () => new LegacyLedgerMaintenance(pdHome, [historical], ports);
  return { pdHome, historical, source, events, newMaintenance, enabled: () => enabled, setWriters: (value: number[]) => { writers = value; }, setFailure: (value: boolean) => { failConfirm = value; } };
}

describe('standalone ledger maintenance lifecycle', () => {
  it('quiesces scheduler, checks native source before commit, migrates only after commit and resumes', async () => {
    const f = maintenanceFixture(); const maintenance = f.newMaintenance();
    await maintenance.prepare();
    expect(f.enabled()).toBe(false);
    maintenance.validateBeforeCommit();
    expect(fs.readFileSync(f.source,'utf8')).toBe(canonical);
    expect(fs.existsSync(path.join(f.historical,'.pd','state.db'))).toBe(false);
    await maintenance.completeAfterCommit();
    expect(fs.existsSync(f.source)).toBe(false);
    expect(fs.existsSync(path.join(f.historical,'.pd','state.db'))).toBe(true);
    expect(f.enabled()).toBe(true);
    expect(hasLedgerMaintenanceMarker(f.pdHome)).toBe(false);
    expect(f.events.indexOf('disable')).toBeLessThan(f.events.indexOf('dry-run'));
    expect(f.events.indexOf('confirmOffline')).toBeLessThan(f.events.indexOf('enable'));
  });
  it('refuses a surviving writer, restores prior scheduler and retains source', async () => {
    const f = maintenanceFixture(); f.setWriters([4321]); const maintenance = f.newMaintenance();
    await expect(maintenance.prepare()).rejects.toThrow('Old writers could not be confirmed stopped');
    await maintenance.restoreScheduler();
    expect(f.enabled()).toBe(true);
    expect(fs.readFileSync(f.source,'utf8')).toBe(canonical);
    expect(f.events).not.toContain('confirmOffline');
  });
  it('precommit failure restores scheduler and preserves the JSON unchanged', async () => {
    const f = maintenanceFixture(); const maintenance = f.newMaintenance();
    await maintenance.prepare(); maintenance.validateBeforeCommit();
    await maintenance.restoreScheduler();
    expect(f.enabled()).toBe(true);
    expect(fs.readFileSync(f.source,'utf8')).toBe(canonical);
    expect(hasLedgerMaintenanceMarker(f.pdHome)).toBe(false);
  });
  it('postcommit interruption keeps scheduler disabled and source intact; retry safely finishes forward', async () => {
    const f = maintenanceFixture(); const maintenance = f.newMaintenance();
    await maintenance.prepare(); maintenance.validateBeforeCommit(); f.setFailure(true);
    await expect(maintenance.completeAfterCommit()).rejects.toThrow('simulated import interruption');
    expect(maintenance.committed).toBe(true);
    expect(f.enabled()).toBe(false);
    expect(fs.readFileSync(f.source,'utf8')).toBe(canonical);
    expect(hasLedgerMaintenanceMarker(f.pdHome)).toBe(true);
    f.setFailure(false); const retry = f.newMaintenance();
    await retry.prepare(); retry.validateBeforeCommit(); await retry.completeAfterCommit();
    expect(fs.existsSync(f.source)).toBe(false);
    expect(f.enabled()).toBe(true);
    expect(hasLedgerMaintenanceMarker(f.pdHome)).toBe(false);
  });
  it('detects host and MCP/scheduler processes, not only historical workers', () => {
    const rows = [
      {pid:1,argv:['node','installer.js'],commandLine:'node installer.js'},
      {pid:2,argv:['C:/Applications/Codex.exe'],commandLine:'Codex'},
      {pid:3,argv:['node','C:/Users/example/.pd/runtime/pd-mcp-server/dist/index.js'],commandLine:'MCP'},
      {pid:4,argv:['node','C:/Users/example/.pd/runtime/pd-cli/dist/index.js','service','run-once'],commandLine:'scheduler'},
      {pid:5,argv:['node','/tmp/ordinary.js'],commandLine:'ordinary'},
      {pid:6,argv:['CodeBuddy.exe'],commandLine:'CodeBuddy'},
    ];
    expect(scanLegacyLedgerWriters({rows: () => rows, selfPid:1})).toEqual({ok:true,writerPids:[2,3,4,6]});
  });
});

import {SqliteConnection} from '../../principles-core/src/runtime/store/sqlite-connection.js';
import * as schemaUpgrade from '../../principles-core/src/runtime/store/offline-state-schema-upgrade.js';

function multiWorkspaceFixture() {
  const pdHome=workspace(), workspaces=[workspace(),workspace(),workspace()];
  const sources=workspaces.map(w => writeOldLedger(w,canonical));
  for (const w of workspaces) {
    const c=new SqliteConnection(w);const db=c.getDb();
    db.exec("UPDATE schema_version SET version='004'; CREATE TABLE migration_fixture(id INTEGER PRIMARY KEY, value TEXT); INSERT INTO migration_fixture VALUES(1,'retained');");
    c.close();
  }
  let enabled=true, failConfirm=false;
  const ports={
    async scheduler(op: 'status'|'disable'|'enable') {
      if(op==='disable') enabled=false;
      if(op==='enable') enabled=true;
      return {ok:true,registered:true,enabled};
    },
    scan(){return {ok:true,writerPids:[]};},
    migrate(w:string,mode:'dry-run'|'confirmOffline') {
      if(failConfirm && mode==='confirmOffline' && w===workspaces[1]) throw new Error('fixture cutover failure');
      return cutoverOfflinePrincipleLedger(w,mode);
    },
  };
  return {pdHome,workspaces,sources, make:()=>new LegacyLedgerMaintenance(pdHome,workspaces,{...ports,schemaWorkspaces:workspaces}), enabled:()=>enabled, failConfirm:()=>{failConfirm=true;}, recover:()=>{failConfirm=false;}};
}
describe('schema-to-ledger standalone multi-workspace migration',()=>{
  it('discovers existing 004 even with no JSON and no manual repair',()=>{
    const w=workspace(); const c=new SqliteConnection(w); c.getDb().exec("UPDATE schema_version SET version='004'");c.close();
    expect(inspectLegacyLedgerUpgrade({workspaceDir:w,manifest:{workspaces:[]},bindings:[]})).toMatchObject({ok:false,pendingWorkspaces:[],workspaces:[w],scopeVerified:true});
  });
  it('updates all existing state DBs before JSON cutover; keeps JSON through verified runtime commit',async()=>{
    const f=multiWorkspaceFixture(), m=f.make(); await m.prepare();
    await m.stageSchema(f.workspaces,schemaUpgrade);
    for(const w of f.workspaces) expect(schemaUpgrade.inspectOfflineStateSchema(w)).toBe('current');
    m.validateBeforeCommit();
    for(const source of f.sources) expect(fs.readFileSync(source,'utf8')).toBe(canonical);
    expect(f.enabled()).toBe(false);
    m.markCommitIntent(); await m.completeAfterCommit();
    for(const w of f.workspaces) {
      expect(fs.readdirSync(path.join(w,'.pd')).filter(n=>n.startsWith('state.db.upgrade-004-'))).toEqual([]);
      const c=new SqliteConnection(w);expect(c.getDb().prepare('SELECT value FROM migration_fixture').get()).toEqual({value:'retained'});c.close();
    }
    expect(f.sources.every(source=>!fs.existsSync(source))).toBe(true);expect(f.enabled()).toBe(true);
  });
  it('restores all three prior DBs if second schema migration fails and can retry',async()=>{
    const f=multiWorkspaceFixture(), m=f.make();await m.prepare();
    await expect(m.stageSchema(f.workspaces,{...schemaUpgrade,upgradeOfflineStateSchema(w:string){
      if(w===f.workspaces[1])throw new Error('fixture second workspace failure');
      return schemaUpgrade.upgradeOfflineStateSchema(w);
    }})).rejects.toThrow('fixture second workspace failure');
    expect(schemaUpgrade.inspectOfflineStateSchema(f.workspaces[0]!)).toBe('current');
    expect(f.enabled()).toBe(false);
    await m.rollbackSchema();await m.restoreScheduler();
    for(const w of f.workspaces) {
      expect(schemaUpgrade.inspectOfflineStateSchema(w)).toBe('new004');
      expect(fs.readdirSync(path.join(w,'.pd')).filter(n=>n.startsWith('state.db.upgrade-004-'))).toEqual([]);
    }
    expect(f.sources.every(source=>fs.existsSync(source))).toBe(true);expect(f.enabled()).toBe(true);
    const retry=f.make();await retry.prepare();await retry.stageSchema(f.workspaces,schemaUpgrade);retry.validateBeforeCommit();retry.markCommitIntent();await retry.completeAfterCommit();
    expect(f.sources.every(source=>!fs.existsSync(source))).toBe(true);
  });
  it('never restores old schema on a postcommit cutover failure; forward retry finishes',async()=>{
    const f=multiWorkspaceFixture(), m=f.make();await m.prepare();await m.stageSchema(f.workspaces,schemaUpgrade);m.validateBeforeCommit();m.markCommitIntent();f.failConfirm();
    await expect(m.completeAfterCommit()).rejects.toThrow('fixture cutover failure');
    expect(m.committed).toBe(true);expect(f.enabled()).toBe(false);
    for(const w of f.workspaces) expect(schemaUpgrade.inspectOfflineStateSchema(w)).toBe('current');
    expect(fs.existsSync(f.sources[1]!)).toBe(true);f.recover();
    const retry=f.make();await retry.prepare();await retry.stageSchema(f.workspaces,schemaUpgrade);retry.validateBeforeCommit();retry.markCommitIntent();await retry.completeAfterCommit();
    expect(f.sources.every(source=>!fs.existsSync(source))).toBe(true);expect(f.enabled()).toBe(true);
  });
});
