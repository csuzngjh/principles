/**
 * Architecture guard: Owner-decision writers always carry an enforcement, and the
 * "latest Owner decision" selection has one definition (task 4.2, Requirements
 * 2.2 / 2.3 / 2.4).
 *
 * Why this guard exists. The selector (`rule-decision-selector.ts`) picks the
 * NEWEST `promote_live` / `continue_observing` / `recover_to_shadow` row of an
 * activation. A newer row with a NULL `enforcement_json` masks every earlier
 * complete row and the gate reports `enforcement_missing` (the 2026-12-19
 * incident: `continue_observing` written without enforcement). Fixing one writer
 * left the sibling writers unchecked, so this guard looks at ALL writers.
 *
 * Invariants guarded (not file layout, not statement counts):
 *   A. Every non-test `INSERT INTO activation_decisions` in `packages/*\/src`
 *      is classified by its decision value. Owner kinds must name
 *      `enforcement_json` with a bound value (never a NULL literal) and come from
 *      an allowlisted writer function; parameterized decision values must come
 *      from an allowlisted writer; unknown decision literals fail loudly.
 *      Callers of the shared row writers are allowlisted too, and a direct call
 *      may not pass a literal `null` enforcement.
 *   B. The select-latest-Owner-decision SQL is defined in exactly one file; the
 *      one other query over the same decision kinds (inheritance, which requires
 *      `enforcement_json IS NOT NULL`) is allowlisted by name.
 *
 * Scope: production `src/` only. Test fixtures deliberately seed NULL
 * enforcement to exercise `enforcement_missing`, so `tests/` and `__tests__/`
 * are out of scope.
 *
 * Placement: a core vitest architecture test, the same family and file-walking
 * style as architecture-regression.test.ts (`listProductionSourceFiles`). A
 * repo-script guard was not chosen because the invariant is about SQL text
 * inside TypeScript and needs no build step; the vitest form is also what the
 * mutation checks run in isolation. It reads sibling packages' sources as text
 * (the same cross-package scan architecture-regression already does).
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = path.resolve(__dirname, '../../../../../..');

/** Decision kinds the selector can pick: a NULL enforcement here deactivates a rule. */
const OWNER_KINDS: readonly string[] = ['promote_live', 'continue_observing', 'recover_to_shadow'];
/**
 * Decision kinds that never bind an enforcement. They are the remaining members
 * of the `activation_decisions.decision` CHECK constraint; keeping the list
 * explicit makes an unknown literal an error instead of a silent pass.
 */
const NON_OWNER_KINDS: readonly string[] = [
  'reject_after_shadow', 'emergency_deactivate', 'supersede',
  'global_emergency_pause', 'global_emergency_pause_release', 'safety_isolate',
];

/** Writers (file#function) that may insert an Owner-kind decision with a literal kind. */
const OWNER_KIND_WRITER_ALLOWLIST: Readonly<Record<string, string>> = {
  'principles-core/src/runtime/activation/owner-activation-decision-row.ts#insertOwnerActivationDecisionRow':
    'W1: the single row writer of an Owner continue_observing decision; callers pass a bound enforcementJson',
  'principles-core/src/runtime/activation/sqlite-activation-safety-store.ts#recoverToShadow':
    'W2: the recover_to_shadow SOURCE row; writes the same bound enforcement as the new shadow row',
  'principles-core/src/runtime/activation/sqlite-activation-safety-store.ts#commitPromotion':
    'W3: promote_live; throws before writing when a RulePolicy promotion has no enforcement',
  'principles-core/src/runtime/activation/sqlite-activation-safety-store.ts#startPolicyChallenger':
    'W4: system_safety trial-start row; throws when enforcement is undefined',
};

/** Writers whose decision value is a bound parameter; each must refuse Owner kinds before inserting. */
const PARAMETERIZED_WRITER_ALLOWLIST: Readonly<Record<string, string>> = {
  'principles-core/src/runtime/activation/sqlite-activation-safety-store.ts#deactivateWithDecision':
    'accepts only reject_after_shadow / emergency_deactivate (authorization check precedes the insert)',
  'principles-core/src/runtime/activation/sqlite-activation-safety-store.ts#safetyIsolate':
    'accepts only safety_isolate (kind check precedes the insert)',
};

