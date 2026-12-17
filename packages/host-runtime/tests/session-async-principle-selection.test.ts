import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  selectPromptDirectivesByTier,
  type ActivatedPrinciple,
} from '@principles/core/runtime';
import {
  ADAPTIVE_DECISION_INSUFFICIENT_QUESTION,
  candidateQuestionId,
} from '../src/adaptive-decision-protocol.js';
import {
  SessionPrincipleSelectionCoordinator,
  computePrincipleCorpusFingerprint,
  scoreCandidatesInBatches,
  shouldRefreshSessionSelection,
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

describe('SessionPrincipleSelectionCoordinator + selectPromptDirectivesByTier integration', () => {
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
    const costs = new Map(principles.map((p) => [p.activationId, 400]));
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

    const tier1Result = selectPromptDirectivesByTier({
      candidates: principles,
      budgetChars: 2000, // base 1000 + 2 items (800) = 1800 < 3400 total
      baseChars: 1000,
      blockCharsByActivationId: costs,
      alwaysOnPrincipleIds: new Set(['p-1']),
    });
    expect(tier1Result.mode).toBe('fallback_scan');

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

    const tier2Result = selectPromptDirectivesByTier({
      candidates: principles,
      budgetChars: 2000,
      baseChars: 1000,
      blockCharsByActivationId: costs,
      alwaysOnPrincipleIds: new Set(['p-1']),
      relevanceScores: lookup2.scores,
    });
    expect(tier2Result.mode).toBe('scored_tiered');
    // Always-on p-1 + high-relevance p-5 (0.94); low-score principles withheld.
    expect(tier2Result.included.map((p) => p.principleId)).toEqual(['p-1', 'p-5']);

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
