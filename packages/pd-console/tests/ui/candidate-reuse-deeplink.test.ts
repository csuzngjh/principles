// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createElement } from 'react';
import { MemoryRouter, useNavigate } from 'react-router-dom';
import { CandidateReusePanel } from '../../src/ui/pages/focus/CandidateReusePanel.js';
import { FocusPage } from '../../src/ui/pages/focus/FocusPage.js';

const { queue, t } = vi.hoisted(() => ({
  queue: vi.fn(),
  t: (key: string, options?: { count?: number; defaultValue?: string }) => options?.count !== undefined
    ? key + ':' + options.count : options?.defaultValue ?? key,
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t, i18n: { language: 'en' } }) }));
vi.mock('../../src/ui/api.js', async (original) => ({
  ...await original<Record<string, unknown>>(),
  fetchCandidateReuseQueue: (...args: unknown[]) => queue(...args),
  fetchPainInbox: vi.fn(async () => ({ success: false })),
  fetchPainPerceptionConfig: vi.fn(async () => ({ success: false })),
  fetchGovernanceExperience: vi.fn(async () => ({ success: true, data: {
    summary: { primaryAttention: 'all_clear', headlineCode: 'govexp.headline.all_clear', reasonCode:'governance.exp.reason.workspace_clear', nextActionCode:'governance.exp.next.none' },
    readiness: { ownerIdentityConfiguration: 'configured', governanceActions: [] },
    activity: { categories: [] },
    trustContext: { environmentContext: { environment: 'unknown', source: 'missing' }, lineageTransparency: { confidence:'unknown', strongViewCount:0, weakViewCount:0, unknownViewCount:0 } },
    dataQuality: { degraded: false, issueGroups: [], hasMore: false },
  } })),
  fetchApprovalsGrouped: vi.fn(async () => ({ success: true, data: { groups: [], generatedAt: '2027-01-01T00:00:00Z' } })),
  fetchAllActivations: vi.fn(async () => ({ success: true, data: { activations: [] } })),
  fetchRuleBindingQueue: vi.fn(async () => ({ success: true, data: { items: [] } })),
  fetchOwnerDecisions: vi.fn(async () => ({ success: true, data: { items: [], readIssues: [] } })),
  fetchOwnerDecisionInbox: vi.fn(async () => ({ success: false, reason: 'feature_disabled' })),
}));

const candidate = (id: string) => ({
  candidateId: id, title: id, description: 'Synthetic candidate', createdAt: '2027-01-01T00:00:00Z',
  deferredAt: null, recommendedAction: 'create', recommendationRationale: 'test', matches: [],
  impacts: { create:'create', reuse:'reuse', defer:'defer' },
});
const page = (items: ReturnType<typeof candidate>[], total = items.length, offset = 0) => ({
  success: true, data: { items, total, activeTotal:total, deferredTotal:0, offset, limit: 50, hasMore: offset + 50 < total, unavailable: [] },
});
let scroll: ReturnType<typeof vi.fn>;
beforeEach(() => {
  queue.mockReset();
  scroll = vi.fn();
  Object.defineProperty(window, 'matchMedia', { configurable: true, value: vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })) });
  Object.defineProperty(globalThis, 'CSS', { configurable: true, value: { escape: (value: string) => value } });
  Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: scroll });
});
afterEach(cleanup);

describe('notification-targeted reuse queue and FocusPage status', () => {
  it('loads the notified item on the first page, preserves target on pagination, and resets on target change', async () => {
    const items = Array.from({ length: 51 }, (_, i) => candidate('c' + (i + 1)));
    queue.mockImplementation(async (opts: { offset: number; target?: string }) => {
      const ordered = [...items];
      const index = ordered.findIndex(x => x.candidateId === opts.target);
      if (index >= 0) ordered.unshift(...ordered.splice(index, 1));
      return page(ordered.slice(opts.offset, opts.offset + 50), ordered.length, opts.offset);
    });
    function Harness() {
      const navigate = useNavigate();
      return createElement('div', null, createElement('button', { onClick: () => navigate('/workbench?disposition=candidate%2Fc2') }, 'Change target'), createElement(CandidateReusePanel));
    }
    render(createElement(MemoryRouter, { initialEntries: ['/workbench?disposition=candidate%2Fc51'] }, createElement(Harness)));
    await screen.findByTestId('candidate-reuse-card-c51');
    expect(queue).toHaveBeenCalledWith({ offset: 0, deferred: false, target: 'c51' });
    await waitFor(() => expect(scroll).toHaveBeenCalled());
    fireEvent.click(screen.getByTestId('candidate-reuse-load-more'));
    await screen.findByTestId('candidate-reuse-card-c50');
    expect(queue).toHaveBeenLastCalledWith({ offset: 50, deferred: false, target: 'c51' });
    expect(screen.getAllByTestId('candidate-reuse-card-c51')).toHaveLength(1);
    fireEvent.click(screen.getByText('Change target'));
    await waitFor(() => expect(queue).toHaveBeenLastCalledWith({ offset: 0, deferred: false, target: 'c2' }));
    await waitFor(() => expect(screen.queryByTestId('candidate-reuse-card-c51')).toBeNull());
  });

  it('does not show all-clear or an empty workbench when the sole action is reuse; true empty later is still all-clear', async () => {
    let complete!: (result: ReturnType<typeof page>) => void;
    queue.mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
    render(createElement(MemoryRouter, null, createElement(FocusPage, { featureFlags: {} })));
    await waitFor(() => expect(queue).toHaveBeenCalled());
    expect(screen.queryByTestId('experience-summary')).toBeNull();
    await act(async () => complete(page([candidate('c51')])));
    await screen.findByTestId('candidate-reuse-card-c51');
    await waitFor(() => expect(screen.getByTestId('focus-conclusion-counts').textContent).toContain(':1'));
    expect(screen.queryByTestId('experience-summary')).toBeNull();
    expect(screen.queryByText('pages.focus.onboardingTitle')).toBeNull();
    expect(screen.queryByText('pages.focus.workbench.empty')).toBeNull();

    cleanup();
    queue.mockResolvedValue(page([]));
    render(createElement(MemoryRouter, null, createElement(FocusPage, { featureFlags: {} })));
    await screen.findByTestId('experience-summary');
    expect(screen.getByText('pages.focus.onboardingTitle')).toBeDefined();
    expect(screen.getByText('pages.focus.workbench.empty')).toBeDefined();
  });
});
