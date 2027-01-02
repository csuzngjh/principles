/**
 * The browser-side target model of the multi-host Console
 * (SPEC-PD-MULTI-HOST-GOVERNANCE-CONSOLE-001 §4.0/§4.1/§4.2).
 *
 * Pure functions: what the server's catalog must look like to be understood,
 * which requests carry a target, and what the single entry does with a
 * catalog and a deep link. The transport and the gate have their own tests.
 */
import { describe, expect, it } from 'vitest';
import {
  CONSOLE_AGGREGATION_PROTOCOL_VERSION,
  WORKSPACE_REF_PATTERN,
  deriveWorkspaceRefOfDirectory,
} from '@principles/install-layout';
import {
  BINDING_REVISION_HEADER,
  SCOPE_ALL,
  SCOPE_HEADER,
  SUPPORTED_AGGREGATION_PROTOCOL_VERSION,
  TARGET_REF_PATTERN,
  decideStartupTarget,
  isAllScopeRead,
  isTargetDispatchable,
  parseConsoleCatalog,
  parseInstanceScope,
  parseMergedRead,
  readItemSource,
  readRequestedHostKind,
  readRequestedTargetRef,
  retainSelectedTarget,
  scopeAddress, routeForScopeChange, withPageSource,
  scopeTargets,
  targetAddress,
  targetRequestHeaders,
  WORKSPACE_REF_HEADER,
  type ConsoleCatalog,
  type ConsoleTarget,
} from '../../src/ui/utils/console-target.js';

describe('what the browser keeps of the launcher ⇄ console protocol', () => {
  it('is the reference shape install-layout derives with, and the protocol version it declares', () => {
    // The browser bundle cannot import install-layout, so it mirrors two
    // facts; this pins the mirror to the owner of the facts.
    expect(TARGET_REF_PATTERN.source).toBe(WORKSPACE_REF_PATTERN.source);
    expect(SUPPORTED_AGGREGATION_PROTOCOL_VERSION).toBe(CONSOLE_AGGREGATION_PROTOCOL_VERSION);
    const derived = deriveWorkspaceRefOfDirectory(process.cwd());
    expect(derived).toMatch(TARGET_REF_PATTERN);
  });
});

const REF_A = `ws_${'a'.repeat(24)}`;
const REF_B = `ws_${'b'.repeat(24)}`;
const REF_C = `ws_${'c'.repeat(24)}`;

function target(workspaceRef: string, overrides: Partial<ConsoleTarget> = {}): ConsoleTarget {
  return {
    workspaceRef,
    bindingRevision: `bind_${workspaceRef.slice(3)}`,
    hostKinds: ['codex'],
    name: `ws-${workspaceRef.slice(3, 5)}`,
    discoveryVerdict: 'authorized',
    readable: true,
    writable: true,
    conflict: false,
    reason: null,
    nextAction: null,
    ...overrides,
  };
}

function wireCatalog(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    aggregationProtocolVersion: 1,
    status: 'ready',
    sampledAt: '2026-12-28T12:00:00.000Z',
    bindingRevision: `bind_${'f'.repeat(24)}`,
    degradedReason: null,
    nextAction: null,
    dispatchablePrefixes: ['/api/config', '/api/pain-inbox'],
    allScopeReads: ['/api/pain-inbox'],
    targets: [target(REF_A), target(REF_B, { hostKinds: ['openclaw', 'workbuddy'], name: 'ws-b' })],
    ...overrides,
  };
}

function catalog(overrides: Record<string, unknown> = {}): ConsoleCatalog {
  const parsed = parseConsoleCatalog(wireCatalog(overrides));
  if (parsed === null) throw new Error('fixture catalog does not parse');
  return parsed;
}

