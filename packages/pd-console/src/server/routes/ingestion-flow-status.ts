/**
 * Pain Perception Flow Status Route — SPEC-PD-PAIN-DETECTION-UPGRADE-001 R3,
 * per-metric honesty per SPEC-PD-MULTI-HOST-GOVERNANCE-CONSOLE-001 §7.1.
 *
 * GET /api/ingestion/flow-status
 *
 * Returns host-deduplicated 7-day Pain perception flow metrics alongside the
 * 3-host 6-dimensional `PainPerceptionView` health snapshot:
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
 *
 * Every metric is read on its own (§7.1): a missing table, a failing query or
 * an unreadable store marks ONLY the metrics it backs, with `null` and a
 * reason — never 0. One broken table must not distort the others, and a sum
 * with unreadable parts reports its proven lower bound instead of a total.
 * A workspace without a trajectory store has recorded nothing: that is the
 * `empty` state, shown apart from both a number and a failed read.
 */

import fs from 'node:fs';
import { join } from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type Database from 'better-sqlite3';
import { openSqliteDatabase } from '@principles/host-runtime/workspace-database';
import { resolveTrajectoryDbPath, resolveStateDbPath } from '@principles/core/runtime/storage-paths';
import { listPainInboxItems, readPainSubmissionRefusals, readSignalHealth } from '@principles/host-runtime';
import { buildPainPerceptionView, type PainPerceptionView } from './config.js';
import { sendMethodNotAllowed, sendSuccess } from '../utils/response.js';
import { READ_BUSY_TIMEOUT_MS } from '../read-busy-timeout.js';

const WINDOW_DAYS = 7;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

/**
 * - `known`   — the value was read; it is a non-negative integer.
 * - `empty`   — the store does not exist, so nothing was ever recorded.
 * - `unavailable` — the value could not be read (see `reason`); it is unknown.
 */
export type FlowMetricStatus = 'known' | 'empty' | 'unavailable';

export interface FlowMetric {
  /** A non-negative integer when `status` is `known`; otherwise null. */
  readonly value: number | null;
  readonly status: FlowMetricStatus;
  /** Why the value is not known; null when it is. */
  readonly reason: string | null;
  /** When this metric was computed. */
  readonly asOf: string;
  /**
   * When the value was last verified. This view keeps no history across
   * requests, so it equals `asOf` for a known value and is null otherwise —
   * an unread value is never stamped with an earlier success.
   */
  readonly lastVerifiedAt: string | null;
  /** Start of the window a windowed count covers; null for a point-in-time count or an unread one. */
  readonly coverageStart: string | null;
  /** For a sum with unreadable parts: the sum of the readable parts (a proven lower bound); else null. */
  readonly knownLowerBound: number | null;
}

export interface IngestionFlowMetrics {
  readonly windowDays: number;
  readonly sinceIso: string;
  readonly userTurns: {
    readonly openclaw: FlowMetric;
    readonly codex: FlowMetric;
    readonly workbuddy: FlowMetric;
  };
  readonly totalUserTurns: FlowMetric;
  readonly activeInbox: FlowMetric;
  readonly approvedLast7d: FlowMetric;
  readonly dismissedLast7d: FlowMetric;
  readonly acknowledgedLast7d: FlowMetric;
  readonly sourceRevokedLast7d: FlowMetric;
  readonly painEventsLast7d: FlowMetric;
  /** Depth of the confirmation queue right now. */
  readonly signalQueuePending: FlowMetric;
  readonly signalQueueAbandonedLast7d: FlowMetric;
}

