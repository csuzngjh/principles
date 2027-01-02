// @vitest-environment jsdom
/**
 * 原则库 across workspaces (SPEC-PD-MULTI-HOST-GOVERNANCE-CONSOLE-001
 * §3.1.3 / §4.2 / §9.1): the REAL catalog page against a stubbed `fetch`, in
 * the all-hosts scope — with two workspaces that hold the SAME principle id.
 * The same id is two records, each judged inside its own workspace (approvals
 * and decision library are that workspace's); the reader pane views the
 * workspace the link names, and the catalog itself stays the scope's.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createElement, type ReactNode } from 'react';
import { MemoryRouter, Route, Routes, useLocation, useParams } from 'react-router-dom';
import { PrinciplesPage } from '../../src/ui/pages/principles/PrinciplesPage.js';
import { RequiresTarget } from '../../src/ui/components/scope/requires-target.js';
import { useWorkspaceStamp } from '../../src/ui/utils/scope-read.js';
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

const translate = (key: string, options?: Record<string, unknown>): string => (options === undefined ? key : `${key}|${JSON.stringify(options)}`);

const REF_A = `ws_${'a'.repeat(24)}`;
const REF_B = `ws_${'b'.repeat(24)}`;
const SAME_ID = 'same-principle';
const NOW = '2026-12-29T03:00:00.000Z';

function target(workspaceRef: string, name: string, hostKinds: string[]): ConsoleTarget {
  return {
    workspaceRef, bindingRevision: `bind_${workspaceRef.slice(3, 5)}-v1`, hostKinds, name,
    discoveryVerdict: 'authorized', readable: true, writable: true, conflict: false, reason: null, nextAction: null,
  };
}
const ALPHA = target(REF_A, 'alpha', ['codex']);
const BETA = target(REF_B, 'beta', ['openclaw']);

function installCatalog(): ConsoleCatalog {
  const parsed = parseConsoleCatalog({
    aggregationProtocolVersion: 1, status: 'ready', sampledAt: NOW, bindingRevision: 'bind_catalog', degradedReason: null, nextAction: null,
    dispatchablePrefixes: ['/api/principles', '/api/approvals'],
    allScopeReads: ['/api/principles', '/api/approvals/grouped'],
    targets: [ALPHA, BETA],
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
const merged = (answers: { of: ConsoleTarget; data: Record<string, unknown>; list: string }[], unread: { of: ConsoleTarget; status: string; reason: string }[] = []): Record<string, unknown> => {
  const sources: Record<string, unknown>[] = answers.map(({ of, data }) => ({ ...stampOf(of), status: 'ok', at: NOW, durationMs: 10, reason: null, message: null, nextAction: null, data }));
  for (const { of, status, reason } of unread) sources.push({ ...stampOf(of), status, at: NOW, durationMs: 3000, reason, message: null, nextAction: null });
  return {
    success: true,
    data: {
      scope: 'all', asOf: NOW, hostKind: null, catalogStatus: 'ready', bindingRevision: 'bind_catalog',
      partial: unread.length > 0, read: { ok: answers.length, total: answers.length + unread.length }, sources,
      merged: {
        [answers[0]?.list ?? 'items']: answers.flatMap(({ of, data }) => ((data[answers[0]?.list ?? 'items'] as unknown[]) ?? []).map((row) => ({ ...(row as Record<string, unknown>), ...stampOf(of) }))),
      },
      nextCursor: null,
    },
  };
};

/** One principle record; its trigger pattern is what the card is titled with. */
const principle = (id: string, title: string): Record<string, unknown> => ({
  id, text: `text of ${title}`, triggerPattern: title, action: 'do', status: 'candidate', priority: 'medium', scope: 'global', domain: null,
  evaluability: 'high', valueScore: 0.5, adherenceRate: 0.5, painPreventedCount: 0, ruleCount: 0, conflictsWithCount: 0,
  createdAt: NOW, updatedAt: NOW, detectedLanguage: 'en',
});
const approvals = (groups: { principleId: string; status: string }[]): Record<string, unknown> => ({
  generatedAt: NOW,
  groups: groups.map((group, index) => ({ ...group, records: [{ id: `approval-${index}`, channel: 'prompt' }] })),
});
const decisionLibrary = (entries: Record<string, unknown> = {}): Record<string, unknown> => ({ schemaVersion: 'current', generatedAt: NOW, entries });

