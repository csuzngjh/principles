/**
 * Pain Perception Flow Status Route — SPEC-PD-PAIN-DETECTION-UPGRADE-001 R3.
 *
 * GET /api/ingestion/flow-status
 *
 * Returns honest, host-deduplicated 7-day Pain perception flow metrics alongside
 * the 3-host 6-dimensional `PainPerceptionView` health snapshot:
 *
 * - OpenClaw `user_turn` counts come ONLY from `user_turns` (never from
 *   `governance_observations`, avoiding double counting when OpenClaw mirrors
 *   or dual-writes observations).
 * - Codex and WorkBuddy `user_turn` counts come ONLY from
 *   `governance_observations` filtered to `kind = 'user_turn'` and
 *   `retention_class IN ('operational', 'promoted')`.
 * - Approved inbox count comes ONLY from `governance_signal_admissions`
 *   (`decision = 'inbox_approved'`), which covers all three hosts via W3's
 *   OpenClaw GSA admission marker bridge without double counting
 *   `signal_confirmations`.
 * - Empty state is honest (`hasConfirmableCandidates: false`, never claiming
 *   hosts are running smoothly).
 */

import fs from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import Database from 'better-sqlite3';
import { resolveTrajectoryDbPath, resolveStateDbPath } from '@principles/core/runtime/storage-paths';
import { listPainInboxItems } from '@principles/host-runtime';
import { buildPainPerceptionView, type PainPerceptionView } from './config.js';
import { sendMethodNotAllowed, sendSuccess } from '../utils/response.js';

const WINDOW_DAYS = 7;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

export interface HostUserTurnCounts {
  readonly openclaw: number;
  readonly codex: number;
  readonly workbuddy: number;
}

export interface IngestionFlowCounts {
  readonly windowDays: number;
  readonly sinceIso: string;
  readonly totalUserTurns: number;
  readonly userTurnsByHost: HostUserTurnCounts;
  readonly activeInboxCount: number;
  readonly approvedLast7d: number;
  readonly dismissedLast7d: number;
  readonly acknowledgedLast7d: number;
  readonly sourceRevokedLast7d: number;
  readonly painEventsLast7d: number;
}

export interface IngestionFlowStatusView {
  readonly generatedAt: string;
  readonly trajectoryDbPresent: boolean;
  readonly trajectoryDbReadable: boolean;
  readonly degraded: boolean;
  readonly degradationReason?: string;
  readonly hasConfirmableCandidates: boolean;
  readonly counts: IngestionFlowCounts;
  readonly perception: PainPerceptionView;
  readonly stuckPains: readonly StuckPainItem[];
}

/**
 * Owner-visible stuck-pain witness (incident 2026-12-15).
 *
 * A pain whose diagnostician task stays `pending` beyond the threshold is in
 * exactly the silent middle state the pipeline must never hide: admitted but
 * not progressing, not diagnosed, not surfaced. The 2026-12-15 incident sat
 * in `waiting_for_receipt` for hours with zero visibility. This read model is
 * computed on every request, so it can never go stale, and it makes no
 * diagnosis-quality judgment — age alone is the honest signal.
 */
export interface StuckPainItem {
  readonly painId: string;
  readonly taskId: string;
  readonly createdAt: string;
  readonly ageMinutes: number;
  /** recovery.state from the task payload when present (e.g.
   * waiting_for_receipt), else null for a task that never entered recovery. */
  readonly recoveryState: string | null;
  readonly recoveryReasonCode: string | null;
}

/** A pending diagnostician task older than this is surfaced as stuck. */
export const STUCK_PAIN_THRESHOLD_MINUTES = 30;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readCount(db: Database.Database, sql: string, params: readonly unknown[]): number {
  const row: unknown = db.prepare(sql).get(...params);
  if (isRecord(row) && typeof row.n === 'number' && Number.isFinite(row.n)) {
    return row.n;
  }
  return 0;
}

function tableExists(db: Database.Database, tableName: string): boolean {
  const row: unknown = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1")
    .get(tableName);
  return row !== undefined;
}

type StuckPainRead =
  | { readonly status: 'ok'; readonly items: readonly StuckPainItem[] }
  | { readonly status: 'unreadable' };

