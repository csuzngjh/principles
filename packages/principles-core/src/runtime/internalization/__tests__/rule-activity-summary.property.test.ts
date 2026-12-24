/**
 * Property tests for `summarizeRuleActivity` (spec rule-policy-owner-visibility,
 * design.md Correctness Properties 1-7; tasks 1.3-1.9).
 *
 * Expected values are computed independently of the implementation:
 * - the outcome mapping is a plain lookup written here;
 * - the target-name rules (last `/` or `\` segment, 60 code points, empty last
 *   segment -> null, any non-string element -> null, lone surrogate -> U+FFFD)
 *   are re-implemented with code-unit scanning;
 * - labels and step names come straight from FACT_CATALOG / COGNITIVE_ACTS.
 *
 * Ties: rows with equal decided time keep input order in the implementation
 * (stable sort). Property 4 therefore compares the *times* of the moments and
 * checks that each moment corresponds to some in-window row at that time, and
 * does not pin which of several equal-time rows is chosen.
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { COGNITIVE_ACTS, type PdLocale } from '../rule-policy/cognitive-acts.js';
import { FACT_CATALOG } from '../rule-policy/fact-catalog.js';
import {
  summarizeRuleActivity,
  type RuleActivityDecisionInput,
  type RuleActivityDigest,
  type RuleOutcomeCategory,
} from '../rule-policy/rule-activity-summary.js';

const NUM_RUNS = 300;
const DAY_MS = 86_400_000;

const CATEGORIES: readonly RuleOutcomeCategory[] = [
  'followed',
  'not_triggered',
  'recorded_only',
  'reminded',
  'reminder_undelivered',
  'blocked',
  'unexecutable',
  'pushback_requested',
  'pushback_undelivered',
  'pushback_would_send',
  'waived',
  'undecidable',
];

// Trace notes the turn-end hook writes; the oracle reads them the way the ledger stores them.
const TURN_END_NOTES: readonly string[] = [
  'evaluation_point:turn_end',
  'policy_conclusion:pushback',
  'policy_conclusion:not_triggered',
  'pushback_sent',
  'pushback_shadow_would_send',
  'pushback_unavailable',
  'pushback_cap_reached',
  'enforcement_incompatible:block',
  'effective_action:none',
];
const KNOWN_ACT_IDS: readonly string[] = Object.keys(COGNITIVE_ACTS);
const KNOWN_KINDS: readonly string[] = ['read', 'search', 'write', 'execute', 'agent', 'communicate', 'other'];
const MOMENT_KEYS = ['actionLabel', 'category', 'decidedAt', 'missingSteps', 'targetName'];

// ---------------------------------------------------------------------------
// Independent oracles
// ---------------------------------------------------------------------------

const SIMPLE_CATEGORY = new Map<string, RuleOutcomeCategory>([
  ['satisfied', 'followed'],
  ['block', 'blocked'],
  ['waived', 'waived'],
]);

/** A plain lookup written here, over the same ledger fields the summarizer reads. */
function expectedCategory(row: RuleActivityDecisionInput): RuleOutcomeCategory {
  const notes: readonly string[] = Array.isArray(row.notes) ? row.notes.filter((note): note is string => typeof note === 'string') : [];
  const { conclusion } = row;
  const has = (note: string): boolean => notes.includes(note);
  if (has('evaluation_point:turn_end') && (conclusion === 'block' || conclusion === 'remind')) return 'unexecutable';
  if (conclusion === 'observe') {
    if (notes.some((note) => note.startsWith('enforcement_incompatible:')) && row.exprResult === 'true') return 'unexecutable';
    if (has('pushback_shadow_would_send')) return 'pushback_would_send';
    if (has('pushback_sent')) return 'pushback_requested';
    if (has('policy_conclusion:pushback')) return 'pushback_undelivered';
    return row.exprResult === 'false' ? 'not_triggered' : 'recorded_only';
  }
  if (conclusion === 'remind') return row.advisoryDelivered ? 'reminded' : 'reminder_undelivered';
  return SIMPLE_CATEGORY.get(conclusion) ?? 'undecidable';
}