describe('parseConsoleCatalog — what the UI understands', () => {
  it('reads a well-formed catalog of the protocol version it speaks', () => {
    const parsed = catalog();
    expect(parsed.status).toBe('ready');
    expect(parsed.dispatchablePrefixes).toEqual(['/api/config', '/api/pain-inbox']);
    expect(parsed.allScopeReads).toEqual(['/api/pain-inbox']);
    expect(parsed.targets.map((entry) => [entry.workspaceRef, entry.hostKinds, entry.name])).toEqual([
      [REF_A, ['codex'], 'ws-aa'],
      [REF_B, ['openclaw', 'workbuddy'], 'ws-b'],
    ]);
  });

  it('refuses a catalog of another protocol version — it is not guessed at', () => {
    expect(parseConsoleCatalog(wireCatalog({ aggregationProtocolVersion: 2 }))).toBeNull();
    expect(parseConsoleCatalog(wireCatalog({ aggregationProtocolVersion: undefined }))).toBeNull();
  });

  it('refuses a target with a malformed ref or revision, an unknown status, a bad prefix list or a non-string array element', () => {
    expect(parseConsoleCatalog(wireCatalog({ targets: [target('not-a-ref')] }))).toBeNull();
    expect(parseConsoleCatalog(wireCatalog({ targets: [{ ...target(REF_A), bindingRevision: '' }] }))).toBeNull();
    expect(parseConsoleCatalog(wireCatalog({ targets: [{ ...target(REF_A), readable: 'yes' }] }))).toBeNull();
    expect(parseConsoleCatalog(wireCatalog({ targets: [{ ...target(REF_A), hostKinds: ['codex', 7] }] }))).toBeNull();
    expect(parseConsoleCatalog(wireCatalog({ targets: [{ ...target(REF_A), reason: 42 }] }))).toBeNull();
    expect(parseConsoleCatalog(wireCatalog({ status: 'loading' }))).toBeNull();
    expect(parseConsoleCatalog(wireCatalog({ dispatchablePrefixes: ['/api/config', 'config'] }))).toBeNull();
    expect(parseConsoleCatalog(wireCatalog({ targets: 'none' }))).toBeNull();
    expect(parseConsoleCatalog(null)).toBeNull();
    expect(parseConsoleCatalog('ready')).toBeNull();
  });

  it('the merged-read list is required, and names exact GET paths of the API — never a query, never another mount', () => {
    expect(parseConsoleCatalog(wireCatalog({ allScopeReads: undefined }))).toBeNull();
    expect(parseConsoleCatalog(wireCatalog({ allScopeReads: ['/api/pain-inbox?x=1'] }))).toBeNull();
    expect(parseConsoleCatalog(wireCatalog({ allScopeReads: ['/api/pain-inbox', 'config'] }))).toBeNull();
    expect(parseConsoleCatalog(wireCatalog({ allScopeReads: [] }))).not.toBeNull();
  });

  it('a stale or unavailable catalog is still understood — its status and reason are the message', () => {
    const stale = catalog({ status: 'stale', degradedReason: 'service_host_status_timeout' });
    expect(stale.status).toBe('stale');
    expect(stale.degradedReason).toBe('service_host_status_timeout');
    expect(stale.targets).toHaveLength(2);
    const unavailable = catalog({ status: 'unavailable', degradedReason: 'owner_unverified', nextAction: 'Reopen from your own account.' });
    expect(unavailable.nextAction).toBe('Reopen from your own account.');
  });
});

describe('parseInstanceScope and readRequestedTargetRef', () => {
  it('reads the scope a health answer declares, and nothing else', () => {
    expect(parseInstanceScope({ instance: { scopeMode: 'aggregate' } })).toBe('aggregate');
    expect(parseInstanceScope({ instance: { scopeMode: 'single' } })).toBe('single');
    expect(parseInstanceScope({ instance: { scopeMode: 'everything' } })).toBeNull();
    expect(parseInstanceScope({ instance: {} })).toBeNull();
    expect(parseInstanceScope({})).toBeNull();
    expect(parseInstanceScope(undefined)).toBeNull();
  });

  it('reads the deep-link target from the query before the hash route, and ignores anything malformed', () => {
    expect(readRequestedTargetRef(`?workspaceRef=${REF_A}`)).toBe(REF_A);
    expect(readRequestedTargetRef(`?workspaceRef=${REF_A}&other=1`)).toBe(REF_A);
    expect(readRequestedTargetRef('?workspaceRef=D%3A%5Cprojects')).toBeNull();
    expect(readRequestedTargetRef('?workspaceRef=')).toBeNull();
    expect(readRequestedTargetRef('')).toBeNull();
  });

  it('builds the address of one target: the query before the hash, the hash route untouched', () => {
    expect(targetAddress('/', '#/pain?tab=x', REF_A)).toBe(`/?workspaceRef=${REF_A}#/pain?tab=x`);
    expect(targetAddress('/index.html', '', REF_A)).toBe(`/index.html?workspaceRef=${REF_A}`);
  });

  it('builds the address of the all-hosts scope, narrowed to a host or not, and drops a stale target link from it', () => {
    expect(scopeAddress('/', '#/focus', null)).toBe('/#/focus');
    expect(scopeAddress('/index.html', '', 'codex')).toBe('/index.html?host=codex');
    expect(scopeAddress('/?workspaceRef=ws_old&host=workbuddy', '#/pain', null)).toBe('/#/pain');
    expect(scopeAddress('/?workspaceRef=ws_old', '#/pain', 'codex')).toBe('/?host=codex#/pain');
  });

  it('reads the host filter a link names, and ignores anything that is not a host kind', () => {
    expect(readRequestedHostKind('?host=codex')).toBe('codex');
    expect(readRequestedHostKind('?host=workbuddy&x=1')).toBe('workbuddy');
    expect(readRequestedHostKind('?host=D%3A%5Cws')).toBeNull();
    expect(readRequestedHostKind('?host=')).toBeNull();
    expect(readRequestedHostKind('')).toBeNull();
  });
});

