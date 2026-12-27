/**
 * Property 6: sanitize first, digest second.
 *
 * For any declaration or waiver with secret-like fragments inserted at random
 * places, the store either refuses the write with `sanitization_invalid`, or
 * the stored `content_json` (read straight from SQLite) no longer contains any
 * inserted secret, matches none of the secret shapes, is stable key-sorted
 * JSON, and `content_digest` equals the sha256 of that stored text. Writing
 * the same input twice gives the same digest and consecutive revisions. When
 * nothing was inserted the declaration reads back unchanged.
 *
 * The secret shapes and the sha256 / key-sorting checks are written here,
 * independently of the store and of the sanitizer implementation. The
 * judgement-record snapshot half of Property 6 belongs to task 17.1.
 *
 * Validates: Requirements 5.3, 13.3
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { ModeDeclarationContext } from '../../internalization/rule-policy/mode-declaration.js';
import { SqliteConnection } from '../sqlite-connection.js';
import { ModeDeclarationStoreError, SqliteModeDeclarationStore } from './sqlite-mode-declaration-store.js';

const NUM_RUNS = 150;
const NOW = new Date('2026-12-05T10:00:00.000Z');
const REDACTED_MARK = '___REDACTED___';

type Rec = Record<string, unknown>;

function isRec(value: unknown): value is Rec {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// ---------------------------------------------------------------------------
// Independent secret model
// ---------------------------------------------------------------------------

const ALNUM = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'.split('');
const URLSAFE = [...ALNUM, '_', '-'];
const BASE64ISH = [...ALNUM, '+', '='];

/** Shapes a secret scanner must catch; written from the provider formats, not from the sanitizer source. */
const SECRET_SHAPES: readonly RegExp[] = [
  /sk-[A-Za-z0-9_-]{20,}/,
  /gh[po]_[A-Za-z0-9]{36,}/,
  /xox[bpras]-[A-Za-z0-9-]{20,}/,
  /eyJ[A-Za-z0-9_-]{20,}\./,
  /[A-Za-z0-9+/=]{40,}/,
];

/** Redaction output keeps a short prefix plus a marker; remove it before looking for leftovers. */
function withoutRedactionMarkers(text: string): string {
  return text.replace(/[A-Za-z0-9+/=_-]{0,8}___REDACTED___\d+/g, ' ');
}

function leftoverSecretShapes(text: string): string[] {
  const rest = withoutRedactionMarkers(text);
  return SECRET_SHAPES.filter((shape) => shape.test(rest)).map((shape) => shape.source);
}

function body(chars: readonly string[], min: number, max: number): fc.Arbitrary<string> {
  return fc.array(fc.constantFrom(...chars), { minLength: min, maxLength: max }).map((items) => items.join(''));
}

const secretArb: fc.Arbitrary<string> = fc.oneof(
  body(URLSAFE, 20, 40).map((tail) => `sk-${tail}`),
  body(ALNUM, 36, 40).map((tail) => `ghp_${tail}`),
  body(ALNUM, 36, 40).map((tail) => `gho_${tail}`),
  fc.tuple(fc.constantFrom('b', 'p', 'r', 'a', 's'), body([...ALNUM, '-'], 20, 30)).map(([kind, tail]) => `xox${kind}-${tail}`),
  body([...ALNUM, '_', '-'], 20, 30).map((tail) => `eyJ${tail}.`),
  body(BASE64ISH, 40, 60),
);

// ---------------------------------------------------------------------------
// Declaration generator (limits from design.md §2/§3)
// ---------------------------------------------------------------------------

const CHARS = ['a', 'Z', '7', '_', '中', 'é', '😀'] as const;

function shortText(max: number): fc.Arbitrary<string> {
  return fc
    .tuple(fc.integer({ min: 1, max: Math.min(max, 12) }), fc.constantFrom(...CHARS))
    .map(([n, ch]) => ch.repeat(n));
}

const list = (item: fc.Arbitrary<unknown>, min: number, max: number): fc.Arbitrary<unknown[]> =>
  fc.array(item, { minLength: min, maxLength: max });

