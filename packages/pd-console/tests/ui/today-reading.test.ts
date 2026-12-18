// @vitest-environment jsdom
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { createElement } from 'react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { TodayPage } from '../../src/ui/pages/today/TodayPage.js';
import { ReflectionPage } from '../../src/ui/pages/reflection/ReflectionPage.js';
import { localDateKey, readReviewSession, rememberReviewAction, writeReviewSession } from '../../src/ui/pages/review/review-session.js';

const api = vi.hoisted(() => ({
  fetchOwnerDecisions: vi.fn(), fetchApprovalsGrouped: vi.fn(), fetchGovernanceExperience: vi.fn(),
  fetchEvidenceChain: vi.fn(), fetchApprovalReview: vi.fn(), fetchPrincipleDetail: vi.fn(),
  fetchOwnerDecisionView: vi.fn(), fetchAssistantTurn: vi.fn(), fetchPainPerceptionConfig: vi.fn(),
}));
vi.mock('../../src/ui/api.js', () => api);
const translate = (key: string) => key;
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: translate, i18n: { language: 'zh-CN' } }) }));

const group = (id: string, offset = 0) => ({
  principleId: 'principle-' + id, principleTitle: 'Proposed draft', status: 'pending',
  records: [{ id, channel: 'prompt', status: 'pending', artifactId: 'artifact-' + id,
    createdAt: new Date(Date.now() + offset).toISOString() }],
});
const episode = (id: string) => ({
  id, hostKind: 'codex', canonicalPainId: 'pain-' + id, linkedTaskId: 'task-' + id,
  linkMode: 'canonical', linkedPrincipleId: 'principle-' + id, observedAt: new Date().toISOString(),
  correctionEvidence: { text: 'Original words ' + id, ownerManual: true, referencesAssistantTurnId: 2, sessionId: 'session' },
});
const ok = (data: unknown) => ({ success: true, data });
function SelectedReview() {
  const { pathname, search, state } = useLocation();
  return createElement('div', null, 'review',
    createElement('output', { 'data-testid': 'selection' }, JSON.stringify({ pathname, search, state })));
}
function selection() {
  return JSON.parse(screen.getByTestId('selection').textContent!);
}
async function renderToday() {
  // Flush the mocked queue, source and candidate reads in React, not against
  // Testing Library’s wall clock on a busy worker.
  await act(async () => {
    render(createElement(MemoryRouter, null, createElement(Routes, null,
      createElement(Route, { path: '/', element: createElement(TodayPage) }),
      createElement(Route, { path: '/workbench', element: createElement(SelectedReview) }),
      createElement(Route, { path: '/review/:id', element: createElement(SelectedReview) }))));
  });
}

beforeEach(() => {
  vi.resetAllMocks();
  localStorage.clear();
  api.fetchOwnerDecisions.mockResolvedValue(ok({ items: [], readIssues: [] }));
  api.fetchGovernanceExperience.mockResolvedValue(ok({ readiness: { ownerIdentityConfiguration: 'configured' } }));
  api.fetchApprovalsGrouped.mockResolvedValue(ok({ groups: [group('last', 2000), group('first')] }));
  api.fetchEvidenceChain.mockResolvedValue(ok({ records: [episode('last'), episode('first')] }));
  api.fetchPrincipleDetail.mockImplementation(async (id: string) => ok({ principle: {
    id, derivedFromPainIds: [id.replace('principle-', 'pain-')] } }));
  api.fetchApprovalReview.mockImplementation(async (id: string) => ok({
    expectedReview: { artifactState: 'present', artifactDigest: 'digest-' + id, approvalId: id, artifactId: 'artifact-' + id, channel: 'prompt' },
    approval: { status: 'pending' }, material: { availability: 'available', exactBody: { kind: 'principle', text: 'Proposal ' + id } },
  }));
  api.fetchOwnerDecisionView.mockImplementation(async (principleId: string) => {
    const id = principleId.replace('principle-', '');
    return ok({ principleId, decisionSubjects: [{ key: id, channel: 'prompt', state: 'pending',
      revisionArtifactId: { status: 'known', value: 'artifact-' + id }, materialGates: [],
      targetRefs: [{ kind: 'approval', relation: 'exact_id', id }, { kind: 'pi_artifact', relation: 'exact_id', id: 'artifact-' + id }] }] });
  });
});
afterEach(cleanup);

