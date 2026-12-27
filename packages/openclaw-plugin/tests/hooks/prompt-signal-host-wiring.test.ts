/**
 * P2-2 (PR #2053) — cueFeedbackRecorder 的真实 factory/wiring 回归。
 *
 * 背景：`correction-observer-batch-confirm.test.ts` 把 `getSignalCollectorHost`
 * 整块 mock 掉了，因此 prompt.ts 里真正构造 host 的那段 wiring（recorder 闭包 →
 * 真实 CorrectionCueLearner）没有任何测试覆盖。"recorder 被注入"是一个只能由
 * 真实接线证明的事实——mock 调用次数证明不了它。
 *
 * 本套件只 mock 与断言无关的落盘/遥测（pain hook、SystemLogger）。host 本身走
 * prompt.ts 的真实实现，词库与 learner 都是真实的文件系统实例，每个 workspace
 * 用自己的临时目录，因此"不跨 workspace 泄漏"也变成可验证的事实。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';

vi.mock('../../src/hooks/pain.js', () => ({
  emitPainDetectedEvent: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../../src/core/system-logger.js', () => ({
  SystemLogger: { log: vi.fn() },
}));

import { getSignalCollectorHost, resetPromptStateForTest } from '../../src/hooks/prompt.js';
import { getDefaultPdConfig } from '@principles/core/runtime';
import { recordConversationIngestionConsent } from '@principles/host-runtime';
import { WorkspaceContext } from '../../src/core/workspace-context.js';
import { TrajectoryRegistry } from '../../src/core/trajectory.js';
import {
  CorrectionCueLearner,
  _resetCorrectionCueLearnerInstance,
  applyCueVerdictToRecordedDetection, openClawBatchCueEvidenceRef, recordCueFeedback, projectSettledVerdictsToCueFeedback,
  CORRECTION_CUE_DOMAIN_ID, CORRECTION_CUE_TARGET_ID, readActiveCueFeedbackStats, readCueFeedbackStats,
} from '@principles/host-runtime';

import { assignCueIdentities } from '../../../host-runtime/src/cue-state.js';
import { emitPainDetectedEvent } from '../../src/hooks/pain.js';

function makeLogger() {
  return { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
}

const correctionVerdict = async () => ({
  is_feedback: true, type: 'correction' as const, confidence: 0.9, reason: '用户纠正',
});
const noneVerdict = async () => ({
  is_feedback: false, type: 'none' as const, confidence: 1, reason: '普通消息',
});

let dirs: string[] = [];

const AUTHORIZED_PLUGIN_ENTRY = { hooks: { allowConversationAccess: true } };

function makeWorkspace(prefix: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  // SPEC §9.6: these tests exercise the B-class automatic path — the
  // Workspace opts in via automatic_pain_submission (default off).
  const config = getDefaultPdConfig() as Record<string, unknown> & { features: Record<string, unknown> };
  config.features = { ...config.features, automatic_pain_submission: { category: 'quiet', enabled: true } };
  fs.mkdirSync(path.join(dir, '.pd'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.pd', 'config.yaml'), JSON.stringify(config));
  // Fail-closed conversation capture consent (W2-1 Bug 2): confirmPendingSignal
  // requires live capture consent in addition to automatic_pain_submission.
  recordConversationIngestionConsent(dir, 'openclaw', {
    decision: 'granted',
    decidedVia: 'owner_directive',
    disclosureVersion: 'test-wiring',
    evidenceRef: 'prompt-signal-host-wiring',
  });
  const logger = makeLogger();
  const wctx = WorkspaceContext.fromHookContext({ workspaceDir: dir, logger });
  return { wctx, logger };
}

beforeEach(() => {
  vi.clearAllMocks();
  resetPromptStateForTest();
  _resetCorrectionCueLearnerInstance();
});

afterEach(() => {
  resetPromptStateForTest();
  _resetCorrectionCueLearnerInstance();
  for (const dir of dirs) {
    // Windows 上真实 SQLite/文件句柄可能仍被占用；清理失败不影响断言，
    // 由 vitest 的 temp-lifecycle 兜底。
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignored */
    }
  }
  dirs = [];
});

