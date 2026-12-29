/**
 * Trajectory Evidence Builder for CLI — PRI-341
 *
 * Reads trajectory.db directly to extract evidence entries for `pd pain record`.
 * This avoids a dependency on openclaw-plugin (which uses WorkspaceContext / TrajectoryRegistry)
 * while providing the same capability for the CLI path.
 *
 * Core/plugin boundary: this file lives in pd-cli (I/O boundary), not in principles-core.
 * Uses better-sqlite3 (already a pd-cli dependency) and sanitizeString from core.
 */

import type Database from 'better-sqlite3';
import { openSqliteDatabase } from '@principles/host-runtime/workspace-database';
import * as fs from 'fs';
import * as path from 'path';
import {
  MAX_EVIDENCE_ENTRIES,
  MAX_EVIDENCE_NOTE_CHARS,
  sanitizeString,
} from '@principles/core/runtime';
import type { PainEvidenceEntry } from '@principles/core/runtime';

/**
 * PRI-642 (SPEC §7.3): discriminated acquisition result. `unavailable` carries
 * a distinct reasonCode so `pd pain record --session` can fail/degrade
 * explicitly BEFORE any LLM/task/candidate mutation, without placeholder
 * evidence.
 *
 * `binding` (PRI-783 review P1) is the small separate-axes fact the ingress
 * decision keys on: 'verified' = the sessions table was queried and DID
 * contain the id; 'unverified' = the id could not be validated (DB missing,
 * DB unopenable, id absent, or sessions table unreadable). Only verified
 * bindings may degrade to a bound submission — claiming bound for an
 * unverified id would let the observability writer persist that id into a
 * freshly created trajectory.db, laundering an unverified fact into future
 * "evidence" (self-proving loop).
 */
export type TrajectoryEvidenceAcquisition =
  | { status: 'available'; entries: PainEvidenceEntry[] }
  | {
      status: 'unavailable';
      reasonCode: 'trajectory_unavailable' | 'session_not_found' | 'empty_trajectory' | 'evidence_read_failed';
      detail: string;
      binding: 'verified' | 'unverified';
    };

/** SourceRef markers that carry no real behavior trace (placeholder shapes). */
const PLACEHOLDER_SOURCE_REFS = new Set([
  'owner_reported:cli',
  'owner_message:unavailable',
  'agent_turn:unavailable',
  'tool_call_failure:unavailable',
  'trajectory:empty',
]);

/**
 * PRI-941 Option A — the SINGLE reader of `tool_calls` failure rows, shared by
 * the OpenClaw acquisition (collectEvidenceFromDb) and the Codex-scoped
 * acquisition (acquireCodexToolFailureEvidenceFromDb) so the two hosts can
 * never drift. Never throws: a missing/unreadable `tool_calls` table is
 * reported through `readFailed` and the caller owns placeholder handling.
 */
function readToolFailureEvidence(
  db: Database.Database,
  sessionId: string,
  {workspaceDir, host}: {workspaceDir?: string; host?: 'workbuddy'},
): { entries: PainEvidenceEntry[]; readFailed: boolean } {
  const entries: PainEvidenceEntry[] = [];
  let readFailed = false;
  try {
    const failedToolCalls = db.prepare(`
        SELECT tool_name, error_type, exit_code, result_preview, created_at
        FROM (
          SELECT tool_name, error_type, exit_code, result_preview, created_at
          FROM tool_calls
          WHERE session_id = ? AND outcome = 'failure' ${host === 'workbuddy' ? "AND host_kind = 'workbuddy'" : ''}
          ORDER BY created_at DESC
          LIMIT 3
        )
        ORDER BY created_at ASC
      `).all(sessionId) as Record<string, unknown>[];

    for (const tc of failedToolCalls) {
      const toolName = typeof tc.tool_name === 'string' ? tc.tool_name : 'unknown';
      const errorType = typeof tc.error_type === 'string' ? tc.error_type : 'unknown';
      const exitCode = tc.exit_code != null ? String(tc.exit_code) : 'N/A';
      // Enhanced: append resultPreview when available. PRI-941 Owner review:
      // the preview enters UNSLICED — every truncation (redact-then-bound)
      // is owned by sanitizeString on the COMPLETE composed note. Pre-slicing
      // here could cut a credential across the sanitizer's token-pattern
      // threshold and let the fragment escape redaction.
      const resultPreview = typeof tc.result_preview === 'string' ? tc.result_preview : null;
      const previewSuffix = resultPreview ? ` | ${resultPreview}` : '';
      const note = `Tool ${toolName} failed: ${errorType} (exitCode: ${exitCode})${previewSuffix}`;
      entries.push({
        sourceRef: `tool_call_failure:${String(tc.created_at ?? 'unknown')}`,
        note: sanitizeString(note, workspaceDir),
      });
    }
  } catch {
    readFailed = true;
  }
  return { entries, readFailed };
}

