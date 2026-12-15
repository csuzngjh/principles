/**
 * pain-evidence-backfill.ts — SPEC-PD-PAIN-EVIDENCE-RECOVERY-001 (D2/D3).
 *
 * Completes censored capture in PD's own trajectory.db using turns recovered
 * from the host transcript (see openclaw-transcript-reader.ts):
 *
 *  - user turns: the empty skeleton rows written by live capture ARE those
 *    turns — filling their empty text fields completes the capture, it does
 *    not rewrite history. Rows are matched chronologically (capture order
 *    equals transcript order); any row that already has text is NEVER
 *    touched;
 *  - user turns never even skeletoned (a capture gap anywhere in the
 *    session, not only at its tail) are inserted as fresh rows; every visible
 *    host turn is accounted against the local rows by text, so a message the
 *    host recorded twice is recovered twice. Identity is the FULL text: the
 *    reader returns every message live capture could have inlined uncut, and
 *    caps a longer one at one character MORE than any inlined message can
 *    have — so a captured message never reaches here as a prefix of another
 *    one, and a capped copy never equals a captured message;
 *  - assistant turns: rows that never existed are inserted fresh with
 *    explicit backfill provenance markers (run_id `pd-backfill`), idempotent
 *    by exact text. A chunk is present only inside a reply of its OWN run: live
 *    capture stores one full-text row per run carrying the host run id, and
 *    the transcript event carries the same id. Containment by any other row
 *    (a derived backfill row, an earlier reply that happens to contain the
 *    text) would swallow an independent reply and lose its point in time. A
 *    chunk the host recorded without a run identity has exact-text identity
 *    only — never containment;
 *  - binding correlation is first-party: the pain's own submit tool_calls
 *    row carries session_id / turn_id / tool_use_id — no host data needed
 *    for identity.
 *
 * Every mutation produces a per-row witness so the caller can write the
 * governance audit ledger; partial completion is reported as partial,
 * never as complete (EP-03). Never throws: untrusted rows are validated
 * and counted, not fatal (rc-1).
 */
import Database from 'better-sqlite3';
import { SENTINEL_SESSION_IDS } from '@principles/core/runtime';
import type { RecoveredTranscriptTurn } from './openclaw-transcript-reader.js';

const BACKFILL_RUN_ID = 'pd-backfill';

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
const EXCERPT_CHARS = 500;

export type PainSubmissionCorrelation =
  | {
      readonly status: 'ok';
      readonly sessionId: string;
      readonly turnId: string | null;
      readonly toolUseId: string | null;
      readonly submittedAt: string;
    }
  | { readonly status: 'not_found' };

/**
 * Correlate a pain id to the host session that submitted it, using PD's own
 * tool_calls rows. Tool metadata is not consent-gated, so this evidence is
 * already first-party. Latest matching row wins (a pain retried through MCP
 * may appear more than once; the winning row is the successful submission,
 * identifiable by its result_preview carrying the pain receipt id).
 */
export function correlatePainSubmission(trajectoryDbPath: string, painId: string): PainSubmissionCorrelation {
  let db: Database.Database;
  try {
    db = new Database(trajectoryDbPath, { readonly: true, fileMustExist: true });
  } catch {
    return { status: 'not_found' };
  }
  try {
    const escapedPainId = painId.replace(/[\\%_]/g, '\\$&');
    const likePattern = `%${escapedPainId}%`;
    const rows = db.prepare(
      `SELECT session_id, turn_id, tool_use_id, created_at FROM tool_calls
       WHERE tool_name LIKE '%submit_pain%' AND (params_json LIKE ? ESCAPE '\\' OR result_preview LIKE ? ESCAPE '\\')
       ORDER BY created_at DESC`,
    ).all(likePattern, likePattern) as { session_id: string | null; turn_id: string | null; tool_use_id: string | null; created_at: string }[];
    const hit = rows.find((row) => typeof row.session_id === 'string' && row.session_id.length > 0 && row.session_id !== 'cli');
    if (!hit) return { status: 'not_found' };
    return {
      status: 'ok',
      sessionId: hit.session_id as string,
      turnId: hit.turn_id,
      toolUseId: hit.tool_use_id,
      submittedAt: hit.created_at,
    };
  } catch {
    return { status: 'not_found' };
  } finally {
    try { db.close(); } catch { /* readonly close failure immaterial */ }
  }
}

