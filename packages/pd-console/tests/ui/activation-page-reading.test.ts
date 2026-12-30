// @vitest-environment jsdom
/**
 * 生效页阅读版式回归（PR #2646，Owner 决策 B）。
 *
 * 版式采用本 PR 的精简版本：无摘要行、无统一 Hero 页头、待上线与已激活各自
 * 独立分区。主线 #2645 中与版式无关的正确性修复仍然保留，因此这里锁的是：
 * 1. 加载/失败/成功共用同一外壳与同一页头（失败不换一套外观）。
 * 2. 待上线与已激活是各自独立的分区；没有待上线规则时该分区不渲染，也不存在
 *    隐藏的分栏外壳（本 PR 版式没有两栏）。
 * 3. PRI-590 的"页面级"证据覆盖披露留在页面级，不被塞进"已激活"分区。
 * 4. F.5 能力边界声明始终可见，且不在任何分区内部。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { fetchReceiptCounts, fetchLifecycleMetrics, fetchRulePolicyOverview, releaseRuleCodePause, pauseAllRuleCode, ruleCodeDecision } from '../../src/ui/api.js';
import { ActivationPage } from '../../src/ui/pages/activation/ActivationPage.js';
import type { ActivationRecordData, ActivationsData } from '../../src/ui/api.js';

const { tStub, i18nStub, mockFetchAllActivations } = vi.hoisted(() => {
  const translations: Record<string, string> = {
    'pages.activation.title': 'Activation Status',
    'pages.activation.subtitle': 'Which approved principles are actually in effect?',
    'pages.activation.sectionActive': 'Active principles',
    'pages.activation.sectionInactive': 'Inactive principles',
    'pages.activation.sectionNeverActivated': 'Approved but never activated',
    'pages.activation.pendingRules': 'Rules awaiting live decision',
    'pages.activation.pendingRulesDescription': 'Shadow Observation has produced a separate queue.',
    'pages.activation.emptyPendingRules': 'No shadow-observed rules are awaiting rollout right now.',
    'pages.activation.emptyActive': 'No active principles yet.',
    'pages.activation.loadError': 'Failed to load activation status',
    'pages.activation.boundaryLabel': 'Capability boundary',
    'pages.activation.boundaryText': 'Counts are retention-bounded and may include agent self-reports.',
  };
  const t = (key: string) => translations[key] ?? key;
  return { tStub: t, i18nStub: { language: 'en' }, mockFetchAllActivations: vi.fn() };
});

const RECEIPT_COUNTS_OK = {
  success: true,
  data: {
    status: 'ok',
    counts: [{ principleId: 'p-active', effectCount: 1, presenceCount: 2, lastEffectAt: null }],
    coverage: {
      sourceStatus: 'available',
      validationStatus: 'valid',
      observedFrom: '2026-11-01T00:00:00.000Z',
      asOf: '2026-11-14T00:00:00.000Z',
      retentionPolicyDays: 30,
    },
  },
};

vi.mock('../../src/ui/api.js', () => ({
  fetchAllActivations: () => mockFetchAllActivations(),
  fetchRuleActivitySummary: vi.fn(async () => ({ success: true, data: { generatedAt: '2026-01-01T00:00:00.000Z', windowDays: 7, entries: [], unavailable: [] } })),
  fetchRulePolicyOverview: vi.fn(async () => ({ success: true, data: { strictness: { value: 'medium' } } })),
  fetchReceiptCounts: vi.fn(async () => RECEIPT_COUNTS_OK),
  fetchLifecycleMetrics: vi.fn(async () => ({ success: false, error: 'not used' })),
  fetchOwnerDecisionLibrary: vi.fn(async () => ({ success: false, error: 'not used' })),
  disableActivation: vi.fn(),
  fetchRuleCodeOwnerReview: vi.fn(async () => ({ success: true, data: null })),
  fetchApprovedRuleRevisionPreview: vi.fn(),
  reviseApprovedRuleOnce: vi.fn(),
  proposePromptRevision: vi.fn(),
  ruleCodeDecision: vi.fn(),
  pauseAllRuleCode: vi.fn(),
  releaseRuleCodePause: vi.fn(),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: tStub, i18n: i18nStub }),
  initReactI18next: { type: '3rdParty', init: () => undefined },
}));

afterEach(cleanup);

beforeEach(() => {
  mockFetchAllActivations.mockReset();
  vi.clearAllMocks();
  // jsdom ships no `scrollIntoView`.
  Element.prototype.scrollIntoView = vi.fn();
  // jsdom ships no `matchMedia`; ShinyText calls it inside an effect.
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    configurable: true,
    value: (query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }),
  });
});

function activationRecord(overrides: Partial<ActivationRecordData>): ActivationRecordData {
  return {
    activationId: 'act-1',
    artifactId: 'artifact-1',
    principleId: 'p-active',
    channel: 'prompt',
    action: 'prompt_injection_activate',
    targetRef: 'prompt://p-active',
    activatedAt: '2026-11-01T00:00:00.000Z',
    status: 'active',
    ...overrides,
  };
}

const PENDING_RULE = activationRecord({
  activationId: 'act-pending',
  principleId: 'p-pending',
  channel: 'code_tool_hook',
  action: 'code_tool_hook_shadow_activate',
  targetRef: 'impl://rule-pending',
});

function renderPage(records: ActivationRecordData[], enforcement?: ActivationsData["enforcement"]) {
  mockFetchAllActivations.mockResolvedValue({
    success: true,
    data: { activations: records, status: 'ok', ...(enforcement === undefined ? {} : { enforcement }) },
  });
  return render(createElement(MemoryRouter, null, createElement(ActivationPage)));
}

describe('ActivationPage — 加载失败与成功共用外壳与页头', () => {
  it('失败态与成功态使用同一 PageShell 与同一页头（失败不换一套外观）', async () => {
    const loaded = renderPage([activationRecord({})]);
    await screen.findByTestId('activation-card-act-1');
    const loadedShellClass = (loaded.container.firstElementChild as HTMLElement).className;
    const loadedTitle = loaded.container.querySelector('h1')?.textContent;
    expect(loadedTitle).toBe('Activation Status');
    // 本 PR 版式没有统一 Hero/木刻页头。
    expect(loaded.container.querySelector('.governance-reading-header')).toBeNull();
    loaded.unmount();

    mockFetchAllActivations.mockResolvedValue({ success: false, error: 'api_unreachable' });
    const failed = render(createElement(MemoryRouter, null, createElement(ActivationPage)));
    await screen.findByTestId('activation-error-state');

    const failedShellClass = (failed.container.firstElementChild as HTMLElement).className;
    expect(failedShellClass).toBe(loadedShellClass);
    expect(failed.container.querySelector('h1')?.textContent).toBe(loadedTitle);
  });
});

describe('ActivationPage — 待上线与已激活各自独立分区', () => {
  it('有待上线规则时，两个分区是同级 section，不存在隐藏的分栏外壳', async () => {
    renderPage([PENDING_RULE, activationRecord({})]);

    await screen.findByTestId('activation-card-act-pending');
    const pending = document.querySelector('section[aria-labelledby="section-pending-rulecode"]');
    const active = document.querySelector('section[aria-labelledby="section-active"]');
    expect(pending).not.toBeNull();
    expect(active).not.toBeNull();
    expect(pending!.parentElement).toBe(active!.parentElement);
    expect(document.querySelector('.activation-reading-columns')).toBeNull();
    expect(document.querySelector('.activation-reading-region')).toBeNull();
  });

  it('gives urgent safety and actual pending decisions priority, without hiding governance errors', async () => {
    vi.mocked(fetchRulePolicyOverview).mockResolvedValueOnce({ success: false, error: 'Rule policy unavailable' });
    renderPage([PENDING_RULE, { ...PENDING_RULE, activationId: 'act-isolated', enforcement: 'safety_isolated' }]);
    const rule = await screen.findByTestId('activation-card-act-pending');
    const alert = screen.getByTestId('activation-card-act-isolated');
    const error = await screen.findByTestId('rule-policy-error');
    const warning = screen.getByTestId('active-policy-unavailable');
    expect(alert.compareDocumentPosition(rule) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(warning.compareDocumentPosition(rule) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(rule.compareDocumentPosition(error) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it.each(['policy activations', 'policies'])('prioritizes genuine active-policy faults (%s), with one read and one retry across many decisions', async (area) => {
    vi.mocked(fetchRulePolicyOverview)
      .mockResolvedValueOnce({ success: true, data: {
        strictness: { value: 'medium' },
        unavailable: [{ area, reason: 'technical reason', nextAction: 'technical action' }],
      } })
      .mockResolvedValueOnce({ success: true, data: { strictness: { value: 'medium' }, unavailable: [] } });
    const pending = Array.from({ length: 5 }, (_, i) => ({ ...PENDING_RULE, activationId: `act-pending-${i}` }));
    renderPage(pending, { state: 'healthy' });
    const warning = await screen.findByTestId('active-policy-unavailable');
    expect(warning.getAttribute('role')).toBe('alert');
    expect(warning.textContent).not.toContain('technical reason');
    expect(screen.queryByTestId('enforcement-status-healthy')).toBeNull();
    expect(screen.queryByText('pages.rulePolicy.noLiveRules')).toBeNull();
    expect(fetchRulePolicyOverview).toHaveBeenCalledTimes(1);
    const first = screen.getByTestId('activation-card-act-pending-0');
    const last = screen.getByTestId('activation-card-act-pending-4');
    expect(warning.compareDocumentPosition(first) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(last.compareDocumentPosition(screen.getByTestId('strictness-card')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'common.retry' }));
    await screen.findByTestId('enforcement-status-healthy');
    expect(screen.queryByTestId('active-policy-unavailable')).toBeNull();
    expect(fetchRulePolicyOverview).toHaveBeenCalledTimes(2);
    expect(ruleCodeDecision).not.toHaveBeenCalled();
  });

  it('does not treat incomplete supplemental history as unknown live policy status', async () => {
    vi.mocked(fetchRulePolicyOverview).mockResolvedValueOnce({ success: true, data: {
      strictness: { value: 'medium', status: 'unavailable' },
      unavailable: [{ area: 'declarations', reason: 'missing declarations', nextAction: 'inspect history' }],
    } });
    renderPage([PENDING_RULE], { state: 'healthy' });
    await screen.findByTestId('enforcement-status-healthy');
    const first = screen.getByTestId('activation-card-act-pending');
    const details = screen.getByTestId('rule-policy-panel');
    expect(first.compareDocumentPosition(details) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(details.textContent).toContain('inspect history');
    expect(screen.queryByTestId('active-policy-unavailable')).toBeNull();
  });

  it('没有待上线规则时该分区不渲染，已激活分区仍给出显式空态', async () => {
    renderPage([activationRecord({ status: 'inactive' })]);

    await screen.findByTestId('activation-card-act-1');
    expect(document.querySelector('section[aria-labelledby="section-pending-rulecode"]')).toBeNull();
    expect(document.querySelector('section[aria-labelledby="section-active"]')).not.toBeNull();
    expect(screen.getByText('No active principles yet.')).toBeTruthy();
    expect(document.querySelector('.activation-reading-columns')).toBeNull();
  });
});

describe('ActivationPage — PRI-590 覆盖披露保持页面级', () => {
  it.each(['malformed', 'partial'] as const)('keeps %s receipt evidence visible above decisions even when API status is ok', async (validationStatus) => {
    vi.mocked(fetchReceiptCounts).mockResolvedValueOnce({
      ...RECEIPT_COUNTS_OK, success: true,
      data: { ...RECEIPT_COUNTS_OK.data, status: 'ok', coverage: { ...RECEIPT_COUNTS_OK.data.coverage,
        sourceStatus: 'available', validationStatus,
      } },
    });
    renderPage([PENDING_RULE, activationRecord({})]);
    const receipt = await screen.findByTestId('receipt-coverage-validation');
    const decision = screen.getByTestId('activation-card-act-pending');
    expect(receipt.compareDocumentPosition(decision) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getAllByTestId('receipt-counts-coverage')).toHaveLength(1);
  });

  it('披露块不在"已激活"分区内，且排在它之前', async () => {
    renderPage([PENDING_RULE, activationRecord({})]);

    const disclosure = await screen.findByTestId('receipt-counts-coverage');
    const activeSection = document.querySelector('section[aria-labelledby="section-active"]');
    expect(activeSection).not.toBeNull();

    expect(activeSection!.contains(disclosure)).toBe(false);
    // Document order: the page-level disclosure precedes the active section.
    expect(disclosure.compareDocumentPosition(activeSection!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});

describe('ActivationPage — F.5 能力边界声明常显', () => {
  it('加载成功时声明存在，且不属于任何治理分区', async () => {
    renderPage([activationRecord({})]);

    await screen.findByTestId('activation-card-act-1');
    const declaration = screen.getByRole('note', { name: 'Capability boundary' });
    expect(declaration.textContent).toContain('retention-bounded');
    expect(declaration.closest('section')).toBeNull();
  });
});

describe('ActivationPage — global pause belongs to the workspace', () => {
  const live = activationRecord({ action: 'code_tool_hook_live_activate', channel: 'code_tool_hook' });
  const release = { pauseId: 'current', version: 3 };
  const paused = { status: 'paused', release };
  const clear = { status: 'clear', canPause: true };
  const payload = (globalPause: unknown, activations: ActivationRecordData[] = []) => ({
    success: true, data: { status: 'ok', globalPause, activations },
  });
  const mount = () => render(createElement(MemoryRouter, null, createElement(ActivationPage)));

  it('releases the current pause after the last activation was disabled, without reactivating it', async () => {
    const disabled = { ...live, status: 'deactivated' };
    mockFetchAllActivations.mockResolvedValueOnce(payload(paused, [disabled])).mockResolvedValue(payload(clear, [disabled]));
    vi.mocked(releaseRuleCodePause).mockResolvedValueOnce({ success: true, data: { status: 'released', pauseId: 'current', version: 4 } });
    vi.mocked(fetchReceiptCounts).mockReturnValueOnce(new Promise<never>(() => {}));
    mount();
    const button = await screen.findByTestId('activation-release-global');
    expect(screen.queryByTestId('activation-pause-all')).toBeNull();
    expect(releaseRuleCodePause).not.toHaveBeenCalled();
    fireEvent.click(button);
    await waitFor(() => expect(mockFetchAllActivations).toHaveBeenCalledTimes(2));
    expect(releaseRuleCodePause).toHaveBeenCalledExactlyOnceWith('current', expect.objectContaining({
      expectedVersion: 3, reasonCode: 'owner_releases_global_latch', idempotencyKey: expect.stringMatching(/^release-/),
    }), null);
    await screen.findByTestId('activation-card-act-1');
    expect(screen.queryByTestId('activation-release-global')).toBeNull();
    expect(ruleCodeDecision).not.toHaveBeenCalled();
  });

  it('offers emergency containment before receipt and lifecycle statistics resolve', async () => {
    mockFetchAllActivations.mockResolvedValueOnce(payload(clear, [live])).mockResolvedValue(payload({ status: 'paused', release: null }, [live]));
    vi.mocked(fetchReceiptCounts).mockReturnValueOnce(new Promise<never>(() => {}));
    vi.mocked(fetchLifecycleMetrics).mockReturnValueOnce(new Promise<never>(() => {}));
    vi.mocked(pauseAllRuleCode).mockResolvedValueOnce({ success: true, data: { status: 'paused' } });
    mount();
    fireEvent.click(await screen.findByTestId('activation-pause-all'));
    expect(pauseAllRuleCode).toHaveBeenCalledTimes(1);
    expect(fetchReceiptCounts).toHaveBeenCalled();
    expect(fetchLifecycleMetrics).toHaveBeenCalled();
    await screen.findByTestId('activation-global-paused');
    expect(screen.queryByTestId('activation-release-global')).toBeNull();
    expect(screen.queryByTestId('activation-pause-all')).toBeNull();
  });

  it('does not offer emergency writes to a read-only viewer', async () => {
    mockFetchAllActivations.mockResolvedValue(payload({ status: 'clear', canPause: false }, [live]));
    mount();
    await screen.findByTestId('activation-card-act-1');
    expect(screen.queryByTestId('activation-pause-all')).toBeNull();
  });

  it('requires a fresh read on conflict, never retrying or releasing a replacement pause', async () => {
    mockFetchAllActivations.mockResolvedValueOnce(payload(paused)).mockResolvedValue(payload({
      status: 'paused', release: { pauseId: 'replacement', version: 1 },
    }));
    vi.mocked(releaseRuleCodePause).mockResolvedValueOnce({ success: false, error: 'conflict' });
    mount();
    fireEvent.click(await screen.findByTestId('activation-release-global'));
    fireEvent.click(await screen.findByTestId('activation-pause-reload'));
    await screen.findByTestId('activation-release-global');
    expect(releaseRuleCodePause).toHaveBeenCalledTimes(1);
    expect(mockFetchAllActivations).toHaveBeenCalledTimes(2);
  });
});

describe('ActivationPage — beginner-first attention filter & search', () => {
  it('filters active rules to oversized/warning items via the Needs Attention pill and status bar jump', async () => {
    renderPage([
      activationRecord({ activationId: 'act-ok', principleId: 'p-ok', action: 'prompt_activate', reviewedPromptPreview: 'Keep responses concise' }),
      activationRecord({
        activationId: 'act-long',
        principleId: 'p-long',
        action: 'prompt_activate',
        reviewedPromptPreview: 'Very long rule that exceeds budget',
        promptInjection: { activationId: 'act-long', status: 'oversized', inCurrentWindow: false, costChars: 520, budget: 300, budgetScope: 'full_directive_context', route: 'shared_render' },
      }),
    ]);

    await screen.findByTestId('activation-card-act-ok');
    expect(screen.getByTestId('activation-card-act-long')).toBeTruthy();
    expect(screen.getByTestId('activation-summary-attention')).toBeTruthy();

    fireEvent.click(screen.getByTestId('activation-filter-attention'));
    expect(screen.queryByTestId('activation-card-act-ok')).toBeNull();
    expect(screen.getByTestId('activation-card-act-long')).toBeTruthy();

    fireEvent.click(screen.getByTestId('activation-filter-all'));
    expect(screen.getByTestId('activation-card-act-ok')).toBeTruthy();
  });

  it('shows search input when 4+ active rules exist and filters by principle text', async () => {
    renderPage([
      activationRecord({ activationId: 'act-1', principleId: 'p-sqlite-backup', action: 'prompt_activate', reviewedPromptPreview: 'Backup SQLite before update' }),
      activationRecord({ activationId: 'act-2', principleId: 'p-beta', action: 'prompt_activate', reviewedPromptPreview: 'Throttle X scraping requests' }),
      activationRecord({ activationId: 'act-3', principleId: 'p-gamma', action: 'prompt_activate', reviewedPromptPreview: 'Verify member list names' }),
      activationRecord({ activationId: 'act-4', principleId: 'p-delta', action: 'prompt_activate', reviewedPromptPreview: 'Use plain Chinese wording' }),
    ]);

    const search = await screen.findByTestId('activation-search-input');
    fireEvent.change(search, { target: { value: 'sqlite' } });
    expect(screen.getByTestId('activation-card-act-1')).toBeTruthy();
    expect(screen.queryByTestId('activation-card-act-2')).toBeNull();
    expect(screen.queryByTestId('activation-card-act-3')).toBeNull();
    expect(screen.queryByTestId('activation-card-act-4')).toBeNull();
  });

  it('tracks aria-pressed on filter buttons, includes resolution_failed/route_unconfirmed/window_excluded/legacyDecisionUnknown, and keeps min-h-11 on revision button', async () => {
    renderPage([
      activationRecord({
        activationId: 'act-ok',
        principleId: 'p-ok',
        action: 'prompt_activate',
        promptInjection: { activationId: 'act-ok', status: 'injectable', inCurrentWindow: true, costChars: 100, budget: 500, budgetScope: 'full_directive_context', route: 'shared_render' },
      }),
      activationRecord({
        activationId: 'act-failed',
        principleId: 'p-failed',
        action: 'prompt_activate',
        promptInjection: { activationId: 'act-failed', status: 'resolution_failed', inCurrentWindow: false, costChars: null, budget: null, budgetScope: 'full_directive_context', route: 'shared_render', reason: 'timeout' },
      }),
      activationRecord({
        activationId: 'act-unconfirmed',
        principleId: 'p-unconfirmed',
        action: 'prompt_activate',
        promptInjection: { activationId: 'act-unconfirmed', status: 'route_unconfirmed', inCurrentWindow: false, costChars: 120, budget: null, budgetScope: 'full_directive_context', route: 'shared_render' },
      }),
      activationRecord({
        activationId: 'act-window',
        principleId: 'p-window',
        action: 'prompt_activate',
        promptInjection: { activationId: 'act-window', status: 'window_excluded', inCurrentWindow: false, costChars: 200, budget: 500, budgetScope: 'full_directive_context', route: 'shared_render' },
      }),
      activationRecord({
        activationId: 'act-legacy',
        principleId: 'p-legacy',
        action: 'prompt_activate',
        legacyDecisionUnknown: true,
      }),
    ]);

    const allBtn = await screen.findByTestId('activation-filter-all');
    const attentionBtn = screen.getByTestId('activation-filter-attention');
    expect(allBtn.getAttribute('aria-pressed')).toBe('true');
    expect(attentionBtn.getAttribute('aria-pressed')).toBe('false');
    expect(attentionBtn.textContent).toContain('4');

    fireEvent.click(attentionBtn);
    expect(allBtn.getAttribute('aria-pressed')).toBe('false');
    expect(attentionBtn.getAttribute('aria-pressed')).toBe('true');
    expect(screen.queryByTestId('activation-card-act-ok')).toBeNull();
    expect(screen.getByTestId('activation-card-act-failed')).toBeTruthy();
    expect(screen.getByTestId('activation-card-act-unconfirmed')).toBeTruthy();
    expect(screen.getByTestId('activation-card-act-window')).toBeTruthy();
    expect(screen.getByTestId('activation-card-act-legacy')).toBeTruthy();

    const revisionOpen = screen.queryByTestId('activation-revision-open-act-window');
    if (revisionOpen) {
      expect(revisionOpen.className).toContain('min-h-11');
    }
  });

  it('shows reset button on empty filtered result and restores full list', async () => {
    renderPage([
      activationRecord({ activationId: 'act-1', principleId: 'p-one', action: 'prompt_activate', reviewedPromptPreview: 'Alpha rule' }),
      activationRecord({ activationId: 'act-2', principleId: 'p-two', action: 'prompt_activate', reviewedPromptPreview: 'Beta rule' }),
      activationRecord({ activationId: 'act-3', principleId: 'p-three', action: 'prompt_activate', reviewedPromptPreview: 'Gamma rule' }),
      activationRecord({ activationId: 'act-4', principleId: 'p-four', action: 'prompt_activate', reviewedPromptPreview: 'Delta rule', promptInjection: { activationId: 'act-4', status: 'oversized', inCurrentWindow: false, costChars: 800, budget: 400, budgetScope: 'full_directive_context', route: 'shared_render' } }),
    ]);

    const search = await screen.findByTestId('activation-search-input');
    fireEvent.click(screen.getByTestId('activation-filter-attention'));
    fireEvent.change(search, { target: { value: 'alpha' } });

    expect(screen.getByTestId('activation-filtered-empty')).toBeTruthy();
    fireEvent.click(screen.getByTestId('activation-reset-filters'));
    expect(screen.getByTestId('activation-card-act-1')).toBeTruthy();
    expect(screen.getByTestId('activation-card-act-4')).toBeTruthy();
  });

  it('clears active filter and search when opened with a deep-link activationId', async () => {
    mockFetchAllActivations.mockResolvedValue({
      success: true,
      data: {
        status: 'ok',
        activations: [
          activationRecord({ activationId: 'act-ok', principleId: 'p-ok', action: 'prompt_activate', promptInjection: { activationId: 'act-ok', status: 'injectable', inCurrentWindow: true, costChars: 100, budget: 500, budgetScope: 'full_directive_context', route: 'shared_render' } }),
          activationRecord({ activationId: 'act-long', principleId: 'p-long', action: 'prompt_activate', promptInjection: { activationId: 'act-long', status: 'oversized', inCurrentWindow: false, costChars: 900, budget: 500, budgetScope: 'full_directive_context', route: 'shared_render' } }),
        ],
      },
    });
    render(createElement(MemoryRouter, { initialEntries: ['/activation?activationId=act-ok'] }, createElement(ActivationPage)));
    expect(await screen.findByTestId('activation-card-act-ok')).toBeTruthy();
    expect(screen.getByTestId('activation-filter-all').getAttribute('aria-pressed')).toBe('true');
  });

  it('does not trap user on empty list when last attention rule is removed after reload', async () => {
    const api = await import('../../src/ui/api.js');
    vi.mocked(api.disableActivation).mockResolvedValueOnce({ success: true, data: { ok: true } } as never);
    mockFetchAllActivations
      .mockResolvedValueOnce({
        success: true,
        data: {
          status: 'ok',
          activations: [
            activationRecord({ activationId: 'act-ok', principleId: 'p-ok', action: 'prompt_activate', promptInjection: { activationId: 'act-ok', status: 'injectable', inCurrentWindow: true, costChars: 100, budget: 500, budgetScope: 'full_directive_context', route: 'shared_render' } }),
            activationRecord({ activationId: 'act-long', principleId: 'p-long', action: 'prompt_activate', promptInjection: { activationId: 'act-long', status: 'oversized', inCurrentWindow: false, costChars: 900, budget: 500, budgetScope: 'full_directive_context', route: 'shared_render' } }),
          ],
        },
      })
      .mockResolvedValueOnce({
        success: true,
        data: {
          status: 'ok',
          activations: [
            activationRecord({ activationId: 'act-ok', principleId: 'p-ok', action: 'prompt_activate', promptInjection: { activationId: 'act-ok', status: 'injectable', inCurrentWindow: true, costChars: 100, budget: 500, budgetScope: 'full_directive_context', route: 'shared_render' } }),
          ],
        },
      });

    render(createElement(MemoryRouter, null, createElement(ActivationPage)));
    await screen.findByTestId('activation-card-act-long');
    fireEvent.click(screen.getByTestId('activation-filter-attention'));
    expect(screen.queryByTestId('activation-card-act-ok')).toBeNull();

    fireEvent.click(screen.getByTestId('disable-btn-act-long'));
    fireEvent.click(await screen.findByTestId('confirm-disable-act-long'));

    await waitFor(() => {
      expect(screen.getByTestId('activation-card-act-ok')).toBeTruthy();
    });
    expect(screen.queryByTestId('activation-filtered-empty')).toBeNull();
  });

  it('keeps search input visible when active rules drop from 4 to 3 while searchQuery is non-empty', async () => {
    const api = await import('../../src/ui/api.js');
    vi.mocked(api.disableActivation).mockResolvedValueOnce({ success: true, data: { ok: true } } as never);
    mockFetchAllActivations
      .mockResolvedValueOnce({
        success: true,
        data: {
          status: 'ok',
          activations: [
            activationRecord({ activationId: 'act-1', principleId: 'p-sqlite', action: 'prompt_activate', reviewedPromptPreview: 'Backup SQLite' }),
            activationRecord({ activationId: 'act-2', principleId: 'p-beta', action: 'prompt_activate', reviewedPromptPreview: 'Beta rule' }),
            activationRecord({ activationId: 'act-3', principleId: 'p-gamma', action: 'prompt_activate', reviewedPromptPreview: 'Gamma rule' }),
            activationRecord({ activationId: 'act-4', principleId: 'p-delta', action: 'prompt_activate', reviewedPromptPreview: 'Delta rule' }),
          ],
        },
      })
      .mockResolvedValueOnce({
        success: true,
        data: {
          status: 'ok',
          activations: [
            activationRecord({ activationId: 'act-1', principleId: 'p-sqlite', action: 'prompt_activate', reviewedPromptPreview: 'Backup SQLite' }),
            activationRecord({ activationId: 'act-2', principleId: 'p-beta', action: 'prompt_activate', reviewedPromptPreview: 'Beta rule' }),
            activationRecord({ activationId: 'act-3', principleId: 'p-gamma', action: 'prompt_activate', reviewedPromptPreview: 'Gamma rule' }),
          ],
        },
      });

    render(createElement(MemoryRouter, null, createElement(ActivationPage)));
    const search = await screen.findByTestId('activation-search-input');
    fireEvent.change(search, { target: { value: 'sqlite' } });

    fireEvent.click(screen.getByTestId('disable-btn-act-1'));
    fireEvent.click(await screen.findByTestId('confirm-disable-act-1'));

    await waitFor(() => {
      expect(screen.getByTestId('activation-filtered-empty')).toBeTruthy();
    });
    expect(screen.getByTestId('activation-search-input')).toBeTruthy();
    expect(screen.getByTestId('activation-reset-filters')).toBeTruthy();
  });
});
