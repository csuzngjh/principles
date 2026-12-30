// @vitest-environment jsdom
/**
 * Requirement 3.7: the Rule_Glance loads independently of the review queue.
 * A failed, slow or never-answered activity request must not change the Today
 * loading, error, empty, entry, resume or finished states.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { act, cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

const mocks = vi.hoisted(() => {
  const createdAt = new Date().toISOString();
  const record = { id: 'apr-1', artifactId: 'artifact-1', channel: 'prompt', createdAt, status: 'pending' };
  return {
    glance: { impl: undefined as undefined | (() => unknown) },
    loadReviewData: vi.fn(),
    item: {
      id: 'a:apr-1',
      kind: 'approval' as const,
      title: '一条待判断',
      createdAt,
      source: null,
      approval: {
        group: { principleId: 'principle-1', principleTitle: '一条待判断', status: 'pending', records: [record] },
        record,
      },
    },
  };
});

vi.mock('../../src/ui/api.js', async (importOriginal) => {
  const original = await importOriginal<Record<string, unknown>>();
  return {
    ...original,
    fetchAllActivations: vi.fn(async () => ({ success: true, data: { activations: [] } })),
    get fetchRuleActivitySummary() {
      return mocks.glance.impl;
    },
  };
});

vi.mock('../../src/ui/pages/review/review-data.js', () => ({
  loadReviewData: (...args: unknown[]) => mocks.loadReviewData(...args),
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
  const t = instance.t.bind(instance);
  return { useTranslation: () => ({ t, i18n: instance }) };
});

import { TodayPage } from '../../src/ui/pages/today/TodayPage.js';
import { localDateKey, writeReviewSession } from '../../src/ui/pages/review/review-session.js';
import { impactOf, withCounts } from '../helpers/rule-activity-fixture.js';

// ─── Helpers ────────────────────────────────────────────────────────────────

type StateName = 'entry' | 'resume' | 'finished' | 'empty';

const STATE_TESTID: Record<StateName, string> = {
  entry: 'today-entry',
  resume: 'today-resume',
  finished: 'today-finished',
  empty: 'today-empty',
};
const ALL_STATE_TESTIDS = [...Object.values(STATE_TESTID), 'today-error-state'];

function reviewResult(items: unknown[]) {
  return {
    items, approvalsOf: () => undefined, readFailed: false, unread: null,
    unavailable: [], statusNotices: [], fatal: null, lockedReason: null, generatedAt: new Date(),
  };
}

function arrange(state: StateName): void {
  localStorage.clear();
  const now = new Date();
  const base = { date: localDateKey(now), currentIndex: 1, skippedIds: [] as string[], lastSeenAt: now.toISOString() };
  switch (state) {
    case 'entry':
      mocks.loadReviewData.mockResolvedValue(reviewResult([mocks.item]));
      break;
    case 'resume':
      writeReviewSession({
        ...base,
        queueIds: ['a:apr-done'],
        decisions: [{ id: 'a:apr-done', action: 'approve', at: now.toISOString() }],
      });
      mocks.loadReviewData.mockResolvedValue(reviewResult([mocks.item]));
      break;
    case 'finished':
      writeReviewSession({
        ...base,
        queueIds: [mocks.item.id],
        decisions: [{ id: mocks.item.id, action: 'approve', at: now.toISOString() }],
      });
      mocks.loadReviewData.mockResolvedValue(reviewResult([mocks.item]));
      break;
    case 'empty':
      mocks.loadReviewData.mockResolvedValue(reviewResult([]));
      break;
  }
}

async function renderToday(): Promise<void> {
  render(createElement(MemoryRouter, null, createElement(TodayPage, {})));
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
}

function presentStates(): string[] {
  return ALL_STATE_TESTIDS.filter((id) => screen.queryByTestId(id) !== null);
}

/** Today's markup with the glance block taken out, to compare against a run without one. */
function todayWithoutGlance(): string {
  const clone = document.body.cloneNode(true) as HTMLElement;
  clone.querySelector('[data-testid="rule-glance"]')?.remove();
  return clone.innerHTML;
}