function readStuckPains(workspaceDir: string, now: Date): StuckPainRead {
  const dbPath = resolveStateDbPath(workspaceDir);
  // A missing state store is the honest empty state — no task ever ran, so
  // nothing can be stuck. An UNREADABLE one is different: the witness surface
  // is blind exactly when it may matter, and that must degrade the view
  // rather than report a healthy empty list (EP-03/ERR-204).
  if (!fs.existsSync(dbPath)) return { status: 'ok', items: [] };
  let db: Database.Database | null = null;
  try {
    db = new Database(dbPath, { readonly: true, fileMustExist: true });
    if (!tableExists(db, 'tasks')) return { status: 'ok', items: [] };
    const cutoffIso = new Date(now.getTime() - STUCK_PAIN_THRESHOLD_MINUTES * 60 * 1000).toISOString();
    const rows: unknown = db.prepare(
      `SELECT task_id, input_ref, created_at, diagnostic_json
       FROM tasks
       WHERE task_kind = 'diagnostician' AND status = 'pending' AND created_at < ?
       ORDER BY created_at ASC
       LIMIT 50`,
    ).all(cutoffIso);
    if (!Array.isArray(rows)) return { status: 'unreadable' };
    const items: StuckPainItem[] = [];
    for (const row of rows) {
      if (!isRecord(row)) continue;
      if (typeof row.task_id !== 'string' || typeof row.created_at !== 'string') continue;
      const createdMs = Date.parse(row.created_at);
      if (!Number.isFinite(createdMs)) continue;
      let recoveryState: string | null = null;
      let recoveryReasonCode: string | null = null;
      if (typeof row.diagnostic_json === 'string') {
        try {
          const parsed: unknown = JSON.parse(row.diagnostic_json);
          if (isRecord(parsed) && isRecord(parsed.recovery)) {
            if (typeof parsed.recovery.state === 'string') recoveryState = parsed.recovery.state;
            if (typeof parsed.recovery.reasonCode === 'string') recoveryReasonCode = parsed.recovery.reasonCode;
          }
        } catch { /* malformed payload must not break the witness surface */ }
      }
      items.push({
        painId: typeof row.input_ref === 'string' && row.input_ref.length > 0 ? row.input_ref : row.task_id,
        taskId: row.task_id,
        createdAt: row.created_at,
        ageMinutes: Math.floor((now.getTime() - createdMs) / 60000),
        recoveryState,
        recoveryReasonCode,
      });
    }
    return { status: 'ok', items };
  } catch {
    return { status: 'unreadable' };
  } finally {
    if (db !== null) {
      try {
        db.close();
      } catch {
        // ignore close errors
      }
    }
  }
}


