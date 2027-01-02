// @vitest-environment jsdom
/**
 * The Today rail across workspaces (SPEC-PD-MULTI-HOST-GOVERNANCE-CONSOLE-001
 * §3.1.2 / §3.2 / §4.2): per host, the latest interaction, the last admitted
 * Pain, the latest progress and the evidence that rules took effect — each
 * line one workspace's own fact, read as that workspace, with the requests
 * the REAL hooks send. The two strict response parsers have their own tests
 * and are identity here; this file is about what the rail makes of answers.
 */
import zh from '../../src/ui/i18n/zh-CN.json';
import en from '../../src/ui/i18n/en.json';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createElement } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { HostActivityRail, effectLine, interactionLine, latestRecord } from '../../src/ui/pages/today/HostActivityRail.js';
import type { FlowMetricData } from '../../src/ui/api-pain-perception.js';
import type { UiRuleActivitySummary } from '../../src/ui/pages/activation/rule-activity.js';
import { impactOf, withCounts } from '../helpers/rule-activity-fixture.js';
import {
  BINDING_REVISION_HEADER,
  parseConsoleCatalog,
  SCOPE_HEADER,
  WORKSPACE_REF_HEADER,
  type ConsoleCatalog,
  type ConsoleTarget,
  type ItemSource,
} from '../../src/ui/utils/console-target.js';
import {
  applyConsoleCatalog,
  resetConsoleTargetState,
  selectConsoleTarget,
  selectHostKind,
  setConsoleScopeMode,
} from '../../src/ui/utils/console-target-store.js';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: translate, i18n: { language: 'zh-CN' } }),
}));
// The parsers are covered by their own suites; here only what the rail does with an answer matters.
vi.mock('../../src/ui/api-pain-perception.js', async (original) => ({
  ...(await original<typeof import('../../src/ui/api-pain-perception.js')>()),
  parseIngestionFlowStatus: (raw: unknown) => (raw === null || typeof raw !== 'object' ? null : raw),
}));
vi.mock('../../src/ui/pages/activation/rule-activity.js', async (original) => ({
  ...(await original<typeof import('../../src/ui/pages/activation/rule-activity.js')>()),
  parseRuleActivitySummary: (raw: unknown) => (raw === null || typeof raw !== 'object' ? null : raw),
}));

const translate = (key: string, options?: Record<string, unknown>): string => (options === undefined ? key : `${key}|${JSON.stringify(options)}`);

const REF_A = `ws_${'a'.repeat(24)}`;
const REF_B = `ws_${'b'.repeat(24)}`;
const REF_C = `ws_${'c'.repeat(24)}`;
const REF_D = `ws_${'d'.repeat(24)}`;
const NOW = '2026-12-29T03:00:00.000Z';

function target(workspaceRef: string, name: string, hostKinds: string[], overrides: Partial<ConsoleTarget> = {}): ConsoleTarget {
  return {
    workspaceRef, bindingRevision: `bind_${workspaceRef.slice(3, 5)}-v1`, hostKinds, name,
    discoveryVerdict: 'authorized', readable: true, writable: true, conflict: false, reason: null, nextAction: null, ...overrides,
  };
}
const ALPHA = target(REF_A, 'alpha', ['codex']);
const BETA = target(REF_B, 'beta', ['openclaw', 'workbuddy']);
const GAMMA = target(REF_C, 'gamma', ['codex'], { readable: false, writable: false, discoveryVerdict: 'denied', reason: 'binding_unreadable' });
const DELTA = target(REF_D, 'delta', ['codex']);

function installCatalog(targets: ConsoleTarget[]): void {
  setConsoleScopeMode('aggregate');
  const parsed = parseConsoleCatalog({
    aggregationProtocolVersion: 1, status: 'ready', sampledAt: NOW, bindingRevision: 'bind_catalog', degradedReason: null, nextAction: null,
    dispatchablePrefixes: ['/api/ingestion', '/api/rule-policy', '/api/evidence-chain'],
    allScopeReads: ['/api/evidence-chain'],
    targets,
  });
  if (parsed === null) throw new Error('fixture catalog does not parse');
  applyConsoleCatalog(parsed);
}

