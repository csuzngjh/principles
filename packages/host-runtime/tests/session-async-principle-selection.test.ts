import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { createSqliteSessionSelectionCacheStore, resolveSessionSelectionCacheDbPath } from '../src/session-selection-cache-store.js';
import {
  type ActivatedPrinciple,
} from '@principles/core/runtime';
import {
  ADAPTIVE_DECISION_INSUFFICIENT_QUESTION,
  candidateQuestionId,
} from '../src/adaptive-decision-protocol.js';
import {
  SESSION_SELECTION_DEFAULTS,
  SessionPrincipleSelectionCoordinator,
  computePrincipleCorpusFingerprint,
  scoreCandidatesInBatches,
  shouldRefreshSessionSelection,
  type SessionSelectionCacheEntry,
  type SessionSelectionDiagnostic,
} from '../src/session-async-principle-selection.js';
import type { AdaptiveSelectionModel } from '../src/adaptive-selection.js';

const TEST_API_KEY_ENV = 'PD_TEST_PHASE2_DECISIONS_KEY';
const TEST_MODEL: AdaptiveSelectionModel = {
  endpoint: 'https://openrouter.ai/api/alpha/decisions',
  model: 'respan/span-02',
  apiKeyEnv: TEST_API_KEY_ENV,
  provider: 'Respan',
};

function makePrinciples(count: number): ActivatedPrinciple[] {
  return Array.from({ length: count }, (_, i) => ({
    principleId: `p-${i + 1}`,
    identityKind: 'ledger_uuid',
    text: `Principle #${i + 1}: follow engineering rule ${i + 1}.`,
    title: `Rule ${i + 1}`,
    applicability: [`Scenario ${i + 1}`],
    artifactId: `art-${i + 1}`,
    activationId: `act-${i + 1}`,
    artifactContentSha256: `sha-${i + 1}`,
    authority: 'owner',
  }));
}

