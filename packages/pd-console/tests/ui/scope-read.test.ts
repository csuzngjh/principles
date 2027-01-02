// @vitest-environment jsdom
/**
 * The workbench's read layer (SPEC-PD-MULTI-HOST-GOVERNANCE-CONSOLE-001
 * §3.1.7 / §3.2 / §4.2 / §7): the REAL hooks and components against a
 * stubbed `fetch` — which requests a page's read sends in each scope, what it
 * makes of the answers, what it shows when a workspace did not answer, and
 * that an answer which arrives after the scope moved is dropped.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import * as React from 'react';
import { createElement, type ReactNode } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { request } from '../../src/ui/api-client.js';
import { mergedRowsValidator, scopeKey, stampOfTarget, useScopeRead, useTargetReads, useWorkspaceStamp } from '../../src/ui/utils/scope-read.js';
import { RequiresTarget } from '../../src/ui/components/scope/requires-target.js';
import { ReadScopeNotice } from '../../src/ui/components/scope/read-scope-notice.js';
import { SourceChip } from '../../src/ui/components/scope/source-chip.js';
import {
  BINDING_REVISION_HEADER,
  parseConsoleCatalog,
  SCOPE_ALL,
  SCOPE_HEADER,
  WORKSPACE_REF_HEADER,
  type ConsoleTarget,
  type ItemSource,
  type MergedSource,
} from '../../src/ui/utils/console-target.js';
import {
  applyConsoleCatalog,
  getConsoleTargetState,
  requestTargetChoice,
  resetConsoleTargetState,
  selectConsoleTarget,
  selectHostKind,
  setConsoleScopeMode,
} from '../../src/ui/utils/console-target-store.js';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string, options?: Record<string, unknown>) => (options?.ok !== undefined ? `${key}|${options.ok}/${options.total}` : key), i18n: { language: 'zh-CN' } }),
}));

const REF_A = `ws_${'a'.repeat(24)}`;
const REF_B = `ws_${'b'.repeat(24)}`;
const REF_C = `ws_${'c'.repeat(24)}`;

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
const GAMMA = target(REF_C, { name: 'gamma' });

function installCatalog(targets: ConsoleTarget[]): void {
  setConsoleScopeMode('aggregate');
  const parsed = parseConsoleCatalog({
    aggregationProtocolVersion: 1, status: 'ready', sampledAt: '2026-12-29T03:00:00.000Z', bindingRevision: 'bind_catalog', degradedReason: null, nextAction: null,
    dispatchablePrefixes: ['/api/pain-inbox', '/api/config'], allScopeReads: ['/api/pain-inbox'], targets,
  });
  if (parsed === null) throw new Error('fixture catalog does not parse');
  applyConsoleCatalog(parsed);
}

const stamp = (of: ConsoleTarget): ItemSource => stampOfTarget(of);

interface InboxData { readonly items: { id: string; createdAt: string }[]; readonly total: number }
interface InboxItem { readonly id: string; readonly createdAt: string }

const validateInbox = (value: unknown): InboxData | null => {
  if (typeof value !== 'object' || value === null) return null;
  const { items, total } = value as { items?: unknown; total?: unknown };
  if (!Array.isArray(items) || typeof total !== 'number') return null;
  const rows: InboxItem[] = [];
  for (const item of items) {
    if (typeof item !== 'object' || item === null) return null;
    const { id, createdAt } = item as { id?: unknown; createdAt?: unknown };
    if (typeof id !== 'string' || typeof createdAt !== 'string') return null;
    rows.push({ id, createdAt });
  }
  return { items: rows, total };
};
const validateInboxItem = (value: unknown): InboxItem | null => {
  if (typeof value !== 'object' || value === null) return null;
  const { id, createdAt } = value as { id?: unknown; createdAt?: unknown };
  return typeof id === 'string' && typeof createdAt === 'string' ? { id, createdAt } : null;
};
const itemsOf = (data: InboxData): readonly InboxItem[] => data.items;

interface Call { url: string; method: string; headers: Record<string, string>; body: unknown }

/** Stubs `fetch`: the script answers a call, or holds it until `release` is called. */
function installFetch(answer: (call: Call) => Record<string, unknown> | Promise<Record<string, unknown>>): Call[] {
  const calls: Call[] = [];
  vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL, init?: RequestInit) => new Promise((resolve, reject) => {
    const url = new URL(String(input), 'http://127.0.0.1:3100');
    const call: Call = { url: `${url.pathname}${url.search}`, method: init?.method ?? 'GET', headers: { ...((init?.headers ?? {}) as Record<string, string>) }, body: init?.body };
    calls.push(call);
    // As the real fetch does: an aborted request rejects, and never answers.
    init?.signal?.addEventListener('abort', () => { reject(new DOMException('The operation was aborted.', 'AbortError')); }, { once: true });
    void Promise.resolve(answer(call)).then((body) => {
      if (init?.signal?.aborted) return;
      const ok = body.success === true;
      resolve({ ok, status: ok ? 200 : (body.status as number ?? 500), json: async () => body });
    });
  })));
  return calls;
}

