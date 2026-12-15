/**
 * `openCorrectionTrajectory.listUserTurnsForSession` — a session's Owner
 * turns in EVENT order.
 *
 * Review finding (PR #3065): evidence backfill inserts a turn recovered from
 * the middle of a session with the next free `turn_index` but its ORIGINAL
 * `created_at`. A reader ordering by `turn_index` presented the Owner's
 * earlier message after a later one, and the correction observer cuts its
 * "recent messages" window from exactly this sequence.
 */
import { describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { applyTrajectorySchemaBase } from '@principles/core/runtime';
import { backfillSessionTurns } from '../src/conversation-ingestion/pain-evidence-backfill.js';
import type { RecoveredTranscriptTurn } from '../src/conversation-ingestion/openclaw-transcript-reader.js';
import { openCorrectionTrajectory } from '../src/correction-trajectory-reader.js';

const turn = (seq: number, timestamp: string, text: string): RecoveredTranscriptTurn =>
  ({ role: 'user', seq, timestamp, text, fullTextLength: text.length });

describe('openCorrectionTrajectory.listUserTurnsForSession — event order', () => {
  it('presents a turn recovered from the middle of a session where the Owner said it, not where the backfill inserted it', () => {
    const workspaceDir = mkdtempSync(join(tmpdir(), 'pd-correction-reader-'));
    try {
      const dbPath = join(workspaceDir, '.state', 'trajectory.db');
      mkdirSync(join(workspaceDir, '.state'), { recursive: true });
      const db = new Database(dbPath);
      applyTrajectorySchemaBase(db, { views: true });
      // live capture stored the first and the third Owner turn and missed the one between
      const insert = db.prepare('INSERT INTO user_turns (session_id, turn_index, raw_text, raw_excerpt, correction_detected, created_at) VALUES (?, ?, ?, ?, ?, ?)');
      insert.run('sess-order', 0, 'first owner turn', 'first owner turn', 0, '2026-12-13T07:00:00Z');
      insert.run('sess-order', 1, 'third owner turn', 'third owner turn', 0, '2026-12-13T11:00:00Z');
      db.close();

      // the real backfill recovers the missed middle turn with its original time
      const result = backfillSessionTurns({
        trajectoryDbPath: dbPath,
        sessionId: 'sess-order',
        turns: [
          turn(1, '2026-12-13T07:00:00Z', 'first owner turn'),
          turn(2, '2026-12-13T07:58:04Z', 'the correction the hook never captured'),
          turn(3, '2026-12-13T11:00:00Z', 'third owner turn'),
        ],
        nowIso: '2026-12-14T00:00:00Z',
      });
      expect(result).toEqual(expect.objectContaining({ status: 'ok', userTurnsInserted: 1 }));

      const reader = openCorrectionTrajectory(workspaceDir);
      try {
        expect(reader.listUserTurnsForSession('sess-order').map((row) => [row.rawExcerpt, row.createdAt])).toEqual([
          ['first owner turn', '2026-12-13T07:00:00Z'],
          ['the correction the hook never captured', '2026-12-13T07:58:04Z'],
          ['third owner turn', '2026-12-13T11:00:00Z'],
        ]);
      } finally {
        reader.close?.();
      }
    } finally {
      rmSync(workspaceDir, { recursive: true, force: true });
    }
  });
});
