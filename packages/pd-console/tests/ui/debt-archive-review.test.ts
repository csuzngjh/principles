// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';
import { createElement } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { DebtPage } from '../../src/ui/pages/debt/DebtPage.js';

const api = vi.hoisted(() => ({ fetchPrinciples: vi.fn(), fetchAllActivations: vi.fn(), fetchGovernanceQueue: vi.fn(), archivePrinciple: vi.fn(), unarchivePrinciple: vi.fn(), disableActivation: vi.fn() }));
vi.mock('../../src/ui/api.js', () => api);
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'zh-CN' } }) }));
afterEach(() => { cleanup(); vi.resetAllMocks(); });

const principle = (id: string, status: string) => ({ id, status, text: 'A real principle ' + id, triggerPattern: 'a task', action: 'finish', priority: 'P2', scope: 'general', domain: null, evaluability: 'manual_only', valueScore: 1, adherenceRate: 0, painPreventedCount: 0, ruleCount: 0, conflictsWithCount: 0, createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z' });

describe('Debt page keeps pending decisions separate from active archive', () => {
  it('opens the existing oldest approval; no archive, no duplicate card, recent pending not debt', async () => {
    api.fetchPrinciples.mockResolvedValue({ success: true, data: { principles: [principle('candidate', 'candidate'), principle('active-stagnant', 'active'), principle('active-recent', 'active'), principle('active-no-decision', 'active'), principle('historic', 'archived')], summary: { candidate: 1, probation: 0, active: 3, deprecated: 0, archived: 1, total: 5 } } });
    api.fetchAllActivations.mockResolvedValue({ success: true, data: { activations: [], status: 'ready' } });
    api.fetchGovernanceQueue.mockResolvedValue({ success: true, data: { pendingReviewCount: 5, behaviorDeviationCount: 0, pendingPrincipleIds: ['candidate', 'active-stagnant', 'active-recent', 'historic'], stagnationSignals: [
      { type: 'never_activated', principleId: 'candidate', daysSince: 8, approvalId: 'apr-newer' },
      { type: 'never_activated', principleId: 'candidate', daysSince: 12, approvalId: 'apr-oldest' },
      { type: 'never_activated', principleId: 'active-stagnant', daysSince: 10, approvalId: 'apr-active' },
      { type: 'never_activated', principleId: 'historic', daysSince: 9, approvalId: 'apr-historic' },
    ], governanceState: 'owner_review_ready', stateReasonCode: 'pending_approvals', nextActionCode: 'review_approvals', stateReason: 'pending', nextAction: 'review' } });
    await act(async () => { render(createElement(MemoryRouter, null, createElement(DebtPage))); });
    expect((await screen.findByTestId('review-btn-candidate')).getAttribute('href')).toBe('/workbench?review=approval%3Aapr-oldest');
    expect(screen.getAllByTestId('review-btn-candidate')).toHaveLength(1);
    expect(screen.getByTestId('review-btn-active-stagnant').getAttribute('href')).toBe('/workbench?review=approval%3Aapr-active');
    expect(screen.getByTestId('review-btn-historic')).toBeTruthy();
    for (const id of ['candidate', 'active-stagnant', 'active-recent', 'historic']) expect(screen.queryByTestId('archive-btn-' + id)).toBeNull();
    expect(screen.queryByTestId('review-btn-active-recent')).toBeNull();
    expect(screen.getByTestId('archive-btn-active-no-decision')).toBeTruthy();
    expect(api.archivePrinciple).not.toHaveBeenCalled();
  });
});
