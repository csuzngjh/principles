// @vitest-environment jsdom
/**
 * The single entry's landing decision, mounted for real
 * (SPEC-PD-MULTI-HOST-GOVERNANCE-CONSOLE-001 §3.1.1, §4.0.2, §4.1): the REAL
 * gate, the REAL transport and store, the REAL sidebar scope switch; only
 * `fetch` and the translation are stubbed.
 *
 *   - one workspace, or an instance that does not say: the app renders as it
 *     always did and no catalog is ever read;
 *   - an aggregate instance lands in the all-hosts read scope — nothing is
 *     asked — with the host tabs on the sidebar;
 *   - a deep link enters its one-target view; a link that no longer resolves,
 *     or names a workspace that cannot be read, is told, never silently
 *     redirected; and with nothing readable at all the Owner is told why;
 *   - once entered, requests carry what their scope means; a target the
 *     instance drops is asked again.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createElement, type ReactNode } from 'react';
import { HashRouter } from 'react-router-dom';
const gate = (child: ReactNode) => createElement(HashRouter, null, createElement(ConsoleTargetGate, null, child));
import { ConsoleTargetGate } from '../../src/ui/components/layout/console-target-gate.js';
import { WorkspaceIdentityBadge } from '../../src/ui/components/layout/workspace-identity-badge.js';
import { request } from '../../src/ui/api-client.js';
import * as consoleApi from '../../src/ui/api.js';
import { BINDING_REVISION_HEADER, SCOPE_ALL, SCOPE_HEADER, scopeTargets, WORKSPACE_REF_HEADER, type ConsoleTarget } from '../../src/ui/utils/console-target.js';
import { setConsoleScopeMode, selectConsoleTarget, getConsoleTargetState, requestCatalogResample, requestTargetChoice, resetConsoleTargetState } from '../../src/ui/utils/console-target-store.js';

const { tStub } = vi.hoisted(() => ({
  tStub: (key: string, options?: Record<string, unknown>): string =>
    typeof options?.name === 'string' ? `${key}|${options.name}` : key,
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: tStub, i18n: { language: 'zh-CN' } }),
}));

// The sidebar badge reads the config summary of the one workspace it names;
// only its identity matters here. In the all-hosts scope it reads nothing.
vi.mock('../../src/ui/api.js', () => ({
  fetchConfigSummary: async () => ({ success: true, data: { workspace: { dir: 'D:\\workspaces\\alpha', name: 'alpha', hasConversationActivity: true } } }),
}));

const REF_A = `ws_${'a'.repeat(24)}`;
const REF_B = `ws_${'b'.repeat(24)}`;
const REF_C = `ws_${'c'.repeat(24)}`;
const REF_GONE = `ws_${'d'.repeat(24)}`;

const APP = 'APP-CONTENT';
const app = createElement('div', null, APP);

function target(workspaceRef: string, overrides: Partial<ConsoleTarget> = {}): ConsoleTarget {
  return {
    workspaceRef,
    bindingRevision: `bind_${workspaceRef.slice(3, 5)}-v1`,
    hostKinds: ['codex'],
    name: workspaceRef.slice(3, 5),
    discoveryVerdict: 'authorized',
    readable: true,
    writable: true,
    conflict: false,
    reason: null,
    nextAction: null,
    ...overrides,
  };
}

const ALPHA = target(REF_A, { name: 'alpha' });
const BETA = target(REF_B, { name: 'beta', hostKinds: ['openclaw', 'workbuddy'] });

function catalogData(targets: ConsoleTarget[], overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    aggregationProtocolVersion: 1,
    status: 'ready',
    sampledAt: '2026-12-28T12:00:00.000Z',
    bindingRevision: `bind_${'f'.repeat(24)}`,
    degradedReason: null,
    nextAction: null,
    dispatchablePrefixes: ['/api/config', '/api/pain-inbox'],
    allScopeReads: ['/api/pain-inbox'],
    targets,
    ...overrides,
  };
}

const healthOf = (scopeMode: 'single' | 'aggregate'): Record<string, unknown> => ({
  success: true,
  data: { authenticationMode: 'no_auth', instance: { scopeMode, installationId: 'inst_x' } },
});

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
}

interface FetchScript {
  health?: () => Record<string, unknown>;
  /** Answers each `/api/console/targets` read in turn (GET and refresh alike): the catalog, or a refusal. */
  catalog?: Array<Record<string, unknown>>;
  other?: (call: Call) => Record<string, unknown>;
}