function makeMockDecisionsFetch(
  scoreFn: (candidateText: string, batchIndex: number) => number,
  options?: {
    insufficientOnBatch?: number;
    httpErrorOnBatch?: number;
  },
): { fetchImpl: typeof fetch; calls: { state: unknown; questions: Record<string, unknown> }[] } {
  const calls: { state: unknown; questions: Record<string, unknown> }[] = [];
  let callIndex = 0;

  const fetchImpl: typeof fetch = vi.fn(async (_url, init) => {
    const idx = callIndex;
    callIndex += 1;
    const body = JSON.parse(String(init?.body ?? '{}')) as {
      model: string;
      state: string;
      questions: Record<string, unknown>;
    };
    const parsedState = JSON.parse(body.state) as {
      candidates: { ref: string; text: string }[];
    };
    calls.push({ state: parsedState, questions: body.questions });

    if (options?.httpErrorOnBatch === idx) {
      return new Response('upstream error', { status: 500 });
    }

    const answers: Record<string, { type: 'noul'; noul: number }> = {
      [ADAPTIVE_DECISION_INSUFFICIENT_QUESTION]: {
        type: 'noul',
        noul: options?.insufficientOnBatch === idx ? 0.9 : 0.05,
      },
    };
    for (const c of parsedState.candidates) {
      answers[candidateQuestionId(c.ref)] = {
        type: 'noul',
        noul: scoreFn(c.text, idx),
      };
    }
    return new Response(
      JSON.stringify({
        model: TEST_MODEL.model,
        provider: TEST_MODEL.provider,
        answers,
        usage: { input_tokens: 500, output_tokens: 0 },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  });

  return { fetchImpl, calls };
}

beforeEach(() => {
  process.env[TEST_API_KEY_ENV] = 'test-key-value';
});

afterEach(() => {
  delete process.env[TEST_API_KEY_ENV];
});

describe('scoreCandidatesInBatches', () => {
  it('splits 26 candidates into 3 compliant Decisions batches, includes applicability metadata, and merges all scores', async () => {
    const principles = makePrinciples(26);
    const { fetchImpl, calls } = makeMockDecisionsFetch((text) =>
      text.includes('Scenario 25') ? 0.95 : 0.25,
    );

    const outcome = await scoreCandidatesInBatches({
      candidates: principles,
      currentInstruction: '帮我处理 Scenario 25 相关的数据库迁移脚本',
      model: TEST_MODEL,
      fetchImpl,
      maxConcurrency: 2,
    });

    expect(outcome.status).toBe('ok');
    expect(outcome.batchesTotal).toBe(3);
    expect(outcome.batchesSucceeded).toBe(3);
    expect(outcome.batchesFailed).toBe(0);
    expect(calls).toHaveLength(3);
    expect(outcome.scores.size).toBe(26);
    expect(outcome.scores.get('act-25')).toBe(0.95);
    expect(outcome.scores.get('act-1')).toBe(0.25);
    // Verify Phase 1 applicability metadata traveled inside candidate text.
    const firstBatchState = calls[0]?.state as { candidates: { text: string }[] };
    expect(firstBatchState.candidates[0]?.text).toContain('[适用场景: Scenario 1]');
  });

  it('isolates partial batch HTTP failure and reports status=partial rather than ok (EP-03 / rc-9)', async () => {
    const principles = makePrinciples(26);
    const { fetchImpl } = makeMockDecisionsFetch(() => 0.8, { httpErrorOnBatch: 1 });

    const outcome = await scoreCandidatesInBatches({
      candidates: principles,
      currentInstruction: '重构支付模块的并发队列',
      model: TEST_MODEL,
      fetchImpl,
      maxConcurrency: 1,
    });

    expect(outcome.status).toBe('partial');
    expect(outcome.batchesTotal).toBe(3);
    expect(outcome.batchesSucceeded).toBe(2);
    expect(outcome.batchesFailed).toBe(1);
    expect(outcome.failureCodes).toContain('TRANSPORT_HTTP_ERROR');
    // Batch 0 (12) + Batch 2 (2) = 14 scored; Batch 1 (12) failed and omitted.
    expect(outcome.scores.size).toBe(14);
  });

  it('returns insufficient_context when all batches flag insufficient context', async () => {
    const principles = makePrinciples(5);
    const { fetchImpl } = makeMockDecisionsFetch(() => 0.9, { insufficientOnBatch: 0 });

    const outcome = await scoreCandidatesInBatches({
      candidates: principles,
      currentInstruction: '处理一下那个东西',
      model: TEST_MODEL,
      fetchImpl,
    });

    expect(outcome.status).toBe('insufficient_context');
    expect(outcome.scores.size).toBe(0);
  });
});

describe('SessionPrincipleSelectionCoordinator lifecycle', () => {
  it('serves cold-start via fallback, caches background Decisions scores, keeps cache on short continuations, refreshes on topic shift, and invalidates on corpus drift', async () => {
    let clock = 1_700_000_000_000;
    const diagnostics: SessionSelectionDiagnostic[] = [];
    const coordinator = new SessionPrincipleSelectionCoordinator({
      now: () => clock,
      maxSessions: 2,
      onDiagnostic: (d) => diagnostics.push(d),
    });

    const principles = makePrinciples(6);
    const fingerprint = computePrincipleCorpusFingerprint(principles);
    const { fetchImpl, calls } = makeMockDecisionsFetch((text) =>
      text.includes('Principle #5') ? 0.94 : 0.12,
    );

    // Turn 1: cold start — 0ms sync lookup misses, falls back cleanly, schedules background wave.
    const lookup1 = coordinator.getCachedScoresForTurn({
      workspaceDir: '/ws',
      sessionId: 'sess-1',
      corpusFingerprint: fingerprint,
    });
    expect(lookup1).toEqual({ hit: false, reason: 'cold_start' });

    // Selector wiring (tier ordering, threshold filtering) is asserted in the
    // phase-3 production wiring tests: the selector's first production
    // consumer lives there, and the export-surface admission gate keeps the
    // core barrel export-free until then.

    const sched1 = coordinator.scheduleBackgroundRefresh({
      workspaceDir: '/ws',
      sessionId: 'sess-1',
      turnId: 'turn-1',
      currentInstruction: '帮我清理旧的部署目录并检查数据库迁移脚本',
      candidates: principles,
      model: TEST_MODEL,
      fetchImpl,
    });
    expect(sched1).toEqual({ scheduled: true, reason: 'cold_start' });

    // Concurrent duplicate refresh coalesces instead of spawning a second HTTP wave.
    const schedDup = coordinator.scheduleBackgroundRefresh({
      workspaceDir: '/ws',
      sessionId: 'sess-1',
      turnId: 'turn-1b',
      currentInstruction: '帮我清理旧的部署目录并检查数据库迁移脚本',
      candidates: principles,
      model: TEST_MODEL,
      fetchImpl,
    });
    expect(schedDup).toEqual({ scheduled: false, reason: 'inflight_coalesced' });

    await coordinator.flush('/ws', 'sess-1');
    expect(calls).toHaveLength(1);
    expect(diagnostics[0]?.outcomeStatus).toBe('ok');

    // Turn 2: short continuation ("继续") — does NOT re-query Decisions; uses cached scores.
    clock += 5_000;
    const sched2 = coordinator.scheduleBackgroundRefresh({
      workspaceDir: '/ws',
      sessionId: 'sess-1',
      turnId: 'turn-2',
      currentInstruction: '继续',
      candidates: principles,
      model: TEST_MODEL,
      fetchImpl,
    });
    expect(sched2).toEqual({ scheduled: false, reason: 'short_continuation' });

    const lookup2 = coordinator.getCachedScoresForTurn({
      workspaceDir: '/ws',
      sessionId: 'sess-1',
      corpusFingerprint: fingerprint,
    });
    expect(lookup2.hit).toBe(true);
    if (!lookup2.hit) return;

    // The refreshed cache carries task-relevant scores: the mock scores
    // Principle #5 high (0.94) and the rest low (0.12).
    expect(lookup2.scores.size).toBe(6);
    expect(lookup2.scores.get('act-5')).toBeGreaterThan(0.9);
    expect(lookup2.scores.get('act-1')).toBeLessThan(0.2);

    // Turn 3: clear topic shift — triggers a fresh background wave.
    clock += 5_000;
    const sched3 = coordinator.scheduleBackgroundRefresh({
      workspaceDir: '/ws',
      sessionId: 'sess-1',
      turnId: 'turn-3',
      currentInstruction: '现在帮我写一份给非技术高管的季度产品复盘汇报邮件',
      candidates: principles,
      model: TEST_MODEL,
      fetchImpl,
    });
    expect(sched3).toEqual({ scheduled: true, reason: 'topic_shift' });
    await coordinator.flush('/ws', 'sess-1');
    expect(calls).toHaveLength(2);

    // Corpus drift (principle revoked/edited) immediately invalidates cached scores.
    const revisedPrinciples = principles.slice(0, 5);
    const newFingerprint = computePrincipleCorpusFingerprint(revisedPrinciples);
    const lookupDrift = coordinator.getCachedScoresForTurn({
      workspaceDir: '/ws',
      sessionId: 'sess-1',
      corpusFingerprint: newFingerprint,
    });
    expect(lookupDrift).toEqual({ hit: false, reason: 'corpus_changed' });
  });

  it('evicts oldest session when maxSessions LRU bound is exceeded', async () => {
    const coordinator = new SessionPrincipleSelectionCoordinator({ maxSessions: 2 });
    const principles = makePrinciples(2);
    const fp = computePrincipleCorpusFingerprint(principles);
    const { fetchImpl } = makeMockDecisionsFetch(() => 0.85);

    for (const sid of ['s1', 's2', 's3']) {
      coordinator.scheduleBackgroundRefresh({
        workspaceDir: '/ws',
        sessionId: sid,
        turnId: 't1',
        currentInstruction: `Session ${sid} substantial task prompt for testing`,
        candidates: principles,
        model: TEST_MODEL,
        fetchImpl,
      });
      await coordinator.flush('/ws', sid);
    }

    expect(coordinator.getCachedScoresForTurn({ workspaceDir: '/ws', sessionId: 's1', corpusFingerprint: fp })).toEqual({
      hit: false,
      reason: 'cold_start',
    });
    expect(coordinator.getCachedScoresForTurn({ workspaceDir: '/ws', sessionId: 's2', corpusFingerprint: fp }).hit).toBe(true);
    expect(coordinator.getCachedScoresForTurn({ workspaceDir: '/ws', sessionId: 's3', corpusFingerprint: fp }).hit).toBe(true);
  });

  it('shouldRefreshSessionSelection handles empty prompts cleanly without triggering work', () => {
    expect(
      shouldRefreshSessionSelection({
        currentInstruction: '   ',
        corpusFingerprint: 'fp',
        nowMs: 1000,
      }),
    ).toEqual({ refresh: false, reason: 'empty_prompt' });
  });
});

// ── PR #3108 review fixes ────────────────────────────────────────────────────

type ScriptedAnswer = 'ok' | 'http_500' | 'insufficient';

/**
 * One Decisions POST per call index, so a test can fail a whole wave, fail it
 * forever, fail exactly one batch of exactly one wave, or answer "insufficient
 * context" for every candidate.
 */
function makeScriptedDecisionsFetch(
  script: (callIndex: number) => ScriptedAnswer | Promise<ScriptedAnswer>,
  score = 0.9,
): { fetchImpl: typeof fetch; calls: () => number } {
  let callCount = 0;
  const fetchImpl: typeof fetch = vi.fn(async (_url, init) => {
    const callIndex = callCount;
    callCount += 1;
    const answer = await script(callIndex);
    if (answer === 'http_500') {
      return new Response('upstream error', { status: 500 });
    }
    const request = JSON.parse(String(init?.body ?? '{}')) as { state: string };
    const parsedState = JSON.parse(request.state) as { candidates: { ref: string }[] };
    const answers: Record<string, { type: 'noul'; noul: number }> = {
      [ADAPTIVE_DECISION_INSUFFICIENT_QUESTION]: { type: 'noul', noul: answer === 'insufficient' ? 0.9 : 0.05 },
    };
    for (const c of parsedState.candidates) {
      answers[candidateQuestionId(c.ref)] = { type: 'noul', noul: score };
    }
    return new Response(
      JSON.stringify({ model: TEST_MODEL.model, provider: TEST_MODEL.provider, answers }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  });
  return { fetchImpl, calls: () => callCount };
}

const REVIEW_WS = '/ws';
const REVIEW_SESSION = 'sess-review';
const REVIEW_PRINCIPLES = makePrinciples(6);
const TOPIC_A = '重构支付模块的并发队列并补充集成测试';

function scheduleReviewRefresh(
  coordinator: SessionPrincipleSelectionCoordinator,
  fetchImpl: typeof fetch,
  overrides: { currentInstruction?: string; candidates?: ActivatedPrinciple[] } = {},
): { scheduled: boolean; reason: string } {
  return coordinator.scheduleBackgroundRefresh({
    workspaceDir: REVIEW_WS,
    sessionId: REVIEW_SESSION,
    turnId: 'turn',
    currentInstruction: overrides.currentInstruction ?? TOPIC_A,
    candidates: overrides.candidates ?? REVIEW_PRINCIPLES,
    model: TEST_MODEL,
    fetchImpl,
  });
}

describe('PR #3108 review fix 3 — a failed refresh wave backs off instead of re-firing every turn', () => {
  it('holds the failed session + corpus for failureBackoffMs (short continuations included), then retries', async () => {
    let clock = 1_700_000_000_000;
    const coordinator = new SessionPrincipleSelectionCoordinator({ now: () => clock });
    const { fetchImpl, calls } = makeScriptedDecisionsFetch(() => 'http_500');

    // Wave 1 fails: a failed result is never cached, so every later decision
    // would be cold_start again.
    expect(scheduleReviewRefresh(coordinator, fetchImpl)).toEqual({ scheduled: true, reason: 'cold_start' });
    await coordinator.flush(REVIEW_WS, REVIEW_SESSION);
    expect(calls()).toBe(1);

    clock += 1_000;
    // A substantial prompt and a "continue" prompt both stay inside the backoff.
    expect(scheduleReviewRefresh(coordinator, fetchImpl)).toEqual({ scheduled: false, reason: 'failure_backoff' });
    expect(scheduleReviewRefresh(coordinator, fetchImpl, { currentInstruction: '继续' })).toEqual({ scheduled: false, reason: 'failure_backoff' });
    await coordinator.flush(REVIEW_WS, REVIEW_SESSION);
    expect(calls()).toBe(1);

    // Boundary: one millisecond before the announced window the session is still held…
    clock += SESSION_SELECTION_DEFAULTS.failureBackoffMs - 1_001;
    expect(scheduleReviewRefresh(coordinator, fetchImpl)).toEqual({ scheduled: false, reason: 'failure_backoff' });

    // …and at the window the retry is admitted.
    clock += 1;
    expect(scheduleReviewRefresh(coordinator, fetchImpl)).toEqual({ scheduled: true, reason: 'cold_start' });
    await coordinator.flush(REVIEW_WS, REVIEW_SESSION);
    expect(calls()).toBe(2);
  });

  it('scopes the record to its corpus and drops it once a refresh succeeds', async () => {
    let clock = 1_700_000_000_000;
    const coordinator = new SessionPrincipleSelectionCoordinator({ now: () => clock });
    const corpusA = makePrinciples(6);
    const corpusB = makePrinciples(5);
    let failing = true;
    const { fetchImpl, calls } = makeScriptedDecisionsFetch(() => (failing ? 'http_500' : 'ok'));

    expect(scheduleReviewRefresh(coordinator, fetchImpl, { candidates: corpusA })).toEqual({ scheduled: true, reason: 'cold_start' });
    await coordinator.flush(REVIEW_WS, REVIEW_SESSION);

    // Corpus B never failed: A's record must not hold it (nothing is cached after a failure, so
    // this is a cold start, not a corpus change).
    failing = false;
    expect(scheduleReviewRefresh(coordinator, fetchImpl, { candidates: corpusB })).toEqual({ scheduled: true, reason: 'cold_start' });
    await coordinator.flush(REVIEW_WS, REVIEW_SESSION);
    expect(calls()).toBe(2);

    // The corpus flips back to A inside A's original window (Owner re-activates
    // a principle). The success above cleared the record, so A is re-scored.
    expect(scheduleReviewRefresh(coordinator, fetchImpl, { candidates: corpusA })).toEqual({ scheduled: true, reason: 'corpus_changed' });
    await coordinator.flush(REVIEW_WS, REVIEW_SESSION);
    expect(calls()).toBe(3);
  });

  it('abortAll leaves no backoff record behind', async () => {
    let clock = 1_700_000_000_000;
    const coordinator = new SessionPrincipleSelectionCoordinator({ now: () => clock });
    const { fetchImpl } = makeScriptedDecisionsFetch(() => 'http_500');
    expect(scheduleReviewRefresh(coordinator, fetchImpl)).toEqual({ scheduled: true, reason: 'cold_start' });
    await coordinator.flush(REVIEW_WS, REVIEW_SESSION);
    expect(scheduleReviewRefresh(coordinator, fetchImpl)).toEqual({ scheduled: false, reason: 'failure_backoff' });

    coordinator.abortAll();
    expect(scheduleReviewRefresh(coordinator, fetchImpl)).toEqual({ scheduled: true, reason: 'cold_start' });
    await coordinator.flush(REVIEW_WS, REVIEW_SESSION);
  });

  it('an insufficient-context verdict is not cached and is held back like a failed wave', async () => {
    let clock = 1_700_000_000_000;
    const diagnostics: SessionSelectionDiagnostic[] = [];
    const coordinator = new SessionPrincipleSelectionCoordinator({
      now: () => clock,
      onDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
    });
    const { fetchImpl, calls } = makeScriptedDecisionsFetch(() => 'insufficient');

    expect(scheduleReviewRefresh(coordinator, fetchImpl, { currentInstruction: '处理一下那个东西' })).toEqual({ scheduled: true, reason: 'cold_start' });
    await coordinator.flush(REVIEW_WS, REVIEW_SESSION);
    // The verdict itself stays observable in the diagnostic…
    expect(diagnostics).toEqual([expect.objectContaining({ outcomeStatus: 'insufficient_context', outcomeReason: 'insufficient_context' })]);
    // …and is not re-asked on the very next turn.
    expect(scheduleReviewRefresh(coordinator, fetchImpl)).toEqual({ scheduled: false, reason: 'failure_backoff' });
    expect(calls()).toBe(1);
  });

  it('a wave cancelled by abortAll is never recorded as a failure', async () => {
    let clock = 1_700_000_000_000;
    const coordinator = new SessionPrincipleSelectionCoordinator({ now: () => clock });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const { fetchImpl, calls } = makeScriptedDecisionsFetch(async (): Promise<ScriptedAnswer> => {
      await gate;
      return 'http_500';
    });

    expect(scheduleReviewRefresh(coordinator, fetchImpl)).toEqual({ scheduled: true, reason: 'cold_start' });
    await Promise.resolve(); // the wave starts in a microtask; let it reach its transport
    coordinator.abortAll();
    release();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(calls()).toBe(1);
    expect(coordinator.getCachedScoresForTurn({
      workspaceDir: REVIEW_WS, sessionId: REVIEW_SESSION, corpusFingerprint: computePrincipleCorpusFingerprint(REVIEW_PRINCIPLES),
    })).toEqual({ hit: false, reason: 'cold_start' });

    expect(scheduleReviewRefresh(coordinator, fetchImpl)).toEqual({ scheduled: true, reason: 'cold_start' });
    await coordinator.flush(REVIEW_WS, REVIEW_SESSION);
  });

  it('an unexpectedly rejected wave cancelled by abortAll is not a failure either', async () => {
    let clock = 1_700_000_000_000;
    const coordinator = new SessionPrincipleSelectionCoordinator({ now: () => clock });
    const { fetchImpl } = makeScriptedDecisionsFetch(() => 'ok');
    // A malformed candidate rejects the wave before any transport (defensive path).
    const malformed = [{ ...REVIEW_PRINCIPLES[0], text: undefined } as unknown as ActivatedPrinciple];

    expect(scheduleReviewRefresh(coordinator, fetchImpl, { candidates: malformed })).toEqual({ scheduled: true, reason: 'cold_start' });
    coordinator.abortAll();
    await new Promise((resolve) => setTimeout(resolve, 0));

    // Same corpus again: a backoff record, had one been written, would hold this call.
    expect(scheduleReviewRefresh(coordinator, fetchImpl, { candidates: malformed })).toEqual({ scheduled: true, reason: 'cold_start' });
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

  it('an unexpectedly rejected wave that was NOT cancelled backs off', async () => {
    let clock = 1_700_000_000_000;
    const diagnostics: SessionSelectionDiagnostic[] = [];
    const coordinator = new SessionPrincipleSelectionCoordinator({ now: () => clock, onDiagnostic: (d) => diagnostics.push(d) });
    const { fetchImpl } = makeScriptedDecisionsFetch(() => 'ok');
    const malformed = [{ ...REVIEW_PRINCIPLES[0], text: undefined } as unknown as ActivatedPrinciple];

    expect(scheduleReviewRefresh(coordinator, fetchImpl, { candidates: malformed })).toEqual({ scheduled: true, reason: 'cold_start' });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(diagnostics).toEqual([
      expect.objectContaining({ refreshReason: 'cold_start', outcomeStatus: 'degraded', outcomeReason: 'unexpected_background_error' }),
    ]);
    expect(scheduleReviewRefresh(coordinator, fetchImpl, { candidates: malformed })).toEqual({ scheduled: false, reason: 'failure_backoff' });
  });
});

function cachedAt(anchorInstructionDigest = 'fixture-digest', nowMs = 5_000): SessionSelectionCacheEntry {
  return {
    sessionKey: '/ws::sess',
    corpusFingerprint: 'fp',
    anchorInstructionDigest,
    attemptedIds: new Set<string>(),
    anchorTurnId: 'anchor',
    scores: new Map(),
    updatedAt: nowMs,
    turnsServed: 0,
    status: 'ok',
  };
}

function decide(
  currentInstruction: string,
  cached: SessionSelectionCacheEntry | undefined = cachedAt(),
  nowMs = 5_000,
): ReturnType<typeof shouldRefreshSessionSelection> {
  return shouldRefreshSessionSelection({ currentInstruction, corpusFingerprint: 'fp', cached, nowMs });
}

/** Primes the cache through the production path, so `anchorInstructionDigest` comes from the production path. */
async function primeSessionCache(
  coordinator: SessionPrincipleSelectionCoordinator,
  fetchImpl: typeof fetch,
  anchorInstruction: string,
): Promise<void> {
  expect(scheduleReviewRefresh(coordinator, fetchImpl, { currentInstruction: anchorInstruction })).toEqual({ scheduled: true, reason: 'cold_start' });
  await coordinator.flush(REVIEW_WS, REVIEW_SESSION);
}

describe('PR #3108 review fix 5 — short-continuation length is script-aware and zero-keyword digest covers all scripts', () => {
  it.each([
    // weighted length = 2 per CJK character, 1 per other character; short iff < minTopicShiftPromptChars (12).
    ['six CJK characters (12) is a topic prompt', '执行部署脚本', 'topic_shift'],
    ['five CJK characters + one latin character (11) is a continuation', '执行部署脚a', 'short_continuation'],
    ['twelve latin characters (12) is a topic prompt', 'abcdefghijkl', 'topic_shift'],
    ['eleven latin characters (11) is a continuation', 'abcdefghijk', 'short_continuation'],
    ['three CJK + six latin characters (12) is a topic prompt', '执行部abcdef', 'topic_shift'],
    ['whitespace carries no weight', '  执行   部署  脚本  ', 'topic_shift'],
    ['Japanese kana counts at the same density', 'デプロイスクリプトを実行', 'topic_shift'],
  ])('%s', (_label, prompt, reason) => {
    const decision = decide(prompt);
    expect(decision.refresh).toBe(reason !== 'short_continuation');
    expect(decision.reason).toBe(reason);
  });

  it('a ten-character Chinese task changes the topic while "再改一下" stays a continuation', async () => {
    const coordinator = new SessionPrincipleSelectionCoordinator({ now: () => 1_700_000_000_000 });
    const { fetchImpl, calls } = makeScriptedDecisionsFetch(() => 'ok');
    await primeSessionCache(coordinator, fetchImpl, '帮我清理旧的部署目录并检查数据库迁移脚本');

    expect(scheduleReviewRefresh(coordinator, fetchImpl, { currentInstruction: '修复登录页的样式问题' })).toEqual({ scheduled: true, reason: 'topic_shift' });
    await coordinator.flush(REVIEW_WS, REVIEW_SESSION);
    expect(scheduleReviewRefresh(coordinator, fetchImpl, { currentInstruction: '再改一下' })).toEqual({ scheduled: false, reason: 'short_continuation' });
    expect(calls()).toBe(2);
  });

  it.each([
    ['Japanese written in kana only', 'データベースのバックアップをとりのこしておいてください'],
    ['Russian', 'Исправь ошибку в модуле авторизации пользователя'],
    ['Arabic', 'صمم واجهة المستخدم لتطبيق المبيعات الجديد'],
  ])('identical substantive instruction in %s reuses the cache without keywords or tokenizers', async (_label, anchor) => {
    const coordinator = new SessionPrincipleSelectionCoordinator({ now: () => 1_700_000_000_000 });
    const { fetchImpl, calls } = makeScriptedDecisionsFetch(() => 'ok');
    await primeSessionCache(coordinator, fetchImpl, anchor);

    expect(scheduleReviewRefresh(coordinator, fetchImpl, { currentInstruction: anchor })).toEqual({ scheduled: false, reason: 'same_topic_cached' });
    expect(calls()).toBe(1);
  });

  it('a real topic change in Russian or Arabic triggers async refresh', async () => {
    const coordinator = new SessionPrincipleSelectionCoordinator({ now: () => 1_700_000_000_000 });
    const { fetchImpl, calls } = makeScriptedDecisionsFetch(() => 'ok');
    await primeSessionCache(coordinator, fetchImpl, 'Исправь ошибку в модуле авторизации пользователя');

    expect(scheduleReviewRefresh(coordinator, fetchImpl, { currentInstruction: 'Напиши квартальный отчёт для руководства продукта' })).toEqual({ scheduled: true, reason: 'topic_shift' });
    await coordinator.flush(REVIEW_WS, REVIEW_SESSION);
    expect(scheduleReviewRefresh(coordinator, fetchImpl, { currentInstruction: 'صمم واجهة المستخدم لتطبيق المبيعات الجديد' })).toEqual({ scheduled: true, reason: 'topic_shift' });
    await coordinator.flush(REVIEW_WS, REVIEW_SESSION);
    expect(calls()).toBe(3);
  });

  it('emoji-only input is treated structurally as short_continuation and never refreshes', () => {
    expect(decide('🚨'.repeat(13))).toEqual({ refresh: false, reason: 'short_continuation' });
  });

  it.each(['！', '！！！？？？', '。。。', '——……', '、。・', '¿¡?', '…'])('punctuation-only input %j never triggers a refresh', (prompt) => {
    const decision = decide(prompt);
    expect(decision.refresh).toBe(false);
  });
});

describe('PR #3108 review fix 6 — a partial cache is retried after partialRetryMs', () => {
  const FOURTEEN = makePrinciples(14); // two batches (12 + 2)
  const FOURTEEN_FP = computePrincipleCorpusFingerprint(FOURTEEN);

  function lookup(coordinator: SessionPrincipleSelectionCoordinator) {
    return coordinator.getCachedScoresForTurn({ workspaceDir: REVIEW_WS, sessionId: REVIEW_SESSION, corpusFingerprint: FOURTEEN_FP });
  }

  it('serves the partial scores, retries at the boundary, and converges to ok', async () => {
    let clock = 1_700_000_000_000;
    // maxConcurrency 1 keeps batch index === call index.
    const coordinator = new SessionPrincipleSelectionCoordinator({ now: () => clock, maxConcurrency: 1 });
    const { fetchImpl, calls } = makeScriptedDecisionsFetch((callIndex) => (callIndex === 1 ? 'http_500' : 'ok'));

    expect(scheduleReviewRefresh(coordinator, fetchImpl, { candidates: FOURTEEN })).toEqual({ scheduled: true, reason: 'cold_start' });
    await coordinator.flush(REVIEW_WS, REVIEW_SESSION);
    expect(calls()).toBe(2);
    const partial = lookup(coordinator);
    expect(partial.hit).toBe(true);
    if (!partial.hit) return;
    expect(partial.status).toBe('partial');
    expect(partial.scores.size).toBe(12);

    // One minute old: still served, nothing re-fires.
    clock += 60_000;
    expect(scheduleReviewRefresh(coordinator, fetchImpl, { candidates: FOURTEEN, currentInstruction: '继续' })).toEqual({ scheduled: false, reason: 'short_continuation' });
    expect(calls()).toBe(2);

    // One millisecond before partialRetryMs: TTL (30 min) and the turn cap (10) are far away.
    clock += SESSION_SELECTION_DEFAULTS.partialRetryMs - 60_000 - 1;
    expect(scheduleReviewRefresh(coordinator, fetchImpl, { candidates: FOURTEEN, currentInstruction: '继续' })).toEqual({ scheduled: false, reason: 'short_continuation' });

    // At partialRetryMs the retry is admitted even for a short continuation.
    clock += 1;
    expect(scheduleReviewRefresh(coordinator, fetchImpl, { candidates: FOURTEEN, currentInstruction: '继续' })).toEqual({ scheduled: true, reason: 'partial_retry' });
    await coordinator.flush(REVIEW_WS, REVIEW_SESSION);
    expect(calls()).toBe(4);

    const converged = lookup(coordinator);
    expect(converged.hit).toBe(true);
    if (!converged.hit) return;
    expect(converged.status).toBe('ok');
    expect(converged.scores.size).toBe(14);
  });

  it('keeps serving the old partial scores and backs off when the partial retry fails again', async () => {
    let clock = 1_700_000_000_000;
    const coordinator = new SessionPrincipleSelectionCoordinator({ now: () => clock, maxConcurrency: 1 });
    const { fetchImpl, calls } = makeScriptedDecisionsFetch((callIndex) => (callIndex === 1 || callIndex >= 2 ? 'http_500' : 'ok'));

    expect(scheduleReviewRefresh(coordinator, fetchImpl, { candidates: FOURTEEN })).toEqual({ scheduled: true, reason: 'cold_start' });
    await coordinator.flush(REVIEW_WS, REVIEW_SESSION);
    expect(lookup(coordinator)).toMatchObject({ hit: true, status: 'partial' });

    clock += SESSION_SELECTION_DEFAULTS.partialRetryMs;
    expect(scheduleReviewRefresh(coordinator, fetchImpl, { candidates: FOURTEEN })).toEqual({ scheduled: true, reason: 'partial_retry' });
    await coordinator.flush(REVIEW_WS, REVIEW_SESSION);
    expect(calls()).toBe(4);

    // The failed retry wrote nothing: the previous partial scores are still what the next turn reads.
    const survived = lookup(coordinator);
    expect(survived.hit).toBe(true);
    if (!survived.hit) return;
    expect(survived.status).toBe('partial');
    expect([...survived.scores.keys()]).toEqual(FOURTEEN.slice(0, 12).map((p) => p.activationId));

    clock += 1_000;
    expect(scheduleReviewRefresh(coordinator, fetchImpl, { candidates: FOURTEEN })).toEqual({ scheduled: false, reason: 'failure_backoff' });
    expect(scheduleReviewRefresh(coordinator, fetchImpl, { candidates: FOURTEEN, currentInstruction: '修复登录页面的样式问题' })).toEqual({ scheduled: false, reason: 'failure_backoff' });
    expect(calls()).toBe(4);
  });

  it('a fresh partial entry still refreshes on a real topic shift', async () => {
    let clock = 1_700_000_000_000;
    const coordinator = new SessionPrincipleSelectionCoordinator({ now: () => clock, maxConcurrency: 1 });
    const { fetchImpl } = makeScriptedDecisionsFetch((callIndex) => (callIndex === 1 ? 'http_500' : 'ok'));
    expect(scheduleReviewRefresh(coordinator, fetchImpl, { candidates: FOURTEEN })).toEqual({ scheduled: true, reason: 'cold_start' });
    await coordinator.flush(REVIEW_WS, REVIEW_SESSION);

    clock += 60_000;
    expect(scheduleReviewRefresh(coordinator, fetchImpl, { candidates: FOURTEEN, currentInstruction: '现在帮我写一份给非技术高管的季度产品复盘汇报邮件' })).toEqual({ scheduled: true, reason: 'topic_shift' });
  });
});

describe('PR #3108 review fix 7 — a wave scores only the candidates that need a score', () => {
  it('sends `scoringCandidates` only, while the cache stays keyed by the whole corpus', async () => {
    const coordinator = new SessionPrincipleSelectionCoordinator({ now: () => 1_700_000_000_000 });
    const corpus = makePrinciples(6);
    const { fetchImpl, calls } = makeMockDecisionsFetch(() => 0.9);
    expect(coordinator.scheduleBackgroundRefresh({
      workspaceDir: REVIEW_WS,
      sessionId: REVIEW_SESSION,
      turnId: 'turn',
      currentInstruction: TOPIC_A,
      candidates: corpus,
      scoringCandidates: corpus.slice(0, 3),
      model: TEST_MODEL,
      fetchImpl,
    })).toEqual({ scheduled: true, reason: 'cold_start' });
    await coordinator.flush(REVIEW_WS, REVIEW_SESSION);

    expect(calls).toHaveLength(1);
    const sent = (calls[0]!.state as { candidates: { ref: string }[] }).candidates;
    expect(sent.map((candidate) => candidate.ref)).toEqual(['c1', 'c2', 'c3']);

    // The cache is keyed by the WHOLE corpus — that is the fingerprint the production lookup
    // passes — and holds exactly the scores that were asked for.
    const lookup = coordinator.getCachedScoresForTurn({
      workspaceDir: REVIEW_WS,
      sessionId: REVIEW_SESSION,
      corpusFingerprint: computePrincipleCorpusFingerprint(corpus),
    });
    // Unconditional on purpose: a missed hit yields `false`, which fails the equality.
    expect(lookup.hit && [...lookup.scores.keys()]).toEqual(['act-1', 'act-2', 'act-3']);
  });

  it('declines with `nothing_to_score`, leaves a running wave alone and writes no cache entry', async () => {
    const coordinator = new SessionPrincipleSelectionCoordinator({ now: () => 1_700_000_000_000 });
    let release: () => void = () => undefined;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    const slowFetch: typeof fetch = vi.fn(async () => {
      await pending;
      return new Response('upstream error', { status: 500 });
    });
    const scheduleWithScoring = (scoringCandidates: readonly ActivatedPrinciple[]) =>
      coordinator.scheduleBackgroundRefresh({
        workspaceDir: REVIEW_WS,
        sessionId: REVIEW_SESSION,
        turnId: 'turn',
        currentInstruction: TOPIC_A,
        candidates: REVIEW_PRINCIPLES,
        scoringCandidates,
        model: TEST_MODEL,
        fetchImpl: slowFetch,
      });
    expect(scheduleWithScoring(REVIEW_PRINCIPLES)).toEqual({ scheduled: true, reason: 'cold_start' });

    // A turn with nothing to score must not cancel the wave already running for this session +
    // corpus: it aborted nothing, so the wave ran to its real (failed) outcome.
    expect(scheduleWithScoring([])).toEqual({ scheduled: false, reason: 'nothing_to_score' });
    await Promise.resolve(); // the wave starts in a microtask; let it reach its transport
    expect(slowFetch).toHaveBeenCalledTimes(1);
    release();
    await coordinator.flush(REVIEW_WS, REVIEW_SESSION);
    expect(scheduleWithScoring(REVIEW_PRINCIPLES)).toEqual({ scheduled: false, reason: 'failure_backoff' });

    // Nothing was written to the cache — an empty "ok" entry would freeze the session.
    expect(scheduleWithScoring([])).toEqual({ scheduled: false, reason: 'nothing_to_score' });
    expect(coordinator.getCachedScoresForTurn({
      workspaceDir: REVIEW_WS,
      sessionId: REVIEW_SESSION,
      corpusFingerprint: computePrincipleCorpusFingerprint(REVIEW_PRINCIPLES),
    })).toEqual({ hit: false, reason: 'cold_start' });
  });
});

describe('CodeRabbit review findings on #3107 — regressions for the fixes landed on this lineage', () => {
  it('session keys cannot collide across the workspace/session boundary', () => {
    expect(SessionPrincipleSelectionCoordinator.makeSessionKey('/work::archive', 's1'))
      .not.toBe(SessionPrincipleSelectionCoordinator.makeSessionKey('/work', 'archive::s1'));
    // The same inputs still produce the same key (cache stability).
    expect(SessionPrincipleSelectionCoordinator.makeSessionKey('/ws', 'sess-1'))
      .toBe(SessionPrincipleSelectionCoordinator.makeSessionKey('/ws', 'sess-1'));
  });

  it('the corpus fingerprint covers applicability when the artifact sha is absent', () => {
    const noSha = [{ ...REVIEW_PRINCIPLES[0]!, artifactContentSha256: undefined }];
    const otherApplicability = [{ ...noSha[0]!, applicability: ['完全不同的适用场景'] }];
    expect(computePrincipleCorpusFingerprint(otherApplicability)).not.toBe(computePrincipleCorpusFingerprint(noSha));
    // With an artifact sha present, the sha (not the text) drives the fingerprint.
    expect(computePrincipleCorpusFingerprint([{ ...REVIEW_PRINCIPLES[0]!, artifactContentSha256: 'other-sha' }]))
      .not.toBe(computePrincipleCorpusFingerprint(REVIEW_PRINCIPLES.slice(0, 1)));
  });

  it('drops an overflowing principleContext instead of refusing every batch (SPEC v1.1 section 5.3)', async () => {
    const { fetchImpl, calls } = makeScriptedDecisionsFetch(() => 'ok');
    const outcome = await scoreCandidatesInBatches({
      candidates: REVIEW_PRINCIPLES.slice(0, 1),
      currentInstruction: '检查数据库迁移脚本',
      principleContext: 'x'.repeat(30_000),
      model: TEST_MODEL,
      fetchImpl,
    });
    // Old behavior: the shared context alone overflowed the payload, bisecting candidates
    // cannot shrink a common field, and the whole wave degraded to payload_refused_all_batches.
    expect(outcome.status).toBe('ok');
    expect(outcome.scores.size).toBe(1);
    expect(calls()).toBe(1);
  });

  it('bounds each prior message like the production adaptive path does', async () => {
    const { fetchImpl, calls } = makeScriptedDecisionsFetch(() => 'ok');
    const candidates = makePrinciples(12);
    const priorMessages = Array.from({ length: 4 }, (_, index) => ({
      text: 'y'.repeat(6_000),
      source: 'user',
      index,
    }));
    const outcome = await scoreCandidatesInBatches({
      candidates,
      currentInstruction: '处理一下那个东西',
      priorMessages,
      model: TEST_MODEL,
      fetchImpl,
    });
    // Old behavior: 4 x 6,000 chars of history refused every batch on payload size alone.
    expect(outcome.status).toBe('ok');
    expect(outcome.scores.size).toBe(12);
    expect(calls()).toBeGreaterThanOrEqual(1);
  });

  it('a throwing diagnostic subscriber cannot corrupt the wave outcome or flush()', async () => {
    let clock = 1_700_000_000_000;
    const coordinator = new SessionPrincipleSelectionCoordinator({
      now: () => clock,
      onDiagnostic: () => {
        throw new Error('subscriber exploded');
      },
    });
    const { fetchImpl, calls } = makeScriptedDecisionsFetch(() => 'ok');
    expect(scheduleReviewRefresh(coordinator, fetchImpl)).toEqual({ scheduled: true, reason: 'cold_start' });
    await expect(coordinator.flush(REVIEW_WS, REVIEW_SESSION)).resolves.toBeUndefined();
    expect(calls()).toBe(1);
    const lookup = coordinator.getCachedScoresForTurn({
      workspaceDir: REVIEW_WS,
      sessionId: REVIEW_SESSION,
      corpusFingerprint: computePrincipleCorpusFingerprint(REVIEW_PRINCIPLES),
    });
    expect(lookup.hit).toBe(true);
  });

  it('replaces an in-flight wave on a diverged topic instead of coalescing into it', async () => {
    let clock = 1_700_000_000_000;
    const diagnostics: SessionSelectionDiagnostic[] = [];
    const coordinator = new SessionPrincipleSelectionCoordinator({
      now: () => clock,
      onDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const { fetchImpl, calls } = makeScriptedDecisionsFetch(async (): Promise<ScriptedAnswer> => { await gate; return 'ok'; });

    // Wave 1 anchors TOPIC_A and stays in flight behind the gate.
    expect(scheduleReviewRefresh(coordinator, fetchImpl)).toEqual({ scheduled: true, reason: 'cold_start' });
    await Promise.resolve(); // the wave starts in a microtask; let it reach its transport
    // Old behavior: same corpus => coalesced, so this request was NEVER scored on its own
    // and the cache would land wave 1's topic.
    const sched2 = scheduleReviewRefresh(coordinator, fetchImpl, {
      currentInstruction: '把季度复盘邮件发给非技术高管',
    });
    expect(sched2.scheduled).toBe(true);
    expect(sched2.reason).toBe('cold_start');

    release();
    await coordinator.flush(REVIEW_WS, REVIEW_SESSION);
    await new Promise((resolve) => setTimeout(resolve, 0)); // let the replaced wave 1 settle
    const lookup = coordinator.getCachedScoresForTurn({
      workspaceDir: REVIEW_WS,
      sessionId: REVIEW_SESSION,
      corpusFingerprint: computePrincipleCorpusFingerprint(REVIEW_PRINCIPLES),
    });
    expect(lookup.hit).toBe(true);
    expect(calls()).toBe(2);
    // A wave replaced by a newer refresh is corpus drift; a shutdown abort is not (next test).
    expect(diagnostics.some((d) => d.outcomeStatus === 'discarded_corpus_drift'
      && d.outcomeReason === 'aborted_by_newer_refresh')).toBe(true);
  });

  it('labels a clean-shutdown abort as aborted_by_shutdown, not as a newer refresh', async () => {
    let clock = 1_700_000_000_000;
    const diagnostics: SessionSelectionDiagnostic[] = [];
    const coordinator = new SessionPrincipleSelectionCoordinator({
      now: () => clock,
      onDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const { fetchImpl } = makeScriptedDecisionsFetch(async (): Promise<ScriptedAnswer> => { await gate; return 'http_500'; });
    expect(scheduleReviewRefresh(coordinator, fetchImpl)).toEqual({ scheduled: true, reason: 'cold_start' });
    await Promise.resolve(); // the wave starts in a microtask; let it reach its transport
    coordinator.abortAll();
    release();
    await new Promise((resolve) => setTimeout(resolve, 0));
    // Nothing drifted and nothing replaced the wave: the status must say so too.
    expect(diagnostics).toEqual([expect.objectContaining({
      outcomeStatus: 'discarded_shutdown', outcomeReason: 'aborted_by_shutdown',
    })]);
  });

  it("hands the wave's structured failure codes to the diagnostic subscriber", async () => {
    const diagnostics: SessionSelectionDiagnostic[] = [];
    const coordinator = new SessionPrincipleSelectionCoordinator({
      maxConcurrency: 1,
      onDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
    });
    // 26 candidates → 3 batches; batch 1 answers HTTP 500, so the wave ends `partial`.
    const { fetchImpl } = makeMockDecisionsFetch(() => 0.8, { httpErrorOnBatch: 1 });
    coordinator.scheduleBackgroundRefresh({
      workspaceDir: REVIEW_WS,
      sessionId: REVIEW_SESSION,
      turnId: 'turn',
      currentInstruction: TOPIC_A,
      candidates: makePrinciples(26),
      model: TEST_MODEL,
      fetchImpl,
    });
    await coordinator.flush(REVIEW_WS, REVIEW_SESSION);

    // A subscriber can tell a transport failure from a payload refusal without parsing prose.
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]).toMatchObject({
      outcomeStatus: 'partial',
      batchesTotal: 3,
      batchesSucceeded: 2,
      batchesFailed: 1,
      failureCodes: ['TRANSPORT_HTTP_ERROR'],
    });
  });

  it('an all-refused wave counts the refused batch and names the refusal', async () => {
    const { fetchImpl, calls } = makeScriptedDecisionsFetch(() => 'ok');
    // `state` is JSON inside JSON: each backslash is escaped twice, so an instruction that is
    // within maxInputChars (6,000) still overflows maxPayloadChars (20,000) once serialized.
    const outcome = await scoreCandidatesInBatches({
      candidates: REVIEW_PRINCIPLES.slice(0, 1),
      currentInstruction: '\\'.repeat(6000),
      model: TEST_MODEL,
      fetchImpl,
    });

    expect(calls()).toBe(0);
    expect(outcome.status).toBe('degraded');
    expect(outcome.reason).toBe('payload_refused_all_batches');
    // The refused batch IS a batch: same accounting as a wave with sendable batches.
    expect(outcome.batchesTotal).toBe(1);
    expect(outcome.batchesFailed).toBe(1);
    expect(outcome.failureCodes).toEqual(['INPUT_REFUSED']);
  });

  it('a refused single-candidate batch is counted and named beside a successful one', async () => {
    const { fetchImpl, calls } = makeScriptedDecisionsFetch(() => 'ok');
    // Same double escaping as above. The plain candidate still fits beside an instruction of
    // 4,400 backslashes; a candidate whose text is itself all backslashes does not fit even
    // alone, so bisection ends in one refused single-candidate batch and one sendable batch.
    const plain = REVIEW_PRINCIPLES[0];
    if (!plain) throw new Error('fixture: REVIEW_PRINCIPLES is empty');
    const heavy: ActivatedPrinciple = {
      ...plain,
      activationId: 'act-heavy',
      text: '\\'.repeat(600),
      artifactContentSha256: 'sha-heavy',
    };
    const outcome = await scoreCandidatesInBatches({
      candidates: [heavy, plain],
      currentInstruction: '\\'.repeat(4400),
      model: TEST_MODEL,
      fetchImpl,
    });

    expect(calls()).toBe(1);
    expect(outcome.status).toBe('partial');
    expect(outcome.batchesTotal).toBe(2);
    expect(outcome.batchesSucceeded).toBe(1);
    expect(outcome.batchesFailed).toBe(1);
    // The subscriber can tell this partial apart from a transport failure.
    expect(outcome.failureCodes).toEqual(['INPUT_REFUSED']);
    expect([...outcome.scores.keys()]).toEqual(['act-1']);
  });
});

/** `state.currentInstruction` of a recorded Decisions request (rc-1: the state is unknown until guarded). */
function instructionSentOn(call: { readonly state: unknown }): unknown {
  const state = call.state;
  return typeof state === 'object' && state !== null && 'currentInstruction' in state
    ? Reflect.get(state, 'currentInstruction')
    : undefined;
}

describe('CodeRabbit incremental review on #3107 (2026-12-18)', () => {
  const lookupFor = (coordinator: SessionPrincipleSelectionCoordinator, corpus: readonly ActivatedPrinciple[] = REVIEW_PRINCIPLES) =>
    coordinator.getCachedScoresForTurn({
      workspaceDir: REVIEW_WS,
      sessionId: REVIEW_SESSION,
      corpusFingerprint: computePrincipleCorpusFingerprint(corpus),
    });

  it('a rejecting async diagnostic subscriber cannot surface an unhandled rejection', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => { unhandled.push(reason); };
    process.on('unhandledRejection', onUnhandled);
    try {
      const coordinator = new SessionPrincipleSelectionCoordinator({
        onDiagnostic: async () => { throw new Error('async subscriber exploded'); },
      });
      const { fetchImpl, calls } = makeScriptedDecisionsFetch(() => 'ok');
      expect(scheduleReviewRefresh(coordinator, fetchImpl)).toEqual({ scheduled: true, reason: 'cold_start' });
      await coordinator.flush(REVIEW_WS, REVIEW_SESSION);
      // unhandledRejection is reported on the next macrotask, after the microtasks have drained.
      await new Promise((resolve) => setTimeout(resolve, 20));
      // Old behavior: the try/catch around the subscriber only contained synchronous throws.
      expect(unhandled).toEqual([]);
      // The wave itself is untouched: one request, one committed result, flush() not kept waiting.
      expect(calls()).toBe(1);
      expect(lookupFor(coordinator).hit).toBe(true);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('registers the wave before it starts: abortAll() right after scheduling sends no request', async () => {
    const diagnostics: SessionSelectionDiagnostic[] = [];
    const coordinator = new SessionPrincipleSelectionCoordinator({
      onDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
    });
    const { fetchImpl, calls } = makeScriptedDecisionsFetch(() => 'ok');
    expect(scheduleReviewRefresh(coordinator, fetchImpl)).toEqual({ scheduled: true, reason: 'cold_start' });
    coordinator.abortAll();
    // abortAll() clears the in-flight table, so flush() would return at once; wait a macrotask instead.
    await new Promise((resolve) => setTimeout(resolve, 0));
    // Old behavior: the first request left synchronously inside scheduleBackgroundRefresh.
    expect(calls()).toBe(0);
    expect(diagnostics).toEqual([expect.objectContaining({
      outcomeStatus: 'discarded_shutdown',
      outcomeReason: 'aborted_by_shutdown',
      batchesTotal: 0,
    })]);
    expect(lookupFor(coordinator)).toEqual({ hit: false, reason: 'cold_start' });
  });

  it('a transport that re-entrantly calls abortAll() cannot land a cache entry', async () => {
    const diagnostics: SessionSelectionDiagnostic[] = [];
    const coordinator = new SessionPrincipleSelectionCoordinator({
      onDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
    });
    const { fetchImpl } = makeScriptedDecisionsFetch(() => {
      coordinator.abortAll(); // shutdown from inside the first request…
      return 'ok'; // …which the transport answers anyway
    });
    expect(scheduleReviewRefresh(coordinator, fetchImpl)).toEqual({ scheduled: true, reason: 'cold_start' });
    await coordinator.flush(REVIEW_WS, REVIEW_SESSION);
    // Old behavior: abortAll() ran before the wave was registered, so nothing was cancelled.
    expect(lookupFor(coordinator)).toEqual({ hit: false, reason: 'cold_start' });
    expect(diagnostics).toEqual([expect.objectContaining({ outcomeStatus: 'discarded_shutdown' })]);
  });

  it('returning to the cached topic cancels the wave still running for the topic the user left', async () => {
    let clock = 1_700_000_000_000;
    const diagnostics: SessionSelectionDiagnostic[] = [];
    const coordinator = new SessionPrincipleSelectionCoordinator({
      now: () => clock,
      onDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
    });
    const schedule = (turnId: string, currentInstruction: string, fetchImpl: typeof fetch) =>
      coordinator.scheduleBackgroundRefresh({
        workspaceDir: REVIEW_WS,
        sessionId: REVIEW_SESSION,
        turnId,
        currentInstruction,
        candidates: REVIEW_PRINCIPLES,
        model: TEST_MODEL,
        fetchImpl,
      });
    const topicB = '把季度复盘邮件发给非技术高管';

    // A is cached.
    const answered = makeScriptedDecisionsFetch(() => 'ok');
    expect(schedule('turn-a', TOPIC_A, answered.fetchImpl)).toEqual({ scheduled: true, reason: 'cold_start' });
    await coordinator.flush(REVIEW_WS, REVIEW_SESSION);

    // The user turns to B: its wave starts and stays in flight behind the gate.
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const gated = makeScriptedDecisionsFetch(async (): Promise<ScriptedAnswer> => { await gate; return 'ok'; });
    expect(schedule('turn-b', topicB, gated.fetchImpl)).toEqual({ scheduled: true, reason: 'topic_shift' });
    await Promise.resolve();
    expect(gated.calls()).toBe(1);

    // …and comes back to A before B lands: served from the cache, nothing re-sent.
    expect(schedule('turn-a2', TOPIC_A, answered.fetchImpl)).toEqual({ scheduled: false, reason: 'same_topic_cached' });
    expect(answered.calls()).toBe(1);
    release();
    await new Promise((resolve) => setTimeout(resolve, 0));

    // Old behavior: B still landed and re-anchored the session on the topic the user just left.
    const lookup = lookupFor(coordinator);
    expect(lookup.hit && lookup.anchorTurnId).toBe('turn-a');
    expect(diagnostics.filter((diagnostic) => diagnostic.outcomeStatus === 'discarded_corpus_drift')).toEqual([
      expect.objectContaining({ outcomeReason: 'aborted_by_cached_topic' }),
    ]);
  });

  it('rescoring covers a directive that became placeable after the cache was written', async () => {
    const coordinator = new SessionPrincipleSelectionCoordinator({ now: () => 1_700_000_000_000 });
    const { fetchImpl, calls } = makeScriptedDecisionsFetch(() => 'ok');
    const scheduleWithScoring = (scoringCandidates: readonly ActivatedPrinciple[]) =>
      coordinator.scheduleBackgroundRefresh({
        workspaceDir: REVIEW_WS,
        sessionId: REVIEW_SESSION,
        turnId: 'turn',
        currentInstruction: TOPIC_A,
        candidates: REVIEW_PRINCIPLES,
        scoringCandidates,
        model: TEST_MODEL,
        fetchImpl,
      });

    // Turn 1: only the first directive is placeable, so it is the only one scored.
    expect(scheduleWithScoring(REVIEW_PRINCIPLES.slice(0, 1))).toEqual({ scheduled: true, reason: 'cold_start' });
    await coordinator.flush(REVIEW_WS, REVIEW_SESSION);

    // Turn 2: the second became placeable (a bigger budget). Old behavior: `same_topic_cached`,
    // and the newcomer stayed `unscored_while_scored_active` until the TTL.
    expect(scheduleWithScoring(REVIEW_PRINCIPLES.slice(0, 2))).toEqual({ scheduled: true, reason: 'coverage_gap' });
    await coordinator.flush(REVIEW_WS, REVIEW_SESSION);
    const covered = lookupFor(coordinator);
    expect(covered.hit && [...covered.scores.keys()].sort()).toEqual(['act-1', 'act-2']);
    expect(calls()).toBe(2);

    // Covered now: the same turn shape is served from cache — one extra wave, not one per turn.
    expect(scheduleWithScoring(REVIEW_PRINCIPLES.slice(0, 2))).toEqual({ scheduled: false, reason: 'same_topic_cached' });
    expect(scheduleWithScoring(REVIEW_PRINCIPLES.slice(0, 1))).toEqual({ scheduled: false, reason: 'same_topic_cached' });
    expect(calls()).toBe(2);
  });

  it('a partial retry on a bare continuation scores against the original task, not the continuation word', async () => {
    let clock = 1_700_000_000_000;
    const coordinator = new SessionPrincipleSelectionCoordinator({ now: () => clock });
    const corpus = makePrinciples(26);
    // 26 candidates → 3 batches; batch 2 answers HTTP 500, so wave 1 ends partial.
    const { fetchImpl, calls } = makeMockDecisionsFetch(() => 0.8, { httpErrorOnBatch: 1 });
    expect(scheduleReviewRefresh(coordinator, fetchImpl, { candidates: corpus })).toEqual({ scheduled: true, reason: 'cold_start' });
    await coordinator.flush(REVIEW_WS, REVIEW_SESSION);
    const partial = lookupFor(coordinator, corpus);
    expect(partial.hit && partial.status).toBe('partial');

    // The user only says "继续" once the partial entry is old enough to retry.
    clock += SESSION_SELECTION_DEFAULTS.partialRetryMs;
    expect(scheduleReviewRefresh(coordinator, fetchImpl, { candidates: corpus, currentInstruction: '继续' })).toEqual({
      scheduled: true,
      reason: 'partial_retry',
    });
    await coordinator.flush(REVIEW_WS, REVIEW_SESSION);

    // Old behavior: the retry sent "继续" as state.currentInstruction — no task to score against.
    expect(calls.map(instructionSentOn)).toEqual(calls.map(() => TOPIC_A));
    const retried = lookupFor(coordinator, corpus);
    expect(retried.hit && retried.status).toBe('ok');
  });

  it('an expiry-driven wave on a bare continuation keeps the task context too', async () => {
    let clock = 1_700_000_000_000;
    const coordinator = new SessionPrincipleSelectionCoordinator({ now: () => clock });
    const { fetchImpl, calls } = makeMockDecisionsFetch(() => 0.8);
    expect(scheduleReviewRefresh(coordinator, fetchImpl)).toEqual({ scheduled: true, reason: 'cold_start' });
    await coordinator.flush(REVIEW_WS, REVIEW_SESSION);
    clock += SESSION_SELECTION_DEFAULTS.cacheTtlMs;
    expect(scheduleReviewRefresh(coordinator, fetchImpl, { currentInstruction: '继续' })).toEqual({ scheduled: true, reason: 'ttl_expired' });
    await coordinator.flush(REVIEW_WS, REVIEW_SESSION);
    expect(calls.map(instructionSentOn)).toEqual([TOPIC_A, TOPIC_A]);
  });

  it('the remembered task outlives a corpus change', async () => {
    const coordinator = new SessionPrincipleSelectionCoordinator({ now: () => 1_700_000_000_000 });
    const { fetchImpl, calls } = makeMockDecisionsFetch(() => 0.8);
    expect(scheduleReviewRefresh(coordinator, fetchImpl)).toEqual({ scheduled: true, reason: 'cold_start' });
    await coordinator.flush(REVIEW_WS, REVIEW_SESSION);

    // A principle is edited and the user only says "继续": the task did not change with it.
    const changedCorpus = REVIEW_PRINCIPLES.map((principle, index) => (
      index === 0 ? { ...principle, artifactContentSha256: 'sha-edited' } : principle
    ));
    expect(scheduleReviewRefresh(coordinator, fetchImpl, { candidates: changedCorpus, currentInstruction: '继续' })).toEqual({
      scheduled: true,
      reason: 'corpus_changed',
    });
    await coordinator.flush(REVIEW_WS, REVIEW_SESSION);
    expect(calls.map(instructionSentOn)).toEqual([TOPIC_A, TOPIC_A]);
  });

  it('a plain signal cancels the scorer even when the transport still answers', async () => {
    const controller = new AbortController();
    // 13 candidates → 2 batches, one at a time.
    const { fetchImpl, calls } = makeScriptedDecisionsFetch(() => {
      controller.abort(); // the host shuts down while batch 1 is in flight…
      return 'ok'; // …and the transport ignores the signal and answers anyway
    });
    const outcome = await scoreCandidatesInBatches({
      candidates: makePrinciples(13),
      currentInstruction: TOPIC_A,
      model: TEST_MODEL,
      fetchImpl,
      signal: controller.signal,
      maxConcurrency: 1,
    });
    // Old behavior: the selector only reads a caller signal through its deadline check, which
    // needs outerDeadlineAt — the racing response was accepted and batch 2 was still sent.
    expect(calls()).toBe(1);
    expect(outcome.status).toBe('degraded');
    expect(outcome.reason).toBe('aborted');
    expect(outcome.scores.size).toBe(0);
    expect(outcome.batchesTotal).toBe(2);
    expect(outcome.batchesFailed).toBe(2);

    // Already aborted before the call: nothing is sent at all.
    const already = await scoreCandidatesInBatches({
      candidates: makePrinciples(13),
      currentInstruction: TOPIC_A,
      model: TEST_MODEL,
      fetchImpl,
      signal: controller.signal,
    });
    expect(already.reason).toBe('aborted');
    expect(calls()).toBe(1);
  });

  it('replaces an in-flight wave that does not cover the candidates of this turn', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const coordinator = new SessionPrincipleSelectionCoordinator({ now: () => 1_700_000_000_000 });
    const gated = makeScriptedDecisionsFetch(async (): Promise<ScriptedAnswer> => { await gate; return 'ok'; });

    const scheduleWithScoring = (scoringCandidates: readonly ActivatedPrinciple[], fetchImpl: typeof fetch) =>
      coordinator.scheduleBackgroundRefresh({
        workspaceDir: REVIEW_WS,
        sessionId: REVIEW_SESSION,
        turnId: 'turn',
        currentInstruction: TOPIC_A,
        candidates: REVIEW_PRINCIPLES,
        scoringCandidates,
        model: TEST_MODEL,
        fetchImpl,
      });

    // Wave 1 scores the first directive only and stays in flight behind the gate.
    expect(scheduleWithScoring(REVIEW_PRINCIPLES.slice(0, 1), gated.fetchImpl)).toEqual({ scheduled: true, reason: 'cold_start' });
    await Promise.resolve();
    expect(gated.calls()).toBe(1);

    // Same topic, but a directive became placeable in between. Old behavior: coalesced, and
    // wave 1 landed without the newcomer.
    const answered = makeScriptedDecisionsFetch(() => 'ok');
    expect(scheduleWithScoring(REVIEW_PRINCIPLES.slice(0, 2), answered.fetchImpl)).toEqual({ scheduled: true, reason: 'cold_start' });
    release();
    await coordinator.flush(REVIEW_WS, REVIEW_SESSION);
    await new Promise((resolve) => setTimeout(resolve, 0)); // let the replaced wave settle
    const lookup = lookupFor(coordinator);
    expect(lookup.hit && [...lookup.scores.keys()].sort()).toEqual(['act-1', 'act-2']);
    expect(answered.calls()).toBe(1);
  });

  it('a short continuation fills a coverage gap when nothing is in flight', async () => {
    const coordinator = new SessionPrincipleSelectionCoordinator({ now: () => 1_700_000_000_000 });
    // The corpus stays the whole set (it is the cache identity); only the scored subset moves.
    const { fetchImpl, calls } = makeMockDecisionsFetch(() => 0.8);
    const scheduleWithScoring = (scoringCandidates: readonly ActivatedPrinciple[], currentInstruction: string) =>
      coordinator.scheduleBackgroundRefresh({
        workspaceDir: REVIEW_WS,
        sessionId: REVIEW_SESSION,
        turnId: 'turn',
        currentInstruction,
        candidates: REVIEW_PRINCIPLES,
        scoringCandidates,
        model: TEST_MODEL,
        fetchImpl,
      });

    // Wave 1 anchors TOPIC_A and scores the first directive only.
    expect(scheduleWithScoring(REVIEW_PRINCIPLES.slice(0, 1), TOPIC_A)).toEqual({ scheduled: true, reason: 'cold_start' });
    await coordinator.flush(REVIEW_WS, REVIEW_SESSION);

    // Nothing in flight: "继续" with a newly placeable directive is rescored against the
    // remembered task. Old behavior: `short_continuation`, and the newcomer stayed withheld.
    expect(scheduleWithScoring(REVIEW_PRINCIPLES.slice(0, 2), '继续')).toEqual({ scheduled: true, reason: 'coverage_gap' });
    await coordinator.flush(REVIEW_WS, REVIEW_SESSION);

    expect(calls.map(instructionSentOn)).toEqual([TOPIC_A, TOPIC_A]);
    const covered = lookupFor(coordinator);
    expect(covered.hit && [...covered.scores.keys()].sort()).toEqual(['act-1', 'act-2']);
  });

  it('a continuation after a topic move re-scores that topic with the fuller set', async () => {
    const diagnostics: SessionSelectionDiagnostic[] = [];
    const coordinator = new SessionPrincipleSelectionCoordinator({
      now: () => 1_700_000_000_000,
      onDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
    });
    const schedule = (turnId: string, currentInstruction: string, fetchImpl: typeof fetch, scoringCandidates: readonly ActivatedPrinciple[]) =>
      coordinator.scheduleBackgroundRefresh({
        workspaceDir: REVIEW_WS,
        sessionId: REVIEW_SESSION,
        turnId,
        currentInstruction,
        candidates: REVIEW_PRINCIPLES,
        scoringCandidates,
        model: TEST_MODEL,
        fetchImpl,
      });
    const topicB = '把季度复盘邮件发给非技术高管';

    // A is cached, scored for the first directive only.
    const answered = makeScriptedDecisionsFetch(() => 'ok');
    expect(schedule('turn-a', TOPIC_A, answered.fetchImpl, REVIEW_PRINCIPLES.slice(0, 1))).toEqual({ scheduled: true, reason: 'cold_start' });
    await coordinator.flush(REVIEW_WS, REVIEW_SESSION);

    // The user turns to B; its wave stays in flight scoring two directives.
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const gated = makeScriptedDecisionsFetch(async (): Promise<ScriptedAnswer> => { await gate; return 'ok'; });
    expect(schedule('turn-b', topicB, gated.fetchImpl, REVIEW_PRINCIPLES.slice(0, 2))).toEqual({ scheduled: true, reason: 'topic_shift' });
    await Promise.resolve();
    expect(gated.calls()).toBe(1);

    // "继续" now points at B (the last substantive instruction). B's wave misses the third
    // directive, so it is replaced by a wave over the fuller set instead of piggybacked.
    const recorded = makeMockDecisionsFetch(() => 0.8);
    expect(schedule('turn-b2', '继续', recorded.fetchImpl, REVIEW_PRINCIPLES.slice(0, 3))).toEqual({ scheduled: true, reason: 'coverage_gap' });
    release();
    await coordinator.flush(REVIEW_WS, REVIEW_SESSION);
    await new Promise((resolve) => setTimeout(resolve, 0)); // let the replaced wave settle

    const afterB = lookupFor(coordinator);
    expect(afterB.hit && [...afterB.scores.keys()].sort()).toEqual(['act-1', 'act-2', 'act-3']);
    expect(afterB.hit && afterB.anchorTurnId).toBe('turn-b2');
    expect(diagnostics.some((diagnostic) => diagnostic.outcomeStatus === 'discarded_corpus_drift'
      && diagnostic.outcomeReason === 'aborted_by_newer_refresh')).toBe(true);
  });
});

describe('CodeRabbit third round on #3107 (2026-12-18)', () => {
  const lookupFor = (coordinator: SessionPrincipleSelectionCoordinator, corpus: readonly ActivatedPrinciple[] = REVIEW_PRINCIPLES) =>
    coordinator.getCachedScoresForTurn({
      workspaceDir: REVIEW_WS,
      sessionId: REVIEW_SESSION,
      corpusFingerprint: computePrincipleCorpusFingerprint(corpus),
    });
  const scheduleFor = (
    coordinator: SessionPrincipleSelectionCoordinator,
    turnId: string,
    currentInstruction: string,
    fetchImpl: typeof fetch,
    scoringCandidates: readonly ActivatedPrinciple[] = REVIEW_PRINCIPLES,
  ) =>
    coordinator.scheduleBackgroundRefresh({
      workspaceDir: REVIEW_WS,
      sessionId: REVIEW_SESSION,
      turnId,
      currentInstruction,
      candidates: REVIEW_PRINCIPLES,
      scoringCandidates,
      model: TEST_MODEL,
      fetchImpl,
    });

  it('a wave aborted after its last batch still reports the abort', async () => {
    const controller = new AbortController();
    const { fetchImpl, calls } = makeScriptedDecisionsFetch(() => {
      controller.abort();
      throw new Error('aborted in transport');
    });
    const outcome = await scoreCandidatesInBatches({
      candidates: makePrinciples(12),
      currentInstruction: TOPIC_A,
      model: TEST_MODEL,
      fetchImpl,
      signal: controller.signal,
    });
    // Old behavior: the transport code, because both cancelled-checks had already run.
    expect(outcome.status).toBe('degraded');
    expect(outcome.reason).toBe('aborted');
    expect(outcome.scores.size).toBe(0);
    expect(calls()).toBe(1);
  });

  it('a cancelled wave does not double-count insufficient-context batches', async () => {
    const controller = new AbortController();
    const inner = makeMockDecisionsFetch(() => 0.8, { insufficientOnBatch: 0 });
    let seen = 0;
    const fetchImpl: typeof fetch = vi.fn(async (_url, init) => {
      seen += 1;
      const response = await inner.fetchImpl(_url, init);
      // The race the finding describes: batch 2 answers while the host aborts.
      if (seen === 2) controller.abort();
      return response;
    });
    const outcome = await scoreCandidatesInBatches({
      candidates: makePrinciples(13),
      currentInstruction: TOPIC_A,
      model: TEST_MODEL,
      fetchImpl,
      signal: controller.signal,
      maxConcurrency: 1,
    });
    expect(outcome.status).toBe('degraded');
    expect(outcome.reason).toBe('aborted');
    expect(outcome.batchesTotal).toBe(2);
    expect(outcome.batchesSucceeded).toBe(0);
    // The insufficient batch is counted once, not twice.
    expect(outcome.insufficientContextBatches).toBe(1);
    expect(outcome.batchesFailed).toBe(1);
  });

  it('compares topics over the same bounded text on both sides', async () => {
    const coordinator = new SessionPrincipleSelectionCoordinator({ now: () => 1_700_000_000_000 });
    const { fetchImpl, calls } = makeScriptedDecisionsFetch(() => 'ok');
    // 6,000 chars of repeated 'alpha' fill the bounded instruction; a few distinct words ride
    // along at the tail. Old behavior: the anchor tokens covered only the head, so resubmitting
    // the SAME instruction read its tail as a topic shift.
    const long = `${'alpha '.repeat(1200)}extra words about something else entirely`;
    expect(scheduleFor(coordinator, 'turn-1', long, fetchImpl)).toEqual({ scheduled: true, reason: 'cold_start' });
    await coordinator.flush(REVIEW_WS, REVIEW_SESSION);
    expect(scheduleFor(coordinator, 'turn-2', long, fetchImpl)).toEqual({ scheduled: false, reason: 'same_topic_cached' });
    expect(calls()).toBe(1);
  });

  it('still checks candidate coverage when the topic is incomparable', async () => {
    const coordinator = new SessionPrincipleSelectionCoordinator({ now: () => 1_700_000_000_000 });
    const { fetchImpl, calls } = makeScriptedDecisionsFetch(() => 'ok');
    const arabic = 'مهمة بلا كلمات قابلة للمقارنة';
    // Old behavior: `topic_uncomparable` skipped the coverage check, so the newcomer stayed
    // withheld until the TTL.
    expect(scheduleFor(coordinator, 'turn-1', arabic, fetchImpl, REVIEW_PRINCIPLES.slice(0, 1))).toEqual({ scheduled: true, reason: 'cold_start' });
    await coordinator.flush(REVIEW_WS, REVIEW_SESSION);
    expect(scheduleFor(coordinator, 'turn-2', arabic, fetchImpl, REVIEW_PRINCIPLES.slice(0, 2))).toEqual({ scheduled: true, reason: 'coverage_gap' });
    await coordinator.flush(REVIEW_WS, REVIEW_SESSION);
    expect(calls()).toBe(2);
    const lookup = lookupFor(coordinator);
    expect(lookup.hit && [...lookup.scores.keys()].sort()).toEqual(['act-1', 'act-2']);
  });

  it('fills coverage from a partial entry only for candidates never attempted', async () => {
    let clock = 1_700_000_000_000;
    const coordinator = new SessionPrincipleSelectionCoordinator({ now: () => clock });
    const corpus = makePrinciples(26);
    // 2 batches; batch 2 fails, so wave 1 ends partial with batch 1's scores.
    const { fetchImpl, calls } = makeMockDecisionsFetch(() => 0.8, { httpErrorOnBatch: 1 });
    const scheduleWith = (scoringCandidates: readonly ActivatedPrinciple[]) => coordinator.scheduleBackgroundRefresh({
      workspaceDir: REVIEW_WS,
      sessionId: REVIEW_SESSION,
      turnId: 'turn',
      currentInstruction: TOPIC_A,
      candidates: corpus,
      scoringCandidates,
      model: TEST_MODEL,
      fetchImpl,
    });
    expect(scheduleWith(corpus.slice(0, 24))).toEqual({ scheduled: true, reason: 'cold_start' });
    await coordinator.flush(REVIEW_WS, REVIEW_SESSION);
    const partial = lookupFor(coordinator, corpus);
    expect(partial.hit && partial.status).toBe('partial');
    const afterFirst = calls.length;
    // A newcomer that was never attempted is a gap even on a partial entry; only the newcomer
    // is sent so failed candidates from batch 2 wait for `partialRetryMs` instead of re-firing early.
    expect(scheduleWith(corpus.slice(0, 25))).toEqual({ scheduled: true, reason: 'coverage_gap' });
    await coordinator.flush(REVIEW_WS, REVIEW_SESSION);
    const covered = lookupFor(coordinator, corpus);
    expect(covered.hit && covered.status).toBe('partial');
    expect(covered.hit && [...covered.scores.keys()].sort()).toEqual(
      [...corpus.slice(0, 12).map((p) => p.activationId), 'act-25'].sort(),
    );
    expect(scheduleWith(corpus.slice(0, 25))).toEqual({ scheduled: false, reason: 'same_topic_cached' });
    expect(calls.length).toBe(afterFirst + 1);
    // Once partialRetryMs elapses from the original partial failure, partial_retry re-scores the full set.
    clock += SESSION_SELECTION_DEFAULTS.partialRetryMs;
    expect(scheduleWith(corpus.slice(0, 25))).toEqual({ scheduled: true, reason: 'partial_retry' });
    await coordinator.flush(REVIEW_WS, REVIEW_SESSION);
    const retried = lookupFor(coordinator, corpus);
    expect(retried.hit && retried.status).toBe('ok');
    expect(retried.hit && [...retried.scores.keys()].sort()).toEqual(corpus.slice(0, 25).map((p) => p.activationId).sort());
  });

  it('remembers the substantive task even when no wave starts', async () => {
    let clock = 1_700_000_000_000;
    const coordinator = new SessionPrincipleSelectionCoordinator({ now: () => clock });
    const topicB = '把季度复盘邮件发给非技术高管';
    const answered = makeScriptedDecisionsFetch(() => 'ok');
    expect(scheduleFor(coordinator, 'turn-a', TOPIC_A, answered.fetchImpl)).toEqual({ scheduled: true, reason: 'cold_start' });
    await coordinator.flush(REVIEW_WS, REVIEW_SESSION);
    // Turn to B: substantive, stores B, starts a wave behind the gate.
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const gated = makeScriptedDecisionsFetch(async (): Promise<ScriptedAnswer> => { await gate; return 'ok'; });
    expect(scheduleFor(coordinator, 'turn-b', topicB, gated.fetchImpl)).toEqual({ scheduled: true, reason: 'topic_shift' });
    await Promise.resolve();
    // Back to A: cache hit cancels B's wave; the remembered task must go back to A.
    expect(scheduleFor(coordinator, 'turn-a2', TOPIC_A, answered.fetchImpl)).toEqual({ scheduled: false, reason: 'same_topic_cached' });
    release();
    await new Promise((resolve) => setTimeout(resolve, 0));
    // A's cache expires; "继续" must score against A, not B. Old behavior: against B.
    clock += SESSION_SELECTION_DEFAULTS.cacheTtlMs;
    const recorded = makeMockDecisionsFetch(() => 0.8);
    expect(scheduleFor(coordinator, 'turn-a3', '继续', recorded.fetchImpl)).toEqual({ scheduled: true, reason: 'ttl_expired' });
    await coordinator.flush(REVIEW_WS, REVIEW_SESSION);
    expect(recorded.calls.map(instructionSentOn)).toEqual([TOPIC_A]);
  });

  it('snapshots the candidate set so a mutated array cannot desynchronise the wave', async () => {
    const coordinator = new SessionPrincipleSelectionCoordinator({ now: () => 1_700_000_000_000 });
    const { fetchImpl, calls } = makeScriptedDecisionsFetch(() => 'ok');
    const mutable = REVIEW_PRINCIPLES.slice(0, 2);
    expect(scheduleFor(coordinator, 'turn-1', TOPIC_A, fetchImpl, mutable)).toEqual({ scheduled: true, reason: 'cold_start' });
    mutable.pop(); // the caller mutates its own array before the microtask starts
    // Same topic, fresh array with both: coalescing is now safe because the wave and the
    // coverage record come from the same snapshot. Old behavior: the record claimed both,
    // the request sent one, and the cache landed without the newcomer.
    expect(scheduleFor(coordinator, 'turn-2', TOPIC_A, fetchImpl, REVIEW_PRINCIPLES.slice(0, 2))).toEqual({ scheduled: false, reason: 'inflight_coalesced' });
    await coordinator.flush(REVIEW_WS, REVIEW_SESSION);
    await new Promise((resolve) => setTimeout(resolve, 0));
    const lookup = lookupFor(coordinator);
    expect(lookup.hit && [...lookup.scores.keys()].sort()).toEqual(['act-1', 'act-2']);
    expect(calls()).toBe(1);
  });

  it('keeps same-anchor scores when a coverage wave replaces the entry', async () => {
    const coordinator = new SessionPrincipleSelectionCoordinator({ now: () => 1_700_000_000_000 });
    const { fetchImpl, calls } = makeScriptedDecisionsFetch(() => 'ok');
    expect(scheduleFor(coordinator, 'turn-1', TOPIC_A, fetchImpl, REVIEW_PRINCIPLES.slice(0, 2))).toEqual({ scheduled: true, reason: 'cold_start' });
    await coordinator.flush(REVIEW_WS, REVIEW_SESSION);
    // A coverage wave for {act-1, act-3} must not drop the score of act-2, which it did not re-score.
    expect(scheduleFor(coordinator, 'turn-2', TOPIC_A, fetchImpl, REVIEW_PRINCIPLES.slice(0, 1).concat(REVIEW_PRINCIPLES.slice(2, 3)))).toEqual({ scheduled: true, reason: 'coverage_gap' });
    await coordinator.flush(REVIEW_WS, REVIEW_SESSION);
    const afterGap = lookupFor(coordinator);
    expect(afterGap.hit && [...afterGap.scores.keys()].sort()).toEqual(['act-1', 'act-2', 'act-3']);
    // Back to {act-1, act-2}: covered — no wave. Old behavior: a gap wave, again.
    expect(scheduleFor(coordinator, 'turn-3', TOPIC_A, fetchImpl, REVIEW_PRINCIPLES.slice(0, 2))).toEqual({ scheduled: false, reason: 'same_topic_cached' });
    expect(calls()).toBe(2);
  });

  it('unregisters before aborting so a re-scheduling transport is not deleted', async () => {
    const coordinator = new SessionPrincipleSelectionCoordinator({ now: () => 1_700_000_000_000 });
    const topicB = '把季度复盘邮件发给非技术高管';
    const topicC = '把发布 checklist 跑一遍并记录结果';
    const answered = makeScriptedDecisionsFetch(() => 'ok');
    expect(scheduleFor(coordinator, 'turn-a', TOPIC_A, answered.fetchImpl)).toEqual({ scheduled: true, reason: 'cold_start' });
    await coordinator.flush(REVIEW_WS, REVIEW_SESSION);
    // B in flight; its transport re-schedules C from inside the abort listener.
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const gated: typeof fetch = vi.fn(async (_url, init) => {
      const signal = init?.signal;
      if (signal !== undefined) {
        signal.addEventListener('abort', () => {
          scheduleFor(coordinator, 'turn-c', topicC, answered.fetchImpl);
        });
      }
      await gate;
      return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } });
    });
    expect(scheduleFor(coordinator, 'turn-b', topicB, gated)).toEqual({ scheduled: true, reason: 'topic_shift' });
    await Promise.resolve(); // B reaches its transport and attaches the listener
    // Returning to A cancels B; B's listener re-schedules C from inside abort().
    expect(scheduleFor(coordinator, 'turn-a2', TOPIC_A, answered.fetchImpl)).toEqual({ scheduled: false, reason: 'same_topic_cached' });
    // C is registered now; a shutdown must still see it.
    coordinator.abortAll();
    release();
    await new Promise((resolve) => setTimeout(resolve, 0));
    const lookup = lookupFor(coordinator);
    // Old behavior: the outer cancel deleted C instead of B, so abortAll() missed it and C committed.
    expect(lookup.hit && lookup.anchorTurnId).toBe('turn-a');
    expect(answered.calls()).toBe(1);
  });

  it('keeps attempt records for candidates a later wave did not retry', async () => {
    let clock = 1_700_000_000_000;
    const coordinator = new SessionPrincipleSelectionCoordinator({ now: () => clock });
    const corpus = makePrinciples(26);
    // Wave 1: 13 candidates → 2 batches; batch 2 fails → partial with batch 1's scores.
    const { fetchImpl, calls } = makeMockDecisionsFetch(() => 0.8, { httpErrorOnBatch: 1 });
    const scheduleWith = (scoringCandidates: readonly ActivatedPrinciple[]) => coordinator.scheduleBackgroundRefresh({
      workspaceDir: REVIEW_WS,
      sessionId: REVIEW_SESSION,
      turnId: 'turn',
      currentInstruction: TOPIC_A,
      candidates: corpus,
      scoringCandidates,
      model: TEST_MODEL,
      fetchImpl,
    });
    expect(scheduleWith(corpus.slice(0, 13))).toEqual({ scheduled: true, reason: 'cold_start' });
    await coordinator.flush(REVIEW_WS, REVIEW_SESSION);
    const partial = lookupFor(coordinator, corpus);
    expect(partial.hit && partial.status).toBe('partial');

    // The placeable set switches: drop the failed one, add one never attempted.
    const switched = corpus.slice(0, 12).concat(corpus.slice(13, 14));
    expect(scheduleWith(switched)).toEqual({ scheduled: true, reason: 'coverage_gap' });
    await coordinator.flush(REVIEW_WS, REVIEW_SESSION);
    const afterSwitch = lookupFor(coordinator, corpus);
    expect(afterSwitch.hit && [...afterSwitch.scores.keys()].sort()).toEqual(
      [...corpus.slice(0, 12).map((p) => p.activationId), 'act-14'].sort(),
    );
    const afterNoWave = calls.length;

    // Before any retry window the failed candidate keeps its attempt record: no wave re-fires
    // it every turn (old behavior: losing the record re-fired it on every turn).
    expect(scheduleWith(corpus.slice(0, 13).concat(corpus.slice(13, 14)))).toEqual({ scheduled: false, reason: 'same_topic_cached' });
    expect(scheduleWith(corpus.slice(0, 13).concat(corpus.slice(13, 14)))).toEqual({ scheduled: false, reason: 'same_topic_cached' });
    expect(calls.length).toBe(afterNoWave);
    // The cache expires; the next wave re-scores the full set, including the candidate that
    // had failed once.
    clock += SESSION_SELECTION_DEFAULTS.cacheTtlMs;
    expect(scheduleWith(corpus.slice(0, 13).concat(corpus.slice(13, 14)))).toEqual({ scheduled: true, reason: 'ttl_expired' });
    await coordinator.flush(REVIEW_WS, REVIEW_SESSION);
    const afterExpiry = lookupFor(coordinator, corpus);
    expect(afterExpiry.hit && [...afterExpiry.scores.keys()].sort()).toEqual(
      [...corpus.slice(0, 13).map((p) => p.activationId), 'act-14'].sort(),
    );
    expect(calls.length).toBe(afterNoWave + 2);
  });

  it('does not merge scores across instructions that only reorder their words', async () => {
    const coordinator = new SessionPrincipleSelectionCoordinator({ now: () => 1_700_000_000_000 });
    const { fetchImpl } = makeScriptedDecisionsFetch(() => 'ok');
    // Wave 1 anchors 'move billing data to archive' and scores {act-1, act-2}.
    expect(scheduleFor(coordinator, 'turn-1', 'move billing data to archive', fetchImpl, REVIEW_PRINCIPLES.slice(0, 2))).toEqual({ scheduled: true, reason: 'cold_start' });
    await coordinator.flush(REVIEW_WS, REVIEW_SESSION);
    // A reorder of the same words is a DIFFERENT task (different digest → topic_shift):
    // its wave must not inherit the first task's scores for directives it did not re-score.
    expect(scheduleFor(coordinator, 'turn-2', 'move archive data to billing', fetchImpl, REVIEW_PRINCIPLES.slice(0, 1).concat(REVIEW_PRINCIPLES.slice(2, 3)))).toEqual({ scheduled: true, reason: 'topic_shift' });
    await coordinator.flush(REVIEW_WS, REVIEW_SESSION);
    const after = lookupFor(coordinator);
    expect(after.hit && [...after.scores.keys()].sort()).toEqual(['act-1', 'act-3']);
  });

  it('does not merge scores across instructions with no comparable words', async () => {
    const coordinator = new SessionPrincipleSelectionCoordinator({ now: () => 1_700_000_000_000 });
    const { fetchImpl, calls } = makeScriptedDecisionsFetch(() => 'ok');
    // Two emoji-only instructions: neither has comparable tokens, so token sets are equal and
    // empty. Old behavior: that read as "the same anchor" and merged two different tasks.
    expect(scheduleFor(coordinator, 'turn-1', '🚀🚀', fetchImpl, REVIEW_PRINCIPLES.slice(0, 2))).toEqual({ scheduled: true, reason: 'cold_start' });
    await coordinator.flush(REVIEW_WS, REVIEW_SESSION);
    expect(scheduleFor(coordinator, 'turn-2', '🔷🔷', fetchImpl, REVIEW_PRINCIPLES.slice(0, 1).concat(REVIEW_PRINCIPLES.slice(2, 3)))).toEqual({ scheduled: true, reason: 'coverage_gap' });
    await coordinator.flush(REVIEW_WS, REVIEW_SESSION);
    const after = lookupFor(coordinator);
    expect(after.hit && [...after.scores.keys()].sort()).toEqual(['act-1', 'act-3']);
  });

  it('cancels a wave registered during a replacement abort instead of overwriting it', async () => {
    let clock = 1_700_000_000_000;
    const coordinator = new SessionPrincipleSelectionCoordinator({ now: () => clock });
    const topicB = '把季度复盘邮件发给非技术高管';
    const topicC = '把发布 checklist 跑一遍并记录结果';
    const topicD = '重构支付模块的并发队列并补充集成测试';
    const answered = makeScriptedDecisionsFetch(() => 'ok');
    const cFetch = makeScriptedDecisionsFetch(() => 'ok');
    const dFetch = makeScriptedDecisionsFetch(() => 'ok');
    expect(scheduleFor(coordinator, 'turn-a', TOPIC_A, answered.fetchImpl)).toEqual({ scheduled: true, reason: 'cold_start' });
    await coordinator.flush(REVIEW_WS, REVIEW_SESSION);

    // B in flight behind the gate; its transport re-schedules C from the abort listener.
    let releaseB!: () => void;
    const gateB = new Promise<void>((resolve) => { releaseB = resolve; });
    const bFetch: typeof fetch = vi.fn(async (_url, init) => {
      init?.signal?.addEventListener('abort', () => {
        scheduleFor(coordinator, 'turn-c', topicC, cFetch.fetchImpl);
      });
      await gateB;
      return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } });
    });
    expect(scheduleFor(coordinator, 'turn-b', topicB, bFetch)).toEqual({ scheduled: true, reason: 'topic_shift' });
    await Promise.resolve(); // B reaches its transport and attaches the listener

    // The cache expires; the diverged replacement cancels B, and B's listener registers C
    // during the abort. The replacement must cancel C too instead of overwriting it.
    clock += SESSION_SELECTION_DEFAULTS.cacheTtlMs;
    expect(scheduleFor(coordinator, 'turn-d', topicD, dFetch.fetchImpl)).toEqual({ scheduled: true, reason: 'ttl_expired' });
    releaseB();
    await coordinator.flush(REVIEW_WS, REVIEW_SESSION);
    await new Promise((resolve) => setTimeout(resolve, 0));

    // Old behavior: C kept its registration overwritten, kept running and committed on top.
    expect(cFetch.calls()).toBe(0);
    const lookup = lookupFor(coordinator);
    expect(lookup.hit && lookup.anchorTurnId).toBe('turn-d');
  });

  it('records the substantive task even when nothing is scoreable', async () => {
    let clock = 1_700_000_000_000;
    const coordinator = new SessionPrincipleSelectionCoordinator({ now: () => clock });
    const taskB = '把季度复盘邮件发给非技术高管';
    const answered = makeScriptedDecisionsFetch(() => 'ok');
    expect(scheduleFor(coordinator, 'turn-1', TOPIC_A, answered.fetchImpl)).toEqual({ scheduled: true, reason: 'cold_start' });
    await coordinator.flush(REVIEW_WS, REVIEW_SESSION);

    // Task B arrives with nothing scoreable: no wave, but the session still learns the task.
    expect(coordinator.scheduleBackgroundRefresh({
      workspaceDir: REVIEW_WS,
      sessionId: REVIEW_SESSION,
      turnId: 'turn-2',
      currentInstruction: taskB,
      candidates: REVIEW_PRINCIPLES,
      scoringCandidates: [],
      model: TEST_MODEL,
      fetchImpl: answered.fetchImpl,
    })).toEqual({ scheduled: false, reason: 'nothing_to_score' });

    // A's cache expires; the continuation must score against B, not the older task.
    // Old behavior: the anchor stayed on TOPIC_A.
    clock += SESSION_SELECTION_DEFAULTS.cacheTtlMs;
    const recorded = makeMockDecisionsFetch(() => 0.8);
    expect(scheduleFor(coordinator, 'turn-3', '继续', recorded.fetchImpl)).toEqual({ scheduled: true, reason: 'ttl_expired' });
    await coordinator.flush(REVIEW_WS, REVIEW_SESSION);
    expect(recorded.calls.map(instructionSentOn)).toEqual([taskB]);
  });

  it('returns degraded/aborted when signal is already aborted even with empty candidates', async () => {
    const controller = new AbortController();
    controller.abort();
    const outcome = await scoreCandidatesInBatches({
      candidates: [],
      currentInstruction: TOPIC_A,
      model: TEST_MODEL,
      signal: controller.signal,
    });
    expect(outcome.status).toBe('degraded');
    expect(outcome.reason).toBe('aborted');
    expect(outcome.batchesTotal).toBe(0);
  });

  it('cancels an in-flight wave for a different corpus when returning to the cached corpus on the same topic', async () => {
    const coordinator = new SessionPrincipleSelectionCoordinator({ now: () => 1_700_000_000_000 });
    const corpusA = REVIEW_PRINCIPLES.slice(0, 2);
    const corpusB = REVIEW_PRINCIPLES.slice(0, 3);
    const answered = makeScriptedDecisionsFetch(() => 'ok');
    expect(coordinator.scheduleBackgroundRefresh({
      workspaceDir: REVIEW_WS,
      sessionId: REVIEW_SESSION,
      turnId: 'turn-a1',
      currentInstruction: TOPIC_A,
      candidates: corpusA,
      model: TEST_MODEL,
      fetchImpl: answered.fetchImpl,
    })).toEqual({ scheduled: true, reason: 'cold_start' });
    await coordinator.flush(REVIEW_WS, REVIEW_SESSION);

    let releaseB!: () => void;
    const gateB = new Promise<void>((resolve) => { releaseB = resolve; });
    const gatedB = makeScriptedDecisionsFetch(async (): Promise<ScriptedAnswer> => { await gateB; return 'ok'; });
    expect(coordinator.scheduleBackgroundRefresh({
      workspaceDir: REVIEW_WS,
      sessionId: REVIEW_SESSION,
      turnId: 'turn-b',
      currentInstruction: TOPIC_A,
      candidates: corpusB,
      model: TEST_MODEL,
      fetchImpl: gatedB.fetchImpl,
    })).toEqual({ scheduled: true, reason: 'corpus_changed' });
    await Promise.resolve();

    // Return to corpusA on the same topic before B lands: B must be cancelled so it cannot overwrite A.
    expect(coordinator.scheduleBackgroundRefresh({
      workspaceDir: REVIEW_WS,
      sessionId: REVIEW_SESSION,
      turnId: 'turn-a2',
      currentInstruction: TOPIC_A,
      candidates: corpusA,
      model: TEST_MODEL,
      fetchImpl: answered.fetchImpl,
    })).toEqual({ scheduled: false, reason: 'same_topic_cached' });
    releaseB();
    await new Promise((resolve) => setTimeout(resolve, 0));

    const lookupA = lookupFor(coordinator, corpusA);
    expect(lookupA.hit && lookupA.anchorTurnId).toBe('turn-a1');
  });

  it('does not register a replacement wave if abortAll() is called synchronously inside the replaced wave abort listener', async () => {
    const coordinator = new SessionPrincipleSelectionCoordinator({ now: () => 1_700_000_000_000 });
    const topicB = '把季度复盘邮件发给非技术高管';
    const topicD = '重构支付模块的并发队列并补充集成测试';
    const dFetch = makeScriptedDecisionsFetch(() => 'ok');

    let releaseB!: () => void;
    const gateB = new Promise<void>((resolve) => { releaseB = resolve; });
    const bFetch: typeof fetch = vi.fn(async (_url, init) => {
      init?.signal?.addEventListener('abort', () => {
        coordinator.abortAll();
      });
      await gateB;
      return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } });
    });

    expect(scheduleFor(coordinator, 'turn-b', topicB, bFetch)).toEqual({ scheduled: true, reason: 'cold_start' });
    await Promise.resolve();

    expect(scheduleFor(coordinator, 'turn-d', topicD, dFetch.fetchImpl)).toEqual({ scheduled: false, reason: 'aborted_by_shutdown' });
    releaseB();
    await coordinator.flush(REVIEW_WS, REVIEW_SESSION);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(dFetch.calls()).toBe(0);
    expect(lookupFor(coordinator).hit).toBe(false);
  });

  it('keeps the winning replacement task anchor when a cancelled re-entrant wave ran during abort', async () => {
    let clock = 1_700_000_000_000;
    const coordinator = new SessionPrincipleSelectionCoordinator({ now: () => clock });
    const topicB = '把季度复盘邮件发给非技术高管';
    const topicC = '把发布 checklist 跑一遍并记录结果';
    const topicD = '重构支付模块的并发队列并补充集成测试';
    const cFetch = makeScriptedDecisionsFetch(() => 'ok');
    const dFetch = makeScriptedDecisionsFetch(() => 'ok');

    let releaseB!: () => void;
    const gateB = new Promise<void>((resolve) => { releaseB = resolve; });
    const bFetch: typeof fetch = vi.fn(async (_url, init) => {
      init?.signal?.addEventListener('abort', () => {
        scheduleFor(coordinator, 'turn-c', topicC, cFetch.fetchImpl);
      });
      await gateB;
      return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } });
    });

    expect(scheduleFor(coordinator, 'turn-b', topicB, bFetch)).toEqual({ scheduled: true, reason: 'cold_start' });
    await Promise.resolve();

    expect(scheduleFor(coordinator, 'turn-d', topicD, dFetch.fetchImpl)).toEqual({ scheduled: true, reason: 'cold_start' });
    releaseB();
    await coordinator.flush(REVIEW_WS, REVIEW_SESSION);
    await new Promise((resolve) => setTimeout(resolve, 0));

    // After D expires, a short continuation must score against D, not the cancelled re-entrant C.
    clock += SESSION_SELECTION_DEFAULTS.cacheTtlMs;
    const recorded = makeMockDecisionsFetch(() => 0.8);
    expect(scheduleFor(coordinator, 'turn-d2', '继续', recorded.fetchImpl)).toEqual({ scheduled: true, reason: 'ttl_expired' });
    await coordinator.flush(REVIEW_WS, REVIEW_SESSION);
    expect(recorded.calls.map(instructionSentOn)).toEqual([topicD]);
  });

  it('does not resurrect expired scores on a direct TTL refresh scoring a subset of candidates', async () => {
    let clock = 1_700_000_000_000;
    const coordinator = new SessionPrincipleSelectionCoordinator({ now: () => clock });
    const { fetchImpl } = makeScriptedDecisionsFetch(() => 'ok');
    expect(scheduleFor(coordinator, 'turn-1', TOPIC_A, fetchImpl, REVIEW_PRINCIPLES.slice(0, 2))).toEqual({ scheduled: true, reason: 'cold_start' });
    await coordinator.flush(REVIEW_WS, REVIEW_SESSION);

    // TTL expires; caller schedules directly without calling getCachedScoresForTurn first.
    clock += SESSION_SELECTION_DEFAULTS.cacheTtlMs;
    expect(scheduleFor(coordinator, 'turn-2', TOPIC_A, fetchImpl, REVIEW_PRINCIPLES.slice(0, 1))).toEqual({ scheduled: true, reason: 'ttl_expired' });
    await coordinator.flush(REVIEW_WS, REVIEW_SESSION);

    const lookup = lookupFor(coordinator);
    expect(lookup.hit && [...lookup.scores.keys()]).toEqual(['act-1']);
  });

  it('preserves partial status and partialRetryMs deadline across a coverage-gap commit when an earlier candidate remains unscored', async () => {
    let clock = 1_700_000_000_000;
    const coordinator = new SessionPrincipleSelectionCoordinator({ now: () => clock });
    const corpus = makePrinciples(26);
    const { fetchImpl } = makeMockDecisionsFetch(() => 0.8, { httpErrorOnBatch: 1 });
    const scheduleWith = (scoringCandidates: readonly ActivatedPrinciple[]) => coordinator.scheduleBackgroundRefresh({
      workspaceDir: REVIEW_WS,
      sessionId: REVIEW_SESSION,
      turnId: 'turn',
      currentInstruction: TOPIC_A,
      candidates: corpus,
      scoringCandidates,
      model: TEST_MODEL,
      fetchImpl,
    });
    // Wave 1 at t=0: act-1..12 succeed, act-13 fails -> partial since t=0.
    expect(scheduleWith(corpus.slice(0, 13))).toEqual({ scheduled: true, reason: 'cold_start' });
    await coordinator.flush(REVIEW_WS, REVIEW_SESSION);
    expect(lookupFor(coordinator, corpus)).toMatchObject({ hit: true, status: 'partial' });

    // At half partialRetryMs, score newcomer act-14 (succeeds). act-13 is still unscored, so
    // cache must stay partial and keep the original t=0 retry deadline.
    clock += Math.floor(SESSION_SELECTION_DEFAULTS.partialRetryMs / 2);
    expect(scheduleWith(corpus.slice(0, 12).concat(corpus.slice(13, 14)))).toEqual({ scheduled: true, reason: 'coverage_gap' });
    await coordinator.flush(REVIEW_WS, REVIEW_SESSION);
    const afterGap = lookupFor(coordinator, corpus);
    expect(afterGap.hit && afterGap.status).toBe('partial');

    // Advance the remaining half of partialRetryMs: partial_retry fires on the original schedule.
    clock += SESSION_SELECTION_DEFAULTS.partialRetryMs - Math.floor(SESSION_SELECTION_DEFAULTS.partialRetryMs / 2);
    expect(scheduleWith(corpus.slice(0, 14))).toEqual({ scheduled: true, reason: 'partial_retry' });
    await coordinator.flush(REVIEW_WS, REVIEW_SESSION);
    const afterRetry = lookupFor(coordinator, corpus);
    expect(afterRetry.hit && afterRetry.status).toBe('ok');
    expect(afterRetry.hit && afterRetry.scores.has('act-13')).toBe(true);
  });
});

