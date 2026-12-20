import { describe, expect, it } from 'vitest';
import { CORRECTION_CUE_TARGET_ID, detectCueCandidates, scanKeywords } from '../keyword-stage.js';
import { collectSync, mapLlmResultToOutput } from '../signal-collector.js';
import {
  SignalCollectorOutputSchema,
  type CueMatch,
  type CueTargetInput,
  type CueTermInput,
  type SignalCollectorConfig,
  type UnifiedKeywordStore,
} from '../types.js';

/**
 * SPEC-PD-ADAPTIVE-CUE-ENGINE-001 §3.1 / §3.3 (phase 2A)，§6.2.2 切换（phase 2C）后重新钉住：
 * 同一次匹配同时产出路由结果与候选归因。路由现在是 candidate-only——每个有效
 * 命中都是 ambiguous 确认候选；关键词路径不可能产生 STRONG（它只来自
 * mapLlmResultToOutput）。下面的显式用例是 2A 验收清单——嵌套、非重叠多词、
 * 重复、引号、混合语言、空输入——加上 §3.3 的合成第二场景（同一匹配路径上
 * 的两个有效目标 A / B）。
 */

const CONFIG: SignalCollectorConfig = {
  enableLlmStage: true,
  llmTimeoutMs: 0,
  promptTemplate: '',
  strongPainScore: 70,
  strongRateLimitPerHour: 5,
};
const FIXED_TS = '2026-12-19T00:00:00.000Z';

type Precision = 'high' | 'ambiguous';

function makeStore(version: number, entries: readonly (readonly [string, Precision])[]): UnifiedKeywordStore {
  const terms: UnifiedKeywordStore['terms'] = {};
  for (const [term, precision] of entries) {
    terms[term] = { term, weight: precision === 'high' ? 0.9 : 0.5, precision, source: 'seed' };
  }
  return { version, terms };
}

/** The production target, described with the test's own words (no second matcher). */
function correctionTarget(store: UnifiedKeywordStore): CueTargetInput {
  return {
    targetId: CORRECTION_CUE_TARGET_ID,
    terms: Object.values(store.terms).map((kw) => ({ cueId: kw.term, term: kw.term, precision: kw.precision })),
  };
}

function detect(text: string, store: UnifiedKeywordStore) {
  return collectSync(text, 'sess-2a', store, CONFIG, FIXED_TS);
}

function match(cueId: string, start: number, end: number): CueMatch {
  return { cueId, start, end };
}