const stampOf = (of: ConsoleTarget): ItemSource => ({ workspaceRef: of.workspaceRef, bindingRevision: of.bindingRevision, workspaceName: of.name, workspaceHostKinds: [...of.hostKinds] });

interface Call { url: string; method: string; headers: Record<string, string> }

function installFetch(answer: (call: Call) => Record<string, unknown> | { status: number; error: string } | undefined): Call[] {
  const calls: Call[] = [];
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), 'http://127.0.0.1:3100');
    const call: Call = { url: `${url.pathname}${url.search}`, method: init?.method ?? 'GET', headers: { ...((init?.headers ?? {}) as Record<string, string>) } };
    calls.push(call);
    const reply = answer(call) ?? { status: 404, error: 'not_in_fixture' };
    const ok = !('status' in reply);
    return { ok, status: ok ? 200 : reply.status, json: async () => (ok ? reply : { error: reply.error, message: reply.error }) };
  }));
  return calls;
}

const addressedTo = (call: Call): string => call.headers[WORKSPACE_REF_HEADER] ?? '';

const metric = (partial: Partial<FlowMetricData>): FlowMetricData => ({
  value: null, status: 'unavailable', reason: null, asOf: NOW, lastVerifiedAt: null, coverageStart: null, knownLowerBound: null, ...partial,
});

const flowOf = (userTurns: Record<string, FlowMetricData>): Record<string, unknown> => ({ metrics: { userTurns } });

const evidence = (of: ConsoleTarget): Record<string, unknown> => ({ ...stampOf(of), status: 'ok', at: NOW, durationMs: 10, reason: null, message: null, nextAction: null, data: { records: [], generatedAt: NOW } });
const lost = (of: ConsoleTarget, reason: string): Record<string, unknown> => ({ ...stampOf(of), status: 'timeout', at: NOW, durationMs: 3000, reason, message: null, nextAction: null });
const chain = (sources: Record<string, unknown>[], records: Record<string, unknown>[]): Record<string, unknown> => ({
  success: true,
  data: {
    scope: 'all', asOf: NOW, hostKind: null, catalogStatus: 'ready', bindingRevision: 'bind_catalog',
    partial: sources.some((source) => source.status !== 'ok'), read: { ok: sources.filter((source) => source.status === 'ok').length, total: sources.length }, sources,
    merged: { records, total: records.length }, nextCursor: null,
  },
});
const row = (of: ConsoleTarget, host: string, state: string, observedAt: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  ...stampOf(of), id: `ev-${host}-${observedAt}`, sourceKind: 'fixture', state, summary: 'summary', hostKind: host, observedAt, ...extra,
});

const ruleActivity = (entries: unknown[], unavailable: unknown[] = []): Record<string, unknown> => ({ generatedAt: NOW, windowDays: 7, windowSince: NOW, entries, hosts: [], unavailable });

beforeEach(() => { resetConsoleTargetState(); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); resetConsoleTargetState(); });

