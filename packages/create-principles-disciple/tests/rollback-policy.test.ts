import { describe, expect, it } from 'vitest';
import { decideHostCoordination, type HostObservation } from '../src/update/rollback-policy.js';
import { buildReleaseMetadata, type ReleaseMetadata } from '../src/update/release-metadata.js';

// Clock-relative positive expiry window: a hard-coded future date is a recurring
// time bomb (the F2 authorization expired 2026-12-01 mid-CI). Policy/TUF validation
// reads the wall clock, so positive fixtures need a live window; computed once at
// module load so all fixtures in a run share one stable value.
const expiresFar = new Date(Date.now() + 10 * 365 * 24 * 60 * 60 * 1000).toISOString();

function release(productVersion: string, readsBackTo: string): ReleaseMetadata {
  return buildReleaseMetadata({
    productVersion,
    sourceCommit: '1234567890abcdef1234567890abcdef12345678',
    minBootstrapVersion: '1.0.0',
    publicationSequence: 10,
    expiresAt: expiresFar,
    assets: [{
      platform: 'win32', arch: 'x64', nodeAbi: '147',
      archiveSha256: 'a'.repeat(64), archiveSizeBytes: 1024,
    }],
    dataSchemaForwardReadableFrom: readsBackTo,
  });
}

function host(hostId: string, wasRunning: boolean, outcome: HostObservation['outcome']): HostObservation {
  return { hostId, wasRunningBeforeActivation: wasRunning, outcome };
}

describe('host coordination and rollback policy (SPEC 9 / 18-5)', () => {
  it('confirms when every previously running host passes the handshake', () => {
    const decision = decideHostCoordination({
      observations: [
        host('openclaw-gateway', true, { kind: 'passed' }),
        host('pd-console', true, { kind: 'passed' }),
        host('companion', false, { kind: 'not_restarted' }),
      ],
      autoRollbackAlreadyUsed: false,
    });
    expect(decision.action).toBe('confirm');
  });

  it('ignores hosts that were already stopped before activation', () => {
    const decision = decideHostCoordination({
      observations: [host('companion', false, { kind: 'failed', failureClass: 'deterministic_start_failure', detail: 'crash' })],
      autoRollbackAlreadyUsed: false,
    });
    expect(decision.action).toBe('confirm');
  });

  it('rolls back ALL affected hosts once when any running host fails deterministically (no split brain)', () => {
    const decision = decideHostCoordination({
      observations: [
        host('openclaw-gateway', true, { kind: 'passed' }),
        host('pd-console', true, { kind: 'failed', failureClass: 'handshake_mismatch', detail: 'wrong release' }),
      ],
      autoRollbackAlreadyUsed: false,
    });
    expect(decision.action).toBe('auto_rollback');
    if (decision.action === 'auto_rollback') {
      expect(decision.hosts).toEqual(['pd-console']);
      expect(decision.reason).toMatch(/split brain/i);
    }
  });

  it('does NOT roll back for network or external-service failures', () => {
    for (const failureClass of ['network_unavailable', 'external_service_unavailable'] as const) {
      const decision = decideHostCoordination({
        observations: [host('openclaw-gateway', true, { kind: 'failed', failureClass, detail: 'timeout' })],
        autoRollbackAlreadyUsed: false,
      });
      expect(decision.action, failureClass).toBe('retry_handshake');
      if (decision.action === 'retry_handshake') {
        expect(decision.reason).toMatch(/do not qualify/i);
      }
    }
  });

  it('opens the circuit breaker on a second deterministic failure after one automatic rollback', () => {
    const decision = decideHostCoordination({
      observations: [host('pd-console', true, { kind: 'failed', failureClass: 'deterministic_start_failure', detail: 'crash again' })],
      autoRollbackAlreadyUsed: true,
    });
    expect(decision.action).toBe('circuit_breaker_open');
    if (decision.action === 'circuit_breaker_open') {
      expect(decision.nextAction).toMatch(/last confirmed release remains active/i);
    }
  });

  it('holds for still-restarting hosts instead of deciding prematurely', () => {
    const decision = decideHostCoordination({
      observations: [host('openclaw-gateway', true, { kind: 'not_restarted' })],
      autoRollbackAlreadyUsed: false,
    });
    expect(decision.action).toBe('retry_handshake');
  });
});

