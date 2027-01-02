import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { applyTrajectorySchemaBase, CorrectionObserver, MAX_CORRECTION_KEYWORDS, pdProviderCredentials, PiAiRuntimeAdapter, TestDoubleRuntimeAdapter, PDRuntimeError, type CorrectionObserverOutputV1 } from '@principles/core/runtime';
import { resolveTrajectoryDbPath } from '@principles/core/runtime/storage-paths';
import {
  CorrectionCueLearner,
  recordCueFeedback, recordConversationIngestionConsent, CORRECTION_CUE_DOMAIN_ID, CORRECTION_CUE_TARGET_ID,
  KeywordOptimizationService,
  readSignalHealth,
  loadCorrectionKeywordStore,
  saveCorrectionKeywordStore,
  resolveObserverConfig, resolveCorrectionObserver,
  runCorrectionObserverOptimizationCycle, runWorkerCorrectionObserverTail,
  updateSignalHealth,
  _resetCorrectionCueCache,
  _resetCorrectionCueLearnerInstance,
} from '../src/index.js';

import { assignCueIdentities } from '../src/cue-state.js';
import { openCorrectionTrajectory, openGovernanceCorrectionTrajectory } from '../src/correction-trajectory-reader.js';
import { ensureGovernanceSchema } from '../src/governance-observation-store.js';
import { recordSampledCorrectionMissCandidate } from '../src/cue-feedback.js';
import { withCurrentConversationConsentGeneration } from '../src/conversation-ingestion/consent.js';

const roots: string[] = [];
const activityAt = '2026-02-03T10:00:00.000Z';
const noChanges: CorrectionObserverOutputV1 = { updated: false, summary: 'no changes' };

function workspace({ withTrajectory = true } = {}) {
  const workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-shared-observer-'));
  roots.push(workspaceDir);
  const stateDir = path.join(workspaceDir, '.state');
  const dbPath = resolveTrajectoryDbPath(workspaceDir);
  fs.mkdirSync(path.join(workspaceDir, '.pd'), { recursive: true });
  fs.writeFileSync(path.join(workspaceDir, '.pd', 'config.yaml'), `
version: 1
features:
  prompt: { category: core, enabled: true }
  code_tool_hook: { category: core, enabled: true }
  defer_archive: { category: core, enabled: true }
runtimeProfiles:
  openclaw.default: { type: openclaw, source: default }
  fake:
    type: pi-ai
    provider: anthropic
    model: claude-3-5-sonnet
    apiKeyEnv: PD_TEST_CORRECTION_CYCLE_KEY
    baseUrl: http://127.0.0.1:9/v1
internalAgents:
  defaultRuntime: openclaw.default
  agents:
    diagnostician: { enabled: true }
    dreamer: { enabled: true }
    scribe: { enabled: true }
    artificer: { enabled: true }
    philosopher: { enabled: false }
    evaluator: { enabled: false }
    rolloutReviewer: { enabled: false }
    correctionObserver: { enabled: true, runtimeProfile: fake }
`);
  vi.stubEnv('PD_TEST_CORRECTION_CYCLE_KEY', 'fixture-not-a-real-key');
  const config = resolveObserverConfig(workspaceDir, 'correctionObserver');
  expect(config.readiness, config.reason).toBe('not_ready');
  if (withTrajectory) {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    const db = new Database(dbPath);
    try {
      applyTrajectorySchemaBase(db);
      db.prepare('INSERT INTO sessions VALUES (?, ?, ?)').run('s1', activityAt, activityAt);
      const insert = db.prepare(`
        INSERT INTO user_turns(session_id, turn_index, raw_text, raw_excerpt, correction_detected, correction_cue, created_at)
        VALUES ('s1', ?, 'full text must not be transmitted', ?, ?, ?, ?)
      `);
      insert.run(2, 'second', 1, 'llm: explanation, not a keyword', activityAt);
      insert.run(1, 'first', 1, 'wrong, retry', activityAt);
    } finally {
      db.close();
    }
  }
  return { workspaceDir, stateDir, dbPath };
}

/** Independent, later Owner semantic labels, never proposal/training text. */
function seedHeldout(ctx:ReturnType<typeof workspace>, sourceKind: 'owner_semantic' | 'classifier' = 'owner_semantic'):void {
  const later=new Date(Date.parse(activityAt)+86_400_000).toISOString();
  const scope={workspaceDir:ctx.workspaceDir,domain:CORRECTION_CUE_DOMAIN_ID,targetId:CORRECTION_CUE_TARGET_ID};
  const rows=[['fir orders again unfulfilled',true],['the fir task remains pending',true],
    ['Please send the document.',false],['Please schedule tomorrow.',false]] as const;
  const db=new Database(ctx.dbPath);
  try {
    db.prepare('INSERT INTO sessions VALUES (?,?,?)').run('heldout',later,later);
    for(const [idx,[excerpt,positive]] of rows.entries()){
      const id=db.prepare(`INSERT INTO user_turns(session_id,turn_index,raw_text,raw_excerpt,correction_detected,created_at)
        VALUES ('heldout',?, ?,?,0,?)`).run(idx,excerpt,excerpt,later).lastInsertRowid;
      expect(recordCueFeedback({...scope,target:{id:scope.targetId,active:true},
        source:{kind:sourceKind,evidenceRef:'heldout-evaluation-'+idx},verdict:positive?'positive':'negative',
        detection:{hostKind:'openclaw',detectionKey:'openclaw|heldout|user_turn:'+id,recalled:false,storeRevision:1,attribution:[]}}).ok).toBe(true);
    }
  } finally {db.close();}
}

function seedOpenClawMiss(ctx:ReturnType<typeof workspace>, turnIndex=1):void {
  const db = new Database(ctx.dbPath);
  const row = db.prepare("SELECT rowid AS rowid FROM user_turns WHERE session_id='s1' AND turn_index=?").get(turnIndex) as {rowid:number};
  db.close();
  const scope={workspaceDir:ctx.workspaceDir,domain:CORRECTION_CUE_DOMAIN_ID,targetId:CORRECTION_CUE_TARGET_ID};
  expect(assignCueIdentities({...scope,terms:['fixture cue']}).ok).toBe(true);
  expect(recordConversationIngestionConsent(ctx.workspaceDir,'openclaw',{decision:'granted',decidedVia:'owner_directive',disclosureVersion:'fixture',evidenceRef:'fixture'}).ok).toBe(true);
  expect(recordCueFeedback({...scope,target:{id:scope.targetId,active:true},source:{kind:'classifier',evidenceRef:'fixture-result'},
    verdict:'positive',detection:{hostKind:'openclaw',detectionKey:`openclaw|s1|user_turn:${row.rowid}`,recalled:false,storeRevision:1,attribution:[]}})).toMatchObject({ok:true,outcome:'miss'});
}