function expectedTargetName(value: unknown): string | null {
  if (!Array.isArray(value) || value.length === 0) return null;
  if (!value.every((item) => typeof item === 'string')) return null;
  const first = String(value[0]);
  let last = first;
  for (let i = first.length - 1; i >= 0; i -= 1) {
    if (first[i] === '/' || first[i] === '\\') {
      last = first.slice(i + 1);
      break;
    }
  }
  if (last === '') return null;
  const out: string[] = [];
  let i = 0;
  while (i < last.length && out.length < 60) {
    const unit = last.charCodeAt(i);
    if (unit >= 0xd800 && unit <= 0xdbff && i + 1 < last.length) {
      const next = last.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        out.push(last.slice(i, i + 2));
        i += 2;
        continue;
      }
    }
    out.push(unit >= 0xd800 && unit <= 0xdfff ? '\uFFFD' : (last[i] ?? ''));
    i += 1;
  }
  return out.join('');
}

const UNPAIRED_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

// ---------------------------------------------------------------------------
// Generators
// ---------------------------------------------------------------------------

interface Win {
  readonly sinceMs: number;
  readonly nowMs: number;
}

interface GenRow {
  readonly input: RuleActivityDecisionInput;
  /** Instant of `input.decidedAt`; null when the string is deliberately unparsable. */
  readonly ms: number | null;
}

type TimeKinds = 'inside' | 'outside' | 'any';

const windowArb: fc.Arbitrary<Win> = fc
  .record({
    nowMs: fc.integer({ min: Date.UTC(2001, 0, 1), max: Date.UTC(2090, 0, 1) }),
    spanMs: fc.oneof(fc.integer({ min: 0, max: 5 }), fc.integer({ min: 1, max: 30 * DAY_MS })),
  })
  .map(({ nowMs, spanMs }) => ({ nowMs, sinceMs: nowMs - spanMs }));

const GARBAGE_TIMES = ['', '  ', 'not-a-date', 'yesterday', 'NaN', '2026-13-45T00:00:00Z'];

const garbageTimeArb = fc.oneof(
  fc.constantFrom(...GARBAGE_TIMES),
  fc.string({ maxLength: 12 }).filter((s) => Number.isNaN(Date.parse(s))),
);

function formatTime(ms: number, offsetStyle: boolean): string {
  if (!offsetStyle) return new Date(ms).toISOString();
  return new Date(ms + 8 * 3_600_000).toISOString().replace('Z', '+08:00');
}

function timeArb(w: Win, kinds: TimeKinds): fc.Arbitrary<{ ms: number | null; text: string }> {
  const inside = fc.oneof(
    fc.integer({ min: w.sinceMs, max: w.nowMs }),
    fc.constantFrom(w.sinceMs, w.nowMs),
    fc.integer({ min: w.sinceMs, max: Math.min(w.nowMs, w.sinceMs + 3) }),
  );
  const outside = fc.oneof(
    fc.constantFrom(w.sinceMs - 1, w.nowMs + 1),
    fc.integer({ min: w.sinceMs - 30 * DAY_MS, max: w.sinceMs - 1 }),
    fc.integer({ min: w.nowMs + 1, max: w.nowMs + 30 * DAY_MS }),
  );
  const parsed: fc.Arbitrary<number> = kinds === 'inside' ? inside : kinds === 'outside' ? outside : fc.oneof(inside, outside);
  const withText = fc
    .tuple(parsed, fc.boolean())
    .map(([ms, offsetStyle]): { ms: number | null; text: string } => ({ ms, text: formatTime(ms, offsetStyle) }));
  if (kinds === 'inside') return withText;
  const garbage = garbageTimeArb.map((text): { ms: number | null; text: string } => ({ ms: null, text }));
  return fc.oneof({ weight: 5, arbitrary: withText }, { weight: 1, arbitrary: garbage });
}

const conclusionArb = fc.oneof(
  fc.constantFrom('unknown', 'satisfied', 'waived', 'observe', 'remind', 'block', 'pushback'),
  fc.constantFrom('__proto__', 'constructor', 'toString', 'hasOwnProperty', 'Satisfied', ' remind', '', 'not_triggered'),
  fc.string({ maxLength: 12 }),
);

