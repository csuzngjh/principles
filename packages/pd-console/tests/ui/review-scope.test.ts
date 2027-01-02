// @vitest-environment jsdom
/**
 * The daily queue across workspaces (SPEC-PD-MULTI-HOST-GOVERNANCE-CONSOLE-001
 * §3.1.2 / §4.2 / §9.1): the REAL queue, Today and the review card against a
 * stubbed `fetch`, in the all-hosts scope — with two workspaces that hold the
 * SAME approval id. A record is one record of one workspace: its route key,
 * its card, its evidence and its decision all name that workspace, never its
 * namesake.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createElement, type ReactNode } from 'react';
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import { bindNoticePolling, noticeTargets, type NoticeRead } from '../../../pd-companion/src/main/notice-targets.js';
import { tryParseConsoleOpenOutput } from '../../../pd-companion/src/lib/launch-result.js';
import { TodayPage } from '../../src/ui/pages/today/TodayPage.js';
import { ReviewPage } from '../../src/ui/pages/review/ReviewPage.js';
import { loadReviewData } from '../../src/ui/pages/review/review-data.js';
import { approvalRouteId, buildReviewItems, reviewItemPath, type ReviewItem } from '../../src/ui/pages/review/review-items.js';
import { readReviewSession } from '../../src/ui/pages/review/review-session.js';
import {
  BINDING_REVISION_HEADER,
  parseConsoleCatalog,
  WORKSPACE_REF_HEADER,
  type ConsoleCatalog,
  type ConsoleTarget,
  type ItemSource,
} from '../../src/ui/utils/console-target.js';
import {
  applyConsoleCatalog,
  getConsoleTargetState,
  resetConsoleTargetState,
  selectConsoleTarget,
  setConsoleScopeMode,
} from '../../src/ui/utils/console-target-store.js';

// One stable `t`, as react-i18next hands out: a page's loader is keyed on it.
const translate = (key: string, options?: Record<string, unknown>): string => (options === undefined ? key : `${key}|${JSON.stringify(options)}`);
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: translate, i18n: { language: 'zh-CN' } }),
}));

const REF_A = `ws_${'a'.repeat(24)}`;
const REF_B = `ws_${'b'.repeat(24)}`;
const SAME_ID = 'apr-same';
const NOW = new Date().toISOString();

function target(workspaceRef: string, name: string, hostKinds: string[]): ConsoleTarget {
  return {
    workspaceRef, bindingRevision: `bind_${workspaceRef.slice(3, 5)}-v1`, hostKinds, name,
    discoveryVerdict: 'authorized', readable: true, writable: true, conflict: false, reason: null, nextAction: null,
  };
}
const ALPHA = target(REF_A, 'alpha', ['codex']);
const BETA = target(REF_B, 'beta', ['openclaw', 'workbuddy']);

function catalogOf(targets: ConsoleTarget[]): ConsoleCatalog {
  const parsed = parseConsoleCatalog({
    aggregationProtocolVersion: 1, status: 'ready', sampledAt: NOW, bindingRevision: 'bind_catalog', degradedReason: null, nextAction: null,
    dispatchablePrefixes: ['/api/governance', '/api/approvals', '/api/evidence-chain', '/api/config', '/api/principles', '/api/intent'],
    allScopeReads: ['/api/governance/owner-decisions', '/api/approvals/grouped'],
    targets,
  });
  if (parsed === null) throw new Error('fixture catalog does not parse');
  return parsed;
}

const stampOf = (of: ConsoleTarget): ItemSource => ({ workspaceRef: of.workspaceRef, bindingRevision: of.bindingRevision, workspaceName: of.name, workspaceHostKinds: [...of.hostKinds] });

interface Call { url: string; method: string; headers: Record<string, string>; body: unknown }

type Answer = Record<string, unknown> | { status: number; error: string };

/** Stubs `fetch`: `answer` picks the response for a call; anything unmentioned is a plain 404. */
function installFetch(answer: (call: Call) => Answer | undefined): Call[] {
  const calls: Call[] = [];
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), 'http://127.0.0.1:3100');
    const call: Call = { url: `${url.pathname}${url.search}`, method: init?.method ?? 'GET', headers: { ...((init?.headers ?? {}) as Record<string, string>) }, body: init?.body };
    calls.push(call);
    const reply = answer(call) ?? { status: 404, error: 'not_in_fixture' };
    const ok = !('status' in reply);
    return { ok, status: ok ? 200 : reply.status, json: async () => (ok ? reply : { error: reply.error, message: reply.error }) };
  }));
  return calls;
}

// ── fixtures of the two routes, per workspace ────────────────────────────────

