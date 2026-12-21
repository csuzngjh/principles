// @vitest-environment jsdom
/**
 * Rule_Panel restructure tests (rule-policy-owner-visibility task 5.4, Requirements 4.1, 5.1-5.7).
 *
 * The panel renders through a REAL i18next instance loaded from zh-CN.json and en.json, so the
 * localized plain words are asserted instead of raw keys. Only the network edge is mocked.
 */
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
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

    expect(optionValues(start)).toEqual(['observe', 'remind', 'block']);
    expect(optionTexts(start)).toEqual(['只观察', '提醒', '拦截']);

    expect(optionValues(escalate)).toEqual(['never', '1', '2', '3', '4', '5']);
    const escalateTexts = optionTexts(escalate);
    expect(escalateTexts[0]).toBe('永不升级');
    expect(escalateTexts.slice(1)).toEqual([1, 2, 3, 4, 5].map((n) => `提醒送达 ${n} 次后升级`));

    expect(optionValues(quota)).toEqual(['0', '1', '2', '3']);
    expect(optionTexts(quota)).toEqual(['0 次', '1 次', '2 次', '3 次']);

    const raw = new Set(['observe', 'remind', 'block', 'never', '0', '1', '2', '3', '4', '5']);
    for (const text of [...optionTexts(start), ...escalateTexts, ...optionTexts(quota)]) expect(raw.has(text)).toBe(false);
  });

  it('labels the options in English too', async () => {
    await i18n.changeLanguage('en');
    vi.mocked(fetchRulePolicyOverview).mockResolvedValue({ success: true, data: overview({ challengers: [challenger('chal-1')] }) });
    renderPanel();
    const start = await screen.findByTestId('challenger-enforcement-chal-1-start');
    expect(optionTexts(start)).toEqual(['Observe only', 'Remind', 'Block']);
    expect(optionValues(start)).toEqual(['observe', 'remind', 'block']);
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
    expect(text).toContain('当前生效执行力度：直接拦下；每个会话最多允许申辩 1 次。');
    expect(text).toContain('建议执行力度：先提醒智能体；提醒送达 2 次后加严；不允许智能体申辩。');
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
    expect((await screen.findByTestId('judgment-summary-d-live-block')).textContent).toBe('正式运行 · 拦下');
    expect(screen.getByTestId('judgment-summary-d-shadow-remind').textContent).toBe('观察期 · 提醒');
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
