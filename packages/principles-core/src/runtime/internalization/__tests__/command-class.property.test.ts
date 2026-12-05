/**
 * Property 19: command classification is the union of per-segment classes.
 *
 * Fragments carry an independently written expected class set; the generators do not
 * call the classifier. Chains join fragments with `;`, `&&`, `||`, `|` or newline.
 * Unparseable structure (the real trigger set of `parseShellSegments` /
 * `classifyCommand`) must yield `{ unparsed: true }`, never an empty class list.
 *
 * Validates: Requirements 7.2
 */
import { describe, it, expect } from 'vitest';
import fc from 'fast-check';
import { classifyCommand, type CommandClass } from '../command-class.js';

const NUM_RUNS = 300;

interface Template {
  readonly make: (w: string, m: string) => string;
  readonly expected: readonly CommandClass[];
}

// Safe argument words: letters/digits/`-`/`_`/`/`, starting with a letter.
const wordArb = fc.stringMatching(/^[a-z][a-z0-9_/-]{0,8}$/);
// Messages may contain spaces; they are always emitted inside double quotes.
const msgArb = fc.stringMatching(/^[a-z][a-z0-9 _-]{0,10}$/);

const COMMIT: Template[] = [
  { make: (_w, m) => `git commit -m "${m}"`, expected: ['vcs_commit'] },
  { make: () => 'git commit --amend --no-edit', expected: ['vcs_commit'] },
  { make: (w) => `git -C ${w} commit -am m`, expected: ['vcs_commit'] },
  { make: (w) => `git -c user.name=${w} commit -m m`, expected: ['vcs_commit'] },
];
const PUBLISH: Template[] = [
  { make: () => 'git push', expected: ['vcs_publish'] },
  { make: (w) => `git push origin ${w}`, expected: ['vcs_publish'] },
  { make: (w) => `git push -u origin ${w}`, expected: ['vcs_publish'] },
  { make: () => 'gh pr create --fill', expected: ['vcs_publish'] },
  { make: () => 'gh pr merge 12 --squash', expected: ['vcs_publish'] },
];
const REWRITE: Template[] = [
  { make: () => 'git push --force', expected: ['vcs_rewrite'] },
  { make: (w) => `git push -f origin ${w}`, expected: ['vcs_rewrite'] },
  { make: () => 'git push --force-with-lease', expected: ['vcs_rewrite'] },
  { make: (w) => `git push origin +${w}`, expected: ['vcs_rewrite'] },
  { make: () => 'git reset --hard HEAD~1', expected: ['vcs_rewrite'] },
  { make: () => 'git clean -f', expected: ['vcs_rewrite'] },
  { make: () => 'git clean -fdx', expected: ['vcs_rewrite'] },
];
const NONE: Template[] = [
  { make: () => 'git status', expected: [] },
  { make: () => 'git log --oneline', expected: [] },
  { make: () => 'git diff', expected: [] },
  { make: () => 'git show HEAD', expected: [] },
  { make: () => 'git add .', expected: [] },
  { make: (w) => `git checkout ${w}`, expected: [] },
  { make: () => 'git stash', expected: [] },
  { make: () => 'git reset --soft HEAD~1', expected: [] },
  { make: () => 'git clean -n', expected: [] },
  { make: () => 'git commit-tree abc', expected: [] },
  { make: () => 'ls -la', expected: [] },
  { make: () => 'npm test', expected: [] },
  { make: () => 'echo "git commit"', expected: [] },
  { make: () => 'grep -r "git push" .', expected: [] },
  { make: () => 'cat README.md', expected: [] },
];

const fragmentArb = (templates: readonly Template[]) =>
  fc.tuple(fc.constantFrom(...templates), wordArb, msgArb).map(([t, w, m]) => ({
    text: t.make(w, m),
    expected: t.expected,
  }));

const anyFragmentArb = fragmentArb([...COMMIT, ...PUBLISH, ...REWRITE, ...NONE]);
const noClassFragmentArb = fragmentArb(NONE);
const rewriteFragmentArb = fragmentArb(REWRITE);

type Fragment = { readonly text: string; readonly expected: readonly CommandClass[] };

const sepArb = fc.constantFrom(' ; ', ' && ', ' || ', ' | ', '\n');

function join(fragments: readonly Fragment[], seps: readonly string[], prefix: string): string {
  return prefix + fragments.map((f, i) => (i === 0 ? f.text : `${seps[i - 1] ?? ' ; '}${f.text}`)).join('');
}

