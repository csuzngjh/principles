/**
 * Principle Usage read model — GET /api/ingestion/principle-usage (PRI-1371).
 *
 * Read-only, single-workspace, fixed 7-day window. Aggregates nine kinds of
 * fact per host (last user turn, last reply, checkpoints, confirmation
 * failures, Pain, approvals, injections, self-reports, verifiable behavior)
 * without ever copying session text across stores and without ever
 * collapsing "not collected" / "unreadable" / "absent" into a bare 0.
 *
 * Source discipline (design §5.3, F9–F11):
 * - `principle_applications` (ledger) has no host column — openclaw only;
 *   host attribution comes from session-id traffic classification.
 * - Event logs carry `hostKind` but are pruned after 7 days, so the window
 *   is fixed at 7 days and reads are bounded (max 7 files, 4 MiB tail each).
 * - `intervention_evidence_records.occurred_at` is mostly NULL, so every
 *   evidence window uses `recorded_at`.
 * - Approvals have no host column: workspace-scoped, identical on every
 *   host card and labelled as such.
 */

import fs from 'node:fs';
import { basename, join } from 'node:path';
import type Database from 'better-sqlite3';
import { READ_BUSY_TIMEOUT_MS } from '../read-busy-timeout.js';
import { openSqliteDatabase } from '@principles/host-runtime/workspace-database';
import { resolveStateDbPath, resolveTrajectoryDbPath } from '@principles/core/runtime/storage-paths';
import {
  classifySessionTraffic,
  readSourceMaterialAuthorization,
  type SessionTrafficClass,
} from '@principles/host-runtime';
import {
  INJECTION_IS_NOT_BEHAVIOR_CHANGE_NOTE,
  PRINCIPLE_USAGE_WINDOW_DAYS,
  SELF_REPORT_CAPABILITY,
  type ApprovalsFact,
  type Breakpoint,
  type CheckpointFact,
  type ConfirmationFailureFact,
  type ConfirmationFailureReasonCode,
  type HostAuthorization,
  type HostUsageBlock,
  type HostUsageSections,
  type InjectionsFact,
  type LastTurnFact,
  type PainFact,
  type PrincipleUsageHostKind,
  type PrincipleUsageView,
  type SectionFact,
  type SectionState,
  type SourceStatus,
  type TrafficBucket,
  type VerifiableBehaviorFact,
} from '../../shared/principle-usage-contract.js';

const MS_PER_DAY = 24 * 60 * 60 * 1000;
const HOSTS: readonly PrincipleUsageHostKind[] = ['openclaw', 'codex', 'workbuddy'];
const EVENT_LOG_MAX_FILES = 7;
const EVENT_LOG_MAX_TAIL_BYTES = 4 * 1024 * 1024;

type DbReadStatus = 'available' | 'absent' | 'unreadable';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function tableExists(db: Database.Database, tableName: string): boolean {
  const row: unknown = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1")
    .get(tableName);
  return row !== undefined;
}

function readCount(db: Database.Database, sql: string, params: readonly unknown[]): number {
  const row: unknown = db.prepare(sql).get(...params);
  if (isRecord(row) && typeof row.n === 'number' && Number.isFinite(row.n)) return row.n;
  return 0;
}

function readRows(db: Database.Database, sql: string, params: readonly unknown[]): Record<string, unknown>[] {
  const rows: unknown = db.prepare(sql).all(...params);
  if (!Array.isArray(rows)) return [];
  return rows.filter(isRecord);
}

function emptyBucket(): TrafficBucket {
  return { sessions: 0, events: 0 };
}

function emptyTraffic(): HostUsageBlock['traffic'] {
  return { internal: emptyBucket(), nonInternal: emptyBucket(), probe: emptyBucket(), unknown: emptyBucket() };
}

function bucketKey(trafficClass: SessionTrafficClass): keyof HostUsageBlock['traffic'] {
  switch (trafficClass) {
    case 'internal': return 'internal';
    case 'probe': return 'probe';
    case 'unknown': return 'unknown';
    case 'non_internal': return 'nonInternal';
  }
}

// eslint-disable-next-line @typescript-eslint/max-params -- (state, value, source, meta) mirrors the SectionFact shape it builds
function fact<T>(state: SectionState, value: T | null, source: string, extra: Partial<SectionFact<T>> = {}): SectionFact<T> {
  return { state, value, source, ...extra };
}

/** A section with no value (not_collected / unreadable / absent / not_found).
 * The explicit generic keeps `value: null` assignable to the section's T. */
function unobserved<T>(state: SectionState, source: string, extra: Partial<SectionFact<T>> = {}): SectionFact<T> {
  return { state, value: null, source, ...extra };
}

function normalizeConfirmationReason(raw: unknown): ConfirmationFailureReasonCode {
  if (typeof raw !== 'string') return 'other';
  const text = raw.toLowerCase();
  if (text.includes('classifier unavailable')) return 'classifier_unavailable';
  if (text.includes('ttl')) return 'ttl_expired';
  if (text.includes('revoked')) return 'source_revoked';
  if (text.includes('attempts exhausted')) return 'attempts_exhausted';
  return 'other';
}

function summarizeReasons(rows: readonly Record<string, unknown>[], reasonField: string): { total: number; byReason: { reasonCode: string; count: number }[] } {
  const counts = new Map<string, number>();
  for (const row of rows) {
    const code = normalizeConfirmationReason(row[reasonField]);
    counts.set(code, (counts.get(code) ?? 0) + 1);
  }
  const byReason = [...counts.entries()]
    .map(([reasonCode, count]) => ({ reasonCode, count }))
    .sort((a, b) => b.count - a.count || a.reasonCode.localeCompare(b.reasonCode));
  return { total: rows.length, byReason };
}

