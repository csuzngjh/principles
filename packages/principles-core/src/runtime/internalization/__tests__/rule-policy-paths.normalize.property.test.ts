/**
 * Property 13: policy path key normalization.
 *
 * For any in-root absolute path, `toPolicyPathKey` is idempotent, contains no
 * backslash and no leading/trailing '/'; on win32 paths differing only by case
 * map to the same key (POSIX keeps case); out-of-root paths return null.
 *
 * Validates: Requirements 7.10
 */
import { describe, it, expect } from 'vitest';
import fc from 'fast-check';
import { toPolicyPathKey, isWithinPrefix } from '../rule-policy/rule-policy-paths.js';

const NUM_RUNS = 300;

type Platform = 'win32' | 'linux';
const platformArb = fc.constantFrom<Platform>('win32', 'linux');
const sepArb = fc.constantFrom('/', '\\');

/** Plain segment: starts with a letter so it is never '.', '..' or empty. */
const segArb = fc.stringMatching(/^[A-Za-z][A-Za-z0-9.-]{0,6}$/);
/** Root segment: letters/digits only, so appending 'x' always yields a new name. */
const rootSegArb = fc.stringMatching(/^[A-Za-z][A-Za-z0-9]{0,5}$/);

interface Root {
  platform: Platform;
  /** Root text with '/' separators and no trailing separator. */
  text: string;
  /** A different valid anchor of the same platform (different drive / share / posix: none). */
  otherAnchorText: string | null;
}

const rootArb: fc.Arbitrary<Root> = fc
  .tuple(
    platformArb,
    fc.constantFrom('win-drive', 'win-unc'),
    fc.constantFrom('c', 'D', 'e'),
    fc.array(rootSegArb, { minLength: 1, maxLength: 3 }),
    rootSegArb,
    rootSegArb,
  )
  .map(([platform, winKind, drive, segs, server, share]): Root => {
    if (platform === 'linux') return { platform, text: `/${segs.join('/')}`, otherAnchorText: null };
    if (winKind === 'win-unc') {
      return {
        platform,
        text: `//${server}/${share}/${segs.join('/')}`,
        otherAnchorText: `//${server}/${share}zz/${segs.join('/')}`,
      };
    }
    const other = drive.toLowerCase() === 'z' ? 'y' : 'z';
    return { platform, text: `${drive}:/${segs.join('/')}`, otherAnchorText: `${other}:/${segs.join('/')}` };
  });

/** Joins tokens with random '/' or '\\' separators, with optional doubled and trailing separators. */
function joinTokens(tokens: string[], seps: string[], flags: { doubled: boolean; trailing: boolean }): string {
  const sepAt = (i: number): string => seps[i % seps.length] ?? '/';
  let out = '';
  tokens.forEach((token, i) => {
    out += sepAt(i) + (flags.doubled ? sepAt(i + 1) : '') + token;
  });
  if (flags.trailing) out += sepAt(0);
  return out;
}

/** Sub-path tokens: plain segments mixed with '.', empty tokens and 'seg/..' pairs (never escaping). */
const subTokensArb = fc
  .array(
    fc.oneof(
      segArb.map((s) => [s]),
      fc.constant(['.']),
      fc.constant(['']),
      segArb.map((s) => [s, '..']),
    ),
    { maxLength: 5 },
  )
  .map((groups) => groups.flat());

const subArb = fc
  .tuple(subTokensArb, fc.array(sepArb, { minLength: 1, maxLength: 4 }), fc.boolean(), fc.boolean())
  .map(([tokens, seps, doubled, trailing]) => joinTokens(tokens, seps, { doubled, trailing }));

const caseBitsArb = fc.array(fc.boolean(), { minLength: 1, maxLength: 12 });
function varyCase(text: string, bits: boolean[]): string {
  let i = 0;
  return [...text]
    .map((ch) => (/[A-Za-z]/.test(ch) ? (bits[i++ % bits.length] ? ch.toUpperCase() : ch.toLowerCase()) : ch))
    .join('');
}

