// @vitest-environment jsdom
/**
 * 治理与诊断 (原则债务) across workspaces (SPEC-PD-MULTI-HOST-GOVERNANCE-
 * CONSOLE-001 §3.1.7 / §4.2 / §9.1): the REAL page against a stubbed `fetch`,
 * in the all-hosts scope. A principle's debt is judged inside the workspace
 * that holds it — against that workspace's own activations and stagnation
 * signals, never another's — and the card's action lands in that workspace.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { createElement } from 'react';
import { DebtPage } from '../../src/ui/pages/debt/DebtPage.js';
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
    dispatchablePrefixes: ['/api/principles', '/api/activations', '/api/governance'],
    allScopeReads: ['/api/principles', '/api/activations', '/api/governance/queue'],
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

/** A merged read as the server shapes it: each workspace's whole answer, one list merged and stamped. */
const merged = (list: string, answers: { of: ConsoleTarget; data: Record<string, unknown> }[], unread: { of: ConsoleTarget; status: string; reason: string }[] = []): Record<string, unknown> => {
  const sources: Record<string, unknown>[] = answers.map(({ of, data }) => ({ ...stampOf(of), status: 'ok', at: NOW, durationMs: 10, reason: null, message: null, nextAction: null, data }));
  for (const { of, status, reason } of unread) sources.push({ ...stampOf(of), status, at: NOW, durationMs: 3000, reason, message: null, nextAction: null });
  return {
    success: true,
    data: {
      scope: 'all', asOf: NOW, hostKind: null, catalogStatus: 'ready', bindingRevision: 'bind_catalog',
      partial: unread.length > 0, read: { ok: answers.length, total: answers.length + unread.length }, sources,
      merged: { [list]: answers.flatMap(({ of, data }) => ((data[list] as unknown[]) ?? []).map((row) => ({ ...(row as Record<string, unknown>), ...stampOf(of) }))) },
      nextCursor: null,
    },
  };
};

const principle = (id: string): Record<string, unknown> => ({
  id, text: `text ${id}`, triggerPattern: `when ${id}`, action: 'do', status: 'active', priority: 'medium', scope: 'global', domain: null,
  evaluability: 'high', valueScore: 0.5, adherenceRate: 0.5, painPreventedCount: 0, ruleCount: 0, conflictsWithCount: 0,
  createdAt: NOW, updatedAt: NOW, detectedLanguage: 'en',
});
const activation = (id: string, principleId: string): Record<string, unknown> => ({
  activationId: id, artifactId: `artifact-${id}`, principleId, channel: 'prompt', action: 'prompt_activate', targetRef: 'prompt', activatedAt: NOW, status: 'active',
});
const queue = (stagnationSignals: Record<string, unknown>[] = []): Record<string, unknown> => ({
  pendingReviewCount: 0, behaviorDeviationCount: 0, stagnationSignals,
  governanceState: 'none', stateReasonCode: 'no_pipeline_activity', nextActionCode: 'wait_for_pipeline', stateReason: 'reason', nextAction: 'next',
});

/** Both hold `p1` unactivated; `p2` is activated in alpha only — so it is debt in beta only. */
const PRINCIPLES = [principle('p1'), principle('p2')];
const queueOf = (of: ConsoleTarget): { of: ConsoleTarget; data: Record<string, unknown> } => ({ of, data: queue() });
const answer = (call: Call, governanceUnread: ConsoleTarget | null = null): Record<string, unknown> | undefined => {
  if (call.url === '/api/principles?filter=all') return merged('principles', [{ of: ALPHA, data: { principles: PRINCIPLES, summary: { candidate: 0, probation: 0, active: 2, deprecated: 0, archived: 0, total: 2 } } }, { of: BETA, data: { principles: PRINCIPLES, summary: { candidate: 0, probation: 0, active: 2, deprecated: 0, archived: 0, total: 2 } } }]);
  if (call.url === '/api/activations') return merged('activations', [{ of: ALPHA, data: { activations: [activation('a1', 'p2')], status: 'ok' } }, { of: BETA, data: { activations: [], status: 'ok' } }]);
  if (call.url === '/api/governance/queue') {
    return merged('stagnationSignals', governanceUnread === BETA ? [queueOf(ALPHA)] : [queueOf(ALPHA), queueOf(BETA)], governanceUnread === null ? [] : [{ of: governanceUnread, status: 'timeout', reason: 'source_timeout' }]);
  }
  return undefined;
};

