/**
 * Naive reference semantics for Rule_Expression (Properties 22 and 23).
 *
 * Written from the design's truth tables, with no call into the module under
 * test (type imports only). It recurses over the expression exactly as written,
 * evaluates every child (no short circuit) and works on the generators'
 * `Slots`, not on the materialized facts, so the "what is a legal value"
 * decision is made independently of the evaluator.
 */
import type { FactId } from '../../rule-policy/fact-catalog.js';
import type { Expr, HistoryFilter, HistoryRow, TraceLeaf, TraceOperand } from '../../rule-policy/rule-expression.js';
import { FACT_TABLE, has, type Prim, type Slots } from './rule-expression-generators.js';

export type Tri = 'true' | 'false' | 'unknown';

const AND: Readonly<Record<Tri, Readonly<Record<Tri, Tri>>>> = {
  true: { true: 'true', false: 'false', unknown: 'unknown' },
  false: { true: 'false', false: 'false', unknown: 'false' },
  unknown: { true: 'unknown', false: 'false', unknown: 'unknown' },
};
const OR: Readonly<Record<Tri, Readonly<Record<Tri, Tri>>>> = {
  true: { true: 'true', false: 'true', unknown: 'true' },
  false: { true: 'true', false: 'false', unknown: 'unknown' },
  unknown: { true: 'true', false: 'unknown', unknown: 'unknown' },
};
const NOT: Readonly<Record<Tri, Tri>> = { true: 'false', false: 'true', unknown: 'unknown' };

const tri = (value: boolean): Tri => (value ? 'true' : 'false');

/** Whole-segment prefix test, written independently of rule-policy-paths. */
export function under(key: string, prefix: string): boolean {
  const trimmed = prefix.replace(/\/+$/, '');
  if (trimmed === '') return false;
  return key === trimmed || key.startsWith(`${trimmed}/`);
}

const REFERENCE_MAX_TIME_MS = 8.64e15;
const ISO_TIME_WITH_ZONE = /^(\d{4})-(\d{2})-(\d{2})T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/i;

function possibleCalendarDay(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1) return false;
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  return day <= ([31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1] ?? 0);
}

export function timeMillis(value: unknown): number {
  if (typeof value === 'string') {
    const match = ISO_TIME_WITH_ZONE.exec(value);
    if (match === null || !possibleCalendarDay(Number(match[1]), Number(match[2]), Number(match[3]))) return Number.NaN;
  }
  const ms = typeof value === 'number' ? value : typeof value === 'string' ? Date.parse(value) : Number.NaN;
  return Number.isFinite(ms) && Math.abs(ms) <= REFERENCE_MAX_TIME_MS ? ms : Number.NaN;
}

interface Ref {
  readonly slots: Slots;
  readonly unknownIds: Set<FactId>;
  readonly keep?: (signature: string) => boolean;
}

type Val = { readonly known: true; readonly value: Prim } | { readonly known: false };
const UNKNOWN: Val = { known: false };

function read(ref: Ref, id: FactId): Val {
  const slot = ref.slots[id];
  if (slot.kind !== 'value') {
    ref.unknownIds.add(id);
    return UNKNOWN;
  }
  const { value } = slot;
  if (FACT_TABLE[id].kind === 'time') {
    const millis = timeMillis(value);
    if (Number.isNaN(millis)) {
      ref.unknownIds.add(id);
      return UNKNOWN;
    }
    return { known: true, value: millis };
  }
  return { known: true, value: value as Prim };
}

function rowsOf(ref: Ref): readonly HistoryRow[] | null {
  const slot = ref.slots.history;
  if (slot.kind !== 'value') {
    ref.unknownIds.add('history');
    return null;
  }
  return slot.value as readonly HistoryRow[];
}

