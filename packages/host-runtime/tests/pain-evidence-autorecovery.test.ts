/**
 * SPEC-PD-PAIN-EVIDENCE-AUTORECOVERY-001 — patrol invariants:
 *  - classification derives completeness from existing data (three classes + negative);
 *  - retry budget persists across reads (worker-restart safe);
 *  - the pipeline-pain scan dedupes and windows correctly.
 */
import { describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  classifyPainEvidenceCompleteness,
  scanRecentPipelinePains,
  readRecoveryAttempts,
  writeRecoveryAttempt,
} from '../src/conversation-ingestion/pain-evidence-recovery-runner.js';

function makeTempDir(): string {
  return mkdtempSync(join(tmpdir(), 'pd-autorecovery-test-'));
}

function createTrajectoryDb(path: string): void {
  const db = new Database(path);
  db.exec(`CREATE TABLE user_turns (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, turn_index INTEGER NOT NULL, raw_text TEXT, blob_ref TEXT, raw_excerpt TEXT, correction_detected INTEGER NOT NULL DEFAULT 0, correction_cue TEXT, references_assistant_turn_id INTEGER, created_at TEXT NOT NULL)`);
  db.exec(`CREATE TABLE assistant_turns (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, run_id TEXT NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL, raw_text TEXT, sanitized_text TEXT NOT NULL, usage_json TEXT NOT NULL, empathy_signal_json TEXT NOT NULL, blob_ref TEXT, raw_excerpt TEXT, stop_reason TEXT, thinking_blocks_count INTEGER, created_at TEXT NOT NULL)`);
  db.exec(`CREATE TABLE tool_calls (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, tool_name TEXT, outcome TEXT, params_json TEXT, result_preview TEXT, created_at TEXT, tool_use_id TEXT, turn_id TEXT)`);
  db.exec(`CREATE TABLE pain_events (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, source TEXT, score REAL, canonical_pain_id TEXT, runtime_task_id TEXT, created_at TEXT NOT NULL)`);
  db.close();
}