const unknownActIdArb = fc.oneof(
  fc.constantFrom('__proto__', 'constructor', 'toString', 'hasOwnProperty', 'valueOf', 'Verify', '', 'custom_check'),
  fc.string({ maxLength: 10 }).filter((s) => !KNOWN_ACT_IDS.includes(s)),
);
const missingActsArb = fc.array(fc.oneof(fc.constantFrom(...KNOWN_ACT_IDS), unknownActIdArb), { maxLength: 6 });

// The two optional ledger fields: usually present and well-formed, sometimes absent or garbage.
const exprResultArb: fc.Arbitrary<unknown> = fc.oneof(
  { weight: 6, arbitrary: fc.constantFrom('true', 'false', 'unknown') },
  fc.string({ maxLength: 8 }),
  fc.constant(null),
);
const notesArb: fc.Arbitrary<unknown> = fc.oneof(
  { weight: 6, arbitrary: fc.array(fc.constantFrom(...TURN_END_NOTES, 'policy_reason:obligation_unmet', ''), { maxLength: 6 }) },
  fc.oneof(fc.string({ maxLength: 8 }), fc.constant(null), fc.constant({ notes: ['pushback_sent'] })),
);
const withOptional = <T extends object>(value: T, extra: Record<string, unknown>): T => ({ ...value, ...extra });

const ABSENT = Symbol('absent');

const kindValueArb: fc.Arbitrary<unknown> = fc.oneof(
  { weight: 5, arbitrary: fc.constantFrom(...KNOWN_KINDS) },
  fc.constantFrom('__proto__', 'constructor', 'toString', 'hasOwnProperty', 'Read', 'READ', ' read', 'bash', ''),
  fc.string({ maxLength: 8 }),
  fc.oneof(fc.integer(), fc.constant(null), fc.constant(undefined), fc.boolean(), fc.array(fc.string(), { maxLength: 2 }), fc.constant({})),
  fc.constant(ABSENT),
);

const pieceArb = fc.oneof(
  { weight: 6, arbitrary: fc.constantFrom('a', 'B', '7', '.', '-', '_', ' ', 'é') },
  { weight: 3, arbitrary: fc.constantFrom('文', '件', '名', '中', 'ひ') },
  { weight: 3, arbitrary: fc.constantFrom('😀', '🧪', '👨‍👩‍👧', '𝒳', '🇨🇳') },
  { weight: 1, arbitrary: fc.constantFrom('\uD83D', '\uDE00', '\uDBFF') },
);

/** A path segment without separators; long enough to exceed 60 code points often. */
const segmentArb = fc
  .oneof(
    { weight: 3, arbitrary: fc.array(pieceArb, { maxLength: 20 }) },
    // fast-check keeps arrays short by default; force names past the 60 code point limit too.
    { weight: 2, arbitrary: fc.array(pieceArb, { minLength: 55, maxLength: 130 }) },
  )
  .map((pieces) => pieces.join(''));

const pathTargetArb = fc
  .record({
    lead: fc.constantFrom('', '/', '\\', 'C:\\', '//'),
    dirs: fc.array(segmentArb, { maxLength: 4 }),
    seps: fc.array(fc.constantFrom('/', '\\'), { minLength: 4, maxLength: 4 }),
    file: segmentArb,
  })
  .map(({ lead, dirs, seps, file }) => lead + dirs.map((d, i) => d + (seps[i] ?? '/')).join('') + file);

const targetsValueArb: fc.Arbitrary<unknown> = fc.oneof(
  { weight: 6, arbitrary: fc.array(pathTargetArb, { minLength: 1, maxLength: 3 }) },
  {
    weight: 2,
    arbitrary: fc
      .array(pathTargetArb, { minLength: 1, maxLength: 3 })
      .chain((list) =>
        fc
          .tuple(
            fc.integer({ min: 0, max: list.length }),
            fc.oneof(fc.integer(), fc.constant(null), fc.constant(undefined), fc.constant({}), fc.array(fc.string(), { maxLength: 1 })),
          )
          .map(([at, bad]): unknown[] => [...list.slice(0, at), bad, ...list.slice(at)]),
      ),
  },
  fc.constant([]),
  fc.oneof(fc.string({ maxLength: 8 }), fc.integer(), fc.constant(null), fc.constant({})),
  fc.constant(ABSENT),
);

