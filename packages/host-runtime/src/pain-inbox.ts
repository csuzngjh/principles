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
import { isDeepStrictEqual } from 'node:util';
import type Database from 'better-sqlite3';
import { openSqliteDatabase } from './workspace-database.js';
import { resolveTrajectoryDbPath } from '@principles/core/runtime/storage-paths';
import { convergeTrajectorySchemaVersion } from '@principles/core/runtime/trajectory-schema';
import { invalidateSessionNoPainLabelsAfterPain } from '@principles/core/runtime/forward-evidence';
import {
  checkIngressTopLevelConsistency,
  createDiagnosticianTaskId,
  evaluatePainIngress,
  parsePainIngressV1Payload,
  type RuntimeStateManager,
  type TaskRecord,
  type PainIngressDecision,
  type PainIngressReport,
  type PainSignalBridgeResult,
} from '@principles/core/runtime';
import { isAutomaticPainSubmissionAuthorized } from './auto-pain-authorization.js';
import { readSourceMaterialAuthorization } from './source-material-authorization.js';
import { ensureGovernanceDiagnosticianTask } from './governance-signal-admission.js';
import type { ObservationDatabaseFactory } from './governance-observation-store.js';

export const PAIN_INBOX_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const SNOOZE_REVIEW_WINDOW_MS = 24 * HOUR_MS;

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
  readonly assistantContext?: string;
  /** How the referenced reply was chosen: Owner back-reference ('explicit') or inferred latest turn ('inferred'). */
  readonly assistantContextKind?: 'explicit' | 'inferred';
  readonly reasoning?: string;
  readonly confidence: number | null;
  readonly reason: string | null;
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly snoozedUntil?: string | null;
}

