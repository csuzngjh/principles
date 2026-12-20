/**
 * openclaw-transcript-reader.ts — SPEC-PD-PAIN-EVIDENCE-RECOVERY-001 (D1).
 *
 * Read-only extraction of ONE session's user/assistant turns from the
 * OpenClaw agent transcript store (`openclaw-agent.sqlite`,
 * `transcript_events`). This reverses the historical SPEC TD §1.3 absolute
 * prohibition under the zero-config authorization model (Owner directive
 * 2026-12-07): the Owner's learning authorization covers reading the Owner's
 * own host record of the same conversations — bounded to one session,
 * correlated to one pain, consent-gated by the CALLER (this module performs
 * no authorization decision of its own and no writes).
 *
 * Defensive contract:
 *  - rows are untrusted input (rc-1): every event is shape-validated; both
 *    plain `event_json` and zstd-compressed `event_zstd` encodings are
 *    supported; undecodable rows are counted and skipped, never fatal,
 *    never silent;
 *  - bounded in rows and bytes exactly like live capture;
 *  - NEVER throws: all failure is one structured discriminated union.
 */
import type Database from 'better-sqlite3';
import { openSqliteDatabase } from '../workspace-database.js';
import { zstdDecompressSync } from 'node:zlib';

export interface RecoveredTranscriptTurn {
  readonly role: 'user' | 'assistant';
  readonly seq: number;
  readonly timestamp: string | null;
  /** Visible text, capped at the single-turn limit. For every message live
   *  capture could have inlined this is the FULL text, so equality of two such
   *  texts is full-text identity; a capped text is always one character longer
   *  than any inlined message can be, so it is never mistaken for one. */
  readonly text: string;
  /** The host run the message belongs to (`message.__openclaw.runId` — the
   *  same id live capture stores as `assistant_turns.run_id`), or null when
   *  the host recorded no run identity (events written before the host kept
   *  it). Always null for user turns. */
  readonly runId: string | null;
}

export type OpenclawTranscriptReadResult =
  | {
      readonly status: 'ok';
      readonly turns: readonly RecoveredTranscriptTurn[];
      readonly skippedRows: number;
      readonly truncated: boolean;
    }
  | { readonly status: 'db_unreadable'; readonly reason: string }
  | { readonly status: 'session_not_found' };

const DEFAULT_MAX_ROWS = 400;
const DEFAULT_MAX_TEXT_BYTES = 256 * 1024;
/** Live capture's inline limit (16 KiB of UTF-8, see `TrajectoryDatabase`) plus
 *  one character. Two properties follow from that exact value:
 *  - a message live capture could have inlined has at most 16 KiB
 *    characters, so it always reaches the caller in full;
 *  - a message that IS capped has exactly this many characters — one more than
 *    any inlined message can have — so a capped copy can never equal a complete
 *    captured message and be mistaken for it (review findings on PR #3065: an
 *    8000-character cap let a captured message arrive as a prefix; a cap equal
 *    to the inline limit let a missed message's capped copy coincide with a
 *    captured one). */
const MAX_SINGLE_TURN_CHARS = 16 * 1024 + 1;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Shape of one `transcript_events` row of the real OpenClaw store: `seq` and
 *  `created_at` are INTEGER columns (`created_at` is epoch milliseconds),
 *  `message_role` is nullable. */
type TranscriptRow = { seq: number; event_json: string | null; event_zstd: Buffer | null; message_role: string; created_at: string | number | null };

function isTranscriptRow(value: unknown): value is TranscriptRow {
  return isRecord(value)
    && typeof value.seq === 'number'
    && (value.event_json === null || typeof value.event_json === 'string')
    && (value.event_zstd === null || Buffer.isBuffer(value.event_zstd))
    && typeof value.message_role === 'string'
    && (value.created_at === null || typeof value.created_at === 'string' || typeof value.created_at === 'number');
}

/** Extract visible text from one validated message event, or null when the
 * event carries no user/assistant-visible text (tool results, customs). */