const insideArb = fc.tuple(rootArb, subArb).map(([root, sub]) => ({ root, sub, path: root.text + '/' + sub }));

describe('Property 13: toPolicyPathKey normalization', () => {
  it('Property 13: root itself maps to the empty key', () => {
    fc.assert(
      fc.property(rootArb, sepArb, fc.boolean(), (root, sep, trailing) => {
        const text = sep === '\\' ? root.text.replace(/\//g, '\\') : root.text;
        expect(toPolicyPathKey(trailing ? text + sep : text, root.text, root.platform)).toBe('');
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it('Property 13: in-root key is idempotent, backslash-free, without edge separators', () => {
    fc.assert(
      fc.property(insideArb, ({ root, path }) => {
        const key = toPolicyPathKey(path, root.text, root.platform);
        expect(key).not.toBeNull();
        const k = key as string;
        expect(k).not.toContain('\\');
        expect(k.startsWith('/')).toBe(false);
        expect(k.endsWith('/')).toBe(false);
        expect(k).not.toContain('//');
        if (root.platform === 'win32') expect(k).toBe(k.toLowerCase());
        // idempotence: re-attach the key to the root and normalize again
        const again = toPolicyPathKey(k === '' ? root.text : `${root.text}/${k}`, root.text, root.platform);
        expect(again).toBe(k);
        // empty prefix never matches an in-root key
        expect(isWithinPrefix(k, '')).toBe(false);
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it('Property 13: win32 ignores case differences (root and sub-path)', () => {
    fc.assert(
      fc.property(insideArb, caseBitsArb, caseBitsArb, ({ root, sub }, rootBits, subBits) => {
        const base = toPolicyPathKey(root.text + '/' + sub, root.text, root.platform);
        const variedSub = varyCase(sub, subBits);
        if (root.platform === 'win32') {
          const variedRoot = varyCase(root.text, rootBits);
          const varied = toPolicyPathKey(variedRoot + '/' + variedSub, root.text, root.platform);
          expect(varied).toBe(base);
          const variedBoth = toPolicyPathKey(variedRoot + '/' + variedSub, variedRoot, root.platform);
          expect(variedBoth).toBe(base);
        }
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it('Property 13: POSIX case is significant for the key', () => {
    fc.assert(
      fc.property(rootSegArb, rootSegArb, (a, b) => {
        const lower = toPolicyPathKey(`/r/${b}/${a.toLowerCase()}`, '/r', 'linux');
        const upper = toPolicyPathKey(`/r/${b}/${a.toUpperCase()}`, '/r', 'linux');
        expect(lower).not.toBe(upper);
      }),
      { numRuns: NUM_RUNS },
    );
  });

  const outsideArb = fc
    .tuple(rootArb, subArb, segArb, fc.constantFrom('sibling', 'parent', 'other-anchor', 'escape', 'prefix-sibling'))
    .map(([root, sub, name, kind]) => {
      let path: string | null;
      switch (kind) {
        case 'sibling':
          path = `${root.text}/../q-${name}/${sub}`;
          break;
        case 'parent':
          path = `${root.text}/..`;
          break;
        case 'other-anchor':
          path = root.otherAnchorText === null ? null : `${root.otherAnchorText}/${sub}`;
          break;
        case 'escape':
          path = `${root.text}/${sub}/${'/..'.repeat(10)}/${name}`;
          break;
        default:
          path = `${root.text}x/${sub}`;
      }
      return { root, path };
    });

  it('Property 13: out-of-root paths return null', () => {
    fc.assert(
      fc.property(outsideArb, ({ root, path }) => {
        fc.pre(path !== null);
        expect(toPolicyPathKey(path, root.text, root.platform)).toBeNull();
      }),
      { numRuns: NUM_RUNS },
    );
  });
});
