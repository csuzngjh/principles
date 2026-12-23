import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ActivatedPrinciple } from '@principles/core/runtime';
import {
  ADAPTIVE_DECISION_INSUFFICIENT_QUESTION,
  candidateQuestionId,
} from '../src/adaptive-decision-protocol.js';
import type { AdaptiveSelectionModel } from '../src/adaptive-selection.js';
import {
  buildPrincipleDomainCards,
  scoreCandidatesHierarchically,
} from '../src/hierarchical-principle-routing.js';
import {
  SessionPrincipleSelectionCoordinator,
  computePrincipleCorpusFingerprint,
  scoreCandidatesInBatches,
  type SessionSelectionDiagnostic,
} from '../src/session-async-principle-selection.js';
import {
  createSqliteSessionSelectionCacheStore,
  resolveSessionSelectionCacheDbPath,
} from '../src/session-selection-cache-store.js';

const TEST_API_KEY_ENV = 'PD_TEST_STEP2_DECISIONS_KEY';
const TEST_MODEL: AdaptiveSelectionModel = {
  endpoint: 'https://openrouter.ai/api/alpha/decisions',
  model: 'respan/span-02',
  apiKeyEnv: TEST_API_KEY_ENV,
  provider: 'Respan',
};

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeLargeDomainCorpus(count: number): ActivatedPrinciple[] {
  const domains = [
    'Git',
    'Database',
    'Security',
    'Frontend',
    'Testing',
    'Release',
    'Performance',
    'Billing',
    'Auth',
    'Observability',
    'Storage',
    'Networking',
    'API',
    'CLI',
    'Docs',
    'Build',
    'Containers',
    'Queues',
    'Caching',
    'Search',
  ];
  return Array.from({ length: count }, (_, i) => {
    const domain = domains[i % domains.length]!;
    const idx = i + 1;
    const padded = String(idx).padStart(4, '0');
    return {
      principleId: `p-${padded}`,
      identityKind: 'ledger_uuid',
      title: `${domain} Rule ${idx}`,
      text: `When working on ${domain} task #${idx}, verify invariant ${idx} before applying changes.`,
      applicability: [`[${domain}] Scenario ${idx}`],
      artifactId: `art-${padded}`,
      activationId: `act-${padded}`,
      artifactContentSha256: `sha-${padded}`,
      authority: 'owner',
    };
  });
}

function makeMockDecisionsFetch(
  scoreFn: (candidateText: string, callIndex: number) => number,
  options?: { httpErrorOnCall?: number; insufficientOnCall?: number },
): { fetchImpl: typeof fetch; callCount: () => number } {
  let calls = 0;
  const fetchImpl: typeof fetch = vi.fn(async (_url, init) => {
    const idx = calls;
    calls += 1;
    if (options?.httpErrorOnCall === idx) {
      return new Response('upstream error', { status: 500 });
    }
    const body = JSON.parse(String(init?.body ?? '{}')) as { state: string };
    const parsedState = JSON.parse(body.state) as { candidates: { ref: string; text: string }[] };
    const answers: Record<string, { type: 'noul'; noul: number }> = {
      [ADAPTIVE_DECISION_INSUFFICIENT_QUESTION]: {
        type: 'noul',
        noul: options?.insufficientOnCall === idx ? 0.92 : 0.05,
      },
    };
    for (const c of parsedState.candidates) {
      answers[candidateQuestionId(c.ref)] = {
        type: 'noul',
        noul: scoreFn(c.text, idx),
      };
    }
    return new Response(
      JSON.stringify({ model: TEST_MODEL.model, provider: TEST_MODEL.provider, answers }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  });
  return { fetchImpl, callCount: () => calls };
}

beforeEach(() => {
  process.env[TEST_API_KEY_ENV] = 'step2-test-key';
});

afterEach(() => {
  delete process.env[TEST_API_KEY_ENV];
  for (const dir of tempDirs.splice(0)) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* Windows SQLite handle drain */ }
  }
});

