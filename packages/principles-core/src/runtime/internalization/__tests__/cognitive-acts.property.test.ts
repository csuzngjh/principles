/**
 * Property 3: cognitive-act output validation.
 *
 * For any act, follow-up id set and generator-built valid output,
 * `validateOutput` accepts. For any single-point mutation (missing required
 * field, unknown field, over-long string, wrong element type, prototype-
 * pollution key, weigh choice outside options, scope path equal to / outside
 * the root, illegal verify result, missing or extra follow-up answer) it
 * rejects and at least one error `path` points at the mutated field.
 *
 * The limit table below is written independently of the implementation's own
 * table (design.md §2), and drives both the generators and the mutation sites.
 *
 * Validates: Requirements 2.2, 2.6, 3.4
 */
import { describe, it, expect } from 'vitest';
import fc from 'fast-check';
import {
  COGNITIVE_ACTS,
  type ActValidationContext,
  type CognitiveActId,
  type ValidationOutcome,
} from '../rule-policy/cognitive-acts.js';

const NUM_RUNS = 300;

// ---------------------------------------------------------------------------
// Independent limit table (design.md §2)
// ---------------------------------------------------------------------------

type Spec =
  | { k: 's'; min: number; max: number }
  | { k: 'p' }
  | { k: 'b' }
  | { k: 'e'; values: readonly string[] }
  | { k: 'a'; min: number; max: number; item: Spec }
  | { k: 'o'; fields: Readonly<Record<string, { spec: Spec; optional?: boolean }>> };

const s = (max: number, min = 1): Spec => ({ k: 's', min, max });
const a = (item: Spec, min: number, max: number): Spec => ({ k: 'a', min, max, item });
const o = (fields: Record<string, { spec: Spec; optional?: boolean }>): Spec => ({ k: 'o', fields });
const f = (spec: Spec): { spec: Spec } => ({ spec });

const ACT_IDS: readonly CognitiveActId[] = [
  'clarify', 'investigate', 'weigh', 'anticipate', 'diagnose', 'scope', 'verify', 'escalate',
];

const SPECS: Record<CognitiveActId, Spec> = {
  clarify: o({
    goal: f(s(1000)),
    doneWhen: f(s(1000)),
    constraints: f(a(s(500), 0, 20)),
    openQuestions: f(a(o({ question: f(s(500)), assumption: f(s(500)), ifWrong: f(s(500)) }), 0, 20)),
  }),
  investigate: o({
    findings: f(a(o({ fact: f(s(1000)), evidence: f(s(500)), verified: f({ k: 'b' }) }), 1, 50)),
    existing: f(a(s(500), 0, 20)),
    affected: f(a(s(300), 0, 50)),
  }),
  weigh: o({
    options: f(
      a(o({ name: f(s(80)), summary: f(s(1000)), pros: f(a(s(300), 0, 10)), cons: f(a(s(300), 0, 10)) }), 2, 6),
    ),
    choice: f(s(80)),
    rationale: f(s(2000)),
    givenUp: f(s(1000)),
  }),
  anticipate: o({
    risks: f(a(o({ risk: f(s(500)), howDetected: f(s(500)) }), 1, 20)),
    irreversible: f(a(s(300), 0, 20)),
    rollback: f(s(2000)),
  }),
  diagnose: o({
    symptom: f(s(2000)),
    reproduction: f(s(1000)),
    hypotheses: f(a(o({ cause: f(s(500)), check: f(s(500)), result: { spec: s(1000, 0), optional: true } }), 1, 5)),
    nextStep: f(s(1000)),
  }),
  scope: o({ inScope: f(a({ k: 'p' }, 1, 50)), outOfScope: f(a(s(300), 0, 20)) }),
  verify: o({
    checks: f(
      a(o({ what: f(s(300)), how: f(s(500)), result: f({ k: 'e', values: ['pass', 'fail', 'not_run'] }) }), 1, 30),
    ),
    gaps: f(a(s(300), 0, 20)),
  }),
  escalate: o({
    question: f(s(2000)),
    options: f(a(s(300), 1, 6)),
    recommendation: f(s(1000)),
    ifUndecided: f(s(1000)),
  }),
};

