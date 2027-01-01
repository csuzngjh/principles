// @vitest-environment jsdom
/**
 * 「今天」 editorial fusion contract (2026-12-31):
 * - the plate and its thought stay on Today in EVERY scope, alongside the
 *   real multi-host rail (not an either/or swap);
 * - the rail's three host summaries are mounted together and expand in place
 *   without removing the collapsed detail text from the DOM;
 * - only verified, real data is rendered — no prototype sample sentences, no
 *   invented hosts, no proposal when the source failed verification.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createElement } from 'react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { fullMaterialsPath } from '../../src/ui/pages/reflection/JudgmentSheet.js';
import { DAILY_THOUGHTS, getDailyThoughtIndex } from '../../src/ui/data/daily-thoughts.js';
import { localDateKey } from '../../src/ui/pages/review/review-session.js';
import { splitByClause } from '../../src/ui/pages/today/TodayReading.js';
import {
  applyConsoleCatalog,
  resetConsoleTargetState,
  setConsoleScopeMode,
} from '../../src/ui/utils/console-target-store.js';
import {
  parseConsoleCatalog,
  type ConsoleCatalog,
  type ConsoleTarget,
  type ItemSource,
} from '../../src/ui/utils/console-target.js';

const api = vi.hoisted(() => ({
  fetchOwnerDecisions: vi.fn(), fetchApprovalsGrouped: vi.fn(), fetchGovernanceExperience: vi.fn(),
  fetchEvidenceChain: vi.fn(), fetchApprovalReview: vi.fn(), fetchPrincipleDetail: vi.fn(),
  fetchOwnerDecisionView: vi.fn(), fetchAssistantTurn: vi.fn(), fetchPainPerceptionConfig: vi.fn(),
  fetchAllActivations: vi.fn(), fetchApprovalBrief: vi.fn(),
  fetchIntentSummary: vi.fn(), escalateIntentToRulehost: vi.fn(),
  approveApproval: vi.fn(), rejectApproval: vi.fn(), editApproval: vi.fn(),
  fetchRuleActivitySummary: vi.fn(),
}));
vi.mock('../../src/ui/api.js', () => api);

const translate = (key: string, options?: Record<string, unknown>): string => {
  if (options === undefined) return key;
  if (options.defaultValue !== undefined) return String(options.defaultValue);
  return `${key}|${JSON.stringify(options)}`;
};
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: translate, i18n: { language: 'zh-CN', resolvedLanguage: 'zh-CN' } }),
}));

// The parsers are covered by their own suites; here the rail's real hooks and
// rendering are what matters, with the fixture answers passed through.
vi.mock('../../src/ui/api-pain-perception.js', async (original) => ({
  ...(await original<typeof import('../../src/ui/api-pain-perception.js')>()),
  parseIngestionFlowStatus: (raw: unknown) => (raw === null || typeof raw !== 'object' ? null : raw),
}));
vi.mock('../../src/ui/pages/activation/rule-activity.js', async (original) => ({
  ...(await original<typeof import('../../src/ui/pages/activation/rule-activity.js')>()),
  parseRuleActivitySummary: (raw: unknown) => (raw === null || typeof raw !== 'object' ? null : raw),
}));

import { TodayPage } from '../../src/ui/pages/today/TodayPage.js';
import { impactOf, withCounts } from '../helpers/rule-activity-fixture.js';

const NOW = '2026-12-29T03:00:00.000Z';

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

function target(workspaceRef: string, name: string, hostKinds: string[]): ConsoleTarget {
  return {
    workspaceRef, bindingRevision: `bind_${workspaceRef.slice(3, 5)}-v1`, hostKinds, name,
    discoveryVerdict: 'authorized', readable: true, writable: true, conflict: false, reason: null, nextAction: null,
  };
}
const CODEX = target(`ws_${'a'.repeat(24)}`, 'alpha', ['codex']);
const WORKBUDDY = target(`ws_${'b'.repeat(24)}`, 'beta', ['workbuddy']);
const OPENCLAW = target(`ws_${'c'.repeat(24)}`, 'gamma', ['openclaw']);

function installCatalog(targets: ConsoleTarget[]): void {
  setConsoleScopeMode('aggregate');
  const parsed = parseConsoleCatalog({
    aggregationProtocolVersion: 1, status: 'ready', sampledAt: NOW, bindingRevision: 'bind_catalog',
    degradedReason: null, nextAction: null,
    dispatchablePrefixes: ['/api/governance', '/api/approvals', '/api/ingestion', '/api/rule-policy', '/api/evidence-chain'],
    allScopeReads: ['/api/governance/owner-decisions', '/api/approvals/grouped', '/api/evidence-chain'],
    targets,
  });
  if (parsed === null) throw new Error('fixture catalog does not parse');
  applyConsoleCatalog(parsed);
}

const stampOf = (of: ConsoleTarget): ItemSource => ({
  workspaceRef: of.workspaceRef, bindingRevision: of.bindingRevision,
  workspaceName: of.name, workspaceHostKinds: [...of.hostKinds],
});

const metric = (value: number) => ({
  value, status: 'known', reason: null, asOf: NOW, lastVerifiedAt: null, coverageStart: null, knownLowerBound: null,
});

function installRailFetch(targets: readonly ConsoleTarget[]): void {
  const readable = targets.filter((of) => of.readable);
  const primary = readable.find((of) => of.hostKinds.includes('codex')) ?? readable[0];
  const okSource = (of: ConsoleTarget, data: unknown) => ({
    ...stampOf(of), status: 'ok', at: NOW, durationMs: 10, reason: null, message: null, nextAction: null, data,
  });
  const mergedEnvelope = (route: 'decisions' | 'approvals') => {
    const sources = targets.map((of) => okSource(of, route === 'approvals'
      ? {
        generatedAt: NOW,
        groups: of === primary ? [{
          principleId: 'principle-last', principleTitle: 'Proposed draft', status: 'pending', candidateDescription: 'candidate',
          records: [{ id: 'last', channel: 'prompt', status: 'pending', artifactId: 'artifact-last', createdAt: new Date(Date.now() + 2000).toISOString() }],
        }, {
          principleId: 'principle-first', principleTitle: 'Proposed draft', status: 'pending', candidateDescription: 'candidate',
          records: [{ id: 'first', channel: 'prompt', status: 'pending', artifactId: 'artifact-first', createdAt: new Date().toISOString() }],
        }] : [],
      }
      : { items: [], total: 0, generatedAt: NOW, readIssues: [] }));
    return {
      scope: 'all', asOf: NOW, hostKind: null, catalogStatus: 'ready', bindingRevision: 'bind_catalog',
      partial: false, read: { ok: sources.length, total: sources.length }, sources,
      merged: { items: [], total: 0 }, nextCursor: null,
    };
  };
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(String(input), 'http://127.0.0.1:3100');
    const reply = (data: unknown) => ({ ok: true, status: 200, json: async () => ({ success: true, data }) });
    if (url.pathname === '/api/governance/owner-decisions') return reply(mergedEnvelope('decisions'));
    if (url.pathname === '/api/approvals/grouped') return reply(mergedEnvelope('approvals'));
    if (url.pathname === '/api/ingestion/flow-status') {
      return reply({ metrics: { userTurns: {
        codex: metric(12), workbuddy: metric(7), openclaw: metric(3),
      } } });
    }
    if (url.pathname === '/api/rule-policy/activity') {
      return reply({ generatedAt: NOW, windowDays: 7, windowSince: NOW, entries: [], hosts: [], unavailable: [] });
    }
    if (url.pathname === '/api/evidence-chain') {
      const sources = targets.map((of) => ({ ...stampOf(of), status: 'ok', at: NOW, durationMs: 10, reason: null, message: null, nextAction: null, data: { records: [], generatedAt: NOW } }));
      return reply({
        scope: 'all', asOf: NOW, hostKind: null, catalogStatus: 'ready', bindingRevision: 'bind_catalog',
        partial: false, read: { ok: sources.length, total: sources.length }, sources,
        merged: { records: [], total: 0 }, nextCursor: null,
      });
    }
    return { ok: false, status: 404, json: async () => ({ error: 'not_in_fixture', message: 'not_in_fixture' }) };
  }));
}

async function renderToday() {
  await act(async () => {
    render(createElement(MemoryRouter, null, createElement(Routes, null,
      createElement(Route, { path: '/', element: createElement(TodayPage) }),
      createElement(Route, { path: '/workbench', element: createElement('div', { 'data-testid': 'workbench-route' }) }),
      createElement(Route, { path: '/review/:id', element: createElement('div', { 'data-testid': 'review-route' }) }))));
  });
}

/** No ancestor hides the element and it carries no inline display:none. */
function assertInVisibleTree(el: Element): void {
  let node: Element | null = el;
  while (node !== null) {
    expect(node.hasAttribute('hidden'), `${node.tagName} unexpectedly has hidden`).toBe(false);
    expect((node as HTMLElement).style?.display, `${node.tagName} inline display`).not.toBe('none');
    node = node.parentElement;
  }
}

