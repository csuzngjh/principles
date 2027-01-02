import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { applyTrajectorySchemaBase, CorrectionObserver, MAX_CORRECTION_KEYWORDS, PiAiRuntimeAdapter, TestDoubleRuntimeAdapter, type CorrectionObserverOutputV1 } from '@principles/core/runtime';
import { resolveTrajectoryDbPath } from '@principles/core/runtime/storage-paths';
import {
  CorrectionCueLearner,
  recordCueFeedback, recordConversationIngestionConsent, createConsentLedgerSourceMaterialAuthorization, CORRECTION_CUE_DOMAIN_ID, CORRECTION_CUE_TARGET_ID,
  KeywordOptimizationService,
  readSignalHealth,
  loadCorrectionKeywordStore,
  saveCorrectionKeywordStore,
  resolveObserverConfig,
  runCorrectionObserverOptimizationCycle,
  updateSignalHealth,
  _resetCorrectionCueCache,
  _resetCorrectionCueLearnerInstance,
} from '../src/index.js';

import { assignCueIdentities } from '../src/cue-state.js';
import { openCorrectionTrajectory } from '../src/correction-trajectory-reader.js';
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

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  KeywordOptimizationService.reset();
  _resetCorrectionCueCache();
  _resetCorrectionCueLearnerInstance();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe('shared correction observation cycle', () => {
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

  it('uses only authorized current cue statistics, omits unavailable counts and does not re-dispatch a consumed input', async () => {
    const ctx=workspace();
    const learner=CorrectionCueLearner.get(ctx.stateDir);
    learner.add({term:'tracked cue',weight:0.6,source:'llm',truePositiveCount:99,falsePositiveCount:88});
    learner.add({term:'not assigned',weight:0.5,source:'llm',truePositiveCount:99,falsePositiveCount:88});
    const scope={workspaceDir:ctx.workspaceDir,domain:CORRECTION_CUE_DOMAIN_ID,targetId:CORRECTION_CUE_TARGET_ID};
    const ids=assignCueIdentities({...scope,terms:['tracked cue']});
    if(!ids.ok) throw new Error(ids.reason);
    for(const host of ['openclaw','codex','workbuddy'] as const) {
      recordConversationIngestionConsent(ctx.workspaceDir,host,{decision:'granted',decidedVia:'owner_directive',disclosureVersion:'fixture',evidenceRef:host});
      const detectionKey=host+':event';
      const result=recordCueFeedback({...scope,target:{id:scope.targetId,active:true},source:{kind:'classifier',evidenceRef:detectionKey},verdict:host==='openclaw'?'positive':'negative',detection:{detectionKey,hostKind:host,recalled:true,storeRevision:1,attribution:[{cueId:ids.ids['tracked cue']!,start:0,end:3}]}});
      expect(result).toMatchObject({ok:true});
    }
    const bytes=fs.readFileSync(path.join(ctx.stateDir,'correction_keywords.json'),'utf8');
    const run=vi.spyOn(CorrectionObserver.prototype,'run').mockResolvedValue(noChanges);
    await runCorrectionObserverOptimizationCycle({...ctx,hostKind:'openclaw'});
    const entries=run.mock.calls[0]![0].keywordStoreSummary.terms;
    expect(entries.find(k=>k.term==='tracked cue')).toMatchObject({truePositiveCount:1,falsePositiveCount:0});
    expect(entries.find(k=>k.term==='not assigned')).not.toHaveProperty('truePositiveCount');
    await runCorrectionObserverOptimizationCycle({...ctx,hostKind:'openclaw'});
    expect(run).toHaveBeenCalledTimes(1);
    await runCorrectionObserverOptimizationCycle({...ctx,hostKind:'codex'});
    const codex=run.mock.calls[1]![0].keywordStoreSummary.terms;
    expect(codex.find(k=>k.term==='tracked cue')).toMatchObject({truePositiveCount:0,falsePositiveCount:1});
    recordConversationIngestionConsent(ctx.workspaceDir,'workbuddy',{decision:'revoked',decidedVia:'owner_directive',disclosureVersion:'fixture',evidenceRef:'revoked'});
    await runCorrectionObserverOptimizationCycle({...ctx,hostKind:'workbuddy'});
    const wb=run.mock.calls[2]![0].keywordStoreSummary.terms.find(k=>k.term==='tracked cue');
    expect(wb).not.toHaveProperty('falsePositiveCount');
    expect(fs.readFileSync(path.join(ctx.stateDir,'correction_keywords.json'),'utf8')).toBe(bytes);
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
    expect(run).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({recentMessages:['first','second'],confirmedMissMessages:[]}));
    const consent = (decision:'granted'|'revoked') => recordConversationIngestionConsent(ctx.workspaceDir,'openclaw',{
      decision,decidedVia:'owner_directive',disclosureVersion:'fixture',evidenceRef:'fixture',
    });
    expect(consent('granted').ok).toBe(true);
    const before = readSignalHealth(ctx.stateDir);
    run.mockImplementationOnce(async () => {
      expect(consent('revoked').ok).toBe(true);
      return {updated:true,summary:'fixture',updates:{fir:{action:'add',weight:0.6,reasoning:'fixture'}}};
    });
    await runCorrectionObserverOptimizationCycle(ctx);
    expect(run).toHaveBeenNthCalledWith(2,expect.objectContaining({confirmedMissMessages:['first']}));
    expect(CorrectionCueLearner.get(ctx.stateDir).find('fir')).toBeUndefined();
    expect(readSignalHealth(ctx.stateDir)).toEqual(before);
  });

  it('skips unchanged input without extending cooldown, but accepts newly confirmed evidence', async () => {
    const ctx = workspace();
    const run = vi.spyOn(CorrectionObserver.prototype, 'run').mockResolvedValue(noChanges);
    await runCorrectionObserverOptimizationCycle({ ...ctx, now: () => new Date(activityAt) });
    const before = readSignalHealth(ctx.stateDir);
    expect(before?.observerInputDigests?.openclaw).toMatch(/^[a-f0-9]{64}$/);
    expect(run).toHaveBeenCalledTimes(1);

    await runCorrectionObserverOptimizationCycle(ctx);
    expect(run).toHaveBeenCalledTimes(1);
    expect(readSignalHealth(ctx.stateDir)).toEqual(before);

    await runCorrectionObserverOptimizationCycle({ ...ctx, confirmedCount: 1 });
    expect(run).toHaveBeenCalledTimes(2);
  });

  it('uses a late attested MISS with unchanged text exactly once, even without fresh user excerpts', async () => {
    const ctx = workspace();
    const scope = { workspaceDir: ctx.workspaceDir, domain: CORRECTION_CUE_DOMAIN_ID, targetId: CORRECTION_CUE_TARGET_ID };
    assignCueIdentities({...scope, terms: ['fixture cue']});
    recordConversationIngestionConsent(ctx.workspaceDir, 'codex', { decision: 'granted', decidedVia: 'owner_directive', disclosureVersion: 'fixture', evidenceRef: 'grant' });
    const run = vi.spyOn(CorrectionObserver.prototype, 'run').mockResolvedValue(noChanges);
    const openTrajectory = () => ({
      sourceKind: 'governance-observations' as const,
      listRecentSessions: () => [],
      listUserTurnsForSession: () => [],
      listConfirmedMissExcerpts: () => {
        const db = new Database(ctx.dbPath, {readonly:true});
        try {
          if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='governance_cue_feedback'").get()) return [];
          const row = db.prepare(`SELECT outcome,observer_consumed_at,contribution_key AS evidenceKey,
            json_array(updated_at,owner_verdict,owner_evidence_ref,classifier_verdict,classifier_evidence_ref) AS feedbackVersion
            FROM governance_cue_feedback WHERE detection_key='sample-1'`).get() as {outcome:string;observer_consumed_at:string|null;evidenceKey:string;feedbackVersion:string} | undefined;
          return row?.outcome === 'miss' && row.observer_consumed_at === null
            ? [{evidenceKey:row.evidenceKey,feedbackVersion:row.feedbackVersion,excerpt:'fixture missed correction'}] : [];
        } finally { db.close(); }
      },
      isSourceAuthorized: () => createConsentLedgerSourceMaterialAuthorization(ctx.workspaceDir).isHostSourceMaterialAuthorized('codex').authorized,
    });
    const cycle = () => runCorrectionObserverOptimizationCycle({...ctx, hostKind: 'codex', openTrajectory});
    await cycle();
    expect(run).not.toHaveBeenCalled();
    const grant = withCurrentConversationConsentGeneration(ctx.workspaceDir,['codex'], value => value)!;
    const db = new Database(ctx.dbPath);
    try {
      db.transaction(() => {
        recordSampledCorrectionMissCandidate(db, {hostKind:'codex', detectionKey:'sample-1', storeRevision:7, nowIso:activityAt,consentGeneration:grant});
        recordSampledCorrectionMissCandidate(db, {hostKind:'codex', detectionKey:'sample-1', storeRevision:8, nowIso:activityAt,consentGeneration:'grant-2'});
      }).immediate();
      expect(db.prepare("SELECT recalled,store_revision,outcome,sample_consent_generation FROM governance_cue_feedback").all()).toEqual([{recalled:0,store_revision:7,outcome:'unknown',sample_consent_generation:grant}]);
    } finally { db.close(); }
    await cycle();
    expect(run).not.toHaveBeenCalled(); // pending samples are not semantic evidence
    const delivery = {
      ...scope, target: { id: scope.targetId, active:true },
      source: { kind:'classifier' as const, evidenceRef:'classifier-sample-1' },
      verdict: 'positive' as const,
      detection: { detectionKey:'sample-1', hostKind:'codex', recalled:false, storeRevision:7, attribution:[] },
    };
    expect(recordCueFeedback(delivery)).toMatchObject({ok:true,outcome:'miss'});
    await cycle();
    expect(run).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      recentMessages: [], confirmedMissMessages:['fixture missed correction'], feedbackCounts: {tp:0,fp:0,miss:1,tn:0},
    }));
    expect(recordCueFeedback(delivery)).toMatchObject({ok:true,changed:false});
    await cycle();
    expect(run).toHaveBeenCalledTimes(1);
    recordConversationIngestionConsent(ctx.workspaceDir, 'codex', {decision:'revoked',decidedVia:'owner_directive',disclosureVersion:'fixture',evidenceRef:'revoke'});
    await cycle();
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
    await runCorrectionObserverOptimizationCycle(ctx);
    expect(learner.find('fir')).toBeUndefined();
    expect(readSignalHealth(ctx.stateDir)).toMatchObject({observerLastSuccessAt:null,observerConsecutiveFailures:1,observerLastFailureCodes:{openclaw:'keyword_store_failed'}});
    expect(readSignalHealth(ctx.stateDir)?.observerInputDigests?.openclaw).toBeUndefined();
    flush.mockRestore();
    await runCorrectionObserverOptimizationCycle(ctx);
    expect(run).toHaveBeenCalledTimes(2);
    expect(learner.find('fir')).toBeDefined();
    expect(readSignalHealth(ctx.stateDir)?.observerLastFailureCodes?.openclaw).toBeUndefined();
    _resetCorrectionCueCache();
    _resetCorrectionCueLearnerInstance();
    expect(CorrectionCueLearner.get(ctx.stateDir).find('fir')).toBeDefined();
    await runCorrectionObserverOptimizationCycle(ctx);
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
    vi.spyOn(CorrectionObserver.prototype,'run').mockResolvedValue({updated:true,summary:'fixture',updates:{fir:{action:'add',weight:0.6,reasoning:'fixture'}}});
    await runCorrectionObserverOptimizationCycle(ctx);
    expect(CorrectionCueLearner.get(ctx.stateDir).find('fir')).toBeUndefined();
    expect(readSignalHealth(ctx.stateDir)?.observerConsecutiveFailures).toBe(0);
  });

  it('shares cooldown without consuming another host’s earlier turns; catches late input with an unchanged timestamp', async () => {
    const ctx = workspace();
    const run = vi.spyOn(CorrectionObserver.prototype, 'run').mockResolvedValue(noChanges);
    const minute = (value: number) => new Date(Date.UTC(2026, 1, 3, 10, value));
    const workbuddyTurns = [{ rawExcerpt: 'WorkBuddy older input', createdAt: '2026-02-03T09:59:00.000Z', correctionDetected: false, correctionCue: null }];
    const openWorkbuddy = vi.fn(() => ({
      listRecentSessions: () => [{ sessionId: 's1', updatedAt: '2026-02-03T09:59:00.000Z' }],
      listUserTurnsForSession: () => workbuddyTurns,
      isSourceAuthorized: () => true,
    }));
    const cycle = (value: number) => runCorrectionObserverOptimizationCycle({
      ...ctx, hostKind: 'workbuddy', openTrajectory: openWorkbuddy,
      now: () => minute(value), minIntervalMs: 15 * 60_000,
    });
    await runCorrectionObserverOptimizationCycle({ ...ctx, hostKind: 'codex', now: () => minute(0) });
    await cycle(14);
    expect(openWorkbuddy).not.toHaveBeenCalled();
    expect(run).toHaveBeenCalledTimes(1);

    await cycle(16);
    expect(run).toHaveBeenNthCalledWith(2, expect.objectContaining({ recentMessages: ['WorkBuddy older input'] }));
    const receipt = readSignalHealth(ctx.stateDir);
    expect(receipt?.observerInputDigests).toEqual({
      codex: expect.stringMatching(/^[a-f0-9]{64}$/),
      workbuddy: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    const file = path.join(ctx.stateDir, 'signal-health.json');
    expect(fs.readFileSync(file, 'utf8')).not.toContain('WorkBuddy older input');
    await cycle(31);
    expect(run).toHaveBeenCalledTimes(2);
    expect(readSignalHealth(ctx.stateDir)).toEqual(receipt);

    workbuddyTurns.push({ ...workbuddyTurns[0]!, rawExcerpt: 'Late input, same stored timestamp' });
    await cycle(32);
    expect(run).toHaveBeenNthCalledWith(3, expect.objectContaining({
      recentMessages: ['WorkBuddy older input', 'Late input, same stored timestamp'],
    }));
    expect(readSignalHealth(ctx.stateDir)?.observerInputDigests?.codex).toBe(receipt?.observerInputDigests?.codex);
  });

  it('logs only an error category even when a model exception quotes a private response', async () => {
    const ctx = workspace();
    // Exercise the real Core validator, stubbing only the provider adapter.
    const fake = new TestDoubleRuntimeAdapter({
      onFetchOutput: (runId) => ({ runId, payload: { updated: 'invalid', summary: 'NEVER_LOG_PRIVATE_TURN' } }),
    });
    vi.spyOn(PiAiRuntimeAdapter.prototype, 'startRun').mockImplementation((input) => fake.startRun(input));
    vi.spyOn(PiAiRuntimeAdapter.prototype, 'pollRun').mockImplementation((runId) => fake.pollRun(runId));
    const respond = vi.spyOn(PiAiRuntimeAdapter.prototype, 'fetchOutput').mockImplementation((runId) => fake.fetchOutput(runId));
    const warn = vi.fn();
    const onCycleError = vi.fn();
    await runCorrectionObserverOptimizationCycle({ ...ctx, hostKind: 'codex', logger: { warn }, onCycleError });
    expect(respond).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledExactlyOnceWith('[PD:CorrectionObserver] Correction observer cycle failed: model_dispatch_failed');
    expect(onCycleError).toHaveBeenCalledExactlyOnceWith('Correction observer cycle failed: model_dispatch_failed');
    expect(readSignalHealth(ctx.stateDir)).toMatchObject({ observerLastSuccessAt: null, observerConsecutiveFailures: 1 });
    expect(readSignalHealth(ctx.stateDir)?.observerInputDigests).toBeUndefined();
  });

  it('does not mutate the dictionary or health if the host stops during dispatch', async () => {
    const ctx = workspace();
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

  it('returns at the timeout and ignores the verdict even if the model subsequently resolves', async () => {
    const ctx = workspace();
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
      expect(readSignalHealth(ctx.stateDir)).toMatchObject({ observerLastSuccessAt: null, observerConsecutiveFailures: 1 });
    } finally {
      vi.useRealTimers();
    }
  });
});
