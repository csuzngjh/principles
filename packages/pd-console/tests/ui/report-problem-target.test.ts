// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createElement } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { ReportProblemPage } from '../../src/ui/pages/report-problem/ReportProblemPage.js';
import { applyConsoleCatalog, resetConsoleTargetState, selectConsoleTarget, selectHostKind, setConsoleScopeMode } from '../../src/ui/utils/console-target-store.js';
import { BINDING_REVISION_HEADER, WORKSPACE_REF_HEADER, type ConsoleCatalog, type ConsoleTarget } from '../../src/ui/utils/console-target.js';

const { translate } = vi.hoisted(() => ({ translate: (key: string) => key }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: translate, i18n: { language: 'en' } }) }));

afterEach(() => { cleanup(); vi.unstubAllGlobals(); resetConsoleTargetState(); });
const alpha: ConsoleTarget = { workspaceRef: `ws_${'a'.repeat(24)}`, bindingRevision: 'bind_alpha-v1', hostKinds: ['codex'], name: 'alpha', discoveryVerdict: 'authorized', readable: true, writable: true, conflict: false, reason: null, nextAction: null };
const beta: ConsoleTarget = { ...alpha, workspaceRef: `ws_${'b'.repeat(24)}`, bindingRevision: 'bind_beta-v1', name: 'beta' };
const catalog: ConsoleCatalog = { status: 'ready', sampledAt: '2026-12-28T12:00:00.000Z', degradedReason: null, nextAction: null, allScopeReads: [], dispatchablePrefixes: ['/api/config', '/api/lifecycle', '/api/health/workspace', '/api/feedback'], targets: [alpha, beta] };

it('submitting feedback in alpha keeps alpha diagnostics and write destination if selection switches to beta while waiting', async () => {
  setConsoleScopeMode('aggregate');
  applyConsoleCatalog(catalog);
  selectConsoleTarget(alpha);
  let release: () => void = () => { throw new Error('health request not started'); };
  const pending = new Promise<void>((resolve) => { release = resolve; });
  const requests: { path: string; headers: Record<string, string>; body: unknown; method: string }[] = [];
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input);
    const headers = Object.fromEntries(new Headers(init?.headers).entries());
    const method = init?.method ?? 'GET';
    requests.push({ path, headers, body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined, method });
    let data: unknown = {};
    if (path === '/api/feedback/reports' && method === 'GET') data = { drafts: [] };
    if (path === '/api/health/workspace' || path === '/api/health') {
      await pending;
      data = { overall: headers[WORKSPACE_REF_HEADER] === alpha.workspaceRef ? 'healthy' : 'degraded', generatedAt: '2026-12-28T12:00:00.000Z' };
    }
    return { ok: true, status: 200, json: async () => ({ success: true, data }) };
  }));
  render(createElement(MemoryRouter, null, createElement(ReportProblemPage)));
  const title = await screen.findByLabelText('pages.reportProblem.form.titleLabel');
  fireEvent.change(title, { target: { value: 'Synthetic feedback' } });
  fireEvent.change(screen.getByLabelText('pages.reportProblem.form.descriptionLabel'), { target: { value: 'Synthetic description' } });
  fireEvent.click(screen.getByText('pages.reportProblem.form.submit'));
  await waitFor(() => expect(requests.some((x) => x.path.startsWith('/api/health'))).toBe(true));
  act(() => { selectHostKind(null); release(); });
  await waitFor(() => expect(requests.some((x) => x.path === '/api/feedback/reports' && x.method === 'POST')).toBe(true));
  const post = requests.find((x) => x.path === '/api/feedback/reports' && x.method === 'POST');
  expect(post?.headers[WORKSPACE_REF_HEADER]).toBe(alpha.workspaceRef);
  expect(post?.headers[BINDING_REVISION_HEADER]).toBe(alpha.bindingRevision);
  expect(post?.body).toMatchObject({ diagnostics: { canary: { status: 'available', summary: expect.stringContaining('overall=healthy') } } });
  expect(requests.some((x) => x.path === '/api/health/workspace' && x.headers[WORKSPACE_REF_HEADER] === alpha.workspaceRef)).toBe(true);
});
