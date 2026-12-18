/**
 * Rule_Expression: the only form in which an LLM-written trigger condition may
 * reach PD (Requirement 9; design.md §9, P-9). A closed syntax tree that is
 * checked once (`checkExpression`) and then evaluated in-process
 * (`evaluateExpression`). Nothing here executes text as code: no eval, no
 * Function, no regex over untrusted input. Pure, no I/O.
 *
 * Checker: input is `unknown` (rc-1); keys are read with own-property lookups
 * (rc-5); every error carries a path and all errors are collected; the result
 * `Expr` is a fresh copy built from validated parts (no `as` over untrusted
 * data, rc-2); node count is capped while walking, so hostile input costs at
 * most ~200 node visits.
 *
 * Evaluator: Kleene three-valued logic, bounded step budget, never throws for an
 * accepted expression. Returns a trace: the minimal condition set when true,
 * the unknown-fact sources otherwise.
 *
 * Error paths use `<node path>.<shape>[.<role>]`, e.g. `$.and[1].cmp.left`. They
 * name the node a human should look at; they are not JSON pointers.
 */
import type { CommandClass } from '../command-class.js';
import {
  FACT_CATALOG,
  getFactDefinition,
  isFactId,
  type ActionKind,
  type FactId,
  type FactType,
  type FactValue,
} from './fact-catalog.js';
import { matchesAnyPrefix } from './rule-policy-paths.js';
import { validNodeFormsText } from './trigger-syntax-cheatsheet.js';

// ─── Syntax ───────────────────────────────────────────────────────────────────

export type CmpOp = '==' | '!=' | '>' | '>=' | '<' | '<=';
export const CMP_OPS: readonly CmpOp[] = ['==', '!=', '>', '>=', '<', '<='];

export type HistoryOutcome = 'success' | 'failure' | 'unknown';
export const HISTORY_OUTCOMES: readonly HistoryOutcome[] = ['success', 'failure', 'unknown'];

export interface HistoryFilter {
  readonly kind?: readonly ActionKind[];
  readonly tool?: readonly string[];
  readonly outcome?: readonly HistoryOutcome[];
  readonly commandClass?: readonly CommandClass[];
  readonly under?: readonly string[];
}

export type ExprConst = boolean | number | string | readonly string[];

export type Expr =
  | { readonly const: ExprConst }
  | { readonly fact: FactId }
  | { readonly known: FactId }
  | { readonly and: readonly Expr[] }
  | { readonly or: readonly Expr[] }
  | { readonly not: Expr }
  | { readonly cmp: CmpOp; readonly left: Expr; readonly right: Expr }
  | { readonly in: Expr; readonly list: Expr }
  | { readonly anyIn: Expr; readonly list: Expr }
  | { readonly anyUnder: Expr; readonly prefixes: readonly string[] }
  | { readonly allUnder: Expr; readonly prefixes: readonly string[] }
  | { readonly countHistory: HistoryFilter; readonly window?: number };

export type ExprResult = 'true' | 'false' | 'unknown';
export type StaticType = 'bool' | 'number' | 'text' | 'time' | 'textlist' | 'pathlist';

export const EXPRESSION_LIMITS = Object.freeze({
  maxNodes: 200,
  maxDepth: 12,
  maxString: 200,
  maxList: 50,
  maxChildren: 20,
  minWindow: 1,
  maxWindow: 100,
  maxPrefix: 200,
  /**
   * Longest pathlist fact the kernel evaluates. Runtime input is not part of the
   * AST limits, so an unbounded caller-supplied list would otherwise multiply the
   * `anyUnder`/`allUnder` scan cost without bound. The host's own assembly cap
   * (`MAX_ACTION_TARGETS` in fact-assembler) must never exceed this — pinned by
   * a host-runtime test — and both degrade with the same `targets_limit_exceeded`
   * reason instead of truncating (a truncated list would silently un-enforce).
   */
  maxPathList: 500,
});

/** Largest absolute epoch millisecond value representable as a valid JavaScript Date. */
const MAX_TIME_MS = 8.64e15;

const ISO_TIME_WITH_ZONE = /^(\d{4})-(\d{2})-(\d{2})T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/i;

function possibleCalendarDay(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1) return false;
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return day <= (days[month - 1] ?? 0);
}

/**
 * Parse a fact/registration time without consulting the host timezone. Numbers are epoch
 * milliseconds; strings must be ISO datetimes with an explicit `Z` or `±HH:MM` offset.
 * The calendar date itself must exist: bare `Date.parse` silently rolls input such as
 * `2026-02-30T00:00:00Z` into March.
 */
export function parseTimeMs(value: unknown): number | null {
  if (typeof value !== 'number' && typeof value !== 'string') return null;
  if (typeof value === 'string') {
    const match = ISO_TIME_WITH_ZONE.exec(value);
    if (match === null || !possibleCalendarDay(Number(match[1]), Number(match[2]), Number(match[3]))) return null;
  }
  const ms = typeof value === 'number' ? value : Date.parse(value);
  return Number.isFinite(ms) && Math.abs(ms) <= MAX_TIME_MS ? ms : null;
}

// ─── History rows (value of the `history` fact) ───────────────────────────────

export interface HistoryRow {
  readonly kind: ActionKind;
  readonly tool: string;
  readonly outcome: HistoryOutcome;
  readonly commandClasses: readonly CommandClass[];
  /** Policy path keys. */
  readonly targets: readonly string[];
}

export interface UnknownValue {
  readonly unknown: true;
  readonly reason: string;
}

/** Newest row first: index 0 is the most recent action. */
export type HistoryValue = readonly HistoryRow[] | UnknownValue;

/** Missing keys mean unknown. `FactAssignment` is assignable to this. */
export type ExprFacts = Readonly<Partial<Record<FactId, FactValue | HistoryValue>>>;

// ─── Checker ──────────────────────────────────────────────────────────────────

export interface CheckError {
  readonly path: string;
  readonly message: string;
}

export interface ExprStats {
  readonly nodes: number;
  readonly depth: number;
}

export type CheckResult =
  | { readonly ok: true; readonly expr: Expr; readonly stats: ExprStats }
  | { readonly ok: false; readonly errors: readonly CheckError[] };

type Shape =
  | 'const' | 'fact' | 'known' | 'and' | 'or' | 'not'
  | 'cmp' | 'in' | 'anyIn' | 'anyUnder' | 'allUnder' | 'countHistory';

const SHAPES: readonly Shape[] = [
  'const', 'fact', 'known', 'and', 'or', 'not', 'cmp', 'in', 'anyIn', 'anyUnder', 'allUnder', 'countHistory',
];