const approvalGroup = (principleId: string, recordId: string, title: string) => ({
  principleId, principleTitle: title, status: 'pending', candidateDescription: `${title} candidate`,
  records: [{ id: recordId, channel: 'prompt', status: 'pending', artifactId: `artifact-${principleId}-${recordId}`, createdAt: NOW }],
});
/** An Owner decision the validators accept (one whose evidence is recorded as unavailable). */
const decision = (reviewKey: string, principleId: string) => ({
  reviewKey, kind: 'evaluator_review', taskId: `task-${reviewKey}`, title: `decision ${reviewKey}`, summary: 'summary',
  reasonCode: 'needs_owner', allowedActions: ['accept_current', 'reject_current'], expectedRevisionEpoch: 1,
  expectedSourceRunId: 'run', expectedSourceArtifactId: 'artifact', expectedSourceArtifactHash: 'hash',
  createdAt: NOW, evidenceUnavailableReason: 'fixture', principleId,
});

interface WorkspaceAnswers {
  decisions?: Record<string, unknown>;
  approvals?: Record<string, unknown>;
  /** How this workspace answered the decisions read, when not "ok". */
  decisionsStatus?: { status: string; reason: string };
}
const okSource = (of: ConsoleTarget, data: unknown): Record<string, unknown> => ({ ...stampOf(of), status: 'ok', at: NOW, durationMs: 20, reason: null, message: null, nextAction: null, data });
const failedSource = (of: ConsoleTarget, status: string, reason: string): Record<string, unknown> => ({ ...stampOf(of), status, at: NOW, durationMs: 3000, reason, message: null, nextAction: null });

/**
 * The two routes as the server answers them: a merged envelope for a scope
 * read, one workspace's own plain answer for a request addressed to it.
 */
function script(workspaces: ({ of: ConsoleTarget } & WorkspaceAnswers)[]): (call: Call) => Answer | undefined {
  const own = (ref: string | undefined): { of: ConsoleTarget } & WorkspaceAnswers => workspaces.find(({ of }) => of.workspaceRef === ref) as ({ of: ConsoleTarget } & WorkspaceAnswers);
  const data = (route: 'decisions' | 'approvals', answers: WorkspaceAnswers): Record<string, unknown> =>
    (route === 'decisions' ? answers.decisions ?? decisions([]) : answers.approvals ?? approvals([]));
  return (call) => {
    if (call.method !== 'GET') return undefined;
    if (call.url.startsWith('/api/intent?')) return {success:true,data:{ok:true,found:true,flagEnabled:true,
      contentReadiness:'configured',usableSectionCount:5,totalSectionCount:5,warnings:[],rulehostEscalationCandidates:[]}};
    const route = call.url.startsWith('/api/governance/owner-decisions') ? 'decisions' : call.url.startsWith('/api/approvals/grouped') ? 'approvals' : null;
    if (route === null) return undefined;
    if (call.headers['x-pd-scope'] !== 'all') {
      return { success: true, data: data(route, own(call.headers[WORKSPACE_REF_HEADER])) };
    }
    const sources = workspaces.map(({ of, ...answers }) => {
      const lost = route === 'decisions' ? answers.decisionsStatus : undefined;
      return lost === undefined ? okSource(of, data(route, answers)) : failedSource(of, lost.status, lost.reason);
    });
    const ok = sources.filter((source) => source.status === 'ok').length;
    return { success: true, data: { scope: 'all', asOf: NOW, hostKind: null, catalogStatus: 'ready', bindingRevision: 'bind_catalog', partial: ok < sources.length, read: { ok, total: sources.length }, sources, merged: { items: [], total: 0 }, nextCursor: null } };
  };
}

const decisions = (items: unknown[]): Record<string, unknown> => ({ items, total: items.length, generatedAt: NOW, readIssues: [] });
const approvals = (groups: unknown[]): Record<string, unknown> => ({ groups, generatedAt: NOW });

const addressedTo = (call: Call | undefined): string => call?.headers[WORKSPACE_REF_HEADER] ?? '';
const revisionOf = (call: Call | undefined): string => call?.headers[BINDING_REVISION_HEADER] ?? '';

beforeEach(() => {
  localStorage.clear();
  setConsoleScopeMode('aggregate');
  applyConsoleCatalog(catalogOf([ALPHA, BETA]));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  resetConsoleTargetState();
});