/**
 * Exact user_turn row match by byte-identical text inside ONE session
 * (production incident 2026-12-15). Used to join a host-transcript admission
 * turn onto PD's own persisted user_turns row so the pain's target identity
 * becomes `user-turn-row:<rowid>` — an exact identity, never a positional or
 * recency guess. Zero matches and multiple matches are both a miss: a
 * repeated identical message is genuinely ambiguous and must not be pinned.
 */
export type ExactUserTurnRowMatch =
  | { readonly status: 'unique'; readonly rowId: number }
  | { readonly status: 'none' }
  | { readonly status: 'ambiguous'; readonly matches: number }
  | { readonly status: 'db_unreadable'; readonly reason: string };

export function matchExactUserTurnRow(
  trajectoryDbPath: string,
  sessionId: string,
  text: string,
): ExactUserTurnRowMatch {
  let db: Database.Database;
  try {
    db = new Database(trajectoryDbPath, { readonly: true, fileMustExist: true });
  } catch (err) {
    return { status: 'db_unreadable', reason: String(err instanceof Error ? err.message : err).slice(0, 200) };
  }
  try {
    // Rows are untrusted (rc-1/rc-4): validate the shape instead of asserting
    // it — a row of unexpected shape is a read failure, never silent absence.
    const rows: unknown[] = db.prepare(
      `SELECT id FROM user_turns WHERE session_id = ? AND raw_text = ? ORDER BY id ASC LIMIT 3`,
    ).all(sessionId, text);
    if (!rows.every((row): row is { id: number } => isPlainRecord(row) && typeof row.id === 'number')) {
      return { status: 'db_unreadable', reason: 'user_turns rows have an unexpected shape' };
    }
    if (rows.length === 0) return { status: 'none' };
    if (rows.length > 1) return { status: 'ambiguous', matches: rows.length };
    const [only] = rows;
    if (only === undefined) return { status: 'none' };
    return { status: 'unique', rowId: only.id };
  } catch (err) {
    return { status: 'db_unreadable', reason: String(err instanceof Error ? err.message : err).slice(0, 200) };
  } finally {
    try { db.close(); } catch { /* readonly close failure immaterial */ }
  }
}

export interface BackfillWitness {
  readonly kind: 'user_turn_filled' | 'user_turn_inserted' | 'assistant_turn_inserted' | 'user_turn_already_present' | 'assistant_turn_already_present';
  readonly sessionId: string;
  readonly seq: number;
  readonly rowId: number | null;
  readonly timestamp: string;
  readonly textBytes: number;
}

export interface BackfillOutcome {
  readonly status: 'ok';
  readonly userTurnsFilled: number;
  readonly userTurnsInserted: number;
  readonly userTurnsAlreadyPresent: number;
  readonly userTurnsUnmatched: number;
  readonly assistantTurnsInserted: number;
  readonly assistantTurnsAlreadyPresent: number;
  readonly witnesses: BackfillWitness[];
}

export type BackfillResult =
  | BackfillOutcome
  | { readonly status: 'db_unwritable'; readonly reason: string };

/**
 * Backfill one session's turns into trajectory.db. Idempotent: a second run
 * fills nothing and reports the already-present witnesses. Never throws.
 */
