// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { createElement } from 'react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { setConsoleScopeMode, resetConsoleTargetState } from '../../src/ui/utils/console-target-store.js';
import { PrinciplesPage } from '../../src/ui/pages/principles/PrinciplesPage.js';

const api = vi.hoisted(() => ({
  fetchPrinciples: vi.fn(),
  fetchApprovalsGrouped: vi.fn(),
  fetchOwnerDecisionLibrary: vi.fn(),
  fetchAlwaysOnPins: vi.fn(),
  setPrincipleAlwaysOnPin: vi.fn(),
}));

vi.mock('../../src/ui/api.js', () => api);
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: { language: 'zh-CN' },
  }),
}));

const samplePrinciple = {
  id: 'P_TEST_01',
  title: 'Ask before running destructive commands',
  text: 'Ask before destructive commands',
  status: 'candidate',
  reviewStatus: 'pending',
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-02T00:00:00.000Z',
};

async function renderPrinciples(initialEntry = '/principles') {
  await act(async () => {
    render(
      createElement(
        MemoryRouter,
        { initialEntries: [initialEntry] },
        createElement(
          Routes,
          null,
          createElement(Route, { path: '/principles', element: createElement(PrinciplesPage) }),
          createElement(Route, { path: '/focus', element: createElement('div', { 'data-testid': 'today-route' }, 'today') }),
        ),
      ),
    );
  });
}

beforeEach(() => {
  vi.resetAllMocks();
  api.fetchApprovalsGrouped.mockResolvedValue({ success: true, data: { groups: [] } });
  api.fetchOwnerDecisionLibrary.mockResolvedValue({ success: true, data: { entries: {} } });
  api.fetchAlwaysOnPins.mockResolvedValue({ success: true, data: { alwaysOnPrincipleIds: [], softLimit: 8 } });
});

afterEach(() => {
  cleanup();
  resetConsoleTargetState();
});

it('retries the independent pin read without changing a principle or leaving the list', async () => {
  setConsoleScopeMode('single');
  api.fetchPrinciples.mockResolvedValue({
    success: true,
    data: { principles: [{ ...samplePrinciple, status: 'active', reviewStatus: 'approved' }] },
  });
  api.fetchAlwaysOnPins.mockResolvedValueOnce({ success: false, error: 'offline' })
    .mockResolvedValue({ success: true, data: { alwaysOnPrincipleIds: [samplePrinciple.id], softLimit: 8 } });
  await renderPrinciples();
  const toggle = await screen.findByTestId(`principle-always-on-toggle-${samplePrinciple.id}`) as HTMLButtonElement;
  const retry = await screen.findByTestId(`principle-always-on-retry-${samplePrinciple.id}`);
  expect(toggle.disabled).toBe(true);
  expect(toggle.getAttribute('aria-pressed')).toBeNull();
  await act(async () => { fireEvent.click(retry); });
  expect(api.setPrincipleAlwaysOnPin).not.toHaveBeenCalled();
  expect(toggle.disabled).toBe(false);
  expect(toggle.getAttribute('aria-pressed')).toBe('true');
  expect(screen.queryByTestId(`principle-always-on-retry-${samplePrinciple.id}`)).toBeNull();
});

describe('PrinciplesPage empty and zero-result recovery (UX-06)', () => {
  it('shows reset-filters action on zero search/status matches and restores items in one click', async () => {
    api.fetchPrinciples.mockResolvedValue({
      success: true,
      data: { principles: [samplePrinciple], categories: { owner_actionable: 1 } },
    });
    await renderPrinciples('/principles?q=no-match&status=approved');
    const panel = await screen.findByTestId('principles-no-results');
    expect(panel.textContent).toContain('principles.noResults');
    const resetBtn = screen.getByRole('button', { name: 'principles.resetFilters' });
    await act(async () => {
      fireEvent.click(resetBtn);
    });
    expect(screen.queryByTestId('principles-no-results')).toBeNull();
    expect(screen.getByText(samplePrinciple.text)).toBeTruthy();
  });

  it('offers one-click Show All when actionable mode is empty but other categories exist', async () => {
    api.fetchPrinciples.mockImplementation(async (mode?: string) => {
      if (mode === 'actionable') {
        return { success: true, data: { principles: [], categories: { owner_actionable: 0, historical: 2 } } };
      }
      return { success: true, data: { principles: [samplePrinciple], categories: { owner_actionable: 0, historical: 2 } } };
    });
    await renderPrinciples('/principles?mode=actionable');
    const panel = await screen.findByTestId('principles-empty-state');
    expect(panel.textContent).toContain('principles.noActionableTitle');
    const actionBtn = panel.querySelector('button');
    expect(actionBtn).toBeTruthy();
    await act(async () => {
      fireEvent.click(actionBtn!);
    });
    expect(await screen.findByText(samplePrinciple.text)).toBeTruthy();
  });

  it('links truly empty principles state to Today review', async () => {
    api.fetchPrinciples.mockResolvedValue({
      success: true,
      data: { principles: [], categories: { owner_actionable: 0 } },
    });
    await renderPrinciples('/principles');
    const panel = await screen.findByTestId('principles-empty-state');
    const link = panel.querySelector('a[href="/focus"]');
    expect(link).toBeTruthy();
  });

  it('clears search via inline clear button or Escape key while preserving localized control labels', async () => {
    api.fetchPrinciples.mockResolvedValue({
      success: true,
      data: { principles: [samplePrinciple], categories: { owner_actionable: 1 } },
    });
    await renderPrinciples('/principles?q=no-match');
    expect(screen.getByRole('group', { name: 'principles.filterModeLabel' })).toBeTruthy();
    expect(screen.getByRole('group', { name: 'principles.statusFilterLabel' })).toBeTruthy();
    expect(screen.getByLabelText('principles.sortOrderLabel')).toBeTruthy();

    const clearBtn = await screen.findByTestId('principles-clear-search');
    await act(async () => {
      fireEvent.click(clearBtn);
    });
    expect(screen.queryByTestId('principles-clear-search')).toBeNull();
    expect(screen.getByText(samplePrinciple.text)).toBeTruthy();

    const input = screen.getByLabelText('principles.searchPlaceholder');
    await act(async () => {
      fireEvent.change(input, { target: { value: 'something-else' } });
    });
    expect(screen.getByTestId('principles-clear-search')).toBeTruthy();
    await act(async () => {
      fireEvent.keyDown(input, { key: 'Escape' });
    });
    expect(screen.queryByTestId('principles-clear-search')).toBeNull();
  });
});
