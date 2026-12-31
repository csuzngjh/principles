// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { createElement } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { IntentPage } from '../../src/ui/pages/intent/IntentPage.js';

const { api, tStub, i18nStub } = vi.hoisted(() => ({
  api: {
    fetchIntentSummary: vi.fn(),
    fetchIntentDecisionSummary: vi.fn(),
    patchFeatureFlag: vi.fn(),
    fetchIntentContent: vi.fn(),
    fetchIntentVersions: vi.fn(),
    fetchIntentProposals: vi.fn(),
  },
  tStub: (key: string) => key,
  i18nStub: { language: 'zh-CN' },
}));

vi.mock('../../src/ui/api.js', () => api);
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: tStub,
    i18n: i18nStub,
  }),
}));

beforeEach(() => {
  vi.resetAllMocks();
  api.fetchIntentDecisionSummary.mockResolvedValue({
    success: true,
    data: {
      total: 0,
      counts: {
        confirm_drift: 0,
        revise_intent: 0,
        observe: 0,
        dismiss: 0,
        promote_to_principle: 0,
        promote_to_rulehost: 0,
      },
      lastDecisionAt: null,
    },
  });
  api.fetchIntentVersions.mockResolvedValue({ success: true, data: { versions: [] } });
  api.fetchIntentProposals.mockResolvedValue({ success: true, data: { proposals: [] } });
});

afterEach(cleanup);

describe('IntentPage error state recovery (UX-09)', () => {
  it('renders human-readable StatePanel on load failure and retries on click', async () => {
    api.fetchIntentSummary
      .mockResolvedValueOnce({ success: false, error: 'HTTP 503' })
      .mockResolvedValue({
        success: true,
        data: {
          flagEnabled: true,
          ok: false,
          reason: 'not_found',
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