export function backfillSessionTurns(input: {
  readonly trajectoryDbPath: string;
  readonly sessionId: string;
  readonly turns: readonly RecoveredTranscriptTurn[];
  readonly nowIso: string;
}): BackfillResult {
  let db: Database.Database;
  try {
    db = new Database(input.trajectoryDbPath);
    db.pragma('journal_mode = WAL');
  } catch (err) {
    return { status: 'db_unwritable', reason: String(err instanceof Error ? err.message : err).slice(0, 200) };
  }
  try {
    const witnesses: BackfillWitness[] = [];
    let filled = 0;
    let insertedUser = 0;
    let alreadyUser = 0;
    let insertedAssistant = 0;
    let alreadyAssistant = 0;

    const runTx = db.transaction(() => {
      // --- user turns: align skeletons positionally with transcript user turns ---
      // Skeleton rows are written in capture order (= transcript order). Aligning
      // by chronological index ensures an already-captured earlier turn never
      // shifts later empty skeletons onto the wrong transcript text.
      const skeletons = db.prepare(
        `SELECT id, turn_index, raw_text FROM user_turns WHERE session_id = ? ORDER BY turn_index ASC, id ASC`,
      ).all(input.sessionId) as { id: number; turn_index: number; raw_text: string | null }[];
      const transcriptUsers = input.turns.filter((t) => t.role === 'user');
      const pairCount = Math.min(skeletons.length, transcriptUsers.length);
      // Transcript indices a skeleton consumed above — accounted for once.
      const filledFrom = new Set<number>();
      const fillStmt = db.prepare(
        `UPDATE user_turns SET raw_text = ?, raw_excerpt = ? WHERE id = ? AND (raw_text IS NULL OR raw_text = '')`,
      );
      for (let i = 0; i < skeletons.length; i += 1) {
        const row = skeletons[i] as { id: number; turn_index: number; raw_text: string | null };
        if (row.raw_text !== null && row.raw_text.length > 0) {
          alreadyUser += 1;
          continue;
        }
        if (i >= pairCount) continue;
        const turn = transcriptUsers[i] as { role: 'user' | 'assistant'; seq: number; timestamp: string | null; text: string };
        const info = fillStmt.run(turn.text, turn.text.slice(0, EXCERPT_CHARS), row.id);
        if (info.changes > 0) {
          filled += 1;
          filledFrom.add(i);
          witnesses.push({
            kind: 'user_turn_filled', sessionId: input.sessionId, seq: turn.seq,
            rowId: row.id, timestamp: turn.timestamp ?? input.nowIso, textBytes: turn.text.length,
          });
        }
      }

      // --- user turns never captured (D1(b), review P2 PR #2968). Inserted as
      // fresh rows continuing after the max existing turn_index, idempotent by
      // content (raw_text), since zero local rows can never prove completeness.
      // A capture gap is not only a tail: the hook can miss an Owner turn in
      // the MIDDLE of a session, and the host records some texts more than once
      // (restart re-injections, an Owner message sent twice). Appending only
      // the turns beyond the skeleton count left a mid-session gap unrecoverable
      // and kept the local count short of the host count forever, so the patrol
      // spent its whole retry budget on a false terminal verdict (real workspace
      // 2026-12-14: 27 of 32 captured, one Owner message missing mid-session).
      // Every visible host turn is therefore accounted against the local rows
      // turn by turn: a turn is present while an unfilled local row still
      // carries its text, otherwise it is inserted. Positional zip-filling above
      // is only exact when skeletons form a prefix of the transcript sequence
      // (documented limitation); these inserts carry their own original
      // timestamps, so a reader that orders a session by event time presents
      // them where the Owner said them.
      const localTextRemaining = new Map<string, number>();
      for (const row of skeletons) {
        if (row.raw_text !== null && row.raw_text.length > 0) {
          localTextRemaining.set(row.raw_text, (localTextRemaining.get(row.raw_text) ?? 0) + 1);
        }
      }
      const maxIndex = db.prepare(
        `SELECT COALESCE(MAX(turn_index), -1) AS m FROM user_turns WHERE session_id = ?`,
      ).get(input.sessionId) as { m: number };
      let nextIndex = maxIndex.m + 1;
      const insertUserStmt = db.prepare(
        `INSERT INTO user_turns (session_id, turn_index, raw_text, raw_excerpt, correction_detected, created_at) VALUES (?, ?, ?, ?, 0, ?)`,
      );
      for (let i = 0; i < transcriptUsers.length; i += 1) {
        if (filledFrom.has(i)) continue;
        const turn = transcriptUsers[i];
        if (turn === undefined) continue;
        // Identity is the full text. The reader returns every message live
        // capture could have inlined uncut, so an inlined local row is never
        // longer than its turn: equality of the two IS equality of the
        // messages. Matching a shared prefix instead would let one long
        // message settle another that differs only past the prefix (review
        // finding on PR #3065).
        const remaining = localTextRemaining.get(turn.text) ?? 0;
        if (remaining > 0) {
          localTextRemaining.set(turn.text, remaining - 1);
          // Only a turn beyond the local skeleton count is witnessed: inside it,
          // presence is the normal captured state, not a recovery observation.
          if (i >= skeletons.length) {
            witnesses.push({
              kind: 'user_turn_already_present', sessionId: input.sessionId, seq: turn.seq,
              rowId: null, timestamp: turn.timestamp ?? input.nowIso, textBytes: turn.text.length,
            });
          }
          continue;
        }
        const ts = turn.timestamp ?? input.nowIso;
        const info = insertUserStmt.run(input.sessionId, nextIndex, turn.text, turn.text.slice(0, EXCERPT_CHARS), ts);
        nextIndex += 1;
        insertedUser += 1;
        witnesses.push({
          kind: 'user_turn_inserted', sessionId: input.sessionId, seq: turn.seq,
          rowId: Number(info.lastInsertRowid), timestamp: ts, textBytes: turn.text.length,
        });
      }

      // --- assistant turns: insert fresh rows, idempotent by exact text ---
      const transcriptAssistants = input.turns.filter((t) => t.role === 'assistant');
      const existsByTextStmt = db.prepare(
        `SELECT COUNT(*) AS n FROM assistant_turns WHERE session_id = ? AND raw_text = ?`,
      );
      // Live capture stores ONE full-text row per assistant run while the host
      // records the same run as several intermediate messages. Exact-text
      // identity therefore reported every chunk of an already-captured run as
      // new evidence: redundant rows, and worse a false "new material" verdict
      // that re-opened a completed diagnosis family (real workspace 2026-12-14:
      // 319 of 320 chunks already contained in 27 captured rows).
      // A chunk is present only inside a reply of its OWN run. Both sides carry
      // the host run id (`assistant_turns.run_id` of a live-captured row,
      // `message.__openclaw.runId` of the transcript event), so membership is
      // proven, not inferred from text: on the real store 749 chunks are
      // contained by a row of their own run and 2 by a row of another run —
      // two replies that repeat each other's text. Containment by any other
      // row (an earlier reply that happens to contain the text, a row this
      // backfill derived) swallowed such an independent reply as "already
      // present" and lost its own point in time (review findings on PR
      // #3065). The second arm is this backfill's own earlier insert of the
      // very chunk (run-id, timestamp and text together).
      const existsInOwnRunStmt = db.prepare(
        `SELECT COUNT(*) AS n FROM assistant_turns WHERE session_id = ? AND (
           (run_id = ? AND run_id <> ? AND (instr(sanitized_text, ?) > 0 OR instr(COALESCE(raw_text, ''), ?) > 0))
           OR (run_id = ? AND (? IS NULL OR created_at = ?) AND raw_text = ?))`,
      );
      const insertStmt = db.prepare(
        `INSERT INTO assistant_turns (session_id, run_id, provider, model, raw_text, sanitized_text, usage_json, empathy_signal_json, raw_excerpt, created_at)
         VALUES (?, ?, 'backfill', 'unknown', ?, ?, '{}', '{}', ?, ?)`,
      );
      for (const turn of transcriptAssistants) {
        // Without a run identity nothing can prove that a containing reply and
        // the chunk belong to the same run, so only an EQUAL text is presence —
        // never a same-timestamp row with a different text.
        const present = turn.runId !== null
          ? (existsInOwnRunStmt.get(input.sessionId, turn.runId, BACKFILL_RUN_ID, turn.text, turn.text, BACKFILL_RUN_ID, turn.timestamp, turn.timestamp, turn.text) as { n: number }).n > 0
          : (existsByTextStmt.get(input.sessionId, turn.text) as { n: number }).n > 0;
        if (present) {
          alreadyAssistant += 1;
          continue;
        }
        const ts = turn.timestamp ?? input.nowIso;
        const info = insertStmt.run(input.sessionId, BACKFILL_RUN_ID, turn.text, turn.text, turn.text.slice(0, EXCERPT_CHARS), ts);
        insertedAssistant += 1;
        witnesses.push({
          kind: 'assistant_turn_inserted', sessionId: input.sessionId, seq: turn.seq,
          rowId: Number(info.lastInsertRowid), timestamp: ts, textBytes: turn.text.length,
        });
      }
    });
    runTx();

    return {
      status: 'ok',
      userTurnsFilled: filled,
      userTurnsInserted: insertedUser,
      userTurnsAlreadyPresent: alreadyUser,
      userTurnsUnmatched: Math.max(0, input.turns.filter((t) => t.role === 'user').length - filled - alreadyUser - insertedUser),
      assistantTurnsInserted: insertedAssistant,
      assistantTurnsAlreadyPresent: alreadyAssistant,
      witnesses,
    };
  } catch (err) {
    return { status: 'db_unwritable', reason: String(err instanceof Error ? err.message : err).slice(0, 200) };
  } finally {
    try { db.close(); } catch { /* close failure immaterial */ }
  }
}