function rowMatches(row: HistoryRow, filter: HistoryFilter): boolean {
  if (filter.kind && !filter.kind.includes(row.kind)) return false;
  if (filter.tool && !filter.tool.includes(row.tool)) return false;
  if (filter.outcome && !filter.outcome.includes(row.outcome)) return false;
  if (filter.commandClass && !row.commandClasses.some((cls) => filter.commandClass?.includes(cls))) return false;
  if (filter.under && !row.targets.some((target) => filter.under?.some((prefix) => under(target, prefix)))) return false;
  return true;
}

export function countRows(rows: readonly HistoryRow[], spec: { readonly filter: HistoryFilter; readonly window: number }): number {
  return rows.slice(0, spec.window).filter((row) => rowMatches(row, spec.filter)).length;
}

function operand(ref: Ref, expr: Expr): Val {
  if (has(expr, 'const')) return { known: true, value: expr.const };
  if (has(expr, 'fact')) return read(ref, expr.fact);
  if (has(expr, 'countHistory')) {
    const rows = rowsOf(ref);
    if (rows === null) return UNKNOWN;
    return { known: true, value: countRows(rows, { filter: expr.countHistory, window: expr.window ?? 100 }) };
  }
  throw new Error('reference: not an operand');
}

function compare(op: string, a: number | string, b: number | string): boolean {
  if (op === '==') return a === b;
  if (op === '!=') return a !== b;
  if (typeof a === 'string' || typeof b === 'string') throw new Error('reference: ordered text comparison');
  if (op === '>') return a > b;
  if (op === '>=') return a >= b;
  if (op === '<') return a < b;
  return a <= b;
}

const asList = (value: Prim): readonly string[] => value as readonly string[];

// ── signatures: identify a leaf independently on the expression and the trace side ──

function filterSig(filter: HistoryFilter): string {
  return JSON.stringify([filter.kind, filter.tool, filter.outcome, filter.commandClass, filter.under]);
}

function operandSig(expr: Expr): string {
  if (has(expr, 'const')) return `c:${JSON.stringify(expr.const)}`;
  if (has(expr, 'fact')) return `f:${expr.fact}`;
  if (has(expr, 'countHistory')) return `n:${filterSig(expr.countHistory)}:${expr.window ?? 100}`;
  throw new Error('reference: not an operand');
}

export function traceOperandSig(op: TraceOperand): string {
  if (has(op, 'fact')) return `f:${op.fact}`;
  if (has(op, 'const')) return `c:${JSON.stringify(op.const)}`;
  return `n:${filterSig(op.filter)}:${op.window}`;
}

export function leafSignature(expr: Expr): string {
  if (has(expr, 'const')) return `const:${String(expr.const)}`;
  if (has(expr, 'fact')) return `fact:${expr.fact}`;
  if (has(expr, 'known')) return `known:${expr.known}`;
  if (has(expr, 'cmp')) return `cmp:${expr.cmp}:${operandSig(expr.left)}:${operandSig(expr.right)}`;
  if (has(expr, 'in')) return `in:${operandSig(expr.in)}:${operandSig(expr.list)}`;
  if (has(expr, 'anyIn')) return `anyIn:${operandSig(expr.anyIn)}:${operandSig(expr.list)}`;
  if (has(expr, 'anyUnder')) return `anyUnder:${operandSig(expr.anyUnder)}:${JSON.stringify(expr.prefixes)}`;
  if (has(expr, 'allUnder')) return `allUnder:${operandSig(expr.allUnder)}:${JSON.stringify(expr.prefixes)}`;
  throw new Error('reference: not a leaf');
}