describe('Today reads one moment without taking over the queue', () => {
  it('starts on the oldest current card, not the latest reflection, with no session or assistant read', async () => {
    await renderToday();
    await screen.findByText('Original words first');
    expect(screen.queryByText('Proposal first')).toBeNull();
    expect(screen.queryByTestId('today-reflection')).toBeNull();
    expect(screen.queryByText('Original words last')).toBeNull();
    expect(api.fetchApprovalReview.mock.calls).toEqual([['first']]);
    expect(api.fetchApprovalsGrouped).toHaveBeenCalledTimes(1);
    expect(api.fetchAssistantTurn).not.toHaveBeenCalled();
    expect(api.fetchPainPerceptionConfig).not.toHaveBeenCalled();
    expect(localStorage.getItem('pd.review.session')).toBeNull();
    fireEvent.click(screen.getByTestId('today-start'));
    await screen.findByText('review');
    expect(selection()).toEqual({
      pathname: '/workbench', search: '?review=approval%3Afirst&from=reflection',
      state: { reflectionReview: { approvalId: 'first', artifactId: 'artifact-first', artifactDigest: 'digest-first' },
        source: JSON.stringify(['principle-first', 'codex', 'first', 'pain-first', 'task-first']) },
    });
    expect(JSON.parse(localStorage.getItem('pd.review.session')!)).toMatchObject({ queueIds: ['a:first', 'a:last'] });
  });
  it('reflects the stored resume order, not server arrival order', async () => {
    const now = new Date();
    writeReviewSession({ date: localDateKey(now), queueIds: ['a:last', 'a:first'], currentIndex: 0, skippedIds: [],
      decisions: [], lastSeenAt: now.toISOString() });
    await renderToday();
    await screen.findByText('Original words last');
    expect(api.fetchApprovalReview.mock.calls).toEqual([['last']]);
    expect(screen.getByTestId('today-continue')).toBeTruthy();
    fireEvent.click(screen.getByTestId('today-continue'));
    expect(selection()).toMatchObject({ search: '?review=approval%3Alast&from=reflection',
      state: { reflectionReview: { approvalId: 'last', artifactDigest: 'digest-last' } } });
  });
  it('never fills a gap using another card’s evidence', async () => {
    api.fetchEvidenceChain.mockResolvedValue(ok({ records: [episode('last')] }));
    await renderToday();
    await screen.findByTestId('today-source-gap');
    expect(api.fetchApprovalReview).not.toHaveBeenCalled();
    expect(screen.queryByText('Original words last')).toBeNull();
    expect(screen.getByTestId('today-start')).toBeTruthy();
    fireEvent.click(screen.getByTestId('today-start'));
    expect(selection()).toEqual({ pathname: '/workbench', search: '?review=approval%3Afirst', state: { todayReviewId: 'a:first' } });
  });
  it('cannot start a decision while the exact version is still loading', async () => {
    api.fetchEvidenceChain.mockReturnValue(new Promise(() => {}));
    await renderToday();
    const button = screen.getByTestId('today-start');
    fireEvent.click(button);
    expect(button.hasAttribute('disabled')).toBe(true);
    expect(localStorage.getItem('pd.review.session')).toBeNull();
    expect(screen.queryByTestId('selection')).toBeNull();
  });
  it('reopens an unsourced deferred prompt with the guarded workbench reader, never another card’s quote', async () => {
    api.fetchEvidenceChain.mockResolvedValue(ok({ records: [episode('last')] }));
    api.fetchApprovalsGrouped.mockResolvedValue(ok({ groups: [group('first')] }));
    const now = new Date();
    writeReviewSession({ date: localDateKey(now), queueIds: ['a:first'], currentIndex: 1, skippedIds: ['a:first'],
      decisions: [], lastSeenAt: now.toISOString() });
    await renderToday();
    expect(api.fetchEvidenceChain).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText('pages.today.finished.reviewDeferred'));
    await screen.findByText('review');
    expect(selection()).toEqual({ pathname: '/workbench', search: '?review=approval%3Afirst', state: { todayReviewId: 'a:first' } });
    expect(api.fetchApprovalReview).not.toHaveBeenCalled();
  });
  it('keeps the same-day recap when revisiting and only counts the latest explicit choice', async () => {
    const ids = ['a:done', 'a:removed', 'a:first', 'a:last'];
    rememberReviewAction('approve', 'a:done', ids);
    rememberReviewAction('defer', 'a:removed', ids);
    rememberReviewAction('defer', 'a:first', ids);
    const before = rememberReviewAction('defer', 'a:last', ids).session;
    await renderToday();
    expect(api.fetchEvidenceChain).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText('pages.today.finished.reviewDeferred'));
    await screen.findByText('review');
    expect(selection()).toEqual({
      pathname: '/workbench', search: '?review=approval%3Afirst&from=reflection',
      state: { reflectionReview: { approvalId: 'first', artifactId: 'artifact-first', artifactDigest: 'digest-first' },
        source: JSON.stringify(['principle-first', 'codex', 'first', 'pain-first', 'task-first']) },
    });
    expect(api.fetchApprovalReview.mock.calls).toEqual([['first']]);
    expect(readReviewSession()).toEqual(before);
    expect(rememberReviewAction('defer', 'a:first', ids).session.skippedIds).toEqual(['a:removed', 'a:last', 'a:first']);
    const after = rememberReviewAction('reject', 'a:first', ids).session;
    expect(after.skippedIds).toEqual(['a:removed', 'a:last']);
    expect(after.decisions.map(item => [item.id, item.action])).toEqual([['a:done', 'approve'], ['a:first', 'reject']]);
  });
  it('keeps a non-prompt item on its original session route', async () => {
    const other = group('other');
    other.records[0]!.channel = 'defer_archive';
    api.fetchApprovalsGrouped.mockResolvedValue(ok({ groups: [other] }));
    await renderToday();
    fireEvent.click(screen.getByTestId('today-start'));
    expect(selection()).toMatchObject({ pathname: '/review/a%3Aother', search: '', state: { todayReviewId: 'a:other' } });
    expect(api.fetchEvidenceChain).not.toHaveBeenCalled();
  });
  it('does not pair an old quote with an unverified version', async () => {
    api.fetchOwnerDecisionView.mockResolvedValue(ok(null));
    await renderToday();
    await screen.findByTestId('today-source-gap');
    expect(screen.queryByText('Original words first')).toBeNull();
    expect(screen.queryByText('Proposal first')).toBeNull();
  });
  it('does not call a partial or unavailable store an empty day', async () => {
    api.fetchApprovalsGrouped.mockResolvedValue(ok({ groups: [], note: 'state.db not found' }));
    await renderToday();
    await screen.findByTestId('today-partial');
    expect(screen.queryByTestId('today-empty')).toBeNull();
    expect(api.fetchEvidenceChain).not.toHaveBeenCalled();
  });
  it('leaves workbench-only decisions on their own surface', async () => {
    api.fetchApprovalsGrouped.mockResolvedValue(ok({ groups: [] }));
    api.fetchOwnerDecisions.mockResolvedValue(ok({ items: [{ kind: 'rulecode_decision' }], readIssues: [] }));
    await renderToday();
    await screen.findByTestId('today-workbench-only');
    expect(screen.queryByTestId('today-empty')).toBeNull();
    expect(api.fetchEvidenceChain).not.toHaveBeenCalled();
  });
});

