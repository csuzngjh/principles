/**
 * Property 4: mode declaration registration validation, round trip and
 * path confinement.
 *
 * For any valid ModeDeclarationV2, serialize-then-validate yields a deeply
 * equal object. For any single-point mutation (unknown top-level field,
 * illegal situation.class, over-long mode, empty acts, act id outside the
 * registry, broken act output, total size above 32KB, `__proto__` keys) the
 * validation fails and an error path points at the mutated place. For any
 * project root and candidate file path, `isDeclarationFilePath` agrees with a
 * naive reference model: accepted iff the normalized path is a `.json` file
 * strictly below `<root>/.principles/modes/`.
 *
 * Generators and the reference model are written independently of the
 * implementation (limits from design.md §2/§3).
 *
 * Validates: Requirements 3.1, 3.2, 3.3, 4.2
 */
import { describe, it, expect } from 'vitest';
import fc from 'fast-check';
import {
  MODE_DECLARATION_MAX_BYTES,
  isDeclarationFilePath,
  validateModeDeclarationV2,
  type ModeDeclarationContext,
} from '../rule-policy/mode-declaration.js';

const NUM_RUNS = 300;

type Rec = Record<string, unknown>;

const ctx: ModeDeclarationContext = { projectRoot: '/work/proj', platform: 'linux', requiredCustomCheckIds: undefined };

// ---------------------------------------------------------------------------
// Generators
// ---------------------------------------------------------------------------

const CHARS = ['a', 'Z', '7', '_', '中', 'é', '😀'] as const;
const PATHS = ['src', 'docs', 'src/a.ts', 'lib/x_y'] as const;

function text(max: number): fc.Arbitrary<string> {
  return fc
    .tuple(fc.integer({ min: 1, max: Math.min(max, 12) }), fc.constantFrom(...CHARS))
    .map(([n, ch]) => ch.repeat(n));
}

/** Non-empty text with optional surrounding whitespace; trimmed length stays within `max`. */
function paddedText(max: number): fc.Arbitrary<string> {
  return fc
    .tuple(fc.constantFrom('', ' ', '\t', '\n'), text(max), fc.constantFrom('', ' ', '  '))
    .map(([lead, core, trail]) => `${lead}${core}${trail}`);
}

const list = (item: fc.Arbitrary<unknown>, min: number, max: number): fc.Arbitrary<unknown[]> =>
  fc.array(item, { minLength: min, maxLength: max });

const actOutputs: Record<string, fc.Arbitrary<Rec>> = {
  clarify: fc.record({
    goal: text(1000),
    doneWhen: text(1000),
    constraints: list(text(500), 0, 3),
    openQuestions: list(fc.record({ question: text(500), assumption: text(500), ifWrong: text(500) }), 0, 3),
  }),
  investigate: fc.record({
    findings: list(fc.record({ fact: text(1000), evidence: text(500), verified: fc.boolean() }), 1, 3),
    existing: list(text(500), 0, 3),
    affected: list(text(300), 0, 3),
  }),
  weigh: fc
    .record({ summaries: list(text(1000), 2, 4), rationale: text(2000), givenUp: text(1000), pick: fc.nat() })
    .map(({ summaries, rationale, givenUp, pick }) => {
      const options = summaries.map((summary, i) => ({ name: `opt-${i}`, summary, pros: [], cons: [] }));
      return { options, choice: `opt-${pick % options.length}`, rationale, givenUp };
    }),
  anticipate: fc.record({
    risks: list(fc.record({ risk: text(500), howDetected: text(500) }), 1, 3),
    irreversible: list(text(300), 0, 3),
    rollback: text(2000),
  }),
  diagnose: fc.record({
    symptom: text(2000),
    reproduction: text(1000),
    hypotheses: list(fc.record({ cause: text(500), check: text(500) }), 1, 3),
    nextStep: text(1000),
  }),
  scope: fc.record({ inScope: list(fc.constantFrom(...PATHS), 1, 4), outOfScope: list(text(300), 0, 3) }),
  verify: fc.record({
    checks: list(fc.record({ what: text(300), how: text(500), result: fc.constantFrom('pass', 'fail', 'not_run') }), 1, 3),
    gaps: list(text(300), 0, 3),
  }),
  escalate: fc.record({
    question: text(2000),
    options: list(text(300), 1, 4),
    recommendation: text(1000),
    ifUndecided: text(1000),
  }),
};

/** One required field per act, used by the broken-act-output mutation. */
const REQUIRED_FIELD: Record<string, string> = {
  clarify: 'goal',
  investigate: 'findings',
  weigh: 'choice',
  anticipate: 'rollback',
  diagnose: 'symptom',
  scope: 'inScope',
  verify: 'checks',
  escalate: 'question',
};

const ACT_IDS = Object.keys(actOutputs);