const actOutputs: Record<string, fc.Arbitrary<Rec>> = {
  clarify: fc.record({
    goal: shortText(1000),
    doneWhen: shortText(1000),
    constraints: list(shortText(500), 0, 3),
    openQuestions: list(fc.record({ question: shortText(500), assumption: shortText(500), ifWrong: shortText(500) }), 0, 3),
  }),
  investigate: fc.record({
    findings: list(fc.record({ fact: shortText(1000), evidence: shortText(500), verified: fc.boolean() }), 1, 3),
    existing: list(shortText(500), 0, 3),
    affected: list(shortText(300), 0, 3),
  }),
  weigh: fc
    .record({ summaries: list(shortText(1000), 2, 4), rationale: shortText(2000), givenUp: shortText(1000), pick: fc.nat() })
    .map(({ summaries, rationale, givenUp, pick }) => {
      const options = summaries.map((summary, i) => ({ name: `opt-${i}`, summary, pros: [], cons: [] }));
      return { options, choice: `opt-${pick % options.length}`, rationale, givenUp };
    }),
  anticipate: fc.record({
    risks: list(fc.record({ risk: shortText(500), howDetected: shortText(500) }), 1, 3),
    irreversible: list(shortText(300), 0, 3),
    rollback: shortText(2000),
  }),
  diagnose: fc.record({
    symptom: shortText(2000),
    reproduction: shortText(1000),
    hypotheses: list(fc.record({ cause: shortText(500), check: shortText(500) }), 1, 3),
    nextStep: shortText(1000),
  }),
  scope: fc.record({ inScope: list(fc.constantFrom('src', 'docs', 'src/a.ts', 'lib/x_y'), 1, 4), outOfScope: list(shortText(300), 0, 3) }),
  verify: fc.record({
    checks: list(fc.record({ what: shortText(300), how: shortText(500), result: fc.constantFrom('pass', 'fail', 'not_run') }), 1, 3),
    gaps: list(shortText(300), 0, 3),
  }),
  escalate: fc.record({
    question: shortText(2000),
    options: list(shortText(300), 1, 4),
    recommendation: shortText(1000),
    ifUndecided: shortText(1000),
  }),
};

const ACT_IDS = Object.keys(actOutputs);
const FOLLOW_UP_ID = 'chk-1';

/** An act output, optionally carrying one follow-up answer. */
function actWithAnswer(id: string): fc.Arbitrary<Rec> {
  return fc.tuple(actOutputs[id] ?? fc.constant({}), fc.option(shortText(1000), { nil: undefined })).map(([output, answer]) =>
    answer === undefined ? output : { ...output, customAnswers: { [FOLLOW_UP_ID]: answer } },
  );
}

const actsArb: fc.Arbitrary<Rec> = fc
  .uniqueArray(fc.constantFrom(...ACT_IDS), { minLength: 1, maxLength: 4 })
  .chain((ids) => fc.tuple(...ids.map((id) => actWithAnswer(id).map((out): [string, Rec] => [id, out]))))
  .map((entries) => Object.fromEntries(entries));

const decisionBasisArb: fc.Arbitrary<Rec> = fc.record({
  principles: fc.uniqueArray(fc.constantFrom('p-1', 'p-2', 'p-3'), { minLength: 0, maxLength: 3 })
    .map((ids) => ids.map((principleId) => ({ principleId }))),
  // Words separated by spaces (trimmed length 13..55). A bare run of 40+ alphanumeric characters
  // is token-shaped, and the sanitizer redacts those by design, which would make the
  // "no inserted secret ⇒ stored text unchanged" property fail on the generator's own output.
  rationale: fc.integer({ min: 2, max: 8 }).map((words) => 'reason '.repeat(words).trim()),
});

const declarationArb: fc.Arbitrary<Rec> = fc.record({
  version: fc.constant(2),
  situation: fc.record({
    class: fc.constantFrom('routine', 'substantial', 'high_stakes', 'blocked', 'closing'),
    reason: shortText(500),
  }),
  mode: shortText(40),
  acts: actsArb,
  decisionBasis: decisionBasisArb,
});

