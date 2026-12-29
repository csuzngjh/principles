/**
 * The all-hosts read scope (SPEC-PD-MULTI-HOST-GOVERNANCE-CONSOLE-001
 * §3.1.7 / §4.2 / §7 / §9.1): one GET answered by every readable workspace
 * target and merged.
 *
 * `console-target-dispatch.test.ts` proves the wiring through the real server
 * handler; this file pins what the merge itself means — with the sources'
 * answers under exact control, including the ones that come late, wrong or
 * not at all. Sources answer through the REAL `sendJson`, so the capture a
 * source writes into is proven against the only writer routes use.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { sendJson } from '../../src/server/utils/response.js';
import {
  findMergedRead,
  findSourceViolation,
  judgeScopeRequest,
  mergeSourceOutcomes,
  MERGED_READS,
  readAcrossTargets,
  readPageRequest,
  SCOPE_ALL,
  SCOPE_HEADER,
  SINGLE_SOURCE_TIMEOUT_MS,
  type ConsoleTargetCatalog,
  type MergedReadSpec,
  type ServedTarget,
  type SourceOutcome,
} from '../../src/server/merged-read.js';
import { BINDING_REVISION_HEADER, WORKSPACE_REF_HEADER } from '../../src/server/console-targets.js';

const REF_A = `ws_${'a'.repeat(24)}`;
const REF_B = `ws_${'b'.repeat(24)}`;
const REF_C = `ws_${'c'.repeat(24)}`;

function target(ref: string, hosts: string[], overrides: Partial<ServedTarget> = {}): ServedTarget {
  return {
    workspaceRef: ref,
    bindingRevision: `bind_${ref.slice(3)}`,
    hostKinds: hosts,
    name: `ws-${ref.slice(-2)}`,
    discoveryVerdict: 'authorized',
    readable: true,
    writable: true,
    conflict: false,
    reason: null,
    nextAction: null,
    canonicalDir: `D:\\pd\\${ref}`,
    ...overrides,
  };
}

const ALPHA = target(REF_A, ['openclaw']);
const BETA = target(REF_B, ['codex', 'workbuddy']);
const GAMMA = target(REF_C, ['workbuddy']);

function catalogOf(targets: ServedTarget[], overrides: Partial<ConsoleTargetCatalog> = {}): ConsoleTargetCatalog {
  return { status: 'ready', sampledAt: '2026-12-29T03:00:00.000Z', bindingRevision: 'bind_catalog', degradedReason: null, nextAction: null, targets, ...overrides };
}

const PAIN_INBOX = findMergedRead('/api/pain-inbox');
if (PAIN_INBOX === null) throw new Error('the pain inbox is a merged read');

interface Answer {
  readonly status?: number;
  readonly data?: Record<string, unknown>;
  /** Answer only when this promise resolves. */
  readonly gate?: Promise<void>;
  /** Write raw text instead of a JSON envelope. */
  readonly raw?: string;
}

const asRequest = (url: string, headers: Record<string, string> = {}): IncomingMessage => ({ url, headers, method: 'GET' } as unknown as IncomingMessage);

/** A dispatch that answers each target from a script and records what it was asked. */
function scriptedDispatch(script: Record<string, Answer>): { dispatch: (req: IncomingMessage, res: ServerResponse) => void; asked: { ref: string | undefined; url: string; scope: unknown; revision: unknown }[] } {
  const asked: { ref: string | undefined; url: string; scope: unknown; revision: unknown }[] = [];
  return {
    asked,
    dispatch: (req, res) => {
      asked.push({ ref: req.headers[WORKSPACE_REF_HEADER] as string | undefined, url: req.url ?? '', scope: req.headers[SCOPE_HEADER], revision: req.headers[BINDING_REVISION_HEADER] });
      const ref = req.headers[WORKSPACE_REF_HEADER];
      const answer = script[ref ?? ''] ?? { data: {} };
      void (async () => {
        if (answer.gate !== undefined) await answer.gate;
        if (answer.raw !== undefined) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(answer.raw);
          return;
        }
        if (answer.data === undefined) {
          sendJson(res, answer.status ?? 500, { success: false, error: 'workspace_unavailable', message: 'the database is locked' });
          return;
        }
        sendJson(res, answer.status ?? 200, { success: true, data: answer.data });
      })();
    },
  };
}