interface TrajectoryDbCollection {
  entries: PainEvidenceEntry[];
  realEntryCount: number;
  readFailed: boolean;
}

/**
 * Collect evidence entries from an open trajectory.db for one session.
 * Shared by the typed acquisition API and the legacy array wrapper so the
 * two can never drift.
 */
function collectEvidenceFromDb(
  db: Database.Database,
  sessionId: string,
  workspaceDir?: string,
): TrajectoryDbCollection {
  const evidence: PainEvidenceEntry[] = [];
  let readFailed = false;

  // Try to read the most recent correction turn.
  // SPEC-PD-TR-001 §5.1: bounded in SQL. The previous version materialised
  // every user turn of the session and reversed the array in memory, so cost
  // grew with conversation length.
  try {
    const lastCorrectionTurn = db.prepare(`
        SELECT id, raw_excerpt, correction_detected, correction_cue, created_at
        FROM user_turns
        WHERE session_id = ? AND correction_detected = 1
        ORDER BY id DESC
        LIMIT 1
      `).get(sessionId) as Record<string, unknown> | undefined;

    if (lastCorrectionTurn) {
      const rawExcerpt = typeof lastCorrectionTurn.raw_excerpt === 'string'
        ? lastCorrectionTurn.raw_excerpt
        : '';
      const sanitizedNote = sanitizeString(
        rawExcerpt.slice(0, MAX_EVIDENCE_NOTE_CHARS),
        workspaceDir,
      );
      evidence.push({
        sourceRef: `owner_message:${String(lastCorrectionTurn.created_at ?? 'unknown')}`,
        note: sanitizedNote,
      });
    }
  } catch {
    readFailed = true;
    // user_turns table may not exist — degrade gracefully
    if (evidence.length < MAX_EVIDENCE_ENTRIES) {
      evidence.push({
        sourceRef: 'owner_message:unavailable',
        note: 'trajectory_user_turns_unavailable',
      });
    }
  }

  // Try to read the last 3 assistant turns.
  // SPEC-PD-TR-001 §5.1: `ORDER BY id DESC LIMIT 3` + reverse gives the same
  // chronological window as `slice(-3)` without materialising the session.
  try {
    const assistantTurnsDesc = db.prepare(`
        SELECT id, sanitized_text, stop_reason, created_at
        FROM assistant_turns
        WHERE session_id = ?
        ORDER BY id DESC
        LIMIT 3
      `).all(sessionId) as Record<string, unknown>[];

    const assistantTurns = [...assistantTurnsDesc].reverse();
    for (const turn of assistantTurns) {
      if (evidence.length >= MAX_EVIDENCE_ENTRIES) break;
      const sanitizedText = typeof turn.sanitized_text === 'string'
        ? turn.sanitized_text
        : '';
      const sanitizedNote = sanitizeString(
        sanitizedText.slice(0, MAX_EVIDENCE_NOTE_CHARS),
        workspaceDir,
      );
      // Enhanced: append truncation warning when stop_reason=length
      const stopReason = typeof turn.stop_reason === 'string' ? turn.stop_reason : null;
      const truncationWarning = stopReason === 'length' ? ' [TRUNCATED: output cut off by length limit]' : '';
      evidence.push({
        sourceRef: `agent_turn:${String(turn.created_at ?? 'unknown')}`,
        note: sanitizedNote + truncationWarning,
      });
    }
  } catch {
    readFailed = true;
    // assistant_turns table may not exist — degrade gracefully
    if (evidence.length < MAX_EVIDENCE_ENTRIES) {
      evidence.push({
        sourceRef: 'agent_turn:unavailable',
        note: 'trajectory_assistant_turns_unavailable',
      });
    }
  }

  // PRI-358: Try to read failed tool_calls (last 3 failures, chronological order)
  try {
    const toolFailure = readToolFailureEvidence(db, sessionId, {workspaceDir});
    for (const entry of toolFailure.entries) {
      if (evidence.length >= MAX_EVIDENCE_ENTRIES) break;
      evidence.push(entry);
    }
    if (toolFailure.readFailed) {
      readFailed = true;
      // tool_calls table may not exist — degrade gracefully (only when no other evidence)
      if (evidence.length === 0) {
        evidence.push({
          sourceRef: 'tool_call_failure:unavailable',
          note: 'trajectory_tool_calls_unavailable',
        });
      }
    }
  } catch {
    // defensive: readToolFailureEvidence never throws (internally caught)
    readFailed = true;
    if (evidence.length === 0) {
      evidence.push({
        sourceRef: 'tool_call_failure:unavailable',
        note: 'trajectory_tool_calls_unavailable',
      });
    }
  }

  // If no evidence at all from trajectory, provide a meaningful placeholder
  if (evidence.length === 0) {
    evidence.push({
      sourceRef: 'trajectory:empty',
      note: 'trajectory_available_but_empty: no user correction or assistant turns found',
    });
  }

  const bounded = evidence.slice(0, MAX_EVIDENCE_ENTRIES);
  const realEntryCount = bounded.reduce(
    (count, entry) => count + (PLACEHOLDER_SOURCE_REFS.has(entry.sourceRef) ? 0 : 1),
    0,
  );
  return { entries: bounded, realEntryCount, readFailed };
}


