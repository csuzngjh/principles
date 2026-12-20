// @vitest-environment jsdom
import { createElement } from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import { RuleCandidateBindingPanel } from '../../src/ui/pages/focus/RuleCandidateBindingPanel.js';
import { fetchRuleBindingQueue, fetchRuleBindingReview, mutateRuleBinding } from '../../src/ui/api.js';
import type { RuleBindingQueueItem } from '../../src/shared/rule-candidate-binding-contract.js';

vi.mock('react-i18next', () => {
  const t = (key: string): string => key;
  return { useTranslation: () => ({ t }) };
});
vi.mock('../../src/ui/api.js', () => ({
  fetchRuleBindingQueue: vi.fn(), fetchRuleBindingReview: vi.fn(), mutateRuleBinding: vi.fn(),
  reviseRuleBindingOnce: vi.fn(), correctRuleSource: vi.fn(),
}));

function queueItem(candidateId: string, binding: RuleBindingQueueItem['binding']): RuleBindingQueueItem {
  return { candidateId, binding, text: candidateId, pain: { painId: '', text: null, source: 'unknown', createdAt: null },
    diagnosisStatus: 'succeeded', generation: null, resume: null, sourceCorrection: null };
}

afterEach(() => { cleanup(); vi.resetAllMocks(); });

it('renders a withdraw action for archived historical binding only, not for unreadable or waiting records', async () => {
  const archived = queueItem('archived', { status: 'attention', reason: 'target_ineligible' });
  const items = [archived, queueItem('unreadable', { status: 'attention', reason: 'ledger_unavailable' }),
    queueItem('waiting', { status: 'system_waiting' })];
  vi.mocked(fetchRuleBindingQueue).mockResolvedValue({ success: true, data: { items,
    summary: { painGroups: 3, candidates: 3, unlinked: 1, bound: 0, blocked: 0 }, truncated: false } });
  vi.mocked(fetchRuleBindingReview).mockResolvedValue({ success: true, data: {
    candidateId: 'archived', candidateText: 'archived', sourcePain: archived.pain, evidence: '', candidateDigest: 'digest',
    currentRevision: 1, currentBinding: { revision: 1, decisionId: 'decision', requestId: 'old-request', action: 'bind',
      principleId: '11111111-2222-4222-8222-222222222222', reason: 'previous decision', decidedAt: '2026-12-17T00:00:00.000Z',
      owner: { actorId: 'isolated-owner', source: 'authenticated_console' }, reviewedCandidateDigest: 'digest', reviewedPrincipleDigest: 'old-digest' },
    boundPrinciple: null, eligibleTargets: [], suggestedTarget: null, generation: null, resume: null, sourceCorrection: null, resumeNotice: '',
  } });
  vi.mocked(mutateRuleBinding).mockResolvedValue({ success: false, error: 'Synthetic transport stops here' });
  render(createElement(MemoryRouter, null, createElement(RuleCandidateBindingPanel)));
  expect(await screen.findAllByRole('button', { name: 'pages.focus.ruleBinding.openReview' })).toHaveLength(1);
  fireEvent.click(screen.getByRole('button', { name: 'pages.focus.ruleBinding.openReview' }));
  expect(await screen.findByRole('textbox', { name: 'pages.focus.ruleBinding.reason' })).toBeTruthy();
  expect(fetchRuleBindingReview).toHaveBeenCalledWith('archived');
  expect(screen.queryByRole('radio')).toBeNull();
  expect(screen.queryByRole('button', { name: 'pages.focus.ruleBinding.reviseCta' })).toBeNull();
  fireEvent.change(screen.getByRole('textbox', { name: 'pages.focus.ruleBinding.reason' }), { target: { value: 'Withdraw archived history' } });
  fireEvent.click(screen.getByRole('button', { name: 'pages.focus.ruleBinding.revokeSecondary' }));
  await waitFor(() => expect(mutateRuleBinding).toHaveBeenCalledWith('archived', expect.objectContaining({
    action: 'revoke', expectedRevision: 1, reason: 'Withdraw archived history', resumeOnce: false,
  })));
});
