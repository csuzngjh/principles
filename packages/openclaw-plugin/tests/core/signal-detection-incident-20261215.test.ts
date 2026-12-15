/**
 * Production incident 2026-12-15 — detection-layer regressions.
 *
 * Two real Owner corrections were silently dropped that day:
 *   - "为什么你没有使用项目要求的PR的模板，自己随意写了一套…" — zero keyword
 *     hits, and the per-session discovery budget (2/hour) was already spent,
 *     so the message was skipped WITHOUT any classification at all;
 *   - machine-composed pseudo-user turns (`[System] …`, `Exec completed (…)`,
 *     the gateway continuation injection) shared the SAME hourly budget as
 *     Owner speech.
 *
 * These tests pin the fixed contract:
 *   1. machine-generated pseudo-user turns persist their user_turns row but
 *      are never scanned and never consume discovery budget;
 *   2. interrogative/comrehension correction phrasings hit the enriched seed
 *      store as AMBIGUOUS candidates — routed to LLM confirmation, which is
 *      NOT budget-gated (only zero-hit discovery is);
 *   3. a correction-cue message still reaches the classifier even after the
 *      discovery budget is exhausted.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { SignalCollectorConfig } from '@principles/core/runtime';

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

import { SignalCollectorHost, isMachineGeneratedUserTurn } from '../../src/core/signal-collector-host.js';
import { buildSharedSeedKeywordStore } from '@principles/host-runtime';

function makeMockWctx() {
  return {
    workspaceDir: '/tmp/test-ws-incident',
    stateDir: '/tmp/test-ws-incident/.state',
    trajectory: {
      recordUserTurn: vi.fn(() => 1),
      enqueueSignalConfirmation: vi.fn(() => 'conf-id-1'),
    },
  };
}

function makeConfig(overrides: Partial<SignalCollectorConfig> = {}): SignalCollectorConfig {
  return {
    enableLlmStage: true,
    llmTimeoutMs: 30_000,
    promptTemplate: '',
    strongPainScore: 70,
    strongRateLimitPerHour: 5,
    discoveryRateLimitPerHour: 6,
    discoveryRateLimitPerSessionPerHour: 2,
    ...overrides,
  };
}

const correctionVerdict = vi.fn(async () => ({
  is_feedback: true, type: 'correction' as const, confidence: 0.95, reason: '用户在纠正',
}));

function makeHost(configOverrides: Partial<SignalCollectorConfig> = {}) {
  const wctx = makeMockWctx();
  const classifier = vi.fn(correctionVerdict);
  const host = new SignalCollectorHost(wctx as never, {
    keywordStore: buildSharedSeedKeywordStore(),
    config: makeConfig(configOverrides),
    llmClassifier: classifier,
    isAutoPainAuthorized: () => true,
  });
  return { host, wctx, classifier };
}

function flushAsync(ms = 50): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

beforeEach(() => vi.clearAllMocks());

describe('machine-generated pseudo-user turns (incident 2026-12-15)', () => {
  it('identifies the exact production shapes and ONLY those', () => {
    expect(isMachineGeneratedUserTurn('[System] Your previous reply was delivered. The latest plan')).toBe(true);
    expect(isMachineGeneratedUserTurn('Exec completed (oceanic-abc, code 0, 10s):\noutput')).toBe(true);
    expect(isMachineGeneratedUserTurn('Continue the current task from the existing transcript, preserving completed work')).toBe(true);
    // real Owner speech must never match — a false positive here is the
    // catastrophic direction (silent drop), so the predicate is exact-prefix.
    expect(isMachineGeneratedUserTurn('继续')).toBe(false);
    expect(isMachineGeneratedUserTurn('为什么你没有用模板')).toBe(false);
    expect(isMachineGeneratedUserTurn(' [System] leading whitespace means owner-typed')).toBe(false);
    expect(isMachineGeneratedUserTurn('system notice lowercase is not the host shape')).toBe(false);
  });

  it('persists the row but never scans, never invokes the classifier, never queues', async () => {
    const { host, wctx, classifier } = makeHost();
    host.detectSync('[System] Your previous reply was delivered. Check whether to continue.', 'sess-m1', 'user', { captureAuthorized: true });
    host.detectSync('Exec completed (abc, code 0, 10s):\nagent\nai', 'sess-m1', 'user', { captureAuthorized: true });
    await flushAsync();

    // the row persists (round machinery + target-turn correlation depend on it)
    expect(wctx.trajectory.recordUserTurn).toHaveBeenCalledTimes(2);
    expect(wctx.trajectory.recordUserTurn).toHaveBeenCalledWith(expect.objectContaining({
      rawText: '[System] Your previous reply was delivered. Check whether to continue.',
      correctionDetected: false,
      correctionCue: null,
    }));
    // but zero classification work happened
    expect(classifier).not.toHaveBeenCalled();
  });

  it('machine turns do not consume the discovery budget — owner zero-hit speech still classified', async () => {
    const { host, classifier } = makeHost({ discoveryRateLimitPerSessionPerHour: 1 });
    // under the pre-fix behavior the machine turn alone would exhaust the
    // per-session budget of 1; now it must consume nothing.
    host.detectSync('[System] plan still has unfinished steps', 'sess-m2', 'user', { captureAuthorized: true });
    host.detectSync('Continue the current task from the existing transcript, preserving completed work', 'sess-m2', 'user', { captureAuthorized: true });
    await flushAsync();
    expect(classifier).not.toHaveBeenCalled();

    // the Owner's zero-hit message still gets its discovery classification
    host.detectSync('帮我把这个页面的颜色调一下', 'sess-m2', 'user', { captureAuthorized: true });
    await flushAsync();
    expect(classifier).toHaveBeenCalledTimes(1);
  });
});

describe('enriched correction cues bypass the discovery budget (incident 2026-12-15)', () => {
  it('the exact wedged Owner message hits an ambiguous seed term and reaches the classifier', async () => {
    const { host, wctx, classifier } = makeHost();
    host.detectSync('为什么你没有使用项目要求的PR的模板，自己随意写了一套，你有去查看PR的模板要求嘛，创建痛苦信号', 'sess-c1', 'user', { captureAuthorized: true });
    await flushAsync();
    expect(wctx.trajectory.recordUserTurn).toHaveBeenCalledWith(expect.objectContaining({
      correctionCue: expect.stringContaining('为什么你'),
    }));
    expect(classifier).toHaveBeenCalledTimes(1);
  });

  it('"我没看懂" hits the comprehension cue — proven by the persisted cue, not merely by a classifier call', async () => {
    // PR review 2026-12-15: the previous version of this test asserted ONLY
    // that the classifier ran — which zero-hit discovery also produces while
    // the budget lasts. It was green even when no cue matched at all (the
    // seed term '看不懂' does not substring-match '没看懂'). The honest proof
    // is the persisted correctionCue, plus exhaustion-independence below.
    // NB: rate-limit config 0 means UNLIMITED in the limiter, so exhaustion
    // cannot be simulated that way — the cue proof is the persisted cue; the
    // generic exhaustion-independence proof is the third test below.
    const { host, wctx, classifier } = makeHost();
    host.detectSync('详细描述下这个问题，我没看懂，最好给个截图', 'sess-c2', 'user', { captureAuthorized: true });
    await flushAsync();
    expect(wctx.trajectory.recordUserTurn).toHaveBeenCalledWith(expect.objectContaining({
      correctionCue: expect.stringContaining('没看懂'),
    }));
    expect(classifier).toHaveBeenCalledTimes(1);
  });

  it('correction-cue messages still classify after the discovery budget is exhausted', async () => {
    const { host, classifier } = makeHost({ discoveryRateLimitPerSessionPerHour: 2 });
    // exhaust the discovery budget with zero-hit ordinary messages
    host.detectSync('帮我把页面调一下', 'sess-c3', 'user', { captureAuthorized: true });
    host.detectSync('再帮我看看构建', 'sess-c3', 'user', { captureAuthorized: true });
    await flushAsync();
    expect(classifier).toHaveBeenCalledTimes(2);

    // budget now exhausted for zero-hit discovery — but an ambiguous-keyword
    // correction is a CONFIRMATION call, which is not budget-gated. This is
    // the exact message that died silently in production.
    host.detectSync('为什么你没有使用项目要求的PR的模板，自己随意写了一套', 'sess-c3', 'user', { captureAuthorized: true });
    await flushAsync();
    expect(classifier).toHaveBeenCalledTimes(3);
  });
});

describe('discovery budget exhaustion queues instead of dropping (P1-B review finding)', () => {
  it('a zero-hit owner message over budget is persisted for batch confirmation, never silently dropped', async () => {
    const { host, wctx, classifier } = makeHost({ discoveryRateLimitPerSessionPerHour: 1 });
    // spend the per-session budget of 1 with an ordinary zero-hit request
    host.detectSync('帮我把这个页面的颜色调一下', 'sess-q1', 'user', { captureAuthorized: true });
    await flushAsync();
    expect(classifier).toHaveBeenCalledTimes(1);

    // budget exhausted: the next zero-hit message must NOT reach the realtime
    // classifier, but MUST land in the durable batch-confirmation queue with
    // its excerpt intact — the exact drop that killed owner corrections.
    host.detectSync('你这个说法完全没有道理，重来', 'sess-q1', 'user', { captureAuthorized: true });
    await flushAsync();
    expect(classifier).toHaveBeenCalledTimes(1);
    expect(wctx.trajectory.enqueueSignalConfirmation).toHaveBeenCalledTimes(1);
    expect(wctx.trajectory.enqueueSignalConfirmation).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: 'sess-q1',
      userTurnRowid: 1,
      excerpt: '你这个说法完全没有道理，重来'.slice(0, 400),
    }));
  });

  it('the pre-fix behavior dropped the message entirely (negative control: nothing queued within budget)', async () => {
    // Positive control for the queue path: while budget remains, discovery
    // classifications happen realtime and NOTHING is batch-queued — so the
    // enqueue assertion above cannot pass vacuously.
    const { host, wctx, classifier } = makeHost();
    host.detectSync('帮我把这个页面的颜色调一下', 'sess-q2', 'user', { captureAuthorized: true });
    await flushAsync();
    expect(classifier).toHaveBeenCalledTimes(1);
    expect(wctx.trajectory.enqueueSignalConfirmation).not.toHaveBeenCalled();
  });
});
