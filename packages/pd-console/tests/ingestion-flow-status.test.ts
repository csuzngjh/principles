import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { applyTrajectorySchemaBase } from '@principles/core/runtime';
import { resolveTrajectoryDbPath } from '@principles/core/runtime/storage-paths';
import { computeIngestionFlowStatus } from '../src/server/routes/ingestion-flow-status.js';
import { recordPainSubmissionRefusal } from '@principles/host-runtime';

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

  // Incident 2026-12-15: a pain admitted but never diagnosed sat invisible in
  // waiting_for_receipt for hours. The stuck-pain read model must surface
  // pending-over-threshold diagnostician tasks with their recovery state,
  // and must stay empty for fresh, progressing, or completed tasks.
  it('surfaces pending diagnostician tasks older than the threshold with recovery state, never fresh or finished ones', () => {
    const workspaceDir = createWorkspace();
    const now = new Date('2026-12-15T12:00:00.000Z');
    const stateDbPath = path.join(workspaceDir, '.pd', 'state.db');
    const db = new Database(stateDbPath);
    try {
      db.exec(`CREATE TABLE tasks (
        task_id TEXT PRIMARY KEY,
        task_kind TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        lease_owner TEXT,
        lease_expires_at TEXT,
        attempt_count INTEGER NOT NULL DEFAULT 0,
        max_attempts INTEGER NOT NULL DEFAULT 3,
        last_error TEXT,
        input_ref TEXT,
        result_ref TEXT,
        diagnostic_json TEXT,
        lease_generation INTEGER NOT NULL DEFAULT 0
      )`);
      const insert = db.prepare(
        `INSERT INTO tasks (task_id, task_kind, status, created_at, updated_at, input_ref, diagnostic_json) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );
      // the wedged production shape: pending for hours, waiting_for_receipt
      insert.run(
        'diagnosis_pain-wedged', 'diagnostician', 'pending',
        '2026-12-15T05:27:12.730Z', '2026-12-15T05:33:48.745Z', 'pain-wedged',
        JSON.stringify({ recovery: { schemaVersion: 1, state: 'waiting_for_receipt', reasonCode: 'target_turn_identity_unavailable' } }),
      );
      // fresh pending task — still within normal queueing, NOT stuck
      insert.run(
        'diagnosis_pain-fresh', 'diagnostician', 'pending',
        '2026-12-15T11:50:00.000Z', '2026-12-15T11:50:00.000Z', 'pain-fresh',
        '{}',
      );
      // old but finished — diagnosed, never stuck
      insert.run(
        'diagnosis_pain-done', 'diagnostician', 'succeeded',
        '2026-12-15T04:00:00.000Z', '2026-12-15T04:05:00.000Z', 'pain-done',
        '{}',
      );
      // malformed payload must not break the witness surface
      insert.run(
        'diagnosis_pain-malformed', 'diagnostician', 'pending',
        '2026-12-15T03:00:00.000Z', '2026-12-15T03:00:00.000Z', 'pain-malformed',
        'not-json{{{',
      );
    } finally {
      db.close();
    }

    const result = computeIngestionFlowStatus(workspaceDir, now);
    expect(result.stuckPains.map((item) => item.painId)).toEqual(['pain-malformed', 'pain-wedged']);
    const wedged = result.stuckPains.find((item) => item.painId === 'pain-wedged');
    expect(wedged?.recoveryState).toBe('waiting_for_receipt');
    expect(wedged?.recoveryReasonCode).toBe('target_turn_identity_unavailable');
    expect(wedged?.ageMinutes).toBe(392);
    const malformed = result.stuckPains.find((item) => item.painId === 'pain-malformed');
    expect(malformed?.recoveryState).toBeNull();
  });

  it('returns an empty stuck-pain list when state.db does not exist', () => {
    const workspaceDir = createWorkspace();
    const result = computeIngestionFlowStatus(workspaceDir, new Date('2026-12-15T12:00:00.000Z'));
    expect(result.stuckPains).toEqual([]);
  });

  it('an unreadable state.db degrades the view instead of reporting a healthy empty witness list', () => {
    const workspaceDir = createWorkspace();
    fs.writeFileSync(path.join(workspaceDir, '.pd', 'state.db'), 'not a sqlite database');
    const result = computeIngestionFlowStatus(workspaceDir, new Date('2026-12-15T12:00:00.000Z'));
    expect(result.stuckPains).toEqual([]);
    expect(result.degraded).toBe(true);
    expect(result.degradationReason).toContain('state_db_unreadable');
  });
  it('surfaces refused pain submissions from the durable witness (PRI-1347)', () => {
    const workspaceDir = createWorkspace();
    recordPainSubmissionRefusal(workspaceDir, {
      refusedAt: '2026-12-03T10:00:00.000Z',
      reasonCode: 'receipt_status_not_recoverable',
      refusalCode: 'anchor_invalid',
      sessionId: 's1',
      painId: 'pain-x',
    });
    recordPainSubmissionRefusal(workspaceDir, {
      refusedAt: '2026-12-03T11:00:00.000Z',
      reasonCode: 'receipt_envelope_unparseable',
      sessionId: 's1',
    });
    const result = computeIngestionFlowStatus(workspaceDir, new Date('2026-12-03T12:00:00.000Z'));
    expect(result.submissionRefusals).not.toBeNull();
    expect(result.submissionRefusals?.total).toBe(2);
    expect(result.submissionRefusals?.recent[0]).toMatchObject({
      reasonCode: 'receipt_envelope_unparseable',
      refusalCode: null,
    });
    expect(result.submissionRefusals?.recent[1]).toMatchObject({
      refusalCode: 'anchor_invalid',
      painId: 'pain-x',
    });
  });

  it('an unreadable refusal witness degrades to null — never silently zero', () => {
    const workspaceDir = createWorkspace();
    // a DIRECTORY at the witness path makes readFileSync fail → unreadable
    fs.mkdirSync(path.join(workspaceDir, '.state', 'pain-submission-refusals.jsonl'), { recursive: true });
    const result = computeIngestionFlowStatus(workspaceDir, new Date('2026-12-03T12:00:00.000Z'));
    expect(result.submissionRefusals).toBeNull();
  });

  it('no refusal witness file means a truthful zero, not null', () => {
    const workspaceDir = createWorkspace();
    const result = computeIngestionFlowStatus(workspaceDir, new Date('2026-12-03T12:00:00.000Z'));
    expect(result.submissionRefusals).toEqual({ total: 0, recent: [] });
  });

  it('surfaces signal queue depth and 7-day abandoned count with the consumer-exact filter', () => {
    const workspaceDir = createWorkspace();
    const dbPath = resolveTrajectoryDbPath(workspaceDir);
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    const db = new Database(dbPath);
    try {
      applyTrajectorySchemaBase(db);
      const recent = '2026-12-02T10:00:00.000Z';
      const stale = '2026-11-20T10:00:00.000Z';
      const insert = db.prepare(`INSERT INTO signal_confirmations
        (id, session_id, user_turn_rowid, occurrence_id, excerpt, terms_json, suggested_type, status, attempts, created_at, resolved_at, resolution)
        VALUES (?, 's1', ?, 'o', 'x', '[]', 'correction', ?, 0, ?, ?, ?)`);
      // 2 actionable pending
      insert.run('q1', 1, 'pending', recent, null, null);
      insert.run('q2', 2, 'pending', recent, null, null);
      // 1 pending but already routed to the inbox — the observer would not pull it
      insert.run('q3', 3, 'pending', recent, null, 'inbox_approved');
      // abandoned: 1 recent, 1 stale
      insert.run('q4', 4, 'abandoned', recent, recent, null);
      insert.run('q5', 5, 'abandoned', stale, stale, null);
    } finally {
      db.close();
    }
    const result = computeIngestionFlowStatus(workspaceDir, new Date('2026-12-03T12:00:00.000Z'));
    expect(result.signalQueuePending).toBe(2);
    expect(result.signalQueueAbandonedLast7d).toBe(1);
  });

  it('surfaces signal health counters, and null when the health file is absent', () => {
    const withHealth = createWorkspace();
    fs.mkdirSync(path.join(withHealth, '.state'), { recursive: true });
    fs.writeFileSync(
      path.join(withHealth, '.state', 'signal-health.json'),
      JSON.stringify({
        day: '2026-12-03',
        updatedAt: '2026-12-03T11:00:00.000Z',
        stage1Strong: 0,
        stage2Confirmed: 3,
        stage2Queued: 1,
        stage2Dropped: 0,
        stage2Invocations: 7,
        stage2BatchSkipped: 0,
        stage2DiscoverySkipped: 2,
        pendingCount: 0,
        observerConsecutiveFailures: 0,
      }),
      'utf8',
    );
    const result = computeIngestionFlowStatus(withHealth, new Date('2026-12-03T12:00:00.000Z'));
    expect(result.signalHealth).toEqual({ stage2Invocations: 7, stage2Confirmed: 3, stage2DiscoverySkipped: 2 });

    const withoutHealth = createWorkspace();
    const empty = computeIngestionFlowStatus(withoutHealth, new Date('2026-12-03T12:00:00.000Z'));
    expect(empty.signalHealth).toBeNull();
  });
});