describe('Cross-process SQLite session selection cache (Codex/WorkBuddy subprocess survival)', () => {
  it('persists scores from Process A and serves hit_ok in a fresh Process B coordinator without re-calling Decisions', async () => {
    const workspaceDir = makeTempDir('pd-step2-sqlite-cache-');
    const corpus = makeLargeDomainCorpus(12);
    const fp = computePrincipleCorpusFingerprint(corpus);
    let clock = 1_700_000_000_000;

    const { fetchImpl, callCount } = makeMockDecisionsFetch((text) =>
      text.includes('Database task #2') ? 0.95 : 0.15,
    );

    // Process A (Turn 1): cold start → schedules background wave → writes SQLite cache.
    const processA = new SessionPrincipleSelectionCoordinator({
      now: () => clock,
      persistentCache: true,
    });
    expect(processA.getCachedScoresForTurn({ workspaceDir, sessionId: 'sess-1', corpusFingerprint: fp })).toEqual({
      hit: false,
      reason: 'cold_start',
    });
    expect(processA.scheduleBackgroundRefresh({
      workspaceDir,
      sessionId: 'sess-1',
      turnId: 'turn-1',
      currentInstruction: '帮我检查 Database Rule 2 的迁移脚本',
      candidates: corpus,
      model: TEST_MODEL,
      fetchImpl,
    })).toEqual({ scheduled: true, reason: 'cold_start' });
    await processA.flush(workspaceDir, 'sess-1');
    expect(callCount()).toBe(1);
    expect(fs.existsSync(resolveSessionSelectionCacheDbPath(workspaceDir))).toBe(true);

    // Process B (Turn 2, brand new coordinator instance simulating a fresh subprocess hook):
    // reads L2 SQLite cache → hit_ok with 0 new Decisions calls!
    clock += 2_000;
    const processB = new SessionPrincipleSelectionCoordinator({
      now: () => clock,
      persistentCache: true,
    });
    const lookupB = processB.getCachedScoresForTurn({
      workspaceDir,
      sessionId: 'sess-1',
      corpusFingerprint: fp,
    });
    expect(lookupB.hit).toBe(true);
    if (lookupB.hit) {
      expect(lookupB.status).toBe('ok');
      expect(lookupB.scores.get('act-0002')).toBe(0.95);
      expect(lookupB.scores.get('act-0001')).toBe(0.15);
    }
    // Short continuation on Process B does not trigger a new Decisions wave.
    expect(processB.scheduleBackgroundRefresh({
      workspaceDir,
      sessionId: 'sess-1',
      turnId: 'turn-2',
      currentInstruction: '继续',
      candidates: corpus,
      model: TEST_MODEL,
      fetchImpl,
    })).toEqual({ scheduled: false, reason: 'short_continuation' });
    expect(callCount()).toBe(1);
  });

  it('invalidates persisted SQLite entry on corpus drift and fails open on corrupted DB file', () => {
    const workspaceDir = makeTempDir('pd-step2-sqlite-corrupt-');
    const store = createSqliteSessionSelectionCacheStore();
    store.write({
      workspaceDir,
      sessionId: 'sess-2',
      record: {
        corpusFingerprint: 'fp-old',
        anchorInstructionDigest: 'digest-1',
        anchorTurnId: 'turn-1',
        scores: new Map([['act-1', 0.9]]),
        attemptedIds: new Set(['act-1']),
        updatedAt: 1_700_000_000_000,
        turnsServed: 0,
        status: 'ok',
      },
      maxSessions: 10,
    });

    const coordinator = new SessionPrincipleSelectionCoordinator({
      now: () => 1_700_000_001_000,
      persistentCache: store,
    });
    expect(coordinator.getCachedScoresForTurn({
      workspaceDir,
      sessionId: 'sess-2',
      corpusFingerprint: 'fp-new',
    })).toEqual({ hit: false, reason: 'corpus_changed' });
    expect(store.read(workspaceDir, 'sess-2')).toBeUndefined();

    // Corrupt file on disk → fail-open returns undefined without throwing.
    const dbPath = resolveSessionSelectionCacheDbPath(workspaceDir);
    fs.writeFileSync(dbPath, 'not a valid sqlite database', 'utf8');
    const errors: string[] = [];
    const guardedStore = createSqliteSessionSelectionCacheStore({
      onError: (op) => errors.push(op),
    });
    expect(guardedStore.read(workspaceDir, 'sess-2')).toBeUndefined();
    expect(errors).toContain('read');
  });
});