describe('the lines of one workspace', () => {
  it('interaction: a known count, a known lower bound, none recorded, and not readable — never 0 for a number that was not read', () => {
    expect(interactionLine(metric({ value: 12, status: 'known' }), translate)).toBe('pages.today.rail.interaction|{"count":12}');
    expect(interactionLine(metric({ status: 'known', knownLowerBound: 5 }), translate)).toBe('pages.today.rail.interactionAtLeast|{"count":5}');
    expect(interactionLine(metric({ status: 'empty' }), translate)).toBe('pages.today.rail.interactionNone');
    expect(interactionLine(metric({ status: 'unavailable' }), translate)).toBe('pages.today.rail.unavailable');
    expect(interactionLine(metric({ status: 'unavailable', reason: 'db_locked' }), translate)).toBe('pages.today.rail.interactionsUnavailable');
  });

  it('explains missing schema in ordinary words in both locales', () => {
    const reason='table_missing:governance_observations';
    for (const dictionary of [zh,en]) {
      const t = (key:string) => (key.split('.').reduce((value:unknown,part)=>value && typeof value==='object' ? (value as Record<string,unknown>)[part] : undefined,dictionary) as string);
      expect(interactionLine(metric({reason}),t)).toBe(dictionary.pages.today.rail.interactionsUnavailable);
      expect(interactionLine(metric({reason}),t)).not.toContain('table_missing');
    }
  });

  it('rules in effect: the checks of the readable rules, the latest of them, and a note when other rules could not be read', () => {
    const live = (checkedCount: number, latestAt: string | null) => ({ activity: { status: 'ok', checkedCount, counts: withCounts({ followed: checkedCount }), latestAt, moments: [], impact: impactOf() } });
    const unreadable = { activity: { status: 'unavailable', reason: 'store_locked' } };
    const time = (iso: string): string => `T(${iso})`;
    expect(effectLine(ruleActivity([live(3, '2026-12-28T10:00:00.000Z'), live(4, '2026-12-27T10:00:00.000Z')]) as UiRuleActivitySummary, time, translate))
      .toBe('pages.today.rail.effect|{"count":7,"time":"T(2026-12-28T10:00:00.000Z)"}');
    expect(effectLine(ruleActivity([live(3, '2026-12-28T10:00:00.000Z'), unreadable]) as UiRuleActivitySummary, time, translate))
      .toBe('pages.today.rail.effect|{"count":3,"time":"T(2026-12-28T10:00:00.000Z)"} pages.today.rail.effectPartiallyUnread|{"count":1}');
    // Nothing readable is not "nothing happened".
    expect(effectLine(ruleActivity([unreadable]) as UiRuleActivitySummary, time, translate)).toBe('pages.today.rail.unavailable');
    expect(effectLine(ruleActivity([]) as UiRuleActivitySummary, time, translate)).toBe('pages.today.rail.effectNone');
    expect(effectLine(ruleActivity([live(0, null)]) as UiRuleActivitySummary, time, translate)).toBe('pages.today.rail.effectNone');
  });

  it('the newest record by observation time, not by position', () => {
    const older = row(ALPHA, 'codex', 'diagnosis-running', '2026-12-20T00:00:00.000Z');
    const newer = row(ALPHA, 'codex', 'owner-reviewable', '2026-12-28T00:00:00.000Z');
    expect(latestRecord([older, newer] as never[])?.id).toBe(newer.id);
    expect(latestRecord([])).toBeNull();
  });
});

