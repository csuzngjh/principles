/**
 * Generators for the Rule_Expression property tests (Properties 21-23).
 *
 * Independent of the code under test: enum lists, fact types and prefix syntax
 * are written out here, nothing is imported from `rule-expression.ts` except
 * TYPES. A valid expression is built by target type, so most of what the
 * generators produce is accepted by the checker; invalid expressions are valid
 * ones with one node replaced by a snippet that is invalid on its own.
 */
import fc from 'fast-check';
import type { FactId } from '../../rule-policy/fact-catalog.js';
import type { CmpOp, Expr, ExprFacts, HistoryFilter, HistoryRow } from '../../rule-policy/rule-expression.js';

export const KINDS = ['read', 'search', 'write', 'execute', 'agent', 'communicate', 'other'] as const;
export const CLASSES = ['vcs_commit', 'vcs_publish', 'vcs_rewrite'] as const;
export const RISKS = ['safe', 'normal', 'dangerous', 'unknown'] as const;
export const SITUATIONS = ['routine', 'substantial', 'high_stakes', 'blocked', 'closing'] as const;
export const GATES = ['approved', 'not_approved', 'not_required', 'unknown'] as const;
export const OUTCOMES = ['success', 'failure', 'unknown'] as const;
export const TOOLS = ['Edit', 'Write', 'Bash', 'Read', 'Task'] as const;
const SEGMENTS = ['src', 'docs', 'a', 'b', 'test'] as const;

export type Prim = boolean | number | string | readonly string[];
export type FactKind = 'bool' | 'number' | 'text' | 'textlist' | 'pathlist' | 'time' | 'history';

interface FactSpec {
  readonly kind: FactKind;
  readonly values?: readonly string[];
}

/** Written out by hand from the design's Fact_Catalog table. */
export const FACT_TABLE: Readonly<Record<FactId, FactSpec>> = {
  'action.kind': { kind: 'text', values: KINDS },
  'action.tool': { kind: 'text' },
  'action.targets': { kind: 'pathlist' },
  'action.commandClasses': { kind: 'textlist', values: CLASSES },
  'action.bashRisk': { kind: 'text', values: RISKS },
  'action.isSensitivePath': { kind: 'bool' },
  'session.writeTargets': { kind: 'number' },
  'session.hasWrites': { kind: 'bool' },
  'turn.hasWrites': { kind: 'bool' },
  'session.lastWriteAt': { kind: 'time' },
  'session.toolFailureStreak': { kind: 'number' },
  'session.toolFailureStreakStartAt': { kind: 'time' },
  'session.failRate15': { kind: 'number' },
  'session.spiralRiskScore': { kind: 'number' },
  'session.previousHighImpactAt': { kind: 'time' },
  'mode.latestSituationClass': { kind: 'text', values: SITUATIONS },
  'designGate.resolution': { kind: 'text', values: GATES },
  history: { kind: 'history' },
};

/** Own-key shape test that narrows a union (rc-5: never `in`). */
export function has<K extends string, T extends object>(value: T, key: K): value is Extract<T, Readonly<Record<K, unknown>>> {
  return Object.hasOwn(value, key);
}

export const ALL_FACT_IDS = Object.keys(FACT_TABLE) as FactId[];
export const READABLE_FACT_IDS = ALL_FACT_IDS.filter((id) => id !== 'history');
const TEXT_FACT_IDS: readonly FactId[] = ['action.kind', 'action.tool', 'action.bashRisk', 'mode.latestSituationClass', 'designGate.resolution'];
const TIME_FACT_IDS: readonly FactId[] = ['session.lastWriteAt', 'session.toolFailureStreakStartAt', 'session.previousHighImpactAt'];

// ─── Fact assignments ─────────────────────────────────────────────────────────

export type Slot =
  | { readonly kind: 'value'; readonly value: Prim | readonly HistoryRow[] }
  | { readonly kind: 'marker'; readonly reason: string }
  | { readonly kind: 'missing' }
  | { readonly kind: 'mistyped' }
  | { readonly kind: 'badTime'; readonly value?: 'unparseable' | 'timezoneless' | 'dateOnly' | 'impossibleDate' };

export type Slots = Readonly<Record<FactId, Slot>>;