/**
 * PRI-642 Scope A typed acquisition from trajectory.db (SPEC §7.3).
 *
 * Validates that the requested session exists in the trajectory `sessions`
 * table (every recorded turn/tool call upserts its session row, so an absent
 * row means the session was never seen) and classifies the outcome:
 *  - `available`            — session bound, ≥1 real behavior-trace entry;
 *  - `session_not_found`    — session absent from the sessions table (or a
 *                             `cli`/`unknown` sentinel — never a real session);
 *  - `trajectory_unavailable` — no trajectory.db in this workspace;
 *  - `evidence_read_failed` — the DB exists but cannot be opened/read;
 *  - `empty_trajectory`     — real session, no usable evidence rows.
 */
export function acquireTrajectoryEvidenceFromDb(
  stateDir: string,
  sessionId: string | undefined,
  workspaceDir?: string,
): TrajectoryEvidenceAcquisition {
  if (!sessionId || sessionId === 'cli' || sessionId === 'unknown') {
    return {
      status: 'unavailable',
      reasonCode: 'session_not_found',
      detail: sessionId ? `sentinel_session_id:${sessionId}` : 'missing_session_id',
      binding: 'unverified',
    };
  }

  const dbPath = path.join(stateDir, 'trajectory.db');
  if (!fs.existsSync(dbPath)) {
    return {
      status: 'unavailable',
      reasonCode: 'trajectory_unavailable',
      detail: 'trajectory_db_missing',
      binding: 'unverified',
    };
  }

  let db: Database.Database;
  try {
    db = openSqliteDatabase(dbPath, { readonly: true });
  } catch (err) {
    return {
      status: 'unavailable',
      reasonCode: 'evidence_read_failed',
      detail: `trajectory_db_unreadable: ${err instanceof Error ? err.message : String(err)}`,
      binding: 'unverified',
    };
  }

  try {
    // Session existence: rows are upserted by every turn/tool-call write, so
    // an absent row means the trajectory never saw this session.
    let sessionExists = false;
    // PRI-783 review P1: only a query that actually RAN and found the row
    // counts as binding verification — the legacy fallback (sessions table
    // missing) leaves the id unverified.
    let sessionVerified = false;
    try {
      const row = db.prepare('SELECT 1 FROM sessions WHERE session_id = ?').get(sessionId);
      sessionExists = row !== undefined;
      sessionVerified = sessionExists;
    } catch {
      // sessions table missing → cannot validate existence; fall through and
      // let the evidence rows decide (legacy DBs may lack the table).
      sessionExists = true;
      sessionVerified = false;
    }
    if (!sessionExists) {
      return {
        status: 'unavailable',
        reasonCode: 'session_not_found',
        detail: 'session_not_present_in_trajectory',
        binding: 'unverified',
      };
    }

    const collection = collectEvidenceFromDb(db, sessionId, workspaceDir);
    if (collection.realEntryCount > 0) {
      return { status: 'available', entries: collection.entries };
    }
    if (collection.readFailed) {
      return {
        status: 'unavailable',
        reasonCode: 'evidence_read_failed',
        detail: 'trajectory_tables_unreadable',
        binding: sessionVerified ? 'verified' : 'unverified',
      };
    }
    return {
      status: 'unavailable',
      reasonCode: 'empty_trajectory',
      detail: 'session_present_but_no_usable_evidence',
      binding: sessionVerified ? 'verified' : 'unverified',
    };
  } finally {
    db.close();
  }
}

