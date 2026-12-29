// @vitest-environment jsdom
/**
 * 痛苦信号 across workspaces (SPEC-PD-MULTI-HOST-GOVERNANCE-CONSOLE-001
 * §3.1.3 / §4.2 / §9.1): the REAL page against a stubbed `fetch`, in the
 * all-hosts scope — with two workspaces that hold the SAME signal id and the
 * SAME evidence id. Every row says which workspace it is a record of, and the
 * row's own action lands in that workspace, never in its namesake.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createElement, type ReactNode } from 'react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { PainPage } from '../../src/ui/pages/pain/PainPage.js';
import {
  BINDING_REVISION_HEADER,
  parseConsoleCatalog,
  WORKSPACE_REF_HEADER,
  SCOPE_HEADER, SCOPE_ALL,
  type ConsoleCatalog,
  type ConsoleTarget,
  type ItemSource,
} from '../../src/ui/utils/console-target.js';
import { selectConsoleTarget, applyConsoleCatalog, resetConsoleTargetState, setConsoleScopeMode } from '../../src/ui/utils/console-target-store.js';

// The page loads the real i18n module too (for its date formatter): keep the rest of the library, replace the hook.
vi.mock('react-i18next', async (original) => ({
  ...(await original<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: translate, i18n: { language: 'zh-CN' } }),
}));
// The panel's toast library paints outside this page's concern.
vi.mock('sonner', () => ({ toast: Object.assign(vi.fn(), { error: vi.fn(), info: vi.fn(), success: vi.fn() }) }));

const translate = (key: string, options?: Record<string, unknown>): string => (options === undefined ? key : `${key}|${JSON.stringify(options)}`);

const REF_A = `ws_${'a'.repeat(24)}`;
const REF_B = `ws_${'b'.repeat(24)}`;
const SAME_ID = 'same-id';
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
    dispatchablePrefixes: ['/api/pain-inbox', '/api/evidence-chain'],
    allScopeReads: ['/api/pain-inbox', '/api/evidence-chain'],
    targets: [ALPHA, BETA],
  });
  if (parsed === null) throw new Error('fixture catalog does not parse');
  return parsed;
}

const stampOf = (of: ConsoleTarget): ItemSource => ({ workspaceRef: of.workspaceRef, bindingRevision: of.bindingRevision, workspaceName: of.name, workspaceHostKinds: [...of.hostKinds] });

interface Call { url: string; method: string; headers: Record<string, string>; body: unknown }

function installFetch(answer: (call: Call) => Record<string, unknown> | undefined | Promise<Record<string, unknown> | undefined>): Call[] {
  const calls: Call[] = [];
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), 'http://127.0.0.1:3100');
    const call: Call = { url: `${url.pathname}${url.search}`, method: init?.method ?? 'GET', headers: { ...((init?.headers ?? {}) as Record<string, string>) }, body: init?.body };
    calls.push(call);
    const reply = (await answer(call)) ?? { success: false, error: 'not_in_fixture' };
    const ok = reply.success === true;
    return { ok, status: ok ? 200 : 500, json: async () => (ok ? reply : { error: reply.error, message: reply.error }) };
  }));
  return calls;
}

const addressedTo = (call: Call | undefined): string => call?.headers[WORKSPACE_REF_HEADER] ?? '';
const revisionOf = (call: Call | undefined): string => call?.headers[BINDING_REVISION_HEADER] ?? '';

/** A merged read as the server shapes it: each workspace's whole answer, the merged rows stamped. */
const merged = (answers: { of: ConsoleTarget; data: Record<string, unknown>; list: string }[]): Record<string, unknown> => {
  const sources = answers.map(({ of, data }) => ({ ...stampOf(of), status: 'ok', at: NOW, durationMs: 10, reason: null, message: null, nextAction: null, data }));
  return {
    success: true,
    data: {
      scope: 'all', asOf: NOW, hostKind: null, catalogStatus: 'ready', bindingRevision: 'bind_catalog', partial: false, read: { ok: sources.length, total: sources.length }, sources,
      merged: { [answers[0]?.list ?? 'items']: answers.flatMap(({ of, data }, index) => ((data[answers[index]?.list ?? 'items'] as unknown[]) ?? []).map((row) => ({ ...(row as Record<string, unknown>), ...stampOf(of) }))) },
      nextCursor: null,
    },
  };
};

const signal = (id: string, hostKind: string, excerpt: string): Record<string, unknown> => ({
  id, source: 'fixture', hostKind, signalKind: 'owner_correction', excerpt, createdAt: NOW, expiresAt: '2026-12-30T03:00:00.000Z', status: 'inbox_candidate',
});
const evidence = (id: string, hostKind: string, summary: string): Record<string, unknown> => ({
  id, sourceKind: 'user_correction', state: 'evidence-only', summary, hostKind, observedAt: NOW,
  correctionEvidence: { text: `Original words ${summary}`, ownerManual: true },
});

function LocationProbe(): ReactNode {
  const location = useLocation();
  return createElement('output', { 'data-testid': 'location' }, `${location.pathname}${location.search}`);
}