describe('the queue is paired workspace by workspace, and a route key names the workspace', () => {
  it('two workspaces holding the SAME approval id are two items, each stamped with its own', async () => {
    installFetch(script([
      { of: ALPHA, approvals: approvals([approvalGroup('pa', SAME_ID, 'alpha wording')]) },
      { of: BETA, approvals: approvals([approvalGroup('pb', SAME_ID, 'beta wording')]) },
    ]));
    const result = await loadReviewData({ t: (key: string) => key });
    expect(result.items.map((item) => [item.id, item.source?.workspaceRef, item.approval?.group.principleTitle])).toEqual([
      [`${REF_A}.a:${SAME_ID}`, REF_A, 'alpha wording'],
      [`${REF_B}.a:${SAME_ID}`, REF_B, 'beta wording'],
    ]);
    // Reading a card hands back its own workspace's approvals — never the other's same-numbered record.
    expect(result.approvalsOf(stampOf(BETA))?.groups[0]?.records[0]?.artifactId).toBe('artifact-pb-apr-same');
    expect(result.approvalsOf(stampOf(ALPHA))?.groups[0]?.principleTitle).toBe('alpha wording');
    expect(result.unread).toBeNull();
    expect(result.unavailable).toEqual([]);
  });

  it('an independent decision stays visible beside an approval for the same principle', () => {
    const shared = 'shared-principle';
    const alphaItems = buildReviewItems([decision('d-alpha', shared)], approvals([approvalGroup(shared, SAME_ID, 'alpha')]), stampOf(ALPHA));
    const betaItems = buildReviewItems([decision('d-beta', shared)], approvals([]), stampOf(BETA));
    expect(alphaItems.map((item) => item.kind)).toEqual(['decision', 'approval']);
    // The same principle id exists in beta too, but beta has no pending approval for it: its decision stays.
    expect(betaItems.map((item) => [item.kind, item.id])).toEqual([['decision', `${REF_B}.d:d-beta`]]);
  });

  it('on a single-workspace instance the keys are what they always were', () => {
    expect(approvalRouteId(SAME_ID, null)).toBe(`a:${SAME_ID}`);
    expect(buildReviewItems([], approvals([approvalGroup('p', SAME_ID, 't')]), null).map((item) => item.id)).toEqual([`a:${SAME_ID}`]);
  });
});

describe('what could not be read is named, never counted as empty', () => {
  it('a workspace that did not answer one read is listed with its reason; what the others said is shown, and the day is not called calm', async () => {
    installFetch(script([
      { of: ALPHA, approvals: approvals([approvalGroup('pa', SAME_ID, 'alpha wording')]) },
      { of: BETA, approvals: approvals([approvalGroup('pb', SAME_ID, 'beta wording')]), decisionsStatus: { status: 'timeout', reason: 'source_timeout' } },
    ]));
    // A workspace's failure is named in the page's own words: which read, which workspace, why.
    const result = await loadReviewData({
      t: (key: string, options?: Record<string, unknown>) => (options === undefined || options.defaultValue !== undefined ? key : `${key}|${Object.values(options).join(', ')}`),
    });
    expect(result.items.map((item) => item.source?.workspaceRef)).toEqual([REF_A, REF_B]);
    expect(result.readFailed).toBe(false);
    expect(result.fatal).toBeNull();
    expect(result.unread).toEqual({ failed: [expect.objectContaining({ workspaceRef: REF_B, status: 'timeout' })], ok: 1, total: 2 });
    expect(result.unavailable).toEqual([
      // The reason is named by its own words when it has them; the stub cannot
      // resolve the nested default, so the reasonCode key is what it returns.
      'pages.today.sources.decisions|components.scope.sourceFailed|beta, components.scope.reasonCode.source_timeout',
    ]);
  });

  it('when no workspace answered, nothing is claimed empty', async () => {
    installFetch(() => ({ status: 503, error: 'targets_unavailable' }));
    const result = await loadReviewData({ t: (key: string) => key });
    expect(result.fatal).not.toBeNull();
    expect(result.readFailed).toBe(true);
    expect(result.unavailable.length).toBeGreaterThan(0);
  });
});

