// @vitest-environment jsdom
/**
 * 生效情况 across workspaces (SPEC-PD-MULTI-HOST-GOVERNANCE-CONSOLE-001
 * §3.1.5 / §3.1.7 / §4.3 / §9.1): the REAL page against a stubbed `fetch`, in
 * the all-hosts scope — two workspaces that hold the SAME activation id, one
 * of them shared by two hosts. A record is its own workspace's, a row's action
 * goes to that workspace, a whole-workspace control is shown and acts per
 * workspace (never broadcast), and a shared workspace says what a pause of it
 * touches. A link that names a workspace opens that workspace's own full page.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createElement, type ReactNode } from 'react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { ActivationPage } from '../../src/ui/pages/activation/ActivationPage.js';
import {
  BINDING_REVISION_HEADER,
  parseConsoleCatalog,
  SCOPE_HEADER,
  WORKSPACE_REF_HEADER,
  type ConsoleCatalog,
  type ConsoleTarget,
  type ItemSource,
} from '../../src/ui/utils/console-target.js';
import { applyConsoleCatalog, resetConsoleTargetState, setConsoleScopeMode } from '../../src/ui/utils/console-target-store.js';

vi.mock('react-i18next', async (original) => ({
  ...(await original<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: translate, i18n: { language: 'zh-CN' } }),
}));
vi.mock('sonner', () => ({ toast: Object.assign(vi.fn(), { error: vi.fn(), info: vi.fn(), success: vi.fn() }) }));

const translate = (key: string, options?: Record<string, unknown>): string => (options === undefined ? key : `${key}|${JSON.stringify(options)}`);

const REF_A = `ws_${'a'.repeat(24)}`;
const REF_B = `ws_${'b'.repeat(24)}`;
const REF_C = `ws_${'c'.repeat(24)}`;
const SAME_ID = 'same-activation';
const NOW = '2026-12-29T03:00:00.000Z';
const LIST_PATH = '/api/activations?view=reviewed-prompts';

function target(workspaceRef: string, name: string, hostKinds: string[]): ConsoleTarget {
  return {
    workspaceRef, bindingRevision: `bind_${workspaceRef.slice(3, 5)}-v1`, hostKinds, name,
    discoveryVerdict: 'authorized', readable: true, writable: true, conflict: false, reason: null, nextAction: null,
  };
}
const ALPHA = target(REF_A, 'alpha', ['codex']);
/** Shared by two hosts: whatever acts on the whole workspace is both hosts' business (§4.3). */
const BETA = target(REF_B, 'beta', ['openclaw', 'codex']);
const GAMMA = target(REF_C, 'gamma', ['workbuddy']);

function installCatalog(targets: readonly ConsoleTarget[] = [ALPHA, BETA]): ConsoleCatalog {
  const parsed = parseConsoleCatalog({
    aggregationProtocolVersion: 1, status: 'ready', sampledAt: NOW, bindingRevision: 'bind_catalog', degradedReason: null, nextAction: null,
    dispatchablePrefixes: ['/api/activations', '/api/receipts', '/api/principles', '/api/rule-policy', '/api/lifecycle'],
    allScopeReads: ['/api/activations'],
    targets: [...targets],
  });
  if (parsed === null) throw new Error('fixture catalog does not parse');
  return parsed;
}

const stampOf = (of: ConsoleTarget): ItemSource => ({ workspaceRef: of.workspaceRef, bindingRevision: of.bindingRevision, workspaceName: of.name, workspaceHostKinds: [...of.hostKinds] });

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

/** A merged read as the server shapes it: each workspace's whole answer, the merged rows stamped. */
const merged = (answers: { of: ConsoleTarget; data: Record<string, unknown> }[], unread: { of: ConsoleTarget; status: string; reason: string }[] = []): Record<string, unknown> => {
  const sources: Record<string, unknown>[] = answers.map(({ of, data }) => ({ ...stampOf(of), status: 'ok', at: NOW, durationMs: 10, reason: null, message: null, nextAction: null, data }));
  for (const { of, status, reason } of unread) sources.push({ ...stampOf(of), status, at: NOW, durationMs: 3000, reason, message: null, nextAction: null });
  return {
    success: true,
    data: {
      scope: 'all', asOf: NOW, hostKind: null, catalogStatus: 'ready', bindingRevision: 'bind_catalog',
      partial: unread.length > 0, read: { ok: answers.length, total: answers.length + unread.length }, sources,
      merged: { activations: answers.flatMap(({ of, data }) => ((data.activations as unknown[]) ?? []).map((row) => ({ ...(row as Record<string, unknown>), ...stampOf(of) }))) },
      nextCursor: null,
    },
  };
};