const feedbackScope = (wctx: WorkspaceContext) => ({ workspaceDir: wctx.workspaceDir, domain: CORRECTION_CUE_DOMAIN_ID, targetId: CORRECTION_CUE_TARGET_ID });
function expectLegacyUnchanged(wctx: WorkspaceContext, bytes: string) {
  expect(fs.readFileSync(path.join(wctx.stateDir, 'correction_keywords.json'), 'utf8')).toBe(bytes);
}
const settle = async () => { for (let i=0;i<4;i++) await new Promise<void>(resolve=>setImmediate(resolve)); };
function seedCue(wctx: WorkspaceContext, term = '搞砸了') {
  const learner = CorrectionCueLearner.get(wctx.stateDir);
  learner.add({ term, weight: 0.6, source: 'llm', truePositiveCount: 3, falsePositiveCount: 2 });
  return fs.readFileSync(path.join(wctx.stateDir,'correction_keywords.json'),'utf8');
}
function useRealtimeClassifier(host: ReturnType<typeof getSignalCollectorHost>, classifier: typeof correctionVerdict | typeof noneVerdict) {
  // Only the provider seam is substituted. Actual factory wiring, detector,
  // host, trajectory SQLite, authorization and feedback projection all run.
  Object.defineProperty(host, 'llmClassifier', { value: classifier });
}
const options = (run: string, turnIndex: number) => ({ captureAuthorized:true, pluginEntry:AUTHORIZED_PLUGIN_ENTRY, idempotencyKey:run, turnIndex });

