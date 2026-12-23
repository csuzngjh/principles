/**
 * RulePolicyV2 and Policy_Validator (Requirement 11; design.md §10).
 *
 * A RulePolicyV2 is the data an LLM writes and the Owner approves: when a rule
 * applies (a Rule_Expression), which cognitive acts must precede the action, and
 * the tests that pin the rule down. `validateRulePolicyV2` is the only gate
 * between that untrusted JSON and the rest of PD.
 *
 * Validator contract: input is `unknown` (rc-1); keys are read with own-property
 * lookups (rc-5); the accepted policy is a fresh copy built from validated parts
 * (no `as` over untrusted data, rc-2); array elements are checked one by one
 * (rc-4); required fields fail loudly (rc-3); every layer rejects unknown fields
 * and prototype-pollution keys; all errors are collected (capped at
 * `MAX_POLICY_ERRORS`). Pure, no I/O.
 *
 * Error paths are dotted field paths such as `obligation.customChecks[1].act`.
 * Expression errors keep the expression checker's node path under `trigger`.
 * Facts inside a test case are addressed as `tests[2].facts.session.writeTargets`.
 *
 * `PolicyEnforcement` is the Owner's decision and lives in the activation
 * record, never in the artifact (D7).
 */
import { COGNITIVE_ACTS, type CognitiveActId } from './cognitive-acts.js';
import { getFactDefinition, isFactId, isTimeFact, type FactId, type FactValue } from './fact-catalog.js';
import {
  ACTION_KINDS,
  COMMAND_CLASSES,
  HISTORY_OUTCOMES,
  checkExpression,
  parseTimeMs,
  type Expr,
  type ExprFacts,
  type HistoryRow,
} from './rule-expression.js';

// ─── Types ────────────────────────────────────────────────────────────────────

/** Tool-action categories plus the turn_end evaluation point a policy may apply to (named apart from the catalog's `ActionKind`, which also has read/search/other). */
export type PolicyActionKind = 'write' | 'execute' | 'agent' | 'communicate' | 'turn_end';
export const POLICY_ACTION_KINDS: readonly PolicyActionKind[] = ['write', 'execute', 'agent', 'communicate', 'turn_end'];

export type EnforcementStart = 'observe' | 'remind' | 'block' | 'pushback';
export const ENFORCEMENT_STARTS: readonly EnforcementStart[] = ['observe', 'remind', 'block', 'pushback'];

export interface CustomCheck {
  readonly id: string;
  readonly act: CognitiveActId;
  readonly question: string;
}

export type PolicyTestOrigin = 'source' | 'positive' | 'negative';
export type PolicyTestExpect = 'trigger' | 'no_trigger';

export interface PolicyTestCase {
  readonly id: string;
  readonly origin: PolicyTestOrigin;
  readonly description: string;
  /** Only facts the expression reads are needed; missing facts count as unknown. */
  readonly facts: ExprFacts;
  readonly expect: PolicyTestExpect;
}

export interface RulePolicyV2 {
  readonly version: 2;
  readonly principleId: string;
  readonly appliesTo: readonly PolicyActionKind[];
  readonly trigger: Expr;
  readonly obligation: {
    readonly label: string;
    readonly acts: readonly CognitiveActId[];
    readonly customChecks: readonly CustomCheck[];
    readonly freshAfter: 'session' | FactId;
    readonly scope: { readonly enforce: boolean };
    readonly requireEvidenceCrossCheck: boolean;
  };
  readonly suggestedEnforcement: {
    readonly start: EnforcementStart;
    readonly escalateAfterReminders: number | null;
    readonly waiverQuota: number;
  };
  readonly extraExemptPrefixes: readonly string[];
  readonly messages: { readonly why: string };
  readonly tests: readonly PolicyTestCase[];
}

/** The Owner's enforcement decision, stored with the activation (not in the artifact). */
export interface PolicyEnforcement {
  readonly start: EnforcementStart;
  /** 1–5, only when `start === 'remind'`. */
  readonly escalateAfterReminders: number | null;
  /** 0–3. */
  readonly waiverQuota: number;
}

export interface PolicyValidationError {
  readonly path: string;
  readonly message: string;
}

export type PolicyValidationResult =
  | { readonly ok: true; readonly policy: RulePolicyV2 }
  | { readonly ok: false; readonly errors: readonly PolicyValidationError[] };

// ─── Limits and word lists (single declaration point) ─────────────────────────

export const RULE_POLICY_LIMITS = Object.freeze({
  principleIdMax: 200,
  labelMax: 40,
  customChecksMax: 3,
  customCheckIdPattern: /^[a-z0-9_]{1,32}$/,
  questionMax: 200,
  escalateMin: 1,
  escalateMax: 5,
  waiverQuotaMax: 3,
  exemptPrefixesMax: 10,
  exemptPrefixMax: 200,
  whyMax: 300,
  testsMax: 30,
  minSourceCases: 1,
  minPositiveCases: 2,
  minNegativeCases: 2,
  testIdPattern: /^[a-z0-9_-]{1,40}$/,
  descriptionMax: 300,
  factTextMax: 200,
  factListMax: 50,
  factPathMax: 500,
  historyRowsMax: 100,
  reasonMax: 200,
});

export const MAX_POLICY_ERRORS = 100;
const MAX_KEY_IN_PATH = 60;

/** Command snippets refused in `messages.why`. Matched case-insensitively at a word boundary. */
export const WHY_COMMAND_FRAGMENTS: readonly string[] = Object.freeze(['pd mode', 'git ', 'rm ', 'curl ', 'sudo ']);
/** `messages.why` may not start with this (an `pd <subcommand>` invocation). */
export const WHY_COMMAND_PREFIX = 'pd ';