function mountDebt(): void {
  render(createElement(MemoryRouter, { initialEntries: ['/debt'] }, createElement(Routes, null, createElement(Route, { path: '/debt', element: createElement(DebtPage) }))));
}

const cards = (): HTMLElement[] => [...document.querySelectorAll<HTMLElement>('article')];
const chipOf = (card: HTMLElement): string | null => card.querySelector('[data-testid="source-chip"]')?.getAttribute('title');
const cardOf = (workspace: string, principleId: string): HTMLElement => cards().find((card) => chipOf(card) === workspace && card.textContent?.includes(`text ${principleId}`)) as HTMLElement;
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

describe('principle debt across workspaces', () => {
  it('a principle is judged inside its own workspace — the same id in two workspaces is two items, each naming its workspace', async () => {
    const calls = installFetch((call) => answer(call));
    await act(async () => { mountDebt(); });
    await waitFor(() => { expect(cards()).toHaveLength(3); });
    // p1 is debt in both; p2 only in beta (alpha holds its activation).
    expect(cards().map((card) => [chipOf(card), card.textContent?.includes('text p1') ? 'p1' : 'p2'])).toEqual([['alpha', 'p1'], ['beta', 'p1'], ['beta', 'p2']]);
    // Three scope reads, each addressed to no workspace.
    for (const path of ['/api/principles?filter=all', '/api/activations', '/api/governance/queue']) {
      const read = calls.find((call) => call.url === path);
      expect([scopeOf(read), addressedTo(read)]).toEqual(['all', '']);
    }
    expect(screen.queryByTestId('read-scope-notice')).toBeNull();
  });

  it("archiving a card's principle goes to the workspace that holds it — never to the one holding the same id", async () => {
    let archived = '';
    const calls = installFetch((call) => {
      if (call.method === 'POST') { archived = addressedTo(call); return { success: true, data: { ok: true } }; }
      return answer(call);
    });
    await act(async () => { mountDebt(); });
    await waitFor(() => { expect(cards()).toHaveLength(3); });
    await act(async () => { fireEvent.click(within(cardOf('beta', 'p1')).getByTestId('archive-btn-p1')); });
    await act(async () => { fireEvent.click(within(cardOf('beta', 'p1')).getByTestId('confirm-btn-p1')); });
    await waitFor(() => { expect(calls.filter((call) => call.method === 'POST')).toHaveLength(1); });
    const post = calls.find((call) => call.method === 'POST') as Call;
    expect([post.url, addressedTo(post), post.headers[BINDING_REVISION_HEADER], scopeOf(post)]).toEqual(['/api/principles/p1/archive', REF_B, 'bind_bb-v1', undefined]);
    // Only beta's p1 left; alpha's same-numbered principle is still listed as its own debt.
    await waitFor(() => { expect(cards()).toHaveLength(2); });
    expect(cardOf('alpha', 'p1')).toBeTruthy();
    expect(cardOf('beta', 'p2')).toBeTruthy();
  });

  it('a workspace whose queue did not answer is named — and its principles are not judged on the others', async () => {
    installFetch((call) => answer(call, BETA));
    await act(async () => { mountDebt(); });
    const notice = await screen.findByTestId('read-scope-notice');
    expect([notice.getAttribute('data-ok'), notice.getAttribute('data-total')]).toEqual(['1', '2']);
    expect(within(notice).getAllByTestId('source-failed').map((node) => node.getAttribute('data-reason'))).toEqual(['source_timeout']);
    // Only alpha is judged (its one debt, p1); beta's debt is unknown — not "none".
    await waitFor(() => { expect(cards()).toHaveLength(1); });
    expect([chipOf(cards()[0] as HTMLElement), cards()[0]?.textContent]).toEqual(['alpha', expect.stringContaining('text p1')]);
    expect(screen.queryByTestId('debt-empty-state')).toBeNull();
  });
});
