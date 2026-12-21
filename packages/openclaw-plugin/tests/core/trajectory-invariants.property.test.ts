import { describe, it, expect, afterEach } from 'vitest';
import * as fc from 'fast-check';
import Database from 'better-sqlite3';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { TrajectoryDatabase } from '../../src/core/trajectory.js';
import { resolvePdPath } from '@principles/core/runtime/storage-paths';

const tempDirs: string[] = [];

function makeTempWorkspace(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function readRowSnapshot(dbPath: string, signalId: string, turnRowid: number) {
  const db = new Database(dbPath, { readonly: true });
  try {
    const signal = db.prepare(
      'SELECT status, resolution, attempts, resolved_at FROM signal_confirmations WHERE id = ?',
    ).get(signalId) as {
      status: string;
      resolution: string | null;
      attempts: number;
      resolved_at: string | null;
    };
    const turn = db.prepare(
      'SELECT correction_detected, correction_cue FROM user_turns WHERE id = ?',
    ).get(turnRowid) as {
      correction_detected: number;
      correction_cue: string | null;
    };
    return { signal, turn };
  } finally {
    db.close();
  }
}

function isProtectedResolution(resolution: string | null): boolean {
  if (resolution === null) return false;
  return (
    resolution.startsWith('inbox_')
    || resolution === 'source_revoked'
    || resolution === 'acknowledged_observation'
  );
}

afterEach(() => {
  for (const dir of tempDirs.splice(0, tempDirs.length)) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best-effort Windows temp cleanup
    }
  }
});