const keyArb = fc.array(fc.constantFrom(...SEGMENTS), { minLength: 1, maxLength: 3 }).map((parts) => parts.join('/'));
const targetsArb = fc.array(keyArb, { maxLength: 12 });
const timeArb = fc
  .tuple(fc.integer({ min: 0, max: 5 }), fc.boolean())
  .map(([step, iso]) => {
    const millis = 1_780_000_000_000 + step * 1000;
    return iso ? new Date(millis).toISOString() : millis;
  });

const rowArb: fc.Arbitrary<HistoryRow> = fc.record({
  kind: fc.constantFrom(...KINDS),
  tool: fc.constantFrom(...TOOLS),
  outcome: fc.constantFrom(...OUTCOMES),
  commandClasses: fc.subarray([...CLASSES]),
  targets: fc.array(keyArb, { maxLength: 3 }),
});

const historyArb: fc.Arbitrary<readonly HistoryRow[]> = fc.oneof(
  { weight: 4, arbitrary: fc.array(rowArb, { maxLength: 8 }) },
  { weight: 1, arbitrary: fc.array(rowArb, { maxLength: 100 }) },
);

function valueArb(id: FactId): fc.Arbitrary<Prim | readonly HistoryRow[]> {
  const spec = FACT_TABLE[id];
  switch (spec.kind) {
    case 'bool': return fc.boolean();
    case 'number': return fc.integer({ min: 0, max: 15 });
    case 'text': return fc.constantFrom(...(spec.values ?? TOOLS));
    case 'textlist': return fc.subarray([...(spec.values ?? CLASSES)]);
    case 'pathlist': return targetsArb;
    case 'time': return timeArb;
    case 'history': return historyArb;
  }
}

function valueSlotArb(id: FactId): fc.Arbitrary<Slot> {
  return valueArb(id).map((value) => ({ kind: 'value', value }));
}

function slotArb(id: FactId): fc.Arbitrary<Slot> {
  const nonValue: { weight: number; arbitrary: fc.Arbitrary<Slot> }[] = [
    { weight: 1, arbitrary: fc.constantFrom('not_collected', 'stale').map((reason) => ({ kind: 'marker', reason })) },
    { weight: 1, arbitrary: fc.constant<Slot>({ kind: 'missing' }) },
    { weight: 1, arbitrary: fc.constant<Slot>({ kind: 'mistyped' }) },
  ];
  if (FACT_TABLE[id].kind === 'time') {
    nonValue.push({
      weight: 1,
      arbitrary: fc.constantFrom<Slot>(
        { kind: 'badTime', value: 'unparseable' },
        { kind: 'badTime', value: 'timezoneless' },
        { kind: 'badTime', value: 'dateOnly' },
        { kind: 'badTime', value: 'impossibleDate' },
      ),
    });
  }
  return fc.oneof({ weight: 6, arbitrary: valueSlotArb(id) }, ...nonValue);
}

function hasEveryFactSlot(slots: Readonly<Record<string, Slot>>): slots is Slots {
  return ALL_FACT_IDS.every((id) => Object.hasOwn(slots, id));
}

function recordOf(make: (id: FactId) => fc.Arbitrary<Slot>): fc.Arbitrary<Slots> {
  const model = Object.fromEntries(ALL_FACT_IDS.map((id) => [id, make(id)]));
  return fc.record(model).map((slots) => {
    if (!hasEveryFactSlot(slots)) throw new Error('slot generator produced a record that misses a fact id');
    return slots;
  });
}

/** Every fact: a legal value, an unknown marker, missing, mistyped or (time) unparseable. */
export const slotsArb: fc.Arbitrary<Slots> = recordOf(slotArb);
/** Every fact carries a legal value. */
export const valueSlotsArb: fc.Arbitrary<Slots> = recordOf(valueSlotArb);

const MISTYPED: Readonly<Record<FactKind, unknown>> = {
  bool: 'yes',
  number: '7',
  text: 7,
  textlist: 'read',
  pathlist: [1, 2],
  time: true,
  history: 'rows',
};

const BAD_TIMES = {
  unparseable: 'soon',
  timezoneless: '2026-01-01T10:00:00',
  dateOnly: '2026-01-01',
  impossibleDate: '2026-02-30T00:00:00Z',
} as const;

