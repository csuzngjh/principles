/**
 * SPEC-PD-PAIN-EVIDENCE-RECOVERY-001 — key invariants of the transcript
 * reader and the backfill writer:
 *  - plain + zstd-compressed rows decode; undecodable rows are counted, never fatal;
 *  - backfill fills ONLY empty skeleton rows, never touches existing text;
 *  - backfill is idempotent (a second run fills nothing);
 *  - correlation uses PD's own tool_calls rows and ignores the 'cli' sentinel.
 */
import { describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { zstdCompressSync } from 'node:zlib';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readOpenclawTranscriptTurns, countOpenclawTranscriptUserTurns } from '../src/conversation-ingestion/openclaw-transcript-reader.js';
import type { RecoveredTranscriptTurn } from '../src/conversation-ingestion/openclaw-transcript-reader.js';
import { correlatePainSubmission, backfillSessionTurns, readPainCaptureBinding } from '../src/conversation-ingestion/pain-evidence-backfill.js';
import { runPainEvidenceRecovery, classifyPainEvidenceCompleteness, readRecoveryAttempts, writeRecoveryAttempt } from '../src/conversation-ingestion/pain-evidence-recovery-runner.js';
import { createRuntimeStateHandle, parsePainIngressV1Payload, checkIngressTopLevelConsistency } from '@principles/core/runtime';

function makeTempDir(): string {
  return mkdtempSync(join(tmpdir(), 'pd-recovery-test-'));
}

/** A turn in the shape the transcript reader returns (uncapped). */
function turn(role: 'user' | 'assistant', seq: number, timestamp: string, text: string, runId: string | null = null): RecoveredTranscriptTurn {
  return { role, seq, timestamp, text, runId };
}

function userEvent(text: string, ts: string): string {
  return JSON.stringify({ type: 'message', timestamp: ts, message: { role: 'user', content: text } });
}

/** An assistant message event. The real host stamps the run it belongs to as
 *  `message.__openclaw.runId`; events older than that field have none. */
function assistantEvent(text: string, ts: string, runId?: string): string {
  return JSON.stringify({
    type: 'message',
    timestamp: ts,
    message: { role: 'assistant', content: [{ type: 'text', text }], ...(runId !== undefined ? { __openclaw: { runId } } : {}) },
  });
}

function createTranscriptDb(path: string): void {
  const db = new Database(path);
  db.exec(`CREATE TABLE transcript_events (
    session_id TEXT, seq INTEGER, event_json TEXT, event_zstd BLOB,
    event_utf8_bytes INTEGER, message_role TEXT, created_at TEXT)`);
  const insert = db.prepare('INSERT INTO transcript_events (session_id, seq, event_json, event_zstd, message_role) VALUES (?, ?, ?, ?, ?)');
  insert.run('sess-1', 1, userEvent('original task text', '2026-12-06T10:00:00Z'), null, 'user');
  insert.run('sess-1', 2, assistantEvent('assistant reply', '2026-12-06T10:01:00Z'), null, 'assistant');
  // zstd-compressed row
  insert.run('sess-1', 3, null, zstdCompressSync(Buffer.from(userEvent('compressed user follow-up', '2026-12-06T10:02:00Z'), 'utf8')), 'user');
  // undecodable row — counted, not fatal
  insert.run('sess-1', 4, 'not-json{{{', null, 'user');
  // tool results are invisible — skipped
  insert.run('sess-1', 5, JSON.stringify({ type: 'message', message: { role: 'toolResult', content: 'x' } }), null, 'toolResult');
  db.close();
}

function createTrajectoryDb(path: string): void {
  const db = new Database(path);
  db.exec(`CREATE TABLE user_turns (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, turn_index INTEGER NOT NULL, raw_text TEXT, blob_ref TEXT, raw_excerpt TEXT, correction_detected INTEGER NOT NULL DEFAULT 0, correction_cue TEXT, references_assistant_turn_id INTEGER, created_at TEXT NOT NULL)`);
  db.exec(`CREATE TABLE assistant_turns (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, run_id TEXT NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL, raw_text TEXT, sanitized_text TEXT NOT NULL, usage_json TEXT NOT NULL, empathy_signal_json TEXT NOT NULL, blob_ref TEXT, raw_excerpt TEXT, stop_reason TEXT, thinking_blocks_count INTEGER, created_at TEXT NOT NULL)`);
  db.exec(`CREATE TABLE tool_calls (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, tool_name TEXT, outcome TEXT, params_json TEXT, result_preview TEXT, created_at TEXT, tool_use_id TEXT, turn_id TEXT)`);
  db.close();
}

/** A host store holding exactly the given (role, text, timestamp[, run id]) events of one session. */
function makeTranscriptStoreWith(dir: string, events: readonly [role: 'user' | 'assistant', text: string, timestamp: string, runId?: string][]): string {
  const dbPath = join(dir, `transcript-${events.length}-${events[0]?.[1].length}.db`);
  const db = new Database(dbPath);
  db.exec(`CREATE TABLE transcript_events (
    session_id TEXT, seq INTEGER, event_json TEXT, event_zstd BLOB,
    event_utf8_bytes INTEGER, message_role TEXT, created_at TEXT)`);
  const insert = db.prepare('INSERT INTO transcript_events (session_id, seq, event_json, event_zstd, message_role) VALUES (?, ?, ?, ?, ?)');
  events.forEach(([role, text, timestamp, runId], index) => {
    insert.run('sess-1', index + 1, role === 'user' ? userEvent(text, timestamp) : assistantEvent(text, timestamp, runId), null, role);
  });
  db.close();
  return dbPath;
}

