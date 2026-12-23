import { describe, expect, it } from 'vitest';
import { ZERO_COUNTS, impactOf } from '../helpers/rule-activity-fixture.js';
import en from '../../src/ui/i18n/en.json';
import zhCN from '../../src/ui/i18n/zh-CN.json';
import {
  badgeKind,
  badgeLabelKey,
  distributionRef,
  enforcementSentenceKey,
  glanceKind,
  glanceTotals,
  hasUnreadableItems,
  impactSentence,
  momentView,
  notRunningReasonRef,
  outcomeLineParts,
  parseRuleActivitySummary,
  renderEnforcementSentence,
  restrictedEntries,
  type BadgeKind,
  type I18nRef,
  type UiEnforcement,
  type UiOutcomeCategory,
  type UiOutcomeCounts,
  type UiRuleActivityEntry,
  type UiRuleActivityImpact,
  type UiRuleActivityMoment,
  type UiRuleActivitySummary,
  type UiUnavailableItem,
} from '../../src/ui/pages/activation/rule-activity.js';

const ZERO = ZERO_COUNTS;
const CATEGORIES: readonly UiOutcomeCategory[] = [
  'followed', 'not_triggered', 'recorded_only', 'reminded', 'reminder_undelivered', 'blocked',
  'unexecutable', 'pushback_requested', 'pushback_undelivered', 'pushback_would_send', 'waived', 'undecidable',
];

function resolveKey(locale: unknown, key: string): unknown {
  let node: unknown = locale;
  for (const segment of key.split('.')) {
    if (typeof node !== 'object' || node === null || !Object.hasOwn(node, segment)) return undefined;
    node = Reflect.get(node, segment);
  }
  return node;
}

function expectKeyInBothLocales(key: string): void {
  for (const [name, locale] of [['zh-CN', zhCN], ['en', en]] as const) {
    const value = resolveKey(locale, key);
    expect(typeof value, `${name} is missing ${key}`).toBe('string');
    expect(value, `${name} has an empty ${key}`).not.toBe('');
  }
}

type ImpactOverrides = Parameters<typeof impactOf>[0];

function entry(overrides: Partial<UiRuleActivityEntry> & { counts?: Partial<UiOutcomeCounts>; checked?: number; impact?: ImpactOverrides } = {}): UiRuleActivityEntry {
  const { counts, checked, impact, ...rest } = overrides;
  const enforcement = rest.enforcement ?? { start: 'remind' as const, escalateAfterReminders: null, waiverQuota: 1 };
  const totals = { ...ZERO, ...counts };
  return {
    activationId: 'act-1',
    ruleId: 'rule-1',
    ruleLineageId: 'lineage-1',
    mode: 'live',
    title: 'Read before editing',
    summary: 'Read the file first.',
    enforcement,
    runningState: { state: 'running' },
    activity: {
      status: 'ok', checkedCount: checked ?? 0, counts: totals, latestAt: null, moments: [],
      impact: impactOf({ counts: totals, configuredStart: enforcement.start, ...impact }),
    },
    ...rest,
  };
}

function summary(entries: UiRuleActivityEntry[], unavailable: UiUnavailableItem[] = []): UiRuleActivitySummary {
  return { generatedAt: '2026-12-21T00:00:00.000Z', windowDays: 7, windowSince: null, entries, hosts: [], unavailable };
}

function rawEntry(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    activationId: 'act-1',
    ruleId: 'rule-1',
    ruleLineageId: 'lineage-1',
    mode: 'live',
    title: 'Read before editing',
    summary: 'Read the file first.',
    enforcement: { start: 'remind', escalateAfterReminders: 2, waiverQuota: 1 },
    runningState: { state: 'running' },
    activity: {
      status: 'ok',
      checkedCount: 5,
      digest: {
        counts: { ...ZERO, followed: 3, reminded: 1, reminder_undelivered: 1 },
        latestAt: '2026-12-20T10:00:00.000Z',
        moments: [{ decidedAt: '2026-12-20T10:00:00.000Z', category: 'reminded', actionLabel: 'edit', targetName: 'a.ts', missingSteps: [{ name: 'Read', recognized: true }] }],
      },
      impact: impactOf({ counts: { ...ZERO, followed: 3, reminded: 1, reminder_undelivered: 1 } }),
    },
    ...overrides,
  };
}

function rawSummary(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { generatedAt: '2026-12-21T00:00:00.000Z', windowDays: 7, entries: [rawEntry()], unavailable: [], ...overrides };
}

