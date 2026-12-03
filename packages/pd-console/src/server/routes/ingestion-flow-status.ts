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
import { resolveTrajectoryDbPath } from '@principles/core/runtime/storage-paths';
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
}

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
  } catch (error) {
    inboxReadError = `pain_inbox_unreadable:${error instanceof Error ? error.message.slice(0, 160) : String(error).slice(0, 160)}`;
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
    } catch (error) {
      trajectoryDbReadable = false;
      degradationReason = `trajectory_db_unreadable:${error instanceof Error ? error.message.slice(0, 160) : String(error).slice(0, 160)}`;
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

  return {
    generatedAt,
    trajectoryDbPresent,
    trajectoryDbReadable: trajectoryDbPresent ? trajectoryDbReadable : false,
    degraded: degradationReason !== undefined,
    ...(degradationReason !== undefined ? { degradationReason } : {}),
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