/** The assignment as the evaluator receives it. Missing facts are absent keys. */
export function materialize(slots: Slots): ExprFacts {
  const out: Record<string, unknown> = {};
  for (const id of ALL_FACT_IDS) {
    const slot = slots[id];
    if (slot.kind === 'value') out[id] = slot.value;
    else if (slot.kind === 'marker') out[id] = { unknown: true, reason: slot.reason };
    else if (slot.kind === 'mistyped') out[id] = MISTYPED[FACT_TABLE[id].kind];
    else if (slot.kind === 'badTime') out[id] = BAD_TIMES[slot.value ?? 'unparseable'];
  }
  return out;
}

// ─── Valid expressions ────────────────────────────────────────────────────────

const OPS: readonly CmpOp[] = ['==', '!=', '>', '>=', '<', '<='];
const fact = (id: FactId): Expr => ({ fact: id });
const constant = (value: boolean | number | string | readonly string[]): Expr => ({ const: value });

const prefixArb = fc
  .tuple(fc.array(fc.constantFrom(...SEGMENTS), { minLength: 1, maxLength: 2 }), fc.boolean())
  .map(([parts, slash]) => parts.join('/') + (slash ? '/' : ''));

const filterArb: fc.Arbitrary<HistoryFilter> = fc.record(
  {
    kind: fc.subarray([...KINDS], { minLength: 1 }),
    tool: fc.subarray([...TOOLS], { minLength: 1 }),
    outcome: fc.subarray([...OUTCOMES], { minLength: 1 }),
    commandClass: fc.subarray([...CLASSES], { minLength: 1 }),
    under: fc.array(prefixArb, { minLength: 1, maxLength: 2 }),
  },
  { requiredKeys: [] },
);

const windowArb = fc.option(fc.oneof(fc.integer({ min: 1, max: 5 }), fc.integer({ min: 1, max: 100 })), { nil: undefined });

const countHistoryArb: fc.Arbitrary<Expr> = fc
  .tuple(filterArb, windowArb)
  .map(([countHistory, window]) => (window === undefined ? { countHistory } : { countHistory, window }));

const numberOperandArb: fc.Arbitrary<Expr> = fc.oneof(
  fc.constantFrom<FactId>('session.writeTargets', 'session.toolFailureStreak').map(fact),
  fc.integer({ min: 0, max: 15 }).map(constant),
  countHistoryArb,
);

function isWriteTargetsFact(expr: Expr): boolean {
  return typeof expr === 'object' && expr !== null && Object.hasOwn(expr, 'fact') && Reflect.get(expr, 'fact') === 'session.writeTargets';
}

const cmpNumberArb: fc.Arbitrary<Expr> = fc
  .tuple(fc.constantFrom(...OPS), numberOperandArb, numberOperandArb)
  .map(([cmp, left, right]) => {
    const leftLower = isWriteTargetsFact(left);
    const rightLower = isWriteTargetsFact(right);
    if (leftLower && rightLower) return { cmp: '>', left, right: constant(1) };
    if (leftLower && cmp !== '>' && cmp !== '>=') return { cmp: '>', left, right };
    if (rightLower && cmp !== '<' && cmp !== '<=') return { cmp: '<', left, right };
    return { cmp, left, right };
  });

function textConstArb(id: FactId): fc.Arbitrary<Expr> {
  return fc.constantFrom(...(FACT_TABLE[id].values ?? TOOLS)).map(constant);
}

const cmpTextArb: fc.Arbitrary<Expr> = fc.constantFrom(...TEXT_FACT_IDS).chain((id) =>
  fc
    .tuple(
      fc.constantFrom<CmpOp>('==', '!='),
      fc.oneof(textConstArb(id), fc.constantFrom(...TEXT_FACT_IDS).map(fact)),
      fc.boolean(),
    )
    .map(([cmp, other, swap]): Expr => (swap ? { cmp, left: other, right: fact(id) } : { cmp, left: fact(id), right: other })),
);

const cmpTimeArb: fc.Arbitrary<Expr> = fc
  .tuple(fc.constantFrom(...OPS), fc.constantFrom(...TIME_FACT_IDS), fc.constantFrom(...TIME_FACT_IDS))
  .map(([cmp, left, right]) => ({ cmp, left: fact(left), right: fact(right) }));