/** Follow-up ids that the declaration's own answers require, for every act. */
function requiredIdsFor(declaration: Rec): ModeDeclarationContext['requiredCustomCheckIds'] {
  const acts = isRec(declaration.acts) ? declaration.acts : {};
  const pick = (id: string): string[] => {
    const output = Object.hasOwn(acts, id) ? acts[id] : undefined;
    return isRec(output) && isRec(output.customAnswers) ? Object.keys(output.customAnswers) : [];
  };
  return {
    clarify: pick('clarify'),
    investigate: pick('investigate'),
    weigh: pick('weigh'),
    anticipate: pick('anticipate'),
    diagnose: pick('diagnose'),
    scope: pick('scope'),
    verify: pick('verify'),
    escalate: pick('escalate'),
  };
}

// ---------------------------------------------------------------------------
// Secret insertion into free-text fields
// ---------------------------------------------------------------------------

interface Slot {
  container: Rec | unknown[];
  key: string | number;
  max: number;
}

/** Free-text fields (pattern, max length). Identifier-like fields (choice, option names, scope paths, enums) are left alone. */
const TEXT_FIELDS: readonly (readonly [string, number])[] = [
  ['clarify.goal', 1000], ['clarify.doneWhen', 1000], ['clarify.constraints.*', 500],
  ['clarify.openQuestions.*.question', 500], ['clarify.openQuestions.*.assumption', 500], ['clarify.openQuestions.*.ifWrong', 500],
  ['investigate.findings.*.fact', 1000], ['investigate.findings.*.evidence', 500],
  ['investigate.existing.*', 500], ['investigate.affected.*', 300],
  ['weigh.options.*.summary', 1000], ['weigh.rationale', 2000], ['weigh.givenUp', 1000],
  ['anticipate.risks.*.risk', 500], ['anticipate.risks.*.howDetected', 500],
  ['anticipate.irreversible.*', 300], ['anticipate.rollback', 2000],
  ['diagnose.symptom', 2000], ['diagnose.reproduction', 1000],
  ['diagnose.hypotheses.*.cause', 500], ['diagnose.hypotheses.*.check', 500], ['diagnose.nextStep', 1000],
  ['scope.outOfScope.*', 300],
  ['verify.checks.*.what', 300], ['verify.checks.*.how', 500], ['verify.gaps.*', 300],
  ['escalate.question', 2000], ['escalate.options.*', 300], ['escalate.recommendation', 1000], ['escalate.ifUndecided', 1000],
  ...ACT_IDS.map((id): readonly [string, number] => [`${id}.customAnswers.${FOLLOW_UP_ID}`, 1000]),
];

interface SlotTarget {
  segments: readonly string[];
  max: number;
}

function collectSlots(node: unknown, target: SlotTarget, out: Slot[]): void {
  const [head, ...rest] = target.segments;
  if (head === undefined) return;
  const { max } = target;
  const visit = (container: Rec | unknown[], key: string | number): void => {
    const child: unknown = Reflect.get(container, key);
    if (rest.length === 0) {
      if (typeof child === 'string') out.push({ container, key, max });
      return;
    }
    collectSlots(child, { segments: rest, max }, out);
  };
  if (head === '*') {
    if (Array.isArray(node)) node.forEach((_item: unknown, index: number) => visit(node, index));
  } else if (isRec(node) && Object.hasOwn(node, head)) {
    visit(node, head);
  }
}

function declarationSlots(declaration: Rec): Slot[] {
  const out: Slot[] = [];
  const { situation, acts } = declaration;
  collectSlots(situation, { segments: ['reason'], max: 500 }, out);
  collectSlots(declaration, { segments: ['mode'], max: 40 }, out);
  for (const [pattern, max] of TEXT_FIELDS) {
    collectSlots(acts, { segments: pattern.split('.'), max }, out);
  }
  return out;
}

type Where = 'front' | 'mid' | 'back';

interface Insertion {
  slot: number;
  secret: string;
  where: Where;
  cut: number;
}

const insertionArb: fc.Arbitrary<Insertion> = fc.record({
  slot: fc.nat(),
  secret: secretArb,
  where: fc.constantFrom<Where>('front', 'mid', 'back'),
  cut: fc.nat(),
});

