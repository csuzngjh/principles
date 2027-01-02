// @vitest-environment jsdom
/**
 * 采集健康 and 设置 inside the all-hosts scope
 * (SPEC-PD-MULTI-HOST-GOVERNANCE-CONSOLE-001 §3.1.6 / §3.1.7 / §3.2 / §4.2):
 * the REAL pages against a stubbed `fetch`. 采集健康 in the all-hosts scope is
 * one card per workspace — each workspace's three-host health asked of it
 * alone — and opens one workspace's full page; 设置 views one workspace, says
 * which one and which hosts share it, and its workspace reads reach that one.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createElement, type ReactNode } from 'react';
import { Link, MemoryRouter, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import { WorkspaceLink } from '../../src/ui/components/scope/workspace-link.js';
import { ReflectionPage } from '../../src/ui/pages/reflection/ReflectionPage.js';
import { reflectionReviewTarget } from '../../src/ui/pages/focus/reflection-review.js';
import { formatDate } from '../../src/ui/utils/format-date.js';
import { IngestionStatusPage } from '../../src/ui/pages/ingestion-status/IngestionStatusPage.js';
import { SettingsPage, SettingsTargetPage } from '../../src/ui/pages/settings/SettingsPage.js';
import { RequiresTarget } from '../../src/ui/components/scope/requires-target.js';
import {
  BINDING_REVISION_HEADER,
  parseConsoleCatalog,
  SCOPE_HEADER,
  WORKSPACE_REF_HEADER,
  type ConsoleCatalog,
  type ConsoleTarget,
} from '../../src/ui/utils/console-target.js';
import { applyConsoleCatalog, resetConsoleTargetState, selectHostKind, setConsoleScopeMode } from '../../src/ui/utils/console-target-store.js';

vi.mock('react-i18next', async (original) => ({
  ...(await original<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: translate, i18n: { language: 'zh-CN' } }),
}));
vi.mock('sonner', () => ({ toast: Object.assign(vi.fn(), { error: vi.fn(), info: vi.fn(), success: vi.fn() }) }));

const translate = (key: string, options?: Record<string, unknown>): string => (options === undefined ? key : `${key}|${JSON.stringify(options)}`);

const REF_A = `ws_${'a'.repeat(24)}`;
const REF_B = `ws_${'b'.repeat(24)}`;
const NOW = '2026-12-29T03:00:00.000Z';

function target(workspaceRef: string, name: string, hostKinds: string[]): ConsoleTarget {
  return {
    workspaceRef, bindingRevision: `bind_${workspaceRef.slice(3, 5)}-v1`, hostKinds, name,
    discoveryVerdict: 'authorized', readable: true, writable: true, conflict: false, reason: null, nextAction: null,
  };
}
const ALPHA = target(REF_A, 'alpha', ['codex']);
/** Shared by two hosts. */
const BETA = target(REF_B, 'beta', ['openclaw', 'workbuddy']);

function installCatalog(targets: ConsoleTarget[] = [ALPHA, BETA]): ConsoleCatalog {
  const parsed = parseConsoleCatalog({
    aggregationProtocolVersion: 1, status: 'ready', sampledAt: NOW, bindingRevision: 'bind_catalog', degradedReason: null, nextAction: null,
    dispatchablePrefixes: ['/api/health/ingestion', '/api/ingestion/dataset-health', '/api/config', '/api/principles'],
    allScopeReads: [],
    targets,
  });
  if (parsed === null) throw new Error('fixture catalog does not parse');
  return parsed;
}

interface Call { url: string; method: string; headers: Record<string, string>; body: unknown }

function installFetch(answer: (call: Call) => Record<string, unknown> | undefined): Call[] {
  const calls: Call[] = [];
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), 'http://127.0.0.1:3100');
    const call: Call = { url: `${url.pathname}${url.search}`, method: init?.method ?? 'GET', headers: { ...((init?.headers ?? {}) as Record<string, string>) }, body: init?.body };
    calls.push(call);
    const reply = answer(call) ?? { success: false, error: 'not_in_fixture' };
    const ok = reply.success === true;
    return { ok, status: ok ? 200 : 500, json: async () => (ok ? reply : { error: reply.error, message: reply.error }) };
  }));
  return calls;
}

