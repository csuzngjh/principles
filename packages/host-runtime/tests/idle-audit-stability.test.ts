import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {fileURLToPath} from 'node:url';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { applyTrajectorySchemaBase } from '@principles/core/runtime';
import { addPrincipleToLedger } from '@principles/core/principle-tree-ledger';
import { resolveTrajectoryDbPath } from '@principles/core/runtime/storage-paths';
import { recordConversationIngestionConsent } from '../src/conversation-ingestion/consent.js';
import {ensureGovernanceSchema} from '../src/governance-observation-store.js';
import { createIdleTurnAuditor } from '../src/idle-turn-auditor.js';
import {recordIdleAuditTurnCompleted,runIdleTurnAuditCycle,summarizeIdleTurnAuditEffectiveness, type IdleAuditSessionCandidate} from '../src/idle-turn-audit.js';

const tempDirs: string[] = [];

function createWorkspace(nativeLedger = false): { workspaceDir: string; stateDir: string; trajectoryDbPath: string; stateDbPath: string } {
  const workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-idle-audit-'));
  tempDirs.push(workspaceDir);
  const stateDir = path.join(workspaceDir, '.pd');
  fs.mkdirSync(path.join(stateDir), { recursive: true });
  fs.mkdirSync(path.join(workspaceDir, '.state', 'logs'), { recursive: true });

  const trajectoryDbPath = resolveTrajectoryDbPath(workspaceDir);
  fs.mkdirSync(path.dirname(trajectoryDbPath), { recursive: true });
  const tdb = new Database(trajectoryDbPath);
  try {
    applyTrajectorySchemaBase(tdb);
    tdb.exec(`
      CREATE TABLE IF NOT EXISTS governance_observations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        host_kind TEXT NOT NULL,
        rollout_identity TEXT NOT NULL,
        root_session_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        retention_class TEXT NOT NULL DEFAULT 'operational',
        observed_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS governance_signal_admissions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        host_kind TEXT NOT NULL,
        logical_observation_key TEXT NOT NULL UNIQUE,
        rollout_identity TEXT NOT NULL,
        root_session_id TEXT NOT NULL,
        signal_kind TEXT NOT NULL,
        decision TEXT NOT NULL,
        canonical_pain_id TEXT,
        diagnostician_task_id TEXT,
        rule_version INTEGER,
        reason TEXT,
        task_payload_json TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);
  } finally {
    tdb.close();
  }

  const stateDbPath = path.join(stateDir, 'state.db');
  // The production ledger writer bootstraps the full current SQLite schema.
  // Keep the minimal legacy read fixtures for the other tests.
  if (nativeLedger) return { workspaceDir, stateDir, trajectoryDbPath, stateDbPath };
  const sdb = new Database(stateDbPath);
  try {
    sdb.exec(`
      CREATE TABLE IF NOT EXISTS pi_artifacts (
        artifact_id TEXT PRIMARY KEY,
        source_principle_id TEXT,
        content_json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS activations (
        activation_id TEXT PRIMARY KEY,
        artifact_id TEXT NOT NULL,
        activated_at TEXT NOT NULL,
        deactivated_at TEXT
      );
    `);
  } finally {
    sdb.close();
  }

  return { workspaceDir, stateDir, trajectoryDbPath, stateDbPath };
}

function writeInjectionEvent(params: {
  workspaceDir: string;
  hostKind: 'codex' | 'workbuddy' | 'openclaw';
  sessionId: string;
  principleIds: string[];
  activationIds: string[];
  artifactIds: string[];
  eventId?: string;
}): void {
  const logFile = path.join(params.workspaceDir, '.state', 'logs', 'events_2026-12-03.jsonl');
  const line = JSON.stringify({
    type: 'runtime_v2_prompt_activations_injected',
    ts: '2026-12-03T10:00:00.000Z',
    sessionId: params.sessionId,
    data: {
      workspaceDir: params.workspaceDir,
      sessionId: params.sessionId,
      hostKind: params.hostKind,
      principleIds: params.principleIds,
      activationIds: params.activationIds,
      artifactIds: params.artifactIds,
      runId: 'run-1',
      eventId: params.eventId ?? 'ev-1',
    },
  });
  fs.appendFileSync(logFile, `${line}\n`, 'utf8');
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
function seedOpenClawSession(
  workspaceDir: string,
  trajectoryDbPath: string,
  sessionId: string,
  completedAt: string,
): void {
  const db = new Database(trajectoryDbPath);
  try {
    const insert = db.prepare(
      'INSERT INTO user_turns (session_id, turn_index, raw_text, created_at) VALUES (?, ?, ?, ?)',
    );
    for (let i = 1; i <= 5; i += 1) {
      insert.run(sessionId, i, `user turn ${i}`, `2026-12-03T10:0${i}:00.000Z`);
    }
  } finally {
    db.close();
  }
  recordIdleAuditTurnCompleted({
    workspaceDir,
    hostKind: 'openclaw',
    sessionId,
    turnEndSource: 'agent_end',
    completedAt: new Date(completedAt),
    hasActiveRun: false,
  });
}

function grantOpenClawConsent(workspaceDir: string): void {
  expect(
    recordConversationIngestionConsent(workspaceDir, 'openclaw', {
      decision: 'granted',
      decidedVia: 'pd_console',
      disclosureVersion: 'oc-v1',
    }).ok,
  ).toBe(true);
}

import type { FetchFunction } from '@earendil-works/pi-ai';
const fixtureNow = new Date('2026-12-03T11:00:00.000Z');
const fakeProfile = { provider:'sensenova', model:'deepseek-v4.1-flash', apiKeyEnv:'S5A_OFFLINE_DUMMY_KEY', timeoutMs:5_000,baseUrl:'https://s5a.invalid/v1' };
const wire=vi.hoisted(()=>({fetch:null as FetchFunction|null}));
vi.mock('@principles/core/runtime',async importActual=>{
  const actual=await importActual<typeof import('@principles/core/runtime')>();
  const proto=actual.PiAiRuntimeAdapter.prototype as unknown as {
    fetchForApi: (api: string | undefined) => FetchFunction;
  };
  const origFetchForApi=proto.fetchForApi;
  proto.fetchForApi=function(this:{config:{fetch?:FetchFunction}},api:string|undefined):FetchFunction{
    const prevConfig=this.config;
    if(wire.fetch){
      this.config={
        ...prevConfig,
        fetch:(input,init)=>{
          if(!wire.fetch)throw new Error('test wire unavailable');
          return wire.fetch(input,init);
        },
      };
    }
    try{
      return origFetchForApi.call(this,api);
    }finally{
      this.config=prevConfig;
    }
  };
  return actual;
});
function seedRealAudit(session='audit-1') {
  const w=createWorkspace(true);
  grantOpenClawConsent(w.workspaceDir);
  seedOpenClawSession(w.workspaceDir,w.trajectoryDbPath,session,'2026-12-03T10:10:00.000Z');
  addPrincipleToLedger(path.join(w.workspaceDir,'.state'), {
    id:'p-test',version:1,text:'Check before editing',triggerPattern:'edit',action:'check first',status:'active',priority:'P1',scope:'general',evaluability:'manual_only',valueScore:0.5,adherenceRate:0.8,painPreventedCount:0,derivedFromPainIds:[],ruleIds:[],conflictsWithPrincipleIds:[],createdAt:'2026-12-03T10:00:00.000Z',updatedAt:'2026-12-03T10:00:00.000Z',
  });
  writeInjectionEvent({workspaceDir:w.workspaceDir,hostKind:'openclaw',sessionId:session,principleIds:['p-test'],activationIds:['act-1'],artifactIds:['art-1']});
  return w;
}
function sse(result:unknown) { return sseText(JSON.stringify(result), 'stop'); }
function sseText(content: string, finish: string | null) {
  const chunks = [{choices:[{index:0,delta:{role:'assistant',content:''},finish_reason:null}]},{choices:[{index:0,delta:{content},finish_reason:null}]},{choices:[{index:0,delta:{},finish_reason:finish}]}];
  return new Response(chunks.map(c=>'data: '+JSON.stringify(c)+'\n\n').join('')+'data: [DONE]\n\n',{headers:{'content-type':'text/event-stream'}});
}
function readCounts(w:{trajectoryDbPath:string}) {
  const db=new Database(w.trajectoryDbPath,{readonly:true});
  try {return {budget:db.prepare('SELECT COALESCE(sum(used_count),0) FROM idle_audit_daily_budgets').pluck().get(),outcome:db.prepare('SELECT outcome FROM idle_audit_outcomes ORDER BY outcome').pluck().all(),verdicts:db.prepare('SELECT count(*) FROM idle_audit_principle_verdicts').pluck().get()}} finally{db.close()}
}
function mockWireAuditor(w:{workspaceDir:string},fetch:FetchFunction,timeoutMs=5000) {
  process.env.S5A_OFFLINE_DUMMY_KEY='offline-test-only';
  wire.fetch=fetch;
  return createIdleTurnAuditor(fakeProfile,w.workspaceDir,{timeoutMs});
}
describe('S5a stable idle audit on actual shared cycle and SQLite',()=>{
  it('pre-call unreadable injection logs do not consume a daily slot',async()=>{
    const w=seedRealAudit();
    fs.mkdirSync(path.join(w.workspaceDir,'.state','logs','events_9999.jsonl'));
    let sends=0;
    const auditor=mockWireAuditor(w,async()=>{sends++;return sse({judgments:[]})});
    const report=await runIdleTurnAuditCycle({workspaceDir:w.workspaceDir,now:fixtureNow,auditor});
    const counts=readCounts(w);
    expect(sends).toBe(0);expect(counts.budget).toBe(0);expect(report).toMatchObject({budgetReserved:false,adapterStarts:0,transportAttempts:0,executionStage:'preflight'});expect(report.skippedReason).toContain('injection_log_read_error');
  });

  it('actual Intent read_error records local stage, no budget or fake hash-changed verdict',async()=>{
    const w=seedRealAudit();
    fs.mkdirSync(path.join(w.workspaceDir,'.principles','INTENT.md'),{recursive:true});
    fs.mkdirSync(path.join(w.workspaceDir,'.principles','INTENT.zh-CN.md'),{recursive:true});
    const log=path.join(w.workspaceDir,'.state','logs','events_2026-12-03.jsonl');
    const e=JSON.parse(fs.readFileSync(log,'utf8'));
    e.data.principleIds=[]; e.data.activationIds=[];e.data.artifactIds=[];e.data.intentInjected=true; e.data.intentDocHash='fixture-intent-hash';
    fs.writeFileSync(log,JSON.stringify(e)+'\n');
    let sends=0;const auditor=mockWireAuditor(w,async()=>{sends++;return sse({judgments:[]})});
    const report=await runIdleTurnAuditCycle({workspaceDir:w.workspaceDir,now:fixtureNow,auditor});
    const counts=readCounts(w);
    const db=new Database(w.trajectoryDbPath,{readonly:true});
    const reasons=db.prepare('SELECT verdict,reason_code FROM idle_audit_intent_verdicts').all();db.close();
    expect(sends).toBe(0); expect(counts.budget).toBe(0);expect(reasons).toEqual([]);expect(report.skippedReason).toBe('intent_read_error');
  });
  it('actual provider 404 and invalid output become separate or generic labels',async()=>{
    for (const [label,wire] of [
      ['404',async()=>new Response(JSON.stringify({error:{message:'model not found',code:'model_not_found'}}),{status:404,headers:{'content-type':'application/json'}})],
      ['invalid',async()=>sse({unexpected:true})],
    ] as const){
      const w=seedRealAudit();let sends=0;
      const auditor=mockWireAuditor(w,async()=>{sends++;return wire()});
      const report=await runIdleTurnAuditCycle({workspaceDir:w.workspaceDir,now:fixtureNow,auditor});
      expect(sends).toBeGreaterThan(0);expect(report).toMatchObject({budgetReserved:true,adapterStarts:1,transportAttempts:sends,skippedReason:label==='404'?'model_unavailable':'invalid_output'});
    }
  });
  it.each([
    ['stop', 'not JSON'], ['stop', ''], ['length', '{"unfinished":'], ['length', ''],
  ] as const)('persists invalid_output as completed after one terminal %s response (%j)', async (finish, content) => {
    const w = seedRealAudit();
    const fetch = vi.fn(async () => sseText(content, finish));
    const auditor = mockWireAuditor(w, fetch);
    const run = () => runIdleTurnAuditCycle({workspaceDir:w.workspaceDir,now:fixtureNow,auditor});
    expect(await run()).toMatchObject({executionStage:'completed',skippedReason:'invalid_output',transportAttempts:1,adapterStarts:1,budgetReservations:1,effectiveJudgmentSessions:0});
    expect((await run()).budgetReserved).toBe(false);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(readCounts(w)).toEqual({budget:1,outcome:['invalid_output'],verdicts:0});
    const db = new Database(w.trajectoryDbPath,{readonly:true});
    try {
      expect(db.prepare('SELECT execution_stage FROM idle_audit_outcomes').pluck().get()).toBe('completed');
    } finally { db.close(); }
  });
  it.each([null,'network_error','unexpected_finish'])('partial text without a normal finish (%s) does not prove completion', async finish => {
    const w=seedRealAudit();
    const auditor=mockWireAuditor(w,async()=>sseText('partial answer',finish));
    const report=await runIdleTurnAuditCycle({workspaceDir:w.workspaceDir,now:fixtureNow,auditor});
    expect(report).toMatchObject({executionStage:'completion_unconfirmed',effectiveJudgmentSessions:0});
  });
  it('a prior ambiguous dispatch is not cleared by the final terminal invalid response',async()=>{
    const w=seedRealAudit();
    const fetch=vi.fn(async()=>sseText('not JSON','stop'));
    fetch.mockImplementationOnce(async()=>new Response('upstream failed',{status:502,headers:{'retry-after':'0'}}));
    const auditor=mockWireAuditor(w,fetch);
    const r=await runIdleTurnAuditCycle({workspaceDir:w.workspaceDir,now:fixtureNow,auditor});
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(r).toMatchObject({executionStage:'completion_unconfirmed',skippedReason:'invalid_output',budgetReservations:1,adapterStarts:1,transportAttempts:2,effectiveJudgmentSessions:0});
  });
  it.each([false, true])('profile failover wrapper preserves terminal proof only for a single dispatch (earlier failed: %s)', async earlierFailed => {
    const w=seedRealAudit();
    const fetch=vi.fn(async()=>sseText('bad JSON','stop'));
    if (earlierFailed) fetch.mockImplementationOnce(async()=>sseText('','network_error'));
    wire.fetch=fetch;
    vi.stubEnv(fakeProfile.apiKeyEnv,'offline-test-only');
    try {
      const auditor=createIdleTurnAuditor({...fakeProfile,runtimeProfileId:'primary',fallbackProfiles:[{
        ...fakeProfile,runtimeProfileId:'backup',baseUrl:'https://s5a-backup.invalid/v1',
      }]},w.workspaceDir);
      const result=await runIdleTurnAuditCycle({workspaceDir:w.workspaceDir,now:fixtureNow,auditor});
      expect(result).toMatchObject({executionStage:earlierFailed?'completion_unconfirmed':'completed',
        skippedReason:'invalid_output',transportAttempts:earlierFailed?2:1,budgetReservations:1,effectiveJudgmentSessions:0});
      expect(fetch).toHaveBeenCalledTimes(earlierFailed?2:1);
    } finally { vi.unstubAllEnvs(); }
  });
  it.each([false,true])('a real 401 settles only an observed single request (after 502: %s)',async afterUpstreamError=>{
    const w=seedRealAudit();
    const fetch=vi.fn(async()=>new Response('unauthorized',{status:401}));
    if(afterUpstreamError) fetch.mockImplementationOnce(async()=>new Response('upstream unavailable',{status:502,headers:{'retry-after':'0'}}));
    const auditor=mockWireAuditor(w,fetch);
    const r=await runIdleTurnAuditCycle({workspaceDir:w.workspaceDir,now:fixtureNow,auditor});
    expect(r).toMatchObject({executionStage:afterUpstreamError?'completion_unconfirmed':'completed',skippedReason:'provider_failed',
      transportAttempts:afterUpstreamError?2:1,budgetReservations:1,effectiveJudgmentSessions:0});
  });
  it('two real cycles race one same observation; exactly 1 send, 1 budget, 1 outcome',async()=>{
    const w=seedRealAudit();
    let sends=0, release!:()=>void;
    const held=new Promise<void>(resolve=>{release=resolve});
    const fetch:FetchFunction=async()=>{sends++; await held;return sse({judgments:[{principleId:'p-test',verdict:'not_applicable'}]})};
    const first=runIdleTurnAuditCycle({workspaceDir:w.workspaceDir,now:fixtureNow,auditor:mockWireAuditor(w,fetch)});
    const second=runIdleTurnAuditCycle({workspaceDir:w.workspaceDir,now:fixtureNow,auditor:mockWireAuditor(w,fetch)});
    const deadline=Date.now()+3000;
    while(sends<1 && Date.now()<deadline) await new Promise(r=>setTimeout(r,5));
    await new Promise(r=>setTimeout(r,50));const inFlight=readCounts(w);release();
    const reports=await Promise.all([first,second]);
    const after=readCounts(w);
    expect(sends).toBe(1);expect(inFlight.budget).toBe(1);expect(inFlight.outcome).toEqual(['in_flight']);expect(after.outcome).toEqual(['no_finding']);expect(after.verdicts).toBe(1);
  });
  it('outer short deadline and provider share budget; ignored abort leaves unconfirmed, never repeats same key',async()=>{
    const w=seedRealAudit();let sends=0,finished=false, release!:()=>void;
    const held=new Promise<void>(resolve=>{release=resolve});
    const auditor=mockWireAuditor(w,async()=>{sends++;await held; finished=true;return sse({judgments:[{principleId:'p-test',verdict:'not_applicable'}]})});
    const report=await runIdleTurnAuditCycle({workspaceDir:w.workspaceDir,now:fixtureNow,auditor,auditTimeoutMs:200});
    const duplicate=await runIdleTurnAuditCycle({workspaceDir:w.workspaceDir,now:fixtureNow,auditor,auditTimeoutMs:200});
    expect(duplicate.budgetReserved).toBe(false);
    const inFlight=readCounts(w);
    const waiting= !finished;
    release(); await new Promise(r=>setTimeout(r,100));
    const after=readCounts(w);
    expect(sends).toBe(1);expect(waiting).toBe(true);expect(report).toMatchObject({skippedReason:'audit_timeout',executionStage:'completion_unconfirmed',budgetReserved:true,adapterStarts:1,transportAttempts:1});expect(after.outcome).toEqual(['timeout']);
  });
  it('201st still valid session is selected despite 200 complete outcomes',async()=>{
    const w=seedRealAudit('older');
    const db=new Database(w.trajectoryDbPath);
    try{
      const activity=db.prepare('INSERT INTO idle_audit_session_activity VALUES(?,?,?,?,?,?)');
      const user=db.prepare('INSERT INTO user_turns (session_id,turn_index,raw_text,created_at) VALUES (?,?,?,?)');
      const outcome=db.prepare('INSERT INTO idle_audit_outcomes(idempotency_key,outcome,audited_at) VALUES(?,?,?)');
      db.transaction(()=>{ for(let i=0;i<200;i++){
        const session='new-'+i;
        const completed=new Date(Date.parse('2026-12-03T10:20:00.000Z')+i*1000).toISOString();
        let id=0;
        for(let j=0;j<5;j++) id=Number(user.run(session,j+1,'fixture','2026-12-03T10:00:00.000Z').lastInsertRowid);
        activity.run('openclaw',session,completed,'agent_end',0,completed);
        outcome.run('idle_audit:openclaw:'+session+':ut:'+id,'no_finding',completed);
      } }).immediate();
    }finally{db.close()}
    let starts=0; const auditor=async()=>{starts++;return {judgments:[]}};
    const a=await runIdleTurnAuditCycle({workspaceDir:w.workspaceDir,now:fixtureNow,auditor});
    const b=await runIdleTurnAuditCycle({workspaceDir:w.workspaceDir,now:fixtureNow,auditor});
    expect(starts).toBe(1);expect(a.budgetReserved).toBe(true);expect(b.skippedReason).toBe('no_eligible_idle_session');
  });
  it('legacy 32 outcome rows are preserved without inferring valid judgments or provider calls',()=>{
    const w=seedRealAudit();const db=new Database(w.trajectoryDbPath);
    try{
      const insert=db.prepare('INSERT INTO idle_audit_outcomes(idempotency_key,outcome,audited_at) VALUES(?,?,?)');
      const values=[...Array(15).fill('llm_failed'),...Array(6).fill('timeout'),...Array(11).fill('no_finding')];
      for(const [i,value] of values.entries()) insert.run('legacy-'+i,value,fixtureNow.toISOString());
    }finally{db.close()}
    const report=summarizeIdleTurnAuditEffectiveness({workspaceDir:w.workspaceDir,now:fixtureNow});
    expect(report.auditedSessionsTotal).toBe(32);expect(report.execution).toMatchObject({recordedOutcomes:32,effectiveJudgmentSessions:0,unknownAdapterSessions:32,unknownTransportSessions:32,legacyUnclassified:32,lastEffectiveJudgmentAt:null});expect(report.outcomes).toMatchObject({noDeviation:11,timedOut:6,other:15});
  });
  it('a confirmed provider retry and configured fallback remain in one reserved attempt; no audit-level retry',async()=>{
    const w=seedRealAudit();let sends=0;
    wire.fetch=async()=>{sends++;
      return sends===1?new Response(JSON.stringify({error:{message:'model not found'}}),{status:404,headers:{'content-type':'application/json'}}):
        sse({judgments:[{principleId:'p-test',verdict:'not_applicable'}]});
    };
    process.env.S5A_OFFLINE_DUMMY_KEY='offline-test-only';
    const auditor=createIdleTurnAuditor({...fakeProfile,runtimeProfileId:'primary',fallbackProfiles:[{runtimeProfileId:'backup',provider:fakeProfile.provider,model:fakeProfile.model,apiKeyEnv:fakeProfile.apiKeyEnv,baseUrl:'https://s5a-backup.invalid/v1'}]},w.workspaceDir);
    const result=await runIdleTurnAuditCycle({workspaceDir:w.workspaceDir,now:fixtureNow,auditor});
    expect(result).toMatchObject({budgetReservations:1,adapterStarts:1,transportAttempts:2,effectiveJudgmentSessions:1});
    expect(sends).toBe(2);
    for(let n=0;n<10;n++){
      const again=await runIdleTurnAuditCycle({workspaceDir:w.workspaceDir,now:fixtureNow,auditor});
      expect(again.budgetReserved).toBe(false);
    }
    expect(sends).toBe(2);
    expect(readCounts(w)).toEqual({budget:1,outcome:['no_finding'],verdicts:1});
  });
  it('SDK retry exhaustion is counted at wire, not as repeated audit attempts',async()=>{
    const w=seedRealAudit();let sends=0;
    const auditor=mockWireAuditor(w,async()=>{sends++;return new Response(JSON.stringify({error:{message:'rate limit exceeded'}}),{status:429,headers:{'content-type':'application/json','retry-after':'0'}})});
    const result=await runIdleTurnAuditCycle({workspaceDir:w.workspaceDir,now:fixtureNow,auditor});
    expect(sends).toBeGreaterThan(1);
    expect(result).toMatchObject({budgetReservations:1,adapterStarts:1,transportAttempts:sends,skippedReason:'provider_rate_limited'});
    const prior=sends;
    for(let n=0;n<10;n++)await runIdleTurnAuditCycle({workspaceDir:w.workspaceDir,now:fixtureNow,auditor});
    expect(sends).toBe(prior);expect(readCounts(w).outcome).toEqual(['provider_rate_limited']);
  });
  it('proxy/network failure after real transport does not assert remote termination',async()=>{
    const w=seedRealAudit();let sends=0;
    const auditor=mockWireAuditor(w,async()=>{sends++;return new Response(JSON.stringify({error:{message:'upstream unavailable'}}),{status:502,headers:{'content-type':'application/json','retry-after':'0'}})});
    const r=await runIdleTurnAuditCycle({workspaceDir:w.workspaceDir,now:fixtureNow,auditor});
    expect(r).toMatchObject({skippedReason:'provider_unavailable',executionStage:'completion_unconfirmed',budgetReservations:1,transportAttempts:sends});
    expect(sends).toBeGreaterThanOrEqual(1);
    expect((await runIdleTurnAuditCycle({workspaceDir:w.workspaceDir,now:fixtureNow,auditor})).budgetReserved).toBe(false);
  });
  it('revocation/regrant during model dispatch never publishes old verdicts',async()=>{
    const w=seedRealAudit();let sends=0;
    const auditor=mockWireAuditor(w,async()=>{
      sends++;
      recordConversationIngestionConsent(w.workspaceDir,'openclaw',{decision:'revoked',decidedVia:'pd_console',disclosureVersion:'oc-v1'});
      grantOpenClawConsent(w.workspaceDir);
      return sse({judgments:[{principleId:'p-test',verdict:'not_applicable'}]});
    });
    const result=await runIdleTurnAuditCycle({workspaceDir:w.workspaceDir,now:fixtureNow,auditor});
    expect(result.skippedReason).toBe('authorization_blocked:consent_changed');
    expect(readCounts(w).verdicts).toBe(0);
    expect((await runIdleTurnAuditCycle({workspaceDir:w.workspaceDir,now:fixtureNow,auditor})).budgetReserved).toBe(false);
    expect(sends).toBe(1);
  });
  it('newer observation during model dispatch cannot receive the stale result',async()=>{
    const w=seedRealAudit();
    const auditor=mockWireAuditor(w,async()=>{
      const db=new Database(w.trajectoryDbPath);
      try{db.prepare('INSERT INTO user_turns(session_id,turn_index,raw_text,created_at) VALUES(?,?,?,?)').run('audit-1',6,'new fixture','2026-12-03T10:30:00.000Z');}finally{db.close()}
      return sse({judgments:[{principleId:'p-test',verdict:'not_applicable'}]});
    });
    const result=await runIdleTurnAuditCycle({workspaceDir:w.workspaceDir,now:fixtureNow,auditor});
    expect(result.skippedReason).toBe('observation_replaced');expect(readCounts(w)).toEqual({budget:1,outcome:['observation_replaced'],verdicts:0});
  });
  it('unresolved poll at deadline requests cancellation, but is never treated as proven stopped',async()=>{
    const w=seedRealAudit();let cancel=0,starts=0;
    let resolve!:()=>void; const held=new Promise<void>(r=>{resolve=r});
    const auditor=createIdleTurnAuditor(fakeProfile,w.workspaceDir,{timeoutMs:200,adapter:{
      startRun:async()=>{starts++;return {runId:'fake',runtimeKind:'pi-ai',startedAt:fixtureNow.toISOString()};},
      pollRun:async()=>{await held;return {runId:'fake',status:'succeeded'};},
      fetchOutput:async()=>({runId:'fake',payload:{judgments:[{principleId:'p-test',verdict:'not_applicable'}]}}),
      cancelRun:async()=>{cancel++;},
    }});
    const result=await runIdleTurnAuditCycle({workspaceDir:w.workspaceDir,now:fixtureNow,auditor,auditTimeoutMs:1000});
    resolve();await new Promise(r=>setTimeout(r,50));
    expect(starts).toBe(1);expect(cancel).toBeGreaterThanOrEqual(1);expect(result).toMatchObject({executionStage:'completion_unconfirmed',timedOutCount:1,transportAttempts:null});
    expect(readCounts(w).outcome).toEqual(['timeout']);
  });
  it('a failed poll without terminal evidence remains unconfirmed and requests cancellation',async()=>{
    const w=seedRealAudit();let cancelled=0;
    const auditor=createIdleTurnAuditor(fakeProfile,w.workspaceDir,{adapter:{
      startRun:async()=>({runId:'fake',runtimeKind:'pi-ai',startedAt:fixtureNow.toISOString()}),
      pollRun:async()=>{throw new Error('unstructured poll failure');},
      fetchOutput:async()=>null,
      cancelRun:async()=>{cancelled++},
    }});
    const result=await runIdleTurnAuditCycle({workspaceDir:w.workspaceDir,now:fixtureNow,auditor});
    expect(result).toMatchObject({skippedReason:'execution_unknown',executionStage:'completion_unconfirmed',budgetReservations:1});
    expect(cancelled).toBe(1);
    expect(summarizeIdleTurnAuditEffectiveness({workspaceDir:w.workspaceDir,now:fixtureNow}).execution).toMatchObject({completionUnconfirmed:1,effectiveJudgmentSessions:0});
    expect((await runIdleTurnAuditCycle({workspaceDir:w.workspaceDir,now:fixtureNow,auditor})).budgetReserved).toBe(false);
  });
  it('write contention before reservation prevents a model start and does not spend budget',async()=>{
    const w=seedRealAudit();const db=new Database(w.trajectoryDbPath);
    let calls=0;const auditor=mockWireAuditor(w,async()=>{calls++;return sse({judgments:[]});});
    db.exec('BEGIN IMMEDIATE');
    try {
      const r=await runIdleTurnAuditCycle({workspaceDir:w.workspaceDir,now:fixtureNow,auditor});
      expect(r).toMatchObject({ok:false,budgetReserved:false,skippedReason:'db_error'});
    }finally{db.exec('ROLLBACK');db.close()}
    expect(calls).toBe(0);expect(readCounts(w)).toEqual({budget:0,outcome:[],verdicts:0});
  });
  it('binds the chosen Codex source evidence to the latest native observation row rather than the lexically highest rollout',async()=>{
    const w=createWorkspace(true);
    recordConversationIngestionConsent(w.workspaceDir,'codex',{decision:'granted',decidedVia:'pd_console',disclosureVersion:'codex-v1'});
    const db=new Database(w.trajectoryDbPath);
    try{
      db.exec('DROP TABLE governance_observations');ensureGovernanceSchema(db);
      for(const rollout of ['rollout-z','rollout-a']){
        const row=Number(db.prepare('INSERT INTO governance_rollouts(host_kind,rollout_identity,root_session_id,created_at,updated_at) VALUES (?,?,?,?,?)').run('codex',rollout,'codex-root',fixtureNow.toISOString(),fixtureNow.toISOString()).lastInsertRowid);
        const insert=db.prepare("INSERT INTO governance_observations (rollout_row_id,host_kind,rollout_identity,root_session_id,host_turn_id,kind,logical_key,source_order,visible_text,source,completeness,retention_class,observed_at) VALUES (?,?,?,?,?,?,?,?,?,'test','complete','operational',?)");
        db.transaction(()=>{for(let i=1;i<=3;i++)insert.run(row,'codex',rollout,'codex-root','turn-'+i,i===3?'assistant_turn':'user_turn',rollout+'-'+i,i,rollout+' fixture '+i,'2026-12-03T10:0'+i+':00.000Z');})();
      }
    }finally{db.close()}
    recordIdleAuditTurnCompleted({workspaceDir:w.workspaceDir,hostKind:'codex',sessionId:'codex-root',turnEndSource:'stop_hook',completedAt:new Date('2026-12-03T10:10:00.000Z')});
    let seen:IdleAuditSessionCandidate|undefined;
    await runIdleTurnAuditCycle({workspaceDir:w.workspaceDir,now:fixtureNow,auditor:async candidate=>{seen=candidate;return {judgments:[]}}});
    expect(seen).toMatchObject({rolloutIdentity:'rollout-a',lastObservationId:'go:6'});
    expect(seen?.preloadedEvidence?.some(row=>row.text.includes('rollout-a fixture'))).toBe(true);
    expect(seen?.preloadedEvidence?.some(row=>row.text.includes('rollout-z fixture'))).toBe(false);
  });
  it('older routine work obtains the next usable slot despite continuous newer urgent arrivals; ties are stable',async()=>{
    const w=seedRealAudit('routine-old');
    function urgent(session:string,completedAt:string){
      seedOpenClawSession(w.workspaceDir,w.trajectoryDbPath,session,completedAt);
      const db=new Database(w.trajectoryDbPath);
      try{db.prepare('INSERT INTO tool_calls(session_id,tool_name,outcome,exit_code,params_json,created_at,host_kind) VALUES (?,?,?,?,?,?,?)').run(session,'Bash','failure',1,JSON.stringify({command:'npm test'}),'2026-12-03T10:06:00.000Z','openclaw');}finally{db.close()}
    }
    urgent('urgent-z','2026-12-03T10:20:00.000Z');urgent('urgent-a','2026-12-03T10:20:00.000Z');
    const seen:Array<{session:string;priority:number|undefined}>=[];
    const auditor=async(candidate:IdleAuditSessionCandidate)=>{seen.push({session:candidate.sessionId,priority:candidate.candidatePriority});return {judgments:[]};};
    const first=await runIdleTurnAuditCycle({workspaceDir:w.workspaceDir,now:fixtureNow,dailyLimit:1,auditor});
    expect(first.budgetReserved).toBe(true);
    expect(seen).toEqual([{session:'urgent-a',priority:2}]);
    urgent('urgent-new','2026-12-03T10:25:00.000Z');
    expect((await runIdleTurnAuditCycle({workspaceDir:w.workspaceDir,now:fixtureNow,dailyLimit:1,auditor})).skippedReason).toBe('daily_budget_exhausted');
    const nextDay=new Date('2026-12-04T11:00:00.000Z');
    await runIdleTurnAuditCycle({workspaceDir:w.workspaceDir,now:nextDay,dailyLimit:1,auditor});
    expect(seen).toEqual([{session:'urgent-a',priority:2},{session:'routine-old',priority:0}]);
    const thirdDay=new Date('2026-12-05T11:00:00.000Z');
    await runIdleTurnAuditCycle({workspaceDir:w.workspaceDir,now:thirdDay,dailyLimit:1,auditor});
    expect(seen.at(-1)).toEqual({session:'urgent-z',priority:2});
  });
  it('a killed process leaves the reservation durably unconfirmed; no concurrent or restarted execution can charge again',async()=>{
    const w=seedRealAudit();
    const childPath=fileURLToPath(new URL('./helpers/idle-audit-process.ts',import.meta.url));
    function child(mode:string){
      const processHandle=spawn(process.execPath,['--import','tsx',childPath,w.workspaceDir,mode],{stdio:['ignore','pipe','pipe'],env:process.env});
      let output='',errors='';processHandle.stdout.on('data',buf=>{output+=String(buf);});processHandle.stderr.on('data',buf=>{errors+=String(buf);});
      const exit=once(processHandle,'exit');
      return {processHandle,exit,output:()=>output,errors:()=>errors};
    }
    const first=child('hold');
    try{
      const deadline=Date.now()+45000;
      while(!first.output().includes('ACTUAL_RUN_STARTED')&&Date.now()<deadline&&first.processHandle.exitCode===null&&first.processHandle.signalCode===null)await new Promise(r=>setTimeout(r,20));
      expect(first.output(),first.errors()).toContain('ACTUAL_RUN_STARTED');
      const competitor=child('check');expect((await competitor.exit)[0],competitor.errors()).toBe(0);expect(competitor.output()).not.toContain('ACTUAL_RUN_STARTED');
      first.processHandle.kill('SIGKILL');await first.exit;
      const restarted=child('check');expect((await restarted.exit)[0],restarted.errors()).toBe(0);expect(restarted.output()).not.toContain('ACTUAL_RUN_STARTED');
      expect(readCounts(w)).toEqual({budget:1,outcome:['in_flight'],verdicts:0});
      expect(summarizeIdleTurnAuditEffectiveness({workspaceDir:w.workspaceDir,now:fixtureNow}).execution).toMatchObject({completionUnconfirmed:1,effectiveJudgmentSessions:0});
    }finally{if(first.processHandle.exitCode===null&&first.processHandle.signalCode===null){first.processHandle.kill('SIGKILL');await first.exit;}}
  },90000);

});