const insertionsArb = fc.array(insertionArb, { minLength: 0, maxLength: 3 });

function place(current: string, insertion: Insertion): string {
  if (insertion.where === 'front') return `${insertion.secret} ${current}`;
  if (insertion.where === 'back') return `${current} ${insertion.secret}`;
  const points = Array.from(current);
  const at = insertion.cut % (points.length + 1);
  return `${points.slice(0, at).join('')} ${insertion.secret} ${points.slice(at).join('')}`;
}

/** Inserts into `slots` in place; an insertion that would pass the field's length limit is skipped. */
function applyInsertions(slots: readonly Slot[], insertions: readonly Insertion[]): string[] {
  const inserted: string[] = [];
  if (slots.length === 0) return inserted;
  for (const insertion of insertions) {
    const slot = slots[insertion.slot % slots.length];
    if (slot === undefined) continue;
    const current: unknown = Reflect.get(slot.container, slot.key);
    if (typeof current !== 'string') continue;
    const next = place(current, insertion);
    if (next.length > slot.max) continue;
    Reflect.set(slot.container, slot.key, next);
    inserted.push(insertion.secret);
  }
  return inserted;
}

// ---------------------------------------------------------------------------
// Waiver generator
// ---------------------------------------------------------------------------

const waiverArb = fc.record({
  ruleId: fc.constantFrom('rule-a', 'rule.b:c', 'RULE_9'),
  reason: fc.array(fc.constantFrom('alpha', 'beta', 'gamma', 'delta'), { minLength: 5, maxLength: 12 }).map((words) => words.join(' ')),
});

// ---------------------------------------------------------------------------
// Store fixture and independent checks
// ---------------------------------------------------------------------------

interface StoredRow {
  revision: number;
  contentJson: string;
  contentDigest: string;
}

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) {
    const items: unknown[] = value;
    return items.map(sortKeys);
  }
  if (isRec(value)) {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, sortKeys(value[key])]));
  }
  return value;
}

function isStoredRow(value: unknown): value is Rec {
  return isRec(value) && typeof value.revision === 'number' && typeof value.content_json === 'string' && typeof value.content_digest === 'string';
}

function expectSecretsGone(contentJson: string, inserted: readonly string[]): void {
  for (const secret of inserted) {
    expect(contentJson.includes(secret), `inserted secret survived: ${secret}`).toBe(false);
  }
  expect(leftoverSecretShapes(contentJson)).toEqual([]);
}

function expectStableSortedJson(contentJson: string): void {
  expect(JSON.stringify(sortKeys(JSON.parse(contentJson) as unknown))).toBe(contentJson);
}