const monitored = (ingestionState: 'ENABLED' | 'DISABLED' | 'UNKNOWN', lastSuccessAt: string | null): Record<string, unknown> => ({
  status: 'monitored',
  hostFlag: { state: 'ENABLED', source: 'fixture' },
  ingestionFlag: { state: ingestionState, source: 'fixture' },
  consent: { state: 'granted' },
  checkpoints: {
    total: 1, incompleteTailCount: 0, lagUndetectable: false, truncated: false,
    sessions: [{ rolloutIdentity: 'rollout-1', byteOffset: 10, lagBytes: 0, incompleteTail: false, lastDegradationReason: null, updatedAt: NOW }],
    lastDegradation: null, lastSuccessAt, checkpointOffset: 10, lagBytes: 0,
  },
  liveOnly: { sessions: [], truncated: false },
});
const notWired = { status: 'not_wired', reason: 'transcript_dir_not_found', nextAction: 'check_the_transcript_directory' };
const health = (ingestion: Record<string, unknown>): Record<string, unknown> => ({ success: true, data: { status: 'ok', snapshot: { generatedAt: NOW, workspace: 'w', ingestion } } });
/** Alpha collects on two hosts; beta collects on one and has one not wired. */
const HEALTH_ALPHA = health({ codex: monitored('ENABLED', '2026-12-29T02:00:00.000Z'), workbuddy: monitored('DISABLED', null), openclaw: notWired });
const HEALTH_BETA = health({ codex: notWired, workbuddy: monitored('ENABLED', '2026-12-29T02:30:00.000Z'), openclaw: monitored('UNKNOWN', null) });

function LocationProbe(): ReactNode {
  const location = useLocation();
  return createElement('output', { 'data-testid': 'location' }, `${location.pathname}${location.search}`);
}

function mount(at: string, element: ReactNode, path = '/ingestion-status'): void {
  render(createElement(MemoryRouter, { initialEntries: [at] },
    createElement(LocationProbe),
    createElement(Routes, null, createElement(Route, { path, element }))));
}

const scopeOf = (call: Call | undefined): string | undefined => call?.headers[SCOPE_HEADER];
const addressedTo = (call: Call | undefined): string => call?.headers[WORKSPACE_REF_HEADER] ?? '';
const cardOf = (workspaceRef: string): HTMLElement => document.querySelector(`[data-testid="ingestion-workspace"][data-workspace="${workspaceRef}"]`) as HTMLElement;

beforeEach(() => {
  setConsoleScopeMode('aggregate');
  applyConsoleCatalog(installCatalog());
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  resetConsoleTargetState();
});