/**
 * PRI-941 Option A (Owner-approved) — tool-only evidence acquisition for
 * `pd pain record --host codex` and WorkBuddy.
 *
 * Boundary discipline (PRI-940/941 audits): this function reads ONLY the
 * `tool_calls` failure rows (the already-authorized PRI-624 tool-governance
 * evidence surface) for the caller-supplied native session. Conversation
 * tables (`user_turns` / `assistant_turns`) are NEVER queried here — they
 * remain ingestion-exclusive behind the G2A consent boundary — and rollout
 * transcript files are never opened. Binding authority stays with the
 * caller-supplied PRI-743 lineage tuple: no sessions-table check runs, so an
 * `unavailable` result never carries a binding claim.
 *
 * Outcomes:
 *  - `available`            — ≥1 failure row → real behavior-trace entries;
 *  - `trajectory_unavailable` — no trajectory.db in this workspace;
 *  - `evidence_read_failed` — the DB exists but cannot be opened/read;
 *  - `empty_trajectory`     — DB readable, zero failure rows for the session
 *                             (detail: `codex_tool_calls_empty`).
 */
export function acquireNativeToolFailureEvidence({stateDir,sessionId,workspaceDir,host}: {
  stateDir:string; sessionId:string | undefined; workspaceDir?:string; host?:'workbuddy';
}): TrajectoryEvidenceAcquisition {
  if (!sessionId || sessionId === 'cli' || sessionId === 'unknown') {
    return {
      status: 'unavailable',
      reasonCode: 'session_not_found',
      detail: sessionId ? `sentinel_session_id:${sessionId}` : 'missing_session_id',
      binding: 'unverified',
    };
  }

  const dbPath = path.join(stateDir, 'trajectory.db');
  if (!fs.existsSync(dbPath)) {
    return {
      status: 'unavailable',
      reasonCode: 'trajectory_unavailable',
      detail: 'trajectory_db_missing',
      binding: 'unverified',
    };
  }

  let db: Database.Database;
  try {
    db = openSqliteDatabase(dbPath, { readonly: true });
  } catch (err) {
    return {
      status: 'unavailable',
      reasonCode: 'evidence_read_failed',
      detail: `trajectory_db_unreadable: ${err instanceof Error ? err.message : String(err)}`,
      binding: 'unverified',
    };
  }

  try {
    const toolFailure = readToolFailureEvidence(db, sessionId, {workspaceDir, host});
    // PRI-941 review F2 (rc-9 precision): a missing/unreadable tool_calls
    // table is a DIFFERENT fact from "zero failure rows" — report it as
    // evidence_read_failed, mirroring the sibling OpenClaw acquisition.
    if (toolFailure.readFailed) {
      return {
        status: 'unavailable',
        reasonCode: 'evidence_read_failed',
        detail: `${host ?? 'codex'}_tool_calls_unreadable`,
        binding: 'unverified',
      };
    }
    if (toolFailure.entries.length === 0) {
      return {
        status: 'unavailable',
        reasonCode: 'empty_trajectory',
        detail: `${host ?? 'codex'}_tool_calls_empty`,
        binding: 'unverified',
      };
    }
    return { status: 'available', entries: toolFailure.entries };
  } finally {
    db.close();
  }
}

export function acquireCodexToolFailureEvidenceFromDb(
  stateDir: string,
  sessionId: string | undefined,
  workspaceDir?: string,
): TrajectoryEvidenceAcquisition {
  return acquireNativeToolFailureEvidence({stateDir,sessionId,workspaceDir});
}