// ---------------------------------------------------------------------------
// Generators
// ---------------------------------------------------------------------------

type Rec = Record<string, unknown>;

const WORD_CHARS = ['a', 'Z', '7', '_', '中', 'é'] as const;
const PATH_SEGMENTS = ['src', 'lib', 'docs', 'a.ts', 'x_y', 'Mixed.Case'] as const;

function textArb(min: number, max: number): fc.Arbitrary<string> {
  const length = fc.oneof(
    { weight: 6, arbitrary: fc.integer({ min, max: Math.min(max, min + 12) }) },
    { weight: 1, arbitrary: fc.constant(max) },
    { weight: 1, arbitrary: fc.constant(min) },
  );
  return fc.tuple(length, fc.constantFrom(...WORD_CHARS)).map(([n, ch]) => ch.repeat(n));
}

const pathArb: fc.Arbitrary<string> = fc
  .array(fc.constantFrom(...PATH_SEGMENTS), { minLength: 1, maxLength: 4 })
  .map((segments) => segments.join('/'));

function arrayArb(item: fc.Arbitrary<unknown>, min: number, max: number): fc.Arbitrary<unknown[]> {
  const small = fc.array(item, { minLength: min, maxLength: Math.min(max, min + 4) });
  const full = fc.array(item, { minLength: max, maxLength: max });
  return max <= 20 || max === 6 ? fc.oneof({ weight: 8, arbitrary: small }, { weight: 1, arbitrary: full }) : small;
}

function valueArb(spec: Spec): fc.Arbitrary<unknown> {
  switch (spec.k) {
    case 's':
      return textArb(spec.min, spec.max);
    case 'p':
      return pathArb;
    case 'b':
      return fc.boolean();
    case 'e':
      return fc.constantFrom(...spec.values);
    case 'a':
      return arrayArb(valueArb(spec.item), spec.min, spec.max);
    case 'o': {
      const model: Record<string, fc.Arbitrary<unknown>> = {};
      const requiredKeys: string[] = [];
      for (const [key, field] of Object.entries(spec.fields)) {
        model[key] = valueArb(field.spec);
        if (field.optional !== true) requiredKeys.push(key);
      }
      return fc.record(model, { requiredKeys });
    }
  }
}

/** weigh needs distinct option names and a choice drawn from them. */
const weighArb: fc.Arbitrary<Rec> = fc
  .record({
    names: fc.array(fc.integer({ min: 0, max: 60 }), { minLength: 2, maxLength: 6 }),
    base: valueArb(SPECS.weigh),
    pick: fc.nat(),
  })
  .map(({ names, base, pick }) => {
    const draft = base as Rec;
    const options = (draft.options as Rec[]).slice(0, names.length);
    while (options.length < names.length) options.push(structuredClone(options[0] as Rec));
    const named = options.map((option, index) => ({ ...option, name: `${'n'.repeat(names[index] ?? 0)}-${index}` }));
    return { ...draft, options: named, choice: named.at(pick % named.length)?.name ?? '' };
  });

const FOLLOW_UP_IDS = ['sec-1', 'style_2', 'x3', 'q5', 'check-A'] as const;

function actOutputArb(act: CognitiveActId): fc.Arbitrary<Rec> {
  return act === 'weigh' ? weighArb : (valueArb(SPECS[act]) as fc.Arbitrary<Rec>);
}

interface Scenario {
  act: CognitiveActId;
  ctx: ActValidationContext;
  output: Rec;
}

