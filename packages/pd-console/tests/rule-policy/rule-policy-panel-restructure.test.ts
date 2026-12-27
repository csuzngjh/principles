// @vitest-environment jsdom
/**
 * Rule_Panel restructure tests (rule-policy-owner-visibility task 5.4, Requirements 4.1, 5.1-5.7).
 *
 * The panel renders through a REAL i18next instance loaded from zh-CN.json and en.json, so the
 * localized plain words are asserted instead of raw keys. Only the network edge is mocked.
 */
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RulePolicyGovernancePanel, useRulePolicyOverview } from '../../src/ui/pages/activation/RulePolicyGovernancePanel.js';
import { fetchRulePolicyOverview, mutateRulePolicy } from '../../src/ui/api.js';

vi.mock('../../src/ui/api.js', () => ({
  fetchRulePolicyOverview: vi.fn(),
  fetchRuleActivitySummary: vi.fn(async () => ({ success: true, data: { generatedAt: '2026-01-01T00:00:00.000Z', windowDays: 7, entries: [], unavailable: [] } })),
  mutateRulePolicy: vi.fn(async () => ({ success: true, data: { ok: true } })),
}));

vi.mock('react-i18next', async () => {
  const { createInstance } = await import('i18next');
  const zhJson = (await import('../../src/ui/i18n/zh-CN.json')).default;
  const enJson = (await import('../../src/ui/i18n/en.json')).default;
  const instance = createInstance();
  await instance.init({
    lng: 'zh-CN',
    resources: { 'zh-CN': { translation: zhJson }, en: { translation: enJson } },
    interpolation: { escapeValue: false },
  });
  const t = (key: string, options?: Record<string, unknown>) => String(instance.t(key, options as never));
  return { useTranslation: () => ({ t, i18n: instance }) };
});

const zh = (await import('../../src/ui/i18n/zh-CN.json', { with: { type: 'json' } })).default;
const en = (await import('../../src/ui/i18n/en.json', { with: { type: 'json' } })).default;
const { useTranslation } = await import('react-i18next');
const i18n = useTranslation().i18n;

const observeOnly = { start: 'observe', escalateAfterReminders: null, waiverQuota: 0 };

function overview(patch: Record<string, unknown> = {}) {
  return {
    strictness: { value: 'medium', triggerBudget: 0.25, configured: true, status: 'ok' },
    lineages: [], challengers: [], recentJudgments: [], sessions: [], factRequests: [], unavailable: [], ...patch,
  };
}

function challenger(id: string, patch: Record<string, unknown> = {}) {
  return {
    activationId: id, artifactId: `art-${id}`, ruleLineageId: `lineage-${id}`, activatedAt: '2026-01-01T00:00:00Z',
    enforcement: observeOnly,
    trial: { complete: false, applicableJudgments: 7, remainingJudgments: 43, remainingMs: 1000 },
    comparison: { pairedDecisions: 5, unchanged: 4, changed: 1, moreBlocks: 1, fewerBlocks: 0, liveDecisions: 5, challengerDecisions: 5 },
    ...patch,
  };
}

function MountedGovernancePanel() {
  const read = useRulePolicyOverview(true);
  return React.createElement(RulePolicyGovernancePanel, { read });
}
function renderPanel() {
  return render(React.createElement(MemoryRouter, null, React.createElement(MountedGovernancePanel)));
}
async function technicalDetails(): Promise<HTMLDetailsElement> {
  return (await screen.findByTestId('rule-policy-technical-details')) as HTMLDetailsElement;
}
/** Simulate the Owner clicking the <summary>: flip `open`, then deliver the toggle event. */
function ownerToggles(details: HTMLDetailsElement, open: boolean) {
  details.open = open;
  fireEvent(details, new Event('toggle'));
}
function optionTexts(select: HTMLElement): string[] {
  return Array.from(select.querySelectorAll('option')).map((option) => option.textContent ?? '');
}
function optionValues(select: HTMLElement): string[] {
  return Array.from(select.querySelectorAll('option')).map((option) => (option as HTMLOptionElement).value);
}

afterEach(() => cleanup());

beforeEach(async () => {
  await i18n.changeLanguage('zh-CN');
  vi.mocked(fetchRulePolicyOverview).mockReset();
  vi.mocked(mutateRulePolicy).mockClear();
  vi.mocked(fetchRulePolicyOverview).mockResolvedValue({ success: true, data: overview() });
});