const pain = (id: string, createdAt: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({ id, createdAt, text: `pain ${id}`, ...extra });

async function readAll(options: { targets?: ServedTarget[]; script?: Record<string, Answer>; hostKind?: string | null; url?: string; timeoutMs?: number; catalog?: Partial<ConsoleTargetCatalog> }) {
  const targets = options.targets ?? [ALPHA, BETA, GAMMA];
  const scripted = scriptedDispatch(options.script ?? {});
  const answer = await readAcrossTargets({
    req: asRequest(options.url ?? '/api/pain-inbox', { [SCOPE_HEADER]: SCOPE_ALL, [WORKSPACE_REF_HEADER]: 'ws_must-not-leak' }),
    spec: PAIN_INBOX,
    catalog: catalogOf(targets, options.catalog),
    hostKind: options.hostKind ?? null,
    page: null,
    dispatch: scripted.dispatch,
    timeoutMs: options.timeoutMs ?? 2_000,
    now: () => '2026-12-29T03:00:00.000Z',
  });
  return { answer, scripted, data: answer.payload.data as Record<string, unknown> };
}

describe('merged read — what the sources answered', () => {
  it('is one list across the workspaces: every record stamped with ITS workspace, newest first, counts summed', async () => {
    const { answer, data } = await readAll({
      script: {
        [REF_A]: { data: { items: [pain('p1', '2026-12-29T02:00:00.000Z'), pain('p2', '2026-12-27T02:00:00.000Z')], total: 2, snoozedCount: 0, byHost: { openclaw: 2 } } },
        [REF_B]: { data: { items: [pain('p3', '2026-12-28T02:00:00.000Z')], total: 1, snoozedCount: 1, byHost: { codex: 1 } } },
        [REF_C]: { data: { items: [], total: 0, snoozedCount: 0, byHost: {} } },
      },
    });
    expect(answer.status).toBe(200);
    expect(answer.payload.success).toBe(true);
    const merged = data.merged as Record<string, unknown>;
    const items = merged.items as Record<string, unknown>[];
    expect(items.map((item) => [item.id, item.workspaceRef])).toEqual([
      ['p1', REF_A], ['p3', REF_B], ['p2', REF_A],
    ]);
    // The stamp names the workspace — never its directory.
    expect(items[0]).toEqual({ workspaceRef: REF_A, bindingRevision: ALPHA.bindingRevision, workspaceName: ALPHA.name, workspaceHostKinds: ['openclaw'], id: 'p1', createdAt: '2026-12-29T02:00:00.000Z', text: 'pain p1' });
    expect(JSON.stringify(answer.payload)).not.toContain('D:\\\\pd');
    // The counts: summed over the sources that answered.
    expect(merged.total).toBe(3);
    expect(merged.snoozedCount).toBe(1);
    expect(data.scope).toBe('all');
    expect(data.partial).toBe(false);
    expect(data.read).toEqual({ ok: 3, total: 3 });
    expect(data.asOf).toBe('2026-12-29T03:00:00.000Z');
    expect(data.bindingRevision).toBe('bind_catalog');
    expect(data.nextCursor).toBeNull();
  });

  it('everything that is not a merged list stays with the workspace that said it — one host\'s flag is never the whole answer', async () => {
    const { data } = await readAll({
      script: {
        [REF_A]: { data: { items: [], total: 0, byHost: { openclaw: 2 } } },
        [REF_B]: { data: { items: [], total: 0, byHost: { codex: 1 }, paused: true } },
      },
      targets: [ALPHA, BETA],
    });
    expect(Object.hasOwn(data, 'byHost')).toBe(false);
    expect(Object.hasOwn(data, 'paused')).toBe(false);
    const sources = data.sources as Record<string, unknown>[];
    expect(sources.map((source) => [source.workspaceRef, source.status, source.workspaceHostKinds])).toEqual([[REF_A, 'ok', ['openclaw']], [REF_B, 'ok', ['codex', 'workbuddy']]]);
    expect(sources[0]?.data).toEqual({ items: [], total: 0, byHost: { openclaw: 2 } });
    expect(sources[1]?.data).toEqual({ items: [], total: 0, byHost: { codex: 1 }, paused: true });
    expect(Object.hasOwn(sources[0] ?? {}, 'canonicalDir')).toBe(false);
  });

  it('§9.1 — the same id in three workspaces is three objects; within one workspace it is one', async () => {
    const { data } = await readAll({
      script: {
        [REF_A]: { data: { items: [pain('same', '2026-12-29T02:00:00.000Z'), pain('same', '2026-12-29T02:00:00.000Z')], total: 1 } },
        [REF_B]: { data: { items: [pain('same', '2026-12-29T02:00:00.000Z')], total: 1 } },
        [REF_C]: { data: { items: [pain('same', '2026-12-29T02:00:00.000Z')], total: 1 } },
      },
    });
    const items = data.merged.items as Record<string, unknown>[];
    expect(items).toHaveLength(3);
    // Equal time: ordered by workspace, a total order across sources.
    expect(items.map((item) => item.workspaceRef)).toEqual([REF_A, REF_B, REF_C]);
  });

  it('equal times order by workspace, then by the record\'s own key; a record without a time follows the dated ones', async () => {
    const spec: MergedReadSpec = { path: '/api/x', collections: [{ field: 'rows', time: 'at', id: 'id' }], sums: [] };
    const outcome = (t: ServedTarget, rows: Record<string, unknown>[]): SourceOutcome => ({ target: t, status: 'ok', at: 'now', durationMs: 1, data: { rows } });
    const { payload } = mergeSourceOutcomes(spec, [outcome(GAMMA, [{ id: 'b', at: '2026-01-01' }, { id: 'untimed' }]), outcome(ALPHA, [{ id: 'z', at: '2026-01-01' }, { id: 'a', at: '2026-01-02' }])], { asOf: 'now', hostKind: null, catalog: catalogOf([ALPHA, GAMMA]), page: null });
    const rows = (payload.data as { merged: { rows: Record<string, unknown>[] } }).merged.rows;
    expect(rows.map((row) => `${row.workspaceRef.slice(-2)}:${String(row.id)}`)).toEqual(['aa:a', 'aa:z', 'cc:b', 'cc:untimed']);
  });
});

describe('merged read — sources that did not contribute', () => {
  it('a target that is not readable is listed with its reason and never read; the rest answer and the read is partial', async () => {
    const { data, scripted } = await readAll({
      targets: [ALPHA, target(REF_B, ['workbuddy'], { readable: false, writable: false, conflict: true, discoveryVerdict: 'conflicting', reason: 'two bindings disagree', nextAction: 'Resolve the binding.' }), GAMMA],
      script: { [REF_A]: { data: { items: [pain('p1', '2026-12-29T02:00:00.000Z')], total: 1, snoozedCount: 0 } }, [REF_C]: { data: { items: [], total: 0, snoozedCount: 0 } } },
    });
    expect(scripted.asked.map((asked) => asked.ref)).toEqual([REF_A, REF_C]);
    const sources = data.sources as Record<string, unknown>[];
    expect(sources.map((source) => [source.workspaceRef, source.status, source.reason])).toEqual([
      [REF_A, 'ok', undefined], [REF_B, 'unavailable', 'two bindings disagree'], [REF_C, 'ok', undefined],
    ]);
    expect(sources[1]?.nextAction).toBe('Resolve the binding.');
    expect(sources[1]?.workspaceHostKinds).toEqual(['workbuddy']);
    expect(data.partial).toBe(true);
    expect(data.read).toEqual({ ok: 2, total: 3 });
  });

  it('a source that refused (its own error status) is reported with its code and words — and is not an empty list', async () => {
    const { data } = await readAll({
      script: { [REF_A]: { data: { items: [], total: 0, snoozedCount: 0 } }, [REF_B]: {}, [REF_C]: { data: { items: [], total: 0, snoozedCount: 0 } } },
    });
    const sources = data.sources as Record<string, unknown>[];
    expect(sources[1]?.status).toBe('error');
    expect(sources[1]?.reason).toBe('source_error:workspace_unavailable');
    expect(sources[1]?.message).toBe('the database is locked');
    expect(data.partial).toBe(true);
    // The count is what the two sources that answered know: a lower bound, said as such by `partial`.
    expect((data.merged as Record<string, unknown>).total).toBe(0);
    expect(data.read).toEqual({ ok: 2, total: 3 });
  });

  it('a source whose answer is not what this reader can merge is invalid — never partly taken', async () => {
    const cases: Record<string, Answer> = {
      notAnArray: { data: { items: { nope: true }, total: 0, snoozedCount: 0 } },
      elementNotRecord: { data: { items: ['p1'], total: 0, snoozedCount: 0 } },
      countNegative: { data: { items: [], total: -1, snoozedCount: 0 } },
      countNotInteger: { data: { items: [], total: 1.5, snoozedCount: 0 } },
      recordBearsWorkspace: { data: { items: [pain('p1', '2026-12-29T02:00:00.000Z', { workspaceRef: 'ws_somewhere' })], total: 1, snoozedCount: 0 } },
      notJson: { raw: '<html>gateway</html>' },
      successFalse: { raw: JSON.stringify({ success: false, error: 'workspace_unavailable' }) },
    };
    const expected: Record<string, string> = {
      notAnArray: 'source_invalid_shape:items',
      elementNotRecord: 'source_invalid_record:items',
      countNegative: 'source_invalid_count:total',
      countNotInteger: 'source_invalid_count:total',
      recordBearsWorkspace: 'source_record_bears_workspace:items',
      notJson: 'source_invalid_json',
      successFalse: 'source_error:workspace_unavailable',
    };
    for (const [label, answer] of Object.entries(cases)) {
      const { data } = await readAll({ targets: [ALPHA, BETA], script: { [REF_A]: { data: { items: [], total: 0, snoozedCount: 0 } }, [REF_B]: answer } });
      const source = (data.sources as Record<string, unknown>[])[1];
      expect(source?.status, label).toBe(label === 'successFalse' ? 'error' : 'invalid');
      expect(source?.reason, label).toBe(expected[label]);
      expect(source?.data, label).toBeUndefined();
      expect(data.partial, label).toBe(true);
      // The healthy source is not dragged down by the other one's shape.
      expect(data.read, label).toEqual({ ok: 1, total: 2 });
    }
  });

  it('when no source answered the read is unavailable — never an empty list over workspaces that were not read', async () => {
    const { answer } = await readAll({
      script: { [REF_A]: {}, [REF_B]: { raw: 'nope' }, [REF_C]: {} },
    });
    expect(answer.status).toBe(503);
    expect(answer.payload).toMatchObject({ success: false, error: 'targets_unavailable' });
    expect((answer.payload.sources as Record<string, unknown>[]).map((source) => source.status)).toEqual(['error', 'invalid', 'error']);
    expect(Object.hasOwn(answer.payload, 'data')).toBe(false);
  });

  it('an all-unreadable catalog is unavailable too, each target with its own reason', async () => {
    const unreadable = (t: ServedTarget): ServedTarget => ({ ...t, readable: false, reason: `why ${t.name}` });
    const { answer } = await readAll({ targets: [unreadable(ALPHA), unreadable(BETA)], script: {} });
    expect(answer.status).toBe(503);
    const sources = answer.payload.sources as Record<string, unknown>[];
    expect(sources.map((source) => source.reason)).toEqual(['why ws-aa', 'why ws-bb']);
  });
});

describe('merged read — host filter', () => {
  it('reads only the targets bound to the host, tells each source the host, and the read covers just those', async () => {
    const { data, scripted } = await readAll({
      hostKind: 'workbuddy',
      script: { [REF_B]: { data: { items: [pain('p3', '2026-12-28T02:00:00.000Z')], total: 1, snoozedCount: 0 } }, [REF_C]: { data: { items: [], total: 0, snoozedCount: 0 } } },
    });
    expect(scripted.asked.map((asked) => asked.ref)).toEqual([REF_B, REF_C]);
    expect(scripted.asked.every((asked) => asked.url === '/api/pain-inbox?host=workbuddy')).toBe(true);
    expect(data.hostKind).toBe('workbuddy');
    expect(data.read).toEqual({ ok: 2, total: 2 });
    expect((data.sources as unknown[]).length).toBe(2);
  });

  it('keeps a host filter the request already carries', async () => {
    const { scripted } = await readAll({ hostKind: 'codex', url: '/api/pain-inbox?host=codex&includeSnoozed=1' });
    expect(scripted.asked.every((asked) => asked.url === '/api/pain-inbox?host=codex&includeSnoozed=1')).toBe(true);
  });

  it('a host no target is bound to is not "nothing to do": it is unbound, and nothing is read', async () => {
    const { answer, scripted } = await readAll({ hostKind: 'workbuddy', targets: [ALPHA], script: { [REF_A]: { data: { items: [], total: 0, snoozedCount: 0 } } } });
    expect(scripted.asked).toEqual([]);
    expect(answer.status).toBe(404);
    expect(answer.payload).toMatchObject({ success: false, error: 'scope_host_unbound', hostKind: 'workbuddy', sources: [] });
  });
});

describe('merged read — budget', () => {
  it('a source that does not answer in time is given up on: the answer leaves without it, says so, and drops what comes late', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    let release: (() => void) | null = null;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let lateWrite: unknown = null;
    const startedAt = Date.now();
    const scripted = scriptedDispatch({ [REF_A]: { data: { items: [], total: 0, snoozedCount: 0 } }, [REF_B]: { gate, data: { items: [pain('late', '2026-12-29T02:00:00.000Z')], total: 1, snoozedCount: 0 } }, [REF_C]: { data: { items: [], total: 0, snoozedCount: 0 } } });
    const captured: ServerResponse[] = [];
    const dispatch = (req: IncomingMessage, res: ServerResponse): void => {
      captured.push(res);
      scripted.dispatch(req, res);
    };
    const answer = await readAcrossTargets({
      req: asRequest('/api/pain-inbox'),
      spec: PAIN_INBOX,
      catalog: catalogOf([ALPHA, BETA, GAMMA]),
      hostKind: null,
      page: null,
      dispatch,
      timeoutMs: 60,
      now: () => '2026-12-29T03:00:00.000Z',
    });
    expect(Date.now() - startedAt).toBeLessThan(1_500);
    const sources = (answer.payload.data as { sources: Record<string, unknown>[] }).sources;
    expect(sources.map((source) => source.status)).toEqual(['ok', 'timeout', 'ok']);
    expect(sources[1]?.reason).toBe('source_timeout');
    expect(sources[1]?.durationMs).toBeGreaterThanOrEqual(50);
    expect((answer.payload.data as { merged: Record<string, unknown> }).merged.items).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toMatch(/source 'ws-bb' did not answer within 60ms/);

    // The late answer arrives after the merged answer left: it is dropped, and dropping it throws nothing.
    const late = captured[1] as unknown as { end(chunk?: unknown): unknown; writableEnded: boolean; headersSent: boolean };
    expect(() => {
      lateWrite = late.end(JSON.stringify({ success: true, data: { items: [pain('late', '2026-12-29T02:00:00.000Z')], total: 1, snoozedCount: 0 } }));
    }).not.toThrow();
    expect(lateWrite).toBe(late);
    expect(late.writableEnded).toBe(false);
    expect(late.headersSent).toBe(false);
    release?.();
    warn.mockRestore();
  });

  it('reads the sources concurrently: three slow sources cost about one budget, not three', async () => {
    const slow = (): Answer => ({ gate: new Promise<void>((resolve) => { setTimeout(resolve, 120); }), data: { items: [], total: 0, snoozedCount: 0 } });
    const startedAt = Date.now();
    const { data } = await readAll({ script: { [REF_A]: slow(), [REF_B]: slow(), [REF_C]: slow() }, timeoutMs: 1_000 });
    const elapsed = Date.now() - startedAt;
    expect(elapsed).toBeGreaterThanOrEqual(100);
    expect(elapsed).toBeLessThan(340);
    expect(data.read).toEqual({ ok: 3, total: 3 });
  });

  it('reports sources in catalog order, whatever order they settled in', async () => {
    const after = (ms: number): Answer => ({ gate: new Promise<void>((resolve) => { setTimeout(resolve, ms); }), data: { items: [], total: 0, snoozedCount: 0 } });
    const { data } = await readAll({ script: { [REF_A]: after(90), [REF_B]: after(0), [REF_C]: after(45) }, timeoutMs: 1_000 });
    expect((data.sources as Record<string, unknown>[]).map((source) => source.workspaceRef)).toEqual([REF_A, REF_B, REF_C]);
  });

  it('the production budget is the one the SPEC names', () => {
    expect(SINGLE_SOURCE_TIMEOUT_MS).toBe(3_000);
  });
});