function scenarioFor(acts: readonly CognitiveActId[]): fc.Arbitrary<Scenario> {
  return fc
  .record({
    act: fc.constantFrom(...acts),
    platform: fc.constantFrom('win32', 'linux'),
    rootSegments: fc.array(fc.constantFrom('proj', 'work', 'My App', 'p1'), { minLength: 1, maxLength: 3 }),
    required: fc.uniqueArray(fc.constantFrom(...FOLLOW_UP_IDS), { maxLength: 3 }),
    emptyAnswers: fc.boolean(),
  })
  .chain(({ act, platform, rootSegments, required, emptyAnswers }) => {
    const projectRoot =
      platform === 'win32' ? `C:\\Users\\dev\\${rootSegments.join('\\')}` : `/home/dev/${rootSegments.join('/')}`;
    const ctx: ActValidationContext = { projectRoot, platform, requiredCustomCheckIds: required };
    return fc
      .tuple(actOutputArb(act), fc.array(textArb(1, 1000), { minLength: required.length, maxLength: required.length }))
      .map(([base, answers]): Scenario => {
        const output: Rec = { ...base };
        if (required.length > 0) {
          output.customAnswers = Object.fromEntries(required.map((id, i) => [id, answers[i]]));
        } else if (emptyAnswers) {
          output.customAnswers = {};
        }
        return { act, ctx, output };
      });
  });
}

const scenarioArb = scenarioFor(ACT_IDS);

// ---------------------------------------------------------------------------
// Mutation sites
// ---------------------------------------------------------------------------

type Key = string | number;

interface Site {
  kind: string;
  /** Expected path of the mutated field, in the validator's path format. */
  target: string;
  apply: (root: Rec) => void;
}

function at(root: unknown, ptr: readonly Key[]): unknown {
  let cur: unknown = root;
  for (const key of ptr) cur = typeof cur === 'object' && cur !== null ? Reflect.get(cur, key) : undefined;
  return cur;
}

function setAt(root: Rec, ptr: readonly Key[], value: unknown): void {
  const parent = at(root, ptr.slice(0, -1));
  const last = ptr.at(-1);
  if (typeof parent === 'object' && parent !== null && last !== undefined) Reflect.set(parent, last, value);
}

function defineOwn(target: unknown, key: string, value: unknown): void {
  if (typeof target === 'object' && target !== null) {
    Object.defineProperty(target, key, { value, enumerable: true, configurable: true, writable: true });
  }
}

const join = (parent: string, key: string): string => (parent === '' ? key : `${parent}.${key}`);

interface WalkArgs {
  value: unknown;
  spec: Spec;
  ptr: readonly Key[];
  target: string;
  sites: Site[];
}

function replaceSite(args: WalkArgs, kind: string, replacement: unknown): Site {
  const { ptr, target } = args;
  return { kind, target, apply: (root) => setAt(root, ptr, replacement) };
}

function walkScalar(args: WalkArgs): void {
  const { spec, sites } = args;
  if (spec.k === 's') {
    if (spec.min >= 1) {
      sites.push(replaceSite(args, 'string-empty', ''), replaceSite(args, 'string-blank', '   '));
    }
    sites.push(replaceSite(args, 'string-too-long', 'a'.repeat(spec.max + 1)));
    sites.push(replaceSite(args, 'wrong-type', 42), replaceSite(args, 'wrong-type', null));
  } else if (spec.k === 'p') {
    for (const bad of ['', '.', '..', '../x', 'a/../../x', '/abs/x', 'C:\\abs', '\\\\srv\\share', './']) {
      sites.push(replaceSite(args, 'scope-path', bad));
    }
    sites.push(replaceSite(args, 'string-too-long', 'a'.repeat(501)), replaceSite(args, 'wrong-type', 7));
  } else if (spec.k === 'b') {
    sites.push(replaceSite(args, 'wrong-type', 'yes'), replaceSite(args, 'wrong-type', 1));
  } else if (spec.k === 'e') {
    sites.push(replaceSite(args, 'enum-illegal', 'maybe'), replaceSite(args, 'enum-illegal', 42));
  }
}