// ─── Bounded event-log reader (injection events only) ──────────────────────

interface EventInjectionStats {
  /** Distinct activationIds seen in the window, per host. */
  activationCountByHost: Record<PrincipleUsageHostKind, number>;
  trafficByHost: Record<PrincipleUsageHostKind, HostUsageBlock['traffic']>;
  truncated: boolean;
}

function readTail(filePath: string, maxBytes: number): { text: string; truncated: boolean } {
  const stat = fs.statSync(filePath);
  const truncated = stat.size > maxBytes;
  const fd = fs.openSync(filePath, 'r');
  try {
    const start = truncated ? stat.size - maxBytes : 0;
    const length = stat.size - start;
    const buffer = Buffer.alloc(length);
    fs.readSync(fd, buffer, 0, length, start);
    // A tail may begin mid-line; drop the first partial line when truncated.
    const text = buffer.toString('utf8');
    return truncated ? { text: text.slice(text.indexOf('\n') + 1), truncated: true } : { text, truncated: false };
  } finally {
    fs.closeSync(fd);
  }
}

function readEventInjectionStats(workspaceDir: string, sinceIso: string): { status: DbReadStatus; stats: EventInjectionStats } {
  const empty: EventInjectionStats = {
    activationCountByHost: { openclaw: 0, codex: 0, workbuddy: 0 },
    trafficByHost: { openclaw: emptyTraffic(), codex: emptyTraffic(), workbuddy: emptyTraffic() },
    truncated: false,
  };
  const candidates: { filePath: string; mtimeMs: number }[] = [];
  for (const logsDir of [join(workspaceDir, '.state', 'logs'), join(workspaceDir, '.pd', 'logs')]) {
    if (!fs.existsSync(logsDir)) continue;
    for (const name of fs.readdirSync(logsDir)) {
      if (!name.startsWith('events_') || !name.endsWith('.jsonl')) continue;
      const filePath = join(logsDir, name);
      try {
        candidates.push({ filePath, mtimeMs: fs.statSync(filePath).mtimeMs });
      } catch { /* unreadable candidate: skipped, counted via status below */ }
    }
  }
  if (candidates.length === 0) return { status: 'absent', stats: empty };

  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const activations = new Map<PrincipleUsageHostKind, Set<string>>();
  const sessionsByHostClass = new Map<string, Set<string>>();
  const eventCounts = new Map<string, number>();
  let truncated = candidates.length > EVENT_LOG_MAX_FILES;
  try {
    for (const { filePath } of candidates.slice(0, EVENT_LOG_MAX_FILES)) {
      const { text, truncated: fileTruncated } = readTail(filePath, EVENT_LOG_MAX_TAIL_BYTES);
      if (fileTruncated) truncated = true;
      for (const line of text.split('\n')) {
        if (line.trim().length === 0) continue;
        let parsed: unknown;
        try { parsed = JSON.parse(line); } catch { continue; }
        if (!isRecord(parsed) || parsed.type !== 'runtime_v2_prompt_activations_injected') continue;
        if (typeof parsed.ts !== 'string' || parsed.ts < sinceIso) continue;
        if (!isRecord(parsed.data)) continue;
        const {hostKind} = parsed.data;
        if (hostKind !== 'openclaw' && hostKind !== 'codex' && hostKind !== 'workbuddy') continue;
        const sessionId = typeof parsed.data.sessionId === 'string' ? parsed.data.sessionId : (typeof parsed.sessionId === 'string' ? parsed.sessionId : '');
        const {activationIds} = parsed.data;
        if (!Array.isArray(activationIds) || !activationIds.every((id) => typeof id === 'string')) continue;
        const trafficClass = classifySessionTraffic(hostKind, sessionId);
        const key = `${hostKind}:${bucketKey(trafficClass)}`;
        const dedupeKey = typeof parsed.data.eventId === 'string' ? `event:${parsed.data.eventId}` : `line:${line}`;
        if (!eventCounts.has(key)) eventCounts.set(key, 0);
        if (!eventCounts.has(`${key}:seen:${dedupeKey}`)) {
          eventCounts.set(`${key}:seen:${dedupeKey}`, 1);
          eventCounts.set(key, (eventCounts.get(key) ?? 0) + 1);
        }
        if (sessionId.length > 0) {
          const sessionSet = sessionsByHostClass.get(key) ?? new Set<string>();
          sessionsByHostClass.set(key, sessionSet);
          sessionSet.add(sessionId);
        }
        if (bucketKey(trafficClass) === 'nonInternal') {
          const activationSet = activations.get(hostKind) ?? new Set<string>();
          activations.set(hostKind, activationSet);
          for (const id of activationIds) activationSet.add(id);
        }
      }
    }
  } catch {
    return { status: 'unreadable', stats: empty };
  }

  const trafficByHost = {} as Record<PrincipleUsageHostKind, HostUsageBlock['traffic']>;
  for (const host of HOSTS) {
    trafficByHost[host] = {
      internal: { sessions: sessionsByHostClass.get(`${host}:internal`)?.size ?? 0, events: eventCounts.get(`${host}:internal`) ?? 0 },
      nonInternal: { sessions: sessionsByHostClass.get(`${host}:nonInternal`)?.size ?? 0, events: eventCounts.get(`${host}:nonInternal`) ?? 0 },
      probe: { sessions: sessionsByHostClass.get(`${host}:probe`)?.size ?? 0, events: eventCounts.get(`${host}:probe`) ?? 0 },
      unknown: { sessions: sessionsByHostClass.get(`${host}:unknown`)?.size ?? 0, events: eventCounts.get(`${host}:unknown`) ?? 0 },
    };
  }
  return {
    status: 'available',
    stats: {
      activationCountByHost: {
        openclaw: activations.get('openclaw')?.size ?? 0,
        codex: activations.get('codex')?.size ?? 0,
        workbuddy: activations.get('workbuddy')?.size ?? 0,
      },
      trafficByHost,
      truncated,
    },
  };
}