describe('isTargetDispatchable, isAllScopeRead and targetRequestHeaders', () => {
  const prefixes = ['/api/config', '/api/pain-inbox'];
  const mergedReads = ['/api/pain-inbox'];

  it('a mount takes a target when it is the prefix or sits under it — a merely similar name does not', () => {
    expect(isTargetDispatchable('/api/config/summary', prefixes)).toBe(true);
    expect(isTargetDispatchable('/api/config', prefixes)).toBe(true);
    expect(isTargetDispatchable('/api/config/summary?workspaceRef=x', prefixes)).toBe(true);
    expect(isTargetDispatchable('/api/configuration', prefixes)).toBe(false);
    expect(isTargetDispatchable('/api/update/check', prefixes)).toBe(false);
    expect(isTargetDispatchable('/api/console/targets', prefixes)).toBe(false);
  });

  it('a merged read is one exact path — a record under it is never read "across"', () => {
    expect(isAllScopeRead('/api/pain-inbox', mergedReads)).toBe(true);
    expect(isAllScopeRead('/api/pain-inbox?host=codex', mergedReads)).toBe(true);
    expect(isAllScopeRead('/api/pain-inbox/p1', mergedReads)).toBe(false);
    expect(isAllScopeRead('/api/pain-inbox-v2', mergedReads)).toBe(false);
    expect(isAllScopeRead('/api/config/summary', mergedReads)).toBe(false);
  });

  it('addresses a target with the two wire headers', () => {
    expect(targetRequestHeaders(target(REF_A))).toEqual({
      [WORKSPACE_REF_HEADER]: REF_A,
      [BINDING_REVISION_HEADER]: `bind_${'a'.repeat(24)}`,
    });
  });
});

describe('scopeTargets — what a read scope covers', () => {
  it('every readable target, or the readable ones bound to one host; unreadable ones and nothing-known are never read', () => {
    const unreadable = target(REF_B, { readable: false, hostKinds: ['openclaw', 'workbuddy'] });
    expect(scopeTargets(catalog(), null).map((entry) => entry.workspaceRef)).toEqual([REF_A, REF_B]);
    expect(scopeTargets(catalog(), 'workbuddy').map((entry) => entry.workspaceRef)).toEqual([REF_B]);
    expect(scopeTargets(catalog(), 'openclaw').map((entry) => entry.workspaceRef)).toEqual([REF_B]);
    expect(scopeTargets(catalog({ targets: [target(REF_A), unreadable] }), 'workbuddy')).toEqual([]);
    expect(scopeTargets(catalog(), 'zcode')).toEqual([]);
    expect(scopeTargets(null, null)).toEqual([]);
  });
});

