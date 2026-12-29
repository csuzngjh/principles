/**
 * PRI-1278 Phase 5: a Service-Host-only install owns a workspace with NO host
 * binding. The status contract must say so explicitly instead of implying a
 * worker capability that does not exist.
 */
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { toServiceHostStatusWorkspace } from '../../../src/services/service-host/scheduler/service-status.js';
import type { WorkspaceDiscoveryEntry, WorkspaceSourceRef } from '../../../src/services/service-host/workspace-discovery.js';

function entry(overrides: Partial<WorkspaceDiscoveryEntry> = {}): WorkspaceDiscoveryEntry {
  return {
    canonicalDir: path.resolve('/tmp/pd-ws'),
    verdict: 'authorized',
    hosts: [],
    sources: [{ source: 'manifest', path: path.resolve('/tmp/pd-ws') }],
    owner: {
      state: 'service_host_owned', effectiveOwner: 'service_host', source: 'record', generation: 1,
      operationId: null, previousOwner: null, targetOwner: null, updatedAt: '2026-11-22T00:00:00.000Z',
    },
    checks: { directory: 'present', stateDir: 'present', realpathResolved: true },
    ...overrides,
  };
}

describe('toServiceHostStatusWorkspace — host binding witness', () => {
  it('no claims → waiting_for_host_binding (never a fabricated adapter)', () => {
    expect(toServiceHostStatusWorkspace(entry())).toMatchObject({
      ownerState: 'service_host_owned',
      effectiveOwner: 'service_host',
      hosts: [],
      hostBindingState: 'waiting_for_host_binding',
    });
  });

  it('a validated claim → bound', () => {
    expect(toServiceHostStatusWorkspace(entry({ hosts: ['codex'] }))).toMatchObject({
      hosts: ['codex'],
      hostBindingState: 'bound',
    });
  });
});

/**
 * SPEC-PD-MULTI-HOST-GOVERNANCE-CONSOLE-001 §4.1: a status row must carry the
 * discovery evidence it was derived from. The Console binds a card to a target
 * through these facts; without them it would have to guess from a directory.
 */
describe('toServiceHostStatusWorkspace — binding sources travel with the target', () => {
  it('carries every listing source, the on-disk checks and a non-authorized verdict reason', () => {
    const sources: readonly WorkspaceSourceRef[] = [
      { source: 'manifest', path: path.resolve('/tmp/pd-ws') },
      { source: 'claim', host: 'codex', via: 'host_declaration', path: path.resolve('/tmp/pd-ws-alias') },
    ];
    const checks = { directory: 'missing', stateDir: 'missing', realpathResolved: false } as const;
    const projected = toServiceHostStatusWorkspace(entry({
      verdict: 'unavailable', hosts: ['codex'], sources, checks,
      reason: 'workspace_directory_missing', nextAction: 'Re-register the workspace.',
    }));
    expect(projected.sources).toEqual(sources);
    expect(projected.checks).toEqual(checks);
    expect(projected.reason).toBe('workspace_directory_missing');
    expect(projected.nextAction).toBe('Re-register the workspace.');
  });

  it('hands out copies, so a later reader mutation cannot rewrite the discovery fact', () => {
    const sources: readonly WorkspaceSourceRef[] = [{ source: 'manifest', path: path.resolve('/tmp/pd-ws') }];
    const discovery = entry({ sources });
    const projected = toServiceHostStatusWorkspace(discovery);
    expect(projected.sources).not.toBe(discovery.sources);
    expect(projected.sources[0]).not.toBe(discovery.sources[0]);
    expect(projected.checks).not.toBe(discovery.checks);
  });

  it('an authorized verdict has no reason / nextAction keys (absence is the fact)', () => {
    const projected = toServiceHostStatusWorkspace(entry());
    expect(projected.sources).toEqual([{ source: 'manifest', path: path.resolve('/tmp/pd-ws') }]);
    expect(projected).not.toHaveProperty('reason');
    expect(projected).not.toHaveProperty('nextAction');
  });
});