export interface IngestionFlowStatusView {
  readonly generatedAt: string;
  readonly trajectoryDbPresent: boolean;
  readonly trajectoryDbReadable: boolean;
  readonly degraded: boolean;
  readonly degradationReason?: string;
  /** True / false when the inbox was read; null when it could not be. */
  readonly hasConfirmableCandidates: boolean | null;
  readonly metrics: IngestionFlowMetrics;
  readonly perception: PainPerceptionView;
  readonly stuckPains: readonly StuckPainItem[];
  /**
   * Refused-submission witness (PRI-1347): a `pd_submit_pain` call the
   * validation boundary refused created no task and no pain event — without
   * this surface the only trace was a stderr line, and an agent that fails
   * to retry means the Owner's pain silently never existed. `null` when the
   * witness file itself is unreadable (the degradation must be distinguishable
   * from "nothing was ever refused").
   */
  readonly submissionRefusals: {
    readonly total: number;
    readonly recent: readonly SubmissionRefusalItem[];
  } | null;
  /**
   * Signal-detection health (PRI-1347): the owner-visible answer to "is the
   * system still hearing me". `signalHealth` is null when the health file is
   * absent or unreadable — never silently zero.
   */
  readonly signalHealth: {
    readonly stage2Invocations: number;
    readonly stage2Confirmed: number;
    readonly stage2DiscoverySkipped: number;
  } | null;
}

/** One refused-submission witness record on the Owner surface. Metadata-only
 * by construction at the write point — no pain body ever rides this read. */