describe('the rail in the all-hosts scope', () => {
  it('lists each host once with its own workspaces; every workspace fact is read as that workspace, the evidence chain once across', async () => {
    installCatalog([ALPHA, BETA, GAMMA]);
    const calls = installFetch((call) => {
      if (call.url.startsWith('/api/ingestion/flow-status')) {
        return { success: true, data: flowOf({
          codex: metric({ value: addressedTo(call) === REF_A ? 12 : 0, status: addressedTo(call) === REF_A ? 'known' : 'empty' }),
          openclaw: metric({ value: 3, status: 'known' }), workbuddy: metric({ value: 1, status: 'known' }),
        }) };
      }
      if (call.url.startsWith('/api/rule-policy/activity')) {
        return { success: true, data: ruleActivity(addressedTo(call) === REF_B
          ? [{ activity: { status: 'ok', checkedCount: 5, counts: withCounts({ followed: 5 }), latestAt: '2026-12-28T10:00:00.000Z', moments: [], impact: impactOf() } }]
          : []) };
      }
      if (call.url.startsWith('/api/evidence-chain')) {
        return chain([evidence(ALPHA), evidence(BETA)], [
          row(BETA, 'workbuddy', 'diagnosis-running', '2026-12-27T09:00:00.000Z'),
          row(ALPHA, 'codex', 'recorded-only', '2026-12-28T09:00:00.000Z'),
          row(BETA, 'openclaw', 'owner-reviewable', '2026-12-26T09:00:00.000Z', { canonicalPainId: 'pain-1' }),
        ]);
      }
      return undefined;
    });
    render(createElement(MemoryRouter, null, createElement(HostActivityRail)));
    await waitFor(() => { expect(screen.queryAllByText('pages.today.rail.checking')).toHaveLength(0); });

    // Hosts in their fixed order; the workspace of each named when more than one is bound.
    expect(screen.getAllByTestId('host-activity').map((node) => node.getAttribute('data-host'))).toEqual(['openclaw', 'codex', 'workbuddy']);
    expect(screen.getAllByTestId('host-activity-workspace').map((node) => node.getAttribute('data-workspace'))).toEqual(['beta', 'alpha', 'gamma', 'beta']);
    const block = (host: string, workspace: string): HTMLElement => {
      const section = screen.getAllByTestId('host-activity').find((node) => node.getAttribute('data-host') === host) as HTMLElement;
      const found = section.querySelector<HTMLElement>(`[data-workspace="${workspace}"]`);
      if (found === null) throw new Error(`the ${host} section does not list ${workspace}`);
      return found;
    };
    // alpha is a Codex workspace with nothing in the pipeline yet: its counts are known, its history honestly empty.
    const alpha = block('codex', 'alpha');
    expect(alpha.textContent).toContain('pages.today.rail.interaction|{"count":12}');
    expect(alpha.textContent).toContain('pages.today.rail.lastPainNone');
    expect(alpha.textContent).toContain('pages.today.rail.progressNone');
    expect(alpha.textContent).toContain('pages.today.rail.effectNone');
    expect(alpha.textContent).toContain('components.consoleTarget.hosts.codex');
    // beta binds two hosts: under each, its own interaction count and its rule activity; its Pain and progress wherever they happened.
    expect(block('openclaw', 'beta').textContent).toContain('pages.today.rail.interaction|{"count":3}');
    expect(block('workbuddy', 'beta').textContent).toContain('pages.today.rail.interaction|{"count":1}');
    for (const host of ['openclaw', 'workbuddy']) expect(block(host, 'beta').textContent).toContain('pages.today.rail.effect|{"count":5,"time":');
    expect(block('openclaw', 'beta').textContent).toMatch(/pages\.today\.rail\.lastPain\|\{"time":"/);
    expect(block('workbuddy', 'beta').textContent).toMatch(/pages\.today\.rail\.progress\|\{"stage":"/);
    // An unreadable workspace is said to be, and nothing is asked of it.
    expect(block('codex', 'gamma').textContent).toContain('components.scope.unreadableTarget|{"name":"gamma"}');
    const asked = (prefix: string): string[] => calls.filter((call) => call.url.startsWith(prefix)).map(addressedTo).sort();
    expect(asked('/api/ingestion/flow-status')).toEqual([REF_A, REF_B]);
    expect(asked('/api/rule-policy/activity')).toEqual([REF_A, REF_B]);
    expect(calls.filter((call) => call.url.startsWith('/api/ingestion') || call.url.startsWith('/api/rule-policy')).every((call) => call.headers[SCOPE_HEADER] === undefined)).toBe(true);
    expect(calls.filter((call) => call.url.startsWith('/api/ingestion')).map((call) => call.headers[BINDING_REVISION_HEADER]).sort()).toEqual(['bind_aa-v1', 'bind_bb-v1']);
    // The evidence chain is ONE read across the scope.
    const chainCalls = calls.filter((call) => call.url.startsWith('/api/evidence-chain'));
    expect(chainCalls).toHaveLength(1);
    expect(chainCalls[0]?.headers[SCOPE_HEADER]).toBe('all');
    expect(addressedTo(chainCalls[0] as Call)).toBe('');
  });

  it('keeps missing schema out of the collapsed summary and preserves it in technical details', async () => {
    const reason='table_missing:governance_observations';
    installCatalog([ALPHA]);
    installFetch(call=>{
      if (call.url.startsWith('/api/ingestion/flow-status')) return {success:true,data:flowOf({codex:metric({reason})})};
      if (call.url.startsWith('/api/evidence-chain')) return chain([evidence(ALPHA)],[]);
      if (call.url.startsWith('/api/rule-policy/activity')) return {success:true,data:ruleActivity([])};
      return undefined;
    });
    render(createElement(MemoryRouter,null,createElement(HostActivityRail)));
    const technical=await screen.findByTestId('host-interaction-technical');
    expect(technical.hasAttribute('open')).toBe(false);
    expect(technical.textContent).toContain(reason);
    const summary=screen.getByTestId('host-activity').querySelector('button');
    expect(summary?.textContent).toContain('pages.today.rail.interactionsUnavailable');
    expect(summary?.textContent).not.toContain(reason);
  });

  it('a workspace that did not answer the evidence chain says so with its reason on the lines that need it — its other lines are its own', async () => {
    installCatalog([ALPHA, BETA]);
    installFetch((call) => {
      if (call.url.startsWith('/api/ingestion/flow-status')) return { success: true, data: flowOf({ codex: metric({ value: 2, status: 'known' }), openclaw: metric({ status: 'empty' }), workbuddy: metric({ status: 'empty' }) }) };
      if (call.url.startsWith('/api/evidence-chain')) return chain([evidence(BETA), lost(ALPHA, 'source_timeout')], [row(BETA, 'workbuddy', 'owner-reviewable', '2026-12-26T09:00:00.000Z', { canonicalPainId: 'pain-1' })]);
      return undefined;
    });
    render(createElement(MemoryRouter, null, createElement(HostActivityRail)));
    const alpha = await (async () => {
      await waitFor(() => { expect(screen.getAllByTestId('host-activity-workspace').map((node) => node.getAttribute('data-workspace'))).toContain('alpha'); });
      return screen.getAllByTestId('host-activity-workspace').find((node) => node.getAttribute('data-workspace') === 'alpha') as HTMLElement;
    })();
    // Not "none admitted": not read, and why — on exactly the two lines that need the chain. The other two lines are alpha's own.
    // The label mirrors the notice's chain: the reason's own words, the status's words as their default.
    const lostText = translate('components.scope.sourceFailed', { name: 'alpha', reason: translate('components.scope.reasonCode.source_timeout', { defaultValue: translate('components.scope.reason.timeout', { defaultValue: 'source_timeout' }) }) });
    await waitFor(() => { expect([...alpha.querySelectorAll('dd')].map((node) => node.textContent)).toEqual([
      'pages.today.rail.interaction|{"count":2}',
      `pages.today.rail.notRead|${JSON.stringify({ reason: lostText })}`,
      `pages.today.rail.notRead|${JSON.stringify({ reason: lostText })}`,
      // No rule-activity answer came for alpha in this fixture: said, not shown as "none".
      'pages.today.rail.notRead|{"reason":"not_in_fixture"}',
    ]); });
  });

  it('a workspace whose own read failed says so instead of showing another workspace\'s answer', async () => {
    installCatalog([ALPHA, BETA]);
    installFetch((call) => {
      if (call.url.startsWith('/api/ingestion/flow-status')) return addressedTo(call) === REF_A ? { status: 500, error: 'workspace_unavailable' } : { success: true, data: flowOf({ openclaw: metric({ value: 3, status: 'known' }), workbuddy: metric({ status: 'empty' }), codex: metric({ status: 'empty' }) }) };
      if (call.url.startsWith('/api/evidence-chain')) return chain([evidence(ALPHA), evidence(BETA)], []);
      return undefined;
    });
    render(createElement(MemoryRouter, null, createElement(HostActivityRail)));
    await waitFor(() => { expect(screen.getAllByText('pages.today.rail.notRead|{"reason":"workspace_unavailable"}').length).toBe(1); });
    const alpha = screen.getAllByTestId('host-activity-workspace').find((node) => node.getAttribute('data-workspace') === 'alpha') as HTMLElement;
    expect(alpha.textContent).not.toContain('"count":3');
  });

  it('a host bound to several readable workspaces discloses them without summing and reflects each in its tone', async () => {
    installCatalog([ALPHA, DELTA]);
    installFetch((call) => {
      const ref = addressedTo(call);
      if (call.url.startsWith('/api/ingestion/flow-status')) {
        return { success: true, data: flowOf({
          codex: metric({ value: ref === REF_A ? 2 : 0, status: ref === REF_A ? 'known' : 'empty' }),
          openclaw: metric({ status: 'empty' }),
          workbuddy: metric({ status: 'empty' }),
        }) };
      }
      if (call.url.startsWith('/api/rule-policy/activity')) return { success: true, data: ruleActivity([]) };
      if (call.url.startsWith('/api/evidence-chain')) {
        return chain([evidence(ALPHA), evidence(DELTA)], [
          // The second, otherwise quiet workspace has something waiting for review:
          // the host's own tone must reflect it, not only the lead workspace's.
          row(DELTA, 'codex', 'owner-reviewable', '2026-12-28T09:00:00.000Z'),
        ]);
      }
      return undefined;
    });
    render(createElement(MemoryRouter, null, createElement(HostActivityRail)));
    await waitFor(() => { expect(screen.queryAllByText('pages.today.rail.checking')).toHaveLength(0); });

    expect(screen.getAllByTestId('host-activity')).toHaveLength(1);
    const host = screen.getByTestId('host-activity');
    const brief = host.querySelector('.today-host-summary-brief')?.textContent ?? '';
    expect(brief).toContain('pages.today.rail.interaction|{"count":2}');
    expect(brief).toContain('pages.today.rail.otherWorkspacesOne');
    // No cross-workspace sum or per-workspace breakdown in the one-line brief.
    expect(brief.match(/pages\.today\.rail\.interactionLabel/g)).toHaveLength(1);
    expect(host.querySelector('.today-host-dot')?.className).toContain('today-host-dot--attention');
    expect(screen.getAllByTestId('host-activity-workspace').map((node) => node.getAttribute('data-workspace'))).toEqual(['alpha', 'delta']);
  });

  it('a host tab narrows the rail to that host', async () => {
    installCatalog([ALPHA, BETA]);
    selectHostKind('codex');
    installFetch(() => undefined);
    render(createElement(MemoryRouter, null, createElement(HostActivityRail)));
    await waitFor(() => { expect(screen.getAllByTestId('host-activity')).toHaveLength(1); });
    expect(screen.getByTestId('host-activity').getAttribute('data-host')).toBe('codex');
  });

  it('keeps every host summary mounted and visible while one detail panel expands in place', async () => {
    installCatalog([ALPHA, BETA]);
    installFetch((call) => {
      if (call.url.startsWith('/api/ingestion/flow-status')) {
        return { success: true, data: flowOf({
          codex: metric({ value: addressedTo(call) === REF_A ? 12 : 0, status: addressedTo(call) === REF_A ? 'known' : 'empty' }),
          openclaw: metric({ value: 3, status: 'known' }),
          workbuddy: metric({ value: 1, status: 'known' }),
        }) };
      }
      if (call.url.startsWith('/api/rule-policy/activity')) return { success: true, data: ruleActivity([]) };
      if (call.url.startsWith('/api/evidence-chain')) return chain([evidence(ALPHA), evidence(BETA)], []);
      return undefined;
    });
    const { container } = render(createElement(MemoryRouter, null, createElement(HostActivityRail)));
    await waitFor(() => { expect(screen.queryAllByText('pages.today.rail.checking')).toHaveLength(0); });

    const nodes = screen.getAllByTestId('host-activity');
    expect(nodes.map((node) => node.getAttribute('data-host'))).toEqual(['openclaw', 'codex', 'workbuddy']);
    const buttons = nodes.map((node) => node.querySelector('button') as HTMLButtonElement);
    expect(buttons.every((button) => button.getAttribute('aria-expanded') === 'false')).toBe(true);
    expect(buttons.every((button) => !button.hasAttribute('hidden') && button.closest('[hidden]') === null)).toBe(true);
    expect(nodes.every((node) => !node.textContent?.includes('运行平稳'))).toBe(true);

    // Collapsed panels are still in the DOM with all four facts readable.
    const codexPanel = container.querySelector<HTMLElement>('#today-host-detail-codex') as HTMLElement;
    expect(codexPanel.hidden).toBe(true);
    expect(codexPanel.querySelectorAll('dd')).toHaveLength(4);
    expect(codexPanel.textContent).toContain('pages.today.rail.interaction|{"count":12}');

    fireEvent.click(buttons[1] as HTMLButtonElement);
    expect(buttons[1]?.getAttribute('aria-expanded')).toBe('true');
    expect(codexPanel.hidden).toBe(false);
    expect(codexPanel.hasAttribute('hidden')).toBe(false);
    // The other two host summaries remain on screen (still mounted, still closed).
    expect(buttons[0]?.getAttribute('aria-expanded')).toBe('false');
    expect(buttons[2]?.getAttribute('aria-expanded')).toBe('false');
    expect(buttons[0]?.closest('[hidden]')).toBeNull();
    expect(buttons[2]?.closest('[hidden]')).toBeNull();
    expect(screen.getAllByTestId('host-activity')).toHaveLength(3);

    fireEvent.click(buttons[1] as HTMLButtonElement);
    expect(buttons[1]?.getAttribute('aria-expanded')).toBe('false');
    expect(codexPanel.hidden).toBe(true);
  });
});

describe('the rail in the one-target view and on a single-workspace instance', () => {
  it('the one-target view reads that workspace alone, each read addressed to it', async () => {
    installCatalog([ALPHA, BETA]);
    selectConsoleTarget(ALPHA);
    const calls = installFetch((call) => {
      if (call.url.startsWith('/api/ingestion/flow-status')) return { success: true, data: flowOf({ codex: metric({ value: 9, status: 'known' }), openclaw: metric({ status: 'empty' }), workbuddy: metric({ status: 'empty' }) }) };
      if (call.url.startsWith('/api/evidence-chain')) return { success: true, data: { records: [], generatedAt: NOW } };
      return undefined;
    });
    render(createElement(MemoryRouter, null, createElement(HostActivityRail)));
    await waitFor(() => { expect(screen.getByTestId('host-activity-workspace').textContent).toContain('pages.today.rail.interaction|{"count":9}'); });
    expect(screen.getAllByTestId('host-activity').map((node) => node.getAttribute('data-host'))).toEqual(['codex']);
    expect(screen.getByTestId('host-activity-rail').textContent).toContain('pages.today.rail.sourcesCountOne');
    expect(calls.filter((call) => call.url.startsWith('/api/evidence-chain')).map(addressedTo)).toEqual([REF_A]);
    expect(calls.every((call) => call.headers[SCOPE_HEADER] === undefined)).toBe(true);
  });

  it('a single-workspace instance has no rail', () => {
    setConsoleScopeMode('single');
    const { container } = render(createElement(MemoryRouter, null, createElement(HostActivityRail)));
    expect(container.textContent).toBe('');
  });
});