function governedFixture(ctx:ReturnType<typeof workspace>,host:'codex'|'workbuddy',training=true):{key:string;addTraining:()=>string} {
  const scope={workspaceDir:ctx.workspaceDir,domain:CORRECTION_CUE_DOMAIN_ID,targetId:CORRECTION_CUE_TARGET_ID};
  expect(assignCueIdentities({...scope,terms:['fixture cue']}).ok).toBe(true);
  expect(recordConversationIngestionConsent(ctx.workspaceDir,host,{decision:'granted',decidedVia:'owner_directive',disclosureVersion:'fixture',evidenceRef:host}).ok).toBe(true);
  const later=new Date(Date.parse(activityAt)+86_400_000).toISOString();
  const db=new Database(ctx.dbPath);
  let trainId:number|bigint, heldoutId:number|bigint;
  function insert(id:number|bigint,session:string,key:string,text:string,at:string):void {
    const writer=new Database(ctx.dbPath);
    try {
      writer.prepare(`INSERT INTO governance_observations(rollout_row_id,host_kind,rollout_identity,root_session_id,host_turn_id,kind,logical_key,transcript_record_key,visible_text,source,completeness,retention_class,observed_at)
        VALUES(?,?,?,?,?,'user_turn',?, ?,?,'transcript','complete','operational',?)`).run(id,host,session,session,key,key,key,text,at);
    } finally {writer.close();}
  }
  function label(key:string,positive:boolean):void {
    expect(recordCueFeedback({...scope,target:{id:scope.targetId,active:true},source:{kind:'classifier',evidenceRef:'clf:'+key},
      verdict:positive?'positive':'negative',detection:{hostKind:host,detectionKey:key,recalled:false,storeRevision:1,attribution:[]}})).toMatchObject({ok:true});
  }
  try {
    ensureGovernanceSchema(db);
    const roll=db.prepare('INSERT INTO governance_rollouts(host_kind,rollout_identity,root_session_id,created_at,updated_at) VALUES(?,?,?,?,?)');
    trainId=roll.run(host,host+'-training',host+'-training',activityAt,activityAt).lastInsertRowid;
    heldoutId=roll.run(host,host+'-heldout',host+'-heldout',later,later).lastInsertRowid;
  } finally {db.close();}
  const key=host+'-training-1';
  insert(trainId,host+'-training',key,'first fixture missed correction',activityAt);
  if(training)label(key,true);
  for(const [n,[text,positive]] of [['fir pending correction',true],['fir another correction',true],['send document',false],['schedule tomorrow',false]].entries()){
    const k=host+'-heldout-'+n;insert(heldoutId,host+'-heldout',k,String(text),later);label(k,Boolean(positive));
  }
  return {key,addTraining:()=>{const k=host+'-training-2';insert(trainId,host+'-training',k,'new authorized missed correction',activityAt);label(k,true);return k;}};
}
const governedCycle=(ctx:ReturnType<typeof workspace>,hostKind:'codex'|'workbuddy',now?:()=>Date,minIntervalMs?:number)=>runCorrectionObserverOptimizationCycle({
  ...ctx,hostKind,openTrajectory:()=>openGovernanceCorrectionTrajectory({...ctx,hostKind}),now,minIntervalMs,
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  KeywordOptimizationService.reset();
  _resetCorrectionCueCache();
  _resetCorrectionCueLearnerInstance();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe('shared observer credential readiness', () => {
  const keyName = 'PD_TEST_CORRECTION_CYCLE_KEY';
  const fileKey = 'synthetic-file-observer-key';
  const envKey = 'synthetic-environment-observer-key';

  function isolatedWorkspace() {
    const ctx = workspace({ withTrajectory: false });
    vi.stubEnv('PD_EXPERIMENT_ROOT', ctx.workspaceDir);
    vi.stubEnv(keyName, undefined);
    return ctx;
  }

  it.each([undefined, '   '])('accepts a Console-saved file-only key with env %s without exporting it', (envValue) => {
    const ctx = isolatedWorkspace();
    vi.stubEnv(keyName, envValue);
    expect(pdProviderCredentials.save(keyName, fileKey, { homeDir: ctx.workspaceDir }).ok).toBe(true);
    const config = resolveObserverConfig(ctx.workspaceDir, 'correctionObserver');
    expect(config).toMatchObject({ enabled: true, readiness: 'not_ready', apiKeyPresent: true });
    expect(resolveCorrectionObserver(ctx.workspaceDir)).toBeInstanceOf(CorrectionObserver);
    expect(JSON.stringify(config)).not.toContain(fileKey);
    expect(process.env[keyName]).toBe(envValue);
  });

  it('accepts environment-only credentials, and never echoes them', () => {
    const ctx = isolatedWorkspace();
    vi.stubEnv(keyName, envKey);
    const config = resolveObserverConfig(ctx.workspaceDir, 'correctionObserver');
    expect(config).toMatchObject({ enabled: true, readiness: 'not_ready', apiKeyPresent: true });
    expect(JSON.stringify(config)).not.toContain(envKey);
    expect(resolveCorrectionObserver(ctx.workspaceDir)).toBeInstanceOf(CorrectionObserver);
  });

  it('requires setup when neither source contains a key, even for whitespace env', () => {
    const ctx = isolatedWorkspace();
    vi.stubEnv(keyName, '   ');
    const config = resolveObserverConfig(ctx.workspaceDir, 'correctionObserver');
    expect(config).toMatchObject({ enabled: true, readiness: 'needs_setup', apiKeyPresent: false });
    expect(config.nextAction).toContain(keyName);
    expect(resolveCorrectionObserver(ctx.workspaceDir)).toBeNull();
  });

  it('reports malformed credentials without leaking file contents, but accepts valid env-first key', () => {
    const ctx = isolatedWorkspace();
    const credentials = pdProviderCredentials.filePath(ctx.workspaceDir);
    fs.writeFileSync(credentials, `schemaVersion: ${fileKey}\ncredentials: {}\n`);
    const config = resolveObserverConfig(ctx.workspaceDir, 'correctionObserver');
    expect(config).toMatchObject({ enabled: true, readiness: 'needs_setup', apiKeyPresent: false });
    expect(config.reason).toContain('credentials_malformed');
    expect(JSON.stringify(config)).not.toContain(fileKey);
    vi.stubEnv(keyName, envKey);
    expect(resolveObserverConfig(ctx.workspaceDir, 'correctionObserver')).toMatchObject({ readiness: 'not_ready', apiKeyPresent: true });
    expect(resolveCorrectionObserver(ctx.workspaceDir)).toBeInstanceOf(CorrectionObserver);
  });

  it('honors explicit observer opt-out even with a usable saved key', () => {
    const ctx = isolatedWorkspace();
    expect(pdProviderCredentials.save(keyName, fileKey, { homeDir: ctx.workspaceDir }).ok).toBe(true);
    const configPath = path.join(ctx.workspaceDir, '.pd', 'config.yaml');
    fs.writeFileSync(configPath, fs.readFileSync(configPath, 'utf8').replace('correctionObserver: { enabled: true', 'correctionObserver: { enabled: false'));
    expect(resolveObserverConfig(ctx.workspaceDir, 'correctionObserver')).toMatchObject({ enabled: false, readiness: 'disabled' });
    expect(resolveCorrectionObserver(ctx.workspaceDir)).toBeNull();
  });

  it('allows only the configured default backup route and refuses a bad credential home', () => {
    const ctx = isolatedWorkspace();
    const configPath = path.join(ctx.workspaceDir, '.pd', 'config.yaml');
    const base = fs.readFileSync(configPath, 'utf8');
    const backupKeyName = 'PD_TEST_CORRECTION_BACKUP_KEY';
    vi.stubEnv(backupKeyName, undefined);
    expect(pdProviderCredentials.save(backupKeyName, fileKey, { homeDir: ctx.workspaceDir }).ok).toBe(true);
    const configured = base.replace('internalAgents:', `  unavailable:\n    type: pi-ai\n    provider: anthropic\n    model: claude-3-5-sonnet\n    apiKeyEnv: ${keyName}\n  backup:\n    type: pi-ai\n    provider: anthropic\n    model: claude-3-5-sonnet\n    apiKeyEnv: ${backupKeyName}\ninternalAgents:`)
      .replace('defaultRuntime: openclaw.default', 'defaultRuntime: fake\n  fallbackRuntimeProfiles: [backup]');
    fs.writeFileSync(configPath, configured.replace('runtimeProfile: fake', 'runtimeProfile: unavailable'));
    expect(resolveObserverConfig(ctx.workspaceDir, 'correctionObserver')).toMatchObject({ readiness: 'needs_setup', apiKeyPresent: false }); // explicit per-agent binding
    fs.writeFileSync(configPath, configured.replace('correctionObserver: { enabled: true, runtimeProfile: fake }', 'correctionObserver: { enabled: true }'));
    const fallback = resolveObserverConfig(ctx.workspaceDir, 'correctionObserver');
    expect(fallback).toMatchObject({ readiness:'not_ready', apiKeyPresent:false, fallbackProfiles:[{ runtimeProfileId:'backup', apiKeyEnv:backupKeyName }] });
    expect(JSON.stringify(fallback)).not.toContain(fileKey);
    expect(resolveCorrectionObserver(ctx.workspaceDir)).toBeInstanceOf(CorrectionObserver);
    vi.stubEnv('PD_EXPERIMENT_ROOT', 'invalid-relative-home');
    vi.stubEnv(keyName, envKey);
    expect(resolveObserverConfig(ctx.workspaceDir, 'correctionObserver')).toMatchObject({ readiness: 'needs_setup', apiKeyPresent: false, reason: 'The PD credential directory could not be resolved.' });
    expect(resolveCorrectionObserver(ctx.workspaceDir)).toBeNull();
  });
});

describe('shared correction observation cycle', () => {
  it.each([' '.repeat(1200)+'x','x\0'+'y'.repeat(1200)])('rejects oversized original evidence even if trim or SQLite length hides it', async (oversized) => {
    const ctx = workspace();
    seedOpenClawMiss(ctx); seedHeldout(ctx);
    const db = new Database(ctx.dbPath);
    try {
      db.prepare("UPDATE user_turns SET raw_excerpt=? WHERE session_id='s1' AND turn_index=1").run(oversized);
      const run = vi.spyOn(CorrectionObserver.prototype,'run');
      await runCorrectionObserverOptimizationCycle(ctx);
      expect(run).not.toHaveBeenCalled();
      expect(db.prepare('SELECT COUNT(*) AS n FROM governance_cue_feedback WHERE observer_consumed_at IS NOT NULL').get()).toEqual({n:0});
    } finally { db.close(); }
  });
  it('does not use malformed SQLite holdout text as evidence or consume its training MISS', async () => {
    const ctx = workspace();
    seedOpenClawMiss(ctx);
    seedHeldout(ctx);
    const db = new Database(ctx.dbPath);
    try {
      db.prepare("UPDATE user_turns SET raw_excerpt = CAST(raw_excerpt AS BLOB) WHERE session_id='heldout' AND turn_index=0").run();
      const run = vi.spyOn(CorrectionObserver.prototype, 'run').mockResolvedValue({updated:false, summary:'no change'});
      await runCorrectionObserverOptimizationCycle(ctx);
      expect(run).not.toHaveBeenCalled();
      expect(db.prepare('SELECT COUNT(*) AS n FROM governance_cue_feedback WHERE observer_consumed_at IS NOT NULL').get()).toEqual({n:0});
      const later = new Date(Date.parse(activityAt)+172_800_000).toISOString();
      const id = db.prepare("INSERT INTO user_turns(session_id,turn_index,raw_text,raw_excerpt,correction_detected,created_at) VALUES ('heldout',4,?,?,0,?)")
        .run('fir task still untouched','fir task still untouched',later).lastInsertRowid;
      const scope={workspaceDir:ctx.workspaceDir,domain:CORRECTION_CUE_DOMAIN_ID,targetId:CORRECTION_CUE_TARGET_ID};
      expect(recordCueFeedback({...scope,target:{id:scope.targetId,active:true},source:{kind:'owner_semantic',evidenceRef:'other-valid-example'},
        verdict:'positive',detection:{hostKind:'openclaw',detectionKey:'openclaw|heldout|user_turn:'+id,recalled:false,storeRevision:1,attribution:[]}}).ok).toBe(true);
      await runCorrectionObserverOptimizationCycle(ctx);
      expect(run).toHaveBeenCalledTimes(1);
      expect(db.prepare('SELECT COUNT(*) AS n FROM governance_cue_feedback WHERE observer_consumed_at IS NOT NULL').get()).toEqual({n:1});
    } finally { db.close(); }
  });

  it('uses canonical config/SQLite, dispatches bounded excerpts, and flushes a real learner mutation', async () => {
    const ctx = workspace();
    seedOpenClawMiss(ctx);
    seedHeldout(ctx, 'classifier');
    const sourceBeforeDb = new Database(ctx.dbPath,{readonly:true});
    const sourceBefore = sourceBeforeDb.prepare('SELECT * FROM user_turns ORDER BY turn_index').all();
    sourceBeforeDb.close();
    const audit = vi.fn();
    const run = vi.spyOn(CorrectionObserver.prototype, 'run').mockResolvedValue({
      updated: true,
      summary: 'one learned cue',
      updates: {
        ADD: { action: 'add', weight: 0.6, reasoning: 'wrong key slot' },
        ' fir ': { action: 'add', weight: 0.6, reasoning: 'fixture' },
        'invented word': { action: 'add', weight: 0.6, reasoning: 'fixture' },
      },
    });

    await runCorrectionObserverOptimizationCycle({ ...ctx, audit });

    expect(run).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      workspaceDir: ctx.workspaceDir,
      parentSessionId: 'correction-observer-service',
      recentMessages: [], trajectoryHistory: [], confirmedMissMessages:['first'],
    }));
    const file = path.join(ctx.stateDir, 'correction_keywords.json');
    const store = JSON.parse(fs.readFileSync(file, 'utf8'));
    expect(store.keywords).toContainEqual(expect.objectContaining({ term: 'fir', weight: 0.6, source: 'llm' }));
    expect(store.keywords).not.toContainEqual(expect.objectContaining({ term: 'add' }));
    expect(audit).toHaveBeenCalledExactlyOnceWith('ADD applied weight=0.6');
    expect(store.keywords).not.toContainEqual(expect.objectContaining({ term: 'invented word' }));
    expect(readSignalHealth(ctx.stateDir)).toMatchObject({
      observerLastSuccessAt: expect.any(String),
      observerConsecutiveFailures: 0,
    });
    const checkDb = new Database(ctx.dbPath,{readonly:true});
    expect(checkDb.prepare('SELECT * FROM user_turns ORDER BY turn_index').all()).toEqual(sourceBefore);
    expect(checkDb.prepare('SELECT observer_consumed_at FROM governance_cue_feedback').get()).toEqual({observer_consumed_at:expect.any(String)});
    checkDb.close();
  });

  it('uses only authorized current cue statistics and skips revoked or nonactionable hosts', async () => {
    const ctx=workspace();
    const learner=CorrectionCueLearner.get(ctx.stateDir);
    learner.add({term:'tracked cue',weight:0.6,source:'llm',truePositiveCount:99,falsePositiveCount:88});
    learner.add({term:'not assigned',weight:0.5,source:'llm',truePositiveCount:99,falsePositiveCount:88});
    seedOpenClawMiss(ctx);seedHeldout(ctx);
    governedFixture(ctx,'codex');governedFixture(ctx,'workbuddy');
    const scope={workspaceDir:ctx.workspaceDir,domain:CORRECTION_CUE_DOMAIN_ID,targetId:CORRECTION_CUE_TARGET_ID};
    const ids=assignCueIdentities({...scope,terms:['tracked cue']});
    if(!ids.ok)throw new Error(ids.reason);
    for(const host of ['openclaw','codex','workbuddy'] as const) {
      expect(recordCueFeedback({...scope,target:{id:scope.targetId,active:true},source:{kind:'classifier',evidenceRef:host},
        verdict:host==='openclaw'?'positive':'negative',detection:{detectionKey:host+':event',hostKind:host,recalled:true,storeRevision:1,attribution:[{cueId:ids.ids['tracked cue']!,start:0,end:3}]}})).toMatchObject({ok:true});
    }
    const run=vi.spyOn(CorrectionObserver.prototype,'run').mockResolvedValue(noChanges);
    await runCorrectionObserverOptimizationCycle(ctx);
    expect(run.mock.calls[0]![0].keywordStoreSummary.terms.find(k=>k.term==='tracked cue')).toMatchObject({truePositiveCount:1,falsePositiveCount:0});
    expect(run.mock.calls[0]![0].keywordStoreSummary.terms.find(k=>k.term==='not assigned')).not.toHaveProperty('truePositiveCount');
    await governedCycle(ctx,'codex');
    expect(run.mock.calls[1]![0].keywordStoreSummary.terms.find(k=>k.term==='tracked cue')).toMatchObject({truePositiveCount:0,falsePositiveCount:1});
    recordConversationIngestionConsent(ctx.workspaceDir,'workbuddy',{decision:'revoked',decidedVia:'owner_directive',disclosureVersion:'fixture',evidenceRef:'revoked'});
    await governedCycle(ctx,'workbuddy');
    expect(run).toHaveBeenCalledTimes(2);
  });

  it('permits legacy OpenClaw native excerpts without consent, but gates new exact MISS evidence and abandons its revoked in-flight result', async () => {
    const ctx = workspace();
    const db = new Database(ctx.dbPath);
    const row = db.prepare("SELECT rowid AS rowid FROM user_turns WHERE session_id='s1' AND turn_index=1").get() as {rowid:number};
    db.close();
    const scope = {workspaceDir:ctx.workspaceDir,domain:CORRECTION_CUE_DOMAIN_ID,targetId:CORRECTION_CUE_TARGET_ID};
    expect(assignCueIdentities({...scope,terms:['fixture cue']}).ok).toBe(true);
    const receipt = recordCueFeedback({...scope,target:{id:scope.targetId,active:true},
      source:{kind:'classifier',evidenceRef:'fixture-clf'},verdict:'positive',
      detection:{hostKind:'openclaw',detectionKey:`openclaw|s1|user_turn:${row.rowid}`,recalled:false,storeRevision:1,attribution:[]},
    });
    expect(receipt).toMatchObject({ok:true,outcome:'miss'});
    const reader = openCorrectionTrajectory(ctx.workspaceDir);
    try {
      expect(reader.listUserTurnsForSession('s1')).toHaveLength(2);
      expect(reader.listConfirmedMissExcerpts?.()).toEqual([]);
    } finally { reader.close?.(); }
    const run = vi.spyOn(CorrectionObserver.prototype,'run').mockResolvedValue(noChanges);
    await runCorrectionObserverOptimizationCycle(ctx);
    expect(run).not.toHaveBeenCalled();
    expect(readSignalHealth(ctx.stateDir)).toBeNull();
    const consent = (decision:'granted'|'revoked') => recordConversationIngestionConsent(ctx.workspaceDir,'openclaw',{
      decision,decidedVia:'owner_directive',disclosureVersion:'fixture',evidenceRef:'fixture',
    });
    expect(consent('granted').ok).toBe(true);
    await runCorrectionObserverOptimizationCycle(ctx); // MISS alone is not enough
    expect(run).not.toHaveBeenCalled();
    seedHeldout(ctx);
    const before = readSignalHealth(ctx.stateDir);
    run.mockImplementationOnce(async () => {
      expect(consent('revoked').ok).toBe(true);
      return {updated:true,summary:'fixture',updates:{fir:{action:'add',weight:0.6,reasoning:'fixture'}}};
    });
    await runCorrectionObserverOptimizationCycle(ctx);
    expect(run).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({confirmedMissMessages:['first'],recentMessages:[],trajectoryHistory:[]}));
    expect(CorrectionCueLearner.get(ctx.stateDir).find('fir')).toBeUndefined();
    expect(readSignalHealth(ctx.stateDir)).toEqual(before);
  });

  it('skips unchanged or nonactionable inputs without extending cooldown, even if confirmedCount is nonzero', async () => {
    const ctx=workspace();const run=vi.spyOn(CorrectionObserver.prototype,'run').mockResolvedValue(noChanges);
    await runCorrectionObserverOptimizationCycle({...ctx,confirmedCount:1});
    expect(run).not.toHaveBeenCalled();
    expect(readSignalHealth(ctx.stateDir)).toBeNull();
    seedOpenClawMiss(ctx);seedHeldout(ctx);
    await runCorrectionObserverOptimizationCycle({...ctx,now:()=>new Date(activityAt)});
    const before=readSignalHealth(ctx.stateDir);
    expect(run).toHaveBeenCalledTimes(1);
    await runCorrectionObserverOptimizationCycle({...ctx,confirmedCount:1});
    expect(run).toHaveBeenCalledTimes(1);
    expect(readSignalHealth(ctx.stateDir)).toEqual(before);
  });

  it('uses a late attested MISS exactly once with immutable governed source and real independent holdout', async () => {
    const ctx=workspace();const {key}=governedFixture(ctx,'codex',false);
    const scope={workspaceDir:ctx.workspaceDir,domain:CORRECTION_CUE_DOMAIN_ID,targetId:CORRECTION_CUE_TARGET_ID};
    const run=vi.spyOn(CorrectionObserver.prototype,'run').mockResolvedValue(noChanges);
    const grant=withCurrentConversationConsentGeneration(ctx.workspaceDir,['codex'],value=>value)!;
    const db=new Database(ctx.dbPath);
    try {
      db.transaction(()=>{
        recordSampledCorrectionMissCandidate(db,{hostKind:'codex',detectionKey:key,storeRevision:7,nowIso:activityAt,consentGeneration:grant});
        recordSampledCorrectionMissCandidate(db,{hostKind:'codex',detectionKey:key,storeRevision:8,nowIso:activityAt,consentGeneration:'other'});
      }).immediate();
      expect(db.prepare('SELECT recalled,store_revision,outcome,sample_consent_generation FROM governance_cue_feedback WHERE detection_key=?').get(key)).toEqual({recalled:0,store_revision:7,outcome:'unknown',sample_consent_generation:grant});
    } finally {db.close();}
    await governedCycle(ctx,'codex');
    expect(run).not.toHaveBeenCalled();
    const delivery={...scope,target:{id:scope.targetId,active:true},source:{kind:'classifier' as const,evidenceRef:'late'},verdict:'positive' as const,
      detection:{detectionKey:key,hostKind:'codex',recalled:false,storeRevision:7,attribution:[]}};
    expect(recordCueFeedback(delivery)).toMatchObject({ok:true,outcome:'miss'});
    await governedCycle(ctx,'codex');
    expect(run).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({recentMessages:[],trajectoryHistory:[],confirmedMissMessages:['first fixture missed correction']}));
    expect(recordCueFeedback(delivery)).toMatchObject({ok:true,changed:false});
    await governedCycle(ctx,'codex');
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('does not consume input or retain a phantom cue after a failed write; retries same input', async () => {
    const ctx = workspace();
    seedOpenClawMiss(ctx);
    seedHeldout(ctx);
    const run = vi.spyOn(CorrectionObserver.prototype, 'run').mockResolvedValue({
      updated: true, summary:'fixture', updates:{fir:{action:'add',weight:0.6,reasoning:'fixture'}},
    });
    const learner = CorrectionCueLearner.get(ctx.stateDir);
    const flush = vi.spyOn(learner, 'flush').mockImplementationOnce(() => { throw new Error('fixture IO failure'); });
    await runCorrectionObserverOptimizationCycle({...ctx,now:()=>new Date(activityAt)});
    expect(learner.find('fir')).toBeUndefined();
    expect(readSignalHealth(ctx.stateDir)).toMatchObject({observerLastSuccessAt:null,observerConsecutiveFailures:1,observerLastFailureCodes:{openclaw:'keyword_store_failed'}});
    expect(readSignalHealth(ctx.stateDir)?.observerInputDigests?.openclaw).toBeUndefined();
    flush.mockRestore();
    await runCorrectionObserverOptimizationCycle({...ctx,now:()=>new Date(Date.parse(activityAt)+120_000)});
    expect(run).toHaveBeenCalledTimes(2);
    expect(learner.find('fir')).toBeDefined();
    expect(readSignalHealth(ctx.stateDir)?.observerLastFailureCodes?.openclaw).toBeUndefined();
    _resetCorrectionCueCache();
    _resetCorrectionCueLearnerInstance();
    expect(CorrectionCueLearner.get(ctx.stateDir).find('fir')).toBeDefined();
    await runCorrectionObserverOptimizationCycle({...ctx,now:()=>new Date(Date.parse(activityAt)+121_000)});
    expect(run).toHaveBeenCalledTimes(2);
  });

  it('drains more than one bounded MISS batch without reprocessing consumed evidence', async () => {
    const ctx=workspace();
    const db=new Database(ctx.dbPath);
    const keys:string[]=[];
    try {
      const insert=db.prepare(`INSERT INTO user_turns(session_id,turn_index,raw_text,raw_excerpt,correction_detected,created_at)
        VALUES ('s1',?, 'private fixture', ?,1,?)`);
      for(let n=3;n<16;n++) keys.push(`openclaw|s1|user_turn:${insert.run(n,`fixture correction ${n}`,activityAt).lastInsertRowid}`);
    } finally {db.close();}
    const scope={workspaceDir:ctx.workspaceDir,domain:CORRECTION_CUE_DOMAIN_ID,targetId:CORRECTION_CUE_TARGET_ID};
    expect(assignCueIdentities({...scope,terms:['fixture cue']}).ok).toBe(true);
    expect(recordConversationIngestionConsent(ctx.workspaceDir,'openclaw',{decision:'granted',decidedVia:'owner_directive',disclosureVersion:'fixture',evidenceRef:'fixture'}).ok).toBe(true);
    for(const key of keys) expect(recordCueFeedback({...scope,target:{id:scope.targetId,active:true},source:{kind:'classifier',evidenceRef:key},
      verdict:'positive',detection:{hostKind:'openclaw',detectionKey:key,recalled:false,storeRevision:1,attribution:[]}})).toMatchObject({ok:true,outcome:'miss'});
    seedHeldout(ctx);
    const run=vi.spyOn(CorrectionObserver.prototype,'run').mockResolvedValue(noChanges);
    await runCorrectionObserverOptimizationCycle(ctx);
    await runCorrectionObserverOptimizationCycle(ctx);
    await runCorrectionObserverOptimizationCycle(ctx);
    expect(run).toHaveBeenCalledTimes(2);
    const batches=run.mock.calls.map(call=>call[0].confirmedMissMessages!);
    expect(batches.map(batch=>batch.length)).toEqual([12,1]);
    expect(new Set(batches.flat()).size).toBe(13);
    const verify=new Database(ctx.dbPath,{readonly:true});
    try {expect(verify.prepare("SELECT COUNT(*) AS count FROM governance_cue_feedback WHERE observer_consumed_at IS NOT NULL").get()).toEqual({count:13});}
    finally {verify.close();}
  });

  it('does not learn a literal cue from an ordinary, non-adjudicated legacy message', async () => {
    const ctx=workspace();
    const run=vi.spyOn(CorrectionObserver.prototype,'run').mockResolvedValue({updated:true,summary:'fixture',updates:{fir:{action:'add',weight:0.6,reasoning:'fixture'}}});
    await runCorrectionObserverOptimizationCycle(ctx);
    expect(run).not.toHaveBeenCalled();
    expect(CorrectionCueLearner.get(ctx.stateDir).find('fir')).toBeUndefined();
    expect(readSignalHealth(ctx.stateDir)).toBeNull();
  });

  it('backs off repeated failures per host, retains new actual MISS, caps delay, and resets after recovery', async () => {
    const ctx=workspace();const codex=governedFixture(ctx,'codex');governedFixture(ctx,'workbuddy');
    const start=Date.parse(activityAt)+2*86_400_000;
    const run=vi.spyOn(CorrectionObserver.prototype,'run').mockRejectedValue(new Error('private model failure'));
    const cycle=(minute:number,hostKind:'codex'|'workbuddy'='codex') => governedCycle(ctx,hostKind,()=>new Date(start+minute*60_000));
    await cycle(0);
    expect(readSignalHealth(ctx.stateDir)?.observerRetryReceipts?.codex).toEqual({failedAt:new Date(start).toISOString(),attempts:1});
    await cycle(1);expect(run).toHaveBeenCalledTimes(1);
    await cycle(1,'workbuddy');expect(run).toHaveBeenCalledTimes(2);
    await cycle(2);expect(run).toHaveBeenCalledTimes(3);
    await cycle(5);expect(run).toHaveBeenCalledTimes(3);
    await cycle(6);await cycle(14);await cycle(30);await cycle(59);
    expect(run).toHaveBeenCalledTimes(6);
    expect(readSignalHealth(ctx.stateDir)?.observerRetryReceipts?.codex?.attempts).toBe(5);
    codex.addTraining();run.mockResolvedValue(noChanges);
    await cycle(60);
    expect(run).toHaveBeenCalledTimes(7);
    expect(run.mock.calls[6]![0].confirmedMissMessages).toContain('new authorized missed correction');
    const receipt=readSignalHealth(ctx.stateDir);
    expect(receipt?.observerRetryReceipts?.codex).toBeUndefined();
    expect(receipt?.observerRetryReceipts?.workbuddy?.attempts).toBe(1);
    expect(receipt?.observerLastFailureCodes?.codex).toBeUndefined();
    expect(receipt?.observerLastFailureCodes?.workbuddy).toBe('model_dispatch_failed');
    expect(JSON.stringify(receipt)).not.toContain('private model failure');
  });

  it('does not dispatch or consume a MISS when no neutral heldout examples remain under the active matcher', async () => {
    const ctx=workspace();seedOpenClawMiss(ctx);seedHeldout(ctx);
    const learner=CorrectionCueLearner.get(ctx.stateDir);
    learner.add({term:'please',weight:0.7,source:'user'});
    const run=vi.spyOn(CorrectionObserver.prototype,'run').mockResolvedValue(noChanges);
    await runCorrectionObserverOptimizationCycle(ctx);
    expect(run).not.toHaveBeenCalled();
    expect(readSignalHealth(ctx.stateDir)).toBeNull();
    const db=new Database(ctx.dbPath,{readonly:true});
    try {expect(db.prepare('SELECT COUNT(*) AS n FROM governance_cue_feedback WHERE observer_consumed_at IS NOT NULL').get()).toEqual({n:0});} finally {db.close();}
  });

  it('does not starve a valid selected batch when unrelated current feedback arrives during model dispatch', async () => {
    const ctx=workspace();seedOpenClawMiss(ctx);seedHeldout(ctx);
    const scope={workspaceDir:ctx.workspaceDir,domain:CORRECTION_CUE_DOMAIN_ID,targetId:CORRECTION_CUE_TARGET_ID};
    const run=vi.spyOn(CorrectionObserver.prototype,'run').mockImplementationOnce(async()=>{
      const db=new Database(ctx.dbPath);
      let rowId:number|bigint;
      try {
        const earlier=new Date(Date.parse(activityAt)-60_000).toISOString();
        db.prepare('INSERT INTO sessions VALUES (?,?,?)').run('older',earlier,earlier);
        rowId=db.prepare(`INSERT INTO user_turns(session_id,turn_index,raw_text,raw_excerpt,correction_detected,created_at)
          VALUES ('older',1,'older unrelated','older unrelated',0,?)`).run(earlier).lastInsertRowid;
      } finally {db.close();}
      expect(recordCueFeedback({...scope,target:{id:scope.targetId,active:true},source:{kind:'classifier',evidenceRef:'older-verdict'},
        verdict:'negative',detection:{hostKind:'openclaw',detectionKey:'openclaw|older|user_turn:'+rowId,recalled:false,storeRevision:1,attribution:[]}})).toMatchObject({ok:true,outcome:'tn'});
      return noChanges;
    });
    await runCorrectionObserverOptimizationCycle(ctx);
    expect(run).toHaveBeenCalledTimes(1);
    const verify=new Database(ctx.dbPath,{readonly:true});
    try {expect(verify.prepare("SELECT COUNT(*) AS count FROM governance_cue_feedback WHERE observer_consumed_at IS NOT NULL").get()).toEqual({count:1});}finally{verify.close();}
    expect(readSignalHealth(ctx.stateDir)?.observerConsecutiveFailures).toBe(0);
  });

  it('fences changed semantic verdict before synchronous ADD and records no success for stale evidence', async () => {
    const ctx=workspace();seedOpenClawMiss(ctx);seedHeldout(ctx);
    const scope={workspaceDir:ctx.workspaceDir,domain:CORRECTION_CUE_DOMAIN_ID,targetId:CORRECTION_CUE_TARGET_ID};
    const run=vi.spyOn(CorrectionObserver.prototype,'run').mockImplementationOnce(async()=>{
      const db=new Database(ctx.dbPath,{readonly:true});
      const row=db.prepare("SELECT rowid AS rowid FROM user_turns WHERE session_id='s1' AND turn_index=1").get() as {rowid:number};
      db.close();
      expect(recordCueFeedback({...scope,target:{id:scope.targetId,active:true},source:{kind:'owner_semantic',evidenceRef:'owner-correction'},
        verdict:'negative',detection:{hostKind:'openclaw',detectionKey:'openclaw|s1|user_turn:'+row.rowid,recalled:false,storeRevision:1,attribution:[]}})).toMatchObject({ok:true,outcome:'tn'});
      return {updated:true,summary:'fixture',updates:{fir:{action:'add',weight:0.6,reasoning:'fixture'}}};
    });
    await runCorrectionObserverOptimizationCycle(ctx);
    expect(run).toHaveBeenCalledTimes(1);
    expect(CorrectionCueLearner.get(ctx.stateDir).find('fir')).toBeUndefined();
    const verify=new Database(ctx.dbPath,{readonly:true});
    try {expect(verify.prepare("SELECT COUNT(*) AS count FROM governance_cue_feedback WHERE observer_consumed_at IS NOT NULL").get()).toEqual({count:0});}finally{verify.close();}
    expect(readSignalHealth(ctx.stateDir)).toBeNull();
  });

  it('shares successful cooldown without consuming another host’s pending MISS', async () => {
    const ctx=workspace();governedFixture(ctx,'codex');governedFixture(ctx,'workbuddy');
    const run=vi.spyOn(CorrectionObserver.prototype,'run').mockResolvedValue(noChanges);
    const start=Date.parse(activityAt)+2*86_400_000;
    await governedCycle(ctx,'codex',()=>new Date(start),15*60_000);
    await governedCycle(ctx,'workbuddy',()=>new Date(start+14*60_000),15*60_000);
    expect(run).toHaveBeenCalledTimes(1);
    await governedCycle(ctx,'workbuddy',()=>new Date(start+16*60_000),15*60_000);
    expect(run).toHaveBeenCalledTimes(2);
    expect(readSignalHealth(ctx.stateDir)?.observerInputDigests).toMatchObject({codex:expect.any(String),workbuddy:expect.any(String)});
  });

  it('logs only an error category even when a model exception quotes a private response', async () => {
    const ctx = workspace();
    seedOpenClawMiss(ctx);seedHeldout(ctx);
    // Exercise the real Core validator, stubbing only the provider adapter.
    const fake = new TestDoubleRuntimeAdapter({
      onFetchOutput: (runId) => ({ runId, payload: { updated: 'invalid', summary: 'NEVER_LOG_PRIVATE_TURN' } }),
    });
    vi.spyOn(PiAiRuntimeAdapter.prototype, 'startRun').mockImplementation((input) => fake.startRun(input));
    vi.spyOn(PiAiRuntimeAdapter.prototype, 'pollRun').mockImplementation((runId) => fake.pollRun(runId));
    const respond = vi.spyOn(PiAiRuntimeAdapter.prototype, 'fetchOutput').mockImplementation((runId) => fake.fetchOutput(runId));
    const warn = vi.fn();
    const onCycleError = vi.fn();
    await runCorrectionObserverOptimizationCycle({ ...ctx, logger: { warn }, onCycleError });
    expect(respond).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledExactlyOnceWith('[PD:CorrectionObserver] Correction observer cycle failed: model_output_invalid');
    expect(onCycleError).toHaveBeenCalledExactlyOnceWith('Correction observer cycle failed: model_output_invalid');
    expect(readSignalHealth(ctx.stateDir)).toMatchObject({ observerLastSuccessAt: null, observerConsecutiveFailures: 1 });
    expect(readSignalHealth(ctx.stateDir)?.observerInputDigests).toBeUndefined();
  });

  it('does not mutate the dictionary or health if the host stops during dispatch', async () => {
    const ctx = workspace();
    seedOpenClawMiss(ctx);seedHeldout(ctx);
    const dictionaryPath = path.join(ctx.stateDir, 'correction_keywords.json');
    const learner = CorrectionCueLearner.get(ctx.stateDir);
    learner.add({ term: 'existing', weight: 0.4, source: 'user' });
    const before = fs.readFileSync(dictionaryPath);
    let stale = false;
    const run = vi.spyOn(CorrectionObserver.prototype, 'run').mockImplementation(async () => {
      stale = true;
      return {
        updated: true,
        summary: 'this must not persist',
        updates: { 'test cue': { action: 'add', weight: 0.6, reasoning: 'fixture' } },
      };
    });
    await runCorrectionObserverOptimizationCycle({ ...ctx, isStale: () => stale });
    expect(run).toHaveBeenCalledTimes(1);
    expect(readSignalHealth(ctx.stateDir)).toBeNull();
    expect(fs.readFileSync(dictionaryPath)).toEqual(before);
    expect(learner.find('test cue')).toBeUndefined();
  });

  it('does not initialize a missing trajectory; records one failed cycle without dispatch', async () => {
    const ctx = workspace({ withTrajectory: false });
    const run = vi.spyOn(CorrectionObserver.prototype, 'run').mockResolvedValue(noChanges);
    const onCycleError = vi.fn();
    await runCorrectionObserverOptimizationCycle({ ...ctx, onCycleError });
    expect(run).not.toHaveBeenCalled();
    expect(onCycleError).toHaveBeenCalledExactlyOnceWith('Correction observer cycle failed: trajectory_read_failed');
    expect(readSignalHealth(ctx.stateDir)).toMatchObject({
      observerLastSuccessAt: null,
      observerConsecutiveFailures: 1,
    });
    expect(fs.existsSync(ctx.dbPath)).toBe(false);
  });

  it('refuses new terms in a legacy over-cap store without changing it or leaking into another workspace', () => {
    const a = workspace({ withTrajectory: false });
    const b = workspace({ withTrajectory: false });
    const owner = [
      { term: 'seed cue', source: 'seed', weight: 0.1, addedAt: activityAt },
      { term: 'owner cue', source: 'user', weight: 0.1, addedAt: activityAt },
    ] as const;
    const learned = Array.from({ length: MAX_CORRECTION_KEYWORDS + 7 }, (_, i) => ({
      term: `learned-${i}`,
      source: 'llm' as const,
      weight: i < 5 ? 0.2 : 0.7,
      addedAt: activityAt,
    }));
    saveCorrectionKeywordStore(a.stateDir, { keywords: [...owner, ...learned], version: 1, lastOptimizedAt: activityAt });
    const bBefore = loadCorrectionKeywordStore(b.stateDir);
    const learner = CorrectionCueLearner.get(a.stateDir);

    expect(() => learner.add({ term: 'new cue', source: 'llm', weight: 0.6 })).toThrow('no automatic eviction');
    const saved = loadCorrectionKeywordStore(a.stateDir);
    expect(saved.keywords).toEqual([...owner, ...learned]);
    expect(learner.find('new cue')).toBeUndefined();
    expect(loadCorrectionKeywordStore(b.stateDir)).toEqual(bBefore);
    expect(CorrectionCueLearner.get(b.stateDir).find('new cue')).toBeUndefined();
    expect(fs.readdirSync(a.stateDir)).toEqual(['correction_keywords.json']);
  });

  it('does not throw or write when the health callback also fails', () => {
    const ctx = workspace({ withTrajectory: false });
    const onError = vi.fn(() => { throw new Error('audit failed'); });
    expect(() => updateSignalHealth(ctx.stateDir, () => { throw new Error('mutation failed'); }, onError)).not.toThrow();
    expect(onError).toHaveBeenCalledExactlyOnceWith(ctx.workspaceDir, expect.objectContaining({ message: 'mutation failed' }));
    expect(readSignalHealth(ctx.stateDir)).toBeNull();
  });
});