/** The answers of two workspaces that both hold `SAME_ID`; alpha's is approved, beta's is not. */
const TWO_RECORDS = (call: Call): Record<string, unknown> | undefined => {
  if (call.url.startsWith('/api/principles?')) {
    return merged([
      { of: ALPHA, list: 'principles', data: { principles: [principle(SAME_ID, 'alpha principle')], summary: { candidate: 1, probation: 0, active: 0, deprecated: 0, archived: 0, total: 1 }, categories: { candidate: 1 } } },
      { of: BETA, list: 'principles', data: { principles: [principle(SAME_ID, 'beta principle')], summary: { candidate: 1, probation: 0, active: 0, deprecated: 0, archived: 0, total: 1 }, categories: { candidate: 1 } } },
    ]);
  }
  if (call.url === '/api/approvals/grouped') {
    return merged([{ of: ALPHA, list: 'groups', data: approvals([{ principleId: SAME_ID, status: 'approved' }]) }, { of: BETA, list: 'groups', data: approvals([]) }]);
  }
  if (call.url === '/api/principles/owner-decision-library') return { success: true, data: decisionLibrary() };
  return undefined;
};

function LocationProbe(): ReactNode {
  const location = useLocation();
  return createElement('output', { 'data-testid': 'location' }, `${location.pathname}${location.search}`);
}

/** Stands in for the reader: the id it was opened for, and the workspace it is shown in. */
function ReaderProbe(): ReactNode {
  const viewed = useWorkspaceStamp();
  return createElement('output', { 'data-testid': 'reader' }, `${useParams().id}@${viewed?.workspaceName ?? 'none'}`);
}

function mountLibrary(at = '/principles'): void {
  render(createElement(MemoryRouter, { initialEntries: [at] },
    createElement(LocationProbe),
    createElement(Routes, null,
      createElement(Route, { path: '/principles', element: createElement(PrinciplesPage) },
        createElement(Route, { path: ':id', element: createElement(RequiresTarget, null, createElement(ReaderProbe)) })))));
}

const articles = (): HTMLElement[] => [...document.querySelectorAll<HTMLElement>('article')];
const chipOf = (card: HTMLElement): string | null => card.querySelector('[data-testid="source-chip"]')?.getAttribute('title');
const cardOf = (workspace: string): HTMLElement => articles().find((card) => chipOf(card) === workspace) as HTMLElement;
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