describe('readItemSource and parseMergedRead — what an all-hosts read must look like', () => {
  interface Inbox { total: number }
  const source = (ref: string, name: string, hosts: string[]) => ({ workspaceRef: ref, bindingRevision: `bind_${ref.slice(3, 5)}`, workspaceName: name, workspaceHostKinds: hosts });
  const validateInbox = (value: unknown): Inbox | null => {
    if (typeof value !== 'object' || value === null || typeof (value as { total?: unknown }).total !== 'number') return null;
    return { total: (value as { total: number }).total };
  };
  const merged = (value: unknown): { items: unknown[] } | null => {
    if (typeof value !== 'object' || value === null || !Array.isArray((value as { items?: unknown }).items)) return null;
    return { items: (value as { items: unknown[] }).items };
  };
  const wire = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
    scope: 'all',
    asOf: '2026-12-29T03:00:00.000Z',
    hostKind: null,
    catalogStatus: 'ready',
    bindingRevision: 'bind_catalog',
    partial: true,
    read: { ok: 1, total: 2 },
    sources: [
      { ...source(REF_A, 'ws-aa', ['codex']), status: 'ok', at: '2026-12-29T03:00:00.500Z', durationMs: 12, reason: null, message: null, nextAction: null, data: { total: 3 } },
      { ...source(REF_B, 'ws-b', ['workbuddy']), status: 'timeout', at: '2026-12-29T03:00:03.000Z', durationMs: 3000, reason: 'source_timeout', message: null, nextAction: 'Retry.' },
    ],
    merged: { items: [{ id: 'p1', ...source(REF_A, 'ws-aa', ['codex']) }], total: 3 },
    nextCursor: null,
    ...overrides,
  });

  it('reads a merged read: every source through the workspace\'s own validator, the merged part, and the arithmetic', () => {
    const parsed = parseMergedRead(wire(), validateInbox, merged);
    if (parsed === null) throw new Error('a well-formed merged read parses');
    expect(parsed.partial).toBe(true);
    expect(parsed.read).toEqual({ ok: 1, total: 2 });
    expect(parsed.sources.map((entry) => [entry.status, entry.data, entry.workspaceName, entry.workspaceHostKinds])).toEqual([
      ['ok', { total: 3 }, 'ws-aa', ['codex']],
      ['timeout', null, 'ws-b', ['workbuddy']],
    ]);
    expect(parsed.mergedLists.items).toHaveLength(1);
    expect(readItemSource(parsed.mergedLists.items[0] as Record<string, unknown>)).toEqual(source(REF_A, 'ws-aa', ['codex']));
  });

  it('refuses what it cannot wholly understand — never renders half a merge', () => {
    const cases: Record<string, Record<string, unknown>> = {
      anotherScope: { scope: 'some' },
      badStatus: { sources: [{ ...source(REF_A, 'a', ['codex']), status: 'loading', at: 'now', durationMs: 1, reason: null, message: null, nextAction: null, data: { total: 0 } }] },
      badStamp: { sources: [{ ...source('not-a-ref', 'a', ['codex']), status: 'ok', at: 'now', durationMs: 1, reason: null, message: null, nextAction: null, data: { total: 0 } }] },
      okWithReason: { sources: [{ ...source(REF_A, 'a', ['codex']), status: 'ok', at: 'now', durationMs: 1, reason: 'why', message: null, nextAction: null, data: { total: 0 } }], read: { ok: 1, total: 1 }, partial: false },
      failedWithoutReason: { sources: [{ ...source(REF_A, 'a', ['codex']), status: 'timeout', at: 'now', durationMs: 1, reason: null, message: null, nextAction: null }] },
      failedWithData: { sources: [{ ...source(REF_A, 'a', ['codex']), status: 'error', at: 'now', durationMs: 1, reason: 'x', message: null, nextAction: null, data: { total: 0 } }] },
      sourceNotUnderstood: { sources: [{ ...source(REF_A, 'a', ['codex']), status: 'ok', at: 'now', durationMs: 1, reason: null, message: null, nextAction: null, data: { nope: 1 } }] },
      countDisagrees: { read: { ok: 2, total: 2 } },
      partialDisagrees: { partial: false },
      mergedNotUnderstood: { merged: { items: 'none' } },
      nothingAnswered: { sources: [], read: { ok: 0, total: 0 }, partial: false },
      cursorOfWrongType: { nextCursor: 7 },
    };
    for (const [label, overrides] of Object.entries(cases)) {
      expect(parseMergedRead(wire(overrides), validateInbox, merged), label).toBeNull();
    }
  });

  it('a row without a complete stamp is no row of any workspace', () => {
    expect(readItemSource(source(REF_A, 'a', ['codex']))).toEqual(source(REF_A, 'a', ['codex']));
    expect(readItemSource({ ...source(REF_A, 'a', ['codex']), bindingRevision: '' })).toBeNull();
    expect(readItemSource({ workspaceRef: REF_A })).toBeNull();
    expect(readItemSource({ ...source(REF_A, 'a', ['codex', '']) })).toBeNull();
  });
});