export interface SubmissionRefusalItem {
  readonly refusedAt: string;
  readonly reasonCode: string;
  readonly refusalCode: string | null;
  readonly painId: string | null;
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

/** Bounded, content-free code for a reason string (rc-8): never a message body. */
function failureCode(error: unknown): string {
  if (isRecord(error) && typeof error.code === 'string') return error.code.slice(0, 40);
  return 'error';
}

function knownMetric(value: number, asOf: string, coverageStart: string | null): FlowMetric {
  return {
    value, status: 'known', reason: null, asOf, lastVerifiedAt: asOf, coverageStart, knownLowerBound: null,
  };
}

function emptyMetric(asOf: string, reason: string): FlowMetric {
  return { value: null, status: 'empty', reason, asOf, lastVerifiedAt: null, coverageStart: null, knownLowerBound: null };
}

function unavailableMetric(asOf: string, reason: string): FlowMetric {
  return { value: null, status: 'unavailable', reason, asOf, lastVerifiedAt: null, coverageStart: null, knownLowerBound: null };
}

/**
 * Sum of parts that were each read on their own. All known → a known total.
 * Otherwise the total is unknown: the readable parts prove a lower bound
 * (when there is at least one) and the unreadable ones name themselves.
 */
function sumMetrics(asOf: string, coverageStart: string | null, parts: readonly FlowMetric[]): FlowMetric {
  const known = parts.filter((part) => part.status === 'known' && part.value !== null);
  const lowerBound = known.reduce((total, part) => total + (part.value ?? 0), 0);
  if (known.length === parts.length) return knownMetric(lowerBound, asOf, coverageStart);
  const reasons = [...new Set(parts.flatMap((part) => (part.reason !== null ? [part.reason] : [])))].join(';');
  if (known.length === 0 && parts.every((part) => part.status === 'empty')) return emptyMetric(asOf, reasons);
  return {
    value: null,
    status: 'unavailable',
    reason: reasons,
    asOf,
    lastVerifiedAt: null,
    coverageStart: known.length > 0 ? coverageStart : null,
    knownLowerBound: known.length > 0 ? lowerBound : null,
  };
}

function tableExists(db: Database.Database, tableName: string): boolean {
  const row: unknown = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1")
    .get(tableName);
  return row !== undefined;
}

/** One count read from one table. Every dynamic value is a bound parameter. */
interface CountRead {
  readonly table: string;
  readonly sql: string;
  readonly params: readonly unknown[];
  /** Window start for a windowed count; null for a point-in-time count. */
  readonly coverageStart: string | null;
}

/** One count from one table. Nothing that happens here touches another metric. */
function readTableCount(db: Database.Database, read: CountRead, asOf: string): FlowMetric {
  try {
    if (!tableExists(db, read.table)) return unavailableMetric(asOf, `table_missing:${read.table}`);
    const row: unknown = db.prepare(read.sql).get(...read.params);
    if (!isRecord(row) || typeof row.n !== 'number' || !Number.isInteger(row.n) || row.n < 0) {
      return unavailableMetric(asOf, `unexpected_result_shape:${read.table}`);
    }
    return knownMetric(row.n, asOf, read.coverageStart);
  } catch (error) {
    return unavailableMetric(asOf, `read_failed:${read.table}:${failureCode(error)}`);
  }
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
    db = openSqliteDatabase(dbPath, { readonly: true, busyTimeoutMs: READ_BUSY_TIMEOUT_MS });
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

// Each statement reads ONE table; every dynamic value is a bound parameter.
const OBSERVATION_USER_TURNS = `
  SELECT COUNT(*) AS n
  FROM governance_observations
  WHERE host_kind = ?
    AND kind = 'user_turn'
    AND retention_class IN ('operational', 'promoted')
    AND observed_at >= ?`;
const ADMISSIONS_OF_DECISION = `
  SELECT COUNT(*) AS n
  FROM governance_signal_admissions
  WHERE decision = ?
    AND COALESCE(updated_at, created_at) >= ?`;
const CONFIRMATIONS_RESOLVED_AS = `
  SELECT COUNT(*) AS n
  FROM signal_confirmations
  WHERE resolution = ?
    AND COALESCE(resolved_at, created_at) >= ?`;

export function computeIngestionFlowStatus(
  workspaceDir: string,
  now: Date = new Date(),
): IngestionFlowStatusView {
  const asOf = now.toISOString();
  const sinceIso = new Date(now.getTime() - WINDOW_DAYS * MS_PER_DAY).toISOString();
  const perception = buildPainPerceptionView(workspaceDir);

  // ── trajectory store: one shared open, then independent reads ──
  const dbPath = resolveTrajectoryDbPath(workspaceDir);
  const trajectoryDbPresent = fs.existsSync(dbPath);
  let trajectoryDbReadable = false;
  let db: Database.Database | null = null;
  // The state every trajectory-backed metric starts from when there is no
  // readable store: "nothing recorded" for a missing file, "unreadable" otherwise.
  let storeMetric: FlowMetric | null = null;
  if (!trajectoryDbPresent) {
    storeMetric = emptyMetric(asOf, 'trajectory_db_missing');
  } else {
    try {
      db = openSqliteDatabase(dbPath, { readonly: true, busyTimeoutMs: READ_BUSY_TIMEOUT_MS });
      // SQLite defers "not a database" to the first read, so opening is not
      // proof of readability: read the schema once before calling it readable.
      tableExists(db, 'user_turns');
      trajectoryDbReadable = true;
    } catch (error) {
      storeMetric = unavailableMetric(asOf, `trajectory_db_unreadable:${failureCode(error)}`);
      try {
        db?.close();
      } catch {
        // ignore close errors
      }
      db = null;
    }
  }
  const readCount = (read: CountRead): FlowMetric => {
    if (db === null || storeMetric !== null) return storeMetric ?? unavailableMetric(asOf, 'trajectory_db_unreadable');
    return readTableCount(db, read, asOf);
  };
  const windowed = (table: string, sql: string, params: readonly unknown[]): CountRead => ({ table, sql, params, coverageStart: sinceIso });

  let openclawTurns: FlowMetric;
  let codexTurns: FlowMetric;
  let workbuddyTurns: FlowMetric;
  let approvedLast7d: FlowMetric;
  let dismissedLast7d: FlowMetric;
  let acknowledgedLast7d: FlowMetric;
  let sourceRevokedLast7d: FlowMetric;
  let painEventsLast7d: FlowMetric;
  let signalQueuePending: FlowMetric;
  let signalQueueAbandonedLast7d: FlowMetric;
  let inboxSourceMissing: string | null = null;
  try {
    // OpenClaw user turns: ONLY count `user_turns` (never `governance_observations`)
    openclawTurns = readCount(windowed('user_turns', 'SELECT COUNT(*) AS n FROM user_turns WHERE created_at >= ?', [sinceIso]));
    codexTurns = readCount(windowed('governance_observations', OBSERVATION_USER_TURNS, ['codex', sinceIso]));
    workbuddyTurns = readCount(windowed('governance_observations', OBSERVATION_USER_TURNS, ['workbuddy', sinceIso]));

    // W3: Approved candidates across all 3 hosts converge on GSA (`inbox_approved`).
    approvedLast7d = readCount(windowed('governance_signal_admissions', ADMISSIONS_OF_DECISION, ['inbox_approved', sinceIso]));
    // Dismissed / acknowledged / revoked on Codex & WorkBuddy live on GSA; the
    // OpenClaw ones live on `signal_confirmations` without creating GSA
    // markers, so the two never overlap.
    dismissedLast7d = sumMetrics(asOf, sinceIso, [
      readCount(windowed('governance_signal_admissions', ADMISSIONS_OF_DECISION, ['inbox_dismissed', sinceIso])),
      readCount(windowed('signal_confirmations', CONFIRMATIONS_RESOLVED_AS, ['inbox_dismissed', sinceIso])),
    ]);
    acknowledgedLast7d = sumMetrics(asOf, sinceIso, [
      readCount(windowed('governance_signal_admissions', ADMISSIONS_OF_DECISION, ['acknowledged_observation', sinceIso])),
      readCount(windowed('signal_confirmations', CONFIRMATIONS_RESOLVED_AS, ['acknowledged_observation', sinceIso])),
    ]);
    sourceRevokedLast7d = sumMetrics(asOf, sinceIso, [
      readCount(windowed('governance_signal_admissions', ADMISSIONS_OF_DECISION, ['source_revoked', sinceIso])),
      readCount(windowed('signal_confirmations', CONFIRMATIONS_RESOLVED_AS, ['source_revoked', sinceIso])),
    ]);
    painEventsLast7d = readCount(windowed('pain_events', 'SELECT COUNT(*) AS n FROM pain_events WHERE created_at >= ?', [sinceIso]));

    // PRI-1347 signal-detection health: the confirmation queue is the durable
    // buffer that replaced silent drops. Same exclusion filter as the consumer
    // (listPendingSignalConfirmations) so the count never disagrees with what
    // the observer would actually pull.
    signalQueuePending = readCount({
      table: 'signal_confirmations',
      sql: `SELECT COUNT(*) AS n
       FROM signal_confirmations
       WHERE status = 'pending'
         AND (resolution IS NULL OR (resolution NOT LIKE 'inbox_%' AND resolution NOT IN ('source_revoked', 'acknowledged_observation')))`,
      params: [],
      coverageStart: null,
    });
    signalQueueAbandonedLast7d = readCount(windowed(
      'signal_confirmations',
      'SELECT COUNT(*) AS n FROM signal_confirmations WHERE status = \'abandoned\' AND COALESCE(resolved_at, created_at) >= ?',
      [sinceIso],
    ));

    // The inbox reader SKIPS a source whose table is absent instead of failing,
    // so "every source present" is the inbox metric's own precondition. Which
    // sources exist is decided here, while the store is open (SPEC §7.1: a
    // missing source must never read as a confirmed zero).
    if (db !== null) {
      const missingSources: string[] = [];
      if (!tableExists(db, 'governance_signal_admissions')) missingSources.push('governance_signal_admissions');
      if (!tableExists(db, 'signal_confirmations')) missingSources.push('signal_confirmations');
      if (missingSources.length > 0) inboxSourceMissing = missingSources.join(',');
    }
  } finally {
    if (db !== null) {
      try {
        db.close();
      } catch {
        // ignore close errors
      }
    }
  }

  // The inbox is read from the same store. Its reader reports "no candidates"
  // both when a source is absent and when it cannot be opened, so the store's
  // own state decides: nothing recorded, or unknown — never a fabricated zero.
  let activeInbox: FlowMetric;
  if (storeMetric !== null && storeMetric.status === 'unavailable') {
    activeInbox = unavailableMetric(asOf, storeMetric.reason ?? 'trajectory_db_unreadable');
  } else if (storeMetric === null && inboxSourceMissing !== null) {
    // A readable store that lacks an inbox source table. The reader skips that
    // source, so what it returns is exactly the candidates of the sources that
    // REMAIN: a lower bound on the inbox — never "confirmed no candidates", and
    // never "nothing known" either (SPEC §7.1: a missing source must not read
    // as zero, and a readable source must not be thrown away with it).
    try {
      const remaining = listPainInboxItems({ workspaceDir, now }).items.length;
      activeInbox = {
        value: null, status: 'unavailable', reason: `pain_inbox_source_missing:${inboxSourceMissing}`,
        asOf, lastVerifiedAt: null, coverageStart: null, knownLowerBound: remaining,
      };
    } catch (error) {
      activeInbox = unavailableMetric(asOf, `pain_inbox_source_missing:${inboxSourceMissing};pain_inbox_unreadable:${failureCode(error)}`);
    }
  } else {
    try {
      const items = listPainInboxItems({ workspaceDir, now }).items.length;
      activeInbox = storeMetric !== null
        ? emptyMetric(asOf, storeMetric.reason ?? 'trajectory_db_missing')
        : knownMetric(items, asOf, null);
    } catch (error) {
      activeInbox = unavailableMetric(asOf, `pain_inbox_unreadable:${failureCode(error)}`);
    }
  }

  const stuckPainRead = readStuckPains(workspaceDir, now);
  // PRI-1347: refusal witness + signal health reads are independent small
  // files — a failure degrades their own field to null, never the response.
  const refusalRead = readPainSubmissionRefusals(workspaceDir);
  const health = readSignalHealth(join(workspaceDir, '.state'));

  const totalUserTurns = sumMetrics(asOf, sinceIso, [openclawTurns, codexTurns, workbuddyTurns]);
  const metrics: IngestionFlowMetrics = {
    windowDays: WINDOW_DAYS,
    sinceIso,
    userTurns: { openclaw: openclawTurns, codex: codexTurns, workbuddy: workbuddyTurns },
    totalUserTurns,
    activeInbox,
    approvedLast7d,
    dismissedLast7d,
    acknowledgedLast7d,
    sourceRevokedLast7d,
    painEventsLast7d,
    signalQueuePending,
    signalQueueAbandonedLast7d,
  };

  // The total is derived from the per-host metrics and would only repeat
  // their reasons, so it does not add its own.
  const unreadableReasons = [
    ...new Set([
      openclawTurns, codexTurns, workbuddyTurns, activeInbox, approvedLast7d, dismissedLast7d,
      acknowledgedLast7d, sourceRevokedLast7d, painEventsLast7d, signalQueuePending, signalQueueAbandonedLast7d,
    ].flatMap((metric) => (metric.status === 'unavailable' && metric.reason !== null ? [metric.reason] : []))),
  ];
  const stuckUnreadable = stuckPainRead.status === 'unreadable';
  const degradationReasons = [...unreadableReasons, ...(stuckUnreadable ? ['state_db_unreadable'] : [])];
  return {
    generatedAt: asOf,
    trajectoryDbPresent,
    trajectoryDbReadable: trajectoryDbPresent ? trajectoryDbReadable : false,
    degraded: degradationReasons.length > 0,
    ...(degradationReasons.length > 0 ? { degradationReason: degradationReasons.join(';') } : {}),
    // null when the inbox could not be read; an empty store has no candidates;
    // a lower bound above zero proves candidates even when a source is missing.
    hasConfirmableCandidates: activeInbox.value !== null
      ? activeInbox.value > 0
      : activeInbox.status === 'empty'
        ? false
        : activeInbox.knownLowerBound !== null && activeInbox.knownLowerBound > 0 ? true : null,
    metrics,
    perception,
    stuckPains: stuckPainRead.status === 'ok' ? stuckPainRead.items : [],
    submissionRefusals: refusalRead.status === 'ok'
      ? {
        total: refusalRead.total,
        recent: refusalRead.recent.map((record) => ({
          refusedAt: record.refusedAt,
          reasonCode: record.reasonCode,
          refusalCode: record.refusalCode ?? null,
          painId: record.painId ?? null,
        })),
      }
      : null,
    signalHealth: health !== null
      ? {
        stage2Invocations: health.stage2Invocations,
        stage2Confirmed: health.stage2Confirmed,
        stage2DiscoverySkipped: health.stage2DiscoverySkipped,
      }
      : null,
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