const noiseArb = fc.dictionary(
  fc.constantFrom('session.hasWrites', 'turn.hasWrites', 'action.tool', 'history', 'mode.latestSituationClass', 'x.y'),
  fc.jsonValue(),
);

const factsArb: fc.Arbitrary<Readonly<Record<string, unknown>>> = fc
  .record({ noise: noiseArb, kind: kindValueArb, targets: targetsValueArb })
  .map(({ noise, kind, targets }) => {
    const facts: Record<string, unknown> = { ...noise };
    if (kind !== ABSENT) facts['action.kind'] = kind;
    if (targets !== ABSENT) facts['action.targets'] = targets;
    return facts;
  });

function rowArb(w: Win, kinds: TimeKinds): fc.Arbitrary<GenRow> {
  return fc
    .record({
      time: timeArb(w, kinds),
      conclusion: conclusionArb,
      advisoryDelivered: fc.boolean(),
      missingActs: missingActsArb,
      facts: factsArb,
      exprResult: fc.option(exprResultArb, { nil: ABSENT }),
      notes: fc.option(notesArb, { nil: ABSENT }),
    })
    .map(({ time, conclusion, advisoryDelivered, missingActs, facts, exprResult, notes }): GenRow => ({
      ms: time.ms,
      // The summarizer treats a non-array or non-string value as absent; the oracle is written the same way.
      input: withOptional(
        { decidedAt: time.text, conclusion, advisoryDelivered, missingActs, facts },
        {
          ...(typeof exprResult === 'string' ? { exprResult } : {}),
          ...(Array.isArray(notes) ? { notes: notes.filter((note): note is string => typeof note === 'string') } : {}),
        },
      ),
    }));
}

const localeArb: fc.Arbitrary<PdLocale> = fc.constantFrom<PdLocale>('zh-CN', 'en');