export function traceLeafSignature(leaf: TraceLeaf): string {
  const { detail } = leaf;
  switch (detail.kind) {
    case 'const': return `const:${String(detail.value)}`;
    case 'fact': return `fact:${detail.fact}`;
    case 'known': return `known:${detail.fact}`;
    case 'cmp': return `cmp:${detail.op}:${traceOperandSig(detail.left)}:${traceOperandSig(detail.right)}`;
    case 'in': return `in:${traceOperandSig(detail.left)}:${traceOperandSig(detail.right)}`;
    case 'anyIn': return `anyIn:${traceOperandSig(detail.left)}:${traceOperandSig(detail.right)}`;
    case 'anyUnder': return `anyUnder:${traceOperandSig(detail.operand)}:${JSON.stringify(detail.prefixes)}`;
    case 'allUnder': return `allUnder:${traceOperandSig(detail.operand)}:${JSON.stringify(detail.prefixes)}`;
  }
}

// ── leaf semantics ──

function evalLeaf(ref: Ref, expr: Expr): Tri {
  if (ref.keep && !ref.keep(leafSignature(expr))) return 'unknown';
  if (has(expr, 'const')) return tri(expr.const === true);
  if (has(expr, 'known')) {
    const slot = ref.slots[expr.known];
    const parses = FACT_TABLE[expr.known].kind !== 'time' || !Number.isNaN(timeMillis(slot.kind === 'value' ? slot.value : null));
    return tri(slot.kind === 'value' && parses);
  }
  if (has(expr, 'fact')) {
    const value = read(ref, expr.fact);
    return value.known ? tri(value.value === true) : 'unknown';
  }
  if (has(expr, 'cmp')) {
    const left = operand(ref, expr.left);
    const right = operand(ref, expr.right);
    if (!left.known || !right.known) return 'unknown';
    return tri(compare(expr.cmp, left.value as number | string, right.value as number | string));
  }
  if (has(expr, 'in')) {
    const left = operand(ref, expr.in);
    const list = operand(ref, expr.list);
    if (!left.known || !list.known) return 'unknown';
    return tri(asList(list.value).includes(left.value as string));
  }
  if (has(expr, 'anyIn')) {
    const left = operand(ref, expr.anyIn);
    const list = operand(ref, expr.list);
    if (!left.known || !list.known) return 'unknown';
    return tri(asList(left.value).some((item) => asList(list.value).includes(item)));
  }
  const isAny = has(expr, 'anyUnder');
  const targetsExpr = has(expr, 'anyUnder') ? expr.anyUnder : has(expr, 'allUnder') ? expr.allUnder : null;
  const prefixes = has(expr, 'anyUnder') ? expr.prefixes : has(expr, 'allUnder') ? expr.prefixes : [];
  if (targetsExpr === null) throw new Error('reference: unsupported expression');
  const targets = operand(ref, targetsExpr);
  if (!targets.known) return 'unknown';
  const inside = asList(targets.value).map((target) => prefixes.some((prefix) => under(target, prefix)));
  // `allUnder` over an empty list is false: it must never be a vacuous truth.
  return tri(isAny ? inside.some(Boolean) : inside.length > 0 && inside.every(Boolean));
}

function walk(ref: Ref, expr: Expr): Tri {
  if (has(expr, 'and')) {
    const parts = expr.and.map((child) => walk(ref, child));
    return parts.reduce<Tri>((acc, next) => AND[acc][next], 'true');
  }
  if (has(expr, 'or')) {
    const parts = expr.or.map((child) => walk(ref, child));
    return parts.reduce<Tri>((acc, next) => OR[acc][next], 'false');
  }
  if (has(expr, 'not')) return NOT[walk(ref, expr.not)];
  return evalLeaf(ref, expr);
}

export interface RefResult {
  readonly result: Tri;
  /** Facts that were read while unknown, over the whole tree (nothing short-circuits). */
  readonly unknownIds: ReadonlySet<FactId>;
}

/** `keep`: when given, a leaf whose signature it rejects is replaced by unknown. */
export function referenceEvaluate(expr: Expr, slots: Slots, keep?: (signature: string) => boolean): RefResult {
  const unknownIds = new Set<FactId>();
  const result = walk({ slots, unknownIds, ...(keep ? { keep } : {}) }, expr);
  return { result, unknownIds };
}