describe('Property 6: sanitize first, digest second (Mode_Store)', () => {
  let dir = '';
  let connection: SqliteConnection;
  let store: SqliteModeDeclarationStore;
  let projectDir = '';
  let counter = 0;

  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-mode-store-prop-'));
    projectDir = path.join(dir, 'project');
    connection = new SqliteConnection(dir);
    connection.getDb();
    store = new SqliteModeDeclarationStore(connection);
  });

  afterAll(() => {
    connection?.close();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });

  function nextSession(): string {
    counter += 1;
    return `prop-session-${counter}`;
  }

  function rowsOf(sessionId: string): StoredRow[] {
    const rows: unknown[] = connection.getDb().prepare(
      'SELECT revision, content_json, content_digest FROM mode_declarations WHERE host_session_id = ? ORDER BY revision',
    ).all(sessionId);
    return rows.map((row) => {
      if (!isStoredRow(row)) throw new Error('unexpected mode_declarations row shape');
      return { revision: Number(row.revision), contentJson: String(row.content_json), contentDigest: String(row.content_digest) };
    });
  }

  function expectDigestAndShape(row: StoredRow): void {
    expect(row.contentDigest).toBe(sha256(row.contentJson));
    expectStableSortedJson(row.contentJson);
  }

  function refusedBySanitization(run: () => unknown): boolean {
    try {
      run();
      return false;
    } catch (error) {
      if (error instanceof ModeDeclarationStoreError && error.code === 'sanitization_invalid') return true;
      throw error;
    }
  }

  it('Property 6: declarations keep no inserted secret, digest the stored text, and write deterministically', () => {
    let accepted = 0;
    let withSecrets = 0;
    fc.assert(
      fc.property(declarationArb, insertionsArb, (generated, insertions) => {
        const declaration = structuredClone(generated);
        const inserted = applyInsertions(declarationSlots(declaration), insertions);
        const sessionId = nextSession();
        const input = {
          hostKind: 'codex' as const,
          projectWorkspacePath: projectDir,
          hostSessionId: sessionId,
          declaration,
          requiredCustomCheckIds: requiredIdsFor(declaration),
          now: NOW,
        };
        if (refusedBySanitization(() => store.declare(input))) return;
        accepted += 1;
        if (inserted.length > 0) withSecrets += 1;
        store.declare(input);

        const rows = rowsOf(sessionId);
        expect(rows.map((row) => row.revision)).toEqual([1, 2]);
        rows.forEach(expectDigestAndShape);
        const [first, second] = rows;
        expectSecretsGone(first?.contentJson ?? '', inserted);
        expect(second?.contentDigest).toBe(first?.contentDigest);
        expect(second?.contentJson).toBe(first?.contentJson);

        if (inserted.length === 0) {
          const records = store.listForSession('codex', projectDir, sessionId);
          expect(records[0]?.recordKind === 'declaration' ? records[0].declaration : null).toEqual(declaration);
        }
      }),
      { numRuns: NUM_RUNS },
    );
    expect(accepted).toBeGreaterThan(NUM_RUNS / 2);
    expect(withSecrets).toBeGreaterThan(NUM_RUNS / 2);
  });

  it('Property 6: waivers keep no inserted secret, digest the stored text, and write deterministically', () => {
    let accepted = 0;
    let withSecrets = 0;
    fc.assert(
      fc.property(waiverArb, insertionsArb, (generated, insertions) => {
        const waiver = { ...generated };
        const slot: Slot = { container: waiver, key: 'reason', max: 1000 };
        const inserted = applyInsertions([slot], insertions);
        const sessionId = nextSession();
        const input = { hostKind: 'codex' as const, projectWorkspacePath: projectDir, hostSessionId: sessionId, waiver, now: NOW };
        if (refusedBySanitization(() => store.waive(input))) return;
        accepted += 1;
        if (inserted.length > 0) withSecrets += 1;
        store.waive(input);

        const rows = rowsOf(sessionId);
        expect(rows.map((row) => row.revision)).toEqual([1, 2]);
        rows.forEach(expectDigestAndShape);
        const [first, second] = rows;
        expectSecretsGone(first?.contentJson ?? '', inserted);
        expect(second?.contentDigest).toBe(first?.contentDigest);

        if (inserted.length === 0) {
          const records = store.listForSession('codex', projectDir, sessionId);
          expect(records[0]?.recordKind === 'waiver' ? records[0].waiver : null).toEqual(waiver);
        }
      }),
      { numRuns: NUM_RUNS },
    );
    expect(accepted).toBeGreaterThan(NUM_RUNS / 2);
    expect(withSecrets).toBeGreaterThan(NUM_RUNS / 2);
  });

  it('Property 6: a secret in situation.reason is redacted before it is digested', () => {
    const secret = 'sk-abcdefghijklmnopqrstuvwx';
    const sessionId = nextSession();
    const record = store.declare({
      hostKind: 'codex',
      projectWorkspacePath: projectDir,
      hostSessionId: sessionId,
      declaration: {
        version: 2,
        situation: { class: 'routine', reason: `token ${secret} leaked` },
        mode: 'plan',
        acts: { scope: { inScope: ['src'], outOfScope: [] } },
        decisionBasis: { principles: [], rationale: 'Property test rationale for secret redaction check.' },
      },
      now: NOW,
    });
    const [row] = rowsOf(sessionId);
    expect(row?.contentJson.includes(secret)).toBe(false);
    expect(row?.contentJson.includes(REDACTED_MARK)).toBe(true);
    expect(record.digest).toBe(sha256(row?.contentJson ?? ''));
  });
});