const inbox = (rows: { id: string; createdAt: string }[]): Record<string, unknown> => ({ success: true, data: { items: rows, total: rows.length } });

const okSource = (of: ConsoleTarget, data: unknown): Record<string, unknown> => ({ ...stamp(of), status: 'ok', at: '2026-12-29T03:00:00.400Z', durationMs: 20, reason: null, message: null, nextAction: null, data });
const failedSource = (of: ConsoleTarget, status: string, reason: string): Record<string, unknown> => ({ ...stamp(of), status, at: '2026-12-29T03:00:03.000Z', durationMs: 3000, reason, message: null, nextAction: 'Retry.' });
const merged = (sources: Record<string, unknown>[], rows: Record<string, unknown>[], partial: boolean): Record<string, unknown> => ({
  success: true,
  data: {
    scope: 'all', asOf: '2026-12-29T03:00:00.000Z', hostKind: null, catalogStatus: 'ready', bindingRevision: 'bind_catalog',
    partial, read: { ok: sources.filter((source) => source.status === 'ok').length, total: sources.length }, sources,
    merged: { items: rows, total: rows.length }, nextCursor: null,
  },
});

const useInbox = (hostKind: string | null = null) => useScopeRead({ path: '/api/pain-inbox', field: 'items', validate: validateInbox, validateItem: validateInboxItem, itemsOf, deps: [hostKind] });

beforeEach(() => {
  resetConsoleTargetState();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  resetConsoleTargetState();
});

describe('mergedRowsValidator and scopeKey', () => {
  it('validates each merged row through the item validator and requires the complete stamp', () => {
    const validate = mergedRowsValidator('items', validateInboxItem);
    const good = { items: [{ ...stamp(ALPHA), id: 'p1', createdAt: '2026-12-29T02:00:00.000Z' }] };
    expect(validate(good)).toEqual([{ row: { id: 'p1', createdAt: '2026-12-29T02:00:00.000Z' }, source: stamp(ALPHA) }]);
    expect(validate({ items: [{ id: 'p1', createdAt: 'x' }] })).toBeNull();
    expect(validate({ items: [{ ...stamp(ALPHA), id: 7, createdAt: 'x' }] })).toBeNull();
    expect(validate({ items: 'none' })).toBeNull();
    expect(validate(null)).toBeNull();
  });

  it('the scope key changes with the set of workspaces a read covers', () => {
    installCatalog([ALPHA, BETA]);
    expect(scopeKey({ kind: 'single' })).toBe('single');
    const all = (targets: readonly ConsoleTarget[]) => scopeKey({ kind: 'all', hostKind: null, targets });
    expect(all([ALPHA, BETA])).toBe(all([BETA, ALPHA]));
    expect(all([ALPHA])).not.toBe(all([BETA]));
    expect(all([ALPHA])).not.toBe(all([{ ...ALPHA, bindingRevision: 'new' }]));
    expect(all([ALPHA])).not.toBe(scopeKey({ kind: 'all', hostKind: 'codex', targets: [ALPHA] }));
    expect(scopeKey({ kind: 'target', target: ALPHA })).toBe(`target|${REF_A}|bind_aa-v1`);
  });
});