/** Callers of the shared Owner row writers (they inherit the "enforcement bound" duty). */
const ROW_WRITER_CALLER_ALLOWLIST: Readonly<Record<string, string>> = {
  'principles-core/src/runtime/activation/owner-activation-decision-row.ts#insertShadowOwnerBindingRow':
    'W1b: writes the dispatcher-built, validated ShadowOwnerBinding',
  'principles-core/src/runtime/activation/sqlite-activation-safety-store.ts#recordOwnerDecision':
    'W1a: explicit (validated) > inherited > refuse, in one transaction',
  'principles-core/src/runtime/activation/sqlite-activation-safety-store.ts#recoverToShadow':
    'W1c: the new shadow row with the bound enforcement',
  'principles-core/src/runtime/activation/sqlite-activation-state-store.ts#recordShadowActivationWithOwnerDecision':
    'W1b caller: atomic initial approval, binding built by the dispatcher',
  'principles-core/src/runtime/activation/sqlite-activation-state-store.ts#replaceActivationAtomically':
    'W1b caller: replacement shadow binding built by the dispatcher',
};

/**
 * Writer -> the test that proves the written row holds a valid enforcement on a
 * real database. Existing tests are cited, not duplicated; the guard fails when a
 * cited file or title no longer exists, so the table cannot rot into prose.
 */
const WRITER_BEHAVIOR_TESTS: readonly { writer: string; file: string; title: string }[] = [
  { writer: 'W1a recordOwnerDecision (explicit + inherited)', file: 'principles-core/src/runtime/activation/__tests__/continue-observing-enforcement.contract.test.ts', title: 'inherits the latest Owner enforcement' },
  { writer: 'W1b insertShadowOwnerBindingRow (real dispatcher approval)', file: 'principles-core/src/runtime/activation/__tests__/activation-decision-writer-enforcement.test.ts', title: 'writes the digest-binding row with the artifact suggestedEnforcement' },
  { writer: 'W1c recoverToShadow new shadow row', file: 'principles-core/src/runtime/activation/__tests__/activation-decision-writer-enforcement.test.ts', title: 'W2 + W1c: recoverToShadow writes a valid enforcement on BOTH rows' },
  { writer: 'W2 recoverToShadow source row', file: 'principles-core/src/runtime/activation/__tests__/activation-decision-writer-enforcement.test.ts', title: 'W2 + W1c: recoverToShadow writes a valid enforcement on BOTH rows' },
  { writer: 'W3 commitPromotion', file: 'principles-core/src/runtime/activation/__tests__/rule-policy-enforcement-promotion.test.ts', title: 'writes enforcement_json atomically in the real promotion commit' },
  { writer: 'W4 startPolicyChallenger', file: 'principles-core/src/runtime/activation/__tests__/activation-decision-writer-enforcement.test.ts', title: 'W4: startPolicyChallenger' },
];

/** The only file defining the latest-Owner-decision selector. */
const SELECTOR_FILE = 'host-runtime/src/rule-decision-selector.ts';
/** The other query over the same kinds: it needs a NON-NULL enforcement, so it is a different selector. */
const INHERITANCE_QUERY_ALLOWLIST: Readonly<Record<string, string>> = {
  'principles-core/src/runtime/activation/owner-activation-decision-row.ts#selectInheritableEnforcementJson':
    'inheritance: latest NON-NULL enforcement (enforcement_json IS NOT NULL); different semantics from the selector',
};

// ── scanning ─────────────────────────────────────────────────────────────────

interface SourceFile { rel: string; text: string }

/** Every production source file under packages/<pkg>/src, tests excluded. */
function listProductionSources(): SourceFile[] {
  const packagesRoot = path.join(REPO_ROOT, 'packages');
  const out: SourceFile[] = [];
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (entry.name === '__tests__' || entry.name === 'node_modules' || entry.name === 'dist') continue;
        walk(path.join(dir, entry.name));
        continue;
      }
      if (!entry.name.endsWith('.ts') || entry.name.endsWith('.test.ts') || entry.name.endsWith('.d.ts')) continue;
      const abs = path.join(dir, entry.name);
      out.push({ rel: path.relative(packagesRoot, abs).split(path.sep).join('/'), text: fs.readFileSync(abs, 'utf8') });
    }
  };
  for (const entry of fs.readdirSync(packagesRoot, { withFileTypes: true })) {
    const srcRoot = path.join(packagesRoot, entry.name, 'src');
    if (entry.isDirectory() && fs.existsSync(srcRoot)) walk(srcRoot);
  }
  return out;
}