beforeEach(() => {
  vi.resetAllMocks();
  resetConsoleTargetState();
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
  api.fetchRuleActivitySummary.mockResolvedValue({ success: false });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  resetConsoleTargetState();
});

describe('Today editorial fusion: plate and rail coexist', () => {
  it('keeps the real plate + quote in aggregate scope alongside the rail, and renders today’s own thought', async () => {
    installCatalog([OPENCLAW, CODEX, WORKBUDDY]);
    installRailFetch([OPENCLAW, CODEX, WORKBUDDY]);
    await renderToday();

    const incident = await screen.findByTestId('today-incident');
    expect(incident.querySelector('.today-reading-quote')?.textContent).toBe('Original words first');
    // Verified proposal from the mocked approved material — real data, not a prototype line.
    expect(await screen.findByText('Proposal first')).toBeTruthy();
    expect(screen.queryByText('Proposal last')).toBeNull();
    expect(screen.getByTestId('today-start')).toBeTruthy();
    expect(screen.getByText('pages.today.activePrinciples').closest('a')?.getAttribute('href')).toBe('/activation');
    // One workbench entrance on the page: the footer link; the action row's
    // secondary action points at the active principles instead of repeating it.
    expect(screen.getAllByText('pages.today.workbench')).toHaveLength(1);

    // Illustration and thought are present, visible and in the DOM in aggregate scope.
    const rail = await screen.findByTestId('host-activity-rail');
    expect(rail).toBeTruthy();
    expect(rail.textContent).toContain('pages.today.rail.sourcesCount|{"count":3}');
    const img = document.querySelector<HTMLImageElement>('img.today-artwork-image');
    expect(img).not.toBeNull();
    expect(img?.getAttribute('src')).toMatch(/^\/assets\/today-art-/);
    expect(img?.getAttribute('decoding')).toBe('async');
    assertInVisibleTree(img as Element);
    const quote = document.querySelector('.today-artwork-quote');
    expect(quote).not.toBeNull();
    assertInVisibleTree(quote as Element);
    // The thought comes from the real date-indexed DAILY_THOUGHTS library.
    const expected = DAILY_THOUGHTS[getDailyThoughtIndex(DAILY_THOUGHTS, localDateKey())]!;
    expect(quote?.textContent).toBe(expected.zh.quote);
    expect(img?.getAttribute('src')).toBe(`/assets/today-art-${(getDailyThoughtIndex(DAILY_THOUGHTS, localDateKey()) % 4) + 1}.webp`);
    // Footnote is collapsed by default and opens as a controlled note.
    const thoughtButtons = [...document.querySelectorAll<HTMLButtonElement>('.today-artwork-tools button')];
    expect(thoughtButtons).toHaveLength(2);
    expect(thoughtButtons[1]?.getAttribute('aria-expanded')).toBe('false');
    expect(document.querySelector('.today-artwork-note-text')).toBeNull();
    fireEvent.click(thoughtButtons[1] as HTMLButtonElement);
    expect(thoughtButtons[1]?.getAttribute('aria-expanded')).toBe('true');
    expect(document.querySelector('.today-artwork-note-text')?.textContent).toBe(expected.zh.note);
    // No prototype eyebrow node.
    expect(document.querySelector('.today-artwork-caption')?.textContent).not.toContain('pages.focus.dailyThought.eyebrow');
  });

  it('shows all three host summaries together by default and expands one panel below without pushing summaries away', async () => {
    installCatalog([OPENCLAW, CODEX, WORKBUDDY]);
    installRailFetch([OPENCLAW, CODEX, WORKBUDDY]);
    await renderToday();
    await waitFor(() => { expect(screen.queryAllByText('pages.today.rail.checking')).toHaveLength(0); });

    const nodes = screen.getAllByTestId('host-activity');
    expect(nodes.map((node) => node.getAttribute('data-host'))).toEqual(['openclaw', 'codex', 'workbuddy']);
    const buttons = nodes.map((node) => node.querySelector<HTMLButtonElement>('.today-host-summary-btn') as HTMLButtonElement);
    buttons.forEach((button) => {
      expect(button.getAttribute('aria-expanded')).toBe('false');
      assertInVisibleTree(button);
      expect(button.textContent).not.toContain('运行平稳');
    });

    for (const host of ['openclaw', 'codex', 'workbuddy']) {
      const panel = document.querySelector<HTMLElement>(`#today-host-detail-${host}`);
      expect(panel).not.toBeNull();
      expect(panel?.hidden).toBe(true);
      // Collapsed details stay in the DOM so the real four facts are readable.
      expect(panel?.querySelectorAll('dd')).toHaveLength(4);
      expect(panel?.textContent).not.toContain('运行平稳');
    }

    const codexButton = buttons[1] as HTMLButtonElement;
    fireEvent.click(codexButton);
    expect(codexButton.getAttribute('aria-expanded')).toBe('true');
    const codexPanel = document.querySelector<HTMLElement>('#today-host-detail-codex');
    expect(codexPanel?.hidden).toBe(false);
    expect(codexPanel?.hasAttribute('hidden')).toBe(false);
    expect(codexPanel?.querySelectorAll('dd')).toHaveLength(4);
    expect(codexPanel?.textContent).toContain('12');
    // The other two summaries stay visible and closed.
    expect(buttons[0]?.getAttribute('aria-expanded')).toBe('false');
    expect(buttons[2]?.getAttribute('aria-expanded')).toBe('false');
    assertInVisibleTree(buttons[0] as Element);
    assertInVisibleTree(buttons[1] as Element);
    assertInVisibleTree(buttons[2] as Element);

    // A second click on the same summary collapses it; opening another swaps panels.
    fireEvent.click(codexButton);
    expect(codexButton.getAttribute('aria-expanded')).toBe('false');
    expect(codexPanel?.hidden).toBe(true);
    fireEvent.click(buttons[2] as HTMLButtonElement);
    expect(buttons[2]?.getAttribute('aria-expanded')).toBe('true');
    expect(document.querySelector<HTMLElement>('#today-host-detail-workbuddy')?.hidden).toBe(false);
    expect(codexPanel?.hidden).toBe(true);
  });

  it('a single-host aggregate binding shows only that host — never invented Codex/OpenClaw rows', async () => {
    installCatalog([WORKBUDDY]);
    installRailFetch([WORKBUDDY]);
    await renderToday();
    const rail = await screen.findByTestId('host-activity-rail');
    await waitFor(() => { expect(screen.queryAllByText('pages.today.rail.checking')).toHaveLength(0); });
    expect([...rail.querySelectorAll('[data-testid="host-activity"]')].map((node) => node.getAttribute('data-host'))).toEqual(['workbuddy']);
    expect(rail.textContent).not.toContain('openclaw');
    expect(rail.textContent).not.toContain('codex');
    expect(rail.textContent).toContain('pages.today.rail.sourcesCountOne');
    // The plate is still there regardless of how many hosts are bound.
    expect(document.querySelector('img.today-artwork-image')).not.toBeNull();
  });

  it('a single-workspace instance shows the plate but no empty host strip and no fabricated hosts', async () => {
    setConsoleScopeMode('single');
    api.fetchApprovalsGrouped.mockResolvedValue(ok({ groups: [] }));
    await renderToday();
    await screen.findByTestId('today-empty');
    expect(screen.queryByTestId('host-activity-rail')).toBeNull();
    expect(screen.queryAllByTestId('host-activity')).toHaveLength(0);
    expect(document.body.textContent).not.toContain('OpenClaw');
    expect(document.body.textContent).not.toContain('Codex');
    expect(document.querySelector('img.today-artwork-image')).not.toBeNull();
  });
});