function mountPain(): void {
  render(createElement(MemoryRouter, { initialEntries: ['/pain'] }, createElement(Routes, null,
    createElement(Route, { path: '/pain', element: createElement(PainPage) }),
    createElement(Route, { path: '*', element: createElement(LocationProbe) }))));
}

beforeEach(() => {
  setConsoleScopeMode('aggregate');
  applyConsoleCatalog(installCatalog());
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  resetConsoleTargetState();
});

describe('the inbox across workspaces', () => {
  it('discards a late inbox response after switching workspace in place', async () => {
    let release: () => void = () => {};
    const pending = new Promise<void>(resolve => { release = resolve; });
    const calls = installFetch(async call => {
      if (!call.url.startsWith('/api/pain-inbox')) return undefined;
      const alpha = call.headers[WORKSPACE_REF_HEADER] === REF_A;
      if (alpha) await pending;
      return { success: true, data: {items: [signal(SAME_ID, alpha ? 'codex' : 'openclaw', alpha ? 'old signal' : 'new signal')]} };
    });
    selectConsoleTarget(ALPHA);
    await act(async () => { mountPain(); });
    await waitFor(() => expect(calls.some(c => c.headers[WORKSPACE_REF_HEADER] === REF_A)).toBe(true));
    await act(async () => { selectConsoleTarget(BETA); });
    await screen.findByText('new signal');
    await act(async () => { release(); await pending; });
    expect(screen.queryByText('old signal')).toBeNull();
    expect(screen.getByText('new signal')).toBeTruthy();
  });

  it('two workspaces holding the SAME signal id are two rows, each naming its workspace', async () => {
    installFetch((call) => (call.url.startsWith('/api/pain-inbox')
      ? merged([{ of: ALPHA, list: 'items', data: { items: [signal(SAME_ID, 'codex', 'alpha signal')] } }, { of: BETA, list: 'items', data: { items: [signal(SAME_ID, 'openclaw', 'beta signal')] } }])
      : undefined));
    await act(async () => { mountPain(); });
    await screen.findByText('alpha signal');
    expect(screen.getByText('beta signal')).toBeTruthy();
    const cards = document.querySelectorAll('article');
    expect(cards).toHaveLength(2);
    expect([...cards].map((card) => card.querySelector('[data-testid="source-chip"]')?.getAttribute('title'))).toEqual(['alpha', 'beta']);
    // One scope read; nothing addressed to one workspace for a list.
    expect(screen.queryByTestId('read-scope-notice')).toBeNull();
  });

  it("confirming one workspace's signal posts to that workspace — never to the one holding the same id", async () => {
    let betaResolved = false;
    const calls = installFetch((call) => {
      if (call.method === 'POST') { betaResolved = true; return { success: true, data: { ok: true, disposition: 'acknowledged_observation' } }; }
      // As the server would after the decision: beta's signal is gone from its inbox.
      return call.url.startsWith('/api/pain-inbox')
        ? merged([
          { of: ALPHA, list: 'items', data: { items: [signal(SAME_ID, 'codex', 'alpha signal')] } },
          { of: BETA, list: 'items', data: { items: betaResolved ? [] : [signal(SAME_ID, 'openclaw', 'beta signal')] } },
        ])
        : undefined;
    });
    await act(async () => { mountPain(); });
    await screen.findByText('beta signal');
    const betaCard = [...document.querySelectorAll('article')].find((card) => card.textContent?.includes('beta signal')) as HTMLElement;
    fireEvent.click(within(betaCard).getByText('pages.painInbox.confirmPain'));
    await waitFor(() => { expect(calls.filter((call) => call.method === 'POST')).toHaveLength(1); });
    const post = calls.find((call) => call.method === 'POST') as Call;
    expect([post.url, addressedTo(post), revisionOf(post)]).toEqual(['/api/pain-inbox/same-id/approve', REF_B, 'bind_bb-v1']);
    // Only beta's row left the list; alpha's same-numbered signal is still there, still its own workspace's.
    await waitFor(() => { expect(document.querySelectorAll('article')).toHaveLength(1); });
    expect(document.querySelector('article')?.textContent).toContain('alpha signal');
    expect(document.querySelector('article [data-testid="source-chip"]')?.getAttribute('title')).toBe('alpha');
  });
  it('overlapping confirmations preserve both row targets and never narrow a later all-hosts read', async () => {
    const resolved = new Set<string>();
    const releases = new Map<string, () => void>();
    const calls = installFetch(async (call) => {
      if (call.method === 'POST') {
        const ref = addressedTo(call);
        await new Promise<void>(resolve => releases.set(ref, resolve));
        resolved.add(ref);
        return { success: true, data: { ok: true, disposition: 'acknowledged_observation' } };
      }
      if (!call.url.startsWith('/api/pain-inbox')) return undefined;
      return merged([ALPHA, BETA].map(of => ({ of, list: 'items', data: { items: [
        signal('remaining', of.hostKinds[0]!, `${of.name} remaining`),
        ...(resolved.has(of.workspaceRef) ? [] : [signal(SAME_ID, of.hostKinds[0]!, `${of.name} signal`)]),
      ] } })));
    });
    await act(async () => { mountPain(); });
    await screen.findByText('alpha signal');
    for (const name of ['alpha signal', 'beta signal']) {
      const card = [...document.querySelectorAll('article')].find(row => row.textContent?.includes(name));
      expect(card).toBeDefined();
      fireEvent.click(within(card as HTMLElement).getByText('pages.painInbox.confirmPain'));
    }
    await waitFor(() => expect(releases.size).toBe(2));
    expect(calls.filter(call => call.method === 'POST').map(call => [addressedTo(call), revisionOf(call)])).toEqual([[REF_A, ALPHA.bindingRevision], [REF_B, BETA.bindingRevision]]);
    // A finishes before B: an ambient async target stack would restore stale A.
    await act(async () => { releases.get(REF_A)!(); });
    await act(async () => { releases.get(REF_B)!(); });
    await waitFor(() => expect(screen.queryByText('beta signal')).toBeNull());
    const previousReads = calls.filter(call => call.method === 'GET' && call.url.startsWith('/api/pain-inbox')).length;
    await act(async () => { fireEvent.click(screen.getByText('common.refresh')); });
    await waitFor(() => expect(calls.filter(call => call.method === 'GET' && call.url.startsWith('/api/pain-inbox')).length).toBeGreaterThan(previousReads));
    const lastRead = calls.filter(call => call.method === 'GET' && call.url.startsWith('/api/pain-inbox')).at(-1);
    expect(addressedTo(lastRead)).toBe('');
    expect(lastRead?.headers[SCOPE_HEADER]).toBe(SCOPE_ALL);
    expect(screen.getByText('alpha remaining')).toBeTruthy();
    expect(screen.getByText('beta remaining')).toBeTruthy();
  });

});