describe('W2-1 TrajectoryDatabase property invariants', () => {
  // ── Bug 3: Signal-confirmation mutators must not clobber inbox_* / terminal rows ──
  it('Bug 3: arbitrary interleavings never let observer/host mutators alter inbox_* or terminal rows', () => {
    type Op =
      | { kind: 'markInboxCandidate' }
      | { kind: 'beginInboxApprove' }
      | { kind: 'completeInboxApprove' }
      | { kind: 'revoke' }
      | { kind: 'acknowledgeObservation' }
      | { kind: 'confirmSignalAndMarkTurn'; status: 'confirmed' | 'rejected' | 'abandoned'; resolution: string; cue: string | null }
      | { kind: 'markSignalConfirmationResult'; status: 'confirmed' | 'rejected' | 'abandoned'; resolution: string }
      | { kind: 'bumpSignalConfirmationAttempt' };

    const opArb: fc.Arbitrary<Op> = fc.oneof(
      fc.constant<Op>({ kind: 'markInboxCandidate' }),
      fc.constant<Op>({ kind: 'beginInboxApprove' }),
      fc.constant<Op>({ kind: 'completeInboxApprove' }),
      fc.constant<Op>({ kind: 'revoke' }),
      fc.constant<Op>({ kind: 'acknowledgeObservation' }),
      fc.record({
        kind: fc.constant<'confirmSignalAndMarkTurn'>('confirmSignalAndMarkTurn'),
        status: fc.constantFrom<'confirmed' | 'rejected' | 'abandoned'>('confirmed', 'rejected', 'abandoned'),
        resolution: fc.constantFrom('confirmed correction', 'classified none', 'attempts exhausted'),
        cue: fc.option(fc.constantFrom('不对', 'llm:confirmed'), { nil: null }),
      }),
      fc.record({
        kind: fc.constant<'markSignalConfirmationResult'>('markSignalConfirmationResult'),
        status: fc.constantFrom<'confirmed' | 'rejected' | 'abandoned'>('confirmed', 'rejected', 'abandoned'),
        resolution: fc.constantFrom('confirmed correction', 'classified none', 'attempts exhausted'),
      }),
      fc.constant<Op>({ kind: 'bumpSignalConfirmationAttempt' }),
    );

    fc.assert(
      fc.property(fc.array(opArb, { minLength: 2, maxLength: 12 }), (ops) => {
        const workspaceDir = makeTempWorkspace('pd-traj-state-');
        const traj = new TrajectoryDatabase({ workspaceDir });
        const dbPath = resolvePdPath(workspaceDir, 'TRAJECTORY_DB');
        const rawDb = new Database(dbPath);
        try {
          const turnRowid = traj.recordUserTurn({
            sessionId: 'sess-inv',
            turnIndex: 1,
            rawText: '不对，请改一下',
            correctionDetected: false,
            correctionCue: null,
            referencesAssistantTurnId: null,
          });
          const signalId = traj.enqueueSignalConfirmation({
            sessionId: 'sess-inv',
            userTurnRowid: turnRowid,
            occurrenceId: '1',
            excerpt: '不对，请改一下',
            terms: ['不对'],
            suggestedType: 'correction',
            createdAt: '2026-12-19T00:00:00.000Z',
            referencesAssistantTurnId: null,
            priorAssistantTurnCount: 1,
            assistantTurnCountKnown: true,
            recentAssistantTurns: [],
            snapshotCapturedAt: '2026-12-19T00:00:00.000Z',
            contextVersion: 'stage2-snapshot-v1',
          });

          for (const op of ops) {
            const before = readRowSnapshot(dbPath, signalId, turnRowid);
            const ineligible = before.signal.status !== 'pending' || isProtectedResolution(before.signal.resolution);

            if (op.kind === 'markInboxCandidate') {
              const changed = traj.markSignalConfirmationInboxCandidate(signalId);
              if (ineligible) {
                expect(changed).toBe(false);
                expect(readRowSnapshot(dbPath, signalId, turnRowid)).toEqual(before);
              }
            } else if (op.kind === 'beginInboxApprove') {
              rawDb.prepare(
                "UPDATE signal_confirmations SET resolution = 'inbox_approving' WHERE id = ? AND status = 'pending' AND resolution = 'inbox_candidate'",
              ).run(signalId);
            } else if (op.kind === 'completeInboxApprove') {
              rawDb.prepare(
                "UPDATE signal_confirmations SET resolution = 'inbox_approved' WHERE id = ? AND status = 'pending' AND resolution = 'inbox_approving'",
              ).run(signalId);
            } else if (op.kind === 'revoke') {
              rawDb.prepare(
                "UPDATE signal_confirmations SET status = 'abandoned', resolution = 'source_revoked', resolved_at = ? WHERE id = ?",
              ).run('2026-12-19T00:01:00.000Z', signalId);
              rawDb.prepare(
                'UPDATE user_turns SET correction_detected = 0, correction_cue = NULL WHERE id = ?',
              ).run(turnRowid);
            } else if (op.kind === 'acknowledgeObservation') {
              rawDb.prepare(
                "UPDATE signal_confirmations SET resolution = 'acknowledged_observation' WHERE id = ? AND status = 'pending' AND (resolution IS NULL OR resolution = '')",
              ).run(signalId);
            } else if (op.kind === 'confirmSignalAndMarkTurn') {
              const result = traj.confirmSignalAndMarkTurn({
                id: signalId,
                status: op.status,
                resolution: op.resolution,
                userTurnRowid: turnRowid,
                cue: op.cue,
              });
              if (ineligible) {
                expect(result).toEqual({ signalCommitted: false, turnUpdated: false });
                expect(readRowSnapshot(dbPath, signalId, turnRowid)).toEqual(before);
              }
            } else if (op.kind === 'markSignalConfirmationResult') {
              const changed = traj.markSignalConfirmationResult(signalId, op.status, op.resolution);
              if (ineligible) {
                expect(changed).toBe(false);
                expect(readRowSnapshot(dbPath, signalId, turnRowid)).toEqual(before);
              }
            } else if (op.kind === 'bumpSignalConfirmationAttempt') {
              const attempts = traj.bumpSignalConfirmationAttempt(signalId);
              if (ineligible) {
                expect(attempts).toBe(before.signal.attempts);
                expect(readRowSnapshot(dbPath, signalId, turnRowid)).toEqual(before);
              }
            }

            // Reader consistency invariant: ineligible rows never appear in pending queue/count.
            const after = readRowSnapshot(dbPath, signalId, turnRowid);
            const afterIneligible = after.signal.status !== 'pending' || isProtectedResolution(after.signal.resolution);
            const pendingList = traj.listPendingSignalConfirmations(10);
            const pendingCount = traj.countPendingSignalConfirmations();
            expect(pendingCount).toBe(pendingList.length);
            expect(pendingList.some((r) => r.id === signalId)).toBe(!afterIneligible);
          }
        } finally {
          rawDb.close();
          traj.dispose();
        }
      }),
      { numRuns: 60 },
    );
  });

  // ── Bug 3: Runtime validation of SQLite rows (rc-1 / rc-2) ───────────────
  it('Bug 3: rejects malformed SQLite rows instead of trusting unvalidated casts', () => {
    const workspaceDir = makeTempWorkspace('pd-traj-row-val-');
    const traj = new TrajectoryDatabase({ workspaceDir });
    try {
      const dbInternal = (traj as unknown as { db: Database.Database }).db;
      const originalPrepare = dbInternal.prepare.bind(dbInternal);

      dbInternal.prepare = ((sql: string) => {
        if (sql.includes('SELECT * FROM signal_confirmations')) {
          return { all: () => ['not-an-object'] };
        }
        if (sql.includes('SELECT attempts FROM signal_confirmations')) {
          return { get: () => ({ attempts: 'NaN' }) };
        }
        if (sql.includes('SELECT COUNT(*) AS n FROM signal_confirmations')) {
          return { get: () => ({ n: '3' }) };
        }
        return originalPrepare(sql);
      }) as typeof dbInternal.prepare;

      expect(() => traj.listPendingSignalConfirmations(5)).toThrow(/Invalid signal_confirmations row shape/);
      expect(() => traj.bumpSignalConfirmationAttempt('sq_bad')).toThrow(/Invalid signal_confirmations attempts row/);
      expect(() => traj.countPendingSignalConfirmations()).toThrow(/Invalid signal_confirmations count row shape/);

      // Empty object and invalid status enum must also fail loud (rc-1/rc-2/rc-3).
      let nextRow: unknown = {};
      dbInternal.prepare = ((sql: string) => {
        if (sql.includes('SELECT * FROM signal_confirmations')) {
          return { all: () => [nextRow] };
        }
        return originalPrepare(sql);
      }) as typeof dbInternal.prepare;

      expect(() => traj.listPendingSignalConfirmations(5)).toThrow(/Invalid signal_confirmations row shape/);

      nextRow = {
        id: 'sq_bad_status',
        session_id: 's1',
        user_turn_rowid: 1,
        occurrence_id: '1',
        excerpt: 'e',
        terms_json: '[]',
        suggested_type: 'correction',
        status: 'bogus_status',
        attempts: 0,
        created_at: '2026-12-19T00:00:00.000Z',
      };
      expect(() => traj.listPendingSignalConfirmations(5)).toThrow(/Invalid signal_confirmations row shape/);
    } finally {
      traj.dispose();
    }
  });

  // ── Bug 5: Orphan blob pruning clock-rollback suppression ────────────────
  it('Bug 5: clock rollback (lastPruneMs > now or mtimeMs > now) does not suppress orphan blob pruning', () => {
    const dayMs = 24 * 60 * 60 * 1000;

    fc.assert(
      fc.property(
        fc.integer({ min: 60_000, max: 365 * dayMs }),
        fc.boolean(),
        fc.boolean(),
        (aheadMs, rollbackMarker, rollbackMtime) => {
          // Only test rollback cases in this property (normal cases tested below).
          fc.pre(rollbackMarker || rollbackMtime);

          const workspaceDir = makeTempWorkspace('pd-traj-clock-');
          const seed = new TrajectoryDatabase({ workspaceDir, blobInlineThresholdBytes: 10 });
          // Ensure blobWrittenInProcess becomes true via the real production write path.
          seed.recordUserTurn({
            sessionId: 'sess-blob',
            turnIndex: 1,
            rawText: 'x'.repeat(64),
            correctionDetected: false,
            correctionCue: null,
            referencesAssistantTurnId: null,
          });
          seed.dispose();

          const stateDir = resolvePdPath(workspaceDir, 'STATE_DIR');
          const blobDir = resolvePdPath(workspaceDir, 'TRAJECTORY_BLOBS_DIR');
          const markerPath = path.join(stateDir, 'trajectory-blob-prune.json');
          const orphanPath = path.join(blobDir, 'orphan-rollback.txt');
          fs.writeFileSync(orphanPath, 'orphan-payload', 'utf8');

          const now = Date.now();
          const targetMtimeMs = rollbackMtime ? now + aheadMs : now - 10 * dayMs;
          const targetSec = targetMtimeMs / 1000;
          fs.utimesSync(orphanPath, targetSec, targetSec);

          const markerMs = rollbackMarker ? now + aheadMs : now - 2 * dayMs;
          fs.writeFileSync(markerPath, JSON.stringify({ lastPruneAt: new Date(markerMs).toISOString() }), 'utf8');

          const reopened = new TrajectoryDatabase({ workspaceDir, orphanBlobGraceDays: 7 });
          try {
            expect(fs.existsSync(orphanPath)).toBe(false);
            const marker = JSON.parse(fs.readFileSync(markerPath, 'utf8')) as { lastPruneAt: string };
            expect(Date.parse(marker.lastPruneAt)).toBeLessThanOrEqual(Date.now() + 5_000);
          } finally {
            reopened.dispose();
          }
        },
      ),
      { numRuns: 20 },
    );
  });

  it('Bug 5 control: normal within-interval marker and within-grace blob still suppress pruning', () => {
    const dayMs = 24 * 60 * 60 * 1000;
    const workspaceDir = makeTempWorkspace('pd-traj-clock-ctrl-');
    const seed = new TrajectoryDatabase({ workspaceDir, blobInlineThresholdBytes: 10 });
    seed.recordUserTurn({
      sessionId: 'sess-blob',
      turnIndex: 1,
      rawText: 'y'.repeat(64),
      correctionDetected: false,
      correctionCue: null,
      referencesAssistantTurnId: null,
    });
    seed.dispose();

    const stateDir = resolvePdPath(workspaceDir, 'STATE_DIR');
    const blobDir = resolvePdPath(workspaceDir, 'TRAJECTORY_BLOBS_DIR');
    const markerPath = path.join(stateDir, 'trajectory-blob-prune.json');
    const orphanPath = path.join(blobDir, 'orphan-fresh.txt');
    fs.writeFileSync(orphanPath, 'fresh-payload', 'utf8');

    const now = Date.now();
    // Case A: marker within 24h interval throttles pruning even for an old orphan.
    fs.utimesSync(orphanPath, (now - 10 * dayMs) / 1000, (now - 10 * dayMs) / 1000);
    fs.writeFileSync(markerPath, JSON.stringify({ lastPruneAt: new Date(now - 60_000).toISOString() }), 'utf8');
    const dbA = new TrajectoryDatabase({ workspaceDir, orphanBlobGraceDays: 7 });
    dbA.dispose();
    expect(fs.existsSync(orphanPath)).toBe(true);

    // Case B: stale marker triggers prune, but a fresh blob (within 7d grace) is kept.
    fs.utimesSync(orphanPath, (now - 60_000) / 1000, (now - 60_000) / 1000);
    fs.writeFileSync(markerPath, JSON.stringify({ lastPruneAt: new Date(now - 2 * dayMs).toISOString() }), 'utf8');
    const dbB = new TrajectoryDatabase({ workspaceDir, orphanBlobGraceDays: 7 });
    dbB.dispose();
    expect(fs.existsSync(orphanPath)).toBe(true);
  });

  it('Bug 5 race guard: storeRawText (user/assistant) and pruneUnreferencedBlobs share withWrite lock', () => {
    const workspaceDir = makeTempWorkspace('pd-traj-blob-mutex-');
    const traj = new TrajectoryDatabase({ workspaceDir, blobInlineThresholdBytes: 10 });
    try {
      const internal = traj as unknown as {
        withWrite: <T>(fn: () => T) => T;
        storeRawText: (kind: 'assistant' | 'user', text: string) => unknown;
        pruneUnreferencedBlobs: () => { removedFiles: number; reclaimedBytes: number };
      };
      const originalWithWrite = internal.withWrite.bind(internal);
      const originalStoreRawText = internal.storeRawText.bind(internal);

      let lockDepth = 0;
      let storeLockDepths: number[] = [];
      let pruneCalls = 0;

      internal.withWrite = <T>(fn: () => T): T => {
        lockDepth += 1;
        try {
          return originalWithWrite(fn);
        } finally {
          lockDepth -= 1;
        }
      };
      internal.storeRawText = (kind, text) => {
        storeLockDepths.push(lockDepth);
        return originalStoreRawText(kind, text);
      };

      const userText = 'u'.repeat(64);
      const assistantText = 'a'.repeat(64);
      const userRowid = traj.recordUserTurn({
        sessionId: 'sess-mutex',
        turnIndex: 1,
        rawText: userText,
        correctionDetected: false,
        correctionCue: null,
        referencesAssistantTurnId: null,
      });
      traj.recordAssistantTurn({
        sessionId: 'sess-mutex',
        runId: 'run-mutex',
        provider: 'test',
        model: 'test',
        rawText: assistantText,
        sanitizedText: assistantText,
        usageJson: {},
        empathySignalJson: {},
      });

      // Both turn writers must publish blobs strictly inside withWrite.
      expect(storeLockDepths).toEqual([1, 1]);

      // Referenced blobs must survive pruning even with a future mtime (ageMs < 0).
      const blobDir = resolvePdPath(workspaceDir, 'TRAJECTORY_BLOBS_DIR');
      const futureSec = (Date.now() + 60_000) / 1000;
      for (const entry of fs.readdirSync(blobDir)) {
        const full = path.join(blobDir, entry);
        fs.utimesSync(full, futureSec, futureSec);
      }

      const prevWithWrite = internal.withWrite;
      internal.withWrite = <T>(fn: () => T): T => {
        pruneCalls += 1;
        return prevWithWrite(fn);
      };
      const result = internal.pruneUnreferencedBlobs();
      expect(pruneCalls).toBe(1);
      expect(result.removedFiles).toBe(0);
      expect(traj.getCorrectionTurnByRowid(userRowid)?.text).toBe(userText);
      expect(traj.listAssistantTurns('sess-mutex')[0]?.rawText).toBe(assistantText);
    } finally {
      traj.dispose();
    }
  });
});