describe('synchronous host session-selection deadline', () => {
  it('never waits for a contended SQLite cache write in a deadline-bound subprocess; an unlocked cache still persists', async () => {
    const workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-session-cache-deadline-'));
    const errors: string[] = [];
    const cacheStore = createSqliteSessionSelectionCacheStore({ onError: (operation) => { errors.push(operation); } });
    const coordinator = new SessionPrincipleSelectionCoordinator({ persistentCache: cacheStore });
    const corpus = makePrinciples(2);
    const { fetchImpl } = makeMockDecisionsFetch(() => 0.8);
    const request = {
      workspaceDir, turnId: 'turn-1', currentInstruction: 'Check database migration and recovery',
      candidates: corpus, model: TEST_MODEL, fetchImpl,
    };
    let lock: Database.Database | undefined;
    try {
      // Establish the actual schema and prove an uncontended bounded cache is durable.
      expect(coordinator.scheduleBackgroundRefresh({
        ...request, sessionId: 'seed', outerDeadlineAt: Date.now() + 4200,
      }).scheduled).toBe(true);
      await coordinator.flush(workspaceDir, 'seed');
      expect(cacheStore.read(workspaceDir, 'seed')?.status).toBe('ok');
      lock = new Database(resolveSessionSelectionCacheDbPath(workspaceDir));
      lock.exec('BEGIN IMMEDIATE');
      const startedAt = performance.now();
      expect(coordinator.scheduleBackgroundRefresh({
        ...request, sessionId: 'locked', outerDeadlineAt: Date.now() + 4200,
      }).scheduled).toBe(true);
      await coordinator.flush(workspaceDir, 'locked');
      // The previous default waits 1000ms on this real SQLite writer lock.
      expect(performance.now() - startedAt).toBeLessThan(650);
      expect(errors).toEqual(['write']);
      expect(cacheStore.read(workspaceDir, 'locked')).toBeUndefined();
      expect(coordinator.getCachedScoresForTurn({
        workspaceDir, sessionId: 'locked', corpusFingerprint: computePrincipleCorpusFingerprint(corpus),
      }).hit).toBe(true);
      lock.exec('ROLLBACK');
      expect(coordinator.scheduleBackgroundRefresh({
        ...request, sessionId: 'unlocked', outerDeadlineAt: Date.now() + 4200,
      }).scheduled).toBe(true);
      await coordinator.flush(workspaceDir, 'unlocked');
      expect(cacheStore.read(workspaceDir, 'unlocked')?.status).toBe('ok');
    } finally {
      coordinator.abortAll();
      lock?.close();
      fs.rmSync(workspaceDir, { recursive: true, force: true });
    }
  });

  it('bounds both hierarchical stages by one host deadline and never caches only coarse scores', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-24T10:00:00Z'));
    const corpus = makePrinciples(40);
    const coordinator = new SessionPrincipleSelectionCoordinator({ scorerBackend: 'local_llm' });
    const diagnostics: string[] = [];
    let fineRequests = 0;
    const fetchImpl: typeof fetch = vi.fn(async (_url, init) => {
      const request = JSON.parse(String(init?.body)) as { messages: { content: string }[] };
      const requestPayload = JSON.parse(request.messages[1]!.content) as { candidates: { ref: string; text: string }[] };
      if (requestPayload.candidates.some(c => c.text.startsWith('Principle #'))) fineRequests += 1;
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, 2900);
        init?.signal?.addEventListener('abort', () => {
          clearTimeout(timer);
          diagnostics.push('aborted');
          reject(new Error('mock request deadline'));
        }, { once: true });
      });
      const scores = Object.fromEntries(requestPayload.candidates.map(c => [c.ref, 0.9]));
      return new Response(JSON.stringify({
        choices: [{ message: { content: JSON.stringify({ insufficient_context: false, scores }) } }],
      }));
    });
    const request = {
      workspaceDir: '/deadline', sessionId: 'session-deadline', turnId: 'turn-1',
      currentInstruction: 'Verify the database migration and recovery protocol',
      candidates: corpus, model: { endpoint: 'http://127.0.0.1:11434/v1/chat/completions', model: 'synthetic', apiKeyEnv: '' },
      fetchImpl,
    };
    let wave: Promise<void> | undefined;
    try {
      expect(coordinator.scheduleBackgroundRefresh({ ...request, outerDeadlineAt: Date.now() + 4200 }).scheduled).toBe(true);
      let settled = false;
      wave = coordinator.flush(request.workspaceDir, request.sessionId).then(() => { settled = true; });
      await vi.advanceTimersByTimeAsync(2900);
      expect(fineRequests).toBeGreaterThan(0);
      expect(diagnostics).toHaveLength(0);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1300);
      expect(settled).toBe(true);
      expect(diagnostics.length).toBeGreaterThan(0);
      expect(coordinator.getCachedScoresForTurn({
        workspaceDir: request.workspaceDir, sessionId: request.sessionId,
        corpusFingerprint: computePrincipleCorpusFingerprint(corpus),
      }).hit).toBe(false);
    } finally {
      coordinator.abortAll();
      await wave;
      vi.useRealTimers();
    }
  });

  it('does not send expired refreshes and still accepts a later in-budget request', async () => {
    const coordinator = new SessionPrincipleSelectionCoordinator();
    const corpus = makePrinciples(2);
    const { fetchImpl, calls } = makeMockDecisionsFetch(() => 0.8);
    const request = {
      workspaceDir: '/deadline', sessionId: 'session-expired', turnId: 'turn-1',
      currentInstruction: 'Check the migration and persisted data', candidates: corpus,
      model: TEST_MODEL, fetchImpl,
    };
    expect(coordinator.scheduleBackgroundRefresh({ ...request, outerDeadlineAt: Date.now() - 1 }))
      .toEqual({ scheduled: false, reason: 'host_deadline_exceeded' });
    await coordinator.flush(request.workspaceDir, request.sessionId);
    expect(calls).toHaveLength(0);
    expect(coordinator.scheduleBackgroundRefresh({ ...request, outerDeadlineAt: Date.now() + 2000 }).scheduled).toBe(true);
    await coordinator.flush(request.workspaceDir, request.sessionId);
    expect(calls).toHaveLength(1);
    expect(coordinator.getCachedScoresForTurn({
      workspaceDir: request.workspaceDir, sessionId: request.sessionId,
      corpusFingerprint: computePrincipleCorpusFingerprint(corpus),
    })).toMatchObject({ hit: true, status: 'ok' });
    expect(coordinator.scheduleBackgroundRefresh({
      ...request, turnId: 'turn-2', currentInstruction: 'Write an independent customer-facing launch announcement',
      outerDeadlineAt: Date.now() - 1,
    })).toEqual({ scheduled: false, reason: 'host_deadline_exceeded' });
    await coordinator.flush(request.workspaceDir, request.sessionId);
    expect(calls).toHaveLength(1);
    expect(coordinator.getCachedScoresForTurn({
      workspaceDir: request.workspaceDir, sessionId: request.sessionId,
      corpusFingerprint: computePrincipleCorpusFingerprint(corpus),
    })).toMatchObject({ hit: true, status: 'ok' });
  });
});
