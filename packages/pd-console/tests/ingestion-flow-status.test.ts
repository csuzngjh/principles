import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { applyTrajectorySchemaBase } from '@principles/core/runtime';
import { resolveTrajectoryDbPath } from '@principles/core/runtime/storage-paths';
import { computeIngestionFlowStatus } from '../src/server/routes/ingestion-flow-status.js';

const tempDirs: string[] = [];

function createWorkspace(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-flow-status-'));
  tempDirs.push(dir);
  fs.mkdirSync(path.join(dir, '.pd'), { recursive: true });
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('computeIngestionFlowStatus (R3)', () => {
  it('returns honest empty state when trajectory.db does not exist', () => {
    const workspaceDir = createWorkspace();
    const now = new Date('2026-12-03T12:00:00.000Z');

    const result = computeIngestionFlowStatus(workspaceDir, now);
    expect(result.trajectoryDbPresent).toBe(false);
    expect(result.hasConfirmableCandidates).toBe(false);
    expect(result.counts.totalUserTurns).toBe(0);
    expect(result.counts.userTurnsByHost).toEqual({ openclaw: 0, codex: 0, workbuddy: 0 });
    expect(result.counts.activeInboxCount).toBe(0);
    expect(result.perception.hosts.workbuddy.consentDecision).toBe('not_present');
  });

  it('deduplicates OpenClaw user turns against governance_observations and excludes purged rows', () => {
    const workspaceDir = createWorkspace();
    const dbPath = resolveTrajectoryDbPath(workspaceDir);
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    const db = new Database(dbPath);
    try {
      applyTrajectorySchemaBase(db);
      db.exec(`
        CREATE TABLE IF NOT EXISTS governance_observations (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          host_kind TEXT NOT NULL,
          kind TEXT NOT NULL,
          retention_class TEXT NOT NULL,
          observed_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS governance_signal_admissions (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          decision TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT
        );
      `);

      const recent = '2026-12-02T10:00:00.000Z';
      const stale = '2026-11-20T10:00:00.000Z';

      // OpenClaw user_turns: 2 recent, 1 stale
      db.prepare('INSERT INTO user_turns (session_id, turn_index, created_at) VALUES (?, ?, ?)').run('s1', 1, recent);
      db.prepare('INSERT INTO user_turns (session_id, turn_index, created_at) VALUES (?, ?, ?)').run('s1', 2, recent);
      db.prepare('INSERT INTO user_turns (session_id, turn_index, created_at) VALUES (?, ?, ?)').run('s1', 0, stale);

      // Dual-written OpenClaw rows in governance_observations MUST NOT be double-counted
      db.prepare('INSERT INTO governance_observations (host_kind, kind, retention_class, observed_at) VALUES (?, ?, ?, ?)')
        .run('openclaw', 'user_turn', 'operational', recent);
      db.prepare('INSERT INTO governance_observations (host_kind, kind, retention_class, observed_at) VALUES (?, ?, ?, ?)')
        .run('openclaw', 'user_turn', 'operational', recent);

      // Codex: 1 operational + 1 promoted + 1 purged (excluded) + 1 assistant_turn (excluded)
      db.prepare('INSERT INTO governance_observations (host_kind, kind, retention_class, observed_at) VALUES (?, ?, ?, ?)')
        .run('codex', 'user_turn', 'operational', recent);
      db.prepare('INSERT INTO governance_observations (host_kind, kind, retention_class, observed_at) VALUES (?, ?, ?, ?)')
        .run('codex', 'user_turn', 'promoted', recent);
      db.prepare('INSERT INTO governance_observations (host_kind, kind, retention_class, observed_at) VALUES (?, ?, ?, ?)')
        .run('codex', 'user_turn', 'purged', recent);
      db.prepare('INSERT INTO governance_observations (host_kind, kind, retention_class, observed_at) VALUES (?, ?, ?, ?)')
        .run('codex', 'assistant_turn', 'operational', recent);

      // WorkBuddy: 1 operational recent, 1 stale
      db.prepare('INSERT INTO governance_observations (host_kind, kind, retention_class, observed_at) VALUES (?, ?, ?, ?)')
        .run('workbuddy', 'user_turn', 'operational', recent);
      db.prepare('INSERT INTO governance_observations (host_kind, kind, retention_class, observed_at) VALUES (?, ?, ?, ?)')
        .run('workbuddy', 'user_turn', 'operational', stale);

      // W3 OpenClaw approval bridged to GSA + signal_confirmations: must count ONCE (from GSA)
      db.prepare('INSERT INTO governance_signal_admissions (decision, created_at, updated_at) VALUES (?, ?, ?)')
        .run('inbox_approved', recent, recent);
      db.prepare(
        `INSERT INTO signal_confirmations
         (id, session_id, user_turn_rowid, occurrence_id, excerpt, terms_json, suggested_type, status, attempts, created_at, resolved_at, resolution)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run('sc-1', 's1', 1, 'occ-1', 'x', '[]', 'user_frustration', 'confirmed', 1, recent, recent, 'inbox_approved');
      // OpenClaw acknowledged observation (only in signal_confirmations)
      db.prepare(
        `INSERT INTO signal_confirmations
         (id, session_id, user_turn_rowid, occurrence_id, excerpt, terms_json, suggested_type, status, attempts, created_at, resolved_at, resolution)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run('sc-2', 's1', 2, 'occ-2', 'y', '[]', 'user_frustration', 'confirmed', 1, recent, recent, 'acknowledged_observation');
    } finally {
      db.close();
    }

    const result = computeIngestionFlowStatus(workspaceDir, new Date('2026-12-03T12:00:00.000Z'));
    expect(result.trajectoryDbPresent).toBe(true);
    expect(result.counts.userTurnsByHost).toEqual({
      openclaw: 2,
      codex: 2,
      workbuddy: 1,
    });
    expect(result.counts.totalUserTurns).toBe(5);
    expect(result.counts.approvedLast7d).toBe(1);
    expect(result.counts.acknowledgedLast7d).toBe(1);
    expect(result.trajectoryDbReadable).toBe(true);
  });

  it('reports unreadable trajectory.db as degraded instead of a healthy zero-count state', () => {
    const workspaceDir = createWorkspace();
    const dbPath = resolveTrajectoryDbPath(workspaceDir);
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    fs.writeFileSync(dbPath, 'not a sqlite database');

    const result = computeIngestionFlowStatus(workspaceDir, new Date('2026-12-03T12:00:00.000Z'));
    expect(result.trajectoryDbPresent).toBe(true);
    expect(result.trajectoryDbReadable).toBe(false);
    expect(result.degraded).toBe(true);
    expect(result.degradationReason).toContain('trajectory_db_unreadable');
  });
});
