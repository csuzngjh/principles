/**
 * SPEC-PD-ADAPTIVE-CUE-ENGINE-001 phase 2C — OpenClaw host verification on a
 * frozen lexicon (§6.2.2, §9 phase 2C).
 *
 * Before the switch this suite compared the legacy admission (A) with the
 * candidate-only strategy (B) on two projections of ONE frozen term set. The
 * switch is now implemented (§6.2.2, Owner-approved 2026-12-19): Stage-1 no
 * longer emits a direct STRONG, precision is metadata, and every hit flows
 * into the EXISTING confirmation paths (realtime classifier or the durable
 * batch-confirmation queue). The suite keeps the same two projections and
 * asserts the SWITCH contract: the two projections produce IDENTICAL
 * behaviour, the legacy high-precision words wait for the judge, quote
 * protection survives, and the durable failure paths (no model, missing row,
 * classifier failure/timeout, low confidence, discovery budget) stay visible
 * and never claim a false "queued" or a negative verdict. The pre-switch
 * comparison history lives in PR #3158.
 *
 * What this file does NOT prove (must not be quoted as proof): the verdict of
 * a REAL model (the classifier here is a scripted stand-in), real end-to-end
 * latency, and live abandonment rates — those belong to the §6.2.5/§9.1
 * comparison (tracked as BLOCKED in the PR while the local model endpoint is
 * down).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type {
  LlmClassificationResult,
  SignalCollectorConfig,
  UnifiedKeywordStore,
} from '@principles/core/runtime';

vi.mock('../../src/hooks/pain.js', () => ({
  emitPainDetectedEvent: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../../src/core/session-tracker.js', () => ({
  trackFriction: vi.fn(),
  getSession: vi.fn(() => ({ currentGfi: 0 })),
}));
vi.mock('../../src/core/system-logger.js', () => ({
  SystemLogger: { log: vi.fn() },
}));
vi.mock('../../src/utils/trace-id.js', () => ({
  createTraceId: vi.fn(() => 'trace-mock'),
}));
vi.mock('../../src/core/conversation-capture-auth.js', () => ({
  isConversationCaptureAuthorized: vi.fn(() => ({ authorized: true })),
}));

import { emitPainDetectedEvent } from '../../src/hooks/pain.js';
import { SystemLogger } from '../../src/core/system-logger.js';
import { SignalCollectorHost, type SignalLlmClassifier, type CueVerdictDelivery } from '../../src/core/signal-collector-host.js';
import { buildSharedSeedKeywordStore } from '@principles/host-runtime';

const config: SignalCollectorConfig = {
  enableLlmStage: true,
  llmTimeoutMs: 30_000,
  promptTemplate: '',
  strongPainScore: 70,
  strongRateLimitPerHour: 5,
  // Same discovery budgets as DEFAULT_SIGNAL_CONFIG, so the exhaustion scenario
  // is deterministic.
  discoveryRateLimitPerHour: 6,
  discoveryRateLimitPerSessionPerHour: 2,
};

const FROZEN_A: UnifiedKeywordStore = buildSharedSeedKeywordStore();

function projectAllAmbiguous(store: UnifiedKeywordStore): UnifiedKeywordStore {
  const terms: UnifiedKeywordStore['terms'] = {};
  for (const term of Object.keys(store.terms)) {
    if (!Object.hasOwn(store.terms, term)) continue;  // rc-5
    const keyword = store.terms[term];
    if (!keyword) continue;
    terms[term] = { ...keyword, precision: 'ambiguous' };
  }
  return { version: store.version, terms };
}

const FROZEN_B = projectAllAmbiguous(FROZEN_A);

let tmpRoot: string;

beforeEach(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-2c-ab-oc-'));
  vi.clearAllMocks();
});

afterEach(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

type CueFeedback = (delivery: CueVerdictDelivery) => void;

function makeHost(
  storeOverride: UnifiedKeywordStore,
  classifier: SignalLlmClassifier | null,
  options: {
    /** When true the trajectory writer cannot persist the turn (no rowid). */
    noUserTurnRow?: boolean;
    feedback?: CueFeedback;
  } = {},
) {
  const recordUserTurn = vi.fn(() => (options.noUserTurnRow === true ? undefined : 101));
  const enqueueSignalConfirmation = vi.fn((row: Record<string, unknown>): number => 555);
  const markSignalConfirmationInboxCandidate = vi.fn();
  const wctx = {
    workspaceDir: path.join(tmpRoot, 'ws'),
    stateDir: path.join(tmpRoot, 'state'),
    trajectory: { recordUserTurn, enqueueSignalConfirmation, markSignalConfirmationInboxCandidate },
  };
  const host = new SignalCollectorHost(wctx as never, {
    keywordStore: storeOverride,
    config,
    isAutoPainAuthorized: () => true,
    llmClassifier: classifier,
    ...(options.feedback ? { cueVerdictRecorder: options.feedback } : {}),
  });
  return { host, recordUserTurn, enqueueSignalConfirmation, markSignalConfirmationInboxCandidate };
}

