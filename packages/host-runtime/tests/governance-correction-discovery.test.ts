import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import fs from 'node:fs';import os from 'node:os';import path from 'node:path';import Database from 'better-sqlite3';
import {applyTrajectorySchemaBase,getDefaultPdConfig,invalidatePainSignalBridge,SqliteConnection} from '@principles/core/runtime';
import {recordConversationIngestionConsent,withCurrentConversationConsentGeneration} from '../src/conversation-ingestion/consent.js';
import {ingestGovernanceObservations,buildWorkbuddyNativeTriggerKey,type GovernanceObservationInput} from '../src/governance-observation-store.js';
import {prepareTranscriptCorrectionAssessment} from '../src/governance-signal-admission.js';
import {isCorrectionDiscoverySample} from '../src/correction-discovery-sampling.js';
import {runStage2CorrectionCycle} from '../src/signal-stage2-cycle.js';

type Host='codex'|'workbuddy';
const NOW=new Date('2027-01-02T12:00:00.000Z');
const CORRECTION='The approved work keeps returning to my desk unstarted. Please carry out the existing decision.';
const NEUTRAL='Please submit this document for approval.';
let ws:string;

function grant(host:Host,decision:'granted'|'revoked'='granted'){
  const result=recordConversationIngestionConsent(ws,host,{decision,decidedAt:NOW.toISOString(),decidedVia:host==='codex'?'pd_codex_setup':'pd_workbuddy_setup',disclosureVersion:'v3'});
  expect(result.ok).toBe(true);
}
beforeEach(()=>{
  ws=fs.mkdtempSync(path.join(os.tmpdir(),'pd-zero-hit-test-'));
  fs.mkdirSync(path.join(ws,'.state'));fs.mkdirSync(path.join(ws,'.pd'));
  const config=getDefaultPdConfig();config.features={...config.features,'host.workbuddy':{enabled:true,category:'quiet'},
    workbuddy_live_keyword_pain:{enabled:true,category:'quiet'},automatic_pain_submission:{enabled:true,category:'quiet'}};
  config.runtimeProfiles['pd.default']={type:'pi-ai',provider:'local-test',model:'test-only',apiKeyEnv:'PD_DISCOVERY_TEST_KEY',baseUrl:'http://127.0.0.1:1/v1'};
  config.internalAgents.defaultRuntime='pd.default';
  fs.writeFileSync(path.join(ws,'.pd','config.yaml'),JSON.stringify(config));
  const sqlite=new Database(path.join(ws,'.state','trajectory.db'));applyTrajectorySchemaBase(sqlite);sqlite.close();
  const state=new SqliteConnection(ws);state.getDb();state.close();
  process.env.PD_DISCOVERY_TEST_KEY='test';
});
afterEach(()=>{delete process.env.PD_DISCOVERY_TEST_KEY;invalidatePainSignalBridge(ws);fs.rmSync(ws,{recursive:true,force:true});});

function capture(host:Host,text:string,selected=true,from=0){
  const keyOf=(id:number)=>host==='codex'?'codex|roll-a|turn:'+id+'|user':'wb|roll-a|user-'+id;
  let n=from;while(isCorrectionDiscoverySample(host,keyOf(n))!==selected)n++;
  const key=keyOf(n);
  const observation:GovernanceObservationInput={hostKind:host,rolloutIdentity:'roll-a',rootSessionId:'session-a',hostTurnId:'turn:'+n,
    kind:'user_turn',logicalObservationKey:key,transcriptRecordKey:host+'|rec-'+(n+20),visibleText:text,source:'transcript',completeness:'complete',
    observedAt:NOW.toISOString(),recordByteStart:80,recordOrdinal:2,...(host==='workbuddy'?{nativeTriggerKey:buildWorkbuddyNativeTriggerKey('session-a','g'+n)}:{})};
  const prior:GovernanceObservationInput={...observation,kind:'assistant_turn',hostTurnId:'prior',logicalObservationKey:host+'|prior|assistant',
    transcriptRecordKey:host+'|rec-1',assistantItemId:'prior-reply',visibleText:'I stopped and requested another approval.',recordByteStart:0,recordOrdinal:1};
  const observations=[prior,observation];
  const result=withCurrentConversationConsentGeneration(ws,[host],gen=>ingestGovernanceObservations({workspaceDir:ws,observations,now:NOW},
    prepareTranscriptCorrectionAssessment({workspaceDir:ws,observations,now:NOW},host,gen)));
  if (!result?.ok) throw new Error('capture failed: '+(result?.reason ?? 'unauthorized'));return key;
}
function rows(sql:string){const db=new Database(path.join(ws,'.state','trajectory.db'));try{return db.prepare(sql).all();}finally{db.close();}}
const positive={is_feedback:true,type:'correction',confidence:0.98,reason:'Already settled decision was ignored.'} as const;
const negative={is_feedback:false,type:'none',confidence:0.98,reason:'Routine request; no contrary prior behavior.'} as const;

