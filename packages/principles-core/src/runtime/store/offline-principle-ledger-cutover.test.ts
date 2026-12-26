import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { cutoverOfflinePrincipleLedger } from './offline-principle-ledger-cutover.js';
import { SqliteConnection } from './sqlite-connection.js';
import { importHybridLedgerIntoSqlite, readSqlitePrincipleLedgerState } from './sqlite-principle-ledger-store.js';
import { parseHybridLedger } from '../principle-tree/ledger-codec.js';
import type { LedgerPrinciple } from '../types/ledger-store.js';

const roots: string[] = [];
const timestamp = '2026-12-26T00:00:00.000Z';
const principle: LedgerPrinciple = {
  id: '11111111-2222-4222-8222-222222222222', version: 2, text:'Respect approved scope.',
  triggerPattern:'write', action:'verify scope', status:'active', priority:'P1', scope:'general',
  evaluability:'deterministic', valueScore:0.7, adherenceRate:0.9, painPreventedCount:2,
  derivedFromPainIds:['pain-1'],ruleIds:[],conflictsWithPrincipleIds:[],createdAt:timestamp,updatedAt:timestamp,
};
function fixture(raw:unknown = {_tree:{principles:{[principle.id]:principle},rules:{},implementations:{},metrics:{},lastUpdated:timestamp}}) {
  const workspace=fs.mkdtempSync(path.join(os.tmpdir(),'pd-offline-cutover-')); roots.push(workspace);
  const source=path.join(workspace,'.state','principle_training_state.json');
  fs.mkdirSync(path.dirname(source));const original=JSON.stringify(raw);fs.writeFileSync(source,original);
  return {workspace,source,original};
}
afterEach(()=>{for(const root of roots.splice(0))fs.rmSync(root,{recursive:true,force:true});});

