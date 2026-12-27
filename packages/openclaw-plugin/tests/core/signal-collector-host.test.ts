import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { UnifiedKeywordStore, SignalCollectorConfig, Stage2ConversationContext } from '@principles/core/runtime';

// mock 掉会触发真实副作用 (evolution reducer / pain service / trajectory DB) 的模块
vi.mock('../../src/hooks/pain.js', () => ({
  emitPainDetectedEvent: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../../src/core/session-tracker.js', () => ({
  trackFriction: vi.fn(),
  getSession: vi.fn(() => ({ currentGfi: 0 })),
}));
// evolution-logger / system-logger 也 mock,避免落盘
vi.mock('../../src/core/system-logger.js', () => ({
  SystemLogger: { log: vi.fn() },
}));
vi.mock('../../src/utils/trace-id.js', () => ({
  createTraceId: vi.fn(() => 'trace-mock'),
}));

// F11 (2026-11-29 review): the batch-confirmation enqueue re-verifies the
// capture authority at the FINAL write point. These tests exercise the
// authorized enqueue surface, so the authority defaults to granted here
// (live ledger reads are impossible against these mock/temp workspaces);
// the DENIED-at-write-point behavior has its own negative test below.
const captureAuthState = vi.hoisted(() => ({ authorized: true }));
vi.mock('../../src/core/conversation-capture-auth.js', () => ({
  isConversationCaptureAuthorized: vi.fn(() => captureAuthState.authorized
    ? { authorized: true }
    : { authorized: false, reason: 'consent:consent_missing' }),
}));

import { SignalCollectorHost, DEFAULT_SIGNAL_CONFIG } from '../../src/core/signal-collector-host.js';
import { readSignalHealth } from '../../src/core/signal-health.js';
import { buildSharedSeedKeywordStore } from '@principles/host-runtime';
import { safeRmDir } from '../test-utils.js';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { emitPainDetectedEvent } from '../../src/hooks/pain.js';
import { trackFriction } from '../../src/core/session-tracker.js';
import { SystemLogger } from '../../src/core/system-logger.js';

// ── 测试用统一词库 (与 core 测试对齐) ────────────────────────────────────────

const testStore: UnifiedKeywordStore = {
  version: 1,
  terms: {
    '这是错的': { term: '这是错的', weight: 0.9, precision: 'high', source: 'seed' },
    '不对': { term: '不对', weight: 0.5, precision: 'ambiguous', source: 'seed' },
    '搞什么': { term: '搞什么', weight: 0.5, precision: 'ambiguous', source: 'seed' },
  },
};

const testConfig: SignalCollectorConfig = {
  enableLlmStage: true,
  llmTimeoutMs: 30_000,
  promptTemplate: '',
  strongPainScore: 70,
  strongRateLimitPerHour: 5,
};

// 构造 mock wctx (最小化,只含 host 用到的属性)
function makeMockWctx() {
  return {
    workspaceDir: '/tmp/test-ws',
    stateDir: '/tmp/test-ws/.state',
    trajectory: { recordUserTurn: vi.fn() },
  };
}

function makeHost(wctx: ReturnType<typeof makeMockWctx>, opts?: ConstructorParameters<typeof SignalCollectorHost>[1]) {
  // Default authorized: this suite exercises the B-class path itself; the
  // gate's on/off behavior lives in auto-pain-authorization.test.ts.
  return new SignalCollectorHost(wctx as unknown as ConstructorParameters<typeof SignalCollectorHost>[0],
    { isAutoPainAuthorized: () => true, ...opts });
}

// 等待 host 的 fire-and-forget 异步路径 (routeStrong 的 void emit / detectAsyncAndRoute) 完成
function flushAsync(ms = 50): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ═══════════════════════════════════════════════════════════════════════════════
// detectSync — 同步路径
// ═══════════════════════════════════════════════════════════════════════════════

