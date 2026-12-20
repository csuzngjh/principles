/**
 * Stage-2 Conversation Context Hydrator — SPEC-PD-PAIN-DETECTION-UPGRADE-001 R1-2.
 *
 * Hydrates bounded, host-owned `Stage2ConversationContext` for Codex and
 * WorkBuddy pending correction candidates before Stage-2 LLM classification
 * and Gate 3 confidence gating.
 *
 * Architectural invariants (TD-PD-PAIN-DETECTION-UPGRADE-001 §2.2):
 * - Consent fail-closed: checks `readSourceMaterialAuthorization` before
 *   reading any observation row. Unauthorized hosts receive
 *   `priorAssistantTurnCount: null` (unknown), never fabricated `0`.
 * - Anchor resolution by `(host_kind, rollout_identity, logical_key)` on
 *   `governance_observations` — never GSA `created_at`.
 * - Ordering strictly uses `source_order` (byte offset within the rollout).
 *   If `source_order` is missing on the anchor or mixed (some rows NULL, some
 *   non-NULL) within the same rollout, returns `priorAssistantTurnCount: null`
 *   honestly rather than fabricating `0` or guessing insertion order.
 * - Filters strictly to `kind IN ('assistant_turn', 'tool_call')` and
 *   `retention_class IN ('operational', 'promoted')` within the same
 *   `rollout_row_id`.
 */

import fs from 'node:fs';
import type Database from 'better-sqlite3';
import { openSqliteDatabase } from './workspace-database.js';
import type { Stage2ConversationContext } from '@principles/core/runtime';
import { resolveTrajectoryDbPath } from '@principles/core/runtime/storage-paths';
import { readSourceMaterialAuthorization } from './source-material-authorization.js';
import type { ObservationDatabaseFactory } from './governance-observation-store.js';

type Stage2AssistantTurnSummary = Stage2ConversationContext['recentAssistantTurns'][number];

const DEFAULT_MAX_RECENT_ASSISTANT_TURNS = 4;
const DEFAULT_MAX_SUMMARY_CHARS = 240;

export interface Stage2HydrationCandidate {
  readonly logicalObservationKey: string;
  readonly hostKind: 'codex' | 'workbuddy';
  readonly rolloutIdentity: string;
  readonly rootSessionId: string;
  readonly hostTurnId: string;
}

export interface HydrateStage2ContextInput {
  readonly workspaceDir: string;
  readonly candidate: Stage2HydrationCandidate;
  readonly maxRecentAssistantTurns?: number;
  readonly maxSummaryChars?: number;
  readonly now?: Date;
  readonly databaseFactory?: ObservationDatabaseFactory;
}

export type Stage2ContextUnavailableReason =
  | 'consent_not_authorized'
  | 'trajectory_db_missing'
  | 'observations_table_missing'
  | 'anchor_missing'
  | 'source_order_unproven'
  | 'source_order_mixed'
  | 'read_error';

export type Stage2ContextHydration =
  | { readonly status: 'hydrated'; readonly context: Stage2ConversationContext }
  | {
    readonly status: 'unavailable';
    readonly reason: Stage2ContextUnavailableReason;
    /** Only a transient/read-later reason may defer classification; consent denial never does. */
    readonly retryable: boolean;
    readonly context: Stage2ConversationContext;
  };

interface AnchorRow {
  readonly id: number;
  readonly rollout_row_id: number;
  readonly source_order: number | null;
  readonly observed_at: string;
}

