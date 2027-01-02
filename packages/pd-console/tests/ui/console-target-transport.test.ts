// @vitest-environment jsdom
/**
 * The browser transport of the multi-host Console
 * (SPEC-PD-MULTI-HOST-GOVERNANCE-CONSOLE-001 §3.1.7 / §4.2): the REAL
 * `request()` against a stubbed `fetch`, proving which requests carry a
 * target, which carry the all-hosts scope, which are refused unsent, and
 * that a refusal about the target reaches the shell.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { request } from '../../src/ui/api-client.js';
import { approveApproval, rejectApproval } from '../../src/ui/api.js';
import type { ApprovalReviewGuard } from '../../src/ui/utils/approval-review.js';
import {
  BINDING_REVISION_HEADER,
  parseConsoleCatalog,
  SCOPE_ALL,
  SCOPE_HEADER,
  WORKSPACE_REF_HEADER,
  type ConsoleCatalog,
  type ConsoleTarget,
} from '../../src/ui/utils/console-target.js';
import {
  applyConsoleCatalog,
  clearConsoleTarget,
  getConsoleTargetState,
  onTargetProblem,
  requestTargetChoice,
  resetConsoleTargetState,
  selectConsoleTarget,
  selectHostKind,
  setConsoleScopeMode,
  setImpliedTarget,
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
    allScopeReads: ['/api/pain-inbox'],
    targets,
  });
  if (parsed === null) throw new Error('fixture catalog does not parse');
  return parsed;
}

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  requestBody?: BodyInit | null;
}

/** Stubs `fetch` and records what went over the wire. `answer` picks the response for a call. */
function installFetch(answer: (call: Call) => { ok: boolean; status: number; body: unknown }): Call[] {
  const calls: Call[] = [];
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const call: Call = {
      url: String(input),
      method: init?.method ?? 'GET',
      headers: { ...((init?.headers ?? {}) as Record<string, string>) },
      requestBody: init?.body,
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

  it('in the all-hosts scope, a merged list read asks for the scope and names no workspace — the server fans out', async () => {
    setConsoleScopeMode('aggregate');
    applyConsoleCatalog(catalogOf([target(REF_A), target(REF_B)]));
    const calls = installFetch(() => ok({}));
    await request('/api/pain-inbox');
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe('/api/pain-inbox');
    expect(calls[0]?.headers[SCOPE_HEADER]).toBe(SCOPE_ALL);
    expect(targetHeadersOf(calls[0])).toEqual({ ref: '', revision: '' });
  });

  it('a host tab travels with every merged read as the route\'s own host parameter — once', async () => {
    setConsoleScopeMode('aggregate');
    applyConsoleCatalog(catalogOf([target(REF_A), target(REF_B)]));
    selectHostKind('codex');
    const calls = installFetch(() => ok({}));
    await request('/api/pain-inbox?includeSnoozed=1');
    await request('/api/pain-inbox?host=workbuddy');
    // A non-merged request carries no host filter: the server would not know what to do with it.
    await request('/api/update/check', { method: 'POST' });
    expect(calls.map((call) => call.url)).toEqual(['/api/pain-inbox?includeSnoozed=1&host=codex', '/api/pain-inbox?host=workbuddy', '/api/update/check']);
  });

  it('in the all-hosts scope, anything that is not a merged read must name a workspace — otherwise it is refused HERE, unsent', async () => {
    setConsoleScopeMode('aggregate');
    applyConsoleCatalog(catalogOf([target(REF_A), target(REF_B)]));
    const calls = installFetch(() => ok({}));
    const problems: string[] = [];
    const unsubscribe = onTargetProblem((code) => problems.push(code));
    const read = await request('/api/config/summary');
    const write = await request('/api/pain-inbox/pain-1/snooze', { method: 'PATCH', body: '{}' });
    const writeOnAListPath = await request('/api/pain-inbox', { method: 'POST', body: '{}' });
    unsubscribe();
    expect(calls).toEqual([]);
    for (const result of [read, write, writeOnAListPath]) {
      expect(result).toMatchObject({ success: false, code: 'target_required', status: 428 });
    }
    // A refusal the shell itself made is not news about the catalog: nothing re-samples for it.
    expect(problems).toEqual([]);
  });

  it('while the choice is shown, nothing is addressed at all — not even a merged read, and not a read that asks for the scope', async () => {
    setConsoleScopeMode('aggregate');
    applyConsoleCatalog(catalogOf([target(REF_A), target(REF_B)]));
    requestTargetChoice();
    const calls = installFetch(() => refused('target_required'));
    const result = await request('/api/pain-inbox');
    const across = await request('/api/pain-inbox', { scope: 'all' });
    for (const outcome of [result, across]) expect(outcome).toMatchObject({ success: false, code: 'target_required' });
    expect(calls).toEqual([]);
  });

  it('a request that names its workspace is addressed to it whatever the scope is — a row\'s own action, a detail read', async () => {
    setConsoleScopeMode('aggregate');
    const alpha = target(REF_A);
    const beta = target(REF_B);
    applyConsoleCatalog(catalogOf([alpha, beta]));
    const calls = installFetch(() => ok({}));
    await request('/api/pain-inbox/pain-1/snooze', { method: 'PATCH', body: '{}', target: alpha });
    await request('/api/config/summary', { target: { workspaceRef: beta.workspaceRef, bindingRevision: beta.bindingRevision } });
    // … and the scope does not leak into it: no scope header, no host filter.
    await request('/api/pain-inbox', { target: alpha });
    expect(calls.map(targetHeadersOf)).toEqual([
      { ref: REF_A, revision: 'bind_aa-v1' },
      { ref: REF_B, revision: 'bind_bb-v1' },
      { ref: REF_A, revision: 'bind_aa-v1' },
    ]);
    expect(calls.every((call) => call.headers[SCOPE_HEADER] === undefined)).toBe(true);
    // In the one-target view an explicit other target still wins, as a caller's own header always did.
    selectConsoleTarget(beta);
    await request('/api/config/summary', { target: alpha });
    expect(targetHeadersOf(calls[3])).toEqual({ ref: REF_A, revision: 'bind_aa-v1' });
  });

  it('approval options retain the addressed workspace while keeping review evidence and reason in the body', async () => {
    setConsoleScopeMode('aggregate');
    const alpha = target(REF_A), beta = target(REF_B);
    applyConsoleCatalog(catalogOf([alpha, beta]));
    selectConsoleTarget(alpha);
    const expectedReview: ApprovalReviewGuard = { schemaVersion: 'approval-review', approvalId: 'approval-one', artifactId: 'artifact-one', channel: 'prompt', artifactState: 'present', artifactDigest: `sha256:${'a'.repeat(64)}` };
    const calls = installFetch((call) => ok({ approvalId: 'approval-one', artifactId: 'artifact-one', channel: 'prompt', riskLevel: 'low', status: call.url.endsWith('/approve') ? 'approved' : 'rejected', requestedAt: '2026-12-28T12:00:00.000Z' }));
    const approved = await approveApproval('approval-one', 'reviewed', { target: beta, expectedReview, briefReceipt: 'brief-one', targetHost: 'codex' });
    const rejected = await rejectApproval('approval-one', 'needs revision', { target: beta, expectedReview, briefReceipt: 'brief-two' });
    expect(approved.success).toBe(true);
    expect(rejected.success).toBe(true);
    expect(calls.map(targetHeadersOf)).toEqual([{ ref: REF_B, revision: beta.bindingRevision }, { ref: REF_B, revision: beta.bindingRevision }]);
    expect(calls.map(call => call.requestBody)).toEqual([
      JSON.stringify({ note: 'reviewed', briefReceipt: 'brief-one', expectedReview, host: 'codex' }),
      JSON.stringify({ reason: 'needs revision', briefReceipt: 'brief-two', expectedReview }),
    ]);
  });

  it('a page that views one workspace addresses its own unaddressed requests to it — and nothing else\'s', async () => {
    setConsoleScopeMode('aggregate');
    applyConsoleCatalog(catalogOf([target(REF_A), target(REF_B)]));
    setImpliedTarget(target(REF_B));
    const calls = installFetch(() => ok({}));
    await request('/api/config/summary');
    expect(targetHeadersOf(calls[0])).toEqual({ ref: REF_B, revision: 'bind_bb-v1' });
    // The same workspace on a route that CAN be read across: the page is not
    // reading across, it is reading one — its answer is that workspace's own,
    // never the merge under it (two workspaces may hold the same record id).
    await request('/api/pain-inbox');
    expect(targetHeadersOf(calls[1])).toEqual({ ref: REF_B, revision: 'bind_bb-v1' });
    expect(calls[1]?.headers[SCOPE_HEADER]).toBeUndefined();
    // A read that says it reads across is the merge all the same: which
    // workspace the page shown reads does not apply to it.
    await request('/api/pain-inbox', { scope: 'all' });
    expect(calls[2]?.headers[SCOPE_HEADER]).toBe(SCOPE_ALL);
    expect(targetHeadersOf(calls[2])).toEqual({ ref: '', revision: '' });
    // The page is gone: its workspace no longer addresses anything.
    setImpliedTarget(null);
    const refusedHere = await request('/api/config/summary');
    expect(refusedHere).toMatchObject({ success: false, code: 'target_required' });
    expect(calls).toHaveLength(3);
  });

  it('an address is taken when the request STARTS — a scope change afterwards never moves it', async () => {
    setConsoleScopeMode('aggregate');
    applyConsoleCatalog(catalogOf([target(REF_A), target(REF_B)]));
    const seen: string[] = [];
    const calls = installFetch((call) => {
      seen.push(call.headers[WORKSPACE_REF_HEADER] ?? call.headers[SCOPE_HEADER] ?? '');
      return ok({});
    });
    const first = request('/api/pain-inbox');
    selectConsoleTarget(target(REF_A));
    await first;
    await request('/api/config/summary');
    expect(seen).toEqual([SCOPE_ALL, REF_A]);
    expect(calls).toHaveLength(2);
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

  it('deselecting the target stops addressing requests at once — the all-hosts scope that follows names no workspace', async () => {
    setConsoleScopeMode('aggregate');
    applyConsoleCatalog(catalogOf([target(REF_A)]));
    selectConsoleTarget(target(REF_A));
    const calls = installFetch(() => ok({}));
    await request('/api/config/summary');
    clearConsoleTarget();
    const after = await request('/api/config/summary');
    expect(calls.map((call) => targetHeadersOf(call).ref)).toEqual([REF_A]);
    // Nothing addresses the second request any more, so it is not sent.
    expect(after).toMatchObject({ success: false, code: 'target_required' });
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
    selectConsoleTarget(target(REF_A));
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


it('an explicit workspace does not retain the previous global host filter', () => {
  selectHostKind('workbuddy');
  selectConsoleTarget(target(REF_A));
  expect(getConsoleTargetState().hostKind).toBeNull();
  expect(getConsoleTargetState().target?.workspaceRef).toBe(REF_A);
});