/** Stubs `fetch` with a scripted server and records every call that went over the wire. */
function installFetch(script: FetchScript): Call[] {
  const calls: Call[] = [];
  let catalogReads = 0;
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), 'http://127.0.0.1:3100');
    const call: Call = { url: `${url.pathname}${url.search}`, method: init?.method ?? 'GET', headers: { ...((init?.headers ?? {}) as Record<string, string>) } };
    calls.push(call);
    const body: Record<string, unknown> = (() => {
      if (url.pathname === '/api/health') return script.health?.() ?? healthOf('single');
      if (url.pathname.startsWith('/api/console/targets')) {
        const next = script.catalog?.[catalogReads];
        catalogReads += 1;
        if (next === undefined) throw new Error(`no catalog answer scripted for read ${catalogReads}`);
        // A scripted refusal is sent as the error envelope the server sends.
        return typeof next.error === 'string'
          ? { success: false, error: next.error, message: next.message }
          : { success: true, data: next };
      }
      return script.other?.(call) ?? { success: true, data: {} };
    })();
    const ok = body.success === true;
    return { ok, status: ok ? 200 : 500, json: async () => body };
  }));
  return calls;
}

const addressed = (call: Call | undefined): string => call?.headers[WORKSPACE_REF_HEADER] ?? '';
const scoped = (call: Call | undefined): string => call?.headers[SCOPE_HEADER] ?? '';
const catalogReads = (calls: Call[]): Call[] => calls.filter((call) => call.url.startsWith('/api/console/targets'));
const pageCalls = (calls: Call[]): Call[] => calls.filter((call) => !call.url.startsWith('/api/console/') && call.url !== '/api/health');

async function expectApp(): Promise<void> {
  await waitFor(() => expect(screen.getByText(APP)).toBeTruthy());
}

function expectChooser(): void {
  expect(screen.queryByText(APP)).toBeNull();
  expect(screen.getByTestId('console-target-gate')).toBeTruthy();
  expect(screen.getByText('components.consoleTarget.chooseTitle')).toBeTruthy();
}

const badge = createElement(WorkspaceIdentityBadge);

beforeEach(() => {
  resetConsoleTargetState();
  window.history.replaceState(null, '', '/');
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  resetConsoleTargetState();
  window.history.replaceState(null, '', '/');
});

describe('ConsoleTargetGate — a single-workspace instance', () => {
  it('renders the app as it always did and never reads a catalog', async () => {
    const calls = installFetch({ health: () => healthOf('single') });
    render(gate(app));
    await expectApp();
    expect(calls.map((call) => call.url)).toEqual(['/api/health']);
    expect(getConsoleTargetState().scopeMode).toBe('single');
  });

  it('renders the app when the instance declares no scope — an older server is not blocked by the gate', async () => {
    installFetch({ health: () => ({ success: true, data: { authenticationMode: 'no_auth' } }) });
    render(gate(app));
    await expectApp();
    expect(getConsoleTargetState().scopeMode).toBe('unknown');
  });

  it('renders the app when health itself cannot be read — the app reports that, as before', async () => {
    installFetch({ health: () => ({ success: false }) });
    render(gate(app));
    await expectApp();
  });

  it('the sidebar badge shows the workspace path only — no host tabs, no target name, no switch', async () => {
    render(gate(badge));

    await waitFor(() => expect(screen.getByTestId('workspace-identity')).toBeTruthy());
    expect(screen.getByText('D:\\workspaces\\alpha')).toBeTruthy();
    expect(screen.queryByTestId('host-scope')).toBeNull();
    expect(screen.queryByTestId('target-name')).toBeNull();
    expect(screen.queryByTestId('target-switch')).toBeNull();
  });
});