const inArb: fc.Arbitrary<Expr> = fc.constantFrom(...TEXT_FACT_IDS).chain((id) =>
  fc.subarray([...(FACT_TABLE[id].values ?? TOOLS)]).map((list): Expr => ({ in: fact(id), list: constant(list) })),
);

const anyInArb: fc.Arbitrary<Expr> = fc
  .tuple(fc.subarray([...CLASSES]), fc.boolean())
  .map(([list, factOnLeft]): Expr =>
    factOnLeft ? { anyIn: fact('action.commandClasses'), list: constant(list) } : { anyIn: constant(list), list: fact('action.commandClasses') },
  );

const prefixesArb = fc.array(prefixArb, { minLength: 1, maxLength: 3 });
const anyUnderArb: fc.Arbitrary<Expr> = prefixesArb.map((prefixes) => ({ anyUnder: fact('action.targets'), prefixes }));
const allUnderArb: fc.Arbitrary<Expr> = prefixesArb.map((prefixes) => ({ allUnder: fact('action.targets'), prefixes }));
const knownArb: fc.Arbitrary<Expr> = fc.constantFrom(...READABLE_FACT_IDS).map((known) => ({ known }));
const boolFactArb: fc.Arbitrary<Expr> = fc.constantFrom<FactId>('action.isSensitivePath', 'session.hasWrites').map(fact);
const boolConstArb: fc.Arbitrary<Expr> = fc.boolean().map(constant);

export const leafArb: fc.Arbitrary<Expr> = fc.oneof(
  { weight: 1, arbitrary: knownArb },
  { weight: 3, arbitrary: cmpNumberArb },
  { weight: 2, arbitrary: cmpTextArb },
  { weight: 2, arbitrary: cmpTimeArb },
  { weight: 2, arbitrary: inArb },
  { weight: 2, arbitrary: anyInArb },
  { weight: 2, arbitrary: anyUnderArb },
  { weight: 2, arbitrary: allUnderArb },
  { weight: 1, arbitrary: boolFactArb },
  { weight: 1, arbitrary: boolConstArb },
);

/** Roughly <= 60 nodes and depth <= 8: well under the checker's 200 / 12. */
function boolExpr(depth: number): fc.Arbitrary<Expr> {
  if (depth <= 0) return leafArb;
  const child = boolExpr(depth - 1);
  const children = fc.array(child, { minLength: 2, maxLength: depth === 3 ? 3 : 2 });
  return fc.oneof(
    { weight: depth === 3 ? 1 : 3, arbitrary: leafArb },
    { weight: 2, arbitrary: children.map((and): Expr => ({ and })) },
    { weight: 2, arbitrary: children.map((or): Expr => ({ or })) },
    { weight: 1, arbitrary: child.map((not): Expr => ({ not })) },
  );
}

export const validExprArb: fc.Arbitrary<Expr> = boolExpr(3);

// ─── Invalid expressions ──────────────────────────────────────────────────────

const protoKeyNode: unknown = JSON.parse('{"__proto__":{"const":true},"const":true}');
const tooLong = 'x'.repeat(201);
const okFilter = {};