// ─── State DB (ledger / approvals / evidence / capability declarations) ─────

interface StateDbRead {
  status: DbReadStatus;
  /** openclaw ledger injection rows in window, bucketed by traffic class. */
  openclawTraffic: HostUsageBlock['traffic'];
  openclawSelfReportCount: number;
  approvals: { pending: number; decided: number } | null;
  approvalsTablePresent: boolean;
  verifiableByHost: Record<PrincipleUsageHostKind, VerifiableBehaviorFact>;
  evidenceTablePresent: boolean;
  capabilityStatusByHost: Map<string, string>;
}

function readStateDb(workspaceDir: string, sinceIso: string): StateDbRead {
  const empty: StateDbRead = {
    status: 'absent',
    openclawTraffic: emptyTraffic(),
    openclawSelfReportCount: 0,
    approvals: null,
    approvalsTablePresent: false,
    verifiableByHost: {
      openclaw: { runtimeVerified: 0, episodes: 0, effects: 0, outcomes: 0, opportunities: 0, opportunitiesUnproven: 0 },
      codex: { runtimeVerified: 0, episodes: 0, effects: 0, outcomes: 0, opportunities: 0, opportunitiesUnproven: 0 },
      workbuddy: { runtimeVerified: 0, episodes: 0, effects: 0, outcomes: 0, opportunities: 0, opportunitiesUnproven: 0 },
    },
    evidenceTablePresent: false,
    capabilityStatusByHost: new Map(),
  };
  const dbPath = resolveStateDbPath(workspaceDir);
  if (!fs.existsSync(dbPath)) return empty;
  let db: Database.Database | null = null;
  try {
    db = openSqliteDatabase(dbPath, { readonly: true, busyTimeoutMs: READ_BUSY_TIMEOUT_MS });
    const read: StateDbRead = {
      ...empty,
      status: 'available',
      openclawTraffic: emptyTraffic(),
      verifiableByHost: {
        openclaw: { runtimeVerified: 0, episodes: 0, effects: 0, outcomes: 0, opportunities: 0, opportunitiesUnproven: 0 },
        codex: { runtimeVerified: 0, episodes: 0, effects: 0, outcomes: 0, opportunities: 0, opportunitiesUnproven: 0 },
        workbuddy: { runtimeVerified: 0, episodes: 0, effects: 0, outcomes: 0, opportunities: 0, opportunitiesUnproven: 0 },
      },
      capabilityStatusByHost: new Map(),
    };

    if (tableExists(db, 'principle_applications')) {
      const sessions = new Map<string, Set<string>>();
      const events = new Map<string, number>();
      const rows = readRows(
        db,
        `SELECT kind, session_id FROM principle_applications WHERE created_at >= ?`,
        [sinceIso],
      );
      for (const row of rows) {
        if (row.kind === 'self_reported') {
          read.openclawSelfReportCount += 1;
          continue;
        }
        if (row.kind !== 'prompt_injected') continue;
        const trafficClass = classifySessionTraffic('openclaw', row.session_id);
        const key = bucketKey(trafficClass);
        events.set(key, (events.get(key) ?? 0) + 1);
        if (typeof row.session_id === 'string' && row.session_id.length > 0) {
          const sessionSet = sessions.get(key) ?? new Set<string>();
          sessions.set(key, sessionSet);
          sessionSet.add(row.session_id);
        }
      }
      read.openclawTraffic = {
        internal: { sessions: sessions.get('internal')?.size ?? 0, events: events.get('internal') ?? 0 },
        nonInternal: { sessions: sessions.get('nonInternal')?.size ?? 0, events: events.get('nonInternal') ?? 0 },
        probe: { sessions: sessions.get('probe')?.size ?? 0, events: events.get('probe') ?? 0 },
        unknown: { sessions: sessions.get('unknown')?.size ?? 0, events: events.get('unknown') ?? 0 },
      };
    }

    if (tableExists(db, 'approvals')) {
      read.approvalsTablePresent = true;
      read.approvals = {
        pending: readCount(db, `SELECT COUNT(*) AS n FROM approvals WHERE status = 'pending'`, []),
        decided: readCount(db, `SELECT COUNT(*) AS n FROM approvals WHERE status <> 'pending'`, []),
      };
    }

    if (tableExists(db, 'intervention_capability_declarations')) {
      for (const row of readRows(
        db,
        `SELECT host_kind, capability, status FROM intervention_capability_declarations WHERE capability = ?`,
        [SELF_REPORT_CAPABILITY],
      )) {
        if (typeof row.host_kind === 'string' && typeof row.status === 'string') {
          read.capabilityStatusByHost.set(row.host_kind, row.status);
        }
      }
    }

    if (tableExists(db, 'intervention_evidence_records')) {
      read.evidenceTablePresent = true;
      const rows = readRows(
        db,
        `SELECT record_kind,
                json_extract(native_refs_json, '$.hostKind') AS host_kind,
                json_extract(payload_json, '$.proofMethod') AS proof_method
         FROM intervention_evidence_records WHERE recorded_at >= ?`,
        [sinceIso],
      );
      const mutableVerifiable = read.verifiableByHost as Record<PrincipleUsageHostKind, Record<keyof VerifiableBehaviorFact, number>>;
      for (const row of rows) {
        const host = row.host_kind;
        if (host !== 'openclaw' && host !== 'codex' && host !== 'workbuddy') continue;
        const counts = mutableVerifiable[host];
        if (row.record_kind === 'application' && row.proof_method === 'runtime_verified') counts.runtimeVerified += 1;
        else if (row.record_kind === 'behavior_episode') counts.episodes += 1;
        else if (row.record_kind === 'effect') counts.effects += 1;
        else if (row.record_kind === 'outcome') counts.outcomes += 1;
      }
    }
    return read;
  } catch {
    return { ...empty, status: 'unreadable' };
  } finally {
    if (db !== null) { try { db.close(); } catch { /* ignore */ } }
  }
}