// ── Pain session re-anchoring (Owner decision 2026-12-08, option A) ─────────
//
// `pain_events.session_id` semantically names the session where the painful
// BEHAVIOR occurred — that is what evidence consumers (the behavior-example
// pack assembler above all) match Owner-selected tool calls against. For
// host-detected pains capture session and behavior session coincide; for
// MCP-ingested pains whose host-session claim never verified, the capture
// write stores the sentinel spelling (`cli`/`unknown`) — a placeholder the
// ingestion parser itself refuses as a real correlation, not provenance.
// The submit-row correlation IS first-party verified evidence of the host
// session, so once recovery has it, re-anchoring the sentinel rows completes
// the capture record exactly like filling an empty skeleton turn completes
// its turn: the sentinel was never data. A REAL differing session is capture
// provenance and is never overwritten — it surfaces as a conflict.

export type PainSessionAnchorDecision =
  | { readonly status: 'reanchorable'; readonly sentinelRows: number }
  | { readonly status: 'already_anchored' }
  | { readonly status: 'conflict_real_session'; readonly currentSessionId: string }
  | { readonly status: 'pain_row_not_found' };

function isSentinelOrEmptySession(value: string | null): boolean {
  return value === null || value.trim().length === 0 || SENTINEL_SESSION_IDS.has(value.trim());
}