function extractVisibleText(event: Record<string, unknown>): string | null {
  if (event.type !== 'message' || !isRecord(event.message)) return null;
  const {message} = event;
  if (typeof message.content === 'string') {
    return message.content.length > 0 ? message.content : null;
  }
  if (Array.isArray(message.content)) {
    const parts: string[] = [];
    for (const block of message.content) {
      if (isRecord(block) && block.type === 'text' && typeof block.text === 'string' && block.text.length > 0) {
        parts.push(block.text);
      }
    }
    return parts.length > 0 ? parts.join('\n') : null;
  }
  return null;
}

/**
 * The host run identity of one message event, or null when the event carries
 * none. The value is untrusted (rc-1): anything but a non-empty string is "no
 * identity", and live capture's own fallback spelling (`unknown`) is not an
 * identity either — it would make unrelated runs look like one.
 */
function readRunId(event: Record<string, unknown>): string | null {
  if (!isRecord(event.message)) return null;
  const {__openclaw: openclaw} = event.message;
  if (!isRecord(openclaw)) return null;
  const {runId} = openclaw;
  return typeof runId === 'string' && runId.length > 0 && runId !== 'unknown' ? runId : null;
}

/**
 * When the host recorded one message event. The event's own `timestamp` is
 * the authority; when the event carries none, the row's `created_at` stands
 * in — epoch milliseconds in the real store (see TranscriptRow). A time that
 * cannot be read yields null, and the backfill then stamps the turn with the
 * recovery time instead, which places a recovered mid-session turn AFTER the
 * turns that followed it (review finding on PR #3065).
 */
function readTurnTimestamp(event: Record<string, unknown>, createdAt: string | number | null): string | null {
  if (typeof event.timestamp === 'string' && event.timestamp.length > 0) return event.timestamp;
  if (typeof createdAt === 'string' && createdAt.length > 0) return createdAt;
  if (typeof createdAt !== 'number' || !Number.isFinite(createdAt)) return null;
  const date = new Date(createdAt);
  // A row time before 2000 is not a real recording time (another unit or a
  // placeholder); falling back to null keeps the old behaviour for it.
  return Number.isNaN(date.getTime()) || date.getUTCFullYear() < 2000 ? null : date.toISOString();
}