describe('Two-Stage Hierarchical Domain Routing (500–1000 principles, zero keywords, zero embeddings)', () => {
  it('partitions 500 principles into <= 24 Domain Cards and routes in <= 6 Decisions calls (vs 42 flat)', async () => {
    const corpus500 = makeLargeDomainCorpus(500);
    const cards = buildPrincipleDomainCards(corpus500);
    expect(cards.length).toBeLessThanOrEqual(24);
    expect(cards.reduce((sum, c) => sum + c.members.length, 0)).toBe(500);

    // Target: Database domain (25 principles) → Database Rule 42 scores 0.97 in Stage 2.
    const { fetchImpl, callCount } = makeMockDecisionsFetch((text) => {
      if (text.startsWith('Domain "Database')) return 0.91;
      if (text.startsWith('Domain "')) return 0.1;
      if (text.includes('Database task #42')) return 0.97;
      return 0.12;
    });

    const outcome = await scoreCandidatesHierarchically({
      candidates: corpus500,
      currentInstruction: '请检查 Database Rule 42 对应的数据库迁移事务隔离级别',
      model: TEST_MODEL,
      fetchImpl,
      maxConcurrency: 4,
      scoreFlat: scoreCandidatesInBatches,
    });

    expect(outcome.status).toBe('ok');
    expect(outcome.reason).toBe('scored_hierarchical');
    expect(outcome.routing?.mode).toBe('hierarchical');
    expect(outcome.routing?.domainCount).toBeLessThanOrEqual(24);
    expect(outcome.routing?.stage1Batches).toBeLessThanOrEqual(2);
    expect(outcome.routing?.stage2Batches).toBeLessThanOrEqual(4);
    expect(callCount()).toBeLessThanOrEqual(6);
    // All 500 principles have deterministic scores (selected domain fine-scored, pruned domains = 0).
    expect(outcome.scores.size).toBe(500);
    expect(outcome.scores.get('act-0042')).toBe(0.97);
    expect(outcome.scores.get('act-0001')).toBe(0);
  });

  it('bounds 1000 principles to <= 24 Domain Cards and <= 6 Decisions calls total', async () => {
    const corpus1000 = makeLargeDomainCorpus(1000);
    const { fetchImpl, callCount } = makeMockDecisionsFetch((text) => {
      if (text.startsWith('Domain "Security')) return 0.88;
      if (text.startsWith('Domain "')) return 0.08;
      if (text.includes('Security task #63')) return 0.94;
      return 0.1;
    });

    const outcome = await scoreCandidatesHierarchically({
      candidates: corpus1000,
      currentInstruction: '审计 Security Rule 63 相关的鉴权边界',
      model: TEST_MODEL,
      fetchImpl,
      maxConcurrency: 4,
      scoreFlat: scoreCandidatesInBatches,
    });

    expect(outcome.status).toBe('ok');
    expect(outcome.routing?.mode).toBe('hierarchical');
    expect(outcome.routing?.domainCount).toBeLessThanOrEqual(24);
    expect(callCount()).toBeLessThanOrEqual(6);
    expect(outcome.scores.get('act-0063')).toBe(0.94);
  });

  it('reports partial honestly when a Stage 1 coarse batch fails (EP-03 / rc-9)', async () => {
    const corpus500 = makeLargeDomainCorpus(500);
    // Stage 1 has 2 batches (24 cards); fail batch 1 (index 1).
    const { fetchImpl } = makeMockDecisionsFetch(
      (text) => (text.startsWith('Domain "') ? 0.1 : 0.2),
      { httpErrorOnCall: 1 },
    );

    const outcome = await scoreCandidatesHierarchically({
      candidates: corpus500,
      currentInstruction: '检查构建配置与发布脚本',
      model: TEST_MODEL,
      fetchImpl,
      maxConcurrency: 1,
      scoreFlat: scoreCandidatesInBatches,
    });

    expect(outcome.status).toBe('partial');
    expect(outcome.failureCodes).toContain('TRANSPORT_HTTP_ERROR');
    expect(outcome.scores.size).toBeLessThan(500);
  });

  it('integrates hierarchical routing into SessionPrincipleSelectionCoordinator diagnostics', async () => {
    const workspaceDir = makeTempDir('pd-step2-hier-coord-');
    const corpus80 = makeLargeDomainCorpus(80);
    const diagnostics: SessionSelectionDiagnostic[] = [];
    const { fetchImpl, callCount } = makeMockDecisionsFetch((text) => {
      if (text.startsWith('Domain "Git')) return 0.9;
      if (text.startsWith('Domain "')) return 0.1;
      if (text.includes('Git task #1,')) return 0.93;
      return 0.1;
    });

    const coordinator = new SessionPrincipleSelectionCoordinator({
      persistentCache: true,
      onDiagnostic: (d) => diagnostics.push(d),
    });
    expect(coordinator.scheduleBackgroundRefresh({
      workspaceDir,
      sessionId: 'sess-80',
      turnId: 'turn-1',
      currentInstruction: '检查 Git Rule 1 分支合并策略',
      candidates: corpus80,
      model: TEST_MODEL,
      fetchImpl,
    })).toEqual({ scheduled: true, reason: 'cold_start' });
    await coordinator.flush(workspaceDir, 'sess-80');

    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]?.outcomeStatus).toBe('ok');
    expect(diagnostics[0]?.routing?.mode).toBe('hierarchical');
    expect(callCount()).toBeLessThanOrEqual(4);
  });
});