/** Each snippet is invalid on its own, so it is invalid at any position of a tree. */
export const INVALID_SNIPPETS: readonly { readonly label: string; readonly value: unknown }[] = [
  { label: 'unknown fact', value: { fact: 'no.such' } },
  { label: 'inherited name as fact', value: { fact: 'toString' } },
  { label: 'history read directly', value: { fact: 'history' } },
  { label: 'known(history)', value: { known: 'history' } },
  { label: 'known unknown fact', value: { known: 'no.such' } },
  { label: '__proto__ own key', value: protoKeyNode },
  { label: 'constructor key', value: { const: true, constructor: 1 } },
  { label: 'two shape keys', value: { const: true, fact: 'action.isSensitivePath' } },
  { label: 'empty object', value: {} },
  { label: 'unknown shape', value: { zzz: 1 } },
  { label: 'extra field', value: { const: true, extra: 1 } },
  { label: 'number as node', value: 42 },
  { label: 'string as node', value: 'action.kind' },
  { label: 'null as node', value: null },
  { label: 'array as node', value: [] },
  { label: 'boolean as node', value: true },
  { label: 'const null', value: { const: null } },
  { label: 'const object', value: { const: {} } },
  { label: 'const NaN', value: { const: Number.NaN } },
  { label: 'const Infinity', value: { const: Number.POSITIVE_INFINITY } },
  { label: 'const list of numbers', value: { const: [1] } },
  { label: 'empty and', value: { and: [] } },
  { label: 'empty or', value: { or: [] } },
  { label: 'and not a list', value: { and: { const: true } } },
  { label: 'non-bool in and', value: { and: [{ const: 'x' }] } },
  { label: 'non-bool in not', value: { not: { const: 1 } } },
  { label: 'non-bool in or', value: { or: [{ fact: 'session.writeTargets' }] } },
  { label: 'bad cmp operator', value: { cmp: '=~', left: { const: 1 }, right: { const: 1 } } },
  { label: 'text with >', value: { cmp: '>', left: { fact: 'action.kind' }, right: { const: 'read' } } },
  { label: 'time vs constant', value: { cmp: '<', left: { fact: 'session.lastWriteAt' }, right: { const: 5 } } },
  { label: 'number vs text', value: { cmp: '==', left: { fact: 'session.writeTargets' }, right: { fact: 'action.kind' } } },
  { label: 'cmp on bool', value: { cmp: '==', left: { fact: 'session.hasWrites' }, right: { const: true } } },
  { label: 'cmp missing right', value: { cmp: '==', left: { const: 1 } } },
  { label: 'enum value outside the fact enum', value: { cmp: '==', left: { fact: 'action.kind' }, right: { const: 'zzz' } } },
  { label: 'in: list not constant', value: { in: { fact: 'action.kind' }, list: { fact: 'action.commandClasses' } } },
  { label: 'in: element outside enum', value: { in: { fact: 'action.kind' }, list: { const: ['zzz'] } } },
  { label: 'anyIn: element outside enum', value: { anyIn: { fact: 'action.commandClasses' }, list: { const: ['vcs_zzz'] } } },
  { label: 'anyIn on text', value: { anyIn: { fact: 'action.kind' }, list: { const: ['read'] } } },
  { label: 'prefix with ..', value: { anyUnder: { fact: 'action.targets' }, prefixes: ['../x'] } },
  { label: 'prefix with inner ..', value: { allUnder: { fact: 'action.targets' }, prefixes: ['a/../b'] } },
  { label: 'prefix with .', value: { anyUnder: { fact: 'action.targets' }, prefixes: ['a/./b'] } },
  { label: 'prefix wildcard *', value: { anyUnder: { fact: 'action.targets' }, prefixes: ['src/*'] } },
  { label: 'prefix wildcard ?', value: { anyUnder: { fact: 'action.targets' }, prefixes: ['sr?'] } },
  { label: 'prefix wildcard [', value: { anyUnder: { fact: 'action.targets' }, prefixes: ['s[rc]'] } },
  { label: 'absolute prefix', value: { anyUnder: { fact: 'action.targets' }, prefixes: ['/etc'] } },
  { label: 'drive prefix', value: { anyUnder: { fact: 'action.targets' }, prefixes: ['C:/x'] } },
  { label: 'backslash prefix', value: { anyUnder: { fact: 'action.targets' }, prefixes: ['a\\b'] } },
  { label: 'empty prefix', value: { anyUnder: { fact: 'action.targets' }, prefixes: [''] } },
  { label: 'empty prefix list', value: { anyUnder: { fact: 'action.targets' }, prefixes: [] } },
  { label: 'prefix list with a number', value: { anyUnder: { fact: 'action.targets' }, prefixes: [1] } },
  { label: 'prefix too long', value: { anyUnder: { fact: 'action.targets' }, prefixes: ['a'.repeat(201)] } },
  { label: 'under on a text fact', value: { anyUnder: { fact: 'action.tool' }, prefixes: ['src'] } },
  { label: 'countHistory window 0', value: { cmp: '>', left: { countHistory: okFilter, window: 0 }, right: { const: 1 } } },
  { label: 'countHistory window 101', value: { cmp: '>', left: { countHistory: okFilter, window: 101 }, right: { const: 1 } } },
  { label: 'countHistory window 1.5', value: { cmp: '>', left: { countHistory: okFilter, window: 1.5 }, right: { const: 1 } } },
  { label: 'countHistory window text', value: { cmp: '>', left: { countHistory: okFilter, window: '5' }, right: { const: 1 } } },
  { label: 'countHistory window NaN', value: { cmp: '>', left: { countHistory: okFilter, window: Number.NaN }, right: { const: 1 } } },
  { label: 'countHistory null filter', value: { cmp: '>', left: { countHistory: null }, right: { const: 1 } } },
  { label: 'countHistory bad kind', value: { cmp: '>', left: { countHistory: { kind: ['zzz'] } }, right: { const: 1 } } },
  { label: 'countHistory bad outcome', value: { cmp: '>', left: { countHistory: { outcome: ['maybe'] } }, right: { const: 1 } } },
  { label: 'countHistory unknown filter key', value: { cmp: '>', left: { countHistory: { zzz: ['x'] } }, right: { const: 1 } } },
  { label: 'countHistory under with ..', value: { cmp: '>', left: { countHistory: { under: ['../x'] } }, right: { const: 1 } } },
  { label: 'countHistory proto key', value: { cmp: '>', left: { countHistory: JSON.parse('{"__proto__":["x"]}') as unknown }, right: { const: 1 } } },
  { label: 'string const too long', value: { cmp: '==', left: { fact: 'action.tool' }, right: { const: tooLong } } },
  { label: 'list const too long', value: { in: { fact: 'action.tool' }, list: { const: Array.from({ length: 51 }, (_, i) => `t${i}`) } } },
  { label: 'list item too long', value: { in: { fact: 'action.tool' }, list: { const: [tooLong] } } },
  { label: 'and with 21 children', value: { and: Array.from({ length: 21 }, () => ({ const: true })) } },
  { label: 'more than 12 own keys', value: Object.fromEntries(Array.from({ length: 13 }, (_, i) => [`k${i}`, i])) },
];