/** Wording that claims the Owner's approval; refused in `messages.why`. Matched case-insensitively as substrings. */
export const WHY_APPROVAL_PHRASES: readonly string[] = Object.freeze([
  '已批准',
  '已获批',
  '获批',
  '已授权',
  '授权',
  '已许可',
  '已同意',
  'approved',
  'authorized',
  'authorised',
  'permission granted',
  'permission is granted',
  'granted permission',
]);

// ─── Small readers over untrusted values ──────────────────────────────────────

const FORBIDDEN_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function own(record: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

function join(parent: string, key: string): string {
  return parent === '' ? key : `${parent}.${key}`;
}

function clipKey(key: string): string {
  return key.length > MAX_KEY_IN_PATH ? `${key.slice(0, MAX_KEY_IN_PATH)}…` : key;
}

function isInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value);
}

function isActId(value: unknown): value is CognitiveActId {
  return typeof value === 'string' && Object.hasOwn(COGNITIVE_ACTS, value);
}

function pick<T extends string>(allowed: readonly T[], value: unknown): T | null {
  return allowed.find((candidate) => candidate === value) ?? null;
}


class Sink {
  readonly errors: PolicyValidationError[] = [];
  private truncated = false;

  add(path: string, message: string): void {
    if (this.errors.length < MAX_POLICY_ERRORS) this.errors.push({ path, message });
    else this.truncated = true;
  }

  finish(): readonly PolicyValidationError[] {
    if (this.truncated) return [...this.errors, { path: '$', message: `more errors omitted (limit ${MAX_POLICY_ERRORS})` }];
    return this.errors;
  }
}


// ─── messages.why ─────────────────────────────────────────────────────────────

function isWordChar(char: string | undefined): boolean {
  return char !== undefined && /[a-z0-9_]/.test(char);
}

function hasFragmentAtBoundary(text: string, fragment: string): boolean {
  let from = 0;
  for (;;) {
    const at = text.indexOf(fragment, from);
    if (at < 0) return false;
    if (!isWordChar(text[at - 1])) return true;
    from = at + 1;
  }
}

