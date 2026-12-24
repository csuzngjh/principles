// @vitest-environment jsdom
/**
 * Rule_Overview component tests (rule-policy-owner-visibility, Requirements
 * 2.10-2.12 and 4.2-4.9).
 *
 * Sentences are asserted against the REAL zh-CN and en locale files, rendered
 * through a real i18next instance, so a missing key, a wrong placeholder or a
 * reworded sentence fails here instead of reaching the Owner as a raw key.
 */
import { readFileSync } from 'node:fs';
import { resolve as resolvePath } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

const api = vi.hoisted(() => ({ impl: undefined as undefined | ((...args: unknown[]) => unknown) }));
const i18nHolder = vi.hoisted(() => ({ instance: undefined as undefined | { changeLanguage(lng: string): Promise<unknown> } }));

vi.mock('../../src/ui/api.js', () => ({
  get fetchRuleActivitySummary() {
    return api.impl;
  },
}));

vi.mock('react-i18next', async () => {
  const { createInstance } = await import('i18next');
  const zh = (await import('../../src/ui/i18n/zh-CN.json')).default;
  const en = (await import('../../src/ui/i18n/en.json')).default;
  const instance = createInstance();
  await instance.init({
    lng: 'zh-CN',
    fallbackLng: false,
    resources: { 'zh-CN': { translation: zh }, en: { translation: en } },
    interpolation: { escapeValue: false },
  });
  i18nHolder.instance = instance;
  const t = instance.t.bind(instance);
  return { useTranslation: () => ({ t, i18n: instance }) };
});

import { RuleOverview } from '../../src/ui/pages/activation/RuleOverview.js';
import { impactOf, withCounts, type UiOutcomeCounts, type UiRuleActivityImpact } from '../helpers/rule-activity-fixture.js';

// ─── Fixtures: the raw JSON shape the activity endpoint returns ─────────────

type Counts = UiOutcomeCounts;

function counts(partial: Partial<Counts> = {}): Counts {
  return withCounts(partial);
}

interface MomentInput {
  decidedAt: string;
  category: string;
  actionLabel?: string | null;
  targetName?: string | null;
  missingSteps?: { name: string; recognized: boolean }[];
}

interface EntryOptions {
  id: string;
  mode?: 'live' | 'shadow';
  start?: 'observe' | 'remind' | 'block' | 'pushback';
  escalateAfterReminders?: number | null;
  waiverQuota?: number;
  running?: Record<string, unknown>;
  checked?: number;
  counts?: Partial<Counts>;
  moments?: MomentInput[];
  impact?: Partial<UiRuleActivityImpact>;
  activity?: Record<string, unknown>;
}

function moment(input: MomentInput): Record<string, unknown> {
  return {
    decidedAt: input.decidedAt,
    category: input.category,
    actionLabel: input.actionLabel ?? null,
    targetName: input.targetName ?? null,
    missingSteps: input.missingSteps ?? [],
  };
}

function entry(options: EntryOptions): Record<string, unknown> {
  return {
    activationId: `act-${options.id}`,
    ruleId: `rule-${options.id}`,
    ruleLineageId: `lineage-${options.id}`,
    mode: options.mode ?? 'live',
    title: `规则标题 ${options.id}`,
    summary: `规则摘要 ${options.id}`,
    enforcement: {
      start: options.start ?? 'remind',
      escalateAfterReminders: options.escalateAfterReminders ?? null,
      waiverQuota: options.waiverQuota ?? 0,
    },
    runningState: options.running ?? { state: 'running' },
    activity: options.activity ?? {
      status: 'ok',
      checkedCount: options.checked ?? 0,
      digest: {
        counts: counts(options.counts),
        latestAt: null,
        moments: (options.moments ?? []).map(moment),
      },
      impact: impactOf({ counts: counts(options.counts), configuredStart: options.start ?? 'remind', ...options.impact }),
    },
  };
}

function summary(entries: unknown[], unavailable: unknown[] = []): Record<string, unknown> {
  return { generatedAt: '2026-12-21T08:00:00.000Z', windowDays: 7, windowSince: '2026-12-14T08:00:00.000Z', entries, hosts: [], unavailable };
}

const ok = (data: unknown) => ({ success: true, data });