/** Let fire-and-forget classification (and its microtask bookkeeping) settle. */
async function settle(): Promise<void> {
  for (let i = 0; i < 4; i += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

function painCalls(): number {
  return vi.mocked(emitPainDetectedEvent).mock.calls.length;
}

/**
 * The scripted independent judge — a stand-in for the Stage-2 classifier's
 * mechanics only. Real-model verdicts are a separate evidence item (§6.2.5 /
 * §9.1), never proven by this file.
 */
function scripted(verdict: 'correction' | 'none'): {
  classifier: SignalLlmClassifier;
  calls: string[];
} {
  const calls: string[] = [];
  const classifier: SignalLlmClassifier = async (text: string): Promise<LlmClassificationResult | null> => {
    calls.push(text);
    return verdict === 'correction'
      ? { is_feedback: true, type: 'correction', confidence: 0.95, reason: 'scripted: real correction' }
      : { is_feedback: false, type: 'none', confidence: 0.95, reason: 'scripted: not a correction' };
  };
  return { classifier, calls };
}

function lowConfidenceCorrection(): SignalLlmClassifier {
  return async (): Promise<LlmClassificationResult | null> => ({
    is_feedback: true,
    type: 'correction',
    confidence: 0.5,
    reason: 'scripted: unsure',
  });
}

describe('2C · OpenClaw host on the frozen lexicon', () => {
  it('legacy high-precision words: both projections are identical post-switch — one confirmation call, Pain only on a positive verdict', async () => {
    // §6.2.2 切换（Owner 批准 2026-12-19）：Stage-1 不再直达 STRONG——精度只是
    // 元数据。冻结词库的两个投影现在行为完全一致：命中即候选，裁判裁决。
    // 切换前的 A/B 对照历史在 PR #3158。
    // Single-hit terms only: the original-span assertion below assumes the
    // bare term is its own only hit. Terms that textually contain other frozen
    // terms (e.g. '你理解错了' contains '错了' and '理解错了') are covered by
    // the dedicated superset observation below — note the canonical overlay
    // term is '这是错的' (ends with 的, U+7684), which does NOT contain '错了'.
    for (const term of ['这是错的', 'you are wrong']) {
      // Both projections: the hit is a candidate — one confirmation call, Pain
      // only on a positive verdict; Stage-1 no longer claims a STRONG correction.
      const aJudge = scripted('correction');
      const feedbackA = vi.fn<CueFeedback>();
      const a = makeHost(FROZEN_A, aJudge.classifier, { feedback: feedbackA });
      vi.mocked(emitPainDetectedEvent).mockClear();
      a.host.detectSync(term, 'sess-ab-a', 'user', { captureAuthorized: true, turnIndex: 1 });
      await settle();
      expect(aJudge.calls, term).toEqual([term]);
      expect(painCalls(), term).toBe(1);
      expect(feedbackA.mock.calls.map(([event]) => event), term).toMatchObject([{
        sessionId: 'sess-ab-a', userTurnRowid: 101, occurrenceId: '1', verdict: 'positive',
        detection: { recalled: true, attribution: [{ cueId: term, start: 0, end: term.length }] },
      }]);
      expect(a.recordUserTurn, term).toHaveBeenLastCalledWith(expect.objectContaining({
        correctionDetected: false,
        correctionCue: term,
      }));

      const bJudge = scripted('correction');
      const feedbackB = vi.fn<CueFeedback>();
      const b = makeHost(FROZEN_B, bJudge.classifier, { feedback: feedbackB });
      vi.mocked(emitPainDetectedEvent).mockClear();
      b.host.detectSync(term, 'sess-ab-b', 'user', { captureAuthorized: true, turnIndex: 1 });
      await settle();
      expect(bJudge.calls, term).toEqual([term]);
      expect(painCalls(), term).toBe(1);
      expect(feedbackB.mock.calls.map(([event]) => event), term).toMatchObject([{
        sessionId: 'sess-ab-b', userTurnRowid: 101, occurrenceId: '1', verdict: 'positive',
        detection: { recalled: true, attribution: [{ cueId: term, start: 0, end: term.length }] },
      }]);
      expect(b.recordUserTurn, term).toHaveBeenLastCalledWith(expect.objectContaining({
        correctionDetected: false,
        correctionCue: term,
      }));
    }
  });

  it('nested cues produce one verdict bound to the longest original span', async () => {
    const feedback = vi.fn<CueFeedback>();
    const judge = scripted('correction');
    const host = makeHost(FROZEN_B, judge.classifier, { feedback });
    vi.mocked(emitPainDetectedEvent).mockClear();
    host.host.detectSync('你理解错了', 'sess-ab-multi', 'user', { captureAuthorized: true, turnIndex: 1 });
    await settle();
    expect(judge.calls).toEqual(['你理解错了']);
    expect(painCalls()).toBe(1);
    expect(feedback.mock.calls.map(([event]) => event)).toMatchObject([{
      sessionId: 'sess-ab-multi', userTurnRowid: 101, occurrenceId: '1', verdict: 'positive',
      detection: { recalled: true, attribution: [{ cueId: '你理解错了', start: 0, end: 5 }] },
    }]);
  });

  it('legacy high-precision words with a negative verdict: both projections emit nothing and deliver an attributable negative verdict', async () => {
    const term = '这是错的';
    // §6.2.2: both projections depend on the judge — a negative verdict emits
    // nothing in either, and each delivery identifies the original scan.
    const aJudge = scripted('none');
    const feedbackA = vi.fn<CueFeedback>();
    const a = makeHost(FROZEN_A, aJudge.classifier, { feedback: feedbackA });
    vi.mocked(emitPainDetectedEvent).mockClear();
    a.host.detectSync(term, 'sess-ab-a2', 'user', { captureAuthorized: true, turnIndex: 1 });
    await settle();
    expect(aJudge.calls).toEqual([term]);
    expect(painCalls()).toBe(0);
    expect(feedbackA.mock.calls.map(([event]) => event)).toMatchObject([{
      sessionId: 'sess-ab-a2', userTurnRowid: 101, occurrenceId: '1', verdict: 'negative',
      detection: { recalled: true, attribution: [{ cueId: term, start: 0, end: term.length }] },
    }]);

    const bJudge = scripted('none');
    const feedbackB = vi.fn<CueFeedback>();
    const b = makeHost(FROZEN_B, bJudge.classifier, { feedback: feedbackB });
    vi.mocked(emitPainDetectedEvent).mockClear();
    b.host.detectSync(term, 'sess-ab-b2', 'user', { captureAuthorized: true, turnIndex: 1 });
    await settle();
    expect(bJudge.calls).toEqual([term]);
    expect(painCalls()).toBe(0);
    expect(feedbackB.mock.calls.map(([event]) => event)).toMatchObject([{
      sessionId: 'sess-ab-b2', userTurnRowid: 101, occurrenceId: '1', verdict: 'negative',
      detection: { recalled: true, attribution: [{ cueId: term, start: 0, end: term.length }] },
    }]);
  });

  it('the three context sentences behave identically in both columns — under A they were already candidates, under B the judge decides them', async () => {
    for (const text of ['如果这是错的', '客户说这是错的', '我不是让你直接提交的']) {
      for (const verdict of ['none', 'correction'] as const) {
        // The A column is asserted BEFORE the B column runs: a stray A-column
        // Pain must not be cleared away by the B column's mockClear().
        const aJudge = scripted(verdict);
        const a = makeHost(FROZEN_A, aJudge.classifier);
        vi.mocked(emitPainDetectedEvent).mockClear();
        a.host.detectSync(text, 'sess-ab-ctx', 'user', { captureAuthorized: true, turnIndex: 1 });
        await settle();
        expect(aJudge.calls, `${text}/${verdict}-A`).toEqual([text]);
        expect(painCalls(), `${text}/${verdict}-A`).toBe(verdict === 'correction' ? 1 : 0);
        const bJudge = scripted(verdict);
        const b = makeHost(FROZEN_B, bJudge.classifier);
        vi.mocked(emitPainDetectedEvent).mockClear();
        b.host.detectSync(text, 'sess-ab-ctx', 'user', { captureAuthorized: true, turnIndex: 1 });
        await settle();
        expect(bJudge.calls, `${text}/${verdict}-B`).toEqual([text]);
        expect(painCalls(), `${text}/${verdict}-B`).toBe(verdict === 'correction' ? 1 : 0);
      }
    }
  });

  it('quote-only input stays a zero-hit discovery in both columns — format protection survives the switch', async () => {
    const text = '文档里写着“这是错的”';
    // The A column is asserted BEFORE the B column runs (same mockClear rule
    // as the context-sentence test above).
    const aJudge = scripted('none');
    const a = makeHost(FROZEN_A, aJudge.classifier);
    vi.mocked(emitPainDetectedEvent).mockClear();
    a.host.detectSync(text, 'sess-ab-quote', 'user', { captureAuthorized: true, turnIndex: 1 });
    await settle();
    // Zero-hit discovery (quoted hit is not a candidate), one classification,
    // no Pain, nothing queued — identical in both columns.
    expect(aJudge.calls).toEqual([text]);
    expect(painCalls()).toBe(0);
    expect(a.enqueueSignalConfirmation).not.toHaveBeenCalled();
    const bJudge = scripted('none');
    const b = makeHost(FROZEN_B, bJudge.classifier);
    vi.mocked(emitPainDetectedEvent).mockClear();
    b.host.detectSync(text, 'sess-ab-quote', 'user', { captureAuthorized: true, turnIndex: 1 });
    await settle();
    expect(bJudge.calls).toEqual([text]);
    expect(painCalls()).toBe(0);
    expect(b.enqueueSignalConfirmation).not.toHaveBeenCalled();
  });

  it('without a model: both projections persist the legacy high-precision word into the durable batch-confirmation queue', async () => {
    const term = '这是错的';
    // §6.2.2: no direct path remains — without a model the candidate is persisted
    // for the CorrectionObserver's batch confirmation (the same durable path the
    // LLM-outage branches use). Identical in both projections.
    const a = makeHost(FROZEN_A, null);
    vi.mocked(emitPainDetectedEvent).mockClear();
    a.host.detectSync(term, 'sess-ab-nomodel-a', 'user', { captureAuthorized: true, turnIndex: 1 });
    await settle();
    expect(painCalls()).toBe(0);
    expect(a.enqueueSignalConfirmation).toHaveBeenCalledTimes(1);
    expect(a.enqueueSignalConfirmation).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: 'sess-ab-nomodel-a',
      userTurnRowid: 101,
      excerpt: term,
      terms: [term],
      suggestedType: 'correction',
    }));

    const b = makeHost(FROZEN_B, null);
    vi.mocked(emitPainDetectedEvent).mockClear();
    b.host.detectSync(term, 'sess-ab-nomodel-b', 'user', { captureAuthorized: true, turnIndex: 1 });
    await settle();
    expect(painCalls()).toBe(0);
    expect(b.enqueueSignalConfirmation).toHaveBeenCalledTimes(1);
    expect(b.enqueueSignalConfirmation).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: 'sess-ab-nomodel-b',
      userTurnRowid: 101,
      excerpt: term,
      terms: [term],
      suggestedType: 'correction',
    }));

    // The queue row shape is identical across projections (same durable contract).
    const aRow = vi.mocked(a.enqueueSignalConfirmation).mock.calls[0]?.[0];
    const bRow = vi.mocked(b.enqueueSignalConfirmation).mock.calls[0]?.[0];
    expect(aRow).toBeDefined();
    expect(bRow).toBeDefined();
    if (aRow === undefined || bRow === undefined) throw new Error('queue row missing');
    expect(aRow.suggestedType).toBe('correction');
    expect(bRow.suggestedType).toBe('correction');
    expect(typeof aRow.excerpt).toBe('string');
    expect(typeof bRow.excerpt).toBe('string');
    expect(aRow.contextVersion).toBe('stage2-snapshot-v1');
    expect(bRow.contextVersion).toBe('stage2-snapshot-v1');
  });

  it('missing user-turn row: the durable queue refuses visibly in both projections, and the realtime path still needs no row', async () => {
    const term = '这是错的';
    // §6.2.2: no direct path remains. Without a model the queue path refuses
    // ('no_user_turn_rowid') — visible drop, no false "queued", no Pain — in
    // BOTH projections.
    const aNoModel = makeHost(FROZEN_A, null, { noUserTurnRow: true });
    vi.mocked(emitPainDetectedEvent).mockClear();
    aNoModel.host.detectSync(term, 'sess-ab-norow-a', 'user', { captureAuthorized: true, turnIndex: 1 });
    await settle();
    expect(painCalls()).toBe(0);
    expect(aNoModel.enqueueSignalConfirmation).not.toHaveBeenCalled();
    const refusalA = vi.mocked(SystemLogger.log).mock.calls.find(
      (call) => call[1] === 'SIGNAL_CONFIRMATION_NOT_QUEUED' && call[2].includes('no_user_turn_rowid'),
    );
    expect(refusalA).toBeDefined();

    const bNoModel = makeHost(FROZEN_B, null, { noUserTurnRow: true });
    vi.mocked(emitPainDetectedEvent).mockClear();
    bNoModel.host.detectSync(term, 'sess-ab-norow-b', 'user', { captureAuthorized: true, turnIndex: 1 });
    await settle();
    expect(painCalls()).toBe(0);
    expect(bNoModel.enqueueSignalConfirmation).not.toHaveBeenCalled();
    // The refusal must be VISIBLE, not silent: the host logs the drop reason.
    const refusal = vi.mocked(SystemLogger.log).mock.calls.find(
      (call) => call[1] === 'SIGNAL_CONFIRMATION_NOT_QUEUED' && call[2].includes('no_user_turn_rowid'),
    );
    expect(refusal).toBeDefined();

    // With a model: the realtime confirmation path still needs no row — identical
    // in both projections.
    const aJudge = scripted('correction');
    const unboundA = vi.fn<CueFeedback>();
    const aModel = makeHost(FROZEN_A, aJudge.classifier, { noUserTurnRow: true, feedback: unboundA });
    vi.mocked(emitPainDetectedEvent).mockClear();
    aModel.host.detectSync(term, 'sess-ab-norow-c', 'user', { captureAuthorized: true, turnIndex: 1 });
    await settle();
    expect(aJudge.calls).toEqual([term]);
    expect(painCalls()).toBe(1);
    expect(unboundA).not.toHaveBeenCalled();
    expect(aModel.enqueueSignalConfirmation).not.toHaveBeenCalled();

    const bJudge = scripted('correction');
    const unboundB = vi.fn<CueFeedback>();
    const bModel = makeHost(FROZEN_B, bJudge.classifier, { noUserTurnRow: true, feedback: unboundB });
    vi.mocked(emitPainDetectedEvent).mockClear();
    bModel.host.detectSync(term, 'sess-ab-norow-d', 'user', { captureAuthorized: true, turnIndex: 1 });
    await settle();
    expect(bJudge.calls).toEqual([term]);
    expect(painCalls()).toBe(1);
    expect(unboundB).not.toHaveBeenCalled();
    expect(bModel.enqueueSignalConfirmation).not.toHaveBeenCalled();
  });

  it('low-confidence correction routes to the Inbox queue identically in both columns', async () => {
    // A column: an ambiguous overlay word.
    const verdictA = vi.fn<CueFeedback>();
    const a = makeHost(FROZEN_A, lowConfidenceCorrection(), { feedback: verdictA });
    vi.mocked(emitPainDetectedEvent).mockClear();
    a.host.detectSync('我说的是另一个文件', 'sess-ab-low-a', 'user', { captureAuthorized: true, turnIndex: 1 });
    await settle();
    expect(painCalls()).toBe(0);
    expect(a.enqueueSignalConfirmation).toHaveBeenCalledTimes(1);
    expect(verdictA).not.toHaveBeenCalled();
    expect(a.markSignalConfirmationInboxCandidate).toHaveBeenCalledWith(555, expect.objectContaining({ confidence: 0.5, reason: 'scripted: unsure' }));

    // B column: the SAME low-confidence outcome for a legacy high-precision word.
    const verdictB = vi.fn<CueFeedback>();
    const b = makeHost(FROZEN_B, lowConfidenceCorrection(), { feedback: verdictB });
    vi.mocked(emitPainDetectedEvent).mockClear();
    b.host.detectSync('这是错的', 'sess-ab-low-b', 'user', { captureAuthorized: true, turnIndex: 1 });
    await settle();
    expect(painCalls()).toBe(0);
    expect(b.enqueueSignalConfirmation).toHaveBeenCalledTimes(1);
    expect(verdictB).not.toHaveBeenCalled();
    expect(b.markSignalConfirmationInboxCandidate).toHaveBeenCalledWith(555, expect.objectContaining({ confidence: 0.5, reason: 'scripted: unsure' }));
    expect(b.enqueueSignalConfirmation).toHaveBeenCalledWith(expect.objectContaining({
      terms: ['这是错的'],
      suggestedType: 'correction',
    }));
  });

  it('classifier failure and timeout persist for batch confirmation identically in both columns — never a negative verdict', async () => {
    // The SAME word in both columns: an ambiguous overlay term reaches the
    // classifier identically under A and B, so the failure handling is compared
    // on identical input. (A legacy high-precision word never reaches the
    // classifier under A at all — that is the pass-through this stage compares.)
    const term = '我说的是另一个文件';
    // Throwing classifier.
    const aThrew = makeHost(FROZEN_A, (async (): Promise<LlmClassificationResult | null> => { throw new Error('scripted failure'); }));
    vi.mocked(emitPainDetectedEvent).mockClear();
    aThrew.host.detectSync(term, 'sess-ab-throw-a', 'user', { captureAuthorized: true, turnIndex: 1 });
    await settle();
    expect(painCalls()).toBe(0);
    expect(aThrew.enqueueSignalConfirmation).toHaveBeenCalledTimes(1);

    const bThrew = makeHost(FROZEN_B, (async (): Promise<LlmClassificationResult | null> => { throw new Error('scripted failure'); }));
    vi.mocked(emitPainDetectedEvent).mockClear();
    bThrew.host.detectSync(term, 'sess-ab-throw-b', 'user', { captureAuthorized: true, turnIndex: 1 });
    await settle();
    expect(painCalls()).toBe(0);
    expect(bThrew.enqueueSignalConfirmation).toHaveBeenCalledTimes(1);

    // Unusable verdict (null = timeout / unavailable): persisted, never NONE.
    const aNull = makeHost(FROZEN_A, (async (): Promise<LlmClassificationResult | null> => null));
    vi.mocked(emitPainDetectedEvent).mockClear();
    aNull.host.detectSync(term, 'sess-ab-null-a', 'user', { captureAuthorized: true, turnIndex: 1 });
    await settle();
    expect(painCalls()).toBe(0);
    expect(aNull.enqueueSignalConfirmation).toHaveBeenCalledTimes(1);

    const bNull = makeHost(FROZEN_B, (async (): Promise<LlmClassificationResult | null> => null));
    vi.mocked(emitPainDetectedEvent).mockClear();
    bNull.host.detectSync(term, 'sess-ab-null-b', 'user', { captureAuthorized: true, turnIndex: 1 });
    await settle();
    expect(painCalls()).toBe(0);
    expect(bNull.enqueueSignalConfirmation).toHaveBeenCalledTimes(1);
  });

  it('legacy high-precision words under B: classifier failure and timeout persist for batch confirmation — never a Pain, never a negative verdict', async () => {
    // After the pass-through is removed, a legacy high-precision word depends
    // on the judge exactly like an ambiguous one; a failed/unusable verdict
    // must persist, never emit a Pain and never count as a negative sample.
    const term = '这是错的';
    const bThrew = makeHost(FROZEN_B, (async (): Promise<LlmClassificationResult | null> => { throw new Error('scripted failure'); }));
    vi.mocked(emitPainDetectedEvent).mockClear();
    bThrew.host.detectSync(term, 'sess-ab-throw-high', 'user', { captureAuthorized: true, turnIndex: 1 });
    await settle();
    expect(painCalls()).toBe(0);
    expect(bThrew.enqueueSignalConfirmation).toHaveBeenCalledTimes(1);
    expect(bThrew.enqueueSignalConfirmation).toHaveBeenCalledWith(expect.objectContaining({
      terms: [term],
      suggestedType: 'correction',
    }));

    const bNullHigh = makeHost(FROZEN_B, (async (): Promise<LlmClassificationResult | null> => null));
    vi.mocked(emitPainDetectedEvent).mockClear();
    bNullHigh.host.detectSync(term, 'sess-ab-null-high', 'user', { captureAuthorized: true, turnIndex: 1 });
    await settle();
    expect(painCalls()).toBe(0);
    expect(bNullHigh.enqueueSignalConfirmation).toHaveBeenCalledTimes(1);
  });

  it('zero-hit discovery budget exhaustion goes to the durable queue identically in both columns', async () => {
    const texts = ['请帮我修复 PR', '今天天气不错', '帮我看看这个函数'];
    // Per-session discovery budget is 2: the third zero-hit message queues.
    const aJudge = scripted('none');
    const a = makeHost(FROZEN_A, aJudge.classifier);
    vi.mocked(emitPainDetectedEvent).mockClear();
    for (const [i, text] of texts.entries()) {
      a.host.detectSync(text, 'sess-ab-disc-a', 'user', { captureAuthorized: true, turnIndex: i + 1 });
    }
    await settle();
    expect(painCalls()).toBe(0);
    expect(aJudge.calls).toEqual(texts.slice(0, 2)); // budget shaped realtime latency, never permanence
    expect(a.enqueueSignalConfirmation).toHaveBeenCalledTimes(1);
    expect(a.enqueueSignalConfirmation).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: 'sess-ab-disc-a',
      terms: [],
      suggestedType: 'correction',
    }));

    const bJudge = scripted('none');
    const b = makeHost(FROZEN_B, bJudge.classifier);
    vi.mocked(emitPainDetectedEvent).mockClear();
    for (const [i, text] of texts.entries()) {
      b.host.detectSync(text, 'sess-ab-disc-b', 'user', { captureAuthorized: true, turnIndex: i + 1 });
    }
    await settle();
    expect(painCalls()).toBe(0);
    expect(bJudge.calls).toEqual(texts.slice(0, 2));
    expect(b.enqueueSignalConfirmation).toHaveBeenCalledTimes(1);
    expect(b.enqueueSignalConfirmation).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: 'sess-ab-disc-b',
      terms: [],
      suggestedType: 'correction',
    }));
  });
});