describe('one-time offline principle ledger cutover',()=>{
  it('dry-run does not create DB or mutate source; confirm verifies and removes only source',()=>{
    const {workspace,source,original}=fixture();
    expect(cutoverOfflinePrincipleLedger(workspace,'dry-run')).toMatchObject({status:'dry_run',principlesCount:1});
    expect(fs.readFileSync(source,'utf8')).toBe(original);
    expect(fs.existsSync(path.join(workspace,'.pd','state.db'))).toBe(false);
    expect(cutoverOfflinePrincipleLedger(workspace,'confirmOffline')).toMatchObject({status:'migrated_and_removed',principlesCount:1});
    expect(fs.existsSync(source)).toBe(false);
    expect(fs.readdirSync(path.dirname(source))).toEqual([]);
    const conn=new SqliteConnection({workspaceDir:workspace,readonly:true});
    try{expect(readSqlitePrincipleLedgerState(conn).ledger.tree.principles[principle.id]).toEqual(principle);}finally{conn.close();}
    expect(cutoverOfflinePrincipleLedger(workspace,'confirmOffline')).toMatchObject({status:'no_json_ledger'});
  });
  it('resumes a committed import with original source still present',()=>{
    const {workspace,source,original}=fixture();const conn=new SqliteConnection(workspace);
    try{importHybridLedgerIntoSqlite(conn,parseHybridLedger(JSON.parse(original)));}finally{conn.close();}
    expect(fs.existsSync(source)).toBe(true);
    const database = path.join(workspace,'.pd','state.db');
    const before = fs.readFileSync(database);
    expect(cutoverOfflinePrincipleLedger(workspace,'dry-run')).toMatchObject({status:'dry_run'});
    expect(fs.readFileSync(database)).toEqual(before);
    expect(fs.readFileSync(source,'utf8')).toBe(original);
    expect(cutoverOfflinePrincipleLedger(workspace,'confirmOffline')).toMatchObject({status:'migrated_and_removed',imported:{status:'already_migrated'}});
    expect(fs.existsSync(source)).toBe(false);
  });
  it('refuses different preexisting SQLite content without deleting original',()=>{
    const {workspace,source,original}=fixture();const conn=new SqliteConnection(workspace);
    const conflicting=parseHybridLedger(JSON.parse(original));conflicting.tree.principles[principle.id]={...principle,text:'Different approved source'};
    try{importHybridLedgerIntoSqlite(conn,conflicting);}finally{conn.close();}
    const database=path.join(workspace,'.pd','state.db');const before=fs.readFileSync(database);
    expect(()=>cutoverOfflinePrincipleLedger(workspace,'dry-run')).toThrow('differs from source');
    expect(fs.readFileSync(database)).toEqual(before);
    expect(fs.readFileSync(source,'utf8')).toBe(original);
    expect(()=>cutoverOfflinePrincipleLedger(workspace,'confirmOffline')).toThrow();
    expect(fs.readFileSync(source,'utf8')).toBe(original);
    const reopened = new SqliteConnection({workspaceDir:workspace,readonly:true});
    try { expect(readSqlitePrincipleLedgerState(reopened).ledger.tree.principles[principle.id]?.text).toBe('Different approved source'); } finally { reopened.close(); }
  });
  it.each(['','   \r\n\t'])('accepts an explicitly empty legacy source %j with empty destination',original=>{
    const {workspace,source}=fixture();fs.writeFileSync(source,original);
    expect(cutoverOfflinePrincipleLedger(workspace,'confirmOffline')).toMatchObject({status:'migrated_and_removed',principlesCount:0});
    expect(fs.existsSync(source)).toBe(false);
  });
  it('never replaces nonempty SQLite with an empty legacy file',()=>{
    const {workspace,source,original}=fixture();const conn=new SqliteConnection(workspace);
    try{importHybridLedgerIntoSqlite(conn,parseHybridLedger(JSON.parse(original)));}finally{conn.close();}
    fs.writeFileSync(source,'  ');
    expect(()=>cutoverOfflinePrincipleLedger(workspace,'confirmOffline')).toThrow();
    expect(fs.readFileSync(source,'utf8')).toBe('  ');
    const reopened=new SqliteConnection({workspaceDir:workspace,readonly:true});
    try{expect(readSqlitePrincipleLedgerState(reopened).ledger.tree.principles[principle.id]).toEqual(principle);}finally{reopened.close();}
  });
  it('rejects an incomplete legacy principle during dry-run before any filesystem database exists', () => {
    const {workspace,source,original}=fixture({_tree:{principles:{[principle.id]:{id:principle.id,text:principle.text}}}});
    expect(()=>cutoverOfflinePrincipleLedger(workspace,'dry-run')).toThrow();
    expect(fs.readFileSync(source,'utf8')).toBe(original);
    expect(fs.readdirSync(workspace)).toEqual(['.state']);
    expect(fs.readdirSync(path.dirname(source))).toEqual([path.basename(source)]);
  });
  it('trials and confirms a valid legacy history extension with exact readback, no preflight files', () => {
    const historical = {_tree:{principles:{[principle.id]:principle},rules:{},implementations:{},metrics:{},lastUpdated:timestamp,extension:{source:'historical owner record',ids:['legacy-1']}}};
    const {workspace,source,original}=fixture(historical);
    expect(cutoverOfflinePrincipleLedger(workspace,'dry-run')).toMatchObject({status:'dry_run',principlesCount:1});
    expect(fs.readFileSync(source,'utf8')).toBe(original);
    expect(fs.readdirSync(workspace)).toEqual(['.state']);
    expect(cutoverOfflinePrincipleLedger(workspace,'confirmOffline')).toMatchObject({status:'migrated_and_removed'});
    const reader=new SqliteConnection({workspaceDir:workspace,readonly:true});
    try { expect(readSqlitePrincipleLedgerState(reader).ledger.tree).toEqual(historical._tree); } finally {reader.close();}
  });
  it('refuses a destination containing only historical extension data', () => {
    const { workspace, source, original } = fixture();
    const conn = new SqliteConnection(workspace);
    try { conn.getDb().prepare("INSERT INTO principle_ledger_meta(key,value,updated_at) VALUES ('historical_projection',?,?)")
      .run(JSON.stringify({ trainingStore: {}, tree: { extension: { preserve: 'owner data' } } }), timestamp);
    } finally { conn.close(); }
    expect(() => cutoverOfflinePrincipleLedger(workspace, 'confirmOffline')).toThrow(/nonempty/);
    expect(fs.readFileSync(source, 'utf8')).toBe(original);
    const reopened = new SqliteConnection({ workspaceDir: workspace, readonly: true });
    try { expect(readSqlitePrincipleLedgerState(reopened).ledger.tree.extension).toEqual({ preserve: 'owner data' }); }
    finally { reopened.close(); }
  });
  it.each([42,{_tree:42},{_tree:{principles:{invalid:'not a principle'}}}])('rejects malformed source %j before DB creation',raw=>{
    const {workspace,source,original}=fixture(raw);
    expect(()=>cutoverOfflinePrincipleLedger(workspace,'confirmOffline')).toThrow();
    expect(fs.readFileSync(source,'utf8')).toBe(original);
    expect(fs.existsSync(path.join(workspace,'.pd','state.db'))).toBe(false);
  });
});