describe('parseRuleActivitySummary', () => {
  it('parses a well-formed response into UI types', () => {
    const parsed = parseRuleActivitySummary(rawSummary());
    expect(parsed?.entries).toHaveLength(1);
    const first = parsed?.entries[0];
    expect(first?.enforcement).toEqual({ start: 'remind', escalateAfterReminders: 2, waiverQuota: 1 });
    expect(first?.activity).toMatchObject({ status: 'ok', checkedCount: 5, latestAt: '2026-12-20T10:00:00.000Z' });
    expect(first?.activity.status === 'ok' ? first.activity.moments[0]?.targetName : null).toBe('a.ts');
  });

  it('keeps the readable entries and moments, and reports each unreadable entry or item instead of dropping it', () => {
    const goodMoment = { decidedAt: '2026-12-20T10:00:00.000Z', category: 'blocked', actionLabel: null, targetName: null, missingSteps: [] };
    const parsed = parseRuleActivitySummary(rawSummary({
      entries: [
        rawEntry({ activationId: 'good' }),
        rawEntry({ activationId: 'bad-enforcement', enforcement: { start: 'remind', escalateAfterReminders: 99, waiverQuota: 1 } }),
        rawEntry({ activationId: 'bad-mode', mode: 'challenger' }),
        rawEntry({ activationId: 'bad-running', runningState: { state: 'running_maybe' } }),
        'not-an-entry',
        null,
        rawEntry({
          activationId: 'moments',
          activity: {
            status: 'ok',
            checkedCount: 1,
            digest: {
              counts: { ...ZERO },
              latestAt: null,
              moments: [goodMoment, { ...goodMoment, category: 'exploded' }, { ...goodMoment, missingSteps: [{ name: 1, recognized: true }] }, 7],
            },
            impact: impactOf(),
          },
        }),
      ],
      unavailable: [
        { area: 'policies', reason: 'enforcement_missing', nextAction: 'fix', activationId: 'act-9', notRunning: true },
        { area: 'policies', reason: 'x', nextAction: 'y', notRunning: 'yes' },
        { area: 1 },
        'nope',
      ],
    }));
    expect(parsed?.entries.map((e) => e.activationId)).toEqual(['good', 'moments']);
    const moments = parsed?.entries[1]?.activity;
    expect(moments?.status === 'ok' ? moments.moments : []).toHaveLength(1);
    // SPEC-PD-RULE-POLICY-IMPACT-001 R2: four unreadable entries and three unreadable items become one
    // visible line, so the Owner is never shown a short list as if it were complete.
    expect(parsed?.unavailable).toEqual([
      { area: 'policies', reason: 'enforcement_missing', nextAction: 'fix', activationId: 'act-9', notRunning: true },
      { area: 'rule activity', reason: 'malformed_rule_activity_entry', nextAction: '', malformed: true },
    ]);
    expect(parsed === null ? false : hasUnreadableItems(parsed)).toBe(true);
  });

  it('a fully readable summary carries no unreadable line', () => {
    const parsed = parseRuleActivitySummary(rawSummary());
    expect(parsed?.unavailable).toEqual([]);
    expect(parsed === null ? true : hasUnreadableItems(parsed)).toBe(false);
  });

  it('rejects an inconsistent enforcement (escalation count on a non-remind start)', () => {
    const parsed = parseRuleActivitySummary(rawSummary({
      entries: [rawEntry({ enforcement: { start: 'block', escalateAfterReminders: 2, waiverQuota: 0 } })],
    }));
    expect(parsed?.entries).toEqual([]);
  });

  it.each([
    ['null', null],
    ['string', 'x'],
    ['array', []],
    ['entries not an array', rawSummary({ entries: {} })],
    ['unavailable not an array', rawSummary({ unavailable: 'none' })],
    ['entries missing', { generatedAt: 'x', windowDays: 7, unavailable: [] }],
    ['generatedAt missing', rawSummary({ generatedAt: undefined })],
    ['windowDays not a number', rawSummary({ windowDays: '7' })],
  ])('returns null for a wrong top-level shape: %s', (_name, raw) => {
    expect(parseRuleActivitySummary(raw)).toBeNull();
  });

  it('turns counts with a missing category into unavailable activity, never zeros', () => {
    const counts = { followed: 3, reminded: 1, reminder_undelivered: 0, blocked: 0, recorded_only: 0, waived: 0 };
    const parsed = parseRuleActivitySummary(rawSummary({
      entries: [rawEntry({ activity: { status: 'ok', checkedCount: 4, digest: { counts, latestAt: null, moments: [] }, impact: impactOf() } })],
    }));
    expect(parsed?.entries[0]?.activity).toEqual({ status: 'unavailable', reason: 'malformed_activity' });
  });

  it.each([
    ['negative count', { followed: -1 }],
    ['fractional count', { followed: 1.5 }],
    ['string count', { followed: '3' }],
    ['null count', { followed: null }],
  ])('treats a %s as unavailable activity', (_name, patch) => {
    const counts = { ...ZERO, ...patch };
    const parsed = parseRuleActivitySummary(rawSummary({
      entries: [rawEntry({ activity: { status: 'ok', checkedCount: 4, digest: { counts, latestAt: null, moments: [] }, impact: impactOf() } })],
    }));
    expect(parsed?.entries[0]?.activity.status).toBe('unavailable');
  });

  it('keeps a server-reported unavailable activity and its reason', () => {
    const parsed = parseRuleActivitySummary(rawSummary({
      entries: [rawEntry({ activity: { status: 'unavailable', reason: 'ledger locked' } })],
    }));
    expect(parsed?.entries[0]?.activity).toEqual({ status: 'unavailable', reason: 'ledger locked' });
  });

  it('is not confused by __proto__ / constructor keys or inherited values', () => {
    const hostile = JSON.parse(
      '{"__proto__":{"entries":[1]},"constructor":{"x":1},"generatedAt":"2026-12-21T00:00:00.000Z","windowDays":7,"entries":[],"unavailable":[]}',
    );
    expect(parseRuleActivitySummary(hostile)).toEqual({
      generatedAt: '2026-12-21T00:00:00.000Z', windowDays: 7, windowSince: null, entries: [], hosts: [], unavailable: [],
    });

    // Required fields supplied only through the prototype chain must not count.
    const inheritedEntry = Object.create(rawEntry());
    const inheritedCounts = Object.create({ ...ZERO });
    const parsed = parseRuleActivitySummary(rawSummary({
      entries: [
        inheritedEntry,
        rawEntry({ activity: { status: 'ok', checkedCount: 1, digest: { counts: inheritedCounts, latestAt: null, moments: [] }, impact: impactOf() } }),
      ],
    }));
    expect(parsed?.entries).toHaveLength(1);
    expect(parsed?.entries[0]?.activity).toEqual({ status: 'unavailable', reason: 'malformed_activity' });

    const protoEntry = JSON.parse(JSON.stringify(rawEntry()).replace('{"activationId"', '{"__proto__":{"mode":"shadow"},"activationId"'));
    expect(parseRuleActivitySummary(rawSummary({ entries: [protoEntry] }))?.entries[0]?.mode).toBe('live');
  });
});

describe('glanceTotals', () => {
  const mixed = summary(
    [
      entry({ activationId: 'live', checked: 10, counts: { followed: 6, reminded: 2, reminder_undelivered: 1, blocked: 1 } }),
      entry({ activationId: 'shadow', mode: 'shadow', checked: 4, counts: { followed: 1, reminded: 1, reminder_undelivered: 2, blocked: 0 } }),
      entry({ activationId: 'down', runningState: { state: 'not_running', reason: 'activation_artifact_missing' }, checked: 1, counts: { followed: 1 } }),
      entry({ activationId: 'unk', runningState: { state: 'unknown', reason: 'boom' }, checked: 2, counts: { followed: 2 } }),
      entry({ activationId: 'noledger', activity: { status: 'unavailable', reason: 'locked' } }),
    ],
    [
      { area: 'policies', reason: 'enforcement_missing', nextAction: 'fix', activationId: 'x', notRunning: true },
      { area: 'policies', reason: 'card render', nextAction: 'fix' },
    ],
  );

  it('keeps shadow out of reminded/blocked, reports it as would-remind/would-block, and does not zero-fill unavailable counts', () => {
    expect(glanceTotals(mixed)).toEqual({
      ruleCount: 6, // 5 entries + 1 not-running unavailable item
      runningRuleCount: 2, // live + shadow: running AND readable; not_running, unknown and unreadable entries are out
      availableRuleCount: 4, // every entry with readable counts, running or not
      checked: 14, // live 10 + shadow 4; not_running (1) and unknown (2) are not added
      followed: 7, // live 6 + shadow 1; not_running (1) and unknown (2) are not added
      reminded: 2, // live delivered only; live undelivered and shadow are not added
      blocked: 1, // live only
      unexecutable: 0,
      pushbackRequested: 0,
      pushbackUndelivered: 0,
      wouldRemind: 1 + 2, // shadow reminded + reminder_undelivered
      wouldBlock: 0,
      restrictedRuleCount: 0,
      notRunning: 2, // one not_running entry + one notRunning item
      unknownCount: 1,
      allUnreadable: false,
    });
  });

  it('a shadow-only summary reports nothing delivered or blocked, only would-remind/would-block', () => {
    const shadowOnly = summary([
      entry({ mode: 'shadow', checked: 5, counts: { followed: 1, reminded: 1, reminder_undelivered: 1, blocked: 2 } }),
    ]);
    expect(glanceTotals(shadowOnly)).toMatchObject({
      checked: 5,
      followed: 1,
      reminded: 0,
      blocked: 0,
      wouldRemind: 2,
      wouldBlock: 2,
    });
  });

  it('verdicts that could not act and follow-up requests are summed for live running rules only; such a rule is counted as restricted', () => {
    const atTurnEnd = { evaluationPoint: 'turn_end' as const };
    const totals = glanceTotals(summary([
      entry({ activationId: 'live', checked: 9, counts: { unexecutable: 3, pushback_requested: 2, pushback_undelivered: 1, followed: 3 }, impact: { ...atTurnEnd, restriction: { reason: 'incompatible_enforcement', allowedStarts: ['observe'] } } }),
      entry({ activationId: 'shadow', mode: 'shadow', checked: 4, counts: { unexecutable: 2, pushback_would_send: 1, followed: 1 }, impact: { ...atTurnEnd, restriction: { reason: 'incompatible_enforcement', allowedStarts: ['observe'] } } }),
      entry({ activationId: 'stopped', runningState: { state: 'not_running', reason: 'activation_artifact_missing' }, checked: 5, counts: { unexecutable: 5 }, impact: { ...atTurnEnd, restriction: { reason: 'incompatible_enforcement', allowedStarts: ['observe'] } } }),
    ]));
    expect(totals).toMatchObject({ runningRuleCount: 2, unexecutable: 3, pushbackRequested: 2, pushbackUndelivered: 1, blocked: 0, restrictedRuleCount: 1 });
  });

  it('a not_running or unknown entry with readable earlier counts adds nothing to any sum', () => {
    const running = entry({ activationId: 'on', checked: 3, counts: { followed: 2, reminded: 1 } });
    const earlier = { checked: 9, counts: { followed: 4, reminded: 2, blocked: 3 } };
    const withOthers = summary([
      running,
      entry({ activationId: 'off', runningState: { state: 'not_running', reason: 'activation_artifact_missing' }, ...earlier }),
      entry({ activationId: 'off-shadow', mode: 'shadow', runningState: { state: 'not_running', reason: 'activation_artifact_missing' }, ...earlier }),
      entry({ activationId: 'unk', runningState: { state: 'unknown', reason: 'boom' }, ...earlier }),
    ]);
    const alone = glanceTotals(summary([running]));
    const totals = glanceTotals(withOthers);
    expect(totals).toMatchObject({
      runningRuleCount: 1,
      availableRuleCount: 4,
      checked: 3,
      followed: 2,
      reminded: 1,
      blocked: 0,
      wouldRemind: 0,
      wouldBlock: 0,
    });
    expect(totals).toMatchObject({
      checked: alone.checked,
      followed: alone.followed,
      reminded: alone.reminded,
      blocked: alone.blocked,
      wouldRemind: alone.wouldRemind,
      wouldBlock: alone.wouldBlock,
    });
  });

  it('does not count an unavailable item without notRunning as a rule or a not-running rule', () => {
    const totals = glanceTotals(summary([], [{ area: 'state.db', reason: 'missing', nextAction: 'run pd' }]));
    expect(totals).toMatchObject({ ruleCount: 0, notRunning: 0, allUnreadable: false });
  });

  it('runningRuleCount counts only running entries with readable counts, while ruleCount keeps every entry and not-running item', () => {
    const totals = glanceTotals(summary(
      [
        entry({ activationId: 'a', checked: 2, counts: { followed: 2 } }),
        entry({ activationId: 'off', runningState: { state: 'not_running', reason: 'activation_artifact_missing' } }),
        entry({ activationId: 'unk', runningState: { state: 'unknown', reason: 'boom' } }),
        entry({ activationId: 'noledger', activity: { status: 'unavailable', reason: 'locked' } }),
      ],
      [{ area: 'policies', reason: 'enforcement_missing', nextAction: 'fix', activationId: 'x', notRunning: true }],
    ));
    expect(totals).toMatchObject({ ruleCount: 5, runningRuleCount: 1, notRunning: 2 });
  });

  it('flags allUnreadable when there is something to count but no readable counts', () => {
    const unreadable = summary([entry({ activity: { status: 'unavailable', reason: 'x' } })]);
    expect(glanceTotals(unreadable)).toMatchObject({ allUnreadable: true, checked: 0, availableRuleCount: 0 });
    const onlyNotRunning = summary([], [{ area: 'p', reason: 'r', nextAction: 'n', activationId: 'a', notRunning: true }]);
    expect(glanceTotals(onlyNotRunning)).toMatchObject({ allUnreadable: true, ruleCount: 1, notRunning: 1 });
  });
});