describe('Today honesty: real remaining counts per item', () => {
  it('counts leftover items behind the opening card without counting the card itself', async () => {
    api.fetchApprovalsGrouped.mockResolvedValue(ok({
      groups: [group('old-b', -2 * 86_400_000), group('old-a', -3 * 86_400_000)],
    }));
    api.fetchEvidenceChain.mockResolvedValue(ok({ records: [episode('old-b'), episode('old-a')] }));
    await renderToday();
    await screen.findByTestId('today-incident');
    const progress = document.querySelector('.slip-progress')?.textContent ?? '';
    expect(progress).toContain('pages.today.remainingAfter|{"count":1}');
    expect(progress).toContain('pages.today.leftoverBehind|{"count":1}');
    expect(progress).not.toContain('"count":2');
    cleanup();

    api.fetchApprovalsGrouped.mockResolvedValue(ok({ groups: [group('only', -3 * 86_400_000)] }));
    api.fetchEvidenceChain.mockResolvedValue(ok({ records: [episode('only')] }));
    await renderToday();
    await screen.findByTestId('today-incident');
    const single = document.querySelector('.slip-progress')?.textContent ?? '';
    expect(single).toContain('pages.today.remainingLast');
    expect(single).not.toContain('pages.today.leftoverBehind');
  });
});

