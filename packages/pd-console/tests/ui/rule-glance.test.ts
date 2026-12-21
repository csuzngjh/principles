// @vitest-environment jsdom
/**
 * Rule_Glance component tests (rule-policy-owner-visibility, Requirement 3.1-3.6).
 *
 * The sentences are asserted against the REAL zh-CN locale file, rendered
 * through a real i18next instance, so a missing key, a wrong placeholder or a
 * reworded sentence fails here instead of reaching the Owner as a raw key.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { act, cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

const api = vi.hoisted(() => ({ impl: undefined as undefined | ((...args: unknown[]) => unknown) }));

// A getter, so a test can make the function missing or throwing per case.
vi.mock('../../src/ui/api.js', () => ({
  get fetchRuleActivitySummary() {
    return api.impl;
  },
}));

vi.mock('react-i18next', async () => {
  const { createInstance } = await import('i18next');
  const zh = (await import('../../src/ui/i18n/zh-CN.json')).default;
  const instance = createInstance();
  await instance.init({
    lng: 'zh-CN',
    resources: { 'zh-CN': { translation: zh } },
    interpolation: { escapeValue: false },
  });
  // One stable `t`, as the real hook provides.
  const t = instance.t.bind(instance);
  return { useTranslation: () => ({ t, i18n: instance }) };
});

import { RuleGlance } from '../../src/ui/pages/today/RuleGlance.js';

// ─── Fixtures: the raw JSON shape the activity endpoint returns ─────────────

type Counts = Record<
  'followed' | 'reminded' | 'reminder_undelivered' | 'blocked' | 'recorded_only' | 'waived' | 'undecidable',
  number
>;

function counts(partial: Partial<Counts> = {}): Counts {
  return {
    followed: 0, reminded: 0, reminder_undelivered: 0, blocked: 0, recorded_only: 0, waived: 0, undecidable: 0,
    ...partial,
  };
}

interface EntryOptions {
  id: string;
  mode?: 'live' | 'shadow';
  running?: Record<string, unknown>;
  checked?: number;
  counts?: Partial<Counts>;
  activity?: Record<string, unknown>;
}

function entry(options: EntryOptions): Record<string, unknown> {
  return {
    activationId: `act-${options.id}`,
    ruleId: `rule-${options.id}`,
    ruleLineageId: `lineage-${options.id}`,
    mode: options.mode ?? 'live',
    title: `规则 ${options.id}`,
    summary: `摘要 ${options.id}`,
    enforcement: { start: 'remind', escalateAfterReminders: null, waiverQuota: 0 },
    runningState: options.running ?? { state: 'running' },
    activity: options.activity ?? {
      status: 'ok',
      checkedCount: options.checked ?? 0,
      digest: { counts: counts(options.counts), latestAt: null, moments: [] },
    },
  };
}

function summary(entries: unknown[], unavailable: unknown[] = []): Record<string, unknown> {
  return { generatedAt: '2026-12-21T08:00:00.000Z', windowDays: 7, entries, unavailable };
}

const ok = (data: unknown) => ({ success: true, data });
const notRunningItem = (notRunning?: boolean) => ({
  area: 'rule-policy',
  reason: 'enforcement_missing',
  nextAction: '打开激活页',
  activationId: 'act-fault',
  ...(notRunning === undefined ? {} : { notRunning }),
});

const UNREADABLE = '规则状态暂时读不到。';

async function settle(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function renderGlance(): Promise<void> {
  render(createElement(MemoryRouter, null, createElement(RuleGlance)));
  await settle();
}

function sentence(): string {
  return screen.getByTestId('rule-glance-sentence').textContent ?? '';
}

function serve(response: unknown): void {
  api.impl = vi.fn(async () => response);
}

beforeEach(() => {
  api.impl = undefined;
});
afterEach(cleanup);

// ─── 3.1 ────────────────────────────────────────────────────────────────────

describe('Rule_Glance 3.1: one sentence with the totals', () => {
  it('states rule count, checked, followed, reminded and blocked from live and shadow entries', async () => {
    serve(ok(summary([
      entry({ id: 'live', mode: 'live', checked: 10, counts: { followed: 4, reminded: 3, blocked: 2, recorded_only: 1 } }),
      // Shadow reminders (9) and blocks (8) never interrupted the agent.
      entry({ id: 'shadow', mode: 'shadow', checked: 7, counts: { followed: 1, reminded: 9, blocked: 8 } }),
    ])));
    await renderGlance();

    expect(sentence()).toBe(
      '过去 7 天，2 条规则检查了智能体 17 次操作：5 次智能体表示已先做到要求，3 次被提醒，2 次被拦下。',
    );
    expect(screen.queryByTestId('rule-glance-not-running')).toBeNull();
  });

  it('does not let a shadow-only rule inflate reminded or blocked', async () => {
    serve(ok(summary([
      entry({ id: 'shadow', mode: 'shadow', checked: 6, counts: { followed: 2, reminded: 3, reminder_undelivered: 1, blocked: 4 } }),
    ])));
    await renderGlance();

    expect(sentence()).toBe(
      '过去 7 天，1 条规则检查了智能体 6 次操作：2 次智能体表示已先做到要求，0 次被提醒，0 次被拦下。',
    );
  });

  it('counts only delivered reminders as reminded for a live rule', async () => {
    serve(ok(summary([
      entry({ id: 'live', checked: 5, counts: { reminded: 2, reminder_undelivered: 3 } }),
    ])));
    await renderGlance();

    expect(sentence()).toContain('2 次被提醒');
  });

  it('puts the totals of several live rules together', async () => {
    serve(ok(summary([
      entry({ id: 'a', checked: 3, counts: { followed: 1, reminded: 1, blocked: 1 } }),
      entry({ id: 'b', checked: 4, counts: { followed: 2, reminded: 1, blocked: 1 } }),
    ])));
    await renderGlance();

    expect(sentence()).toBe(
      '过去 7 天，2 条规则检查了智能体 7 次操作：3 次智能体表示已先做到要求，2 次被提醒，2 次被拦下。',
    );
  });
});

// ─── 3.2 ────────────────────────────────────────────────────────────────────

describe('Rule_Glance 3.2: nothing to say, nothing rendered', () => {
  it('renders nothing for no entries and no unavailable items', async () => {
    serve(ok(summary([])));
    await renderGlance();

    expect(screen.queryByTestId('rule-glance')).toBeNull();
    expect(screen.queryByTestId('rule-glance-sentence')).toBeNull();
    expect(screen.queryByTestId('rule-glance-link')).toBeNull();
    expect(document.body.textContent).toBe('');
  });

  it('renders nothing while the request is still pending', async () => {
    api.impl = vi.fn(() => new Promise(() => undefined));
    await renderGlance();
    await settle();

    expect(api.impl).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('rule-glance')).toBeNull();
    expect(document.body.textContent).toBe('');
  });

  it('still renders (as unreadable) when there are no entries but one unavailable item', async () => {
    serve(ok(summary([], [{ area: 'rule-policy', reason: 'state.db missing', nextAction: '先初始化工作区' }])));
    await renderGlance();

    expect(sentence()).toBe(UNREADABLE);
    expect(screen.queryByTestId('rule-glance-not-running')).toBeNull();
  });
});

// ─── 3.3 ────────────────────────────────────────────────────────────────────

describe('Rule_Glance 3.3: every readable entry checked nothing', () => {
  it('states the rules are running and have not met an action to check', async () => {
    serve(ok(summary([
      entry({ id: 'live', mode: 'live', checked: 0 }),
      entry({ id: 'shadow', mode: 'shadow', checked: 0 }),
    ])));
    await renderGlance();

    expect(sentence()).toBe('2 条规则在运行，过去 7 天还没遇到需要检查的操作。');
  });

  it('does not use the all-zero sentence when any readable entry checked something', async () => {
    serve(ok(summary([entry({ id: 'a', checked: 0 }), entry({ id: 'b', checked: 1, counts: { followed: 1 } })])));
    await renderGlance();

    expect(sentence()).not.toContain('还没遇到');
    expect(sentence()).toContain('检查了智能体 1 次操作');
  });
});

// ─── 3.4 ────────────────────────────────────────────────────────────────────

describe('Rule_Glance 3.4: how many rules are not running', () => {
  it('adds a not-running sentence for a not_running entry', async () => {
    serve(ok(summary([
      entry({ id: 'ok', checked: 2, counts: { followed: 2 } }),
      entry({ id: 'off', running: { state: 'not_running', reason: 'artifact_digest_mismatch' }, checked: 0 }),
    ])));
    await renderGlance();

    expect(screen.getByTestId('rule-glance-not-running').textContent).toBe('有 1 条规则没在运行。');
    // The not-running rule checked nothing, so it is not one of "N 条规则".
    expect(sentence()).toBe(
      '过去 7 天，1 条规则检查了智能体 2 次操作：2 次智能体表示已先做到要求，0 次被提醒，0 次被拦下。',
    );
  });

  it('counts an unavailable item marked notRunning', async () => {
    serve(ok(summary(
      [entry({ id: 'ok', checked: 2, counts: { followed: 2 } })],
      [notRunningItem(true)],
    )));
    await renderGlance();

    expect(screen.getByTestId('rule-glance-not-running').textContent).toBe('有 1 条规则没在运行。');
    // The loader-fault item is not a running rule either.
    expect(sentence()).toContain('过去 7 天，1 条规则检查了');
  });

  it('counts a not_running entry and a notRunning item together as 2', async () => {
    serve(ok(summary(
      [
        entry({ id: 'ok', checked: 2, counts: { followed: 2 } }),
        entry({ id: 'off', running: { state: 'not_running', reason: 'activation_artifact_missing' }, checked: 0 }),
      ],
      [notRunningItem(true)],
    )));
    await renderGlance();

    expect(screen.getByTestId('rule-glance-not-running').textContent).toBe('有 2 条规则没在运行。');
    expect(sentence()).toContain('过去 7 天，1 条规则检查了');
  });

  it('counts only the running rules in the sentence next to the not-running sentence', async () => {
    serve(ok(summary(
      [
        entry({ id: 'a', checked: 3, counts: { followed: 3 } }),
        entry({ id: 'b', mode: 'shadow', checked: 2, counts: { followed: 2 } }),
        entry({ id: 'off', running: { state: 'not_running', reason: 'artifact_digest_mismatch' } }),
      ],
      [notRunningItem(true)],
    )));
    await renderGlance();

    expect(sentence()).toContain('过去 7 天，2 条规则检查了智能体 5 次操作');
    expect(sentence()).not.toContain('4 条规则');
    expect(sentence()).not.toContain('3 条规则');
    expect(screen.getByTestId('rule-glance-not-running').textContent).toBe('有 2 条规则没在运行。');
  });

  it('keeps the all-zero sentence about running rules only when another rule is not running', async () => {
    serve(ok(summary([
      entry({ id: 'live', checked: 0 }),
      entry({ id: 'off', running: { state: 'not_running', reason: 'artifact_digest_mismatch' }, checked: 0 }),
    ])));
    await renderGlance();

    expect(sentence()).toBe('1 条规则在运行，过去 7 天还没遇到需要检查的操作。');
    expect(screen.getByTestId('rule-glance-not-running').textContent).toBe('有 1 条规则没在运行。');
  });

  it('shows only the not-running sentence and the link when no rule is running', async () => {
    serve(ok(summary(
      [
        entry({ id: 'off1', running: { state: 'not_running', reason: 'artifact_digest_mismatch' } }),
        entry({ id: 'off2', running: { state: 'not_running', reason: 'activation_artifact_missing' }, activity: { status: 'unavailable', reason: 'x' } }),
      ],
      [notRunningItem(true)],
    )));
    await renderGlance();

    expect(screen.queryByTestId('rule-glance-sentence')).toBeNull();
    expect(screen.getByTestId('rule-glance').textContent).not.toContain(UNREADABLE);
    expect(screen.getByTestId('rule-glance').textContent).not.toContain('条规则在运行');
    expect(screen.getByTestId('rule-glance').textContent).not.toContain('检查了');
    expect(screen.getByTestId('rule-glance-not-running').textContent).toBe('有 3 条规则没在运行。');
    expect(screen.getByTestId('rule-glance-link').getAttribute('href')).toBe('/activation#rule-overview');
  });

  it('shows the unreadable sentence and the not-running sentence when a running rule has unreadable counts', async () => {
    serve(ok(summary([
      entry({ id: 'live', activity: { status: 'unavailable', reason: 'ledger_read_failed' } }),
      entry({ id: 'off', running: { state: 'not_running', reason: 'artifact_digest_mismatch' } }),
    ])));
    await renderGlance();

    expect(sentence()).toBe(UNREADABLE);
    expect(sentence()).not.toMatch(/\d/);
    expect(screen.getByTestId('rule-glance-not-running').textContent).toBe('有 1 条规则没在运行。');
    expect(screen.getByTestId('rule-glance-link')).toBeTruthy();
  });

  it('does not count an unavailable item without notRunning, or one marked false', async () => {
    serve(ok(summary(
      [entry({ id: 'ok', checked: 2, counts: { followed: 2 } })],
      [notRunningItem(undefined), notRunningItem(false)],
    )));
    await renderGlance();

    expect(screen.queryByTestId('rule-glance-not-running')).toBeNull();
    expect(sentence()).toContain('检查了智能体 2 次操作');
  });

  it('does not count a running or unknown entry as not running', async () => {
    serve(ok(summary([
      entry({ id: 'unknown', running: { state: 'unknown', reason: 'boom' }, checked: 1, counts: { followed: 1 } }),
      entry({ id: 'running', checked: 1, counts: { followed: 1 } }),
    ])));
    await renderGlance();

    expect(screen.queryByTestId('rule-glance-not-running')).toBeNull();
  });
});

// ─── 3.5 ────────────────────────────────────────────────────────────────────

describe('Rule_Glance 3.5: unreadable, and never a count', () => {
  const failures: [string, () => void][] = [
    ['the request rejects', () => { api.impl = vi.fn(async () => { throw new Error('network down 503'); }); }],
    ['the response is success:false', () => serve({ success: false, error: 'boom 500' })],
    ['the response is undefined', () => serve(undefined)],
    ['the data is null', () => serve(ok(null))],
    ['the data is a string', () => serve(ok('42'))],
    ['entries is not an array', () => serve(ok({ ...summary([]), entries: 'many' }))],
    ['unavailable is missing', () => serve(ok({ generatedAt: 'x', windowDays: 7, entries: [] }))],
    ['windowDays is missing', () => serve(ok({ generatedAt: 'x', entries: [entry({ id: 'a', checked: 5 })], unavailable: [] }))],
    ['every entry has unavailable counts', () => serve(ok(summary([
      entry({ id: 'a', activity: { status: 'unavailable', reason: 'ledger_read_failed' } }),
      entry({ id: 'b', mode: 'shadow', activity: { status: 'unavailable', reason: 'ledger_read_failed' } }),
    ])))],
    ['every entry has malformed counts', () => serve(ok(summary([
      entry({ id: 'a', activity: { status: 'ok', checkedCount: 9, digest: { counts: { followed: 9 }, latestAt: null, moments: [] } } }),
      entry({ id: 'b', activity: { status: 'ok', checkedCount: -3, digest: { counts: counts(), latestAt: null, moments: [] } } }),
    ])))],
  ];

  it.each(failures)('shows only the unreadable sentence, with no digits, when %s', async (_name, arrange) => {
    arrange();
    await renderGlance();

    expect(sentence()).toBe(UNREADABLE);
    expect(sentence()).not.toMatch(/\d/);
    expect(screen.queryByTestId('rule-glance-not-running')).toBeNull();
    expect(screen.getByTestId('rule-glance').textContent).not.toMatch(/\d/);
  });

  it('shows only the not-running count when the one rule is not running and its counts are unreadable', async () => {
    serve(ok(summary([
      entry({
        id: 'off',
        running: { state: 'not_running', reason: 'artifact_digest_mismatch' },
        activity: { status: 'unavailable', reason: 'ledger_read_failed' },
      }),
    ])));
    await renderGlance();

    // Not running means nothing could have been checked: no "unreadable" counts sentence.
    expect(screen.queryByTestId('rule-glance-sentence')).toBeNull();
    expect(screen.getByTestId('rule-glance-not-running').textContent).toBe('有 1 条规则没在运行。');
  });

  it('shows only the not-running count for a loader-fault item alone', async () => {
    serve(ok(summary([], [notRunningItem(true)])));
    await renderGlance();

    expect(screen.queryByTestId('rule-glance-sentence')).toBeNull();
    expect(screen.getByTestId('rule-glance-not-running').textContent).toBe('有 1 条规则没在运行。');
  });

  it('shows the unreadable sentence for an unreadable card next to a not-running rule', async () => {
    serve(ok(summary(
      [entry({ id: 'off', running: { state: 'not_running', reason: 'artifact_digest_mismatch' } })],
      [{ area: 'rule r', reason: 'card render', nextAction: '打开激活页' }],
    )));
    await renderGlance();

    expect(sentence()).toBe(UNREADABLE);
    expect(screen.getByTestId('rule-glance-not-running').textContent).toBe('有 1 条规则没在运行。');
  });

  it('does not report zero checks when counts are unavailable', async () => {
    serve(ok(summary([entry({ id: 'a', activity: { status: 'unavailable', reason: 'ledger_read_failed' } })])));
    await renderGlance();

    expect(sentence()).not.toContain('还没遇到');
    expect(sentence()).not.toContain('0');
  });
});

// ─── 3.6 ────────────────────────────────────────────────────────────────────

describe('Rule_Glance 3.6: link to the rule overview', () => {
  const rendered: [string, () => void][] = [
    ['the normal sentence', () => serve(ok(summary([entry({ id: 'a', checked: 1, counts: { followed: 1 } })])))],
    ['the all-zero sentence', () => serve(ok(summary([entry({ id: 'a', checked: 0 })])))],
    ['the unreadable sentence (request rejected)', () => { api.impl = vi.fn(async () => { throw new Error('x'); }); }],
    ['a not-running count', () => serve(ok(summary([
      entry({ id: 'off', running: { state: 'not_running', reason: 'x' }, checked: 0 }),
    ])))],
  ];

  it.each(rendered)('links to /activation#rule-overview with %s', async (_name, arrange) => {
    arrange();
    await renderGlance();

    const link = screen.getByTestId('rule-glance-link');
    expect(link.getAttribute('href')).toBe('/activation#rule-overview');
    expect(link.textContent).toBe('看看这些规则 ›');
  });

  it('has no link when nothing is rendered', async () => {
    serve(ok(summary([])));
    await renderGlance();

    expect(screen.queryByTestId('rule-glance-link')).toBeNull();
  });
});

// ─── Defensive: the api function itself is broken ───────────────────────────

describe('Rule_Glance: a broken api function never crashes the page', () => {
  it('reads as unreadable when the api module has no such function', async () => {
    api.impl = undefined;
    await renderGlance();

    expect(sentence()).toBe(UNREADABLE);
    expect(screen.getByTestId('rule-glance').textContent).not.toMatch(/\d/);
  });

  it('reads as unreadable when the function throws synchronously', async () => {
    api.impl = vi.fn(() => { throw new Error('sync boom'); });
    await renderGlance();

    expect(sentence()).toBe(UNREADABLE);
    expect(screen.getByTestId('rule-glance').textContent).not.toMatch(/\d/);
  });

  it('ignores a response that arrives after unmount', async () => {
    let resolve: (value: unknown) => void = () => undefined;
    api.impl = vi.fn(() => new Promise((r) => { resolve = r; }));
    const view = render(createElement(MemoryRouter, null, createElement(RuleGlance)));
    view.unmount();
    await act(async () => {
      resolve(ok(summary([entry({ id: 'a', checked: 1, counts: { followed: 1 } })])));
      await Promise.resolve();
    });

    expect(screen.queryByTestId('rule-glance')).toBeNull();
  });
});
