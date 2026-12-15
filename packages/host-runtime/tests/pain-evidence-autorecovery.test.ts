/**
 * SPEC-PD-PAIN-EVIDENCE-AUTORECOVERY-001 — patrol invariants:
 *  - classification derives completeness from existing data (three classes + negative);
 *  - retry budget persists across reads (worker-restart safe);
 *  - the pipeline-pain scan dedupes and windows correctly.
 */
import { describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { existsSync, mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LockAcquisitionError } from '@principles/core/principle-tree-ledger';
import {
  classifyPainEvidenceCompleteness,
  scanRecentPipelinePains,
  readRecoveryAttempts,
  writeRecoveryAttempt,
} from '../src/conversation-ingestion/pain-evidence-recovery-runner.js';
import {
  classifyPainSessionAnchor,
  applyPainSessionReanchor,
} from '../src/conversation-ingestion/pain-evidence-backfill.js';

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

  it('sentinel capture rows are a recoverable incompleteness even when turns and payload binding are complete — and the class clears after re-anchoring', () => {
    const dir = makeTempDir();
    try {
      const dbPath = join(dir, 'trajectory.db');
      createTrajectoryDb(dbPath);
      const db = new Database(dbPath);
      db.prepare('INSERT INTO user_turns (session_id, turn_index, raw_text, created_at) VALUES (?, ?, ?, ?)').run('sess-1', 0, 'real text', '2026-12-06T10:00:00Z');
      db.prepare('INSERT INTO tool_calls (session_id, tool_name, params_json, result_preview, created_at) VALUES (?, ?, ?, ?, ?)').run('sess-1', 'pd-recall__pd_submit_pain', '{}', 'pain-x receipt', '2026-12-06T11:00:00Z');
      db.prepare('INSERT INTO pain_events (session_id, source, score, canonical_pain_id, runtime_task_id, created_at) VALUES (?, ?, ?, ?, ?, ?)').run('cli', 'mcp', 40, 'pain-x', 'diagnosis_pain-x', '2026-12-06T11:12:00Z');
      db.close();
      // payload binding already correct — before the fix this classified
      // 'complete' and the patrol skipped the pain forever
      const before = classifyPainEvidenceCompleteness({ trajectoryDbPath: dbPath, painId: 'pain-x', boundSessionId: 'sess-1' });
      expect(before.status).toBe('incomplete_sentinel_capture_rows');
      // after re-anchoring the class clears — the patrol loop terminates
      applyPainSessionReanchor(dbPath, 'pain-x', 'sess-1');
      const after = classifyPainEvidenceCompleteness({ trajectoryDbPath: dbPath, painId: 'pain-x', boundSessionId: 'sess-1' });
      expect(after.status).toBe('complete');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does NOT fire sentinel-rows incompleteness when the submit correlation is absent (no verified anchor target — recovery would refuse)', () => {
    const dir = makeTempDir();
    try {
      const dbPath = join(dir, 'trajectory.db');
      createTrajectoryDb(dbPath);
      const db = new Database(dbPath);
      db.prepare('INSERT INTO user_turns (session_id, turn_index, raw_text, created_at) VALUES (?, ?, ?, ?)').run('sess-1', 0, 'real text', '2026-12-06T10:00:00Z');
      // pain row exists but NO submit tool_call row — correlation impossible
      db.prepare('INSERT INTO pain_events (session_id, source, score, canonical_pain_id, runtime_task_id, created_at) VALUES (?, ?, ?, ?, ?, ?)').run('cli', 'mcp', 40, 'pain-x', 'diagnosis_pain-x', '2026-12-06T11:12:00Z');
      db.close();
      const result = classifyPainEvidenceCompleteness({ trajectoryDbPath: dbPath, painId: 'pain-x', boundSessionId: 'sess-1' });
      expect(result.status).toBe('complete');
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

  // Review finding (PR #3065, second pass): a durable reopen request belongs
  // to the recovery runner. The patrol's own bookkeeping must neither create
  // nor drop it; only a terminal verdict ends it.
  it('carries a pending reopen request over non-terminal bookkeeping and ends it with a terminal verdict', () => {
    const dir = makeTempDir();
    try {
      mkdirSync(join(dir, '.state'), { recursive: true });
      writeRecoveryAttempt(dir, 'pain-3', { attempts: 1, lastAttemptAt: '2026-12-07T00:00:00Z', terminalReason: null, reopenPending: true });
      expect(readRecoveryAttempts(dir)['pain-3']).toEqual({ attempts: 1, lastAttemptAt: '2026-12-07T00:00:00Z', terminalReason: null, reopenPending: true });

      // a transient refusal: the budget bookkeeping moves, the request stays
      writeRecoveryAttempt(dir, 'pain-3', { attempts: 2, lastAttemptAt: '2026-12-07T01:00:00Z', terminalReason: null });
      expect(readRecoveryAttempts(dir)['pain-3']).toEqual({ attempts: 2, lastAttemptAt: '2026-12-07T01:00:00Z', terminalReason: null, reopenPending: true });

      // a terminal verdict ends it — the Owner must look at this pain
      writeRecoveryAttempt(dir, 'pain-3', { attempts: 3, lastAttemptAt: '2026-12-07T02:00:00Z', terminalReason: 'recovery_budget_exhausted' });
      expect(readRecoveryAttempts(dir)['pain-3']).toEqual({ attempts: 3, lastAttemptAt: '2026-12-07T02:00:00Z', terminalReason: 'recovery_budget_exhausted' });

      // bookkeeping that never carried a request stays without one
      writeRecoveryAttempt(dir, 'pain-4', { attempts: 1, lastAttemptAt: '2026-12-07T00:00:00Z', terminalReason: null });
      expect(readRecoveryAttempts(dir)['pain-4']).toEqual({ attempts: 1, lastAttemptAt: '2026-12-07T00:00:00Z', terminalReason: null });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('drops a stored record whose reopen request is not a boolean', () => {
    const dir = makeTempDir();
    try {
      mkdirSync(join(dir, '.state'), { recursive: true });
      writeFileSync(join(dir, '.state', 'pain-evidence-recovery-attempts.json'), JSON.stringify({
        'pain-9': { attempts: 1, lastAttemptAt: '2026-12-07T00:00:00Z', terminalReason: null, reopenPending: 'yes' },
      }));
      expect(readRecoveryAttempts(dir)).toEqual({});
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // Review finding on PR #3065: the ledger is one JSON file that the patrol
  // and `pd pain recover-evidence --confirm` read-modify-replace from two
  // processes. Without mutual exclusion a reopen request written between the
  // patrol's read and its replace vanished with the older snapshot (37 to 39
  // of 60 written requests lost per run, reproduced with two real processes).
  // Every write now holds the cross-process lock for the whole read-modify-
  // write: while another process holds it, the write waits a bounded time,
  // then fails loud — it never writes past the lock.
  it('never writes past a ledger lock another process holds — it waits, fails loud, and leaves the ledger as the holder wrote it', () => {
    const dir = makeTempDir();
    try {
      mkdirSync(join(dir, '.state'), { recursive: true });
      const ledger = join(dir, '.state', 'pain-evidence-recovery-attempts.json');
      const lockPath = `${ledger}.lock`;
      // a reopen request the CLI left behind
      writeRecoveryAttempt(dir, 'pain-cli', { attempts: 0, lastAttemptAt: '2026-12-15T03:00:00Z', terminalReason: null, reopenPending: true });

      // another process holds the ledger lock: the lock file names a live holder
      writeFileSync(lockPath, String(process.pid));
      const startedAt = Date.now();
      expect(() => writeRecoveryAttempt(dir, 'pain-worker', { attempts: 1, lastAttemptAt: '2026-12-15T03:00:01Z', terminalReason: null }))
        .toThrow(LockAcquisitionError);
      expect(Date.now() - startedAt).toBeGreaterThan(1000);
      // the patrol's write did not happen, and the request is exactly as the CLI left it
      expect(readRecoveryAttempts(dir)).toEqual({
        'pain-cli': { attempts: 0, lastAttemptAt: '2026-12-15T03:00:00Z', terminalReason: null, reopenPending: true },
      });
      expect(existsSync(lockPath)).toBe(true);

      // the lock is gone: the same write goes through and keeps the request
      rmSync(lockPath);
      writeRecoveryAttempt(dir, 'pain-worker', { attempts: 1, lastAttemptAt: '2026-12-15T03:00:01Z', terminalReason: null });
      expect(readRecoveryAttempts(dir)).toEqual({
        'pain-cli': { attempts: 0, lastAttemptAt: '2026-12-15T03:00:00Z', terminalReason: null, reopenPending: true },
        'pain-worker': { attempts: 1, lastAttemptAt: '2026-12-15T03:00:01Z', terminalReason: null },
      });
      expect(existsSync(lockPath)).toBe(false);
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

describe('pain session re-anchoring (Owner decision 2026-12-08, option A)', () => {
  function insertPain(dbPath: string, painId: string, sessionId: string | null): void {
    const db = new Database(dbPath);
    db.prepare('INSERT INTO pain_events (session_id, source, score, canonical_pain_id, runtime_task_id, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(sessionId, 'mcp', 40, painId, `diagnosis_${painId}`, new Date().toISOString());
    db.close();
  }
  function readSessions(dbPath: string, painId: string): (string | null)[] {
    const db = new Database(dbPath, { readonly: true });
    const rows = db.prepare('SELECT session_id FROM pain_events WHERE canonical_pain_id = ?').all(painId) as { session_id: string | null }[];
    db.close();
    return rows.map((r) => r.session_id);
  }

  it('classifies sentinel rows as reanchorable, anchored rows as already_anchored, and real divergent rows as conflict', () => {
    const dir = makeTempDir();
    try {
      const dbPath = join(dir, 'trajectory.db');
      createTrajectoryDb(dbPath);
      insertPain(dbPath, 'pain-cli', 'cli');
      insertPain(dbPath, 'pain-unknown', 'unknown');
      insertPain(dbPath, 'pain-null', null);
      insertPain(dbPath, 'pain-real', 'sess-real');
      expect(classifyPainSessionAnchor(dbPath, 'pain-cli', 'sess-real')).toEqual({ status: 'reanchorable', sentinelRows: 1 });
      expect(classifyPainSessionAnchor(dbPath, 'pain-unknown', 'sess-real')).toEqual({ status: 'reanchorable', sentinelRows: 1 });
      expect(classifyPainSessionAnchor(dbPath, 'pain-null', 'sess-real')).toEqual({ status: 'reanchorable', sentinelRows: 1 });
      expect(classifyPainSessionAnchor(dbPath, 'pain-real', 'sess-real')).toEqual({ status: 'already_anchored' });
      const conflict = classifyPainSessionAnchor(dbPath, 'pain-real', 'sess-OTHER');
      expect(conflict.status).toBe('conflict_real_session');
      expect(classifyPainSessionAnchor(dbPath, 'pain-absent', 'sess-real').status).toBe('pain_row_not_found');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('apply re-anchors sentinel rows to the verified session, idempotently', () => {
    const dir = makeTempDir();
    try {
      const dbPath = join(dir, 'trajectory.db');
      createTrajectoryDb(dbPath);
      insertPain(dbPath, 'pain-x', 'cli');
      insertPain(dbPath, 'pain-x', 'cli');
      const applied = applyPainSessionReanchor(dbPath, 'pain-x', 'sess-548bde9a');
      expect(applied).toEqual({ status: 'reanchored', rowsUpdated: 2 });
      expect(readSessions(dbPath, 'pain-x')).toEqual(['sess-548bde9a', 'sess-548bde9a']);
      const second = applyPainSessionReanchor(dbPath, 'pain-x', 'sess-548bde9a');
      expect(second).toEqual({ status: 'reanchored', rowsUpdated: 0 });
      expect(classifyPainSessionAnchor(dbPath, 'pain-x', 'sess-548bde9a').status).toBe('already_anchored');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('the SQL guard never overwrites real capture provenance even when apply is called directly (mutation-proof)', () => {
    const dir = makeTempDir();
    try {
      const dbPath = join(dir, 'trajectory.db');
      createTrajectoryDb(dbPath);
      insertPain(dbPath, 'pain-real', 'sess-original');
      // Deliberately bypass the classifier — the UPDATE itself must refuse.
      const applied = applyPainSessionReanchor(dbPath, 'pain-real', 'sess-ATTACKER');
      expect(applied).toEqual({ status: 'reanchored', rowsUpdated: 0 });
      expect(readSessions(dbPath, 'pain-real')).toEqual(['sess-original']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('mixed sentinel + real-same-session rows: sentinel rows re-anchor, real row untouched', () => {
    const dir = makeTempDir();
    try {
      const dbPath = join(dir, 'trajectory.db');
      createTrajectoryDb(dbPath);
      insertPain(dbPath, 'pain-mixed', 'sess-real');
      insertPain(dbPath, 'pain-mixed', 'cli');
      expect(classifyPainSessionAnchor(dbPath, 'pain-mixed', 'sess-real')).toEqual({ status: 'reanchorable', sentinelRows: 1 });
      const applied = applyPainSessionReanchor(dbPath, 'pain-mixed', 'sess-real');
      expect(applied).toEqual({ status: 'reanchored', rowsUpdated: 1 });
      expect(readSessions(dbPath, 'pain-mixed').sort()).toEqual(['sess-real', 'sess-real']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
