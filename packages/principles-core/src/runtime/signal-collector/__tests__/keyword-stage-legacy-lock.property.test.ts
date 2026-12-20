import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { CORRECTION_CUE_TARGET_ID, scanKeywords } from '../keyword-stage.js';
import { collectSync } from '../signal-collector.js';
import { SignalCollectorOutputSchema, type MatchedPrecision, type UnifiedKeywordStore } from '../types.js';

/**
 * SPEC-PD-ADAPTIVE-CUE-ENGINE-001 §6.2.2 切换（phase 2C）——钉住路由。
 *
 * 2A 的锁定曾对照 pre-2A `scanKeywords`；Owner 批准的 §6.2.2 切换（2026-12-19）
 * 有意废止高精度直达 STRONG 通道与语法降级，因此 oracle 重新钉到新契约，
 * 且只存在于本测试中（SPEC §9：「对照只留在测试中」）。契约：任何在成对引号
 * 之外有出现的词库词条都是确认候选——matchedTerms 按词库键序、精度一律
 * 'ambiguous'、确认必需要；零有效命中保持零命中形状。词库 `precision` 不得
 * 影响路由。引号对在下方独立复现，引号检测的漂移无法隐藏。
 */
const QUOTE_PAIRS: readonly (readonly [string, string])[] = [
  ['“', '”'],
  ['「', '」'],
  ['『', '』'],
  ['`', '`'],
  ['"', '"'],
];

interface OracleQuotedRange { start: number; end: number }

function oracleFindQuotedRanges(text: string): OracleQuotedRange[] {
  const ranges: OracleQuotedRange[] = [];
  for (const [open, close] of QUOTE_PAIRS) {
    let from = 0;
    while (from < text.length) {
      const openIndex = text.indexOf(open, from);
      if (openIndex < 0) break;
      const closeIndex = text.indexOf(close, openIndex + open.length);
      if (closeIndex < 0) break;
      ranges.push({ start: openIndex + open.length, end: closeIndex });
      from = closeIndex + close.length;
    }
  }
  return ranges;
}

function oracleIsInsideQuotes(start: number, end: number, ranges: readonly OracleQuotedRange[]): boolean {
  return ranges.some((range) => start >= range.start && end <= range.end);
}

interface LegacyRouting {
  matched: boolean;
  matchedTerms: string[];
  matchedPrecision: MatchedPrecision;
  needsLlmConfirmation: boolean;
  suggestedType: 'correction' | null;
}

/** The §6.2.2 contract, implemented independently of the production matcher. */
function oracleScanKeywords(text: string, store: UnifiedKeywordStore): LegacyRouting {
  const normalized = text.trim().toLowerCase();
  const quotedRanges = oracleFindQuotedRanges(normalized);
  const matchedTerms: string[] = [];
  for (const term of Object.keys(store.terms)) {
    if (!Object.hasOwn(store.terms, term)) continue;  // rc-5
    const kw = store.terms[term];
    if (!kw) continue;
    const lowered = term.toLowerCase();
    if (lowered.length === 0) continue; // 空词不匹配（与生产的空针守卫一致）
    // §6.2.2：词条是候选当且仅当存在一次引号外的出现。
    let hasValidHit = false;
    for (let i = 0; i + lowered.length <= normalized.length; i += 1) {
      if (!normalized.startsWith(lowered, i)) continue;
      if (!oracleIsInsideQuotes(i, i + lowered.length, quotedRanges)) {
        hasValidHit = true;
        break;
      }
    }
    if (hasValidHit) matchedTerms.push(term);
  }
  if (matchedTerms.length > 0) {
    return {
      matched: true,
      matchedTerms,
      matchedPrecision: 'ambiguous',
      needsLlmConfirmation: true,
      suggestedType: 'correction',
    };
  }
  return {
    matched: false,
    matchedTerms: [],
    matchedPrecision: null,
    needsLlmConfirmation: true,
    suggestedType: null,
  };
}

// ── Generators ───────────────────────────────────────────────────────────────
// Text and terms are composed from ONE token pool so overlaps, nesting, quotes,
// astral characters and the length-changing U+0130 occur densely.
const TOKENS = [
  '这是错的', '不对', '不对劲', 'try again', 'again', 'please', 'wrong', 'wrong file',
  '我说的是', '他说', '如果', '不是让你', '我', '“', '”', '`', '\u0130', '😀', 'Σ', 'ΣΣ',
  ' ', '，', '。', '!', 'TRY', 'File',
] as const;

const textArb = fc.array(fc.constantFrom(...TOKENS), { maxLength: 9 }).map((parts) => parts.join(''));
const termArb = fc.array(fc.constantFrom(...TOKENS), { maxLength: 3 }).map((parts) => parts.join(''));

const storeArb = fc
  .uniqueArray(fc.tuple(termArb, fc.constantFrom<'high' | 'ambiguous'>('high', 'ambiguous')), { maxLength: 7 })
  .chain((entries) => fc.integer({ min: 0, max: 1_000 }).map((version) => {
    const terms: UnifiedKeywordStore['terms'] = {};
    for (const [term, precision] of entries) {
      terms[term] = { term, weight: precision === 'high' ? 0.9 : 0.5, precision, source: 'seed' };
    }
    return { version, terms } satisfies UnifiedKeywordStore;
  }));