describe('glanceKind', () => {
  it('is unreadable when the request failed or the shape was bad', () => {
    expect(glanceKind(null)).toBe('unreadable');
  });

  it('is hidden with no entries and no unavailable items', () => {
    expect(glanceKind(summary([]))).toBe('hidden');
  });

  it('is allZero when every readable entry checked nothing', () => {
    expect(glanceKind(summary([entry(), entry({ mode: 'shadow' })]))).toBe('allZero');
  });

  it('is unreadable when no entry has readable counts', () => {
    expect(glanceKind(summary([entry({ activity: { status: 'unavailable', reason: 'x' } })]))).toBe('unreadable');
    expect(glanceKind(summary([], [{ area: 'state.db', reason: 'missing', nextAction: 'n' }]))).toBe('unreadable');
  });

  const NOT_RUNNING = { state: 'not_running', reason: 'activation_artifact_missing' } as const;
  const notRunningItem = { area: 'policies', reason: 'enforcement_missing', nextAction: 'fix', activationId: 'x', notRunning: true };

  it('is hidden (counts sentence only) when every rule is not running, so nothing was checked', () => {
    expect(glanceKind(summary([entry({ runningState: NOT_RUNNING })]))).toBe('hidden');
    expect(glanceKind(summary([entry({ runningState: NOT_RUNNING, checked: 5, counts: { followed: 5 } })]))).toBe('hidden');
    expect(glanceKind(summary([entry({ runningState: NOT_RUNNING, activity: { status: 'unavailable', reason: 'x' } })]))).toBe('hidden');
    expect(glanceKind(summary([], [notRunningItem]))).toBe('hidden');
    expect(glanceKind(summary([entry({ runningState: NOT_RUNNING })], [notRunningItem]))).toBe('hidden');
  });

  it('is unreadable when a rule that may be running has no readable counts, even next to not-running rules', () => {
    const unreadableRunning = entry({ activity: { status: 'unavailable', reason: 'x' } });
    expect(glanceKind(summary([unreadableRunning, entry({ runningState: NOT_RUNNING })]))).toBe('unreadable');
    expect(glanceKind(summary([unreadableRunning], [notRunningItem]))).toBe('unreadable');
    expect(glanceKind(summary([entry({ runningState: { state: 'unknown', reason: 'boom' } })]))).toBe('unreadable');
    expect(glanceKind(summary([entry({ runningState: NOT_RUNNING })], [{ area: 'p', reason: 'r', nextAction: 'n' }]))).toBe('unreadable');
  });

  it('is normal / allZero when a running rule is readable, next to a not-running rule', () => {
    expect(glanceKind(summary([entry({ runningState: NOT_RUNNING }), entry({ checked: 0 })]))).toBe('allZero');
    expect(glanceKind(summary([entry({ runningState: NOT_RUNNING }), entry({ checked: 2, counts: { followed: 2 } })]))).toBe('normal');
  });

  it('is normal when something was checked, ignoring entries with unreadable counts', () => {
    expect(glanceKind(summary([entry({ checked: 3 }), entry({ activity: { status: 'unavailable', reason: 'x' } })]))).toBe('normal');
  });
});