function walk(args: WalkArgs): void {
  const { value, spec, ptr, target, sites } = args;
  if (spec.k === 'a' && Array.isArray(value)) {
    sites.push(replaceSite(args, 'wrong-type', 'not-an-array'));
    const sample: unknown = value[0];
    sites.push({
      kind: 'array-too-long',
      target,
      apply: (root) => setAt(root, ptr, Array.from({ length: spec.max + 1 }, () => structuredClone(sample))),
    });
    if (spec.min >= 1) {
      sites.push({ kind: 'array-too-short', target, apply: (root) => setAt(root, ptr, value.slice(0, spec.min - 1)) });
    }
    value.forEach((element, index) => {
      walk({ value: element, spec: spec.item, ptr: [...ptr, index], target: `${target}[${index}]`, sites });
    });
    return;
  }
  if (spec.k === 'o' && typeof value === 'object' && value !== null) {
    if (ptr.length > 0) sites.push(replaceSite(args, 'wrong-type', 'not-an-object'));
    const node = (root: Rec): unknown => at(root, ptr);
    sites.push({
      kind: 'unknown-field',
      target: join(target, 'zzUnknown'),
      apply: (root) => defineOwn(node(root), 'zzUnknown', 'x'),
    });
    for (const key of ['__proto__', 'constructor']) {
      sites.push({
        kind: 'forbidden-key',
        target: join(target, key),
        apply: (root) => defineOwn(node(root), key, 'x'),
      });
    }
    for (const [key, field] of Object.entries(spec.fields)) {
      if (field.optional !== true) {
        sites.push({
          kind: 'missing-required',
          target: join(target, key),
          apply: (root) => {
            const holder = node(root);
            if (typeof holder === 'object' && holder !== null) Reflect.deleteProperty(holder, key);
          },
        });
      }
      if (Object.hasOwn(value, key)) {
        walk({ value: Reflect.get(value, key), spec: field.spec, ptr: [...ptr, key], target: join(target, key), sites });
      }
    }
    return;
  }
  walkScalar(args);
}

function customAnswerSites(scenario: Scenario): Site[] {
  const sites: Site[] = [];
  const { required } = { required: scenario.ctx.requiredCustomCheckIds };
  const answers = (root: Rec): unknown => root.customAnswers;
  for (const id of required) {
    const target = `customAnswers.${id}`;
    sites.push({ kind: 'answer-missing', target, apply: (root) => void Reflect.deleteProperty(answers(root) as object, id) });
    sites.push({ kind: 'answer-empty', target, apply: (root) => void Reflect.set(answers(root) as object, id, '') });
    sites.push({
      kind: 'answer-too-long',
      target,
      apply: (root) => void Reflect.set(answers(root) as object, id, 'a'.repeat(1001)),
    });
    sites.push({ kind: 'answer-wrong-type', target, apply: (root) => void Reflect.set(answers(root) as object, id, 5) });
  }
  sites.push({
    kind: 'answer-extra-id',
    target: 'customAnswers.ghost-id',
    apply: (root) => {
      if (typeof root.customAnswers === 'object' && root.customAnswers !== null) {
        Reflect.set(root.customAnswers, 'ghost-id', 'answer');
      } else {
        root.customAnswers = { 'ghost-id': 'answer' };
      }
    },
  });
  if (required.length > 0 || scenario.output.customAnswers !== undefined) {
    for (const key of ['__proto__', 'constructor']) {
      sites.push({
        kind: 'answer-forbidden-key',
        target: `customAnswers.${key}`,
        apply: (root) => defineOwn(root.customAnswers, key, 'x'),
      });
    }
  }
  return sites;
}

function weighSites(output: Rec): Site[] {
  return Array.isArray(output.options)
    ? [{ kind: 'weigh-choice-not-in-options', target: 'choice', apply: (root) => void (root.choice = 'zz-not-an-option') }]
    : [];
}

function enumerateSites(scenario: Scenario): Site[] {
  const sites: Site[] = [];
  const { act, output } = scenario;
  // customAnswers is validated separately from the field table; walk the rest.
  const { customAnswers: omitted, ...rest } = output;
  void omitted;
  walk({ value: rest, spec: SPECS[act], ptr: [], target: '', sites });
  sites.push(...customAnswerSites(scenario));
  if (act === 'weigh') sites.push(...weighSites(output));
  return sites;
}