export function computeIngestionFlowStatus(
  workspaceDir: string,
  now: Date = new Date(),
): IngestionFlowStatusView {
  const generatedAt = now.toISOString();
  const sinceIso = new Date(now.getTime() - WINDOW_DAYS * MS_PER_DAY).toISOString();
  const perception = buildPainPerceptionView(workspaceDir);
  let activeInboxCount = 0;
  let inboxReadError: string | undefined;
  try {
    activeInboxCount = listPainInboxItems({ workspaceDir, now }).items.length;
  } catch {
    inboxReadError = 'pain_inbox_unreadable';
  }

  let openclawTurns = 0;
  let codexTurns = 0;
  let workbuddyTurns = 0;
  let approvedLast7d = 0;
  let dismissedLast7d = 0;
  let acknowledgedLast7d = 0;
  let sourceRevokedLast7d = 0;
  let painEventsLast7d = 0;
  let trajectoryDbReadable = false;
  let degradationReason: string | undefined = inboxReadError;

  const dbPath = resolveTrajectoryDbPath(workspaceDir);
  const trajectoryDbPresent = fs.existsSync(dbPath);

  if (trajectoryDbPresent) {
    let db: Database.Database | null = null;
    try {
      db = new Database(dbPath, { readonly: true, fileMustExist: true });
      trajectoryDbReadable = true;

      // OpenClaw user turns: ONLY count `user_turns` (never `governance_observations`)
      if (tableExists(db, 'user_turns')) {
        openclawTurns = readCount(
          db,
          'SELECT COUNT(*) AS n FROM user_turns WHERE created_at >= ?',
          [sinceIso],
        );
      }

      // Codex & WorkBuddy user turns: ONLY count active `governance_observations`
      if (tableExists(db, 'governance_observations')) {
        codexTurns = readCount(
          db,
          `SELECT COUNT(*) AS n
           FROM governance_observations
           WHERE host_kind = 'codex'
             AND kind = 'user_turn'
             AND retention_class IN ('operational', 'promoted')
             AND observed_at >= ?`,
          [sinceIso],
        );
        workbuddyTurns = readCount(
          db,
          `SELECT COUNT(*) AS n
           FROM governance_observations
           WHERE host_kind = 'workbuddy'
             AND kind = 'user_turn'
             AND retention_class IN ('operational', 'promoted')
             AND observed_at >= ?`,
          [sinceIso],
        );
      }

      // W3: Approved candidates across all 3 hosts converge on GSA (`inbox_approved`).
      // Dismissed / acknowledged / revoked on Codex & WorkBuddy live on GSA.
      if (tableExists(db, 'governance_signal_admissions')) {
        approvedLast7d = readCount(
          db,
          `SELECT COUNT(*) AS n
           FROM governance_signal_admissions
           WHERE decision = 'inbox_approved'
             AND COALESCE(updated_at, created_at) >= ?`,
          [sinceIso],
        );
        dismissedLast7d += readCount(
          db,
          `SELECT COUNT(*) AS n
           FROM governance_signal_admissions
           WHERE decision = 'inbox_dismissed'
             AND COALESCE(updated_at, created_at) >= ?`,
          [sinceIso],
        );
        acknowledgedLast7d += readCount(
          db,
          `SELECT COUNT(*) AS n
           FROM governance_signal_admissions
           WHERE decision = 'acknowledged_observation'
             AND COALESCE(updated_at, created_at) >= ?`,
          [sinceIso],
        );
        sourceRevokedLast7d += readCount(
          db,
          `SELECT COUNT(*) AS n
           FROM governance_signal_admissions
           WHERE decision = 'source_revoked'
             AND COALESCE(updated_at, created_at) >= ?`,
          [sinceIso],
        );
      }

      // OpenClaw dismiss / acknowledge / revoke live on `signal_confirmations`
      // without creating GSA markers, so summing here has zero overlap with GSA.
      if (tableExists(db, 'signal_confirmations')) {
        dismissedLast7d += readCount(
          db,
          `SELECT COUNT(*) AS n
           FROM signal_confirmations
           WHERE resolution = 'inbox_dismissed'
             AND COALESCE(resolved_at, created_at) >= ?`,
          [sinceIso],
        );
        acknowledgedLast7d += readCount(
          db,
          `SELECT COUNT(*) AS n
           FROM signal_confirmations
           WHERE resolution = 'acknowledged_observation'
             AND COALESCE(resolved_at, created_at) >= ?`,
          [sinceIso],
        );
        sourceRevokedLast7d += readCount(
          db,
          `SELECT COUNT(*) AS n
           FROM signal_confirmations
           WHERE resolution = 'source_revoked'
             AND COALESCE(resolved_at, created_at) >= ?`,
          [sinceIso],
        );
      }

      if (tableExists(db, 'pain_events')) {
        painEventsLast7d = readCount(
          db,
          'SELECT COUNT(*) AS n FROM pain_events WHERE created_at >= ?',
          [sinceIso],
        );
      }
    } catch {
      trajectoryDbReadable = false;
      degradationReason = 'trajectory_db_unreadable';
    } finally {
      if (db !== null) {
        try {
          db.close();
        } catch {
          // ignore close errors
        }
      }
    }
  }

  const stuckPainRead = readStuckPains(workspaceDir, now);
  return {
    generatedAt,
    trajectoryDbPresent,
    trajectoryDbReadable: trajectoryDbPresent ? trajectoryDbReadable : false,
    degraded: degradationReason !== undefined || stuckPainRead.status === 'unreadable',
    ...(degradationReason !== undefined || stuckPainRead.status === 'unreadable'
      ? {
        degradationReason: [
          ...(degradationReason !== undefined ? [degradationReason] : []),
          ...(stuckPainRead.status === 'unreadable' ? ['state_db_unreadable'] : []),
        ].join(';'),
      }
      : {}),
    hasConfirmableCandidates: activeInboxCount > 0,
    counts: {
      windowDays: WINDOW_DAYS,
      sinceIso,
      totalUserTurns: openclawTurns + codexTurns + workbuddyTurns,
      userTurnsByHost: {
        openclaw: openclawTurns,
        codex: codexTurns,
        workbuddy: workbuddyTurns,
      },
      activeInboxCount,
      approvedLast7d,
      dismissedLast7d,
      acknowledgedLast7d,
      sourceRevokedLast7d,
      painEventsLast7d,
    },
    perception,
    stuckPains: stuckPainRead.status === 'ok' ? stuckPainRead.items : [],
  };
}

export function handleIngestionFlowStatusRoute(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: { workspaceDir: string },
): void {
  if ((req.method ?? 'GET') !== 'GET') {
    sendMethodNotAllowed(res);
    return;
  }
  sendSuccess(res, computeIngestionFlowStatus(ctx.workspaceDir));
}