describe('Today honesty: no prototype sample sentences, no invented proposal', () => {
  it('workbench-only state renders the real fact title/body and links to fullMaterialsPath', async () => {
    api.fetchApprovalsGrouped.mockResolvedValue(ok({ groups: [] }));
    api.fetchOwnerDecisions.mockResolvedValue(ok({ items: [{ kind: 'rulecode_decision' }], readIssues: [] }));
    await renderToday();
    const section = await screen.findByTestId('today-workbench-only');
    expect(section.textContent).toContain('pages.today.workbenchOnlyTitle');
    expect(section.textContent).toContain('pages.today.workbenchOnlyBody');
    expect(section.textContent).not.toContain('规则上线前的最后确认');
    expect(section.textContent).not.toContain('从第一条开始看');
    expect(section.textContent).not.toContain('第 1 条');
    const link = section.querySelector('a');
    expect(link?.getAttribute('href')).toBe(fullMaterialsPath());
    expect(screen.queryByTestId('today-incident')).toBeNull();
    expect(section.querySelector('.manuscript-slip')).toBeNull();
    expect(api.fetchEvidenceChain).not.toHaveBeenCalled();
  });

  it('a technical source shows the honest gap and never renders a fabricated proposal slip', async () => {
    const bare = episode('first');
    bare.correctionEvidence.text = '/packages/pd-console/src/ui/App.tsx';
    api.fetchEvidenceChain.mockResolvedValue(ok({ records: [bare] }));
    await renderToday();
    const gap = await screen.findByTestId('today-source-gap');
    expect(gap.textContent).toContain('pages.today.technicalSource');
    expect(document.querySelector('.manuscript-slip')).toBeNull();
    expect(screen.queryByText('Proposal first')).toBeNull();
  });

  it('a failed version verification keeps the gap state and shows no proposal', async () => {
    api.fetchOwnerDecisionView.mockResolvedValue(ok(null));
    await renderToday();
    await screen.findByTestId('today-source-gap');
    expect(document.querySelector('.manuscript-slip')).toBeNull();
    expect(screen.queryByText('Proposal first')).toBeNull();
    expect(screen.queryByTestId('today-incident')).toBeNull();
  });

  it('keeps the restricted-rule safety reminder and its links visible in the colophon', async () => {
    const restrictedCounts = withCounts({ unexecutable: 59, not_triggered: 55, undecidable: 32 });
    api.fetchRuleActivitySummary.mockResolvedValue({
      success: true,
      data: {
        generatedAt: NOW, windowDays: 7, windowSince: NOW, hosts: [], unavailable: [],
        entries: [{
          activationId: 'act-x', ruleId: 'rule-x', ruleLineageId: 'lineage-x', mode: 'live',
          title: '规则 x', summary: '摘要',
          enforcement: { start: 'block', escalateAfterReminders: null, waiverQuota: 0 },
          runningState: { state: 'running' },
          activity: {
            status: 'ok', checkedCount: 146, counts: restrictedCounts, latestAt: null, moments: [],
            impact: impactOf({
              hosts: ['openclaw'], evaluationPoint: 'turn_end', configuredStart: 'block',
              restriction: { reason: 'incompatible_enforcement', allowedStarts: ['observe', 'pushback'] },
              counts: restrictedCounts,
            }),
          },
        }],
      },
    });
    api.fetchApprovalsGrouped.mockResolvedValue(ok({ groups: [] }));
    await renderToday();
    await screen.findByTestId('today-empty');
    const restricted = await screen.findByTestId('rule-glance-restricted');
    const review = screen.getByTestId('rule-glance-review-enforcement');
    const verdicts = screen.getByTestId('rule-glance-view-verdicts');
    assertInVisibleTree(restricted);
    assertInVisibleTree(review);
    assertInVisibleTree(verdicts);
    expect(review.getAttribute('href')).toMatch(/^\/activation\?activationId=/);
    expect(verdicts.getAttribute('href')).toBe('/activation#rule-overview');
    assertInVisibleTree(screen.getByTestId('rule-glance-link'));
  });
});