const SHAPE_KEYS: Readonly<Record<Shape, readonly string[]>> = {
  const: ['const'],
  fact: ['fact'],
  known: ['known'],
  and: ['and'],
  or: ['or'],
  not: ['not'],
  cmp: ['cmp', 'left', 'right'],
  in: ['in', 'list'],
  anyIn: ['anyIn', 'list'],
  anyUnder: ['anyUnder', 'prefixes'],
  allUnder: ['allUnder', 'prefixes'],
  countHistory: ['countHistory', 'window'],
};

const FORBIDDEN_KEYS: readonly string[] = ['__proto__', 'constructor', 'prototype'];
const MAX_NODE_KEYS = 12;
const WILDCARD_CHARS = '*?[]{}';

const FACT_TYPE_TO_STATIC: Readonly<Record<Exclude<FactType, 'window'>, StaticType>> = {
  bool: 'bool',
  number: 'number',
  text: 'text',
  time: 'time',
  textlist: 'textlist',
  pathlist: 'pathlist',
};

interface CheckCtx {
  readonly shapes: Readonly<Record<Shape, ShapeChecker>>;
  readonly errors: CheckError[];
  nodes: number;
  maxDepth: number;
  aborted: boolean;
}

interface NodeAt {
  readonly path: string;
  readonly depth: number;
}

interface Checked {
  readonly expr: Expr;
  readonly type: StaticType;
  readonly path: string;
  readonly enumValues?: readonly string[] | undefined;
  /** Set when the node is a `const`. */
  readonly constValue?: ExprConst | undefined;
  /** Set when the node is a direct fact reference. */
  readonly factId?: FactId | undefined;
}

type ShapeChecker = (ctx: CheckCtx, node: object, at: NodeAt) => Checked | null;

function fail(ctx: CheckCtx, path: string, message: string): null {
  ctx.errors.push({ path, message });
  return null;
}

function sub(at: NodeAt, segment: string): NodeAt {
  return { path: `${at.path}.${segment}`, depth: at.depth + 1 };
}

/** Own data property only: never walks the prototype chain, never runs a getter. */
function own(obj: object, key: string): unknown {
  return Object.getOwnPropertyDescriptor(obj, key)?.value;
}