describe('Requirement 4.1: rule overview sits above the technical details', () => {
  it('renders rule-overview before rule-policy-technical-details in DOM order', async () => {
    renderPanel();
    const details = await technicalDetails();
    const overviewEl = await screen.findByTestId('rule-overview');
    expect(overviewEl.compareDocumentPosition(details) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(details.contains(overviewEl)).toBe(false);
  });

  it('still renders the overview, above the error box, when the overview read fails', async () => {
    vi.mocked(fetchRulePolicyOverview).mockResolvedValue({ success: false, error: 'boom' });
    renderPanel();
    const errorBox = await screen.findByTestId('rule-policy-error');
    const overviewEl = await screen.findByTestId('rule-overview');
    expect(overviewEl.compareDocumentPosition(errorBox) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});

describe('Requirement 5.1: technical sections live inside a collapsed details element', () => {
  it('nests every former section in the closed details when there is no challenger', async () => {
    vi.mocked(fetchRulePolicyOverview).mockResolvedValue({ success: true, data: overview({
      lineages: [{ ruleLineageId: 'lin-1', ruleId: 'rule-a', artifactId: 'art-a', enforcement: observeOnly, metrics: { status: 'ok' }, versions: [] }],
      recentJudgments: [{ decisionId: 'd-1', ruleId: 'rule-a', mode: 'live', decidedAt: '2026-01-01T00:00:00Z', conclusion: 'block', hostSessionId: 's1', labels: [] }],
    }) });
    renderPanel();
    const details = await technicalDetails();
    for (const id of ['strictness-card', 'lineage-list', 'recent-judgments', 'fact-requests', 'policy-sessions']) {
      expect(details.contains(await screen.findByTestId(id))).toBe(true);
    }
    expect(screen.queryByTestId('challenger-list')).toBeNull();
    expect(details.open).toBe(false);
    expect(details.hasAttribute('open')).toBe(false);
  });

  it('nests the challenger list in the details as well', async () => {
    vi.mocked(fetchRulePolicyOverview).mockResolvedValue({ success: true, data: overview({ challengers: [challenger('chal-1')] }) });
    renderPanel();
    const details = await technicalDetails();
    expect(details.contains(await screen.findByTestId('challenger-list'))).toBe(true);
  });
});

describe('Requirement 5.3: details open while a challenger awaits the Owner', () => {
  it('is open on first render when at least one challenger exists', async () => {
    vi.mocked(fetchRulePolicyOverview).mockResolvedValue({ success: true, data: overview({ challengers: [challenger('chal-1')] }) });
    renderPanel();
    const details = await technicalDetails();
    await waitFor(() => expect(details.open).toBe(true));
  });

  it('opens when a challenger appears after a reload', async () => {
    vi.mocked(fetchRulePolicyOverview)
      .mockResolvedValueOnce({ success: true, data: overview() })
      .mockResolvedValue({ success: true, data: overview({ challengers: [challenger('chal-late')] }) });
    renderPanel();
    const details = await technicalDetails();
    expect(details.open).toBe(false);
    fireEvent.click(await screen.findByTestId('strictness-strict'));
    await waitFor(() => expect(screen.queryByTestId('challenger-chal-late')).not.toBeNull());
    await waitFor(() => expect((screen.getByTestId('rule-policy-technical-details') as HTMLDetailsElement).open).toBe(true));
  });

  it('keeps the details closed after the Owner closes them while no challenger exists', async () => {
    renderPanel();
    const details = await technicalDetails();
    ownerToggles(details, true);
    await waitFor(() => expect(details.open).toBe(true));
    ownerToggles(details, false);
    fireEvent.click(await screen.findByTestId('strictness-strict'));
    await waitFor(() => expect(vi.mocked(fetchRulePolicyOverview)).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.getByTestId('strictness-strict').hasAttribute('disabled')).toBe(false));
    expect((screen.getByTestId('rule-policy-technical-details') as HTMLDetailsElement).open).toBe(false);
  });

  it('never closes the details on the Owner\'s behalf once a challenger opened them', async () => {
    vi.mocked(fetchRulePolicyOverview)
      .mockResolvedValueOnce({ success: true, data: overview({ challengers: [challenger('chal-1')] }) })
      .mockResolvedValue({ success: true, data: overview() });
    renderPanel();
    const details = await technicalDetails();
    await waitFor(() => expect(details.open).toBe(true));
    fireEvent.click(await screen.findByTestId('strictness-strict'));
    await waitFor(() => expect(screen.queryByTestId('challenger-list')).toBeNull());
    expect((screen.getByTestId('rule-policy-technical-details') as HTMLDetailsElement).open).toBe(true);
  });
});

describe('Requirement 5.2: controls inside the details stay connected', () => {
  it('strictness button still posts /strictness', async () => {
    renderPanel();
    fireEvent.click(await screen.findByTestId('strictness-strict'));
    await waitFor(() => expect(vi.mocked(mutateRulePolicy)).toHaveBeenCalledWith('/strictness', { strictness: 'strict' }));
  });

  it('approve and reject still post the challenger decision payloads', async () => {
    vi.mocked(fetchRulePolicyOverview).mockResolvedValue({ success: true, data: overview({ challengers: [challenger('chal-1')] }) });
    renderPanel();
    const card = await screen.findByTestId('challenger-chal-1');
    fireEvent.change(card.querySelector('input')!, { target: { value: 'Owner reviewed the comparison' } });
    fireEvent.click(screen.getByTestId('approve-chal-1'));
    await waitFor(() => expect(vi.mocked(mutateRulePolicy)).toHaveBeenCalledWith('/challenger/chal-1/approve', { note: 'Owner reviewed the comparison', enforcement: observeOnly }));
    await waitFor(() => expect(screen.getByTestId('reject-chal-1').hasAttribute('disabled')).toBe(false));
    fireEvent.click(screen.getByTestId('reject-chal-1'));
    await waitFor(() => expect(vi.mocked(mutateRulePolicy)).toHaveBeenCalledWith('/challenger/chal-1/reject', { reason: 'Owner reviewed the comparison' }));
  });

  it('rollback still posts the explicit target, current artifact and note', async () => {
    vi.mocked(fetchRulePolicyOverview).mockResolvedValue({ success: true, data: overview({
      lineages: [{ ruleLineageId: 'lin-1', ruleId: 'rule-a', artifactId: 'art-current', enforcement: observeOnly, metrics: { status: 'ok' }, versions: [
        { artifactId: 'art-old', versionSequence: 1, ownerApproved: true, activeMode: null },
        { artifactId: 'art-current', versionSequence: 2, ownerApproved: true, activeMode: 'live' },
      ] }],
    }) });
    renderPanel();
    const card = await screen.findByTestId('lineage-lin-1');
    const button = screen.getByTestId('rollback-lin-1');
    expect(button.hasAttribute('disabled')).toBe(true);
    fireEvent.change(screen.getByTestId('rollback-version-lin-1'), { target: { value: 'art-old' } });
    fireEvent.change(card.querySelector('input')!, { target: { value: 'Owner wants version 1 restored' } });
    fireEvent.click(button);
    await waitFor(() => expect(vi.mocked(mutateRulePolicy)).toHaveBeenCalledWith('/rollback', { targetArtifactId: 'art-old', currentArtifactId: 'art-current', note: 'Owner wants version 1 restored', enforcement: observeOnly }));
  });
});

describe('Requirement 5.4: enforcement picker uses plain words and keeps machine values', () => {
  it('labels start, escalation and quota options in zh-CN while the option values stay machine values', async () => {
    vi.mocked(fetchRulePolicyOverview).mockResolvedValue({ success: true, data: overview({ challengers: [challenger('chal-1')] }) });
    renderPanel();
    const start = await screen.findByTestId('challenger-enforcement-chal-1-start');
    const escalate = screen.getByTestId('challenger-enforcement-chal-1-escalate');
    const quota = screen.getByTestId('challenger-enforcement-chal-1-quota');

    // Without a judgement from the server every level is listed, including the fourth (pushback).
    expect(optionValues(start)).toEqual(['observe', 'remind', 'block', 'pushback']);
    expect(optionTexts(start)).toEqual(['只观察', '提醒', '拦截', '要求补做']);

    expect(optionValues(escalate)).toEqual(['never', '1', '2', '3', '4', '5']);
    const escalateTexts = optionTexts(escalate);
    expect(escalateTexts[0]).toBe('永不升级');
    expect(escalateTexts.slice(1)).toEqual([1, 2, 3, 4, 5].map((n) => `提醒送达 ${n} 次后升级`));

    expect(optionValues(quota)).toEqual(['0', '1', '2', '3']);
    expect(optionTexts(quota)).toEqual(['0 次', '1 次', '2 次', '3 次']);

    const raw = new Set(['observe', 'remind', 'block', 'pushback', 'never', '0', '1', '2', '3', '4', '5']);
    for (const text of [...optionTexts(start), ...escalateTexts, ...optionTexts(quota)]) expect(raw.has(text)).toBe(false);
  });

  it('labels the options in English too', async () => {
    await i18n.changeLanguage('en');
    vi.mocked(fetchRulePolicyOverview).mockResolvedValue({ success: true, data: overview({ challengers: [challenger('chal-1')] }) });
    renderPanel();
    const start = await screen.findByTestId('challenger-enforcement-chal-1-start');
    expect(optionTexts(start)).toEqual(['Observe only', 'Remind', 'Block', 'Ask for a follow-up']);
    expect(optionValues(start)).toEqual(['observe', 'remind', 'block', 'pushback']);
    expect(optionTexts(screen.getByTestId('challenger-enforcement-chal-1-escalate'))[0]).toBe('never escalate');
  });
});

describe('Requirement 5.5: enforcement reads as a sentence', () => {
  it('renders current and suggested enforcement without the raw "start, escalation, quota" fragments', async () => {
    vi.mocked(fetchRulePolicyOverview).mockResolvedValue({ success: true, data: overview({ challengers: [challenger('chal-1', {
      currentLive: { enforcement: { start: 'block', escalateAfterReminders: null, waiverQuota: 1 } },
      suggestedEnforcement: { start: 'remind', escalateAfterReminders: 2, waiverQuota: 0 },
    })] }) });
    renderPanel();
    const card = await screen.findByTestId('challenger-chal-1');
    const text = card.textContent ?? '';
    expect(text).toContain('当前生效执行力度：发现不符时请求拦截；每个会话最多允许申辩 1 次。');
    expect(text).toContain('建议执行力度：发现不符时先提醒智能体；提醒送达 2 次后加严；不允许智能体申辩。');
    expect(text).not.toMatch(/quota/i);
    expect(text).not.toMatch(/\b(observe|remind|block),/);
    expect(text).not.toMatch(/\bnever\b/);
  });
});

describe('Requirement 5.6: recent judgments show localized mode and conclusion', () => {
  const judgment = (decisionId: string, mode: string, conclusion: string) => ({ decisionId, ruleId: 'rule-a', mode, decidedAt: '2026-01-01T00:00:00Z', conclusion, hostSessionId: 's1', labels: [] });

  it('translates known modes and conclusions', async () => {
    vi.mocked(fetchRulePolicyOverview).mockResolvedValue({ success: true, data: overview({ recentJudgments: [
      judgment('d-live-block', 'live', 'block'),
      judgment('d-shadow-remind', 'shadow', 'remind'),
    ] }) });
    renderPanel();
    expect((await screen.findByTestId('judgment-summary-d-live-block')).textContent).toBe('正式运行 · 判定应拦截');
    expect(screen.getByTestId('judgment-summary-d-shadow-remind').textContent).toBe('观察期 · 提醒');
  });

  it('shows block feedback only for a server-confirmed eligible verdict and keeps pain links', async () => {
    vi.mocked(fetchRulePolicyOverview).mockResolvedValue({ success: true, data: overview({ recentJudgments: [
      { ...judgment('eligible', 'live', 'block'), blockLabelEligible: true },
      { ...judgment('observe', 'live', 'observe'), blockLabelEligible: false },
      { ...judgment('turn-block', 'live', 'block'), blockLabelEligible: false },
      judgment('old-dto', 'live', 'block'),
    ] }) });
    renderPanel();
    const eligible = within(await screen.findByTestId('judgment-eligible'));
    expect(eligible.getByRole('button', { name: '拦对了' })).toBeTruthy();
    expect(eligible.getByRole('button', { name: '拦错了' })).toBeTruthy();
    for (const id of ['observe', 'turn-block', 'old-dto']) {
      const other = within(screen.getByTestId(`judgment-${id}`));
      expect(other.queryByRole('button', { name: '拦对了' })).toBeNull();
      expect(other.queryByRole('button', { name: '拦错了' })).toBeNull();
      expect(other.getByRole('link')).toBeTruthy();
    }
  });

  it('falls back to the raw value for an unknown mode or conclusion without crashing', async () => {
    vi.mocked(fetchRulePolicyOverview).mockResolvedValue({ success: true, data: overview({ recentJudgments: [
      judgment('d-unknown', 'mystery_mode', 'brand_new_conclusion'),
    ] }) });
    renderPanel();
    expect((await screen.findByTestId('judgment-summary-d-unknown')).textContent).toBe('mystery_mode · brand_new_conclusion');
  });
});

describe('Requirement 5.7: subtitle is plain language', () => {
  it('zh-CN subtitle avoids 挑战者 / 影子 / 生效 in the locale file and on screen', async () => {
    const subtitle = zh.pages.rulePolicy.subtitle;
    expect(subtitle).not.toMatch(/挑战者|影子|生效/);
    renderPanel();
    await screen.findByTestId('rule-policy-panel');
    const rendered = screen.getByText(subtitle);
    expect(rendered.textContent).toBe(subtitle);
    expect(rendered.textContent).not.toMatch(/挑战者|影子|生效/);
  });

  it('English subtitle avoids challenger / shadow / live in the locale file and on screen', async () => {
    await i18n.changeLanguage('en');
    const subtitle = en.pages.rulePolicy.subtitle;
    expect(subtitle).not.toMatch(/\b(challenger|shadow|live)\b/i);
    renderPanel();
    await screen.findByTestId('rule-policy-panel');
    const rendered = screen.getByText(subtitle);
    expect(rendered.textContent).toBe(subtitle);
    expect(rendered.textContent).not.toMatch(/\b(challenger|shadow|live)\b/i);
  });
});

// ─── SPEC-PD-RULE-POLICY-IMPACT-001 R1: the levels the server refuses cannot be approved ───

/** The server's judgement for a rule judged before a tool call on a host with no reminder channel. */
const TOOL_CALL_WITHOUT_REMIND = {
  evaluationPoint: 'tool_call', allowedStarts: ['observe', 'block'],
  unavailable: [{ start: 'remind', reason: 'host_capability_unavailable' }, { start: 'pushback', reason: 'incompatible_enforcement' }],
};
/** The server's judgement for a rule judged after the turn on a host that can ask for a follow-up turn. */
const TURN_END_WITH_PUSHBACK = {
  evaluationPoint: 'turn_end', allowedStarts: ['observe', 'pushback'],
  unavailable: [{ start: 'remind', reason: 'incompatible_enforcement' }, { start: 'block', reason: 'incompatible_enforcement' }],
};

function startOptions(select: HTMLElement): Array<[string, boolean, string]> {
  return Array.from(select.querySelectorAll('option')).map((option) => {
    const element = option as HTMLOptionElement;
    return [element.value, element.disabled, element.textContent ?? ''];
  });
}

describe('SPEC-PD-RULE-POLICY-IMPACT-001 R1: a level the server refuses is visible with its reason, and cannot be approved', () => {
  it('lists every level, refuses the ones the server refuses with its reason, and states where the rule is checked', async () => {
    vi.mocked(fetchRulePolicyOverview).mockResolvedValue({ success: true, data: overview({ challengers: [challenger('chal-1', {
      enforcement: observeOnly, enforcementOptions: TOOL_CALL_WITHOUT_REMIND,
    })] }) });
    renderPanel();
    const start = await screen.findByTestId('challenger-enforcement-chal-1-start');
    expect(startOptions(start)).toEqual([
      ['observe', false, '只观察'],
      ['remind', true, '提醒 · 当前宿主没有所需通道'],
      ['block', false, '拦截'],
      ['pushback', true, '要求补做 · 在规则判定的时点无法生效'],
    ]);
    expect(screen.getByTestId('challenger-enforcement-chal-1-start-point').textContent).toBe('这条规则在工具调用发生前检查，可以在操作执行之前处理。');
    expect(screen.getByTestId('challenger-enforcement-chal-1-start-unoffered').textContent).toBe('提醒: 当前宿主没有所需通道要求补做: 在规则判定的时点无法生效');
  });

  it('keeps approve unavailable while the selected level is one the server refuses, even with a note', async () => {
    // The challenger runs at remind; the rule's check point makes that level unusable.
    const atRemind = { start: 'remind', escalateAfterReminders: 2, waiverQuota: 0 };
    vi.mocked(fetchRulePolicyOverview).mockResolvedValue({ success: true, data: overview({ challengers: [challenger('chal-1', { enforcement: atRemind, enforcementOptions: TOOL_CALL_WITHOUT_REMIND })] }) });
    renderPanel();
    const card = await screen.findByTestId('challenger-chal-1');
    fireEvent.change(card.querySelector('input')!, { target: { value: 'Owner reviewed the comparison' } });
    expect(screen.getByTestId('approve-chal-1').hasAttribute('disabled')).toBe(true);
    expect(screen.getByTestId('reject-chal-1').hasAttribute('disabled')).toBe(false);
    expect(vi.mocked(mutateRulePolicy)).not.toHaveBeenCalled();

    fireEvent.change(screen.getByTestId('challenger-enforcement-chal-1-start'), { target: { value: 'block' } });
    expect(screen.getByTestId('approve-chal-1').hasAttribute('disabled')).toBe(false);
    fireEvent.click(screen.getByTestId('approve-chal-1'));
    await waitFor(() => expect(vi.mocked(mutateRulePolicy)).toHaveBeenCalledWith('/challenger/chal-1/approve', {
      note: 'Owner reviewed the comparison', enforcement: { start: 'block', escalateAfterReminders: null, waiverQuota: 0 },
    }));
  });

  it('rollback to a version whose rule is judged after the turn needs a level that rule can act on', async () => {
    vi.mocked(fetchRulePolicyOverview).mockResolvedValue({ success: true, data: overview({
      lineages: [{
        ruleLineageId: 'lin-1', ruleId: 'rule-a', artifactId: 'art-current',
        enforcement: { start: 'block', escalateAfterReminders: null, waiverQuota: 0 }, metrics: { status: 'ok' }, versions: [
          { artifactId: 'art-old', versionSequence: 1, ownerApproved: true, activeMode: null, enforcementOptions: TURN_END_WITH_PUSHBACK },
          { artifactId: 'art-current', versionSequence: 2, ownerApproved: true, activeMode: 'live' },
        ],
      }],
    }) });
    renderPanel();
    const card = await screen.findByTestId('lineage-lin-1');
    fireEvent.change(screen.getByTestId('rollback-version-lin-1'), { target: { value: 'art-old' } });
    fireEvent.change(card.querySelector('input')!, { target: { value: 'Owner wants version 1 restored' } });
    // The live level (block) is selected by default; the target's rule cannot act on it.
    expect(screen.getByTestId('rollback-lin-1').hasAttribute('disabled')).toBe(true);
    // The level picker of a lineage is keyed by the lineage's current artifact.
    expect(screen.getByTestId('rollback-art-current-start-point').textContent).toBe('这条规则在一次回复结束后才检查，无法撤回已经发出的回复。');

    fireEvent.change(screen.getByTestId('rollback-art-current-start'), { target: { value: 'pushback' } });
    expect(screen.getByTestId('rollback-lin-1').hasAttribute('disabled')).toBe(false);
    fireEvent.click(screen.getByTestId('rollback-lin-1'));
    await waitFor(() => expect(vi.mocked(mutateRulePolicy)).toHaveBeenCalledWith('/rollback', {
      targetArtifactId: 'art-old', currentArtifactId: 'art-current', note: 'Owner wants version 1 restored',
      enforcement: { start: 'pushback', escalateAfterReminders: null, waiverQuota: 0 },
    }));
  });

  it('without a judgement from the server every level stays selectable and no check point is stated', async () => {
    vi.mocked(fetchRulePolicyOverview).mockResolvedValue({ success: true, data: overview({ challengers: [challenger('chal-1')] }) });
    renderPanel();
    const start = await screen.findByTestId('challenger-enforcement-chal-1-start');
    expect(startOptions(start).map(([value, disabled]) => [value, disabled])).toEqual([['observe', false], ['remind', false], ['block', false], ['pushback', false]]);
    expect(screen.queryByTestId('challenger-enforcement-chal-1-start-point')).toBeNull();
    expect(screen.queryByTestId('challenger-enforcement-chal-1-start-unoffered')).toBeNull();
  });

  it('a judgement the page cannot read is not treated as a restriction', async () => {
    vi.mocked(fetchRulePolicyOverview).mockResolvedValue({ success: true, data: overview({ challengers: [challenger('chal-1', {
      enforcementOptions: { evaluationPoint: 'tool_call', allowedStarts: ['observe'], unavailable: [] },
    })] }) });
    renderPanel();
    const start = await screen.findByTestId('challenger-enforcement-chal-1-start');
    // Half a list (a level neither offered nor refused) is not a judgement: every level stays open and the server still refuses what it must.
    expect(startOptions(start).map(([value, disabled]) => [value, disabled])).toEqual([['observe', false], ['remind', false], ['block', false], ['pushback', false]]);
    expect(screen.queryByTestId('challenger-enforcement-chal-1-start-point')).toBeNull();
  });

  it('says the reasons in English too', async () => {
    await i18n.changeLanguage('en');
    vi.mocked(fetchRulePolicyOverview).mockResolvedValue({ success: true, data: overview({ challengers: [challenger('chal-1', {
      enforcement: observeOnly, enforcementOptions: TURN_END_WITH_PUSHBACK,
    })] }) });
    renderPanel();
    const start = await screen.findByTestId('challenger-enforcement-chal-1-start');
    expect(startOptions(start)).toEqual([
      ['observe', false, 'Observe only'],
      ['remind', true, 'Remind · cannot act at the point where the rule is judged'],
      ['block', true, 'Block · cannot act at the point where the rule is judged'],
      ['pushback', false, 'Ask for a follow-up'],
    ]);
    expect(screen.getByTestId('challenger-enforcement-chal-1-start-point').textContent).toBe('This rule is checked after a reply has ended. A reply that was already sent cannot be taken back.');
  });
});

describe('SPEC-PD-RULE-POLICY-DECISION-CHAIN-001 v0.4 §8.3.2: localized enums and honest scope note', () => {
  const RAW_SNAKE_ENUMS = [
    'await_owner',
    'scoped_write',
    'read_only',
    'not_applicable',
    'unproven_target',
    'trajectory_unavailable',
    'write_out_of_scope',
    'write_before_owner_approval',
    'execute_before_owner_approval',
    'write_in_read_only',
    'mutating_execute_in_read_only',
    'active_in_workspace',
    'inactive_in_workspace',
    'unknown_id',
  ];

  it('localizes all decision-chain enums and scope note in zh-CN with zero raw snake_case leaks', async () => {
    vi.mocked(fetchRulePolicyOverview).mockResolvedValue({ success: true, data: overview({
      decisionBasisSummary: {
        windowDays: 7,
        windowSince: '2025-12-25T00:00:00Z',
        totalDeclarations: 2,
        checkableCount: 2,
        consistentCount: 1,
        mismatchCount: 1,
        tensionCount: 1,
        consistentRate: 0.5,
        byPrinciple: [{ principleId: 'p1', displayLabel: '先查后改', title: '先查后改', status: 'active_in_workspace', citationCount: 2, overrideCount: 1 }],
        unreadableSessionCount: 0,
      },
      sessions: [{
        hostKind: 'codex', hostSessionId: 's-v2', projectWorkspacePath: '/w', lastAt: '2026-01-01T00:00:00Z', decisionCount: 1, blockedCount: 0,
        declarations: [
          {
            recordKind: 'declaration', revision: 1, recordedAt: '2026-01-01T00:00:00Z',
            content: { version: 2, mode: 'plan' },
            crossCheck: { acts: { investigate: { kind: 'reference', score: 1 } }, principles: { status: 'checked', entries: [{ principleId: 'p1', status: 'active_in_workspace' }] } },
            qualityLabels: [],
            decisionBasis: { principles: [{ principleId: 'p1', overridden: true }], rationale: 'Keep changes minimal.', conflictResolution: 'Deferred refactor.' },
            resolvedPrinciples: [{ principleId: 'p1', displayLabel: '先查后改', title: '先查后改', overridden: true, status: 'active_in_workspace' }],
            consistency: {
              targetId: 'codex:/w:s-v2:1',
              derivedPosture: 'scoped_write',
              status: 'mismatch',
              mismatchDetail: { tool: 'Write', kind: 'write', target: 'src/outside.ts', createdAt: '2026-01-01T00:00:10Z', reason: 'write_out_of_scope' },
              hasPrincipleTension: true,
              windowActionCount: 3,
              computedAt: '2026-01-01T00:01:00Z',
            },
            hasAssociatedRule: true,
            associatedRuleLineageId: 'lin-v2',
          },
        ],
      }],
    }) });

    renderPanel();
    const summary = await screen.findByTestId('decision-basis-summary');
    expect(summary.textContent).toContain('统计仅涵盖进入模式登记的关键决策');
    expect(summary.textContent).toContain('50%');

    const card = await screen.findByTestId('declaration-s-v2-1');
    const renderedText = card.textContent ?? '';
    expect(renderedText).toContain('限定范围写入');
    expect(renderedText).toContain('发现越界行为');
    expect(renderedText).toContain('写入超出声明范围');
    expect(renderedText).toContain('当前生效');
    expect(renderedText).toContain('Deferred refactor.');
    for (const rawEnum of RAW_SNAKE_ENUMS) {
      expect(renderedText).not.toContain(rawEnum);
    }
  });

  it('localizes decision-chain scope note and enums in English', async () => {
    await i18n.changeLanguage('en');
    vi.mocked(fetchRulePolicyOverview).mockResolvedValue({ success: true, data: overview({
      decisionBasisSummary: {
        windowDays: 7,
        windowSince: '2025-12-25T00:00:00Z',
        totalDeclarations: 0,
        checkableCount: 0,
        consistentCount: 0,
        mismatchCount: 0,
        tensionCount: 0,
        consistentRate: null,
        byPrinciple: [],
        unreadableSessionCount: 0,
      },
    }) });
    renderPanel();
    const emptySummary = await screen.findByTestId('decision-basis-summary-empty');
    expect(emptySummary.textContent).toContain('Covers only key decisions recorded via mode declarations');
    expect(emptySummary.textContent).not.toContain('0%');
  });

  it('never routes deviation-label action to /report-problem and hides rule actions when consistent', async () => {
    vi.mocked(fetchRulePolicyOverview).mockResolvedValue({ success: true, data: overview({
      sessions: [{
        hostKind: 'codex', hostSessionId: 's-guard', projectWorkspacePath: '/w', lastAt: '2026-01-01T00:00:00Z', decisionCount: 1, blockedCount: 0,
        declarations: [
          {
            recordKind: 'declaration', revision: 1, recordedAt: '2026-01-01T00:00:00Z',
            content: { version: 2, mode: 'plan' },
            crossCheck: { acts: {}, principles: { status: 'checked', entries: [] } },
            qualityLabels: [],
            decisionBasis: { principles: [], rationale: 'Stay in scope.' },
            resolvedPrinciples: [],
            consistency: {
              targetId: 'codex:/w:s-guard:1',
              derivedPosture: 'scoped_write',
              status: 'consistent',
              mismatchDetail: null,
              hasPrincipleTension: false,
              windowActionCount: 2,
              computedAt: '2026-01-01T00:01:00Z',
            },
            hasAssociatedRule: true,
            associatedRuleLineageId: 'lin-guard',
            associatedActivationId: 'act-guard',
          },
          {
            recordKind: 'declaration', revision: 2, recordedAt: '2026-01-01T00:02:00Z',
            content: { version: 2, mode: 'plan' },
            crossCheck: { acts: {}, principles: { status: 'checked', entries: [] } },
            qualityLabels: [],
            decisionBasis: { principles: [], rationale: 'Stay in scope.' },
            resolvedPrinciples: [],
            consistency: {
              targetId: 'codex:/w:s-guard:2',
              derivedPosture: 'scoped_write',
              status: 'mismatch',
              mismatchDetail: { tool: 'Write', kind: 'write', target: 'src/outside.ts', createdAt: '2026-01-01T00:02:10Z', reason: 'write_out_of_scope' },
              hasPrincipleTension: false,
              windowActionCount: 2,
              computedAt: '2026-01-01T00:03:00Z',
            },
            hasAssociatedRule: true,
            associatedRuleLineageId: 'lin-guard',
            associatedActivationId: 'act-guard',
            associatedDecisionId: 'dec-guard',
            associatedArtifactId: 'art-guard',
            mismatchToolCallId: 42,
            missedBlockTarget: {
              ruleLineageId: 'lin-guard',
              artifactId: 'art-guard',
              activationId: 'act-guard',
              decisionId: 'dec-guard',
              toolCallId: 42,
            },
          },
        ],
      }],
    }) });

    renderPanel();
    await screen.findByTestId('declaration-s-guard-1');
    expect(screen.queryByTestId('causal-action-rule-s-guard-1')).toBeNull();
    expect(screen.queryByTestId('causal-action-deviation-s-guard-1')).toBeNull();
    const mismatchCard = await screen.findByTestId('declaration-s-guard-2');
    expect(mismatchCard.querySelector('a[href*="/report-problem"]')).toBeNull();
    expect(screen.getByTestId('causal-action-rule-s-guard-2').getAttribute('href')).toBe('/activation?activationId=act-guard');
    expect(screen.getByTestId('causal-action-deviation-s-guard-2').tagName).toBe('BUTTON');
  });
});