/** Pick a kind uniformly first so rare kinds (weigh choice, scope path) are not drowned out by field-level sites. */
function pickSite(sites: readonly Site[], pick: number, within: number): Site {
  const kinds = [...new Set(sites.map((site) => site.kind))];
  const ofKind = sites.filter((site) => site.kind === kinds[pick % kinds.length]);
  const chosen = ofKind.at(within % ofKind.length);
  if (chosen === undefined) throw new Error('no mutation sites available');
  return chosen;
}

function pointsAt(outcome: ValidationOutcome, target: string): boolean {
  if (outcome.ok) return false;
  return outcome.errors.some(
    (error) =>
      error.path === target || error.path.startsWith(`${target}.`) || error.path.startsWith(`${target}[`),
  );
}

function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

function validate(scenario: Scenario, value: unknown): ValidationOutcome {
  return COGNITIVE_ACTS[scenario.act].validateOutput(value, scenario.ctx);
}

// ---------------------------------------------------------------------------
// Properties
// ---------------------------------------------------------------------------

describe('Property 3: cognitive-act output validation', () => {
  it('Property 3: accepts every generator-built valid output', () => {
    fc.assert(
      fc.property(scenarioArb, (scenario) => {
        const outcome = validate(scenario, scenario.output);
        expect(outcome).toEqual({ ok: true });
      }),
      { numRuns: NUM_RUNS },
    );
  });

  const EXTRA_KINDS: Partial<Record<CognitiveActId, string>> = {
    weigh: 'weigh-choice-not-in-options',
    scope: 'scope-path',
    verify: 'enum-illegal',
  };

  it.each(ACT_IDS)('Property 3: %s rejects every single-point mutation and names the mutated field', (act) => {
    const kindsSeen = new Set<string>();
    fc.assert(
      fc.property(scenarioFor([act]), fc.nat(), fc.nat(), (scenario, pick, within) => {
        const site = pickSite(enumerateSites(scenario), pick, within);
        kindsSeen.add(site.kind);
        const mutated = structuredClone(scenario.output);
        site.apply(mutated);
        const outcome = validate(scenario, mutated);
        expect(outcome.ok, `${scenario.act} ${site.kind} @ ${site.target} should be rejected`).toBe(false);
        expect(
          pointsAt(outcome, site.target),
          `${scenario.act} ${site.kind}: errors ${JSON.stringify(outcome.ok ? [] : outcome.errors)} must point at ${site.target}`,
        ).toBe(true);
      }),
      { numRuns: NUM_RUNS },
    );
    const expected = [
      'missing-required', 'unknown-field', 'forbidden-key', 'wrong-type', 'array-too-long',
      'answer-missing', 'answer-extra-id', 'answer-forbidden-key', EXTRA_KINDS[act],
    ];
    for (const kind of expected) {
      if (kind !== undefined) expect(kindsSeen, `mutation kind ${kind} was never exercised`).toContain(kind);
    }
  });
  it('Property 3: validation is idempotent and never mutates its input', () => {
    fc.assert(
      fc.property(scenarioArb, fc.record({ pick: fc.nat(), within: fc.nat(), mutate: fc.boolean() }), (scenario, { pick, within, mutate }) => {
        const input = structuredClone(scenario.output);
        if (mutate) {
          pickSite(enumerateSites(scenario), pick, within).apply(input);
        }
        const snapshot = structuredClone(input);
        deepFreeze(input);
        const frozenCtx: ActValidationContext = {
          ...scenario.ctx,
          requiredCustomCheckIds: Object.freeze([...scenario.ctx.requiredCustomCheckIds]),
        };
        const validateFrozen = (): ValidationOutcome => COGNITIVE_ACTS[scenario.act].validateOutput(input, frozenCtx);
        const first = validateFrozen();
        const second = validateFrozen();
        expect(second).toEqual(first);
        expect(input).toEqual(snapshot);
        // A frozen input hides silent writes (Reflect.set returns false), so also check an unfrozen copy.
        const unfrozen = structuredClone(snapshot);
        COGNITIVE_ACTS[scenario.act].validateOutput(unfrozen, scenario.ctx);
        expect(unfrozen).toEqual(snapshot);
      }),
      { numRuns: NUM_RUNS },
    );
  });
});