describe('one ledger: production factory and real realtime/batch SQLite paths', () => {
  it('true correction counts once, replay is unchanged, same text on another event counts again; legacy bytes frozen', async () => {
    const {wctx,logger}=makeWorkspace('pd-wiring-real-');
    TrajectoryRegistry.get(wctx.workspaceDir);
    const old=seedCue(wctx);
    const host=getSignalCollectorHost(wctx,logger as never);
    useRealtimeClassifier(host,correctionVerdict);
    host.detectSync('搞砸了','s1','user',options('r1',1)); await settle();
    host.detectSync('搞砸了','s1','user',options('r1',1)); await settle();
    const scope=feedbackScope(wctx);
    expect(readCueFeedbackStats(scope)).toMatchObject({ok:true,stats:{counts:{tp:1,fp:0}}});
    expect(emitPainDetectedEvent).toHaveBeenCalledTimes(1);
    host.detectSync('搞砸了','s1','user',options('r2',2)); await settle();
    expect(readCueFeedbackStats(scope)).toMatchObject({ok:true,stats:{counts:{tp:2,fp:0}}});
    expect(emitPainDetectedEvent).toHaveBeenCalledTimes(2);
    expectLegacyUnchanged(wctx,old);
  });
  for (const [verdict,expected] of [[correctionVerdict,'tp'],[noneVerdict,'fp']] as const) {
    it(`same-run late original rowid persists ${expected} once, never changes JSON`,async()=>{
      const {wctx,logger}=makeWorkspace('pd-wiring-late-');
      const trajectory=TrajectoryRegistry.get(wctx.workspaceDir);
      const old=seedCue(wctx);
      const host=getSignalCollectorHost(wctx,logger as never);
      useRealtimeClassifier(host,verdict);
      const fail=vi.spyOn(trajectory,'recordUserTurn').mockImplementationOnce(()=>{throw new Error('synthetic transient write failure')});
      expect(host.detectSync('搞砸了','late','user',options('late-run',1))).toMatchObject({status:'user_turn_persist_failed'});
      await settle();
      expect(host.detectSync('搞砸了','late','user',options('late-run',1))).toMatchObject({status:'user_turn_persisted'});
      await settle();
      host.detectSync('搞砸了','late','user',options('late-run',1)); await settle();
      expect(readCueFeedbackStats(feedbackScope(wctx))).toMatchObject({ok:true,stats:{counts:{[expected]:1}}});
      expectLegacyUnchanged(wctx,old);
      fail.mockRestore();
    });
  }
  for (const revoked of ['consent','plugin'] as const) {
    it(`authorization revoked (${revoked}) before the original rowid retry cannot learn`,async()=>{
      const {wctx,logger}=makeWorkspace('pd-wiring-revoke-');
      const trajectory=TrajectoryRegistry.get(wctx.workspaceDir);
      const old=seedCue(wctx);
      const host=getSignalCollectorHost(wctx,logger as never);
      useRealtimeClassifier(host,noneVerdict);
      const fail=vi.spyOn(trajectory,'recordUserTurn').mockImplementationOnce(()=>{throw new Error('synthetic transient write failure')});
      host.detectSync('搞砸了','late','user',options('late-revoked',1)); await settle();
      if(revoked==='consent') {
        recordConversationIngestionConsent(wctx.workspaceDir,'openclaw',{decision:'revoked',decidedVia:'owner_directive',disclosureVersion:'fixture',evidenceRef:'revoke-fixture'});
      }
      host.detectSync('搞砸了','late','user',{
        ...options('late-revoked',1),
        ...(revoked==='plugin'?{pluginEntry:{hooks:{allowConversationAccess:false}}}:{})
      }); await settle();
      expect(readCueFeedbackStats(feedbackScope(wctx))).toMatchObject({ok:true,stats:{counts:{tp:0,fp:0}}});
      expectLegacyUnchanged(wctx,old);
      fail.mockRestore();
    });
  }
  it('late feedback binds only the original retired cue identity and stays workspace-local',async()=>{
    const a=makeWorkspace('pd-wiring-old-');const b=makeWorkspace('pd-wiring-other-');
    const trajectory=TrajectoryRegistry.get(a.wctx.workspaceDir); TrajectoryRegistry.get(b.wctx.workspaceDir);
    seedCue(a.wctx);seedCue(b.wctx);
    const host=getSignalCollectorHost(a.wctx,a.logger as never);
    const scope=feedbackScope(a.wctx);
    const before=assignCueIdentities({...scope,terms:['搞砸了']});
    if(!before.ok)throw new Error(before.reason);
    const oldId=before.ids['搞砸了']!;
    const row=trajectory.recordUserTurn({sessionId:'s',turnIndex:1,rawText:'搞砸了',correctionDetected:false,correctionCue:'搞砸了',referencesAssistantTurnId:null});
    const detectionKey=`openclaw|s|user_turn:${row}`;
    expect(recordCueFeedback({...scope,target:{id:scope.targetId,active:true},source:{kind:'classifier',evidenceRef:'pending:'+detectionKey},verdict:'unknown',detection:{detectionKey,hostKind:'openclaw',recalled:true,storeRevision:1,attribution:[{cueId:oldId,start:0,end:3}]}})).toMatchObject({ok:true});
    const q=trajectory.enqueueSignalConfirmation({sessionId:'s',userTurnRowid:row,occurrenceId:'occ',excerpt:'搞砸了',terms:['搞砸了'],suggestedType:'correction',createdAt:new Date().toISOString()});
    assignCueIdentities({...scope,terms:[]});const current=assignCueIdentities({...scope,terms:['搞砸了']});
    if(!current.ok)throw new Error(current.reason);
    expect(current.ids['搞砸了']).not.toBe(oldId);
    const old=fs.readFileSync(path.join(a.wctx.stateDir,'correction_keywords.json'),'utf8');
    await host.confirmPendingSignal({id:q,sessionId:'s',userTurnRowid:row,occurrenceId:'occ',excerpt:'搞砸了',terms:['搞砸了'],termsVerified:true,pluginEntry:AUTHORIZED_PLUGIN_ENTRY},correctionVerdict);
    expect(readCueFeedbackStats(scope)).toMatchObject({ok:true,stats:{cues:{[oldId]:{tp:1}}}});
    expect(readActiveCueFeedbackStats({...scope,hostKind:'openclaw'})).toMatchObject({ok:true,cues:{[current.ids['搞砸了']!]:{tp:0,fp:0}}});
    expect(readCueFeedbackStats(feedbackScope(b.wctx))).toMatchObject({ok:true,stats:{counts:{tp:0,fp:0}}});
    expectLegacyUnchanged(a.wctx,old);
  });
});

