import { openTrajectoryDbReadonly } from '@principles/core/trajectory-store';

export interface CorrectionTrajectoryReader {
  listRecentSessions(options: { limit: number }): readonly { sessionId: string; updatedAt: string }[];
  listUserTurnsForSession(sessionId: string): readonly {
    rawExcerpt: string;
    correctionDetected: boolean;
    correctionCue: string | null;
    createdAt: string;
  }[];
  /** Omit for a connection owned by the calling host. */
  close?(): void;
}

/**
 * Default observer source for the canonical shared trajectory.db. Keep the
 * existing excerpts and correction flags (not full text or blobs). Read-only:
 * opening a missing database is an error, never an initialization or migration.
 */
export function openCorrectionTrajectory(workspaceDir: string): CorrectionTrajectoryReader {
  const db = openTrajectoryDbReadonly(workspaceDir);
  return {
    listRecentSessions({ limit }) {
      return db.prepare(`
        SELECT session_id, updated_at FROM sessions ORDER BY updated_at DESC LIMIT ?
      `).all(limit).map((value) => {
        const row = value as Record<string, unknown>;
        return { sessionId: String(row.session_id), updatedAt: String(row.updated_at) };
      });
    },
    listUserTurnsForSession(sessionId) {
      return db.prepare(`
        SELECT raw_excerpt, correction_detected, correction_cue, created_at FROM user_turns
        WHERE session_id = ? ORDER BY turn_index ASC
      `).all(sessionId).map((value) => {
        const row = value as Record<string, unknown>;
        return {
          rawExcerpt: String(row.raw_excerpt ?? ''),
          correctionDetected: Boolean(row.correction_detected),
          correctionCue: row.correction_cue ? String(row.correction_cue) : null,
          createdAt: String(row.created_at),
        };
      });
    },
    close: () => { db.close(); },
  };
}