describe.each(['codex','workbuddy'] as const)('%s governed zero-hit discovery',host=>{
 it('freezes one sample at original observation; real worker verdict produces one durable MISS, including after a restart/replay',async()=>{
   grant(host);capture(host,CORRECTION);
   expect(rows("SELECT outcome,recalled FROM governance_cue_feedback")).toEqual([{outcome:'unknown',recalled:0}]);
   expect(rows('SELECT decision FROM governance_signal_admissions')).toEqual([]);
   const classify=vi.fn(async()=>positive);
   const empty=await runStage2CorrectionCycle({workspaceDir:ws,discoveryHost:host,classifier:null,now:NOW});expect(empty.claimed).toBe(0);
   const run=await runStage2CorrectionCycle({workspaceDir:ws,discoveryHost:host,classifier:classify,now:NOW});
   expect({admitted:run.admitted,degradations:run.degradations}).toEqual({admitted:1,degradations:[]});
   expect(rows('SELECT outcome FROM governance_cue_feedback')).toEqual([{outcome:'miss'}]);
   capture(host,CORRECTION);
   await runStage2CorrectionCycle({workspaceDir:ws,discoveryHost:host,classifier:classify,now:NOW});
   expect(classify).toHaveBeenCalledTimes(1);expect(rows('SELECT decision FROM governance_signal_admissions')).toEqual([{decision:'admitted'}]);
 });
 it.each([NEUTRAL,'The transcript quoted “please bring it back” as an example.'])('a neutral or quoted sample is not pain: %s',async text=>{
   grant(host);capture(host,text);
   const classify=vi.fn(async()=>negative);
   await runStage2CorrectionCycle({workspaceDir:ws,discoveryHost:host,classifier:classify,now:NOW});
   expect(classify).toHaveBeenCalledTimes(1);expect(rows('SELECT outcome FROM governance_cue_feedback')).toEqual([{outcome:'tn'}]);
   expect(rows("SELECT canonical_pain_id FROM governance_signal_admissions WHERE decision='admitted'")).toEqual([]);
 });
 it('regrant with identical timestamp is not consent to replay old sample',async()=>{
   grant(host);capture(host,CORRECTION);grant(host,'revoked');grant(host);
   const classify=vi.fn(async()=>positive);await runStage2CorrectionCycle({workspaceDir:ws,discoveryHost:host,classifier:classify,now:NOW});
   expect(classify).not.toHaveBeenCalled();expect(rows("SELECT decision FROM governance_signal_admissions")).toEqual([]);
 });
 it('unsampled speech is not labelled negative or copied to a review queue',async()=>{
   grant(host);capture(host,NEUTRAL,false);
   const classify=vi.fn(async()=>negative);await runStage2CorrectionCycle({workspaceDir:ws,discoveryHost:host,classifier:classify,now:NOW});
   expect(classify).not.toHaveBeenCalled();expect(rows('SELECT decision FROM governance_signal_admissions')).toEqual([]);
 });
});

it('dispatches the aged Codex exploration before the busy ordinary queue',async()=>{
  grant('codex');
  const existingHit='这个不对';
  capture('codex',existingHit,false,100);
  capture('codex',existingHit,false,200);
  capture('codex',CORRECTION,true);
  expect(rows("SELECT count(*) AS n FROM governance_signal_admissions WHERE decision='pending_llm_review'")).toEqual([{n:2}]);
  const order:string[]=[];
  const classify=vi.fn(async(text:string)=>{order.push(text);return negative;});
  const later=new Date(NOW.getTime()+16*60_000);
  await runStage2CorrectionCycle({workspaceDir:ws,discoveryHost:'codex',classifier:classify,maxCandidates:2,now:later});
  expect(order).toEqual([CORRECTION,existingHit]);
  await runStage2CorrectionCycle({workspaceDir:ws,discoveryHost:'codex',classifier:classify,maxCandidates:1,now:later});
  expect(order).toEqual([CORRECTION,existingHit,existingHit]);
});