describe('useScopeRead — the all-hosts scope', () => {
  it('asks for the scope, and hands back the merged rows stamped with their workspace, the sources and the summed counts', async () => {
    installCatalog([ALPHA, BETA]);
    const calls = installFetch(() => merged(
      [okSource(ALPHA, { items: [{ id: 'a1', createdAt: '2026-12-29T02:00:00.000Z' }], total: 1 }), okSource(BETA, { items: [], total: 0 })],
      [{ ...stamp(ALPHA), id: 'a1', createdAt: '2026-12-29T02:00:00.000Z' }],
      false,
    ));
    const { result } = renderHook(() => useInbox());
    await waitFor(() => expect(result.current.status).toBe('ready'));
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe('/api/pain-inbox');
    expect(calls[0]?.headers[SCOPE_HEADER]).toBe(SCOPE_ALL);
    expect(result.current.rows).toEqual([{ row: { id: 'a1', createdAt: '2026-12-29T02:00:00.000Z' }, source: stamp(ALPHA) }]);
    expect(result.current.status).toBe('ready');
    expect(result.current.answered.map((answer) => [answer.source?.workspaceName, answer.data])).toEqual([
      ['alpha', { items: [{ id: 'a1', createdAt: '2026-12-29T02:00:00.000Z' }], total: 1 }],
      ['beta', { items: [], total: 0 }],
    ]);
    expect(result.current.failed).toEqual([]);
    expect(result.current.counts).toEqual({ items: expect.any(Array), total: 1 });
    expect(result.current.partial).toBe(false);
    expect(result.current.read).toEqual({ ok: 2, total: 2 });
    expect(result.current.bindingRevision).toBe('bind_catalog');
  });

  it('a workspace that did not answer is a source with its reason, the rows are what the others said, and the read says it is partial', async () => {
    installCatalog([ALPHA, BETA, GAMMA]);
    installFetch(() => merged(
      [okSource(ALPHA, { items: [{ id: 'a1', createdAt: '2026-12-29T02:00:00.000Z' }], total: 1 }), failedSource(BETA, 'timeout', 'source_timeout'), failedSource(GAMMA, 'unavailable', 'two bindings disagree')],
      [{ ...stamp(ALPHA), id: 'a1', createdAt: '2026-12-29T02:00:00.000Z' }],
      true,
    ));
    const { result } = renderHook(() => useInbox());
    await waitFor(() => expect(result.current.status).toBe('ready'));
    expect(result.current.partial).toBe(true);
    expect(result.current.read).toEqual({ ok: 1, total: 3 });
    expect(result.current.answered.map((answer) => answer.source?.workspaceName)).toEqual(['alpha']);
    expect(result.current.failed.map((source) => [source.workspaceName, source.status, source.reason, source.data])).toEqual([
      ['beta', 'timeout', 'source_timeout', null],
      ['gamma', 'unavailable', 'two bindings disagree', null],
    ]);
    expect(result.current.counts.total).toBe(1);
  });

  it('when nothing answered the read failed with the server\'s code — it is not an empty list', async () => {
    installCatalog([ALPHA]);
    installFetch(() => ({ success: false, status: 503, error: 'targets_unavailable', message: 'No workspace answered this read, so nothing is shown in its place.', nextAction: 'Retry.' }));
    const { result } = renderHook(() => useInbox());
    await waitFor(() => expect(result.current.status).toBe('error'));
    expect(result.current.rows).toEqual([]);
    expect(result.current.answered).toEqual([]);
    expect(result.current.failure).toEqual({ message: 'No workspace answered this read, so nothing is shown in its place.', code: 'targets_unavailable', nextAction: 'Retry.' });
  });

  it('a host tab travels with the read', async () => {
    installCatalog([ALPHA, BETA]);
    selectHostKind('workbuddy');
    const calls = installFetch(() => merged([okSource(BETA, { items: [], total: 0 })], [], false));
    const { result } = renderHook(() => useInbox());
    await waitFor(() => expect(result.current.status).toBe('ready'));
    expect(calls[0]?.url).toBe('/api/pain-inbox?host=workbuddy');
    expect(calls[0]?.headers[SCOPE_HEADER]).toBe(SCOPE_ALL);
  });

  it('a read that is not a merged list is unaddressed — and never sent', async () => {
    installCatalog([ALPHA]);
    const calls = installFetch(() => inbox([]));
    const { result } = renderHook(() => useScopeRead({ path: '/api/config/summary', field: 'features', validate: (v) => (v as InboxData | null) ?? null, validateItem: validateInboxItem, itemsOf }));
    await waitFor(() => expect(result.current.status).toBe('unaddressed'));
    expect(calls).toEqual([]);
  });
});