function isPainSessionRow(value: unknown): value is { session_id: string | null } {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const sessionId: unknown = Reflect.get(value, 'session_id');
  return sessionId === null || typeof sessionId === 'string';
}

export type PainCaptureBinding =
  | { readonly status: 'bound'; readonly sessionId: string }
  | { readonly status: 'unbound'; readonly reason: 'pain_row_not_found' | 'sentinel_session' | 'ambiguous_sessions' }
  /** The store could not be read or a row could not be classified — neither
   *  a binding nor proof that none exists (rc-9). The caller must retry, never
   *  record a permanent verdict on it. */
  | { readonly status: 'unreadable'; readonly reason: string };

/**
 * Read the session PD's OWN capture bound a pain to (`pain_events.session_id`
 * for the canonical pain id). Host-detected and Owner-approved Inbox pains are
 * written with the real session the hook saw — first-party capture provenance,
 * not a claim. Only MCP-ingested pains whose host-session claim never verified
 * store the sentinel spelling; those stay unbound here and still need the
 * submit-row correlation. Every row must agree: a pain recorded against two
 * different real sessions is provenance to surface, never a binding to pick.
 *
 * A failed read is NOT "no row": one transient store error would otherwise
 * end as a permanent `binding_anchor_not_found` and the patrol would skip a
 * recoverable pain forever.
 */