describe('merged read — the request a source sees', () => {
  it('carries the target it is addressed to, and neither the scope header nor a target the browser sent', async () => {
    const { scripted } = await readAll({ script: { [REF_A]: { data: { items: [], total: 0, snoozedCount: 0 } }, [REF_B]: { data: { items: [], total: 0, snoozedCount: 0 } }, [REF_C]: { data: { items: [], total: 0, snoozedCount: 0 } } } });
    expect(scripted.asked).toEqual([
      { ref: REF_A, url: '/api/pain-inbox', scope: undefined, revision: undefined },
      { ref: REF_B, url: '/api/pain-inbox', scope: undefined, revision: undefined },
      { ref: REF_C, url: '/api/pain-inbox', scope: undefined, revision: undefined },
    ]);
  });
});

describe('merged read — the scope header on a request', () => {
  const base = { method: 'GET', namesTarget: false, scopeMode: 'aggregate', routePath: '/api/pain-inbox', hostParam: null };

  it('no header is no scope: the route\'s own parameters mean what they always meant', () => {
    expect(judgeScopeRequest({ ...base, scopeHeader: undefined })).toEqual({ kind: 'none' });
  });

  it('the one value this server speaks is a merge; the host filter travels with it', () => {
    expect(judgeScopeRequest({ ...base, scopeHeader: SCOPE_ALL })).toEqual({ kind: 'merge', spec: PAIN_INBOX, hostKind: null });
    expect(judgeScopeRequest({ ...base, scopeHeader: SCOPE_ALL, hostParam: 'workbuddy' })).toMatchObject({ kind: 'merge', hostKind: 'workbuddy' });
    expect(judgeScopeRequest({ ...base, method: 'HEAD', scopeHeader: SCOPE_ALL })).toMatchObject({ kind: 'merge' });
  });

  it('a write is never broadcast', () => {
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      expect(judgeScopeRequest({ ...base, method, scopeHeader: SCOPE_ALL }), method).toMatchObject({ kind: 'refused', status: 405, error: 'scope_all_read_only' });
    }
  });

  it('one target and the scope at once is ambiguous, not "the scope wins"', () => {
    expect(judgeScopeRequest({ ...base, scopeHeader: SCOPE_ALL, namesTarget: true })).toMatchObject({ kind: 'refused', status: 400, error: 'scope_ambiguous' });
  });

  it('a scope of any other shape is unknown, and what was sent is not repeated back', () => {
    const verdict = judgeScopeRequest({ ...base, scopeHeader: 'C:\\Users\\owner\\secrets' });
    expect(verdict).toMatchObject({ kind: 'refused', status: 400, error: 'scope_unknown' });
    expect(JSON.stringify(verdict)).not.toContain('secrets');
  });

  it('a single-workspace instance has no such scope', () => {
    expect(judgeScopeRequest({ ...base, scopeHeader: SCOPE_ALL, scopeMode: 'single' })).toMatchObject({ kind: 'refused', status: 403, error: 'target_scope_mismatch' });
  });

  it('a route that is not a merged list read refuses the scope — a single record is never read "across"', () => {
    expect(judgeScopeRequest({ ...base, scopeHeader: SCOPE_ALL, routePath: '/api/pain-inbox/p1' })).toMatchObject({ kind: 'refused', status: 400, error: 'scope_all_not_mergeable' });
    expect(judgeScopeRequest({ ...base, scopeHeader: SCOPE_ALL, routePath: '/api/config/summary' })).toMatchObject({ kind: 'refused', status: 400, error: 'scope_all_not_mergeable' });
  });

  it('a host filter that is not a host kind is refused before any source is read', () => {
    expect(judgeScopeRequest({ ...base, scopeHeader: SCOPE_ALL, hostParam: 'workbuddy; drop' })).toMatchObject({ kind: 'refused', status: 400, error: 'bad_request' });
  });
});