// ─── Trajectory DB (turns / checkpoints / confirmations / pain / opportunities)

interface TrajectoryDbRead {
  status: DbReadStatus;
  lastTurnByHost: Partial<Record<PrincipleUsageHostKind, LastTurnFact>>;
  lastReplyByHost: Partial<Record<PrincipleUsageHostKind, LastTurnFact>>;
  checkpointsByHost: Partial<Record<PrincipleUsageHostKind, { count: number; lastUpdatedAt: string | null }>>;
  confirmationFailuresByHost: Partial<Record<PrincipleUsageHostKind, { total: number; byReason: { reasonCode: string; count: number }[] }>>;
  painCountByHost: Partial<Record<PrincipleUsageHostKind, number>>;
  opportunitiesByHost: Partial<Record<PrincipleUsageHostKind, { total: number; unproven: number }>>;
  tablesPresent: Set<string>;
}

function readTrajectoryDb(workspaceDir: string, sinceIso: string): TrajectoryDbRead {
  const read: TrajectoryDbRead = {
    status: 'absent',
    lastTurnByHost: {},
    lastReplyByHost: {},
    checkpointsByHost: {},
    confirmationFailuresByHost: {},
    painCountByHost: {},
    opportunitiesByHost: {},
    tablesPresent: new Set(),
  };
  const dbPath = resolveTrajectoryDbPath(workspaceDir);
  if (!fs.existsSync(dbPath)) return read;
  let db: Database.Database | null = null;
  try {
    db = openSqliteDatabase(dbPath, { readonly: true, busyTimeoutMs: READ_BUSY_TIMEOUT_MS });
    read.status = 'available';

    if (tableExists(db, 'user_turns')) {
      read.tablesPresent.add('user_turns');
      const [latest] = readRows(db, `SELECT session_id, created_at FROM user_turns ORDER BY created_at DESC, id DESC LIMIT 1`, []);
      if (isRecord(latest) && typeof latest.session_id === 'string' && typeof latest.created_at === 'string') {
        read.lastTurnByHost.openclaw = {
          at: latest.created_at,
          trafficClass: classifySessionTraffic('openclaw', latest.session_id),
        };
      }
    }
    if (tableExists(db, 'assistant_turns')) {
      read.tablesPresent.add('assistant_turns');
      const [latest] = readRows(db, `SELECT session_id, created_at FROM assistant_turns ORDER BY created_at DESC, id DESC LIMIT 1`, []);
      if (isRecord(latest) && typeof latest.session_id === 'string' && typeof latest.created_at === 'string') {
        read.lastReplyByHost.openclaw = {
          at: latest.created_at,
          trafficClass: classifySessionTraffic('openclaw', latest.session_id),
        };
      }
    }
    if (tableExists(db, 'governance_observations')) {
      read.tablesPresent.add('governance_observations');
      for (const host of ['codex', 'workbuddy'] as const) {
        const [userTurn] = readRows(
          db,
          `SELECT root_session_id, observed_at FROM governance_observations
           WHERE host_kind = ? AND kind = 'user_turn' AND retention_class IN ('operational', 'promoted')
           ORDER BY observed_at DESC LIMIT 1`,
          [host],
        );
        if (isRecord(userTurn) && typeof userTurn.root_session_id === 'string' && typeof userTurn.observed_at === 'string') {
          read.lastTurnByHost[host] = { at: userTurn.observed_at, trafficClass: classifySessionTraffic(host, userTurn.root_session_id) };
        }
        const [reply] = readRows(
          db,
          `SELECT root_session_id, observed_at FROM governance_observations
           WHERE host_kind = ? AND kind = 'assistant_turn' AND retention_class IN ('operational', 'promoted')
           ORDER BY observed_at DESC LIMIT 1`,
          [host],
        );
        if (isRecord(reply) && typeof reply.root_session_id === 'string' && typeof reply.observed_at === 'string') {
          read.lastReplyByHost[host] = {
            at: reply.observed_at,
            trafficClass: classifySessionTraffic(host, reply.root_session_id),
          };
        }
      }
    }

    if (tableExists(db, 'governance_transcript_checkpoints')) {
      read.tablesPresent.add('governance_transcript_checkpoints');
      for (const host of HOSTS) {
        const [row] = readRows(
          db,
          `SELECT COUNT(*) AS n, MAX(updated_at) AS last_updated FROM governance_transcript_checkpoints WHERE host_kind = ? AND updated_at >= ?`,
          [host, sinceIso],
        );
        if (isRecord(row) && typeof row.n === 'number') {
          read.checkpointsByHost[host] = {
            count: row.n,
            lastUpdatedAt: typeof row.last_updated === 'string' ? row.last_updated : null,
          };
        }
      }
    }

    if (tableExists(db, 'signal_confirmations')) {
      read.tablesPresent.add('signal_confirmations');
      read.confirmationFailuresByHost.openclaw = summarizeReasons(
        readRows(
          db,
          `SELECT resolution FROM signal_confirmations
           WHERE status = 'abandoned' AND COALESCE(resolved_at, created_at) >= ?`,
          [sinceIso],
        ),
        'resolution',
      );
    }
    if (tableExists(db, 'governance_signal_admissions')) {
      read.tablesPresent.add('governance_signal_admissions');
      for (const host of ['codex', 'workbuddy'] as const) {
        read.confirmationFailuresByHost[host] = summarizeReasons(
          readRows(
            db,
            `SELECT reason FROM governance_signal_admissions
             WHERE host_kind = ? AND decision = 'abandoned' AND COALESCE(updated_at, created_at) >= ?`,
            [host, sinceIso],
          ),
          'reason',
        );
      }
    }

    if (tableExists(db, 'pain_events')) {
      read.tablesPresent.add('pain_events');
      for (const host of HOSTS) {
        read.painCountByHost[host] = readCount(
          db,
          `SELECT COUNT(*) AS n FROM pain_events WHERE host_kind = ? AND created_at >= ?`,
          [host, sinceIso],
        );
      }
    }

    if (tableExists(db, 'observation_opportunities')) {
      read.tablesPresent.add('observation_opportunities');
      for (const host of HOSTS) {
        const total = readCount(
          db,
          `SELECT COUNT(*) AS n FROM observation_opportunities WHERE host_kind = ? AND created_at >= ?`,
          [host, sinceIso],
        );
        const unproven = readCount(
          db,
          `SELECT COUNT(*) AS n FROM observation_opportunities WHERE host_kind = ? AND identity_status = 'incomplete' AND created_at >= ?`,
          [host, sinceIso],
        );
        read.opportunitiesByHost[host] = { total, unproven };
      }
    }
    return read;
  } catch {
    return { ...read, status: 'unreadable' };
  } finally {
    if (db !== null) { try { db.close(); } catch { /* ignore */ } }
  }
}

