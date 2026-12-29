// @vitest-environment jsdom
/**
 * The browser transport of the multi-host Console
 * (SPEC-PD-MULTI-HOST-GOVERNANCE-CONSOLE-001 §4.2): the REAL `request()`
 * against a stubbed `fetch`, proving which requests carry a target and which
 * never do, and that a refusal about the target reaches the shell.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { request } from '../../src/ui/api-client.js';
import {
  BINDING_REVISION_HEADER,
  parseConsoleCatalog,
  WORKSPACE_REF_HEADER,
  type ConsoleCatalog,
  type ConsoleTarget,
} from '../../src/ui/utils/console-target.js';
import {
  applyConsoleCatalog,
  clearConsoleTarget,
  onTargetProblem,
  resetConsoleTargetState,
  selectConsoleTarget,
  setConsoleScopeMode,
} from '../../src/ui/utils/console-target-store.js';

const REF_A = `ws_${'a'.repeat(24)}`;
const REF_B = `ws_${'b'.repeat(24)}`;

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

function catalogOf(targets: ConsoleTarget[]): ConsoleCatalog {
  const parsed = parseConsoleCatalog({
    aggregationProtocolVersion: 1,
    status: 'ready',
    sampledAt: '2026-12-28T12:00:00.000Z',
    bindingRevision: `bind_${'f'.repeat(24)}`,
    degradedReason: null,
    nextAction: null,
    dispatchablePrefixes: ['/api/config', '/api/pain-inbox'],
    targets,
  });
  if (parsed === null) throw new Error('fixture catalog does not parse');
  return parsed;
}

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
}

/** Stubs `fetch` and records what went over the wire. `answer` picks the response for a call. */
function installFetch(answer: (call: Call) => { ok: boolean; status: number; body: unknown }): Call[] {
  const calls: Call[] = [];
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const call: Call = {
      url: String(input),
      method: init?.method ?? 'GET',
      headers: { ...((init?.headers ?? {}) as Record<string, string>) },
    };
    calls.push(call);
    const response = answer(call);
    return { ok: response.ok, status: response.status, json: async () => response.body };
  }));
  return calls;
}

const ok = (data: unknown): { ok: boolean; status: number; body: unknown } => ({ ok: true, status: 200, body: { success: true, data } });
const refused = (error: string): { ok: boolean; status: number; body: unknown } => ({ ok: false, status: 409, body: { error, message: `refused: ${error}`, nextAction: 'Reload.' } });
const targetHeadersOf = (call: Call | undefined): Record<string, string> => ({
  ref: call?.headers[WORKSPACE_REF_HEADER] ?? '',
  revision: call?.headers[BINDING_REVISION_HEADER] ?? '',
});

beforeEach(() => {
  resetConsoleTargetState();
});

afterEach(() => {
  vi.unstubAllGlobals();
  resetConsoleTargetState();
});