describe('the evidence chain across workspaces', () => {
  it('two workspaces holding the SAME evidence id are two cards; a card\'s feedback link names its workspace', async () => {
    const calls = installFetch((call) => (call.url.startsWith('/api/evidence-chain')
      ? merged([{ of: ALPHA, list: 'records', data: { records: [evidence(SAME_ID, 'codex', 'alpha evidence')], generatedAt: NOW } }, { of: BETA, list: 'records', data: { records: [evidence(SAME_ID, 'openclaw', 'beta evidence')], generatedAt: NOW } }])
      : undefined));
    await act(async () => { mountPain(); });
    await act(async () => { fireEvent.click(screen.getByTestId('pain-tab-evidence')); });
    await waitFor(() => { expect(document.querySelectorAll('[data-testid^="pain-feedback-"]')).toHaveLength(2); });
    const chips = [...document.querySelectorAll('[data-testid="source-chip"]')].map((node) => node.getAttribute('title')).sort();
    expect(chips).toEqual(['alpha', 'beta']);
    const betaButton = [...document.querySelectorAll<HTMLElement>('[data-testid^="pain-feedback-"]')].find((button) => button.closest('article, li, section')?.textContent?.includes('beta evidence'));
    expect(betaButton).toBeDefined();
    await act(async () => { fireEvent.click(betaButton as HTMLElement); });
    await waitFor(() => { expect(screen.getByTestId('location').textContent).toContain('/report-problem?'); });
    const location = screen.getByTestId('location').textContent ?? '';
    expect(location).toContain(`painId=${SAME_ID}`);
    expect(location).toContain(`workspaceRef=${REF_B}`);
    expect(location).not.toContain(REF_A);
  });

  it('a workspace that did not answer is named with its reason — and its absence is not an empty history', async () => {
    const answer = merged([{ of: ALPHA, list: 'records', data: { records: [evidence('alpha-only', 'codex', 'alpha evidence')], generatedAt: NOW } }]);
    const data = answer.data as Record<string, unknown>;
    const sources = data.sources as Record<string, unknown>[];
    sources.push({ ...stampOf(BETA), status: 'timeout', at: NOW, durationMs: 3000, reason: 'source_timeout', message: null, nextAction: null });
    Object.assign(data, { partial: true, read: { ok: 1, total: 2 } });
    installFetch((call) => (call.url.startsWith('/api/evidence-chain') ? answer : undefined));
    await act(async () => { mountPain(); });
    await act(async () => { fireEvent.click(screen.getByTestId('pain-tab-evidence')); });
    const notice = await screen.findByTestId('read-scope-notice');
    expect(notice.getAttribute('data-ok')).toBe('1');
    expect(notice.getAttribute('data-total')).toBe('2');
    expect(within(notice).getAllByTestId('source-failed').map((node) => [node.getAttribute('data-status'), node.getAttribute('data-reason')])).toEqual([['timeout', 'source_timeout']]);
    // The workspace and the reason in words (its own words when it has them),
    // and when the read gave up on it.
    expect(within(notice).getByTestId('source-failed').textContent).toMatch(/^components\.scope\.sourceFailed\|\{"name":"beta","reason":"components\.scope\.reasonCode\.source_timeout.*"\} \(\d{2}:\d{2}\)$/);
  });
});
