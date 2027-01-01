// @vitest-environment jsdom
/**
 * 失败任务 across workspaces (SPEC-PD-MULTI-HOST-GOVERNANCE-CONSOLE-001
 * §3.1.7 / §4.2 / §9.1): the REAL page against a stubbed `fetch`, in the
 * all-hosts scope — two workspaces that hold the SAME task id. A task is a
 * record of one workspace: its row names it, its detail is read and its
 * recovery posted in that workspace, never in the one holding the same id;
 * each workspace's own queue health is its own card.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createElement } from 'react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { FailedTasksPage } from '../../src/ui/pages/failed-tasks/FailedTasksPage.js';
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
vi.mock('sonner', () => ({ toast: Object.assign(vi.fn(), { error: vi.fn(), info: vi.fn(), success: vi.fn(), warning: vi.fn() }) }));

const translate = (key: string, options?: Record<string, unknown>): string => (options === undefined ? key : `${key}|${JSON.stringify(options)}`);

const REF_A = `ws_${'a'.repeat(24)}`;
const REF_B = `ws_${'b'.repeat(24)}`;
const SAME_ID = 'task-same';
const NOW = '2026-12-29T03:00:00.000Z';
const LIST_PATH = '/api/failed-tasks?limit=20&offset=0';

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
    dispatchablePrefixes: ['/api/failed-tasks', '/api/pipeline-health'],
    allScopeReads: ['/api/failed-tasks'],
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

/** A merged read as the server shapes it: each workspace's whole answer, the merged rows stamped, the counts summed. */
const merged = (answers: { of: ConsoleTarget; data: Record<string, unknown> }[], unread: { of: ConsoleTarget; status: string; reason: string }[] = []): Record<string, unknown> => {
  const sources: Record<string, unknown>[] = answers.map(({ of, data }) => ({ ...stampOf(of), status: 'ok', at: NOW, durationMs: 10, reason: null, message: null, nextAction: null, data }));
  for (const { of, status, reason } of unread) sources.push({ ...stampOf(of), status, at: NOW, durationMs: 3000, reason, message: null, nextAction: null });
  return {
    success: true,
    data: {
      scope: 'all', asOf: NOW, hostKind: null, catalogStatus: 'ready', bindingRevision: 'bind_catalog',
      partial: unread.length > 0, read: { ok: answers.length, total: answers.length + unread.length }, sources,
      merged: {
        tasks: answers.flatMap(({ of, data }) => ((data.tasks as unknown[]) ?? []).map((row) => ({ ...(row as Record<string, unknown>), ...stampOf(of) }))),
        total: answers.reduce((sum, { data }) => sum + (Number(data.total) || 0), 0),
      },
      nextCursor: null,
    },
  };
};

const task = (id: string, note: string): Record<string, unknown> => ({
  taskId: id, taskKind: 'diagnosis', status: 'failed', attemptCount: 1, maxAttempts: 3, createdAt: NOW, painId: null,
  lastError: `${note} failed on a fixture`, lastAttemptAt: NOW,
});
const pipeline = (status: string): Record<string, unknown> => ({ status, pendingCount: 0, oldestPendingTaskKind: null, oldestPendingAgeMinutes: null, lastProgressAt: NOW, note: `${status} note` });
/** Both hold `SAME_ID`; their queues are not in the same state. */
const TWO_WORKSPACES = (): Record<string, unknown> => merged([
  { of: ALPHA, data: { tasks: [task(SAME_ID, 'alpha')], total: 1, pipeline: pipeline('healthy') } },
  { of: BETA, data: { tasks: [task(SAME_ID, 'beta'), task('beta-only', 'beta')], total: 2, pipeline: pipeline('backlogged') } },
]);

function mountPage(at = '/failed-tasks'): void {
  render(createElement(MemoryRouter, { initialEntries: [at] }, createElement(Routes, null, createElement(Route, { path: '/failed-tasks', element: createElement(FailedTasksPage) }))));
}

