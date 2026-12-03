/**
 * Unified Pain Inbox Service — SPEC-PD-PAIN-DETECTION-UPGRADE-001 R2 (W3 & W4).
 *
 * Bridges BOTH storage authorities (`governance_signal_admissions` for
 * Codex/WorkBuddy and `signal_confirmations` for OpenClaw) behind one
 * Owner-facing Pain Inbox contract and converges ALL Owner approvals onto the
 * single Canonical Admission spine (`pain_events` + Diagnostician task via
 * `governance_signal_admissions` marker).
 *
 * Architectural invariants:
 * - W3 (OpenClaw GSA Marker Bridge + Complete CAS State Machine):
 *   Never writes nonexistent columns (`canonical_pain_id`, `diagnostician_task_id`)
 *   to `signal_confirmations`. When an Owner approves an OpenClaw confirmation,
 *   a unified GSA Admission Marker (`host_kind='openclaw'`,
 *   `logical_observation_key='openclaw:confirmation:<id>'`) is created/bound
 *   inside `governance_signal_admissions` to own the canonical pain ID,
 *   Diagnostician task ID, `ownerApproval`, and cross-DB reconciliation.
 *   State transitions:
 *     `inbox_candidate` --(CAS claim_token)--> `inbox_approving`
 *     `inbox_approving` --(Canonical Admission)--> `inbox_approved` (idempotent terminal)
 *     Stale `inbox_approving` (>10m claim TTL) recovers: resumes task creation if
 *     `canonical_pain_id` already landed, else reverts safely to `inbox_candidate`.
 * - P2-1 (Neutral Correction Guard):
 *   Calm neutral corrections (`acknowledgeOnly: true`) transition to terminal
 *   `acknowledged_observation` without escalating into a formal Pain row.
 * - W4 (Explicit Terminal `source_revoked`):
 *   `listPainInboxItems()` and `admitOwnerApprovedInboxCandidate()` strictly
 *   exclude `source_revoked` rows and re-verify `readSourceMaterialAuthorization()`
 *   live before admitting.
 */

import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { resolveTrajectoryDbPath } from '@principles/core/runtime/storage-paths';
import { readSourceMaterialAuthorization } from './source-material-authorization.js';
import { ensureGovernanceDiagnosticianTask } from './governance-signal-admission.js';
import type { ObservationDatabaseFactory } from './governance-observation-store.js';

export const PAIN_INBOX_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const PAIN_INBOX_APPROVING_TTL_MS = 10 * 60 * 1000;

export type PainInboxSource = 'gsa' | 'openclaw_confirmation';
export type PainInboxHostKind = 'codex' | 'workbuddy' | 'openclaw';
export type PainInboxStatus = 'inbox_candidate' | 'inbox_approving';

export interface PainInboxItem {
  /** Stable composite item id: `gsa:<logicalObservationKey>` or `oc:<confirmationId>`. */
  readonly id: string;
  readonly source: PainInboxSource;
  readonly hostKind: PainInboxHostKind;
  readonly sessionId: string;
  readonly signalKind: string;
  readonly status: PainInboxStatus;
  readonly excerpt: string;
  readonly confidence: number | null;
  readonly reason: string | null;
  readonly createdAt: string;
  readonly expiresAt: string;
}

export interface ListPainInboxResult {
  readonly ok: true;
  readonly items: readonly PainInboxItem[];
  readonly total: number;
  readonly byHost: {
    readonly openclaw: number;
    readonly codex: number;
    readonly workbuddy: number;
  };
}

export interface AdmitInboxCandidateInput {
  readonly workspaceDir: string;
  readonly itemId: string;
  /** Optional Owner note or frustration confirmation. */
  readonly ownerNote?: string;
  /** P2-1: calm neutral correction — archive as acknowledged_observation without escalating to Pain. */
  readonly acknowledgeOnly?: boolean;
  readonly now?: Date;
  readonly databaseFactory?: ObservationDatabaseFactory;
}

export type AdmitInboxCandidateResult =
  | {
      readonly ok: true;
      readonly disposition:
        | 'inbox_approved'
        | 'already_approved'
        | 'acknowledged_observation'
        | 'already_in_progress'
        | 'not_found'
        | 'source_revoked'
        | 'expired';
      readonly itemId: string;
      readonly canonicalPainId?: string;
      readonly diagnosticianTaskId?: string;
      readonly reason?: string;
    }
  | {
      readonly ok: false;
      readonly reason: string;
      readonly nextAction: string;
    };