async function settle(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function renderOverview(initialEntry = '/activation'): Promise<void> {
  render(createElement(MemoryRouter, { initialEntries: [initialEntry] }, createElement(RuleOverview)));
  await settle();
}

function serve(response: unknown): void {
  api.impl = vi.fn(async () => response);
}

function card(id: string): HTMLElement {
  return screen.getByTestId(`rule-overview-card-act-${id}`);
}

function badge(id: string): HTMLElement {
  return screen.getByTestId(`rule-overview-badge-act-${id}`);
}

function outcome(id: string): HTMLElement {
  return screen.getByTestId(`rule-overview-outcome-act-${id}`);
}

/** Text of a node with every collapsed <details> block removed: what the Owner sees without opening anything. */
function textOutsideDetails(node: HTMLElement): string {
  const clone = node.cloneNode(true) as HTMLElement;
  clone.querySelectorAll('details').forEach((details) => details.remove());
  return clone.textContent ?? '';
}

function momentTime(iso: string, language: 'zh-CN' | 'en'): string {
  return new Date(iso).toLocaleString(language, { dateStyle: 'medium', timeStyle: 'short' });
}

const EMPTY_ZH = '现在还没有在运行的规则。你批准的规则会出现在这里。';

beforeEach(async () => {
  api.impl = undefined;
  await i18nHolder.instance?.changeLanguage('zh-CN');
});
afterEach(cleanup);

// ─── 4.2 card content ───────────────────────────────────────────────────────

describe('Rule_Overview 4.2: card content', () => {
  it('shows the title as the heading, the summary, the enforcement sentence and the 7-day outcome line', async () => {
    serve(ok(summary([
      entry({
        id: 'a', start: 'remind', escalateAfterReminders: 2, waiverQuota: 1,
        checked: 9, counts: { followed: 4, reminded: 2, blocked: 1 },
      }),
    ])));
    await renderOverview();

    const root = card('a');
    expect(within(root).getByRole('heading', { level: 3 }).textContent).toBe('规则标题 a');
    expect(root.textContent).toContain('规则摘要 a');
    expect(root.textContent).toContain('执行方式');
    expect(root.textContent).toContain('先提醒智能体；提醒送达 2 次后加严；每个会话最多允许申辩 1 次。');
    expect(outcome('a').textContent).toBe(
      '过去 7 天，检查了智能体 9 次操作，智能体表示已先做到要求 4 次，提醒 2 次，1 次判定应拦截（是否拦下未确认）。',
    );
  });

  it('states the enforcement without escalation for an observe-only rule', async () => {
    serve(ok(summary([entry({ id: 'a', start: 'observe', waiverQuota: 0 })])));
    await renderOverview();

    expect(card('a').textContent).toContain('只记录，不提醒也不拦下；不允许智能体申辩。');
  });

  it('says nothing needed checking when the rule met no action', async () => {
    serve(ok(summary([entry({ id: 'a', checked: 0 })])));
    await renderOverview();

    expect(outcome('a').textContent).toBe('过去 7 天还没遇到需要检查的操作。');
  });

  it('shows at most 3 moments, each with time, action label, file name and missing steps', async () => {
    const iso = '2026-12-20T10:30:00.000Z';
    serve(ok(summary([
      entry({
        id: 'a', checked: 4, counts: { reminded: 4 },
        moments: [
          { decidedAt: iso, category: 'reminded', actionLabel: '修改文件', targetName: 'index.ts', missingSteps: [{ name: '先读一遍文件', recognized: true }] },
          { decidedAt: '2026-12-19T10:30:00.000Z', category: 'reminded', actionLabel: '运行命令', targetName: null },
          { decidedAt: '2026-12-18T10:30:00.000Z', category: 'reminded', actionLabel: null, targetName: 'notes.md' },
          { decidedAt: '2026-12-17T10:30:00.000Z', category: 'reminded', actionLabel: '修改文件', targetName: 'fourth.ts' },
        ],
      }),
    ])));
    await renderOverview();

    const items = within(screen.getByTestId('rule-overview-moments-act-a')).getAllByRole('listitem');
    expect(items).toHaveLength(3);
    expect(items[0]?.textContent).toBe(
      `${momentTime(iso, 'zh-CN')} · 提醒了智能体 · 修改文件「index.ts」还没做到：先读一遍文件`,
    );
    expect(items[1]?.textContent).toContain('运行命令');
    expect(items[2]?.textContent).toContain('文件「notes.md」');
    expect(screen.getByTestId('rule-overview-moments-act-a').textContent).not.toContain('fourth.ts');
  });

  it('shows an unrecognized missing step with its raw id and a marker', async () => {
    serve(ok(summary([
      entry({
        id: 'a', checked: 1, counts: { reminded: 1 },
        moments: [{
          decidedAt: '2026-12-20T10:30:00.000Z', category: 'reminded', actionLabel: '修改文件', targetName: 'a.ts',
          missingSteps: [{ name: '先读一遍文件', recognized: true }, { name: 'act_mystery_42', recognized: false }],
        }],
      }),
    ])));
    await renderOverview();

    const text = screen.getByTestId('rule-overview-moments-act-a').textContent ?? '';
    expect(text).toContain('还没做到：先读一遍文件、act_mystery_42（未识别的步骤）');
  });

  it('renders no moments block when there are none', async () => {
    serve(ok(summary([entry({ id: 'a', checked: 1, counts: { followed: 1 } })])));
    await renderOverview();

    expect(screen.queryByTestId('rule-overview-moments-act-a')).toBeNull();
  });
});

// ─── 4.3 live badges ────────────────────────────────────────────────────────

describe('Rule_Overview 4.3: live badges', () => {
  const cases: ['observe' | 'remind' | 'block', string, string][] = [
    ['observe', '运行中 · 只记录', 'live_observe'],
    ['remind', '运行中 · 会提醒', 'live_remind'],
    ['block', '运行中 · 会请求拦截', 'live_block'],
  ];

  it.each(cases)('a live %s rule shows "%s" with kind %s', async (start, label, kind) => {
    serve(ok(summary([entry({ id: 'a', mode: 'live', start })])));
    await renderOverview();

    expect(badge('a').textContent).toBe(label);
    expect(badge('a').getAttribute('data-badge-kind')).toBe(kind);
  });
});

// ─── 4.4 shadow wording ─────────────────────────────────────────────────────

describe('Rule_Overview 4.4: shadow wording never claims anything was delivered', () => {
  const shadowEntry = () => entry({
    id: 's', mode: 'shadow', start: 'block', checked: 8,
    counts: { followed: 4, reminded: 2, reminder_undelivered: 1, blocked: 1 },
  });

  it('shows a shadow badge that says the agent is not interrupted', async () => {
    serve(ok(summary([shadowEntry()])));
    await renderOverview();

    expect(badge('s').textContent).toBe('观察期 · 不打扰智能体');
    expect(badge('s').getAttribute('data-badge-kind')).toBe('shadow');
  });

  it('words the outcome as "would have" with no interruption, and never as delivered', async () => {
    serve(ok(summary([shadowEntry()])));
    await renderOverview();

    const text = outcome('s').textContent ?? '';
    expect(text).toContain('过去 7 天，本会提醒 3 次、本会拦下 1 次，都只记录，没有打扰智能体。');
    expect(text).toContain('智能体表示已先做到要求 4 次');
    expect(text).not.toContain('已提醒');
    expect(text).not.toContain('已拦下');
    expect(card('s').textContent).not.toContain('已提醒');
    expect(card('s').textContent).not.toContain('已拦下');
    // Shadow never splits out undelivered reminders: a shadow reminder is never sent at all.
    expect(text).not.toContain('没送达');
  });

  it('says nothing would have fired when a shadow rule only saw followed actions', async () => {
    serve(ok(summary([entry({ id: 's', mode: 'shadow', checked: 2, counts: { followed: 2 } })])));
    await renderOverview();

    expect(outcome('s').textContent).toContain('过去 7 天，没有出现本会提醒或本会拦下的情况，没有打扰智能体。');
  });

  it('words shadow moments as "would have", not as done', async () => {
    serve(ok(summary([
      entry({
        id: 's', mode: 'shadow', checked: 2, counts: { reminded: 1, blocked: 1 },
        moments: [
          { decidedAt: '2026-12-20T10:30:00.000Z', category: 'reminded', actionLabel: '修改文件', targetName: 'a.ts' },
          { decidedAt: '2026-12-19T10:30:00.000Z', category: 'blocked', actionLabel: '修改文件', targetName: 'b.ts' },
        ],
      }),
    ])));
    await renderOverview();

    const text = screen.getByTestId('rule-overview-moments-act-s').textContent ?? '';
    expect(text).toContain('本会提醒，没有打扰智能体');
    expect(text).toContain('本会拦下，没有打扰智能体');
    expect(text).not.toContain('提醒了智能体');
    expect(text).not.toContain('拦下了这次操作');
  });

  it('has the same English wording', async () => {
    await i18nHolder.instance?.changeLanguage('en');
    serve(ok(summary([shadowEntry()])));
    await renderOverview();

    expect(badge('s').textContent).toBe('Observation period · the agent is not interrupted');
    const text = outcome('s').textContent ?? '';
    expect(text).toContain(
      'In the past 7 days, the rule would have reminded 3 time(s) and would have blocked 1 time(s). Both were only recorded; the agent was not interrupted.',
    );
    expect(text).toContain('the agent said it had already done the required step 4 time(s)');
    expect(card('s').textContent).not.toMatch(/\bverified\b/i);
  });
});

// ─── 2.11 undelivered reminders ─────────────────────────────────────────────

describe('Rule_Overview 2.11: live undelivered reminders are a separate count', () => {
  it('shows the undelivered count next to the reminders when it is above 0', async () => {
    serve(ok(summary([entry({ id: 'a', checked: 6, counts: { followed: 1, reminded: 2, reminder_undelivered: 3 } })])));
    await renderOverview();

    expect(outcome('a').textContent).toBe(
      '过去 7 天，检查了智能体 6 次操作，智能体表示已先做到要求 1 次，提醒 5 次（其中 3 次没送达）。',
    );
  });

  it('does not mention undelivered reminders when the count is 0', async () => {
    serve(ok(summary([entry({ id: 'a', checked: 3, counts: { followed: 1, reminded: 2 } })])));
    await renderOverview();

    expect(outcome('a').textContent).toBe('过去 7 天，检查了智能体 3 次操作，智能体表示已先做到要求 1 次，提醒 2 次。');
    expect(card('a').textContent).not.toContain('没送达');
  });

  it('has the same English split', async () => {
    await i18nHolder.instance?.changeLanguage('en');
    serve(ok(summary([entry({ id: 'a', checked: 5, counts: { reminded: 1, reminder_undelivered: 2 } })])));
    await renderOverview();

    expect(outcome('a').textContent).toContain('reminded 3 time(s) (2 not delivered)');
  });
});

// ─── 2.12 followed ──────────────────────────────────────────────────────────

describe('Rule_Overview 2.12: "followed" is what the agent reported, not a verified fact', () => {
  it('says the agent reported doing the step and never says verified', async () => {
    serve(ok(summary([
      entry({
        id: 'a', checked: 2, counts: { followed: 2 },
        moments: [{ decidedAt: '2026-12-20T10:30:00.000Z', category: 'followed', actionLabel: '修改文件', targetName: 'a.ts' }],
      }),
      entry({ id: 'b', mode: 'shadow', checked: 2, counts: { followed: 2 } }),
    ])));
    await renderOverview();

    for (const id of ['a', 'b']) {
      expect(outcome(id).textContent).toContain('表示已先做到');
      expect(card(id).textContent).not.toContain('已验证');
      expect(card(id).textContent).not.toContain('验证');
    }
    expect(screen.getByTestId('rule-overview-moments-act-a').textContent).toContain('智能体表示已先做到要求');
  });

  it('says the agent reported it in English and never says verified', async () => {
    await i18nHolder.instance?.changeLanguage('en');
    serve(ok(summary([entry({ id: 'a', checked: 2, counts: { followed: 2 } })])));
    await renderOverview();

    expect(outcome('a').textContent).toContain('the agent said it had already done the required step 2 time(s)');
    expect(card('a').textContent).not.toMatch(/verif/i);
  });
});

// ─── 4.5 / 4.6 not running and unknown ──────────────────────────────────────

describe('Rule_Overview 4.5: a not-running entry', () => {
  it('shows the not-running badge with a localized reason and next action', async () => {
    serve(ok(summary([
      entry({ id: 'off', running: { state: 'not_running', reason: 'artifact_digest_mismatch' } }),
    ])));
    await renderOverview();

    expect(badge('off').textContent).toBe('没在运行');
    expect(badge('off').getAttribute('data-badge-kind')).toBe('not_running');
    const attention = screen.getByTestId('rule-overview-attention-act-off').textContent ?? '';
    expect(attention).toContain('原因');
    expect(attention).toContain('规则内容和批准时的版本对不上。');
    expect(attention).toContain('下一步');
    expect(attention).toContain('请先在下方「技术细节」里查看这条规则的记录，必要时请工程同事处理。');
    // The raw reason code is for engineers: it lives in the technical block only.
    expect(textOutsideDetails(card('off'))).not.toContain('artifact_digest_mismatch');
    expect(screen.getByTestId('rule-overview-technical-act-off').textContent).toContain('artifact_digest_mismatch');
  });

  it('does not show an attention block for a running rule', async () => {
    serve(ok(summary([entry({ id: 'a' })])));
    await renderOverview();

    expect(screen.queryByTestId('rule-overview-attention-act-a')).toBeNull();
  });
});

describe('Rule_Overview 4.6: an unknown running state is never shown as running', () => {
  it('shows the unknown badge, not a running badge', async () => {
    serve(ok(summary([
      entry({ id: 'u', start: 'block', running: { state: 'unknown', reason: 'evaluation_threw' } }),
    ])));
    await renderOverview();

    expect(badge('u').textContent).toBe('状态未知');
    expect(badge('u').getAttribute('data-badge-kind')).toBe('unknown');
    expect(badge('u').textContent).not.toContain('运行中');
    const attention = screen.getByTestId('rule-overview-attention-act-u').textContent ?? '';
    expect(attention).toContain('请稍后刷新再看；如果一直读不到，请工程同事检查。');
  });
});

// ─── unavailable counts ─────────────────────────────────────────────────────

describe('Rule_Overview: unavailable activity is never shown as zero', () => {
  it('shows the unavailable message with its reason and no counts', async () => {
    serve(ok(summary([
      entry({ id: 'a', activity: { status: 'unavailable', reason: 'ledger_read_failed' } }),
    ])));
    await renderOverview();

    const text = outcome('a').textContent ?? '';
    expect(text).toBe('过去 7 天的情况暂时读不到：ledger_read_failed');
    // Apart from the "7" of "7 days", no number may appear: a missing count is not zero.
    expect(text.replace('过去 7 天', '')).not.toMatch(/\d/);
    expect(text).not.toContain('检查了');
    expect(screen.queryByTestId('rule-overview-moments-act-a')).toBeNull();
  });

  it('treats a payload with malformed counts as unavailable, not as zero', async () => {
    const bad = entry({ id: 'a' });
    bad.activity = { status: 'ok', checkedCount: 5, digest: { counts: { followed: 5 }, latestAt: null, moments: [] } };
    serve(ok(summary([bad])));
    await renderOverview();

    const text = outcome('a').textContent ?? '';
    expect(text).toContain('暂时读不到');
    expect(text.replace('过去 7 天', '')).not.toMatch(/\d/);
  });
});

// ─── loader faults ──────────────────────────────────────────────────────────

describe('Rule_Overview: unavailable items', () => {
  it('shows a notRunning item as a not-running card with localized visible text', async () => {
    serve(ok(summary([], [{
      area: 'policies',
      reason: 'activation_artifact_missing',
      nextAction: 'Open the activation page and re-activate the rule.',
      activationId: 'act-fault',
      notRunning: true,
    }])));
    await renderOverview();

    const root = screen.getByTestId('rule-overview-card-act-fault');
    expect(within(root).getByRole('heading', { level: 3 }).textContent).toBe('有一条规则没在运行');
    expect(screen.getByTestId('rule-overview-badge-act-fault').getAttribute('data-badge-kind')).toBe('not_running');
    expect(screen.getByTestId('rule-overview-badge-act-fault').textContent).toBe('没在运行');
    const attention = screen.getByTestId('rule-overview-attention-act-fault').textContent ?? '';
    expect(attention).toContain('这条规则的内容找不到了。');
    expect(attention).toContain('请先在下方「技术细节」里查看这条规则的记录，必要时请工程同事处理。');

    const visible = textOutsideDetails(root);
    expect(visible).not.toContain('activation_artifact_missing');
    expect(visible).not.toContain('Open the activation page');
    expect(visible).not.toContain('act-fault');

    const details = screen.getByTestId('rule-overview-technical-act-fault') as HTMLDetailsElement;
    expect(details.open).toBe(false);
    expect(details.textContent).toContain('activation_artifact_missing');
    expect(details.textContent).toContain('Open the activation page and re-activate the rule.');
    expect(details.textContent).toContain('act-fault');
    // A card, not a quiet note.
    expect(screen.queryByTestId('rule-overview-unavailable')).toBeNull();
    expect(screen.queryByTestId('rule-overview-empty')).toBeNull();
  });

  it('keeps an English free-text loader reason out of the visible text of a notRunning card', async () => {
    // The real loader refuses with free text (e.g. "enforcement_missing: ..."), not a bare code.
    serve(ok(summary([], [{
      area: 'policies',
      reason: 'enforcement_missing: the latest Owner decision has no enforcement_json',
      nextAction: 'Re-approve the rule from the activation page.',
      activationId: 'act-fault',
      notRunning: true,
    }])));
    await renderOverview();

    const visible = textOutsideDetails(screen.getByTestId('rule-overview-card-act-fault'));
    expect(visible).not.toContain('enforcement_missing');
    expect(visible).not.toContain('Owner decision');
    expect(visible).not.toContain('Re-approve');
    expect(screen.getByTestId('rule-overview-technical-act-fault').textContent).toContain('enforcement_missing: the latest Owner decision');
  });

  const LOADER_FAULTS = [
    {
      code: 'enforcement_missing',
      reason: 'enforcement_missing: the activation has no Owner enforcement decision',
      fragments: ['enforcement_missing', 'Owner enforcement decision', 'the activation has no'],
      zh: '这条规则缺少你选定的执行力度，所以智能体的操作没有被它检查。重新批准一次这条规则即可恢复。',
      en: 'This rule is missing the enforcement level you chose, so the agent’s actions are not being checked against it. Approve the rule again to restore it.',
    },
    {
      code: 'enforcement_invalid',
      reason: 'enforcement_invalid: enforcement_json is not valid JSON (Unexpected token } in JSON at position 12)',
      fragments: ['enforcement_invalid', 'enforcement_json', 'Unexpected token', 'position 12'],
      zh: '这条规则记录的执行力度读不出来，所以智能体的操作没有被它检查。重新批准一次并重新选择执行力度即可恢复。',
      en: 'The enforcement level recorded for this rule can’t be read, so the agent’s actions are not being checked against it. Approve the rule again and choose the enforcement level again to restore it.',
    },
    {
      code: 'policy_artifact_invalid',
      reason: 'policy_artifact_invalid: artifact content is not valid JSON (Unexpected end of JSON input)',
      fragments: ['policy_artifact_invalid', 'artifact content', 'Unexpected end of JSON input'],
      zh: '这条规则的检查内容读不出来，或没通过校验，所以智能体的操作没有被它检查。重新批准一次这条规则，或请工程同事看一下。',
      en: 'This rule’s check content can’t be read or failed validation, so the agent’s actions are not being checked against it. Approve the rule again, or ask an engineer to take a look.',
    },
    {
      code: 'activation_not_eligible',
      reason: 'activation_not_eligible: act-fault is paused by the control state',
      fragments: ['activation_not_eligible', 'paused by the control state'],
      zh: '这条规则当前不在可运行的状态，所以智能体的操作没有被它检查。请先确认它是否已被暂停或回退，需要时重新批准。',
      en: 'This rule is not in a state where it can run, so the agent’s actions are not being checked against it. Check whether it was paused or rolled back, and approve it again if needed.',
    },
    {
      code: 'catalog_version_unsupported',
      reason: 'catalog_version_unsupported: artifact catalog 9 is newer than this build',
      fragments: ['catalog_version_unsupported', 'artifact catalog 9', 'newer than this build'],
      zh: '这条规则是用更新版本的检查规格写的，当前版本还读不了，所以智能体的操作没有被它检查。升级后会自动恢复。',
      en: 'This rule was written for a newer check format than this version can read, so the agent’s actions are not being checked against it. It will recover after an upgrade.',
    },
    {
      code: 'policy_digest_mismatch',
      reason: 'policy_digest_mismatch: act-fault; the artifact does not match its Owner-approved digest',
      fragments: ['policy_digest_mismatch', 'Owner-approved digest', 'does not match its'],
      zh: '规则内容和你批准时的版本对不上，所以智能体的操作没有被它检查。重新批准一次这条规则即可恢复。',
      en: 'The rule’s content no longer matches the version you approved, so the agent’s actions are not being checked against it. Approve the rule again to restore it.',
    },
  ] as const;

  for (const fault of LOADER_FAULTS) {
    for (const language of ['zh-CN', 'en'] as const) {
      it(`shows ${fault.code} as a localized ${language} sentence with the raw reason only inside <details>`, async () => {
        await i18nHolder.instance?.changeLanguage(language);
        serve(ok(summary([], [{
          area: 'policies',
          reason: fault.reason,
          nextAction: 'Re-approve the rule from the activation page.',
          activationId: 'act-fault',
          notRunning: true,
        }])));
        await renderOverview();

        const root = screen.getByTestId('rule-overview-card-act-fault');
        const attention = screen.getByTestId('rule-overview-attention-act-fault').textContent ?? '';
        expect(attention).toContain(language === 'zh-CN' ? fault.zh : fault.en);

        const visible = textOutsideDetails(root);
        for (const fragment of [...fault.fragments, 'Re-approve']) expect(visible).not.toContain(fragment);
        if (language === 'zh-CN') {
          expect(visible).toMatch(/[\u4e00-\u9fff]/);
          expect(visible).not.toMatch(/[A-Za-z]{3,}/);
        }

        const details = screen.getByTestId('rule-overview-technical-act-fault') as HTMLDetailsElement;
        expect(details.open).toBe(false);
        expect(details.textContent).toContain(fault.reason);
        expect(details.textContent).toContain('Re-approve the rule from the activation page.');
      });
    }
  }

  it('shows an unrecognised code-shaped reason as the short code only, and a prose reason with no code', async () => {
    serve(ok(summary([], [
      { area: 'policies', reason: 'brand_new_fault: the disk is on fire', nextAction: 'x', activationId: 'act-1', notRunning: true },
      { area: 'policies', reason: 'Something odd happened here', nextAction: 'x', activationId: 'act-2', notRunning: true },
    ])));
    await renderOverview();

    const coded = textOutsideDetails(screen.getByTestId('rule-overview-card-act-1'));
    expect(coded).toContain('规则暂时没法被检查（原因代码：brand_new_fault）。');
    expect(coded).not.toContain('the disk is on fire');
    const prose = textOutsideDetails(screen.getByTestId('rule-overview-card-act-2'));
    expect(prose).toContain('规则暂时没法被检查。具体原因在下方「技术细节」里。');
    expect(prose).not.toContain('Something odd');
    expect(screen.getByTestId('rule-overview-technical-act-2').textContent).toContain('Something odd happened here');
  });

  it('shows a notRunning item without an activationId as a card too', async () => {
    serve(ok(summary([], [{ area: 'policies', reason: 'activation_artifact_invalid', nextAction: 'x', notRunning: true }])));
    await renderOverview();

    expect(screen.getByTestId('rule-overview-card-item-0').textContent).toContain('有一条规则没在运行');
  });

  it('shows an item that is not marked notRunning as a quiet note, not a card', async () => {
    serve(ok(summary(
      [entry({ id: 'a' })],
      [
        { area: 'rule rule-x', reason: 'policy_artifact_invalid: bad json', nextAction: 'Open the activation page.', activationId: 'act-quiet' },
        { area: 'policies', reason: 'state.db missing', nextAction: 'Repair.', notRunning: false },
      ],
    )));
    await renderOverview();

    const list = screen.getByTestId('rule-overview-unavailable');
    expect(within(list).getAllByRole('listitem')).toHaveLength(2);
    expect(list.textContent).toContain('rule rule-x 不可用：policy_artifact_invalid: bad json');
    expect(screen.queryByTestId('rule-overview-card-act-quiet')).toBeNull();
    expect(screen.queryByTestId('rule-overview-attention-act-quiet')).toBeNull();
    expect(screen.queryByTestId('rule-overview-badge-act-quiet')).toBeNull();
    expect(screen.queryByText('有一条规则没在运行')).toBeNull();
    // The running entry is still its own card.
    expect(card('a')).toBeTruthy();
  });
});

// ─── 4.7 empty ──────────────────────────────────────────────────────────────

describe('Rule_Overview 4.7: empty state', () => {
  it('shows one sentence when there is nothing at all', async () => {
    serve(ok(summary([])));
    await renderOverview();

    expect(screen.getByTestId('rule-overview-empty').textContent).toBe(EMPTY_ZH);
    expect(screen.queryByTestId('rule-overview-unavailable')).toBeNull();
    expect(screen.queryByTestId('rule-overview-error')).toBeNull();
  });

  it('is not shown when only quiet notes exist', async () => {
    serve(ok(summary([], [{ area: 'policies', reason: 'state.db missing', nextAction: 'Repair.' }])));
    await renderOverview();

    expect(screen.queryByTestId('rule-overview-empty')).toBeNull();
    expect(screen.getByTestId('rule-overview-unavailable').textContent).toContain('state.db missing');
  });

  it('is not shown when only a notRunning card exists', async () => {
    serve(ok(summary([], [{ area: 'policies', reason: 'activation_artifact_missing', nextAction: 'x', activationId: 'act-f', notRunning: true }])));
    await renderOverview();

    expect(screen.queryByTestId('rule-overview-empty')).toBeNull();
    expect(screen.getByTestId('rule-overview-card-act-f')).toBeTruthy();
  });
});

// ─── 4.8 identifiers ────────────────────────────────────────────────────────

describe('Rule_Overview 4.8: identifiers live only in the technical block', () => {
  it('keeps rule id, lineage id and activation id out of everything but the collapsed technical details', async () => {
    const e = entry({ id: 'a', checked: 1, counts: { followed: 1 } });
    e.activationId = 'act-5d10';
    e.ruleId = 'rule-7f3a';
    e.ruleLineageId = 'lin-9c21';
    serve(ok(summary([e])));
    await renderOverview();

    const root = screen.getByTestId('rule-overview-card-act-5d10');
    const visible = textOutsideDetails(root);
    for (const id of ['rule-7f3a', 'lin-9c21', 'act-5d10']) {
      expect(visible).not.toContain(id);
      expect(within(root).getByRole('heading', { level: 3 }).textContent).not.toContain(id);
    }
    const details = screen.getByTestId('rule-overview-technical-act-5d10') as HTMLDetailsElement;
    expect(details.open).toBe(false);
    expect(details.tagName).toBe('DETAILS');
    expect(details.textContent).toContain('规则 ID：rule-7f3a');
    expect(details.textContent).toContain('lin-9c21');
    expect(details.textContent).toContain('act-5d10');
    // The whole section, not just the card, shows no id outside <details>.
    expect(textOutsideDetails(screen.getByTestId('rule-overview'))).not.toMatch(/rule-7f3a|lin-9c21|act-5d10/);
  });
});

// ─── 4.9 scroll ─────────────────────────────────────────────────────────────

describe('Rule_Overview 4.9: scroll to the overview from the Today link', () => {
  const original = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollIntoView');
  let scrolled: Element[];

  beforeEach(() => {
    scrolled = [];
    Object.defineProperty(Element.prototype, 'scrollIntoView', {
      configurable: true,
      writable: true,
      value: vi.fn(function scrollIntoView(this: Element) {
        scrolled.push(this);
      }),
    });
  });

  afterEach(() => {
    if (original === undefined) Reflect.deleteProperty(Element.prototype, 'scrollIntoView');
    else Object.defineProperty(Element.prototype, 'scrollIntoView', original);
  });

  it('scrolls to the overview once after the data is ready when the hash is #rule-overview', async () => {
    let resolve: (value: unknown) => void = () => undefined;
    api.impl = vi.fn(() => new Promise((r) => { resolve = r; }));
    render(createElement(MemoryRouter, { initialEntries: ['/activation#rule-overview'] }, createElement(RuleOverview)));
    await settle();

    // Still loading: nothing to scroll to yet.
    expect(screen.getByTestId('rule-overview-loading')).toBeTruthy();
    expect(scrolled).toHaveLength(0);

    await act(async () => {
      resolve(ok(summary([entry({ id: 'a' })])));
      await Promise.resolve();
    });
    await settle();

    expect(scrolled).toHaveLength(1);
    expect(scrolled[0]).toBe(screen.getByTestId('rule-overview'));
  });

  it('does not scroll without the hash', async () => {
    serve(ok(summary([entry({ id: 'a' })])));
    await renderOverview('/activation');

    expect(screen.getByTestId('rule-overview-card-act-a')).toBeTruthy();
    expect(scrolled).toHaveLength(0);
  });

  it('does not scroll for a different hash', async () => {
    serve(ok(summary([entry({ id: 'a' })])));
    await renderOverview('/activation#something-else');

    expect(scrolled).toHaveLength(0);
  });

  it('does not scroll when the request failed', async () => {
    serve({ success: false, error: 'boom' });
    await renderOverview('/activation#rule-overview');

    expect(screen.getByTestId('rule-overview-error')).toBeTruthy();
    expect(scrolled).toHaveLength(0);
  });

  it('has the anchor id on the root while loading, ready and failed', async () => {
    api.impl = vi.fn(() => new Promise(() => undefined));
    render(createElement(MemoryRouter, null, createElement(RuleOverview)));
    await settle();
    expect(screen.getByTestId('rule-overview-loading')).toBeTruthy();
    expect(screen.getByTestId('rule-overview').getAttribute('id')).toBe('rule-overview');
    cleanup();

    serve(ok(summary([entry({ id: 'a' })])));
    await renderOverview();
    expect(screen.getByTestId('rule-overview').getAttribute('id')).toBe('rule-overview');
    cleanup();

    serve({ success: false, error: 'boom' });
    await renderOverview();
    expect(screen.getByTestId('rule-overview').getAttribute('id')).toBe('rule-overview');
  });
});

// ─── error ──────────────────────────────────────────────────────────────────

describe('Rule_Overview: a failed read is an error, never "no rules"', () => {
  const failures: [string, () => void][] = [
    ['the request rejects', () => { api.impl = vi.fn(async () => { throw new Error('network down 503'); }); }],
    ['the request throws synchronously', () => { api.impl = vi.fn(() => { throw new Error('sync boom'); }); }],
    ['the response is success:false', () => serve({ success: false, error: 'boom 500' })],
    ['the data is null', () => serve(ok(null))],
    ['entries is not an array', () => serve(ok({ ...summary([]), entries: 'many' }))],
    ['unavailable is missing', () => serve(ok({ generatedAt: 'x', windowDays: 7, entries: [] }))],
  ];

  it.each(failures)('shows the error and a retry button, and not the empty sentence, when %s', async (_name, arrange) => {
    arrange();
    await renderOverview();

    const error = screen.getByTestId('rule-overview-error');
    expect(error.textContent).toContain('规则一览暂时读不到：');
    expect(within(error).getByRole('button').textContent).toBe('重试');
    expect(screen.queryByTestId('rule-overview-empty')).toBeNull();
    expect(screen.getByTestId('rule-overview').textContent).not.toContain(EMPTY_ZH);
    expect(screen.queryByTestId('rule-overview-loading')).toBeNull();
    expect(screen.queryByTestId('rule-overview-unavailable')).toBeNull();
  });

  it('includes the failure reason in the error', async () => {
    serve({ success: false, error: 'boom 500' });
    await renderOverview();

    expect(screen.getByTestId('rule-overview-error').textContent).toContain('boom 500');
  });

  it('shows the cards after a retry succeeds', async () => {
    const responses: unknown[] = [{ success: false, error: 'boom 500' }, ok(summary([entry({ id: 'a' })]))];
    api.impl = vi.fn(async () => responses.shift());
    await renderOverview();
    expect(screen.getByTestId('rule-overview-error')).toBeTruthy();

    fireEvent.click(within(screen.getByTestId('rule-overview-error')).getByRole('button'));
    await settle();

    expect(api.impl).toHaveBeenCalledTimes(2);
    expect(screen.queryByTestId('rule-overview-error')).toBeNull();
    expect(card('a')).toBeTruthy();
    expect(screen.queryByTestId('rule-overview-empty')).toBeNull();
  });

  it('shows the error again, still not the empty sentence, when the retry fails too', async () => {
    api.impl = vi.fn(async () => { throw new Error('still down'); });
    await renderOverview();
    fireEvent.click(within(screen.getByTestId('rule-overview-error')).getByRole('button'));
    await settle();

    expect(screen.getByTestId('rule-overview-error').textContent).toContain('still down');
    expect(screen.queryByTestId('rule-overview-empty')).toBeNull();
  });
});

// ─── 6.3 theme tokens ───────────────────────────────────────────────────────

describe('Rule_Overview 6.3: theme tokens only', () => {
  it('has no hex or rgb() colour in the component source', () => {
    // Vitest runs with the package directory as cwd; a file: URL is not usable under jsdom.
    const source = readFileSync(resolvePath(process.cwd(), 'src/ui/pages/activation/RuleOverview.tsx'), 'utf8');
    expect(source).not.toMatch(/#[0-9a-fA-F]{3,8}\b|rgb\(/);
  });
});

// ─── SPEC-PD-RULE-POLICY-IMPACT-001 R2: what the verdicts prove ──────────────

/** The installed anomaly (D01): approved at block, judged after the turn. 146 verdicts: 59 that could not act, 55 not triggered, 32 undecidable. */
const D01_COUNTS: Partial<Counts> = { unexecutable: 59, not_triggered: 55, undecidable: 32 };
const d01 = (id: string): Record<string, unknown> => entry({
  id, start: 'block', checked: 146, counts: D01_COUNTS,
  impact: { evaluationPoint: 'turn_end', hosts: ['openclaw'], restriction: { reason: 'incompatible_enforcement', allowedStarts: ['observe', 'pushback'] } },
});

describe('Rule_Overview: what the verdicts prove', () => {
  it('D01: a rule approved at block but judged after the turn is shown as unable to act, with 59 verdicts that could not and never 59 blocks', async () => {
    serve(ok(summary([d01('d01')])));
    await renderOverview();

    const notice = screen.getByTestId('rule-overview-restricted-act-d01');
    expect(notice.getAttribute('role')).toBe('status');
    expect(notice.textContent).toContain('需要重新选择执行方式');
    expect(notice.textContent).toContain('你批准的是：拦截');
    expect(notice.textContent).toContain('59 次在回复结束后判定需要拦截。回复已经发出，当前设置拦不下，也没有发起补做。');
    expect(notice.textContent).toContain('规则仍在检查和记录，但没有对智能体做任何事。');
    expect(within(notice).getByTestId('rule-overview-review-act-d01').textContent).toBe('检查执行方式');
    expect(within(notice).getByTestId('rule-overview-review-act-d01').getAttribute('href')).toBe('/activation?activationId=act-d01');
    expect(screen.queryByTestId('rule-overview-impact-act-d01')).toBeNull();

    expect(badge('d01').textContent).toBe('运行中 · 执行方式受限');
    expect(badge('d01').getAttribute('data-badge-kind')).toBe('live_restricted');
    expect(screen.getByTestId('rule-overview-check-point-act-d01').textContent).toBe('检查时点 回复结束后检查');
    expect(screen.getByTestId('rule-overview-distribution-act-d01').textContent).toBe('146 次回合检查：59 次判定需要处理，55 次未触发，32 次无法判断。');
    expect(screen.getByTestId('rule-overview-behavior-act-d01').textContent).toBe('智能体之后的行为是否改变，目前没有测量。');
    expect(outcome('d01').textContent).toBe('过去 7 天，检查了智能体 146 次操作，59 次判决无法执行（回复已经发出），未触发 55 次，没能判断 32 次。');
    expect(textOutsideDetails(card('d01'))).not.toMatch(/被拦下|拦下了|代码修改前/);
  });

  it('says the same in English', async () => {
    await i18nHolder.instance!.changeLanguage('en');
    serve(ok(summary([d01('d01')])));
    await renderOverview();

    const notice = screen.getByTestId('rule-overview-restricted-act-d01').textContent ?? '';
    expect(notice).toContain('The enforcement level needs to be chosen again');
    expect(notice).toContain('You approved: Block');
    expect(notice).toContain('59 verdict(s) after the reply ended called for a block.');
    expect(badge('d01').textContent).toBe('Running · level restricted');
    expect(screen.getByTestId('rule-overview-check-point-act-d01').textContent).toBe('Checked After the reply');
    expect(screen.getByTestId('rule-overview-distribution-act-d01').textContent).toBe('146 turn check(s): 59 called for action, 55 not triggered, 32 undecidable.');
    expect(screen.getByTestId('rule-overview-behavior-act-d01').textContent).toBe('Whether the agent’s later behaviour changed is not measured yet.');
  });

  it('a rule that acts states where it is checked and what its verdicts prove, and never that the agent changed', async () => {
    serve(ok(summary([entry({ id: 'a', checked: 5, counts: { followed: 3, reminded: 1, blocked: 1 } })])));
    await renderOverview();

    expect(screen.getByTestId('rule-overview-impact-act-a').textContent).toBe('工具调用前检查：过去 7 天有 1 次判定应拦截，是否真的拦下未确认。');
    expect(screen.getByTestId('rule-overview-check-point-act-a').textContent).toBe('检查时点 工具调用前检查');
    expect(screen.queryByTestId('rule-overview-restricted-act-a')).toBeNull();
    expect(badge('a').getAttribute('data-badge-kind')).toBe('live_remind');
    // Followed and reminded verdicts are kinds the split sentence does not name: withheld, not shown short.
    expect(screen.queryByTestId('rule-overview-distribution-act-a')).toBeNull();
    expect(screen.getByTestId('rule-overview-behavior-act-a').textContent).toBe('智能体之后的行为是否改变，目前没有测量。');
    expect(textOutsideDetails(card('a'))).not.toMatch(/被拦下|拦下了/);
  });

  it('states the split when its three numbers are the whole of it', async () => {
    serve(ok(summary([entry({ id: 'b', checked: 9, counts: { blocked: 4, not_triggered: 3, undecidable: 2 } })])));
    await renderOverview();
    expect(screen.getByTestId('rule-overview-distribution-act-b').textContent).toBe('9 次工具调用检查：4 次判定需要处理，3 次未触发，2 次无法判断。');
  });

  it('a shadow rule keeps its plain sentence even when its level could not act', async () => {
    serve(ok(summary([entry({ id: 's', mode: 'shadow', start: 'pushback', counts: { pushback_would_send: 2 }, impact: { evaluationPoint: 'turn_end' } })])));
    await renderOverview();
    expect(screen.queryByTestId('rule-overview-restricted-act-s')).toBeNull();
    expect(screen.getByTestId('rule-overview-impact-act-s').textContent).toBe('回复结束后检查：观察期内有 2 次本会要求补做，都没有打扰智能体。');
    expect(badge('s').getAttribute('data-badge-kind')).toBe('shadow');
  });

  it('a rule with no verdicts states where it is checked, and shows no split', async () => {
    serve(ok(summary([entry({ id: 'a' })])));
    await renderOverview();
    expect(screen.getByTestId('rule-overview-check-point-act-a').textContent).toBe('检查时点 工具调用前检查');
    expect(screen.queryByTestId('rule-overview-distribution-act-a')).toBeNull();
    expect(screen.queryByTestId('rule-overview-behavior-act-a')).toBeNull();
  });

  it('states when the data was read and since when it counts', async () => {
    serve(ok(summary([entry({ id: 'a' })])));
    await renderOverview();
    expect(screen.getByTestId('rule-overview-data-time').textContent).toBe(
      `数据取于 ${momentTime('2026-12-21T08:00:00.000Z', 'zh-CN')}，统计 ${momentTime('2026-12-14T08:00:00.000Z', 'zh-CN')} 以来的情况。`,
    );
  });

  it('says the list is incomplete when a rule could not be read', async () => {
    serve(ok(summary([entry({ id: 'a' }), entry({ id: 'b', mode: 'trial' })])));
    await renderOverview();
    expect(screen.queryByTestId('rule-overview-card-act-b')).toBeNull();
    expect(screen.getByTestId('rule-overview-unreadable').textContent).toBe('有规则的活动读不出来，这个列表不完整。');
  });
});