/**
 * Compare with the production semantics (whole-string lowercasing). The Greek
 * final sigma is the one context-dependent lowercase mapping: `ΣΣ` becomes
 * `σς` in the text but `σσ` when each `Σ` is lowercased on its own, so it is
 * folded before comparing instead of lowercasing per code point.
 */
function foldFinalSigma(value: string): string {
  return value.toLowerCase().replace(/\u03c2/g, '\u03c3');
}

function routingOf(result: ReturnType<typeof scanKeywords>): LegacyRouting {
  const { matched, matchedTerms: legacyTerms, matchedPrecision, needsLlmConfirmation, suggestedType } = result;
  return { matched, matchedTerms: legacyTerms, matchedPrecision, needsLlmConfirmation, suggestedType };
}

const CONFIG = { enableLlmStage: true, llmTimeoutMs: 0, promptTemplate: '', strongPainScore: 70, strongRateLimitPerHour: 5 };
const FIXED_TS = '2026-12-19T00:00:00.000Z';

describe('2C · §6.2.2 routing is locked (oracle = §6.2.2 contract, test-only)', () => {
  it('explicit matrix: every §6.2.2 routing outcome is reproduced', () => {
    const store: UnifiedKeywordStore = {
      version: 1,
      terms: {
        '这是错的': { term: '这是错的', weight: 0.9, precision: 'high', source: 'seed' },
        '不要自作主张': { term: '不要自作主张', weight: 0.9, precision: 'high', source: 'seed' },
        '不是让你': { term: '不是让你', weight: 0.85, precision: 'high', source: 'seed' },
        '我说的是': { term: '我说的是', weight: 0.9, precision: 'ambiguous', source: 'seed' },
        '都说了': { term: '都说了', weight: 0.8, precision: 'ambiguous', source: 'seed' },
        '不对': { term: '不对', weight: 0.5, precision: 'ambiguous', source: 'seed' },
        'try again': { term: 'try again', weight: 0.9, precision: 'high', source: 'seed' },
      },
    };
    const texts = [
      '你又自作主张了，这是错的！', '这个不对', '请帮我修复 PR', '不对，这是错的', '这是错的，请按我说的改',
      '他说“这是错的”，但我不确定', '你写的“这是错的”，不要自作主张', '你写的“这是错的”，我觉得有问题',
      '他说这是错的', '我说的是这个文件', '都说了别改这个', '我不是让你改这里', '他说“我说的是另一个文件”',
      '他说“都说了”，都说了别改', '如果这是错的，请告诉我', '万一这是错的', '这是错的，如果要改就改',
      'TRY AGAIN', 'Try again and try again', '  try again  ', '', '   \n\t  ',
    ];
    for (const text of texts) {
      expect(routingOf(scanKeywords(text, store)), JSON.stringify(text)).toEqual(oracleScanKeywords(text, store));
    }
  });

  it('property: arbitrary text × arbitrary store — routing identical to the oracle', () => {
    fc.assert(
      fc.property(textArb, storeArb, (text, store) => {
        expect(routingOf(scanKeywords(text, store))).toEqual(oracleScanKeywords(text, store));
      }),
      { numRuns: 400 },
    );
  });
});

describe('2A · §3.1 attribution invariants (property)', () => {
  it('one candidate for the fixed target; matches are ordered, disjoint, unique per cue, and address the original input', () => {
    fc.assert(
      fc.property(textArb, storeArb, (text, store) => {
        const result = scanKeywords(text, store);
        expect(result.candidates).toHaveLength(1);
        const [candidate] = result.candidates;
        expect(candidate?.targetId).toBe(CORRECTION_CUE_TARGET_ID);
        const matches = candidate?.matches ?? [];
        const seenCues = new Set<string>();
        let previousEnd = 0;
        for (const m of matches) {
          // The cue is a store entry and the match is a whole, positive range.
          expect(Object.hasOwn(store.terms, m.cueId)).toBe(true);
          expect(m.end).toBeGreaterThan(m.start);
          expect(m.start).toBeGreaterThanOrEqual(0);
          expect(m.end).toBeLessThanOrEqual(text.length);
          // Ordered by start, never overlapping, one contribution per cue.
          expect(m.start).toBeGreaterThanOrEqual(previousEnd);
          expect(seenCues.has(m.cueId)).toBe(false);
          seenCues.add(m.cueId);
          previousEnd = m.end;
          // The matched range of the ORIGINAL input lowercases to the cue,
          // compared with the production (whole-string) semantics.
          const lowered = foldFinalSigma(m.cueId);
          const slice = foldFinalSigma(text.slice(m.start, m.end));
          expect(slice.includes(lowered)).toBe(true);
          if (text.trim().toLowerCase().length === text.trim().length) {
            expect(slice).toBe(lowered);
            expect(m.end - m.start).toBe(m.cueId.toLowerCase().length);
          }
        }
        // A hit for the §6.2.2 routing is exactly "at least one valid hit attributed".
        expect(result.matched).toBe(matches.length > 0);
        expect(result.storeRevision).toBe(store.version);
        // The same facts flow through the production entry and pass the schema.
        const output = collectSync(text, 'sess-prop', store, CONFIG, FIXED_TS);
        expect(SignalCollectorOutputSchema.validate(output)).toBe(true);
        expect(output.candidates).toEqual(result.candidates);
        expect(output.storeRevision).toBe(store.version);
      }),
      { numRuns: 400 },
    );
  });
});
