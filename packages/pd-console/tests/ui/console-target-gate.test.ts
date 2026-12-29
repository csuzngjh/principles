// @vitest-environment jsdom
/**
 * The single entry's landing decision, mounted for real
 * (SPEC-PD-MULTI-HOST-GOVERNANCE-CONSOLE-001 §4.0.2, §4.1): the REAL gate,
 * the REAL transport and store; only `fetch` and the translation are stubbed.
 *
 *   - one workspace, or an instance that does not say: the app renders as it
 *     always did and no catalog is ever read;
 *   - an aggregate instance: a deep link enters its target, a lone readable
 *     target is entered, otherwise the Owner chooses — and a link that no
 *     longer resolves is told, never silently redirected;
 *   - once entered, requests are addressed; a target the instance drops is
 *     asked again.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createElement } from 'react';
import { ConsoleTargetGate } from '../../src/ui/components/layout/console-target-gate.js';
import { WorkspaceIdentityBadge } from '../../src/ui/components/layout/workspace-identity-badge.js';
import { request } from '../../src/ui/api-client.js';
import { BINDING_REVISION_HEADER, WORKSPACE_REF_HEADER, type ConsoleTarget } from '../../src/ui/utils/console-target.js';
import { getConsoleTargetState, requestTargetChoice, resetConsoleTargetState } from '../../src/ui/utils/console-target-store.js';

const { tStub } = vi.hoisted(() => ({
  tStub: (key: string, options?: Record<string, unknown>): string =>
    typeof options?.name === 'string' ? `${key}|${options.name}` : key,
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: tStub, i18n: { language: 'zh-CN' } }),
}));

// The sidebar badge reads the config summary once; only its workspace identity matters here.
vi.mock('../../src/ui/api.js', () => ({
  fetchConfigSummary: async () => ({ success: true, data: { workspace: { dir: 'D:\\workspaces\\alpha', name: 'alpha', hasConversationActivity: true } } }),
}));

const REF_A = `ws_${'a'.repeat(24)}`;
const REF_B = `ws_${'b'.repeat(24)}`;
const REF_GONE = `ws_${'c'.repeat(24)}`;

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

function catalogData(targets: ConsoleTarget[], overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    aggregationProtocolVersion: 1,
    status: 'ready',
    sampledAt: '2026-12-28T12:00:00.000Z',
    bindingRevision: `bind_${'f'.repeat(24)}`,
    degradedReason: null,
    nextAction: null,
    dispatchablePrefixes: ['/api/config'],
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
    const call: Call = { url: url.pathname, method: init?.method ?? 'GET', headers: { ...((init?.headers ?? {}) as Record<string, string>) } };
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
const catalogReads = (calls: Call[]): Call[] => calls.filter((call) => call.url.startsWith('/api/console/targets'));

async function expectApp(): Promise<void> {
  await waitFor(() => expect(screen.getByText(APP)).toBeTruthy());
}

function expectChooser(): void {
  expect(screen.queryByText(APP)).toBeNull();
  expect(screen.getByTestId('console-target-gate')).toBeTruthy();
  expect(screen.getByText('components.consoleTarget.chooseTitle')).toBeTruthy();
}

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
    render(createElement(ConsoleTargetGate, null, app));
    await expectApp();
    expect(calls.map((call) => call.url)).toEqual(['/api/health']);
    expect(getConsoleTargetState().scopeMode).toBe('single');
  });

  it('renders the app when the instance declares no scope — an older server is not blocked by the gate', async () => {
    installFetch({ health: () => ({ success: true, data: { authenticationMode: 'no_auth' } }) });
    render(createElement(ConsoleTargetGate, null, app));
    await expectApp();
    expect(getConsoleTargetState().scopeMode).toBe('unknown');
  });

  it('renders the app when health itself cannot be read — the app reports that, as before', async () => {
    installFetch({ health: () => ({ success: false }) });
    render(createElement(ConsoleTargetGate, null, app));
    await expectApp();
  });

  it('the sidebar badge shows the workspace path only — no target name, no switch', async () => {
    render(createElement(ConsoleTargetGate, null, createElement(WorkspaceIdentityBadge)));

    await waitFor(() => expect(screen.getByTestId('workspace-identity')).toBeTruthy());
    expect(screen.getByText('D:\\workspaces\\alpha')).toBeTruthy();
    expect(screen.queryByTestId('target-name')).toBeNull();
    expect(screen.queryByTestId('target-switch')).toBeNull();
  });
});

describe('ConsoleTargetGate — an aggregate instance', () => {
  it('the sidebar badge leads with the name the Owner chose, keeps the path as the witness, and offers the switch', async () => {
    window.history.replaceState(null, '', `/?workspaceRef=${REF_A}`);
    installFetch({ health: () => healthOf('aggregate'), catalog: [catalogData([target(REF_A, { name: 'alpha' }), target(REF_B)])] });
    render(createElement(ConsoleTargetGate, null, createElement(WorkspaceIdentityBadge)));

    await waitFor(() => expect(screen.getByTestId('target-name')).toBeTruthy());
    expect(screen.getByTestId('target-name').textContent).toBe('alpha');
    expect(screen.getByTitle('D:\\workspaces\\alpha').textContent).toBe('D:\\workspaces\\alpha');
    expect(screen.getByTestId('target-hosts').textContent).toContain('components.consoleTarget.hostsLabel');
    expect(screen.getByTestId('target-switch')).toBeTruthy();
  });

  it('a deep link to a readable target enters it, addresses requests to it, and keeps the link in the address bar', async () => {
    window.history.replaceState(null, '', `/?workspaceRef=${REF_B}#/pain`);
    const calls = installFetch({ health: () => healthOf('aggregate'), catalog: [catalogData([target(REF_A), target(REF_B, { hostKinds: ['openclaw', 'workbuddy'] })])] });
    render(createElement(ConsoleTargetGate, null, app));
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
    installFetch({ health: () => healthOf('aggregate'), catalog: [catalogData([target(REF_A), target(REF_B)])] });
    render(createElement(ConsoleTargetGate, null, app));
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

  it('a deep link to a listed but unreadable workspace names it with its reason; that one cannot be entered', async () => {
    window.history.replaceState(null, '', `/?workspaceRef=${REF_B}`);
    const unreadable = target(REF_B, { readable: false, writable: false, discoveryVerdict: 'conflicting', conflict: true, reason: 'workspace_containment_conflict:x', nextAction: 'Fix the binding.' });
    installFetch({ health: () => healthOf('aggregate'), catalog: [catalogData([target(REF_A), unreadable])] });
    render(createElement(ConsoleTargetGate, null, app));
    await waitFor(() => expect(screen.getAllByTestId('console-target-option')).toHaveLength(2));
    expect(screen.getByTestId('target-deep-link-unreadable').textContent).toContain('components.consoleTarget.deepLinkUnreadable|bb');
    const [first, second] = screen.getAllByTestId('console-target-option') as HTMLButtonElement[];
    expect(first.disabled).toBe(false);
    expect(second.disabled).toBe(true);
    expect(second.textContent).toContain('workspace_containment_conflict:x');
    expect(second.textContent).toContain('Fix the binding.');
  });

  it('with several readable targets and no link, the Owner picks', async () => {
    installFetch({ health: () => healthOf('aggregate'), catalog: [catalogData([target(REF_A), target(REF_B)])] });
    render(createElement(ConsoleTargetGate, null, app));
    await waitFor(() => expect(screen.getAllByTestId('console-target-option')).toHaveLength(2));
    expectChooser();
    expect(screen.getByText('components.consoleTarget.chooseIntro')).toBeTruthy();
    await act(async () => { fireEvent.click(screen.getAllByTestId('console-target-option')[0] as HTMLElement); });
    await expectApp();
    expect(getConsoleTargetState().target?.workspaceRef).toBe(REF_A);
    expect(window.location.search).toBe(`?workspaceRef=${REF_A}`);
  });

  it('with one readable target there is nothing to choose: it is entered', async () => {
    const calls = installFetch({
      health: () => healthOf('aggregate'),
      catalog: [catalogData([target(REF_A), target(REF_B, { readable: false, reason: 'no_governance_state' })])],
    });
    render(createElement(ConsoleTargetGate, null, app));
    await expectApp();
    expect(screen.queryByTestId('console-target-option')).toBeNull();
    expect(getConsoleTargetState().target?.workspaceRef).toBe(REF_A);
    expect(window.location.search).toBe(`?workspaceRef=${REF_A}`);
    // … and the requests the app then makes are addressed to it.
    await request('/api/config/summary');
    expect(addressed(calls.find((call) => call.url === '/api/config/summary'))).toBe(REF_A);
  });

  it('with nothing readable, the choice stays and says why for each one', async () => {
    installFetch({
      health: () => healthOf('aggregate'),
      catalog: [catalogData([
        target(REF_A, { readable: false, writable: false, discoveryVerdict: 'discovered', reason: 'no_governance_state' }),
        target(REF_B, { readable: false, writable: false, discoveryVerdict: 'unavailable', reason: 'directory_missing', nextAction: 'Reinstall PD in that workspace.' }),
      ])],
    });
    render(createElement(ConsoleTargetGate, null, app));
    await waitFor(() => expect(screen.getAllByTestId('console-target-option')).toHaveLength(2));
    expectChooser();
    expect(screen.getByTestId('target-none-readable')).toBeTruthy();
    const [first, second] = screen.getAllByTestId('console-target-option') as HTMLButtonElement[];
    expect(first.disabled).toBe(true);
    expect(second.disabled).toBe(true);
    expect(first.textContent).toContain('no_governance_state');
    expect(second.textContent).toContain('directory_missing');
    expect(second.textContent).toContain('Reinstall PD in that workspace.');
  });

  it('waits for the instance’s first discovery sample instead of showing an empty list', async () => {
    const calls = installFetch({
      health: () => healthOf('aggregate'),
      catalog: [catalogData([], { status: 'pending' }), catalogData([target(REF_A)])],
    });
    render(createElement(ConsoleTargetGate, null, app));
    await expectApp();
    expect(catalogReads(calls)).toHaveLength(2);
    expect(getConsoleTargetState().target?.workspaceRef).toBe(REF_A);
  }, 10_000);

  it('a catalog that cannot be read is a stated failure with a retry, not a blank page', async () => {
    installFetch({
      health: () => healthOf('aggregate'),
      catalog: [{ error: 'internal_error', message: 'pd service status failed' }, catalogData([target(REF_A)])],
    });
    render(createElement(ConsoleTargetGate, null, app));
    await waitFor(() => expect(screen.getByTestId('console-target-failed')).toBeTruthy());
    expect(screen.queryByText(APP)).toBeNull();
    expect(screen.getByTestId('console-target-failed').textContent).toContain('components.consoleTarget.failedTitle');
    await act(async () => { fireEvent.click(screen.getByText('components.consoleTarget.retry')); });
    await expectApp();
    expect(getConsoleTargetState().target?.workspaceRef).toBe(REF_A);
  });

  it('a stale catalog can still be chosen from, and says it is stale', async () => {
    const calls = installFetch({
      health: () => healthOf('aggregate'),
      catalog: [
        catalogData([target(REF_A), target(REF_B)], { status: 'stale', degradedReason: 'service_host_status_timeout' }),
        catalogData([target(REF_A), target(REF_B)]),
      ],
    });
    render(createElement(ConsoleTargetGate, null, app));
    await waitFor(() => expect(screen.getAllByTestId('console-target-option')).toHaveLength(2));
    expect(screen.getByTestId('target-catalog-stale')).toBeTruthy();
    // The refresh button forces a new sample: a POST that answers after it.
    await act(async () => { fireEvent.click(screen.getByTestId('console-target-refresh')); });
    await waitFor(() => expect(screen.queryByTestId('target-catalog-stale')).toBeNull());
    expect(catalogReads(calls).map((call) => call.method)).toEqual(['GET', 'POST']);
  });

  it('a request refused for a stale binding makes the shell re-sample; a target that vanished is asked again', async () => {
    const calls = installFetch({
      health: () => healthOf('aggregate'),
      catalog: [
        catalogData([target(REF_A), target(REF_B)]),
        catalogData([target(REF_B)], { status: 'ready' }),
      ],
      other: () => ({ success: false, error: 'target_stale', message: 'The binding of this target changed.', nextAction: 'Reload.' }),
    });
    window.history.replaceState(null, '', `/?workspaceRef=${REF_A}`);
    render(createElement(ConsoleTargetGate, null, app));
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

  it('“switch workspace” from inside the app returns to the choice — even though the address bar still names a readable target — and nothing is addressed meanwhile', async () => {
    const calls = installFetch({ health: () => healthOf('aggregate'), catalog: [catalogData([target(REF_A), target(REF_B)])] });
    render(createElement(ConsoleTargetGate, null, app));
    await waitFor(() => expect(screen.getAllByTestId('console-target-option')).toHaveLength(2));
    await act(async () => { fireEvent.click(screen.getAllByTestId('console-target-option')[0] as HTMLElement); });
    await expectApp();
    expect(window.location.search).toBe(`?workspaceRef=${REF_A}`);
    await act(async () => { requestTargetChoice(); });
    await waitFor(() => expect(screen.getAllByTestId('console-target-option')).toHaveLength(2));
    expectChooser();
    expect(screen.getByTestId('target-switch-requested')).toBeTruthy();
    expect(getConsoleTargetState().target).toBeNull();
    await request('/api/config/summary');
    expect(addressed(calls[calls.length - 1])).toBe('');
    // Picking the other one enters it.
    await act(async () => { fireEvent.click(screen.getAllByTestId('console-target-option')[1] as HTMLElement); });
    await expectApp();
    expect(getConsoleTargetState().target?.workspaceRef).toBe(REF_B);
    expect(window.location.search).toBe(`?workspaceRef=${REF_B}`);
  });

  it('with a single readable target, “switch workspace” still shows the choice instead of bouncing straight back in', async () => {
    installFetch({ health: () => healthOf('aggregate'), catalog: [catalogData([target(REF_A), target(REF_B, { readable: false, reason: 'no_governance_state' })])] });
    render(createElement(ConsoleTargetGate, null, app));
    await expectApp();
    await act(async () => { requestTargetChoice(); });
    await waitFor(() => expect(screen.getAllByTestId('console-target-option')).toHaveLength(2));
    expectChooser();
  });
});