/** Name of the function/method enclosing `index`: the nearest preceding declaration. */
function enclosingFunction(text: string, index: number): string {
  const head = text.slice(0, index);
  const patterns = [
    /^[ \t]*(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_]\w*)/gm,
    /^ {2}(?:public\s+|private\s+|protected\s+)?(?:async\s+)?([A-Za-z_]\w*)\s*\(/gm,
    /^(?:export\s+)?const\s+([A-Za-z_]\w*)\s*=\s*(?:async\s*)?\(/gm,
  ];
  const notDeclarations = new Set(['if', 'for', 'while', 'switch', 'catch', 'return', 'constructor']);
  let best = { at: -1, name: '<module>' };
  for (const pattern of patterns) {
    for (const match of head.matchAll(pattern)) {
      const name = match[1] ?? '';
      if (notDeclarations.has(name)) continue;
      if (match.index !== undefined && match.index > best.at) best = { at: match.index, name };
    }
  }
  return best.name;
}

function lineOf(text: string, index: number): number {
  return text.slice(0, index).split('\n').length;
}

/** Split on commas that are not inside quotes or nested parentheses. */
function splitTopLevel(list: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let quote = false;
  let current = '';
  for (const ch of list) {
    if (ch === "'") quote = !quote;
    if (!quote && ch === '(') depth += 1;
    if (!quote && ch === ')') depth -= 1;
    if (!quote && depth === 0 && ch === ',') { parts.push(current.trim()); current = ''; continue; }
    current += ch;
  }
  parts.push(current.trim());
  return parts;
}

/** Text inside the balanced parentheses that open at `open`; null when unbalanced. */
function balanced(text: string, open: number): string | null {
  let depth = 0;
  let quote = false;
  for (let i = open; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === "'") quote = !quote;
    if (quote) continue;
    if (ch === '(') depth += 1;
    if (ch === ')') { depth -= 1; if (depth === 0) return text.slice(open + 1, i); }
  }
  return null;
}

interface InsertStatement {
  where: string; // file:line (function)
  fn: string;
  columns: readonly string[];
  decisionToken: string; // `'literal'` or `?`
  enforcementToken: string | null; // the VALUES token bound to enforcement_json, null if the column is absent
}

/** A statement the scanner cannot classify. Reported, never skipped. */
interface Unparseable { where: string; reason: string }

const INSERT_PATTERN = /INSERT\s+(?:OR\s+\w+\s+)?INTO\s+activation_decisions\b/gi;

function scanInserts(file: SourceFile): { statements: InsertStatement[]; unparseable: Unparseable[] } {
  const statements: InsertStatement[] = [];
  const unparseable: Unparseable[] = [];
  for (const match of file.text.matchAll(INSERT_PATTERN)) {
    const start = match.index ?? 0;
    const lineStart = file.text.lastIndexOf('\n', start) + 1;
    if (/^\s*(\/\/|\*|\/\*)/.test(file.text.slice(lineStart, start + 1))) continue; // a comment mentioning the table
    const fn = enclosingFunction(file.text, start);
    const where = `${file.rel}:${lineOf(file.text, start)} (${fn})`;
    const end = file.text.indexOf('`', start);
    if (end === -1) { unparseable.push({ where, reason: 'statement is not a template literal' }); continue; }
    const sql = file.text.slice(start, end);
    if (sql.includes('${')) { unparseable.push({ where, reason: 'dynamic SQL (template interpolation)' }); continue; }
    const colsOpen = sql.indexOf('(', match[0].length);
    const cols = colsOpen === -1 ? null : balanced(sql, colsOpen);
    const valuesAt = sql.search(/\bVALUES\b/i);
    if (cols === null || valuesAt === -1 || /\bSELECT\b/i.test(sql.slice(0, valuesAt))) {
      unparseable.push({ where, reason: 'no explicit column list followed by VALUES (INSERT ... SELECT is not supported)' });
      continue;
    }
    const valuesOpen = sql.indexOf('(', valuesAt);
    const values = valuesOpen === -1 ? null : balanced(sql, valuesOpen);
    const columns = splitTopLevel(cols);
    if (values === null) { unparseable.push({ where, reason: 'VALUES tuple is unbalanced' }); continue; }
    const tokens = splitTopLevel(values);
    const decisionAt = columns.indexOf('decision');
    if (decisionAt === -1 || tokens.length !== columns.length) {
      unparseable.push({ where, reason: 'no `decision` column, or columns and VALUES differ in length' });
      continue;
    }
    const enforcementAt = columns.indexOf('enforcement_json');
    statements.push({
      where, fn, columns,
      decisionToken: tokens[decisionAt] ?? '',
      enforcementToken: enforcementAt === -1 ? null : (tokens[enforcementAt] ?? ''),
    });
  }
  return { statements, unparseable };
}

