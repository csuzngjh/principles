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
  SUPPORTED_AGGREGATION_PROTOCOL_VERSION,
  TARGET_REF_PATTERN,
  decideStartupTarget,
  isTargetDispatchable,
  parseConsoleCatalog,
  parseInstanceScope,
  readRequestedTargetRef,
  retainSelectedTarget,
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
});

describe('isTargetDispatchable and targetRequestHeaders', () => {
  const prefixes = ['/api/config', '/api/pain-inbox'];

  it('a mount takes a target when it is the prefix or sits under it — a merely similar name does not', () => {
    expect(isTargetDispatchable('/api/config/summary', prefixes)).toBe(true);
    expect(isTargetDispatchable('/api/config', prefixes)).toBe(true);
    expect(isTargetDispatchable('/api/config/summary?workspaceRef=x', prefixes)).toBe(true);
    expect(isTargetDispatchable('/api/configuration', prefixes)).toBe(false);
    expect(isTargetDispatchable('/api/update/check', prefixes)).toBe(false);
    expect(isTargetDispatchable('/api/console/targets', prefixes)).toBe(false);
  });

  it('addresses a target with the two wire headers', () => {
    expect(targetRequestHeaders(target(REF_A))).toEqual({
      [WORKSPACE_REF_HEADER]: REF_A,
      [BINDING_REVISION_HEADER]: `bind_${'a'.repeat(24)}`,
    });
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

  it('without a deep link, one readable target is entered — there is nothing to choose', () => {
    const lone = catalog({ targets: [target(REF_A), target(REF_B, { readable: false })] });
    expect(decideStartupTarget(lone, null)).toEqual({ kind: 'enter', target: target(REF_A), because: 'only-readable-target' });
  });

  it('without a deep link, several readable targets are a choice and none readable is a choice too', () => {
    expect(decideStartupTarget(catalog(), null)).toEqual({ kind: 'choose', reason: 'several-readable-targets', requested: null });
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