interface PriorObservationRow {
  readonly id: number;
  readonly kind: string;
  readonly visible_text: string | null;
  readonly sanitized_tool_facts_json: string | null;
  readonly source_order: number | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isAnchorRow(value: unknown): value is AnchorRow {
  if (!isRecord(value)) return false;
  return (
    typeof value.id === 'number' &&
    typeof value.rollout_row_id === 'number' &&
    (value.source_order === null || typeof value.source_order === 'number') &&
    typeof value.observed_at === 'string'
  );
}

function isPriorObservationRow(value: unknown): value is PriorObservationRow {
  if (!isRecord(value)) return false;
  return (
    typeof value.id === 'number' &&
    typeof value.kind === 'string' &&
    (value.visible_text === null || typeof value.visible_text === 'string') &&
    (value.sanitized_tool_facts_json === null || typeof value.sanitized_tool_facts_json === 'string') &&
    (value.source_order === null || typeof value.source_order === 'number')
  );
}

function unknownContext(snapshotCapturedAt: string): Stage2ConversationContext {
  return {
    priorAssistantTurnCount: null,
    recentAssistantTurns: [],
    snapshotCapturedAt,
  };
}

function unavailable(
  reason: Stage2ContextUnavailableReason,
  snapshotCapturedAt: string,
): Stage2ContextHydration {
  return {
    status: 'unavailable',
    reason,
    // Only ordering/read reasons can resolve on a later worker cycle after the
    // existing transcript catch-up converges (SPEC §6.2.5 follow-up). A missing
    // anchor/db/table or consent denial is not a transient context wait.
    retryable: reason === 'source_order_unproven' || reason === 'source_order_mixed' || reason === 'read_error',
    context: unknownContext(snapshotCapturedAt),
  };
}

function truncateText(text: string, maxChars: number): string {
  const collapsed = text.replace(/\s+/g, ' ').trim();
  if (collapsed.length <= maxChars) return collapsed;
  return `${collapsed.slice(0, Math.max(1, maxChars - 1))}…`;
}

function formatToolFactsSummary(rawJson: string | null, maxChars: number): string {
  if (!rawJson) return '[tool_call]';
  try {
    const parsed: unknown = JSON.parse(rawJson);
    if (isRecord(parsed)) {
      const obj = isRecord(parsed.facts) ? parsed.facts : parsed;
      const toolName =
        typeof obj.toolName === 'string'
          ? obj.toolName
          : typeof obj.tool === 'string'
            ? obj.tool
            : typeof obj.name === 'string'
              ? obj.name
              : 'tool';
      const outcome =
        typeof obj.outcome === 'string'
          ? obj.outcome
          : typeof obj.status === 'string'
            ? obj.status
            : undefined;
      const detail =
        typeof obj.error === 'string'
          ? obj.error
          : typeof obj.summary === 'string'
            ? obj.summary
            : undefined;
      const parts = [`[tool:${toolName}]`];
      if (outcome) parts.push(`outcome=${outcome}`);
      if (detail) parts.push(detail);
      return truncateText(parts.join(' '), maxChars);
    }
  } catch {
    // Fall back to bounded raw string preview if JSON is malformed.
  }
  return truncateText(`[tool_call] ${rawJson}`, maxChars);
}

function summarizeObservationRow(row: PriorObservationRow, maxChars: number): Stage2AssistantTurnSummary | null {
  if (row.kind === 'assistant_turn') {
    const text = row.visible_text?.trim();
    if (!text) return null;
    return { summary: truncateText(text, maxChars), referenced: false };
  }
  if (row.kind === 'tool_call') {
    const summary = row.visible_text?.trim()
      ? truncateText(`[tool_call] ${row.visible_text}`, maxChars)
      : formatToolFactsSummary(row.sanitized_tool_facts_json, maxChars);
    return { summary, referenced: false };
  }
  return null;
}

/**
 * Hydrate bounded conversation facts (`Stage2ConversationContext`) from
 * `governance_observations` for a Codex or WorkBuddy pending correction
 * candidate. Never throws; degrades honestly to `priorAssistantTurnCount: null`
 * when consent is missing/revoked, the trajectory DB or anchor row is absent,
 * or `source_order` is missing/mixed.
 */
export function hydrateStage2ContextWithStatus(
  input: HydrateStage2ContextInput,
): Stage2ContextHydration {
  const snapshotCapturedAt = (input.now ?? new Date()).toISOString();
  const maxRecent = Math.max(1, input.maxRecentAssistantTurns ?? DEFAULT_MAX_RECENT_ASSISTANT_TURNS);
  const maxChars = Math.max(32, input.maxSummaryChars ?? DEFAULT_MAX_SUMMARY_CHARS);

  // Fail-closed consent gate: never read observations from an unauthorized host.
  const authz = readSourceMaterialAuthorization({
    workspaceDir: input.workspaceDir,
    hostKind: input.candidate.hostKind,
  });
  if (authz.status !== 'authorized') {
    return unavailable('consent_not_authorized', snapshotCapturedAt);
  }

  const dbPath = resolveTrajectoryDbPath(input.workspaceDir);
  if (!input.databaseFactory && !fs.existsSync(dbPath)) {
    return unavailable('trajectory_db_missing', snapshotCapturedAt);
  }

  let db: Database.Database | null = null;
  try {
    db = openSqliteDatabase(dbPath, {
      readonly: true,
      ...(input.databaseFactory ? { factory: input.databaseFactory } : {}),
    });

    const tableExists = db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'governance_observations' LIMIT 1")
      .get();
    if (!tableExists) {
      return unavailable('observations_table_missing', snapshotCapturedAt);
    }

    const rawAnchor: unknown = db
      .prepare(
        `SELECT id, rollout_row_id, source_order, observed_at
         FROM governance_observations
         WHERE host_kind = ? AND rollout_identity = ? AND logical_key = ?
           AND kind IN ('user_turn', 'assistant_turn', 'tool_call')
         LIMIT 1`,
      )
      .get(
        input.candidate.hostKind,
        input.candidate.rolloutIdentity,
        input.candidate.logicalObservationKey,
      );

    if (!isAnchorRow(rawAnchor)) {
      return unavailable('anchor_missing', snapshotCapturedAt);
    }

    // Ordering safety: if the anchor lacks `source_order` (e.g., live-hook row
    // before transcript convergence), we cannot prove whether earlier backfilled
    // rows preceded it without risking a fabricated 0. Degrade honestly to null.
    if (rawAnchor.source_order === null) {
      return unavailable('source_order_unproven', snapshotCapturedAt);
    }

    // Check for mixed ordering within the same rollout: if any active
    // assistant_turn/tool_call row lacks `source_order`, total order is
    // unprovable — degrade honestly to null rather than fabricating 0.
    const rawUnordered: unknown = db
      .prepare(
        `SELECT COUNT(*) AS n
         FROM governance_observations
         WHERE rollout_row_id = ?
           AND kind IN ('assistant_turn', 'tool_call')
           AND retention_class IN ('operational', 'promoted')
           AND source_order IS NULL`,
      )
      .get(rawAnchor.rollout_row_id);

    const unorderedCount = isRecord(rawUnordered) && typeof rawUnordered.n === 'number' ? rawUnordered.n : 0;
    if (unorderedCount > 0) {
      return unavailable('source_order_mixed', snapshotCapturedAt);
    }

    const rawPriorRows: unknown = db
      .prepare(
        `SELECT id, kind, visible_text, sanitized_tool_facts_json, source_order
         FROM governance_observations
         WHERE rollout_row_id = ?
           AND kind IN ('assistant_turn', 'tool_call')
           AND retention_class IN ('operational', 'promoted')
           AND (source_order < ? OR (source_order = ? AND id < ?))
         ORDER BY source_order ASC, id ASC`,
      )
      .all(rawAnchor.rollout_row_id, rawAnchor.source_order, rawAnchor.source_order, rawAnchor.id);

    const priorRows: PriorObservationRow[] = Array.isArray(rawPriorRows)
      ? rawPriorRows.filter(isPriorObservationRow)
      : [];

    let priorAssistantTurnCount = 0;
    const summaries: Stage2AssistantTurnSummary[] = [];
    for (const row of priorRows) {
      if (row.kind === 'assistant_turn') {
        priorAssistantTurnCount += 1;
      }
      const summary = summarizeObservationRow(row, maxChars);
      if (summary !== null) {
        summaries.push(summary);
      }
    }

    // Keep the most recent bounded window in chronological (old -> new) order.
    const recentAssistantTurns =
      summaries.length > maxRecent ? summaries.slice(summaries.length - maxRecent) : summaries;

    return {
      status: 'hydrated',
      context: {
        priorAssistantTurnCount,
        recentAssistantTurns,
        snapshotCapturedAt,
      },
    };
  } catch {
    return unavailable('read_error', snapshotCapturedAt);
  } finally {
    if (db !== null) {
      try {
        db.close();
      } catch {
        // Ignore close errors on readonly handle.
      }
    }
  }
}

/**
 * Backward-compatible call-site view: use `hydrateStage2ContextWithStatus` when
 * the caller must distinguish a transient context wait from a usable snapshot.
 */
export function hydrateStage2ContextForCandidate(
  input: HydrateStage2ContextInput,
): Stage2ConversationContext {
  return hydrateStage2ContextWithStatus(input).context;
}
