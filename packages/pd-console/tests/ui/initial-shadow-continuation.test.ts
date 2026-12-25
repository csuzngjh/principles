// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { createElement } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { FocusPage } from '../../src/ui/pages/focus/FocusPage.js';
import { InitialShadowContinuation } from '../../src/ui/pages/focus/InitialShadowContinuation.js';

const bundled = vi.hoisted(() => ({
  translate: (key: string) => key,
  i18n: { language: 'en' },
  ownerIdentity: 'configured',
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: bundled.translate, i18n: bundled.i18n }) }));
vi.mock('../../src/ui/api.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../../src/ui/api.js')>();
  const unrelated = async () => ({ success: false, status: 503, error: 'Not needed by this test.' });
  return {
    ...actual,
    fetchGovernanceExperience: async () => ({
      success: true,
      data: { readiness: { ownerIdentityConfiguration: bundled.ownerIdentity, governanceActions: [] }, dataQuality: { degraded: false } },
    }),
    fetchApprovalsGrouped: async () => ({
      success: true,
      data: {
        generatedAt: '2026-12-21T00:00:00.000Z',
        groups: [{
          principleId: 'principle-reviewed', principleTitle: 'Observe the approved rule', status: 'approved',
          records: [{ id: approvalId, artifactId, channel: 'code_tool_hook', createdAt: '2026-12-21T00:00:00.000Z', status: 'approved' }],
        }],
      },
    }),
    fetchPainInbox: unrelated,
    fetchPainPerceptionConfig: unrelated,
    fetchGovernanceQueue: unrelated,
    fetchOwnerDecisions: unrelated,
    fetchAllActivations: unrelated,
    fetchRuleBindingQueue: unrelated,
    fetchOwnerDecisionInbox: unrelated,
  };
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const prefix = 'pages.focus.workbench.';
const approvalId = 'approval-current';
const artifactId = 'artifact-reviewed';
const expectedReview = { schemaVersion: 'approval-review', approvalId, artifactId, channel: 'code_tool_hook',
  artifactState: 'present', artifactDigest: 'sha256:' + 'a'.repeat(64) };

const wire = (pending: boolean) => ({
  approvalId, artifactId, channel: 'code_tool_hook', riskLevel: 'high', status: 'approved',
  requestedAt: '2026-12-21T00:00:00.000Z', writeGuardVersion: 'approval-review',
  ...(pending ? { initialShadowPending: true } : {}),
  review: { expectedReview, material: { availability: 'available', artifactId,
    statement: 'Observe the approved rule.', rationale: null, targetBehavior: null, scope: [], risks: [],
    exactBody: { kind: 'rule_policy', text: 'Observe the approved rule.' } } },
});

function useFixture(pending: boolean) {
  const requests: { pathname: string; method: string; body?: unknown }[] = [];
  vi.stubGlobal('fetch', async (input: string, options?: RequestInit) => {
    const method = options?.method ?? 'GET';
    const pathname = new URL(input, 'http://localhost').pathname;
    requests.push({ pathname, method, ...(typeof options?.body === 'string' ? { body: JSON.parse(options.body) } : {}) });
    return new Response(JSON.stringify({ success: true, data: wire(method === 'GET' && pending) }),
      { status: 200, headers: { 'Content-Type': 'application/json' } });
  });
  return requests;
}

it('loads the original approved receipt after remount, then submits only the narrow continuation on click', async () => {
  const requests = useFixture(true);
  const first = render(createElement(InitialShadowContinuation, { approvalId, locked: false }));
  await screen.findByRole('button', { name: prefix + 'initialShadowContinue' });
  first.unmount();
  render(createElement(InitialShadowContinuation, { approvalId, locked: false }));
  const start = await screen.findByRole('button', { name: prefix + 'initialShadowContinue' });
  expect(requests).toEqual([
    { pathname: '/api/approvals/approval-current', method: 'GET' },
    { pathname: '/api/approvals/approval-current', method: 'GET' },
  ]);
  fireEvent.click(start);
  await screen.findByText(prefix + 'initialShadowStarted');
  expect(requests.slice(2)).toEqual([
    { pathname: '/api/approvals/approval-current/approve', method: 'POST', body: { expectedReview, retryActivation: true } },
  ]);
  expect(screen.queryByRole('button')).toBeNull();
});

it.each([[false, false], [true, true]])('offers no action without eligible saved receipt and Owner UI rights (%s, %s)', async (pending, locked) => {
  const requests = useFixture(pending);
  render(createElement(InitialShadowContinuation, { approvalId, locked }));
  await screen.findByText(prefix + (pending ? 'initialShadowPending' : 'notCurrentBody'));
  expect(screen.queryByRole('button')).toBeNull();
  expect(requests).toHaveLength(1);
});

it('opens the existing Workbench approval URL after reload with no unrelated pending principle', async () => {
  const requests = useFixture(true);
  const open = () => render(createElement(MemoryRouter, { initialEntries: ['/workbench?review=approval%3Aapproval-current'] },
    createElement(FocusPage, { featureFlags: {} })));
  const first = open();
  await screen.findByRole('button', { name: prefix + 'initialShadowContinue' });
  first.unmount();
  open();
  const start = await screen.findByRole('button', { name: prefix + 'initialShadowContinue' });
  expect(requests.map(request => request.method)).toEqual(['GET', 'GET']);
  fireEvent.click(start);
  await screen.findByText(prefix + 'initialShadowStarted');
  expect(requests[2]).toEqual({ pathname: '/api/approvals/approval-current/approve', method: 'POST', body: { expectedReview, retryActivation: true } });
});

it('restores a failed prompt on refresh, and clicking continues the saved approval rather than deciding again',async()=>{
  const receipt={...wire(false),channel:'prompt',initialPromptPending:true,
    review:{...wire(false).review,expectedReview:{...expectedReview,channel:'prompt'}, material:{...wire(false).review.material,exactBody:{kind:'principle',text:'A prompt.'}}}};
  const posts:unknown[]=[];
  vi.stubGlobal('fetch',async(_input:string,options?:RequestInit)=>{
    if(options?.method==='POST') posts.push(JSON.parse(String(options.body)));
    return new Response(JSON.stringify({success:true,data:receipt}),{status:200});
  });
  const onResolved=vi.fn();
  const open=()=>render(createElement(InitialShadowContinuation,{approvalId,locked:false,onResolved}));
  const first=open(); await screen.findByText(prefix+'initialPromptPending'); first.unmount(); open();
  const button=await screen.findByRole('button',{name:prefix+'initialPromptContinue'}); expect(posts).toEqual([]);
  fireEvent.click(button); await screen.findByText(prefix+'initialPromptStarted');
  expect(onResolved).toHaveBeenCalledExactlyOnceWith(prefix+'initialPromptStarted');
  expect(posts).toEqual([{expectedReview:receipt.review.expectedReview,retryActivation:true}]);
});