describe('splitByClause', () => {
  it('splits at punctuation without losing or changing a single character', () => {
    const input = '你怎么没问我就把公共模块拆了？下次大改之前先告诉我动哪些地方。';
    const clauses = splitByClause(input);
    expect(clauses).toEqual(['你怎么没问我就把公共模块拆了？', '下次大改之前先告诉我动哪些地方。']);
    expect(clauses.join('')).toBe(input);
  });

  it('keeps an over-long phrase in one segment (CSS wraps inside it) and preserves exact text', () => {
    const long = '甲'.repeat(400) + '，' + '乙'.repeat(150) + '！';
    const clauses = splitByClause(long);
    expect(clauses).toEqual(['甲'.repeat(400) + '，', '乙'.repeat(150) + '！']);
    expect(clauses.join('')).toBe(long);
  });

  it('handles punctuation-only, empty and English input losslessly', () => {
    for (const input of ['', '。', 'Stay hungry. Stay foolish.', 'No punctuation here']) {
      expect(splitByClause(input).join('')).toBe(input);
    }
    expect(splitByClause('Stay hungry. Stay foolish.')).toEqual(['Stay hungry.', ' Stay foolish.']);
  });

  it('never drops consecutive or leading punctuation', () => {
    const cases = [
      ['你怎么?! 真的吗？', ['你怎么?!', ' 真的吗？']],
      ['a...b', ['a...', 'b']],
      ['等等！！真的', ['等等！！', '真的']],
      ['...', ['...']],
      ['，开头的标点', ['，', '开头的标点']],
    ];
    for (const [input, expected] of cases) {
      expect(splitByClause(input)).toEqual(expected);
      expect(splitByClause(input).join('')).toBe(input);
    }
  });
});