export interface ListPainInboxResult {
  readonly ok: true;
  readonly items: readonly PainInboxItem[];
  readonly total: number;
  readonly snoozedCount: number;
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

interface SetSnoozeInput {
  readonly workspaceDir: string;
  readonly itemId: string;
  readonly nowIso?: string;
  readonly databaseFactory?: ObservationDatabaseFactory;
}

type SetSnoozeResult =
  | { readonly ok: true; readonly disposition: 'snoozed'; readonly itemId: string; readonly snoozedUntil: string }
  | { readonly ok: true; readonly disposition: 'unsnoozed' | 'not_found' | 'already_resolved'; readonly itemId: string }
  | { readonly ok: false; readonly reason: 'invalid_snooze_time' | 'inbox_snooze_schema_incompatible' | 'inbox_snooze_write_failed'; readonly nextAction: string };

export interface ExpireStalePainInboxResult {
  readonly ok: boolean;
  readonly expiredGsa: number;
  readonly expiredOpenClaw: number;
  readonly reason?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function own(value: object, key: string): unknown {
  return Object.hasOwn(value, key) ? Object.getOwnPropertyDescriptor(value, key)?.value : undefined;
}

function isNullableString(value: unknown): value is string | null {
  return typeof value === 'string' || value === null;
}

interface GsaInboxListRow extends Partial<InboxSnooze> {
  readonly logical_observation_key: string;
  readonly host_kind: string;
  readonly root_session_id: string;
  readonly signal_kind: string;
  readonly decision: string;
  readonly reason: string | null;
  readonly task_payload_json: string | null;
  readonly created_at: string;
}

function isGsaInboxListRow(value: unknown): value is GsaInboxListRow {
  if (!isRecord(value)) return false;
  return typeof own(value, 'logical_observation_key') === 'string'
    && typeof own(value, 'host_kind') === 'string'
    && typeof own(value, 'root_session_id') === 'string'
    && typeof own(value, 'signal_kind') === 'string'
    && typeof own(value, 'decision') === 'string'
    && isNullableString(own(value, 'reason'))
    && isNullableString(own(value, 'task_payload_json'))
    && typeof own(value, 'created_at') === 'string';
}

interface GsaAdmissionRow extends GsaInboxListRow {
  readonly id: number;
  readonly rollout_identity: string;
  readonly canonical_pain_id: string | null;
  readonly diagnostician_task_id: string | null;
}

function isGsaAdmissionRow(value: unknown): value is GsaAdmissionRow {
  return isGsaInboxListRow(value)
    && typeof own(value, 'id') === 'number'
    && typeof own(value, 'rollout_identity') === 'string'
    && isNullableString(own(value, 'canonical_pain_id'))
    && isNullableString(own(value, 'diagnostician_task_id'));
}

// A standalone, closed attachment-envelope line. The match must end at the
// FIRST closing bracket, so a line that continues with Owner text (or a path
// that itself contains `]`) does not match and is kept rather than risk
// deleting what the Owner wrote.
const TRAILING_ENVELOPE_LINE = /^\[media attached(?:\s+\d+\/\d+)?\s*:[^\]\n]*\]\s*$/i;

// Strip only standalone host attachment envelopes; keep ordinary in-body
// mentions intact. Verified against OpenClaw 2026.12.17 (dist) and source
// 2026.12.14 — the ONLY emitted forms are:
//   [media attached: <path>]                     (workspace-attachments.ts:114,
//                                                 chat-attachments.ts:164/386/541)
//   [media attached: N files]                    (auto-reply/media-note.ts:161)
//   [media attached i/N: <path> …]               (auto-reply/media-note.ts:44)
// The auto-reply path PREPENDS the note to the body
// (get-reply-run-context.ts:683), the embedded runner APPENDS it to the
// prompt (embedded-agent-runner/run/backend.ts:54), the gateway appends a
// single trailing line (chat-attachments.ts). The earlier
// `[Replying to A]…[/Replying]` and "To send an image back…" shapes do not
// exist in OpenClaw and were removed (dead branches that only created false
// confidence). The Telegram reply-quote block
// (`Current message:\n[Replying to: "<quote>"]\n#<id>: <body>`) is carried in
// the conversation-data fragment channel, and no evidence shows it reaches
// the hook `prompt` field PD reads — see PR follow-ups.
export function openClawFeedback(text: string): string {
  let body = text.trimStart();
  // Leading note lines (auto-reply prepends them before the Owner body). An
  // unclosed envelope prefix means the excerpt was truncated mid-envelope and
  // no Owner body was captured — report empty rather than classify host noise.
  while (/^\[media attached(?:\s+\d+\/\d+)?\s*:/i.test(body)) {
    const end = body.indexOf(']');
    if (end < 0) return '';
    body = body.slice(end + 1).trimStart();
  }
  // Trailing note lines (gateway/embedded runner append them after the
  // prompt). A line is removed only when it is a WHOLE closed envelope
  // followed by nothing but whitespace: Owner text after the closing bracket
  // on the same line, an in-body mention and a truncated tail all stay. The
  // tail is consumed line by line once, so a long message is not re-scanned
  // for every stripped line.
  const lines = body.split('\n');
  while (lines.length > 1) {
    const last = lines.at(-1) ?? '';
    if (last.trim() === '' || TRAILING_ENVELOPE_LINE.test(last)) lines.pop();
    else break;
  }
  return lines.join('\n').trim();
}

function inboxFeedback(db: Database.Database, row: OpenClawInboxRow, authorized: boolean): string {
  if (!authorized || !/^\s*\[media attached/i.test(row.excerpt)) return openClawFeedback(row.excerpt);
  const turn: unknown = db.prepare(
    'SELECT substr(raw_text,1,32768) AS body FROM user_turns WHERE id = ? AND session_id = ?'
  ).get(row.user_turn_rowid, row.session_id);
  const body = isRecord(turn) ? own(turn, 'body') : null;
  return openClawFeedback(typeof body === 'string' && body.startsWith(row.excerpt) ? body : row.excerpt);
}

function inboxContext(raw: unknown): {
  confidence: number | null;
  assistantContext?: string;
  assistantContextKind?: 'explicit' | 'inferred';
  reasoning?: string;
} {
  const empty: { confidence: number | null; assistantContext?: string; assistantContextKind?: 'explicit' | 'inferred'; reasoning?: string } = { confidence: null };
  if (typeof raw !== 'string') return empty;
  let snapshot: unknown;
  try { snapshot = JSON.parse(raw); } catch { return empty; }
  const turns = isRecord(snapshot) ? own(snapshot, 'turns') : snapshot;
  const verdict = isRecord(snapshot) ? own(snapshot, 'verdict') : null;
  const anchor: unknown = Array.isArray(turns)
    ? turns.find((v: unknown) => isRecord(v) && own(v, 'referenced') === true) : null;
  const summary = isRecord(anchor) ? own(anchor, 'summary') : null;
  // F5: distinguish an Owner-referenced turn (back-reference words + executed
  // tool evidence) from an inferred latest-turn anchor. Snapshots written
  // before the kind was recorded carry no anchorReason — they stay on the
  // weaker "inferred" label instead of claiming a reference that cannot be
  // proven (rc-9: never present uncertainty as fact).
  const anchorReason = isRecord(anchor) ? own(anchor, 'anchorReason') : null;
  const reason = isRecord(verdict) ? own(verdict, 'reason') : null;
  const score = isRecord(verdict) ? own(verdict, 'confidence') : null;
  return {
    confidence: typeof score === 'number' && score >= 0 && score <= 1 ? score : null,
    assistantContext: typeof summary === 'string' ? Array.from(summary).slice(0, 300).join('') : undefined,
    assistantContextKind: anchorReason === 'back_reference_tool_evidence' ? 'explicit' : 'inferred',
    reasoning: typeof reason === 'string' ? Array.from(reason).slice(0, 300).join('') : undefined,
  };
}

interface OpenClawInboxRow extends Partial<InboxSnooze> {
  readonly user_turn_rowid: number;
  readonly recent_assistant_turns_json?: unknown;
  readonly id: string;
  readonly session_id: string;
  readonly excerpt: string;
  readonly resolution: string | null;
  readonly created_at: string;
}

function isOpenClawInboxRow(value: unknown): value is OpenClawInboxRow {
  if (!isRecord(value) || !Number.isSafeInteger(own(value, 'user_turn_rowid'))) return false;
  return typeof own(value, 'id') === 'string'
    && typeof own(value, 'session_id') === 'string'
    && typeof own(value, 'excerpt') === 'string'
    && isNullableString(own(value, 'resolution'))
    && typeof own(value, 'created_at') === 'string';
}

interface OpenClawConfirmationRow extends OpenClawInboxRow {
  readonly status: string;
  readonly references_assistant_turn_id?: number | null;
}

function isOpenClawConfirmationRow(value: unknown): value is OpenClawConfirmationRow {
  return isOpenClawInboxRow(value) && typeof own(value, 'status') === 'string';
}

interface GsaBridgeMarkerRow {
  readonly decision: string;
  readonly canonical_pain_id: string | null;
  readonly diagnostician_task_id: string | null;
  readonly task_payload_json: string | null;
}

function isGsaBridgeMarkerRow(value: unknown): value is GsaBridgeMarkerRow {
  if (!isRecord(value)) return false;
  return typeof own(value, 'decision') === 'string'
    && isNullableString(own(value, 'canonical_pain_id'))
    && isNullableString(own(value, 'diagnostician_task_id'))
    && isNullableString(own(value, 'task_payload_json'));
}

function tableExists(db: Database.Database, name: string): boolean {
  return (
    db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1")
      .get(name) !== undefined
  );
}

function readGsaBridgeMarker(db: Database.Database, logicalObservationKey: string): GsaBridgeMarkerRow | undefined {
  const raw: unknown = db
    .prepare('SELECT decision, canonical_pain_id, diagnostician_task_id, task_payload_json FROM governance_signal_admissions WHERE logical_observation_key = ? LIMIT 1')
    .get(logicalObservationKey);
  if (raw === undefined) return undefined;
  if (!isGsaBridgeMarkerRow(raw)) throw new Error('gsa_bridge_marker_row_malformed');
  return raw;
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

function evidenceEntries(sourceRefs: readonly string[], note: string): PainIngressReport['evidence'] {
  const bounded = Array.from(note).slice(0, 500).join('');
  const entries = sourceRefs.map((sourceRef) => ({ kind: 'behavior_trace' as const, sourceRef, note: bounded }));
  const [first, ...rest] = entries;
  if (first === undefined) return { status: 'unavailable', reason: 'evidence_invalid' };
  return { status: 'available', entries: [first, ...rest] };
}

function firstEvidenceEntry(sourceRef: string, note: string): PainIngressReport['evidence'] {
  return evidenceEntries([sourceRef], note);
}

/**
 * The one host observation a stalled tool call may cite beside `tool_call:<id>`.
 * The stall admission key is not a host source. Zero or several matching
 * observations leave the host source uncited.
 */
function uniqueStallHostSourceRef(input: {
  db: Database.Database;
  hostKind: PainInboxHostKind;
  rootSessionId: string;
  toolCallId: number;
}): string | null {
  const { db, hostKind, rootSessionId, toolCallId } = input;
  if (!tableExists(db, 'tool_calls') || !tableExists(db, 'governance_observations')) return null;
  const call: unknown = db.prepare(
    'SELECT tool_use_id, session_id, host_kind FROM tool_calls WHERE id = ? LIMIT 1',
  ).get(toolCallId);
  if (!isRecord(call) || typeof call.tool_use_id !== 'string' || call.tool_use_id.length === 0) return null;
  if (call.session_id !== rootSessionId || call.host_kind !== hostKind) return null;
  const rows: unknown[] = db.prepare(`
    SELECT logical_key FROM governance_observations
    WHERE host_kind = ? AND root_session_id = ? AND tool_use_id = ? AND kind = 'tool_call'
      AND retention_class IN ('operational', 'promoted')
  `).all(hostKind, rootSessionId, call.tool_use_id);
  if (rows.length !== 1) return null;
  const logicalKey = isRecord(rows[0]) && typeof rows[0].logical_key === 'string' ? rows[0].logical_key : '';
  const prefix = hostKind === 'workbuddy' ? 'wb|' : `${hostKind}|`;
  if (!logicalKey.startsWith(prefix)) return null;
  return `governance_observation:${logicalKey}`;
}

function parseDeviationAnchor(value: unknown): { principleId: string; principleVersion: string } | null {
  if (!isRecord(value)) return null;
  return typeof value.principleId === 'string' && typeof value.principleVersion === 'string'
    ? { principleId: value.principleId, principleVersion: value.principleVersion }
    : null;
}

function extractInboxSignalKind(payload: Record<string, unknown>, fallback: string): string {
  const inbox = isRecord(payload.inbox) ? payload.inbox : null;
  if (inbox && typeof inbox.signalKind === 'string') return inbox.signalKind;
  if (typeof payload.signalKind === 'string') return payload.signalKind;
  return fallback;
}

function extractInboxExcerpt(payload: Record<string, unknown>): string {
  const trigger = isRecord(payload.trigger) ? payload.trigger : null;
  if (trigger && typeof trigger.text === 'string' && trigger.text.trim().length > 0) return trigger.text;
  if (typeof payload.excerpt === 'string' && payload.excerpt.trim().length > 0) return payload.excerpt;
  return '';
}

function firstNumericId(value: unknown): number | null {
  if (!Array.isArray(value)) return null;
  for (const item of value) if (typeof item === 'number' && Number.isFinite(item)) return item;
  return null;
}

function syntheticObservationKey(args: { hostKind: PainInboxHostKind; rolloutIdentity: string; hostTurnId: string; suffix: string }): string {
  return `${args.hostKind === 'workbuddy' ? 'wb' : args.hostKind}|${args.rolloutIdentity}|${args.hostTurnId}|${args.suffix}`;
}

type InboxIngressEvaluation =
  | { ok: true; decision: Extract<PainIngressDecision, { action: 'submit' | 'degrade' }> }
  | { ok: false; reason: string };

/**
 * Build and evaluate the ONE canonical ingress report for an inbox admission.
 * The approve click is only the Owner gate; it must not bypass ingress
 * semantics, evidence requirements, host binding, or pain-type mapping.
 */
function evaluateInboxCanonicalAdmission(args: {
  db: Database.Database;
  hostKind: PainInboxHostKind;
  logicalObservationKey: string;
  rolloutIdentity: string;
  rootSessionId: string;
  fallbackSignalKind: string;
  painId: string;
  reason: string;
  payload: Record<string, unknown>;
  openclawConfirmationId?: string;
  openclawExcerpt?: string;
}): InboxIngressEvaluation {
  const signalKind = extractInboxSignalKind(args.payload, args.fallbackSignalKind);
  const painType: PainIngressReport['painType'] =
    signalKind === 'trajectory_stall'
      ? 'tool_failure'
      : signalKind === 'idle_audit_deviation'
        ? 'principle_deviation'
        : 'user_frustration';
  const excerpt = args.openclawExcerpt && args.openclawExcerpt.trim().length > 0
    ? args.openclawExcerpt
    : extractInboxExcerpt(args.payload);
  if (excerpt.trim().length === 0) return { ok: false, reason: 'ingress_evidence_missing' };

  let correlation: PainIngressReport['correlation'];
  let evidenceRef = `governance_observation:${args.logicalObservationKey}`;
  let stallHostSourceRef: string | null = null;
  if (args.hostKind === 'openclaw') {
    correlation = { status: 'bound', hostKind: 'openclaw', sessionId: args.rootSessionId };
    evidenceRef = args.openclawConfirmationId
      ? `signal_confirmation:${args.openclawConfirmationId}`
      : `governance_observation:${args.logicalObservationKey}`;
  } else {
    let hostTurnId: string | null = null;
    let lineageKey = args.logicalObservationKey;
    if (signalKind === 'mid_confidence_correction' || args.fallbackSignalKind === 'user_correction') {
      const trigger = isRecord(args.payload.trigger) ? args.payload.trigger : null;
      hostTurnId = trigger && typeof trigger.hostTurnId === 'string' ? trigger.hostTurnId : null;
    } else if (signalKind === 'trajectory_stall') {
      const latestToolCallId = firstNumericId(args.payload.toolCallIds);
      if (latestToolCallId !== null && tableExists(args.db, 'tool_calls')) {
        const row: unknown = args.db.prepare('SELECT turn_id FROM tool_calls WHERE id = ? LIMIT 1').get(latestToolCallId);
        hostTurnId = isRecord(row) && typeof row.turn_id === 'string' ? row.turn_id : null;
        if (hostTurnId !== null) lineageKey = syntheticObservationKey({ hostKind: args.hostKind, rolloutIdentity: args.rolloutIdentity, hostTurnId, suffix: `stall:${latestToolCallId}` });
        evidenceRef = `tool_call:${latestToolCallId}`;
        stallHostSourceRef = uniqueStallHostSourceRef({
          db: args.db, hostKind: args.hostKind, rootSessionId: args.rootSessionId, toolCallId: latestToolCallId,
        });
      }
    } else if (signalKind === 'idle_audit_deviation') {
      const match = /go:(\d+)$/.exec(args.logicalObservationKey);
      if (match && tableExists(args.db, 'governance_observations')) {
        const row: unknown = args.db.prepare('SELECT logical_key, host_turn_id FROM governance_observations WHERE id = ? LIMIT 1').get(Number(match[1]));
        if (isRecord(row) && typeof row.logical_key === 'string' && typeof row.host_turn_id === 'string') {
          lineageKey = row.logical_key;
          hostTurnId = row.host_turn_id;
        }
      }
      evidenceRef = `idle_audit:${args.logicalObservationKey}`;
    }
    if (args.hostKind === 'codex') {
      if (hostTurnId === null || !lineageKey.startsWith(`codex|${args.rolloutIdentity}|`)) {
        return { ok: false, reason: 'ingress_lineage_unproven' };
      }
      correlation = {
        status: 'bound',
        hostKind: 'codex',
        rootSessionId: args.rootSessionId,
        rolloutIdentity: args.rolloutIdentity,
        logicalObservationKey: lineageKey,
        hostTurnId,
      };
    } else {
      correlation = {
        status: 'bound',
        hostKind: 'workbuddy',
        sessionId: args.rootSessionId,
        logicalObservationKey: lineageKey,
      };
    }
  }

  const deviationAnchor = painType === 'principle_deviation' ? parseDeviationAnchor(args.payload.deviationAnchor) : null;
  if (painType === 'principle_deviation' && deviationAnchor === null) {
    return { ok: false, reason: 'deviation_anchor_unproven' };
  }
  const report: PainIngressReport = {
    identity: { kind: 'host_observation', observationId: args.painId },
    painType,
    source: signalKind,
    reason: args.reason,
    score: 75,
    origin: { kind: 'automatic_hook', source: `${args.hostKind}:pain_inbox` },
    correlation,
    evidence: stallHostSourceRef === null
      ? firstEvidenceEntry(evidenceRef, excerpt)
      : evidenceEntries([stallHostSourceRef, evidenceRef], excerpt),
    ...(deviationAnchor ? { deviationAnchor } : {}),
  };
  const decision = evaluatePainIngress(report);
  if (decision.action !== 'submit' && decision.action !== 'degrade') {
    return { ok: false, reason: `ingress_${decision.action}:${decision.reasonCode}` };
  }
  return { ok: true, decision };
}

function automaticInboxSubmissionRefusal(workspaceDir: string, provenance: string): Extract<AdmitInboxCandidateResult, { ok: false }> | null {
  if (provenance !== 'automatic_hook' || isAutomaticPainSubmissionAuthorized(workspaceDir)) return null;
  return {
    ok: false,
    reason: 'auto_pain_unauthorized',
    nextAction: 'Enable automatic Pain submission in this workspace before approving this item, or dismiss it. No Pain was submitted.',
  };
}

function openTrajectoryDb(
  workspaceDir: string,
  readonly: boolean,
  factory?: ObservationDatabaseFactory,
): { db: Database.Database; close: () => void } | null {
  const dbPath = resolveTrajectoryDbPath(workspaceDir);
  if (!factory && !fs.existsSync(dbPath)) return null;
  const db = openSqliteDatabase(dbPath, {
    readonly,
    wal: false,
    ...(factory ? { factory } : {}),
  });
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

/**
 * Repair only the historical Inbox writer's contradictory mirror. The
 * independent, Owner-approved marker must match the queued task; this is not
 * a fallback in the general re-entry validator. It neither replays an
 * approval nor reconstructs evidence from conversation material.
 */
async function repairQueuedLegacyInboxProvenance(input: {
  workspaceDir: string;
  task: TaskRecord;
  stateManager: Pick<RuntimeStateManager, 'updateTaskIfDiagnosticJsonUnchanged'>;
}): Promise<'not_applicable' | 'repaired' | 'conflict' | 'auto_pain_unauthorized' | 'source_authorization_blocked'> {
  const { workspaceDir, task, stateManager } = input;
  const painId = task.inputRef;
  if (task.taskKind !== 'diagnostician' || (task.status !== 'pending' && task.status !== 'retry_wait')
    || task.leaseOwner !== undefined
    || painId === undefined || !/^pain_(codex|workbuddy|openclaw)_inbox_[0-9a-f]{16}$/.test(painId)
    || task.taskId !== createDiagnosticianTaskId(painId) || task.diagnosticJson === undefined) {
    return 'not_applicable';
  }
  const record = parseJsonSafe(task.diagnosticJson);
  if (record?.provenance !== 'host_context_bound' || record.sourcePainId !== painId
    || !Array.isArray(record.evidence)) return 'not_applicable';

  const ingress = parsePainIngressV1Payload(record.painIngress);
  if (!ingress.ok) return 'not_applicable';
  const { correlation, origin } = ingress.payload;
  if (correlation.status !== 'bound' || origin.kind !== 'automatic_hook') return 'not_applicable';
  const host = correlation.hostKind;
  const sessionId = host === 'codex' ? correlation.rootSessionId : correlation.sessionId;
  if (origin.source !== `${host}:pain_inbox` || record.hostKind !== host || record.sessionIdHint !== sessionId
    || checkIngressTopLevelConsistency({
      payload: ingress.payload, topLevelProvenance: 'automatic_hook',
      topLevelSessionIdHint: sessionId, topLevelEvidenceCount: record.evidence.length,
    }) !== null) return 'not_applicable';

  const trajectory = openTrajectoryDb(workspaceDir, true);
  if (trajectory === null) return 'not_applicable';
  try {
    if (!tableExists(trajectory.db, 'governance_signal_admissions')) return 'not_applicable';
    const marker: unknown = trajectory.db.prepare(
      `SELECT * FROM governance_signal_admissions
       WHERE canonical_pain_id = ? AND diagnostician_task_id = ? AND decision = 'inbox_approved'`,
    ).get(painId, task.taskId);
    if (!isGsaAdmissionRow(marker) || marker.host_kind !== host || marker.root_session_id !== sessionId) return 'not_applicable';
    const payload = parseJsonSafe(marker.task_payload_json);
    if (payload === null || payload.source !== record.source || payload.sessionId !== sessionId || payload.hostKind !== host
      || payload.reason !== record.reasonSummary
      || !isRecord(payload.ownerApproval) || typeof payload.ownerApproval.approvedAt !== 'string'
      || !isDeepStrictEqual(payload.painIngress, record.painIngress)
      || !Array.isArray(payload.evidence)
      || !isDeepStrictEqual(payload.evidence.map((entry: unknown) => (
        isRecord(entry) ? { kind: 'behavior_trace', sourceRef: entry.sourceRef, note: entry.note } : null
      )), record.evidence)) return 'not_applicable';

    let inboxKey = marker.logical_observation_key;
    if (host === 'openclaw' && inboxKey.startsWith('openclaw:confirmation:')) {
      inboxKey = inboxKey.slice('openclaw:confirmation:'.length);
      if (payload.source !== 'mid_confidence_correction' || payload.ownerApproval.confirmationId !== inboxKey) return 'not_applicable';
    } else if (payload.source !== 'trajectory_stall' && payload.source !== 'idle_audit_deviation') {
      // Governed-host correction tasks were written by another branch.
      return 'not_applicable';
    }
    if (deriveInboxCanonicalPainId(host, inboxKey) !== painId) return 'not_applicable';

    const consent = readSourceMaterialAuthorization({ workspaceDir, hostKind: host });
    if (consent.status !== 'authorized' && !(host === 'openclaw' && consent.reason === 'consent_missing')) {
      return 'source_authorization_blocked';
    }
    if (!isAutomaticPainSubmissionAuthorized(workspaceDir)) return 'auto_pain_unauthorized';

    const updated = await stateManager.updateTaskIfDiagnosticJsonUnchanged(task.taskId, task.diagnosticJson, {
      diagnosticJson: JSON.stringify({
        ...record, provenance: 'automatic_hook', provenanceReason: 'Pain detected by automatic hook',
      }),
    }, {
      expectedStatus: task.status, expectedAttemptCount: task.attemptCount,
      expectedLeaseOwner: null, expectedLeaseExpiresAt: task.leaseExpiresAt ?? null, expectedLeaseGeneration: task.leaseGeneration ?? 0,
    });
    return updated === null ? 'conflict' : 'repaired';
  } finally {
    trajectory.close();
  }
}

/** All background diagnosis workers share this same narrow recovery boundary. */
export async function executeQueuedDiagnosisWithInboxRecovery(input: {
  workspaceDir: string;
  task: TaskRecord;
  stateManager: Pick<RuntimeStateManager, 'updateTaskIfDiagnosticJsonUnchanged'>;
  execute: () => Promise<PainSignalBridgeResult>;
}): Promise<PainSignalBridgeResult> {
  const repair = await repairQueuedLegacyInboxProvenance(input);
  if (repair === 'not_applicable' || repair === 'repaired') return input.execute();
  return {
    status: 'skipped',
    taskId: input.task.taskId,
    painId: input.task.inputRef ?? input.task.taskId,
    candidateIds: [],
    ledgerEntryIds: [],
    message: repair === 'conflict' ? 'candidate_changed' : repair,
  };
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

interface InboxSnooze {
  snoozed_until: string | null;
  review_until: string | null;
}

// signal_confirmations is part of an exact-DDL trajectory baseline: adding
// columns to it would stop old and current runtime writers opening the DB.
const SNOOZE_TABLE = 'pain_inbox_snoozes';

function readSnooze(db: Database.Database, itemId: string, createdAt: string): InboxSnooze | undefined {
  return tableExists(db, SNOOZE_TABLE)
    ? db.prepare<[string, string], InboxSnooze>(
      'SELECT snoozed_until, review_until FROM pain_inbox_snoozes WHERE item_id = ? AND inbox_created_at = ?',
    ).get(itemId, createdAt)
    : undefined;
}

function pruneExpiredSnoozes(db: Database.Database, nowIso: string): void {
  if (tableExists(db, SNOOZE_TABLE)) {
    db.prepare('DELETE FROM pain_inbox_snoozes WHERE review_until <= ?').run(nowIso);
  }
}

function activeSnoozeUntil(row: Partial<InboxSnooze>, nowMs: number): string | null {
  return row.snoozed_until != null && Date.parse(row.snoozed_until) > nowMs ? row.snoozed_until : null;
}

function isExpired(createdAt: string, nowMs: number, reviewUntil?: string | null): boolean {
  return Date.parse(createdAt) + PAIN_INBOX_TTL_MS <= nowMs
    && !(reviewUntil != null && Date.parse(reviewUntil) > nowMs);
}

function computeExpiresAt(createdAt: string, nowMs: number, reviewUntil?: string | null): string {
  const createdMs = Date.parse(createdAt);
  return new Date(Math.max(
    (Number.isFinite(createdMs) ? createdMs : nowMs) + PAIN_INBOX_TTL_MS,
    reviewUntil == null ? 0 : (Date.parse(reviewUntil) || 0),
  )).toISOString();
}

function isInboxHostAuthorized(workspaceDir: string, hostKind: PainInboxHostKind): boolean {
  const auth = readSourceMaterialAuthorization({ workspaceDir, hostKind });
  return auth.status === 'authorized' || (hostKind === 'openclaw' && auth.reason === 'consent_missing');
}

function parseIsoMs(value: string): number {
  const parts = /^(\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d)(?:\.(\d{1,3}))?(Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.exec(value);
  if (!parts) return NaN;
  const local = `${parts[1]}.${(parts[2] ?? '').padEnd(3, '0')}Z`;
  const localMs = Date.parse(local);
  if (!Number.isFinite(localMs) || new Date(localMs).toISOString() !== local) return NaN;
  return Date.parse(value);
}

function setInboxSnooze(input: SetSnoozeInput, nowMs: number, dueMs: number | null): SetSnoozeResult {
  const { workspaceDir, itemId, databaseFactory } = input;
  const notFound = { ok: true, disposition: 'not_found', itemId } as const;
  const parsed = parseItemId(itemId);
  if (!parsed) return notFound;
  let opened: ReturnType<typeof openTrajectoryDb> = null;
  try {
    opened = openTrajectoryDb(workspaceDir, false, databaseFactory);
    if (!opened) return notFound;
    const { db } = opened;
    // RESERVE the writer lock before reading the authoritative status.
    // Approval, dismissal and expiry cannot interleave with this CAS.
    return db.transaction((): SetSnoozeResult => {
      const isGsa = parsed.source === 'gsa';
      const table = isGsa ? 'governance_signal_admissions' : 'signal_confirmations';
      if (!tableExists(db, table)) return notFound;
      const row = db.prepare<[string], { host: PainInboxHostKind; created_at: string; active: 0 | 1 }>(isGsa
        ? "SELECT host_kind AS host, created_at, decision = 'inbox_candidate' AS active FROM governance_signal_admissions WHERE logical_observation_key = ?"
        : "SELECT 'openclaw' AS host, created_at, (status = 'pending' AND resolution = 'inbox_candidate') AS active FROM signal_confirmations WHERE id = ?",
      ).get(parsed.rawKey);
      if (!row) return notFound;
      if (row.active !== 1) return { ok: true, disposition: 'already_resolved', itemId };
      if ((row.host !== 'openclaw' && row.host !== 'codex' && row.host !== 'workbuddy')
        || !isInboxHostAuthorized(workspaceDir, row.host)) return notFound;
      const current = readSnooze(db, itemId, row.created_at);
      if (isExpired(row.created_at, nowMs, current?.review_until)) {
        return { ok: true, disposition: 'already_resolved', itemId };
      }

      // v3's explicit migration rejects undeclared tables. Validate the
      // existing trajectory schema inside the writer lock before any DDL
      // or metadata cleanup. List and the existing owner actions are unchanged.
      try {
        convergeTrajectorySchemaVersion(db);
      } catch (error) {
        if (!(error instanceof Error) || !error.message.startsWith('trajectory schema baseline incompatible:')) {
          throw error;
        }
        return {
          ok: false, reason: 'inbox_snooze_schema_incompatible',
          nextAction: 'Upgrade or repair the workspace trajectory database before changing Pain Inbox reminders.',
        };
      }
      pruneExpiredSnoozes(db, new Date(nowMs).toISOString());

      if (dueMs === null) {
        if (current?.snoozed_until) {
          // An already surfaced item keeps its existing review deadline.
          const reviewUntil = Date.parse(current.snoozed_until) > nowMs
            ? new Date(nowMs + SNOOZE_REVIEW_WINDOW_MS).toISOString()
            : current.review_until;
          db.prepare(`UPDATE pain_inbox_snoozes SET snoozed_until = NULL, review_until = ?
                      WHERE item_id = ? AND inbox_created_at = ?`).run(reviewUntil, itemId, row.created_at);
        }
        return { ok: true, disposition: 'unsnoozed', itemId };
      }
      const snoozedUntil = new Date(dueMs).toISOString();
      db.exec(`CREATE TABLE IF NOT EXISTS pain_inbox_snoozes (
        item_id TEXT PRIMARY KEY NOT NULL,
        inbox_created_at TEXT NOT NULL,
        snoozed_until TEXT,
        review_until TEXT NOT NULL
      )`);
      db.prepare(`INSERT INTO pain_inbox_snoozes (item_id, inbox_created_at, snoozed_until, review_until)
                  VALUES (?, ?, ?, ?) ON CONFLICT(item_id) DO UPDATE SET
                    inbox_created_at = excluded.inbox_created_at,
                    snoozed_until = excluded.snoozed_until, review_until = excluded.review_until`)
        .run(itemId, row.created_at, snoozedUntil, new Date(dueMs + SNOOZE_REVIEW_WINDOW_MS).toISOString());
      return { ok: true, disposition: 'snoozed', itemId, snoozedUntil };
    }).immediate();
  } catch {
    return { ok: false, reason: 'inbox_snooze_write_failed', nextAction: 'Retry the Pain Inbox action; if it still fails, check workspace database access.' };
  } finally {
    opened?.close();
  }
}

export function snoozePainInboxCandidate(input: SetSnoozeInput & { readonly snoozedUntilIso: string }): SetSnoozeResult {
  const nowMs = input.nowIso === undefined ? Date.now() : parseIsoMs(input.nowIso);
  const dueMs = parseIsoMs(input.snoozedUntilIso);
  if (!Number.isFinite(nowMs) || !Number.isFinite(dueMs)
    || dueMs - nowMs < HOUR_MS || dueMs - nowMs > 30 * 24 * HOUR_MS) {
    return { ok: false, reason: 'invalid_snooze_time', nextAction: 'Specify a valid ISO timestamp between 1 hour and 30 days from now.' };
  }
  return setInboxSnooze(input, nowMs, dueMs);
}

export function unsnoozePainInboxCandidate(input: SetSnoozeInput): SetSnoozeResult {
  const nowMs = input.nowIso === undefined ? Date.now() : parseIsoMs(input.nowIso);
  if (!Number.isFinite(nowMs)) {
    return { ok: false, reason: 'invalid_snooze_time', nextAction: 'Specify a valid ISO timestamp for now.' };
  }
  return setInboxSnooze(input, nowMs, null);
}

/**
 * List unified Pain Inbox candidates across Codex, WorkBuddy, and OpenClaw.
 * Strictly excludes `source_revoked`, expired (>7d), terminal rows, and
 * unauthorized hosts (fail-closed consent check).
 */
export function listPainInboxItems(input: {
  readonly workspaceDir: string;
  readonly hostFilter?: PainInboxHostKind;
  readonly includeSnoozed?: boolean;
  readonly now?: Date;
  readonly databaseFactory?: ObservationDatabaseFactory;
}): ListPainInboxResult {
  const nowMs = (input.now ?? new Date()).getTime();
  const opened = openTrajectoryDb(input.workspaceDir, true, input.databaseFactory);
  if (!opened) {
    return { ok: true, items: [], total: 0, snoozedCount: 0, byHost: { openclaw: 0, codex: 0, workbuddy: 0 } };
  }
  const { db, close } = opened;
  try {
    const items: PainInboxItem[] = [];
    let snoozedCount = 0;
    const hasSnoozes = tableExists(db, SNOOZE_TABLE);
    const projectSnooze = hasSnoozes ? ', s.snoozed_until, s.review_until' : '';
    const joinSnoozes = (idSql: string) => hasSnoozes
      ? `LEFT JOIN pain_inbox_snoozes s ON s.item_id = ${idSql} AND s.inbox_created_at = i.created_at`
      : '';
    const visible = (row: { created_at: string } & Partial<InboxSnooze>): boolean => {
      if (isExpired(row.created_at, nowMs, row.review_until)) return false;
      const snoozed = activeSnoozeUntil(row, nowMs) !== null;
      if (snoozed) snoozedCount++;
      return input.includeSnoozed === true || !snoozed;
    };
    const authCache = new Map<PainInboxHostKind, boolean>();
    const isHostAuthorized = (hostKind: PainInboxHostKind): boolean => {
      const cached = authCache.get(hostKind);
      if (cached !== undefined) return cached;
      const allowed = isInboxHostAuthorized(input.workspaceDir, hostKind);
      authCache.set(hostKind, allowed);
      return allowed;
    };

    // 1. Codex / WorkBuddy GSA inbox rows
    if (tableExists(db, 'governance_signal_admissions')) {
      const rows = db
        .prepare(
          `SELECT logical_observation_key, host_kind, root_session_id, signal_kind,
                  decision, reason, task_payload_json, i.created_at${projectSnooze}
           FROM governance_signal_admissions i ${joinSnoozes("'gsa:' || i.logical_observation_key")}
           WHERE decision IN ('inbox_candidate', 'inbox_approving')
           ORDER BY created_at DESC`,
        )
        .all()
        .filter(isGsaInboxListRow);

      for (const row of rows) {
        const hostKind: PainInboxHostKind =
          row.host_kind === 'workbuddy'
            ? 'workbuddy'
            : row.host_kind === 'openclaw'
              ? 'openclaw'
              : 'codex';
        if (input.hostFilter && input.hostFilter !== hostKind) continue;
        if (!isHostAuthorized(hostKind)) continue;
        if (!visible(row)) continue;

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
          expiresAt: computeExpiresAt(row.created_at, nowMs, row.review_until),
          snoozedUntil: activeSnoozeUntil(row, nowMs),
        });
      }
    }

    // 2. OpenClaw signal_confirmations inbox rows
    if (
      (!input.hostFilter || input.hostFilter === 'openclaw') &&
      isHostAuthorized('openclaw') &&
      tableExists(db, 'signal_confirmations')
    ) {
      const authorized = readSourceMaterialAuthorization({ workspaceDir: input.workspaceDir, hostKind: 'openclaw' }).status === 'authorized';
      const rows = db
        .prepare(
          `SELECT id, session_id, user_turn_rowid, recent_assistant_turns_json, excerpt, resolution, i.created_at${projectSnooze}
           FROM signal_confirmations i ${joinSnoozes("'oc:' || i.id")}
           WHERE status = 'pending'
             AND resolution IN ('inbox_candidate', 'inbox_approving')
           ORDER BY created_at DESC`,
        )
        .all()
        .filter(isOpenClawInboxRow);

      for (const row of rows) {
        if (!visible(row)) continue;
        items.push({
          id: `oc:${row.id}`,
          source: 'openclaw_confirmation',
          hostKind: 'openclaw',
          sessionId: row.session_id,
          signalKind: 'mid_confidence_correction',
          status: row.resolution === 'inbox_approving' ? 'inbox_approving' : 'inbox_candidate',
          excerpt: Array.from(inboxFeedback(db, row, authorized)).slice(0, 300).join(''),
          ...(authorized ? inboxContext(row.recent_assistant_turns_json) : { confidence: null }),
          reason: row.resolution,
          createdAt: row.created_at,
          expiresAt: computeExpiresAt(row.created_at, nowMs, row.review_until),
          snoozedUntil: activeSnoozeUntil(row, nowMs),
        });
      }
    }

    items.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
    const byHost = {
      openclaw: items.filter((i) => i.hostKind === 'openclaw').length,
      codex: items.filter((i) => i.hostKind === 'codex').length,
      workbuddy: items.filter((i) => i.hostKind === 'workbuddy').length,
    };
    return { ok: true, items, total: items.length, snoozedCount, byHost };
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
      const rawRow: unknown = db
        .prepare(
          `SELECT id, logical_observation_key, host_kind, rollout_identity, root_session_id, signal_kind,
                  decision, canonical_pain_id, diagnostician_task_id, reason,
                  task_payload_json, created_at
           FROM governance_signal_admissions
           WHERE logical_observation_key = ?
           LIMIT 1`,
        )
        .get(key);
      if (rawRow !== undefined && !isGsaAdmissionRow(rawRow)) {
        return {
          ok: false,
          reason: 'gsa_inbox_row_malformed',
          nextAction: 'Inspect governance_signal_admissions for schema drift or corruption before admitting this inbox item.',
        };
      }
      const row = rawRow;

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
      if (isExpired(row.created_at, nowMs, readSnooze(db, input.itemId, row.created_at)?.review_until)) {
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
          // Pain already landed before crash — resume Diagnostician task creation.
          // The row stays inbox_approving when task creation is not yet durable;
          // only a successful/idempotently-recovered task may terminate the CAS.
          const ensured = await ensureGovernanceDiagnosticianTask({
            workspaceDir,
            logicalObservationKey: key,
            canonicalPainId: row.canonical_pain_id,
            ...(input.databaseFactory ? { databaseFactory: input.databaseFactory } : {}),
          });
          if (!ensured.ok) {
            return {
              ok: false,
              reason: `diagnostician_task_recovery_failed:${ensured.reason}`,
              nextAction: ensured.nextAction,
            };
          }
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
            diagnosticianTaskId: ensured.taskId,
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

      const painId =
        typeof payload.pain_id === 'string' && payload.pain_id.length > 0
          ? payload.pain_id
          : deriveInboxCanonicalPainId(hostKind, key);
      const reason = `owner_approved_inbox:${(input.ownerNote ?? row.reason ?? 'mid_confidence_correction').slice(0, 180)}`;
      const ingress = evaluateInboxCanonicalAdmission({
        db,
        hostKind,
        logicalObservationKey: key,
        rolloutIdentity: row.rollout_identity,
        rootSessionId: row.root_session_id,
        fallbackSignalKind: row.signal_kind,
        painId,
        reason,
        payload,
      });
      if (!ingress.ok) {
        return {
          ok: false,
          reason: `canonical_ingress_failed:${ingress.reason}`,
          nextAction: 'Do not approve this inbox item into Pain until its host lineage, evidence, and deviation anchor are proven.',
        };
      }
      const canonical = ingress.decision.legacy;

      const refusal = automaticInboxSubmissionRefusal(workspaceDir, canonical.provenance);
      if (refusal) return refusal;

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

      // W3 Step 2: Canonical Pain write + marker transition. `canonical` is
      // the evaluatePainIngress-derived legacy submission; never a parallel
      // hand-assembled Pain shape.
      const trigger = isRecord(payload.trigger) ? payload.trigger : null;
      const excerpt = trigger && typeof trigger.text === 'string' ? trigger.text : '';
      const baseTaskPayload = isRecord(payload.task_payload)
        ? payload.task_payload
        : {
            canonicalPainId: painId,
            sessionId: row.root_session_id,
            excerpt: excerpt.slice(0, 500),
          };
      const finalTaskPayload = {
        ...baseTaskPayload,
        painType: canonical.painType,
        source: canonical.source,
        reason: canonical.reason,
        score: canonical.score ?? 75,
        sessionId: canonical.sessionId ?? row.root_session_id,
        hostKind,
        evidence: canonical.evidence.map((entry) => ({ sourceRef: entry.sourceRef, note: entry.note })),
        painIngress: canonical.painIngress,
        origin: { kind: 'automatic_hook', source: `${hostKind}:pain_inbox` },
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
              canonical.sessionId ?? row.root_session_id,
              canonical.source,
              canonical.score ?? 75,
              canonical.reason,
              canonical.painType === 'user_frustration' ? 'severe' : 'medium',
              canonical.provenance,
              painId,
              hostKind,
              nowIso,
            );
          }
        }
        const markerUpdate = db.prepare(
          `UPDATE governance_signal_admissions
           SET canonical_pain_id = ?, reason = ?, task_payload_json = ?, updated_at = ?
           WHERE logical_observation_key = ? AND decision = 'inbox_approving'`,
        ).run(painId, reason.slice(0, 200), JSON.stringify(finalTaskPayload), nowIso, key);
        if (markerUpdate.changes !== 1) throw new Error('gsa_inbox_marker_cas_lost');
      })();

      const ensured = await ensureGovernanceDiagnosticianTask({
        workspaceDir,
        logicalObservationKey: key,
        canonicalPainId: painId,
        ...(input.databaseFactory ? { databaseFactory: input.databaseFactory } : {}),
      });
      if (!ensured.ok) {
        return {
          ok: false,
          reason: `diagnostician_task_creation_failed:${ensured.reason}`,
          nextAction: ensured.nextAction,
        };
      }
      const terminal = db.prepare(
        `UPDATE governance_signal_admissions
         SET decision = 'inbox_approved', updated_at = ?
         WHERE logical_observation_key = ? AND decision = 'inbox_approving' AND canonical_pain_id = ?`,
      ).run(nowIso, key, painId);
      if (terminal.changes !== 1) {
        return { ok: true, disposition: 'already_in_progress', itemId: input.itemId, canonicalPainId: painId };
      }

      return {
        ok: true,
        disposition: 'inbox_approved',
        itemId: input.itemId,
        canonicalPainId: painId,
        diagnosticianTaskId: ensured.taskId,
      };
    }

    // ── Branch B: OpenClaw signal_confirmations candidate (W3 GSA Bridge) ──
    if (!tableExists(db, 'signal_confirmations')) {
      return { ok: true, disposition: 'not_found', itemId: input.itemId };
    }
    const confirmationId = parsedId.rawKey;
    const rawOcRow: unknown = db
      .prepare(
        `SELECT id, session_id, user_turn_rowid, excerpt, status, resolution, references_assistant_turn_id, created_at
         FROM signal_confirmations
         WHERE id = ?
         LIMIT 1`,
      )
      .get(confirmationId);
    if (rawOcRow !== undefined && !isOpenClawConfirmationRow(rawOcRow)) {
      return {
        ok: false,
        reason: 'openclaw_inbox_row_malformed',
        nextAction: 'Inspect signal_confirmations for schema drift or corruption before admitting this inbox item.',
      };
    }
    let ocRow = rawOcRow;

    if (!ocRow) return { ok: true, disposition: 'not_found', itemId: input.itemId };
    if (ocRow.resolution === 'source_revoked') {
      return { ok: true, disposition: 'source_revoked', itemId: input.itemId };
    }

    const gsaBridgeKey = `openclaw:confirmation:${confirmationId}`;
    const readBridgeMarker = () => tableExists(db, 'governance_signal_admissions')
      ? readGsaBridgeMarker(db, gsaBridgeKey)
      : undefined;
    if (ocRow.resolution === 'inbox_approving') {
      const marker = readBridgeMarker();
      const markerPayload = parseJsonSafe(marker?.task_payload_json ?? null);
      const approval = markerPayload && isRecord(markerPayload.ownerApproval) ? markerPayload.ownerApproval : null;
      const claimedAt = approval && typeof approval.claimedAt === 'string' ? Date.parse(approval.claimedAt) : NaN;
      const stale = Number.isFinite(claimedAt) && nowMs - claimedAt >= PAIN_INBOX_APPROVING_TTL_MS;
      if (!stale) return { ok: true, disposition: 'already_in_progress', itemId: input.itemId };
      if (marker?.canonical_pain_id) {
        // Crash-after-pain-write recovery: the canonical Pain and bridge payload
        // are durable, but the Diagnostician continuation/terminal CAS may not be.
        const ensured = await ensureGovernanceDiagnosticianTask({
          workspaceDir,
          logicalObservationKey: gsaBridgeKey,
          canonicalPainId: marker.canonical_pain_id,
          ...(input.databaseFactory ? { databaseFactory: input.databaseFactory } : {}),
        });
        if (!ensured.ok) {
          return {
            ok: false,
            reason: `diagnostician_task_recovery_failed:${ensured.reason}`,
            nextAction: ensured.nextAction,
          };
        }
        db.transaction(() => {
          db.prepare(
            `UPDATE governance_signal_admissions
             SET decision = 'inbox_approved', updated_at = ?
             WHERE logical_observation_key = ? AND decision = 'inbox_approving'`,
          ).run(nowIso, gsaBridgeKey);
          db.prepare(
            `UPDATE signal_confirmations
             SET status = 'confirmed', resolution = 'inbox_approved', resolved_at = ?
             WHERE id = ? AND resolution = 'inbox_approving'`,
          ).run(nowIso, confirmationId);
        })();
        return {
          ok: true,
          disposition: 'inbox_approved',
          itemId: input.itemId,
          canonicalPainId: marker.canonical_pain_id,
          diagnosticianTaskId: ensured.taskId,
        };
      }
      db.transaction(() => {
        db.prepare("UPDATE signal_confirmations SET resolution = 'inbox_candidate' WHERE id = ? AND resolution = 'inbox_approving'").run(confirmationId);
        if (tableExists(db, 'governance_signal_admissions')) {
          db.prepare("UPDATE governance_signal_admissions SET decision = 'inbox_candidate', updated_at = ? WHERE logical_observation_key = ? AND decision = 'inbox_approving'").run(nowIso, gsaBridgeKey);
        }
      })();
      ocRow = { ...ocRow, resolution: 'inbox_candidate' };
    }
    if (ocRow.resolution === 'inbox_approved' || ocRow.status === 'confirmed') {
      const marker = tableExists(db, 'governance_signal_admissions')
        ? readGsaBridgeMarker(db, gsaBridgeKey)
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
    if (isExpired(ocRow.created_at, nowMs, readSnooze(db, input.itemId, ocRow.created_at)?.review_until)) {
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

    const painId = deriveInboxCanonicalPainId('openclaw', confirmationId);
    const reason = `owner_approved_inbox:${(input.ownerNote ?? 'mid_confidence_correction').slice(0, 180)}`;
    const feedback = Array.from(inboxFeedback(db, ocRow, ocAuth.status === 'authorized')).slice(0, 500).join('');
    const ocPayload = { signalKind: 'mid_confidence_correction', excerpt: feedback };
    const ingress = evaluateInboxCanonicalAdmission({
      db,
      hostKind: 'openclaw',
      logicalObservationKey: gsaBridgeKey,
      rolloutIdentity: ocRow.session_id,
      rootSessionId: ocRow.session_id,
      fallbackSignalKind: 'user_correction',
      painId,
      reason,
      payload: ocPayload,
      openclawConfirmationId: confirmationId,
      openclawExcerpt: feedback,
    });
    if (!ingress.ok) {
      return {
        ok: false,
        reason: `canonical_ingress_failed:${ingress.reason}`,
        nextAction: 'Do not approve this inbox item into Pain until its host lineage and evidence are proven.',
      };
    }
    const canonical = ingress.decision.legacy;
    const refusal = automaticInboxSubmissionRefusal(workspaceDir, canonical.provenance);
    if (refusal) return refusal;

    const claimPayload = {
      signalKind: 'mid_confidence_correction',
      excerpt: feedback,
      ownerApproval: { claimToken, claimedAt: nowIso, confirmationId },
    };

    // W3 Step 1: CAS claim on signal_confirmations AND the bridge marker. The
    // marker owns claim metadata because signal_confirmations has no such columns.
    // Without the marker table there is no durable crash-recovery authority, so
    // approval must fail before the claim instead of stranding inbox_approving.
    if (!tableExists(db, 'governance_signal_admissions')) {
      return {
        ok: false,
        reason: 'gsa_bridge_unavailable',
        nextAction: 'Initialize the governance admission schema before approving OpenClaw inbox candidates.',
      };
    }
    db.transaction(() => {
      const claimed = db
        .prepare(
          `UPDATE signal_confirmations
           SET resolution = 'inbox_approving'
           WHERE id = ? AND status = 'pending' AND resolution = 'inbox_candidate'`,
        )
        .run(confirmationId);
      if (claimed.changes !== 1) throw new Error('openclaw_inbox_claim_lost');
      if (tableExists(db, 'governance_signal_admissions')) {
        db.prepare(
          `INSERT INTO governance_signal_admissions (
             logical_observation_key, host_kind, rollout_identity, root_session_id,
             signal_kind, decision, canonical_pain_id, rule_version, reason,
             task_payload_json, created_at, updated_at
           ) VALUES (?, 'openclaw', ?, ?, 'user_correction', 'inbox_approving', NULL, 'pain_inbox_v1', ?, ?, ?, ?)
           ON CONFLICT(logical_observation_key) DO UPDATE SET
             decision = 'inbox_approving', task_payload_json = excluded.task_payload_json, updated_at = excluded.updated_at`,
        ).run(gsaBridgeKey, ocRow.session_id, ocRow.session_id, 'inbox_claimed', JSON.stringify(claimPayload), nowIso, nowIso);
      }
    })();

    // SPEC-PD-EVIDENCE-RECOVERY-001 Round 2 #3: restore verified OpenClaw user_turn
    // and referenced assistant_turn anchor from trajectory.db. Never guess the
    // latest assistant turn or tool call; when no verified anchor exists, omit
    // referencesAssistantTurnId so prose principle learning still proceeds cleanly.
    let verifiedCorrectionEvidence: {
      text: string;
      sessionId: string;
      turnIndex?: number;
      referencesAssistantTurnId?: number;
      occurredAt?: string;
    } | undefined;
    if (tableExists(db, 'user_turns') && tableExists(db, 'assistant_turns')) {
      const userTurnRow: unknown = db.prepare(
        `SELECT id, turn_index, references_assistant_turn_id, created_at
         FROM user_turns
         WHERE id = ? AND session_id = ?
         LIMIT 1`,
      ).get(ocRow.user_turn_rowid, ocRow.session_id);
      if (isRecord(userTurnRow)) {
        const turnIndexRaw = own(userTurnRow, 'turn_index');
        const userRefRaw = own(userTurnRow, 'references_assistant_turn_id');
        const userCreatedAtRaw = own(userTurnRow, 'created_at');
        const turnIndex = typeof turnIndexRaw === 'number' && Number.isSafeInteger(turnIndexRaw) && turnIndexRaw >= 0
          ? turnIndexRaw : undefined;
        const occurredAt = typeof userCreatedAtRaw === 'string' && userCreatedAtRaw.length > 0
          ? userCreatedAtRaw : undefined;
        const candidateAssistantId =
          typeof ocRow.references_assistant_turn_id === 'number' && Number.isSafeInteger(ocRow.references_assistant_turn_id) && ocRow.references_assistant_turn_id > 0
            ? ocRow.references_assistant_turn_id
            : typeof userRefRaw === 'number' && Number.isSafeInteger(userRefRaw) && userRefRaw > 0
              ? userRefRaw
              : undefined;
        let verifiedAssistantId: number | undefined;
        if (candidateAssistantId !== undefined && occurredAt !== undefined) {
          const assistantRow: unknown = db.prepare(
            `SELECT id, created_at FROM assistant_turns WHERE id = ? AND session_id = ? LIMIT 1`,
          ).get(candidateAssistantId, ocRow.session_id);
          if (isRecord(assistantRow)) {
            const assistantCreatedAt = own(assistantRow, 'created_at');
            const assistantMs = typeof assistantCreatedAt === 'string' ? Date.parse(assistantCreatedAt) : Number.NaN;
            const userMs = Date.parse(occurredAt);
            if (Number.isFinite(assistantMs) && Number.isFinite(userMs) && assistantMs < userMs) {
              verifiedAssistantId = candidateAssistantId;
            }
          }
        }
        if (feedback.length > 0) {
          verifiedCorrectionEvidence = {
            text: feedback,
            sessionId: ocRow.session_id,
            ...(turnIndex !== undefined ? { turnIndex } : {}),
            ...(verifiedAssistantId !== undefined ? { referencesAssistantTurnId: verifiedAssistantId } : {}),
            ...(occurredAt !== undefined ? { occurredAt } : {}),
          };
        }
      }
    }

    const bridgePayload = {
      canonicalPainId: painId,
      sessionId: canonical.sessionId ?? ocRow.session_id,
      painType: canonical.painType,
      source: canonical.source,
      reason: canonical.reason,
      score: canonical.score ?? 75,
      hostKind: 'openclaw',
      excerpt: feedback,
      evidence: canonical.evidence.map((entry) => ({ sourceRef: entry.sourceRef, note: entry.note })),
      painIngress: canonical.painIngress,
      ...(verifiedCorrectionEvidence !== undefined ? { correctionEvidence: verifiedCorrectionEvidence } : {}),
      origin: { kind: 'automatic_hook', source: 'openclaw:pain_inbox' },
      ownerApproval: {
        approvedAt: nowIso,
        claimToken,
        claimedAt: nowIso,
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
            canonical.sessionId ?? ocRow.session_id,
            canonical.source,
            canonical.score ?? 75,
            canonical.reason,
            'severe',
            canonical.provenance,
            painId,
            'openclaw',
            nowIso,
          );
        }
        // SPEC-PD-EVIDENCE-RECOVERY-001 Round 2 #7: late Pain invalidates any
        // prior NO_PAIN_SIGNAL / NON_PAIN_CONFIRMED observation in the same session.
        invalidateSessionNoPainLabelsAfterPain(db, {
          hostKind: 'openclaw',
          sessionId: canonical.sessionId ?? ocRow.session_id,
          reason: 'late_pain_invalidates_session_no_pain_label',
          observedAt: nowIso,
        });
      }
      // W3 Bridge: persist canonical_pain_id + diagnostician_task_id + ownerApproval on
      // governance_signal_admissions (never writing nonexistent columns to signal_confirmations).
      if (tableExists(db, 'governance_signal_admissions')) {
        db.prepare(
          `INSERT INTO governance_signal_admissions (
             logical_observation_key, host_kind, rollout_identity, root_session_id,
             signal_kind, decision, canonical_pain_id, rule_version, reason,
             task_payload_json, created_at, updated_at
           ) VALUES (?, 'openclaw', ?, ?, 'user_correction', 'inbox_approving', ?, 'pain_inbox_v1', ?, ?, ?, ?)
           ON CONFLICT(logical_observation_key) DO UPDATE SET
             decision = 'inbox_approving',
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
    })();

    const ensured = await ensureGovernanceDiagnosticianTask({
      workspaceDir,
      logicalObservationKey: gsaBridgeKey,
      canonicalPainId: painId,
      ...(input.databaseFactory ? { databaseFactory: input.databaseFactory } : {}),
    });
    if (!ensured.ok) {
      return {
        ok: false,
        reason: `diagnostician_task_creation_failed:${ensured.reason}`,
        nextAction: ensured.nextAction,
      };
    }

    db.transaction(() => {
      db.prepare(
        `UPDATE governance_signal_admissions
         SET decision = 'inbox_approved', updated_at = ?
         WHERE logical_observation_key = ? AND decision = 'inbox_approving' AND canonical_pain_id = ?`,
      ).run(nowIso, gsaBridgeKey, painId);
      db.prepare(
        `UPDATE signal_confirmations
         SET status = 'confirmed', resolution = 'inbox_approved', resolved_at = ?
         WHERE id = ? AND resolution = 'inbox_approving'`,
      ).run(nowIso, confirmationId);
    })();

    return {
      ok: true,
      disposition: 'inbox_approved',
      itemId: input.itemId,
      canonicalPainId: painId,
      diagnosticianTaskId: ensured.taskId,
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
    return db.transaction(() => {
      const hasSnoozes = tableExists(db, SNOOZE_TABLE);
      const canExpire = (idSql: string, table: string) => hasSnoozes
        ? `AND NOT EXISTS (SELECT 1 FROM pain_inbox_snoozes s
             WHERE s.item_id = ${idSql} AND s.inbox_created_at = ${table}.created_at
               AND s.review_until > @now)`
        : '';
      let expiredGsa = 0;
      let expiredOpenClaw = 0;
      if (tableExists(db, 'governance_signal_admissions')) {
        expiredGsa = db
          .prepare(
            `UPDATE governance_signal_admissions
             SET decision = 'abandoned', reason = 'inbox_ttl_expired', updated_at = @now
             WHERE decision = 'inbox_candidate' AND created_at <= @cutoff
               ${canExpire("'gsa:' || governance_signal_admissions.logical_observation_key", 'governance_signal_admissions')}`,
          )
          .run({ now: nowIso, cutoff: cutoffIso }).changes;
      }
      if (tableExists(db, 'signal_confirmations')) {
        expiredOpenClaw = db
          .prepare(
            `UPDATE signal_confirmations
             SET status = 'abandoned', resolution = 'inbox_ttl_expired', resolved_at = @now
             WHERE status = 'pending' AND resolution = 'inbox_candidate' AND created_at <= @cutoff
               ${canExpire("'oc:' || signal_confirmations.id", 'signal_confirmations')}`,
          )
          .run({ now: nowIso, cutoff: cutoffIso }).changes;
      }
      pruneExpiredSnoozes(db, nowIso);
      return { ok: true, expiredGsa, expiredOpenClaw };
    }).immediate();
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