function decodeEvent(row: { event_json: string | null; event_zstd: Buffer | null }): Record<string, unknown> | null {
  let raw: string | null = null;
  if (typeof row.event_json === 'string' && row.event_json.length > 0) {
    raw = row.event_json;
  } else if (row.event_zstd !== null) {
    try {
      raw = zstdDecompressSync(row.event_zstd).toString('utf8');
    } catch {
      return null;
    }
  }
  if (raw === null) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Read one session's user/assistant turns, ordered by seq. Never throws.
 */
export function readOpenclawTranscriptTurns(input: {
  readonly agentDbPath: string;
  readonly sessionId: string;
  readonly maxRows?: number;
  readonly maxTextBytes?: number;
}): OpenclawTranscriptReadResult {
  const maxRows = Math.max(1, Math.min(input.maxRows ?? DEFAULT_MAX_ROWS, 2000));
  const maxTextBytes = Math.max(1024, Math.min(input.maxTextBytes ?? DEFAULT_MAX_TEXT_BYTES, 1024 * 1024));
  let db: Database.Database;
  try {
    db = openSqliteDatabase(input.agentDbPath, { readonly: true });
  } catch (err) {
    return { status: 'db_unreadable', reason: String(err instanceof Error ? err.message : err).slice(0, 200) };
  }
  try {
    // Owner turns are the evidence recovery exists for and a session holds few
    // of them; assistant rows outnumber them many times over. Reading both
    // roles under ONE row window let assistant rows push later Owner turns out
    // of it — on a real 1670-row session only 17 of 32 Owner messages were
    // reachable, so recovery could never converge and the patrol spent its
    // whole retry budget on a false terminal verdict. Each role now gets its
    // own window, Owner turns are admitted to the byte budget first, and the
    // merged result keeps transcript order.
    // Rows are untrusted (rc-1/rc-4): every element is shape-checked, and a
    // row of an unexpected shape fails the read loudly instead of being
    // dropped — a silently missing row would read as "the Owner never said it".
    const select = db.prepare(
      `SELECT seq, event_json, event_zstd, message_role, created_at FROM transcript_events
       WHERE session_id = ? AND message_role = ?
       ORDER BY seq ASC LIMIT ?`,
    );
    const readRoleRows = (role: 'user' | 'assistant'): TranscriptRow[] | null => {
      const rows: unknown[] = select.all(input.sessionId, role, maxRows + 1);
      return rows.every(isTranscriptRow) ? rows : null;
    };
    const userRows = readRoleRows('user');
    const assistantRows = readRoleRows('assistant');
    if (userRows === null || assistantRows === null) {
      return { status: 'db_unreadable', reason: `transcript_events rows of session ${input.sessionId.slice(0, 8)} have an unexpected shape` };
    }
    if (userRows.length === 0 && assistantRows.length === 0) {
      return { status: 'session_not_found' };
    }
    const truncated = userRows.length > maxRows || assistantRows.length > maxRows;
    const turns: RecoveredTranscriptTurn[] = [];
    let skippedRows = 0;
    let textBytes = 0;
    for (const rows of [userRows.slice(0, maxRows), assistantRows.slice(0, maxRows)]) {
      for (const row of rows) {
        const event = decodeEvent(row);
        if (event === null) {
          skippedRows += 1;
          continue;
        }
        const text = extractVisibleText(event);
        if (text === null) {
          skippedRows += 1;
          continue;
        }
        if (textBytes + text.length > maxTextBytes) break;
        const timestamp = readTurnTimestamp(event, row.created_at);
        turns.push({
          role: row.message_role === 'user' ? 'user' : 'assistant',
          seq: row.seq,
          timestamp,
          text: text.slice(0, MAX_SINGLE_TURN_CHARS),
          runId: row.message_role === 'assistant' ? readRunId(event) : null,
        });
        textBytes += text.length;
      }
    }
    turns.sort((a, b) => a.seq - b.seq);
    return { status: 'ok', turns, skippedRows, truncated };
  } catch (err) {
    return { status: 'db_unreadable', reason: String(err instanceof Error ? err.message : err).slice(0, 200) };
  } finally {
    try { db?.close(); } catch { /* close failure is immaterial on a readonly handle */ }
  }
}

/**
 * Exact-turn lookup by the host's own admission identity (production incident
 * 2026-12-15). OpenClaw stamps the user message that ADMITTED a run with
 * `message.idempotencyKey === '<runId>:user'` inside the transcript event
 * itself. PD's own tool_calls rows carry the same runId as `turn_id` (the
 * exact Turn→ToolCall association), so a pain's submission run can be joined
 * to the ONE host user message that triggered it — never a positional or
 * recency guess.
 *
 * Read-only, bounded, never throws. Returns the full visible text of the
 * matching user turn (subject to the same single-turn bound as the bulk
 * reader) or a structured miss.
 */
export type OpenclawIdempotencyTurnLookup =
  | { readonly status: 'found'; readonly seq: number; readonly text: string }
  | { readonly status: 'not_found' }
  | { readonly status: 'ambiguous'; readonly matches: number }
  | { readonly status: 'db_unreadable'; readonly reason: string }
  | { readonly status: 'session_not_found' };

export function findOpenclawTranscriptUserTurnByIdempotencyKey(input: {
  readonly agentDbPath: string;
  readonly sessionId: string;
  readonly idempotencyKey: string;
  readonly maxRows?: number;
}): OpenclawIdempotencyTurnLookup {
  const maxRows = Math.max(1, Math.min(input.maxRows ?? DEFAULT_MAX_ROWS, 2000));
  let db: Database.Database;
  try {
    db = openSqliteDatabase(input.agentDbPath, { readonly: true });
  } catch (err) {
    return { status: 'db_unreadable', reason: String(err instanceof Error ? err.message : err).slice(0, 200) };
  }
  try {
    // Newest-first (P1-A review finding 2026-12-15): the admission key belongs
    // to the run whose pain is being recovered — close to the session's TAIL,
    // not its start. Scanning oldest-first silently missed every admission in
    // real long sessions (production holds sessions with 800-1600+ user events
    // against a 400-row window), reproducing the exact wedge this lookup
    // exists to exit. Rows are untrusted (rc-1/rc-4): shape-checked like the
    // bulk reader above instead of asserted.
    const rows: unknown[] = db.prepare(
      `SELECT seq, event_json, event_zstd, message_role, created_at FROM transcript_events
       WHERE session_id = ? AND message_role = 'user'
       ORDER BY seq DESC LIMIT ?`,
    ).all(input.sessionId, maxRows);
    if (!rows.every(isTranscriptRow)) {
      return { status: 'db_unreadable', reason: `transcript_events rows of session ${input.sessionId.slice(0, 8)} have an unexpected shape` };
    }
    if (rows.length === 0) {
      return { status: 'session_not_found' };
    }
    const matches: { seq: number; text: string }[] = [];
    for (const row of rows) {
      const event = decodeEvent(row);
      if (event === null || !isRecord(event.message)) continue;
      if (event.message.idempotencyKey !== input.idempotencyKey) continue;
      const text = extractVisibleText(event);
      if (text === null) continue;
      matches.push({ seq: row.seq, text: text.slice(0, MAX_SINGLE_TURN_CHARS) });
    }
    if (matches.length === 0) return { status: 'not_found' };
    if (matches.length > 1) return { status: 'ambiguous', matches: matches.length };
    const [only] = matches;
    if (only === undefined) return { status: 'not_found' };
    return { status: 'found', seq: only.seq, text: only.text };
  } catch (err) {
    return { status: 'db_unreadable', reason: String(err instanceof Error ? err.message : err).slice(0, 200) };
  } finally {
    try { db.close(); } catch { /* readonly close failure immaterial */ }
  }
}

/**
 * Count-only probe: how many user messages does the host transcript hold for
 * one session. No content extraction, no decoding — used by the evidence-
 * completeness classifier to detect turns that were never even skeletoned
 * (SPEC-PD-PAIN-EVIDENCE-AUTORECOVERY-001 D1(b)). Returns null when the store
 * is unreadable, the query fails, or the store holds no row of the session at
 * all — the caller treats null as "this store cannot answer", never as zero,
 * and asks the next store.
 *
 * "No row of the session" must not read as zero (review finding on PR #3065):
 * COUNT(*) answers 0 for a session the store has never seen, and with several
 * agent stores the first readable one ended the probe. A session that lives
 * in a later store then counted as 0, every local row made it look complete,
 * and its missing turns never reached recovery. The recovery's own lookup
 * (`readOpenclawTranscriptTurns`) stops at the first store that holds the
 * session; the probe now follows the same rule.
 */
export function countOpenclawTranscriptUserTurns(agentDbPath: string, sessionId: string): number | null {
  let db: Database.Database;
  try {
    db = openSqliteDatabase(agentDbPath, { readonly: true });
  } catch {
    return null;
  }
  try {
    const row = db.prepare(
      `SELECT COUNT(*) AS total, SUM(CASE WHEN message_role = 'user' THEN 1 ELSE 0 END) AS users
       FROM transcript_events WHERE session_id = ?`,
    ).get(sessionId) as { total: number; users: number | null };
    if (row.total === 0) return null;
    return row.users ?? 0;
  } catch {
    return null;
  } finally {
    try { db.close(); } catch { /* readonly close failure immaterial */ }
  }
}
