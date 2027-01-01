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
    escalateIntentToRulehost: vi.fn(),
    applyIntentProposal:vi.fn(),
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

describe('IntentPage hard-rule assessment entry', () => {
  it('sends only actual Owner text and links to the returned evaluation task', async () => {
    api.fetchIntentSummary.mockResolvedValue({ success: true, data: {
      ok: true, found: true, flagEnabled: true, contentReadiness: 'configured',
      usableSectionCount: 3, totalSectionCount: 5, warnings: [], contentHash: 'hash-x',
      sections: { nonNegotiables: 'Always verify a test before pushing', stopEscalation: 'Template placeholder' },
      sectionStates: { nonNegotiables: 'authored', stopEscalation: 'placeholder' },
      rulehostEscalationCandidates: [],
    } });
    api.escalateIntentToRulehost.mockResolvedValue({ success: true, data: { ok: true, enqueued: true, taskId: 'intent_rh_test' } });
    render(createElement(MemoryRouter, null, createElement(IntentPage)));
    const button = await screen.findByTestId('intent-escalate-nonNegotiables');
    expect(button.textContent).toContain('pages.intent.escalate.button');
    expect(screen.getByTestId('intent-escalate-stopEscalation')).toHaveProperty('disabled', true);
    await act(async () => { fireEvent.click(button); });
    expect(api.escalateIntentToRulehost).toHaveBeenCalledWith({
      sectionKey: 'nonNegotiables', lang: 'zh-CN', excerpt: 'Always verify a test before pushing', mode:'manual', expectedContentHash:'hash-x',
    });
    const link = await screen.findByTestId('intent-evaluation-result-nonNegotiables');
    expect(link.getAttribute('href')).toBe('/pain?taskId=intent_rh_test');
  });
});


it('a delayed proposal response from the old language never reloads or corrupts the newly loaded page', async () => {
  api.fetchIntentSummary.mockImplementation(async(lang:string)=>({success:true,data:{
    ok:true,found:true,flagEnabled:true,contentReadiness:'incomplete',usableSectionCount:1,totalSectionCount:5,warnings:[],
    contentHash:lang,sections:{nonNegotiables:lang==='en'?'English visible':'Chinese visible'},sectionStates:{nonNegotiables:'authored'}}}));
  api.fetchIntentProposals.mockImplementation(async(lang:string)=>({success:true,data:{proposals:lang==='zh-CN'?[{
    proposalId:'old-proposal',layer:'fast_tactical',sectionKey:'currentStrategicFocus',triggerKind:'explicit_command',fingerprint:'fixture',
    proposedText:'old proposal',distinctSessionCount:1,conflictsWithExisting:false,existingExcerpt:null,status:'pending',
    createdAt:new Date().toISOString(),resolvedAt:null,appliedVersionId:null}]:[]}}));
  let finish!: (r:{success:boolean,data:{ok:boolean,proposalId:string}})=>void;
  api.applyIntentProposal.mockReturnValue(new Promise(resolve=>{finish=resolve;}));
  render(createElement(MemoryRouter,null,createElement(IntentPage)));
  const apply=await screen.findByRole('button',{name:'pages.intent.proposals.applyUpdate'});
  await act(async()=>{fireEvent.click(apply);});
  const select=screen.getByTestId('intent-lang-select');
  await act(async()=>{fireEvent.change(select,{target:{value:'en'}});});
  expect(await screen.findByText('English visible')).toBeTruthy();
  const count=api.fetchIntentSummary.mock.calls.length;
  await act(async()=>{finish({success:true,data:{ok:true,proposalId:'old-proposal'}});});
  expect(screen.getByText('English visible')).toBeTruthy();
  expect(api.fetchIntentSummary.mock.calls.length).toBe(count);
});
