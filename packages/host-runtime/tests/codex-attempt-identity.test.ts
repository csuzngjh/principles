import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolveStateDbPath } from '@principles/core/runtime/storage-paths';
import {
  isAdmittedCodexPainReservationCurrent,
  readCodexPainReservation,
  reserveCodexPainInvocation,
  retireObservedCodexPainReservation,
} from '../src/pain-delivery/codex-attempt-identity.js';

const CUTOFF = 24 * 60 * 60 * 1000;
const PREPARED = Date.parse('2026-12-01T00:00:00Z');
const fixtures: string[] = [];

function fixture() {
  const workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-native-attempt-'));
  fixtures.push(workspaceDir);
  const database = resolveStateDbPath(workspaceDir);
  fs.mkdirSync(path.dirname(database), { recursive: true, mode: 0o700 });
  fs.writeFileSync(database, '', { mode: 0o600 });
  let authorized = true;
  return {
    workspaceDir,
    invocation: { threadId: 'fixture-thread', turnId: 'fixture-turn', callId: 'fixture-host-operation' },
    request: { painType: 'user_frustration', reason: 'Synthetic report' },
    grantEpoch: randomUUID(),
    metadataGranted: () => authorized,
    revoke: () => { authorized = false; },
  };
}

afterEach(() => {
  vi.useRealTimers();
  for (const fixture of fixtures.splice(0)) fs.rmSync(fixture, { recursive: true, force: true });
});

describe('Codex native Pain delivery retirement', () => {
  it('does not permit a clock rollback or a previously admitted operation to undo observed expiry', () => {
    vi.useFakeTimers();
    vi.setSystemTime(PREPARED);
    const input = fixture();
    const reserve = reserveCodexPainInvocation(input);
    if (reserve.status !== 'reserved') throw new Error('fixture did not reserve a native operation');
    expect(isAdmittedCodexPainReservationCurrent(input, reserve.reservation)).toBe(true);

    vi.setSystemTime(PREPARED + CUTOFF - 1);
    expect(readCodexPainReservation(input)).toEqual(reserve);
    vi.setSystemTime(PREPARED + CUTOFF);
    const observed = readCodexPainReservation(input);
    if (observed.status !== 'expired' || observed.observation === undefined) throw new Error('fixture did not observe the exact expiry');

    // The production caller serializes retirement and admission with the same
    // SQLite write fence. This test isolates their common immutable read.
    vi.setSystemTime(PREPARED + CUTOFF - 1);
    expect(retireObservedCodexPainReservation(input, observed.observation)).toEqual({ status: 'expired' });
    expect(readCodexPainReservation(input)).toEqual({ status: 'expired' });
    expect(isAdmittedCodexPainReservationCurrent(input, reserve.reservation)).toBe(false);
    expect(reserveCodexPainInvocation(input)).toEqual({ status: 'expired' });

    const separate = { ...input, invocation: { ...input.invocation, callId: 'fixture-new-report' } };
    expect(reserveCodexPainInvocation(separate).status).toBe('reserved');
  });

  it('does not admit or retire a prior scope when its authorization is revoked', () => {
    vi.useFakeTimers();
    vi.setSystemTime(PREPARED);
    const input = fixture();
    const reserve = reserveCodexPainInvocation(input);
    if (reserve.status !== 'reserved') throw new Error('fixture did not reserve a native operation');
    vi.setSystemTime(PREPARED + CUTOFF);
    const observed = readCodexPainReservation(input);
    if (observed.status !== 'expired' || observed.observation === undefined) throw new Error('fixture did not observe the exact expiry');

    input.revoke();
    expect(retireObservedCodexPainReservation(input, observed.observation)).toEqual({ status: 'not_authorized' });
    expect(isAdmittedCodexPainReservationCurrent(input, reserve.reservation)).toBe(false);
    expect(readCodexPainReservation({ ...input, metadataGranted: () => true, grantEpoch: randomUUID() }))
      .toEqual({ status: 'not_authorized' });
  });
});