export interface DismissInboxCandidateInput {
  readonly workspaceDir: string;
  readonly itemId: string;
  readonly reason?: string;
  readonly now?: Date;
  readonly databaseFactory?: ObservationDatabaseFactory;
}

export type DismissInboxCandidateResult =
  | {
      readonly ok: true;
      readonly disposition: 'inbox_dismissed' | 'not_found' | 'already_resolved';
      readonly itemId: string;
    }
  | {
      readonly ok: false;
      readonly reason: string;
      readonly nextAction: string;
    };

export interface ExpireStalePainInboxResult {
  readonly ok: boolean;
  readonly expiredGsa: number;
  readonly expiredOpenClaw: number;
  readonly reason?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function tableExists(db: Database.Database, name: string): boolean {
  return (
    db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1")
      .get(name) !== undefined
  );
}

function parseJsonSafe(raw: string | null): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function openTrajectoryDb(
  workspaceDir: string,
  readonly: boolean,
  factory?: ObservationDatabaseFactory,
): { db: Database.Database; close: () => void } | null {
  const dbPath = resolveTrajectoryDbPath(workspaceDir);
  if (!factory && !fs.existsSync(dbPath)) return null;
  const db = factory
    ? factory(dbPath)
    : new Database(dbPath, readonly ? { readonly: true, fileMustExist: true } : undefined);
  db.pragma('busy_timeout = 5000');
  return {
    db,
    close: () => {
      try {
        db.close();
      } catch {
        // ignore close error
      }
    },
  };
}

function deriveInboxCanonicalPainId(hostKind: PainInboxHostKind, key: string): string {
  const digest = createHash('sha256')
    .update(`pain_inbox:${hostKind}:${key}`)
    .digest('hex')
    .slice(0, 16);
  return `pain_${hostKind}_inbox_${digest}`;
}

function parseItemId(
  itemId: string,
): { source: PainInboxSource; rawKey: string } | null {
  if (itemId.startsWith('gsa:') && itemId.length > 4) {
    return { source: 'gsa', rawKey: itemId.slice(4) };
  }
  if (itemId.startsWith('oc:') && itemId.length > 3) {
    return { source: 'openclaw_confirmation', rawKey: itemId.slice(3) };
  }
  return null;
}

function isExpired(createdAt: string, nowMs: number): boolean {
  const ts = Date.parse(createdAt);
  return Number.isFinite(ts) && nowMs - ts >= PAIN_INBOX_TTL_MS;
}

function computeExpiresAt(createdAt: string): string {
  const ts = Date.parse(createdAt);
  if (!Number.isFinite(ts)) return new Date(Date.now() + PAIN_INBOX_TTL_MS).toISOString();
  return new Date(ts + PAIN_INBOX_TTL_MS).toISOString();
}

/**
 * List unified Pain Inbox candidates across Codex, WorkBuddy, and OpenClaw.
 * Strictly excludes `source_revoked`, expired (>7d), terminal rows, and
 * unauthorized hosts (fail-closed consent check).
 */
export function listPainInboxItems(input: {
  readonly workspaceDir: string;
  readonly hostFilter?: PainInboxHostKind;
  readonly now?: Date;
  readonly databaseFactory?: ObservationDatabaseFactory;
}): ListPainInboxResult {
  const nowMs = (input.now ?? new Date()).getTime();
  const opened = openTrajectoryDb(input.workspaceDir, true, input.databaseFactory);
  if (!opened) {
    return { ok: true, items: [], total: 0, byHost: { openclaw: 0, codex: 0, workbuddy: 0 } };
  }
  const { db, close } = opened;
  try {
    const items: PainInboxItem[] = [];
    const authCache = new Map<PainInboxHostKind, boolean>();
    const isHostAuthorized = (hostKind: PainInboxHostKind): boolean => {
      const cached = authCache.get(hostKind);
      if (cached !== undefined) return cached;
      // OpenClaw operates in-process without a separate transcript-ingestion
      // consent prerequisite unless explicitly revoked in the ledger.
      const auth = readSourceMaterialAuthorization({
        workspaceDir: input.workspaceDir,
        hostKind,
      });
      const allowed =
        hostKind === 'openclaw'
          ? auth.status === 'authorized' || auth.reason === 'consent_missing'
          : auth.status === 'authorized';
      authCache.set(hostKind, allowed);
      return allowed;
    };

    // 1. Codex / WorkBuddy GSA inbox rows
    if (tableExists(db, 'governance_signal_admissions')) {
      const rows = db
        .prepare(
          `SELECT logical_observation_key, host_kind, root_session_id, signal_kind,
                  decision, reason, task_payload_json, created_at
           FROM governance_signal_admissions
           WHERE decision IN ('inbox_candidate', 'inbox_approving')
           ORDER BY created_at DESC`,
        )
        .all() as {
          logical_observation_key: string;
          host_kind: string;
          root_session_id: string;
          signal_kind: string;
          decision: string;
          reason: string | null;
          task_payload_json: string | null;
          created_at: string;
        }[];

      for (const row of rows) {
        const hostKind: PainInboxHostKind =
          row.host_kind === 'workbuddy'
            ? 'workbuddy'
            : row.host_kind === 'openclaw'
              ? 'openclaw'
              : 'codex';
        if (input.hostFilter && input.hostFilter !== hostKind) continue;
        if (!isHostAuthorized(hostKind)) continue;
        if (isExpired(row.created_at, nowMs)) continue;

        const payload = parseJsonSafe(row.task_payload_json);
        const trigger = payload && isRecord(payload.trigger) ? payload.trigger : null;
        const inbox = payload && isRecord(payload.inbox) ? payload.inbox : null;
        const excerpt =
          trigger && typeof trigger.text === 'string'
            ? trigger.text.slice(0, 300)
            : '';
        const confidence =
          inbox && typeof inbox.confidence === 'number' ? inbox.confidence : null;
        const signalKind =
          inbox && typeof inbox.signalKind === 'string'
            ? inbox.signalKind
            : row.signal_kind || 'mid_confidence_correction';

        items.push({
          id: `gsa:${row.logical_observation_key}`,
          source: 'gsa',
          hostKind,
          sessionId: row.root_session_id,
          signalKind,
          status: row.decision === 'inbox_approving' ? 'inbox_approving' : 'inbox_candidate',
          excerpt,
          confidence,
          reason: row.reason,
          createdAt: row.created_at,
          expiresAt: computeExpiresAt(row.created_at),
        });
      }
    }

    // 2. OpenClaw signal_confirmations inbox rows
    if (
      (!input.hostFilter || input.hostFilter === 'openclaw') &&
      isHostAuthorized('openclaw') &&
      tableExists(db, 'signal_confirmations')
    ) {
      const rows = db
        .prepare(
          `SELECT id, session_id, excerpt, resolution, created_at
           FROM signal_confirmations
           WHERE status = 'pending'
             AND resolution IN ('inbox_candidate', 'inbox_approving')
           ORDER BY created_at DESC`,
        )
        .all() as {
          id: string;
          session_id: string;
          excerpt: string;
          resolution: string;
          created_at: string;
        }[];

      for (const row of rows) {
        if (isExpired(row.created_at, nowMs)) continue;
        items.push({
          id: `oc:${row.id}`,
          source: 'openclaw_confirmation',
          hostKind: 'openclaw',
          sessionId: row.session_id,
          signalKind: 'mid_confidence_correction',
          status: row.resolution === 'inbox_approving' ? 'inbox_approving' : 'inbox_candidate',
          excerpt: (row.excerpt ?? '').slice(0, 300),
          confidence: null,
          reason: row.resolution,
          createdAt: row.created_at,
          expiresAt: computeExpiresAt(row.created_at),
        });
      }
    }

    items.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
    const byHost = {
      openclaw: items.filter((i) => i.hostKind === 'openclaw').length,
      codex: items.filter((i) => i.hostKind === 'codex').length,
      workbuddy: items.filter((i) => i.hostKind === 'workbuddy').length,
    };
    return { ok: true, items, total: items.length, byHost };
  } finally {
    close();
  }
}

/**
 * Owner-approved admission of a Pain Inbox candidate (W3 CAS state machine).
 *
 * Supports both GSA (`gsa:<key>`) and OpenClaw (`oc:<id>`) candidates, bridging
 * OpenClaw approvals onto a unified GSA Admission Marker
 * (`logical_observation_key = 'openclaw:confirmation:<id>'`) and inserting
 * into `pain_events` + `ensureGovernanceDiagnosticianTask()`.
 */
export async function admitOwnerApprovedInboxCandidate(
  input: AdmitInboxCandidateInput,
): Promise<AdmitInboxCandidateResult> {
  const parsedId = parseItemId(input.itemId);
  if (!parsedId) {
    return { ok: true, disposition: 'not_found', itemId: input.itemId, reason: 'invalid_item_id' };
  }
  const now = input.now ?? new Date();
  const nowIso = now.toISOString();
  const nowMs = now.getTime();
  const workspaceDir = path.resolve(input.workspaceDir);
  const opened = openTrajectoryDb(workspaceDir, false, input.databaseFactory);
  if (!opened) {
    return {
      ok: false,
      reason: 'trajectory_db_not_found',
      nextAction: 'Initialize workspace trajectory.db before admitting Pain Inbox candidates.',
    };
  }
  const { db, close } = opened;

  try {
    const claimToken = randomUUID();

    // ── Branch A: GSA candidate (Codex / WorkBuddy) ─────────────────────────
    if (parsedId.source === 'gsa') {
      if (!tableExists(db, 'governance_signal_admissions')) {
        return { ok: true, disposition: 'not_found', itemId: input.itemId };
      }
      const key = parsedId.rawKey;
      const row = db
        .prepare(
          `SELECT id, host_kind, rollout_identity, root_session_id, signal_kind,
                  decision, canonical_pain_id, diagnostician_task_id, reason,
                  task_payload_json, created_at
           FROM governance_signal_admissions
           WHERE logical_observation_key = ?
           LIMIT 1`,
        )
        .get(key) as
        | {
            id: number;
            host_kind: string;
            rollout_identity: string;
            root_session_id: string;
            signal_kind: string;
            decision: string;
            canonical_pain_id: string | null;
            diagnostician_task_id: string | null;
            reason: string | null;
            task_payload_json: string | null;
            created_at: string;
          }
        | undefined;

      if (!row) return { ok: true, disposition: 'not_found', itemId: input.itemId };
      if (row.decision === 'source_revoked') {
        return { ok: true, disposition: 'source_revoked', itemId: input.itemId };
      }
      if (row.decision === 'inbox_approved' || row.decision === 'admitted') {
        return {
          ok: true,
          disposition: 'already_approved',
          itemId: input.itemId,
          ...(row.canonical_pain_id ? { canonicalPainId: row.canonical_pain_id } : {}),
          ...(row.diagnostician_task_id ? { diagnosticianTaskId: row.diagnostician_task_id } : {}),
        };
      }
      if (row.decision === 'acknowledged_observation') {
        return { ok: true, disposition: 'acknowledged_observation', itemId: input.itemId };
      }

      const hostKind: PainInboxHostKind =
        row.host_kind === 'workbuddy'
          ? 'workbuddy'
          : row.host_kind === 'openclaw'
            ? 'openclaw'
            : 'codex';
      const auth = readSourceMaterialAuthorization({ workspaceDir, hostKind });
      if (hostKind !== 'openclaw' && auth.status !== 'authorized') {
        return { ok: true, disposition: 'source_revoked', itemId: input.itemId, reason: auth.reason };
      }
      if (isExpired(row.created_at, nowMs)) {
        return { ok: true, disposition: 'expired', itemId: input.itemId };
      }

      const payload = parseJsonSafe(row.task_payload_json) ?? {};

      // Crash recovery for stale inbox_approving rows
      if (row.decision === 'inbox_approving') {
        const approval = isRecord(payload.inboxApproval) ? payload.inboxApproval : null;
        const claimedAt = approval && typeof approval.claimedAt === 'string' ? Date.parse(approval.claimedAt) : NaN;
        const stale = Number.isFinite(claimedAt) && nowMs - claimedAt >= PAIN_INBOX_APPROVING_TTL_MS;
        if (!stale) {
          return { ok: true, disposition: 'already_in_progress', itemId: input.itemId };
        }
        if (row.canonical_pain_id) {
          // Pain already landed before crash — resume Diagnostician task creation
          const ensured = await ensureGovernanceDiagnosticianTask({
            workspaceDir,
            logicalObservationKey: key,
            canonicalPainId: row.canonical_pain_id,
            ...(input.databaseFactory ? { databaseFactory: input.databaseFactory } : {}),
          });
          db.prepare(
            `UPDATE governance_signal_admissions
             SET decision = 'inbox_approved', updated_at = ?
             WHERE logical_observation_key = ? AND decision = 'inbox_approving'`,
          ).run(nowIso, key);
          return {
            ok: true,
            disposition: 'inbox_approved',
            itemId: input.itemId,
            canonicalPainId: row.canonical_pain_id,
            ...(ensured.ok ? { diagnosticianTaskId: ensured.taskId } : {}),
          };
        }
        // Pain did not land before crash — revert cleanly to inbox_candidate
        db.prepare(
          `UPDATE governance_signal_admissions
           SET decision = 'inbox_candidate', updated_at = ?
           WHERE logical_observation_key = ? AND decision = 'inbox_approving'`,
        ).run(nowIso, key);
      }

      // P2-1: calm neutral correction -> archive as acknowledged_observation without escalating to Pain
      if (input.acknowledgeOnly === true) {
        const nextPayload = {
          ...payload,
          ownerApproval: {
            decision: 'acknowledged_observation',
            decidedAt: nowIso,
            ...(input.ownerNote ? { note: input.ownerNote.slice(0, 300) } : {}),
          },
        };
        const { changes } = db
          .prepare(
            `UPDATE governance_signal_admissions
             SET decision = 'acknowledged_observation', task_payload_json = ?, updated_at = ?
             WHERE logical_observation_key = ? AND decision = 'inbox_candidate'`,
          )
          .run(JSON.stringify(nextPayload), nowIso, key);
        if (changes !== 1) {
          return { ok: true, disposition: 'already_in_progress', itemId: input.itemId };
        }
        return { ok: true, disposition: 'acknowledged_observation', itemId: input.itemId };
      }

      // W3 Step 1: CAS claim inbox_candidate -> inbox_approving
      const approvingPayload = {
        ...payload,
        inboxApproval: { claimToken, claimedAt: nowIso },
      };
      const claimed = db
        .prepare(
          `UPDATE governance_signal_admissions
           SET decision = 'inbox_approving', task_payload_json = ?, updated_at = ?
           WHERE logical_observation_key = ? AND decision = 'inbox_candidate'`,
        )
        .run(JSON.stringify(approvingPayload), nowIso, key);
      if (claimed.changes !== 1) {
        return { ok: true, disposition: 'already_in_progress', itemId: input.itemId };
      }

      // W3 Step 2: Canonical Pain write + marker transition
      const painId =
        typeof payload.pain_id === 'string' && payload.pain_id.length > 0
          ? payload.pain_id
          : deriveInboxCanonicalPainId(hostKind, key);
      const trigger = isRecord(payload.trigger) ? payload.trigger : null;
      const excerpt = trigger && typeof trigger.text === 'string' ? trigger.text : '';
      const reason = `owner_approved_inbox:${(input.ownerNote ?? row.reason ?? 'mid_confidence_correction').slice(0, 180)}`;
      const originSource = `${hostKind}_pain_inbox`;

      const finalTaskPayload = isRecord(payload.task_payload)
        ? {
            ...payload.task_payload,
            origin: { kind: 'automatic_hook', source: originSource },
            ownerApproval: {
              approvedAt: nowIso,
              ...(input.ownerNote ? { note: input.ownerNote.slice(0, 300) } : {}),
            },
          }
        : {
            canonicalPainId: painId,
            sessionId: row.root_session_id,
            source: originSource,
            reason,
            excerpt: excerpt.slice(0, 500),
            origin: { kind: 'automatic_hook', source: originSource },
            ownerApproval: {
              approvedAt: nowIso,
              ...(input.ownerNote ? { note: input.ownerNote.slice(0, 300) } : {}),
            },
          };

      db.transaction(() => {
        if (tableExists(db, 'pain_events')) {
          const exists = db
            .prepare('SELECT 1 FROM pain_events WHERE canonical_pain_id = ? LIMIT 1')
            .get(painId);
          if (!exists) {
            db.prepare(
              `INSERT INTO pain_events (
                 session_id, source, score, reason, severity, origin,
                 canonical_pain_id, host_kind, created_at
               ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            ).run(
              row.root_session_id,
              originSource,
              75,
              reason,
              'medium',
              'automatic_hook',
              painId,
              hostKind,
              nowIso,
            );
          }
        }
        db.prepare(
          `UPDATE governance_signal_admissions
           SET decision = 'inbox_approved', canonical_pain_id = ?, reason = ?,
               task_payload_json = ?, updated_at = ?
           WHERE logical_observation_key = ? AND decision = 'inbox_approving'`,
        ).run(painId, reason.slice(0, 200), JSON.stringify(finalTaskPayload), nowIso, key);
      })();

      const ensured = await ensureGovernanceDiagnosticianTask({
        workspaceDir,
        logicalObservationKey: key,
        canonicalPainId: painId,
        ...(input.databaseFactory ? { databaseFactory: input.databaseFactory } : {}),
      });

      return {
        ok: true,
        disposition: 'inbox_approved',
        itemId: input.itemId,
        canonicalPainId: painId,
        ...(ensured.ok ? { diagnosticianTaskId: ensured.taskId } : {}),
      };
    }

    // ── Branch B: OpenClaw signal_confirmations candidate (W3 GSA Bridge) ──
    if (!tableExists(db, 'signal_confirmations')) {
      return { ok: true, disposition: 'not_found', itemId: input.itemId };
    }
    const confirmationId = parsedId.rawKey;
    const ocRow = db
      .prepare(
        `SELECT id, session_id, excerpt, status, resolution, created_at
         FROM signal_confirmations
         WHERE id = ?
         LIMIT 1`,
      )
      .get(confirmationId) as
      | {
          id: string;
          session_id: string;
          excerpt: string;
          status: string;
          resolution: string | null;
          created_at: string;
        }
      | undefined;

    if (!ocRow) return { ok: true, disposition: 'not_found', itemId: input.itemId };
    if (ocRow.resolution === 'source_revoked') {
      return { ok: true, disposition: 'source_revoked', itemId: input.itemId };
    }

    const gsaBridgeKey = `openclaw:confirmation:${confirmationId}`;
    if (ocRow.resolution === 'inbox_approved' || ocRow.status === 'confirmed') {
      const marker = tableExists(db, 'governance_signal_admissions')
        ? (db
            .prepare(
              'SELECT canonical_pain_id, diagnostician_task_id FROM governance_signal_admissions WHERE logical_observation_key = ? LIMIT 1',
            )
            .get(gsaBridgeKey) as
            | { canonical_pain_id: string | null; diagnostician_task_id: string | null }
            | undefined)
        : undefined;
      return {
        ok: true,
        disposition: 'already_approved',
        itemId: input.itemId,
        ...(marker?.canonical_pain_id ? { canonicalPainId: marker.canonical_pain_id } : {}),
        ...(marker?.diagnostician_task_id ? { diagnosticianTaskId: marker.diagnostician_task_id } : {}),
      };
    }
    if (ocRow.resolution === 'acknowledged_observation') {
      return { ok: true, disposition: 'acknowledged_observation', itemId: input.itemId };
    }

    // Live consent check for OpenClaw (only blocks if explicitly revoked)
    const ocAuth = readSourceMaterialAuthorization({ workspaceDir, hostKind: 'openclaw' });
    if (ocAuth.status !== 'authorized' && ocAuth.reason !== 'consent_missing') {
      return { ok: true, disposition: 'source_revoked', itemId: input.itemId, reason: ocAuth.reason };
    }
    if (isExpired(ocRow.created_at, nowMs)) {
      return { ok: true, disposition: 'expired', itemId: input.itemId };
    }

    // P2-1: calm neutral correction -> archive as acknowledged_observation
    if (input.acknowledgeOnly === true) {
      const { changes } = db
        .prepare(
          `UPDATE signal_confirmations
           SET status = 'rejected', resolution = 'acknowledged_observation', resolved_at = ?
           WHERE id = ? AND status = 'pending' AND resolution = 'inbox_candidate'`,
        )
        .run(nowIso, confirmationId);
      if (changes !== 1) {
        return { ok: true, disposition: 'already_in_progress', itemId: input.itemId };
      }
      return { ok: true, disposition: 'acknowledged_observation', itemId: input.itemId };
    }

    // W3 Step 1: CAS claim on signal_confirmations
    const claimed = db
      .prepare(
        `UPDATE signal_confirmations
         SET resolution = 'inbox_approving'
         WHERE id = ? AND status = 'pending' AND resolution = 'inbox_candidate'`,
      )
      .run(confirmationId);
    if (claimed.changes !== 1) {
      return { ok: true, disposition: 'already_in_progress', itemId: input.itemId };
    }

    const painId = deriveInboxCanonicalPainId('openclaw', confirmationId);
    const reason = `owner_approved_inbox:${(input.ownerNote ?? 'mid_confidence_correction').slice(0, 180)}`;
    const originSource = 'openclaw_pain_inbox';
    const bridgePayload = {
      canonicalPainId: painId,
      sessionId: ocRow.session_id,
      source: originSource,
      reason,
      excerpt: (ocRow.excerpt ?? '').slice(0, 500),
      origin: { kind: 'automatic_hook', source: originSource },
      ownerApproval: {
        approvedAt: nowIso,
        claimToken,
        confirmationId,
        ...(input.ownerNote ? { note: input.ownerNote.slice(0, 300) } : {}),
      },
    };

    db.transaction(() => {
      if (tableExists(db, 'pain_events')) {
        const exists = db
          .prepare('SELECT 1 FROM pain_events WHERE canonical_pain_id = ? LIMIT 1')
          .get(painId);
        if (!exists) {
          db.prepare(
            `INSERT INTO pain_events (
               session_id, source, score, reason, severity, origin,
               canonical_pain_id, host_kind, created_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          ).run(
            ocRow.session_id,
            originSource,
            75,
            reason,
            'medium',
            'automatic_hook',
            painId,
            'openclaw',
            nowIso,
          );
        }
      }
      // W3 Bridge: persist canonical_pain_id + diagnostician_task_id + ownerApproval on
      // governance_signal_admissions (never writing nonexistent columns to signal_confirmations).
      if (tableExists(db, 'governance_signal_admissions')) {
        db.prepare(
          `INSERT INTO governance_signal_admissions (
             logical_observation_key, host_kind, rollout_identity, root_session_id,
             signal_kind, decision, canonical_pain_id, rule_version, reason,
             task_payload_json, created_at, updated_at
           ) VALUES (?, 'openclaw', ?, ?, 'user_correction', 'inbox_approved', ?, 'pain_inbox_v1', ?, ?, ?, ?)
           ON CONFLICT(logical_observation_key) DO UPDATE SET
             decision = 'inbox_approved',
             canonical_pain_id = excluded.canonical_pain_id,
             reason = excluded.reason,
             task_payload_json = excluded.task_payload_json,
             updated_at = excluded.updated_at`,
        ).run(
          gsaBridgeKey,
          ocRow.session_id,
          ocRow.session_id,
          painId,
          reason.slice(0, 200),
          JSON.stringify(bridgePayload),
          nowIso,
          nowIso,
        );
      }
      db.prepare(
        `UPDATE signal_confirmations
         SET status = 'confirmed', resolution = 'inbox_approved', resolved_at = ?
         WHERE id = ? AND resolution = 'inbox_approving'`,
      ).run(nowIso, confirmationId);
    })();

    const ensured = tableExists(db, 'governance_signal_admissions')
      ? await ensureGovernanceDiagnosticianTask({
          workspaceDir,
          logicalObservationKey: gsaBridgeKey,
          canonicalPainId: painId,
          ...(input.databaseFactory ? { databaseFactory: input.databaseFactory } : {}),
        })
      : { ok: false as const };

    return {
      ok: true,
      disposition: 'inbox_approved',
      itemId: input.itemId,
      canonicalPainId: painId,
      ...(ensured.ok ? { diagnosticianTaskId: ensured.taskId } : {}),
    };
  } catch (error) {
    const detail = error instanceof Error ? error.message.slice(0, 200) : String(error).slice(0, 200);
    return {
      ok: false,
      reason: `inbox_admission_failed:${detail}`,
      nextAction: 'Inspect trajectory.db and retry; stale inbox_approving claims recover automatically.',
    };
  } finally {
    close();
  }
}

/**
 * Dismiss a Pain Inbox candidate (CAS terminal `inbox_dismissed`).
 */
export function dismissPainInboxCandidate(
  input: DismissInboxCandidateInput,
): DismissInboxCandidateResult {
  const parsedId = parseItemId(input.itemId);
  if (!parsedId) {
    return { ok: true, disposition: 'not_found', itemId: input.itemId };
  }
  const nowIso = (input.now ?? new Date()).toISOString();
  const opened = openTrajectoryDb(input.workspaceDir, false, input.databaseFactory);
  if (!opened) {
    return { ok: true, disposition: 'not_found', itemId: input.itemId };
  }
  const { db, close } = opened;
  try {
    if (parsedId.source === 'gsa') {
      if (!tableExists(db, 'governance_signal_admissions')) {
        return { ok: true, disposition: 'not_found', itemId: input.itemId };
      }
      const { changes } = db
        .prepare(
          `UPDATE governance_signal_admissions
           SET decision = 'inbox_dismissed', reason = ?, updated_at = ?
           WHERE logical_observation_key = ? AND decision = 'inbox_candidate'`,
        )
        .run((input.reason ?? 'owner_dismissed').slice(0, 200), nowIso, parsedId.rawKey);
      return {
        ok: true,
        disposition: changes === 1 ? 'inbox_dismissed' : 'already_resolved',
        itemId: input.itemId,
      };
    }

    if (!tableExists(db, 'signal_confirmations')) {
      return { ok: true, disposition: 'not_found', itemId: input.itemId };
    }
    const { changes } = db
      .prepare(
        `UPDATE signal_confirmations
         SET status = 'rejected', resolution = 'inbox_dismissed', resolved_at = ?
         WHERE id = ? AND status = 'pending' AND resolution = 'inbox_candidate'`,
      )
      .run(nowIso, parsedId.rawKey);
    return {
      ok: true,
      disposition: changes === 1 ? 'inbox_dismissed' : 'already_resolved',
      itemId: input.itemId,
    };
  } catch (error) {
    return {
      ok: false,
      reason: error instanceof Error ? error.message.slice(0, 200) : String(error).slice(0, 200),
      nextAction: 'Retry dismissing the Pain Inbox item.',
    };
  } finally {
    close();
  }
}

/**
 * 7-day Inbox TTL cleanup across both `governance_signal_admissions` and
 * `signal_confirmations`. Safe to invoke from worker housekeeping cycles.
 */
export function expireStalePainInboxItems(input: {
  readonly workspaceDir: string;
  readonly now?: Date;
  readonly databaseFactory?: ObservationDatabaseFactory;
}): ExpireStalePainInboxResult {
  const now = input.now ?? new Date();
  const nowIso = now.toISOString();
  const cutoffIso = new Date(now.getTime() - PAIN_INBOX_TTL_MS).toISOString();
  const opened = openTrajectoryDb(input.workspaceDir, false, input.databaseFactory);
  if (!opened) return { ok: true, expiredGsa: 0, expiredOpenClaw: 0 };
  const { db, close } = opened;
  try {
    let expiredGsa = 0;
    let expiredOpenClaw = 0;
    if (tableExists(db, 'governance_signal_admissions')) {
      expiredGsa = db
        .prepare(
          `UPDATE governance_signal_admissions
           SET decision = 'abandoned', reason = 'inbox_ttl_expired', updated_at = ?
           WHERE decision = 'inbox_candidate' AND created_at <= ?`,
        )
        .run(nowIso, cutoffIso).changes;
    }
    if (tableExists(db, 'signal_confirmations')) {
      expiredOpenClaw = db
        .prepare(
          `UPDATE signal_confirmations
           SET status = 'abandoned', resolution = 'inbox_ttl_expired', resolved_at = ?
           WHERE status = 'pending' AND resolution = 'inbox_candidate' AND created_at <= ?`,
        )
        .run(nowIso, cutoffIso).changes;
    }
    return { ok: true, expiredGsa, expiredOpenClaw };
  } catch (error) {
    return {
      ok: false,
      expiredGsa: 0,
      expiredOpenClaw: 0,
      reason: error instanceof Error ? error.message.slice(0, 200) : String(error).slice(0, 200),
    };
  } finally {
    close();
  }
}
