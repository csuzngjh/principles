import { describe, it, expect, beforeEach, vi } from 'vitest';
import * as path from 'path';
import * as os from 'os';
import {
  CorrectionCueLearner,
  loadCorrectionKeywordStore,
  saveCorrectionKeywordStore,
  _resetCorrectionCueCache,
  _resetCorrectionCueLearnerInstance,
} from '@principles/host-runtime';
import {
  CORRECTION_SEED_KEYWORDS,
  MAX_CORRECTION_KEYWORDS,
} from '@principles/core/runtime';

// ── Mock fs (hoisted — vi.mock runs before imports) ──────────────────────────

vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  return {
    // Primitives the P2-3 atomic writer needs (unique exclusive temp file):
    // openSync/closeSync stay MOCKED so no real file appears; constants and
    // the read-side helpers come from the real module.
    constants: actual.constants,
    mkdtempSync: vi.fn((prefix: string) => prefix + 'mock0'),
    rmdirSync: vi.fn(),
    existsSync: vi.fn(() => false),
    readFileSync: vi.fn(() => ''),
    writeFileSync: vi.fn(),
    renameSync: vi.fn(),
    mkdirSync: vi.fn(),
    openSync: vi.fn(() => 42),
    closeSync: vi.fn(),
    unlinkSync: vi.fn(),
    statSync: actual.statSync,
  };
});

import * as fs from 'fs';

// ── Helpers ──────────────────────────────────────────────────────────────────

function tempDir(): string {
  return path.join(os.tmpdir(), `correction-cue-test-${Date.now()}-${Math.random()}`);
}

// ── Test setup: reset module-level cache and singleton between tests ─────────

beforeEach(() => {
  vi.clearAllMocks();
  _resetCorrectionCueCache();
  _resetCorrectionCueLearnerInstance();
});

// ═══════════════════════════════════════════════════════════════════════════════
// CORR-01: Seed keywords
// ═══════════════════════════════════════════════════════════════════════════════