describe('the library across workspaces', () => {
  it('the SAME principle id in two workspaces is two records, each judged inside its own workspace', async () => {
    const calls = installFetch(TWO_RECORDS);
    await act(async () => { mountLibrary(); });
    await screen.findByText('alpha principle');
    expect(screen.getByText('beta principle')).toBeTruthy();
    expect(articles().map(chipOf)).toEqual(['alpha', 'beta']);
    // The same id, approved in alpha and not in beta: each card says its own workspace's verdict.
    expect(within(cardOf('alpha')).getByText('principles.govApproved')).toBeTruthy();
    expect(within(cardOf('beta')).getByText('principles.statusCandidate')).toBeTruthy();
    // The catalog is one scope read per list, addressed to no workspace; the
    // decision library — not a merged read — is asked of each workspace on its own.
    const list = calls.find((call) => call.url === '/api/principles?filter=all');
    const grouped = calls.find((call) => call.url === '/api/approvals/grouped');
    expect([scopeOf(list), addressedTo(list), scopeOf(grouped), addressedTo(grouped)]).toEqual(['all', '', 'all', '']);
    const libraries = calls.filter((call) => call.url === '/api/principles/owner-decision-library');
    expect(libraries.map((call) => [addressedTo(call), call.headers[BINDING_REVISION_HEADER]])).toEqual([[REF_A, 'bind_aa-v1'], [REF_B, 'bind_bb-v1']]);
    expect(screen.queryByTestId('read-scope-notice')).toBeNull();
  });

  it("a card opens its principle in the workspace the link names — and the catalog does not reload for it", async () => {
    const calls = installFetch(TWO_RECORDS);
    await act(async () => { mountLibrary(); });
    await screen.findByText('beta principle');
    await act(async () => { fireEvent.click(within(cardOf('beta')).getByText('beta principle')); });
    await screen.findByTestId('reader');
    // The reader views beta: its own principle of that id, not alpha's.
    expect(screen.getByTestId('reader').textContent).toBe(`${SAME_ID}@beta`);
    const location = screen.getByTestId('location').textContent ?? '';
    expect(location).toContain(`/principles/${SAME_ID}?`);
    expect(location).toContain(`workspaceRef=${REF_B}`);
    expect(location).not.toContain(REF_A);
    // The open card is beta's.
    expect(document.querySelectorAll('article[data-selected]')).toHaveLength(1);
    expect(chipOf(document.querySelector('article[data-selected]') as HTMLElement)).toBe('beta');
    // Opening a reader is not a change of what the catalog reads.
    expect(calls.filter((call) => call.url.startsWith('/api/principles?'))).toHaveLength(1);
    expect(screen.getByText('alpha principle')).toBeTruthy();
  });

  it("opening another copy of the same ID replaces the old source, never appends a second ref", async () => {
    installFetch(TWO_RECORDS);
    // A bookmarked list may carry a stale page-local source left by the previous UI.
    await act(async () => { mountLibrary('/principles?workspaceRef=' + REF_A); });
    await screen.findByText('alpha principle');
    await act(async () => { fireEvent.click(within(cardOf('alpha')).getByText('alpha principle')); });
    expect((await screen.findByTestId('reader')).textContent).toBe(SAME_ID + '@alpha');
    await act(async () => { fireEvent.click(within(cardOf('beta')).getByText('beta principle')); });
    expect(screen.getByTestId('reader').textContent).toBe(SAME_ID + '@beta');
    const search = screen.getByTestId('location').textContent?.split('?')[1];
    expect(new URLSearchParams(search).getAll('workspaceRef')).toEqual([REF_B]);
  });

  it('changing the filter while a reader is open still reads the whole scope — not the reader\'s workspace', async () => {
    const calls = installFetch(TWO_RECORDS);
    await act(async () => { mountLibrary(`/principles/${SAME_ID}?workspaceRef=${REF_B}`); });
    await screen.findByText('beta principle');
    expect(screen.getByTestId('reader').textContent).toBe(`${SAME_ID}@beta`);
    await act(async () => { fireEvent.click(screen.getByRole('group', { name: 'principles.filterModeLabel' }).querySelectorAll('button')[0] as HTMLButtonElement); });
    await waitFor(() => { expect(calls.some((call) => call.url === '/api/principles?filter=actionable')).toBe(true); });
    const actionable = calls.find((call) => call.url === '/api/principles?filter=actionable');
    expect([scopeOf(actionable), addressedTo(actionable)]).toEqual(['all', '']);
    await waitFor(() => { expect(articles()).toHaveLength(2); });
  });

  it('a workspace that did not answer is named with its reason — and its absence is not an empty library', async () => {
    installFetch((call) => {
      if (call.url.startsWith('/api/principles?')) return merged([{ of: ALPHA, list: 'principles', data: { principles: [], summary: { candidate: 0, probation: 0, active: 0, deprecated: 0, archived: 0, total: 0 } } }], [{ of: BETA, status: 'timeout', reason: 'source_timeout' }]);
      if (call.url === '/api/approvals/grouped') return merged([{ of: ALPHA, list: 'groups', data: approvals([]) }, { of: BETA, list: 'groups', data: approvals([]) }]);
      if (call.url === '/api/principles/owner-decision-library') return { success: true, data: decisionLibrary() };
      return undefined;
    });
    await act(async () => { mountLibrary(); });
    const notice = await screen.findByTestId('read-scope-notice');
    expect([notice.getAttribute('data-ok'), notice.getAttribute('data-total')]).toEqual(['1', '2']);
    expect(within(notice).getAllByTestId('source-failed').map((node) => [node.getAttribute('data-status'), node.getAttribute('data-reason')])).toEqual([['timeout', 'source_timeout']]);
    await waitFor(() => { expect(document.querySelector('[role="status"][aria-label^="principles.loading"]')).toBeNull(); });
    expect(screen.queryByTestId('principles-empty-state')).toBeNull();
    expect(articles()).toHaveLength(0);
  });

  it("a workspace whose decision library could not be read is named too, while its principles stay listed", async () => {
    installFetch((call) => {
      if (call.url === '/api/principles/owner-decision-library' && call.headers[WORKSPACE_REF_HEADER] === REF_B) return { success: false, error: 'library_unread' };
      return TWO_RECORDS(call);
    });
    await act(async () => { mountLibrary(); });
    await screen.findByText('beta principle');
    const notice = await screen.findByTestId('read-scope-notice');
    const failed = within(notice).getAllByTestId('source-failed');
    expect(failed.map((node) => [node.getAttribute('data-status'), node.getAttribute('data-reason')])).toEqual([['error', 'library_unread']]);
    // Named as the workspace it is.
    expect(failed[0]?.textContent).toContain('"name":"beta"');
    expect(articles()).toHaveLength(2);
  });

  it('an answer of a filter just left does not land on the new one — the late response is dropped (§9.1 旧响应迟到)', async () => {
    const pending: { resolve: (value: unknown) => void }[] = [];
    const calls: Call[] = [];
    const reply = (body: Record<string, unknown>): unknown => ({ ok: true, status: 200, json: async () => body });
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), 'http://127.0.0.1:3100');
      const call: Call = { url: `${url.pathname}${url.search}`, method: init?.method ?? 'GET', headers: { ...((init?.headers ?? {}) as Record<string, string>) }, body: init?.body };
      calls.push(call);
      if (call.url === '/api/principles?filter=all') {
        // The first filter's answer is held back — it will arrive after the filter was left.
        return new Promise((resolve) => { pending.push({ resolve }); });
      }
      if (call.url === '/api/principles?filter=actionable') {
        return Promise.resolve(reply(merged([
          { of: BETA, list: 'principles', data: { principles: [principle('act-1', 'actionable principle')], summary: { candidate: 1, probation: 0, active: 0, deprecated: 0, archived: 0, total: 1 }, categories: { candidate: 1 } } },
        ])));
      }
      if (call.url === '/api/approvals/grouped') {
        return Promise.resolve(reply(merged([
          { of: ALPHA, list: 'groups', data: approvals([]) },
          { of: BETA, list: 'groups', data: approvals([]) },
        ])));
      }
      if (call.url === '/api/principles/owner-decision-library') return Promise.resolve(reply(decisionLibrary()));
      return Promise.resolve({ ok: false, status: 500, json: async () => ({ error: 'not_in_fixture' }) });
    }));
    await act(async () => { mountLibrary(); });
    await waitFor(() => { expect(calls.some((call) => call.url === '/api/principles?filter=all')).toBe(true); });
    // Leave the filter while its answer is still on the way.
    await act(async () => { fireEvent.click(screen.getByRole('group', { name: 'principles.filterModeLabel' }).querySelectorAll('button')[0] as HTMLButtonElement); });
    await screen.findByText('actionable principle');
    // The left filter's answer arrives now — on nothing.
    await act(async () => {
      for (const { resolve } of pending.splice(0)) {
        resolve(reply(merged([
          { of: ALPHA, list: 'principles', data: { principles: [principle('stale-1', 'stale all-filter principle')], summary: { candidate: 1, probation: 0, active: 0, deprecated: 0, archived: 0, total: 1 }, categories: { candidate: 1 } } },
        ])));
      }
    });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(screen.queryByText('stale all-filter principle')).toBeNull();
    expect(screen.getByText('actionable principle')).toBeTruthy();
    expect(articles()).toHaveLength(1);
  });
});