describe('useScopeRead — the one-target view and a single-workspace instance', () => {
  it('the one-target view reads the route addressed to the target, and stamps its rows with it', async () => {
    installCatalog([ALPHA, BETA]);
    selectConsoleTarget(BETA);
    const calls = installFetch(() => inbox([{ id: 'b1', createdAt: '2026-12-29T01:00:00.000Z' }]));
    const { result } = renderHook(() => useInbox());
    await waitFor(() => expect(result.current.status).toBe('ready'));
    expect(calls[0]?.headers[WORKSPACE_REF_HEADER]).toBe(REF_B);
    expect(calls[0]?.headers[BINDING_REVISION_HEADER]).toBe('bind_bb-v1');
    expect(calls[0]?.headers[SCOPE_HEADER]).toBeUndefined();
    expect(result.current.answered).toEqual([{ source: stamp(BETA), data: { items: [{ id: 'b1', createdAt: '2026-12-29T01:00:00.000Z' }], total: 1 } }]);
    expect(result.current.rows).toEqual([{ row: { id: 'b1', createdAt: '2026-12-29T01:00:00.000Z' }, source: stamp(BETA) }]);
    expect(result.current.partial).toBe(false);
  });

  it('a single-workspace instance reads as it always did: unaddressed, rows unstamped', async () => {
    setConsoleScopeMode('single');
    const calls = installFetch(() => inbox([{ id: 's1', createdAt: '2026-12-29T01:00:00.000Z' }]));
    const { result } = renderHook(() => useInbox());
    await waitFor(() => expect(result.current.status).toBe('ready'));
    expect(calls[0]?.headers[WORKSPACE_REF_HEADER]).toBeUndefined();
    expect(calls[0]?.headers[SCOPE_HEADER]).toBeUndefined();
    expect(result.current.rows).toEqual([{ row: { id: 's1', createdAt: '2026-12-29T01:00:00.000Z' }, source: null }]);
  });
});

