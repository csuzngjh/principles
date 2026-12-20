/**
 * SPEC-PD-ADAPTIVE-CUE-ENGINE-001 §3.1 — property-based invariants for
 * `detectCueCandidates` (multi-target candidate attribution and UTF-16 source
 * range mapping).
 *
 * Complementary to `keyword-stage-legacy-lock.property.test.ts` (which locks
 * pre-2A legacy routing): this suite hammers the shared candidate matcher with
 * generated inputs — including mixed CJK/ASCII, whitespace padding, quote
 * pairs, repeated/overlapping phrases, and case-expanding Unicode code points
 * (`\u0130` -> `i\u0307`) — to verify structural invariants that must hold for
 * every possible input.
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { detectCueCandidates } from '../keyword-stage.js';
import type { CueTargetInput, CueTermInput } from '../types.js';

const NUM_RUNS = 200;

const QUOTE_PAIRS: readonly (readonly [string, string])[] = [
  ['“', '”'],
  ['「', '」'],
  ['『', '』'],
  ['`', '`'],
  ['"', '"'],
];

const QUOTE_CHARS = new Set(QUOTE_PAIRS.flatMap(([open, close]) => [open, close]));

const TERM_POOL = [
  '错了',
  '搞错了',
  '这是错的',
  '你理解错了',
  '理解错了',
  '不对',
  '重做',
  'wrong',
  'you are wrong',
  'aba',
  'ab',
  'fix',
] as const;

const FILLER_TOKENS = [
  ' ',
  '  ',
  '\n',
  '，',
  '。',
  '请帮我',
  '看看这个',
  '如果',
  '客户说',
  '我不是',
  'hello ',
  'WORLD ',
  '🚀',
  '\u0130', // Latin capital letter I with dot above: lowercase expands 1 -> 2 UTF-16 code units
  '“',
  '”',
  '「',
  '」',
  '`',
  '"',
] as const;

const precisionArb = fc.constantFrom<'high' | 'ambiguous'>('high', 'ambiguous');

const cueTermsArb: fc.Arbitrary<readonly CueTermInput[]> = fc
  .uniqueArray(fc.constantFrom(...TERM_POOL), { minLength: 1, maxLength: 8 })
  .chain((terms) =>
    fc.tuple(...terms.map((term, idx) =>
      precisionArb.map((precision): CueTermInput => ({
        cueId: `cue_${idx}_${term}`,
        term,
        precision,
      })),
    )),
  );

const mixedTextArb: fc.Arbitrary<string> = fc
  .array(
    fc.oneof(
      fc.constantFrom(...TERM_POOL),
      fc.constantFrom(...TERM_POOL).map((t) => t.toUpperCase()),
      fc.constantFrom(...FILLER_TOKENS),
    ),
    { minLength: 0, maxLength: 24 },
  )
  .map((parts) => parts.join(''));

const unquotedFillerArb: fc.Arbitrary<string> = fc
  .array(
    fc.constantFrom(...FILLER_TOKENS.filter((token) => ![...token].some((ch) => QUOTE_CHARS.has(ch)))),
    { minLength: 0, maxLength: 6 },
  )
  .map((parts) => parts.join(''));

describe('AdaptiveCueEngine §3.1 · detectCueCandidates property invariants', () => {
  it('every attributed range is in-bounds, non-empty, sorted, non-overlapping, and deduplicated per cueId', () => {
    fc.assert(
      fc.property(mixedTextArb, cueTermsArb, (text, terms) => {
        const result = detectCueCandidates(text, [{ targetId: 'correction', terms }]);
        expect(result).toHaveLength(1);
        const matches = result[0]?.matches ?? [];
        const termByCueId = new Map(terms.map((t) => [t.cueId, t.term]));
        const seenCueIds = new Set<string>();

        for (let i = 0; i < matches.length; i += 1) {
          const match = matches[i];
          if (!match) continue;

          // 1. Valid UTF-16 half-open range within original text
          expect(Number.isInteger(match.start)).toBe(true);
          expect(Number.isInteger(match.end)).toBe(true);
          expect(match.start).toBeGreaterThanOrEqual(0);
          expect(match.start).toBeLessThan(match.end);
          expect(match.end).toBeLessThanOrEqual(text.length);

          // 2. Strictly ordered and non-overlapping
          if (i > 0) {
            const prev = matches[i - 1];
            if (prev) {
              expect(prev.end).toBeLessThanOrEqual(match.start);
            }
          }

          // 3. Each cueId is attributed at most once per target
          expect(seenCueIds.has(match.cueId)).toBe(false);
          seenCueIds.add(match.cueId);

          // 4. Slice in original text corresponds to the matched term
          const expectedTerm = termByCueId.get(match.cueId);
          expect(expectedTerm).toBeDefined();
          if (expectedTerm !== undefined) {
            const slicedLower = text.slice(match.start, match.end).toLowerCase();
            if (text.toLowerCase().length === text.length) {
              expect(slicedLower).toBe(expectedTerm.toLowerCase());
            } else {
              expect(slicedLower).toContain(expectedTerm.toLowerCase());
            }
          }
        }
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it('case-expanding prefix (\\u0130) never shifts source coordinates of subsequent matches', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 5 }),
        fc.constantFrom(...TERM_POOL),
        unquotedFillerArb,
        precisionArb,
        (dotICount, term, tail, precision) => {
          const prefix = '  ' + '\u0130'.repeat(dotICount) + ' ';
          const text = prefix + term + ' ' + tail;
          const result = detectCueCandidates(text, [
            { targetId: 'correction', terms: [{ cueId: 'c1', term, precision }] },
          ]);
          const matches = result[0]?.matches ?? [];
          expect(matches).toHaveLength(1);
          const match = matches[0];
          expect(match?.start).toBe(prefix.length);
          expect(match?.end).toBe(prefix.length + term.length);
          if (match) {
            expect(text.slice(match.start, match.end).toLowerCase()).toBe(term.toLowerCase());
          }
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });

  it('wrapping any cue strictly inside a paired quotation suppresses candidate attribution regardless of precision', () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...QUOTE_PAIRS),
        fc.constantFrom(...TERM_POOL),
        unquotedFillerArb,
        unquotedFillerArb,
        precisionArb,
        ([open, close], term, prefix, suffix, precision) => {
          const text = `${prefix}${open}${term}${close}${suffix}`;
          const result = detectCueCandidates(text, [
            { targetId: 'correction', terms: [{ cueId: 'quoted-cue', term, precision }] },
          ]);
          expect(result[0]?.matches).toEqual([]);
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });

  it('multi-target attribution is completely isolated: scanning N targets together equals scanning each target alone', () => {
    fc.assert(
      fc.property(
        mixedTextArb,
        fc.array(cueTermsArb, { minLength: 2, maxLength: 4 }),
        (text, termSets) => {
          const targets: CueTargetInput[] = termSets.map((terms, idx) => ({
            targetId: `target-${idx}`,
            terms,
          }));
          const combined = detectCueCandidates(text, targets);
          expect(combined).toHaveLength(targets.length);
          for (let i = 0; i < targets.length; i += 1) {
            const target = targets[i];
            if (!target) continue;
            const solo = detectCueCandidates(text, [target]);
            expect(combined[i]).toEqual(solo[0]);
          }
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });

  it('candidate attribution is invariant to cue precision (high vs ambiguous)', () => {
    fc.assert(
      fc.property(mixedTextArb, cueTermsArb, (text, terms) => {
        const allHigh: CueTermInput[] = terms.map((t) => ({ ...t, precision: 'high' }));
        const allAmbiguous: CueTermInput[] = terms.map((t) => ({ ...t, precision: 'ambiguous' }));
        const resMixed = detectCueCandidates(text, [{ targetId: 'correction', terms }]);
        const resHigh = detectCueCandidates(text, [{ targetId: 'correction', terms: allHigh }]);
        const resAmbiguous = detectCueCandidates(text, [{ targetId: 'correction', terms: allAmbiguous }]);
        expect(resHigh).toEqual(resMixed);
        expect(resAmbiguous).toEqual(resMixed);
      }),
      { numRuns: NUM_RUNS },
    );
  });
});