describe('采集健康 across workspaces', () => {
  it('one card per workspace, each that workspace\'s own three-host health, asked of it alone', async () => {
    const calls = installFetch((call) => (call.url === '/api/health/ingestion'
      ? (addressedTo(call) === REF_A ? HEALTH_ALPHA : addressedTo(call) === REF_B ? HEALTH_BETA : undefined)
      : undefined));
    await act(async () => { mount('/ingestion-status', createElement(IngestionStatusPage)); });
    await waitFor(() => { expect(document.querySelectorAll('[data-testid="ingestion-workspace"]')).toHaveLength(2); });
    // Asked of each workspace on its own, by name and revision — never across.
    const reads = calls.filter((call) => call.url === '/api/health/ingestion');
    expect(reads.map((call) => [addressedTo(call), call.headers[BINDING_REVISION_HEADER], scopeOf(call)])).toEqual([[REF_A, 'bind_aa-v1', undefined], [REF_B, 'bind_bb-v1', undefined]]);
    // Each card says, per host, how that workspace's ingestion is.
    expect([...cardOf(REF_A).querySelectorAll('[data-testid^="ingestion-host-"]')].map((node) => [node.getAttribute('data-testid'), node.getAttribute('data-state')]))
      .toEqual([['ingestion-host-codex', 'ENABLED']]);
    expect([...cardOf(REF_B).querySelectorAll('[data-testid^="ingestion-host-"]')].map((node) => [node.getAttribute('data-testid'), node.getAttribute('data-state')]))
      .toEqual([['ingestion-host-workbuddy', 'ENABLED'], ['ingestion-host-openclaw', 'UNKNOWN']]);
    const alphaChip=cardOf(REF_A).querySelector('[data-testid="source-chip"]');
    expect(alphaChip?.getAttribute('title')).toBe('alpha');
    expect(alphaChip?.classList.contains('inline-flex')).toBe(true);
    expect(alphaChip?.classList.contains('gap-1')).toBe(true);
    expect(alphaChip?.classList.contains('shrink-0')).toBe(true);
    // A way into each workspace's own full page.
    expect(within(cardOf(REF_B)).getByTestId('ingestion-workspace-open').getAttribute('href')).toContain(`workspaceRef=${REF_B}`);
    expect(screen.queryByTestId('read-scope-notice')).toBeNull();
  });

  it('keeps SQL checkpoint and live-session failures out of the reading surface', async () => {
    const checkpointReason='governance_checkpoints_failed:no such table: governance_transcript_checkpoints';
    const liveReason='governance_live_sessions_failed:no such table: governance_observations';
    const reply=health({codex:{...monitored('ENABLED',null),checkpoints:{reason:checkpointReason,nextAction:'inspect database'},
      liveOnly:{reason:liveReason,nextAction:'inspect database'}},workbuddy:notWired,openclaw:notWired});
    installFetch(call=>call.url==='/api/health/ingestion' && addressedTo(call)===REF_A ? reply : undefined);
    await act(async()=>{mount('/ingestion-status',createElement(IngestionStatusPage));});
    const row=await within(cardOf(REF_A)).findByTestId('ingestion-host-codex');
    const details=within(row).getByTestId('ingestion-row-details-codex');
    expect(details.hasAttribute('open')).toBe(false);
    expect(details.textContent).toContain(checkpointReason);
    expect(details.textContent).toContain(liveReason);
    const reading=row.cloneNode(true) as HTMLElement;
    reading.querySelector('details')?.remove();
    expect(reading.textContent).not.toContain('no such table');
    expect(reading.textContent).toContain('pages.ingestionStatus.reasonCodes.syncCheckFailed');
    expect(reading.textContent).toContain('pages.ingestionStatus.reasonCodes.syncLiveSessionsFailed');
  });

  it('ends loading when there are no readable workspaces', async () => {
    applyConsoleCatalog(installCatalog([{...ALPHA,readable:false,writable:false},{...BETA,readable:false,writable:false}]));
    const calls = installFetch(() => undefined);
    await act(async () => { mount('/ingestion-status', createElement(IngestionStatusPage)); });
    expect(await screen.findByText('components.scope.noWorkspaceToView')).toBeTruthy();
    expect(calls.filter(c => c.url.startsWith('/api/health/ingestion') || c.url === '/api/ingestion/dataset-health')).toHaveLength(0);
  });

  it('shows actual per-workspace counts and narrows a shared workspace to the selected host', async () => {
    const dataset = (counts: Array<{host: string; opportunities: number; sessions: number; latest: string | null}>) => ({
      success: true, data: {paused:false, overridden:false, writable:true, counts,
        hosts:['codex','workbuddy','openclaw'].map(host => ({host, enabled:counts.some(c=>c.host===host), reason:'host_not_in_authorized_scope'}))}
    });
    const calls = installFetch(call => {
      const alpha = addressedTo(call) === REF_A;
      if (call.url === '/api/health/ingestion') return alpha ? HEALTH_ALPHA : HEALTH_BETA;
      if (call.url === '/api/ingestion/dataset-health') return dataset(alpha ? [{host:'codex',opportunities:27,sessions:3,latest:NOW}] :
        [{host:'openclaw',opportunities:61,sessions:5,latest:null},{host:'workbuddy',opportunities:13,sessions:2,latest:null}]);
      return undefined;
    });
    await act(async () => { mount('/ingestion-status', createElement(IngestionStatusPage)); });
    expect((await within(cardOf(REF_A)).findByTestId('dataset-host-codex')).textContent).toContain('"opportunities":27');
    expect(within(cardOf(REF_A)).queryByTestId('dataset-host-openclaw')).toBeNull();
    expect(within(cardOf(REF_A)).getByTestId('dataset-host-codex').textContent).toContain(formatDate(NOW,'zh-CN',{year:'numeric',month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit',second:'2-digit'}));
    expect((await within(cardOf(REF_B)).findByTestId('dataset-host-openclaw')).textContent).toContain('"opportunities":61');
    expect(within(cardOf(REF_B)).getByTestId('dataset-host-workbuddy').textContent).toContain('"opportunities":13');
    await act(async () => { selectHostKind('workbuddy'); });
    await waitFor(() => expect(within(cardOf(REF_B)).getByTestId('dataset-host-workbuddy').textContent).toContain('"opportunities":13'));
    expect(cardOf(REF_A)).toBeNull();
    expect(within(cardOf(REF_B)).queryByTestId('dataset-host-openclaw')).toBeNull();
    expect(calls.filter(c => c.url === '/api/ingestion/dataset-health').map(addressedTo)).toEqual([REF_A,REF_B,REF_B]);
  });

  it('a workspace that did not answer in time is named — and its card does not say how its hosts are', async () => {
    installFetch((call) => (call.url === '/api/health/ingestion' && addressedTo(call) === REF_A ? HEALTH_ALPHA : undefined));
    await act(async () => { mount('/ingestion-status', createElement(IngestionStatusPage)); });
    const notice = await screen.findByTestId('read-scope-notice');
    expect([notice.getAttribute('data-ok'), notice.getAttribute('data-total')]).toEqual(['1', '2']);
    expect(within(notice).getAllByTestId('source-failed').map((node) => [node.getAttribute('data-status'), node.getAttribute('data-reason')]))
      .toEqual([['error', 'not_in_fixture']]);
    // Said as unread, with no host line that could read as a state.
    expect(cardOf(REF_B).getAttribute('data-status')).toBe('error');
    const unread=within(cardOf(REF_B)).getByTestId('ingestion-workspace-unread');
    expect(unread.textContent).toContain('pages.ingestionStatus.unreachable');
    const details=within(unread).getByTestId('ingestion-report-details');
    expect(details.hasAttribute('open')).toBe(false);
    expect(details.textContent).toContain('not_in_fixture');
    expect(cardOf(REF_B).querySelector('[data-testid^="ingestion-host-"]')).toBeNull();
    expect(within(cardOf(REF_B)).getByTestId('dataset-overview').textContent).toContain('pages.ingestionStatus.datasetError');
    expect(within(cardOf(REF_B)).queryByTestId('dataset-host-workbuddy')).toBeNull();
  });

  it('a link naming a workspace opens that workspace\'s full page: it says which one it views and which hosts share it', async () => {
    const calls = installFetch((call) => (call.url === '/api/health/ingestion' && addressedTo(call) === REF_B ? HEALTH_BETA : undefined));
    await act(async () => { mount(`/ingestion-status?workspaceRef=${REF_B}`, createElement(IngestionStatusPage)); });
    await waitFor(() => { expect(calls.some((call) => call.url === '/api/health/ingestion' && addressedTo(call) === REF_B)).toBe(true); });
    expect(screen.queryByTestId('ingestion-across-intro')).toBeNull();
    // The full page's own host cards are this workspace's: workbuddy monitored, codex not wired.
    await waitFor(() => { expect(screen.getByText('pages.ingestionStatus.host.workbuddy')).toBeTruthy(); });
    expect(screen.queryByText('pages.ingestionStatus.host.codex')).toBeNull();
    // Said out loud: the workspace, and every host that shares it.
    const viewing = screen.getByTestId('requires-target-viewing');
    expect(viewing.getAttribute('data-workspace')).toBe(REF_B);
    expect(viewing.textContent).toContain('components.scope.viewingWorkspace|{"name":"beta"}');
    expect(viewing.textContent).toContain('openclaw');
    expect(viewing.textContent).toContain('workbuddy');
    expect(viewing.textContent).not.toContain('codex');
    // Choosing another leaves this workspace: the link's name goes with it.
    await act(async () => { fireEvent.click(within(viewing).getByTestId('requires-target-another')); });
    await waitFor(() => { expect(screen.getByTestId('location').textContent).toBe('/ingestion-status'); });
    expect(screen.getByTestId('ingestion-across-intro')).toBeTruthy();
  });
});

describe('设置 inside the all-hosts scope', () => {
  it('views the workspace a link names: its workspace settings are read there, installation records stay unaddressed', async () => {
    const calls = installFetch((call) => (call.url === '/api/workspaces' ? { success: true, data: [{ name: 'one', path: '/one', lastSync: null }] } : undefined));
    await act(async () => { mount(`/settings?workspaceRef=${REF_A}`, createElement(RequiresTarget, null, createElement(SettingsPage)), '/settings'); });
    await waitFor(() => { expect(calls.some((call) => call.url === '/api/config/summary' && addressedTo(call) === REF_A)).toBe(true); });
    // The workspace's own settings: read in that workspace, never across and never in another.
    expect(calls.filter((call) => call.url.startsWith('/api/config')).every((call) => addressedTo(call) === REF_A && scopeOf(call) === undefined)).toBe(true);
    expect(calls.filter((call) => addressedTo(call) === REF_B)).toHaveLength(0);
    // The workspace registry belongs to the installation: addressed to none.
    const registry = calls.find((call) => call.url === '/api/workspaces');
    expect([addressedTo(registry), scopeOf(registry)]).toEqual(['', undefined]);
    expect(screen.getByTestId('requires-target-viewing').textContent).toContain('"name":"alpha"');
  });

  it('remembers an explicit choice in the route history, revalidates it on return, and never guesses a removed target', async () => {
    const calls = installFetch((call) => (call.url === '/api/workspaces' ? { success: true, data: [] } : undefined));
    function Navigation(): ReactNode {
      const navigate = useNavigate();
      return createElement('nav', null,
        createElement(Link, { to: '/away' }, 'Leave settings'),
        createElement('button', { onClick: () => navigate(-1) }, 'Back'),
        createElement(Link, { to: '/other' }, 'Other page'));
    }
    await act(async () => {
      render(createElement(MemoryRouter, { initialEntries: ['/settings?tab=runtime'] },
        createElement(LocationProbe),
        createElement(Navigation),
        createElement(Routes, null,
          createElement(Route, { path: '/settings', element: createElement(RequiresTarget, null, createElement(SettingsPage)) }),
          createElement(Route, { path: '/away', element: createElement('p', null, 'Away') }),
          createElement(Route, { path: '/other', element: createElement(RequiresTarget, null, createElement('p', null, 'Other workspace')) }))));
    });
    await act(async () => { fireEvent.click(screen.getAllByTestId('requires-target-option')[1]); });
    expect(screen.getByTestId('location').textContent).toBe(`/settings?tab=runtime&workspaceRef=${REF_B}`);
    expect(screen.getByTestId('requires-target-viewing').getAttribute('data-workspace')).toBe(REF_B);
    await waitFor(() => expect(calls.some((call) => call.url === '/api/config/summary' && addressedTo(call) === REF_B)).toBe(true));

    await act(async () => { fireEvent.click(screen.getByText('Leave settings')); });
    expect(screen.getByText('Away')).toBeTruthy();
    const revised = { ...BETA, bindingRevision: 'bind_bb-v2' };
    act(() => applyConsoleCatalog(installCatalog([ALPHA, revised])));
    const returningAt = calls.length;
    await act(async () => { fireEvent.click(screen.getByText('Back')); });
    expect(screen.queryByTestId('requires-target-choice')).toBeNull();
    expect(screen.getByTestId('requires-target-viewing').getAttribute('data-workspace')).toBe(REF_B);
    await waitFor(() => expect(calls.slice(returningAt).some((call) => call.url === '/api/config/summary'
      && addressedTo(call) === REF_B && call.headers[BINDING_REVISION_HEADER] === 'bind_bb-v2')).toBe(true));
    expect(calls.slice(returningAt).filter((call) => call.url.startsWith('/api/config')).every((call) =>
      addressedTo(call) === REF_B && call.headers[BINDING_REVISION_HEADER] === 'bind_bb-v2')).toBe(true);

    await act(async () => { fireEvent.click(screen.getByTestId('requires-target-another')); });
    expect(screen.getByTestId('location').textContent).toBe('/settings?tab=runtime');
    await act(async () => { fireEvent.click(screen.getAllByTestId('requires-target-option')[0]); });
    expect(screen.getByTestId('location').textContent).toBe(`/settings?tab=runtime&workspaceRef=${REF_A}`);
    expect(screen.getByTestId('requires-target-viewing').getAttribute('data-workspace')).toBe(REF_A);
    await waitFor(() => expect(calls.some((call) => call.url === '/api/config/summary' && addressedTo(call) === REF_A)).toBe(true));

    await act(async () => { fireEvent.click(screen.getByText('Other page')); });
    expect(screen.getByTestId('requires-target-choice')).toBeTruthy();
    expect(screen.queryByText('Other workspace')).toBeNull();
    act(() => applyConsoleCatalog(installCatalog([revised])));
    const removedAt = calls.length;
    await act(async () => { fireEvent.click(screen.getByText('Back')); });
    expect(screen.getByTestId('requires-target-choice')).toBeTruthy();
    expect(screen.getAllByTestId('requires-target-option')).toHaveLength(1);
    expect(calls.slice(removedAt).filter((call) => call.url.startsWith('/api/config'))).toHaveLength(0);
    expect(calls.filter((call) => call.method !== 'GET' && call.method !== 'HEAD')).toHaveLength(0);
  });

  it('without a named workspace the settings page asks which one — naming every host a shared workspace is bound to', async () => {
    const calls = installFetch((call) => (call.url === '/api/workspaces' ? { success: true, data: [{ name: 'one', path: '/one', lastSync: null }] } : undefined));
    await act(async () => { mount('/settings', createElement(SettingsTargetPage), '/settings'); });
    const choice = await screen.findByTestId('requires-target-choice');
    expect(screen.getByRole('heading',{level:1}).textContent).toBe('pages.settings.title');
    expect(choice.closest('.mx-auto')?.classList.contains('py-8')).toBe(true);
    const options = within(choice).getAllByTestId('requires-target-option').map((option) => option.textContent ?? '');
    expect(options).toHaveLength(2);
    expect(options[0]).toContain('alpha');
    expect(options[0]).toContain('codex');
    expect(options[0]).not.toContain('openclaw');
    expect(options[1]).toContain('beta');
    expect(options[1]).toContain('openclaw');
    expect(options[1]).toContain('workbuddy');
    // Nothing of any workspace was read before the choice.
    expect(calls).toHaveLength(0);
  });
});


it("keeps the original workspace when Reflection opens a reading, another reflection, or materials; returning Today does not", async () => {
  installFetch(() => undefined);
  const guard = { schemaVersion: 'approval-review', channel: 'prompt', artifactState: 'present',
    approvalId: 'same', artifactId: 'same-artifact', artifactDigest: 'digest' } as const;
  const target = reflectionReviewTarget(guard)!;
  function Destination() {
    const loc = useLocation();
    if (!loc.state?.reflectionReview) return createElement(ReflectionPage);
    return createElement('output', { 'data-testid':'arrived' }, loc.search + ':' + loc.state?.reflectionReview?.artifactDigest);
  }
  render(createElement(MemoryRouter, { initialEntries:['/workbench?from=reflection&workspaceRef=' + REF_B] },
    createElement(Routes, null,
      createElement(Route, {path:'/workbench', element:createElement(RequiresTarget, null, createElement(Destination))}),
      createElement(Route, {path:'/reflection', element:createElement(RequiresTarget, null,
        createElement(WorkspaceLink, {to:target.to, state:target.state}, 'reading'))}))));
  const exit = await screen.findByTestId('judgment-return');
  expect(exit.getAttribute('href')).toBe('/focus');
  const entry = await screen.findByText('pages.reflection.entry');
  expect(entry.getAttribute('href')).toBe('/reflection?workspaceRef=' + REF_B);
  await act(async () => { fireEvent.click(entry); });
  const reading = await screen.findByText('reading');
  expect(reading.getAttribute('href')).toContain('workspaceRef=' + REF_B);
  await act(async () => { fireEvent.click(reading); });
  expect(screen.getByTestId('arrived').textContent).toContain('from=reflection&workspaceRef=' + REF_B + ':digest');
});