describe('ConsoleTargetGate — an aggregate instance, the one-target view', () => {
  it('the sidebar badge leads with the name the Owner chose, keeps the path as the witness, and offers the switch and the way back', async () => {
    window.history.replaceState(null, '', `/?workspaceRef=${REF_A}`);
    installFetch({ health: () => healthOf('aggregate'), catalog: [catalogData([ALPHA, BETA])] });
    render(gate(badge));

    await waitFor(() => expect(screen.getByTestId('target-name')).toBeTruthy());
    expect(screen.getByTestId('target-name').textContent).toBe('alpha');
    expect(screen.getByTitle('D:\\workspaces\\alpha').textContent).toBe('D:\\workspaces\\alpha');
    expect(screen.getByTestId('target-hosts').textContent).toContain('components.consoleTarget.hostsLabel');
    expect(screen.getByTestId('target-switch')).toBeTruthy();
    expect(screen.getByTestId('target-back-all')).toBeTruthy();
    expect(screen.getByTestId('scope-tab-codex')).toBeTruthy();
  });

  it('"back to all hosts" leaves the one-target view: no workspace is named any more, the link is dropped, reads ask for the scope', async () => {
    window.history.replaceState(null, '', `/?workspaceRef=${REF_A}#/pain`);
    const calls = installFetch({ health: () => healthOf('aggregate'), catalog: [catalogData([ALPHA, BETA])] });
    render(gate(badge));
    await waitFor(() => expect(screen.getByTestId('target-back-all')).toBeTruthy());

    await act(async () => { fireEvent.click(screen.getByTestId('target-back-all')); });
    await waitFor(() => expect(screen.getByTestId('host-scope')).toBeTruthy());
    expect(getConsoleTargetState().target).toBeNull();
    expect(window.location.search).toBe('');
    expect(window.location.hash).toBe('#/pain');
    await request('/api/pain-inbox');
    const read = pageCalls(calls).find((call) => call.url.startsWith('/api/pain-inbox'));
    expect(scoped(read)).toBe(SCOPE_ALL);
    expect(addressed(read)).toBe('');
  });

  it('a deep link to a readable target enters it, addresses requests to it, and keeps the link in the address bar', async () => {
    window.history.replaceState(null, '', `/?workspaceRef=${REF_B}#/pain`);
    const calls = installFetch({ health: () => healthOf('aggregate'), catalog: [catalogData([ALPHA, BETA])] });
    render(gate(app));
    await expectApp();
    expect(screen.queryByTestId('console-target-gate')).toBeNull();
    expect(getConsoleTargetState().target?.workspaceRef).toBe(REF_B);
    expect(window.location.search).toBe(`?workspaceRef=${REF_B}`);
    expect(window.location.hash).toBe('#/pain');
    // A page request made from inside the app is addressed to the entered target.
    await request('/api/config/summary');
    const summary = calls.find((call) => call.url === '/api/config/summary');
    expect(addressed(summary)).toBe(REF_B);
    expect(summary?.headers[BINDING_REVISION_HEADER]).toBe('bind_bb-v1');
  });

  it('a deep link to a workspace that is no longer served is told, and never swapped for another', async () => {
    window.history.replaceState(null, '', `/?workspaceRef=${REF_GONE}`);
    installFetch({ health: () => healthOf('aggregate'), catalog: [catalogData([ALPHA, BETA])] });
    render(gate(app));
    await waitFor(() => expect(screen.getAllByTestId('console-target-option')).toHaveLength(2));
    expectChooser();
    expect(screen.getByTestId('target-deep-link-unknown')).toBeTruthy();
    expect(getConsoleTargetState().target).toBeNull();
    // The Owner chooses; the choice is what gets entered.
    await act(async () => { fireEvent.click(screen.getAllByTestId('console-target-option')[1] as HTMLElement); });
    await expectApp();
    expect(getConsoleTargetState().target?.workspaceRef).toBe(REF_B);
    expect(window.location.search).toBe(`?workspaceRef=${REF_B}`);
  });

  it('a dead target link can be answered with "all hosts" — which drops the dead link from the address bar', async () => {
    window.history.replaceState(null, '', `/?workspaceRef=${REF_GONE}#/focus`);
    installFetch({ health: () => healthOf('aggregate'), catalog: [catalogData([ALPHA, BETA])] });
    render(gate(app));
    await waitFor(() => expect(screen.getByTestId('console-scope-all')).toBeTruthy());
    await act(async () => { fireEvent.click(screen.getByTestId('console-scope-all')); });
    await expectApp();
    expect(getConsoleTargetState().target).toBeNull();
    expect(window.location.search).toBe('');
    expect(window.location.hash).toBe('#/focus');
  });

  it('a deep link to a listed but unreadable workspace names it with its reason; that one cannot be entered', async () => {
    window.history.replaceState(null, '', `/?workspaceRef=${REF_B}`);
    const unreadable = target(REF_B, { readable: false, writable: false, discoveryVerdict: 'conflicting', conflict: true, reason: 'workspace_containment_conflict:x', nextAction: 'Fix the binding.' });
    installFetch({ health: () => healthOf('aggregate'), catalog: [catalogData([ALPHA, unreadable])] });
    render(gate(app));
    await waitFor(() => expect(screen.getAllByTestId('console-target-option')).toHaveLength(2));
    expect(screen.getByTestId('target-deep-link-unreadable').textContent).toContain('components.consoleTarget.deepLinkUnreadable|bb');
    const [first, second] = screen.getAllByTestId('console-target-option') as HTMLButtonElement[];
    expect(first.disabled).toBe(false);
    expect(second.disabled).toBe(true);
    expect(second.textContent).toContain('workspace_containment_conflict:x');
    expect(second.textContent).toContain('Fix the binding.');
  });

  it('“switch workspace” from inside the app returns to the choice — which offers all hosts — even though the address bar still names a readable target, and nothing is addressed meanwhile', async () => {
    const calls = installFetch({ health: () => healthOf('aggregate'), catalog: [catalogData([ALPHA, BETA])] });
    render(gate(app));
    await expectApp();
    await act(async () => { requestTargetChoice(); });
    await waitFor(() => expect(screen.getAllByTestId('console-target-option')).toHaveLength(2));
    expectChooser();
    expect(screen.getByTestId('target-switch-requested')).toBeTruthy();
    expect(screen.getByTestId('console-scope-all').textContent).toContain('components.scope.connected');
    expect(getConsoleTargetState().target).toBeNull();
    const unsent = await request('/api/pain-inbox');
    expect(unsent).toMatchObject({ success: false, code: 'target_required' });
    expect(pageCalls(calls)).toEqual([]);
    // Picking a workspace enters its one-target view.
    await act(async () => { fireEvent.click(screen.getAllByTestId('console-target-option')[1] as HTMLElement); });
    await expectApp();
    expect(getConsoleTargetState().target?.workspaceRef).toBe(REF_B);
    expect(window.location.search).toBe(`?workspaceRef=${REF_B}`);
  });

  it('with a single readable target, “switch workspace” still shows the choice instead of bouncing straight back in', async () => {
    installFetch({ health: () => healthOf('aggregate'), catalog: [catalogData([ALPHA, target(REF_B, { readable: false, reason: 'no_governance_state' })])] });
    render(gate(app));
    await expectApp();
    await act(async () => { requestTargetChoice(); });
    await waitFor(() => expect(screen.getAllByTestId('console-target-option')).toHaveLength(2));
    expectChooser();
  });

  it('a request refused for a stale binding makes the shell re-sample; a target that vanished is asked again', async () => {
    const calls = installFetch({
      health: () => healthOf('aggregate'),
      catalog: [
        catalogData([ALPHA, BETA]),
        catalogData([BETA], { status: 'ready' }),
      ],
      other: () => ({ success: false, error: 'target_stale', message: 'The binding of this target changed.', nextAction: 'Reload.' }),
    });
    window.history.replaceState(null, '', `/?workspaceRef=${REF_A}`);
    render(gate(app));
    await expectApp();
    expect(getConsoleTargetState().target?.workspaceRef).toBe(REF_A);
    // Something on the page wrote against a binding that moved.
    await act(async () => {
      await request('/api/config/adaptive-activation', { method: 'PATCH', body: '{}' });
    });
    await waitFor(() => expect(screen.getAllByTestId('console-target-option')).toHaveLength(1));
    expectChooser();
    // One forced sample was taken (a POST), and the address bar still names the link that was entered.
    expect(catalogReads(calls).map((call) => call.method)).toEqual(['GET', 'POST']);
    expect(window.location.search).toBe(`?workspaceRef=${REF_A}`);
    expect(screen.getByTestId('target-deep-link-unknown')).toBeTruthy();
  });
});