// SPEC-PD-RULE-POLICY-IMPACT-001 R2: what a verdict proves is the server's judgement. The page
// reads it, refuses what contradicts itself, and never turns a verdict into a stopped action.
describe('impact: what the verdicts prove', () => {
  /** The installed anomaly (D01): a rule judged after the turn, approved at `block`. 146 verdicts in 7 days. */
  const D01_COUNTS: Partial<UiOutcomeCounts> = { unexecutable: 59, not_triggered: 55, undecidable: 32 };
  const BLOCK_AT_TURN_END: UiEnforcement = { start: 'block', escalateAfterReminders: null, waiverQuota: 0 };
  const d01 = entry({ enforcement: BLOCK_AT_TURN_END, checked: 146, counts: D01_COUNTS, impact: { evaluationPoint: 'turn_end', restriction: { reason: 'incompatible_enforcement', allowedStarts: ['observe', 'pushback'] } } });

  it('a rule judged before a tool call: a block is a verdict, and whether the host stopped it is not recorded', () => {
    const parsed = parseRuleActivitySummary(rawSummary());
    const impact = parsed?.entries[0]?.activity;
    if (impact?.status !== 'ok') throw new Error('expected readable activity');
    // The server omits each field where it does not apply; null is how the page holds "not applicable".
    expect(impact.impact).toMatchObject({
      evaluationPoint: 'tool_call', unit: 'call', configuredStart: 'remind', effectiveAction: 'remind',
      restriction: null, nextAction: null, behaviorChange: 'unknown', confirmedBlocks: null, hostBlockConfirmation: 'unavailable',
    });
  });

  it('D01: a rule approved at block but judged after the turn reports verdicts that could not act, never blocks', () => {
    // The wire shape the route returns for the anomaly.
    const wire = rawEntry({
      enforcement: BLOCK_AT_TURN_END,
      activity: {
        status: 'ok',
        checkedCount: 146,
        digest: { counts: { ...ZERO, ...D01_COUNTS }, latestAt: null, moments: [] },
        impact: {
          hosts: ['openclaw'], evaluationPoint: 'turn_end', configuredStart: 'block', effectiveAction: null,
          restriction: { reason: 'incompatible_enforcement', allowedStarts: ['observe', 'pushback'] },
          unit: 'turn', evaluated: 146, notTriggered: 55, undecidable: 32, blockDecisions: 59, confirmedBlocks: 0,
          pushbackAttempts: 0, behaviorChange: 'unknown', nextAction: 'review_enforcement',
        },
      },
    });
    const parsed = parseRuleActivitySummary(rawSummary({ entries: [wire] }));
    const activity = parsed?.entries[0]?.activity;
    if (activity?.status !== 'ok') throw new Error('expected readable activity');
    expect(activity.counts).toEqual({ ...ZERO, ...D01_COUNTS });
    expect(activity.impact).toMatchObject({
      evaluationPoint: 'turn_end', unit: 'turn', configuredStart: 'block', effectiveAction: null,
      restriction: { reason: 'incompatible_enforcement', allowedStarts: ['observe', 'pushback'] },
      blockDecisions: 59, confirmedBlocks: 0, hostBlockConfirmation: null, pushbackAttempts: 0, behaviorChange: 'unknown', nextAction: 'review_enforcement',
    });

    // 59 + 55 + 32 = 146, and none of the 59 is a block.
    expect(activity.counts.blocked).toBe(0);
    expect(impactSentence(parsed!.entries[0]!)).toEqual({ key: 'pages.rulePolicy.impact.turnEndUnexecutable', params: { count: 59 } });
    expect(distributionRef(activity.impact)).toEqual({
      key: 'pages.rulePolicy.impact.distribution.turn',
      params: { evaluated: 146, decisions: 59, notTriggered: 55, undecidable: 32 },
    });
    expect(badgeKind(parsed!.entries[0]!)).toBe('live_restricted');
  });

  it('D01: the anomaly comes first on Today, as something that cannot act, not as 59 blocks', () => {
    const anomaly: UiRuleActivityEntry = { ...d01, activationId: 'anomaly' };
    const others = summary([
      entry({ activationId: 'healthy', checked: 4, counts: { followed: 3, reminded: 1 } }),
      anomaly,
    ]);
    expect(glanceKind(others)).toBe('attention');
    expect(glanceTotals(others)).toMatchObject({ restrictedRuleCount: 1, runningRuleCount: 2, blocked: 0, unexecutable: 59, checked: 150 });
    expect(restrictedEntries(others).map((restricted) => restricted.activationId)).toEqual(['anomaly']);
    // A rule that is restricted but checked nothing still comes first.
    expect(glanceKind(summary([entry({ impact: { restriction: { reason: 'host_capability_unavailable', allowedStarts: ['observe', 'block'] } } })]))).toBe('attention');
    // A shadow rule does not act by design: its level is not a protection gap and it does not take Today over.
    const shadowRestricted = entry({ mode: 'shadow', impact: { restriction: { reason: 'incompatible_enforcement', allowedStarts: ['observe'] } } });
    expect(glanceKind(summary([entry({ checked: 2, counts: { followed: 2 } }), shadowRestricted]))).toBe('normal');
    expect(glanceTotals(summary([shadowRestricted]))).toMatchObject({ restrictedRuleCount: 0, runningRuleCount: 1 });
  });

  it('restrictedEntries: running live rules only, readable verdicts only, newest activity first', () => {
    const restricted = { reason: 'incompatible_enforcement', allowedStarts: ['observe'] };
    const list = restrictedEntries(summary([
      entry({ activationId: 'older', impact: { restriction: restricted }, activity: { status: 'ok', checkedCount: 0, counts: ZERO, latestAt: '2026-12-19T00:00:00.000Z', moments: [], impact: impactOf({ restriction: restricted }) } }),
      entry({ activationId: 'newer', impact: { restriction: restricted }, activity: { status: 'ok', checkedCount: 0, counts: ZERO, latestAt: '2026-12-20T00:00:00.000Z', moments: [], impact: impactOf({ restriction: restricted }) } }),
      entry({ activationId: 'shadow', mode: 'shadow', impact: { restriction: restricted } }),
      entry({ activationId: 'stopped', runningState: { state: 'not_running', reason: 'r' }, impact: { restriction: restricted } }),
      entry({ activationId: 'unreadable', activity: { status: 'unavailable', reason: 'x' } }),
      entry({ activationId: 'fine' }),
    ]));
    expect(list.map((item) => item.activationId)).toEqual(['newer', 'older']);
  });

  describe('impactSentence', () => {
    const RESTRICTED_TOOL_CALL = { evaluationPoint: 'tool_call' as const, restriction: { reason: 'host_capability_unavailable', allowedStarts: ['observe', 'block'] } };
    const cases: Array<[string, UiRuleActivityEntry, string]> = [
      ['a rule judged after the turn and approved at block, with verdicts', d01, 'pages.rulePolicy.impact.turnEndUnexecutable'],
      ['a rule judged after the turn and approved at remind', entry({ enforcement: { start: 'remind', escalateAfterReminders: null, waiverQuota: 0 }, impact: { evaluationPoint: 'turn_end', restriction: { reason: 'incompatible_enforcement', allowedStarts: ['observe'] } } }), 'pages.rulePolicy.impact.restricted.incompatible_enforcement'],
      ['a tool-call rule on a host with no reminder channel', entry({ impact: RESTRICTED_TOOL_CALL }), 'pages.rulePolicy.impact.restricted.host_capability_unavailable'],
      ['a rule mixing two check points', entry({ impact: { evaluationPoint: 'mixed', unit: 'unknown', restriction: { reason: 'policy_kind_not_evaluable', allowedStarts: [] } } }), 'pages.rulePolicy.impact.restricted.policy_kind_not_evaluable'],
      ['a reason the page has no sentence for', entry({ impact: { restriction: { reason: 'policy_artifact_unreadable', allowedStarts: [] } } }), 'pages.rulePolicy.impact.restricted.unknown'],
      ['a shadow rule whose level cannot act (it does not act by design)', entry({ mode: 'shadow', impact: { evaluationPoint: 'turn_end', restriction: { reason: 'incompatible_enforcement', allowedStarts: ['observe'] } } }), 'pages.rulePolicy.impact.turnEndShadow'],
      ['a live rule judged after the turn', entry({ enforcement: { start: 'pushback', escalateAfterReminders: null, waiverQuota: 0 }, impact: { evaluationPoint: 'turn_end' } }), 'pages.rulePolicy.impact.turnEnd'],
      ['a shadow rule judged after the turn', entry({ mode: 'shadow', enforcement: { start: 'pushback', escalateAfterReminders: null, waiverQuota: 0 }, impact: { evaluationPoint: 'turn_end' } }), 'pages.rulePolicy.impact.turnEndShadow'],
      ['a live rule judged after the turn, with a request that has no recorded send', entry({ enforcement: { start: 'pushback', escalateAfterReminders: null, waiverQuota: 0 }, counts: { pushback_undelivered: 1 }, impact: { evaluationPoint: 'turn_end' } }), 'pages.rulePolicy.impact.turnEndUndelivered'],
      ['a live tool-call rule', entry(), 'pages.rulePolicy.impact.toolCall'],
      ['a shadow tool-call rule', entry({ mode: 'shadow' }), 'pages.rulePolicy.impact.toolCallShadow'],
    ];

    it.each(cases)('picks the sentence for %s', (_name, item, key) => {
      expect(impactSentence(item)?.key).toBe(key);
      expect(impactSentence(entry({ activity: { status: 'unavailable', reason: 'x' } }))).toBeNull();
    });

    it('counts follow-up requests and block verdicts, never stopped actions', () => {
      const live = entry({ enforcement: { start: 'pushback', escalateAfterReminders: null, waiverQuota: 0 }, counts: { pushback_requested: 2, pushback_undelivered: 1, followed: 3 }, impact: { evaluationPoint: 'turn_end' } });
      expect(impactSentence(live)).toEqual({ key: 'pages.rulePolicy.impact.turnEndUndelivered', params: { requested: 2, undelivered: 1 } });
      // Every request has a recorded send: the sentence does not add "and 0 more were not sent".
      const sent = entry({ enforcement: { start: 'pushback', escalateAfterReminders: null, waiverQuota: 0 }, counts: { pushback_requested: 4 }, impact: { evaluationPoint: 'turn_end' } });
      const sentence = impactSentence(sent);
      if (sentence === null) throw new Error('expected a sentence');
      expect(sentence).toEqual({ key: 'pages.rulePolicy.impact.turnEnd', params: { requested: 4 } });
      const zhText = translate(zhCN);
      expect(zhText(sentence.key, { ...sentence.params })).not.toMatch(/没能发出|没有发出/);
      expect(zhText('pages.rulePolicy.impact.turnEndUndelivered', { requested: 4, undelivered: 1 })).toBe('回复结束后检查：过去 7 天已要求补做 4 次，另有 1 次没有发出的记录。智能体随后有没有补做、下次会不会主动做到，目前没有结论。');
      expect(impactSentence(entry({ checked: 5, counts: { blocked: 4 } }))).toEqual({ key: 'pages.rulePolicy.impact.toolCall', params: { count: 4 } });
      // The split names block verdicts, non-triggers and undecidable verdicts and nothing else. A rule
      // that also asked for follow-ups or was already satisfied has more kinds of verdict, so the
      // sentence would not add up (6 checks, three zeros): it is withheld, not shown short.
      expect(distributionRef(live.activity.status === 'ok' ? live.activity.impact : impactOf())).toBeNull();
      expect(distributionRef({ ...impactOf(), unit: 'unknown' }).key).toBe('pages.rulePolicy.impact.distribution.unknown');
      expect(distributionRef({ ...impactOf(), unit: 'call', evaluated: 9, blockDecisions: 4, notTriggered: 3, undecidable: 2 })).toEqual({
        key: 'pages.rulePolicy.impact.distribution.call',
        params: { evaluated: 9, decisions: 4, notTriggered: 3, undecidable: 2 },
      });
    });

    const translate = (locale: unknown) => (key: string, params: Record<string, string | number> = {}): string => {
      const template = resolveKey(locale, key);
      if (typeof template !== 'string') throw new Error(`missing ${key}`);
      return template.replace(/\{\{(\w+)\}\}/g, (_m, name: string) => String(params[name]));
    };

    it('every sentence and the split resolve in both locales, with no empty placeholder and no raw key', () => {
      for (const [, item] of cases) {
        const sentence = impactSentence(item);
        const impact = item.activity.status === 'ok' ? item.activity.impact : null;
        if (sentence === null || impact === null) throw new Error('expected a sentence');
        for (const locale of [zhCN, en]) {
          for (const ref of [sentence, distributionRef(impact)]) {
            if (ref === null) continue;
            const text = translate(locale)(ref.key, { ...ref.params });
            expect(text, ref.key).not.toMatch(/\{\{|\bundefined\b/);
          }
        }
      }
      for (const unit of ['call', 'turn', 'unknown']) expectKeyInBothLocales(`pages.rulePolicy.impact.distribution.${unit}`);
    });

    it('the zh-CN sentences never say a verdict was stopped, or that the agent changed', () => {
      const zh = translate(zhCN);
      for (const [, item] of cases) {
        const sentence = impactSentence(item);
        if (sentence === null) continue;
        const text = zh(sentence.key, { ...sentence.params });
        // A verdict "calls for" a block; whether one happened is stated as unknown, or not at all.
        expect(text).not.toMatch(/被拦下|拦下了|已拦截|拦截了\d|成功拦截/);
      }
      const live = entry({ enforcement: { start: 'pushback', escalateAfterReminders: null, waiverQuota: 0 }, counts: { pushback_requested: 2 }, impact: { evaluationPoint: 'turn_end' } });
      const sentence = impactSentence(live);
      if (sentence === null) throw new Error('expected a sentence');
      expect(zh(sentence.key, { ...sentence.params })).toContain('目前没有结论');
      expect(zh('pages.rulePolicy.impact.turnEndUnexecutable', { count: 59 })).toBe('59 次在回复结束后判定需要拦截。回复已经发出，当前设置拦不下，也没有发起补做。');
    });
  });

  describe('parseImpact refuses what contradicts itself', () => {
    const wireImpact = (overrides: Record<string, unknown>): Record<string, unknown> => ({ ...impactOf(), ...overrides });

    it.each([
      ['an action other than the configured level while unrestricted', { effectiveAction: 'block' }],
      ['an action while restricted', { restriction: { reason: 'incompatible_enforcement', allowedStarts: ['observe'] }, nextAction: 'review_enforcement', effectiveAction: 'observe' }],
      ['no action while unrestricted', { effectiveAction: null }],
      ['a next action without a restriction', { nextAction: 'review_enforcement' }],
      ['a restriction without a next action', { restriction: { reason: 'incompatible_enforcement', allowedStarts: ['observe'] }, effectiveAction: null }],
      ['a measured behaviour change', { behaviorChange: 'improved' }],
      ['a confirmed block count', { confirmedBlocks: 3 }],
      ['a host block confirmation', { hostBlockConfirmation: 'confirmed' }],
      ['a negative count', { evaluated: -1 }],
      ['a missing count', { blockDecisions: undefined }],
      ['an unknown evaluation point', { evaluationPoint: 'sometimes' }],
      ['an unknown unit', { unit: 'parsecs' }],
      ['a restriction reason made of prose', { restriction: { reason: 'the host cannot remind here', allowedStarts: ['observe'] }, nextAction: 'review_enforcement', effectiveAction: null }],
      ['a restriction reason shaped like a path', { restriction: { reason: 'c:/users/owner/workspace', allowedStarts: ['observe'] }, nextAction: 'review_enforcement', effectiveAction: null }],
      ['an allowed level written twice', { restriction: { reason: 'incompatible_enforcement', allowedStarts: ['observe', 'observe'] }, nextAction: 'review_enforcement', effectiveAction: null }],
      ['an unknown allowed level', { restriction: { reason: 'incompatible_enforcement', allowedStarts: ['observe', 'block_hard'] }, nextAction: 'review_enforcement', effectiveAction: null }],
      ['a host name that is not a machine name', { hosts: ['D:\\Code\\principles'] }],
      ['a next action the page does not know', { restriction: { reason: 'incompatible_enforcement', allowedStarts: ['observe'] }, nextAction: 'delete_rule', effectiveAction: null }],
      ['no impact at all', undefined],
    ])('%s makes the rule unreadable, never a number', (_name, overrides) => {
      const impact = overrides === undefined ? undefined : wireImpact(overrides);
      // The digest agrees with the impact's count of verdicts (none), so the override is the only defect.
      const parsed = parseRuleActivitySummary(rawSummary({ entries: [rawEntry({ activity: { status: 'ok', checkedCount: 0, digest: { counts: { ...ZERO }, latestAt: null, moments: [] }, impact } })] }));
      // As with unreadable counts: the rule stays listed, its activity reads as unavailable, and no count survives.
      expect(parsed?.entries).toHaveLength(1);
      expect(parsed?.entries[0]?.activity).toEqual({ status: 'unavailable', reason: 'malformed_activity' });
      expect(parsed?.unavailable).toEqual([]);
      expect(parsed === null ? 'unreadable' : glanceKind(parsed)).toBe('unreadable');
    });

    it('an impact that disagrees with its digest is not a reading of that rule', () => {
      const parsed = parseRuleActivitySummary(rawSummary({
        entries: [rawEntry({ activity: { status: 'ok', checkedCount: 5, digest: { counts: { ...ZERO, followed: 5 }, latestAt: null, moments: [] }, impact: impactOf({ counts: { ...ZERO, followed: 4 } }) } })],
      }));
      expect(parsed?.entries[0]?.activity).toEqual({ status: 'unavailable', reason: 'malformed_activity' });
      expect(parsed?.unavailable).toEqual([]);
    });

    it('accepts null where the server omits a field that does not apply', () => {
      const counts = { ...ZERO, followed: 5 };
      const parsed = parseRuleActivitySummary(rawSummary({
        entries: [rawEntry({ activity: { status: 'ok', checkedCount: 5, digest: { counts, latestAt: null, moments: [] }, impact: wireImpact({ ...impactOf({ counts }), confirmedBlocks: null, hostBlockConfirmation: null }) } })],
      }));
      const activity = parsed?.entries[0]?.activity;
      expect(activity?.status).toBe('ok');
      expect(activity?.status === 'ok' ? activity.impact.confirmedBlocks : 'x').toBeNull();
      expect(activity?.status === 'ok' ? activity.impact.hostBlockConfirmation : 'x').toBeNull();
    });
  });

  describe('the rest of the response', () => {
    it('the fourth level (pushback) is read, and an escalation count on it is refused', () => {
      const pushback = parseRuleActivitySummary(rawSummary({ entries: [rawEntry({ enforcement: { start: 'pushback', escalateAfterReminders: null, waiverQuota: 0 } })] }));
      expect(pushback?.entries[0]?.enforcement).toEqual({ start: 'pushback', escalateAfterReminders: null, waiverQuota: 0 });
      expect(parseRuleActivitySummary(rawSummary({ entries: [rawEntry({ enforcement: { start: 'pushback', escalateAfterReminders: 2, waiverQuota: 0 } })] }))?.entries).toEqual([]);
      expect(badgeKind(entry({ enforcement: { start: 'pushback', escalateAfterReminders: null, waiverQuota: 0 } }))).toBe('live_pushback');
    });

    it.each([
      ['absent', undefined, null],
      ['null', null, null],
      ['an ISO string', '2026-12-14T08:00:00.000Z', '2026-12-14T08:00:00.000Z'],
      ['a number', 7, 'unreadable'],
      ['an empty string', '', 'unreadable'],
    ])('windowSince %s', (_name, value, expected) => {
      const raw = rawSummary();
      if (value === undefined) delete raw.windowSince; else raw.windowSince = value;
      const parsed = parseRuleActivitySummary(raw);
      expect(parsed === null ? 'unreadable' : parsed.windowSince, _name).toBe(expected);
    });

    it('carries the per-host summary, and refuses the whole response when one host row is not readable', () => {
      const hosts = [{ hostKind: 'openclaw', ruleCount: 3, restrictedCount: 1 }, { hostKind: 'codex', ruleCount: 1, restrictedCount: 0 }];
      expect(parseRuleActivitySummary(rawSummary({ hosts }))?.hosts).toEqual(hosts);
      expect(parseRuleActivitySummary(rawSummary({ hosts: 'openclaw' }))).toBeNull();
      expect(parseRuleActivitySummary(rawSummary({ hosts: [{ hostKind: 'openclaw', ruleCount: 1, restrictedCount: 2 }] }))).toBeNull();
      expect(parseRuleActivitySummary(rawSummary({ hosts: [{ hostKind: 'C:\\', ruleCount: 1, restrictedCount: 0 }] }))).toBeNull();
    });
  });
});

describe('badgeKind', () => {
  const starts: UiEnforcement['start'][] = ['observe', 'remind', 'block', 'pushback'];
  const mapping: Record<UiEnforcement['start'], BadgeKind> = { observe: 'live_observe', remind: 'live_remind', block: 'live_block', pushback: 'live_pushback' };

  it.each(starts)('maps a running live rule with start %s', (start) => {
    const enforcement: UiEnforcement = { start, escalateAfterReminders: null, waiverQuota: 0 };
    expect(badgeKind(entry({ enforcement }))).toBe(mapping[start]);
  });

  it.each(starts)('maps a running shadow rule with start %s to shadow', (start) => {
    const enforcement: UiEnforcement = { start, escalateAfterReminders: null, waiverQuota: 0 };
    expect(badgeKind(entry({ mode: 'shadow', enforcement }))).toBe('shadow');
  });

  it.each(starts)('a level that cannot act is never badged as what it was approved as (start %s)', (start) => {
    const enforcement: UiEnforcement = { start, escalateAfterReminders: null, waiverQuota: 0 };
    const restricted = entry({ enforcement, impact: { restriction: { reason: 'incompatible_enforcement', allowedStarts: ['observe'] } } });
    expect(badgeKind(restricted)).toBe('live_restricted');
    // A shadow rule is not running as a protection at all, so it keeps the shadow badge.
    expect(badgeKind({ ...restricted, mode: 'shadow' })).toBe('shadow');
  });

  it.each(starts.flatMap((start) => (['live', 'shadow'] as const).map((mode) => [start, mode] as const)))(
    'running state wins: not_running and unknown never read as running (start %s, mode %s)',
    (start, mode) => {
      const enforcement: UiEnforcement = { start, escalateAfterReminders: null, waiverQuota: 0 };
      expect(badgeKind(entry({ mode, enforcement, runningState: { state: 'not_running', reason: 'r' } }))).toBe('not_running');
      const unknown = badgeKind(entry({ mode, enforcement, runningState: { state: 'unknown', reason: 'r' } }));
      expect(unknown).toBe('unknown');
      expect(unknown.startsWith('live_')).toBe(false);
    },
  );

  it('has a label key in both locales for every badge kind', () => {
    const kinds: BadgeKind[] = ['live_observe', 'live_remind', 'live_block', 'live_pushback', 'live_restricted', 'shadow', 'not_running', 'unknown'];
    for (const kind of kinds) expectKeyInBothLocales(badgeLabelKey(kind));
  });

  it('no badge claims a block happens', () => {
    const zh = String(resolveKey(zhCN, badgeLabelKey('live_block')));
    expect(zh).not.toMatch(/会拦下/);
    expect(zh).toBe('运行中 · 会请求拦截');
  });
});

describe('enforcement sentence', () => {
  const cases: UiEnforcement[] = [
    { start: 'observe', escalateAfterReminders: null, waiverQuota: 0 },
    { start: 'block', escalateAfterReminders: null, waiverQuota: 3 },
    { start: 'remind', escalateAfterReminders: null, waiverQuota: 0 },
    { start: 'remind', escalateAfterReminders: 3, waiverQuota: 2 },
  ];

  function refsOf(enforcement: UiEnforcement): I18nRef[] {
    const { key, parts } = enforcementSentenceKey(enforcement);
    return [{ key, params: {} }, parts.start, parts.waiver, ...(parts.escalation === null ? [] : [parts.escalation])];
  }

  it('uses withoutEscalation unless the start is remind', () => {
    expect(enforcementSentenceKey(cases[0]!).key).toBe('pages.rulePolicy.enforcementSentence.withoutEscalation');
    expect(enforcementSentenceKey(cases[0]!).parts.escalation).toBeNull();
    expect(enforcementSentenceKey(cases[1]!).key).toBe('pages.rulePolicy.enforcementSentence.withoutEscalation');
    expect(enforcementSentenceKey(cases[2]!).parts.escalation?.key).toBe('pages.rulePolicy.enforcementSentence.escalation.never');
    expect(enforcementSentenceKey(cases[3]!)).toMatchObject({
      key: 'pages.rulePolicy.enforcementSentence.withEscalation',
      parts: { escalation: { params: { count: 3 } }, waiver: { key: 'pages.rulePolicy.enforcementSentence.waiver.count', params: { count: 2 } } },
    });
    expect(enforcementSentenceKey(cases[0]!).parts.waiver.key).toBe('pages.rulePolicy.enforcementSentence.waiver.none');
  });

  it.each(cases)('every returned key resolves in both locales (%j)', (enforcement) => {
    for (const ref of refsOf(enforcement)) expectKeyInBothLocales(ref.key);
  });

  it('composes a sentence through a translate function using the locale templates', () => {
    const translate = (locale: unknown) => (key: string, params: Record<string, string | number> = {}): string => {
      const template = resolveKey(locale, key);
      if (typeof template !== 'string') throw new Error(`missing ${key}`);
      return template.replace(/\{\{(\w+)\}\}/g, (_m, name: string) => String(params[name]));
    };
    for (const locale of [zhCN, en]) {
      for (const enforcement of cases) {
        const sentence = renderEnforcementSentence(enforcement, translate(locale));
        expect(sentence).not.toContain('{{');
        expect(sentence).not.toContain('undefined');
      }
    }
  });
});

describe('outcomeLineParts', () => {
  function allKeys(parts: ReturnType<typeof outcomeLineParts>): string[] {
    if (parts.kind === 'unavailable') return [parts.message.key];
    if (parts.kind === 'sentence') return [parts.message.key, ...parts.extras.map((ref) => ref.key)];
    return [parts.line.key, parts.separatorKey, ...parts.parts.map((ref) => ref.key)];
  }

  it('reports unavailable counts with the reason, never zeros', () => {
    const parts = outcomeLineParts(entry({ activity: { status: 'unavailable', reason: 'ledger locked' } }));
    expect(parts).toEqual({
      kind: 'unavailable',
      message: { key: 'pages.rulePolicy.overview.outcome.countsUnavailable', params: { reason: 'ledger locked' } },
    });
  });

  it('uses plain-language historyIncomplete copy for policy_metrics_history_incomplete', () => {
    const parts = outcomeLineParts(entry({ activity: { status: 'unavailable', reason: 'policy_metrics_history_incomplete' } }));
    expect(parts).toEqual({
      kind: 'unavailable',
      message: { key: 'pages.rulePolicy.overview.outcome.historyIncomplete', params: {} },
    });
  });

  it('says nothing was checked when there are no checks and no outcomes', () => {
    const parts = outcomeLineParts(entry());
    expect(parts).toMatchObject({ kind: 'sentence', message: { key: 'pages.rulePolicy.overview.outcome.noChecks' } });
    expect(outcomeLineParts(entry({ mode: 'shadow' }))).toMatchObject({ kind: 'sentence', message: { key: 'pages.rulePolicy.overview.outcome.noChecks' } });
  });

  it('live: lists non-zero outcomes and shows undelivered reminders inside the reminder count', () => {
    const parts = outcomeLineParts(entry({ checked: 12, counts: { followed: 7, reminded: 2, reminder_undelivered: 1, blocked: 1, waived: 1 } }));
    expect(parts.kind).toBe('joined');
    if (parts.kind !== 'joined') return;
    expect(parts.parts).toEqual([
      { key: 'pages.rulePolicy.overview.outcome.checked', params: { count: 12 } },
      { key: 'pages.rulePolicy.overview.outcome.live.followed', params: { count: 7 } },
      { key: 'pages.rulePolicy.overview.outcome.live.remindedWithUndelivered', params: { count: 3, undelivered: 1 } },
      { key: 'pages.rulePolicy.overview.outcome.live.blocked', params: { count: 1 } },
      { key: 'pages.rulePolicy.overview.outcome.live.waived', params: { count: 1 } },
    ]);
    expect(parts.numbers).toMatchObject({ reminded: 2, undeliveredReminders: 1, blocked: 1 });
  });

  it('live: uses the plain reminder phrase when every reminder was delivered', () => {
    const parts = outcomeLineParts(entry({ checked: 3, counts: { reminded: 2, recorded_only: 1, undecidable: 1 } }));
    if (parts.kind !== 'joined') throw new Error('expected joined');
    expect(parts.parts.map((ref) => ref.key)).toEqual([
      'pages.rulePolicy.overview.outcome.checked',
      'pages.rulePolicy.overview.outcome.live.reminded',
      'pages.rulePolicy.overview.outcome.live.recordedOnly',
      'pages.rulePolicy.overview.outcome.live.undecidable',
    ]);
  });

  it('shadow: would-remind includes undelivered, would-block is blocked, and nothing says it happened', () => {
    const parts = outcomeLineParts(entry({ mode: 'shadow', checked: 9, counts: { reminded: 1, reminder_undelivered: 2, blocked: 1, followed: 4 } }));
    if (parts.kind !== 'sentence') throw new Error('expected sentence');
    expect(parts.message).toEqual({ key: 'pages.rulePolicy.overview.outcome.shadow.line', params: { reminded: 3, blocked: 1 } });
    expect(parts.numbers).toMatchObject({ wouldRemind: 3, wouldBlock: 1 });
    expect(parts.extras).toEqual([{ key: 'pages.rulePolicy.overview.outcome.shadow.followed', params: { count: 4 } }]);
  });

  it('shadow: uses the none sentence when nothing would have been reminded or blocked', () => {
    const parts = outcomeLineParts(entry({ mode: 'shadow', checked: 5, counts: { followed: 5 } }));
    expect(parts).toMatchObject({ kind: 'sentence', message: { key: 'pages.rulePolicy.overview.outcome.shadow.none' } });
  });

  it('live: says what could not act before what was only a verdict, and never calls it a block', () => {
    const parts = outcomeLineParts(entry({
      checked: 146,
      counts: { unexecutable: 59, not_triggered: 55, undecidable: 32 },
      impact: { evaluationPoint: 'turn_end', restriction: { reason: 'incompatible_enforcement', allowedStarts: ['observe'] } },
    }));
    if (parts.kind !== 'joined') throw new Error('expected joined');
    expect(parts.parts.map((ref) => ref.key)).toEqual([
      'pages.rulePolicy.overview.outcome.checked',
      'pages.rulePolicy.overview.outcome.live.unexecutable',
      'pages.rulePolicy.overview.outcome.live.notTriggered',
      'pages.rulePolicy.overview.outcome.live.undecidable',
    ]);
    expect(parts.numbers).toMatchObject({ unexecutable: 59, blocked: 0, notTriggered: 55, undecidable: 32 });
  });

  it('live: follow-up requests that were sent and that were not are separate parts, in that order after block verdicts', () => {
    const parts = outcomeLineParts(entry({ checked: 9, counts: { blocked: 1, pushback_requested: 2, pushback_undelivered: 1, followed: 5 } }));
    if (parts.kind !== 'joined') throw new Error('expected joined');
    expect(parts.parts.map((ref) => [ref.key, ref.params])).toEqual([
      ['pages.rulePolicy.overview.outcome.checked', { count: 9 }],
      ['pages.rulePolicy.overview.outcome.live.followed', { count: 5 }],
      ['pages.rulePolicy.overview.outcome.live.blocked', { count: 1 }],
      ['pages.rulePolicy.overview.outcome.live.pushbackRequested', { count: 2 }],
      ['pages.rulePolicy.overview.outcome.live.pushbackUndelivered', { count: 1 }],
    ]);
  });

  it('every returned key exists in both locales', () => {
    const variants = [
      entry({ activity: { status: 'unavailable', reason: 'x' } }),
      entry(),
      entry({ mode: 'shadow' }),
      entry({ checked: 20, counts: { followed: 1, reminded: 1, reminder_undelivered: 1, blocked: 1, recorded_only: 1, waived: 1, undecidable: 1 } }),
      entry({ checked: 20, counts: { followed: 1, reminded: 1, blocked: 1, recorded_only: 1, waived: 1, undecidable: 1 } }),
      entry({ mode: 'shadow', checked: 20, counts: { followed: 1, reminded: 1, reminder_undelivered: 1, blocked: 1, recorded_only: 1, waived: 1, undecidable: 1 } }),
      entry({ mode: 'shadow', checked: 20, counts: { followed: 1 } }),
      entry({ checked: 30, counts: { unexecutable: 2, pushback_requested: 3, pushback_undelivered: 4, not_triggered: 5 } }),
      entry({ mode: 'shadow', checked: 30, counts: { unexecutable: 2, pushback_would_send: 3, not_triggered: 5 } }),
    ];
    for (const variant of variants) for (const key of allKeys(outcomeLineParts(variant))) expectKeyInBothLocales(key);
  });
});

describe('momentView', () => {
  const base: UiRuleActivityMoment = {
    decidedAt: '2026-12-20T10:00:00.000Z',
    category: 'reminded',
    actionLabel: 'edit a file',
    targetName: 'notes.md',
    missingSteps: [{ name: 'Read the file', recognized: true }, { name: 'act_x', recognized: false }],
  };

  it('builds the outcome key per mode and passes steps through', () => {
    const live = momentView(base, 'live');
    expect(live.outcomeKey).toBe('pages.rulePolicy.overview.moments.outcome.live.reminded');
    expect(live.timeIso).toBe(base.decidedAt);
    expect(live.steps).toEqual(base.missingSteps);
    expect(live.what).toEqual({ key: 'pages.rulePolicy.overview.moments.what.withFile', params: { action: 'edit a file', file: 'notes.md' } });
    expect(momentView(base, 'shadow').outcomeKey).toBe('pages.rulePolicy.overview.moments.outcome.shadow.reminded');
  });

  it('shortens long target names by code points without splitting a surrogate pair', () => {
    const name = '😀'.repeat(60);
    const view = momentView({ ...base, targetName: name }, 'live');
    expect(Array.from(view.targetName ?? '')).toHaveLength(41); // 40 code points + ellipsis
    expect(view.targetName).toBe(`${'😀'.repeat(40)}…`);
    expect(momentView({ ...base, targetName: 'short.ts' }, 'live').targetName).toBe('short.ts');
  });

  it('picks the matching phrase for missing action and target', () => {
    expect(momentView({ ...base, targetName: null }, 'live').what.key).toBe('pages.rulePolicy.overview.moments.what.actionOnly');
    expect(momentView({ ...base, actionLabel: null }, 'live').what.key).toBe('pages.rulePolicy.overview.moments.what.fileOnly');
    expect(momentView({ ...base, actionLabel: null, targetName: null }, 'live').what.key).toBe('pages.rulePolicy.overview.moments.what.none');
  });

  it('every moment key exists in both locales for every category, mode and phrase', () => {
    for (const mode of ['live', 'shadow'] as const) {
      for (const category of CATEGORIES) {
        expectKeyInBothLocales(momentView({ ...base, category }, mode).outcomeKey);
      }
    }
    for (const moment of [base, { ...base, targetName: null }, { ...base, actionLabel: null }, { ...base, actionLabel: null, targetName: null }]) {
      expectKeyInBothLocales(momentView(moment, 'live').what.key);
    }
  });
});

describe('notRunningReasonRef', () => {
  it('maps known codes to their sentence and unknown codes to the generic sentence with the code', () => {
    expect(notRunningReasonRef('artifact_digest_mismatch').key).toBe('pages.rulePolicy.overview.notRunningReason.artifact_digest_mismatch');
    expect(notRunningReasonRef('some_new_fault')).toEqual({
      key: 'pages.rulePolicy.overview.notRunningReason.generic',
      params: { code: 'some_new_fault' },
    });
    for (const code of ['activation_artifact_missing', 'activation_action_not_evaluable', 'activation_artifact_invalid', 'artifact_digest_mismatch', 'policy_digest_unbound', 'other']) {
      expectKeyInBothLocales(notRunningReasonRef(code).key);
    }
  });

  const NS = 'pages.rulePolicy.overview.notRunningReason';
  const LOADER_FAULTS: readonly (readonly [string, string])[] = [
    ['enforcement_missing', 'enforcement_missing: the activation has no Owner enforcement decision'],
    ['enforcement_invalid', 'enforcement_invalid: enforcement_json is not valid JSON (Unexpected token } in JSON at position 12)'],
    ['policy_artifact_invalid', 'policy_artifact_invalid: artifact content is not valid JSON (Unexpected end of JSON input)'],
    ['activation_not_eligible', 'activation_not_eligible: act-1'],
    ['catalog_version_unsupported', 'catalog_version_unsupported: artifact catalog 9 is newer than this build'],
  ];

  it.each(LOADER_FAULTS)('maps the free-text %s loader reason to its own localized sentence with no raw text', (code, reason) => {
    const ref = notRunningReasonRef(reason);
    expect(ref).toEqual({ key: `${NS}.${code}`, params: {} });
    expectKeyInBothLocales(ref.key);
    // The same sentence as the bare code: free text after the code changes nothing.
    expect(notRunningReasonRef(code)).toEqual(ref);
  });

  it('maps every policy_digest_<outcome> loader reason to the one digest sentence', () => {
    const ref = notRunningReasonRef('policy_digest_mismatch: act-1');
    expect(ref).toEqual({ key: `${NS}.policy_digest`, params: {} });
    expectKeyInBothLocales(ref.key);
    expect(notRunningReasonRef('policy_digest_missing: act-2')).toEqual(ref);
    // The exact existing code keeps its own sentence.
    expect(notRunningReasonRef('policy_digest_unbound: activation=act-1').key).toBe(`${NS}.policy_digest_unbound`);
  });

  it('shows only a short unrecognised code, never the free text after it', () => {
    const ref = notRunningReasonRef('brand_new_fault: the disk is on fire at /var/lib/pd/state.db');
    expect(ref).toEqual({ key: `${NS}.generic`, params: { code: 'brand_new_fault' } });
    expectKeyInBothLocales(ref.key);
  });

  it('uses the sentence without a code when the reason does not start with a code', () => {
    for (const reason of [
      'state.db missing',
      'Something went wrong: try again',
      'UPPER_CASE_CODE: x',
      '9starts_with_digit',
      'has space',
      '',
      '   ',
      ': leading colon',
      `a${'b'.repeat(61)}`,
    ]) {
      const ref = notRunningReasonRef(reason);
      expect(ref, reason).toEqual({ key: `${NS}.genericNoCode`, params: {} });
      expectKeyInBothLocales(ref.key);
    }
  });

  it('does not let an 8KB reason reach the params', () => {
    for (const reason of ['x'.repeat(8192), `enforcement_missing: ${'y'.repeat(8192)}`, `${'z'.repeat(8192)}: tail`]) {
      const ref = notRunningReasonRef(reason);
      expectKeyInBothLocales(ref.key);
      expect(JSON.stringify(ref.params).length).toBeLessThan(80);
    }
    expect(notRunningReasonRef(`enforcement_missing: ${'y'.repeat(8192)}`).key).toBe(`${NS}.enforcement_missing`);
    expect(notRunningReasonRef('x'.repeat(8192)).key).toBe(`${NS}.genericNoCode`);
  });

  it('keeps zh-CN and en sentences free of the raw {{reason}} and of English machine text in zh-CN', () => {
    for (const key of ['enforcement_missing', 'enforcement_invalid', 'policy_artifact_invalid', 'activation_not_eligible', 'catalog_version_unsupported', 'policy_digest', 'genericNoCode']) {
      const zh = resolveKey(zhCN, `${NS}.${key}`) as string;
      const enText = resolveKey(en, `${NS}.${key}`) as string;
      expect(zh).not.toMatch(/\{\{/);
      expect(enText).not.toMatch(/\{\{/);
      expect(zh).not.toMatch(/[A-Za-z]/);
    }
  });
});