const actsArb: fc.Arbitrary<Rec> = fc
  .uniqueArray(fc.constantFrom(...ACT_IDS), { minLength: 1, maxLength: 4 })
  .chain((ids) =>
    fc.tuple(...ids.map((id) => (actOutputs[id] ?? fc.constant({})).map((out): [string, Rec] => [id, out]))),
  )
  .map((entries) => Object.fromEntries(entries));

const decisionBasisArb: fc.Arbitrary<Rec> = fc.record({
  principles: fc.uniqueArray(fc.constantFrom('p-1', 'p-2', 'p-3', 'p-4'), { minLength: 0, maxLength: 4 })
    .map((ids) => ids.map((principleId) => ({ principleId }))),
  rationale: fc.integer({ min: 10, max: 40 }).map((n) => 'r'.repeat(n)),
});

const declarationArb: fc.Arbitrary<Rec> = fc.record({
  version: fc.constant(2),
  situation: fc.record({
    class: fc.constantFrom('routine', 'substantial', 'high_stakes', 'blocked', 'closing'),
    reason: paddedText(500),
  }),
  mode: paddedText(40),
  acts: actsArb,
  decisionBasis: decisionBasisArb,
});

// ---------------------------------------------------------------------------
// Mutations
// ---------------------------------------------------------------------------

interface Mutation {
  kind: string;
  /** Error path (or prefix) expected for the mutated place. */
  target: string;
  build: (d: Rec) => unknown;
}

function actsOf(d: Rec): Rec {
  return d.acts as Rec;
}

/** Valid per-field, but serializes to more than 32KB in total. */
function oversizedClarify(): Rec {
  const long = (ch: string, n: number): string => ch.repeat(n);
  return {
    goal: long('中', 1000),
    doneWhen: long('é', 1000),
    constraints: Array.from({ length: 20 }, () => long('c', 500)),
    openQuestions: Array.from({ length: 20 }, () => ({
      question: long('q', 500),
      assumption: long('a', 500),
      ifWrong: long('w', 500),
    })),
  };
}

function mutations(d: Rec): Mutation[] {
  const text0 = JSON.stringify(d);
  const act = Object.keys(actsOf(d))[0] ?? 'clarify';
  const field = REQUIRED_FIELD[act] ?? 'goal';
  return [
    { kind: 'unknown-top-field', target: 'zzUnknown', build: (x) => ({ ...x, zzUnknown: 1 }) },
    {
      kind: 'illegal-situation-class',
      target: 'situation.class',
      build: (x) => ({ ...x, situation: { ...(x.situation as Rec), class: 'urgent' } }),
    },
    { kind: 'mode-too-long', target: 'mode', build: (x) => ({ ...x, mode: 'm'.repeat(41) }) },
    { kind: 'acts-empty', target: 'acts', build: (x) => ({ ...x, acts: {} }) },
    {
      kind: 'acts-unknown-id',
      target: 'acts.ghost',
      build: (x) => ({ ...x, acts: { ...actsOf(x), ghost: { a: 1 } } }),
    },
    {
      kind: 'act-output-broken',
      target: `acts.${act}`,
      build: (x) => {
        const copy = structuredClone(x);
        Reflect.deleteProperty(actsOf(copy)[act] as Rec, field);
        return copy;
      },
    },
    { kind: 'oversize', target: '$', build: (x) => ({ ...x, acts: { clarify: oversizedClarify() } }) },
    {
      kind: 'proto-top-level',
      target: '__proto__',
      build: () => JSON.parse(text0.replace('{"version"', '{"__proto__":{"x":1},"version"')) as unknown,
    },
    {
      kind: 'proto-in-acts',
      target: 'acts.__proto__',
      build: () => JSON.parse(text0.replace('"acts":{', '"acts":{"__proto__":{"x":1},')) as unknown,
    },
  ];
}

// ---------------------------------------------------------------------------
// Path reference model (naive, independent of the implementation)
// ---------------------------------------------------------------------------

function resolveSegments(raw: string): string[] | null {
  const out: string[] = [];
  for (const seg of raw.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') {
      if (out.length === 0) return null;
      out.pop();
    } else {
      out.push(seg);
    }
  }
  return out;
}

function referenceAccepts(file: string, root: string, platform: string): boolean {
  const win = platform === 'win32';
  const norm = (s: string): string => (win ? s.toLowerCase().replace(/\\/g, '/') : s);
  const f = norm(file);
  const r = norm(root);
  if (win && f.slice(0, 2) !== r.slice(0, 2)) return false;
  const fs = resolveSegments(win ? f.slice(2) : f);
  const rs = resolveSegments(win ? r.slice(2) : r);
  if (fs === null || rs === null) return false;
  if (fs.length < rs.length + 3) return false;
  if (!rs.every((seg, i) => fs[i] === seg)) return false;
  if (fs[rs.length] !== '.principles' || fs[rs.length + 1] !== 'modes') return false;
  return (fs.at(-1) ?? '').endsWith('.json');
}