describe('ConsoleTargetGate — an aggregate instance, the all-hosts scope', () => {
  it('with no link the entry is the all-hosts scope: nothing is asked, no workspace is named, and a merged read asks for the scope', async () => {
    const calls = installFetch({ health: () => healthOf('aggregate'), catalog: [catalogData([ALPHA, BETA])] });
    render(gate(app));
    await expectApp();
    expect(screen.queryByTestId('console-target-gate')).toBeNull();
    expect(getConsoleTargetState().target).toBeNull();
    expect(getConsoleTargetState().hostKind).toBeNull();
    expect(window.location.search).toBe('');
    expect(catalogReads(calls).map((call) => call.method)).toEqual(['GET']);
    await request('/api/pain-inbox');
    const read = pageCalls(calls).find((call) => call.url.startsWith('/api/pain-inbox'));
    expect(scoped(read)).toBe(SCOPE_ALL);
    expect(addressed(read)).toBe('');
    // What the scope does not cover is refused here, unsent — never sent to be answered by some workspace.
    const unsent = await request('/api/config/summary');
    expect(unsent).toMatchObject({ success: false, code: 'target_required' });
    expect(pageCalls(calls)).toHaveLength(1);
  });

  it('a link that narrows the scope to a host lands narrowed; a host nothing is bound to reads every host', async () => {
    window.history.replaceState(null, '', '/?host=workbuddy#/focus');
    installFetch({ health: () => healthOf('aggregate'), catalog: [catalogData([ALPHA, BETA])] });
    render(gate(app));
    await expectApp();
    expect(getConsoleTargetState().hostKind).toBe('workbuddy');
    expect(window.location.search).toBe('?host=workbuddy');
    resetConsoleTargetState();
    cleanup();
    window.history.replaceState(null, '', '/?host=zcode');
    installFetch({ health: () => healthOf('aggregate'), catalog: [catalogData([ALPHA, BETA])] });
    render(gate(app));
    await expectApp();
    expect(getConsoleTargetState().hostKind).toBeNull();
    expect(window.location.search).toBe('');
  });

  it('the sidebar shows the host tabs and how many workspaces can be read — what cannot be read is named, never counted as connected', async () => {
    const unreadable = target(REF_C, { name: 'gamma', hostKinds: ['workbuddy'], readable: false, writable: false, discoveryVerdict: 'conflicting', conflict: true, reason: 'two bindings disagree' });
    const calls = installFetch({ health: () => healthOf('aggregate'), catalog: [catalogData([ALPHA, BETA, unreadable])] });
    render(gate(badge));
    await waitFor(() => expect(screen.getByTestId('host-scope')).toBeTruthy());
    expect(screen.queryByTestId('workspace-identity')).toBeNull();
    expect(screen.queryByTestId('target-name')).toBeNull();
    // No single workspace's config is read for an answer that is about all of them.
    expect(pageCalls(calls)).toEqual([]);
    const all = screen.getByTestId('scope-tab-all');
    expect(all.getAttribute('aria-selected')).toBe('true');
    expect(screen.getByTestId('scope-tab-openclaw').getAttribute('aria-selected')).toBe('false');
    expect(screen.getByTestId('scope-tab-codex')).toBeTruthy();
    expect(screen.getByTestId('scope-tab-workbuddy')).toBeTruthy();
    expect(screen.queryByTestId('scope-tab-zcode')).toBeNull();
    const status = screen.getByTestId('host-scope-status');
    expect(status.getAttribute('data-ok')).toBe('2');
    expect(status.getAttribute('data-total')).toBe('3');
    expect(status.textContent).toBe('components.scope.connected');
    // Each readable workspace is a way into its one-target view; the unreadable one is not offered.
    expect(screen.getByTestId(`scope-workspace-${REF_A}`).textContent).toBe('alpha');
    expect(screen.getByTestId(`scope-workspace-${REF_B}`).textContent).toBe('beta');
    expect(screen.queryByTestId(`scope-workspace-${REF_C}`)).toBeNull();
    expect(screen.getByTestId('host-scope-unreadable').textContent).toContain('gamma');
    expect(screen.getByTestId('host-scope-unreadable').textContent).toContain('two bindings disagree');
  });

  it('a host tab narrows the scope, keeps the choice in the address bar, and every merged read carries the host', async () => {
    const calls = installFetch({ health: () => healthOf('aggregate'), catalog: [catalogData([ALPHA, BETA])] });
    render(gate(badge));
    await waitFor(() => expect(screen.getByTestId('scope-tab-workbuddy')).toBeTruthy());

    await act(async () => { fireEvent.click(screen.getByTestId('scope-tab-workbuddy')); });
    expect(getConsoleTargetState().hostKind).toBe('workbuddy');
    expect(window.location.search).toBe('?host=workbuddy');
    expect(screen.getByTestId('scope-tab-workbuddy').getAttribute('aria-selected')).toBe('true');
    expect(screen.getByTestId('scope-tab-all').getAttribute('aria-selected')).toBe('false');
    // Only the workspaces bound to that host are read — and offered.
    expect(screen.getByTestId(`scope-workspace-${REF_B}`)).toBeTruthy();
    expect(screen.queryByTestId(`scope-workspace-${REF_A}`)).toBeNull();
    await request('/api/pain-inbox');
    expect(pageCalls(calls).map((call) => call.url)).toEqual(['/api/pain-inbox?host=workbuddy']);

    await act(async () => { fireEvent.click(screen.getByTestId('scope-tab-all')); });
    expect(getConsoleTargetState().hostKind).toBeNull();
    expect(window.location.search).toBe('');
    expect(screen.getByTestId(`scope-workspace-${REF_A}`)).toBeTruthy();
  });

  it('a workspace on the sidebar opens its one-target view', async () => {
    installFetch({ health: () => healthOf('aggregate'), catalog: [catalogData([ALPHA, BETA])] });
    render(gate(badge));
    await waitFor(() => expect(screen.getByTestId(`scope-workspace-${REF_B}`)).toBeTruthy());

    await act(async () => { fireEvent.click(screen.getByTestId(`scope-workspace-${REF_B}`)); });
    await waitFor(() => expect(screen.getByTestId('target-name')).toBeTruthy());
    expect(screen.getByTestId('target-name').textContent).toBe('beta');
    expect(screen.getByTestId('scope-tab-codex')).toBeTruthy();
    expect(window.location.search).toBe(`?workspaceRef=${REF_B}`);
  });

  it('with one readable workspace the entry is the same all-hosts scope — the Owner is not asked to pick the only thing there is', async () => {
    installFetch({ health: () => healthOf('aggregate'), catalog: [catalogData([ALPHA, target(REF_B, { readable: false, writable: false, reason: 'no_governance_state' })])] });
    render(gate(app));
    await expectApp();
    expect(screen.queryByTestId('console-target-option')).toBeNull();
    expect(getConsoleTargetState().target).toBeNull();
    expect(window.location.search).toBe('');
    expect(scopeTargets(getConsoleTargetState().catalog, null).map((entry) => entry.workspaceRef)).toEqual([REF_A]);
  });

  it('with nothing readable, the choice stays, says why for each one, and offers no "all hosts"', async () => {
    installFetch({
      health: () => healthOf('aggregate'),
      catalog: [catalogData([
        target(REF_A, { readable: false, writable: false, discoveryVerdict: 'discovered', reason: 'no_governance_state' }),
        target(REF_B, { readable: false, writable: false, discoveryVerdict: 'unavailable', reason: 'directory_missing', nextAction: 'Reinstall PD in that workspace.' }),
      ])],
    });
    render(gate(app));
    await waitFor(() => expect(screen.getAllByTestId('console-target-option')).toHaveLength(2));
    expectChooser();
    expect(screen.getByTestId('target-none-readable')).toBeTruthy();
    expect(screen.queryByTestId('console-scope-all')).toBeNull();
    const [first, second] = screen.getAllByTestId('console-target-option') as HTMLButtonElement[];
    expect(first.disabled).toBe(true);
    expect(second.disabled).toBe(true);
    expect(first.textContent).toContain('no_governance_state');
    expect(second.textContent).toContain('directory_missing');
    expect(second.textContent).toContain('Reinstall PD in that workspace.');
  });

  it('waits for the instance’s first discovery sample instead of landing on nothing', async () => {
    const calls = installFetch({
      health: () => healthOf('aggregate'),
      catalog: [catalogData([], { status: 'pending' }), catalogData([ALPHA])],
    });
    render(gate(app));
    await expectApp();
    expect(catalogReads(calls)).toHaveLength(2);
    expect(scopeTargets(getConsoleTargetState().catalog, null).map((entry) => entry.workspaceRef)).toEqual([REF_A]);
  }, 10_000);

  it('a catalog that cannot be read is a stated failure with a retry, not a blank page', async () => {
    installFetch({
      health: () => healthOf('aggregate'),
      catalog: [{ error: 'internal_error', message: 'pd service status failed' }, catalogData([ALPHA])],
    });
    render(gate(app));
    await waitFor(() => expect(screen.getByTestId('console-target-failed')).toBeTruthy());
    expect(screen.queryByText(APP)).toBeNull();
    expect(screen.getByTestId('console-target-failed').textContent).toContain('components.consoleTarget.failedTitle');
    await act(async () => { fireEvent.click(screen.getByText('components.consoleTarget.retry')); });
    await expectApp();
    expect(scopeTargets(getConsoleTargetState().catalog, null)).toHaveLength(1);
  });

  it('a stale catalog is read in the all-hosts scope and says so; the Owner can re-sample it by hand', async () => {
    const calls = installFetch({
      health: () => healthOf('aggregate'),
      catalog: [
        catalogData([ALPHA, BETA], { status: 'stale', degradedReason: 'service_host_status_timeout' }),
        catalogData([ALPHA, BETA]),
      ],
    });
    render(gate(badge));
    await waitFor(() => expect(screen.getByTestId('host-scope-stale')).toBeTruthy());
    expect(screen.getByTestId('host-scope-stale').textContent).toContain('components.scope.staleNote');
    // The refresh asks for a new sample: a POST that answers after it.
    await act(async () => { fireEvent.click(screen.getByTestId('host-scope-stale').querySelector('button') as HTMLElement); });
    await waitFor(() => expect(screen.queryByTestId('host-scope-stale')).toBeNull());
    expect(catalogReads(calls).map((call) => call.method)).toEqual(['GET', 'POST']);
  });

  it('a sample that leaves nothing readable ends the all-hosts scope: the Owner is told, not left on pages that read nothing', async () => {
    installFetch({
      health: () => healthOf('aggregate'),
      catalog: [catalogData([ALPHA, BETA]), catalogData([target(REF_A, { readable: false, writable: false, reason: 'directory_missing' })])],
    });
    render(gate(app));
    await expectApp();
    // A re-sample (asked for by hand, or by a refused request) finds nothing readable any more.
    await act(async () => { requestCatalogResample(); });
    await waitFor(() => expect(screen.getAllByTestId('console-target-option')).toHaveLength(1));
    expectChooser();
    expect(screen.getByTestId('target-none-readable')).toBeTruthy();
    expect(screen.queryByTestId('console-scope-all')).toBeNull();
  });
});