const goodSummary = {
  success: true,
  data: {
    generatedAt: '2026-12-21T08:00:00.000Z',
    windowDays: 7,
    unavailable: [],
    entries: [{
      activationId: 'act-1',
      ruleId: 'rule-1',
      ruleLineageId: 'lineage-1',
      mode: 'live',
      title: '规则一',
      summary: '摘要',
      enforcement: { start: 'remind', escalateAfterReminders: null, waiverQuota: 0 },
      runningState: { state: 'running' },
      activity: {
        status: 'ok',
        checkedCount: 4,
        digest: {
          counts: { ...withCounts({ followed: 2, reminded: 1, blocked: 1 }) },
          latestAt: null,
          moments: [],
        },
        impact: impactOf({ counts: { ...withCounts({ followed: 2, reminded: 1, blocked: 1 }) } }),
      },
    }],
  },
};

const emptySummary = { success: true, data: { ...goodSummary.data, entries: [] } };

const STATES: StateName[] = ['entry', 'resume', 'finished', 'empty'];

beforeEach(() => {
  mocks.loadReviewData.mockReset();
  mocks.glance.impl = undefined;
});
afterEach(cleanup);

// ─── Tests ──────────────────────────────────────────────────────────────────

describe('Today states do not depend on the Rule_Glance request (3.7)', () => {
  it.each(STATES)('(a) a rejected glance request leaves the %s state exactly as without a glance', async (state) => {
    arrange(state);
    mocks.glance.impl = vi.fn(async () => emptySummary);
    await renderToday();
    const baselineStates = presentStates();
    const baselineMarkup = todayWithoutGlance();
    expect(baselineStates).toEqual([STATE_TESTID[state]]);
    expect(screen.getByTestId('rule-glance-link')).toBeTruthy();
    cleanup();

    arrange(state);
    mocks.glance.impl = vi.fn(async () => { throw new Error('activity endpoint down'); });
    await renderToday();

    expect(presentStates()).toEqual(baselineStates);
    expect(todayWithoutGlance()).toBe(baselineMarkup);
    // The failure is the glance's own, calm sentence — not a Today error.
    expect(screen.getByTestId('rule-glance-sentence').textContent).toBe('规则状态暂时读不到。');
    expect(screen.queryByTestId('today-error-state')).toBeNull();
  });

  it.each(STATES)('(b) a glance request that never resolves leaves the %s state rendered immediately and unchanged', async (state) => {
    arrange(state);
    mocks.glance.impl = vi.fn(async () => emptySummary);
    await renderToday();
    const baselineStates = presentStates();
    const baselineMarkup = todayWithoutGlance();
    cleanup();

    arrange(state);
    mocks.glance.impl = vi.fn(() => new Promise(() => undefined));
    await renderToday();

    expect(mocks.glance.impl).toHaveBeenCalledTimes(1);
    expect(presentStates()).toEqual(baselineStates);
    expect(presentStates()).toEqual([STATE_TESTID[state]]);
    expect(todayWithoutGlance()).toBe(baselineMarkup);
    expect(screen.queryByTestId('rule-glance')).toBeNull();
  });

  it('(b) shows the Today state before a slow glance answers, then adds the glance without changing it', async () => {
    arrange('entry');
    let answer: (value: unknown) => void = () => undefined;
    mocks.glance.impl = vi.fn(() => new Promise((resolve) => { answer = resolve; }));
    await renderToday();

    expect(screen.getByTestId('today-entry')).toBeTruthy();
    expect(screen.queryByTestId('rule-glance')).toBeNull();
    const before = todayWithoutGlance();

    await act(async () => { answer(goodSummary); });

    expect(screen.getByTestId('rule-glance')).toBeTruthy();
    expect(presentStates()).toEqual(['today-entry']);
    expect(todayWithoutGlance()).toBe(before);
  });

  it('(c) a fatal review-queue failure shows today-error-state and renders no glance', async () => {
    localStorage.clear();
    mocks.loadReviewData.mockRejectedValue(new Error('review queue unreadable'));
    mocks.glance.impl = vi.fn(async () => goodSummary);
    await renderToday();

    expect(screen.getByTestId('today-error-state')).toBeTruthy();
    expect(screen.queryByTestId('rule-glance')).toBeNull();
    expect(screen.queryByTestId('rule-glance-sentence')).toBeNull();
    expect(screen.queryByTestId('rule-glance-link')).toBeNull();
    expect(mocks.glance.impl).not.toHaveBeenCalled();
  });

  it.each(STATES)('(d) renders the glance in the %s state when the summary is fine', async (state) => {
    arrange(state);
    mocks.glance.impl = vi.fn(async () => goodSummary);
    await renderToday();

    expect(presentStates()).toEqual([STATE_TESTID[state]]);
    expect(screen.getByTestId('rule-glance-sentence').textContent).toBe(
      '过去 7 天，1 条规则检查了智能体 4 次操作：2 次智能体表示已先做到要求，1 次被提醒，1 次判定应拦截（是否真的拦下未确认）。',
    );
    expect(screen.getByTestId('rule-glance-link').getAttribute('href')).toBe('/activation#rule-overview');
  });

  it('(e) a glance with only not-running rules shows the not-running sentence and leaves the Today state unchanged', async () => {
    arrange('entry');
    mocks.glance.impl = vi.fn(async () => emptySummary);
    await renderToday();
    const baselineMarkup = todayWithoutGlance();
    cleanup();
    arrange('entry');
    const notRunningOnly = {
      success: true,
      data: {
        ...goodSummary.data,
        entries: [{ ...goodSummary.data.entries[0], runningState: { state: 'not_running', reason: 'artifact_digest_mismatch' } }],
      },
    };
    mocks.glance.impl = vi.fn(async () => notRunningOnly);
    await renderToday();

    expect(presentStates()).toEqual(['today-entry']);
    expect(todayWithoutGlance()).toBe(baselineMarkup);
    expect(screen.queryByTestId('rule-glance-sentence')).toBeNull();
    expect(screen.getByTestId('rule-glance-not-running').textContent).toBe('有 1 条规则没在运行。');
    expect(screen.getByTestId('rule-glance-link').getAttribute('href')).toBe('/activation#rule-overview');
  });

  it.each([
    ['zero plus unknown', 0, 'unknown', true, false],
    ['positive plus unavailable history', 4, 'retention', true, false],
    ['positive plus loader fault', 4, 'loader', true, false],
    ['all known zero', 0, 'none', false, false],
    ['all known positive', 4, 'none', false, false],
    ['unreadable only', null, 'unknown', false, false],
    ['positive with known not running', 4, 'stopped', false, true],
  ])('reports coverage accurately: %s', async (_name, checked, other, partial, stopped) => {
    arrange('entry');
    const sample = goodSummary.data.entries[0]!;
    const entries = [];
    if (checked !== null) entries.push({
      ...sample,
      activity: {
        ...sample.activity,
        checkedCount: checked,
        digest: {
          ...sample.activity.digest,
          counts: checked === 0 ? withCounts() : sample.activity.digest.counts,
        },
        impact: checked === 0 ? impactOf() : sample.activity.impact,
      },
    });
    const second = { ...sample, activationId: 'act-2', ruleId: 'rule-2' };
    if (other === 'unknown') entries.push({ ...second, runningState: { state: 'unknown', reason: 'fixture' } });
    if (other === 'retention') entries.push({ ...second, activity: { status: 'unavailable', reason: 'policy_metrics_history_incomplete' } });
    if (other === 'stopped') entries.push({ ...second, runningState: { state: 'not_running', reason: 'artifact_digest_mismatch' } });
    const unavailable = other === 'loader' ? [{ area: 'rules', reason: 'fixture', nextAction: 'retry' }] : [];
    mocks.glance.impl = vi.fn(async () => ({ success: true, data: { ...goodSummary.data, entries, unavailable } }));
    await renderToday();
    const sentence = screen.getByTestId('rule-glance-sentence').textContent;
    if (checked === null) expect(sentence).toBe('规则状态暂时读不到。');
    else if (checked === 4) expect(sentence).toContain('1 条规则检查了智能体 4 次操作');
    else expect(sentence).not.toBe('规则状态暂时读不到。');
    if (partial) expect(screen.getByTestId('rule-glance-partial').textContent).toBe(
      '部分规则的状态或活动暂时读不到，以上只统计可读取的规则。',
    );
    else expect(screen.queryByTestId('rule-glance-partial')).toBeNull();
    expect(screen.queryByTestId('rule-glance-not-running') !== null).toBe(stopped);
  });

  it('keeps Today working when the glance api function is missing or throws synchronously', async () => {
    arrange('entry');
    mocks.glance.impl = undefined;
    await renderToday();
    expect(presentStates()).toEqual(['today-entry']);
    expect(screen.getByTestId('rule-glance-sentence').textContent).toBe('规则状态暂时读不到。');
    cleanup();

    arrange('entry');
    mocks.glance.impl = vi.fn(() => { throw new Error('sync boom'); });
    await renderToday();
    expect(presentStates()).toEqual(['today-entry']);
    expect(screen.getByTestId('rule-glance-sentence').textContent).toBe('规则状态暂时读不到。');
  });
});
