/**
 * Notification decision logic: approvals polling + update-available polling.
 * Pure functions over validated snapshots — HTTP and timers live in main.
 *
 * Contract (PRI-526):
 *   - First approvals snapshot after launch is a SILENT baseline (existing
 *     pending items do not fire notifications).
 *   - Afterwards, any pending approvalId not yet recorded fires one
 *     notification; a persisted store prevents re-notification across restarts.
 *   - Update-available notifies at most once per version.
 */

import { createHash } from 'node:crypto';
import { isDigest, NOTIFIED_IDS_CAP } from './state-store.js';

export interface ApprovalsSnapshot {
  pendingCount: number;
  approvalIds: string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/**
 * Validate a /api/approvals?status=pending response body.
 * Returns undefined on malformed input — callers skip the tick and count a
 * consecutive failure instead of silently treating it as "no approvals".
 */
export function parseApprovalsResponse(body: unknown): ApprovalsSnapshot | undefined {
  if (!isRecord(body) || body.success !== true) return undefined;
  const {data} = body;
  if (!isRecord(data)) return undefined;
  const { items, total, stats } = data;
  if (!Array.isArray(items) || !isRecord(stats) || total !== items.length || stats.pending !== total) return undefined;
  const ids = new Set<string>();
  for (const item of items) {
    if (!isRecord(item) || item.status !== 'pending' || typeof item.approvalId !== 'string'
      || !item.approvalId.trim() || ids.has(item.approvalId)) return undefined;
    ids.add(item.approvalId);
  }
  return { pendingCount: items.length, approvalIds: [...ids] };
}

export interface PendingDiffInput {
  /** Whether a baseline snapshot has already been recorded for this run. */
  hasBaseline: boolean;
  /** Ids already recorded (baseline + previously notified), persisted across restarts. */
  knownIds: ReadonlySet<string>;
  snapshotIds: string[];
}

export interface PendingDiffResult {
  /** Baseline to record when this is the first snapshot (already-known ids, silent). */
  baselineIds?: string[];
  /** Ids to notify NOW. */
  notifyIds: string[];
}

export function diffPendingApprovals(input: PendingDiffInput): PendingDiffResult {
  if (!input.hasBaseline) {
    return { baselineIds: [...input.snapshotIds], notifyIds: [] };
  }
  const notifyIds = input.snapshotIds.filter((id) => !input.knownIds.has(id));
  return { notifyIds };
}

export interface UpdateCheckInfo {
  hasUpdate: boolean;
  latestVersion?: string;
}

/** Validate a /api/update/check response body. */
export function parseUpdateCheckResponse(body: unknown): UpdateCheckInfo | undefined {
  if (!isRecord(body)) return undefined;
  const {data} = body;
  const source = isRecord(data) ? data : body;
  const {hasUpdate} = source;
  if (typeof hasUpdate !== 'boolean') return undefined;
  const {latestVersion} = source;
  if (latestVersion !== undefined && typeof latestVersion !== 'string') return undefined;
  return { hasUpdate, latestVersion };
}

/** Notify at most once per version (per persisted notifiedUpdateVersions). */
export function shouldNotifyUpdate(notifiedVersions: readonly string[], info: UpdateCheckInfo): boolean {
  if (!info.hasUpdate) return false;
  if (info.latestVersion === undefined) return false;
  return !notifiedVersions.includes(info.latestVersion);
}

export function attentionKey(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export interface RuleNotice {
  eventKey: string;
  activationId: string;
  kind: 'restricted' | 'blocked' | 'degraded';
  title: string;
  approvedAt: string | null;
  host: string | null;
}

function boundedNoticeText(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const text = value.trim();
  return text.length > 0 && Array.from(text).length <= max ? text : undefined;
}

function validIdentifier(value: unknown): value is string {
  return typeof value === 'string' && /^[a-zA-Z0-9_.:-]{1,256}$/.test(value);
}

/** Only a complete, scoped projection can retire a previous restriction.
 * Never infer host protection from verdicts, counts or a missing entry. */
export function parseRuleAttention(body: unknown, workspaceKey: string) {
  if (!isRecord(body) || body.success !== true || !isRecord(body.data)) return undefined;
  const projection = body.data.attention;
  if (!isRecord(projection) || !isDigest(workspaceKey) || projection.workspaceKey !== workspaceKey) return undefined;
  const { items, cursor } = projection;
  if (!Array.isArray(items) || items.length > NOTIFIED_IDS_CAP || !isDigest(cursor)) return undefined;
  const byEvent = new Map<string, RuleNotice>();
  for (const item of items) {
    if (!isRecord(item) || (item.kind !== 'restricted' && item.kind !== 'blocked' && item.kind !== 'degraded')
      || !validIdentifier(item.eventId) || !validIdentifier(item.activationId)) return undefined;
    const title = boundedNoticeText(item.title, 160);
    if (title === undefined) return undefined;
    if (item.approvedAt !== null && (typeof item.approvedAt !== 'string' || item.approvedAt.length === 0 || item.approvedAt.length > 40)) return undefined;
    if (item.host !== null && (typeof item.host !== 'string' || item.host.length === 0 || item.host.length > 40)) return undefined;
    const eventKey = attentionKey(item.eventId);
    const previous = byEvent.get(eventKey);
    if (previous && previous.activationId !== item.activationId) return undefined;
    byEvent.set(eventKey, {
      eventKey, activationId: item.activationId, kind: item.kind, title,
      approvedAt: item.approvedAt, host: item.host,
    });
  }
  if (attentionKey(JSON.stringify(items)) !== cursor) return undefined;
  return { cursor, current: [...byEvent.values()] };
}