function isNode(value: unknown): value is object {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isStringList(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

/** Own-key shape test on an `Expr` (rc-5: never `in`). */
function has<K extends string>(expr: Expr, key: K): expr is Extract<Expr, Readonly<Record<K, unknown>>> {
  return Object.hasOwn(expr, key);
}

function pickEnum<T extends string>(allowed: readonly T[], value: unknown): T | null {
  return allowed.find((candidate) => candidate === value) ?? null;
}

function boundedOwnKeys(obj: object, limit: number): string[] | null {
  const keys: string[] = [];
  for (const key in obj) {
    if (!Object.hasOwn(obj, key)) continue;
    if (keys.length >= limit) return null;
    keys.push(key);
  }
  return keys;
}

/** Own keys of a node-like object, or null after reporting forbidden / too many keys. */
function readKeys(ctx: CheckCtx, obj: object, path: string): string[] | null {
  const keys = boundedOwnKeys(obj, MAX_NODE_KEYS);
  if (keys === null) return fail(ctx, path, `object has more than ${MAX_NODE_KEYS} fields`);
  const forbidden = keys.filter((key) => FORBIDDEN_KEYS.includes(key));
  if (forbidden.length > 0) {
    for (const key of forbidden) fail(ctx, `${path}.${key}`, `field name "${key}" is not allowed`);
    return null;
  }
  return keys;
}

function editDistance(left: string, right: string): number {
  let previous = Array.from({ length: right.length + 1 }, (_unused, index) => index);
  for (let leftIndex = 1; leftIndex <= left.length; leftIndex += 1) {
    const current = [leftIndex];
    for (let rightIndex = 1; rightIndex <= right.length; rightIndex += 1) {
      const substitution = (previous[rightIndex - 1] ?? 0) + (left[leftIndex - 1] === right[rightIndex - 1] ? 0 : 1);
      current[rightIndex] = Math.min((previous[rightIndex] ?? 0) + 1, (current[rightIndex - 1] ?? 0) + 1, substitution);
    }
    previous = current;
  }
  return previous[right.length] ?? 0;
}

function closestKey(key: string, candidates: readonly string[]): string | null {
  if (candidates.length === 0) return null;
  const normalized = key.toLowerCase().replace(/[^a-z<>=!]/g, '');
  const cmpAliases = ['==', '!=', '>', '>=', '<', '<=', 'equals', 'equal', 'compare', 'comparison', 'greaterthan', 'lessthan', 'gte', 'lte'];
  if (cmpAliases.includes(normalized) && candidates.includes('cmp')) return 'cmp';
  let best: string | null = null;
  let bestScore = Number.POSITIVE_INFINITY;
  for (const candidate of candidates) {
    const score = editDistance(key.toLowerCase(), candidate.toLowerCase());
    if (score < bestScore) {
      best = candidate;
      bestScore = score;
    }
  }
  return best;
}

function reportUnknownFields(
  ctx: CheckCtx,
  keys: readonly string[],
  spec: { readonly allowed: readonly string[]; readonly path: string },
): boolean {
  const { allowed, path } = spec;
  const unknownFields = keys.filter((key) => !allowed.includes(key));
  for (const key of unknownFields) {
    const suggestion = closestKey(key, allowed);
    const suggestionText = suggestion === null ? '' : `; closest allowed key "${suggestion}"`;
    fail(ctx, `${path}.${key}`, `unknown field "${key}"; allowed: ${allowed.join(', ')}${suggestionText}; valid node forms: ${validNodeFormsText(SHAPES)}`);
  }
  return unknownFields.length === 0;
}

function done(expr: Expr, type: StaticType, path: string): Checked {
  return { expr, type, path };
}

function expectType(ctx: CheckCtx, checked: Checked, want: StaticType): boolean {
  if (checked.type === want) return true;
  fail(ctx, checked.path, `expected a ${want} value, got ${checked.type}`);
  return false;
}

function checkNode(ctx: CheckCtx, value: unknown, at: NodeAt): Checked | null {
  if (ctx.aborted) return null;
  if (at.depth > EXPRESSION_LIMITS.maxDepth) {
    return fail(ctx, at.path, `expression is nested deeper than ${EXPRESSION_LIMITS.maxDepth} levels`);
  }
  ctx.nodes += 1;
  if (ctx.nodes > EXPRESSION_LIMITS.maxNodes) {
    ctx.aborted = true;
    return fail(ctx, at.path, `expression has more than ${EXPRESSION_LIMITS.maxNodes} nodes (checking stopped here)`);
  }
  ctx.maxDepth = Math.max(ctx.maxDepth, at.depth);
  if (!isNode(value)) return fail(ctx, at.path, 'expected an expression node (an object with exactly one shape key)');
  const keys = readKeys(ctx, value, at.path);
  if (keys === null) return null;
  const shapes = SHAPES.filter((shape) => keys.includes(shape));
  if (shapes.length === 0) {
    const firstKey = keys[0] ?? '';
    const suggestion = closestKey(firstKey, SHAPES);
    const suggestionText = suggestion === null ? '' : `; closest valid shape "${suggestion}" for key "${firstKey}"`;
    return fail(ctx, at.path, `unknown node shape; exactly one of ${SHAPES.join(', ')} is required${suggestionText}; valid node forms: ${validNodeFormsText(SHAPES)}`);
  }
  const [shape] = shapes;
  if (shapes.length > 1 || shape === undefined) {
    return fail(ctx, at.path, `node has several shape keys (${shapes.join(', ')}); exactly one is allowed`);
  }
  if (!reportUnknownFields(ctx, keys, { allowed: SHAPE_KEYS[shape], path: at.path })) return null;
  return ctx.shapes[shape](ctx, value, at);
}

// ── leaves ──

function checkStringList(ctx: CheckCtx, raw: unknown, spec: { readonly path: string; readonly min: number }): string[] | null {
  if (!Array.isArray(raw)) return fail(ctx, spec.path, 'expected a list of strings');
  if (raw.length > EXPRESSION_LIMITS.maxList) {
    return fail(ctx, spec.path, `list has ${raw.length} items; at most ${EXPRESSION_LIMITS.maxList} are allowed`);
  }
  if (raw.length < spec.min) return fail(ctx, spec.path, `list needs at least ${spec.min} item(s)`);
  const items: string[] = [];
  let valid = true;
  raw.forEach((item: unknown, index) => {
    const itemPath = `${spec.path}[${index}]`;
    if (typeof item !== 'string') {
      valid = false;
      fail(ctx, itemPath, 'expected a string');
    } else if (item.length > EXPRESSION_LIMITS.maxString) {
      valid = false;
      fail(ctx, itemPath, `string is longer than ${EXPRESSION_LIMITS.maxString} characters`);
    } else {
      items.push(item);
    }
  });
  return valid ? items : null;
}

function checkConst(ctx: CheckCtx, node: object, at: NodeAt): Checked | null {
  const path = `${at.path}.const`;
  const value = own(node, 'const');
  if (typeof value === 'boolean') return { expr: { const: value }, type: 'bool', path: at.path, constValue: value };
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return fail(ctx, path, 'number must be finite');
    return { expr: { const: value }, type: 'number', path: at.path, constValue: value };
  }
  if (typeof value === 'string') {
    if (value.length > EXPRESSION_LIMITS.maxString) {
      return fail(ctx, path, `string is longer than ${EXPRESSION_LIMITS.maxString} characters`);
    }
    return { expr: { const: value }, type: 'text', path: at.path, constValue: value };
  }
  if (Array.isArray(value)) {
    const items = checkStringList(ctx, value, { path, min: 0 });
    return items === null ? null : { expr: { const: items }, type: 'textlist', path: at.path, constValue: items };
  }
  return fail(ctx, path, 'const must be a boolean, a finite number, a string or a list of strings');
}

function checkFactRef(
  ctx: CheckCtx,
  node: object,
  spec: { readonly at: NodeAt; readonly key: 'fact' | 'known' },
): { id: FactId; type: StaticType } | null {
  const { key } = spec;
  const path = `${spec.at.path}.${key}`;
  const id = own(node, key);
  if (!isFactId(id)) return fail(ctx, path, `unknown fact id; allowed: ${Object.keys(FACT_CATALOG).join(', ')}`);
  const factType = getFactDefinition(id).type;
  if (factType === 'window') {
    return fail(ctx, path, `fact "${id}" is a history window and can only be used through countHistory`);
  }
  return { id, type: FACT_TYPE_TO_STATIC[factType] };
}

function checkFact(ctx: CheckCtx, node: object, at: NodeAt): Checked | null {
  const ref = checkFactRef(ctx, node, { at, key: 'fact' });
  if (ref === null) return null;
  return { expr: { fact: ref.id }, type: ref.type, path: at.path, enumValues: getFactDefinition(ref.id).enumValues, factId: ref.id };
}

function checkKnown(ctx: CheckCtx, node: object, at: NodeAt): Checked | null {
  const ref = checkFactRef(ctx, node, { at, key: 'known' });
  return ref === null ? null : done({ known: ref.id }, 'bool', at.path);
}

// ── logic ──

function makeLogicChecker(key: 'and' | 'or'): ShapeChecker {
  return (ctx, node, at) => {
    const path = `${at.path}.${key}`;
    const raw = own(node, key);
    if (!Array.isArray(raw)) return fail(ctx, path, 'expected a list of conditions');
    if (raw.length === 0) return fail(ctx, path, `${key} needs at least 1 condition`);
    if (raw.length > EXPRESSION_LIMITS.maxChildren) {
      return fail(ctx, path, `${key} has ${raw.length} conditions; at most ${EXPRESSION_LIMITS.maxChildren} are allowed`);
    }
    const children = raw.map((item: unknown, index) => checkNode(ctx, item, sub(at, `${key}[${index}]`)));
    const exprs: Expr[] = [];
    let valid = true;
    for (const child of children) {
      if (child === null || !expectType(ctx, child, 'bool')) valid = false;
      else exprs.push(child.expr);
    }
    if (!valid) return null;
    return done(key === 'and' ? { and: exprs } : { or: exprs }, 'bool', at.path);
  };
}

function checkNot(ctx: CheckCtx, node: object, at: NodeAt): Checked | null {
  const child = checkNode(ctx, own(node, 'not'), sub(at, 'not'));
  if (child === null || !expectType(ctx, child, 'bool')) return null;
  return done({ not: child.expr }, 'bool', at.path);
}

// ── comparisons ──

interface CmpPair {
  readonly op: CmpOp;
  readonly left: Checked;
  readonly right: Checked;
  readonly path: string;
}

/** A constant text must be one of the other side's enum values (when it has any). */
function checkConstInEnum(ctx: CheckCtx, constSide: Checked, other: Checked): boolean {
  const allowed = other.enumValues;
  const value = constSide.constValue;
  if (allowed === undefined || value === undefined) return true;
  const items = typeof value === 'string' ? [value] : isStringList(value) ? value : [];
  const isList = typeof value !== 'string';
  let valid = true;
  items.forEach((item, index) => {
    if (allowed.includes(item)) return;
    valid = false;
    const itemPath = isList ? `${constSide.path}.const[${index}]` : `${constSide.path}.const`;
    fail(ctx, itemPath, `"${item}" is not a valid value here; allowed: ${allowed.join(', ')}`);
  });
  return valid;
}

function checkEnumPair(ctx: CheckCtx, left: Checked, right: Checked): boolean {
  const leftOk = left.constValue === undefined || checkConstInEnum(ctx, left, right);
  const rightOk = right.constValue === undefined || checkConstInEnum(ctx, right, left);
  return leftOk && rightOk;
}

function cmpTypeProblem(pair: CmpPair): string | null {
  const { left, right, op } = pair;
  const leftLower = left.factId !== undefined && getFactDefinition(left.factId).numericBound === 'lower';
  const rightLower = right.factId !== undefined && getFactDefinition(right.factId).numericBound === 'lower';
  if (leftLower && rightLower) return 'two lower-bound facts cannot prove an exact numeric ordering';
  if (leftLower && op !== '>' && op !== '>=') {
    return `fact "${left.factId ?? ''}" is a lower bound, not an exact number; on the left only > and >= comparisons are allowed`;
  }
  if (rightLower && op !== '<' && op !== '<=') {
    return `fact "${right.factId ?? ''}" is a lower bound, not an exact number; on the right only < and <= comparisons are allowed`;
  }
  if (left.type !== right.type) {
    const timeVsConst =
      (left.type === 'time' && right.constValue !== undefined) || (right.type === 'time' && left.constValue !== undefined);
    return timeVsConst
      ? 'a time fact can only be compared with another time fact, not with a constant'
      : `both sides must have the same type (left is ${left.type}, right is ${right.type})`;
  }
  if (left.type !== 'number' && left.type !== 'text' && left.type !== 'time') {
    return `cmp supports number, text and time values, not ${left.type}`;
  }
  if (left.type === 'text' && op !== '==' && op !== '!=') return 'text values can only be compared with == or !=';
  return null;
}

function checkCmp(ctx: CheckCtx, node: object, at: NodeAt): Checked | null {
  const op = pickEnum(CMP_OPS, own(node, 'cmp'));
  if (op === null) fail(ctx, `${at.path}.cmp`, `operator must be one of ${CMP_OPS.join(' ')}`);
  const left = checkNode(ctx, own(node, 'left'), sub(at, 'cmp.left'));
  const right = checkNode(ctx, own(node, 'right'), sub(at, 'cmp.right'));
  if (op === null || left === null || right === null) return null;
  const problem = cmpTypeProblem({ op, left, right, path: at.path });
  if (problem !== null) return fail(ctx, `${at.path}.cmp`, problem);
  const enumOk = checkEnumPair(ctx, left, right);
  if (!enumOk) return null;
  return done({ cmp: op, left: left.expr, right: right.expr }, 'bool', at.path);
}

function checkIn(ctx: CheckCtx, node: object, at: NodeAt): Checked | null {
  const left = checkNode(ctx, own(node, 'in'), sub(at, 'in'));
  const list = checkNode(ctx, own(node, 'list'), sub(at, 'in.list'));
  if (left === null || list === null) return null;
  let valid = expectType(ctx, left, 'text');
  if (list.constValue === undefined) {
    fail(ctx, list.path, 'the list of an "in" must be a constant list of text values');
    valid = false;
  } else if (!expectType(ctx, list, 'textlist')) {
    valid = false;
  } else if (!checkConstInEnum(ctx, list, left)) {
    valid = false;
  }
  return valid ? done({ in: left.expr, list: list.expr }, 'bool', at.path) : null;
}

function checkAnyIn(ctx: CheckCtx, node: object, at: NodeAt): Checked | null {
  const left = checkNode(ctx, own(node, 'anyIn'), sub(at, 'anyIn'));
  const list = checkNode(ctx, own(node, 'list'), sub(at, 'anyIn.list'));
  if (left === null || list === null) return null;
  const typesOk = [expectType(ctx, left, 'textlist'), expectType(ctx, list, 'textlist')].every(Boolean);
  if (!typesOk || !checkEnumPair(ctx, left, list)) return null;
  return done({ anyIn: left.expr, list: list.expr }, 'bool', at.path);
}

// ── paths ──

/** Why a prefix is not a project-relative directory prefix, or null when it is fine. */
function prefixProblem(prefix: string): string | null {
  if (prefix.length === 0) return 'prefix must not be empty';
  if (prefix.length > EXPRESSION_LIMITS.maxPrefix) return `prefix is longer than ${EXPRESSION_LIMITS.maxPrefix} characters`;
  if (prefix.startsWith('/') || prefix.startsWith('\\')) return 'prefix must be project-relative, not absolute';
  if (prefix.length >= 2 && prefix.charAt(1) === ':') return 'prefix must be project-relative, not a drive path';
  if (prefix.includes('\\')) return 'use "/" as the separator';
  for (const ch of WILDCARD_CHARS) {
    if (prefix.includes(ch)) return `prefix must not contain wildcards (${WILDCARD_CHARS})`;
  }
  if ([...prefix].some((ch) => ch.charCodeAt(0) < 0x20)) return 'prefix must not contain control characters';
  const body = prefix.endsWith('/') ? prefix.slice(0, -1) : prefix;
  const segments = body.split('/');
  if (segments.some((segment) => segment === '..')) return 'prefix must not contain ".." segments';
  if (segments.some((segment) => segment === '.' || segment === '')) return 'prefix must not contain "." or empty segments';
  return null;
}

function checkPrefixList(ctx: CheckCtx, raw: unknown, path: string): string[] | null {
  const items = checkStringList(ctx, raw, { path, min: 1 });
  if (items === null) return null;
  let valid = true;
  items.forEach((item, index) => {
    const problem = prefixProblem(item);
    if (problem === null) return;
    valid = false;
    fail(ctx, `${path}[${index}]`, problem);
  });
  return valid ? items : null;
}

function makeUnderChecker(key: 'anyUnder' | 'allUnder'): ShapeChecker {
  return (ctx, node, at) => {
    const left = checkNode(ctx, own(node, key), sub(at, key));
    const prefixes = checkPrefixList(ctx, own(node, 'prefixes'), `${at.path}.${key}.prefixes`);
    if (left === null || prefixes === null || !expectType(ctx, left, 'pathlist')) return null;
    return done(key === 'anyUnder' ? { anyUnder: left.expr, prefixes } : { allUnder: left.expr, prefixes }, 'bool', at.path);
  };
}

// ── history ──

function checkEnumList<T extends string>(
  ctx: CheckCtx,
  raw: unknown,
  spec: { readonly allowed: readonly T[]; readonly path: string },
): T[] | null {
  const items = checkStringList(ctx, raw, { path: spec.path, min: 1 });
  if (items === null) return null;
  const picked: T[] = [];
  items.forEach((item, index) => {
    const value = pickEnum(spec.allowed, item);
    if (value === null) fail(ctx, `${spec.path}[${index}]`, `"${item}" is not valid; allowed: ${spec.allowed.join(', ')}`);
    else picked.push(value);
  });
  return picked.length === items.length ? picked : null;
}

const FILTER_KEYS: readonly string[] = ['kind', 'tool', 'outcome', 'commandClass', 'under'];
/** Kept equal to the Fact_Catalog enums by a test. */
export const ACTION_KINDS: readonly ActionKind[] = ['read', 'search', 'write', 'execute', 'agent', 'communicate', 'other'];
export const COMMAND_CLASSES: readonly CommandClass[] = ['vcs_commit', 'vcs_publish', 'vcs_rewrite'];

/** Each present filter field is validated; `null` result means errors were reported. */
function checkFilter(ctx: CheckCtx, raw: unknown, path: string): HistoryFilter | null {
  if (!isNode(raw)) return fail(ctx, path, 'countHistory needs a filter object (it may be empty)');
  const keys = readKeys(ctx, raw, path);
  if (keys === null || !reportUnknownFields(ctx, keys, { allowed: FILTER_KEYS, path })) return null;
  const at = (field: string): string => `${path}.${field}`;
  const parts = {
    kind: keys.includes('kind') ? checkEnumList(ctx, own(raw, 'kind'), { allowed: ACTION_KINDS, path: at('kind') }) : undefined,
    tool: keys.includes('tool') ? checkStringList(ctx, own(raw, 'tool'), { path: at('tool'), min: 1 }) : undefined,
    outcome: keys.includes('outcome')
      ? checkEnumList(ctx, own(raw, 'outcome'), { allowed: HISTORY_OUTCOMES, path: at('outcome') })
      : undefined,
    commandClass: keys.includes('commandClass')
      ? checkEnumList(ctx, own(raw, 'commandClass'), { allowed: COMMAND_CLASSES, path: at('commandClass') })
      : undefined,
    under: keys.includes('under') ? checkPrefixList(ctx, own(raw, 'under'), at('under')) : undefined,
  };
  if (Object.values(parts).some((part) => part === null)) return null;
  return {
    ...(parts.kind ? { kind: parts.kind } : {}),
    ...(parts.tool ? { tool: parts.tool } : {}),
    ...(parts.outcome ? { outcome: parts.outcome } : {}),
    ...(parts.commandClass ? { commandClass: parts.commandClass } : {}),
    ...(parts.under ? { under: parts.under } : {}),
  };
}

function checkCountHistory(ctx: CheckCtx, node: object, at: NodeAt): Checked | null {
  const filter = checkFilter(ctx, own(node, 'countHistory'), `${at.path}.countHistory`);
  const hasWindow = Object.hasOwn(node, 'window');
  const rawWindow = own(node, 'window');
  let window: number | undefined;
  let windowOk = true;
  if (hasWindow) {
    const inRange =
      typeof rawWindow === 'number' &&
      Number.isInteger(rawWindow) &&
      rawWindow >= EXPRESSION_LIMITS.minWindow &&
      rawWindow <= EXPRESSION_LIMITS.maxWindow;
    if (typeof rawWindow === 'number' && inRange) window = rawWindow;
    else {
      windowOk = false;
      fail(ctx, `${at.path}.countHistory.window`, `window must be an integer from ${EXPRESSION_LIMITS.minWindow} to ${EXPRESSION_LIMITS.maxWindow}`);
    }
  }
  if (filter === null || !windowOk) return null;
  return done(window === undefined ? { countHistory: filter } : { countHistory: filter, window }, 'number', at.path);
}

const SHAPE_CHECKERS: Readonly<Record<Shape, ShapeChecker>> = {
  const: checkConst,
  fact: checkFact,
  known: checkKnown,
  and: makeLogicChecker('and'),
  or: makeLogicChecker('or'),
  not: checkNot,
  cmp: checkCmp,
  in: checkIn,
  anyIn: checkAnyIn,
  anyUnder: makeUnderChecker('anyUnder'),
  allUnder: makeUnderChecker('allUnder'),
  countHistory: checkCountHistory,
};

export function checkExpression(input: unknown): CheckResult {
  const ctx: CheckCtx = { shapes: SHAPE_CHECKERS, errors: [], nodes: 0, maxDepth: 0, aborted: false };
  const root = checkNode(ctx, input, { path: '$', depth: 1 });
  if (root !== null && root.type !== 'bool') {
    fail(ctx, '$', `a trigger must be a boolean condition, got ${root.type}`);
  }
  if (root === null || ctx.errors.length > 0) {
    return { ok: false, errors: ctx.errors.length > 0 ? ctx.errors : [{ path: '$', message: 'invalid expression' }] };
  }
  return { ok: true, expr: root.expr, stats: { nodes: ctx.nodes, depth: ctx.maxDepth } };
}

// ─── Evaluator ────────────────────────────────────────────────────────────────

export type TraceValue = boolean | number | string | readonly string[];
export const TRACE_MAX_STRING = 200;
export const TRACE_MAX_LIST = 10;
const TRACE_MAX_SAMPLE = 3;
const MAX_NOTES = 20;
const MAX_UNKNOWN_SOURCES = 20;
const STEPS_PER_NODE = 100;

export interface TraceFact {
  readonly id: FactId;
  readonly value: TraceValue;
  readonly truncated?: true;
}

export interface UnknownSource {
  readonly id: FactId;
  readonly reason: string;
}

export type TraceOperand =
  | { readonly fact: FactId }
  | { readonly const: TraceValue; readonly truncated?: true }
  | { readonly count: number; readonly window: number; readonly available: number; readonly filter: HistoryFilter };

export type TraceDetail =
  | { readonly kind: 'const'; readonly value: boolean }
  | { readonly kind: 'fact'; readonly fact: FactId }
  | { readonly kind: 'known'; readonly fact: FactId; readonly known: boolean }
  | { readonly kind: 'cmp'; readonly op: CmpOp; readonly left: TraceOperand; readonly right: TraceOperand }
  | { readonly kind: 'in'; readonly left: TraceOperand; readonly right: TraceOperand }
  | { readonly kind: 'anyIn'; readonly left: TraceOperand; readonly right: TraceOperand; readonly common: readonly string[] }
  | {
      readonly kind: 'anyUnder';
      readonly operand: TraceOperand;
      readonly prefixes: readonly string[];
      readonly hits: readonly string[];
      readonly hitPrefix: string | null;
    }
  | {
      readonly kind: 'allUnder';
      readonly operand: TraceOperand;
      readonly prefixes: readonly string[];
      readonly total: number;
      readonly outside: readonly string[];
    };

export type LeafKind = TraceDetail['kind'];

/** One condition. `negated: true` means the condition does NOT hold (evidence under a `not`). */
export interface TraceLeaf {
  readonly leaf: LeafKind;
  readonly facts: readonly TraceFact[];
  readonly detail: TraceDetail;
  readonly negated?: true;
}

export interface ExprTrace {
  /** Result true: the minimal set of conditions that made it true. Otherwise empty. */
  readonly conditions: readonly TraceLeaf[];
  /** Result false or unknown: facts that were unknown, with the reason. Otherwise empty. */
  readonly unknownFacts: readonly UnknownSource[];
  /** Degradations, e.g. `step_budget_exceeded`, `operand_type_mismatch`. */
  readonly notes: readonly string[];
}

export interface ExprEvaluation {
  readonly result: ExprResult;
  readonly trace: ExprTrace;
  readonly steps: number;
}

export interface EvaluateOptions {
  /** Step budget; default is node count × 100. Exceeding it makes the visited node unknown. */
  readonly maxSteps?: number;
}

type Prim = boolean | number | string | readonly string[];

interface EvalCtx {
  readonly facts: ExprFacts;
  readonly budget: number;
  readonly notes: string[];
  steps: number;
}

interface OperandOk {
  readonly ok: true;
  readonly value: Prim;
  readonly time: boolean;
  readonly ref: TraceOperand;
  readonly facts: readonly TraceFact[];
}

interface OperandUnknown {
  readonly ok: false;
  readonly sources: readonly UnknownSource[];
}

type Operand = OperandOk | OperandUnknown;

interface Outcome3 {
  readonly result: ExprResult;
  /** Leaves that justify a definite result (true or false). */
  readonly evidence: readonly TraceLeaf[];
  readonly unknown: readonly UnknownSource[];
}

function note(ctx: EvalCtx, text: string): void {
  if (ctx.notes.length < MAX_NOTES && !ctx.notes.includes(text)) ctx.notes.push(text);
}

function spend(ctx: EvalCtx, amount: number): boolean {
  if (ctx.steps + amount > ctx.budget) {
    note(ctx, 'step_budget_exceeded');
    return false;
  }
  ctx.steps += amount;
  return true;
}

function clipText(text: string): string {
  return text.length > TRACE_MAX_STRING ? text.slice(0, TRACE_MAX_STRING) : text;
}

function clipValue(value: Prim): { readonly value: TraceValue; readonly truncated: boolean } {
  if (typeof value === 'string') {
    const clipped = clipText(value);
    return { value: clipped, truncated: clipped.length !== value.length };
  }
  if (isStringList(value)) {
    const items = value.slice(0, TRACE_MAX_LIST).map(clipText);
    const cutText = items.some((item, index) => item.length !== value[index]?.length);
    return { value: items, truncated: value.length > TRACE_MAX_LIST || cutText };
  }
  return { value, truncated: false };
}

function traceFact(id: FactId, raw: Prim): TraceFact {
  const clipped = clipValue(raw);
  return clipped.truncated ? { id, value: clipped.value, truncated: true } : { id, value: clipped.value };
}

function sample(items: readonly string[], limit: number): string[] {
  return items.slice(0, limit).map(clipText);
}

function unknownOutcome(unknown: readonly UnknownSource[]): Outcome3 {
  return { result: 'unknown', evidence: [], unknown };
}

function mergeUnknown(lists: readonly (readonly UnknownSource[])[]): UnknownSource[] {
  const merged: UnknownSource[] = [];
  for (const list of lists) {
    for (const source of list) {
      const seen = merged.some((other) => other.id === source.id && other.reason === source.reason);
      if (!seen && merged.length < MAX_UNKNOWN_SOURCES) merged.push(source);
    }
  }
  return merged;
}

type FactRead = { readonly state: 'value'; readonly value: unknown } | { readonly state: 'unknown'; readonly reason: string };

function markerReason(value: unknown): string | null {
  if (!isNode(value) || own(value, 'unknown') !== true) return null;
  const reason = own(value, 'reason');
  return typeof reason === 'string' && reason.length > 0 ? clipText(reason) : 'unknown';
}

function readFact(facts: ExprFacts, id: FactId): FactRead {
  if (!Object.hasOwn(facts, id)) return { state: 'unknown', reason: 'fact_missing' };
  const raw: unknown = facts[id];
  if (raw === undefined) return { state: 'unknown', reason: 'fact_missing' };
  const reason = markerReason(raw);
  return reason === null ? { state: 'value', value: raw } : { state: 'unknown', reason };
}

type Coerced =
  | { readonly ok: true; readonly value: Prim; readonly raw: Prim; readonly time: boolean }
  | { readonly ok: false; readonly reason: string };

function coerceFact(id: FactId, raw: unknown): Coerced {
  const { type } = getFactDefinition(id);
  const mismatch: Coerced = { ok: false, reason: 'type_mismatch' };
  if (type === 'bool') return typeof raw === 'boolean' ? { ok: true, value: raw, raw, time: false } : mismatch;
  if (type === 'number') return typeof raw === 'number' && Number.isFinite(raw) ? { ok: true, value: raw, raw, time: false } : mismatch;
  if (type === 'text') return typeof raw === 'string' ? { ok: true, value: raw, raw, time: false } : mismatch;
  if (type === 'textlist' || type === 'pathlist') {
    if (!isStringList(raw)) return mismatch;
    if (type === 'pathlist' && raw.length > EXPRESSION_LIMITS.maxPathList) return { ok: false, reason: 'targets_limit_exceeded' };
    return { ok: true, value: raw, raw, time: false };
  }
  if (type === 'time') {
    const millis = parseTimeMs(raw);
    if (millis === null) return { ok: false, reason: typeof raw === 'number' || typeof raw === 'string' ? 'time_unparseable' : 'type_mismatch' };
    return { ok: true, value: millis, raw: typeof raw === 'string' ? raw : millis, time: true };
  }
  return { ok: false, reason: 'history_not_readable' };
}

function isHistoryRow(value: unknown): value is HistoryRow {
  if (!isNode(value)) return false;
  const commandClasses = own(value, 'commandClasses');
  return (
    pickEnum(ACTION_KINDS, own(value, 'kind')) !== null &&
    typeof own(value, 'tool') === 'string' &&
    pickEnum(HISTORY_OUTCOMES, own(value, 'outcome')) !== null &&
    isStringList(commandClasses) &&
    commandClasses.every((item) => pickEnum(COMMAND_CLASSES, item) !== null) &&
    isStringList(own(value, 'targets'))
  );
}

function rowMatches(row: HistoryRow, filter: HistoryFilter): boolean {
  return (
    (filter.kind === undefined || filter.kind.includes(row.kind)) &&
    (filter.tool === undefined || filter.tool.includes(row.tool)) &&
    (filter.outcome === undefined || filter.outcome.includes(row.outcome)) &&
    (filter.commandClass === undefined || row.commandClasses.some((cls) => filter.commandClass?.includes(cls))) &&
    (filter.under === undefined || row.targets.some((target) => matchesAnyPrefix(target, filter.under ?? [])))
  );
}

const NO_SOURCE: OperandUnknown = { ok: false, sources: [] };

function historyUnknown(reason: string): OperandUnknown {
  return { ok: false, sources: [{ id: 'history', reason }] };
}

function windowOf(expr: { readonly window?: number }): number {
  const raw = expr.window;
  if (raw === undefined || !Number.isInteger(raw)) return EXPRESSION_LIMITS.maxWindow;
  return Math.min(EXPRESSION_LIMITS.maxWindow, Math.max(EXPRESSION_LIMITS.minWindow, raw));
}

function evalCountHistory(ctx: EvalCtx, expr: { readonly countHistory: HistoryFilter; readonly window?: number }): Operand {
  const read = readFact(ctx.facts, 'history');
  if (read.state === 'unknown') return historyUnknown(read.reason);
  const rows = read.value;
  if (!Array.isArray(rows)) return historyUnknown('type_mismatch');
  const window = windowOf(expr);
  const scanned = Math.min(window, rows.length);
  if (!spend(ctx, scanned)) return NO_SOURCE;
  let count = 0;
  for (let index = 0; index < scanned; index += 1) {
    const row: unknown = rows[index];
    if (!isHistoryRow(row)) return historyUnknown('malformed_history');
    if (rowMatches(row, expr.countHistory)) count += 1;
  }
  const ref: TraceOperand = { count, window, available: rows.length, filter: expr.countHistory };
  return { ok: true, value: count, time: false, ref, facts: [] };
}

function evalOperand(ctx: EvalCtx, expr: Expr): Operand {
  if (has(expr, 'countHistory')) return evalCountHistory(ctx, expr);
  if (!(has(expr, 'const')) && !(has(expr, 'fact'))) {
    note(ctx, 'unsupported_operand');
    return NO_SOURCE;
  }
  if (!spend(ctx, 1)) return NO_SOURCE;
  if (has(expr, 'const')) {
    const clipped = clipValue(expr.const);
    const ref: TraceOperand = clipped.truncated ? { const: clipped.value, truncated: true } : { const: clipped.value };
    return { ok: true, value: expr.const, time: false, ref, facts: [] };
  }
  const read = readFact(ctx.facts, expr.fact);
  if (read.state === 'unknown') return { ok: false, sources: [{ id: expr.fact, reason: read.reason }] };
  const coerced = coerceFact(expr.fact, read.value);
  if (!coerced.ok) return { ok: false, sources: [{ id: expr.fact, reason: coerced.reason }] };
  return { ok: true, value: coerced.value, time: coerced.time, ref: { fact: expr.fact }, facts: [traceFact(expr.fact, coerced.raw)] };
}

function leafOutcome(truth: boolean, leaf: Omit<TraceLeaf, 'negated'>): Outcome3 {
  const traced: TraceLeaf = truth ? leaf : { ...leaf, negated: true };
  return { result: truth ? 'true' : 'false', evidence: [traced], unknown: [] };
}

function unknownFromOperands(...operands: readonly Operand[]): Outcome3 {
  const lists = operands.map((operand) => (operand.ok ? [] : operand.sources));
  return unknownOutcome(mergeUnknown(lists));
}

function compareNumbers(op: CmpOp, a: number, b: number): boolean {
  switch (op) {
    case '==': return a === b;
    case '!=': return a !== b;
    case '>': return a > b;
    case '>=': return a >= b;
    case '<': return a < b;
    default: return a <= b;
  }
}

function evalCmp(ctx: EvalCtx, expr: { readonly cmp: CmpOp; readonly left: Expr; readonly right: Expr }): Outcome3 {
  const left = evalOperand(ctx, expr.left);
  const right = evalOperand(ctx, expr.right);
  if (!left.ok || !right.ok) return unknownFromOperands(left, right);
  const { value: a } = left;
  const { value: b } = right;
  const facts = [...left.facts, ...right.facts];
  const detail: TraceDetail = { kind: 'cmp', op: expr.cmp, left: left.ref, right: right.ref };
  if (typeof a === 'number' && typeof b === 'number' && left.time === right.time) {
    return leafOutcome(compareNumbers(expr.cmp, a, b), { leaf: 'cmp', facts, detail });
  }
  if (typeof a === 'string' && typeof b === 'string' && (expr.cmp === '==' || expr.cmp === '!=')) {
    return leafOutcome((a === b) === (expr.cmp === '=='), { leaf: 'cmp', facts, detail });
  }
  note(ctx, 'operand_type_mismatch');
  return unknownOutcome([]);
}

function evalIn(ctx: EvalCtx, expr: { readonly in: Expr; readonly list: Expr }): Outcome3 {
  const left = evalOperand(ctx, expr.in);
  const right = evalOperand(ctx, expr.list);
  if (!left.ok || !right.ok) return unknownFromOperands(left, right);
  if (typeof left.value !== 'string' || !isStringList(right.value)) {
    note(ctx, 'operand_type_mismatch');
    return unknownOutcome([]);
  }
  const detail: TraceDetail = { kind: 'in', left: left.ref, right: right.ref };
  return leafOutcome(right.value.includes(left.value), { leaf: 'in', facts: [...left.facts, ...right.facts], detail });
}

function evalAnyIn(ctx: EvalCtx, expr: { readonly anyIn: Expr; readonly list: Expr }): Outcome3 {
  const left = evalOperand(ctx, expr.anyIn);
  const right = evalOperand(ctx, expr.list);
  if (!left.ok || !right.ok) return unknownFromOperands(left, right);
  if (!isStringList(left.value) || !isStringList(right.value)) {
    note(ctx, 'operand_type_mismatch');
    return unknownOutcome([]);
  }
  const other = right.value;
  const common = [...new Set(left.value.filter((item) => other.includes(item)))];
  const detail: TraceDetail = { kind: 'anyIn', left: left.ref, right: right.ref, common: sample(common, TRACE_MAX_LIST) };
  return leafOutcome(common.length > 0, { leaf: 'anyIn', facts: [...left.facts, ...right.facts], detail });
}

function evalUnder(ctx: EvalCtx, operandExpr: Expr, spec: { readonly prefixes: readonly string[]; readonly all: boolean }): Outcome3 {
  const operand = evalOperand(ctx, operandExpr);
  if (!operand.ok) return unknownFromOperands(operand);
  const targets = operand.value;
  if (!isStringList(targets)) {
    note(ctx, 'operand_type_mismatch');
    return unknownOutcome([]);
  }
  const { prefixes } = spec;
  const { facts } = operand;
  // No budget charge for the scan itself: the cost is bounded by construction
  // (at most EXPRESSION_LIMITS.maxPathList targets x maxList prefixes), and
  // charging it against the AST step budget degraded legitimate large actions
  // to `unknown` — silently un-enforcing the rule for exactly the biggest writes.
  if (!spec.all) {
    const hits = targets.filter((target) => matchesAnyPrefix(target, prefixes));
    const [first] = hits;
    const hitPrefix = first === undefined ? null : (prefixes.find((p) => matchesAnyPrefix(first, [p])) ?? null);
    const detail: TraceDetail = { kind: 'anyUnder', operand: operand.ref, prefixes, hits: sample(hits, TRACE_MAX_SAMPLE), hitPrefix };
    return leafOutcome(hits.length > 0, { leaf: 'anyUnder', facts, detail });
  }
  const outside = targets.filter((target) => !matchesAnyPrefix(target, prefixes));
  const detail: TraceDetail = {
    kind: 'allUnder',
    operand: operand.ref,
    prefixes,
    total: targets.length,
    outside: sample(outside, TRACE_MAX_SAMPLE),
  };
  return leafOutcome(targets.length > 0 && outside.length === 0, { leaf: 'allUnder', facts, detail });
}

function evalKnown(ctx: EvalCtx, id: FactId): Outcome3 {
  const read = readFact(ctx.facts, id);
  const coerced = read.state === 'value' ? coerceFact(id, read.value) : null;
  const facts = coerced !== null && coerced.ok ? [traceFact(id, coerced.raw)] : [];
  return leafOutcome(facts.length > 0, { leaf: 'known', facts, detail: { kind: 'known', fact: id, known: facts.length > 0 } });
}

function evalBoolOperand(ctx: EvalCtx, expr: { readonly const: ExprConst } | { readonly fact: FactId }): Outcome3 {
  const operand = evalOperand(ctx, expr);
  if (!operand.ok) return unknownFromOperands(operand);
  if (typeof operand.value !== 'boolean') {
    note(ctx, 'operand_type_mismatch');
    return unknownOutcome([]);
  }
  const detail: TraceDetail = has(expr, 'fact') ? { kind: 'fact', fact: expr.fact } : { kind: 'const', value: operand.value };
  return leafOutcome(operand.value, { leaf: detail.kind, facts: operand.facts, detail });
}

function combineLogic(outcomes: readonly Outcome3[], mode: 'and' | 'or'): Outcome3 {
  const decisive: ExprResult = mode === 'and' ? 'false' : 'true';
  const unknown = mergeUnknown(outcomes.map((outcome) => outcome.unknown));
  const hit = outcomes.find((outcome) => outcome.result === decisive);
  if (hit !== undefined) return { result: decisive, evidence: hit.evidence, unknown };
  if (outcomes.some((outcome) => outcome.result === 'unknown')) return unknownOutcome(unknown);
  const result: ExprResult = mode === 'and' ? 'true' : 'false';
  return { result, evidence: outcomes.flatMap((outcome) => outcome.evidence), unknown };
}

function negate(inner: Outcome3): Outcome3 {
  if (inner.result === 'unknown') return inner;
  return { ...inner, result: inner.result === 'true' ? 'false' : 'true' };
}

function evalBool(ctx: EvalCtx, expr: Expr): Outcome3 {
  if (!spend(ctx, 1)) return unknownOutcome([]);
  if (has(expr, 'and')) return combineLogic(expr.and.map((child) => evalBool(ctx, child)), 'and');
  if (has(expr, 'or')) return combineLogic(expr.or.map((child) => evalBool(ctx, child)), 'or');
  if (has(expr, 'not')) return negate(evalBool(ctx, expr.not));
  if (has(expr, 'cmp')) return evalCmp(ctx, expr);
  if (has(expr, 'in')) return evalIn(ctx, expr);
  if (has(expr, 'anyIn')) return evalAnyIn(ctx, expr);
  if (has(expr, 'anyUnder')) return evalUnder(ctx, expr.anyUnder, { prefixes: expr.prefixes, all: false });
  if (has(expr, 'allUnder')) return evalUnder(ctx, expr.allUnder, { prefixes: expr.prefixes, all: true });
  if (has(expr, 'known')) return evalKnown(ctx, expr.known);
  if (has(expr, 'const') || has(expr, 'fact')) return evalBoolOperand(ctx, expr);
  note(ctx, 'root_not_boolean');
  return unknownOutcome([]);
}

function childrenOf(expr: Expr): readonly Expr[] {
  if (has(expr, 'and')) return expr.and;
  if (has(expr, 'or')) return expr.or;
  if (has(expr, 'not')) return [expr.not];
  if (has(expr, 'cmp')) return [expr.left, expr.right];
  if (has(expr, 'in')) return [expr.in, expr.list];
  if (has(expr, 'anyIn')) return [expr.anyIn, expr.list];
  if (has(expr, 'anyUnder')) return [expr.anyUnder];
  if (has(expr, 'allUnder')) return [expr.allUnder];
  return [];
}

/** Iterative so a caller-built deep tree cannot overflow the stack while counting. */
function countNodes(root: Expr): number {
  let count = 0;
  const stack: Expr[] = [root];
  for (let next = stack.pop(); next !== undefined; next = stack.pop()) {
    count += 1;
    stack.push(...childrenOf(next));
  }
  return count;
}

/**
 * Evaluate an accepted expression. Pure: no I/O, no exceptions, deterministic.
 * Facts are validated at read time; a missing, marked-unknown, mistyped or
 * unparseable fact is unknown, with its reason in `trace.unknownFacts`.
 */
export function evaluateExpression(expr: Expr, facts: ExprFacts, opts: EvaluateOptions = {}): ExprEvaluation {
  const budget = opts.maxSteps ?? countNodes(expr) * STEPS_PER_NODE;
  const ctx: EvalCtx = { facts, budget, notes: [], steps: 0 };
  const outcome = evalBool(ctx, expr);
  const isTrue = outcome.result === 'true';
  return {
    result: outcome.result,
    trace: {
      conditions: isTrue ? outcome.evidence : [],
      unknownFacts: isTrue ? [] : outcome.unknown,
      notes: ctx.notes,
    },
    steps: ctx.steps,
  };
}