describe('2A · one scan pass yields candidates AND the legacy output (collectSync)', () => {
  const nested = makeStore(7, [
    ['again', 'ambiguous'],
    ['try again', 'ambiguous'],
    ['please try again', 'high'],
    ['wrong file', 'ambiguous'],
  ]);

  it('nested: only the longest phrase covering the span is attributed', () => {
    const out = detect('Please try again', nested);
    // §6.2.2 路由：每个有效命中都是候选——无直达 STRONG。逐词记录器看到
    // 所有嵌套词；归因只保留最长覆盖短语。
    expect(out.isSignal).toBe(false);
    expect(out.matchedPrecision).toBe('ambiguous');
    expect(out.needsLlmConfirmation).toBe(true);
    expect(out.matchedTerms).toEqual(['again', 'try again', 'please try again']);
    // One candidate for the fixed target, the full phrase only.
    expect(out.candidates).toEqual([{ targetId: 'correction', matches: [match('please try again', 0, 16)] }]);
    expect(out.storeRevision).toBe(7);
  });

  it('non-overlapping multi-word: independently matched cues are both attributed', () => {
    const out = detect('please try again, wrong file', nested);
    // §6.2.2 路由列出每个有效命中词；归因保留两个非重叠短语。
    expect(out.matchedTerms).toEqual(['again', 'try again', 'please try again', 'wrong file']);
    expect(out.candidates?.[0]?.matches).toEqual([
      match('please try again', 0, 16),
      match('wrong file', 18, 28),
    ]);
  });

  it('repeats: the same cue contributes once, but a repetition that lost to a longer phrase may still stand', () => {
    expect(detect('try again. again please', nested).candidates?.[0]?.matches).toEqual([
      match('try again', 0, 9),
      match('again', 11, 16),
    ]);
    // `again` (5..10) sits inside `try again`; the standalone one (11..16) is kept.
    expect(detect('again and again', nested).candidates?.[0]?.matches).toEqual([match('again', 0, 5)]);
    expect(detect('try again', nested).candidates?.[0]?.matches).toEqual([match('try again', 0, 9)]);
  });

  it('quotes: a quoted-only hit is masked; the same cue outside quotes is attributed at its own position', () => {
    const quoted = makeStore(2, [['这是错的', 'high'], ['不要自作主张', 'high']]);
    const onlyQuoted = detect('他说“这是错的”', quoted);
    expect(onlyQuoted.isSignal).toBe(false);
    expect(onlyQuoted.matchedTerms).toEqual([]);
    expect(onlyQuoted.candidates).toEqual([{ targetId: 'correction', matches: [] }]);

    const outside = detect('他说“这是错的”，不要自作主张', quoted);
    expect(outside.matchedTerms).toEqual(['不要自作主张']);
    expect(outside.candidates?.[0]?.matches).toEqual([match('不要自作主张', 9, 15)]);
  });

  it('mixed language: positions address the ORIGINAL input (leading whitespace and case kept)', () => {
    const mixed = makeStore(3, [['wrong file', 'ambiguous'], ['这是错的', 'high']]);
    const out = detect('  Wrong FILE，这是错的！', mixed);
    // §6.2.2 路由：两个词都是候选；位置仍指向原始输入（trim/大小写由归一化处理）。
    expect(out.matchedTerms).toEqual(['wrong file', '这是错的']);
    expect(out.isSignal).toBe(false);
    expect(out.candidates?.[0]?.matches).toEqual([
      match('wrong file', 2, 12),
      match('这是错的', 13, 17),
    ]);
  });

  it('hypothetical-context and ambiguous cues are valid hits too (the judge decides context)', () => {
    const downgraded = makeStore(4, [['这是错的', 'high'], ['我说的是', 'ambiguous']]);
    const out = detect('如果这是错的，我说的是另一个文件', downgraded);
    expect(out.isSignal).toBe(false);
    expect(out.matchedPrecision).toBe('ambiguous');
    expect(out.needsLlmConfirmation).toBe(true);
    expect(out.matchedTerms).toEqual(['这是错的', '我说的是']);
    expect(out.candidates?.[0]?.matches).toEqual([
      match('这是错的', 2, 6),
      match('我说的是', 7, 11),
    ]);
  });

  it('empty and whitespace-only input: evaluated, no cue matched — not a semantic negative', () => {
    for (const text of ['', '   \n\t  ']) {
      const out = detect(text, nested);
      expect(out.isSignal).toBe(false);
      expect(out.matchedTerms).toEqual([]);
      expect(out.candidates).toEqual([{ targetId: 'correction', matches: [] }]);
      expect(out.storeRevision).toBe(7);
    }
  });

  it('2B · a store-assigned cue identity is the identity in a match; without one the store key is used', () => {
    const identified = makeStore(6, [['这是错的', 'high'], ['不对', 'ambiguous']]);
    const seedEntry = identified.terms['这是错的'];
    if (!seedEntry) throw new Error('fixture term missing');
    identified.terms['这是错的'] = { ...seedEntry, cueId: 'cue-7' };
    expect(detect('这是错的', identified).candidates?.[0]?.matches).toEqual([match('cue-7', 0, 4)]);
    // The legacy routing still echoes the store key, never the identity.
    expect(detect('这是错的', identified).matchedTerms).toEqual(['这是错的']);
    expect(detect('这是错的', makeStore(6, [['这是错的', 'high']])).candidates?.[0]?.matches).toEqual([match('这是错的', 0, 4)]);
  });

  it('positions are JavaScript UTF-16 indices (astral characters count as two units)', () => {
    const out = detect('😀 again', nested);
    expect(out.candidates?.[0]?.matches).toEqual([match('again', 3, 8)]);
  });

  it('a length-changing lowercase mapping (U+0130) still maps back to the original input', () => {
    const dotted = makeStore(5, [['again', 'ambiguous'], ['i', 'ambiguous']]);
    // '\u0130'.toLowerCase() is two UTF-16 units, so normalized indices drift by one.
    const out = detect('\u0130 again', dotted);
    expect(out.candidates?.[0]?.matches).toEqual([match('i', 0, 1), match('again', 2, 7)]);
  });

  it('outputs that did not come from a keyword scan carry no candidates (unknown, not "none")', () => {
    const llmNone = mapLlmResultToOutput(
      { is_feedback: false, type: 'none', confidence: 0.99, reason: 'ordinary message' },
      'please try again', 'sess-2a', CONFIG, FIXED_TS,
    );
    expect(llmNone.candidates).toBeUndefined();
    expect(llmNone.storeRevision).toBeUndefined();
  });

  it('review findings: self-overlapping repetitions, original-coordinate overlap, whole-string lowercasing', () => {
    // A repetition hidden behind a longer phrase is still attributed on its own.
    const overlap = makeStore(8, [['xxab', 'high'], ['aba', 'ambiguous']]);
    const overlapping = detect('xxababa', overlap);
    // §6.2.2 路由列出两个词；归因保留自重叠对。
    expect(overlapping.matchedTerms).toEqual(['xxab', 'aba']);
    expect(overlapping.candidates?.[0]?.matches).toEqual([match('xxab', 0, 4), match('aba', 4, 7)]);

    // Overlap is decided in ORIGINAL coordinates: `i` and U+0307 both map onto `İ`.
    const dotted = makeStore(9, [['i', 'ambiguous'], ['\u0307', 'ambiguous']]);
    expect(detect('\u0130', dotted).candidates?.[0]?.matches).toEqual([match('i', 0, 1)]);
    // …while two real source characters still yield two adjacent hits.
    expect(detect('i\u0307', dotted).candidates?.[0]?.matches).toEqual([match('i', 0, 1), match('\u0307', 1, 2)]);

    // Production lowercases the whole string: `ΣΣ` becomes `σς` (final sigma).
    const sigma = makeStore(10, [['ΣΣ', 'high']]);
    expect(detect('ΣΣ', sigma).candidates?.[0]?.matches).toEqual([match('ΣΣ', 0, 2)]);
    expect(detect('ΣΣ', sigma).isSignal).toBe(false);
    expect(detect('ΣΣ', sigma).matchedPrecision).toBe('ambiguous');
  });

  it('review finding: the output schema rejects a cue that appears twice inside one candidate', () => {
    const base = { ...detect('again', nested), candidates: undefined, storeRevision: undefined };
    expect(SignalCollectorOutputSchema.validate({
      ...base,
      candidates: [{ targetId: 'correction', matches: [match('a', 0, 3), match('a', 5, 8)] }],
    })).toBe(false);
  });

  it('every scan output passes the output schema, and malformed candidates are rejected', () => {
    const out = detect('please try again', nested);
    expect(SignalCollectorOutputSchema.validate(out)).toBe(true);

    const base = { ...out, candidates: undefined, storeRevision: undefined };
    expect(SignalCollectorOutputSchema.validate(base)).toBe(true);
    expect(SignalCollectorOutputSchema.validate({ ...base, storeRevision: Number.NaN })).toBe(false);
    expect(SignalCollectorOutputSchema.validate({ ...base, candidates: 'none' })).toBe(false);
    expect(SignalCollectorOutputSchema.validate({ ...base, candidates: [{ targetId: 'correction' }] })).toBe(false);
    expect(SignalCollectorOutputSchema.validate({
      ...base,
      candidates: [{ targetId: 'correction', matches: [match('a', 3, 3)] }],
    })).toBe(false);
    expect(SignalCollectorOutputSchema.validate({
      ...base,
      candidates: [{ targetId: 'correction', matches: [match('a', 0, 5), match('b', 4, 9)] }],
    })).toBe(false);
    expect(SignalCollectorOutputSchema.validate({
      ...base,
      candidates: [{ targetId: 'correction', matches: [] }, { targetId: 'correction', matches: [] }],
    })).toBe(false);
  });
});