const activation = (id: string, overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  activationId: id, artifactId: `artifact-${id}`, principleId: `principle-${id}`, channel: 'prompt', action: 'prompt_activate',
  targetRef: 'prompt', activatedAt: NOW, status: 'active', reviewedPromptPreview: `prompt of ${id}`, ...overrides,
});
/** One workspace's whole answer to the activations route. */
const workspaceData = (activations: Record<string, unknown>[], extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  activations, status: 'ok', enforcement: { state: 'healthy' }, ...extra,
});

/** Alpha holds one prompt activation; beta holds the same id plus a live rule it can pause. */
const TWO_WORKSPACES = (): Record<string, unknown> => merged([
  { of: ALPHA, data: workspaceData([activation(SAME_ID)]) },
  { of: BETA, data: workspaceData([activation(SAME_ID), activation('live-rule', { channel: 'code_tool_hook', action: 'code_tool_hook_live_activate' })], { globalPause: { status: 'clear', canPause: true } }) },
]);

function LocationProbe(): ReactNode {
  const location = useLocation();
  return createElement('output', { 'data-testid': 'location' }, `${location.pathname}${location.search}`);
}

function mountActivation(at = '/activation'): void {
  render(createElement(MemoryRouter, { initialEntries: [at] },
    createElement(LocationProbe),
    createElement(Routes, null, createElement(Route, { path: '/activation', element: createElement(ActivationPage) }))));
}

const rows = (): HTMLElement[] => [...document.querySelectorAll<HTMLElement>('[data-testid="activation-row"]')];
const chipOf = (node: Element): string | null => node.querySelector('[data-testid="source-chip"]')?.getAttribute('title');
const rowOf = (workspace: string, id = SAME_ID): HTMLElement => rows().find((row) => chipOf(row) === workspace && row.getAttribute('data-activation') === id) as HTMLElement;
const workspacePanel = (workspace: string): HTMLElement => document.querySelector(`[data-testid="activation-workspace"][data-workspace="${workspace === 'alpha' ? REF_A : workspace === 'beta' ? REF_B : REF_C}"]`) as HTMLElement;
const scopeOf = (call: Call | undefined): string | undefined => call?.headers[SCOPE_HEADER];
const addressedTo = (call: Call | undefined): string => call?.headers[WORKSPACE_REF_HEADER] ?? '';

beforeEach(() => {
  setConsoleScopeMode('aggregate');
  applyConsoleCatalog(installCatalog());
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  resetConsoleTargetState();
});

