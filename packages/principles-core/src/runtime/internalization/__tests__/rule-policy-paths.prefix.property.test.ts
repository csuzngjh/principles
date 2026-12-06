/**
 * Property 14: segment-prefix containment.
 *
 * `isWithinPrefix(b, a)` holds iff the prefix (trailing '/' ignored) is
 * non-empty and `b === a` or `b` starts with `a + '/'`. A sibling that only
 * shares a string prefix (`src/a` vs `src/ab`) is never contained.
 *
 * Validates: Requirements 7.11
 */
import { describe, it, expect } from 'vitest';
import fc from 'fast-check';
import {
  isWithinPrefix,
  matchesAnyPrefix,
  IS_WITHIN_PREFIX_SOURCE,
} from '../rule-policy/rule-policy-paths.js';

const NUM_RUNS = 300;

/** Segments include ones sharing a string prefix with each other. */
const segArb = fc.oneof(
  fc.constantFrom('src', 'srcx', 'src-a', 'src.a', 'a', 'ab', 'memory', 'memory2'),
  fc.stringMatching(/^[A-Za-z0-9][A-Za-z0-9.-]{0,5}$/),
);
const pathArb = fc.array(segArb, { minLength: 1, maxLength: 4 }).map((s) => s.join('/'));
/** Key text that may be empty (project root). */
const keyArb = fc.oneof(fc.constant(''), pathArb);
const slashesArb = fc.constantFrom('', '/', '//');
/** Prefix: path with optional trailing slashes, plus empty and root forms. */
const prefixArb = fc.oneof(
  fc.constantFrom('', '/', '//'),
  fc.tuple(pathArb, slashesArb).map(([p, t]) => p + t),
);
/** Non-empty suffix that does not start with '/'. */
const suffixArb = fc.stringMatching(/^[A-Za-z0-9.-][A-Za-z0-9./-]{0,5}$/);

/** A (key, prefix) pair whose relation is random: equal, descendant, same-string-prefix sibling, unrelated. */
const pairArb: fc.Arbitrary<{ key: string; prefix: string }> = fc.oneof(
  fc.tuple(pathArb, slashesArb).map(([p, t]) => ({ key: p, prefix: p + t })),
  fc.tuple(pathArb, pathArb, slashesArb).map(([p, rest, t]) => ({ key: `${p}/${rest}`, prefix: p + t })),
  fc.tuple(pathArb, suffixArb, slashesArb).map(([p, s, t]) => ({ key: p + s, prefix: p + t })),
  fc.tuple(keyArb, prefixArb).map(([key, prefix]) => ({ key, prefix })),
);

function stripTrailingSlashes(p: string): string {
  return p.replace(/\/+$/, '');
}

function reference(key: string, prefix: string): boolean {
  const a = stripTrailingSlashes(prefix);
  return a.length > 0 && (key === a || key.startsWith(`${a}/`));
}

const inlineIsWithinPrefix = new Function(`${IS_WITHIN_PREFIX_SOURCE}\nreturn isWithinPrefix;`)() as (
  key: string,
  prefixKey: string,
) => boolean;

describe('Property 14: segment-prefix containment', () => {
  it('Property 14: isWithinPrefix equals the reference model (empty prefix never matches)', () => {
    fc.assert(
      fc.property(pairArb, ({ key, prefix }) => {
        expect(isWithinPrefix(key, prefix)).toBe(reference(key, prefix));
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it('Property 14: a sibling sharing only a string prefix is never contained', () => {
    fc.assert(
      fc.property(pathArb, slashesArb, suffixArb, (a, trailing, s) => {
        // The prefix may carry trailing '/', but the sibling is built on the normalized prefix.
        expect(isWithinPrefix(a + s, a + trailing)).toBe(false);
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it('Property 14: reflexive on non-empty prefixes and transitive', () => {
    fc.assert(
      fc.property(fc.tuple(pathArb, slashesArb, pathArb, pathArb), ([a, trailing, r1, r2]) => {
        expect(isWithinPrefix(a, a + trailing)).toBe(true);
        const b = `${a}/${r1}`;
        const c = `${b}/${r2}`;
        expect(isWithinPrefix(b, a)).toBe(true);
        expect(isWithinPrefix(c, b)).toBe(true);
        expect(isWithinPrefix(c, a)).toBe(true);
      }),
      { numRuns: NUM_RUNS },
    );
    fc.assert(
      fc.property(keyArb, keyArb, keyArb, (a, b, c) => {
        if (isWithinPrefix(b, a) && isWithinPrefix(c, b)) {
          expect(isWithinPrefix(c, a)).toBe(true);
        }
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it('Property 14: matchesAnyPrefix equals some(isWithinPrefix)', () => {
    fc.assert(
      fc.property(pairArb, fc.array(prefixArb, { maxLength: 4 }), ({ key, prefix }, others) => {
        const prefixes = [...others, prefix];
        expect(matchesAnyPrefix(key, prefixes)).toBe(prefixes.some((p) => isWithinPrefix(key, p)));
        expect(matchesAnyPrefix(key, [])).toBe(false);
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it('Property 14: IS_WITHIN_PREFIX_SOURCE compiled function agrees with the TS version', () => {
    fc.assert(
      fc.property(pairArb, ({ key, prefix }) => {
        expect(inlineIsWithinPrefix(key, prefix)).toBe(isWithinPrefix(key, prefix));
      }),
      { numRuns: NUM_RUNS },
    );
  });
});