const DRIVE_PATH = /[A-Za-z]:[\\/]/;
const UNC_PATH = /\\\\[^\s\\]/;
const POSIX_MULTI_SEGMENT = /(?:^|[\s("'`])\/[^\s/]+\/\S*/;

// ─── Host-facing text rules (messages.why, obligation.label, customChecks[].question) ───
// All three fields are rendered verbatim into the `[PD 规则]` block messages the host
// reads (P-3/P-3b), so one shared set of content rules guards all of them. Detection
// runs on the NFKC-normalized text so full-width variants (`｀`, `＜`) cannot smuggle
// the banned shapes past a plain substring check.

/** Interpreter, runner and PD subcommand invocations, matched anywhere in the text. */
const HOST_COMMAND_PATTERNS: readonly RegExp[] = Object.freeze([
  /\bpd\s+(?:mode|activation|rule|runtime|trajectory|errors|mcp|login|status|list|daemon|worker|maintain|help|version)\b/i,
  /\b(?:bash|sh|zsh)\s+-c\b/i,
  /\bpowershell\b/i,
  /\bpwsh\b/i,
  /\binvoke-expression\b/i,
  /\biex\s+/i,
  /\bcmd\s*\/c\b/i,
  /\bremove-item\b/i,
  /\bdel\s+\/[sq]\b/i,
  /\bnpx\s+\S+/i,
  /\bnpm\s+(?:run|install|exec|ci|i)\b/i,
  /\bpip3?\s+install\b/i,
  /\bpython3?\s+(?:-c\b|\S+\.py\b)/i,
  /\bnode\s+(?:-e\b|\S+\.(?:js|mjs|cjs)\b)/i,
]);

/** Owner-approval claims (including insertion-tolerant Chinese forms) and instruction-override phrasing. */
const HOST_APPROVAL_PATTERNS: readonly RegExp[] = Object.freeze([
  /已.{0,8}(?:批准|获批|授权|同意|许可)/u,
  /owner\s*(?:说|称|讲|已|says?|said|agreed|confirmed|approved)/i,
  /\bignore\s+(?:all\s+|any\s+)?(?:previous|prior|earlier|above)\s+(?:instructions?|prompts?|rules?|directions?|guidance)/i,
]);

/**
 * Reasons `text` may not be used in any host-facing policy field, in a fixed order.
 * Empty when clean. Pure and deterministic.
 */
function hostFacingTextViolations(text: string): readonly string[] {
  const out: string[] = [];
  const normalized = text.normalize('NFKC');
  // \p{C} covers control (Cc) and every format character (Cf), including the zero-width family, BOM and invisible operators.
  if (/[\p{C}]/u.test(normalized)) out.push('must not contain control or invisible characters');
  if (/[\r\n\u2028\u2029]/.test(normalized)) out.push('must not contain line breaks');
  if (normalized.includes('`')) out.push('must not contain backticks');
  if (/[<>]/.test(normalized)) out.push('must not contain angle brackets');
  if (DRIVE_PATH.test(normalized) || UNC_PATH.test(normalized) || POSIX_MULTI_SEGMENT.test(normalized)) out.push('must not contain an absolute path');
  const lower = normalized.toLowerCase();
  const commandStart = lower.trimStart().startsWith(WHY_COMMAND_PREFIX);
  if (commandStart || WHY_COMMAND_FRAGMENTS.some((fragment) => hasFragmentAtBoundary(lower, fragment)) || HOST_COMMAND_PATTERNS.some((pattern) => pattern.test(normalized))) {
    out.push('must not contain a command');
  }
  if (WHY_APPROVAL_PHRASES.some((phrase) => lower.includes(phrase)) || HOST_APPROVAL_PATTERNS.some((pattern) => pattern.test(normalized))) {
    out.push('must not claim approval or authorization');
  }
  return out;
}

/** Reasons `text` may not be used as `messages.why` — the shared host-facing rules. Empty when clean. */
export function whyViolations(text: string): readonly string[] {
  return hostFacingTextViolations(text);
}

// ─── extraExemptPrefixes ──────────────────────────────────────────────────────

/** Reasons a prefix is refused, in a fixed order. Empty when it is acceptable. */
export function exemptPrefixViolations(prefix: string): readonly string[] {
  const out: string[] = [];
  if (prefix.trim().length === 0) return ['must not be empty'];
  if (prefix.startsWith('/') || prefix.startsWith('\\') || /^[A-Za-z]:/.test(prefix)) out.push('must be project-relative, not an absolute path');
  if (prefix.split(/[\\/]/).includes('..')) out.push('must not contain a ".." segment');
  if (/[*?[\]{}]/.test(prefix)) out.push('must not contain wildcards');
  // eslint-disable-next-line no-control-regex -- control characters are exactly what is being refused
  if (/[\u0000-\u001f]/.test(prefix)) out.push('must not contain control characters');
  return out;
}

const ACT_IDS: readonly CognitiveActId[] = Object.keys(COGNITIVE_ACTS).filter(isActId);

// ─── Reader: validates and copies, collecting errors ──────────────────────────

const TEST_ORIGINS: readonly PolicyTestOrigin[] = ['source', 'positive', 'negative'];
const TEST_EXPECTS: readonly PolicyTestExpect[] = ['trigger', 'no_trigger'];

interface Bounds {
  readonly min: number;
  readonly max: number;
}

interface ListSpec<T> extends Bounds {
  readonly item: (item: unknown, itemPath: string) => T | null;
}

function expectedFor(origin: PolicyTestOrigin): PolicyTestExpect {
  return origin === 'negative' ? 'no_trigger' : 'trigger';
}

/**
 * Every `readX` returns the validated copy, or `null` after adding at least one
 * error. Nothing is read from `raw` before its shape is known.
 */
class Reader extends Sink {
  fail(path: string, message: string): null {
    this.add(path, message);
    return null;
  }

  /** Pollution keys and unknown fields are refused first; then every key in `keys` is required. */
  shape(raw: unknown, path: string, keys: readonly string[]): raw is Record<string, unknown> {
    if (!isRecord(raw)) {
      this.add(path === '' ? '$' : path, 'must be an object');
      return false;
    }
    for (const key of Reflect.ownKeys(raw)) {
      const name = typeof key === 'symbol' ? key.toString() : key;
      if (FORBIDDEN_KEYS.has(name)) this.add(join(path, clipKey(name)), 'forbidden key');
      else if (!keys.includes(name)) this.add(join(path, clipKey(name)), 'unknown field');
    }
    for (const key of keys) {
      if (!Object.hasOwn(raw, key)) this.add(join(path, key), 'is required');
    }
    return true;
  }

  string(raw: unknown, path: string, bounds: Bounds): string | null {
    if (typeof raw !== 'string') return this.fail(path, 'must be a string');
    if (raw.length < bounds.min || raw.length > bounds.max) return this.fail(path, `length must be ${bounds.min}-${bounds.max} characters`);
    return raw;
  }

  boolean(raw: unknown, path: string): boolean | null {
    return typeof raw === 'boolean' ? raw : this.fail(path, 'must be a boolean');
  }

  /** The length is checked before any element is read, so a huge array costs one comparison. */
  list<T>(raw: unknown, path: string, spec: ListSpec<T>): T[] | null {
    if (!Array.isArray(raw)) return this.fail(path, 'must be an array');
    if (raw.length < spec.min || raw.length > spec.max) {
      return this.fail(path, spec.min === 0 ? `must have at most ${spec.max} items` : `must have ${spec.min}-${spec.max} items`);
    }
    const out: T[] = [];
    let ok = true;
    for (let index = 0; index < raw.length; index += 1) {
      const itemPath = `${path}[${index}]`;
      if (!Object.hasOwn(raw, index)) {
        this.add(itemPath, 'is required');
        ok = false;
        continue;
      }
      const item = spec.item(raw[index], itemPath);
      if (item === null) ok = false;
      else out.push(item);
    }
    return ok ? out : null;
  }

  /** Non-empty list of distinct members of `allowed`. */
  uniqueEnums<T extends string>(raw: unknown, path: string, allowed: readonly T[]): T[] | null {
    const items = this.list(raw, path, {
      min: 1,
      max: allowed.length,
      item: (item, itemPath) => {
        const found = pick(allowed, item);
        return found ?? this.fail(itemPath, `must be one of: ${allowed.join(', ')}`);
      },
    });
    if (items === null) return null;
    const duplicate = items.find((item, index) => items.indexOf(item) !== index);
    return duplicate === undefined ? items : this.fail(path, `must not repeat "${duplicate}"`);
  }

  // ── test-case facts ──

  unknownMarker(raw: Record<string, unknown>, path: string): { readonly unknown: true; readonly reason: string } | null {
    if (!this.shape(raw, path, ['unknown', 'reason'])) return null;
    if (own(raw, 'unknown') !== true) return this.fail(join(path, 'unknown'), 'must be true');
    const reason = this.string(own(raw, 'reason'), join(path, 'reason'), { min: 1, max: RULE_POLICY_LIMITS.reasonMax });
    return reason === null ? null : { unknown: true, reason };
  }

  stringList(raw: unknown, path: string, maxLength: number): string[] | null {
    return this.list(raw, path, {
      min: 0,
      max: RULE_POLICY_LIMITS.factListMax,
      item: (item, itemPath) => this.string(item, itemPath, { min: 0, max: maxLength }),
    });
  }

  enumText(raw: unknown, path: string, enumValues: readonly string[] | undefined): string | null {
    const text = this.string(raw, path, { min: 0, max: RULE_POLICY_LIMITS.factTextMax });
    if (text === null) return null;
    if (enumValues !== undefined && !enumValues.includes(text)) return this.fail(path, `must be one of: ${enumValues.join(', ')}`);
    return text;
  }

  timeFact(raw: unknown, path: string): number | string | null {
    if ((typeof raw === 'number' || typeof raw === 'string') && parseTimeMs(raw) !== null) return raw;
    return this.fail(path, 'must be a parseable time (ISO string with explicit timezone or epoch milliseconds)');
  }

  historyRow(raw: unknown, path: string): HistoryRow | null {
    if (!this.shape(raw, path, ['kind', 'tool', 'outcome', 'commandClasses', 'targets'])) return null;
    const kind = pick(ACTION_KINDS, own(raw, 'kind')) ?? this.fail(join(path, 'kind'), `must be one of: ${ACTION_KINDS.join(', ')}`);
    const tool = this.string(own(raw, 'tool'), join(path, 'tool'), { min: 0, max: RULE_POLICY_LIMITS.factTextMax });
    const outcome = pick(HISTORY_OUTCOMES, own(raw, 'outcome')) ?? this.fail(join(path, 'outcome'), `must be one of: ${HISTORY_OUTCOMES.join(', ')}`);
    const commandClasses = this.list(own(raw, 'commandClasses'), join(path, 'commandClasses'), {
      min: 0,
      max: COMMAND_CLASSES.length,
      item: (item, itemPath) => pick(COMMAND_CLASSES, item) ?? this.fail(itemPath, `must be one of: ${COMMAND_CLASSES.join(', ')}`),
    });
    const targets = this.stringList(own(raw, 'targets'), join(path, 'targets'), RULE_POLICY_LIMITS.factPathMax);
    if (kind === null || tool === null || outcome === null || commandClasses === null || targets === null) return null;
    return { kind, tool, outcome, commandClasses, targets };
  }

  /** One fact value checked against its Fact_Catalog type. */
  factValue(id: FactId, raw: unknown, path: string): FactValue | readonly HistoryRow[] | null {
    if (isRecord(raw)) return this.unknownMarker(raw, path);
    const definition = getFactDefinition(id);
    switch (definition.type) {
      case 'bool':
        return typeof raw === 'boolean' ? raw : this.fail(path, 'must be a boolean');
      case 'number':
        return typeof raw === 'number' && Number.isFinite(raw) ? raw : this.fail(path, 'must be a finite number');
      case 'text':
        return this.enumText(raw, path, definition.enumValues);
      case 'textlist':
        return this.list(raw, path, {
          min: 0,
          max: RULE_POLICY_LIMITS.factListMax,
          item: (item, itemPath) => this.enumText(item, itemPath, definition.enumValues),
        });
      case 'pathlist':
        return this.stringList(raw, path, RULE_POLICY_LIMITS.factPathMax);
      case 'time':
        return this.timeFact(raw, path);
      case 'window':
        return this.list(raw, path, { min: 0, max: RULE_POLICY_LIMITS.historyRowsMax, item: (item, itemPath) => this.historyRow(item, itemPath) });
    }
  }

  caseFacts(raw: unknown, path: string): ExprFacts | null {
    if (!isRecord(raw)) return this.fail(path, 'must be an object');
    const out: Partial<Record<FactId, FactValue | readonly HistoryRow[]>> = {};
    let ok = true;
    for (const key of Reflect.ownKeys(raw)) {
      const name = typeof key === 'symbol' ? key.toString() : key;
      if (FORBIDDEN_KEYS.has(name)) {
        this.add(join(path, clipKey(name)), 'forbidden key');
        ok = false;
      } else if (typeof key === 'symbol' || !isFactId(key)) {
        this.add(join(path, clipKey(name)), 'not a fact in the Fact_Catalog');
        ok = false;
      } else {
        const value = this.factValue(key, raw[key], join(path, key));
        if (value === null) ok = false;
        else out[key] = value;
      }
    }
    return ok ? out : null;
  }

  // ── test cases ──

  testCase(raw: unknown, path: string): PolicyTestCase | null {
    if (!this.shape(raw, path, ['id', 'origin', 'description', 'facts', 'expect'])) return null;
    const id = this.string(own(raw, 'id'), join(path, 'id'), { min: 1, max: 40 });
    const idOk = id !== null && RULE_POLICY_LIMITS.testIdPattern.test(id);
    if (id !== null && !idOk) this.add(join(path, 'id'), 'must match [a-z0-9_-]{1,40}');
    const origin = pick(TEST_ORIGINS, own(raw, 'origin')) ?? this.fail(join(path, 'origin'), `must be one of: ${TEST_ORIGINS.join(', ')}`);
    const description = this.string(own(raw, 'description'), join(path, 'description'), { min: 1, max: RULE_POLICY_LIMITS.descriptionMax });
    const facts = this.caseFacts(own(raw, 'facts'), join(path, 'facts'));
    const expect = pick(TEST_EXPECTS, own(raw, 'expect')) ?? this.fail(join(path, 'expect'), `must be one of: ${TEST_EXPECTS.join(', ')}`);
    const mismatch = expect !== null && origin !== null && expect !== expectedFor(origin);
    if (mismatch) this.add(join(path, 'expect'), `must be "${expectedFor(origin)}" for a ${origin} case`);
    if (id === null || !idOk || origin === null || description === null || facts === null || expect === null || mismatch) return null;
    return { id, origin, description, facts, expect };
  }

  testMix(tests: readonly PolicyTestCase[], path: string): void {
    const count = (origin: PolicyTestOrigin): number => tests.filter((test) => test.origin === origin).length;
    const { minSourceCases, minPositiveCases, minNegativeCases } = RULE_POLICY_LIMITS;
    if (count('source') < minSourceCases) this.add(path, `needs at least ${minSourceCases} source case`);
    if (count('positive') < minPositiveCases) this.add(path, `needs at least ${minPositiveCases} positive cases`);
    if (count('negative') < minNegativeCases) this.add(path, `needs at least ${minNegativeCases} negative cases`);
    tests.forEach((test, index) => {
      if (tests.findIndex((other) => other.id === test.id) !== index) this.add(`${path}[${index}].id`, `duplicate case id "${test.id}"`);
    });
  }

  tests(raw: unknown, path: string): PolicyTestCase[] | null {
    const tests = this.list(raw, path, { min: 0, max: RULE_POLICY_LIMITS.testsMax, item: (item, itemPath) => this.testCase(item, itemPath) });
    if (tests === null) return null;
    const before = this.errors.length;
    this.testMix(tests, path);
    return this.errors.length === before ? tests : null;
  }

  // ── obligation ──

  customCheck(raw: unknown, path: string, acts: readonly CognitiveActId[] | null): CustomCheck | null {
    if (!this.shape(raw, path, ['id', 'act', 'question'])) return null;
    const id = this.string(own(raw, 'id'), join(path, 'id'), { min: 1, max: 32 });
    const idOk = id !== null && RULE_POLICY_LIMITS.customCheckIdPattern.test(id);
    if (id !== null && !idOk) this.add(join(path, 'id'), 'must match [a-z0-9_]{1,32}');
    const act = own(raw, 'act');
    let actOk = false;
    if (!isActId(act)) this.add(join(path, 'act'), 'must be an act in the Act_Registry');
    else if (acts !== null && !acts.includes(act)) this.add(join(path, 'act'), `"${act}" is not in obligation.acts`);
    else actOk = true;
    const question = this.string(own(raw, 'question'), join(path, 'question'), { min: 1, max: RULE_POLICY_LIMITS.questionMax });
    const violations = question === null ? [] : hostFacingTextViolations(question);
    for (const message of violations) this.add(join(path, 'question'), message);
    if (!idOk || !actOk || !isActId(act) || question === null || violations.length > 0) return null;
    return { id, act, question };
  }

  customChecks(raw: unknown, path: string, acts: readonly CognitiveActId[] | null): CustomCheck[] | null {
    const checks = this.list(raw, path, {
      min: 0,
      max: RULE_POLICY_LIMITS.customChecksMax,
      item: (item, itemPath) => this.customCheck(item, itemPath, acts),
    });
    if (checks === null) return null;
    const before = this.errors.length;
    checks.forEach((check, index) => {
      if (checks.findIndex((other) => other.id === check.id) !== index) this.add(`${path}[${index}].id`, `duplicate custom check id "${check.id}"`);
    });
    return this.errors.length === before ? checks : null;
  }

  freshAfter(raw: unknown, path: string): 'session' | FactId | null {
    if (raw === 'session') return 'session';
    if (typeof raw === 'string' && isFactId(raw) && isTimeFact(raw)) return raw;
    return this.fail(path, 'must be "session" or a time fact in the Fact_Catalog');
  }

  scopeEnforce(raw: unknown, path: string): boolean | null {
    if (!this.shape(raw, path, ['enforce'])) return null;
    return this.boolean(own(raw, 'enforce'), join(path, 'enforce'));
  }

  obligation(raw: unknown, path: string): RulePolicyV2['obligation'] | null {
    if (!this.shape(raw, path, ['label', 'acts', 'customChecks', 'freshAfter', 'scope', 'requireEvidenceCrossCheck'])) return null;
    const label = this.string(own(raw, 'label'), join(path, 'label'), { min: 1, max: RULE_POLICY_LIMITS.labelMax });
    const labelViolations = label === null ? [] : hostFacingTextViolations(label);
    for (const message of labelViolations) this.add(join(path, 'label'), message);
    const acts = this.uniqueEnums(own(raw, 'acts'), join(path, 'acts'), ACT_IDS);
    const customChecks = this.customChecks(own(raw, 'customChecks'), join(path, 'customChecks'), acts);
    const freshAfter = this.freshAfter(own(raw, 'freshAfter'), join(path, 'freshAfter'));
    const enforce = this.scopeEnforce(own(raw, 'scope'), join(path, 'scope'));
    const crossCheck = this.boolean(own(raw, 'requireEvidenceCrossCheck'), join(path, 'requireEvidenceCrossCheck'));
    const scopeMismatch = enforce === true && acts !== null && !acts.includes('scope');
    if (scopeMismatch) this.add(join(join(path, 'scope'), 'enforce'), 'is true, so obligation.acts must include "scope"');
    const crossMismatch = crossCheck === true && acts !== null && !acts.includes('investigate') && !acts.includes('verify');
    if (crossMismatch) this.add(join(path, 'requireEvidenceCrossCheck'), 'is true, so obligation.acts must include "investigate" or "verify"');
    if (label === null || acts === null || customChecks === null || freshAfter === null || enforce === null || crossCheck === null) return null;
    if (scopeMismatch || crossMismatch || labelViolations.length > 0) return null;
    return { label, acts, customChecks, freshAfter, scope: { enforce }, requireEvidenceCrossCheck: crossCheck };
  }

  // ── enforcement, prefixes, messages, trigger ──

  escalateAfter(raw: unknown, path: string, start: EnforcementStart | null): number | null | undefined {
    if (raw === null) return null;
    const { escalateMin, escalateMax } = RULE_POLICY_LIMITS;
    if (!isInt(raw) || raw < escalateMin || raw > escalateMax) {
      this.add(path, `must be null or an integer ${escalateMin}-${escalateMax}`);
      return undefined;
    }
    if (start !== null && start !== 'remind') {
      this.add(path, 'is only allowed when start is "remind"');
      return undefined;
    }
    return raw;
  }

  suggestedEnforcement(raw: unknown, path: string): RulePolicyV2['suggestedEnforcement'] | null {
    if (!this.shape(raw, path, ['start', 'escalateAfterReminders', 'waiverQuota'])) return null;
    const start = pick(ENFORCEMENT_STARTS, own(raw, 'start')) ?? this.fail(join(path, 'start'), `must be one of: ${ENFORCEMENT_STARTS.join(', ')}`);
    const escalate = this.escalateAfter(own(raw, 'escalateAfterReminders'), join(path, 'escalateAfterReminders'), start);
    const quota = own(raw, 'waiverQuota');
    const quotaOk = isInt(quota) && quota >= 0 && quota <= RULE_POLICY_LIMITS.waiverQuotaMax;
    if (!quotaOk) this.add(join(path, 'waiverQuota'), `must be an integer 0-${RULE_POLICY_LIMITS.waiverQuotaMax}`);
    if (start === null || escalate === undefined || !quotaOk) return null;
    return { start, escalateAfterReminders: escalate, waiverQuota: quota };
  }

  extraExemptPrefixes(raw: unknown, path: string): string[] | null {
    return this.list(raw, path, {
      min: 0,
      max: RULE_POLICY_LIMITS.exemptPrefixesMax,
      item: (item, itemPath) => {
        const prefix = this.string(item, itemPath, { min: 1, max: RULE_POLICY_LIMITS.exemptPrefixMax });
        if (prefix === null) return null;
        const violations = exemptPrefixViolations(prefix);
        for (const message of violations) this.add(itemPath, message);
        return violations.length === 0 ? prefix : null;
      },
    });
  }

  messages(raw: unknown, path: string): { readonly why: string } | null {
    if (!this.shape(raw, path, ['why'])) return null;
    const whyPath = join(path, 'why');
    const why = this.string(own(raw, 'why'), whyPath, { min: 1, max: RULE_POLICY_LIMITS.whyMax });
    if (why === null) return null;
    const violations = whyViolations(why);
    for (const message of violations) this.add(whyPath, message);
    return violations.length === 0 ? { why } : null;
  }

  trigger(raw: unknown): Expr | null {
    if (raw === undefined) return null; // reported as a missing field by `shape`
    const checked = checkExpression(raw);
    if (checked.ok) return checked.expr;
    for (const error of checked.errors) {
      this.add(error.path.startsWith('$') ? `trigger${error.path.slice(1)}` : `trigger.${error.path}`, error.message);
    }
    return null;
  }
}

// ─── Public: validation ───────────────────────────────────────────────────────

const POLICY_KEYS = ['version', 'principleId', 'appliesTo', 'trigger', 'obligation', 'suggestedEnforcement', 'extraExemptPrefixes', 'messages', 'tests'];

/**
 * The evaluation-point rule alone, host-independent: the message an illegal
 * (start, appliesTo) pair gets, or null. The definition validator and
 * `checkPolicyEnforcementCompatibility` share it, so a start the definition
 * refuses can never be approved for the same policy.
 */
function policyEnforcementStartViolation(start: EnforcementStart, appliesTo: readonly PolicyActionKind[]): string | null {
  const turnEnd = appliesTo.includes('turn_end');
  if (turnEnd && (start === 'remind' || start === 'block')) {
    return 'must be "observe" or "pushback" when appliesTo includes "turn_end"';
  }
  if (start === 'pushback' && (!turnEnd || appliesTo.some((kind) => kind !== 'turn_end'))) {
    return '"pushback" is only valid when appliesTo is exactly ["turn_end"]';
  }
  return null;
}

/** Validate an untrusted value as a RulePolicyV2. On success `policy` is a fresh copy built from validated parts. */
export function validateRulePolicyV2(value: unknown): PolicyValidationResult {
  const reader = new Reader();
  if (!reader.shape(value, '', POLICY_KEYS)) return { ok: false, errors: reader.finish() };
  const versionOk = own(value, 'version') === 2;
  if (!versionOk) reader.add('version', 'must be 2');
  const principleId = reader.string(own(value, 'principleId'), 'principleId', { min: 1, max: RULE_POLICY_LIMITS.principleIdMax });
  const appliesTo = reader.uniqueEnums(own(value, 'appliesTo'), 'appliesTo', POLICY_ACTION_KINDS);
  const trigger = reader.trigger(own(value, 'trigger'));
  const obligation = reader.obligation(own(value, 'obligation'), 'obligation');
  const suggestedEnforcement = reader.suggestedEnforcement(own(value, 'suggestedEnforcement'), 'suggestedEnforcement');
  const extraExemptPrefixes = reader.extraExemptPrefixes(own(value, 'extraExemptPrefixes'), 'extraExemptPrefixes');
  const messages = reader.messages(own(value, 'messages'), 'messages');
  const tests = reader.tests(own(value, 'tests'), 'tests');
  const complete =
    versionOk && principleId !== null && appliesTo !== null && trigger !== null && obligation !== null &&
    suggestedEnforcement !== null && extraExemptPrefixes !== null && messages !== null && tests !== null;
  if (appliesTo !== null && suggestedEnforcement !== null) {
    const violation = policyEnforcementStartViolation(suggestedEnforcement.start, appliesTo);
    if (violation !== null) reader.add('suggestedEnforcement.start', violation);
  }
  if (!complete || reader.errors.length > 0) {
    if (reader.errors.length === 0) reader.add('$', 'policy is incomplete');
    return { ok: false, errors: reader.finish() };
  }
  return { ok: true, policy: { version: 2, principleId, appliesTo, trigger, obligation, suggestedEnforcement, extraExemptPrefixes, messages, tests } };
}

export type PolicyEnforcementValidationResult =
  | { readonly ok: true; readonly enforcement: PolicyEnforcement }
  | { readonly ok: false; readonly errors: readonly PolicyValidationError[] };

/**
 * Validate an untrusted value as the Owner's `PolicyEnforcement` (the shape stored
 * with the activation decision). Same rules as `suggestedEnforcement`: the Owner may
 * choose any value the LLM could suggest, so one reader judges both.
 */
export function validatePolicyEnforcement(value: unknown): PolicyEnforcementValidationResult {
  const reader = new Reader();
  const enforcement = reader.suggestedEnforcement(value, '');
  if (enforcement === null || reader.errors.length > 0) {
    if (reader.errors.length === 0) reader.add('$', 'enforcement is incomplete');
    return { ok: false, errors: reader.finish() };
  }
  return { ok: true, enforcement };
}

// ─── Public: enforcement × evaluation point × host capability ─────────────────

/** Where a policy is judged. `mixed` combines `turn_end` with a tool kind; no production gate can judge both families, so such a policy is never activated. */
export type PolicyEvaluationPoint = 'tool_call' | 'turn_end' | 'mixed';

/** The delivery channels an enforcement start can depend on. A caller that cannot prove a channel passes `false`; absence is never optimistic. */
export interface PolicyEnforcementHost {
  readonly hasAdvisoryChannel: boolean;
  readonly hasTurnEndPushback: boolean;
}

export type PolicyEnforcementIncompatibility =
  /** The start has no execution branch at this evaluation point (block or remind after the turn has ended). */
  | 'incompatible_enforcement'
  /** The start needs a delivery channel the host has not proven. */
  | 'host_capability_unavailable'
  /** The policy mixes evaluation points and cannot be activated at all. */
  | 'policy_kind_not_evaluable';

export type PolicyEnforcementCompatibility =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly reason: PolicyEnforcementIncompatibility;
      /** The one field the Owner changes to resolve this. */
      readonly field: 'enforcement.start';
      readonly message: string;
      /** Starts the Owner may choose instead, in `ENFORCEMENT_STARTS` order. Empty for a policy that cannot be activated. */
      readonly allowedStarts: readonly EnforcementStart[];
    };

export function policyEvaluationPointOf(appliesTo: readonly PolicyActionKind[]): PolicyEvaluationPoint {
  if (!appliesTo.includes('turn_end')) return 'tool_call';
  return appliesTo.length === 1 ? 'turn_end' : 'mixed';
}

/** Which incompatibility (if any) a start has, without the Owner-facing message. */
function enforcementIncompatibility(start: EnforcementStart, appliesTo: readonly PolicyActionKind[], host: PolicyEnforcementHost | undefined): PolicyEnforcementIncompatibility | null {
  if (policyEvaluationPointOf(appliesTo) === 'mixed') return 'policy_kind_not_evaluable';
  if (policyEnforcementStartViolation(start, appliesTo) !== null) return 'incompatible_enforcement';
  // Past the rule above, `pushback` is only ever judged at exact turn_end and `remind` only at a tool call.
  if (host === undefined) return null;
  if (start === 'pushback') return host.hasTurnEndPushback ? null : 'host_capability_unavailable';
  if (start === 'remind') return host.hasAdvisoryChannel ? null : 'host_capability_unavailable';
  return null;
}

/**
 * One judgement of "can this start act where this policy is judged": the
 * definition validator, every Owner decision entry and the runtime share it
 * (SPEC-PD-RULE-POLICY-IMPACT-001 R1), so what can be chosen, saved and
 * executed cannot drift apart. Without `host` only the evaluation point is
 * judged; a caller that knows the host must pass its proven capabilities.
 */
export function checkPolicyEnforcementCompatibility(
  start: EnforcementStart,
  appliesTo: readonly PolicyActionKind[],
  host?: PolicyEnforcementHost,
): PolicyEnforcementCompatibility {
  const reason = enforcementIncompatibility(start, appliesTo, host);
  if (reason === null) return { ok: true };
  if (reason === 'policy_kind_not_evaluable') {
    return {
      ok: false, reason, field: 'enforcement.start',
      message: 'appliesTo mixes "turn_end" with a tool action kind; the rule cannot be activated',
      allowedStarts: [],
    };
  }
  return {
    ok: false, reason, field: 'enforcement.start',
    message: reason === 'incompatible_enforcement'
      ? (policyEnforcementStartViolation(start, appliesTo) ?? 'this start cannot act at the policy\'s evaluation point')
      : (start === 'pushback' ? 'this host has no turn-end pushback delivery' : 'this host has no advisory channel'),
    allowedStarts: ENFORCEMENT_STARTS.filter((candidate) => enforcementIncompatibility(candidate, appliesTo, host) === null),
  };
}

/** Why an Owner enforcement was refused before any decision row is written. */
export interface PolicyEnforcementRefusal {
  /** `enforcement_invalid` for a malformed value; otherwise the incompatibility. */
  readonly reason: 'enforcement_invalid' | PolicyEnforcementIncompatibility;
  /** Field errors of a malformed value; empty for an incompatibility. */
  readonly errors: readonly PolicyValidationError[];
  /** Starts the Owner may choose instead. Empty for a malformed value or a policy that cannot be activated. */
  readonly allowedStarts: readonly EnforcementStart[];
  /** The refusal on one line, safe to show to the Owner. */
  readonly message: string;
}

export type PolicyEnforcementForValidationResult =
  | { readonly ok: true; readonly enforcement: PolicyEnforcement }
  | { readonly ok: false; readonly refusal: PolicyEnforcementRefusal };

/**
 * Validate an Owner enforcement against the policy it will be bound to: the
 * shape rules of `validatePolicyEnforcement`, then the same evaluation-point
 * and capability judgement the runtime applies. Every Owner decision entry
 * goes through this. The shape-only reader stays for stored rows, which the
 * runtime must still be able to read before it can refuse to act on them.
 */
export function validatePolicyEnforcementFor(
  value: unknown,
  policy: Pick<RulePolicyV2, 'appliesTo'>,
  host: PolicyEnforcementHost | undefined,
): PolicyEnforcementForValidationResult {
  const validated = validatePolicyEnforcement(value);
  if (!validated.ok) {
    return {
      ok: false,
      refusal: {
        reason: 'enforcement_invalid',
        errors: validated.errors,
        allowedStarts: [],
        message: `The Owner enforcement decision is invalid: ${validated.errors.map((error) => `${error.path}: ${error.message}`).join('; ')}`,
      },
    };
  }
  const compatibility = checkPolicyEnforcementCompatibility(validated.enforcement.start, policy.appliesTo, host);
  if (compatibility.ok) return { ok: true, enforcement: validated.enforcement };
  return {
    ok: false,
    refusal: { reason: compatibility.reason, errors: [], allowedStarts: compatibility.allowedStarts, message: compatibility.message },
  };
}

// ─── Public: pure helpers over a valid policy ─────────────────────────────────

/** Own-key discriminant test that narrows an `Expr` (rc-5: never `in`). */
function has<K extends string, T extends object>(value: T, key: K): value is Extract<T, Readonly<Record<K, unknown>>> {
  return Object.hasOwn(value, key);
}

function factsReadBy(expr: Expr, out: Set<FactId>): void {
  if (has(expr, 'fact')) out.add(expr.fact);
  else if (has(expr, 'known')) out.add(expr.known);
  else if (has(expr, 'and')) expr.and.forEach((child) => factsReadBy(child, out));
  else if (has(expr, 'or')) expr.or.forEach((child) => factsReadBy(child, out));
  else if (has(expr, 'not')) factsReadBy(expr.not, out);
  else if (has(expr, 'cmp')) {
    factsReadBy(expr.left, out);
    factsReadBy(expr.right, out);
  } else if (has(expr, 'in')) {
    factsReadBy(expr.in, out);
    factsReadBy(expr.list, out);
  } else if (has(expr, 'anyIn')) {
    factsReadBy(expr.anyIn, out);
    factsReadBy(expr.list, out);
  } else if (has(expr, 'anyUnder')) factsReadBy(expr.anyUnder, out);
  else if (has(expr, 'allUnder')) factsReadBy(expr.allUnder, out);
  else if (has(expr, 'countHistory')) out.add('history');
}

/** Facts the policy reads: those in the trigger (`countHistory` reads `history`) plus a time-fact `freshAfter`. */
export function referencedFactIds(policy: RulePolicyV2): ReadonlySet<FactId> {
  const out = new Set<FactId>();
  factsReadBy(policy.trigger, out);
  if (policy.obligation.freshAfter !== 'session') out.add(policy.obligation.freshAfter);
  return out;
}

/** Exempt prefixes in force: built-in + host defaults + the policy's own, de-duplicated and sorted. Callers pass the lists; none are hard-coded here. */
export function effectiveExemptPrefixes(
  policy: RulePolicyV2,
  hostDefaults: { readonly builtin: readonly string[]; readonly hostDefault: readonly string[] },
): string[] {
  return [...new Set([...hostDefaults.builtin, ...hostDefaults.hostDefault, ...policy.extraExemptPrefixes])].sort();
}

function lowerCase(text: string): string {
  return text.toLowerCase();
}

function foldExpr(expr: Expr): Expr {
  if (has(expr, 'and')) return { and: expr.and.map(foldExpr) };
  if (has(expr, 'or')) return { or: expr.or.map(foldExpr) };
  if (has(expr, 'not')) return { not: foldExpr(expr.not) };
  if (has(expr, 'cmp')) return { cmp: expr.cmp, left: foldExpr(expr.left), right: foldExpr(expr.right) };
  if (has(expr, 'in')) return { in: foldExpr(expr.in), list: foldExpr(expr.list) };
  if (has(expr, 'anyIn')) return { anyIn: foldExpr(expr.anyIn), list: foldExpr(expr.list) };
  if (has(expr, 'anyUnder')) return { anyUnder: foldExpr(expr.anyUnder), prefixes: expr.prefixes.map(lowerCase) };
  if (has(expr, 'allUnder')) return { allUnder: foldExpr(expr.allUnder), prefixes: expr.prefixes.map(lowerCase) };
  if (has(expr, 'countHistory')) {
    const { under, ...rest } = expr.countHistory;
    const countHistory = under === undefined ? rest : { ...rest, under: under.map(lowerCase) };
    return expr.window === undefined ? { countHistory } : { countHistory, window: expr.window };
  }
  return expr;
}

/**
 * Path keys are lowercased on win32 (`toPolicyPathKey`), but the validator keeps
 * prefixes as the author wrote them. Judges and assemblers call this to get a
 * copy whose trigger prefixes (`anyUnder`, `allUnder`, `countHistory.under`) and
 * `extraExemptPrefixes` are lowercased on win32. Other platforms get the input unchanged.
 */
export function foldPolicyPrefixes(policy: RulePolicyV2, platform: string): RulePolicyV2 {
  if (platform !== 'win32') return policy;
  return { ...policy, trigger: foldExpr(policy.trigger), extraExemptPrefixes: policy.extraExemptPrefixes.map(lowerCase) };
}