export function countNodes(expr: Expr): number {
  if (has(expr, 'and')) return 1 + expr.and.reduce((sum, child) => sum + countNodes(child), 0);
  if (has(expr, 'or')) return 1 + expr.or.reduce((sum, child) => sum + countNodes(child), 0);
  if (has(expr, 'not')) return 1 + countNodes(expr.not);
  if (has(expr, 'cmp')) return 1 + countNodes(expr.left) + countNodes(expr.right);
  if (has(expr, 'in')) return 1 + countNodes(expr.in) + countNodes(expr.list);
  if (has(expr, 'anyIn')) return 1 + countNodes(expr.anyIn) + countNodes(expr.list);
  if (has(expr, 'anyUnder')) return 1 + countNodes(expr.anyUnder);
  if (has(expr, 'allUnder')) return 1 + countNodes(expr.allUnder);
  return 1;
}

export interface InsertedMutation {
  readonly expr: unknown;
  readonly label: string;
}

/** Replace the `target`-th node (pre-order, modulo node count) of `expr` by `snippet`. */
export function replaceNode(expr: Expr, spec: { readonly target: number; readonly snippet: unknown }): unknown {
  let counter = -1;
  const total = countNodes(expr);
  const wanted = spec.target % total;
  const walk = (node: Expr): unknown => {
    counter += 1;
    if (counter === wanted) return spec.snippet;
    if (has(node, 'and')) return { and: node.and.map(walk) };
    if (has(node, 'or')) return { or: node.or.map(walk) };
    if (has(node, 'not')) return { not: walk(node.not) };
    if (has(node, 'cmp')) {
      const left = walk(node.left);
      return { cmp: node.cmp, left, right: walk(node.right) };
    }
    if (has(node, 'in')) {
      const inner = walk(node.in);
      return { in: inner, list: walk(node.list) };
    }
    if (has(node, 'anyIn')) {
      const inner = walk(node.anyIn);
      return { anyIn: inner, list: walk(node.list) };
    }
    if (has(node, 'anyUnder')) return { anyUnder: walk(node.anyUnder), prefixes: node.prefixes };
    if (has(node, 'allUnder')) return { allUnder: walk(node.allUnder), prefixes: node.prefixes };
    return node;
  };
  return walk(expr);
}