describe('the overview across workspaces', () => {
  it('the SAME activation id in two workspaces is two rows, each naming its workspace; each workspace keeps its own counts', async () => {    const calls = installFetch((call) => (call.url === LIST_PATH ? TWO_WORKSPACES() : undefined));
    await act(async () => { mountActivation(); });
    await screen.findByText('principle-live-rule');
    expect(rows().map((row) => [chipOf(row), row.getAttribute('data-activation')])).toEqual([['alpha', SAME_ID], ['beta', SAME_ID], ['beta', 'live-rule']]);
    // One scope read, addressed to no workspace.
    const list = calls.find((call) => call.url === LIST_PATH);
    expect(calls.filter((call) => call.url === LIST_PATH)).toHaveLength(1);
    expect([scopeOf(list), addressedTo(list)]).toEqual(['all', '']);
    // A panel per workspace; the counts are each workspace's own (beta: two, alpha: one) — never one sum.
    expect(document.querySelectorAll('[data-testid="activation-workspace"]')).toHaveLength(2);
    expect(workspacePanel('alpha').textContent).toContain('pages.activation.summaryLive|{"count":1}');
    expect(workspacePanel('beta').textContent).toContain('pages.activation.summaryLive|{"count":2}');
    expect(screen.getByTestId('activation-across-intro').textContent).toContain('pages.activation.acrossIntro');
    expect(screen.queryByTestId('read-scope-notice')).toBeNull();
  });

  it('§9.1 — THREE workspaces holding the same activation id: three rows and three panels; disabling one reaches that workspace alone', async () => {
    applyConsoleCatalog(installCatalog([ALPHA, BETA, GAMMA]));
    const calls = installFetch((call) => {
      if (call.url === `/api/activations/${SAME_ID}/disable` && call.method === 'POST') {
        return { success: true, data: { activationId: SAME_ID, status: 'deactivated' } };
      }
      return call.url === LIST_PATH ? merged([
        { of: ALPHA, data: workspaceData([activation(SAME_ID)]) },
        { of: BETA, data: workspaceData([activation(SAME_ID)]) },
        { of: GAMMA, data: workspaceData([activation(SAME_ID)]) },
      ]) : undefined;
    });
    await act(async () => { mountActivation(); });
    await waitFor(() => { expect(rows()).toHaveLength(3); });
    expect(rows().map((row) => [chipOf(row), row.getAttribute('data-activation')])).toEqual([['alpha', SAME_ID], ['beta', SAME_ID], ['gamma', SAME_ID]]);
    expect(document.querySelectorAll('[data-testid="activation-workspace"]')).toHaveLength(3);
    // The disable goes to gamma — the third workspace holding the id, not the first.
    await act(async () => { fireEvent.click(within(rowOf('gamma')).getByTestId('activation-row-disable')); });
    await act(async () => { fireEvent.click(within(rowOf('gamma')).getByTestId('activation-row-confirm')); });
    const disables = calls.filter((call) => call.url.endsWith('/disable'));
    expect(disables).toHaveLength(1);
    expect([addressedTo(disables[0]), disables[0].method]).toEqual([REF_C, 'POST']);
    await waitFor(() => { expect(rowOf('gamma').getAttribute('data-status')).toBe('deactivated'); });
    expect(rowOf('alpha').getAttribute('data-status')).toBe('active');
    expect(rowOf('beta').getAttribute('data-status')).toBe('active');
  });

  it('§9.1 — confirming a disable twice in the same instant hits the record once — the write is not repeated', async () => {
    const calls = installFetch((call) => {
      if (call.url === `/api/activations/${SAME_ID}/disable` && call.method === 'POST') {
        return { success: true, data: { activationId: SAME_ID, status: 'deactivated' } };
      }
      return call.url === LIST_PATH ? merged([{ of: ALPHA, data: workspaceData([activation(SAME_ID)]) }]) : undefined;
    });
    await act(async () => { mountActivation(); });
    await screen.findByText(`prompt of ${SAME_ID}`);
    await act(async () => { fireEvent.click(within(rowOf('alpha')).getByTestId('activation-row-disable')); });
    const confirm = within(rowOf('alpha')).getByTestId('activation-row-confirm');
    await act(async () => { fireEvent.click(confirm); fireEvent.click(confirm); });
    const disables = calls.filter((call) => call.url.endsWith('/disable'));
    expect(disables).toHaveLength(1);
    expect(addressedTo(disables[0])).toBe(REF_A);
  });

  it("disabling a row goes to the workspace whose record it is — never to the one holding the same id", async () => {
    let betaDisabled = false;
    const calls = installFetch((call) => {
      if (call.url === `/api/activations/${SAME_ID}/disable` && call.method === 'POST') {
        betaDisabled = addressedTo(call) === REF_B;
        return { success: true, data: { activationId: SAME_ID, status: 'deactivated' } };
      }
      return call.url === LIST_PATH ? merged([
        { of: ALPHA, data: workspaceData([activation(SAME_ID)]) },
        { of: BETA, data: workspaceData([{ ...(betaDisabled ? activation(SAME_ID, { status: 'deactivated' }) : activation(SAME_ID)) }, activation('live-rule', { channel: 'code_tool_hook', action: 'code_tool_hook_live_activate' })]) },
      ]) : undefined;
    });
    await act(async () => { mountActivation(); });
    await screen.findByText('principle-live-rule');
    await act(async () => { fireEvent.click(within(rowOf('beta')).getByTestId('activation-row-disable')); });
    await act(async () => { fireEvent.click(within(rowOf('beta')).getByTestId('activation-row-confirm')); });
    await waitFor(() => { expect(calls.filter((call) => call.method === 'POST')).toHaveLength(1); });
    const post = calls.find((call) => call.method === 'POST') as Call;
    expect([post.url, addressedTo(post), post.headers[BINDING_REVISION_HEADER], scopeOf(post)]).toEqual([`/api/activations/${SAME_ID}/disable`, REF_B, 'bind_bb-v1', undefined]);
    // Only beta's record is deactivated (it leaves the active list for the history); alpha's same-numbered one is still active.
    await waitFor(() => { expect(rowOf('beta')?.getAttribute('data-status')).toBe('deactivated'); });
    expect(rowOf('alpha')?.getAttribute('data-status')).toBe('active');
  });

  it('the pause control is per workspace: it acts inside that one workspace, and a workspace two hosts share says so first', async () => {
    const calls = installFetch((call) => {
      if (call.url === '/api/activations/emergency-pause' && call.method === 'POST') return { success: true, data: { status: 'paused', pauseId: 'pause-1', version: 1 } };
      return call.url === LIST_PATH ? TWO_WORKSPACES() : undefined;
    });
    await act(async () => { mountActivation(); });
    await screen.findByText('principle-live-rule');
    // Only beta can pause (it holds a live rule and its pause state allows it); there is no all-hosts button.
    expect(within(workspacePanel('alpha')).queryByTestId('activation-pause-all')).toBeNull();
    const pause = within(workspacePanel('beta')).getByTestId('activation-pause-all');
    // §4.3: the whole-workspace action names every host the workspace is shared by.
    const shared = within(workspacePanel('beta')).getByTestId('activation-pause-shared').textContent ?? '';
    expect(shared).toContain('openclaw');
    expect(shared).toContain('codex');
    expect(within(workspacePanel('alpha')).queryByTestId('activation-pause-shared')).toBeNull();
    await act(async () => { fireEvent.click(pause); });
    await waitFor(() => { expect(calls.filter((call) => call.method === 'POST')).toHaveLength(1); });
    const post = calls.find((call) => call.method === 'POST') as Call;
    expect([post.url, addressedTo(post), post.headers[BINDING_REVISION_HEADER], scopeOf(post)]).toEqual(['/api/activations/emergency-pause', REF_B, 'bind_bb-v1', undefined]);
    // Nothing was sent to alpha on beta's behalf.
    expect(calls.filter((call) => addressedTo(call) === REF_A)).toHaveLength(0);
  });

  it("a workspace's panel and a row each open that workspace's own page, the row naming its record", async () => {
    // Asked across, the scope's answer; asked of one workspace, that workspace's own.
    const calls = installFetch((call) => (call.url === LIST_PATH ? (scopeOf(call) === 'all' ? TWO_WORKSPACES() : { success: true, data: workspaceData([activation(SAME_ID)]) }) : undefined));
    await act(async () => { mountActivation(); });
    await screen.findByText('principle-live-rule');
    const rowLink = within(rowOf('beta')).getByTestId('activation-row-open');
    expect(rowLink.getAttribute('href')).toContain(`workspaceRef=${encodeURIComponent(REF_B)}`);
    expect(rowLink.getAttribute('href')).toContain(`activationId=${SAME_ID}`);
    await act(async () => { fireEvent.click(within(workspacePanel('alpha')).getByTestId('activation-workspace-open')); });
    await waitFor(() => { expect(screen.getByTestId('location').textContent).toContain(`workspaceRef=${REF_A}`); });
    expect(screen.getByTestId('location').textContent).not.toContain(REF_B);
    // The full page of alpha opened, reading alpha alone.
    await waitFor(() => { expect(calls.some((call) => call.url === LIST_PATH && addressedTo(call) === REF_A)).toBe(true); });
    expect(document.querySelectorAll('[data-testid="activation-workspace"]')).toHaveLength(0);
  });

  it('a workspace that did not answer is named with its reason — and only the ones that answered are shown', async () => {
    installFetch((call) => (call.url === LIST_PATH
      ? merged([{ of: ALPHA, data: workspaceData([activation(SAME_ID)]) }], [{ of: BETA, status: 'timeout', reason: 'source_timeout' }])
      : undefined));
    await act(async () => { mountActivation(); });
    const notice = await screen.findByTestId('read-scope-notice');
    expect([notice.getAttribute('data-ok'), notice.getAttribute('data-total')]).toEqual(['1', '2']);
    expect(within(notice).getAllByTestId('source-failed').map((node) => [node.getAttribute('data-status'), node.getAttribute('data-reason')])).toEqual([['timeout', 'source_timeout']]);
    expect(document.querySelectorAll('[data-testid="activation-workspace"]')).toHaveLength(1);
    expect(chipOf(workspacePanel('alpha'))).toBe('alpha');
    expect(screen.queryByTestId('activation-empty-goto-today')).toBeNull();
  });

  it('a workspace the route itself could not read (it answered "degraded") is shown unread — no count is printed over it', async () => {
    installFetch((call) => (call.url === LIST_PATH
      ? merged([
        { of: ALPHA, data: workspaceData([activation(SAME_ID)]) },
        { of: BETA, data: workspaceData([], { status: 'degraded', reason: 'activation read failed: database is locked' }) },
      ])
      : undefined));
    await act(async () => { mountActivation(); });
    await screen.findByText(`prompt of ${SAME_ID}`);
    const beta = workspacePanel('beta');
    expect(beta.getAttribute('data-read')).toBe('false');
    expect(within(beta).getByTestId('activation-workspace-unread').textContent).toBe('pages.activation.workspaceUnread');
    expect(within(beta).getByTestId('activation-workspace-degraded').textContent).toContain('database is locked');
    // Not one count over what was not read; the workspace that answered keeps its own.
    expect(within(beta).queryByText(/^pages\.activation\.summary/)).toBeNull();
    expect(within(workspacePanel('alpha')).getByText(/^pages\.activation\.summaryLive/)).toBeTruthy();
  });

  it('a workspace that was never initialized (no ledger) is named so — not as a binding that cannot be read', async () => {
    installFetch((call) => (call.url === LIST_PATH
      ? merged([{ of: ALPHA, data: workspaceData([activation(SAME_ID)]) }], [{ of: BETA, status: 'unavailable', reason: 'ledger_missing' }])
      : undefined));
    await act(async () => { mountActivation(); });
    const notice = await screen.findByTestId('read-scope-notice');
    const failed = within(notice).getByTestId('source-failed');
    expect([failed.getAttribute('data-status'), failed.getAttribute('data-reason')]).toEqual(['unavailable', 'ledger_missing']);
    // The reason's own words stand in the label's place — in both languages, as the Owner reads them.
    expect(failed.textContent).toMatch(/"reason":"components\.scope\.reasonCode\.ledger_missing/);
    const words = ['zh-CN', 'en'].map((language) => (JSON.parse(readFileSync(resolve('src/ui/i18n', `${language}.json`), 'utf8')) as { components: { scope: { reasonCode: Record<string, string> } } }).components.scope.reasonCode.ledger_missing);
    expect(words.every((word) => typeof word === 'string' && word.length > 0)).toBe(true);
  });
});

describe('one workspace\'s own page inside the all-hosts scope', () => {
  it('a link that names a workspace opens that workspace\'s full page, and every request of it reaches that workspace', async () => {
    const calls = installFetch((call) => (call.url === LIST_PATH
      ? { success: true, data: workspaceData([activation(SAME_ID), activation('live-rule', { channel: 'code_tool_hook', action: 'code_tool_hook_live_activate' })]) }
      : undefined));
    await act(async () => { mountActivation(`/activation?workspaceRef=${REF_B}`); });
    await waitFor(() => { expect(calls.some((call) => call.url === LIST_PATH && addressedTo(call) === REF_B)).toBe(true); });
    // The one-workspace page — not the overview — and nothing of it read across or reached alpha.
    expect(screen.queryByTestId('activation-across-intro')).toBeNull();
    expect(document.querySelectorAll('[data-testid="activation-workspace"]')).toHaveLength(0);
    expect(calls.filter((call) => scopeOf(call) !== undefined)).toHaveLength(0);
    expect(calls.filter((call) => addressedTo(call) === REF_A)).toHaveLength(0);
    const list = calls.find((call) => call.url === LIST_PATH) as Call;
    expect([addressedTo(list), list.headers[BINDING_REVISION_HEADER]]).toEqual([REF_B, 'bind_bb-v1']);
  });

  it('without a named workspace the same route is the overview', async () => {
    installFetch((call) => (call.url === LIST_PATH ? TWO_WORKSPACES() : undefined));
    await act(async () => { mountActivation(); });
    await screen.findByText('principle-live-rule');
    expect(screen.getByTestId('activation-across-intro')).toBeTruthy();
  });
});