type Classification = 'owner' | 'non_owner' | 'parameterized' | 'unknown';

function classifyDecisionToken(token: string): { kind: Classification; literal: string | null } {
  if (token === '?') return { kind: 'parameterized', literal: null };
  const literal = /^'([a-z_]+)'$/.exec(token)?.[1];
  if (literal === undefined) return { kind: 'unknown', literal: null };
  if (OWNER_KINDS.includes(literal)) return { kind: 'owner', literal };
  if (NON_OWNER_KINDS.includes(literal)) return { kind: 'non_owner', literal };
  return { kind: 'unknown', literal };
}

const FIX = 'Write the row through insertOwnerActivationDecisionRow (it carries enforcement_json), or, if this is a genuinely new writer, justify it and add it to the allowlist in this test with a behavior test proving a non-null enforcement.';

/** Violations for one set of scanned statements. Pure, so the self-tests can feed it synthetic input. */
function writerViolations(scan: { statements: readonly InsertStatement[]; unparseable: readonly Unparseable[] }, fileOf: (s: InsertStatement) => string): string[] {
  const violations: string[] = scan.unparseable.map((u) => `${u.where}: cannot classify this INSERT INTO activation_decisions (${u.reason}). Use a plain INSERT with a column list and VALUES, or extend this guard.`);
  for (const statement of scan.statements) {
    const { kind, literal } = classifyDecisionToken(statement.decisionToken);
    const id = `${fileOf(statement)}#${statement.fn}`;
    if (kind === 'unknown') {
      violations.push(`${statement.where}: unknown decision value ${statement.decisionToken}. Classify it as an owner or non-owner kind in this guard before writing it. ${FIX}`);
    } else if (kind === 'owner') {
      if (statement.enforcementToken === null) violations.push(`${statement.where}: writes ${literal} without an enforcement_json column; the row would mask earlier complete decisions. ${FIX}`);
      else if (/^NULL$/i.test(statement.enforcementToken)) violations.push(`${statement.where}: writes ${literal} with a literal NULL enforcement_json. ${FIX}`);
      if (!Object.hasOwn(OWNER_KIND_WRITER_ALLOWLIST, id)) violations.push(`${statement.where}: ${id} is not an allowlisted Owner-decision writer. ${FIX}`);
    } else if (kind === 'parameterized') {
      if (!Object.hasOwn(PARAMETERIZED_WRITER_ALLOWLIST, id)) violations.push(`${statement.where}: the decision kind is a bound parameter and ${id} is not an allowlisted parameterized writer; an Owner kind could reach it without enforcement_json. ${FIX}`);
    }
  }
  return violations;
}

function scanAllInserts(): { statements: InsertStatement[]; unparseable: Unparseable[]; fileByWhere: Map<InsertStatement, string> } {
  const statements: InsertStatement[] = [];
  const unparseable: Unparseable[] = [];
  const fileByWhere = new Map<InsertStatement, string>();
  for (const file of listProductionSources()) {
    const scan = scanInserts(file);
    for (const statement of scan.statements) { statements.push(statement); fileByWhere.set(statement, file.rel); }
    unparseable.push(...scan.unparseable);
  }
  return { statements, unparseable, fileByWhere };
}