describe('merged read — pages', () => {
  const paged: MergedReadSpec = { path: '/api/failed-tasks', collections: [{ field: 'tasks', time: 'createdAt', id: 'taskId' }], sums: ['total'], paged: true };
  const unpaged: MergedReadSpec = { path: '/api/pain-inbox', collections: [{ field: 'items' }], sums: [] };

  it('merges two 15-row sources into global pages of 20 and 10', () => {
    const outcomes = [ALPHA, BETA].map((target): SourceOutcome => ({
      target, status: 'ok', at: 'now', durationMs: 1,
      data: { tasks: Array.from({length: 15}, (_, i) => ({taskId: String(i)})), total: 15 },
    }));
    for (const offset of [0, 20]) {
      const { payload } = mergeSourceOutcomes(paged, outcomes, {
        asOf: 'now', hostKind: null, catalog: catalogOf([ALPHA, BETA]), page: {limit: 20, offset},
      });
      expect(payload.data).toMatchObject({nextCursor: offset ? null : '20', merged: {total: 30, tasks: expect.any(Array)}});
      expect(Reflect.get(Reflect.get(payload.data as object, 'merged'), 'tasks')).toHaveLength(offset ? 10 : 20);
    }
  });

  it('a paged read continues only when another row exists', () => {
    const page = (rows: unknown[]): SourceOutcome => ({ target: BETA, status: 'ok', at: 'now', durationMs: 1, data: { tasks: rows, total: rows.length } });
    const frame = { asOf: 'now', hostKind: null, catalog: catalogOf([BETA]), page: { limit: 2, offset: 0 } };
    expect((mergeSourceOutcomes(paged, [page([{}, {}])], frame).payload.data as { nextCursor: string | null }).nextCursor).toBeNull();
    expect((mergeSourceOutcomes(paged, [page([{taskId:'a'}, {taskId:'b'}, {taskId:'c'}])], frame).payload.data as { nextCursor: string | null }).nextCursor).toBe('2');
    expect((mergeSourceOutcomes(paged, [page([{}])], frame).payload.data as { nextCursor: string | null }).nextCursor).toBeNull();
  });

  it('an unpaged read has no cursor', () => {
    expect(readPageRequest(new URLSearchParams('limit=50&offset=10'), unpaged)).toBeNull();
  });

  it('page bounds: defaults, and anything but a bounded non-negative integer is refused', () => {
    expect(readPageRequest(new URLSearchParams(''), paged)).toEqual({ limit: 50, offset: 0 });
    expect(readPageRequest(new URLSearchParams('limit='), paged)).toEqual({ limit: 50, offset: 0 });
    expect(readPageRequest(new URLSearchParams('limit=10&offset=20'), paged)).toEqual({ limit: 10, offset: 20 });
    for (const query of ['limit=-1', 'limit=abc', 'offset=1.5', 'limit=99999999', 'limit=501']) {
      expect(() => readPageRequest(new URLSearchParams(query), paged), query).toThrow(RangeError);
    }
  });
});

describe('merged read — registry', () => {
  it('every merged read is a dispatchable GET mount, declared field by field, with a stable key where records have one', () => {
    expect(MERGED_READS.length).toBeGreaterThan(0);
    for (const spec of MERGED_READS) {
      expect(spec.path.startsWith('/api/'), spec.path).toBe(true);
      expect(spec.collections.length + spec.sums.length, spec.path).toBeGreaterThan(0);
      expect(new Set(MERGED_READS.map((read) => read.path)).size, `${spec.path} is listed once`).toBe(MERGED_READS.length);
    }
    expect(MERGED_READS.map((spec) => spec.path)).toContain('/api/pain-inbox');
  });

  it('findSourceViolation names the first thing that cannot be merged', () => {
    expect(findSourceViolation(PAIN_INBOX, { items: [], total: 0, snoozedCount: undefined })).toBeNull();
    expect(findSourceViolation(PAIN_INBOX, { items: [], snoozedCount: 0 })).toBeNull();
    expect(findSourceViolation(PAIN_INBOX, { items: [], total: Number.NaN })).toBe('source_invalid_count:total');
    expect(findSourceViolation(PAIN_INBOX, { items: [null], total: 0 })).toBe('source_invalid_record:items');
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});
