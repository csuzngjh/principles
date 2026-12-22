import { describe, expect, it } from 'vitest';
import en from '../../src/ui/i18n/en.json';
import zhCN from '../../src/ui/i18n/zh-CN.json';
import {
  badgeKind,
  badgeLabelKey,
  enforcementSentenceKey,
  glanceKind,
  glanceTotals,
  momentView,
  notRunningReasonRef,
  outcomeLineParts,
  parseRuleActivitySummary,
  renderEnforcementSentence,
  type BadgeKind,
  type I18nRef,
  type UiEnforcement,
  type UiOutcomeCategory,
  type UiOutcomeCounts,
  type UiRuleActivityEntry,
  type UiRuleActivityMoment,
  type UiRuleActivitySummary,
  type UiUnavailableItem,
} from '../../src/ui/pages/activation/rule-activity.js';

const ZERO: UiOutcomeCounts = {
  followed: 0, reminded: 0, reminder_undelivered: 0, blocked: 0, recorded_only: 0, waived: 0, undecidable: 0,
};
const CATEGORIES: readonly UiOutcomeCategory[] = [
  'followed', 'reminded', 'reminder_undelivered', 'blocked', 'recorded_only', 'waived', 'undecidable',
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

function entry(overrides: Partial<UiRuleActivityEntry> & { counts?: Partial<UiOutcomeCounts>; checked?: number } = {}): UiRuleActivityEntry {
  const { counts, checked, ...rest } = overrides;
  return {
    activationId: 'act-1',
    ruleId: 'rule-1',
    ruleLineageId: 'lineage-1',
    mode: 'live',
    title: 'Read before editing',
    summary: 'Read the file first.',
    enforcement: { start: 'remind', escalateAfterReminders: null, waiverQuota: 1 },
    runningState: { state: 'running' },
    activity: { status: 'ok', checkedCount: checked ?? 0, counts: { ...ZERO, ...counts }, latestAt: null, moments: [] },
    ...rest,
  };
}

function summary(entries: UiRuleActivityEntry[], unavailable: UiUnavailableItem[] = []): UiRuleActivitySummary {
  return { generatedAt: '2026-12-21T00:00:00.000Z', windowDays: 7, entries, unavailable };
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
        counts: { followed: 3, reminded: 1, reminder_undelivered: 1, blocked: 0, recorded_only: 0, waived: 0, undecidable: 0 },
        latestAt: '2026-12-20T10:00:00.000Z',
        moments: [{ decidedAt: '2026-12-20T10:00:00.000Z', category: 'reminded', actionLabel: 'edit', targetName: 'a.ts', missingSteps: [{ name: 'Read', recognized: true }] }],
      },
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

  it('drops malformed entries, moments and unavailable items individually and keeps the good ones', () => {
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
    expect(parsed?.unavailable).toEqual([
      { area: 'policies', reason: 'enforcement_missing', nextAction: 'fix', activationId: 'act-9', notRunning: true },
    ]);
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
      entries: [rawEntry({ activity: { status: 'ok', checkedCount: 4, digest: { counts, latestAt: null, moments: [] } } })],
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
      entries: [rawEntry({ activity: { status: 'ok', checkedCount: 4, digest: { counts, latestAt: null, moments: [] } } })],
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
      generatedAt: '2026-12-21T00:00:00.000Z', windowDays: 7, entries: [], unavailable: [],
    });

    // Required fields supplied only through the prototype chain must not count.
    const inheritedEntry = Object.create(rawEntry());
    const inheritedCounts = Object.create({ ...ZERO });
    const parsed = parseRuleActivitySummary(rawSummary({
      entries: [
        inheritedEntry,
        rawEntry({ activity: { status: 'ok', checkedCount: 1, digest: { counts: inheritedCounts, latestAt: null, moments: [] } } }),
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
      wouldRemind: 1 + 2, // shadow reminded + reminder_undelivered
      wouldBlock: 0,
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

describe('badgeKind', () => {
  const starts: UiEnforcement['start'][] = ['observe', 'remind', 'block'];
  const mapping: Record<UiEnforcement['start'], BadgeKind> = { observe: 'live_observe', remind: 'live_remind', block: 'live_block' };

  it.each(starts)('maps a running live rule with start %s', (start) => {
    const enforcement: UiEnforcement = { start, escalateAfterReminders: null, waiverQuota: 0 };
    expect(badgeKind(entry({ enforcement }))).toBe(mapping[start]);
  });

  it.each(starts)('maps a running shadow rule with start %s to shadow', (start) => {
    const enforcement: UiEnforcement = { start, escalateAfterReminders: null, waiverQuota: 0 };
    expect(badgeKind(entry({ mode: 'shadow', enforcement }))).toBe('shadow');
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
    const kinds: BadgeKind[] = ['live_observe', 'live_remind', 'live_block', 'shadow', 'not_running', 'unknown'];
    for (const kind of kinds) expectKeyInBothLocales(badgeLabelKey(kind));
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

  it('every returned key exists in both locales', () => {
    const variants = [
      entry({ activity: { status: 'unavailable', reason: 'x' } }),
      entry(),
      entry({ mode: 'shadow' }),
      entry({ checked: 20, counts: { followed: 1, reminded: 1, reminder_undelivered: 1, blocked: 1, recorded_only: 1, waived: 1, undecidable: 1 } }),
      entry({ checked: 20, counts: { followed: 1, reminded: 1, blocked: 1, recorded_only: 1, waived: 1, undecidable: 1 } }),
      entry({ mode: 'shadow', checked: 20, counts: { followed: 1, reminded: 1, reminder_undelivered: 1, blocked: 1, recorded_only: 1, waived: 1, undecidable: 1 } }),
      entry({ mode: 'shadow', checked: 20, counts: { followed: 1 } }),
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