export function readPainCaptureBinding(trajectoryDbPath: string, painId: string): PainCaptureBinding {
  let db: Database.Database;
  try {
    db = new Database(trajectoryDbPath, { readonly: true, fileMustExist: true });
  } catch (err) {
    return { status: 'unreadable', reason: String(err instanceof Error ? err.message : err).slice(0, 200) };
  }
  try {
    const rows: unknown[] = db.prepare('SELECT session_id FROM pain_events WHERE canonical_pain_id = ?').all(painId);
    // Rows are untrusted (rc-1/rc-4): a row of an unexpected shape is not a
    // binding — and not evidence of absence either.
    if (!rows.every(isPainSessionRow)) return { status: 'unreadable', reason: 'a pain_events row has an unexpected shape' };
    if (rows.length === 0) return { status: 'unbound', reason: 'pain_row_not_found' };
    const sessions = new Set(
      rows.map((row) => row.session_id).filter((value): value is string => !isSentinelOrEmptySession(value)),
    );
    if (sessions.size === 0) return { status: 'unbound', reason: 'sentinel_session' };
    if (sessions.size > 1) return { status: 'unbound', reason: 'ambiguous_sessions' };
    return { status: 'bound', sessionId: [...sessions][0] as string };
  } catch (err) {
    return { status: 'unreadable', reason: String(err instanceof Error ? err.message : err).slice(0, 200) };
  } finally {
    try { db.close(); } catch { /* readonly close failure immaterial */ }
  }
}

/** Read-only classification: would re-anchoring this pain's rows to
 *  `targetSessionId` be a completion, a no-op, or a provenance conflict? */
export function classifyPainSessionAnchor(
  trajectoryDbPath: string,
  painId: string,
  targetSessionId: string,
): PainSessionAnchorDecision {
  let db: Database.Database;
  try {
    db = new Database(trajectoryDbPath, { readonly: true, fileMustExist: true });
  } catch {
    return { status: 'pain_row_not_found' };
  }
  try {
    const rows = db.prepare(
      `SELECT session_id FROM pain_events WHERE canonical_pain_id = ?`,
    ).all(painId) as { session_id: string | null }[];
    if (rows.length === 0) return { status: 'pain_row_not_found' };
    const realSessions = new Set(
      rows.map((row) => row.session_id).filter((value): value is string => !isSentinelOrEmptySession(value)),
    );
    if (realSessions.size > 0 && !realSessions.has(targetSessionId)) {
      return { status: 'conflict_real_session', currentSessionId: [...realSessions][0] as string };
    }
    const sentinelRows = rows.filter((row) => isSentinelOrEmptySession(row.session_id)).length;
    if (sentinelRows === 0) return { status: 'already_anchored' };
    return { status: 'reanchorable', sentinelRows };
  } catch {
    return { status: 'pain_row_not_found' };
  } finally {
    try { db.close(); } catch { /* readonly close failure immaterial */ }
  }
}

export type PainSessionReanchorResult =
  | { readonly status: 'reanchored'; readonly rowsUpdated: number }
  | { readonly status: 'write_failed'; readonly reason: string };

/**
 * Re-anchor the pain's sentinel rows to the verified host session. The SQL
 * guard re-states the sentinel-only predicate inside the UPDATE itself, so a
 * concurrent or misclassified write can never overwrite real capture
 * provenance (defense in depth — the classifier is advisory, the UPDATE is
 * the invariant). Callers must classify first and only apply on
 * `reanchorable`; the guard makes a wrong call a no-op, never a corruption.
 */
export function applyPainSessionReanchor(
  trajectoryDbPath: string,
  painId: string,
  sessionId: string,
): PainSessionReanchorResult {
  let db: Database.Database;
  try {
    db = new Database(trajectoryDbPath);
    db.pragma('journal_mode = WAL');
  } catch (err) {
    return { status: 'write_failed', reason: String(err instanceof Error ? err.message : err).slice(0, 200) };
  }
  try {
    const sentinels = [...SENTINEL_SESSION_IDS];
    const placeholders = sentinels.map(() => '?').join(', ');
    const info = db.prepare(
      `UPDATE pain_events SET session_id = ?
       WHERE canonical_pain_id = ?
         AND (session_id IS NULL OR trim(session_id) = '' OR trim(session_id) IN (${placeholders}))`,
    ).run(sessionId, painId, ...sentinels);
    return { status: 'reanchored', rowsUpdated: Number(info.changes) };
  } catch (err) {
    return { status: 'write_failed', reason: String(err instanceof Error ? err.message : err).slice(0, 200) };
  } finally {
    try { db.close(); } catch { /* close failure immaterial */ }
  }
}
