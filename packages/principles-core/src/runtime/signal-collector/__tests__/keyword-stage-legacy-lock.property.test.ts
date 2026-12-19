import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { CORRECTION_CUE_TARGET_ID, scanKeywords } from '../keyword-stage.js';
import { collectSync } from '../signal-collector.js';
import { SignalCollectorOutputSchema, type MatchedPrecision, type UnifiedKeywordStore } from '../types.js';

/**
 * SPEC-PD-ADAPTIVE-CUE-ENGINE-001 phase 2A — lock the existing behavior.
 *
 * `legacy` below is the pre-2A `scanKeywords`, frozen verbatim. It is the
 * comparison oracle and lives ONLY in this test (SPEC §9: "对照只留在测试中").
 * The production function must keep returning exactly the legacy routing while
 * additionally producing the §3.1 candidate attribution.
 */
const legacy = {
  QUOTE_PAIRS: [
    ['“', '”'],
    ['「', '」'],
    ['『', '』'],
    ['`', '`'],
    ['"', '"'],
  ] as const,
  CLAUSE_BOUNDARIES: new Set([
    '。', '！', '？', '；', '\n', '，', '、', '：', ':', ';', ',', '!', '?', '.',
  ]),
  SENTENCE_BOUNDARIES: new Set(['。', '！', '？', '\n']),
  THIRD_PERSON_PREFIX: /(?:他|她|它|有人|别人|旁人|同事|朋友|领导|客户|网友|用户)(?:说|说过|称|提到|认为|表示)|(?:文档|注释|日志|报错|错误信息|README)(?:里|上面|中)?(?:说|写着|写道|提到)|(?:据说|听说)/u,
  NEGATION_ENDING: /(?:并不是|不是|没有|没|别|不|非)$/u,
  HYPOTHETICAL_PREFIX: /^(?:如果|假如|要是|假设|万一)/u,
  PRONOUN_ENDING: /(?:我|你|他|她|我们|你们|他们|并|也|都|就|可|但|而|却|还|又)$/u,
  NEGATION_INITIAL_TERM: /^(?:不是|没|没有|别让)/u,
} as const;

interface LegacyQuotedRange { start: number; end: number }

function legacyFindQuotedRanges(text: string): LegacyQuotedRange[] {
  const ranges: LegacyQuotedRange[] = [];
  for (const [open, close] of legacy.QUOTE_PAIRS) {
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

function legacyIsInsideQuotes(start: number, end: number, ranges: readonly LegacyQuotedRange[]): boolean {
  return ranges.some((range) => start >= range.start && end <= range.end);
}

function legacyClausePrefix(text: string, index: number): string {
  let start = index;
  while (start > 0 && !legacy.CLAUSE_BOUNDARIES.has(text[start - 1] ?? '')) start -= 1;
  return text.slice(start, index);
}

function legacySentenceStartIndex(text: string, index: number): number {
  let start = index;
  while (start > 0 && !legacy.SENTENCE_BOUNDARIES.has(text[start - 1] ?? '')) start -= 1;
  return start;
}

function legacyHasHypotheticalClauseInSentence(text: string, index: number): boolean {
  const sentenceStart = legacySentenceStartIndex(text, index);
  let clauseStart = sentenceStart;
  for (let i = sentenceStart; i < index; i += 1) {
    if (!legacy.CLAUSE_BOUNDARIES.has(text[i] ?? '')) continue;
    if (legacy.HYPOTHETICAL_PREFIX.test(text.slice(clauseStart, i))) return true;
    clauseStart = i + 1;
  }
  return false;
}

function legacyFindOccurrences(haystack: string, needle: string): number[] {
  const positions: number[] = [];
  if (needle.length === 0) return positions;
  let from = 0;
  while (from <= haystack.length - needle.length) {
    const index = haystack.indexOf(needle, from);
    if (index < 0) break;
    positions.push(index);
    from = index + needle.length;
  }
  return positions;
}

function legacyClassifyHighOccurrence(
  normalizedText: string,
  term: string,
  occurrence: { index: number; quotedRanges: readonly LegacyQuotedRange[] },
): 'strong' | 'downgraded' | 'quoted' {
  const { index, quotedRanges } = occurrence;
  const end = index + term.length;
  if (legacyIsInsideQuotes(index, end, quotedRanges)) return 'quoted';
  const prefix = legacyClausePrefix(normalizedText, index);
  if (legacy.THIRD_PERSON_PREFIX.test(prefix)) return 'downgraded';
  if (legacy.NEGATION_ENDING.test(prefix)) return 'downgraded';
  if (legacy.PRONOUN_ENDING.test(prefix) && legacy.NEGATION_INITIAL_TERM.test(term)) return 'downgraded';
  if (legacy.HYPOTHETICAL_PREFIX.test(prefix)) return 'downgraded';
  if (legacyHasHypotheticalClauseInSentence(normalizedText, index)) return 'downgraded';
  return 'strong';
}

interface LegacyRouting {
  matched: boolean;
  matchedTerms: string[];
  matchedPrecision: MatchedPrecision;
  needsLlmConfirmation: boolean;
  suggestedType: 'correction' | null;
}

/** The pre-2A scanKeywords body, verbatim. */
function legacyScanKeywords(text: string, store: UnifiedKeywordStore): LegacyRouting {
  const normalized = text.trim().toLowerCase();
  const quotedRanges = legacyFindQuotedRanges(normalized);

  let highHit: { term: string } | null = null;
  const ambiguousHits: { term: string }[] = [];

  for (const term of Object.keys(store.terms)) {
    if (!Object.hasOwn(store.terms, term)) continue;  // rc-5
    const kw = store.terms[term];
    if (!kw) continue;
    const lowered = term.toLowerCase();
    if (kw.precision === 'high') {
      const dispositions = legacyFindOccurrences(normalized, lowered)
        .map((index) => legacyClassifyHighOccurrence(normalized, lowered, { index, quotedRanges }));
      const strong = dispositions.includes('strong');
      if (strong) {
        highHit = { term };
      } else if (dispositions.includes('downgraded')) {
        ambiguousHits.push({ term });
      }
      continue;
    }
    const hasOutsideQuotes = legacyFindOccurrences(normalized, lowered)
      .some((index) => !legacyIsInsideQuotes(index, index + lowered.length, quotedRanges));
    if (hasOutsideQuotes) {
      ambiguousHits.push({ term });
    }
  }

  if (highHit) {
    return {
      matched: true,
      matchedTerms: [highHit.term],
      matchedPrecision: 'high',
      needsLlmConfirmation: false,
      suggestedType: 'correction',
    };
  }

  if (ambiguousHits.length > 0) {
    return {
      matched: true,
      matchedTerms: ambiguousHits.map((h) => h.term),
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

describe('2A · legacy routing is locked (oracle = pre-2A scanKeywords, test-only)', () => {
  it('explicit matrix: every pre-2A routing outcome is reproduced', () => {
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
      expect(routingOf(scanKeywords(text, store)), JSON.stringify(text)).toEqual(legacyScanKeywords(text, store));
    }
  });

  it('property: arbitrary text × arbitrary store — routing identical to the oracle', () => {
    fc.assert(
      fc.property(textArb, storeArb, (text, store) => {
        expect(routingOf(scanKeywords(text, store))).toEqual(legacyScanKeywords(text, store));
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
        // A hit for the legacy routing is exactly "at least one valid hit attributed".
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