it("restores a named route with Back instead of keeping the later host's reads", async () => {
  window.history.replaceState(null, "", "/#/ingestion-status?workspaceRef=" + REF_A);
  installFetch({health: () => healthOf("aggregate"), catalog: [catalogData([ALPHA, BETA])]});
  render(gate(badge));
  await waitFor(() => expect(screen.getByTestId("scope-tab-workbuddy")).toBeTruthy());
  fireEvent.click(screen.getByTestId("scope-tab-workbuddy"));
  await waitFor(() => expect(window.location.search + window.location.hash).toBe("?host=workbuddy#/ingestion-status"));
  await act(async () => { window.history.back(); });
  await waitFor(() => expect(getConsoleTargetState().hostKind).toBeNull());
  expect(window.location.hash).toBe("#/ingestion-status?workspaceRef=" + REF_A);
  await act(async () => { window.history.forward(); });
  await waitFor(() => expect(getConsoleTargetState().hostKind).toBe("workbuddy"));
  expect(window.location.hash).toBe("#/ingestion-status");
});

it('restores a chosen target on Forward after Back displayed an invalid bookmark', async () => {
  const invalid = `/?workspaceRef=${REF_GONE}#/focus`;
  window.history.replaceState(null, '', invalid);
  installFetch({health: () => healthOf('aggregate'), catalog: [catalogData([ALPHA, BETA])]});
  render(gate(app));
  await screen.findByTestId('target-deep-link-unknown');
  await act(async () => fireEvent.click(screen.getAllByTestId('console-target-option')[0]!));
  await expectApp();
  expect(getConsoleTargetState().target?.workspaceRef).toBe(REF_A);

  await act(async () => window.history.back());
  await screen.findByTestId('target-deep-link-unknown');
  expectChooser();
  expect(window.location.search).toBe(`?workspaceRef=${REF_GONE}`);
  await act(async () => window.history.forward());
  await waitFor(() => expect(window.location.search).toBe(`?workspaceRef=${REF_A}`));
  await expectApp();
  expect(getConsoleTargetState().target?.workspaceRef).toBe(REF_A);
  expect(screen.queryByTestId('console-target-gate')).toBeNull();
});

it('never labels a new workspace with another directory, even if the new read fails', async () => {
  const read = vi.spyOn(consoleApi, 'fetchConfigSummary');
  try {
    setConsoleScopeMode('aggregate');
    selectConsoleTarget(ALPHA);
    render(createElement(HashRouter, null, badge));
    await screen.findByText('D:\\workspaces\\alpha');
    const later = { ...ALPHA, bindingRevision: 'bind_new' };
    read.mockRejectedValueOnce(new Error('unavailable'));
    await act(async () => { selectConsoleTarget(later); });
    expect(read).toHaveBeenLastCalledWith(later);
    expect(screen.queryByText('D:\\workspaces\\alpha')).toBeNull();
    expect(screen.getByTestId('workspace-identity').textContent).toContain('components.consoleTarget.unreadable');
    read.mockRejectedValueOnce(new Error('unavailable'));
    await act(async () => { selectConsoleTarget(BETA); });
    expect(read).toHaveBeenLastCalledWith(BETA);
    expect(screen.getByTestId('target-name').textContent).toBe(BETA.name);
    expect(screen.queryByTestId('workspace-empty-hint')).toBeNull();
  } finally { read.mockRestore(); }
});
