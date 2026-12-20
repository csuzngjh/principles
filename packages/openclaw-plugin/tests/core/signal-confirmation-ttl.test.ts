/**
 * SPEC-PD-ADAPTIVE-CUE-ENGINE-001 §6.2.5 — OpenClaw `signal_confirmations`
 * durable queue TTL (72h, aligned with the shared Stage-2 candidate TTL).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import Database from 'better-sqlite3';
import { TrajectoryRegistry } from '../../src/core/trajectory.js';

const NOW = new Date('2026-12-20T12:00:00.000Z');
const TTL_MS = 72 * 60 * 60 * 1000;

let ws: string;

beforeEach(() => {
  ws = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-oc-queue-ttl-'));
  TrajectoryRegistry.get(ws);
});

afterEach(() => {
  TrajectoryRegistry.dispose(ws);
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      fs.rmSync(ws, { recursive: true, force: true });
      break;
    } catch {
      // Windows handle release can lag briefly.
    }
  }
});

function enqueueRow(turnIndex: number, createdAt: string, sessionId = 'sess-ttl'): string {
  const trajectory = TrajectoryRegistry.get(ws);
  const userTurnRowid = trajectory.recordUserTurn({
    sessionId,
    turnIndex,
    rawText: `msg ${turnIndex}`,
    correctionDetected: false,
    createdAt: NOW.toISOString(),
  });
  return trajectory.enqueueSignalConfirmation({
    sessionId,
    userTurnRowid,
    occurrenceId: `occ-${sessionId}-${turnIndex}`,
    excerpt: `msg ${turnIndex}`,
    terms: [],
    suggestedType: 'correction',
    createdAt,
  });
}

function rawRow(id: string): Record<string, unknown> {
  const db = new Database(path.join(ws, '.state', 'trajectory.db'), { readonly: true });
  try {
    return (db.prepare('SELECT status, attempts, resolved_at, resolution FROM signal_confirmations WHERE id = ?').get(id) as Record<string, unknown> | undefined) ?? {};
  } finally {
    db.close();
  }
}

describe('signal_confirmations TTL (expireStaleSignalConfirmations)', () => {
  it('abandons pending rows at or beyond 72h and leaves fresh / inbox-routed rows untouched', () => {
    const cutoffMs = NOW.getTime() - TTL_MS;
    const expiredExact = enqueueRow(1, new Date(cutoffMs).toISOString());
    const expiredOlder = enqueueRow(2, new Date(cutoffMs - 5 * 60_000).toISOString());
    const fresh = enqueueRow(3, new Date(cutoffMs + 60_000).toISOString());
    const inbox = enqueueRow(4, new Date(cutoffMs - 60_000).toISOString());

    const trajectory = TrajectoryRegistry.get(ws);
    expect(trajectory.markSignalConfirmationInboxCandidate(inbox)).toBe(true);
    // Attempts already spent must survive the TTL sweep (no silent reset).
    expect(trajectory.bumpSignalConfirmationAttempt(expiredOlder)).toBe(1);

    expect(trajectory.expireStaleSignalConfirmations(NOW)).toBe(2);

    expect(rawRow(expiredExact)).toMatchObject({
      status: 'abandoned', resolution: 'ttl_expired', resolved_at: NOW.toISOString(), attempts: 0,
    });
    expect(rawRow(expiredOlder)).toMatchObject({
      status: 'abandoned', resolution: 'ttl_expired', resolved_at: NOW.toISOString(), attempts: 1,
    });
    expect(rawRow(fresh)).toMatchObject({ status: 'pending', resolution: null });
    expect(rawRow(inbox)).toMatchObject({ status: 'pending', resolution: 'inbox_candidate' });

    expect(trajectory.countPendingSignalConfirmations()).toBe(1);
    expect(trajectory.listPendingSignalConfirmations(10).map((row) => row.id)).toEqual([fresh]);
    // Idempotent second sweep: nothing left to expire.
    expect(trajectory.expireStaleSignalConfirmations(NOW)).toBe(0);
  });

  it('expires rows whose created_at cannot prove age (fail-closed)', () => {
    const trajectory = TrajectoryRegistry.get(ws);
    const userTurnRowid = trajectory.recordUserTurn({
      sessionId: 'sess-ttl',
      turnIndex: 9,
      rawText: 'msg 9',
      correctionDetected: false,
      createdAt: NOW.toISOString(),
    });
    const id = trajectory.enqueueSignalConfirmation({
      sessionId: 'sess-ttl',
      userTurnRowid,
      occurrenceId: 'occ-bad-created-at',
      excerpt: 'msg 9',
      terms: [],
      suggestedType: 'correction',
      createdAt: 'not-a-timestamp',
    });

    expect(trajectory.expireStaleSignalConfirmations(NOW)).toBe(1);
    expect(rawRow(id)).toMatchObject({ status: 'abandoned', resolution: 'ttl_expired' });
  });
});