// ─── Assembly ───────────────────────────────────────────────────────────────

function buildHostAuthorization(workspaceDir: string, hostKind: PrincipleUsageHostKind): { authorization: HostAuthorization; ledgerOk: boolean } {
  try {
    const result = readSourceMaterialAuthorization({ workspaceDir, hostKind });
    if (result.status === 'authorized') {
      return { authorization: { consentDecision: 'granted', state: 'authorized' }, ledgerOk: true };
    }
    return {
      authorization: {
        consentDecision: result.reason === 'consent_revoked' ? 'revoked' : 'not_present',
        state: 'blocked',
        reasonCode: result.reason,
      },
      ledgerOk: true,
    };
  } catch {
    return {
      authorization: { consentDecision: 'unreadable', state: 'blocked', reasonCode: 'consent_unreadable' },
      ledgerOk: false,
    };
  }
}

/**
 * PRI-1376: the Codex hooks-trust verdict as the ONE CLI authority
 * (`pd health --host codex`, executed by CodexGovernanceHealthModel) reports
 * it. The read model never re-derives trust from Codex's own config — it only
 * consumes this verdict. Absent (undefined) = the authority was not collected
 * (CLI failed / not run): no hooks breakpoint is then fabricated.
 */
export interface CodexHooksTrustReading {
  readonly detectable: boolean;
  readonly trusted?: boolean;
}

export interface PrincipleUsageExternalInput {
  /** The Codex host's hooks-trust verdict; omitted when not collected. */
  readonly codexHooksTrust?: CodexHooksTrustReading;
}