describe('request() — which requests carry a target', () => {
  it('a single-workspace instance addresses nothing, whatever the mount', async () => {
    setConsoleScopeMode('single');
    applyConsoleCatalog(catalogOf([target(REF_A), target(REF_B)]));
    selectConsoleTarget(target(REF_A));
    const calls = installFetch(() => ok({}));
    await request('/api/config/summary');
    await request('/api/pain-inbox?status=open', { method: 'PATCH', body: '{}' });
    expect(calls).toHaveLength(2);
    for (const call of calls) expect(targetHeadersOf(call)).toEqual({ ref: '', revision: '' });
  });

  it('an aggregate instance with a selected target addresses every dispatchable request with the target and its verified revision', async () => {
    setConsoleScopeMode('aggregate');
    applyConsoleCatalog(catalogOf([target(REF_A), target(REF_B)]));
    selectConsoleTarget(target(REF_B));
    const calls = installFetch(() => ok({}));
    await request('/api/config/summary');
    await request('/api/pain-inbox/pain-1/snooze', { method: 'PATCH', body: '{}' });
    expect(calls.map(targetHeadersOf)).toEqual([
      { ref: REF_B, revision: 'bind_bb-v1' },
      { ref: REF_B, revision: 'bind_bb-v1' },
    ]);
  });

  it('installation-level mounts are never addressed on an aggregate instance — update, the registry, the catalog itself', async () => {
    setConsoleScopeMode('aggregate');
    applyConsoleCatalog(catalogOf([target(REF_A), target(REF_B)]));
    selectConsoleTarget(target(REF_A));
    const calls = installFetch(() => ok({}));
    await request('/api/update/check', { method: 'POST' });
    await request('/api/workspaces');
    await request('/api/console/targets');
    await request('/api/health');
    for (const call of calls) expect(targetHeadersOf(call), call.url).toEqual({ ref: '', revision: '' });
  });

  it('with no target selected nothing is addressed — the server refuses, and the shell asks', async () => {
    setConsoleScopeMode('aggregate');
    applyConsoleCatalog(catalogOf([target(REF_A), target(REF_B)]));
    const calls = installFetch(() => refused('target_required'));
    const result = await request('/api/config/summary');
    expect(result).toMatchObject({ success: false, code: 'target_required', status: 409 });
    expect(targetHeadersOf(calls[0])).toEqual({ ref: '', revision: '' });
  });

  it('the revision a request carries is the one the LAST catalog sample verified', async () => {
    setConsoleScopeMode('aggregate');
    applyConsoleCatalog(catalogOf([target(REF_A), target(REF_B)]));
    selectConsoleTarget(target(REF_B));
    const calls = installFetch(() => ok({}));
    await request('/api/config/summary');
    // A binding moved: the same target, a new revision.
    applyConsoleCatalog(catalogOf([target(REF_A), target(REF_B, { bindingRevision: 'bind_bb-v2' })]));
    await request('/api/config/summary');
    expect(calls.map((call) => targetHeadersOf(call).revision)).toEqual(['bind_bb-v1', 'bind_bb-v2']);
  });

  it('deselecting the target stops addressing requests at once', async () => {
    setConsoleScopeMode('aggregate');
    applyConsoleCatalog(catalogOf([target(REF_A)]));
    selectConsoleTarget(target(REF_A));
    const calls = installFetch(() => ok({}));
    await request('/api/config/summary');
    clearConsoleTarget();
    await request('/api/config/summary');
    expect(calls.map((call) => targetHeadersOf(call).ref)).toEqual([REF_A, '']);
  });

  it("a caller's own header wins over the selected target", async () => {
    setConsoleScopeMode('aggregate');
    applyConsoleCatalog(catalogOf([target(REF_A), target(REF_B)]));
    selectConsoleTarget(target(REF_A));
    const calls = installFetch(() => ok({}));
    await request('/api/config/summary', { headers: { [WORKSPACE_REF_HEADER]: REF_B } });
    expect(targetHeadersOf(calls[0])).toEqual({ ref: REF_B, revision: 'bind_aa-v1' });
  });
});

describe('request() — a refusal about the target reaches the shell', () => {
  it('reports the target problem codes and nothing else', async () => {
    setConsoleScopeMode('aggregate');
    applyConsoleCatalog(catalogOf([target(REF_A)]));
    selectConsoleTarget(target(REF_A));
    installFetch((call) => (call.url.includes('stale') ? refused('target_stale') : call.url.includes('binding') ? refused('target_binding_unverified') : ok({})));
    const seen: string[] = [];
    const unsubscribe = onTargetProblem((code) => seen.push(code));
    await request('/api/config/stale');
    await request('/api/config/binding');
    await request('/api/config/summary');
    unsubscribe();
    await request('/api/config/stale');
    expect(seen).toEqual(['target_stale', 'target_binding_unverified']);
  });

  it('does not report an unrelated refusal, and stops reporting once the shell unsubscribes', async () => {
    setConsoleScopeMode('aggregate');
    applyConsoleCatalog(catalogOf([target(REF_A)]));
    const calls = installFetch(() => ({ ok: false, status: 400, body: { error: 'report_not_generated', message: 'no report' } }));
    const handler = vi.fn();
    const unsubscribe = onTargetProblem(handler);
    await request('/api/config/summary');
    expect(handler).not.toHaveBeenCalled();
    expect(calls).toHaveLength(1);
    unsubscribe();
  });

  it('a target-coded refusal on an installation-level mount is not reported — the catalog reads must not re-trigger themselves', async () => {
    setConsoleScopeMode('aggregate');
    applyConsoleCatalog(catalogOf([target(REF_A)]));
    installFetch(() => refused('targets_unavailable'));
    const handler = vi.fn();
    const unsubscribe = onTargetProblem(handler);
    await request('/api/console/targets/refresh', { method: 'POST' });
    await request('/api/update/check');
    unsubscribe();
    expect(handler).not.toHaveBeenCalled();
  });
});