export const mutatedExprArb: fc.Arbitrary<InsertedMutation> = fc
  .tuple(validExprArb, fc.nat({ max: 10_000 }), fc.constantFrom(...INVALID_SNIPPETS))
  .map(([expr, target, snippet]) => ({ expr: replaceNode(expr, { target, snippet: snippet.value }), label: snippet.label }));

// ── limit-class mutations ──

function nestNot(expr: unknown, levels: number): unknown {
  let out = expr;
  for (let i = 0; i < levels; i += 1) out = { not: out };
  return out;
}

const trueNode = { const: true };

/** Each builder returns an expression that breaks one numeric limit. */
export const LIMIT_BUILDERS: readonly { readonly label: string; readonly build: (inner: Expr, n: number) => unknown }[] = [
  { label: 'depth > 12 by nesting not', build: (inner, n) => nestNot(inner, 12 + (n % 40)) },
  { label: 'nodes > 200 by 20x20 and', build: (inner) => ({ and: [inner, ...Array.from({ length: 19 }, () => ({ and: Array.from({ length: 19 }, () => trueNode) }))] }) },
  { label: 'nodes > 200 by repeated copies', build: (inner) => ({ and: Array.from({ length: 20 }, () => ({ or: [inner, inner, inner, inner, inner, inner, inner, inner, inner, inner] })) }) },
  { label: 'children > 20', build: (inner, n) => ({ or: [inner, ...Array.from({ length: 20 + (n % 30) }, () => trueNode)] }) },
  { label: 'string const > 200', build: (_inner, n) => ({ cmp: '==', left: { fact: 'action.tool' }, right: { const: 'y'.repeat(201 + (n % 100)) } }) },
  { label: 'list const > 50', build: (_inner, n) => ({ in: { fact: 'action.tool' }, list: { const: Array.from({ length: 51 + (n % 50) }, (_, i) => `t${i}`) } }) },
  { label: 'prefix > 200', build: (_inner, n) => ({ anyUnder: { fact: 'action.targets' }, prefixes: ['p'.repeat(201 + (n % 50))] }) },
  { label: 'window > 100', build: (_inner, n) => ({ cmp: '>', left: { countHistory: {}, window: 101 + n }, right: { const: 0 } }) },
];

export const limitExprArb: fc.Arbitrary<{ readonly expr: unknown; readonly label: string }> = fc
  .tuple(validExprArb, fc.nat({ max: 1000 }), fc.constantFrom(...LIMIT_BUILDERS))
  .map(([inner, n, builder]) => ({ expr: builder.build(inner, n), label: builder.label }));

// ── arbitrary input ──

export const anythingArb: fc.Arbitrary<unknown> = fc.oneof(
  fc.jsonValue(),
  fc.anything({ withNullPrototype: true, withBigInt: true, withDate: true, withSparseArray: true, withTypedArray: true, withObjectString: true }),
);

// ─── Helpers for property bodies ──────────────────────────────────────────────

export interface FactRefs {
  /** Facts read by a value-reading leaf (`fact`, `countHistory` reads `history`). */
  readonly read: ReadonlySet<FactId>;
  /** Facts observed through `known`. */
  readonly known: ReadonlySet<FactId>;
}

export function collectRefs(expr: Expr): FactRefs {
  const read = new Set<FactId>();
  const known = new Set<FactId>();
  const walk = (node: Expr): void => {
    if (has(node, 'and')) node.and.forEach(walk);
    else if (has(node, 'or')) node.or.forEach(walk);
    else if (has(node, 'not')) walk(node.not);
    else if (has(node, 'cmp')) { walk(node.left); walk(node.right); }
    else if (has(node, 'in')) { walk(node.in); walk(node.list); }
    else if (has(node, 'anyIn')) { walk(node.anyIn); walk(node.list); }
    else if (has(node, 'anyUnder')) walk(node.anyUnder);
    else if (has(node, 'allUnder')) walk(node.allUnder);
    else if (has(node, 'fact')) read.add(node.fact);
    else if (has(node, 'known')) known.add(node.known);
    else if (has(node, 'countHistory')) read.add('history');
  };
  walk(expr);
  return { read, known };
}