describe('CORR-01: Seed keywords', () => {
  it('should create store with 16 seed keywords on first load', () => {
    vi.mocked(fs.existsSync).mockReturnValue(false);
    const dir = tempDir();
    const store = loadCorrectionKeywordStore(dir);
    expect(store.keywords).toHaveLength(16);
    expect(store.version).toBe(1);
  });

  it('should set source=seed and non-empty addedAt for all seed keywords', () => {
    vi.mocked(fs.existsSync).mockReturnValue(false);
    const dir = tempDir();
    const store = loadCorrectionKeywordStore(dir);
    for (const kw of store.keywords) {
      expect(kw.source).toBe('seed');
      expect(kw.addedAt).not.toBe('');
      expect(kw.addedAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/);
    }
  });

  it('should have all 16 exact terms from CORRECTION_SEED_KEYWORDS', () => {
    vi.mocked(fs.existsSync).mockReturnValue(false);
    const dir = tempDir();
    const store = loadCorrectionKeywordStore(dir);
    const terms = store.keywords.map((k) => k.term);
    for (const seed of CORRECTION_SEED_KEYWORDS) {
      expect(terms).toContain(seed.term);
    }
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// CORR-03: Atomic write
// ═══════════════════════════════════════════════════════════════════════════════

describe('CORR-03: Atomic write', () => {
  it('should write to .tmp file before rename', () => {
    vi.mocked(fs.existsSync).mockReturnValue(true);
    vi.mocked(fs.readFileSync).mockReturnValue(
      JSON.stringify({ keywords: CORRECTION_SEED_KEYWORDS.map((k) => ({ ...k, addedAt: '2026-01-01T00:00:00Z' })), version: 1 })
    );

    const dir = tempDir();
    const store = {
      keywords: CORRECTION_SEED_KEYWORDS.map((k) => ({ ...k, addedAt: '2026-01-01T00:00:00Z' })),
      version: 1,
      lastOptimizedAt: '2026-01-01T00:00:00Z',
    };
    saveCorrectionKeywordStore(dir, store);

    // P2-3: the temp file lives in a private mkdtemp staging dir next to
    // the target and is created exclusively.
    const openCall = vi.mocked(fs.openSync).mock.calls[0]!;
    const tmpPath = openCall[0] as string;
    expect(tmpPath).toMatch(/\.tmp$/);
    expect(tmpPath).toContain('.staging.');
    expect(openCall[1] as number).toBe(fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL);
    // The data write went to the temp fd, not a predictable path.
    const writeCall = vi.mocked(fs.writeFileSync).mock.calls[0]!;
    expect(writeCall[0]).toBe(42);
  });

  it('should rename from tmp path to final path after write', () => {
    vi.mocked(fs.existsSync).mockReturnValue(true);
    vi.mocked(fs.readFileSync).mockReturnValue(
      JSON.stringify({ keywords: CORRECTION_SEED_KEYWORDS.map((k) => ({ ...k, addedAt: '2026-01-01T00:00:00Z' })), version: 1 })
    );

    const dir = tempDir();
    const store = {
      keywords: CORRECTION_SEED_KEYWORDS.map((k) => ({ ...k, addedAt: '2026-01-01T00:00:00Z' })),
      version: 1,
      lastOptimizedAt: '2026-01-01T00:00:00Z',
    };
    saveCorrectionKeywordStore(dir, store);

    const renameCalls = vi.mocked(fs.renameSync).mock.calls;
    expect(renameCalls).toHaveLength(1);
    const [from, to] = renameCalls[0];
    expect(from).toMatch(/\.tmp$/);
    expect(to).not.toMatch(/\.tmp$/);
  });

  it('should call mkdirSync with recursive:true before writing', () => {
    vi.mocked(fs.existsSync).mockReturnValue(true);
    vi.mocked(fs.readFileSync).mockReturnValue(
      JSON.stringify({ keywords: CORRECTION_SEED_KEYWORDS.map((k) => ({ ...k, addedAt: '2026-01-01T00:00:00Z' })), version: 1 })
    );

    const dir = tempDir();
    const store = {
      keywords: CORRECTION_SEED_KEYWORDS.map((k) => ({ ...k, addedAt: '2026-01-01T00:00:00Z' })),
      version: 1,
      lastOptimizedAt: '2026-01-01T00:00:00Z',
    };
    saveCorrectionKeywordStore(dir, store);

    expect(vi.mocked(fs.mkdirSync)).toHaveBeenCalledWith(dir, { recursive: true });
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// CORR-04: Cache invalidation
// ═══════════════════════════════════════════════════════════════════════════════

describe('CORR-04: Cache invalidation', () => {
  it('should invalidate cache after save so next load re-reads from disk', () => {
    vi.mocked(fs.existsSync).mockReturnValue(true);
    vi.mocked(fs.readFileSync).mockReturnValue(
      JSON.stringify({
        keywords: CORRECTION_SEED_KEYWORDS.map((k) => ({ ...k, addedAt: '2026-01-01T00:00:00Z' })),
        version: 1,
      })
    );

    const dir = tempDir();
    loadCorrectionKeywordStore(dir);
    expect(vi.mocked(fs.readFileSync)).toHaveBeenCalled();

    const store = loadCorrectionKeywordStore(dir);
    saveCorrectionKeywordStore(dir, store);

    // After save, cache is null — next load must re-read. Verify by changing
    // the mock return and confirming the new data is picked up.
    vi.mocked(fs.readFileSync).mockClear();
    vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify({ keywords: [], version: 1 }));

    const store2 = loadCorrectionKeywordStore(dir);
    expect(vi.mocked(fs.readFileSync)).toHaveBeenCalled();
    expect(store2.keywords).toHaveLength(0); // proves re-read happened
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// CORR-05: 200-term limit
// ═══════════════════════════════════════════════════════════════════════════════

describe('CORR-05: 200-term limit', () => {
  it('should throw when adding keyword beyond 200 terms', () => {
    const keywords = Array.from({ length: 200 }, (_, i) => ({
      term: `keyword-${i}`,
      weight: 0.5,
      source: 'seed' as const,
      addedAt: '2026-01-01T00:00:00Z',
    }));
    vi.mocked(fs.existsSync).mockReturnValue(true);
    vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify({ keywords, version: 1 }));

    const dir = tempDir();
    const learner = new CorrectionCueLearner(dir);
    expect(learner.getStore().keywords).toHaveLength(200);

    expect(() => learner.add({ term: 'new-keyword', weight: 0.5, source: 'user' })).toThrow(
      'Correction keyword store limit reached (200 terms)'
    );
  });

  it('should allow add when at 199 terms', () => {
    const keywords = Array.from({ length: 199 }, (_, i) => ({
      term: `keyword-${i}`,
      weight: 0.5,
      source: 'seed' as const,
      addedAt: '2026-01-01T00:00:00Z',
    }));
    vi.mocked(fs.existsSync).mockReturnValue(true);
    vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify({ keywords, version: 1 }));

    const dir = tempDir();
    const learner = new CorrectionCueLearner(dir);
    expect(learner.getStore().keywords).toHaveLength(199);

    expect(() => learner.add({ term: 'new-keyword', weight: 0.5, source: 'user' })).not.toThrow();
  });

  it('should not modify store when add fails due to limit', () => {
    const keywords = Array.from({ length: 200 }, (_, i) => ({
      term: `keyword-${i}`,
      weight: 0.5,
      source: 'seed' as const,
      addedAt: '2026-01-01T00:00:00Z',
    }));
    vi.mocked(fs.existsSync).mockReturnValue(true);
    vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify({ keywords, version: 1 }));

    const dir = tempDir();
    const learner = new CorrectionCueLearner(dir);
    try {
      learner.add({ term: 'new-keyword', weight: 0.5, source: 'user' });
    } catch {
      // expected
    }

    expect(learner.getStore().keywords).toHaveLength(200);
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// PRI-9xx: cap is a budget, not a freeze — least valuable learned term is evicted
// ═══════════════════════════════════════════════════════════════════════════════

describe('CORR-05b: cap refuses additions without automatic retirement', () => {
  const kw = (over: Partial<{ term: string; weight: number; source: 'seed' | 'llm' | 'user'; addedAt: string; truePositiveCount: number; falsePositiveCount: number }>) => ({
    term: 't',
    weight: 0.5,
    source: 'llm' as const,
    addedAt: '2026-01-01T00:00:00Z',
    ...over,
  });

  function fillStore(entries: ReturnType<typeof kw>[]) {
    vi.mocked(fs.existsSync).mockReturnValue(true);
    vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify({ keywords: entries, version: 1 }));
  }

  function atCap(extra: number): ReturnType<typeof kw>[] {
    return Array.from({ length: MAX_CORRECTION_KEYWORDS - extra }, (_, i) => kw({ term: `fill-${i}` }));
  }

  it.each([
    [200, 'llm'], [201, 'llm'], [205, 'seed'], [372, 'llm'], [372, 'user'],
  ] as const)('rejects ADD at %i terms (%s) without writes or eviction', (count, source) => {
    fillStore(Array.from({ length: count }, (_, i) => kw({ term: `fill-${i}`, source })));
    const learner = new CorrectionCueLearner(tempDir());
    const before = structuredClone(learner.getStore());
    for (let i = 0; i < 5; i++) {
      expect(() => learner.add({ term: `new-${i}`, weight: 0.5, source: 'llm' })).toThrow('Correction keyword store limit reached (200 terms)');
      expect(learner.getStore()).toEqual(before);
    }
    expect(vi.mocked(fs.writeFileSync)).not.toHaveBeenCalled();
  });

  it('preserves all historical tiers, weights, timestamps and Owner terms in a mixed full store', () => {
    fillStore([
      ...atCap(5),
      kw({ term: 'noise', weight: 0.4, falsePositiveCount: 3 }),
      kw({ term: 'silent', weight: 0.2, addedAt: '2026-09-01T00:00:00Z' }),
      kw({ term: 'useful', truePositiveCount: 5 }),
      kw({ term: 'seed-term', source: 'seed', weight: 0.1 }),
      kw({ term: 'owner-term', source: 'user', weight: 0.1 }),
    ]);
    const learner = new CorrectionCueLearner(tempDir());
    const before = structuredClone(learner.getStore());
    expect(() => learner.add({ term: 'replacement', weight: 0.5, source: 'llm' })).toThrow();
    expect(learner.getStore()).toEqual(before);
    expect(vi.mocked(fs.writeFileSync)).not.toHaveBeenCalled();
  });

  it.each([200, 201, 205, 372])('only explicit removal creates room in a %i term store', count => {
    fillStore([
      ...Array.from({ length: count - 1 }, (_, i) => kw({ term: `owner-${i}`, source: 'user' })),
      kw({ term: 'one-llm', truePositiveCount: 5 }),
    ]);
    const learner = new CorrectionCueLearner(tempDir());
    const before = structuredClone(learner.getStore());
    expect(() => learner.add({ term: 'replacement', weight: 0.5, source: 'llm' })).toThrow();
    expect(learner.getStore()).toEqual(before);
    expect(learner.remove('one-llm')).toBe(true);
    for (let i = 0; learner.getStore().keywords.length >= MAX_CORRECTION_KEYWORDS; i++) {
      expect(learner.remove(`owner-${i}`)).toBe(true);
    }
    expect(learner.add({ term: 'replacement', weight: 0.5, source: 'llm' })).toEqual([]);
    expect(learner.getStore().keywords).toHaveLength(MAX_CORRECTION_KEYWORDS);
    expect(learner.find('replacement')?.source).toBe('llm');
  });

  it('allows ADD at 199 without replacing any existing cue', () => {
    fillStore(Array.from({ length: 199 }, (_, i) => kw({ term: `fill-${i}` })));
    const learner = new CorrectionCueLearner(tempDir());
    const before = structuredClone(learner.getStore().keywords);
    expect(learner.add({ term: 'new', weight: 0.5, source: 'llm' })).toEqual([]);
    expect(learner.getStore().keywords.slice(0, 199)).toEqual(before);
    expect(learner.getStore().keywords).toHaveLength(MAX_CORRECTION_KEYWORDS);
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// PRI-9xx: term identity rule is shared by every mutation (EP-07 rc-7 class)
// ═══════════════════════════════════════════════════════════════════════════════

describe('CORR-06: one term-identity rule for read and write', () => {
  beforeEach(() => {
    vi.mocked(fs.existsSync).mockReturnValue(true);
    vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify({
      keywords: [{ term: '搞错了', weight: 0.5, source: 'llm', addedAt: '2026-01-01T00:00:00Z' }],
      version: 1,
    }));
  });

  it('resolves surrounding whitespace and case, which ADD already trimmed but UPDATE/REMOVE did not', () => {
    const learner = new CorrectionCueLearner(tempDir());
    expect(learner.updateWeight('  搞错了 ', 0.8)).toBe(true);
    expect(learner.getStore().keywords[0].weight).toBe(0.8);
    expect(learner.remove('\t搞错了\n')).toBe(true);
    expect(learner.getStore().keywords).toHaveLength(0);
  });

  it('reports a miss as false instead of throwing, so the caller can log a reason', () => {
    const learner = new CorrectionCueLearner(tempDir());
    expect(learner.updateWeight('优化来优化去', 0.8)).toBe(false);
    expect(learner.remove('优化来优化去')).toBe(false);
    expect(learner.find('不存在')).toBeUndefined();
    expect(learner.find('  搞错了 ')).toMatchObject({ term: '搞错了' });
  });

  it('preserves historical counts across explicit edits and exposes no legacy feedback writer', () => {
    vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify({
      keywords: [{ term: '搞错了', weight: 0.5, source: 'llm', addedAt: '2026-01-01T00:00:00Z', truePositiveCount: 2, falsePositiveCount: 3 }],
      version: 1,
    }));
    const learner = new CorrectionCueLearner(tempDir());
    expect(learner.updateWeight(' 搞错了 ', 0.7)).toBe(true);
    expect(learner.find('搞错了')).toMatchObject({ weight: 0.7, truePositiveCount: 2, falsePositiveCount: 3 });
    expect(learner).not.toHaveProperty('recordTruePositive');
    expect(learner).not.toHaveProperty('recordFalsePositive');
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// PRI-9xx: store cache is keyed by stateDir (EP-07 / ERR-092 class)
// ═══════════════════════════════════════════════════════════════════════════════

describe('CORR-07: per-stateDir cache — one workspace must not flush another store', () => {
  it('loads and keeps distinct stores for distinct stateDirs in one process', () => {
    vi.mocked(fs.existsSync).mockReturnValue(true);
    vi.mocked(fs.readFileSync).mockImplementation((p: any) => {
      const dir = String(p);
      const term = dir.includes('ws-a') ? 'from-a' : 'from-b';
      return JSON.stringify({ keywords: [{ term, weight: 0.5, source: 'llm', addedAt: '2026-01-01T00:00:00Z' }], version: 1 });
    });

    const dirA = path.join(os.tmpdir(), 'ws-a-state');
    const dirB = path.join(os.tmpdir(), 'ws-b-state');

    const a = CorrectionCueLearner.get(dirA);
    const b = CorrectionCueLearner.get(dirB);

    expect(a.getStore().keywords[0].term).toBe('from-a');
    // 旧实现的模块级单槽缓存会把 A 的词库交给 B，随后 B 的 flush 覆写 B 的文件
    expect(b.getStore().keywords[0].term).toBe('from-b');
    expect(a).not.toBe(b);
  });

  it('writes each workspace store to its own file', () => {
    vi.mocked(fs.existsSync).mockReturnValue(true);
    vi.mocked(fs.readFileSync).mockImplementation((p: any) => JSON.stringify({
      keywords: [{ term: String(p).includes('ws-a') ? 'from-a' : 'from-b', weight: 0.5, source: 'llm', addedAt: '2026-01-01T00:00:00Z' }],
      version: 1,
    }));
    const dirA = path.join(os.tmpdir(), 'ws-a-write');
    const dirB = path.join(os.tmpdir(), 'ws-b-write');

    CorrectionCueLearner.get(dirA).updateWeight('from-a', 0.7);
    CorrectionCueLearner.get(dirB).updateWeight('from-b', 0.7);

    // P2-3: writes go through an exclusive temp FD — the TARGET path is now
    // visible on the openSync call, not the writeFileSync call.
    const opened = vi.mocked(fs.openSync).mock.calls.map(c => String(c[0]));
    expect(opened.some(p => p.startsWith(dirA))).toBe(true);
    expect(opened.some(p => p.startsWith(dirB))).toBe(true);
  });
});


// ═══════════════════════════════════════════════════════════════════════════════
// CORR-08: Read-side validation (rc-1/rc-2) — the file is untrusted JSON
// ═══════════════════════════════════════════════════════════════════════════════

describe('CORR-08: store is validated on read, never blind-cast', () => {
  function readStore(json: string) {
    vi.mocked(fs.existsSync).mockReturnValue(true);
    vi.mocked(fs.readFileSync).mockReturnValue(json);
    return loadCorrectionKeywordStore(tempDir());
  }

  it('drops unusable rows, keeps the rest, and repairs a missing addedAt', () => {
    const store = readStore(
      JSON.stringify({
        keywords: [
          { term: '又错了', weight: 0.5, source: 'llm', addedAt: '2026-01-01T00:00:00Z' },
          { term: 42, weight: 0.5, source: 'llm', addedAt: '2026-01-01T00:00:00Z' },
          { term: '瞎写', weight: 0.5, source: 'guess', addedAt: '2026-01-01T00:00:00Z' },
          { term: '漏了时间', weight: 0.5, source: 'llm' },
        ],
        version: 1,
        lastOptimizedAt: '2026-01-01T00:00:00Z',
      }),
    );
    expect(store.keywords.map((k) => k.term)).toEqual(['又错了', '漏了时间']);
    expect(store.keywords[1]?.addedAt).toBe('');
  });

  it('rejects an out-of-range weight, which would otherwise open the high-certainty path', () => {
    // weight drives precisionFor() for seed/user terms in host-runtime; a
    // corrupt 1e9 must not be trusted just because it is a finite number.
    for (const weight of [1e9, -5, '0.5', Number.NaN]) {
      const store = readStore(
        JSON.stringify({
          keywords: [{ term: '又错了', weight, source: 'seed', addedAt: '2026-01-01T00:00:00Z' }],
          version: 1,
          lastOptimizedAt: '2026-01-01T00:00:00Z',
        }),
      );
      expect(store.keywords).toHaveLength(0);
    }
  });

  it('keeps a valid static cue while discarding a tampered historical count', () => {
    const store = readStore(
      JSON.stringify({
        keywords: [
          {
            term: '又错了', weight: 0.5, source: 'llm', addedAt: '2026-01-01T00:00:00Z',
            truePositiveCount: 3.1,
          },
        ],
        version: 1,
        lastOptimizedAt: '2026-01-01T00:00:00Z',
      }),
    );
    expect(store.keywords).toHaveLength(1);
    expect(store.keywords[0]).toMatchObject({ term: '又错了', weight: 0.5 });
    expect(store.keywords[0].truePositiveCount).toBeUndefined();
  });

  it('falls back to the seed store when keywords is not an array', () => {
    const store = readStore(JSON.stringify({ keywords: {}, version: 1, lastOptimizedAt: 'x' }));
    expect(store.keywords).toHaveLength(CORRECTION_SEED_KEYWORDS.length);
    expect(vi.mocked(fs.writeFileSync).mock.calls.length).toBeGreaterThan(0);
  });

  it('keeps the persisted version and lastOptimizedAt instead of inventing them', () => {
    const store = readStore(
      JSON.stringify({
        keywords: [
          { term: '又错了', weight: 0.5, source: 'llm', addedAt: '2026-01-01T00:00:00Z' },
        ],
        version: 7,
        lastOptimizedAt: '2026-05-01T00:00:00Z',
      }),
    );
    expect(store.version).toBe(7);
    expect(store.lastOptimizedAt).toBe('2026-05-01T00:00:00Z');
  });

  it('replaces an unparseable file with the seed store and says which stage failed', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const store = readStore('{ "keywords": [ ');
    expect(store.keywords).toHaveLength(CORRECTION_SEED_KEYWORDS.length);
    expect(warn.mock.calls.map((c) => String(c[0])).join(' | ')).toContain('cannot parse');
    warn.mockRestore();
  });

  it('exposes the re-stamped optimization time through the instance', () => {
    const dir = tempDir();
    vi.mocked(fs.existsSync).mockReturnValue(false);
    const learner = CorrectionCueLearner.get(dir);
    expect(learner.getLastOptimizedAt()).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it('round-trips a store written by this module', () => {
    const dir = tempDir();
    vi.mocked(fs.existsSync).mockReturnValue(false);
    const written = CorrectionCueLearner.get(dir);
    written.add({ term: '又来', weight: 0.5, source: 'llm' });

    const serialized = JSON.parse(String(vi.mocked(fs.writeFileSync).mock.calls.at(-1)?.[1]));
    vi.mocked(fs.existsSync).mockReturnValue(true);
    vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify(serialized));
    _resetCorrectionCueCache();
    _resetCorrectionCueLearnerInstance();

    const reloaded = loadCorrectionKeywordStore(dir);
    expect(reloaded.keywords.map((k) => k.term)).toContain('又来');
    expect(reloaded.keywords).toHaveLength(serialized.keywords.length);
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// CORR-11: Detection semantics
// ═══════════════════════════════════════════════════════════════════════════════
//
// PRI-812: CorrectionCueLearner.match() removed (ghost second detector, zero
// production callers). Canonical detection is the shared keyword store →
// collectSync path; its behavior is covered by the @principles/core
// signal-collector tests, the host-runtime governance-signal-admission tests,
// and the plugin's signal-collector-host / signal-keyword-store tests.

describe('CORR-11: Store limits contract', () => {
  it('should export MAX_CORRECTION_KEYWORDS = 200', () => {
    expect(MAX_CORRECTION_KEYWORDS).toBe(200);
  });
});