export function leafSignatures(expr: Expr): Set<string> {
  const out = new Set<string>();
  const visit = (node: Expr): void => {
    if (has(node, 'and')) node.and.forEach(visit);
    else if (has(node, 'or')) node.or.forEach(visit);
    else if (has(node, 'not')) visit(node.not);
    else out.add(leafSignature(node));
  };
  visit(expr);
  return out;
}

// ── re-evaluating a recorded trace leaf from its own record ──

function traceValue(op: TraceOperand, owner: TraceLeaf, slots: Slots): number | string | readonly string[] | boolean {
  if (has(op, 'fact')) {
    const recorded = owner.facts.find((item) => item.id === op.fact);
    if (recorded === undefined) throw new Error(`trace leaf does not record fact ${op.fact}`);
    return FACT_TABLE[op.fact].kind === 'time' ? timeMillis(recorded.value) : recorded.value;
  }
  if (has(op, 'const')) return op.const;
  const rows = slots.history.kind === 'value' ? (slots.history.value as readonly HistoryRow[]) : null;
  if (rows === null) throw new Error('trace records a history count but history is not a value');
  const expected = countRows(rows, { filter: op.filter, window: op.window });
  if (op.count !== expected) throw new Error(`recorded count ${op.count} differs from recount ${expected}`);
  if (op.available !== rows.length) throw new Error(`recorded available ${op.available} differs from ${rows.length}`);
  return op.count;
}

/** The truth of one recorded condition, derived only from the trace leaf (and the history for a count). */
export function reevaluateTraceLeaf(owner: TraceLeaf, slots: Slots): boolean {
  const { detail } = owner;
  switch (detail.kind) {
    case 'const': return detail.value;
    case 'fact': return owner.facts[0]?.value === true;
    case 'known': return detail.known && owner.facts.length > 0;
    case 'cmp': {
      const a = traceValue(detail.left, owner, slots);
      const b = traceValue(detail.right, owner, slots);
      return compare(detail.op, a as number | string, b as number | string);
    }
    case 'in': {
      const a = traceValue(detail.left, owner, slots);
      const b = traceValue(detail.right, owner, slots);
      return asList(b).includes(a as string);
    }
    case 'anyIn': {
      const a = asList(traceValue(detail.left, owner, slots));
      const b = asList(traceValue(detail.right, owner, slots));
      const common = a.filter((item) => b.includes(item));
      if (!detail.common.every((item) => a.includes(item) && b.includes(item))) throw new Error('recorded common items are not common');
      return common.length > 0;
    }
    case 'anyUnder': {
      const targets = traceValue(detail.operand, owner, slots);
      const recount = asList(targets).some((target) => detail.prefixes.some((prefix) => under(target, prefix)));
      const { hitPrefix } = detail;
      // `hitPrefix` explains the first hit; every sampled hit is under some prefix.
      const [firstHit] = detail.hits;
      const recorded =
        firstHit !== undefined &&
        hitPrefix !== null &&
        detail.prefixes.includes(hitPrefix) &&
        under(firstHit, hitPrefix) &&
        detail.hits.every((hit) => detail.prefixes.some((prefix) => under(hit, prefix)));
      if (owner.facts[0]?.truncated !== true && recorded !== recount) throw new Error('recorded hits disagree with recount');
      return owner.facts[0]?.truncated === true ? recorded : recount;
    }
    case 'allUnder': {
      const targets = asList(traceValue(detail.operand, owner, slots));
      const outside = targets.filter((target) => !detail.prefixes.some((prefix) => under(target, prefix)));
      const recorded = detail.total > 0 && detail.outside.length === 0;
      if (owner.facts[0]?.truncated !== true && recorded !== (targets.length > 0 && outside.length === 0)) {
        throw new Error('recorded outside list disagrees with recount');
      }
      return owner.facts[0]?.truncated === true ? recorded : targets.length > 0 && outside.length === 0;
    }
  }
}