describe('decideStartupTarget — what the single entry does', () => {
  it('a deep link to a readable target enters it', () => {
    const decision = decideStartupTarget(catalog(), REF_B);
    expect(decision).toEqual({ kind: 'enter', target: target(REF_B, { hostKinds: ['openclaw', 'workbuddy'], name: 'ws-b' }), because: 'deep-link' });
  });

  it('a deep link to a workspace that is not served never falls back to another one — the Owner chooses again', () => {
    expect(decideStartupTarget(catalog(), REF_C)).toEqual({ kind: 'choose', reason: 'deep-link-unknown', requested: null });
  });

  it('a deep link to a listed but unreadable workspace is named, with the reason it cannot be entered', () => {
    const unreadable = target(REF_B, { readable: false, writable: false, discoveryVerdict: 'conflicting', conflict: true, reason: 'workspace_containment_conflict:x' });
    expect(decideStartupTarget(catalog({ targets: [target(REF_A), unreadable] }), REF_B)).toEqual({ kind: 'choose', reason: 'deep-link-unreadable', requested: unreadable });
  });

  it('without a deep link the entry is the all-hosts scope — three workspaces, one workspace, the same answer: nothing is asked', () => {
    expect(decideStartupTarget(catalog(), null)).toEqual({ kind: 'all' });
    const lone = catalog({ targets: [target(REF_A), target(REF_B, { readable: false })] });
    expect(decideStartupTarget(lone, null)).toEqual({ kind: 'all' });
  });

  it('without a deep link and without anything readable, the Owner is told and chooses again', () => {
    const none = catalog({ targets: [target(REF_A, { readable: false }), target(REF_B, { readable: false })] });
    expect(decideStartupTarget(none, null)).toEqual({ kind: 'choose', reason: 'no-readable-target', requested: null });
  });
});

describe('retainSelectedTarget — the selection across catalog samples', () => {
  it('keeps the selected target with the revision the new sample verified', () => {
    const selected = target(REF_A, { bindingRevision: 'bind_old' });
    const next = catalog({ targets: [target(REF_A, { bindingRevision: 'bind_new' }), target(REF_B)] });
    expect(retainSelectedTarget(selected, next)).toEqual(target(REF_A, { bindingRevision: 'bind_new' }));
  });

  it('drops a target the sample no longer lists, or no longer reads', () => {
    expect(retainSelectedTarget(target(REF_C), catalog())).toBeNull();
    expect(retainSelectedTarget(target(REF_B), catalog({ targets: [target(REF_A), target(REF_B, { readable: false })] }))).toBeNull();
    expect(retainSelectedTarget(null, catalog())).toBeNull();
  });
});

describe("switching scope does not reinterpret a source-local ID", () => {
  it.each([
    ["/ingestion-status", "?workspaceRef=A", "/ingestion-status"],
    ["/principles/same", "?workspaceRef=A&q=safety", "/principles?q=safety"],
    ["/review/42", "?workspaceRef=A", "/focus"],
    ["/examiner/studies/42/report", "", "/examiner"],
    ["/activation", "?activationId=42&workspaceRef=A", "/activation"],
    ["/workbench", "?view=full&review=approval%3A42", "/workbench"],
    ["/settings", "?workspaceRef=A&tab=runtime", "/settings?tab=runtime"],
    ["/principles/core", "?workspaceRef=A", "/principles/core"],
  ])("%s %s → %s", (path, search, expected) => expect(routeForScopeChange(path, search)).toBe(expected));
  it("replaces duplicate source keys, retaining the list search", () => {
    expect(withPageSource("workspaceRef=A&q=x&workspaceRef=B", "C")).toBe("q=x&workspaceRef=C");
    expect(withPageSource("workspaceRef=A&q=x", null)).toBe("q=x");
  });
});
