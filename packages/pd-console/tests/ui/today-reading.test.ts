// @vitest-environment jsdom
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { createElement } from 'react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { TodayPage } from '../../src/ui/pages/today/TodayPage.js';
import { ReflectionPage } from '../../src/ui/pages/reflection/ReflectionPage.js';
import { ApprovalSubjectReading } from '../../src/ui/pages/focus/ApprovalSubjectReading.js';
import { localDateKey, readReviewSession, rememberReviewAction, writeReviewSession } from '../../src/ui/pages/review/review-session.js';

const api = vi.hoisted(() => ({
  fetchOwnerDecisions: vi.fn(), fetchApprovalsGrouped: vi.fn(), fetchGovernanceExperience: vi.fn(),
  fetchEvidenceChain: vi.fn(), fetchApprovalReview: vi.fn(), fetchPrincipleDetail: vi.fn(),
  fetchOwnerDecisionView: vi.fn(), fetchAssistantTurn: vi.fn(), fetchPainPerceptionConfig: vi.fn(),
  fetchAllActivations: vi.fn(), fetchApprovalBrief: vi.fn(),
  fetchIntentSummary: vi.fn(), escalateIntentToRulehost: vi.fn(),
  approveApproval: vi.fn(), rejectApproval: vi.fn(), editApproval: vi.fn(),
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
  api.fetchAllActivations.mockResolvedValue(ok({ activations: [] }));
  api.fetchApprovalBrief.mockResolvedValue(ok({ status: 'off' }));
  api.fetchIntentSummary.mockResolvedValue(ok({ flagEnabled: true, ok: false, reason: 'not_found', rulehostEscalationCandidates: [] }));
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
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('Today reads one moment without taking over the queue', () => {
  it('starts on the oldest current card, not the latest reflection, with no session or assistant read', async () => {
    await renderToday();
    await screen.findByText('Original words first');
    // The verified proposal is part of Today's reading surface (editorial
    // fusion): the oldest card's real material is shown, never the newer one.
    expect(await screen.findByText('Proposal first')).toBeTruthy();
    expect(screen.queryByText('Proposal last')).toBeNull();
    expect(screen.queryByTestId('today-reflection')).toBeNull();
    expect(screen.queryByText('Original words last')).toBeNull();
    expect(api.fetchApprovalReview.mock.calls).toEqual([['first', null]]);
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
  it('opens the exact verified version from 核对原文 without starting a session', async () => {
    await renderToday();
    await screen.findByText('Original words first');
    fireEvent.click(screen.getByText('pages.today.verifyOriginal'));
    await screen.findByText('review');
    expect(selection()).toEqual({
      pathname: '/workbench', search: '?review=approval%3Afirst&from=reflection',
      state: { reflectionReview: { approvalId: 'first', artifactId: 'artifact-first', artifactDigest: 'digest-first' },
        source: JSON.stringify(['principle-first', 'codex', 'first', 'pain-first', 'task-first']) },
    });
    expect(localStorage.getItem('pd.review.session')).toBeNull();
  });
  it('reflects the stored resume order, not server arrival order', async () => {
    const now = new Date();
    writeReviewSession({ date: localDateKey(now), queueIds: ['a:last', 'a:first'], currentIndex: 0, skippedIds: [],
      decisions: [], lastSeenAt: now.toISOString() });
    await renderToday();
    await screen.findByText('Original words last');
    expect(api.fetchApprovalReview.mock.calls).toEqual([['last', null]]);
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
    expect(api.fetchApprovalReview.mock.calls).toEqual([['first', null]]);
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
    expect(screen.queryByRole('button', { name: 'common.retry' })).toBeNull();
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
  it.each(['rule-not-ready', 'unknown-reason', 'legacy-no-issues'] as const)(
    'uses the real HTTP 200 validator for %s', async state => {
      const { fetchOwnerDecisions } = await vi.importActual<typeof import('../../src/ui/api.js')>('../../src/ui/api.js');
      const data = {
        generatedAt: new Date().toISOString(), items: [], total: 0,
        ...(state !== 'legacy-no-issues' ? { readIssues: [{
          scope: 'rulecode_shadow', sampleActivationIds: [], count: 1,
          reason: state === 'rule-not-ready' ? 'readiness_not_actionable' : 'unknown_reason',
          detail: 'readiness=unavailable',
        }] } : {}),
      };
      const fetchResponse = vi.fn(async () => Response.json({ success: true, data }));
      vi.stubGlobal('fetch', fetchResponse);
      api.fetchOwnerDecisions.mockImplementation(fetchOwnerDecisions);
      api.fetchApprovalsGrouped.mockResolvedValue(ok({ groups: [] }));
      await renderToday();
      expect(fetchResponse).toHaveBeenCalledWith('/api/governance/owner-decisions', expect.anything());
      expect(Boolean(screen.queryByText('pages.today.rulesNotReviewable'))).toBe(state === 'rule-not-ready');
      expect(Boolean(screen.queryByRole('button', { name: 'common.retry' }))).toBe(state === 'unknown-reason');
      expect(Boolean(screen.queryByTestId('today-empty'))).toBe(state === 'legacy-no-issues');
    },
  );
  it('does not treat a skipped shadow read as an empty day', async () => {
    api.fetchApprovalsGrouped.mockResolvedValue(ok({ groups: [] }));
    api.fetchOwnerDecisions.mockResolvedValue(ok({ items: [], readIssues: [{ reason: 'shadow_scan_unavailable' }] }));
    await renderToday();
    await screen.findByTestId('today-partial');
    expect(screen.queryByTestId('today-empty')).toBeNull();
    expect(screen.queryByRole('button', { name: 'common.retry' })).toBeNull();
  });
  it.each(['unavailable', 'blocked'])('separates rule readiness %s from a failed read and keeps the recap', async readiness => {
    const now = new Date();
    writeReviewSession({ date: localDateKey(now), queueIds: ['a:done'], currentIndex: 1, skippedIds: [],
      decisions: [{ id: 'a:done', action: 'approve', at: now.toISOString() }], lastSeenAt: now.toISOString() });
    api.fetchApprovalsGrouped.mockResolvedValue(ok({ groups: [] }));
    api.fetchOwnerDecisions.mockResolvedValue(ok({ items: [], readIssues: [
      { reason: 'readiness_not_actionable', count: 2, detail: 'readiness=' + readiness },
    ] }));
    await renderToday();
    expect(screen.getByText('pages.today.rulesNotReviewable')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'common.retry' })).toBeNull();
    expect(screen.queryByTestId('today-empty')).toBeNull();
    expect(screen.getByTestId('today-session-recap')).toBeTruthy();
    expect(api.fetchOwnerDecisions).toHaveBeenCalledTimes(1);
  });
  it('keeps mixed rule and server read notices distinct from a genuine retry', async () => {
    api.fetchOwnerDecisions.mockResolvedValue(ok({ items: [], readIssues: [
      { reason: 'readiness_not_actionable', count: 2, detail: 'readiness=unavailable' },
      { reason: 'owner_review_read_failed', count: 1 },
    ] }));
    api.fetchApprovalsGrouped.mockResolvedValueOnce({ success: false, error: 'HTTP 503' });
    await renderToday();
    const retry = screen.getByRole('button', { name: 'common.retry' });
    expect(screen.getByText('pages.today.rulesNotReviewable')).toBeTruthy();
    expect(screen.getByText('pages.today.partial')).toBeTruthy();
    await act(async () => { fireEvent.click(retry); });
    expect(screen.getByTestId('today-start')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'common.retry' })).toBeNull();
    expect(screen.getByText('pages.today.rulesNotReviewable')).toBeTruthy();
    expect(api.fetchApprovalsGrouped).toHaveBeenCalledTimes(2);
  });
  it('leaves a readable card usable when the other request fails to parse', async () => {
    api.fetchOwnerDecisions.mockResolvedValue({ success: false, error: 'Response validation failed' });
    await renderToday();
    expect(screen.getByText('Original words first')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'common.retry' })).toBeTruthy();
    await act(async () => { fireEvent.click(screen.getByTestId('today-start')); });
    expect(selection()).toMatchObject({ search: '?review=approval%3Afirst&from=reflection' });
  });
  it('keeps the same-day recap but does not show stale actions after both reads fail', async () => {
    const now = new Date();
    writeReviewSession({ date: localDateKey(now), queueIds: ['a:done'], currentIndex: 1, skippedIds: [],
      decisions: [{ id: 'a:done', action: 'approve', at: now.toISOString() }], lastSeenAt: now.toISOString() });
    api.fetchOwnerDecisions.mockResolvedValue({ success: false, error: 'HTTP 503' });
    api.fetchApprovalsGrouped.mockResolvedValue({ success: false, error: 'HTTP 503' });
    await renderToday();
    expect(screen.getByTestId('today-error-state')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'common.retry' })).toBeTruthy();
    expect(screen.getByTestId('today-session-recap')).toBeTruthy();
    expect(screen.queryByTestId('today-start')).toBeNull();
    expect(screen.queryByTestId('today-finished')).toBeNull();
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
  it('distinguishes unreadable evidence from a successful empty read', async () => {
    api.fetchEvidenceChain.mockRejectedValueOnce(new Error('synthetic read failure'));
    await renderToday();
    await screen.findByText('pages.today.sourceReadUnavailable');
    expect(screen.queryByText('pages.today.noSource')).toBeNull();
    expect(screen.queryByTestId('today-incident')).toBeNull();
    cleanup();
    api.fetchEvidenceChain.mockResolvedValue(ok({ records: [] }));
    await renderToday();
    await screen.findByText('pages.today.noSource');
    expect(screen.queryByText('pages.today.sourceReadUnavailable')).toBeNull();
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
    // The quote renders as punctuation-delimited phrase spans, so compare the
    // heading's full text rather than one text node.
    const incident = await screen.findByTestId('today-incident');
    expect(incident.querySelector('.today-reading-quote')?.textContent)
      .toBe('Do not edit /packages/pd-console/src/ui/App.tsx directly');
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
  it('returns from the actual Today focused review without deciding, deferring or changing the queue', async () => {
    api.fetchApprovalReview.mockImplementation(async (id:string) => ok({
      expectedReview:{artifactState:'present',artifactDigest:'digest-'+id,approvalId:id,artifactId:'artifact-'+id,channel:'prompt'},
      approval:{status:'pending'},material:{availability:'available',exactBody:{kind:'principle',text:'Proposal '+id},scope:[],risks:[]},
    }));
    api.fetchGovernanceExperience.mockResolvedValue(ok({readiness:{ownerIdentityConfiguration:'configured',governanceActions:[{kind:'principle_approval',status:'entry_conditions_met'}]}}));
    api.fetchOwnerDecisionView.mockImplementation(async (principleId:string) => {
      const id=principleId.replace('principle-','');
      const refs=[{kind:'approval',relation:'exact_id',id},{kind:'pi_artifact',relation:'exact_id',id:'artifact-'+id}];
      return ok({principleId,decisionSubjects:[{key:id,channel:'prompt',state:'pending',revisionArtifactId:{status:'known',value:'artifact-'+id},materialGates:['approve','reject'].map(actionSemantic=>({actionSemantic,status:'ready',requiredItems:[{key:'target_identity',status:'satisfied'}]})),targetRefs:refs}],
        availableActions:['approve','reject'].map(semantic=>({semantic,channel:'prompt',targetRefs:refs}))});
    });
    await act(async()=>{
      render(createElement(MemoryRouter,{initialEntries:['/focus']},createElement(Routes,null,
        createElement(Route,{path:'/focus',element:createElement(TodayPage)}),
        createElement(Route,{path:'/workbench',element:createElement(ReflectionPage)}))));
    });
    fireEvent.click(await screen.findByTestId('today-start'));
    await screen.findByTestId('reflection-proposal');
    const session=readReviewSession();
    expect(session?.queueIds).toEqual(['a:first','a:last']);
    const back=screen.getByTestId('judgment-return');
    expect(back.textContent).toContain('pages.review.backToday');
    fireEvent.click(back);
    await screen.findByTestId('today-continue');
    expect(readReviewSession()).toMatchObject({queueIds:session?.queueIds,currentIndex:session?.currentIndex,skippedIds:[],decisions:[]});
    expect(api.approveApproval).not.toHaveBeenCalled();
    expect(api.rejectApproval).not.toHaveBeenCalled();
    expect(api.editApproval).not.toHaveBeenCalled();
  });

  it('can leave a directly opened focused reader even while its data is loading', async () => {
    api.fetchApprovalsGrouped.mockImplementation(()=>new Promise(()=>{}));
    await act(async()=>{
      render(createElement(MemoryRouter,{initialEntries:['/reflection']},createElement(Routes,null,
        createElement(Route,{path:'/reflection',element:createElement(ReflectionPage)}),
        createElement(Route,{path:'/focus',element:createElement('p',null,'Today route')}))));
    });
    fireEvent.click(screen.getByTestId('judgment-return'));
    expect(await screen.findByText('Today route')).toBeTruthy();
    expect(readReviewSession()).toBeNull();
    expect(api.approveApproval).not.toHaveBeenCalled();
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
    expect(screen.getByTestId('judgment-return').getAttribute('href')).toBe('/focus');
    expect(screen.getByText('pages.judgment.stop').closest('a')?.getAttribute('href')).toBe('/focus');
    expect(screen.queryByText('pages.judgment.next')).toBeNull();
  });
});

describe('Calm active-principle guard summary and post-approval receipt (UX-05)', () => {
  it('shows deduplicated active principle count on a genuinely empty day and fails open on error', async () => {
    api.fetchApprovalsGrouped.mockResolvedValue(ok({ groups: [] }));
    api.fetchAllActivations.mockResolvedValue(ok({
      activations: [
        { activationId: 'act-1', principleId: 'p-1', status: 'active' },
        { activationId: 'act-2', principleId: 'p-1', status: 'active' },
        { activationId: 'act-3', principleId: 'p-2', status: 'active' },
        { activationId: 'act-4', principleId: 'p-3', status: 'disabled' },
      ],
    }));
    await renderToday();
    expect(await screen.findByTestId('today-active-guard-summary')).toBeTruthy();
    expect(screen.getByTestId('today-active-guard-summary').textContent).toBe('pages.today.activeGuardSummary');
    cleanup();
    api.fetchAllActivations.mockRejectedValue(new Error('network down'));
    await renderToday();
    await screen.findByTestId('today-empty');
    expect(screen.queryByTestId('today-active-guard-summary')).toBeNull();
  });

  it('shows approved receipt only when principles were approved in the finished session', async () => {
    const now = new Date();
    api.fetchApprovalsGrouped.mockResolvedValue(ok({ groups: [] }));
    api.fetchAllActivations.mockResolvedValue(ok({
      activations: [{ activationId: 'act-1', principleId: 'p-1', status: 'active' }],
    }));
    writeReviewSession({
      date: localDateKey(now),
      queueIds: ['a:done'],
      currentIndex: 1,
      skippedIds: [],
      decisions: [{ id: 'a:done', action: 'approve', at: now.toISOString() }],
      lastSeenAt: now.toISOString(),
    });
    await renderToday();
    expect(await screen.findByTestId('today-finished-approved-receipt')).toBeTruthy();
    expect(await screen.findByTestId('today-active-guard-summary')).toBeTruthy();
    expect(screen.getByTestId('today-active-guard-summary').textContent).toBe('pages.today.activeGuardSummaryOne');
    cleanup();
    writeReviewSession({
      date: localDateKey(now),
      queueIds: ['a:declined'],
      currentIndex: 1,
      skippedIds: [],
      decisions: [{ id: 'a:declined', action: 'reject', at: now.toISOString() }],
      lastSeenAt: now.toISOString(),
    });
    await renderToday();
    await screen.findByTestId('today-finished');
    expect(screen.queryByTestId('today-finished-approved-receipt')).toBeNull();
  });
});

describe('Today session tracking on /workbench for non-prompt channels', () => {
  it('keeps defer button and records Today progress for defer_archive approvals redirected from Today', async () => {
    api.fetchApprovalReview.mockResolvedValue(ok({
      expectedReview: {
        artifactState: 'present', artifactDigest: 'digest-archive-1',
        approvalId: 'archive-1', artifactId: 'artifact-archive-1', channel: 'defer_archive',
      },
      approval: { status: 'pending' },
      material: { availability: 'available', exactBody: { kind: 'principle', text: 'Archive rule' }, scope: [] },
    }));
    api.fetchOwnerDecisionView.mockResolvedValue(ok({
      principleId: 'principle-archive-1',
      incidentSummary: { status: 'known', value: [{ text: 'Archived rule context' }] },
      nonApplicabilityOrUnknown: { status: 'known', value: [{ text: 'None' }] },
      risk: { status: 'known', value: { items: [] } },
      uncertainty: { status: 'known', value: [] },
      decisionSubjects: [],
      availableActions: [],
    }));
    const entry = {
      pathname: '/workbench',
      search: '?review=approval%3Aarchive-1',
      state: { todayReviewId: 'a:archive-1' },
    };
    await act(async () => {
      render(createElement(MemoryRouter, { initialEntries: [entry] }, createElement(Routes, null,
        createElement(Route, {
          path: '/workbench',
          element: createElement(ApprovalSubjectReading, {
            principleId: 'principle-archive-1',
            approvalId: 'archive-1',
            artifactId: 'artifact-archive-1',
            channel: 'defer_archive',
          }),
        }),
        createElement(Route, { path: '/focus', element: createElement('div', { 'data-testid': 'back-focus' }, 'focus') }))));
    });
    const later = await screen.findByText('pages.reflection.later');
    fireEvent.click(later);
    expect(await screen.findByTestId('back-focus')).toBeTruthy();
    expect(readReviewSession()?.skippedIds).toContain('a:archive-1');
  });
});