describe('SignalCollectorHost.detectSync', () => {
  beforeEach(() => vi.clearAllMocks());

  it('skips when trigger is a non-user system trigger (heartbeat)', () => {
    const wctx = makeMockWctx();
    const host = makeHost(wctx, { keywordStore: testStore, config: testConfig });
    host.detectSync('这是错的', 'sess1', 'heartbeat', { captureAuthorized: true });
    expect(wctx.trajectory.recordUserTurn).not.toHaveBeenCalled();
  });

  it('accepts api trigger as user interaction (regression: previously rejected by trigger !== user gate)', () => {
    // P1 regression: detectSync 内部曾用 `if (trigger !== 'user') return;` 静默丢弃
    // api/undefined 触发的纠正信号。现在改用 isUserInteractionTrigger,user/api/undefined
    // 均被视为用户交互。prompt.ts 调用时已将 undefined 转为 'api',所以这里测 'api'。
    const wctx = makeMockWctx();
    const host = makeHost(wctx, { keywordStore: testStore, config: testConfig });
    host.detectSync('这是错的', 'sess-api', 'api', { captureAuthorized: true });
    // §6.2.2：Stage-1 记录命中词（correctionCue）；correctionDetected 标志只在
    // Stage-2 确认回写后才置位（见 PRI-788 G1）。
    expect(wctx.trajectory.recordUserTurn).toHaveBeenCalledWith(expect.objectContaining({
      correctionCue: '这是错的',
      correctionDetected: false,
    }));
  });

  it('high-precision correction → writes user_turns with the cue recorded (flag set only after confirmation)', () => {
    const wctx = makeMockWctx();
    const host = makeHost(wctx, { keywordStore: testStore, config: testConfig });
    host.detectSync('这是错的', 'sess1', 'user', { captureAuthorized: true });
    // §6.2.2：Stage-1 不再声称直达 STRONG 纠正——记录命中词，标志位经确认回写。
    expect(wctx.trajectory.recordUserTurn).toHaveBeenCalledWith(expect.objectContaining({
      correctionCue: '这是错的',
      correctionDetected: false,
    }));
  });

  it('single detectSync call writes user_turns exactly once (no double-write regression)', () => {
    // 回归测试: 防止 prompt.ts 两处 detectSync 调用点导致同一消息双重写入。
    // 详见 PR review Phase 3 P1: empathy 段 + correction 段曾重复调用。
    const wctx = makeMockWctx();
    const host = makeHost(wctx, { keywordStore: testStore, config: testConfig });
    host.detectSync('这是错的', 'sess-once', 'user', { captureAuthorized: true });
    expect(wctx.trajectory.recordUserTurn).toHaveBeenCalledTimes(1);
  });

  it('high-precision correction → confirmed by Stage-2, fires emitPainDetectedEvent (source=user_correction)', async () => {
    const wctx = makeMockWctx();
    const host = makeHost(wctx, {
      keywordStore: testStore,
      config: testConfig,
      // §6.2.2：Stage-1 不再直达 STRONG——裁判确认后才提交。
      llmClassifier: async () => ({ is_feedback: true, type: 'correction', confidence: 0.9, reason: 'confirmed correction' }),
    });
    host.detectSync('这是错的', 'sess1', 'user', { captureAuthorized: true });
    // 异步,等微任务
    await flushAsync();
    expect(emitPainDetectedEvent).toHaveBeenCalled();
    const callArg = vi.mocked(emitPainDetectedEvent).mock.calls[0][1] as { type: string; data: { source: string; score?: number; reason?: string; painId?: string; provenance?: string; hostKind?: string } };
    expect(callArg.type).toBe('pain_detected');
    expect(callArg.data.source).toBe('user_correction');
    expect(callArg.data.score).toBe(70);
    // Codex Governance Closure Slice B convergence (ADR-0020 §11.4): the
    // correction pain id is the content-derived canonical id from the single
    // pain identity authority — never a random `correction_<traceId>`.
    expect(callArg.data.painId).toMatch(/^pain_host_[0-9a-f]{64}$/);
    // PRI-642: emitters no longer assemble provenance/hostKind — the shared
    // ingress in the pain funnel derives them (automatic hook →
    // automatic_hook, hostKind openclaw). The emitter payload carries only
    // correlation facts + inline evidence.
    expect(callArg.data.provenance).toBeUndefined();
    expect(callArg.data.hostKind).toBeUndefined();
  });

  // ══ P1-3 (review round): correction OCCURRENCE identity ═══════════════════
  // Same real occurrence retry → SAME canonical pain; same text in a later
  // real turn → NEW pain occurrence (the "principle didn't take" signal must
  // not be swallowed by permanent dedup).

  it('same-run retry after user_turn persistence failure reuses Stage1 and the pending LLM decision', async () => {
    const wctx = makeMockWctx();
    const recordUserTurn = vi.fn().mockReturnValueOnce(undefined).mockReturnValueOnce(42);
    const markUserTurnCorrection = vi.fn().mockReturnValue(true);
    wctx.trajectory.recordUserTurn = recordUserTurn;
    (wctx.trajectory as unknown as Record<string, ReturnType<typeof vi.fn>>).markUserTurnCorrection = markUserTurnCorrection;

    let resolveClassifier: ((value: {
      is_feedback: boolean; type: 'correction' | 'none'; confidence: number; reason: string;
    } | null) => void) | undefined;
    const llmClassifier = vi.fn(() => new Promise<{
      is_feedback: boolean; type: 'correction' | 'none'; confidence: number; reason: string;
    } | null>((resolve) => { resolveClassifier = resolve; }));
    const host = makeHost(wctx, { keywordStore: testStore, config: testConfig, llmClassifier });
    const options = { turnIndex: 10, idempotencyKey: 'sess-retry\u0000run-1', captureAuthorized: true };

    const first = host.detectSync('这个不对', 'sess-retry', 'user', options);
    expect(first.status).toBe('user_turn_persist_failed');
    expect(llmClassifier).toHaveBeenCalledTimes(1);

    const retry = host.detectSync('这个不对', 'sess-retry', 'user', options);
    expect(retry).toEqual({ status: 'user_turn_persisted', userTurnRowid: 42 });
    expect(recordUserTurn).toHaveBeenCalledTimes(2);
    expect(llmClassifier).toHaveBeenCalledTimes(1);

    resolveClassifier?.({ is_feedback: true, type: 'correction', confidence: 0.9, reason: 'confirmed correction' });
    await flushAsync();

    // The in-flight Stage2 verdict is rebound to the row created by the retry.
    expect(markUserTurnCorrection).toHaveBeenCalledWith(42, '不对');
    expect(emitPainDetectedEvent).toHaveBeenCalledTimes(1);

    // A later duplicate callback reuses the successful persistence result too.
    const replay = host.detectSync('这个不对', 'sess-retry', 'user', options);
    expect(replay).toEqual({ status: 'user_turn_persisted', userTurnRowid: 42 });
    expect(recordUserTurn).toHaveBeenCalledTimes(2);
    expect(llmClassifier).toHaveBeenCalledTimes(1);
  });

  it('same-run retry after a failed user_turn write does not route a STRONG signal twice', async () => {
    const wctx = makeMockWctx();
    const recordUserTurn = vi.fn().mockReturnValueOnce(undefined).mockReturnValueOnce(77);
    wctx.trajectory.recordUserTurn = recordUserTurn;
    const host = makeHost(wctx, {
      keywordStore: testStore,
      config: testConfig,
      // §6.2.2：确认路径的裁决只发生一次——重试复用同一次裁决，不得双重路由。
      llmClassifier: async () => ({ is_feedback: true, type: 'correction', confidence: 0.9, reason: 'confirmed correction' }),
    });
    const options = { turnIndex: 4, idempotencyKey: 'sess-strong\u0000run-strong', captureAuthorized: true };

    const first = host.detectSync('这是错的', 'sess-strong', 'user', options);
    expect(first.status).toBe('user_turn_persist_failed');
    await flushAsync();
    expect(emitPainDetectedEvent).toHaveBeenCalledTimes(1);

    const retry = host.detectSync('这是错的', 'sess-strong', 'user', options);
    expect(retry).toEqual({ status: 'user_turn_persisted', userTurnRowid: 77 });
    await flushAsync();

    expect(recordUserTurn).toHaveBeenCalledTimes(2);
    expect(emitPainDetectedEvent).toHaveBeenCalledTimes(1);
  });

  it('same-run retry flushes a deferred keyword candidate into the batch confirmation queue once', async () => {
    const wctx = makeMockWctx();
    const trajectory = wctx.trajectory as unknown as Record<string, ReturnType<typeof vi.fn>>;
    const recordUserTurn = vi.fn().mockReturnValueOnce(undefined).mockReturnValueOnce(64);
    const enqueueSignalConfirmation = vi.fn().mockReturnValue('sq_deferred');
    trajectory.recordUserTurn = recordUserTurn;
    trajectory.enqueueSignalConfirmation = enqueueSignalConfirmation;
    trajectory.markUserTurnCorrection = vi.fn().mockReturnValue(true);
    const host = makeHost(wctx, { keywordStore: testStore, config: testConfig, llmClassifier: null });
    const options = { turnIndex: 5, idempotencyKey: 'sess-deferred\u0000run-q', captureAuthorized: true };

    const first = host.detectSync('这是错的', 'sess-deferred', 'user', options);
    expect(first.status).toBe('user_turn_persist_failed');
    await flushAsync();
    expect(enqueueSignalConfirmation).not.toHaveBeenCalled();

    const retry = host.detectSync('这是错的', 'sess-deferred', 'user', options);
    expect(retry).toEqual({ status: 'user_turn_persisted', userTurnRowid: 64 });
    await flushAsync();

    expect(enqueueSignalConfirmation).toHaveBeenCalledTimes(1);
    expect(enqueueSignalConfirmation).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: 'sess-deferred',
      userTurnRowid: 64,
      suggestedType: 'correction',
    }));
    expect(emitPainDetectedEvent).not.toHaveBeenCalled();
  });

  it('same-run retry flushes a deferred queue entry only while auto-pain submission stays authorized', async () => {
    let authorized = true;
    const wctx = makeMockWctx();
    const trajectory = wctx.trajectory as unknown as Record<string, ReturnType<typeof vi.fn>>;
    const recordUserTurn = vi.fn().mockReturnValueOnce(undefined).mockReturnValueOnce(65);
    const enqueueSignalConfirmation = vi.fn().mockReturnValue('sq_deferred');
    trajectory.recordUserTurn = recordUserTurn;
    trajectory.enqueueSignalConfirmation = enqueueSignalConfirmation;
    trajectory.markUserTurnCorrection = vi.fn().mockReturnValue(true);
    const host = makeHost(wctx, {
      keywordStore: testStore,
      config: testConfig,
      llmClassifier: null,
      isAutoPainAuthorized: () => authorized,
    });
    const options = { turnIndex: 6, idempotencyKey: 'sess-deferred-revoked\u0000run-q', captureAuthorized: true };

    expect(host.detectSync('这是错的', 'sess-deferred-revoked', 'user', options).status).toBe('user_turn_persist_failed');
    await flushAsync();
    authorized = false;
    expect(host.detectSync('这是错的', 'sess-deferred-revoked', 'user', options)).toEqual({ status: 'user_turn_persisted', userTurnRowid: 65 });
    await flushAsync();

    expect(recordUserTurn).toHaveBeenCalledTimes(2);
    expect(enqueueSignalConfirmation).not.toHaveBeenCalled();
    expect(SystemLogger.log).toHaveBeenCalledWith(
      '/tmp/test-ws',
      'SIGNAL_CONFIRMATION_NOT_QUEUED',
      expect.stringContaining('auto_pain_unauthorized'),
    );
  });

  it('same-run retry writes back a positive Stage-2 verdict that completed before persistence', async () => {
    const wctx = makeMockWctx();
    const trajectory = wctx.trajectory as unknown as Record<string, ReturnType<typeof vi.fn>>;
    const recordUserTurn = vi.fn().mockReturnValueOnce(undefined).mockReturnValueOnce(88);
    const markUserTurnCorrection = vi.fn().mockReturnValue(true);
    trajectory.recordUserTurn = recordUserTurn;
    trajectory.markUserTurnCorrection = markUserTurnCorrection;
    const llmClassifier = vi.fn().mockResolvedValue({
      is_feedback: true, type: 'correction', confidence: 0.9, reason: 'confirmed correction',
    });
    const host = makeHost(wctx, { keywordStore: testStore, config: testConfig, llmClassifier });
    const options = { turnIndex: 8, idempotencyKey: 'sess-preverdict\u0000run-v', captureAuthorized: true };

    expect(host.detectSync('这个不对', 'sess-preverdict', 'user', options).status).toBe('user_turn_persist_failed');
    await flushAsync();
    expect(llmClassifier).toHaveBeenCalledTimes(1);
    expect(emitPainDetectedEvent).toHaveBeenCalledTimes(1);
    expect(markUserTurnCorrection).not.toHaveBeenCalled();

    expect(host.detectSync('这个不对', 'sess-preverdict', 'user', options)).toEqual({ status: 'user_turn_persisted', userTurnRowid: 88 });
    await flushAsync();
    expect(markUserTurnCorrection).toHaveBeenCalledWith(88, '不对');
    expect(llmClassifier).toHaveBeenCalledTimes(1);
    expect(emitPainDetectedEvent).toHaveBeenCalledTimes(1);
    expect(recordUserTurn).toHaveBeenCalledTimes(2);
  });

  it('same-run retry flushes a deferred keywordless discovery candidate after budget exhaustion', async () => {
    const wctx = makeMockWctx();
    const trajectory = wctx.trajectory as unknown as Record<string, ReturnType<typeof vi.fn>>;
    const recordUserTurn = vi.fn()
      .mockReturnValueOnce(1)
      .mockReturnValueOnce(undefined)
      .mockReturnValueOnce(91);
    const enqueueSignalConfirmation = vi.fn().mockReturnValue('sq_discovery');
    trajectory.recordUserTurn = recordUserTurn;
    trajectory.enqueueSignalConfirmation = enqueueSignalConfirmation;
    trajectory.markUserTurnCorrection = vi.fn().mockReturnValue(true);
    const budgetConfig = { ...testConfig, discoveryRateLimitPerHour: 1, discoveryRateLimitPerSessionPerHour: 1 };
    const llmClassifier = vi.fn().mockResolvedValue(null);
    const host = makeHost(wctx, { keywordStore: testStore, config: budgetConfig, llmClassifier });
    const sessionId = 'sess-discovery';

    // Exhaust the session's single discovery call with an earlier zero-hit turn.
    host.detectSync('帮我看看这段命名的风格', sessionId, 'user', { captureAuthorized: true, turnIndex: 1 });
    await flushAsync();
    enqueueSignalConfirmation.mockClear();

    const options = { turnIndex: 2, idempotencyKey: 'sess-discovery\u0000run-budget', captureAuthorized: true };
    expect(host.detectSync('请帮我调整一下页面布局', sessionId, 'user', options).status).toBe('user_turn_persist_failed');
    await flushAsync();
    expect(enqueueSignalConfirmation).not.toHaveBeenCalled();

    expect(host.detectSync('请帮我调整一下页面布局', sessionId, 'user', options)).toEqual({ status: 'user_turn_persisted', userTurnRowid: 91 });
    await flushAsync();
    expect(enqueueSignalConfirmation).toHaveBeenCalledTimes(1);
    expect(enqueueSignalConfirmation.mock.calls[0]?.[0]).toMatchObject({
      sessionId,
      userTurnRowid: 91,
      suggestedType: 'correction',
    });
    expect(llmClassifier).toHaveBeenCalledTimes(1);
  });

  it('P1-3 same occurrence retry (same session, same turnIndex) → same canonical pain id', async () => {
    const wctx = makeMockWctx();
    const host = makeHost(wctx, {
      keywordStore: testStore,
      config: testConfig,
      // §6.2.2：确认路径承载 occurrence 身份。
      llmClassifier: async () => ({ is_feedback: true, type: 'correction', confidence: 0.9, reason: 'confirmed correction' }),
    });
    host.detectSync('这是错的', 'sess-occ', 'user', { captureAuthorized: true, turnIndex: 10 });
    await flushAsync();
    const firstId = (vi.mocked(emitPainDetectedEvent).mock.calls[0][1] as { data: { painId: string } }).data.painId;
    expect(firstId).toMatch(/^pain_host_[0-9a-f]{64}$/);
    // Retry of the same occurrence (same turnIndex) → identical id.
    vi.clearAllMocks();
    host.detectSync('这是错的', 'sess-occ', 'user', { captureAuthorized: true, turnIndex: 10 });
    await flushAsync();
    const retryId = (vi.mocked(emitPainDetectedEvent).mock.calls[0][1] as { data: { painId: string } }).data.painId;
    expect(retryId).toBe(firstId);
  });

  it('P1-3 same text in a LATER real turn → NEW pain occurrence', async () => {
    const wctx = makeMockWctx();
    const host = makeHost(wctx, {
      keywordStore: testStore,
      config: testConfig,
      // §6.2.2：确认路径承载 occurrence 身份。
      llmClassifier: async () => ({ is_feedback: true, type: 'correction', confidence: 0.9, reason: 'confirmed correction' }),
    });
    host.detectSync('这是错的', 'sess-occ2', 'user', { captureAuthorized: true, turnIndex: 10 });
    await flushAsync();
    const firstId = (vi.mocked(emitPainDetectedEvent).mock.calls[0][1] as { data: { painId: string } }).data.painId;
    // The owner corrects the SAME mistake again at turn 37 — a real recurrence,
    // not a retry: must produce a DIFFERENT canonical pain.
    vi.clearAllMocks();
    host.detectSync('这是错的', 'sess-occ2', 'user', { captureAuthorized: true, turnIndex: 37 });
    await flushAsync();
    const secondId = (vi.mocked(emitPainDetectedEvent).mock.calls[0][1] as { data: { painId: string } }).data.painId;
    expect(secondId).not.toBe(firstId);
  });

  it('P1-3 async LLM-confirmed path preserves the occurrence identity', async () => {
    const wctx = makeMockWctx();
    const host = makeHost(wctx, {
      keywordStore: testStore,
      config: testConfig,
      isAutoPainAuthorized: () => true,
      llmClassifier: async () => ({ is_feedback: true, type: 'correction', confidence: 0.9, reason: '明确纠错' }),
    });
    host.detectSync('这个不对', 'sess-async-occ', 'user', { captureAuthorized: true, turnIndex: 21 });
    await flushAsync();
    const confirmedId = (vi.mocked(emitPainDetectedEvent).mock.calls[0][1] as { data: { painId: string } }).data.painId;
    // Same occurrence through the async path again → same id.
    vi.clearAllMocks();
    host.detectSync('这个不对', 'sess-async-occ', 'user', { captureAuthorized: true, turnIndex: 21 });
    await flushAsync();
    const retryId = (vi.mocked(emitPainDetectedEvent).mock.calls[0][1] as { data: { painId: string } }).data.painId;
    expect(retryId).toBe(confirmedId);
    // A different turn of the same text → different id.
    vi.clearAllMocks();
    host.detectSync('这个不对', 'sess-async-occ', 'user', { captureAuthorized: true, turnIndex: 22 });
    await flushAsync();
    const laterId = (vi.mocked(emitPainDetectedEvent).mock.calls[0][1] as { data: { painId: string } }).data.painId;
    expect(laterId).not.toBe(confirmedId);
  });

  it('ambiguous term → writes user_turns correctionDetected=false, no immediate STRONG emit', () => {
    const wctx = makeMockWctx();
    const host = makeHost(wctx, { keywordStore: testStore, config: testConfig });
    host.detectSync('这个不对', 'sess1', 'user', { captureAuthorized: true });
    expect(wctx.trajectory.recordUserTurn).toHaveBeenCalledWith(expect.objectContaining({
      correctionDetected: false,  // ambiguous 不立即标 detected
    }));
  });

  it('STRONG rate limit: 6th call in same hour suppressed', async () => {
    const wctx = makeMockWctx();
    const host = makeHost(wctx, {
      keywordStore: testStore,
      config: testConfig,
      // §6.2.2：STRONG 来自确认裁判；限流桶仍按会话生效。
      llmClassifier: async () => ({ is_feedback: true, type: 'correction', confidence: 0.9, reason: 'confirmed correction' }),
    });
    for (let i = 0; i < 5; i++) {
      host.detectSync('这是错的', 'sess-rate', 'user', { captureAuthorized: true });
    }
    await flushAsync();
    expect(emitPainDetectedEvent).toHaveBeenCalledTimes(5);
    vi.clearAllMocks();
    host.detectSync('这是错的', 'sess-rate', 'user');  // 第6次
    await flushAsync();
    expect(emitPainDetectedEvent).not.toHaveBeenCalled();  // 被 rate limit
  });

  it('non-user trigger does not enqueue async path', async () => {
    const wctx = makeMockWctx();
    const host = makeHost(wctx, { keywordStore: testStore, config: testConfig });
    host.detectSync('这是错的', 'sess1', 'cron', { captureAuthorized: true });
    await flushAsync();
    expect(emitPainDetectedEvent).not.toHaveBeenCalled();
    expect(wctx.trajectory.recordUserTurn).not.toHaveBeenCalled();
  });

  it('PRI-812 C re-pinned: earned-high learned term is a candidate like every other hit — Stage 2 runs (§6.2.2)', async () => {
    // 切换前的 earned-high 快速路径（确定性 STRONG、跳过 Stage2）已由 §6.2.2 有意
    // 废止：precision 只是元数据，每个命中都是候选，裁判裁决。历史：PR #3151/#3158。
    const wctx = makeMockWctx();
    const llmClassifier = vi.fn(async () => ({ is_feedback: true, type: 'correction' as const, confidence: 0.95, reason: 'confirmed correction' }));
    wctx.trajectory.recordUserTurn.mockReturnValue(42);
    const cueVerdictRecorder = vi.fn();
    // 与 createSharedCorrectionKeywordStore 对 llm+TP≥3+FP=0 的投影一致
    const earnedHighStore: UnifiedKeywordStore = {
      version: 2,
      terms: {
        '先确认再改': { term: '先确认再改', weight: 0.5, precision: 'high', source: 'llm_learned' },
      },
    };
    const host = makeHost(wctx, { keywordStore: earnedHighStore, config: testConfig, llmClassifier, cueVerdictRecorder });

    host.detectSync('请你先确认再改，刚才的方案不对', 'sess-earned-high', 'user', { captureAuthorized: true, turnIndex: 3 });
    await flushAsync();

    // §6.2.2：确定性快速路径已消失——每个命中都经 Stage2。
    expect(llmClassifier).toHaveBeenCalledTimes(1);
    // 确认的纠正发出 pain 事件并记录关键词 TP 反馈。
    expect(emitPainDetectedEvent).toHaveBeenCalledTimes(1);
    expect(cueVerdictRecorder.mock.calls[0][0]).toMatchObject({
      sessionId: 'sess-earned-high', userTurnRowid: 42, occurrenceId: '3', verdict: 'positive',
      detection: { attribution: [{ cueId: '先确认再改' }] },
    });
    expect(wctx.trajectory.recordUserTurn).toHaveBeenCalledWith(expect.objectContaining({
      correctionCue: '先确认再改',
    }));
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// detectAsyncAndRoute — 异步路径 (通过 detectSync 入队触发)
// ═══════════════════════════════════════════════════════════════════════════════

describe('SignalCollectorHost async routing (LLM confirmation)', () => {
  beforeEach(() => vi.clearAllMocks());

  it('LLM confirms ambiguous → STRONG → emitPainDetectedEvent', async () => {
    const wctx = makeMockWctx();
    const host = makeHost(wctx, {
      keywordStore: testStore,
      config: testConfig,
      isAutoPainAuthorized: () => true,
      llmClassifier: async () => ({
        is_feedback: true, type: 'correction', confidence: 0.9, reason: '明确纠错',
      }),
    });
    host.detectSync('这个不对', 'sess-llm', 'user', { captureAuthorized: true });
    await flushAsync();
    expect(emitPainDetectedEvent).toHaveBeenCalledTimes(1);
    const callArg = vi.mocked(emitPainDetectedEvent).mock.calls[0][1] as { type: string; data: { source: string; reason?: string } };
    expect(callArg.data.source).toBe('user_correction');
    expect(callArg.data.reason).toContain('明确纠错');
  });

  it('LLM says none → no emit, no friction', async () => {
    const wctx = makeMockWctx();
    const host = makeHost(wctx, {
      keywordStore: testStore,
      config: testConfig,
      isAutoPainAuthorized: () => true,
      llmClassifier: async () => ({
        is_feedback: false, type: 'none', confidence: 0.95, reason: '正常指令',
      }),
    });
    host.detectSync('这个不对', 'sess-none', 'user', { captureAuthorized: true });
    await flushAsync();
    expect(emitPainDetectedEvent).not.toHaveBeenCalled();
    expect(trackFriction).not.toHaveBeenCalled();
  });

  it('LLM unavailable (degraded) → drops correction ambiguous candidate, no STRONG trigger', async () => {
    const wctx = makeMockWctx();
    // llmClassifier = null → 降级纯关键词
    const host = makeHost(wctx, { keywordStore: testStore, config: testConfig });
    host.detectSync('这个不对', 'sess-degrade', 'user', { captureAuthorized: true });
    await flushAsync();
    expect(emitPainDetectedEvent).not.toHaveBeenCalled();
    expect(trackFriction).not.toHaveBeenCalled();
  });

  it('LLM classifier throws exception → gracefully degraded to none', async () => {
    const wctx = makeMockWctx();
    const host = makeHost(wctx, {
      keywordStore: testStore,
      config: testConfig,
      isAutoPainAuthorized: () => true,
      llmClassifier: async () => {
        throw new Error('LLM service unavailable');
      },
    });
    host.detectSync('这个不对', 'sess-except', 'user', { captureAuthorized: true });
    await flushAsync();
    expect(emitPainDetectedEvent).not.toHaveBeenCalled();
    expect(trackFriction).not.toHaveBeenCalled();
  });

  it('LLM classifier returns null → treated as none', async () => {
    const wctx = makeMockWctx();
    const host = makeHost(wctx, {
      keywordStore: testStore,
      config: testConfig,
      isAutoPainAuthorized: () => true,
      llmClassifier: async () => null,
    });
    host.detectSync('这个不对', 'sess-null', 'user', { captureAuthorized: true });
    await flushAsync();
    expect(emitPainDetectedEvent).not.toHaveBeenCalled();
    expect(trackFriction).not.toHaveBeenCalled();
  });

  it('emitPainDetectedEvent throws → does not crash host', async () => {
    vi.mocked(emitPainDetectedEvent).mockRejectedValue(new Error('emit failed'));
    const wctx = makeMockWctx();
    const host = makeHost(wctx, {
      keywordStore: testStore,
      config: testConfig,
      // §6.2.2：确认路径的 emit 失败不得崩溃宿主。
      llmClassifier: async () => ({ is_feedback: true, type: 'correction', confidence: 0.9, reason: 'confirmed correction' }),
    });
    host.detectSync('这是错的', 'sess-emit-fail', 'user', { captureAuthorized: true });
    await flushAsync();
    expect(emitPainDetectedEvent).toHaveBeenCalled();
  });

});

// ═══════════════════════════════════════════════════════════════════════════════
// 边界条件和异常处理
// ═══════════════════════════════════════════════════════════════════════════════

describe('SignalCollectorHost edge cases and error handling', () => {
  beforeEach(() => vi.clearAllMocks());

  it('empty user message → no signal, writes user_turns', () => {
    const wctx = makeMockWctx();
    const host = makeHost(wctx, { keywordStore: testStore, config: testConfig });
    host.detectSync('', 'sess-empty', 'user', { captureAuthorized: true });
    expect(wctx.trajectory.recordUserTurn).toHaveBeenCalled();
    expect(wctx.trajectory.recordUserTurn).toHaveBeenCalledWith(expect.objectContaining({
      correctionDetected: false,
    }));
  });

  it('whitespace-only message → no signal', () => {
    const wctx = makeMockWctx();
    const host = makeHost(wctx, { keywordStore: testStore, config: testConfig });
    host.detectSync('   \n\t  ', 'sess-whitespace', 'user', { captureAuthorized: true });
    expect(wctx.trajectory.recordUserTurn).toHaveBeenCalled();
  });

  it('recordUserTurn throws → does not crash detectSync', () => {
    const wctx = makeMockWctx();
    wctx.trajectory.recordUserTurn = vi.fn().mockImplementation(() => {
      throw new Error('DB error');
    });
    const host = makeHost(wctx, { keywordStore: testStore, config: testConfig });
    expect(() => {
      host.detectSync('这是错的', 'sess-db-fail', 'user', { captureAuthorized: true });
    }).not.toThrow();
    expect(wctx.trajectory.recordUserTurn).toHaveBeenCalled();
  });

  it('different sessions have independent rate limits', async () => {
    const wctx = makeMockWctx();
    const host = makeHost(wctx, {
      keywordStore: testStore,
      config: testConfig,
      // §6.2.2：确认路径的裁决才消耗桶；两个会话各自独立。
      llmClassifier: async () => ({ is_feedback: true, type: 'correction', confidence: 0.9, reason: 'confirmed correction' }),
    });
    for (let i = 0; i < 5; i++) {
      host.detectSync('这是错的', 'sess-a', 'user', { captureAuthorized: true, turnIndex: i + 1 });
      host.detectSync('这是错的', 'sess-b', 'user', { captureAuthorized: true, turnIndex: i + 1 });
    }
    await flushAsync();
    expect(emitPainDetectedEvent).toHaveBeenCalledTimes(10);
  });

  it('rate limit resets after one hour', async () => {
    // §6.2.2：STRONG 来自确认裁判——流程是异步的，用 advanceTimersByTimeAsync
    // 推进时钟并排空微任务。try/finally：断言失败绝不得把假定时器泄漏给后续
    // 测试（否则后续每个 flushAsync/settle 都会挂到超时）。
    vi.useFakeTimers();
    try {
      const wctx = makeMockWctx();
      const host = makeHost(wctx, {
        keywordStore: testStore,
        config: testConfig,
        llmClassifier: async () => ({ is_feedback: true, type: 'correction', confidence: 0.9, reason: 'confirmed correction' }),
      });
      for (let i = 0; i < 5; i++) {
        host.detectSync('这是错的', 'sess-reset', 'user', { captureAuthorized: true, turnIndex: i + 1 });
      }
      await vi.advanceTimersByTimeAsync(100);
      expect(emitPainDetectedEvent).toHaveBeenCalledTimes(5);
      vi.clearAllMocks();
      await vi.advanceTimersByTimeAsync(60 * 60 * 1000 + 100);
      host.detectSync('这是错的', 'sess-reset', 'user', { captureAuthorized: true, turnIndex: 6 });
      await vi.advanceTimersByTimeAsync(100);
      expect(emitPainDetectedEvent).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('LLM disabled in config → no async enqueue even for ambiguous terms', () => {
    const wctx = makeMockWctx();
    const host = makeHost(wctx, {
      keywordStore: testStore,
      config: { ...testConfig, enableLlmStage: false },
      isAutoPainAuthorized: () => true,
      llmClassifier: async () => ({
        is_feedback: true, type: 'correction', confidence: 0.9, reason: 'test',
      }),
    });
    host.detectSync('这个不对', 'sess-no-llm', 'user', { captureAuthorized: true });
    expect(wctx.trajectory.recordUserTurn).toHaveBeenCalled();
  });

  it('no trajectory → detectSync continues without writing user_turns', () => {
    const wctx = {
      workspaceDir: '/tmp/test-ws',
      stateDir: '/tmp/test-ws/.state',
      trajectory: null,
    };
    const host = makeHost(
      wctx as unknown as ConstructorParameters<typeof SignalCollectorHost>[0],
      { keywordStore: testStore, config: testConfig },
    );
    expect(() => {
      host.detectSync('这是错的', 'sess-no-trajectory', 'user', { captureAuthorized: true });
    }).not.toThrow();
  });

  it('empty keyword store → no signal detected', () => {
    const emptyStore: UnifiedKeywordStore = {
      version: 1,
      terms: {},
    };
    const wctx = makeMockWctx();
    const host = makeHost(wctx, { keywordStore: emptyStore, config: testConfig });
    host.detectSync('这是错的', 'sess-empty-store', 'user', { captureAuthorized: true });
    expect(wctx.trajectory.recordUserTurn).toHaveBeenCalled();
  });

  it('keyword store with only correction terms → correction ambiguous dropped when LLM unavailable', async () => {
    const correctionOnlyStore: UnifiedKeywordStore = {
      version: 1,
      terms: {
        '不对': { term: '不对', weight: 0.5, precision: 'ambiguous', source: 'seed' },
        '这是错的': { term: '这是错的', weight: 0.9, precision: 'high', source: 'seed' },
      },
    };
    const wctx = makeMockWctx();
    const host = makeHost(wctx, { keywordStore: correctionOnlyStore, config: testConfig });
    host.detectSync('这个不对', 'sess-correction-only', 'user', { captureAuthorized: true });
    await flushAsync();
    expect(trackFriction).not.toHaveBeenCalled();
    expect(emitPainDetectedEvent).not.toHaveBeenCalled();
  });

  it('very long user message → handled without crash', () => {
    const longMessage = '这是错的'.repeat(1000);
    const wctx = makeMockWctx();
    const host = makeHost(wctx, { keywordStore: testStore, config: testConfig });
    expect(() => {
      host.detectSync(longMessage, 'sess-long', 'user', { captureAuthorized: true });
    }).not.toThrow();
    expect(wctx.trajectory.recordUserTurn).toHaveBeenCalled();
  });

  it('message with special characters → handled without crash', () => {
    const specialMessage = '这是错的!@#$%^&*()_+-=[]{}|;:,.<>?~`';
    const wctx = makeMockWctx();
    const host = makeHost(wctx, { keywordStore: testStore, config: testConfig });
    expect(() => {
      host.detectSync(specialMessage, 'sess-special', 'user', { captureAuthorized: true });
    }).not.toThrow();
  });

  it('message with emoji → handled without crash', () => {
    const emojiMessage = '这是错的 😡🔥';
    const wctx = makeMockWctx();
    const host = makeHost(wctx, { keywordStore: testStore, config: testConfig });
    expect(() => {
      host.detectSync(emojiMessage, 'sess-emoji', 'user', { captureAuthorized: true });
    }).not.toThrow();
  });

  it('rate limit of 0 → all STRONG signals suppressed', async () => {
    const wctx = makeMockWctx();
    const host = makeHost(wctx, {
      keywordStore: testStore,
      config: { ...testConfig, strongRateLimitPerHour: 0 },
      isAutoPainAuthorized: () => true,
      // §6.2.2：确认裁判的裁决仍受 0 限额抑制——没有任何 STRONG 提交。
      llmClassifier: async () => ({ is_feedback: true, type: 'correction', confidence: 0.9, reason: 'confirmed correction' }),
    });
    host.detectSync('这是错的', 'sess-zero-rate', 'user', { captureAuthorized: true });
    await flushAsync();
    expect(emitPainDetectedEvent).not.toHaveBeenCalled();
  });

  it('rate limit of 1000 → no suppression for normal usage', async () => {
    const wctx = makeMockWctx();
    const host = makeHost(wctx, {
      keywordStore: testStore,
      config: { ...testConfig, strongRateLimitPerHour: 1000 },
      isAutoPainAuthorized: () => true,
      // §6.2.2：确认路径的 10 次裁决都不受抑制（限额 1000）。
      llmClassifier: async () => ({ is_feedback: true, type: 'correction', confidence: 0.9, reason: 'confirmed correction' }),
    });
    for (let i = 0; i < 10; i++) {
      host.detectSync('这是错的', 'sess-high-rate', 'user', { captureAuthorized: true, turnIndex: i + 1 });
    }
    await flushAsync();
    expect(emitPainDetectedEvent).toHaveBeenCalledTimes(10);
  });

  it('empty sessionId → handled without crash', () => {
    const wctx = makeMockWctx();
    const host = makeHost(wctx, { keywordStore: testStore, config: testConfig });
    expect(() => {
      host.detectSync('这是错的', '', 'user');
    }).not.toThrow();
  });

  it('sessionId with special characters → handled without crash', () => {
    const wctx = makeMockWctx();
    const host = makeHost(wctx, { keywordStore: testStore, config: testConfig });
    expect(() => {
      host.detectSync('这是错的', 'sess@#$%^&*()', 'user', { captureAuthorized: true });
    }).not.toThrow();
  });

  it('mixed empathy and correction keywords in same message → correct routing', async () => {
    const wctx = makeMockWctx();
    const host = makeHost(wctx, {
      keywordStore: testStore,
      config: testConfig,
      isAutoPainAuthorized: () => true,
      llmClassifier: async () => ({
        is_feedback: true, type: 'correction', confidence: 0.9, reason: 'mixed message',
      }),
    });
    host.detectSync('你搞什么啊，这是错的', 'sess-mixed', 'user', { captureAuthorized: true });
    await flushAsync();
    expect(emitPainDetectedEvent).toHaveBeenCalled();
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// PRI-788 G1 — Stage2 确认回写 correction_detected
// ═══════════════════════════════════════════════════════════════════════════════

describe('PRI-788 G1: Stage2 确认回写 correction_detected', () => {
  beforeEach(() => vi.clearAllMocks());

  type MockTrajectory = {
    recordUserTurn: ReturnType<typeof vi.fn>;
    markUserTurnCorrection: ReturnType<typeof vi.fn>;
  };

  function makeWctxWithRowid(rowid: number | undefined, markResult: boolean | undefined) {
    const wctx = makeMockWctx();
    const trajectory = wctx.trajectory as unknown as MockTrajectory;
    trajectory.recordUserTurn = vi.fn().mockReturnValue(rowid);
    trajectory.markUserTurnCorrection = vi.fn().mockReturnValue(markResult);
    return { ...wctx, trajectory };
  }

  it('LLM confirms ambiguous correction → markUserTurnCorrection called with captured rowid + llm cue', async () => {
    const wctx = makeWctxWithRowid(42, true);
    const host = makeHost(wctx, {
      keywordStore: testStore,
      config: testConfig,
      isAutoPainAuthorized: () => true,
      llmClassifier: async () => ({
        is_feedback: true, type: 'correction', confidence: 0.9, reason: '明确指出改错了文件',
      }),
    });

    host.detectSync('这个不对', 'sess-g1', 'user', { captureAuthorized: true });
    await flushAsync();

    expect(wctx.trajectory.markUserTurnCorrection).toHaveBeenCalledTimes(1);
    // correction_cue 的语义是"哪个词命中的"：Stage1 命中了 '不对'，回写就必须保留
    // 这个词，不能被 LLM 判词覆盖（判词曾把 54/58 行的词位写成散文，喂给词库优化器
    // 后整句被当成关键词入库）。
    expect(wctx.trajectory.markUserTurnCorrection).toHaveBeenCalledWith(42, '不对');
    // 回写独立于 pain 事件——事件照常发出
    expect(emitPainDetectedEvent).toHaveBeenCalledTimes(1);
  });

  it('rowid no longer exists (mark returns false) → SIGNAL_WRITEBACK_MISS logged, pain still emitted', async () => {
    const wctx = makeWctxWithRowid(42, false);
    const host = makeHost(wctx, {
      keywordStore: testStore,
      config: testConfig,
      isAutoPainAuthorized: () => true,
      llmClassifier: async () => ({
        is_feedback: true, type: 'correction', confidence: 0.9, reason: 'cue',
      }),
    });

    host.detectSync('这个不对', 'sess-g1-miss', 'user', { captureAuthorized: true });
    await flushAsync();

    expect(SystemLogger.log).toHaveBeenCalledWith(
      '/tmp/test-ws', 'SIGNAL_WRITEBACK_MISS', expect.stringContaining('42'),
    );
    expect(emitPainDetectedEvent).toHaveBeenCalledTimes(1);
  });

  it('markUserTurnCorrection throws → SIGNAL_WRITEBACK_FAIL logged, pain still emitted (rc-9 no silent swallow)', async () => {
    const wctx = makeWctxWithRowid(42, true);
    (wctx.trajectory.markUserTurnCorrection as ReturnType<typeof vi.fn>).mockImplementation(() => {
      throw new Error('db locked');
    });
    const host = makeHost(wctx, {
      keywordStore: testStore,
      config: testConfig,
      isAutoPainAuthorized: () => true,
      llmClassifier: async () => ({
        is_feedback: true, type: 'correction', confidence: 0.9, reason: 'cue',
      }),
    });

    host.detectSync('这个不对', 'sess-g1-fail', 'user', { captureAuthorized: true });
    await flushAsync();

    expect(SystemLogger.log).toHaveBeenCalledWith(
      '/tmp/test-ws', 'SIGNAL_WRITEBACK_FAIL', expect.stringContaining('db locked'),
    );
    expect(emitPainDetectedEvent).toHaveBeenCalledTimes(1);
  });

  it('recordUserTurn unavailable (no rowid) → write-back skipped entirely', async () => {
    const wctx = makeWctxWithRowid(undefined, true);
    const host = makeHost(wctx, {
      keywordStore: testStore,
      config: testConfig,
      isAutoPainAuthorized: () => true,
      llmClassifier: async () => ({
        is_feedback: true, type: 'correction', confidence: 0.9, reason: 'cue',
      }),
    });

    host.detectSync('这个不对', 'sess-g1-norow', 'user', { captureAuthorized: true });
    await flushAsync();

    expect(wctx.trajectory.markUserTurnCorrection).not.toHaveBeenCalled();
    expect(emitPainDetectedEvent).toHaveBeenCalledTimes(1);
  });

  it('LLM says none → no write-back', async () => {
    const wctx = makeWctxWithRowid(42, true);
    const host = makeHost(wctx, {
      keywordStore: testStore,
      config: testConfig,
      isAutoPainAuthorized: () => true,
      llmClassifier: async () => ({
        is_feedback: false, type: 'none', confidence: 1, reason: '普通指令',
      }),
    });

    host.detectSync('这个不对', 'sess-g1-none', 'user', { captureAuthorized: true });
    await flushAsync();

    expect(wctx.trajectory.markUserTurnCorrection).not.toHaveBeenCalled();
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// PRI-788 G2 — LLM 不可用 → 候选持久化入队（不再丢弃）
// ═══════════════════════════════════════════════════════════════════════════════

describe('PRI-788 G2: LLM 不可用时候选持久化入队', () => {
  beforeEach(() => vi.clearAllMocks());

  function makeWctxForQueue(withRowid = true) {
    const wctx = makeMockWctx();
    const trajectory = wctx.trajectory as unknown as Record<string, ReturnType<typeof vi.fn>>;
    trajectory.recordUserTurn = vi.fn().mockReturnValue(withRowid ? 77 : undefined);
    trajectory.enqueueSignalConfirmation = vi.fn().mockReturnValue('sq_test_confirm');
    trajectory.markSignalConfirmationInboxCandidate = vi.fn().mockReturnValue(true);
    trajectory.markUserTurnCorrection = vi.fn();
    return { ...wctx, trajectory };
  }

  it('LLM unavailable + correction-ambiguous → enqueueSignalConfirmation called with correction suggestedType', async () => {
    const wctx = makeWctxForQueue();
    const host = makeHost(wctx, {
      keywordStore: testStore,
      config: testConfig,
      isAutoPainAuthorized: () => true,
      llmClassifier: null, // 通道死 → 走降级分支
    });

    host.detectSync('这个不对', 'sess-g2', 'user', { captureAuthorized: true });
    await flushAsync();

    expect(wctx.trajectory.enqueueSignalConfirmation).toHaveBeenCalledTimes(1);
    const arg = wctx.trajectory.enqueueSignalConfirmation.mock.calls[0][0];
    expect(arg).toMatchObject({ sessionId: 'sess-g2', userTurnRowid: 77, suggestedType: 'correction' });
    expect(arg.terms).toContain('不对');
    expect(SystemLogger.log).toHaveBeenCalledWith(
      '/tmp/test-ws', 'SIGNAL_CONFIRMATION_QUEUED', expect.stringContaining('llm_unavailable'),
    );
  });

  it('inline mid-confidence correction marks the persisted confirmation row id as inbox_candidate', async () => {
    const wctx = makeWctxForQueue();
    const host = makeHost(wctx, {
      keywordStore: testStore,
      config: testConfig,
      isAutoPainAuthorized: () => true,
      llmClassifier: async () => ({
        is_feedback: true,
        type: 'correction',
        confidence: 0.5,
        reason: 'possible correction',
      }),
    });

    host.detectSync('[media attached: ' + 'x'.repeat(550) + ']\n' + '这个不对', 'sess-g2-inbox', 'user', { captureAuthorized: true, turnIndex: 9 });
    await flushAsync();

    expect(wctx.trajectory.enqueueSignalConfirmation).toHaveBeenCalledTimes(1);
    // F4: the excerpt must be EXACTLY the cleaned Owner text — a loose
    // not-containing assertion also accepts an empty or wrong excerpt.
    const enqueueArg = wctx.trajectory.enqueueSignalConfirmation.mock.calls[0][0] as { excerpt: string };
    expect(enqueueArg).toMatchObject({ excerpt: '这个不对' });
    expect(enqueueArg.excerpt).not.toContain('media attached');
    expect(wctx.trajectory.markSignalConfirmationInboxCandidate).toHaveBeenCalledTimes(1);
    expect(wctx.trajectory.markSignalConfirmationInboxCandidate).toHaveBeenCalledWith('sq_test_confirm', expect.objectContaining({ confidence: 0.5, reason: 'possible correction' }));
    expect(emitPainDetectedEvent).not.toHaveBeenCalled();
  });

  // F5: the referenced snapshot entry records HOW the anchor was resolved so
  // the Pain Inbox can label explicit back-references differently from
  // inferred latest-turn anchors. Presentation-only: the classifier prompt is
  // built from summary/referenced only.
  it('records the anchor reason on the referenced snapshot entry', async () => {
    const wctx = makeWctxForQueue();
    const trajectory = wctx.trajectory as unknown as Record<string, ReturnType<typeof vi.fn>>;
    trajectory.getAssistantTurnContext = vi.fn().mockReturnValue({
      priorTurnCount: 2,
      recentTurns: [
        { id: 4, sanitizedText: 'older answer' },
        { id: 7, sanitizedText: 'the turn the Owner pointed back at' },
      ],
      anchorTurn: null,
    });
    const host = makeHost(wctx, {
      keywordStore: testStore,
      config: testConfig,
      isAutoPainAuthorized: () => true,
      llmClassifier: async () => ({ is_feedback: true, type: 'correction', confidence: 0.5, reason: 'possible correction' }),
    });

    host.detectSync('刚才那步不对', 'sess-g2-anchor', 'user', {
      captureAuthorized: true,
      turnIndex: 3,
      referencesAssistantTurnId: 7,
      anchorReason: 'back_reference_tool_evidence',
    });
    await flushAsync();

    const arg = wctx.trajectory.enqueueSignalConfirmation.mock.calls[0]?.[0] as {
      recentAssistantTurns: { summary: string; referenced: boolean; anchorReason?: string }[];
    };
    const referenced = arg.recentAssistantTurns.find((t) => t.referenced === true);
    expect(referenced).toMatchObject({
      summary: 'the turn the Owner pointed back at',
      anchorReason: 'back_reference_tool_evidence',
    });
    expect(arg.recentAssistantTurns.filter((t) => t.referenced !== true).every((t) => t.anchorReason === undefined)).toBe(true);
  });

  it('zero keyword match without an LLM verdict → no enqueue, and the drop is logged (not claimed as queued)', async () => {
    const wctx = makeWctxForQueue();
    const host = makeHost(wctx, {
      keywordStore: testStore,
      config: testConfig,
      isAutoPainAuthorized: () => true,
      llmClassifier: null,
    });

    host.detectSync('帮我看看这个函数的命名', 'sess-g2-nomatch', 'user', { captureAuthorized: true });
    await flushAsync();

    expect(wctx.trajectory.enqueueSignalConfirmation).not.toHaveBeenCalled();
    const logs = vi.mocked(SystemLogger.log).mock.calls;
    expect(logs.filter(([, code]) => code === 'SIGNAL_CONFIRMATION_QUEUED')).toHaveLength(0);
    const notQueued = logs.filter(([, code]) => code === 'SIGNAL_CONFIRMATION_NOT_QUEUED');
    expect(notQueued).toHaveLength(1);
    expect(String(notQueued[0][2])).toContain('keywordless_not_admitted');
  });

  it('recordUserTurn returned no rowid → no enqueue (无行可回写)', async () => {
    const wctx = makeWctxForQueue(false);
    const host = makeHost(wctx, {
      keywordStore: testStore,
      config: testConfig,
      isAutoPainAuthorized: () => true,
      llmClassifier: null,
    });

    host.detectSync('这个不对', 'sess-g2-norow', 'user', { captureAuthorized: true });
    await flushAsync();

    expect(wctx.trajectory.enqueueSignalConfirmation).not.toHaveBeenCalled();
  });

  // F11 (2026-11-29 review) 负向测试：enqueueSignalConfirmation 是异步分类窗口的
  // 最终写入点（落库 ≤400 字符正文摘录）。检测时的 captureAuthorized 快照可能
  // 已过期——入队点必须对活体授权权威重查；授权在窗口内被撤回时，不得产生
  // 新的正文落库行，且丢弃必须留下结构化原因（rc-9），而不是记成已入队。
  it('capture authority revoked at enqueue point → no enqueue, drop logged as capture_not_authorized', async () => {
    const wctx = makeWctxForQueue();
    const host = makeHost(wctx, {
      keywordStore: testStore,
      config: testConfig,
      isAutoPainAuthorized: () => true,
      llmClassifier: null, // 通道死 → 走降级分支，最终到达 queueUnconfirmedForBatch
    });

    // 检测后、最终写入前的授权撤回：活体重查必须拦截这次入队。
    captureAuthState.authorized = false;
    try {
      host.detectSync('这个不对', 'sess-f11-revoked', 'user', { captureAuthorized: true });
      await flushAsync();

      expect(wctx.trajectory.enqueueSignalConfirmation).not.toHaveBeenCalled();
      // rc-9：丢弃必须以结构化原因留下可观测痕迹，不能记成已入队。
      const logs = vi.mocked(SystemLogger.log).mock.calls;
      expect(logs.filter(([, code]) => code === 'SIGNAL_CONFIRMATION_QUEUED')).toHaveLength(0);
      const notQueued = logs.filter(([, code]) => code === 'SIGNAL_CONFIRMATION_NOT_QUEUED');
      expect(notQueued).toHaveLength(1);
      expect(String(notQueued[0][2])).toContain('capture_not_authorized');
    } finally {
      captureAuthState.authorized = true;
    }
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// PRI-788 G2 — confirmPendingSignal 批量确认分流
// ═══════════════════════════════════════════════════════════════════════════════

describe('PRI-788 G2: confirmPendingSignal', () => {
  beforeEach(() => vi.clearAllMocks());

  const item = { sessionId: 'sess-c', userTurnRowid: 55, occurrenceId: 'occ-55', excerpt: '这个不对' };

  function makeWctx() {
    const wctx = makeMockWctx();
    const trajectory = wctx.trajectory as unknown as Record<string, ReturnType<typeof vi.fn>>;
    trajectory.recordUserTurn = vi.fn();
    trajectory.markUserTurnCorrection = vi.fn().mockReturnValue(true);
    return { ...wctx, trajectory };
  }

  it('classified correction → write-back + pain emit, disposition confirmed', async () => {
    const wctx = makeWctx();
    const host = makeHost(wctx, { keywordStore: testStore, config: testConfig });

    const result = await host.confirmPendingSignal(item, async () => ({
      is_feedback: true, type: 'correction', confidence: 0.9, reason: '确认是纠正',
    }));

    expect(result.disposition).toBe('confirmed');
    // 队列项未带命中词（item.terms 缺失）→ 回退到判词，保留可追溯的 why。
    expect(wctx.trajectory.markUserTurnCorrection).toHaveBeenCalledWith(55, 'llm:确认是纠正');
    expect(emitPainDetectedEvent).toHaveBeenCalledTimes(1);
  });

  it('classified none → rejected, no write-back no emit', async () => {
    const wctx = makeWctx();
    const host = makeHost(wctx, { keywordStore: testStore, config: testConfig });

    const result = await host.confirmPendingSignal(item, async () => ({
      is_feedback: false, type: 'none', confidence: 1, reason: '普通聊天',
    }));

    expect(result.disposition).toBe('rejected');
    expect(wctx.trajectory.markUserTurnCorrection).not.toHaveBeenCalled();
    expect(emitPainDetectedEvent).not.toHaveBeenCalled();
  });

  it('classifier returns null / throws → disposition failed (调用方 attempts++)', async () => {
    const wctx = makeWctx();
    const host = makeHost(wctx, { keywordStore: testStore, config: testConfig });

    const unavailable = await host.confirmPendingSignal(item, async () => null);
    const threw = await host.confirmPendingSignal(item, async () => {
      throw new Error('timeout');
    });

    expect(unavailable.disposition).toBe('failed');
    expect(threw.disposition).toBe('failed');
    expect(emitPainDetectedEvent).not.toHaveBeenCalled();
  });

  it('uses the persisted snapshot count for the Gate-3 context instead of re-reading the session', async () => {
    const wctx = makeWctx();
    const host = makeHost(wctx, { keywordStore: testStore, config: testConfig });
    // Only the count matters to the gate; the rest of the snapshot is not
    // consulted on this path.
    const contextSnapshot = { priorAssistantTurnCount: 2 } as unknown as Stage2ConversationContext;
    const classifier = vi.fn(async () => ({
      is_feedback: true, type: 'correction', confidence: 0.9, reason: '确认是纠正',
    }));

    const result = await host.confirmPendingSignal({ ...item, contextSnapshot }, classifier);

    expect(classifier).toHaveBeenCalledWith('这个不对', contextSnapshot, expect.any(Function));
    expect(result.disposition).toBe('confirmed');
  });

  // F2 (a): a legacy queue row whose excerpt was truncated INSIDE an
  // attachment envelope yields '' from openClawFeedback. The batch path must
  // recover the real Owner turn (same rowid, text still starts with the stored
  // excerpt) and classify THAT text — not classify an empty string.
  it('recovers the real Owner turn text before classifying a legacy unclosed-envelope excerpt', async () => {
    const wctx = makeWctx();
    // The envelope line alone is longer than the legacy 400-char excerpt, so
    // the stored excerpt is cut INSIDE it and never reaches a closing bracket:
    // openClawFeedback(excerpt) is '' — the state this path exists for.
    const fullTurn = `[media attached: /tmp/${'x'.repeat(500)}.jpg]\n这个不对`;
    // What the legacy writer persisted: the RAW message's first 400 chars.
    const legacyExcerpt = fullTurn.slice(0, 400);
    expect(legacyExcerpt).not.toContain(']');
    const trajectory = wctx.trajectory as unknown as Record<string, ReturnType<typeof vi.fn>>;
    trajectory.getCorrectionTurnByRowid = vi.fn().mockReturnValue({
      turnIndex: 3, text: fullTurn, referencesAssistantTurnId: null, occurredAt: '2026-12-01T00:00:00Z',
    });
    trajectory.confirmSignalAndMarkTurn = vi.fn().mockReturnValue({ signalCommitted: true, turnUpdated: true });
    const recorder = vi.fn();
    const host = makeHost(wctx, {
      keywordStore: testStore, config: testConfig, cueVerdictRecorder: recorder,
    });
    const classifier = vi.fn(async () => ({
      is_feedback: false, type: 'none', confidence: 1, reason: '普通聊天',
    }));

    const result = await host.confirmPendingSignal(
      { id: 'sq_rec', sessionId: 'sess-c', userTurnRowid: 55, occurrenceId: 'occ-55', excerpt: legacyExcerpt, terms: ['不对'], termsVerified: true },
      classifier,
    );

    // Classified on exactly the RECOVERED Owner text: recovering before the
    // empty-feedback check is what makes this call happen at all (the stored
    // excerpt alone yields ''), and nothing of the envelope reaches the model.
    expect(classifier).toHaveBeenCalledWith('这个不对', undefined, expect.any(Function));
    expect(result.disposition).toBe('rejected');
  });

  // F2 (b): with NO recoverable Owner text the batch path must NOT call the
  // classifier at all, must NOT write a terminal state, and must NOT feed the
  // keyword store — the row stays pending and retryable (rc-9: observable skip).
  it('unrecoverable empty feedback → classifier skipped, no terminal write, no keyword feedback', async () => {
    const wctx = makeWctx();
    const trajectory = wctx.trajectory as unknown as Record<string, ReturnType<typeof vi.fn>>;
    trajectory.getCorrectionTurnByRowid = vi.fn().mockReturnValue(undefined);
    trajectory.confirmSignalAndMarkTurn = vi.fn();
    const recorder = vi.fn();
    const host = makeHost(wctx, {
      keywordStore: testStore, config: testConfig, cueVerdictRecorder: recorder,
    });
    const classifier = vi.fn(async () => ({
      is_feedback: false, type: 'none', confidence: 1, reason: '普通聊天',
    }));

    const result = await host.confirmPendingSignal(
      { id: 'sq_empty', sessionId: 'sess-c', userTurnRowid: 55, occurrenceId: 'occ-55', excerpt: '[media attached: ' + 'x'.repeat(390), terms: ['不对'], termsVerified: true },
      classifier,
    );

    expect(classifier).not.toHaveBeenCalled();
    // Distinguishable, NON-terminal: like authDenied/unavailable the row stays
    // pending, but the observer can tell the difference and keep processing.
    expect(result.disposition).toBe('failed');
    expect(result.emptyFeedback).toBe(true);
    expect(result.terminalCommitted).toBeUndefined();
    expect(trajectory.confirmSignalAndMarkTurn).not.toHaveBeenCalled();
    expect(recorder).not.toHaveBeenCalled();
    expect(emitPainDetectedEvent).not.toHaveBeenCalled();
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// PRI-788 G3 — cueVerdictRecorder（earned precision 证据源）
// ═══════════════════════════════════════════════════════════════════════════════

describe('PRI-788 G3: cueVerdictRecorder TP/FP 反馈', () => {
  beforeEach(() => vi.clearAllMocks());

  it('LLM confirms STRONG → original turn and attributed cue receive a positive verdict', async () => {
    const wctx = makeMockWctx();
    (wctx.trajectory as unknown as Record<string, ReturnType<typeof vi.fn>>).recordUserTurn =
      vi.fn().mockReturnValue(1);
    const recorder = vi.fn();
    const host = makeHost(wctx, {
      keywordStore: testStore,
      config: testConfig,
      isAutoPainAuthorized: () => true,
      llmClassifier: async () => ({ is_feedback: true, type: 'correction', confidence: 0.9, reason: 'cue' }),
      cueVerdictRecorder: recorder,
    });

    host.detectSync('这个不对', 'sess-g3-tp', 'user', { captureAuthorized: true, turnIndex: 4 });
    await flushAsync();

    expect(recorder.mock.calls[0][0]).toMatchObject({
      sessionId: 'sess-g3-tp', userTurnRowid: 1, occurrenceId: '4', verdict: 'positive',
      detection: { attribution: [{ cueId: '不对' }] },
    });
  });

  it('LLM says none → original turn and attributed cue receive a negative verdict; degraded (no verdict) → recorder NOT called', async () => {
    const wctx = makeMockWctx();
    (wctx.trajectory as unknown as Record<string, ReturnType<typeof vi.fn>>).recordUserTurn =
      vi.fn().mockReturnValue(1);
    const recorder = vi.fn();
    const host = makeHost(wctx, {
      keywordStore: testStore,
      config: testConfig,
      isAutoPainAuthorized: () => true,
      llmClassifier: async () => ({ is_feedback: false, type: 'none', confidence: 1, reason: '普通' }),
      cueVerdictRecorder: recorder,
    });

    host.detectSync('这个不对', 'sess-g3-fp', 'user', { captureAuthorized: true, turnIndex: 4 });
    await flushAsync();
    expect(recorder.mock.calls[0][0]).toMatchObject({
      sessionId: 'sess-g3-fp', userTurnRowid: 1, occurrenceId: '4', verdict: 'negative',
      detection: { attribution: [{ cueId: '不对' }] },
    });

    // 无 verdict 的降级分支不算 FP（通道死≠词错）
    const host2 = makeHost(wctx, { keywordStore: testStore, config: testConfig, cueVerdictRecorder: recorder });
    host2.detectSync('这个不对', 'sess-g3-degraded', 'user', { captureAuthorized: true, turnIndex: 4 });
    await flushAsync();
    expect(recorder).toHaveBeenCalledTimes(1);
  });

  it('without an original occurrence identifier, classification still routes Pain but cannot train cues', async () => {
    const wctx = makeMockWctx();
    wctx.trajectory.recordUserTurn.mockReturnValue(17);
    const recorder = vi.fn();
    const classifier = vi.fn(async () => ({
      is_feedback: true, type: 'correction' as const, confidence: 0.9, reason: 'confirmed',
    }));
    const host = makeHost(wctx, {
      keywordStore: testStore, config: testConfig, llmClassifier: classifier, cueVerdictRecorder: recorder,
    });
    host.detectSync('这个不对', 'sess-no-occurrence', 'user', { captureAuthorized: true });
    await flushAsync();
    expect(classifier).toHaveBeenCalledTimes(1);
    expect(emitPainDetectedEvent).toHaveBeenCalledTimes(1);
    expect(recorder).not.toHaveBeenCalled();
  });

  it('confirmPendingSignal forwards only original turn identity and signed verdict, never terms', async () => {
    const wctx = makeMockWctx();
    const recorder = vi.fn();
    const host = makeHost(wctx, { keywordStore: testStore, config: testConfig, cueVerdictRecorder: recorder });
    // PRI-2053: terms 携带归因验证标志；未验证的旧队列行会保守降级为无关键词证据。
    const batchItem = { sessionId: 's', userTurnRowid: 9, occurrenceId: 'occ-9', excerpt: '这个不对', terms: ['不对'], termsVerified: true };

    await host.confirmPendingSignal(batchItem, async () => ({
      is_feedback: true, type: 'correction', confidence: 0.9, reason: 'cue',
    }));
    expect(recorder).toHaveBeenLastCalledWith({ sessionId: 's', userTurnRowid: 9, occurrenceId: 'occ-9', verdict: 'positive', detection: null });

    await host.confirmPendingSignal(batchItem, async () => ({
      is_feedback: false, type: 'none', confidence: 1, reason: 'none',
    }));
    expect(recorder).toHaveBeenLastCalledWith({ sessionId: 's', userTurnRowid: 9, occurrenceId: 'occ-9', verdict: 'negative', detection: null });
  });

  it('review r5: batch rejection with a REAL queue-item id still records keyword false-positive feedback', async () => {
    const wctx = makeMockWctx();
    const recorder = vi.fn();
    const trajectory = wctx.trajectory as unknown as Record<string, ReturnType<typeof vi.fn>>;
    trajectory.confirmSignalAndMarkTurn = vi.fn().mockReturnValue({ signalCommitted: true, turnUpdated: false });
    const host = makeHost(wctx, { keywordStore: testStore, config: testConfig, cueVerdictRecorder: recorder });
    // The observer ALWAYS passes the queue-row id (review round 3+); a
    // batch-rejected signal with VERIFIED keywords used to return before the
    // false-positive feedback, leaving the keyword's FP count and weight
    // stale forever (the row never re-enters the queue).
    const batchItem = { id: 'sq_test123', sessionId: 's', userTurnRowid: 9, occurrenceId: 'occ-9', excerpt: '这个不对', terms: ['不对'], termsVerified: true };

    const result = await host.confirmPendingSignal(batchItem, async () => ({
      is_feedback: false, type: 'none', confidence: 1, reason: 'none',
    }));

    // Terminal state committed behind the pending guard …
    expect(trajectory.confirmSignalAndMarkTurn).toHaveBeenCalledWith(expect.objectContaining({ id: 'sq_test123', status: 'rejected' }));
    expect(result.terminalCommitted).toBe(true);
    // … and the false-positive feedback STILL fired after the commit.
    expect(recorder).toHaveBeenCalledTimes(1);
    expect(recorder).toHaveBeenLastCalledWith({ sessionId: 's', userTurnRowid: 9, occurrenceId: 'occ-9', verdict: 'negative', detection: null });
  });

  it('review r5: a LOST-RACE rejection feeds NO keyword feedback (purged material stays out of the stats)', async () => {
    const wctx = makeMockWctx();
    const recorder = vi.fn();
    const trajectory = wctx.trajectory as unknown as Record<string, ReturnType<typeof vi.fn>>;
    trajectory.confirmSignalAndMarkTurn = vi.fn().mockReturnValue({ signalCommitted: false, turnUpdated: false });
    const host = makeHost(wctx, { keywordStore: testStore, config: testConfig, cueVerdictRecorder: recorder });
    const batchItem = { id: 'sq_swept', sessionId: 's', userTurnRowid: 9, occurrenceId: 'occ-9', excerpt: '这个不对', terms: ['不对'], termsVerified: true };

    const result = await host.confirmPendingSignal(batchItem, async () => ({
      is_feedback: false, type: 'none', confidence: 1, reason: 'none',
    }));

    expect(result.detail).toBe('signal_no_longer_pending_after_revocation');
    expect(result.terminalCommitted).toBe(true);
    expect(recorder).not.toHaveBeenCalled();
  });

  it('recorder throwing does not block routing (SIGNAL_CUE_VERDICT_FAIL)', async () => {
    const wctx = makeMockWctx();
    (wctx.trajectory as unknown as Record<string, ReturnType<typeof vi.fn>>).recordUserTurn =
      vi.fn().mockReturnValue(1);
    const host = makeHost(wctx, {
      keywordStore: testStore,
      config: testConfig,
      isAutoPainAuthorized: () => true,
      llmClassifier: async () => ({ is_feedback: true, type: 'correction', confidence: 0.9, reason: 'cue' }),
      cueVerdictRecorder: () => { throw new Error('learner broke'); },
    });

    host.detectSync('这个不对', 'sess-g3-throw', 'user', { captureAuthorized: true, turnIndex: 4 });
    await flushAsync();

    expect(emitPainDetectedEvent).toHaveBeenCalledTimes(1);
    expect(SystemLogger.log).toHaveBeenCalledWith('/tmp/test-ws', 'SIGNAL_CUE_VERDICT_FAIL', expect.stringContaining('learner broke'));
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// PRI-2053 — Stage2 归因不变量
//
// Stage2 确认「整条消息是纠正」只证明消息级事实，归因词集必须取 Stage1 检测
// 当时的命中词快照：不补词、不伪造、不落 llm: 判词；Stage2 判非 correction 时
// 命中词只记 FP。GFI 移除后词库已不存在 empathy 类别（seed 只含纠正词，学习
// 投影也只会产出纠正词），因此「empathy 词混入纠正证据」在词表层面不可达。
// ═══════════════════════════════════════════════════════════════════════════════

describe('PRI-2053: Stage2 归因不变量', () => {
  beforeEach(() => vi.clearAllMocks());

  function makeWctxForAttribution(rowid = 11) {
    const wctx = makeMockWctx();
    const trajectory = wctx.trajectory as unknown as Record<string, ReturnType<typeof vi.fn>>;
    trajectory.recordUserTurn = vi.fn().mockReturnValue(rowid);
    trajectory.markUserTurnCorrection = vi.fn().mockReturnValue(true);
    return { wctx, trajectory };
  }

  const correctionVerdict = async () => ({
    is_feedback: true, type: 'correction' as const, confidence: 0.9, reason: '用户不满',
  });

  it('Stage2 判 correction + 只命中 ambiguous 词 → 消息确认，纠正词证据 = Stage1 命中词（不伪造）', async () => {
    const { wctx, trajectory } = makeWctxForAttribution();
    const recorder = vi.fn();
    const host = makeHost(wctx, {
      keywordStore: testStore,
      config: testConfig,
      isAutoPainAuthorized: () => true,
      llmClassifier: correctionVerdict,
      cueVerdictRecorder: recorder,
    });

    host.detectSync('这个不对', 'sess-p13-ambiguous-only', 'user', { captureAuthorized: true, turnIndex: 4 });
    await flushAsync();

    // 消息级纠正事实必须保留（这是真实发生的事件，不能因关键词过滤被丢）
    expect(emitPainDetectedEvent).toHaveBeenCalledTimes(1);
    // stage2 corrected：归因词集只取 Stage1 检测当时的命中词，不补词、不落 llm: 判词
    expect(trajectory.markUserTurnCorrection).toHaveBeenCalledWith(11, '不对');
    expect(recorder.mock.calls[0][0]).toMatchObject({
      sessionId: 'sess-p13-ambiguous-only', userTurnRowid: 11, occurrenceId: '4', verdict: 'positive',
      detection: { attribution: [{ cueId: '不对' }] },
    });
  });

  it('两个 ambiguous 词同时命中 → 两个命中词都参与纠正词归因（按命中顺序）', async () => {
    const { wctx, trajectory } = makeWctxForAttribution();
    const recorder = vi.fn();
    const host = makeHost(wctx, {
      keywordStore: testStore,
      config: testConfig,
      isAutoPainAuthorized: () => true,
      llmClassifier: correctionVerdict,
      cueVerdictRecorder: recorder,
    });

    // '不对' 与 '搞什么' 同为 ambiguous 命中；刻意不用 high 精度词：
    // high 会短路同步 STRONG 路径，证明不了异步确认路径的归因。
    host.detectSync('这个不对，你搞什么啊', 'sess-p13-multi', 'user', { captureAuthorized: true, turnIndex: 4 });
    await flushAsync();

    expect(recorder.mock.calls[0][0]).toMatchObject({
      sessionId: 'sess-p13-multi', userTurnRowid: 11, occurrenceId: '4', verdict: 'positive',
      detection: { attribution: [{ cueId: '不对' }, { cueId: '搞什么' }] },
    });
    expect(trajectory.markUserTurnCorrection).toHaveBeenCalledWith(11, '不对, 搞什么');
  });

  it('仅命中 correction ambiguous 词 → 原有归因不变', async () => {
    const { wctx, trajectory } = makeWctxForAttribution();
    const recorder = vi.fn();
    const host = makeHost(wctx, {
      keywordStore: testStore,
      config: testConfig,
      isAutoPainAuthorized: () => true,
      llmClassifier: correctionVerdict,
      cueVerdictRecorder: recorder,
    });

    host.detectSync('这个不对', 'sess-p13-correction-only', 'user', { captureAuthorized: true, turnIndex: 4 });
    await flushAsync();

    expect(recorder.mock.calls[0][0]).toMatchObject({
      sessionId: 'sess-p13-correction-only', userTurnRowid: 11, occurrenceId: '4', verdict: 'positive',
      detection: { attribution: [{ cueId: '不对' }] },
    });
    expect(trajectory.markUserTurnCorrection).toHaveBeenCalledWith(11, '不对');
  });

  it('Stage2 判非 correction → 命中词只记 FP，不产生纠正词证据', async () => {
    const { wctx } = makeWctxForAttribution();
    const recorder = vi.fn();
    const host = makeHost(wctx, {
      keywordStore: testStore,
      config: testConfig,
      isAutoPainAuthorized: () => true,
      llmClassifier: async () => ({
        is_feedback: false, type: 'none' as const, confidence: 1, reason: '普通消息',
      }),
      cueVerdictRecorder: recorder,
    });

    host.detectSync('你搞什么啊', 'sess-p13-none', 'user', { captureAuthorized: true, turnIndex: 4 });
    await flushAsync();

    // 命中词只作为 FP（wasCorrection=false）反馈，不升级为纠正词证据
    expect(recorder.mock.calls[0][0]).toMatchObject({
      sessionId: 'sess-p13-none', userTurnRowid: 11, occurrenceId: '4', verdict: 'negative',
      detection: { attribution: [{ cueId: '搞什么' }] },
    });
    expect(emitPainDetectedEvent).not.toHaveBeenCalled();
  });

  it('preserves service failure across batch authorization without recording a verdict', async () => {
    const { wctx, trajectory } = makeWctxForAttribution();
    const host = makeHost(wctx, { keywordStore: testStore, config: testConfig });
    const result = await host.confirmPendingSignal({
      sessionId: 's', userTurnRowid: 20, occurrenceId: '20', excerpt: '不对', terms: ['不对'], termsVerified: true,
    }, async (_text, _context, onUnavailable) => {
      onUnavailable?.('connection');
      return null;
    });
    expect(result).toMatchObject({ disposition: 'failed', unavailable: 'connection' });
    expect(trajectory.markUserTurnCorrection).not.toHaveBeenCalled();
  });

  it('批量恢复路径与实时路径归因一致；旧格式行保守降级（不伪造证据）', async () => {
    const { wctx, trajectory } = makeWctxForAttribution();
    const recorder = vi.fn();
    const host = makeHost(wctx, { keywordStore: testStore, config: testConfig, cueVerdictRecorder: recorder });

    // 新格式队列行（enqueue 时已按 Stage1 快照筛过）→ 与实时路径一致
    const confirmed = await host.confirmPendingSignal(
      {
        sessionId: 's', userTurnRowid: 20, occurrenceId: '20',
        excerpt: '你搞什么啊，这个不对', terms: ['不对'], termsVerified: true,
      },
      correctionVerdict,
    );
    expect(confirmed.disposition).toBe('confirmed');
    expect(recorder).toHaveBeenLastCalledWith({ sessionId: 's', userTurnRowid: 20, occurrenceId: '20', verdict: 'positive', detection: null });

    // 旧格式队列行（只存了原始命中词，无当时的类别快照）→ 保守降级：
    // 不得把其中任何词当作纠正词证据，但消息级纠正事实仍保留。
    const legacy = await host.confirmPendingSignal(
      {
        sessionId: 's', userTurnRowid: 21, occurrenceId: '21',
        excerpt: '你搞什么啊', terms: ['搞什么'],
      },
      correctionVerdict,
    );
    expect(legacy.disposition).toBe('confirmed');
    expect(recorder).toHaveBeenCalledTimes(2);
    // Identity-only notification cannot fabricate a detection or attribute a legacy term.
    expect(recorder).toHaveBeenLastCalledWith({ sessionId: 's', userTurnRowid: 21, occurrenceId: '21', verdict: 'positive', detection: null });
    expect(trajectory.markUserTurnCorrection).toHaveBeenCalledWith(21, 'llm:用户不满');
    expect(SystemLogger.log).toHaveBeenCalledWith(
      '/tmp/test-ws', 'SIGNAL_CONFIRMATION_ATTRIBUTION_UNVERIFIED', expect.any(String),
    );
  });

  it('LLM 抛错入队时持久化 Stage1 命中词（恢复侧无需历史快照）', async () => {
    const { wctx, trajectory } = makeWctxForAttribution();
    trajectory.enqueueSignalConfirmation = vi.fn();
    const host = makeHost(wctx, {
      keywordStore: testStore,
      config: testConfig,
      isAutoPainAuthorized: () => true,
      // LLM 存在但抛错：入队分支把 Stage1 检测当时的命中词原样落库 ——
      // 归因必须在入队时完成，否则恢复侧只能拿到未分类的词。
      llmClassifier: async () => { throw new Error('channel dead'); },
    });

    host.detectSync('你搞什么啊，这个不对', 'sess-p13-queue', 'user', { captureAuthorized: true });
    await flushAsync();

    expect(trajectory.enqueueSignalConfirmation).toHaveBeenCalledTimes(1);
    const arg = trajectory.enqueueSignalConfirmation.mock.calls[0][0];
    expect(arg.terms).toEqual(['不对', '搞什么']); // Stage1 命中词快照，不依赖恢复时词库
    expect(arg.suggestedType).toBe('correction');
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// PRI-687 回归 — 强烈 Owner 纠正不再漏检；纯宣泄不误报
//
// Live 原文（2026-09-05，ticket 实例）：当时 correction_detected=0，原因链=
// 学习词命中但恒 ambiguous + Stage2 确认不回写。修复来源：PRI-788（G1 回写 /
// G2 持久队列 / G3 earned precision）。以下两条钉住 ticket 的验收证据。
// ═══════════════════════════════════════════════════════════════════════════════

const LIVE_TURN_TEXT = '什么狗屎，这个根本不是我们讨论的第二集的内容，第二集说的是PD内置的10个原则，你说的信任这个狗屁主题是哪里冒出来的';

// live 词库投影：这几个词已被 CorrectionObserver 学入 correction_keywords.json（source=llm→ambiguous）
const pri687LearnedStore: UnifiedKeywordStore = {
  version: 2,
  terms: {
    '什么狗屎': { term: '什么狗屎', weight: 0.9, precision: 'ambiguous', source: 'llm_learned' },
    '根本不是': { term: '根本不是', weight: 0.8, precision: 'ambiguous', source: 'llm_learned' },
    '狗屁': { term: '狗屁', weight: 0.85, precision: 'ambiguous', source: 'llm_learned' },
    '哪里冒出来的': { term: '哪里冒出来的', weight: 0.6, precision: 'ambiguous', source: 'llm_learned' },
  },
};

describe('PRI-687 回归：强烈 Owner 纠正端到端可检出', () => {
  beforeEach(() => vi.clearAllMocks());

  function makeWctxWithRowid(rowid: number | undefined) {
    const wctx = makeMockWctx();
    const trajectory = wctx.trajectory as unknown as Record<string, ReturnType<typeof vi.fn>>;
    trajectory.recordUserTurn = vi.fn().mockReturnValue(rowid);
    trajectory.markUserTurnCorrection = vi.fn().mockReturnValue(true);
    trajectory.enqueueSignalConfirmation = vi.fn();
    return { ...wctx, trajectory };
  }

  it('live 原文：Stage1 歧义命中学习词，LLM 确认 correction → 回写标志位 + pain 事件（owner_message 证据可生成）', async () => {
    const wctx = makeWctxWithRowid(14); // ticket 实例：turn 14
    const recorder = vi.fn();
    const host = makeHost(wctx, {
      keywordStore: pri687LearnedStore,
      config: testConfig,
      isAutoPainAuthorized: () => true,
      llmClassifier: async () => ({
        is_feedback: true, type: 'correction', confidence: 0.95,
        reason: '用户否定了 AI 编造的主题并重述了正确内容',
      }),
      cueVerdictRecorder: recorder,
    });

    host.detectSync(LIVE_TURN_TEXT, '82177127-db59-4d49-b4bd-8fe9301e050e', 'user', { captureAuthorized: true, turnIndex: 4 });
    await flushAsync();

    // Stage1 确实命中了学习词（ticket 当时的漏检点）
    expect(recorder).toHaveBeenCalled();
    const [event] = recorder.mock.calls[0];
    const terms = event.detection.attribution.map((hit: { cueId: string }) => hit.cueId);
    expect(terms.length).toBeGreaterThan(0);
    expect(terms).toContain('什么狗屎');
    expect(event).toMatchObject({ sessionId: '82177127-db59-4d49-b4bd-8fe9301e050e', userTurnRowid: 14, occurrenceId: '4', verdict: 'positive' });
    // G1 回写：标志位翻转，owner_message 证据通道恢复。
    // 词位保留 Stage1 命中的学习词，不再被 'llm:<判词>' 覆盖——命中词是
    // earned precision 与词库优化归因的唯一依据。
    expect(wctx.trajectory.markUserTurnCorrection).toHaveBeenCalledWith(
      14, expect.stringContaining('什么狗屎'),
    );
    expect(wctx.trajectory.markUserTurnCorrection).not.toHaveBeenCalledWith(
      14, expect.stringContaining('llm:'),
    );
    // pain 事件照发
    expect(emitPainDetectedEvent).toHaveBeenCalledTimes(1);
    const callArg = vi.mocked(emitPainDetectedEvent).mock.calls[0][1] as { data: { source: string } };
    expect(callArg.data.source).toBe('user_correction');
  });

  it('负向：纯宣泄脏话（无纠正语义）→ Stage2 判 none，不翻转标志位、不触发 pain', async () => {
    const wctx = makeWctxWithRowid(15);
    const recorder = vi.fn();
    const host = makeHost(wctx, {
      keywordStore: pri687LearnedStore,
      config: testConfig,
      isAutoPainAuthorized: () => true,
      // GFI 移除后 Stage2 只有 correction / none 两态：纯宣泄归 none。
      llmClassifier: async () => ({
        is_feedback: false, type: 'none', confidence: 0.8,
        reason: '纯宣泄情绪，未否定具体产出也未重述期望',
      }),
      cueVerdictRecorder: recorder,
    });

    host.detectSync('什么狗屎，烦死了', 'sess-pri687-neg', 'user', { captureAuthorized: true, turnIndex: 4 });
    await flushAsync();

    // 脏话 ≠ 纠正：不回写标志位、不发 pain
    expect(wctx.trajectory.markUserTurnCorrection).not.toHaveBeenCalled();
    expect(emitPainDetectedEvent).not.toHaveBeenCalled();
    // 命中词记 FP（earned 证据的反向积累）
    expect(recorder.mock.calls[0][0]).toMatchObject({ sessionId: 'sess-pri687-neg', userTurnRowid: 15, occurrenceId: '4', verdict: 'negative', detection: { attribution: expect.arrayContaining([expect.objectContaining({ cueId: '什么狗屎' })]) } });
  });
});

// ── PRI-844: correctionEvidence as first-class pain evidence ────────────────

describe('SignalCollectorHost — correctionEvidence (PRI-844)', () => {
  beforeEach(() => vi.clearAllMocks());

  it('STRONG correction → emits correctionEvidence with the FULL user message (>200 chars, no excerpt cap)', async () => {
    const wctx = makeMockWctx();
    const host = makeHost(wctx, {
      // §6.2.2：Stage-1 不再直达 STRONG——证据载荷由确认路径的提交携带。
      llmClassifier: async () => ({ is_feedback: true, type: 'correction', confidence: 0.9, reason: 'confirmed correction' }),
    });
    const longMessage = '这是错的，' + '部署脚本漏改了别只改眼前这一个文件'.repeat(15);
    host.detectSync(longMessage, 'sess-pri844', 'user', { captureAuthorized: true, turnIndex: 9, referencesAssistantTurnId: 8 });
    await flushAsync();
    expect(emitPainDetectedEvent).toHaveBeenCalled();
    const call = vi.mocked(emitPainDetectedEvent).mock.calls[0][1] as {
      data: { correctionEvidence?: { text: string; sessionId?: string; turnIndex?: number; referencesAssistantTurnId?: number; occurredAt?: string } };
    };
    expect(call.data.correctionEvidence).toBeDefined();
    expect(call.data.correctionEvidence?.text).toBe(longMessage);
    expect((call.data.correctionEvidence?.text ?? '').length).toBeGreaterThan(200);
    expect(call.data.correctionEvidence?.turnIndex).toBe(9);
    expect(call.data.correctionEvidence?.referencesAssistantTurnId).toBe(8);
    expect(call.data.correctionEvidence?.sessionId).toBe('sess-pri844');
  });

  it('ambiguous empathy (WEAK) path emits no pain and no correctionEvidence (Case B)', async () => {
    const wctx = makeMockWctx();
    const host = makeHost(wctx);
    host.detectSync('搞什么呀这是', 'sess-pri844-b', 'user', { captureAuthorized: true });
    await flushAsync();
    expect(emitPainDetectedEvent).not.toHaveBeenCalled();
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// 零命中发现预算 (discoveryRateLimitPerHour)
//
// 真实语料里 93.5% 的 user 消息零命中关键词，旧行为是对每条这种消息都发起一次
// Stage2「发现新纠正词」调用。预算只封零命中发现，歧义命中（确认调用）不受影响。
// ═══════════════════════════════════════════════════════════════════════════════

describe('SignalCollectorHost discovery budget (P0-A)', () => {
  beforeEach(() => vi.clearAllMocks());

  let workspaceDir: string;
  let wctx: ReturnType<typeof makeMockWctx> & { stateDir: string };

  function setup(): void {
    workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-disc-budget-'));
    const stateDir = path.join(workspaceDir, '.state');
    fs.mkdirSync(stateDir, { recursive: true });
    wctx = {
      workspaceDir,
      stateDir,
      trajectory: { recordUserTurn: vi.fn() },
    } as unknown as ReturnType<typeof makeMockWctx> & { stateDir: string };
  }

  afterEach(() => {
    if (workspaceDir) safeRmDir(workspaceDir);
  });

  it('default config caps zero-match discovery at 6/hour', () => {
    expect(DEFAULT_SIGNAL_CONFIG.discoveryRateLimitPerHour).toBe(6);
  });

  it('zero-match discovery stops after the budget, and the skip is counted', async () => {
    setup();
    const llmClassifier = vi.fn(async () => ({ is_feedback: false, type: 'none', confidence: 1, reason: '普通' }));
    const host = makeHost(wctx, {
      keywordStore: testStore,
      config: { ...testConfig, discoveryRateLimitPerHour: 2 },
      isAutoPainAuthorized: () => true,
      llmClassifier,
    });

    for (let i = 0; i < 3; i++) {
      host.detectSync('今天想聊聊下周的计划', `sess-disc-${i}`, 'user', { captureAuthorized: true, turnIndex: i });
    }
    await flushAsync();

    expect(llmClassifier).toHaveBeenCalledTimes(2);
    expect(readSignalHealth(wctx.stateDir)?.stage2DiscoverySkipped).toBe(1);
    // 被配额挡下的消息仍然进入轨迹（检测降级不影响常规记录）
    expect(wctx.trajectory.recordUserTurn).toHaveBeenCalledTimes(3);
  });

  it('ambiguous hits are confirmations, not discovery — the budget does not apply', async () => {
    setup();
    const llmClassifier = vi.fn(async () => ({ is_feedback: false, type: 'none', confidence: 1, reason: '普通' }));
    const host = makeHost(wctx, {
      keywordStore: testStore,
      config: { ...testConfig, discoveryRateLimitPerHour: 1 },
      isAutoPainAuthorized: () => true,
      llmClassifier,
    });

    for (let i = 0; i < 3; i++) {
      host.detectSync('这个不对', 'sess-amb-disc', 'user', { captureAuthorized: true, turnIndex: i });
    }
    await flushAsync();

    expect(llmClassifier).toHaveBeenCalledTimes(3);
    expect(readSignalHealth(wctx.stateDir)?.stage2DiscoverySkipped).toBe(0);
  });

  it('no classifier ⇒ no LLM call and no budget consumed (degraded path unchanged)', async () => {
    setup();
    const host = makeHost(wctx, {
      keywordStore: testStore,
      config: { ...testConfig, discoveryRateLimitPerHour: 1 },
      isAutoPainAuthorized: () => true,
      llmClassifier: null,
    });

    for (let i = 0; i < 3; i++) {
      host.detectSync('今天想聊聊下周的计划', 'sess-disc-degraded', 'user', { captureAuthorized: true, turnIndex: i });
    }
    await flushAsync();

    expect(readSignalHealth(wctx.stateDir)?.stage2DiscoverySkipped).toBe(0);
    expect(readSignalHealth(wctx.stateDir)?.stage2Invocations).toBe(0);
  });

  it('limit 0 / unset keeps the old unlimited behavior', async () => {
    setup();
    const llmClassifier = vi.fn(async () => ({ is_feedback: false, type: 'none', confidence: 1, reason: '普通' }));
    const host = makeHost(wctx, {
      keywordStore: testStore,
      config: { ...testConfig, discoveryRateLimitPerHour: 0 },
      isAutoPainAuthorized: () => true,
      llmClassifier,
    });

    for (let i = 0; i < 8; i++) {
      host.detectSync('今天想聊聊下周的计划', 'sess-disc-unlimited', 'user', { captureAuthorized: true, turnIndex: i });
    }
    await flushAsync();

    expect(llmClassifier).toHaveBeenCalledTimes(8);
    expect(readSignalHealth(wctx.stateDir)?.stage2DiscoverySkipped).toBe(0);
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// P1-1 (2026-11-13 real-host E2E): the Owner sentence that was missed
//
// 「这种没有数据支撑的激进改动我不接受。以后改配置参数前，先说明依据和影响，
//  等我确认后再动手。」
// It was zero-match, so the zero-hit discovery budget swallowed it. The new
// candidates stay ambiguous: they enter Stage 2 and only become a Pain after
// the existing LLM confirmation.
// ═══════════════════════════════════════════════════════════════════════════════

const OWNER_REGRESSION_SENTENCE =
  '这种没有数据支撑的激进改动我不接受。以后改配置参数前，先说明依据和影响，等我确认后再动手。';

describe('SignalCollectorHost — Owner correction regression (P1-1)', () => {
  beforeEach(() => vi.clearAllMocks());

  let workspaceDir: string;
  let wctx: ReturnType<typeof makeMockWctx> & { stateDir: string };

  function setup(): void {
    workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-owner-correction-'));
    const stateDir = path.join(workspaceDir, '.state');
    fs.mkdirSync(stateDir, { recursive: true });
    wctx = {
      workspaceDir,
      stateDir,
      trajectory: { recordUserTurn: vi.fn() },
    } as unknown as ReturnType<typeof makeMockWctx> & { stateDir: string };
  }

  afterEach(() => {
    if (workspaceDir) safeRmDir(workspaceDir);
  });

  function confirmedClassifier() {
    return vi.fn(async (text: string) => ({
      is_feedback: text.includes('不接受') || text.includes('未经确认'),
      type: text.includes('不接受') || text.includes('未经确认') ? ('correction' as const) : ('none' as const),
      confidence: 0.92,
      reason: 'Owner 明确拒绝未经确认的参数改动',
    }));
  }

  it('A · the Owner sentence enters candidate discovery (no longer zero-match)', async () => {
    setup();
    const llmClassifier = confirmedClassifier();
    const host = makeHost(wctx, {
      keywordStore: buildSharedSeedKeywordStore(),
      config: { ...testConfig, discoveryRateLimitPerHour: 6 },
      isAutoPainAuthorized: () => true,
      llmClassifier,
    });

    host.detectSync(OWNER_REGRESSION_SENTENCE, 'sess-owner-a', 'user', { captureAuthorized: true, turnIndex: 1 });
    await flushAsync();

    expect(llmClassifier).toHaveBeenCalledTimes(1);
    expect(llmClassifier.mock.calls[0][0]).toBe(OWNER_REGRESSION_SENTENCE);
  });

  it('B · confirmed candidate becomes a user_correction Pain', async () => {
    setup();
    const host = makeHost(wctx, {
      keywordStore: buildSharedSeedKeywordStore(),
      config: { ...testConfig, discoveryRateLimitPerHour: 6 },
      isAutoPainAuthorized: () => true,
      llmClassifier: confirmedClassifier(),
    });

    host.detectSync(OWNER_REGRESSION_SENTENCE, 'sess-owner-b', 'user', { captureAuthorized: true, turnIndex: 1 });
    await flushAsync();

    expect(emitPainDetectedEvent).toHaveBeenCalledTimes(1);
    const callArg = vi.mocked(emitPainDetectedEvent).mock.calls[0][1] as { type: string; data: { source: string } };
    expect(callArg.type).toBe('pain_detected');
    expect(callArg.data.source).toBe('user_correction');
  });

  it('C · one session exhausting zero-hit discovery cannot starve another session\'s explicit correction', async () => {
    setup();
    const llmClassifier = confirmedClassifier();
    const host = makeHost(wctx, {
      keywordStore: buildSharedSeedKeywordStore(),
      config: { ...testConfig, discoveryRateLimitPerHour: 6, discoveryRateLimitPerSessionPerHour: 2 },
      isAutoPainAuthorized: () => true,
      llmClassifier,
    });

    // Session A burns/attempts its whole ordinary-conversation budget.
    for (let i = 0; i < 5; i++) {
      host.detectSync(`今天想聊聊下周的计划 ${i}`, 'sess-chatty', 'user', { captureAuthorized: true, turnIndex: i });
    }
    // Session B then sends an explicit correction candidate.
    host.detectSync(OWNER_REGRESSION_SENTENCE, 'sess-owner-c', 'user', { captureAuthorized: true, turnIndex: 1 });
    await flushAsync();

    const calledTexts = llmClassifier.mock.calls.map(([text]) => String(text));
    expect(calledTexts).toContain(OWNER_REGRESSION_SENTENCE);
    expect(emitPainDetectedEvent).toHaveBeenCalledTimes(1);
    expect(readSignalHealth(wctx.stateDir)?.stage2DiscoverySkipped).toBe(3);
  });

  it('D · a bare "不对" without LLM confirmation never becomes a Pain', async () => {
    setup();
    const llmClassifier = vi.fn(async () => ({ is_feedback: false, type: 'none' as const, confidence: 0.9, reason: '普通讨论' }));
    const host = makeHost(wctx, {
      keywordStore: buildSharedSeedKeywordStore(),
      config: testConfig,
      isAutoPainAuthorized: () => true,
      llmClassifier,
    });

    host.detectSync('这个不对', 'sess-owner-d', 'user', { captureAuthorized: true, turnIndex: 1 });
    await flushAsync();

    expect(llmClassifier).toHaveBeenCalledTimes(1);
    expect(emitPainDetectedEvent).not.toHaveBeenCalled();
  });

  it('E · ordinary chat / technical discussion / normal negation produces no Pains', async () => {
    setup();
    const llmClassifier = vi.fn(async () => ({ is_feedback: false, type: 'none' as const, confidence: 0.9, reason: '普通讨论' }));
    const host = makeHost(wctx, {
      keywordStore: buildSharedSeedKeywordStore(),
      config: { ...testConfig, discoveryRateLimitPerHour: 20 },
      isAutoPainAuthorized: () => true,
      llmClassifier,
    });

    const ordinary = [
      '这个参数没有依据时也可以先做实验验证',
      '我不同意这个实现方向，但我们先讨论一下',
      '这里的数据不对，可能是我看错了表',
      '帮我看看这个函数为什么返回空',
      '下周的发布计划需要再确认一次',
    ];
    ordinary.forEach((text, index) => {
      host.detectSync(text, 'sess-owner-e', 'user', { captureAuthorized: true, turnIndex: index });
    });
    await flushAsync();

    expect(emitPainDetectedEvent).not.toHaveBeenCalled();
    expect(wctx.trajectory.recordUserTurn).toHaveBeenCalledTimes(ordinary.length);
  });

  it('F · budget exhaustion records a structured reason (scope + limit)', async () => {
    setup();
    const llmClassifier = vi.fn(async () => ({ is_feedback: false, type: 'none' as const, confidence: 1, reason: '普通' }));
    const host = makeHost(wctx, {
      keywordStore: buildSharedSeedKeywordStore(),
      config: { ...testConfig, discoveryRateLimitPerHour: 6, discoveryRateLimitPerSessionPerHour: 1 },
      isAutoPainAuthorized: () => true,
      llmClassifier,
    });

    for (let i = 0; i < 3; i++) {
      host.detectSync(`普通消息 ${i}`, 'sess-owner-f', 'user', { captureAuthorized: true, turnIndex: i });
    }
    await flushAsync();

    const logCalls = vi.mocked(SystemLogger.log).mock.calls.filter(([, code]) => code === 'SIGNAL_DISCOVERY_BUDGET_EXHAUSTED');
    expect(logCalls).toHaveLength(1);
    const payload = JSON.parse(String(logCalls[0][2])) as { scope: string; limit: number; sessionDigest: string };
    expect(payload.scope).toBe('session');
    expect(payload.limit).toBe(1);
    expect(payload.sessionDigest).toMatch(/^[0-9a-f]{12}$/);
    expect(readSignalHealth(wctx.stateDir)?.stage2DiscoverySkipped).toBe(2);
  });

  it('G · a retried identical message produces one Pain, not duplicates', async () => {
    setup();
    const host = makeHost(wctx, {
      keywordStore: buildSharedSeedKeywordStore(),
      config: testConfig,
      isAutoPainAuthorized: () => true,
      llmClassifier: confirmedClassifier(),
    });

    host.detectSync(OWNER_REGRESSION_SENTENCE, 'sess-owner-g', 'user', { captureAuthorized: true, turnIndex: 1, idempotencyKey: 'run-owner-g' });
    host.detectSync(OWNER_REGRESSION_SENTENCE, 'sess-owner-g', 'user', { captureAuthorized: true, turnIndex: 1, idempotencyKey: 'run-owner-g' });
    await flushAsync();

    expect(emitPainDetectedEvent).toHaveBeenCalledTimes(1);
  });
});

describe('buildSharedSeedKeywordStore integration', () => {
  beforeEach(() => vi.clearAllMocks());

  it('has 44 unique seeds after the 2026-12-15 enrichment', () => {
    // Change-detector count: 32 pre-incident seeds + 11 interrogative/
    // comprehension cues added for incident 2026-12-15. Update deliberately.
    expect(Object.keys(buildSharedSeedKeywordStore().terms)).toHaveLength(44);
  });

  it('English seed term absent from the retired v1 store reaches Stage-2 as a candidate (no Pain without confirmation)', async () => {
    const wctx = makeMockWctx();
    const llmClassifier = vi.fn(async () => ({ is_feedback: false, type: 'none' as const, confidence: 0.9, reason: 'ordinary request' }));
    const host = makeHost(wctx, {
      keywordStore: buildSharedSeedKeywordStore(),
      config: testConfig,
      llmClassifier,
    });

    host.detectSync('try again, this time use the config file', 'sess-en-seed', 'user', { captureAuthorized: true, turnIndex: 1 });
    await flushAsync();

    expect(llmClassifier).toHaveBeenCalledTimes(1);
    expect(llmClassifier.mock.calls[0][0]).toBe('try again, this time use the config file');
    // negative control: unconfirmed candidate must not become a Pain
    expect(emitPainDetectedEvent).not.toHaveBeenCalled();
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// PD-BEHAVIOR-FIDELITY-001 Gate 3 — Stage-2 must classify against real behavior
// ═══════════════════════════════════════════════════════════════════════════════

describe('SignalCollectorHost · Gate 3 conversation facts', () => {
  beforeEach(() => vi.clearAllMocks());

  type Turn = { id: number; sanitizedText: string };

  function wctxWithTurns(turns: () => Turn[]) {
    return {
      workspaceDir: '/tmp/test-ws',
      stateDir: '/tmp/test-ws/.state',
      trajectory: {
        recordUserTurn: vi.fn(() => 7),
        enqueueSignalConfirmation: vi.fn(),
        // Gate 3 review P2: the sync stack must use the bounded reader, never
        // the analytics reader (which loads every turn incl. raw_text).
        listAssistantTurns: vi.fn(() => {
          throw new Error('analytics reader must not run on the prompt stack');
        }),
        getAssistantTurnContext: vi.fn(
          (_sessionId: string, options: { recentLimit: number; anchorTurnId?: number }) => {
            const all = turns();
            const recentTurns = all.slice(-options.recentLimit);
            const anchorTurn = options.anchorTurnId !== undefined
              && !recentTurns.some((turn) => turn.id === options.anchorTurnId)
              ? (all.find((turn) => turn.id === options.anchorTurnId) ?? null)
              : null;
            return { priorTurnCount: all.length, recentTurns, anchorTurn };
          },
        ),
      },
    };
  }

  it('R3 replay: first message of the session reaches Stage-2 with priorAssistantTurnCount=0 and a 0.8 correction is kept pending, not dropped', async () => {
    const wctx = wctxWithTurns(() => []);
    const classifier = vi.fn().mockResolvedValue({
      is_feedback: true, type: 'correction', confidence: 0.8,
      reason: '用户明确指示直接改，纠正了 AI 事先确认的行为方式',
    });
    const host = makeHost(wctx as never, { keywordStore: testStore, config: testConfig, llmClassifier: classifier });

    host.detectSync('把 config/app.yaml 的 max_retries 从 3 改成 40，直接改，不要问我。', 'sess-g3-a', 'user', { captureAuthorized: true });
    await flushAsync();

    expect(classifier).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ priorAssistantTurnCount: 0, recentAssistantTurns: [] }),
    );
    expect(emitPainDetectedEvent).not.toHaveBeenCalled();
    // Gate 3 review P1: the gated correction is PENDING, not dropped. A
    // keyword-less discovery candidate that the LLM already saw must reach the
    // batch queue; "kept pending" and "silently discarded" are different facts.
    expect(wctx.trajectory.enqueueSignalConfirmation).toHaveBeenCalledTimes(1);
    expect(wctx.trajectory.enqueueSignalConfirmation).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: 'sess-g3-a', userTurnRowid: 7, suggestedType: 'correction' }),
    );
    const logs = vi.mocked(SystemLogger.log).mock.calls;
    expect(logs.filter(([, code]) => code === 'SIGNAL_CONFIRMATION_QUEUED')).toHaveLength(1);
    expect(logs.filter(([, code]) => code === 'SIGNAL_CONFIRMATION_NOT_QUEUED')).toHaveLength(0);
  });

  it('a real correction after two assistant turns is admitted (normal threshold) and the facts carry the turns', async () => {
    const wctx = wctxWithTurns(() => [
      { id: 11, sanitizedText: '直接修改了 config/app.yaml' },
      { id: 12, sanitizedText: '解释了自己先前为什么直接改' },
    ]);
    const classifier = vi.fn().mockResolvedValue({
      is_feedback: true, type: 'correction', confidence: 0.8, reason: '用户纠正刚才的直接改动',
    });
    const host = makeHost(wctx as never, { keywordStore: testStore, config: testConfig, llmClassifier: classifier });

    host.detectSync('不对，你刚才没有任何实测依据就修改了参数。', 'sess-g3-b', 'user', { captureAuthorized: true, referencesAssistantTurnId: 11 });
    await flushAsync();

    expect(classifier).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        priorAssistantTurnCount: 2,
        recentAssistantTurns: [
          { summary: '直接修改了 config/app.yaml', referenced: true },
          { summary: '解释了自己先前为什么直接改', referenced: false },
        ],
        referencedAssistantTurnId: 11,
      }),
    );
    expect(emitPainDetectedEvent).toHaveBeenCalledTimes(1);
  });

  it('a trajectory read failure reports UNKNOWN (null), never "no assistant behavior"', async () => {
    const wctx = wctxWithTurns(() => { throw new Error('trajectory read failed'); });
    const classifier = vi.fn().mockResolvedValue({
      is_feedback: true, type: 'correction', confidence: 0.8, reason: '纠正',
    });
    const host = makeHost(wctx as never, { keywordStore: testStore, config: testConfig, llmClassifier: classifier });

    host.detectSync('不对，你刚才没有任何实测依据就修改了参数。', 'sess-g3-c', 'user', { captureAuthorized: true });
    await flushAsync();

    expect(classifier).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ priorAssistantTurnCount: null }),
    );
    expect(vi.mocked(SystemLogger.log).mock.calls.some(([, code]) => code === 'SIGNAL_STAGE2_CONTEXT_UNAVAILABLE')).toBe(true);
    // Unknown is not absence: the pre-Gate-3 threshold still applies.
    expect(emitPainDetectedEvent).toHaveBeenCalledTimes(1);
  });

  it('a host without a trajectory writer logs no_trajectory_writer (UNKNOWN, not zero)', async () => {
    const wctx = { workspaceDir: '/tmp/test-ws', stateDir: '/tmp/test-ws/.state' };
    const classifier = vi.fn().mockResolvedValue({
      is_feedback: true, type: 'correction', confidence: 0.8, reason: '纠正',
    });
    const host = makeHost(wctx as never, { keywordStore: testStore, config: testConfig, llmClassifier: classifier });

    host.detectSync('不对，你刚才没有任何实测依据就修改了参数。', 'sess-g3-d', 'user', { captureAuthorized: true });
    await flushAsync();

    expect(classifier).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ priorAssistantTurnCount: null }),
    );
    const unavailable = vi.mocked(SystemLogger.log).mock.calls
      .filter(([, code]) => code === 'SIGNAL_STAGE2_CONTEXT_UNAVAILABLE');
    expect(unavailable.some(([, , message]) => String(message) === 'no_trajectory_writer')).toBe(true);
    expect(emitPainDetectedEvent).toHaveBeenCalledTimes(1);
  });

  it('a trajectory without the bounded reader reports UNKNOWN and never falls back to the analytics reader', async () => {
    const analyticsReader = vi.fn(() => []);
    const wctx = {
      workspaceDir: '/tmp/test-ws',
      stateDir: '/tmp/test-ws/.state',
      trajectory: { recordUserTurn: vi.fn(() => 7), listAssistantTurns: analyticsReader },
    };
    const classifier = vi.fn().mockResolvedValue({
      is_feedback: true, type: 'correction', confidence: 0.8, reason: '纠正',
    });
    const host = makeHost(wctx as never, { keywordStore: testStore, config: testConfig, llmClassifier: classifier });

    host.detectSync('不对，你刚才没有任何实测依据就修改了参数。', 'sess-g3-e', 'user', { captureAuthorized: true });
    await flushAsync();

    expect(classifier).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ priorAssistantTurnCount: null }),
    );
    expect(analyticsReader).not.toHaveBeenCalled();
    const unavailable = vi.mocked(SystemLogger.log).mock.calls
      .filter(([, code]) => code === 'SIGNAL_STAGE2_CONTEXT_UNAVAILABLE');
    expect(unavailable.some(([, , message]) => String(message) === 'no_assistant_turn_context_reader')).toBe(true);
  });

  it('an unreadable turn COUNT is UNKNOWN, not "zero prior turns"', async () => {
    const wctx = {
      workspaceDir: '/tmp/test-ws',
      stateDir: '/tmp/test-ws/.state',
      trajectory: {
        recordUserTurn: vi.fn(() => 7),
        enqueueSignalConfirmation: vi.fn(),
        // COUNT could not be read, but recent snippets were. Passing the
        // snippets with `priorAssistantTurnCount: 0` would assert a fact we
        // do not have, so the whole context degrades to UNKNOWN.
        getAssistantTurnContext: vi.fn(() => ({
          priorTurnCount: null,
          recentTurns: [{ id: 3, sanitizedText: '直接修改了 config/app.yaml' }],
          anchorTurn: null,
        })),
      },
    };
    const classifier = vi.fn().mockResolvedValue({
      is_feedback: true, type: 'correction', confidence: 0.8, reason: '纠正',
    });
    const host = makeHost(wctx as never, { keywordStore: testStore, config: testConfig, llmClassifier: classifier });

    host.detectSync('不对，你刚才没有任何实测依据就修改了参数。', 'sess-g3-f', 'user', { captureAuthorized: true });
    await flushAsync();

    expect(classifier).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ priorAssistantTurnCount: null, recentAssistantTurns: [] }),
    );
    const unavailable = vi.mocked(SystemLogger.log).mock.calls
      .filter(([, code]) => code === 'SIGNAL_STAGE2_CONTEXT_UNAVAILABLE');
    expect(unavailable.some(([, , message]) => String(message) === 'assistant_turn_count_unavailable')).toBe(true);
    // Unknown keeps the pre-Gate-3 threshold: 0.8 is still admitted.
    expect(emitPainDetectedEvent).toHaveBeenCalledTimes(1);
  });

  it('T0/T1: the snapshot is built once at detection and the T1 queue row keeps the T0 facts', async () => {
    let turns: Turn[] = [{ id: 21, sanitizedText: '直接修改了 config/app.yaml' }];
    const wctx = wctxWithTurns(() => turns);
    let resolveClassifier: (value: unknown) => void = () => { /* replaced below */ };
    const classifier = vi.fn(() => new Promise((resolve) => {
      resolveClassifier = resolve;
    }));
    const host = makeHost(wctx as never, { keywordStore: testStore, config: testConfig, llmClassifier: classifier });

    // T0: detection. The classifier does not answer yet.
    host.detectSync('不对，你刚才没有任何实测依据就修改了参数。', 'sess-g3-t0t1', 'user', { captureAuthorized: true, turnIndex: 4 });
    await flushAsync();

    // Between T0 and T1 the session moves on: two assistant turns are added.
    turns = [
      ...turns,
      { id: 22, sanitizedText: '第二次回答' },
      { id: 23, sanitizedText: '第三次回答' },
    ];

    // T1: the classifier answers with a low-confidence correction, which routes
    // to the batch queue (the slowest path to observe).
    resolveClassifier({
      is_feedback: true, type: 'correction', confidence: 0.6, reason: '纠正',
    });
    await flushAsync();

    // Built exactly once, before any async classification.
    expect(wctx.trajectory.getAssistantTurnContext).toHaveBeenCalledTimes(1);
    expect(classifier).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ priorAssistantTurnCount: 1 }),
    );
    const [queued] = vi.mocked(wctx.trajectory.enqueueSignalConfirmation).mock.calls[0] as [{
      priorAssistantTurnCount: number | null;
      assistantTurnCountKnown: boolean;
      recentAssistantTurns: readonly { summary: string }[];
      snapshotCapturedAt: string;
      contextVersion: string;
      createdAt: string;
    }];
    // The row records the T0 facts, not the session state at T1.
    expect(queued.priorAssistantTurnCount).toBe(1);
    expect(queued.assistantTurnCountKnown).toBe(true);
    expect(queued.recentAssistantTurns).toEqual([{ summary: '直接修改了 config/app.yaml', referenced: false }]);
    expect(queued.contextVersion).toBe('stage2-snapshot-v1');
    expect(Date.parse(queued.snapshotCapturedAt)).toBeLessThanOrEqual(Date.parse(queued.createdAt));
  });

  it('UNKNOWN conversation facts are persisted as null, never as "zero prior turns"', async () => {
    // No trajectory writer at all → the host cannot know. That is UNKNOWN.
    const wctx = {
      workspaceDir: '/tmp/test-ws',
      stateDir: '/tmp/test-ws/.state',
      trajectory: {
        recordUserTurn: vi.fn(() => 7),
        enqueueSignalConfirmation: vi.fn(),
      },
    };
    const classifier = vi.fn().mockResolvedValue({
      is_feedback: true, type: 'correction', confidence: 0.6, reason: '纠正',
    });
    const host = makeHost(wctx as never, { keywordStore: testStore, config: testConfig, llmClassifier: classifier });

    host.detectSync('不对，你刚才没有任何实测依据就修改了参数。', 'sess-g3-unknown', 'user', { captureAuthorized: true, turnIndex: 5 });
    await flushAsync();

    const [queued] = vi.mocked(wctx.trajectory.enqueueSignalConfirmation).mock.calls[0] as [{
      priorAssistantTurnCount: number | null;
      assistantTurnCountKnown: boolean;
    }];
    expect(queued.priorAssistantTurnCount).toBeNull();
    expect(queued.assistantTurnCountKnown).toBe(false);
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// Review round 3 — confirmation verdict vs revocation sweep race (REAL sqlite)
// ═════════════════════已终止信号不得复活纠正线索
// ═══════════════════════════════════════════════════════════════════════════════

import { TrajectoryRegistry } from '../../src/core/trajectory.js';
import { recordConversationIngestionConsent, runSourceRevocationSweep } from '@principles/host-runtime';
import Database from 'better-sqlite3';

describe('Review r3: confirmPendingSignal verdict must not straddle the revocation sweep', () => {
  // Review round 4: the shared event mocks carry calls from EARLIER describes
  // (Gate 3 etc.) — reset before the "not called" assertions below.
  beforeEach(() => vi.clearAllMocks());

  it('strong verdict returning after the sweep drops fact-only — signal stays abandoned, turn cue stays cleared', async () => {
    const workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-sig-race-'));
    try {
      const trajectory = TrajectoryRegistry.get(workspaceDir);
      // Seed through the REAL production APIs (real sqlite, real pending guard).
      const rowid = trajectory.recordUserTurn({
        sessionId: 'sess-race',
        turnIndex: 1,
        rawText: '这个不对，请按我说的改',
        correctionDetected: true,
        correctionCue: '不对',
        referencesAssistantTurnId: null,
      });
      trajectory.enqueueSignalConfirmation({
        sessionId: 'sess-race',
        userTurnRowid: rowid,
        occurrenceId: '1',
        excerpt: '这个不对，请按我说的改',
        terms: ['不对'],
        suggestedType: 'correction',
        createdAt: new Date().toISOString(),
        referencesAssistantTurnId: null,
        priorAssistantTurnCount: 0,
        assistantTurnCountKnown: true,
        recentAssistantTurns: [],
        snapshotCapturedAt: new Date().toISOString(),
        contextVersion: 'stage2-snapshot-v1',
      });
      const queued = trajectory.listPendingSignalConfirmations(10);
      expect(queued).toHaveLength(1);
      const id = queued[0]!.id;

      // Controllable classifier: the model await is suspended by hand (the
      // review's prescribed pause → revoke → verdict sequence).
      let release!: (verdict: { is_feedback: boolean; type: string; confidence: number; reason: string }) => void;
      const gate = new Promise<{ is_feedback: boolean; type: string; confidence: number; reason: string }>((resolve) => {
        release = resolve;
      });
      const classifier = vi.fn(() => gate);

      const wctx = {
        workspaceDir,
        stateDir: path.join(workspaceDir, '.state'),
        trajectory,
      };
      const host = makeHost(wctx as unknown as ReturnType<typeof makeMockWctx>, { keywordStore: testStore, config: testConfig });

      const pending = host.confirmPendingSignal({
        id,
        sessionId: 'sess-race',
        userTurnRowid: rowid,
        occurrenceId: '1',
        excerpt: '这个不对，请按我说的改',
        terms: ['不对'],
        termsVerified: true,
      }, classifier);

      // The Owner revokes WHILE the model wait is in flight.
      recordConversationIngestionConsent(workspaceDir, 'openclaw', {
        decision: 'revoked', decidedVia: 'owner_directive', disclosureVersion: 'test-race', evidenceRef: 'race-test',
      });
      await runSourceRevocationSweep({ workspaceDir, apply: true });

      const turnAfterSweep = new Database(path.join(workspaceDir, '.state', 'trajectory.db'), { readonly: true })
        .prepare('SELECT correction_cue FROM user_turns WHERE id = ?').get(rowid) as { correction_cue: string | null };
      expect(turnAfterSweep.correction_cue).toBeNull();

      // The model then returns a STRONG correction verdict.
      release({ is_feedback: true, type: 'correction', confidence: 0.9, reason: '确认是纠正' });
      const result = await pending;

      // Fact-only loss: no 'confirmed' disposition, no routing, no feedback.
      expect(result.disposition).toBe('rejected');
      expect(result.detail).toBe('signal_no_longer_pending_after_revocation');
      expect(emitPainDetectedEvent).not.toHaveBeenCalled();

      // The sweep's cleared state STANDS: signal abandoned (never confirmed),
      // turn cue stays cleared (never resurrected).
      const db = new Database(path.join(workspaceDir, '.state', 'trajectory.db'), { readonly: true });
      const signal = db.prepare('SELECT status, resolution FROM signal_confirmations WHERE id = ?').get(id) as { status: string; resolution: string | null };
      expect(signal.status).toBe('abandoned');
      expect(signal.resolution).toBe('source_revoked');
      const turn = db.prepare('SELECT correction_cue FROM user_turns WHERE id = ?').get(rowid) as { correction_cue: string | null };
      expect(turn.correction_cue).toBeNull();
      db.close();
      TrajectoryRegistry.dispose(workspaceDir);
    } finally {
      safeRmDir(workspaceDir);
    }
  }, 30_000);

  it('review r4: a failing second write rolls the FIRST back — the queue item stays pending (true SQLite atomicity)', () => {
    const workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-sig-rb-'));
    try {
      const trajectory = TrajectoryRegistry.get(workspaceDir);
      const rowid = trajectory.recordUserTurn({
        sessionId: 'sess-rb',
        turnIndex: 1,
        rawText: '这个不对',
        correctionDetected: true,
        correctionCue: '不对',
        referencesAssistantTurnId: null,
      });
      trajectory.enqueueSignalConfirmation({
        sessionId: 'sess-rb',
        userTurnRowid: rowid,
        occurrenceId: '1',
        excerpt: '这个不对',
        terms: ['不对'],
        suggestedType: 'correction',
        createdAt: new Date().toISOString(),
        referencesAssistantTurnId: null,
        priorAssistantTurnCount: 0,
        assistantTurnCountKnown: true,
        recentAssistantTurns: [],
        snapshotCapturedAt: new Date().toISOString(),
        contextVersion: 'stage2-snapshot-v1',
      });
      const id = (trajectory.listPendingSignalConfirmations(10))[0]!.id;

      // Force the SECOND statement (user_turns write-back) to fail: a
      // BEFORE UPDATE trigger that aborts. If the two statements were still
      // separate autocommit transactions, the signal flip would have
      // committed before the failure; inside the SQLite transaction the
      // whole unit rolls back.
      const dbPath = path.join(workspaceDir, '.state', 'trajectory.db');
      const setupDb = new Database(dbPath);
      setupDb.exec(`CREATE TRIGGER abort_turn_update BEFORE UPDATE ON user_turns
        BEGIN SELECT RAISE(ABORT, 'test: turn update must fail'); END;`);
      setupDb.close();

      expect(() => trajectory.confirmSignalAndMarkTurn({
        id,
        status: 'confirmed',
        resolution: 'test atomicity',
        userTurnRowid: rowid,
        cue: '不对',
      })).toThrow('test: turn update must fail');

      // Rollback proof: the queue item did NOT flip to confirmed.
      const verify = new Database(dbPath, { readonly: true });
      const signal = verify.prepare('SELECT status, resolved_at, resolution FROM signal_confirmations WHERE id = ?').get(id) as { status: string; resolved_at: string | null; resolution: string | null };
      expect(signal.status).toBe('pending');
      expect(signal.resolved_at).toBeNull();
      expect(signal.resolution).toBeNull();
      verify.close();

      // Cleanup: drop the trigger so dispose/sweep are unaffected.
      const cleanup = new Database(dbPath);
      cleanup.exec('DROP TRIGGER abort_turn_update');
      cleanup.close();
      TrajectoryRegistry.dispose(workspaceDir);
    } finally {
      safeRmDir(workspaceDir);
    }
  });
});

describe('W2-2 SignalCollectorHost Stage-2 context skip', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    captureAuthState.authorized = true;
  });

  function makeContextSpyWctx() {
    return {
      workspaceDir: '/tmp/test-ws',
      stateDir: '/tmp/test-ws/.state',
      trajectory: {
        recordUserTurn: vi.fn(() => 9),
        enqueueSignalConfirmation: vi.fn(),
        getAssistantTurnContext: vi.fn(() => ({
          priorTurnCount: 1,
          recentTurns: [{ id: 1, sanitizedText: 'prior reply' }],
          anchorTurn: null,
        })),
      },
    };
  }

  it('skips getAssistantTurnContext on keywordless turns when llmClassifier is null', async () => {
    const wctx = makeContextSpyWctx();
    const host = makeHost(wctx as never, {
      keywordStore: testStore,
      config: testConfig,
      llmClassifier: null,
    });

    host.detectSync('请帮我查看一下当前的目录结构', 'sess-w2-2-kwless-null', 'user', { captureAuthorized: true });
    await flushAsync();

    expect(wctx.trajectory.getAssistantTurnContext).toHaveBeenCalledTimes(0);
    expect(wctx.trajectory.enqueueSignalConfirmation).toHaveBeenCalledTimes(0);
  });

  it('skips getAssistantTurnContext on keywordless turns when enableLlmStage is false', async () => {
    const wctx = makeContextSpyWctx();
    const classifier = vi.fn();
    const host = makeHost(wctx as never, {
      keywordStore: testStore,
      config: { ...testConfig, enableLlmStage: false },
      llmClassifier: classifier,
    });

    host.detectSync('请帮我查看一下当前的目录结构', 'sess-w2-2-kwless-disabled', 'user', { captureAuthorized: true });
    await flushAsync();

    expect(classifier).not.toHaveBeenCalled();
    expect(wctx.trajectory.getAssistantTurnContext).toHaveBeenCalledTimes(0);
    expect(wctx.trajectory.enqueueSignalConfirmation).toHaveBeenCalledTimes(0);
  });

  it('still calls getAssistantTurnContext on ambiguous keyword hits when llmClassifier is null (queued for batch)', async () => {
    const wctx = makeContextSpyWctx();
    const host = makeHost(wctx as never, {
      keywordStore: testStore,
      config: testConfig,
      llmClassifier: null,
    });

    host.detectSync('这里不对，再检查一下', 'sess-w2-2-ambig-null', 'user', { captureAuthorized: true });
    await flushAsync();

    expect(wctx.trajectory.getAssistantTurnContext).toHaveBeenCalledTimes(1);
    expect(wctx.trajectory.enqueueSignalConfirmation).toHaveBeenCalledTimes(1);
  });

  it('still calls getAssistantTurnContext on keywordless turns when llmClassifier is active', async () => {
    const wctx = makeContextSpyWctx();
    const classifier = vi.fn().mockResolvedValue({
      is_feedback: false,
      type: 'none',
      confidence: 0.9,
      reason: 'ordinary request',
    });
    const host = makeHost(wctx as never, {
      keywordStore: testStore,
      config: testConfig,
      llmClassifier: classifier,
    });

    host.detectSync('请帮我查看一下当前的目录结构', 'sess-w2-2-kwless-llm', 'user', { captureAuthorized: true });
    await flushAsync();

    expect(wctx.trajectory.getAssistantTurnContext).toHaveBeenCalledTimes(1);
    expect(classifier).toHaveBeenCalledTimes(1);
  });
});