describe('useScopeRead — answers that arrive late', () => {
  it('an answer for a scope that was left is dropped; only the new scope\'s rows are shown', async () => {
    installCatalog([ALPHA, BETA]);
    const held: Array<() => void> = [];
    const calls = installFetch((call) => new Promise<Record<string, unknown>>((resolve) => {
      held.push(() => resolve(call.url.includes('host=workbuddy')
        ? merged([okSource(BETA, { items: [{ id: 'new-b', createdAt: '2026-12-29T02:00:00.000Z' }], total: 1 })], [{ ...stamp(BETA), id: 'new-b', createdAt: '2026-12-29T02:00:00.000Z' }], false)
        : merged([okSource(ALPHA, { items: [{ id: 'old-a', createdAt: '2026-12-29T02:00:00.000Z' }], total: 1 })], [{ ...stamp(ALPHA), id: 'old-a', createdAt: '2026-12-29T02:00:00.000Z' }], false)));
    }));
    const { result } = renderHook(() => useInbox());
    expect(result.current.status).toBe('loading');
    // The Owner moves to a host tab before the first read answered.
    act(() => { selectHostKind('workbuddy'); });
    expect(calls.map((call) => call.url)).toEqual(['/api/pain-inbox', '/api/pain-inbox?host=workbuddy']);
    // The OLD answer lands now: it belongs to a scope that was left.
    await act(async () => { held[0]?.(); });
    expect(result.current.status).toBe('loading');
    expect(result.current.rows).toEqual([]);
    await act(async () => { held[1]?.(); });
    expect(result.current.status).toBe('ready');
    expect(result.current.rows.map((row) => row.row.id)).toEqual(['new-b']);
  });

  it('a page that unmounts while its read is in flight never applies the answer', async () => {
    installCatalog([ALPHA]);
    let release: (() => void) | null = null;
    installFetch(() => new Promise<Record<string, unknown>>((resolve) => { release = () => resolve(merged([okSource(ALPHA, { items: [], total: 0 })], [], false)); }));
    const { result, unmount } = renderHook(() => useInbox());
    unmount();
    await act(async () => { release?.(); });
    expect(result.current.status).toBe('loading');
  });
});

describe('useTargetReads — the same route, each workspace on its own', () => {
  const summary = (name: string): Record<string, unknown> => ({ success: true, data: { workspace: { name } } });
  const validate = (value: unknown): { workspace: { name: string } } | null => {
    if (typeof value !== 'object' || value === null) return null;
    const workspace = (value as { workspace?: { name?: unknown } }).workspace;
    return workspace !== undefined && workspace !== null && typeof workspace.name === 'string' ? { workspace: { name: workspace.name } } : null;
  };

  it('asks every readable workspace of the scope in parallel, each addressed to itself', async () => {
    installCatalog([ALPHA, BETA]);
    const calls = installFetch((call) => summary(call.headers[WORKSPACE_REF_HEADER] === REF_B ? 'beta' : 'alpha'));
    const { result } = renderHook(() => useTargetReads({ path: '/api/config/summary', validate }));
    await waitFor(() => expect(result.current.settled).toBe(true));
    expect(calls.map((call) => call.headers[WORKSPACE_REF_HEADER]).sort()).toEqual([REF_A, REF_B].sort());
    expect(result.current.reads.map((read) => [read.target?.name, read.status, read.data?.workspace.name])).toEqual([
      ['alpha', 'ok', 'alpha'], ['beta', 'ok', 'beta'],
    ]);
  });

  it('a workspace that did not answer in time is reported as such; the others are shown', async () => {
    installCatalog([ALPHA, BETA]);
    installFetch((call) => call.headers[WORKSPACE_REF_HEADER] === REF_B ? new Promise<Record<string, unknown>>(() => {}) : summary('alpha'));
    const { result } = renderHook(() => useTargetReads({ path: '/api/config/summary', validate, timeoutMs: 30 }));
    await waitFor(() => expect(result.current.settled).toBe(true));
    expect(result.current.reads.map((read) => [read.target?.name, read.status, read.data])).toEqual([
      ['alpha', 'ok', { workspace: { name: 'alpha' } }], ['beta', 'timeout', null],
    ]);
  });

  it("each workspace's answer lands on its own — a slow one never holds back what the others said", async () => {
    installCatalog([ALPHA, BETA]);
    let releaseBeta: () => void = () => undefined;
    installFetch((call) => (call.headers[WORKSPACE_REF_HEADER] === REF_B
      ? new Promise<Record<string, unknown>>((resolve) => { releaseBeta = () => resolve(summary('beta')); })
      : summary('alpha')));
    const { result } = renderHook(() => useTargetReads({ path: '/api/config/summary', validate }));
    await waitFor(() => expect(result.current.reads[0]?.status).toBe('ok'));
    // Alpha's answer is already there; beta is still being read — said so, and not yet settled.
    expect(result.current.reads.map((read) => [read.target?.name, read.status])).toEqual([['alpha', 'ok'], ['beta', 'loading']]);
    expect(result.current.settled).toBe(false);
    releaseBeta();
    await waitFor(() => expect(result.current.settled).toBe(true));
    expect(result.current.reads.map((read) => [read.target?.name, read.status, read.data?.workspace.name])).toEqual([['alpha', 'ok', 'alpha'], ['beta', 'ok', 'beta']]);
  });

  it('a single-workspace instance is one unaddressed read, and the one-target view one addressed read', async () => {
    setConsoleScopeMode('single');
    const calls = installFetch(() => summary('solo'));
    const single = renderHook(() => useTargetReads({ path: '/api/config/summary', validate }));
    await waitFor(() => expect(single.result.current.settled).toBe(true));
    expect(calls[0]?.headers[WORKSPACE_REF_HEADER]).toBeUndefined();
    expect(single.result.current.reads.map((read) => [read.target, read.status])).toEqual([[null, 'ok']]);
    single.unmount();
    installCatalog([ALPHA, BETA]);
    selectConsoleTarget(ALPHA);
    const targetedCalls = installFetch(() => summary('alpha'));
    const targeted = renderHook(() => useTargetReads({ path: '/api/config/summary', validate }));
    await waitFor(() => expect(targeted.result.current.settled).toBe(true));
    expect(targetedCalls).toHaveLength(1);
    expect(targetedCalls[0]?.headers[WORKSPACE_REF_HEADER]).toBe(REF_A);
  });
});