describe('No false empty state', () => {
  it('does not treat a skipped shadow read as an empty day', async () => {
    api.fetchApprovalsGrouped.mockResolvedValue(ok({ groups: [] }));
    api.fetchOwnerDecisions.mockResolvedValue(ok({ items: [], readIssues: [{ reason: 'shadow_scan_unavailable' }] }));
    await renderToday();
    await screen.findByTestId('today-partial');
    expect(screen.queryByTestId('today-empty')).toBeNull();
  });
  it('keeps an unmatched approval visible even after a prior session', async () => {
    const now = new Date();
    writeReviewSession({ date: localDateKey(now), queueIds: ['a:held'], currentIndex: 0, skippedIds: ['a:held'],
      decisions: [], lastSeenAt: now.toISOString() });
    api.fetchApprovalsGrouped.mockResolvedValue(ok({ groups: [group('held')] }));
    api.fetchOwnerDecisions.mockResolvedValue(ok({ items: [{ kind: 'activation_approval', reviewKey: 'apr:different',
      principleId: 'principle-held', expectedSourceArtifactId: 'artifact-held' }], readIssues: [] }));
    await renderToday();
    await screen.findByTestId('today-workbench-only');
    expect(screen.queryByTestId('today-finished')).toBeNull();
    expect(screen.getByText('pages.today.finished.reviewDeferred')).toBeTruthy();
    expect(api.fetchEvidenceChain).not.toHaveBeenCalled();
  });
  it('shows a genuinely empty day without an extra read', async () => {
    api.fetchApprovalsGrouped.mockResolvedValue(ok({ groups: [] }));
    await renderToday();
    await screen.findByTestId('today-empty');
    expect(api.fetchEvidenceChain).not.toHaveBeenCalled();
  });
  it('reads a note that merely mentions a file path; only a bare machine value is a technical source', async () => {
    // D-01: an identifier inside a sentence only changes how it is displayed, never
    // whether the Owner's own words are shown.
    const sentence = episode('first');
    sentence.correctionEvidence.text = 'Do not edit /packages/pd-console/src/ui/App.tsx directly';
    api.fetchEvidenceChain.mockResolvedValue(ok({ records: [sentence] }));
    await renderToday();
    await screen.findByText('Do not edit /packages/pd-console/src/ui/App.tsx directly');
    expect(screen.queryByText('pages.today.technicalSource')).toBeNull();
    expect(screen.queryByText('pages.today.noSource')).toBeNull();
    cleanup();
    const bare = episode('first');
    bare.correctionEvidence.text = '/packages/pd-console/src/ui/App.tsx';
    api.fetchEvidenceChain.mockResolvedValue(ok({ records: [bare] }));
    await renderToday();
    await screen.findByTestId('today-source-gap');
    expect(screen.getByText('pages.today.technicalSource')).toBeTruthy();
    expect(screen.queryByText('pages.today.noSource')).toBeNull();
  });
  it('exposes Today and next-reflection exits after deferring in ReflectionPage without duplicate initial reads', async () => {
    api.fetchApprovalReview.mockImplementation(async (id: string) => ok({
      expectedReview: { artifactState: 'present', artifactDigest: 'digest-' + id, approvalId: id, artifactId: 'artifact-' + id, channel: 'prompt' },
      approval: { status: 'pending' },
      material: { availability: 'available', exactBody: { kind: 'principle', text: 'Proposal ' + id }, scope: [], risks: [] },
    }));
    api.fetchGovernanceExperience.mockResolvedValue(ok({
      readiness: {
        ownerIdentityConfiguration: 'configured',
        governanceActions: [{ kind: 'principle_approval', status: 'entry_conditions_met' }],
      },
    }));
    api.fetchOwnerDecisionView.mockImplementation(async (principleId: string) => {
      const id = principleId.replace('principle-', '');
      const refs = [{ kind: 'approval', relation: 'exact_id', id }, { kind: 'pi_artifact', relation: 'exact_id', id: 'artifact-' + id }];
      return ok({
        principleId,
        decisionSubjects: [{
          key: id, channel: 'prompt', state: 'pending',
          revisionArtifactId: { status: 'known', value: 'artifact-' + id },
          materialGates: ['approve', 'reject'].map(actionSemantic => ({
            actionSemantic, status: 'ready', requiredItems: [{ key: 'target_identity', status: 'satisfied' }],
          })),
          targetRefs: refs,
        }],
        availableActions: ['approve', 'reject'].map(semantic => ({ semantic, channel: 'prompt', targetRefs: refs })),
      });
    });
    const entry = {
      pathname: '/workbench',
      search: '?review=approval%3Afirst&from=reflection',
      state: {
        reflectionReview: { approvalId: 'first', artifactId: 'artifact-first', artifactDigest: 'digest-first' },
        source: JSON.stringify(['principle-first', 'codex', 'first', 'pain-first', 'task-first']),
      },
    };
    await act(async () => {
      render(createElement(MemoryRouter, { initialEntries: [entry] }, createElement(Routes, null,
        createElement(Route, { path: '/workbench', element: createElement(ReflectionPage) }))));
    });
    await screen.findByTestId('reflection-proposal');
    expect(api.fetchApprovalReview).toHaveBeenCalledTimes(1);
    expect(api.fetchOwnerDecisionView).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByText('pages.reflection.later'));
    await screen.findByTestId('reflection-held');
    expect(screen.getByText('pages.today.heading').closest('a')?.getAttribute('href')).toBe('/focus');
    expect(screen.getByText('pages.judgment.stop').closest('a')?.getAttribute('href')).toBe('/focus');
    expect(screen.queryByText('pages.judgment.next')).toBeNull();
  });
});