describe('readOpenclawTranscriptTurns', () => {
  it('decodes plain and zstd rows, counts undecodable rows without failing', () => {
    const dir = makeTempDir();
    try {
      const dbPath = join(dir, 'agent.sqlite');
      createTranscriptDb(dbPath);
      const result = readOpenclawTranscriptTurns({ agentDbPath: dbPath, sessionId: 'sess-1' });
      expect(result.status).toBe('ok');
      if (result.status !== 'ok') return;
      expect(result.turns.map((t) => t.text)).toEqual(['original task text', 'assistant reply', 'compressed user follow-up']);
      expect(result.turns[0]?.timestamp).toBe('2026-12-06T10:00:00Z');
      expect(result.skippedRows).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reports session_not_found for unknown sessions and db_unreadable for missing files — never throws', () => {
    const dir = makeTempDir();
    try {
      const dbPath = join(dir, 'agent.sqlite');
      createTranscriptDb(dbPath);
      expect(readOpenclawTranscriptTurns({ agentDbPath: dbPath, sessionId: 'nope' }).status).toBe('session_not_found');
      expect(readOpenclawTranscriptTurns({ agentDbPath: join(dir, 'missing.sqlite'), sessionId: 'sess-1' }).status).toBe('db_unreadable');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // Review of PR #3065: COUNT(*) answers 0 for a session a store has never
  // seen. With several agent stores the probe stopped at the first readable
  // one, a session living in a later store counted as 0, and its missing
  // turns never reached recovery.
  it('counts the store that holds the session, and says "not here" for a store that has never seen it', () => {
    const dir = makeTempDir();
    try {
      const withSession = makeTranscriptStoreWith(dir, [
        ['user', 'owner turn', '2026-12-06T10:00:00Z'],
        ['assistant', 'assistant reply', '2026-12-06T10:01:00Z'],
        ['user', 'follow-up', '2026-12-06T10:02:00Z'],
      ]);
      expect(countOpenclawTranscriptUserTurns(withSession, 'sess-1')).toBe(2);
      expect(countOpenclawTranscriptUserTurns(withSession, 'never-seen')).toBeNull();
      // a session the store holds without a single Owner turn does count as zero
      const assistantsOnly = makeTranscriptStoreWith(dir, [['assistant', 'reply', '2026-12-06T10:01:00Z']]);
      expect(countOpenclawTranscriptUserTurns(assistantsOnly, 'sess-1')).toBe(0);
      expect(countOpenclawTranscriptUserTurns(join(dir, 'missing.sqlite'), 'sess-1')).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('admits every user turn of a long session even when assistant rows exceed the row window (Owner turns first, transcript order kept)', () => {
    const dir = makeTempDir();
    try {
      const dbPath = join(dir, 'agent.sqlite');
      const db = new Database(dbPath);
      db.exec(`CREATE TABLE transcript_events (
        session_id TEXT, seq INTEGER, event_json TEXT, event_zstd BLOB,
        event_utf8_bytes INTEGER, message_role TEXT, created_at TEXT)`);
      const insert = db.prepare('INSERT INTO transcript_events (session_id, seq, event_json, event_zstd, message_role) VALUES (?, ?, ?, ?, ?)');
      // 12 assistant rows interleaved with 12 user rows; the window admits 10 per role.
      for (let i = 0; i < 12; i += 1) {
        insert.run('sess-long', i * 2 + 2, assistantEvent(`assistant ${i}`, '2026-12-06T10:00:00Z'), null, 'assistant');
        insert.run('sess-long', i * 2 + 3, userEvent(`owner ${i}`, '2026-12-06T10:00:30Z'), null, 'user');
      }
      db.close();

      const result = readOpenclawTranscriptTurns({ agentDbPath: dbPath, sessionId: 'sess-long', maxRows: 10 });

      expect(result.status).toBe('ok');
      if (result.status !== 'ok') return;
      expect(result.turns.filter((t) => t.role === 'user').map((t) => t.text))
        .toEqual(Array.from({ length: 10 }, (_, i) => `owner ${i}`));
      expect(result.turns.filter((t) => t.role === 'assistant')).toHaveLength(10);
      expect(result.truncated).toBe(true);
      const seqs = result.turns.map((t) => t.seq);
      expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // Production schema (read off the real OpenClaw store, 2026-12-14):
  // `created_at` is INTEGER epoch milliseconds and `message_role` is NULL for
  // non-message rows. A row-shape guard written from a TEXT/NULL fixture refused
  // every real row and made the whole store read as unreadable.
  it('reads a store with the real OpenClaw column types — INTEGER created_at and NULL message_role rows', () => {
    const dir = makeTempDir();
    try {
      const dbPath = join(dir, 'agent.sqlite');
      const db = new Database(dbPath);
      db.exec(`CREATE TABLE transcript_events (
        session_id TEXT NOT NULL, seq INTEGER NOT NULL, event_json TEXT, created_at INTEGER NOT NULL, event_zstd BLOB,
        message_role TEXT)`);
      const insert = db.prepare('INSERT INTO transcript_events (session_id, seq, event_json, created_at, event_zstd, message_role) VALUES (?, ?, ?, ?, ?, ?)');
      const epoch = Date.parse('2026-12-06T10:00:00Z');
      insert.run('sess-real', 1, JSON.stringify({ type: 'message', timestamp: '2026-12-06T10:00:00Z', message: { role: 'user', content: 'owner turn' } }), epoch, null, 'user');
      insert.run('sess-real', 2, null, epoch + 1000, zstdCompressSync(Buffer.from(assistantEvent('assistant reply', '2026-12-06T10:00:01Z'), 'utf8')), 'assistant');
      // a non-message row (tool result, custom event): its role is NULL and it is not a turn
      insert.run('sess-real', 3, JSON.stringify({ type: 'custom', customType: 'exec-notification' }), epoch + 2000, null, null);
      db.close();

      const result = readOpenclawTranscriptTurns({ agentDbPath: dbPath, sessionId: 'sess-real' });

      expect(result.status).toBe('ok');
      if (result.status !== 'ok') return;
      expect(result.turns.map((t) => [t.role, t.text])).toEqual([['user', 'owner turn'], ['assistant', 'assistant reply']]);
      expect(result.skippedRows).toBe(0);
      expect(result.truncated).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses loudly — never drops — a session with a row whose stored value has an unexpected type', () => {
    const dir = makeTempDir();
    try {
      const dbPath = join(dir, 'agent.sqlite');
      const db = new Database(dbPath);
      db.exec(`CREATE TABLE transcript_events (
        session_id TEXT, seq INTEGER, event_json TEXT, event_zstd BLOB,
        event_utf8_bytes INTEGER, message_role TEXT, created_at INTEGER)`);
      // SQLite column affinity still accepts a text value in an INTEGER column
      db.prepare('INSERT INTO transcript_events (session_id, seq, event_json, message_role, created_at) VALUES (?, ?, ?, ?, ?)')
        .run('sess-odd', 'not-a-seq', userEvent('owner turn', '2026-12-06T10:00:00Z'), 'user', 1797147694705);
      db.close();

      expect(readOpenclawTranscriptTurns({ agentDbPath: dbPath, sessionId: 'sess-odd' }))
        .toEqual({ status: 'db_unreadable', reason: expect.stringContaining('unexpected shape') });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // The real store stamps every assistant message event with the run it
  // belongs to (`message.__openclaw.runId` — the id live capture stores as
  // `assistant_turns.run_id`); events the host wrote before it kept that field
  // carry none. The value is untrusted: anything but a usable string is "no
  // identity".
  it('carries the host run identity of an assistant event, and none for an event without a usable one', () => {
    const dir = makeTempDir();
    try {
      const store = makeTranscriptStoreWith(dir, [
        ['user', 'owner turn', '2026-12-06T10:00:00Z'],
        ['assistant', 'reply of run a', '2026-12-06T10:00:01Z', 'run-a'],
        ['assistant', 'written before the host kept a run id', '2026-12-06T10:00:02Z'],
      ]);
      const db = new Database(store);
      const insert = db.prepare('INSERT INTO transcript_events (session_id, seq, event_json, event_zstd, message_role) VALUES (?, ?, ?, ?, ?)');
      const withRunId = (seq: number, runId: unknown): void => {
        insert.run('sess-1', seq, JSON.stringify({ type: 'message', timestamp: '2026-12-06T10:00:03Z', message: { role: 'assistant', content: 'reply', __openclaw: { runId } } }), null, 'assistant');
      };
      withRunId(4, 42);
      withRunId(5, '');
      withRunId(6, 'unknown'); // live capture's fallback spelling is not an identity
      insert.run('sess-1', 7, JSON.stringify({ type: 'message', message: { role: 'assistant', content: 'reply', __openclaw: 'run-b' } }), null, 'assistant');
      db.close();

      const result = readOpenclawTranscriptTurns({ agentDbPath: store, sessionId: 'sess-1' });
      if (result.status !== 'ok') throw new Error(`store unreadable: ${result.status}`);
      expect(result.turns.map((t) => t.runId)).toEqual([null, 'run-a', null, null, null, null, null]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // Review of PR #3065: a message event without a `timestamp` of its own read
  // as "no time" although the row carries one — epoch milliseconds in the
  // real store. The backfill then stamped the recovered turn with the recovery
  // time, and a reader that orders a session by event time presented it after
  // the turns that followed it.
  it('carries the row time — epoch milliseconds — of an event that has no timestamp of its own', () => {
    const dir = makeTempDir();
    try {
      const dbPath = join(dir, 'agent.sqlite');
      const db = new Database(dbPath);
      db.exec(`CREATE TABLE transcript_events (
        session_id TEXT NOT NULL, seq INTEGER NOT NULL, event_json TEXT, created_at INTEGER NOT NULL, event_zstd BLOB, message_role TEXT)`);
      const insert = db.prepare('INSERT INTO transcript_events (session_id, seq, event_json, created_at, event_zstd, message_role) VALUES (?, ?, ?, ?, ?, ?)');
      const epoch = Date.parse('2026-12-06T10:00:00Z');
      // no timestamp inside the event: the row time is all there is
      insert.run('sess-ts', 1, JSON.stringify({ type: 'message', message: { role: 'user', content: 'first turn' } }), epoch, null, 'user');
      insert.run('sess-ts', 2, JSON.stringify({ type: 'message', message: { role: 'user', content: 'second turn' } }), epoch + 61_000, null, 'user');
      // the event's own timestamp wins over the row time
      insert.run('sess-ts', 3, JSON.stringify({ type: 'message', timestamp: '2026-12-06T10:05:00.000Z', message: { role: 'user', content: 'third turn' } }), epoch + 120_000, null, 'user');
      // a row time that is no real recording time yields no time rather than a wrong one
      insert.run('sess-ts', 4, JSON.stringify({ type: 'message', message: { role: 'user', content: 'fourth turn' } }), 0, null, 'user');
      db.close();

      const result = readOpenclawTranscriptTurns({ agentDbPath: dbPath, sessionId: 'sess-ts' });
      if (result.status !== 'ok') throw new Error(`store unreadable: ${result.status}`);
      expect(result.turns.map((t) => t.timestamp)).toEqual([
        '2026-12-06T10:00:00.000Z', '2026-12-06T10:01:01.000Z', '2026-12-06T10:05:00.000Z', null,
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // Review finding (PR #3065, second pass): live capture inlines a message of
  // up to 16 KiB while the reader capped a turn at 8000 characters, so a
  // captured message between the two limits reached the reconciliation as a
  // prefix of the copy PD held. The cap now sits one character past the inline
  // limit: every message live capture could have inlined is read in full, and
  // a capped copy is longer than any inlined message can be — which makes text
  // equality full-text identity.
  it('returns every message live capture could have inlined in full, and caps a longer one one character past the inline limit', () => {
    const dir = makeTempDir();
    try {
      const inlined = 'x'.repeat(12_000);
      const blobbed = 'y'.repeat(20_000);
      const store = makeTranscriptStoreWith(dir, [
        ['user', inlined, '2026-12-06T10:00:00Z'],
        ['user', blobbed, '2026-12-06T10:05:00Z'],
      ]);
      const result = readOpenclawTranscriptTurns({ agentDbPath: store, sessionId: 'sess-1' });
      if (result.status !== 'ok') throw new Error(`store unreadable: ${result.status}`);
      expect(result.turns[0]?.text).toBe(inlined);
      expect(result.turns[1]?.text).toHaveLength(16 * 1024 + 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('correlatePainSubmission', () => {
  it('finds the submit row by pain id and ignores cli-sentinel sessions', () => {
    const dir = makeTempDir();
    try {
      const dbPath = join(dir, 'trajectory.db');
      createTrajectoryDb(dbPath);
      const db = new Database(dbPath);
      db.prepare('INSERT INTO tool_calls (session_id, tool_name, outcome, params_json, result_preview, created_at, tool_use_id, turn_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run('cli', 'pd-recall__pd_submit_pain', 'success', '{"painId":"pain-1"}', null, '2026-12-06T11:00:00Z', 'tu-1', 'turn-1');
      db.prepare('INSERT INTO tool_calls (session_id, tool_name, outcome, params_json, result_preview, created_at, tool_use_id, turn_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run('real-session', 'pd-recall__pd_submit_pain', 'success', '{}', 'pain-1 receipt', '2026-12-06T11:01:00Z', 'tu-2', 'turn-2');
      db.close();
      const result = correlatePainSubmission(dbPath, 'pain-1');
      expect(result.status).toBe('ok');
      if (result.status !== 'ok') return;
      expect(result.sessionId).toBe('real-session');
      expect(result.turnId).toBe('turn-2');
      expect(correlatePainSubmission(dbPath, 'unknown-pain').status).toBe('not_found');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('backfillSessionTurns', () => {
  it('fills only empty skeleton rows, never touches existing text, inserts assistant rows, and is idempotent', () => {
    const dir = makeTempDir();
    try {
      const dbPath = join(dir, 'trajectory.db');
      createTrajectoryDb(dbPath);
      const db = new Database(dbPath);
      const insertUser = db.prepare('INSERT INTO user_turns (session_id, turn_index, raw_text, created_at) VALUES (?, ?, ?, ?)');
      insertUser.run('sess-1', 0, null, '2026-12-06T10:00:00Z');   // skeleton — fillable
      insertUser.run('sess-1', 1, 'ALREADY CAPTURED', '2026-12-06T10:02:00Z'); // existing text — untouchable
      db.close();

      const turns = [
        turn('user', 1, '2026-12-06T10:00:00Z', 'first user text'),
        turn('assistant', 2, '2026-12-06T10:01:00Z', 'assistant text'),
        turn('user', 3, '2026-12-06T10:02:00Z', 'second user text'),
      ];
      const first = backfillSessionTurns({ trajectoryDbPath: dbPath, sessionId: 'sess-1', turns, nowIso: '2026-12-07T00:00:00Z' });
      expect(first.status).toBe('ok');
      if (first.status !== 'ok') return;
      expect(first.userTurnsFilled).toBe(1);
      expect(first.assistantTurnsInserted).toBe(1);

      const check = new Database(dbPath, { readonly: true });
      const rows = check.prepare('SELECT raw_text FROM user_turns WHERE session_id = ? ORDER BY turn_index').all('sess-1') as { raw_text: string | null }[];
      // row 0 filled with the FIRST transcript user turn; row 1 untouched
      expect(rows[0]?.raw_text).toBe('first user text');
      expect(rows[1]?.raw_text).toBe('ALREADY CAPTURED');
      const assistants = check.prepare('SELECT run_id, sanitized_text, created_at FROM assistant_turns WHERE session_id = ?').all('sess-1') as { run_id: string; sanitized_text: string; created_at: string }[];
      expect(assistants.length).toBe(1);
      expect(assistants[0]?.run_id).toBe('pd-backfill');
      expect(assistants[0]?.created_at).toBe('2026-12-06T10:01:00Z');
      check.close();

      // idempotent: second run fills nothing
      const second = backfillSessionTurns({ trajectoryDbPath: dbPath, sessionId: 'sess-1', turns, nowIso: '2026-12-07T01:00:00Z' });
      expect(second.status).toBe('ok');
      if (second.status !== 'ok') return;
      expect(second.userTurnsFilled).toBe(0);
      expect(second.assistantTurnsInserted).toBe(0);
      expect(second.assistantTurnsAlreadyPresent).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('aligns empty skeletons positionally when earlier turns already have text, and stays idempotent for timestamp-less assistant turns', () => {
    const dir = makeTempDir();
    try {
      const dbPath = join(dir, 'trajectory.db');
      createTrajectoryDb(dbPath);
      const db = new Database(dbPath);
      const insertUser = db.prepare('INSERT INTO user_turns (session_id, turn_index, raw_text, created_at) VALUES (?, ?, ?, ?)');
      insertUser.run('sess-align', 0, 'ALREADY CAPTURED FIRST', '2026-12-06T10:00:00Z');
      insertUser.run('sess-align', 1, null, '2026-12-06T10:02:00Z'); // second turn skeleton
      db.close();

      const turns = [
        turn('user', 1, '2026-12-06T10:00:00Z', 'first user text'),
        turn('assistant', 2, null, 'timestamp-less assistant reply'),
        turn('user', 3, '2026-12-06T10:02:00Z', 'second user text'),
      ];
      const first = backfillSessionTurns({ trajectoryDbPath: dbPath, sessionId: 'sess-align', turns, nowIso: '2026-12-07T00:00:00Z' });
      expect(first.status).toBe('ok');
      if (first.status !== 'ok') return;
      expect(first.userTurnsFilled).toBe(1);
      expect(first.userTurnsAlreadyPresent).toBe(1);
      expect(first.assistantTurnsInserted).toBe(1);

      const check = new Database(dbPath, { readonly: true });
      const rows = check.prepare('SELECT raw_text FROM user_turns WHERE session_id = ? ORDER BY turn_index').all('sess-align') as { raw_text: string | null }[];
      expect(rows[0]?.raw_text).toBe('ALREADY CAPTURED FIRST');
      // Must receive the SECOND transcript user turn, not the first
      expect(rows[1]?.raw_text).toBe('second user text');
      check.close();

      // Re-run with a different nowIso: timestamp-less assistant turn must not duplicate
      const second = backfillSessionTurns({ trajectoryDbPath: dbPath, sessionId: 'sess-align', turns, nowIso: '2026-12-07T02:00:00Z' });
      expect(second.status).toBe('ok');
      if (second.status !== 'ok') return;
      expect(second.userTurnsFilled).toBe(0);
      expect(second.assistantTurnsInserted).toBe(0);
      expect(second.assistantTurnsAlreadyPresent).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // Real workspace 2026-12-14: 24 of 34 Owner turns captured, 4 Owner messages
  // missing in the MIDDLE of the session. Appending only the turns beyond the
  // local row count never reached them, and the local count stayed short of the
  // host count forever — the patrol ended in a false terminal verdict.
  it('recovers an Owner turn missed in the middle of a session and a message the host recorded twice', () => {
    const dir = makeTempDir();
    try {
      const dbPath = join(dir, 'trajectory.db');
      createTrajectoryDb(dbPath);
      const db = new Database(dbPath);
      const insertUser = db.prepare('INSERT INTO user_turns (session_id, turn_index, raw_text, created_at) VALUES (?, ?, ?, ?)');
      insertUser.run('sess-gap', 0, 'first owner turn', '2026-12-13T07:00:00Z');
      insertUser.run('sess-gap', 1, 'already restarted', '2026-12-13T10:28:17Z');
      insertUser.run('sess-gap', 2, 'third owner turn', '2026-12-13T11:00:00Z');
      db.close();

      const turns = [
        turn('user', 1, '2026-12-13T07:00:00Z', 'first owner turn'),
        turn('user', 2, '2026-12-13T07:58:04Z', 'NEVER CAPTURED: open the cloud page'),
        turn('user', 3, '2026-12-13T10:28:17Z', 'already restarted'),
        turn('user', 4, '2026-12-13T11:00:00Z', 'third owner turn'),
        turn('user', 5, '2026-12-13T11:44:53Z', 'already restarted'),
      ];
      const first = backfillSessionTurns({ trajectoryDbPath: dbPath, sessionId: 'sess-gap', turns, nowIso: '2026-12-14T00:00:00Z' });
      expect(first).toEqual(expect.objectContaining({ status: 'ok', userTurnsFilled: 0, userTurnsInserted: 2 }));

      const check = new Database(dbPath, { readonly: true });
      const rows = check.prepare('SELECT raw_text, created_at FROM user_turns WHERE session_id = ? ORDER BY turn_index').all('sess-gap') as { raw_text: string | null; created_at: string }[];
      check.close();
      // captured rows are never touched; the gap turn and the second copy of
      // the repeated message arrive as new rows with their ORIGINAL timestamps
      expect(rows.map((row) => row.raw_text)).toEqual([
        'first owner turn', 'already restarted', 'third owner turn',
        'NEVER CAPTURED: open the cloud page', 'already restarted',
      ]);
      expect(rows[3]?.created_at).toBe('2026-12-13T07:58:04Z');
      expect(rows[4]?.created_at).toBe('2026-12-13T11:44:53Z');

      // the local count now equals the host count — the completeness classifier converges
      const second = backfillSessionTurns({ trajectoryDbPath: dbPath, sessionId: 'sess-gap', turns, nowIso: '2026-12-14T01:00:00Z' });
      expect(second).toEqual(expect.objectContaining({ status: 'ok', userTurnsFilled: 0, userTurnsInserted: 0 }));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // Review of PR #3065: with host events that carry no timestamp of their own
  // (the row time is all there is), a recovered mid-session turn was stamped
  // with the recovery time and a reader ordering by event time presented it
  // after the turns that followed it: A → C → B instead of A → B → C.
  it('inserts a mid-session turn that has no in-event timestamp at its host time, where a reader orders by event time', () => {
    const dir = makeTempDir();
    try {
      const dbPath = join(dir, 'trajectory.db');
      createTrajectoryDb(dbPath);
      const local = new Database(dbPath);
      const insertUser = local.prepare('INSERT INTO user_turns (session_id, turn_index, raw_text, created_at) VALUES (?, ?, ?, ?)');
      insertUser.run('sess-order', 0, 'A: the original request', '2026-12-13T07:00:00.500Z');
      insertUser.run('sess-order', 1, 'C: a later request', '2026-12-13T07:10:00.750Z');
      local.close();

      // the host store in its real shape: INTEGER row times, no timestamp inside the events
      const hostPath = join(dir, 'agent.sqlite');
      const host = new Database(hostPath);
      host.exec(`CREATE TABLE transcript_events (
        session_id TEXT NOT NULL, seq INTEGER NOT NULL, event_json TEXT, created_at INTEGER NOT NULL, event_zstd BLOB, message_role TEXT)`);
      const insertHost = host.prepare('INSERT INTO transcript_events (session_id, seq, event_json, created_at, event_zstd, message_role) VALUES (?, ?, ?, ?, ?, ?)');
      const userRow = (seq: number, text: string, iso: string): void => {
        insertHost.run('sess-order', seq, JSON.stringify({ type: 'message', message: { role: 'user', content: text } }), Date.parse(iso), null, 'user');
      };
      userRow(1, 'A: the original request', '2026-12-13T07:00:00.500Z');
      userRow(2, 'B: the correction live capture missed', '2026-12-13T07:05:00.250Z');
      userRow(3, 'C: a later request', '2026-12-13T07:10:00.750Z');
      host.close();

      const read = readOpenclawTranscriptTurns({ agentDbPath: hostPath, sessionId: 'sess-order' });
      if (read.status !== 'ok') throw new Error(`store unreadable: ${read.status}`);
      expect(backfillSessionTurns({ trajectoryDbPath: dbPath, sessionId: 'sess-order', turns: read.turns, nowIso: '2026-12-15T03:00:00.000Z' }))
        .toEqual(expect.objectContaining({ status: 'ok', userTurnsInserted: 1 }));

      const check = new Database(dbPath, { readonly: true });
      const byTime = check.prepare('SELECT raw_text FROM user_turns WHERE session_id = ? ORDER BY created_at ASC').all('sess-order') as { raw_text: string | null }[];
      check.close();
      // A → B → C, the order the Owner spoke in
      expect(byTime.map((row) => row.raw_text)).toEqual([
        'A: the original request', 'B: the correction live capture missed', 'C: a later request',
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // Real workspace 2026-12-14: 319 of 320 host chunks were already contained in
  // the 27 full-text replies live capture stored. Exact-text identity inserted
  // all of them again and reported "new material" for a fully captured session.
  // A chunk of a captured run is present inside the reply of its own run.
  it('treats an assistant chunk already contained in the captured reply of its own run as present, not as new evidence', () => {
    const dir = makeTempDir();
    try {
      const dbPath = join(dir, 'trajectory.db');
      createTrajectoryDb(dbPath);
      const db = new Database(dbPath);
      db.prepare(`INSERT INTO assistant_turns (session_id, run_id, provider, model, raw_text, sanitized_text, usage_json, empathy_signal_json, created_at)
        VALUES ('sess-chunk', 'run-1', 'openrouter', 'm', ?, ?, '{}', '{}', '2026-12-13T07:00:19Z')`)
        .run('Checking the extension list first. The evidence chain is closed: both extensions request broad permissions.',
          'Checking the extension list first. The evidence chain is closed: both extensions request broad permissions.');
      db.close();

      const turns = [
        turn('assistant', 10, '2026-12-13T07:00:10Z', 'Checking the extension list first.', 'run-1'),
        turn('assistant', 11, '2026-12-13T07:00:11Z', 'The evidence chain is closed: both extensions request broad permissions.', 'run-1'),
        turn('assistant', 12, '2026-12-13T07:00:12Z', 'This chunk was never captured anywhere in the local store.', 'run-9'),
      ];
      const result = backfillSessionTurns({ trajectoryDbPath: dbPath, sessionId: 'sess-chunk', turns, nowIso: '2026-12-14T00:00:00Z' });
      expect(result).toEqual(expect.objectContaining({ status: 'ok', assistantTurnsInserted: 1, assistantTurnsAlreadyPresent: 2 }));
      expect(result.status === 'ok' ? result.witnesses.map((witness) => witness.seq) : []).toEqual([12]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // Review finding (PR #3065, second pass): containment by text alone cannot
  // tell a chunk of a captured run from an independent reply that repeats
  // earlier text. The host run id is the proof — only a reply of the chunk's
  // OWN run may vouch, and it may for a chunk of any length; a chunk without
  // a run identity has exact-text identity only.
  it('never contains a chunk by text when the host recorded no run identity for it', () => {
    const dir = makeTempDir();
    try {
      const dbPath = join(dir, 'trajectory.db');
      createTrajectoryDb(dbPath);
      const db = new Database(dbPath);
      db.prepare(`INSERT INTO assistant_turns (session_id, run_id, provider, model, raw_text, sanitized_text, usage_json, empathy_signal_json, created_at)
        VALUES ('sess-tiny', 'run-1', 'zai', 'm', ?, ?, '{}', '{}', '2026-12-13T07:00:19Z')`)
        .run('The digit 1 occurs in this captured reply, which says nothing about the chunk below.',
          'The digit 1 occurs in this captured reply, which says nothing about the chunk below.');
      db.close();

      const turns = [turn('assistant', 21, '2026-12-13T07:20:00Z', 'occurs in this captured reply, which says')];
      const result = backfillSessionTurns({ trajectoryDbPath: dbPath, sessionId: 'sess-tiny', turns, nowIso: '2026-12-14T00:00:00Z' });
      expect(result).toEqual(expect.objectContaining({ status: 'ok', assistantTurnsInserted: 1, assistantTurnsAlreadyPresent: 0 }));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('counts a chunk of any length as present inside the reply of its own run', () => {
    const dir = makeTempDir();
    try {
      const dbPath = join(dir, 'trajectory.db');
      createTrajectoryDb(dbPath);
      const db = new Database(dbPath);
      db.prepare(`INSERT INTO assistant_turns (session_id, run_id, provider, model, raw_text, sanitized_text, usage_json, empathy_signal_json, created_at)
        VALUES ('sess-short', 'run-1', 'zai', 'm', ?, ?, '{}', '{}', '2026-12-13T07:00:19Z')`)
        .run('Step one is done. Step two is done as well.', 'Step one is done. Step two is done as well.');
      db.close();

      const turns = [turn('assistant', 22, '2026-12-13T07:00:11Z', 'is done', 'run-1')];
      const result = backfillSessionTurns({ trajectoryDbPath: dbPath, sessionId: 'sess-short', turns, nowIso: '2026-12-14T00:00:00Z' });
      expect(result).toEqual(expect.objectContaining({ status: 'ok', assistantTurnsInserted: 0, assistantTurnsAlreadyPresent: 1 }));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // Real workspace 2026-12-13, session dd7900fb: two replies of different runs
  // repeat the same 310-character text, and one of them was written 8.7
  // minutes after the captured reply that contains it. Containment by any
  // captured row reported the later reply as "already present" and lost its
  // own point in time.
  it('keeps a later independent reply that an earlier captured reply happens to contain', () => {
    const dir = makeTempDir();
    try {
      const dbPath = join(dir, 'trajectory.db');
      createTrajectoryDb(dbPath);
      const repeated = 'Let me check the configuration before changing anything else in this workspace.';
      const db = new Database(dbPath);
      db.prepare(`INSERT INTO assistant_turns (session_id, run_id, provider, model, raw_text, sanitized_text, usage_json, empathy_signal_json, created_at)
        VALUES ('sess-repeat', 'run-1', 'zai', 'm', ?, ?, '{}', '{}', '2026-12-13T13:05:49Z')`)
        .run(`${repeated} Here is the rest of the first reply.`, `${repeated} Here is the rest of the first reply.`);
      db.close();

      const result = backfillSessionTurns({
        trajectoryDbPath: dbPath,
        sessionId: 'sess-repeat',
        nowIso: '2026-12-14T00:00:00Z',
        turns: [
          turn('assistant', 1238, '2026-12-13T13:03:05Z', repeated, 'run-1'), // a chunk of the captured run itself
          turn('assistant', 1260, '2026-12-13T13:14:31Z', repeated, 'run-2'), // a different, later run
        ],
      });
      expect(result).toEqual(expect.objectContaining({ status: 'ok', assistantTurnsInserted: 1, assistantTurnsAlreadyPresent: 1 }));
      const check = new Database(dbPath, { readonly: true });
      try {
        const inserted = check.prepare("SELECT run_id, raw_text, created_at FROM assistant_turns WHERE run_id = 'pd-backfill'").all() as { run_id: string; raw_text: string; created_at: string }[];
        expect(inserted).toEqual([{ run_id: 'pd-backfill', raw_text: repeated, created_at: '2026-12-13T13:14:31Z' }]);
      } finally {
        check.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('gives a verbatim repeat in another run its own row even when an earlier captured reply has exactly that text', () => {
    const dir = makeTempDir();
    try {
      const dbPath = join(dir, 'trajectory.db');
      createTrajectoryDb(dbPath);
      const text = 'The migration finished without errors.';
      const db = new Database(dbPath);
      db.prepare(`INSERT INTO assistant_turns (session_id, run_id, provider, model, raw_text, sanitized_text, usage_json, empathy_signal_json, created_at)
        VALUES ('sess-verbatim', 'run-1', 'zai', 'm', ?, ?, '{}', '{}', '2026-12-13T07:00:19Z')`).run(text, text);
      db.close();

      const result = backfillSessionTurns({ trajectoryDbPath: dbPath, sessionId: 'sess-verbatim', nowIso: '2026-12-14T00:00:00Z', turns: [turn('assistant', 31, '2026-12-13T07:20:00Z', text, 'run-2')] });
      expect(result).toEqual(expect.objectContaining({ status: 'ok', assistantTurnsInserted: 1, assistantTurnsAlreadyPresent: 0 }));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // Review finding (PR #3065): live capture inlines up to 16 KiB while the
  // reader capped one turn at 8000 characters. Text-keyed reconciliation took
  // the capped copy of a long captured message for a missing one and inserted
  // it a second time — beside the full copy PD already held.
  it('never inserts a copy of a long captured message, and still recovers a later message the capture missed', () => {
    const dir = makeTempDir();
    try {
      const dbPath = join(dir, 'trajectory.db');
      createTrajectoryDb(dbPath);
      const longMessage = `${'detail '.repeat(1285)}end-of-long-message`;
      const db = new Database(dbPath);
      db.prepare('INSERT INTO user_turns (session_id, turn_index, raw_text, raw_excerpt, created_at) VALUES (?, ?, ?, ?, ?)')
        .run('sess-1', 0, longMessage, longMessage.slice(0, 200), '2026-12-13T07:00:00Z');
      db.close();

      // the real reader returns the whole message — 9000 characters, beyond the old cap
      const store = makeTranscriptStoreWith(dir, [
        ['user', longMessage, '2026-12-13T07:00:00Z'],
        ['user', 'a later message the capture missed', '2026-12-13T07:05:00Z'],
      ]);
      const read = readOpenclawTranscriptTurns({ agentDbPath: store, sessionId: 'sess-1' });
      if (read.status !== 'ok') throw new Error(`store unreadable: ${read.status}`);
      expect(read.turns[0]?.text).toBe(longMessage);
      expect(read.turns[0]?.runId).toBeNull();

      const result = backfillSessionTurns({ trajectoryDbPath: dbPath, sessionId: 'sess-1', turns: read.turns, nowIso: '2026-12-14T00:00:00Z' });
      expect(result).toEqual(expect.objectContaining({ status: 'ok', userTurnsFilled: 0, userTurnsInserted: 1 }));

      const check = new Database(dbPath, { readonly: true });
      const rows = check.prepare('SELECT raw_text FROM user_turns WHERE session_id = ? ORDER BY turn_index').all('sess-1') as { raw_text: string | null }[];
      check.close();
      expect(rows.map((row) => row.raw_text)).toEqual([longMessage, 'a later message the capture missed']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does not mistake a different message that merely shares a prefix for the captured one', () => {
    const dir = makeTempDir();
    try {
      const dbPath = join(dir, 'trajectory.db');
      createTrajectoryDb(dbPath);
      const longMessage = `${'detail '.repeat(1285)}end-of-long-message`;
      // the local row is one character LONGER than the host message: a different message
      const db = new Database(dbPath);
      db.prepare('INSERT INTO user_turns (session_id, turn_index, raw_text, created_at) VALUES (?, ?, ?, ?)').run('sess-1', 0, `${longMessage}!`, '2026-12-13T07:00:00Z');
      db.close();

      const store = makeTranscriptStoreWith(dir, [['user', longMessage, '2026-12-13T07:00:00Z']]);
      const read = readOpenclawTranscriptTurns({ agentDbPath: store, sessionId: 'sess-1' });
      if (read.status !== 'ok') throw new Error(`store unreadable: ${read.status}`);
      const result = backfillSessionTurns({ trajectoryDbPath: dbPath, sessionId: 'sess-1', turns: read.turns, nowIso: '2026-12-14T00:00:00Z' });
      expect(result).toEqual(expect.objectContaining({ status: 'ok', userTurnsInserted: 1 }));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // Review finding (PR #3065, second pass): two long messages can share a
  // prefix and a length and differ only in the last character. Matching by the
  // capped prefix let the captured second one settle the missing first one,
  // and the first message's full text stayed missing. Both are read in full
  // now, so they are simply two different texts.
  it('keeps two long messages that share a prefix and a length but differ in the last character apart — the missing one is recovered in full', () => {
    const dir = makeTempDir();
    try {
      const dbPath = join(dir, 'trajectory.db');
      createTrajectoryDb(dbPath);
      const shared = 'detail '.repeat(1143).slice(0, 8000); // 8000 characters — the reader's old cap
      const first = `${shared}A`;
      const second = `${shared}B`;
      // only the second message was captured
      const db = new Database(dbPath);
      db.prepare('INSERT INTO user_turns (session_id, turn_index, raw_text, created_at) VALUES (?, ?, ?, ?)').run('sess-1', 0, second, '2026-12-13T07:05:00Z');
      db.close();

      const store = makeTranscriptStoreWith(dir, [
        ['user', first, '2026-12-13T07:00:00Z'],
        ['user', second, '2026-12-13T07:05:00Z'],
      ]);
      const read = readOpenclawTranscriptTurns({ agentDbPath: store, sessionId: 'sess-1' });
      if (read.status !== 'ok') throw new Error(`store unreadable: ${read.status}`);
      const result = backfillSessionTurns({ trajectoryDbPath: dbPath, sessionId: 'sess-1', turns: read.turns, nowIso: '2026-12-14T00:00:00Z' });
      expect(result).toEqual(expect.objectContaining({ status: 'ok', userTurnsInserted: 1, userTurnsAlreadyPresent: 1 }));

      const check = new Database(dbPath, { readonly: true });
      try {
        const rows = check.prepare('SELECT raw_text, created_at FROM user_turns WHERE session_id = ? ORDER BY turn_index').all('sess-1') as { raw_text: string; created_at: string }[];
        // the captured row is untouched; the missing message arrives whole, at its own time
        expect(rows).toEqual([
          { raw_text: second, created_at: '2026-12-13T07:05:00Z' },
          { raw_text: first, created_at: '2026-12-13T07:00:00Z' },
        ]);
      } finally {
        check.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // Review finding (PR #3065, third pass): at the cap boundary a missed
  // message's capped copy could still coincide with a captured one — the host
  // records a missed message just past the limit and then a captured message
  // of exactly the limit. With the cap one character past the limit a capped
  // copy is always longer than any captured message, so it can never equal one.
  it('never lets a missed message just past the inline limit settle a captured message of exactly the limit', () => {
    const dir = makeTempDir();
    try {
      const missed = `${'x'.repeat(16 * 1024)}!`; // 16 KiB + 1 characters — read in full
      const captured = 'x'.repeat(16 * 1024); // 16 KiB — the most live capture can inline
      const dbPath = join(dir, 'trajectory.db');
      createTrajectoryDb(dbPath);
      const db = new Database(dbPath);
      db.prepare('INSERT INTO user_turns (session_id, turn_index, raw_text, created_at) VALUES (?, ?, ?, ?)').run('sess-1', 0, captured, '2026-12-13T07:05:00Z');
      db.close();

      const store = makeTranscriptStoreWith(dir, [
        ['user', missed, '2026-12-13T07:00:00Z'],
        ['user', captured, '2026-12-13T07:05:00Z'],
      ]);
      const read = readOpenclawTranscriptTurns({ agentDbPath: store, sessionId: 'sess-1' });
      if (read.status !== 'ok') throw new Error(`store unreadable: ${read.status}`);
      expect(read.turns[0]?.text).toBe(missed);
      const result = backfillSessionTurns({ trajectoryDbPath: dbPath, sessionId: 'sess-1', turns: read.turns, nowIso: '2026-12-14T00:00:00Z' });
      expect(result).toEqual(expect.objectContaining({ status: 'ok', userTurnsInserted: 1, userTurnsAlreadyPresent: 1 }));

      const check = new Database(dbPath, { readonly: true });
      try {
        const rows = check.prepare('SELECT raw_text FROM user_turns WHERE session_id = ? ORDER BY turn_index').all('sess-1') as { raw_text: string }[];
        expect(rows.map((row) => row.raw_text)).toEqual([captured, missed]);
      } finally {
        check.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('never mistakes the capped copy of a longer missed message for a captured message it happens to start like', () => {
    const dir = makeTempDir();
    try {
      const missed = `${'y'.repeat(16 * 1024)}-and-more`; // capped to 16 KiB + 1 characters
      const captured = 'y'.repeat(16 * 1024);
      const dbPath = join(dir, 'trajectory.db');
      createTrajectoryDb(dbPath);
      const db = new Database(dbPath);
      db.prepare('INSERT INTO user_turns (session_id, turn_index, raw_text, created_at) VALUES (?, ?, ?, ?)').run('sess-1', 0, captured, '2026-12-13T07:05:00Z');
      db.close();

      const store = makeTranscriptStoreWith(dir, [
        ['user', missed, '2026-12-13T07:00:00Z'],
        ['user', captured, '2026-12-13T07:05:00Z'],
      ]);
      const read = readOpenclawTranscriptTurns({ agentDbPath: store, sessionId: 'sess-1' });
      if (read.status !== 'ok') throw new Error(`store unreadable: ${read.status}`);
      expect(read.turns[0]?.text).toHaveLength(16 * 1024 + 1);
      const result = backfillSessionTurns({ trajectoryDbPath: dbPath, sessionId: 'sess-1', turns: read.turns, nowIso: '2026-12-14T00:00:00Z' });
      expect(result).toEqual(expect.objectContaining({ status: 'ok', userTurnsInserted: 1, userTurnsAlreadyPresent: 1 }));

      const check = new Database(dbPath, { readonly: true });
      try {
        const rows = check.prepare('SELECT raw_text FROM user_turns WHERE session_id = ? ORDER BY turn_index').all('sess-1') as { raw_text: string }[];
        // the captured message is not duplicated; the missed one arrives as its capped copy
        expect(rows.map((row) => row.raw_text?.length)).toEqual([16 * 1024, 16 * 1024 + 1]);
      } finally {
        check.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // Review finding (PR #3065): a row this backfill derived is one message of a
  // run, never a complete reply. Letting it vouch for containment swallowed a
  // LATER independent reply whose text it happened to contain. It is never a
  // reply of the chunk's own run.
  it('never lets a backfilled row vouch for containment — a later independent reply keeps its own point in time', () => {
    const dir = makeTempDir();
    try {
      const dbPath = join(dir, 'trajectory.db');
      createTrajectoryDb(dbPath);

      const turns = [
        turn('assistant', 10, '2026-12-13T07:00:10Z', 'Earlier suggestion: delete the database.', 'run-1'),
        turn('assistant', 11, '2026-12-13T07:20:00Z', 'delete the database', 'run-2'),
      ];
      const first = backfillSessionTurns({ trajectoryDbPath: dbPath, sessionId: 'sess-swallow', turns, nowIso: '2026-12-14T00:00:00Z' });
      expect(first).toEqual(expect.objectContaining({ status: 'ok', assistantTurnsInserted: 2, assistantTurnsAlreadyPresent: 0 }));

      // a second run finds both by identity — nothing is inserted twice
      const second = backfillSessionTurns({ trajectoryDbPath: dbPath, sessionId: 'sess-swallow', turns, nowIso: '2026-12-14T01:00:00Z' });
      expect(second).toEqual(expect.objectContaining({ status: 'ok', assistantTurnsInserted: 0, assistantTurnsAlreadyPresent: 2 }));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // Review finding (PR #3065, third pass): without a run identity presence is
  // an equal text — nothing else. A backfill row that merely shares the
  // timestamp used to count as presence and swallowed a different message.
  it('never counts a same-timestamp backfill row with a different text as presence for a chunk without run identity', () => {
    const dir = makeTempDir();
    try {
      const dbPath = join(dir, 'trajectory.db');
      createTrajectoryDb(dbPath);
      const at = '2026-12-13T13:14:31.906Z';
      const first = backfillSessionTurns({ trajectoryDbPath: dbPath, sessionId: 'sess-same-ms', nowIso: '2026-12-14T00:00:00Z', turns: [turn('assistant', 41, at, 'One reply recorded in that millisecond.')] });
      expect(first).toEqual(expect.objectContaining({ status: 'ok', assistantTurnsInserted: 1 }));

      // another message the host stamped with the very same timestamp
      const turns = [
        turn('assistant', 41, at, 'One reply recorded in that millisecond.'),
        turn('assistant', 42, at, 'A different reply recorded in the same millisecond.'),
      ];
      const second = backfillSessionTurns({ trajectoryDbPath: dbPath, sessionId: 'sess-same-ms', nowIso: '2026-12-14T01:00:00Z', turns });
      expect(second).toEqual(expect.objectContaining({ status: 'ok', assistantTurnsInserted: 1, assistantTurnsAlreadyPresent: 1 }));
      // and the second run is idempotent for both
      const third = backfillSessionTurns({ trajectoryDbPath: dbPath, sessionId: 'sess-same-ms', nowIso: '2026-12-14T02:00:00Z', turns });
      expect(third).toEqual(expect.objectContaining({ status: 'ok', assistantTurnsInserted: 0, assistantTurnsAlreadyPresent: 2 }));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

function createPainEventsDb(path: string): void {
  const db = new Database(path);
  db.exec('CREATE TABLE pain_events (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, canonical_pain_id TEXT, created_at TEXT NOT NULL)');
  db.close();
}

// Review finding (PR #3065): an unreadable store was returned as
// `pain_row_not_found`, which the runner turned into the PERMANENT
// `binding_anchor_not_found` — one transient read error parked a recoverable
// pain forever. "Could not read" is neither a binding nor proof of absence.
describe('capture binding and completeness classification — a failed read is not "nothing there"', () => {
  it('readPainCaptureBinding: only a readable store without a row is "not found"; everything else is unreadable', () => {
    const dir = makeTempDir();
    try {
      const dbPath = join(dir, 'trajectory.db');
      createPainEventsDb(dbPath);
      expect(readPainCaptureBinding(dbPath, 'pain-x')).toEqual({ status: 'unbound', reason: 'pain_row_not_found' });

      // a row whose stored value has an unexpected type: not a binding, not absence
      const db = new Database(dbPath);
      db.prepare('INSERT INTO pain_events (session_id, canonical_pain_id, created_at) VALUES (?, ?, ?)').run(Buffer.from([1, 2, 3]), 'pain-odd', '2026-12-13T10:46:26Z');
      db.close();
      expect(readPainCaptureBinding(dbPath, 'pain-odd')).toEqual({ status: 'unreadable', reason: expect.stringContaining('unexpected shape') });

      writeFileSync(dbPath, 'not a sqlite file at all');
      expect(readPainCaptureBinding(dbPath, 'pain-x')).toEqual({ status: 'unreadable', reason: expect.any(String) });
      expect(readPainCaptureBinding(join(dir, 'missing.db'), 'pain-x')).toEqual({ status: 'unreadable', reason: expect.any(String) });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('classifyPainEvidenceCompleteness: an unreadable store is unclassified — never unrecoverable_no_correlation', () => {
    const dir = makeTempDir();
    try {
      const dbPath = join(dir, 'trajectory.db');
      createTrajectoryDb(dbPath);
      // positive control: a readable store classifies normally
      expect(classifyPainEvidenceCompleteness({ trajectoryDbPath: dbPath, painId: 'pain-x', boundSessionId: null }))
        .toEqual({ status: 'unrecoverable_no_correlation' });

      writeFileSync(dbPath, 'not a sqlite file at all');
      expect(classifyPainEvidenceCompleteness({ trajectoryDbPath: dbPath, painId: 'pain-x', boundSessionId: 'sess-1', transcriptUserTurnCount: 3 }))
        .toEqual({ status: 'unclassified', reason: expect.any(String) });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

function seedLiveAssistantReply(dbPath: string, sessionId: string, text: string, createdAt: string): void {
  const db = new Database(dbPath);
  db.prepare(`INSERT INTO assistant_turns (session_id, run_id, provider, model, raw_text, sanitized_text, usage_json, empathy_signal_json, created_at)
    VALUES (?, 'run-live-1', 'zai', 'm', ?, ?, '{}', '{}', ?)`).run(sessionId, text, text, createdAt);
  db.close();
}


describe('runPainEvidenceRecovery — payload consistency + reopen discipline (incident 2026-12-07 regressions)', () => {
  function makeWorkspace(): string {
    const root = mkdtempSync(join(tmpdir(), 'pd-recovery-runner-'));
    mkdirSync(join(root, '.pd'), { recursive: true });
    mkdirSync(join(root, '.state'), { recursive: true });
    writeFileSync(join(root, '.state', 'conversation-ingestion-consent.json'), JSON.stringify({
      schemaVersion: '3',
      hosts: { openclaw: { decision: 'granted', disclosureVersion: 'v1', decidedAt: '2026-12-06T00:00:00Z', decidedVia: 'install_default', schemaVersion: '3' } },
    }));
    return root;
  }

  function seedTrajectory(workspaceDir: string): void {
    const dbPath = join(workspaceDir, '.state', 'trajectory.db');
    createTrajectoryDb(dbPath);
    const db = new Database(dbPath);
    db.prepare('INSERT INTO tool_calls (session_id, tool_name, outcome, params_json, result_preview, created_at, tool_use_id, turn_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run('sess-1', 'pd-recall__pd_submit_pain', 'success', '{}', 'pain-x receipt', '2026-12-06T11:01:00Z', 'tu-2', 'turn-2');
    // one empty skeleton user row — the censored-capture artifact
    db.prepare('INSERT INTO user_turns (session_id, turn_index, raw_text, created_at) VALUES (?, ?, ?, ?)').run('sess-1', 0, null, '2026-12-06T10:00:00Z');
    db.close();
  }

  const PAIN_INGRESS_UNBOUND = {
    version: 'v1',
    origin: { kind: 'owner_manual', channel: 'external_cli_unbound' },
    correlation: { status: 'unbound', reason: 'missing_host_session' },
    evidenceClass: { status: 'unavailable', reason: 'not_applicable_unbound' },
  };

  async function seedTask(workspaceDir: string, status: string): Promise<void> {
    const handle = await createRuntimeStateHandle({ workspaceDir, readonly: false });
    try {
      await handle.stateManager.createTask({
        taskId: 'diagnosis_pain-x', taskKind: 'diagnostician', inputRef: 'pain-x',
        status, attemptCount: 0, maxAttempts: 3,
        diagnosticJson: JSON.stringify({
          sourcePainId: 'pain-x', provenance: 'owner_reported_no_host_trace', evidence: [],
          painIngress: PAIN_INGRESS_UNBOUND,
        }),
      });
    } finally {
      await handle.close();
    }
  }

  function makeTranscriptStore(dir: string): string {
    const dbPath = join(dir, 'transcript.db');
    createTranscriptDb(dbPath);
    return dbPath;
  }

  it('writes verifiedHostSession so the payload passes the consistency gate, and a zero-change rerun never reopens the family', async () => {
    const dir = makeTempDir();
    try {
      const workspaceDir = makeWorkspace();
      seedTrajectory(workspaceDir);
      await seedTask(workspaceDir, 'succeeded');
      const transcriptDb = makeTranscriptStore(dir);

      const first = await runPainEvidenceRecovery({ workspaceDir, painId: 'pain-x', mode: 'execute', nowIso: '2026-12-07T00:00:00Z', openclawAgentDbs: [transcriptDb] });
      expect(first.status).toBe('recovered');
      if (first.status !== 'recovered') return;
      expect(first.reopened).toBe(true);

      const handle = await createRuntimeStateHandle({ workspaceDir, readonly: false });
      try {
        const task = await handle.stateManager.getTask('diagnosis_pain-x');
        const payload = JSON.parse(task?.diagnosticJson ?? '{}') as Record<string, unknown>;
        expect(payload.sessionIdHint).toBe('sess-1');
        // THE consistency regression assertion: the recovered binding rides the
        // schema's verified channel, so unbound+hint is no longer a contradiction.
        const ingress = parsePainIngressV1Payload(payload.painIngress);
        expect(ingress.ok).toBe(true);
        if (ingress.ok) {
          const mismatch = checkIngressTopLevelConsistency({
            payload: ingress.payload,
            topLevelProvenance: payload.provenance,
            topLevelSessionIdHint: payload.sessionIdHint,
            topLevelEvidenceCount: 0,
          });
          expect(mismatch).toBeNull();
        }
        // family reopened by the first run: parent is pending again
        expect(task?.status).toBe('pending');
        // simulate the re-diagnosis completing — SPEC-002: completion end state is
        // explicit fixture SQL (direct pending → succeeded is impossible in production).
        handle.stateManager.connection.getDb().prepare("UPDATE tasks SET status = 'succeeded' WHERE task_id = 'diagnosis_pain-x'").run();
      } finally {
        await handle.close();
      }

      // second run: evidence already recovered, binding already consistent —
      // nothing changed, so reopening would be pure destruction (the incident).
      const second = await runPainEvidenceRecovery({ workspaceDir, painId: 'pain-x', mode: 'execute', nowIso: '2026-12-07T01:00:00Z', openclawAgentDbs: [transcriptDb] });
      expect(second.status).toBe('recovered');
      if (second.status !== 'recovered') return;
      expect(second.alreadyRecovered).toBe(true);
      expect(second.reopened).toBe(false);

      const verify = await createRuntimeStateHandle({ workspaceDir, readonly: true });
      try {
        const task = await verify.stateManager.getTask('diagnosis_pain-x');
        expect(task?.status).toBe('succeeded');
      } finally {
        await verify.close();
      }
      rmSync(workspaceDir, { recursive: true, force: true });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reopens needs_human_review even when evidence+binding already match, clears stale validationFailure, and skips reopen on unchanged legacy payloads', async () => {
    const dir = makeTempDir();
    try {
      const workspaceDir = makeWorkspace();
      seedTrajectory(workspaceDir);
      const transcriptDb = makeTranscriptStore(dir);

      // 1) Seed a needs_human_review task whose binding already matches + stale validationFailure
      const handle = await createRuntimeStateHandle({ workspaceDir, readonly: false });
      try {
        await handle.stateManager.createTask({
          taskId: 'diagnosis_pain-x', taskKind: 'diagnostician', inputRef: 'pain-x',
          status: 'needs_human_review', attemptCount: 0, maxAttempts: 3,
          diagnosticJson: JSON.stringify({
            sourcePainId: 'pain-x', provenance: 'owner_reported_no_host_trace', evidence: [],
            sessionIdHint: 'sess-1',
            painIngress: { ...PAIN_INGRESS_UNBOUND, verifiedHostSession: { status: 'verified', sessionId: 'sess-1' } },
            validationFailure: { code: 'ingress_payload_mismatch:unbound_session_hint', recordedAt: '2026-12-06T12:00:00Z' },
          }),
        });
      } finally {
        await handle.close();
      }
      // Pre-fill the skeleton so alreadyRecovered is true on recovery run
      const first = await runPainEvidenceRecovery({ workspaceDir, painId: 'pain-x', mode: 'execute', nowIso: '2026-12-07T00:00:00Z', openclawAgentDbs: [transcriptDb] });
      expect(first.status).toBe('recovered');
      // Move back to needs_human_review with stale validationFailure to exercise the alreadyRecovered=true path
      const h2 = await createRuntimeStateHandle({ workspaceDir, readonly: false });
      try {
        await h2.stateManager.updateTask('diagnosis_pain-x', {
          diagnosticJson: JSON.stringify({
            sourcePainId: 'pain-x', provenance: 'owner_reported_no_host_trace', evidence: [],
            sessionIdHint: 'sess-1',
            painIngress: { ...PAIN_INGRESS_UNBOUND, verifiedHostSession: { status: 'verified', sessionId: 'sess-1' } },
            validationFailure: { code: 'stale_failure', recordedAt: '2026-12-06T12:00:00Z' },
          }),
        });
        // SPEC-002: the park arrangement is the owner_attention_park edge shape — declare it.
        await h2.stateManager.updateTask('diagnosis_pain-x', { status: 'needs_human_review' }, { transitionAuthority: 'owner_attention_park' });
      } finally {
        await h2.close();
      }

      const healed = await runPainEvidenceRecovery({ workspaceDir, painId: 'pain-x', mode: 'execute', nowIso: '2026-12-07T01:00:00Z', openclawAgentDbs: [transcriptDb] });
      expect(healed.status).toBe('recovered');
      if (healed.status !== 'recovered') return;
      expect(healed.reopened).toBe(true);

      const h3 = await createRuntimeStateHandle({ workspaceDir, readonly: false });
      try {
        const task = await h3.stateManager.getTask('diagnosis_pain-x');
        expect(task?.status).toBe('pending');
        const payload = JSON.parse(task?.diagnosticJson ?? '{}') as Record<string, unknown>;
        expect(payload.validationFailure).toBeUndefined();

        // 2) Legacy payload without painIngress: alreadyRecovered + matching sessionIdHint must NOT reopen a succeeded family
        await h3.stateManager.updateTask('diagnosis_pain-x', {
          diagnosticJson: JSON.stringify({ sourcePainId: 'pain-x', sessionIdHint: 'sess-1', evidence: [] }),
        });
        // SPEC-002: succeeded end state is explicit fixture SQL.
        h3.stateManager.connection.getDb().prepare("UPDATE tasks SET status = 'succeeded' WHERE task_id = 'diagnosis_pain-x'").run();
      } finally {
        await h3.close();
      }

      const legacyRerun = await runPainEvidenceRecovery({ workspaceDir, painId: 'pain-x', mode: 'execute', nowIso: '2026-12-07T02:00:00Z', openclawAgentDbs: [transcriptDb] });
      expect(legacyRerun.status).toBe('recovered');
      if (legacyRerun.status !== 'recovered') return;
      expect(legacyRerun.alreadyRecovered).toBe(true);
      expect(legacyRerun.reopened).toBe(false);

      const h4 = await createRuntimeStateHandle({ workspaceDir, readonly: true });
      try {
        const task = await h4.stateManager.getTask('diagnosis_pain-x');
        expect(task?.status).toBe('succeeded');
      } finally {
        await h4.close();
      }
      rmSync(workspaceDir, { recursive: true, force: true });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('re-anchors sentinel pain_events rows to the verified session through the real runner path (production wiring)', async () => {
    const dir = makeTempDir();
    try {
      const workspaceDir = makeWorkspace();
      seedTrajectory(workspaceDir);
      await seedTask(workspaceDir, 'succeeded');
      const transcriptDb = makeTranscriptStore(dir);

      // Seed the capture-time pain row exactly as MCP-ingestion wrote it:
      // sentinel session, never verified at submit time.
      const dbPath = join(workspaceDir, '.state', 'trajectory.db');
      const db = new Database(dbPath);
      db.exec('CREATE TABLE IF NOT EXISTS pain_events (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, source TEXT, score REAL, canonical_pain_id TEXT, runtime_task_id TEXT, created_at TEXT NOT NULL)');
      db.prepare('INSERT INTO pain_events (session_id, source, score, canonical_pain_id, runtime_task_id, created_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run('cli', 'mcp_agent_assisted', 40, 'pain-x', 'diagnosis_pain-x', '2026-12-06T11:12:00Z');
      db.close();

      const outcome = await runPainEvidenceRecovery({ workspaceDir, painId: 'pain-x', mode: 'execute', nowIso: '2026-12-07T00:00:00Z', openclawAgentDbs: [transcriptDb] });
      expect(outcome.status).toBe('recovered');
      if (outcome.status !== 'recovered') return;
      expect(outcome.painSessionReanchor).toEqual({ status: 'reanchored', rowsUpdated: 1 });

      // THE production-wiring assertion: the assembler's data source now
      // resolves the pain to the real behavior session — owner-selected tool
      // calls from sess-1 are no longer cross-session refusees.
      const check = new Database(dbPath, { readonly: true });
      const row = check.prepare('SELECT session_id FROM pain_events WHERE canonical_pain_id = ?').get('pain-x') as { session_id: string };
      check.close();
      expect(row.session_id).toBe('sess-1');

      // the mutation is audited in the governance ledger
      const audit = readFileSync(join(workspaceDir, '.state', 'recovery_actions.jsonl'), 'utf8');
      expect(audit).toContain('"action":"pain_session_reanchor"');

      // a zero-change rerun neither reopens nor rewrites — idempotent anchoring
      const h = await createRuntimeStateHandle({ workspaceDir, readonly: false });
      try {
        // SPEC-002: completion end state is explicit fixture SQL.
        h.stateManager.connection.getDb().prepare("UPDATE tasks SET status = 'succeeded' WHERE task_id = 'diagnosis_pain-x'").run();
      } finally { await h.close(); }
      const second = await runPainEvidenceRecovery({ workspaceDir, painId: 'pain-x', mode: 'execute', nowIso: '2026-12-07T01:00:00Z', openclawAgentDbs: [transcriptDb] });
      expect(second.status).toBe('recovered');
      if (second.status !== 'recovered') return;
      expect(second.painSessionReanchor.status).toBe('already_anchored');
      expect(second.reopened).toBe(false);
      rmSync(workspaceDir, { recursive: true, force: true });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('re-anchors even when the host transcript is unavailable — convergence must not depend on transcript retention (review finding: false-terminal edge)', async () => {
    const dir = makeTempDir();
    try {
      const workspaceDir = makeWorkspace();
      seedTrajectory(workspaceDir);
      await seedTask(workspaceDir, 'succeeded');
      // transcript store exists but does NOT carry the session — simulating purge
      const transcriptDb = join(dir, 'purged-transcript.db');
      const tdb = new Database(transcriptDb);
      tdb.exec(`CREATE TABLE transcript_events (
        session_id TEXT, seq INTEGER, event_json TEXT, event_zstd BLOB,
        event_utf8_bytes INTEGER, message_role TEXT, created_at TEXT)`);
      tdb.close();

      const dbPath = join(workspaceDir, '.state', 'trajectory.db');
      const db = new Database(dbPath);
      db.exec('CREATE TABLE IF NOT EXISTS pain_events (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, source TEXT, score REAL, canonical_pain_id TEXT, runtime_task_id TEXT, created_at TEXT NOT NULL)');
      db.prepare('INSERT INTO pain_events (session_id, source, score, canonical_pain_id, runtime_task_id, created_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run('cli', 'mcp_agent_assisted', 40, 'pain-x', 'diagnosis_pain-x', '2026-12-06T11:12:00Z');
      db.close();

      const outcome = await runPainEvidenceRecovery({ workspaceDir, painId: 'pain-x', mode: 'execute', nowIso: '2026-12-07T00:00:00Z', openclawAgentDbs: [transcriptDb] });
      // evidence recovery still refuses — the transcript is the only source for turn text…
      expect(outcome.status).toBe('refused');
      // …but the capture-record completion must NOT be hostage to it:
      const check = new Database(dbPath, { readonly: true });
      const row = check.prepare('SELECT session_id FROM pain_events WHERE canonical_pain_id = ?').get('pain-x') as { session_id: string };
      check.close();
      expect(row.session_id).toBe('sess-1');
      // and the mutation is witnessed in the ledger even on the refused path
      const audit = readFileSync(join(workspaceDir, '.state', 'recovery_actions.jsonl'), 'utf8');
      expect(audit).toContain('"action":"pain_session_reanchor"');
      rmSync(workspaceDir, { recursive: true, force: true });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // ── Capture-bound pains (host-detected and Owner-approved Inbox pains) carry
  // no submit_pain tool row: PD's own hook bound them to the real session at
  // capture time. On a real workspace every such pain was parked as
  // `unrecoverable: submission_row_not_found` while Owner turns were missing
  // from the local capture. The capture record is the second first-party anchor.
  function seedCaptureBoundPain(workspaceDir: string, captureSessionId: string): void {
    const db = new Database(join(workspaceDir, '.state', 'trajectory.db'));
    db.exec('CREATE TABLE IF NOT EXISTS pain_events (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, source TEXT, score REAL, canonical_pain_id TEXT, runtime_task_id TEXT, created_at TEXT NOT NULL)');
    db.prepare('INSERT INTO pain_events (session_id, source, score, canonical_pain_id, runtime_task_id, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(captureSessionId, 'user_correction', 70, 'pain-x', 'diagnosis_pain-x', '2026-12-13T10:46:26Z');
    db.close();
  }

  async function seedCaptureBoundTask(workspaceDir: string, payloadSessionId: string, status: string = 'pending'): Promise<void> {
    const handle = await createRuntimeStateHandle({ workspaceDir, readonly: false });
    try {
      await handle.stateManager.createTask({
        taskId: 'diagnosis_pain-x', taskKind: 'diagnostician', inputRef: 'pain-x',
        status, attemptCount: 0, maxAttempts: 3,
        diagnosticJson: JSON.stringify({
          sourcePainId: 'pain-x', provenance: 'automatic_hook', evidence: [],
          sessionIdHint: payloadSessionId,
          painIngress: {
            version: 'v1',
            origin: { kind: 'automatic_hook', source: 'openclaw:pain_inbox' },
            correlation: { status: 'bound', hostKind: 'openclaw', sessionId: payloadSessionId },
          },
        }),
      });
    } finally {
      await handle.close();
    }
  }

  function countSessionUserTurns(workspaceDir: string): number {
    const db = new Database(join(workspaceDir, '.state', 'trajectory.db'), { readonly: true });
    try {
      return (db.prepare('SELECT COUNT(*) AS n FROM user_turns WHERE session_id = ?').get('sess-1') as { n: number }).n;
    } finally {
      db.close();
    }
  }

  async function readTaskPayload(workspaceDir: string): Promise<Record<string, unknown>> {
    const handle = await createRuntimeStateHandle({ workspaceDir, readonly: true });
    try {
      const task = await handle.stateManager.getTask('diagnosis_pain-x');
      return JSON.parse(task?.diagnosticJson ?? '{}') as Record<string, unknown>;
    } finally {
      await handle.close();
    }
  }

  it('recovers a capture-bound pain that has no submit row, anchored on its own capture record; a failed attempt mutates nothing', async () => {
    const dir = makeTempDir();
    try {
      const workspaceDir = makeWorkspace();
      createTrajectoryDb(join(workspaceDir, '.state', 'trajectory.db'));
      const traj = new Database(join(workspaceDir, '.state', 'trajectory.db'));
      traj.prepare('INSERT INTO user_turns (session_id, turn_index, raw_text, created_at) VALUES (?, ?, ?, ?)').run('sess-1', 0, 'original task text', '2026-12-06T10:00:00Z');
      traj.close();
      seedCaptureBoundPain(workspaceDir, 'sess-1');
      await seedCaptureBoundTask(workspaceDir, 'sess-1');
      const transcriptDb = makeTranscriptStore(dir);
      const otherSessionDb = join(dir, 'other-session.db');
      const other = new Database(otherSessionDb);
      other.exec(`CREATE TABLE transcript_events (
        session_id TEXT, seq INTEGER, event_json TEXT, event_zstd BLOB,
        event_utf8_bytes INTEGER, message_role TEXT, created_at TEXT)`);
      other.close();

      // attempt 1 — a store that does not carry the session: refused, no mutation
      const missed = await runPainEvidenceRecovery({ workspaceDir, painId: 'pain-x', mode: 'execute', nowIso: '2026-12-13T10:48:00Z', openclawAgentDbs: [otherSessionDb] });
      expect(missed).toEqual(expect.objectContaining({ status: 'refused', reason: 'session_not_in_host_transcript' }));
      expect(countSessionUserTurns(workspaceDir)).toBe(1);
      expect(await readTaskPayload(workspaceDir)).not.toHaveProperty('evidenceRecovery');

      // attempt 2 — the store that holds the session: recovered through the capture anchor
      const preview = await runPainEvidenceRecovery({ workspaceDir, painId: 'pain-x', mode: 'preview', nowIso: '2026-12-13T10:49:00Z', openclawAgentDbs: [transcriptDb] });
      expect(preview).toEqual(expect.objectContaining({ status: 'preview', sessionId: 'sess-1', recoverableUserTurns: 2 }));
      const recovered = await runPainEvidenceRecovery({ workspaceDir, painId: 'pain-x', mode: 'execute', nowIso: '2026-12-13T10:50:00Z', openclawAgentDbs: [transcriptDb] });
      expect(recovered).toEqual(expect.objectContaining({
        status: 'recovered', sessionId: 'sess-1', userTurnsInserted: 1, assistantTurnsInserted: 1, reopened: false,
      }));
      expect(countSessionUserTurns(workspaceDir)).toBe(2);
      const payload = await readTaskPayload(workspaceDir);
      expect(payload.sessionIdHint).toBe('sess-1');
      expect(payload.evidenceRecovery).toEqual(expect.objectContaining({ bindingAnchor: 'capture_record', sessionId: 'sess-1' }));
      // capture provenance is never rewritten: the row already carried the real session
      const check = new Database(join(workspaceDir, '.state', 'trajectory.db'), { readonly: true });
      const row = check.prepare('SELECT session_id FROM pain_events WHERE canonical_pain_id = ?').get('pain-x') as { session_id: string };
      check.close();
      expect(row.session_id).toBe('sess-1');
      rmSync(workspaceDir, { recursive: true, force: true });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('still refuses a pain whose capture row carries a sentinel session and that has no submit row — an unverified claim is not a binding', async () => {
    const dir = makeTempDir();
    try {
      const workspaceDir = makeWorkspace();
      createTrajectoryDb(join(workspaceDir, '.state', 'trajectory.db'));
      seedCaptureBoundPain(workspaceDir, 'cli');
      await seedCaptureBoundTask(workspaceDir, 'sess-1');

      const outcome = await runPainEvidenceRecovery({ workspaceDir, painId: 'pain-x', mode: 'execute', nowIso: '2026-12-13T10:50:00Z', openclawAgentDbs: [makeTranscriptStore(dir)] });

      expect(outcome).toEqual(expect.objectContaining({ status: 'refused', reason: 'binding_anchor_not_found' }));
      expect(countSessionUserTurns(workspaceDir)).toBe(0);
      expect(await readTaskPayload(workspaceDir)).not.toHaveProperty('evidenceRecovery');
      rmSync(workspaceDir, { recursive: true, force: true });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses with binding_conflict when the capture session disagrees with the task payload binding — it never picks one', async () => {
    const dir = makeTempDir();
    try {
      const workspaceDir = makeWorkspace();
      createTrajectoryDb(join(workspaceDir, '.state', 'trajectory.db'));
      seedCaptureBoundPain(workspaceDir, 'sess-1');
      await seedCaptureBoundTask(workspaceDir, 'sess-9');

      const outcome = await runPainEvidenceRecovery({ workspaceDir, painId: 'pain-x', mode: 'execute', nowIso: '2026-12-13T10:50:00Z', openclawAgentDbs: [makeTranscriptStore(dir)] });

      expect(outcome).toEqual(expect.objectContaining({ status: 'refused', reason: 'binding_conflict' }));
      expect(countSessionUserTurns(workspaceDir)).toBe(0);
      expect(await readTaskPayload(workspaceDir)).not.toHaveProperty('evidenceRecovery');
      rmSync(workspaceDir, { recursive: true, force: true });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses with binding_conflict when the capture records themselves disagree — two real sessions are a conflict, never a choice', async () => {
    const dir = makeTempDir();
    try {
      const workspaceDir = makeWorkspace();
      createTrajectoryDb(join(workspaceDir, '.state', 'trajectory.db'));
      seedCaptureBoundPain(workspaceDir, 'sess-1');
      seedCaptureBoundPain(workspaceDir, 'sess-9');
      await seedCaptureBoundTask(workspaceDir, 'sess-1');

      const outcome = await runPainEvidenceRecovery({ workspaceDir, painId: 'pain-x', mode: 'execute', nowIso: '2026-12-13T10:50:00Z', openclawAgentDbs: [makeTranscriptStore(dir)] });

      expect(outcome).toEqual(expect.objectContaining({ status: 'refused', reason: 'binding_conflict' }));
      expect(countSessionUserTurns(workspaceDir)).toBe(0);
      expect(await readTaskPayload(workspaceDir)).not.toHaveProperty('evidenceRecovery');
      rmSync(workspaceDir, { recursive: true, force: true });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // The patrol reaches these pains only once the capture anchor exists, so the
  // reopen discipline is what decides whether enabling it is safe.
  it('does not re-open a completed family when the session is already fully captured — contained assistant chunks are not new evidence', async () => {
    const dir = makeTempDir();
    try {
      const workspaceDir = makeWorkspace();
      const trajectoryPath = join(workspaceDir, '.state', 'trajectory.db');
      createTrajectoryDb(trajectoryPath);
      const traj = new Database(trajectoryPath);
      traj.prepare('INSERT INTO user_turns (session_id, turn_index, raw_text, created_at) VALUES (?, ?, ?, ?)').run('sess-1', 0, 'original task text', '2026-12-06T10:00:00Z');
      traj.prepare('INSERT INTO user_turns (session_id, turn_index, raw_text, created_at) VALUES (?, ?, ?, ?)').run('sess-1', 1, 'compressed user follow-up', '2026-12-06T10:02:00Z');
      traj.close();
      // live capture stored the run as ONE full-text reply
      const liveReply = 'First intermediate step of the run, then the second intermediate step of the same run.';
      seedLiveAssistantReply(trajectoryPath, 'sess-1', liveReply, '2026-12-06T10:01:00Z');
      seedCaptureBoundPain(workspaceDir, 'sess-1');
      await seedCaptureBoundTask(workspaceDir, 'sess-1', 'succeeded');
      // the host recorded that same run as two intermediate messages, each carrying the run id
      const store = makeTranscriptStoreWith(dir, [
        ['user', 'original task text', '2026-12-06T10:00:00Z'],
        ['assistant', 'First intermediate step of the run, then the second', '2026-12-06T10:01:00Z', 'run-live-1'],
        ['assistant', 'intermediate step of the same run.', '2026-12-06T10:01:30Z', 'run-live-1'],
        ['user', 'compressed user follow-up', '2026-12-06T10:02:00Z'],
      ]);

      const outcome = await runPainEvidenceRecovery({ workspaceDir, painId: 'pain-x', mode: 'execute', nowIso: '2026-12-13T10:50:00Z', openclawAgentDbs: [store] });

      expect(outcome).toEqual(expect.objectContaining({
        status: 'recovered', userTurnsFilled: 0, userTurnsInserted: 0, assistantTurnsInserted: 0, alreadyRecovered: true, reopened: false,
      }));
      const state = new Database(join(workspaceDir, '.pd', 'state.db'), { readonly: true });
      try {
        expect((state.prepare('SELECT status FROM tasks WHERE task_id = ?').get('diagnosis_pain-x') as { status: string }).status).toBe('succeeded');
      } finally { state.close(); }
      const check = new Database(trajectoryPath, { readonly: true });
      try {
        expect((check.prepare("SELECT COUNT(*) AS n FROM assistant_turns WHERE session_id = 'sess-1'").get() as { n: number }).n).toBe(1);
      } finally { check.close(); }
      rmSync(workspaceDir, { recursive: true, force: true });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('re-opens a completed family exactly when an Owner turn the capture missed is recovered', async () => {
    const dir = makeTempDir();
    try {
      const workspaceDir = makeWorkspace();
      const trajectoryPath = join(workspaceDir, '.state', 'trajectory.db');
      createTrajectoryDb(trajectoryPath);
      const traj = new Database(trajectoryPath);
      traj.prepare('INSERT INTO user_turns (session_id, turn_index, raw_text, created_at) VALUES (?, ?, ?, ?)').run('sess-1', 0, 'original task text', '2026-12-06T10:00:00Z');
      traj.close();
      seedLiveAssistantReply(trajectoryPath, 'sess-1', 'assistant reply', '2026-12-06T10:01:00Z');
      seedCaptureBoundPain(workspaceDir, 'sess-1');
      await seedCaptureBoundTask(workspaceDir, 'sess-1', 'succeeded');

      // the store holds a later Owner turn ("compressed user follow-up") that the capture missed
      const outcome = await runPainEvidenceRecovery({ workspaceDir, painId: 'pain-x', mode: 'execute', nowIso: '2026-12-13T10:50:00Z', openclawAgentDbs: [makeTranscriptStore(dir)] });

      expect(outcome).toEqual(expect.objectContaining({
        status: 'recovered', userTurnsInserted: 1, assistantTurnsInserted: 0, alreadyRecovered: false, reopened: true,
      }));
      expect(countSessionUserTurns(workspaceDir)).toBe(2);
      rmSync(workspaceDir, { recursive: true, force: true });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses with the retryable binding_unreadable — never the permanent binding_anchor_not_found — when the capture binding cannot be read', async () => {
    const dir = makeTempDir();
    try {
      const workspaceDir = makeWorkspace();
      await seedCaptureBoundTask(workspaceDir, 'sess-1');
      // the trajectory store exists but is damaged
      writeFileSync(join(workspaceDir, '.state', 'trajectory.db'), 'not a sqlite file at all');

      const outcome = await runPainEvidenceRecovery({ workspaceDir, painId: 'pain-x', mode: 'execute', nowIso: '2026-12-13T10:50:00Z', openclawAgentDbs: [makeTranscriptStore(dir)] });

      expect(outcome).toEqual(expect.objectContaining({
        status: 'refused', reason: 'binding_unreadable', nextAction: expect.stringContaining('retries next cycle'),
      }));
      expect(await readTaskPayload(workspaceDir)).not.toHaveProperty('evidenceRecovery');
      rmSync(workspaceDir, { recursive: true, force: true });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // Review finding (PR #3065): recovery wrote the missing Owner turns BEFORE
  // it looked for a lease. A diagnosis already running could finish
  // `succeeded` on the pre-recovery evidence, and since the patrol then saw
  // complete counts nothing ever re-opened the family.
  it('mutates nothing while the diagnosis family is in flight, then recovers the evidence together with the family re-open', async () => {
    const dir = makeTempDir();
    try {
      const workspaceDir = makeWorkspace();
      const trajectoryPath = join(workspaceDir, '.state', 'trajectory.db');
      createTrajectoryDb(trajectoryPath);
      const traj = new Database(trajectoryPath);
      traj.prepare('INSERT INTO user_turns (session_id, turn_index, raw_text, created_at) VALUES (?, ?, ?, ?)').run('sess-1', 0, 'original task text', '2026-12-06T10:00:00Z');
      traj.close();
      seedLiveAssistantReply(trajectoryPath, 'sess-1', 'assistant reply', '2026-12-06T10:01:00Z');
      seedCaptureBoundPain(workspaceDir, 'sess-1');
      await seedCaptureBoundTask(workspaceDir, 'sess-1', 'succeeded');
      // the host store holds a later Owner turn the capture missed
      const transcriptDb = makeTranscriptStore(dir);
      const run = (mode: 'preview' | 'execute') => runPainEvidenceRecovery({ workspaceDir, painId: 'pain-x', mode, nowIso: '2026-12-13T10:50:00Z', openclawAgentDbs: [transcriptDb] });
      const statePath = join(workspaceDir, '.pd', 'state.db');
      const auditPath = join(workspaceDir, '.state', 'recovery_actions.jsonl');

      // 1) the parent diagnosis holds a live lease → nothing is written
      //    (the store's lease trigger requires a new lease_generation per acquisition)
      const state = new Database(statePath);
      const acquireLease = (taskId: string, expiresAt: string): void => {
        state.prepare("UPDATE tasks SET status = 'leased', lease_owner = ?, lease_expires_at = ?, lease_generation = COALESCE(lease_generation, 0) + 1 WHERE task_id = ?")
          .run('diagnostician', expiresAt, taskId);
      };
      acquireLease('diagnosis_pain-x', new Date(Date.now() + 60_000).toISOString());
      expect(await run('execute')).toEqual(expect.objectContaining({ status: 'deferred', reason: 'diagnosis_in_flight', leased: ['diagnosis_pain-x'] }));
      expect(countSessionUserTurns(workspaceDir)).toBe(1);
      expect(existsSync(auditPath)).toBe(false);
      expect(await readTaskPayload(workspaceDir)).not.toHaveProperty('evidenceRecovery');
      // a preview is read-only and is never deferred
      expect((await run('preview')).status).toBe('preview');

      // 2) a stage task alone holds the live lease (the parent has finished) → still nothing
      state.prepare("UPDATE tasks SET status = 'succeeded', lease_owner = NULL, lease_expires_at = NULL WHERE task_id = ?").run('diagnosis_pain-x');
      const stageId = 'diag_rootcause-diagnosis_pain-x';
      const handle = await createRuntimeStateHandle({ workspaceDir, readonly: false });
      try {
        await handle.stateManager.createTask({ taskId: stageId, taskKind: 'diagnostician', inputRef: 'pain-x', status: 'pending', attemptCount: 0, maxAttempts: 3 });
      } finally {
        await handle.close();
      }
      acquireLease(stageId, new Date(Date.now() + 60_000).toISOString());
      expect(await run('execute')).toEqual(expect.objectContaining({ status: 'deferred', leased: [stageId] }));
      expect(countSessionUserTurns(workspaceDir)).toBe(1);

      // 3) the lease has expired — nothing is in flight: evidence recovered AND the finished family re-opened together
      state.prepare('UPDATE tasks SET lease_expires_at = ? WHERE task_id = ?').run(new Date(Date.now() - 60_000).toISOString(), stageId);
      state.close();
      expect(await run('execute')).toEqual(expect.objectContaining({ status: 'recovered', userTurnsInserted: 1, reopened: true }));
      expect(countSessionUserTurns(workspaceDir)).toBe(2);
      const after = new Database(statePath, { readonly: true });
      try {
        expect(after.prepare('SELECT status, lease_owner FROM tasks WHERE task_id = ?').get(stageId)).toEqual({ status: 'pending', lease_owner: null });
        expect(after.prepare('SELECT status FROM tasks WHERE task_id = ?').get('diagnosis_pain-x')).toEqual({ status: 'pending' });
      } finally {
        after.close();
      }
      rmSync(workspaceDir, { recursive: true, force: true });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // Review finding (PR #3065, second pass): the in-flight check and the
  // evidence write are not one transaction. A diagnosis that took a lease
  // after the check read the pre-recovery evidence, finished `succeeded`, and
  // — the counts being complete — nothing ever re-opened the family. A durable
  // reopen request is now written ahead of the evidence and fulfilled by the
  // next run, whatever the counts say.
  it('leaves a durable reopen request when a diagnosis leases the family between the in-flight check and the hand-off, and fulfills it on the next run', async () => {
    const dir = makeTempDir();
    try {
      const workspaceDir = makeWorkspace();
      const trajectoryPath = join(workspaceDir, '.state', 'trajectory.db');
      createTrajectoryDb(trajectoryPath);
      const traj = new Database(trajectoryPath);
      traj.prepare('INSERT INTO user_turns (session_id, turn_index, raw_text, created_at) VALUES (?, ?, ?, ?)').run('sess-1', 0, 'original task text', '2026-12-06T10:00:00Z');
      traj.close();
      seedCaptureBoundPain(workspaceDir, 'sess-1');
      await seedCaptureBoundTask(workspaceDir, 'sess-1', 'succeeded');
      // the host store holds a later Owner turn the capture missed
      const transcriptDb = makeTranscriptStore(dir);
      const statePath = join(workspaceDir, '.pd', 'state.db');
      const state = new Database(statePath);
      const acquireLease = (taskId: string, expiresAt: string): void => {
        state.prepare("UPDATE tasks SET status = 'leased', lease_owner = ?, lease_expires_at = ?, lease_generation = COALESCE(lease_generation, 0) + 1 WHERE task_id = ?")
          .run('diagnostician', expiresAt, taskId);
      };
      const taskStatus = (): string => (state.prepare('SELECT status FROM tasks WHERE task_id = ?').get('diagnosis_pain-x') as { status: string }).status;

      // 1) the race: a diagnosis leases the family while recovery is between
      //    its in-flight check and its write. That is exactly where the runner
      //    first reads the caller-provided store list.
      let raced = false;
      const racingRun = runPainEvidenceRecovery(new Proxy({
        workspaceDir, painId: 'pain-x', mode: 'execute', nowIso: '2026-12-13T10:50:00Z', openclawAgentDbs: [transcriptDb],
      }, {
        get(target, key, receiver) {
          if (key === 'openclawAgentDbs' && !raced) {
            raced = true;
            acquireLease('diagnosis_pain-x', new Date(Date.now() + 60_000).toISOString());
          }
          return Reflect.get(target, key, receiver);
        },
      }));
      expect(await racingRun).toEqual(expect.objectContaining({
        status: 'partial_lease_conflict', leased: ['diagnosis_pain-x'], reopenPending: true,
      }));
      // the evidence landed, the family is still the running diagnosis's, and the request is on record
      expect(countSessionUserTurns(workspaceDir)).toBe(2);
      expect(taskStatus()).toBe('leased');
      expect(readRecoveryAttempts(workspaceDir)['pain-x']).toMatchObject({ attempts: 0, terminalReason: null, reopenPending: true });

      // 2) that diagnosis finishes on the pre-recovery evidence; the counts are complete now —
      //    only the request says a diagnosis over the recovered turn is still owed
      state.prepare("UPDATE tasks SET status = 'succeeded', lease_owner = NULL, lease_expires_at = NULL WHERE task_id = ?").run('diagnosis_pain-x');
      expect(classifyPainEvidenceCompleteness({ trajectoryDbPath: trajectoryPath, painId: 'pain-x', boundSessionId: 'sess-1', transcriptUserTurnCount: 2 }).status).toBe('complete');

      // 3) the next run fulfills the request: the family is re-opened although nothing new was recovered
      const next = await runPainEvidenceRecovery({ workspaceDir, painId: 'pain-x', mode: 'execute', nowIso: '2026-12-13T10:55:00Z', openclawAgentDbs: [transcriptDb] });
      expect(next).toEqual(expect.objectContaining({ status: 'recovered', userTurnsInserted: 0, alreadyRecovered: true, reopened: true }));
      expect(taskStatus()).toBe('pending');
      // the request is answered; the pain's bookkeeping is otherwise as it was
      expect(readRecoveryAttempts(workspaceDir)['pain-x']).toEqual({ attempts: 0, lastAttemptAt: '2026-12-13T10:50:00Z', terminalReason: null });
      state.close();
      rmSync(workspaceDir, { recursive: true, force: true });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('owes no re-open when a lost race follows a run that recovered nothing', async () => {
    const dir = makeTempDir();
    try {
      const workspaceDir = makeWorkspace();
      const trajectoryPath = join(workspaceDir, '.state', 'trajectory.db');
      createTrajectoryDb(trajectoryPath);
      const traj = new Database(trajectoryPath);
      traj.prepare('INSERT INTO user_turns (session_id, turn_index, raw_text, created_at) VALUES (?, ?, ?, ?)').run('sess-1', 0, 'original task text', '2026-12-06T10:00:00Z');
      traj.prepare('INSERT INTO user_turns (session_id, turn_index, raw_text, created_at) VALUES (?, ?, ?, ?)').run('sess-1', 1, 'compressed user follow-up', '2026-12-06T10:02:00Z');
      traj.close();
      seedLiveAssistantReply(trajectoryPath, 'sess-1', 'assistant reply', '2026-12-06T10:01:00Z');
      seedCaptureBoundPain(workspaceDir, 'sess-1');
      // the family is queued, not finished
      await seedCaptureBoundTask(workspaceDir, 'sess-1', 'pending');
      const transcriptDb = makeTranscriptStore(dir);
      const state = new Database(join(workspaceDir, '.pd', 'state.db'));
      try {
        let raced = false;
        const outcome = await runPainEvidenceRecovery(new Proxy({
          workspaceDir, painId: 'pain-x', mode: 'execute', nowIso: '2026-12-13T10:50:00Z', openclawAgentDbs: [transcriptDb],
        }, {
          get(target, key, receiver) {
            if (key === 'openclawAgentDbs' && !raced) {
              raced = true;
              state.prepare("UPDATE tasks SET status = 'leased', lease_owner = 'diagnostician', lease_expires_at = ?, lease_generation = COALESCE(lease_generation, 0) + 1 WHERE task_id = ?")
                .run(new Date(Date.now() + 60_000).toISOString(), 'diagnosis_pain-x');
            }
            return Reflect.get(target, key, receiver);
          },
        }));
        expect(outcome).toEqual(expect.objectContaining({ status: 'partial_lease_conflict', reopenPending: false }));
        // the request written ahead of the backfill is answered again: nothing landed, nothing is owed
        expect(readRecoveryAttempts(workspaceDir)['pain-x']).toEqual({ attempts: 0, lastAttemptAt: '2026-12-13T10:50:00Z', terminalReason: null });
      } finally {
        state.close();
      }
      rmSync(workspaceDir, { recursive: true, force: true });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // Review finding (PR #3065, fourth pass, correction): the re-open a pending
  // request asks for needs nothing but the pain id, yet it sat behind the
  // binding. A binding that could not be read on a later cycle refused the
  // run first; the patrol booked that refusal against the budget or as
  // terminal, and the evidence stayed behind a finished diagnosis. A pending
  // request is now honored before the binding is consulted.
  it('honors a pending reopen request before a binding that has become unreadable — the family is re-opened, then the run refuses', async () => {
    const dir = makeTempDir();
    try {
      const workspaceDir = makeWorkspace();
      const trajectoryPath = join(workspaceDir, '.state', 'trajectory.db');
      createTrajectoryDb(trajectoryPath);
      seedCaptureBoundPain(workspaceDir, 'sess-1');
      await seedCaptureBoundTask(workspaceDir, 'sess-1', 'succeeded');
      // an earlier run landed evidence and lost the race for the family; the
      // budget is nearly spent, so one more refusal would end the request
      writeRecoveryAttempt(workspaceDir, 'pain-x', { attempts: 2, lastAttemptAt: '2026-12-13T10:50:00Z', terminalReason: null, reopenPending: true });
      // the store is damaged on the next cycle — the binding cannot be read
      writeFileSync(trajectoryPath, 'not a sqlite file at all');
      const state = new Database(join(workspaceDir, '.pd', 'state.db'));
      try {
        const outcome = await runPainEvidenceRecovery({ workspaceDir, painId: 'pain-x', mode: 'execute', nowIso: '2026-12-13T10:55:00Z', openclawAgentDbs: [makeTranscriptStore(dir)] });

        // the refusal is about further recovery only
        expect(outcome).toEqual(expect.objectContaining({ status: 'refused', reason: 'binding_unreadable' }));
        // the request was honored first: the finished family runs again over the evidence that landed
        expect(state.prepare('SELECT status FROM tasks WHERE task_id = ?').get('diagnosis_pain-x')).toEqual({ status: 'pending' });
        expect(readRecoveryAttempts(workspaceDir)['pain-x']).toEqual({ attempts: 2, lastAttemptAt: '2026-12-13T10:50:00Z', terminalReason: null });
      } finally {
        state.close();
      }
      rmSync(workspaceDir, { recursive: true, force: true });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps a pending reopen request waiting — not refused — while its family is in flight and the binding is unreadable', async () => {
    const dir = makeTempDir();
    try {
      const workspaceDir = makeWorkspace();
      const trajectoryPath = join(workspaceDir, '.state', 'trajectory.db');
      createTrajectoryDb(trajectoryPath);
      seedCaptureBoundPain(workspaceDir, 'sess-1');
      await seedCaptureBoundTask(workspaceDir, 'sess-1', 'succeeded');
      writeRecoveryAttempt(workspaceDir, 'pain-x', { attempts: 2, lastAttemptAt: '2026-12-13T10:50:00Z', terminalReason: null, reopenPending: true });
      writeFileSync(trajectoryPath, 'not a sqlite file at all');
      const transcriptDb = makeTranscriptStore(dir);
      const state = new Database(join(workspaceDir, '.pd', 'state.db'));
      const taskStatus = (): string => (state.prepare('SELECT status FROM tasks WHERE task_id = ?').get('diagnosis_pain-x') as { status: string }).status;
      try {
        // 1) a diagnosis is running: refusing now would end the request before the re-open it asks for
        state.prepare("UPDATE tasks SET status = 'leased', lease_owner = 'diagnostician', lease_expires_at = ?, lease_generation = COALESCE(lease_generation, 0) + 1 WHERE task_id = ?")
          .run(new Date(Date.now() + 60_000).toISOString(), 'diagnosis_pain-x');
        expect(await runPainEvidenceRecovery({ workspaceDir, painId: 'pain-x', mode: 'execute', nowIso: '2026-12-13T10:55:00Z', openclawAgentDbs: [transcriptDb] }))
          .toEqual(expect.objectContaining({ status: 'deferred', leased: ['diagnosis_pain-x'], sessionId: null }));
        expect(taskStatus()).toBe('leased');
        expect(readRecoveryAttempts(workspaceDir)['pain-x']).toMatchObject({ attempts: 2, terminalReason: null, reopenPending: true });

        // 2) that diagnosis finished: the request is honored, then the same refusal is reported
        state.prepare("UPDATE tasks SET status = 'succeeded', lease_owner = NULL, lease_expires_at = NULL WHERE task_id = ?").run('diagnosis_pain-x');
        expect(await runPainEvidenceRecovery({ workspaceDir, painId: 'pain-x', mode: 'execute', nowIso: '2026-12-13T11:00:00Z', openclawAgentDbs: [transcriptDb] }))
          .toEqual(expect.objectContaining({ status: 'refused', reason: 'binding_unreadable' }));
        expect(taskStatus()).toBe('pending');
        expect(readRecoveryAttempts(workspaceDir)['pain-x']).toEqual({ attempts: 2, lastAttemptAt: '2026-12-13T10:50:00Z', terminalReason: null });
      } finally {
        state.close();
      }
      rmSync(workspaceDir, { recursive: true, force: true });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