describe('Today and the card in the all-hosts scope', () => {
  const episode = (principleId: string, hostKind: string) => ({
    id: `ev-${principleId}`, sourceKind: 'fixture', state: 'evidence-only', summary: 'summary', hostKind,
    canonicalPainId: `pain-${principleId}`, linkedTaskId: `task-${principleId}`,
    linkMode: 'canonical', linkedPrincipleId: principleId, observedAt: NOW,
    correctionEvidence: { text: `Original words ${principleId}`, ownerManual: true },
  });

  /** One workspace's own answers to what reading a card's material needs. */
  const material = (call: Call): Answer | undefined => {
    const principle = call.url.match(/^\/api\/principles\/(pa|pb)(\/owner-decision-view)?$/)?.[1];
    if (principle === undefined) return undefined;
    if (call.url.endsWith('/owner-decision-view')) {
      return { success: true, data: { principleId: principle, decisionSubjects: [{ key: SAME_ID, channel: 'prompt', state: 'pending',
        revisionArtifactId: { status: 'known', value: `artifact-${principle}-${SAME_ID}` }, materialGates: [],
        targetRefs: [{ kind: 'approval', relation: 'exact_id', id: SAME_ID }, { kind: 'pi_artifact', relation: 'exact_id', id: `artifact-${principle}-${SAME_ID}` }] }] } };
    }
    return { success: true, data: { principle: { id: principle, derivedFromPainIds: [`pain-${principle}`] } } };
  };
  const review = (call: Call): Answer | undefined => call.url === `/api/approvals/${SAME_ID}`
    ? { success: true, data: { expectedReview: { artifactState: 'present', artifactDigest: 'digest', approvalId: SAME_ID, artifactId: `artifact-${call.headers[WORKSPACE_REF_HEADER] === REF_A ? 'pa' : 'pb'}-${SAME_ID}`, channel: 'prompt' },
      approval: { status: 'pending' }, material: { availability: 'available', exactBody: { kind: 'principle', text: 'Proposal' } } } }
    : undefined;

  function Answered(): ReactNode {
    return createElement('p', { 'data-testid': 'answered' }, 'ANSWERED');
  }

  /** A governance experience snapshot the validator accepts, with the Owner identity configured (decisions allowed). */
  const CONFIGURED_EXPERIENCE = {
    schemaVersion: '1',
    snapshotId: 'gov-exp:0123456789abcdef:2026-08-24T10:00:00.000Z',
    asOf: '2026-08-24T10:00:00.000Z',
    summary: { primaryAttention: 'owner_decision_required', headlineCode: 'govexp.headline.owner_decision_required', reasonCode: 'governance.exp.reason.approval_pending', nextActionCode: 'governance.exp.next.review_approvals' },
    readiness: {
      authenticationMode: 'no_auth', ownerIdentityConfiguration: 'configured',
      governanceActions: [
        { kind: 'principle_approval', observedAuthority: 'configured_owner', status: 'entry_conditions_met', reasonCode: 'governance.exp.reason.approval_pending', nextActionCode: 'governance.exp.next.review_approvals' },
        { kind: 'rulecode_owner_decision', observedAuthority: 'configured_owner', status: 'blocked', reasonCode: 'governance.exp.reason.approval_pending', nextActionCode: 'governance.exp.next.review_approvals' },
        { kind: 'emergency_pause', observedAuthority: 'break_glass', status: 'entry_conditions_met', reasonCode: 'governance.exp.reason.break_glass_entry', nextActionCode: 'governance.exp.next.none' },
      ],
    },
    activity: {
      primaryAttention: 'owner_decision_required',
      categories: [{ category: 'needs_decision', count: 1, hasMore: false,
        items: [{ principleId: 'principle-1', category: 'needs_decision', reasonCode: 'governance.reason.approval_pending', sourceRefs: [{ type: 'approval', id: 'approval-1' }] }] }],
    },
    trustContext: { environmentContext: { environment: 'unknown', source: 'missing' }, lineageTransparency: { confidence: 'unknown', strongViewCount: 0, weakViewCount: 0, unknownViewCount: 1 } },
    dataQuality: { degraded: false, issueGroups: [], hasMore: false },
  };

  function mountToday(): void {
    render(createElement(MemoryRouter, null, createElement(Routes, null,
      createElement(Route, { path: '/', element: createElement(TodayPage) }),
      createElement(Route, { path: '*', element: createElement(Answered) }))));
  }

  it('Today counts both same-numbered records, says how many workspaces it read, and reads a card\'s evidence from the card\'s own workspace', async () => {
    const calls = installFetch((call) => {
      const base = script([
        { of: ALPHA, approvals: approvals([approvalGroup('pa', SAME_ID, 'alpha wording')]) },
        { of: BETA, approvals: approvals([approvalGroup('pb', SAME_ID, 'beta wording')]), decisionsStatus: { status: 'timeout', reason: 'source_timeout' } },
      ])(call);
      if (base !== undefined) return base;
      // Everything the card reads is one workspace's own: only the addressed workspace can answer.
      const own = review(call) ?? material(call);
      if (own !== undefined) return own;
      if (call.url.startsWith('/api/evidence-chain')) {
        return { success: true, data: { generatedAt: NOW, records: call.headers[WORKSPACE_REF_HEADER] === REF_A ? [episode('pa', 'codex')] : [episode('pb', 'workbuddy')] } };
      }
      return undefined;
    });
    await act(async () => { mountToday(); });
    expect(await screen.findByText('pages.today.count|{"count":2}')).toBeTruthy();
    const notice = screen.getByTestId('read-scope-notice');
    expect(notice.getAttribute('data-ok')).toBe('1');
    expect(notice.getAttribute('data-total')).toBe('2');
    // The card shown is alpha's (catalog order): its whole reading — the chain
    // and the material the deep helpers fetch for it — went to alpha, and
    // nothing of it to the workspace holding the same record id.
    expect(await screen.findByTestId('today-source-gap')).toBeTruthy();
    expect(screen.getByTestId('today-source-gap').querySelector('[data-testid="source-chip"]')?.textContent).toContain('components.consoleTarget.hosts.codex');
    const reading = calls.filter((call) => call.headers[WORKSPACE_REF_HEADER] === REF_A);
    // /api/rule-policy/activity is read once by the host rail and once by
    // Rule_Glance (both read per workspace, never as an all-hosts merge).
    expect(reading.map((call) => call.url).sort()).toEqual([
      '/api/approvals/apr-same', '/api/evidence-chain', '/api/ingestion/flow-status', '/api/intent?lang=en', '/api/intent?lang=zh-CN', '/api/principles/pa', '/api/principles/pa/owner-decision-view', '/api/rule-policy/activity', '/api/rule-policy/activity',
    ]);
    expect(reading.every((call) => revisionOf(call) === 'bind_aa-v1')).toBe(true);
    expect(reading.every((call) => call.headers['x-pd-scope'] === undefined)).toBe(true);
    // The queue reads are scope reads: no workspace named. (This fixture's catalog registers no evidence read across, so the rail's own chain read is refused unsent — its lines say so.)
    expect(calls.filter((call) => call.headers['x-pd-scope'] === 'all').map((call) => call.url.split('?')[0]).sort())
      .toEqual(['/api/approvals/grouped', '/api/governance/owner-decisions']);
  });

  it('keeps same-content Intent candidates separate by workspace/language and exposes a lost source', async () => {
    const calls=installFetch(call=>{
      if(call.url.startsWith('/api/intent?')){
        const lang=new URLSearchParams(call.url.split('?')[1]).get('lang');
        if(addressedTo(call)===REF_B && lang==='en') return {status:503,error:'source_timeout'};
        return {success:true,data:{ok:true,found:true,flagEnabled:true,
          contentReadiness:'configured',usableSectionCount:5,totalSectionCount:5,warnings:[],
          rulehostEscalationCandidates:[{sectionKey:'nonNegotiables',intentDocHash:'same_hash',excerpt:'same section',
            driftedCount:2,driftedVerdictIds:['v1','v2']}]}};
      }
      return script([{of:ALPHA,approvals:approvals([])},{of:BETA,approvals:approvals([])}])(call);
    });
    const result=await loadReviewData({t:translate});
    expect(result.rulehostEscalationCandidates?.map(c=>[c.source?.workspaceRef,c.lang])).toEqual([[REF_A,'zh-CN'],[REF_B,'zh-CN'],[REF_A,'en']]);
    expect(result.unavailable.some(reason=>reason.includes('beta / Intent (en)'))).toBe(true);
    await act(async()=>{mountToday()});
    const box=await screen.findByTestId('today-intent-escalation-candidates');
    const hrefs=Array.from(box.querySelectorAll('a')).map(a=>a.getAttribute('href'));
    expect(hrefs).toContain('/?workspaceRef='+REF_A+'#/intent?lang=en');
    expect(hrefs).toContain('/?workspaceRef='+REF_B+'#/intent?lang=zh-CN');
    expect(calls.filter(c=>c.url.startsWith('/api/intent?')).every(c=>[REF_A,REF_B].includes(addressedTo(c)) && c.method==='GET')).toBe(true);
  });

  it('the day\'s session keys name the workspace, so a record decided in one is not "handled" in the other', async () => {
    installFetch(script([
      { of: ALPHA, approvals: approvals([approvalGroup('pa', SAME_ID, 'alpha wording')]) },
      { of: BETA, approvals: approvals([approvalGroup('pb', SAME_ID, 'beta wording')]) },
    ]));
    await act(async () => { mountToday(); });
    const start = await screen.findByTestId('today-start');
    await act(async () => { fireEvent.click(start); });
    expect(JSON.parse(localStorage.getItem('pd.review.session') ?? 'null')).toMatchObject({
      queueIds: [`${REF_A}.a:${SAME_ID}`, `${REF_B}.a:${SAME_ID}`],
    });
  });

  it('an actual Companion click resolves to the target named before the hash, then mounts that Review card', async () => {
    const beta = { ...BETA, bindingRevision: 'bind_' + 'b'.repeat(24) };
    const alpha = { ...ALPHA, bindingRevision: 'bind_' + 'a'.repeat(24) };
    const catalog = catalogOf([alpha,beta]);
    const verifiedCatalog = { ...catalog, aggregationProtocolVersion:1, bindingRevision: 'bind_' + 'c'.repeat(24), targets: [alpha,beta].map(t => ({ ...t, ruleWorkspaceKey: 'a'.repeat(64) })) };
    applyConsoleCatalog(catalog);
    const base = 'http://127.0.0.1:3100';
    const identity = { installationId: 'inst_' + 'c'.repeat(24), instanceId: 'test-console', scopeMode: 'aggregate',
      aggregationProtocolVersion: 1, bindingRevision: verifiedCatalog.bindingRevision };
    const launch = tryParseConsoleOpenOutput(JSON.stringify({ scopeMode:identity.scopeMode, installationId:identity.installationId, instanceId:identity.instanceId, status: 'reused', port: 3100, url: base, pageUrl: base + '/?lang=en' }))!;
    const health = { success:true, data:{instance:identity} };
    const targets = { success:true, data:verifiedCatalog };
    const get: NoticeRead = async (url, headers) => {
      if (url.endsWith('/api/health')) return {body:health};
      if (url.endsWith('/api/console/targets')) return {body:targets};
      return {ref:headers?.['x-pd-workspace-ref'],revision:headers?.['x-pd-binding-revision'],
        body:{success:true,data:{total:1,stats:{pending:1},items:[{status:'pending',approvalId:SAME_ID}]}}};
    };
    const target = noticeTargets(launch,health,targets)?.find(t => t.ref === REF_B);
    if (!target) throw new Error('unverified fixture');
    const opened = await bindNoticePolling(launch,get,()=>true).open({target,kind:'approval',ids:[SAME_ID],count:1,countOnly:false});
    if (!opened) throw new Error('notice refused');
    const url = new URL(opened);
    expect(url.searchParams.get('lang')).toBe('en');
    const chosen = [alpha,beta].find(t => t.workspaceRef === url.searchParams.get('workspaceRef'));
    if (!chosen) throw new Error('no target in deep link');
    selectConsoleTarget(chosen);
    installFetch(script([
      {of:alpha,approvals:approvals([approvalGroup('pa',SAME_ID,'alpha wording')])},
      {of:beta,approvals:approvals([approvalGroup('pb',SAME_ID,'beta wording')])},
    ]));
    render(createElement(MemoryRouter,{initialEntries:[url.hash.slice(1)]},createElement(Routes,null,
      createElement(Route,{path:'/review/:id',element:createElement(ReviewPage,{})}))));
    const card = await screen.findByTestId('review-card');
    expect(card.getAttribute('data-review-id')).toBe(approvalRouteId(SAME_ID,stampOf(beta)));
    expect(screen.getByTestId('review-source').textContent).toContain('beta');
  });

  it.each([['alpha',true],['beta',false],['unknown',false]] as const)(
    'uses the source workspace owner brief flag, not startup config (%s)', async (kind, enabled) => {
      const source = kind === 'alpha' ? ALPHA : BETA;
      const calls = installFetch(call => {
        if(call.url === '/api/config/summary') {
          if(kind === 'unknown') return {status:503,error:'unreadable'};
          return {success:true,data:{version:1,source:'user_config',features:[{id:'owner_brief_generation',category:'governance',enabled:addressedTo(call)===REF_A}],runtimeProfiles:[],defaultRuntime:'default',agents:[],ui:{diagnostics:{mode:'normal'}},warnings:[]}};
        }
        if(call.url.startsWith('/api/governance/experience')) return {success:true,data:CONFIGURED_EXPERIENCE};
        return script([
          {of:ALPHA,approvals:approvals([approvalGroup('pa',SAME_ID,'alpha wording')])},
          {of:BETA,approvals:approvals([approvalGroup('pb',SAME_ID,'beta wording')])},
        ])(call);
      });
      function WorkbenchProbe(){return createElement('output',{'data-testid':'bench'},useLocation().search);}
      render(createElement(MemoryRouter,{initialEntries:[`/review/${encodeURIComponent(approvalRouteId(SAME_ID,stampOf(source)))}`]},createElement(Routes,null,
        createElement(Route,{path:'/review/:id',element:createElement(ReviewPage,{featureFlags:{owner_brief_generation:{enabled:!enabled}}})}),
        createElement(Route,{path:'/workbench',element:createElement(WorkbenchProbe)}))));
      if(enabled) expect((await screen.findByTestId('bench')).textContent).toContain(`workspaceRef=${REF_A}`);
      else expect((await screen.findByTestId('review-card')).getAttribute('data-review-id')).toBe(approvalRouteId(SAME_ID,stampOf(source)));
      expect(calls.filter(c=>c.url==='/api/config/summary').map(c=>[addressedTo(c),revisionOf(c)])).toEqual([[source.workspaceRef,source.bindingRevision]]);
    });
  it('opens the classic review within the read budget when the optional brief config hangs, ignoring a late enabled reply', async () => {
    const calls=installFetch(call=>{
      if(call.url==='/api/config/summary') return {success:true,data:{version:1,source:'user_config',features:[
        {id:'owner_brief_generation',category:'governance',enabled:true}
      ],runtimeProfiles:[],defaultRuntime:'default',agents:[],ui:{diagnostics:{mode:'normal'}},warnings:[]}};
      if(call.url.startsWith('/api/governance/experience')) return {success:true,data:CONFIGURED_EXPERIENCE};
      return script([{of:ALPHA,approvals:approvals([approvalGroup('pa',SAME_ID,'alpha wording')])}])(call);
    });
    const immediate=globalThis.fetch;
    let release!:()=>void;
    const pending=new Promise<void>(resolve=>{release=resolve;});
    let delivered=false;
    let configSignal: AbortSignal | null | undefined;
    vi.stubGlobal('fetch', vi.fn(async (input:RequestInfo|URL,init?:RequestInit)=>{
      const response=await immediate(input,init);
      // Simulate a response ignoring abort, to verify the UI's independent deadline.
      if(String(input).endsWith('/api/config/summary')) {configSignal=init?.signal;await pending;delivered=true;}
      return response;
    }));
    const key=approvalRouteId(SAME_ID,stampOf(ALPHA));
    try {
      render(createElement(MemoryRouter,{initialEntries:['/review/'+encodeURIComponent(key)]},createElement(Routes,null,
        createElement(Route,{path:'/review/:id',element:createElement(ReviewPage,{})}),
        createElement(Route,{path:'/workbench',element:createElement(Answered)}))));
      await waitFor(()=>expect(calls.some(c=>c.url==='/api/config/summary' && addressedTo(c)===REF_A)).toBe(true));
      expect(screen.getByTestId('review-loading')).toBeTruthy();
      expect((await screen.findByTestId('review-card',{}, {timeout:4300})).getAttribute('data-review-id')).toBe(key);
      expect(configSignal?.aborted).toBe(true);
      await act(async()=>{release();await pending;});
      expect(delivered).toBe(true);
      expect(screen.queryByTestId('answered')).toBeNull();
      expect(screen.getByTestId('review-card').getAttribute('data-review-id')).toBe(key);
      expect(calls.filter(c=>c.url==='/api/config/summary').map(c=>[addressedTo(c),revisionOf(c)])).toEqual([[REF_A,ALPHA.bindingRevision]]);
      expect(calls.filter(c=>c.method==='POST')).toHaveLength(0);
    } finally {release();}
  }, 8_000);

  it('ignores a late enabled response after moving to another source', async () => {
    const calls=installFetch(call=>{
      if(call.url==='/api/config/summary') return {success:true,data:{version:1,source:'user_config',features:[
        {id:'owner_brief_generation',category:'governance',enabled:addressedTo(call)===REF_A}
      ],runtimeProfiles:[],defaultRuntime:'default',agents:[],ui:{diagnostics:{mode:'normal'}},warnings:[]}};
      return script([
        {of:ALPHA,approvals:approvals([approvalGroup('pa',SAME_ID,'alpha wording')])},
        {of:BETA,approvals:approvals([approvalGroup('pb',SAME_ID,'beta wording')])},
      ])(call);
    });
    const immediate = globalThis.fetch;
    let release!:()=>void;
    const gate = new Promise<void>(resolve=>{release=resolve;});
    vi.stubGlobal('fetch', vi.fn(async (input:RequestInfo|URL,init?:RequestInit)=>{
      const response=await immediate(input,init);
      if(String(input).endsWith('/api/config/summary') && (init?.headers as Record<string,string>)[WORKSPACE_REF_HEADER]===REF_A) await gate;
      return response;
    }));
    function Surface(){
      const navigate=useNavigate();
      return createElement('div',null,createElement('button',{onClick:()=>navigate('/review/'+encodeURIComponent(approvalRouteId(SAME_ID,stampOf(BETA))))},'Go beta'),
        createElement(Routes,null,createElement(Route,{path:'/review/:id',element:createElement(ReviewPage,{})}),
          createElement(Route,{path:'/workbench',element:createElement(Answered)})));
    }
    render(createElement(MemoryRouter,{initialEntries:['/review/'+encodeURIComponent(approvalRouteId(SAME_ID,stampOf(ALPHA)))]},createElement(Surface)));
    await waitFor(()=>expect(calls.some(c=>c.url==='/api/config/summary' && addressedTo(c)===REF_A)).toBe(true));
    await act(async()=>{fireEvent.click(screen.getByText('Go beta'));});
    expect((await screen.findByTestId('review-card')).getAttribute('data-review-id')).toBe(approvalRouteId(SAME_ID,stampOf(BETA)));
    await act(async()=>{release();await gate;});
    expect(screen.queryByTestId('answered')).toBeNull();
    expect(screen.getByTestId('review-card').getAttribute('data-review-id')).toBe(approvalRouteId(SAME_ID,stampOf(BETA)));
  });
  it('approving the card of one workspace posts to that workspace — never to the one holding the same id', async () => {
    const calls = installFetch((call) => {
      // The card's own lock: one workspace's answer.
      if (call.url.startsWith('/api/governance/experience')) return { success: true, data: CONFIGURED_EXPERIENCE };
      if (call.method === 'POST') return { success: true, data: { approvalId: SAME_ID, artifactId: 'artifact-pb-apr-same', channel: 'prompt', riskLevel: 'low', status: 'approved', requestedAt: NOW } };
      return script([
        { of: ALPHA, approvals: approvals([approvalGroup('pa', SAME_ID, 'alpha wording')]) },
        { of: BETA, approvals: approvals([approvalGroup('pb', SAME_ID, 'beta wording')]) },
      ])(call);
    });
    render(createElement(MemoryRouter, { initialEntries: [`/review/${encodeURIComponent(`${REF_B}.a:${SAME_ID}`)}`] }, createElement(Routes, null,
      createElement(Route, { path: '/review/:id', element: createElement(ReviewPage, {}) }),
      createElement(Route, { path: '*', element: createElement(Answered) }))));
    const card = await screen.findByTestId('review-card');
    expect(card.getAttribute('data-review-id')).toBe(`${REF_B}.a:${SAME_ID}`);
    expect(screen.getByTestId('review-source').textContent).toContain('beta');
    // beta is an OpenClaw + WorkBuddy workspace.
    expect(screen.getByTestId('review-source').textContent).toContain('components.consoleTarget.hosts.openclaw');
    const approve = screen.getByTestId('review-approve');
    await waitFor(() => { expect(approve.hasAttribute('disabled')).toBe(false); });
    await act(async () => { fireEvent.click(approve); });
    const posts = calls.filter((call) => call.method === 'POST');
    expect(posts.length).toBeGreaterThan(0);
    expect(posts.map((call) => [call.url, addressedTo(call), revisionOf(call)])).toEqual([['/api/approvals/apr-same/approve', REF_B, 'bind_bb-v1']]);
    // … and so was the lock the card asked for before offering the button, and the card's own incident view.
    expect(calls.filter((call) => call.url.startsWith('/api/governance/experience')).map(addressedTo)).toEqual([REF_B]);
    expect(calls.filter((call) => call.url.startsWith('/api/principles/')).map(addressedTo)).toEqual([REF_B]);
    // The session records the one record, by the key that names its workspace.
    expect(readReviewSession()?.decisions.map((entry) => entry.id)).toEqual([`${REF_B}.a:${SAME_ID}`]);
  });

  it('in the one-target view the queue is that workspace\'s own', async () => {
    selectConsoleTarget(BETA);
    installFetch(script([
      { of: ALPHA, approvals: approvals([approvalGroup('pa', SAME_ID, 'alpha wording')]) },
      { of: BETA, approvals: approvals([approvalGroup('pb', SAME_ID, 'beta wording')]) },
    ]));
    const result = await loadReviewData({ t: (key: string) => key });
    expect(result.items.map((item) => [item.id, item.approval?.group.principleTitle])).toEqual([[`${REF_B}.a:${SAME_ID}`, 'beta wording']]);
  });
});

describe('reviewItemPath', () => {
  const item = (source: ItemSource | null, channel: string): ReviewItem => ({
    id: approvalRouteId(SAME_ID, source), kind: 'approval', title: 't', createdAt: NOW, source,
    approval: { group: { principleId: 'p', principleTitle: 't', status: 'pending', records: [] }, record: { id: SAME_ID, channel, status: 'pending', artifactId: 'a', createdAt: NOW } },
  });
  it('a prompt card opens in the workbench of its own workspace; a single-workspace instance links as before', () => {
    expect(reviewItemPath(item(stampOf(BETA), 'prompt'))).toBe(`/workbench?review=approval%3A${SAME_ID}&workspaceRef=${REF_B}`);
    expect(reviewItemPath(item(null, 'prompt'))).toBe(`/workbench?review=approval%3A${SAME_ID}`);
    expect(reviewItemPath(item(stampOf(BETA), 'code_tool_hook'))).toBe(`/review/${encodeURIComponent(`${REF_B}.a:${SAME_ID}`)}`);
  });
});