describe('batch wake and immediate callback share one classifier reference', () => {
  it('a recovered batch, late callback and independent verdict update the same real detection', async () => {
    const { wctx, logger } = makeWorkspace('pd-wiring-batch-ref-');
    const host = getSignalCollectorHost(wctx, logger as never);
    const trajectory = TrajectoryRegistry.get(wctx.workspaceDir);
    const rowid = trajectory.recordUserTurn({
      sessionId: 'batch-session', turnIndex: 1, rawText: 'fixture cue',
      correctionDetected: false, correctionCue: 'fixture cue', referencesAssistantTurnId: null,
    });
    const id = trajectory.enqueueSignalConfirmation({
      sessionId: 'batch-session', userTurnRowid: rowid, occurrenceId: 'real-occurrence',
      excerpt: 'fixture cue', terms: ['fixture cue'], suggestedType: 'correction',
      createdAt: new Date().toISOString(),
    });
    const detectionKey = `openclaw|batch-session|user_turn:${rowid}`;
    const scope = { workspaceDir: wctx.workspaceDir, domain: CORRECTION_CUE_DOMAIN_ID, targetId: CORRECTION_CUE_TARGET_ID };
    const source = { kind: 'classifier' as const, evidenceRef: openClawBatchCueEvidenceRef(detectionKey) };
    expect(recordCueFeedback({ workspaceDir: scope.workspaceDir, domain: scope.domain,
      target: { id: scope.targetId, active: true }, source: { kind: 'classifier', evidenceRef: 'pending:' + detectionKey },
      verdict: 'unknown', detection: { detectionKey, hostKind: 'openclaw', recalled: true, storeRevision: 1,
        attribution: [{ cueId:'cue-fixture',start:0,end:11 }] },
    })).toMatchObject({ ok:true, outcome:'unknown' });
    const result = await host.confirmPendingSignal({
      id, sessionId:'batch-session', userTurnRowid:rowid, occurrenceId:'real-occurrence',
      excerpt:'fixture cue', terms:['fixture cue'], termsVerified:true, pluginEntry: AUTHORIZED_PLUGIN_ENTRY,
    }, noneVerdict);
    expect(result).toMatchObject({ disposition:'rejected', terminalCommitted:true });
    expect(projectSettledVerdictsToCueFeedback(scope)).toEqual({ ok:true, projected:0 });
    // A new verdict on the same original batch reference replaces rather than
    // conflicts with the immediate callback. This assertion failed with the
    // old occurrence-id based immediate callback.
    expect(applyCueVerdictToRecordedDetection({ ...scope, detectionKey, source, verdict:'positive' }))
      .toMatchObject({ ok:true, changed:true, outcome:'tp' });
    expect(applyCueVerdictToRecordedDetection({ ...scope, detectionKey, source, verdict:'positive' }))
      .toMatchObject({ ok:true, changed:false, outcome:'tp' });
    expect(applyCueVerdictToRecordedDetection({ ...scope, detectionKey,
      source:{ kind:'classifier', evidenceRef:'independent:'+detectionKey }, verdict:'negative' }))
      .toMatchObject({ ok:true, outcome:'excluded' });
  });
});