const prefixArb = fc.oneof(
  fc.constant(''),
  wordArb.map((w) => `cd ${w} && `),
);

const chainArb = (fragArb: fc.Arbitrary<Fragment>) =>
  fc.record({
    fragments: fc.array(fragArb, { minLength: 1, maxLength: 5 }),
    seps: fc.array(sepArb, { minLength: 4, maxLength: 4 }),
    prefix: prefixArb,
  });

function expectedUnion(fragments: readonly Fragment[]): string[] {
  return [...new Set(fragments.flatMap((f) => f.expected))].sort();
}

function classesOf(command: string): string[] | 'unparsed' {
  const r = classifyCommand(command);
  return Object.hasOwn(r, 'unparsed') ? 'unparsed' : [...(r as { classes: readonly string[] }).classes].sort();
}

// Fragments that the shell structure layer cannot interpret.
const UNPARSED_FRAGMENTS: readonly ((w: string) => string)[] = [
  () => 'git commit -m "oops',
  () => "git commit -m 'oops",
  (w) => `echo $(git status ${w}`,
  (w) => `sleep ${w.length} &`,
  () => '(git status)',
  () => 'diff <(ls) b',
  () => 'tee >(cat)',
];

describe('Property 19: command classification', () => {
  it('(a) chain classes equal the union of each fragment\'s expected classes', () => {
    fc.assert(
      fc.property(chainArb(anyFragmentArb), ({ fragments, seps, prefix }) => {
        expect(classesOf(join(fragments, seps, prefix))).toEqual(expectedUnion(fragments));
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it('(b) a single fragment classifies to exactly its expected classes', () => {
    fc.assert(
      fc.property(anyFragmentArb, (f) => {
        expect(classesOf(f.text)).toEqual([...f.expected].sort());
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it('(c) a forced push is vcs_rewrite only, never vcs_publish', () => {
    fc.assert(
      fc.property(rewriteFragmentArb.filter((f) => f.text.startsWith('git push')), (f) => {
        expect(classesOf(f.text)).toEqual(['vcs_rewrite']);
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it('(d) chains of read-only git and ordinary commands have no classes', () => {
    fc.assert(
      fc.property(chainArb(noClassFragmentArb), ({ fragments, seps, prefix }) => {
        expect(classifyCommand(join(fragments, seps, prefix))).toEqual({ classes: [] });
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it('(e) quoted git text and echo/grep arguments produce no class', () => {
    const quotedArb = fc.tuple(
      fc.constantFrom('echo', 'grep -r', 'printf'),
      fc.constantFrom('git commit', 'git push', 'git push --force', 'git reset --hard', 'gh pr create'),
      fc.constantFrom('"', "'"),
    );
    fc.assert(
      fc.property(quotedArb, wordArb, ([cmd, text, q], w) => {
        expect(classifyCommand(`${cmd} ${q}${text} ${w}${q}`)).toEqual({ classes: [] });
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it('(f) a chain containing an unparseable fragment is unparsed', () => {
    const badArb = fc.tuple(fc.constantFrom(...UNPARSED_FRAGMENTS), wordArb).map(([make, w]) => ({
      text: make(w),
      expected: [] as readonly CommandClass[],
    }));
    fc.assert(
      fc.property(
        chainArb(anyFragmentArb),
        badArb,
        fc.nat(4),
        ({ fragments, seps, prefix }, bad, at) => {
          const idx = at % fragments.length;
          const replaced = fragments.map((f, i) => (i === idx ? bad : f));
          expect(classifyCommand(join(replaced, seps, prefix))).toEqual({ unparsed: true });
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });

  it('(g) reordering fragments does not change the class set', () => {
    fc.assert(
      fc.property(
        fc.array(anyFragmentArb, { minLength: 1, maxLength: 5 }).chain((fragments) =>
          fc.record({
            fragments: fc.constant(fragments),
            shuffled: fc.shuffledSubarray(fragments, { minLength: fragments.length, maxLength: fragments.length }),
            sep: sepArb,
          }),
        ),
        ({ fragments, shuffled, sep }) => {
          const original = classesOf(join(fragments, fragments.map(() => sep), ''));
          expect(classesOf(join(shuffled, shuffled.map(() => sep), ''))).toEqual(original);
          expect(original).toEqual(expectedUnion(fragments));
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });
});

describe('Property 19: unparsed trigger examples (confirm the generator pool)', () => {
  it.each(UNPARSED_FRAGMENTS.map((make) => make('abc')))('%s is unparsed', (text) => {
    expect(classifyCommand(text)).toEqual({ unparsed: true });
  });
});