describe('classifyPainEvidenceCompleteness', () => {
  it('detects empty skeleton rows as recoverable incompleteness', () => {
    const dir = makeTempDir();
    try {
      const dbPath = join(dir, 'trajectory.db');
      createTrajectoryDb(dbPath);
      const db = new Database(dbPath);
      db.prepare('INSERT INTO user_turns (session_id, turn_index, raw_text, created_at) VALUES (?, ?, ?, ?)').run('sess-1', 0, null, '2026-12-06T10:00:00Z');
      db.prepare('INSERT INTO tool_calls (session_id, tool_name, params_json, result_preview, created_at) VALUES (?, ?, ?, ?, ?)').run('sess-1', 'pd-recall__pd_submit_pain', '{}', 'pain-x receipt', '2026-12-06T11:00:00Z');
      db.close();
      const result = classifyPainEvidenceCompleteness({ trajectoryDbPath: dbPath, painId: 'pain-x', boundSessionId: 'cli' });
      expect(result.status).toBe('incomplete_empty_skeletons');
      if (result.status !== 'incomplete_empty_skeletons') return;
      expect(result.sessionId).toBe('sess-1');
      expect(result.emptyRows).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reports complete when all rows carry text, and unrecoverable when no anchor exists', () => {
    const dir = makeTempDir();
    try {
      const dbPath = join(dir, 'trajectory.db');
      createTrajectoryDb(dbPath);
      const db = new Database(dbPath);
      db.prepare('INSERT INTO user_turns (session_id, turn_index, raw_text, created_at) VALUES (?, ?, ?, ?)').run('sess-1', 0, 'real text', '2026-12-06T10:00:00Z');
      db.prepare('INSERT INTO tool_calls (session_id, tool_name, params_json, result_preview, created_at) VALUES (?, ?, ?, ?, ?)').run('sess-1', 'pd-recall__pd_submit_pain', '{}', 'pain-x receipt', '2026-12-06T11:00:00Z');
      db.close();
      const complete = classifyPainEvidenceCompleteness({ trajectoryDbPath: dbPath, painId: 'pain-x', boundSessionId: 'sess-1' });
      expect(complete.status).toBe('complete');
      const noAnchor = classifyPainEvidenceCompleteness({ trajectoryDbPath: dbPath, painId: 'pain-unknown', boundSessionId: 'cli' });
      expect(noAnchor.status).toBe('unrecoverable_no_correlation');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('recovery attempt budget persistence', () => {
  it('round-trips and survives re-reads (worker-restart safe)', () => {
    const dir = makeTempDir();
    try {
      mkdirSync(join(dir, '.state'), { recursive: true });
      expect(readRecoveryAttempts(dir)).toEqual({});
      writeRecoveryAttempt(dir, 'pain-1', { attempts: 1, lastAttemptAt: '2026-12-07T00:00:00Z', terminalReason: null });
      writeRecoveryAttempt(dir, 'pain-2', { attempts: 3, lastAttemptAt: '2026-12-07T01:00:00Z', terminalReason: 'recovery_budget_exhausted' });
      const read = readRecoveryAttempts(dir);
      expect(read['pain-1']?.attempts).toBe(1);
      expect(read['pain-1']?.terminalReason).toBeNull();
      expect(read['pain-2']?.attempts).toBe(3);
      expect(read['pain-2']?.terminalReason).toBe('recovery_budget_exhausted');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('scanRecentPipelinePains', () => {
  it('returns only submitted pipeline pains, deduped by canonical id', () => {
    const dir = makeTempDir();
    try {
      const dbPath = join(dir, 'trajectory.db');
      createTrajectoryDb(dbPath);
      const db = new Database(dbPath);
      const insert = db.prepare('INSERT INTO pain_events (session_id, source, score, canonical_pain_id, runtime_task_id, created_at) VALUES (?, ?, ?, ?, ?, ?)');
      // submitted into pipeline — included (twice, deduped)
      insert.run('sess-1', 'mcp', 40, 'pain-a', 'diagnosis_pain-a', new Date().toISOString());
      insert.run('sess-1', 'mcp', 40, 'pain-a', 'diagnosis_pain-a', new Date().toISOString());
      // never submitted (no runtime task) — excluded
      insert.run('sess-1', 'hook', 30, 'pain-b', null, new Date().toISOString());
      // no canonical id — excluded
      insert.run('sess-1', 'hook', 30, null, 'task-x', new Date().toISOString());
      // outside the window — excluded
      insert.run('sess-1', 'mcp', 40, 'pain-old', 'diagnosis_pain-old', '2020-01-01T00:00:00Z');
      db.close();
      const result = scanRecentPipelinePains(dbPath, 30);
      expect(result.length).toBe(1);
      expect(result[0]?.painId).toBe('pain-a');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('classifyPainEvidenceCompleteness — D1(b) missing turns', () => {
  it('detects turns that were never skeletoned when the transcript holds strictly more user messages', () => {
    const dir = makeTempDir();
    try {
      const dbPath = join(dir, 'trajectory.db');
      createTrajectoryDb(dbPath);
      const db = new Database(dbPath);
      // one COMPLETE local row, but transcript holds 3 user messages
      db.prepare('INSERT INTO user_turns (session_id, turn_index, raw_text, created_at) VALUES (?, ?, ?, ?)').run('sess-1', 0, 'real text', '2026-12-06T10:00:00Z');
      db.prepare('INSERT INTO tool_calls (session_id, tool_name, params_json, result_preview, created_at) VALUES (?, ?, ?, ?, ?)').run('sess-1', 'pd-recall__pd_submit_pain', '{}', 'pain-x receipt', '2026-12-06T11:00:00Z');
      db.close();
      const result = classifyPainEvidenceCompleteness({ trajectoryDbPath: dbPath, painId: 'pain-x', boundSessionId: 'sess-1', transcriptUserTurnCount: 3 });
      expect(result.status).toBe('incomplete_missing_turns');
      if (result.status !== 'incomplete_missing_turns') return;
      expect(result.localRows).toBe(1);
      expect(result.transcriptTurns).toBe(3);
      // probe unavailable (null) degrades to no-opinion, never to false completeness claims either way
      const noProbe = classifyPainEvidenceCompleteness({ trajectoryDbPath: dbPath, painId: 'pain-x', boundSessionId: 'sess-1', transcriptUserTurnCount: null });
      expect(noProbe.status).toBe('complete');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('backfillSessionTurns — never-skeletoned user turns (D1(b))', () => {
  it('inserts transcript user turns beyond the skeleton count as fresh rows, idempotently', async () => {
    const dir = makeTempDir();
    try {
      const dbPath = join(dir, 'trajectory.db');
      createTrajectoryDb(dbPath);
      const db = new Database(dbPath);
      db.prepare('INSERT INTO user_turns (session_id, turn_index, raw_text, created_at) VALUES (?, ?, ?, ?)').run('sess-1', 0, 'turn zero text', '2026-12-06T10:00:00Z');
      db.close();
      const { backfillSessionTurns } = await import('../src/conversation-ingestion/pain-evidence-backfill.js');
      const turns = [
        { role: 'user' as const, seq: 1, timestamp: '2026-12-06T10:00:00Z', text: 'turn zero text' },
        { role: 'user' as const, seq: 2, timestamp: '2026-12-06T10:05:00Z', text: 'never skeletoned turn' },
      ];
      const first = backfillSessionTurns({ trajectoryDbPath: dbPath, sessionId: 'sess-1', turns, nowIso: '2026-12-07T00:00:00Z' });
      expect(first.status).toBe('ok');
      if (first.status !== 'ok') return;
      expect(first.userTurnsInserted).toBe(1);
      const check = new Database(dbPath, { readonly: true });
      const rows = check.prepare('SELECT turn_index, raw_text FROM user_turns WHERE session_id = ? ORDER BY turn_index').all('sess-1') as { turn_index: number; raw_text: string }[];
      expect(rows.length).toBe(2);
      expect(rows[1]?.raw_text).toBe('never skeletoned turn');
      check.close();
      const second = backfillSessionTurns({ trajectoryDbPath: dbPath, sessionId: 'sess-1', turns, nowIso: '2026-12-07T01:00:00Z' });
      expect(second.status).toBe('ok');
      if (second.status !== 'ok') return;
      expect(second.userTurnsInserted).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