function windowRowsArb(kinds: TimeKinds, max = 10): fc.Arbitrary<{ w: Win; rows: GenRow[]; locale: PdLocale }> {
  return windowArb.chain((w) =>
    fc.record({ w: fc.constant(w), rows: fc.array(rowArb(w, kinds), { maxLength: max }), locale: localeArb }),
  );
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function run(rows: readonly GenRow[], w: Win, locale: PdLocale): RuleActivityDigest {
  return summarizeRuleActivity({
    decisions: rows.map((r) => r.input),
    since: new Date(w.sinceMs),
    now: new Date(w.nowMs),
    locale,
  });
}

function isInWindow(row: GenRow, w: Win): row is GenRow & { ms: number } {
  return row.ms !== null && row.ms >= w.sinceMs && row.ms <= w.nowMs;
}

function timeOf(text: string): number {
  return Date.parse(text);
}

describe('summarizeRuleActivity properties', () => {
  // Feature: rule-policy-owner-visibility, Property 1: 结论分类是一个划分
  // Validates: Requirements 2.1
  it('Property 1: each in-window row lands in exactly one category, per the mapping', () => {
    fc.assert(
      fc.property(windowRowsArb('any'), ({ w, rows, locale }) => {
        for (const row of rows.filter((r) => isInWindow(r, w))) {
          const single = run([row], w, locale).counts;
          const expected = expectedCategory(row.input);
          for (const category of CATEGORIES) {
            expect(single[category]).toBe(category === expected ? 1 : 0);
          }
        }
        const tally = Object.fromEntries(CATEGORIES.map((c) => [c, 0]));
        for (const row of rows.filter((r) => isInWindow(r, w))) {
          const category = expectedCategory(row.input);
          tally[category] = (tally[category] ?? 0) + 1;
        }
        expect(run(rows, w, locale).counts).toEqual(tally);
      }),
      { numRuns: NUM_RUNS },
    );
  });

  // Feature: rule-policy-owner-visibility, Property 2: 计数守恒
  // Validates: Requirements 2.2
  it('Property 2: category counts sum to the number of parseable in-window rows, every key present', () => {
    fc.assert(
      fc.property(windowRowsArb('any'), ({ w, rows, locale }) => {
        const { counts } = run(rows, w, locale);
        expect(Object.keys(counts).sort()).toEqual([...CATEGORIES].sort());
        const values = CATEGORIES.map((c) => counts[c]);
        for (const value of values) {
          expect(Number.isInteger(value) && value >= 0).toBe(true);
        }
        expect(values.reduce((a, b) => a + b, 0)).toBe(rows.filter((r) => isInWindow(r, w)).length);
      }),
      { numRuns: NUM_RUNS },
    );
  });

  // Feature: rule-policy-owner-visibility, Property 3: 窗口外的行不影响结果
  // Validates: Requirements 2.3, 1.6
  it('Property 3: adding out-of-window or unparsable rows never changes counts, latestAt or moments', () => {
    fc.assert(
      fc.property(
        windowArb.chain((w) =>
          fc.record({
            w: fc.constant(w),
            base: fc.array(rowArb(w, 'any'), { maxLength: 8 }),
            extra: fc.array(fc.tuple(rowArb(w, 'outside'), fc.nat(100)), { minLength: 1, maxLength: 6 }),
            locale: localeArb,
          }),
        ),
        ({ w, base, extra, locale }) => {
          const combined = [...base];
          for (const [row, at] of extra) combined.splice(at % (combined.length + 1), 0, row);
          expect(extra.every(([row]) => !isInWindow(row, w))).toBe(true);
          expect(run(combined, w, locale)).toEqual(run(base, w, locale));
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });

  // Feature: rule-policy-owner-visibility, Property 4: 时刻取最新三条且按时间倒序
  // Validates: Requirements 2.4, 1.6
  it('Property 4: moments are the newest min(3, n) in-window rows, newest first; latestAt is the newest or null', () => {
    fc.assert(
      fc.property(windowRowsArb('any'), ({ w, rows, locale }) => {
        const digest = run(rows, w, locale);
        const inWindow = rows.filter((r) => isInWindow(r, w));
        const expectedTimes = inWindow
          .map((r) => r.ms ?? 0)
          .sort((a, b) => b - a)
          .slice(0, 3);

        expect(digest.moments.length).toBe(Math.min(3, inWindow.length));
        expect(digest.moments.map((m) => timeOf(m.decidedAt))).toEqual(expectedTimes);

        for (const moment of digest.moments) {
          expect(
            inWindow.some(
              (r) =>
                r.input.decidedAt === moment.decidedAt &&
                expectedCategory(r.input) === moment.category,
            ),
          ).toBe(true);
        }

        if (inWindow.length === 0) {
          expect(digest.latestAt).toBeNull();
        } else {
          expect(digest.latestAt).not.toBeNull();
          expect(timeOf(digest.latestAt ?? '')).toBe(Math.max(...inWindow.map((r) => r.ms ?? 0)));
          expect(inWindow.some((r) => r.input.decidedAt === digest.latestAt)).toBe(true);
          expect(digest.moments[0]?.decidedAt).toBe(digest.latestAt);
        }
      }),
      { numRuns: NUM_RUNS },
    );
  });

  // Feature: rule-policy-owner-visibility, Property 5: 时刻的白话投影
  // Validates: Requirements 2.5, 2.7, 2.8
  it('Property 5: action label comes from the fact catalog and step names from the act registry', () => {
    fc.assert(
      fc.property(windowRowsArb('inside', 6), ({ w, rows, locale }) => {
        for (const row of rows) {
          const [moment] = run([row], w, locale).moments;
          expect(moment).toBeDefined();
          if (moment === undefined) continue;

          const kind = row.input.facts['action.kind'];
          const expectedLabel =
            typeof kind === 'string' && KNOWN_KINDS.includes(kind)
              ? (FACT_CATALOG['action.kind'].enumLabels?.[kind]?.[locale] ?? null)
              : null;
          expect(moment.actionLabel).toBe(expectedLabel);
          if (expectedLabel !== null) expect(expectedLabel.length).toBeGreaterThan(0);

          expect(moment.missingSteps.length).toBe(row.input.missingActs.length);
          row.input.missingActs.forEach((id, index) => {
            const step = moment.missingSteps[index];
            if (KNOWN_ACT_IDS.includes(id)) {
              expect(step).toEqual({
                name: COGNITIVE_ACTS[id as keyof typeof COGNITIVE_ACTS].text[locale].name,
                recognized: true,
              });
            } else {
              expect(step).toEqual({ name: id, recognized: false });
            }
          });
        }
      }),
      { numRuns: NUM_RUNS },
    );
  });

  // Feature: rule-policy-owner-visibility, Property 6: 文件名安全截断
  // Validates: Requirements 2.6, 6.4
  it('Property 6: targetName is the last path segment of the first target, <= 60 code points, separator- and surrogate-safe', () => {
    fc.assert(
      fc.property(windowRowsArb('inside', 6), ({ w, rows, locale }) => {
        for (const row of rows) {
          const [moment] = run([row], w, locale).moments;
          expect(moment).toBeDefined();
          if (moment === undefined) continue;

          const targets = row.input.facts['action.targets'];
          const expected = expectedTargetName(targets);
          expect(moment.targetName).toBe(expected);

          const name = moment.targetName;
          if (name !== null) {
            expect(name.length).toBeGreaterThan(0);
            expect(Array.from(name).length).toBeLessThanOrEqual(60);
            expect(name).not.toMatch(/[\\/]/);
            expect(UNPAIRED_SURROGATE.test(name)).toBe(false);
          }
        }
      }),
      { numRuns: NUM_RUNS },
    );
  });

  // Feature: rule-policy-owner-visibility, Property 7: 时刻不泄露标识与正文
  // Validates: Requirements 2.9
  it('Property 7: moments carry none of the planted ids, directories or message text, and only the closed key set', () => {
    const tokenArb = (prefix: string) => fc.uuid().map((u) => `${prefix}-${u}`);
    const plantedArb = fc.record({
      sessionId: tokenArb('sessid'),
      toolCallId: tokenArb('callid'),
      dirA: tokenArb('dirxa'),
      dirB: tokenArb('dirxb'),
      otherDir: tokenArb('dirxc'),
      message: tokenArb('msgxx'),
      file: segmentArb.filter((s) => s.length > 0),
      otherFile: segmentArb,
      sep: fc.constantFrom('/', '\\'),
    });

    fc.assert(
      fc.property(
        windowArb.chain((w) =>
          fc.record({
            w: fc.constant(w),
            rows: fc.array(fc.tuple(rowArb(w, 'inside'), plantedArb), { minLength: 1, maxLength: 6 }),
            locale: localeArb,
          }),
        ),
        ({ w, rows, locale }) => {
          const planted: string[] = [];
          const decisions = rows.map(([row, p]) => {
            planted.push(p.sessionId, p.toolCallId, p.dirA, p.dirB, p.otherDir, p.message);
            const facts: Record<string, unknown> = {
              ...row.input.facts,
              'action.targets': [
                `${p.sep}${p.dirA}${p.sep}${p.dirB}${p.sep}${p.file}`,
                `${p.otherDir}${p.sep}${p.otherFile}`,
              ],
              'session.id': p.sessionId,
              'action.toolCallId': p.toolCallId,
              'message.text': `please do not leak ${p.message}`,
              history: { sessions: [p.sessionId], calls: [p.toolCallId] },
            };
            // Surrounding fields beyond the closed input type, as a careless caller might pass.
            const wide = {
              ...row.input,
              facts,
              hostSessionId: p.sessionId,
              toolCallId: p.toolCallId,
              message: p.message,
              directory: `${p.dirA}${p.sep}${p.dirB}`,
            };
            return wide;
          });

          const digest = summarizeRuleActivity({
            decisions,
            since: new Date(w.sinceMs),
            now: new Date(w.nowMs),
            locale,
          });
          expect(digest.moments.length).toBeGreaterThan(0);

          const json = JSON.stringify(digest.moments);
          for (const token of planted) {
            expect(json).not.toContain(token);
          }
          for (const moment of digest.moments) {
            expect(Object.keys(moment).sort()).toEqual(MOMENT_KEYS);
            for (const step of moment.missingSteps) {
              expect(Object.keys(step).sort()).toEqual(['name', 'recognized']);
            }
          }
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });
});