const toggleOf = (workspaceRef: string, id = SAME_ID): HTMLElement => document.querySelector(`[data-testid="detail-toggle-${id}"][data-workspace="${workspaceRef}"]`) as HTMLElement;
const chipOfRow = (workspaceRef: string, id = SAME_ID): string | null => toggleOf(workspaceRef, id).closest('.grid')?.querySelector('[data-testid="source-chip"]')?.getAttribute('title') ?? null;
const scopeOf = (call: Call | undefined): string | undefined => call?.headers[SCOPE_HEADER];
const addressedTo = (call: Call | undefined): string => call?.headers[WORKSPACE_REF_HEADER] ?? '';

beforeEach(() => {
  // jsdom has no layout: the deep-link scroll is a no-op here.
  Object.defineProperty(Element.prototype, 'scrollIntoView', { value: () => undefined, configurable: true });
  setConsoleScopeMode('aggregate');
  applyConsoleCatalog(installCatalog());
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  resetConsoleTargetState();
});

describe('failed tasks across workspaces', () => {
  it('the SAME task id in two workspaces is two rows, each naming its workspace; each queue health is its own card', async () => {
    const calls = installFetch((call) => (call.url === LIST_PATH ? TWO_WORKSPACES() : undefined));
    await act(async () => { mountPage(); });
    await waitFor(() => { expect(toggleOf(REF_B, 'beta-only')).toBeTruthy(); });
    expect([chipOfRow(REF_A), chipOfRow(REF_B)]).toEqual(['alpha', 'beta']);
    // The same page asked of every source: one scope read, addressed to no workspace.
    const list = calls.find((call) => call.url === LIST_PATH);
    expect(calls.filter((call) => call.url === LIST_PATH)).toHaveLength(1);
    expect([scopeOf(list), addressedTo(list)]).toEqual(['all', '']);
    // The union of the page (two workspaces' counts summed), and each workspace's own health beside its name.
    expect(screen.getByText((_, node) => node?.textContent === 'common.total: 3')).toBeTruthy();
    const health = [...document.querySelectorAll('[data-testid="source-chip"]')].filter((node) => node.closest('div.relative')?.textContent?.includes('note'));
    expect(health.map((node) => node.getAttribute('title'))).toEqual(['alpha', 'beta']);
    expect(screen.queryByTestId('read-scope-notice')).toBeNull();
  });

  it("expanding a row reads that task's detail in the workspace that holds it — and only that row opens", async () => {
    const calls = installFetch((call) => (call.url === LIST_PATH ? TWO_WORKSPACES() : undefined));
    await act(async () => { mountPage(); });
    await waitFor(() => { expect(toggleOf(REF_B)).toBeTruthy(); });
    await act(async () => { fireEvent.click(toggleOf(REF_B)); });
    await waitFor(() => { expect(calls.some((call) => call.url === `/api/failed-tasks/${SAME_ID}` && call.method === 'GET')).toBe(true); });
    const detail = calls.find((call) => call.url === `/api/failed-tasks/${SAME_ID}` && call.method === 'GET') as Call;
    expect([addressedTo(detail), detail.headers[BINDING_REVISION_HEADER], scopeOf(detail)]).toEqual([REF_B, 'bind_bb-v1', undefined]);
    // The same id in alpha is another task: its row stayed closed.
    expect(document.querySelectorAll('[data-testid^="detail-panel-"]')).toHaveLength(1);
    expect(document.querySelector(`[data-testid="detail-panel-${SAME_ID}"]`)?.getAttribute('data-workspace')).toBe(REF_B);
    expect(toggleOf(REF_A).getAttribute('aria-expanded')).toBe('false');
  });

  it("recovering a row posts to the workspace whose task it is — never to the one holding the same id", async () => {
    const calls = installFetch((call) => {
      if (call.url === `/api/failed-tasks/${SAME_ID}/recover` && call.method === 'GET') return { success: true, data: { snapshot: 'b'.repeat(64), members: [{ taskId: SAME_ID, status: 'failed', attemptCount: 1, maxAttempts: 3 }] } };
      if (call.url === `/api/failed-tasks/${SAME_ID}/recover` && call.method === 'POST') return { success: true, data: { taskId: SAME_ID, previousStatus: 'failed', newStatus: 'pending', result: 'requeued' } };
      return call.url === LIST_PATH ? TWO_WORKSPACES() : undefined;
    });
    await act(async () => { mountPage(); });
    await waitFor(() => { expect(toggleOf(REF_B)).toBeTruthy(); });
    const recover = within(toggleOf(REF_B).closest('.grid') as HTMLElement).getByText('pages.failedTasks.recover');
    await act(async () => { fireEvent.click(recover); });
    const confirm = await screen.findByText('pages.failedTasks.recoverConfirmButton');
    await waitFor(() => expect((confirm as HTMLButtonElement).disabled).toBe(false));
    await act(async () => { fireEvent.click(confirm); });
    await waitFor(() => { expect(calls.filter((call) => call.method === 'POST')).toHaveLength(1); });
    const post = calls.find((call) => call.method === 'POST') as Call;
    expect([post.url, addressedTo(post), post.headers[BINDING_REVISION_HEADER], scopeOf(post)]).toEqual([`/api/failed-tasks/${SAME_ID}/recover`, REF_B, 'bind_bb-v1', undefined]);
    // Nothing about a task was asked of or sent to alpha on beta's behalf.
    expect(calls.filter((call) => call.url.startsWith('/api/failed-tasks/') && addressedTo(call) === REF_A)).toHaveLength(0);
  });

  it('force recovery of an exhausted beta task retains its own workspace, revision and force flag', async () => {
    const calls = installFetch((call) => {
      if (call.url === `/api/failed-tasks/${SAME_ID}/recover` && call.method === 'GET') return { success: true, data: { snapshot: 'b'.repeat(64), members: [{ taskId: SAME_ID, status: 'failed', attemptCount: 3, maxAttempts: 3 }] } };
      if (call.url === `/api/failed-tasks/${SAME_ID}/recover` && call.method === 'POST') return { success: true, data: { taskId: SAME_ID, previousStatus: 'failed', newStatus: 'pending', result: 'requeued', forceApplied: true } };
      return call.url === LIST_PATH ? merged([
        { of: ALPHA, data: { tasks: [task(SAME_ID, 'alpha')], total: 1, pipeline: pipeline('healthy') } },
        { of: BETA, data: { tasks: [{ ...task(SAME_ID, 'beta'), attemptCount: 3, maxAttempts: 3 }], total: 1, pipeline: pipeline('backlogged') } },
      ]) : undefined;
    });
    await act(async () => { mountPage(); });
    await waitFor(() => { expect(toggleOf(REF_B)).toBeTruthy(); });
    await act(async () => { fireEvent.click(within(toggleOf(REF_B).closest('.grid') as HTMLElement).getByText('pages.failedTasks.recover')); });
    const confirm = await screen.findByText('pages.failedTasks.recoverConfirmForceButton');
    await waitFor(() => expect((confirm as HTMLButtonElement).disabled).toBe(false));
    await act(async () => { fireEvent.click(confirm); });
    await waitFor(() => { expect(calls.filter((call) => call.method === 'POST')).toHaveLength(1); });
    const post = calls.find((call) => call.method === 'POST');
    expect(post).toMatchObject({ url: `/api/failed-tasks/${SAME_ID}/recover`, body: JSON.stringify({ force: true, snapshot: 'b'.repeat(64) }) });
    expect([addressedTo(post), post?.headers[BINDING_REVISION_HEADER], scopeOf(post)]).toEqual([REF_B, 'bind_bb-v1', undefined]);
  });

  it('one diagnosis-family confirmation authorizes an exhausted failed child even when the parent still has attempts', async () => {
    const calls = installFetch((call) => {
      if (call.url === `/api/failed-tasks/${SAME_ID}/recover` && call.method === 'GET') return {
        success: true, data: { snapshot: 'a'.repeat(64), members: [
          { taskId: SAME_ID, status: 'failed', attemptCount: 1, maxAttempts: 3 },
          { taskId: `diag_router-${SAME_ID}`, status: 'failed', attemptCount: 3, maxAttempts: 3 },
        ] },
      };
      if (call.url === `/api/failed-tasks/${SAME_ID}/recover` && call.method === 'POST') return { success: true, data: { taskId: SAME_ID, previousStatus: 'failed', newStatus: 'pending', result: 'recovered', forceApplied: true } };
      return call.url === LIST_PATH ? merged([
        { of: ALPHA, data: { tasks: [task(SAME_ID, 'alpha')], total: 1, pipeline: pipeline('healthy') } },
        { of: BETA, data: { tasks: [{ ...task(SAME_ID, 'beta'), taskKind: 'diagnostician' }], total: 1, pipeline: pipeline('backlogged') } },
      ]) : undefined;
    });
    await act(async () => { mountPage(); });
    await waitFor(() => { expect(toggleOf(REF_B)).toBeTruthy(); });
    await act(async () => { fireEvent.click(within(toggleOf(REF_B).closest('.grid') as HTMLElement).getByText('pages.failedTasks.recover')); });
    expect(await screen.findByText('pages.failedTasks.recoverDiagnosisImpactDesc')).toBeTruthy();
    expect(calls.some(call => call.method === 'GET' && call.url === `/api/failed-tasks/${SAME_ID}/recover` && addressedTo(call) === REF_B)).toBe(true);
    const confirm = await screen.findByText('pages.failedTasks.recoverConfirmForceButton');
    await act(async () => { fireEvent.click(confirm); });
    await waitFor(() => { expect(calls.filter(call => call.method === 'POST')).toHaveLength(1); });
    expect(calls.find(call => call.method === 'POST')).toMatchObject({
      url: `/api/failed-tasks/${SAME_ID}/recover`, body: JSON.stringify({ force: true, snapshot: 'a'.repeat(64) }),
      headers: { [WORKSPACE_REF_HEADER]: REF_B, [BINDING_REVISION_HEADER]: 'bind_bb-v1' },
    });
  });

  it('a link naming a workspace opens that workspace\'s task of that id', async () => {
    const calls = installFetch((call) => (call.url === LIST_PATH ? TWO_WORKSPACES() : undefined));
    await act(async () => { mountPage(`/failed-tasks?taskId=${SAME_ID}&workspaceRef=${REF_A}`); });
    await waitFor(() => { expect(calls.some((call) => call.url === `/api/failed-tasks/${SAME_ID}` && addressedTo(call) === REF_A)).toBe(true); });
    expect(document.querySelector(`[data-testid="detail-panel-${SAME_ID}"]`)?.getAttribute('data-workspace')).toBe(REF_A);
    expect(toggleOf(REF_B).getAttribute('aria-expanded')).toBe('false');
  });

  it('a workspace that did not answer is named — and what the others hold is not "no failed tasks"', async () => {
    installFetch((call) => (call.url === LIST_PATH
      ? merged([{ of: ALPHA, data: { tasks: [], total: 0, pipeline: pipeline('healthy') } }], [{ of: BETA, status: 'timeout', reason: 'source_timeout' }])
      : undefined));
    await act(async () => { mountPage(); });
    const notice = await screen.findByTestId('read-scope-notice');
    expect([notice.getAttribute('data-ok'), notice.getAttribute('data-total')]).toEqual(['1', '2']);
    expect(within(notice).getAllByTestId('source-failed').map((node) => [node.getAttribute('data-status'), node.getAttribute('data-reason')])).toEqual([['timeout', 'source_timeout']]);
    expect(screen.queryByText('pages.failedTasks.empty')).toBeNull();
  });
});