describe('worker-only correction observer controls', () => {
  it('checks cooldown before opening the trajectory and never refreshes the cooldown timestamp', async () => {
    const ctx = workspace();
    const run = vi.spyOn(CorrectionObserver.prototype, 'run').mockResolvedValue(noChanges);
    const openTrajectory = vi.fn(() => { throw new Error('cooldown must not open SQLite'); });
    updateSignalHealth(ctx.stateDir, (s) => { s.observerLastSuccessAt = activityAt; });
    const before = fs.readFileSync(path.join(ctx.stateDir, 'signal-health.json'));
    await runCorrectionObserverOptimizationCycle({
      ...ctx, openTrajectory, minIntervalMs: 15 * 60_000, now: () => new Date('2026-02-03T10:14:59.999Z'),
    });
    expect(openTrajectory).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
    expect(fs.readFileSync(path.join(ctx.stateDir, 'signal-health.json'))).toEqual(before);
  });

  it('does not open the trajectory or spend a cooldown when the API key is not configured', async () => {
    const ctx = workspace();
    vi.stubEnv('PD_TEST_CORRECTION_CYCLE_KEY', '');
    const openTrajectory = vi.fn(() => { throw new Error('unconfigured observer must not open SQLite'); });
    const run = vi.spyOn(CorrectionObserver.prototype, 'run').mockResolvedValue(noChanges);
    await runCorrectionObserverOptimizationCycle({ ...ctx, openTrajectory, minIntervalMs: 10 });
    expect(openTrajectory).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
    expect(readSignalHealth(ctx.stateDir)).toBeNull();
  });

  it.each(['openclaw','codex','workbuddy'] as const)('accepts a 12-second healthy result on the actual %s shared worker path', async (hostKind) => {
    const ctx=workspace();
    if (hostKind==='openclaw') {seedOpenClawMiss(ctx);seedHeldout(ctx);}
    else governedFixture(ctx,hostKind);
    const run=vi.spyOn(CorrectionObserver.prototype,'run').mockImplementation(async()=>{
      await new Promise(resolve=>setTimeout(resolve,12_000));
      return noChanges;
    });
    vi.useFakeTimers();
    try {
      const active=hostKind==='openclaw'?runCorrectionObserverOptimizationCycle(ctx):
        runWorkerCorrectionObserverTail({workspaceDir:ctx.workspaceDir,hostKind});
      await vi.advanceTimersByTimeAsync(10_000);
      expect(run).toHaveBeenCalledOnce();
      expect(readSignalHealth(ctx.stateDir)).toBeNull(); // still executing, not silently capped
      await vi.advanceTimersByTimeAsync(2_000);
      await active;
      expect(readSignalHealth(ctx.stateDir)).toMatchObject({observerLastSuccessAt:expect.any(String),observerConsecutiveFailures:0});
      const db=new Database(ctx.dbPath,{readonly:true});
      try{expect(db.prepare('SELECT COUNT(*) AS count FROM governance_cue_feedback WHERE observer_consumed_at IS NOT NULL AND host_kind=?').get(hostKind)).toEqual({count:1});}
      finally{db.close();}
    } finally {vi.useRealTimers();}
  });

  it.each([0, 75, 999])('skips an exhausted parent allocation without opening evidence or charging a failure', async (remainingParentBudgetMs) => {
    const ctx=workspace();seedOpenClawMiss(ctx);seedHeldout(ctx);
    const openTrajectory=vi.fn(()=>{throw new Error('exhausted window must not read');});
    const run=vi.spyOn(CorrectionObserver.prototype,'run');
    await runCorrectionObserverOptimizationCycle({...ctx,remainingParentBudgetMs,openTrajectory});
    expect(openTrajectory).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
    expect(readSignalHealth(ctx.stateDir)).toBeNull();
  });

  it.each([
    {error:new PDRuntimeError('output_invalid','PRIVATE RESPONSE',{truncated:true,stopReason:'length'}),code:'model_output_truncated'},
    {error:new PDRuntimeError('output_invalid','PRIVATE RESPONSE',{evidencePack:{truncated:true,stopReason:'length'}}),code:'model_output_truncated'},
    {error:new PDRuntimeError('output_invalid','PRIVATE RESPONSE',{evidencePack:{truncated:false,stopReason:'length'}}),code:'model_output_invalid'},
    {error:new PDRuntimeError('output_invalid','PRIVATE RESPONSE contains length'),code:'model_output_invalid'},
    {error:new Error('PRIVATE RESPONSE contains timeout and finish_reason length'),code:'model_dispatch_failed'},
    {error:new PDRuntimeError('timeout','PRIVATE RESPONSE'),code:'model_timeout'},
  ])('records trustworthy fixed category $code, not model/error body', async ({error,code}) => {
    const ctx=workspace();seedOpenClawMiss(ctx);seedHeldout(ctx);
    const run=vi.spyOn(CorrectionObserver.prototype,'run').mockRejectedValue(error);
    const warn=vi.fn();
    await runCorrectionObserverOptimizationCycle({...ctx,logger:{warn}});
    expect(run).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledExactlyOnceWith(`[PD:CorrectionObserver] Correction observer cycle failed: ${code}`);
    expect(readSignalHealth(ctx.stateDir)?.observerLastFailureCodes?.openclaw).toBe(code);
    expect(JSON.stringify(readSignalHealth(ctx.stateDir))).not.toContain('PRIVATE RESPONSE');
  });

  it('returns at the timeout and ignores the verdict even if the model subsequently resolves', async () => {
    const ctx = workspace();
    seedOpenClawMiss(ctx);seedHeldout(ctx);
    const learner = CorrectionCueLearner.get(ctx.stateDir);
    let resolveModel: (result: CorrectionObserverOutputV1) => void = () => undefined;
    const run = vi.spyOn(CorrectionObserver.prototype, 'run').mockImplementation(() => new Promise((resolve) => {
      resolveModel = resolve;
    }));
    vi.useFakeTimers();
    try {
      const onCycleError = vi.fn();
      const active = runCorrectionObserverOptimizationCycle({ ...ctx, timeoutMs: 7, onCycleError });
      await vi.advanceTimersByTimeAsync(7);
      await active;
      expect(run).toHaveBeenCalledTimes(1);
      expect(onCycleError).toHaveBeenCalledExactlyOnceWith('Correction observer cycle failed: model_timeout');
      expect(readSignalHealth(ctx.stateDir)).toMatchObject({ observerLastSuccessAt: null, observerConsecutiveFailures: 1 });
      resolveModel({
        updated: true, summary: 'late result',
        updates: { 'late cue': { action: 'add', weight: 0.6, reasoning: 'too late' } },
      });
      await vi.advanceTimersByTimeAsync(1);
      expect(learner.find('late cue')).toBeUndefined();
      const db = new Database(ctx.dbPath,{readonly:true});
      try {expect(db.prepare('SELECT COUNT(*) AS count FROM governance_cue_feedback WHERE observer_consumed_at IS NOT NULL').get()).toEqual({count:0});} finally {db.close();}
      expect(readSignalHealth(ctx.stateDir)).toMatchObject({ observerLastSuccessAt: null, observerConsecutiveFailures: 1 });
    } finally {
      vi.useRealTimers();
    }
  });
});