const PREFIXES = ['', './', 'x/../', '../', '../proj/', 'sub/../', '../../'] as const;
const MIDS = [
  '.principles/modes',
  '.principles/modes-x',
  '.principles/mode',
  '.principles',
  '.principles/modes/sub',
  '.principles/modes/..',
  '.Principles/Modes',
  'other',
] as const;
const LEAVES = ['', 'a.json', 'a.JSON', 'a.txt', 'a', 'a.json.bak', '.json', 'sub/a.json'] as const;

interface PathCase {
  platform: string;
  root: string;
  file: string;
}

const pathCaseArb: fc.Arbitrary<PathCase> = fc
  .record({
    platform: fc.constantFrom('linux', 'win32'),
    prefix: fc.constantFrom(...PREFIXES),
    mid: fc.constantFrom(...MIDS),
    leaf: fc.constantFrom(...LEAVES),
    sep: fc.constantFrom('/', '\\', '//'),
    upperTail: fc.boolean(),
    lowerRoot: fc.boolean(),
    otherDrive: fc.boolean(),
    outside: fc.boolean(),
  })
  .map(({ platform, prefix, mid, leaf, sep, upperTail, lowerRoot, otherDrive, outside }) => {
    const win = platform === 'win32';
    let tail = `${prefix}${mid}${leaf === '' ? '' : `/${leaf}`}`;
    if (upperTail) tail = tail.toUpperCase();
    const rootText = win ? 'C:\\Users\\dev\\proj' : '/home/dev/proj';
    const root = win && lowerRoot ? rootText.toLowerCase() : rootText;
    const sepForPlatform = win ? sep : '/';
    const joinedTail = sepForPlatform === '/' ? tail : tail.replace(/\//g, sepForPlatform);
    let base = outside ? (win ? 'C:\\Users\\dev\\elsewhere' : '/home/dev/elsewhere') : rootText;
    if (win && otherDrive) base = `D${base.slice(1)}`;
    return { platform, root, file: `${base}${win ? '\\' : '/'}${joinedTail}` };
  });

// ---------------------------------------------------------------------------
// Properties
// ---------------------------------------------------------------------------

describe('Property 4: mode declaration validation, round trip and path confinement', () => {
  it('Property 4: serialize-then-validate returns a deeply equal declaration', () => {
    fc.assert(
      fc.property(declarationArb, (declaration) => {
        const outcome = validateModeDeclarationV2(JSON.parse(JSON.stringify(declaration)) as unknown, ctx);
        expect(outcome.ok, JSON.stringify(outcome)).toBe(true);
        if (outcome.ok) expect(outcome.declaration).toEqual(declaration);
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it('Property 4: every single-point mutation is rejected with an error path at the mutated place', () => {
    const seen = new Set<string>();
    fc.assert(
      fc.property(declarationArb, fc.nat(), (declaration, pick) => {
        const all = mutations(declaration);
        const mutation = all[pick % all.length];
        if (mutation === undefined) throw new Error('no mutation');
        seen.add(mutation.kind);
        const candidate = mutation.build(declaration);
        const outcome = validateModeDeclarationV2(candidate, ctx);
        expect(outcome.ok, `${mutation.kind} should be rejected`).toBe(false);
        if (!outcome.ok) {
          const hit = outcome.errors.some(
            (e) => e.path === mutation.target || e.path.startsWith(`${mutation.target}.`),
          );
          expect(hit, `${mutation.kind}: ${JSON.stringify(outcome.errors)} must point at ${mutation.target}`).toBe(true);
        }
      }),
      { numRuns: NUM_RUNS },
    );
    expect(seen.size).toBe(9);
  });

  it('Property 4: the oversize mutation exceeds the 32KB limit while each field stays valid', () => {
    expect(Buffer.byteLength(JSON.stringify({ acts: { clarify: oversizedClarify() } }), 'utf8')).toBeGreaterThan(
      MODE_DECLARATION_MAX_BYTES,
    );
    expect(MODE_DECLARATION_MAX_BYTES).toBe(32768);
  });

  it('Property 4: isDeclarationFilePath agrees with the reference model', () => {
    let accepted = 0;
    fc.assert(
      fc.property(pathCaseArb, ({ platform, root, file }) => {
        const expected = referenceAccepts(file, root, platform);
        if (expected) accepted += 1;
        expect(isDeclarationFilePath(file, root, platform), `${platform} ${root} | ${file}`).toBe(expected);
      }),
      { numRuns: 600 },
    );
    expect(accepted).toBeGreaterThan(0);
  });
});