describe('§3.3 · second-scenario contract test (synthetic domain, same matching path)', () => {
  const targetA: CueTargetInput = {
    targetId: 'A',
    terms: [
      { cueId: 'a:shared phrase', term: 'shared phrase', precision: 'high' },
      { cueId: 'a:phrase', term: 'phrase', precision: 'ambiguous' },
    ],
  };
  const targetB: CueTargetInput = {
    targetId: 'B',
    terms: [{ cueId: 'b:phrase here', term: 'phrase here', precision: 'high' }],
  };
  const text = 'a shared phrase here';

  it('2A: two valid targets sharing a phrase are both returned by the same detection', () => {
    const shared: CueTermInput = { cueId: 'x:shared phrase', term: 'shared phrase', precision: 'high' };
    expect(detectCueCandidates(text, [
      { targetId: 'A', terms: [shared] },
      { targetId: 'B', terms: [{ ...shared, cueId: 'y:shared phrase' }] },
    ])).toEqual([
      { targetId: 'A', matches: [match('x:shared phrase', 2, 15)] },
      { targetId: 'B', matches: [match('y:shared phrase', 2, 15)] },
    ]);
  });

  it('2A: overlap resolution happens inside a target and never crosses targets', () => {
    expect(detectCueCandidates(text, [targetA, targetB])).toEqual([
      // A: `phrase` (9..15) loses to the longer `shared phrase` inside A.
      { targetId: 'A', matches: [match('a:shared phrase', 2, 15)] },
      // B: `phrase here` overlaps A's match, but attribution is per target.
      { targetId: 'B', matches: [match('b:phrase here', 9, 20)] },
    ]);
  });

  it('2A: removing the valid target A leaves only B', () => {
    expect(detectCueCandidates(text, [targetB])).toEqual([
      { targetId: 'B', matches: [match('b:phrase here', 9, 20)] },
    ]);
    // No valid target in scope → no candidate at all (nothing was evaluated).
    expect(detectCueCandidates(text, [])).toEqual([]);
  });

  it('2A: the same P-1 masking applies to every target (quoted-only phrase is withdrawn)', () => {
    const quoted = detectCueCandidates('he said “shared phrase”', [targetA]);
    expect(quoted).toEqual([{ targetId: 'A', matches: [] }]);
  });

  it('the production correction target is this same path, not a parallel matcher', () => {
    const store = makeStore(9, [
      ['again', 'ambiguous'],
      ['try again', 'ambiguous'],
      ['please try again', 'high'],
      ['wrong file', 'ambiguous'],
      ['这是错的', 'high'],
    ]);
    for (const input of ['Please try again', 'again and again', '  Wrong FILE，这是错的！', '如果这是错了呢', '']) {
      expect(detect(input, store).candidates).toEqual(detectCueCandidates(input, [correctionTarget(store)]));
    }
    // scanKeywords (the direct core entry) exposes the identical attribution.
    const scanned = scanKeywords('Please try again', store);
    expect(scanned.candidates).toEqual(detect('Please try again', store).candidates);
    expect(scanned.storeRevision).toBe(9);
  });
});
