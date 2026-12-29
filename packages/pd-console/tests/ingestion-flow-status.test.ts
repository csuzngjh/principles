import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { applyTrajectorySchemaBase } from '@principles/core/runtime';
import { resolveTrajectoryDbPath } from '@principles/core/runtime/storage-paths';
import { computeIngestionFlowStatus, type FlowMetric } from '../src/server/routes/ingestion-flow-status.js';
import { recordPainSubmissionRefusal } from '@principles/host-runtime';

const tempDirs: string[] = [];

function createWorkspace(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-flow-status-'));
  tempDirs.push(dir);
  fs.mkdirSync(path.join(dir, '.pd'), { recursive: true });
  return dir;
}

/**
 * The two host tables the base schema does not create. Real workspaces have
 * them with these columns whichever host they serve (verified read-only on the
 * OpenClaw, Codex and WorkBuddy stores of this machine), so a fixture that
 * lacks them models a broken store, not a single-host one.
 */
function createHostTables(db: Database.Database): void {
  db.exec('CREATE TABLE IF NOT EXISTS governance_observations (id INTEGER PRIMARY KEY AUTOINCREMENT, host_kind TEXT NOT NULL, kind TEXT NOT NULL, retention_class TEXT NOT NULL, observed_at TEXT NOT NULL)');
  db.exec('CREATE TABLE IF NOT EXISTS governance_signal_admissions (id INTEGER PRIMARY KEY AUTOINCREMENT, logical_observation_key TEXT NOT NULL, host_kind TEXT NOT NULL, root_session_id TEXT, signal_kind TEXT, decision TEXT NOT NULL, reason TEXT, task_payload_json TEXT, created_at TEXT NOT NULL, updated_at TEXT)');
}

/** Opens (creating if needed) the workspace trajectory store shaped like a real one. */
function openTrajectory(workspaceDir: string): Database.Database {
  const dbPath = resolveTrajectoryDbPath(workspaceDir);
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new Database(dbPath);
  applyTrajectorySchemaBase(db);
  createHostTables(db);
  return db;
}

const INSERT_ADMISSION = 'INSERT INTO governance_signal_admissions (logical_observation_key, host_kind, signal_kind, decision, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)';
let admissionSeq = 0;
function insertAdmission(db: Database.Database, decision: string, createdAt: string): void {
  admissionSeq += 1;
  db.prepare(INSERT_ADMISSION).run(`admission-${admissionSeq}`, 'codex', 'correction', decision, createdAt, createdAt);
}

const NOW = new Date('2026-12-03T12:00:00.000Z');
const AS_OF = NOW.toISOString();
const SINCE = new Date(NOW.getTime() - 7 * 24 * 60 * 60 * 1000).toISOString();

function known(value: number, coverageStart: string | null = SINCE): FlowMetric {
  return { value, status: 'known', reason: null, asOf: AS_OF, lastVerifiedAt: AS_OF, coverageStart, knownLowerBound: null };
}