describe('the scope components', () => {
  const source = (status: 'ok' | 'timeout', of: ConsoleTarget): MergedSource<unknown> => ({
    ...stamp(of), status, at: '2026-12-29T03:00:03.000Z', durationMs: 3000,
    reason: status === 'ok' ? null : 'source_timeout', message: null, nextAction: null, data: null,
  });

  it('ReadScopeNotice is quiet when every workspace answered, and says how many did when some did not — with each reason, the time and a retry', () => {
    const onRetry = vi.fn();
    const { rerender, container } = render(createElement(ReadScopeNotice, { failed: [], read: { ok: 2, total: 2 }, onRetry }));
    expect(container.textContent).toBe('');
    rerender(createElement(ReadScopeNotice, {
      failed: [source('timeout', BETA), { ...source('timeout', GAMMA), status: 'error', reason: 'source_error:workspace_unavailable', message: 'the database is locked' }],
      read: { ok: 1, total: 3 }, onRetry,
    }));
    const notice = screen.getByTestId('read-scope-notice');
    expect(notice.getAttribute('data-ok')).toBe('1');
    expect(notice.getAttribute('data-total')).toBe('3');
    expect(notice.getAttribute('role')).toBe('status');
    expect(screen.getByText('components.scope.readPartial|1/3')).toBeTruthy();
    expect(screen.getAllByTestId('source-failed').map((node) => [node.getAttribute('data-status'), node.getAttribute('data-reason')])).toEqual([
      ['timeout', 'source_timeout'],
      ['error', 'source_error:workspace_unavailable'],
    ]);
    // Each says when it gave up, and the workspace's own words when it had any.
    expect(screen.getAllByTestId('source-failed')[0]?.textContent).toMatch(/^components.scope.sourceFailed (.+)$/);
    expect(screen.getAllByTestId('source-failed')[1]?.textContent).toContain('— the database is locked (');
    fireEvent.click(screen.getByText('components.scope.retry'));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('ReadScopeNotice on a host tab with nothing bound says so', () => {
    render(createElement(ReadScopeNotice, { failed: [], read: null, onRetry: vi.fn(), unboundHost: true }));
    expect(screen.getByTestId('scope-unbound-host').textContent).toBe('components.scope.unboundHost');
  });

  it('SourceChip names the hosts of a row\'s workspace, adds the workspace when two share a host, and is nothing on a single-workspace instance', () => {
    installCatalog([ALPHA, GAMMA, BETA]);
    render(createElement(SourceChip, { source: stamp(BETA) }));
    expect(screen.getByTestId('source-chip').textContent).toBe('components.consoleTarget.hosts.openclaw / components.consoleTarget.hosts.workbuddy');
    cleanup();
    // alpha and gamma are both Codex workspaces: the host alone would not tell their rows apart.
    render(createElement(SourceChip, { source: stamp(ALPHA) }));
    expect(screen.getByTestId('source-chip').textContent).toBe('components.consoleTarget.hosts.codexalpha');
    cleanup();
    const { container } = render(createElement(SourceChip, { source: null }));
    expect(container.textContent).toBe('');
  });

  function Page({ onMount }: { onMount?: () => void }): ReactNode {
    React.useEffect(() => { onMount?.(); }, [onMount]);
    return createElement('p', null, 'PAGE');
  }

  /** A page that requests on mount, as most one-workspace pages do. */
  function RequestingPage({ path }: { path: string }): ReactNode {
    const [answered, setAnswered] = React.useState(false);
    React.useEffect(() => { void request(path).then((response) => setAnswered(response.success)); }, [path]);
    return createElement('p', null, answered ? 'ANSWERED' : 'PAGE');
  }
  const inRouter = (entry: string, ...children: ReactNode[]) => createElement(MemoryRouter, { initialEntries: [entry] }, ...children);

  it('RequiresTarget views the only readable workspace without asking, and names it to the store only while the page is shown', async () => {
    installCatalog([ALPHA, target(REF_B, { readable: false })]);
    const { unmount } = render(inRouter('/', createElement(RequiresTarget, null, createElement(Page))));
    expect(await screen.findByText('PAGE')).toBeTruthy();
    expect(getConsoleTargetState().impliedTarget?.workspaceRef).toBe(REF_A);
    unmount();
    expect(getConsoleTargetState().impliedTarget).toBeNull();
  });

  it("the page's FIRST request already finds its workspace named — a child's mount effects run before the boundary's own", async () => {
    installCatalog([ALPHA, target(REF_B, { readable: false })]);
    const calls = installFetch(() => ({ success: true, data: {} }));
    render(inRouter('/workbench', createElement(RequiresTarget, null, createElement(RequestingPage, { path: '/api/config/summary' }))));
    expect(await screen.findByText('ANSWERED')).toBeTruthy();
    // Sent once, addressed to the workspace the page views — never refused for a missing target.
    expect(calls).toHaveLength(1);
    expect(calls[0]?.headers[WORKSPACE_REF_HEADER]).toBe(REF_A);
  });

  it('with several readable workspaces the Owner picks, and the page then views that one', async () => {
    installCatalog([ALPHA, BETA]);
    render(inRouter('/', createElement(RequiresTarget, null, createElement(Page))));
    expect(screen.queryByText('PAGE')).toBeNull();
    expect(screen.getAllByTestId('requires-target-option').map((node) => node.querySelector('span')?.textContent)).toEqual(['alpha', 'beta']);
    expect(getConsoleTargetState().impliedTarget).toBeNull();
    await act(async () => { fireEvent.click(screen.getAllByTestId('requires-target-option')[1] as HTMLElement); });
    expect(await screen.findByText('PAGE')).toBeTruthy();
    expect(getConsoleTargetState().impliedTarget?.workspaceRef).toBe(REF_B);
  });

  it('a link may name the workspace (`?workspaceRef=`): the page views it without asking', async () => {
    installCatalog([ALPHA, BETA]);
    render(inRouter(`/workbench?review=approval%3Aapr-1&workspaceRef=${REF_B}`, createElement(RequiresTarget, null, createElement(Page))));
    expect(screen.queryByTestId('requires-target-option')).toBeNull();
    expect(await screen.findByText('PAGE')).toBeTruthy();
    expect(getConsoleTargetState().impliedTarget?.workspaceRef).toBe(REF_B);
  });

  it('a link naming a workspace that is not in the scope asks like any other', async () => {
    installCatalog([ALPHA, BETA]);
    render(inRouter(`/workbench?workspaceRef=${REF_C}`, createElement(RequiresTarget, null, createElement(Page))));
    expect(screen.getAllByTestId('requires-target-option')).toHaveLength(2);
    expect(screen.queryByText('PAGE')).toBeNull();
  });

  it("while the page is shown its workspace stays named — a host tab or a re-choice that clears the store's note does not leave its requests unaddressed", async () => {
    installCatalog([ALPHA, BETA]);
    const calls = installFetch(() => ({ success: true, data: {} }));
    render(inRouter('/workbench', createElement(RequiresTarget, null, createElement(RequestingPage, { path: '/api/config/summary' }))));
    await act(async () => { fireEvent.click(screen.getAllByTestId('requires-target-option')[1] as HTMLElement); });
    expect(await screen.findByText('ANSWERED')).toBeTruthy();
    // "Switch workspace", then "all hosts" from the chooser: both clear the note.
    act(() => { requestTargetChoice(); selectHostKind(null); });
    expect(getConsoleTargetState().impliedTarget?.workspaceRef).toBe(REF_B);
    expect(await screen.findByText('ANSWERED')).toBeTruthy();
    const later = renderHook(() => useWorkspaceStamp());
    expect(later.result.current?.workspaceRef).toBe(REF_B);
  });

  it('with nothing readable in the scope the page says so instead of showing another workspace', () => {
    installCatalog([ALPHA, BETA]);
    selectHostKind('zcode');
    render(inRouter('/', createElement(RequiresTarget, null, createElement(Page))));
    expect(screen.getByTestId('requires-target-none').textContent).toBe('components.scope.noWorkspaceToView');
    expect(screen.queryByText('PAGE')).toBeNull();
  });

  it('in the one-target view and on a single-workspace instance the page renders as it always did', () => {
    installCatalog([ALPHA, BETA]);
    selectConsoleTarget(BETA);
    const view = render(inRouter('/', createElement(RequiresTarget, null, createElement(Page))));
    expect(screen.getByText('PAGE')).toBeTruthy();
    expect(getConsoleTargetState().impliedTarget).toBeNull();
    view.unmount();
    resetConsoleTargetState();
    setConsoleScopeMode('single');
    render(inRouter('/', createElement(RequiresTarget, null, createElement(Page))));
    expect(screen.getByText('PAGE')).toBeTruthy();
  });

  it('a page under the boundary reads the workspace it views — addressed to it, not across the scope, while the shell stays in the all-hosts scope', async () => {
    installCatalog([target(REF_A, { readable: false }), BETA]);
    const calls = installFetch(() => inbox([]));
    render(inRouter('/pain', createElement(RequiresTarget, null, createElement(Probe))));
    expect(await screen.findByText('ROWS 0')).toBeTruthy();
    expect(calls).toHaveLength(1);
    expect(calls[0]?.headers[WORKSPACE_REF_HEADER]).toBe(REF_B);
    expect(calls[0]?.headers[SCOPE_HEADER]).toBeUndefined();
    expect(getConsoleTargetState().target).toBeNull();
  });

  function Probe(): ReactNode {
    const state = useScopeRead({ path: '/api/pain-inbox', field: 'items', validate: validateInbox, validateItem: validateInboxItem });
    return createElement('p', null, state.status === 'ready' ? `ROWS ${state.rows.length}` : state.status);
  }
});