/** Calls of the shared row writers outside their definitions/imports. */
function rowWriterCallViolations(files: readonly SourceFile[]): { violations: string[]; seen: Set<string> } {
  const violations: string[] = [];
  const seen = new Set<string>();
  const call = /\b(insertOwnerActivationDecisionRow|insertShadowOwnerBindingRow)\s*\(/g;
  for (const file of files) {
    for (const match of file.text.matchAll(call)) {
      const index = match.index ?? 0;
      const lineStart = file.text.lastIndexOf('\n', index) + 1;
      const linePrefix = file.text.slice(lineStart, index);
      if (/^\s*(export\s+)?(async\s+)?function\s*$/.test(linePrefix) || /^\s*(\/\/|\*|\/\*)/.test(linePrefix) || /\bimport\b/.test(linePrefix)) continue;
      const fn = enclosingFunction(file.text, index);
      const id = `${file.rel}#${fn}`;
      const where = `${file.rel}:${lineOf(file.text, index)} (${fn})`;
      seen.add(id);
      if (!Object.hasOwn(ROW_WRITER_CALLER_ALLOWLIST, id)) {
        violations.push(`${where}: ${id} calls ${match[1]} but is not an allowlisted Owner-decision writer. Justify it and add it to ROW_WRITER_CALLER_ALLOWLIST with a behavior test proving a non-null enforcement.`);
      }
      if (match[1] === 'insertOwnerActivationDecisionRow') {
        const args = balanced(file.text, index + match[0].length - 1) ?? '';
        const property = /\benforcementJson\b\s*(?::\s*([^,\n]+))?/.exec(args);
        if (property === null) violations.push(`${where}: insertOwnerActivationDecisionRow is called without enforcementJson.`);
        else if (property[1] !== undefined && /^\s*null\s*$/.test(property[1])) violations.push(`${where}: insertOwnerActivationDecisionRow is called with enforcementJson: null.`);
      }
    }
  }
  return { violations, seen };
}

// ── selector scanning ────────────────────────────────────────────────────────

interface SelectorHit { id: string; where: string; sql: string }

/** Statements that pick a decision among >=2 Owner kinds ordered by decided_at DESC. */
function selectorHits(files: readonly SourceFile[]): SelectorHit[] {
  const hits: SelectorHit[] = [];
  const inList = /\bdecision\s+IN\s*\(([^)]*)\)/gi;
  for (const file of files) {
    for (const match of file.text.matchAll(inList)) {
      const kinds = (match[1] ?? '').split(',').map((item) => item.trim().replace(/^'|'$/g, ''));
      if (kinds.filter((kind) => OWNER_KINDS.includes(kind)).length < 2) continue;
      const index = match.index ?? 0;
      const open = file.text.lastIndexOf('`', index);
      const close = file.text.indexOf('`', index);
      const sql = open === -1 || close === -1 ? file.text.slice(index) : file.text.slice(open, close);
      if (!/ORDER\s+BY[^`]*decided_at\s+DESC/i.test(sql)) continue;
      hits.push({ id: `${file.rel}#${enclosingFunction(file.text, index)}`, where: `${file.rel}:${lineOf(file.text, index)}`, sql });
    }
  }
  return hits;
}

function selectorViolations(hits: readonly SelectorHit[]): string[] {
  const violations: string[] = [];
  for (const hit of hits) {
    if (hit.where.startsWith(`${SELECTOR_FILE}:`)) continue;
    if (Object.hasOwn(INHERITANCE_QUERY_ALLOWLIST, hit.id)) {
      if (!/enforcement_json\s+IS\s+NOT\s+NULL/i.test(hit.sql)) violations.push(`${hit.where}: ${hit.id} is allowlisted as the inheritance query but no longer requires enforcement_json IS NOT NULL; it is now a second copy of the selector.`);
      continue;
    }
    violations.push(`${hit.where}: a second "latest Owner decision" selection over ${OWNER_KINDS.join(' / ')}. Import LATEST_APPROVED_DIGEST_DECISION_ROWID_SQL from ${SELECTOR_FILE} instead of copying it; the gate, evaluateRuleActivation and loadActivePolicies must never disagree about which row binds an activation.`);
  }
  const inLeaf = hits.filter((hit) => hit.where.startsWith(`${SELECTOR_FILE}:`));
  if (inLeaf.length !== 1) violations.push(`${SELECTOR_FILE} must define the selector exactly once; found ${inLeaf.length}.`);
  return violations;
}

// ── the guard ────────────────────────────────────────────────────────────────

describe('Owner-decision writers: every selector-visible row carries enforcement_json (Requirement 2.3 / 2.4)', () => {
  it('no INSERT INTO activation_decisions in production source can write an Owner kind without enforcement, or from an unlisted writer', () => {
    const scan = scanAllInserts();
    expect(writerViolations(scan, (statement) => scan.fileByWhere.get(statement) ?? '?')).toEqual([]);
  });

  it('classifies every statement it finds, and every allowlist entry still matches a real writer (no stale justification)', () => {
    const scan = scanAllInserts();
    const used = new Set(scan.statements.map((statement) => `${scan.fileByWhere.get(statement)}#${statement.fn}`));
    const stale = [...Object.keys(OWNER_KIND_WRITER_ALLOWLIST), ...Object.keys(PARAMETERIZED_WRITER_ALLOWLIST)].filter((id) => !used.has(id));
    expect(stale).toEqual([]);
    expect(scan.unparseable).toEqual([]);
    // Non-owner kinds (reject / deactivate / supersede / pauses / isolate) are recognized as such, not ignored.
    const kinds = new Set(scan.statements.map((statement) => classifyDecisionToken(statement.decisionToken).literal));
    for (const kind of ['reject_after_shadow', 'emergency_deactivate', 'supersede', 'global_emergency_pause', 'global_emergency_pause_release']) {
      expect(kinds.has(kind)).toBe(true);
      expect(classifyDecisionToken(`'${kind}'`).kind).toBe('non_owner');
    }
  });

  it('only allowlisted functions call the shared Owner row writers, and none passes a literal null enforcement', () => {
    const result = rowWriterCallViolations(listProductionSources());
    expect(result.violations).toEqual([]);
    const stale = Object.keys(ROW_WRITER_CALLER_ALLOWLIST).filter((id) => !result.seen.has(id));
    expect(stale).toEqual([]);
  });

  it('every writer is mapped to a behavior test that still exists', () => {
    for (const entry of WRITER_BEHAVIOR_TESTS) {
      const abs = path.join(REPO_ROOT, 'packages', entry.file);
      expect(fs.existsSync(abs), `${entry.writer}: ${entry.file} is missing`).toBe(true);
      expect(fs.readFileSync(abs, 'utf8').includes(entry.title), `${entry.writer}: no test titled "${entry.title}" in ${entry.file}`).toBe(true);
    }
    const mapped = WRITER_BEHAVIOR_TESTS.map((entry) => entry.writer.split(' ')[0]);
    for (const writer of ['W1a', 'W1b', 'W1c', 'W2', 'W3', 'W4']) expect(mapped).toContain(writer);
  });

  /**
   * SPEC-PD-RULE-POLICY-IMPACT-001 R1 (D02): a start the definition validator refuses was
   * accepted by every Owner decision entry, and the live rule then "blocked" after each turn
   * had ended. Every store entry that binds a chosen enforcement now runs the execution-point
   * check before its INSERT. The shadow binding is not listed: its enforcement is the
   * artifact's own suggestion, which the definition validator already judged.
   */
  const STORE_SOURCE = 'principles-core/src/runtime/activation/sqlite-activation-safety-store.ts';
  const ENFORCEMENT_BINDING_TESTS: readonly { writer: string; title: string }[] = [
    { writer: 'recordOwnerDecision', title: 'refuses an explicit block when nothing is approved yet' },
    { writer: 'recoverToShadow', title: 'refuses to re-bind an inherited block onto a fresh observation, writes nothing' },
    { writer: 'commitPromotion', title: 'refuses %s for a turn_end policy, offers observe and pushback, writes nothing' },
    { writer: 'startPolicyChallenger', title: 'refuses a trial that could never act' },
  ];

  /** Text from a method's signature to the next member of the class. */
  function methodBody(text: string, method: string): string {
    const start = text.indexOf(`async ${method}(`);
    if (start < 0) throw new Error(`${STORE_SOURCE} has no async method ${method}`);
    const rest = text.slice(start);
    const nextMember = rest.slice(1).search(/\n {2}(?:async |private |protected |readonly |\/\*\*)/);
    return nextMember < 0 ? rest : rest.slice(0, nextMember + 1);
  }

  it('every store entry that binds a chosen enforcement runs the execution-point check, and a behavior test proves the refusal', () => {
    const store = listProductionSources().find((file) => file.rel === STORE_SOURCE);
    if (!store) throw new Error(`${STORE_SOURCE} is missing`);
    const bindingTests = path.join(REPO_ROOT, 'packages/principles-core/src/runtime/activation/__tests__/policy-enforcement-binding.test.ts');
    expect(fs.existsSync(bindingTests), 'policy-enforcement-binding.test.ts is missing').toBe(true);
    const titles = fs.readFileSync(bindingTests, 'utf8');
    for (const entry of ENFORCEMENT_BINDING_TESTS) {
      const body = methodBody(store.text, entry.writer);
      const check = body.indexOf('assertEnforcementExecutable(');
      const insert = body.search(/INSERT INTO activation_decisions|insertOwnerActivationDecisionRow\(/);
      expect(check, `${entry.writer} must call assertEnforcementExecutable`).toBeGreaterThanOrEqual(0);
      expect(insert, `${entry.writer} writes its decision row through the shared writer or its own INSERT`).toBeGreaterThanOrEqual(0);
      expect(check, `${entry.writer}: the check must precede the decision row write`).toBeLessThan(insert);
      expect(titles.includes(entry.title), `${entry.writer}: no behavior test titled "${entry.title}"`).toBe(true);
    }
  });

  describe('the guard itself (synthetic statements)', () => {
    const synthetic = (sql: string, fn = 'newWriter'): ReturnType<typeof scanInserts> => scanInserts({ rel: 'x/src/new-writer.ts', text: `export function ${fn}(db: Db) {\n  db.prepare(\`${sql}\`).run();\n}\n` });
    const check = (sql: string, fn?: string): string[] => {
      const scan = synthetic(sql, fn);
      return writerViolations(scan, () => 'x/src/new-writer.ts');
    };

    it('fails a new continue_observing writer that omits enforcement_json, naming the fix', () => {
      const violations = check("INSERT INTO activation_decisions (decision_id, decision) VALUES (?, 'continue_observing')");
      expect(violations.join('\n')).toMatch(/without an enforcement_json column/);
      expect(violations.join('\n')).toMatch(/insertOwnerActivationDecisionRow/);
    });
    it('fails an allowlist-less writer even when it includes enforcement_json', () => {
      expect(check("INSERT INTO activation_decisions (decision_id, enforcement_json, decision) VALUES (?, ?, 'promote_live')").join('\n')).toMatch(/not an allowlisted Owner-decision writer/);
    });
    it('fails a literal NULL enforcement_json', () => {
      expect(check("INSERT INTO activation_decisions (decision_id, enforcement_json, decision) VALUES (?, NULL, 'recover_to_shadow')").join('\n')).toMatch(/literal NULL enforcement_json/);
    });
    it('fails an unknown decision literal instead of ignoring it', () => {
      expect(check("INSERT INTO activation_decisions (decision_id, decision) VALUES (?, 'resume_observing')").join('\n')).toMatch(/unknown decision value 'resume_observing'/);
    });
    it('fails a parameterized decision from an unlisted writer', () => {
      expect(check('INSERT INTO activation_decisions (decision_id, decision) VALUES (?, ?)').join('\n')).toMatch(/bound parameter/);
    });
    it('accepts non-owner kinds without enforcement_json', () => {
      expect(check("INSERT INTO activation_decisions (decision_id, decision) VALUES (?, 'reject_after_shadow')")).toEqual([]);
      expect(check("INSERT INTO activation_decisions (decision_id, decision) VALUES (?, 'supersede')")).toEqual([]);
    });
    it('refuses to skip SQL it cannot parse', () => {
      expect(check('INSERT INTO activation_decisions SELECT * FROM other').join('\n')).toMatch(/cannot classify/);
    });
  });
});

describe('Latest Owner decision selector: one definition (Requirement 2.1 / 2.2)', () => {
  it('the selection SQL lives only in the leaf module; the inheritance query is the one allowlisted different-semantics copy', () => {
    const files = listProductionSources();
    expect(selectorViolations(selectorHits(files))).toEqual([]);
    const ids = new Set(selectorHits(files).map((hit) => hit.id));
    for (const id of Object.keys(INHERITANCE_QUERY_ALLOWLIST)) expect(ids.has(id), `${id} no longer exists`).toBe(true);
  });

  it('the guard flags a copy of the selector SQL in another file, whatever the alias or kind order', () => {
    const copy: SourceFile = {
      rel: 'host-runtime/src/another.ts',
      text: "export const SQL = `\n  SELECT x.rowid FROM activation_decisions x\n  WHERE x.decision IN ('recover_to_shadow', 'promote_live', 'continue_observing')\n  ORDER BY x.decided_at DESC LIMIT 1\n`;\n",
    };
    expect(selectorViolations(selectorHits([copy])).join('\n')).toMatch(/second "latest Owner decision" selection/);
  });
});