function notKnown(status: 'empty' | 'unavailable', reason: string, extra: Partial<FlowMetric> = {}): FlowMetric {
  return { value: null, status, reason, asOf: AS_OF, lastVerifiedAt: null, coverageStart: null, knownLowerBound: null, ...extra };
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('computeIngestionFlowStatus (R3)', () => {
  it('a workspace without a trajectory store has recorded nothing: empty, apart from 0 and from a failed read', () => {
    const workspaceDir = createWorkspace();

    const result = computeIngestionFlowStatus(workspaceDir, NOW);
    expect(result.trajectoryDbPresent).toBe(false);
    expect(result.degraded).toBe(false);
    expect(result.hasConfirmableCandidates).toBe(false);
    const empty = notKnown('empty', 'trajectory_db_missing');
    expect(result.metrics.userTurns).toEqual({ openclaw: empty, codex: empty, workbuddy: empty });
    expect(result.metrics.totalUserTurns).toEqual(empty);
    // the inbox reads the same (absent) store: nothing recorded, so no candidates
    expect(result.metrics.activeInbox).toEqual(empty);
    expect(result.perception.hosts.workbuddy.consentDecision).toBe('not_present');
  });

  it('deduplicates OpenClaw user turns against governance_observations and excludes purged rows', () => {
    const workspaceDir = createWorkspace();
    const db = openTrajectory(workspaceDir);
    try {
      const recent = '2026-12-02T10:00:00.000Z';
      const stale = '2026-11-20T10:00:00.000Z';
      const insertConfirmation = db.prepare(
        `INSERT INTO signal_confirmations
         (id, session_id, user_turn_rowid, occurrence_id, excerpt, terms_json, suggested_type, status, attempts, created_at, resolved_at, resolution)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );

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
      insertAdmission(db, 'inbox_approved', recent);
      insertConfirmation.run('sc-1', 's1', 1, 'occ-1', 'x', '[]', 'user_frustration', 'confirmed', 1, recent, recent, 'inbox_approved');
      // OpenClaw acknowledged observation (only in signal_confirmations)
      insertConfirmation.run('sc-2', 's1', 2, 'occ-2', 'y', '[]', 'user_frustration', 'confirmed', 1, recent, recent, 'acknowledged_observation');
    } finally {
      db.close();
    }

    const result = computeIngestionFlowStatus(workspaceDir, NOW);
    expect(result.trajectoryDbPresent).toBe(true);
    expect(result.trajectoryDbReadable).toBe(true);
    expect(result.degraded).toBe(false);
    expect(result.metrics.userTurns.openclaw).toEqual(known(2));
    expect(result.metrics.userTurns.codex).toEqual(known(2));
    expect(result.metrics.userTurns.workbuddy).toEqual(known(1));
    expect(result.metrics.totalUserTurns).toEqual(known(5));
    expect(result.metrics.approvedLast7d).toEqual(known(1));
    expect(result.metrics.acknowledgedLast7d).toEqual(known(1));
    // a known value carries the window it covers and the time it was verified
    expect(result.metrics.userTurns.openclaw).toMatchObject({ coverageStart: SINCE, lastVerifiedAt: AS_OF });
  });

  it('reports an unreadable trajectory.db as unavailable metrics instead of a healthy zero-count state', () => {
    const workspaceDir = createWorkspace();
    const dbPath = resolveTrajectoryDbPath(workspaceDir);
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    fs.writeFileSync(dbPath, 'not a sqlite database');

    const result = computeIngestionFlowStatus(workspaceDir, NOW);
    expect(result.trajectoryDbPresent).toBe(true);
    expect(result.trajectoryDbReadable).toBe(false);
    expect(result.degraded).toBe(true);
    expect(result.degradationReason).toContain('trajectory_db_unreadable');
    for (const metric of [
      result.metrics.userTurns.openclaw, result.metrics.userTurns.codex, result.metrics.userTurns.workbuddy,
      result.metrics.totalUserTurns, result.metrics.approvedLast7d, result.metrics.painEventsLast7d,
      result.metrics.signalQueuePending,
    ]) {
      expect(metric).toMatchObject({ value: null, status: 'unavailable' });
      expect(metric.reason).toContain('trajectory_db_unreadable');
    }
    // the inbox reads the same store: unknown too, never "no candidates"
    expect(result.metrics.activeInbox).toMatchObject({ value: null, status: 'unavailable' });
    expect(result.hasConfirmableCandidates).toBeNull();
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

  it('an inbox that cannot be read is unknown — never "no candidates" — while the other metrics keep their values', () => {
    const workspaceDir = createWorkspace();
    const recent = '2026-12-02T10:00:00.000Z';
    const db = openTrajectory(workspaceDir);
    try {
      // an admissions table the inbox reader cannot project (schema drift)
      db.exec('DROP TABLE governance_signal_admissions');
      db.exec('CREATE TABLE governance_signal_admissions (id INTEGER PRIMARY KEY, decision TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT)');
      db.prepare('INSERT INTO user_turns (session_id, turn_index, created_at) VALUES (?, ?, ?)').run('s1', 1, recent);
    } finally {
      db.close();
    }

    const result = computeIngestionFlowStatus(workspaceDir, NOW);
    expect(result.metrics.activeInbox).toMatchObject({ value: null, status: 'unavailable' });
    expect(result.metrics.activeInbox.reason).toContain('pain_inbox_unreadable:');
    expect(result.hasConfirmableCandidates).toBeNull();
    expect(result.metrics.userTurns.openclaw).toEqual(known(1));
    expect(result.degradationReason).toBe('pain_inbox_unreadable:SQLITE_ERROR');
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
    const result = computeIngestionFlowStatus(workspaceDir, NOW);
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
    const result = computeIngestionFlowStatus(workspaceDir, NOW);
    expect(result.submissionRefusals).toBeNull();
  });

  it('no refusal witness file means a truthful zero, not null', () => {
    const workspaceDir = createWorkspace();
    const result = computeIngestionFlowStatus(workspaceDir, NOW);
    expect(result.submissionRefusals).toEqual({ total: 0, recent: [] });
  });

  it('surfaces signal queue depth and 7-day abandoned count with the consumer-exact filter', () => {
    const workspaceDir = createWorkspace();
    const db = openTrajectory(workspaceDir);
    try {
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
    const result = computeIngestionFlowStatus(workspaceDir, NOW);
    expect(result.metrics.signalQueuePending).toEqual(known(2, null));
    expect(result.metrics.signalQueueAbandonedLast7d).toEqual(known(1));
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
    const result = computeIngestionFlowStatus(withHealth, NOW);
    expect(result.signalHealth).toEqual({ stage2Invocations: 7, stage2Confirmed: 3, stage2DiscoverySkipped: 2 });

    const withoutHealth = createWorkspace();
    const empty = computeIngestionFlowStatus(withoutHealth, NOW);
    expect(empty.signalHealth).toBeNull();
  });
});

// SPEC-PD-MULTI-HOST-GOVERNANCE-CONSOLE-001 §7.1: a partial failure must not
// fall back to zero, and one broken table must not distort the other metrics
// of the same database.
describe('per-metric honesty (§7.1): one failing source marks only itself', () => {
  const recent = '2026-12-02T10:00:00.000Z';
  const insertObservation = (db: Database.Database, host: string): void => {
    db.prepare('INSERT INTO governance_observations (host_kind, kind, retention_class, observed_at) VALUES (?, ?, ?, ?)')
      .run(host, 'user_turn', 'operational', recent);
  };

  it('a missing table is unknown for its own metric; every other metric keeps its value and the total reports its lower bound', () => {
    const workspaceDir = createWorkspace();
    const db = openTrajectory(workspaceDir);
    try {
      db.exec('DROP TABLE user_turns');
      insertObservation(db, 'codex');
      insertObservation(db, 'codex');
      insertObservation(db, 'workbuddy');
    } finally {
      db.close();
    }

    const result = computeIngestionFlowStatus(workspaceDir, NOW);
    expect(result.metrics.userTurns.openclaw).toEqual(notKnown('unavailable', 'table_missing:user_turns'));
    expect(result.metrics.userTurns.codex).toEqual(known(2));
    expect(result.metrics.userTurns.workbuddy).toEqual(known(1));
    // the total is NOT 3 and NOT 0: it is unknown, proven to be at least 3
    expect(result.metrics.totalUserTurns).toEqual(notKnown('unavailable', 'table_missing:user_turns', { knownLowerBound: 3, coverageStart: SINCE }));
    expect(result.metrics.painEventsLast7d).toEqual(known(0));
    expect(result.metrics.activeInbox).toEqual(known(0, null));
    expect(result.degraded).toBe(true);
    expect(result.degradationReason).toBe('table_missing:user_turns');
  });

  it('a query that fails on one table leaves the other tables of the same database untouched', () => {
    const workspaceDir = createWorkspace();
    const db = openTrajectory(workspaceDir);
    try {
      // an observations table whose shape the query does not fit (schema drift)
      db.exec('DROP TABLE governance_observations');
      db.exec('CREATE TABLE governance_observations (id INTEGER PRIMARY KEY, host_kind TEXT, kind TEXT, observed_at TEXT)');
      db.prepare('INSERT INTO user_turns (session_id, turn_index, created_at) VALUES (?, ?, ?)').run('s1', 1, recent);
      db.prepare('INSERT INTO user_turns (session_id, turn_index, created_at) VALUES (?, ?, ?)').run('s1', 2, recent);
    } finally {
      db.close();
    }

    const result = computeIngestionFlowStatus(workspaceDir, NOW);
    expect(result.metrics.userTurns.openclaw).toEqual(known(2));
    expect(result.metrics.userTurns.codex).toMatchObject({ value: null, status: 'unavailable' });
    expect(result.metrics.userTurns.codex.reason).toContain('read_failed:governance_observations:');
    expect(result.metrics.userTurns.workbuddy).toEqual(result.metrics.userTurns.codex);
    expect(result.metrics.totalUserTurns).toMatchObject({ value: null, status: 'unavailable', knownLowerBound: 2 });
    expect(result.degradationReason).toContain('read_failed:governance_observations:');
    expect(result.degradationReason).not.toContain('user_turns');
  });

  it('a metric summed over two tables reports the readable part as a lower bound when the other table is missing', () => {
    const workspaceDir = createWorkspace();
    const db = openTrajectory(workspaceDir);
    try {
      db.exec('DROP TABLE signal_confirmations');
      insertAdmission(db, 'inbox_approved', recent);
      insertAdmission(db, 'inbox_dismissed', recent);
      insertAdmission(db, 'inbox_dismissed', recent);
    } finally {
      db.close();
    }

    const result = computeIngestionFlowStatus(workspaceDir, NOW);
    expect(result.metrics.approvedLast7d).toEqual(known(1));
    expect(result.metrics.dismissedLast7d).toEqual(notKnown('unavailable', 'table_missing:signal_confirmations', { knownLowerBound: 2, coverageStart: SINCE }));
    expect(result.metrics.acknowledgedLast7d).toEqual(notKnown('unavailable', 'table_missing:signal_confirmations', { knownLowerBound: 0, coverageStart: SINCE }));
    // The inbox reads this table too: its own source-missing degradation joins
    // the windowed metrics' reason instead of staying a confirmed zero.
    expect(result.metrics.activeInbox).toEqual(notKnown('unavailable', 'pain_inbox_source_missing:signal_confirmations', { knownLowerBound: 0 }));
    expect(result.degradationReason).toContain('table_missing:signal_confirmations');
    expect(result.degradationReason).toContain('pain_inbox_source_missing:signal_confirmations');
  });

  it('an inbox whose SOURCE TABLE is missing keeps the candidates of the source that remains as a lower bound', () => {
    const fresh = '2026-12-03T10:00:00.000Z';
    // The OpenClaw source rows are the ones the inbox reader shows in this
    // fixture (an authorized host is not part of what this case is about).
    // signal_confirmations is gone; the admissions source still holds two
    // candidates the Owner could confirm right now.
    const withoutConfirmations = createWorkspace();
    let db = openTrajectory(withoutConfirmations);
    try {
      db.exec('DROP TABLE signal_confirmations');
      // An inbox row the reader accepts: a string root session and a live (in-TTL) creation time.
      const insertCandidate = db.prepare(
        `INSERT INTO governance_signal_admissions
         (logical_observation_key, host_kind, root_session_id, signal_kind, decision, created_at, updated_at)
         VALUES (?, 'openclaw', 's-1', 'correction', 'inbox_candidate', ?, ?)`,
      );
      for (const id of ['c1', 'c2']) insertCandidate.run(`admission-${id}`, fresh, fresh);
    } finally {
      db.close();
    }
    let result = computeIngestionFlowStatus(withoutConfirmations, NOW);
    expect(result.metrics.activeInbox).toEqual(notKnown('unavailable', 'pain_inbox_source_missing:signal_confirmations', { knownLowerBound: 2 }));
    expect(result.hasConfirmableCandidates).toBe(true);

    // The mirror: admissions is gone; the confirmations source holds one.
    const withoutAdmissions = createWorkspace();
    db = openTrajectory(withoutAdmissions);
    try {
      db.exec('DROP TABLE governance_signal_admissions');
      db.prepare(`INSERT INTO signal_confirmations
        (id, session_id, user_turn_rowid, occurrence_id, excerpt, terms_json, suggested_type, status, attempts, created_at, resolved_at, resolution)
        VALUES ('q1', 's1', 1, 'o', 'x', '[]', 'correction', 'pending', 0, ?, NULL, 'inbox_candidate')`).run(fresh);
    } finally {
      db.close();
    }
    result = computeIngestionFlowStatus(withoutAdmissions, NOW);
    expect(result.metrics.activeInbox).toEqual(notKnown('unavailable', 'pain_inbox_source_missing:governance_signal_admissions', { knownLowerBound: 1 }));
    expect(result.hasConfirmableCandidates).toBe(true);
  });

  it('an inbox whose SOURCE TABLE is missing is unknown — the reader skips that source, so "no candidates" would be a guess', () => {
    const workspaceDir = createWorkspace();
    const db = openTrajectory(workspaceDir);
    try {
      db.exec('DROP TABLE governance_signal_admissions');
    } finally {
      db.close();
    }

    const result = computeIngestionFlowStatus(workspaceDir, NOW);
    // `listPainInboxItems` silently skips a source whose table is absent, so a
    // count over the remaining source alone is NOT "confirmed no activity"
    // (SPEC §7.1: a missing source must never read as zero). The remaining
    // source is empty: a lower bound of zero, and still no confirmed "none".
    expect(result.metrics.activeInbox).toEqual(notKnown('unavailable', 'pain_inbox_source_missing:governance_signal_admissions', { knownLowerBound: 0 }));
    expect(result.hasConfirmableCandidates).toBeNull();
    expect(result.degraded).toBe(true);
    expect(result.degradationReason).toContain('pain_inbox_source_missing:governance_signal_admissions');
  });
});
