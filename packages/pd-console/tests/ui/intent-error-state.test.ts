// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { createElement } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { IntentPage } from '../../src/ui/pages/intent/IntentPage.js';

const api = vi.hoisted(() => ({
  fetchIntentSummary: vi.fn(),
  fetchIntentDecisionSummary: vi.fn(),
  patchFeatureFlag: vi.fn(),
  fetchIntentContent: vi.fn(),
  fetchIntentVersions: vi.fn(),
}));

vi.mock('../../src/ui/api.js', () => api);
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: { language: 'zh-CN' },
  }),
}));

beforeEach(() => {
  vi.resetAllMocks();
  api.fetchIntentDecisionSummary.mockResolvedValue({ success: true, data: { entries: [] } });
});

afterEach(cleanup);

describe('IntentPage error state recovery (UX-09)', () => {
  it('renders human-readable StatePanel on load failure and retries on click', async () => {
    api.fetchIntentSummary.mockResolvedValueOnce({ success: false, error: 'HTTP 503' });
    api.fetchIntentSummary.mockResolvedValueOnce({
      success: true,
      data: {
        flagEnabled: false,
        ok: false,
        reason: 'flag_disabled',
      },
    });

    await act(async () => {
      render(createElement(MemoryRouter, null, createElement(IntentPage)));
    });

    const panel = await screen.findByTestId('intent-error-state');
    expect(panel.textContent).toContain('pages.intent.loadError');
    const retryBtn = screen.getByRole('button', { name: 'common.retry' });
    await act(async () => {
      fireEvent.click(retryBtn);
    });
    expect(api.fetchIntentSummary).toHaveBeenCalledTimes(2);
    expect(screen.queryByTestId('intent-error-state')).toBeNull();
  });
});