export function computePrincipleUsage(
  workspaceDir: string,
  now: Date = new Date(),
  input: PrincipleUsageExternalInput = {},
): PrincipleUsageView {
  const generatedAt = now.toISOString();
  const sinceIso = new Date(now.getTime() - PRINCIPLE_USAGE_WINDOW_DAYS * MS_PER_DAY).toISOString();

  const stateDb = readStateDb(workspaceDir, sinceIso);
  const trajectoryDb = readTrajectoryDb(workspaceDir, sinceIso);
  const events = readEventInjectionStats(workspaceDir, sinceIso);

  const authorizations = new Map<PrincipleUsageHostKind, HostAuthorization>();
  let consentLedgerOk = true;
  for (const host of HOSTS) {
    const built = buildHostAuthorization(workspaceDir, host);
    authorizations.set(host, built.authorization);
    if (!built.ledgerOk) consentLedgerOk = false;
  }

  const trajectoryUnavailable = () => trajectoryDb.status === 'unreadable';

  function lastTurnSection(host: PrincipleUsageHostKind, isReply: boolean): SectionFact<LastTurnFact> {
    const source = host === 'openclaw'
      ? (isReply ? 'trajectory_db:assistant_turns' : 'trajectory_db:user_turns')
      : 'trajectory_db:governance_observations';
    if (trajectoryUnavailable()) return fact<LastTurnFact>('unreadable', null, source, { reasonCode: 'trajectory_db_unreadable', nextActionCode: 'retry_or_check_trajectory_store' });
    if (trajectoryDb.status === 'absent') return fact<LastTurnFact>('absent', null, source, { reasonCode: 'trajectory_db_absent', nextActionCode: 'initialize_workspace' });
    const table = host === 'openclaw' ? (isReply ? 'assistant_turns' : 'user_turns') : 'governance_observations';
    if (!trajectoryDb.tablesPresent.has(table)) return fact<LastTurnFact>('absent', null, source, { reasonCode: 'table_absent', nextActionCode: 'initialize_workspace' });
    const record = isReply ? trajectoryDb.lastReplyByHost[host] : trajectoryDb.lastTurnByHost[host];
    if (record === undefined) return fact<LastTurnFact>('not_found', null, source);
    return fact<LastTurnFact>('observed', record, source);
  }

  const hosts = {} as Record<PrincipleUsageHostKind, HostUsageBlock>;

  for (const host of HOSTS) {
    const breakpoints: Breakpoint[] = [];
    const lastUserTurn = lastTurnSection(host, false);
    const lastReply = lastTurnSection(host, true);
    let checkpoints: HostUsageSections['checkpoints'];
    let confirmationFailures: HostUsageSections['confirmationFailures'];
    let pain: HostUsageSections['pain'];
    let approvals: HostUsageSections['approvals'];
    let injections: HostUsageSections['injections'];
    let selfReports: HostUsageSections['selfReports'];
    let verifiableBehavior: HostUsageSections['verifiableBehavior'];

    // Checkpoints: openclaw ingestion is not wired (no checkpoint writer);
    // an empty table for openclaw is not_collected, never "no lag".
    if (trajectoryUnavailable()) {
      checkpoints = unobserved<CheckpointFact>('unreadable', 'trajectory_db:governance_transcript_checkpoints', { reasonCode: 'trajectory_db_unreadable', nextActionCode: 'retry_or_check_trajectory_store' });
    } else if (trajectoryDb.status === 'absent' || !trajectoryDb.tablesPresent.has('governance_transcript_checkpoints')) {
      checkpoints = host === 'openclaw'
        ? unobserved<CheckpointFact>('not_collected', 'trajectory_db:governance_transcript_checkpoints', { reasonCode: 'checkpoint_not_wired', nextActionCode: 'see_ingestion_health' })
        : unobserved<CheckpointFact>('absent', 'trajectory_db:governance_transcript_checkpoints', { reasonCode: 'table_absent', nextActionCode: 'initialize_workspace' });
    } else {
      const cp = trajectoryDb.checkpointsByHost[host];
      if (cp === undefined || cp.count === 0) {
        checkpoints = host === 'openclaw'
          ? unobserved<CheckpointFact>('not_collected', 'trajectory_db:governance_transcript_checkpoints', { reasonCode: 'checkpoint_not_wired', nextActionCode: 'see_ingestion_health' })
          : unobserved<CheckpointFact>('not_found', 'trajectory_db:governance_transcript_checkpoints');
      } else {
        checkpoints = fact('observed', { count: cp.count, lastUpdatedAt: cp.lastUpdatedAt }, 'trajectory_db:governance_transcript_checkpoints');
      }
    }
    if (checkpoints.state === 'not_collected') {
      breakpoints.push({ id: `${host}:checkpoint_not_wired`, hostKind: host, state: 'not_collected', reasonCode: 'checkpoint_not_wired', nextActionCode: 'see_ingestion_health' });
    }

    // Confirmation failures (abandoned), reason-normalized, raw text never returned.
    const cfTable = host === 'openclaw' ? 'signal_confirmations' : 'governance_signal_admissions';
    if (trajectoryUnavailable()) {
      confirmationFailures = unobserved<ConfirmationFailureFact>('unreadable', `trajectory_db:${cfTable}`, { reasonCode: 'trajectory_db_unreadable', nextActionCode: 'retry_or_check_trajectory_store' });
    } else if (trajectoryDb.status === 'absent' || !trajectoryDb.tablesPresent.has(cfTable)) {
      confirmationFailures = unobserved<ConfirmationFailureFact>('absent', `trajectory_db:${cfTable}`, { reasonCode: 'table_absent', nextActionCode: 'initialize_workspace' });
    } else {
      const summary = trajectoryDb.confirmationFailuresByHost[host];
      if (summary === undefined || summary.total === 0) {
        confirmationFailures = fact('not_found', { total: 0, byReason: [] }, `trajectory_db:${cfTable}`);
      } else {
        confirmationFailures = fact('observed', summary, `trajectory_db:${cfTable}`);
        const [dominant] = summary.byReason;
        breakpoints.push({
          id: `${host}:confirmation_failures`,
          hostKind: host,
          state: 'observed',
          reasonCode: dominant !== undefined ? `confirmation_failures:${dominant.reasonCode}` : 'confirmation_failures',
          nextActionCode: 'see_ingestion_health',
        });
      }
    }

    // Pain.
    if (trajectoryUnavailable()) {
      pain = unobserved<PainFact>('unreadable', 'trajectory_db:pain_events', { reasonCode: 'trajectory_db_unreadable', nextActionCode: 'retry_or_check_trajectory_store' });
    } else if (trajectoryDb.status === 'absent' || !trajectoryDb.tablesPresent.has('pain_events')) {
      pain = unobserved<PainFact>('absent', 'trajectory_db:pain_events', { reasonCode: 'table_absent', nextActionCode: 'initialize_workspace' });
    } else {
      const count = trajectoryDb.painCountByHost[host] ?? 0;
      pain = count > 0
        ? fact('observed', { count }, 'trajectory_db:pain_events')
        : fact('not_found', { count: 0 }, 'trajectory_db:pain_events');
    }

    // Approvals: workspace-scoped (no host column); identical on every card.
    if (stateDb.status === 'unreadable') {
      approvals = unobserved<ApprovalsFact>('unreadable', 'state_db:approvals', { reasonCode: 'state_db_unreadable', nextActionCode: 'retry_or_check_state_store' });
    } else if (stateDb.status === 'absent' || !stateDb.approvalsTablePresent || stateDb.approvals === null) {
      approvals = unobserved<ApprovalsFact>('absent', 'state_db:approvals', { reasonCode: 'table_absent', nextActionCode: 'initialize_workspace' });
    } else {
      approvals = (stateDb.approvals.pending + stateDb.approvals.decided > 0)
        ? fact('observed', { ...stateDb.approvals, scope: 'workspace' }, 'state_db:approvals')
        : fact('not_found', { ...stateDb.approvals, scope: 'workspace' }, 'state_db:approvals');
    }

    // Injections: openclaw from the ledger (7-day window, non-internal
    // only); codex/workbuddy only from the bounded 7-day event log.
    if (host === 'openclaw') {
      if (stateDb.status === 'unreadable') {
        injections = unobserved<InjectionsFact>('unreadable', 'state_db:principle_applications', { reasonCode: 'state_db_unreadable', nextActionCode: 'retry_or_check_state_store' });
      } else if (stateDb.status === 'absent') {
        injections = unobserved<InjectionsFact>('absent', 'state_db:principle_applications', { reasonCode: 'table_absent', nextActionCode: 'initialize_workspace' });
      } else {
        const count = stateDb.openclawTraffic.nonInternal.events;
        injections = fact(
          count > 0 ? 'observed' : 'not_found',
          { count, windowDays: PRINCIPLE_USAGE_WINDOW_DAYS, coverage: 'ledger' },
          'state_db:principle_applications',
        );
      }
    } else if (events.status === 'unreadable') {
      injections = unobserved<InjectionsFact>('unreadable', 'event_logs', { reasonCode: 'event_log_unreadable', nextActionCode: 'retry_or_check_event_logs' });
    } else if (events.status === 'absent') {
      injections = unobserved<InjectionsFact>('not_collected', 'event_logs', { reasonCode: 'no_event_log', nextActionCode: 'check_host_ingestion' });
    } else {
      const count = events.stats.activationCountByHost[host];
      injections = fact(
        count > 0 ? 'observed' : 'not_found',
        { count, windowDays: PRINCIPLE_USAGE_WINDOW_DAYS, coverage: 'event_log', ...(events.stats.truncated ? { truncated: true } : {}) },
        'event_logs',
        events.stats.truncated ? { reasonCode: 'event_log_read_truncated' } : {},
      );
    }

    // Self-reports: openclaw ledger; codex/workbuddy never write the ledger,
    // so the section is not_collected with the capability-declaration reason.
    if (host === 'openclaw') {
      if (stateDb.status === 'unreadable') {
        selfReports = unobserved<{ count: number }>('unreadable', 'state_db:principle_applications', { reasonCode: 'state_db_unreadable', nextActionCode: 'retry_or_check_state_store' });
      } else if (stateDb.status === 'absent') {
        selfReports = unobserved<{ count: number }>('absent', 'state_db:principle_applications', { reasonCode: 'table_absent', nextActionCode: 'initialize_workspace' });
      } else {
        selfReports = stateDb.openclawSelfReportCount > 0
          ? fact('observed', { count: stateDb.openclawSelfReportCount }, 'state_db:principle_applications')
          : fact('not_found', { count: 0 }, 'state_db:principle_applications');
      }
    } else if (stateDb.status === 'unreadable') {
      selfReports = unobserved<{ count: number }>('unreadable', 'state_db:intervention_capability_declarations', { reasonCode: 'state_db_unreadable', nextActionCode: 'retry_or_check_state_store' });
    } else {
      const capabilityStatus = stateDb.capabilityStatusByHost.get(host);
      if (capabilityStatus === 'unsupported') {
        selfReports = unobserved<{ count: number }>('not_collected', 'state_db:intervention_capability_declarations', { reasonCode: 'host_capability_unsupported', nextActionCode: 'none_host_does_not_produce' });
      } else if (capabilityStatus === undefined) {
        selfReports = unobserved<{ count: number }>('not_collected', 'state_db:intervention_capability_declarations', { reasonCode: 'no_capability_declaration', nextActionCode: 'run_host_once_to_declare_capabilities' });
      } else {
        selfReports = unobserved<{ count: number }>('not_collected', 'state_db:intervention_capability_declarations', { reasonCode: 'host_does_not_write_ledger', nextActionCode: 'none_host_does_not_produce' });
      }
    }

    // Verifiable behavior: evidence records (recorded_at window) + forward
    // observation opportunities. Delivery records are deliberately excluded
    // from the behavior counts (delivery != injection != behavior change).
    const opportunities = trajectoryDb.opportunitiesByHost[host];
    const verifiable: VerifiableBehaviorFact = {
      ...stateDb.verifiableByHost[host],
      opportunities: opportunities?.total ?? 0,
      opportunitiesUnproven: opportunities?.unproven ?? 0,
    };
    if (stateDb.status === 'unreadable') {
      verifiableBehavior = unobserved<VerifiableBehaviorFact>('unreadable', 'state_db:intervention_evidence_records', { reasonCode: 'state_db_unreadable', nextActionCode: 'retry_or_check_state_store' });
    } else if (stateDb.status === 'absent' || !stateDb.evidenceTablePresent) {
      verifiableBehavior = unobserved<VerifiableBehaviorFact>('absent', 'state_db:intervention_evidence_records', { reasonCode: 'table_absent', nextActionCode: 'initialize_workspace' });
    } else if (verifiable.runtimeVerified + verifiable.episodes + verifiable.effects + verifiable.outcomes + verifiable.opportunities === 0) {
      verifiableBehavior = fact('not_found', verifiable, 'state_db:intervention_evidence_records');
    } else {
      verifiableBehavior = fact('observed', verifiable, 'state_db:intervention_evidence_records');
    }
    if (verifiable.opportunitiesUnproven > 0) {
      breakpoints.push({
        id: `${host}:observation_identity_unproven`,
        hostKind: host,
        state: 'observed',
        reasonCode: 'observation_identity_unproven',
        nextActionCode: 'see_ingestion_health',
      });
    }
    if (host === 'openclaw' && stateDb.openclawTraffic.internal.events > 0 && injections.state !== 'unreadable') {
      // Internal sessions produce presence rows but zero delivery evidence
      // (observationKey > 256 rejected whole-batch upstream, F8).
      breakpoints.push({
        id: 'openclaw:internal_delivery_evidence_gap',
        hostKind: 'openclaw',
        state: 'not_collected',
        reasonCode: 'internal_delivery_evidence_gap',
        nextActionCode: 'track_PRI_1371_followup',
      });
    }

    // PRI-1376: Codex hook-trust breakpoints, only from the CLI authority's
    // verdict (never re-derived here). `trusted === false` means the installed
    // plugin content no longer matches what Codex last trusted (e.g. after an
    // update) — data collection is broken until the user re-trusts the hooks.
    // `trusted === true` with BOTH hook-fed observation sources readable and
    // zero Codex rows means trust is fine but nothing is arriving.
    const { codexHooksTrust } = input;
    if (host === 'codex' && codexHooksTrust?.trusted === false) {
      breakpoints.push({
        id: 'codex:hooks_not_trusted',
        hostKind: 'codex',
        state: 'observed',
        reasonCode: 'hooks_not_trusted',
        nextActionCode: 'trust_codex_hooks',
      });
    }
    if (host === 'codex' && codexHooksTrust?.trusted === true
      && !events.stats.truncated
      && checkpoints.state === 'not_found' && injections.state === 'not_found') {
      breakpoints.push({
        id: 'codex:hooks_not_arriving',
        hostKind: 'codex',
        state: 'not_found',
        reasonCode: 'hooks_not_arriving',
        nextActionCode: 'verify_codex_sessions',
      });
    }

    const traffic = host === 'openclaw' ? stateDb.openclawTraffic : events.stats.trafficByHost[host];

    hosts[host] = {
      hostKind: host,
      authorization: authorizations.get(host) ?? { consentDecision: 'unreadable', state: 'blocked', reasonCode: 'consent_unreadable' },
      hostEnabled: null,
      traffic,
      sections: { lastUserTurn, lastReply, checkpoints, confirmationFailures, pain, approvals, injections, selfReports, verifiableBehavior },
      breakpoints,
    };
  }

  const sources: SourceStatus[] = [
    stateDb.status === 'available'
      ? { id: 'state_db', state: 'available' }
      : { id: 'state_db', state: stateDb.status, reasonCode: stateDb.status === 'absent' ? 'state_db_absent' : 'state_db_unreadable', nextActionCode: stateDb.status === 'absent' ? 'initialize_workspace' : 'retry_or_check_state_store' },
    trajectoryDb.status === 'available'
      ? { id: 'trajectory_db', state: 'available' }
      : { id: 'trajectory_db', state: trajectoryDb.status, reasonCode: trajectoryDb.status === 'absent' ? 'trajectory_db_absent' : 'trajectory_db_unreadable', nextActionCode: trajectoryDb.status === 'absent' ? 'initialize_workspace' : 'retry_or_check_trajectory_store' },
    events.status === 'available'
      ? { id: 'event_logs', state: 'available', ...(events.stats.truncated ? { reasonCode: 'event_log_read_truncated' } : {}) }
      : { id: 'event_logs', state: events.status, reasonCode: events.status === 'absent' ? 'no_event_log' : 'event_log_unreadable', nextActionCode: 'check_host_ingestion' },
    consentLedgerOk
      ? { id: 'consent_ledger', state: 'available' }
      : { id: 'consent_ledger', state: 'unreadable', reasonCode: 'consent_unreadable', nextActionCode: 'retry_or_check_consent_ledger' },
  ];

  const degradationParts: string[] = [];
  for (const source of sources) {
    if (source.state !== 'available') degradationParts.push(source.reasonCode ?? source.id);
  }
  if (events.stats.truncated) degradationParts.push('event_log_read_truncated');
  if (stateDb.status === 'absent' && trajectoryDb.status === 'absent' && degradationParts.length > 0 && !degradationParts.includes('workspace_uninitialized')) {
    degradationParts.unshift('workspace_uninitialized');
  }

  return {
    schemaVersion: 'pd.principleUsage.v1',
    generatedAt,
    window: { days: PRINCIPLE_USAGE_WINDOW_DAYS, sinceIso, untilIso: generatedAt },
    workspace: { name: basename(workspaceDir) },
    sources,
    hosts,
    degraded: degradationParts.length > 0,
    ...(degradationParts.length > 0 ? { degradationReason: [...new Set(degradationParts)].join(';') } : {}),
    notes: [INJECTION_IS_NOT_BEHAVIOR_CHANGE_NOTE],
  };
}
