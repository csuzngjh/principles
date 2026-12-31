import fs from 'node:fs';
import path from 'node:path';
import { isPromptInjectionTargetHost } from './prompt-injection-projection.js';
import { canonicalizeWorkspacePath } from './product-telemetry/workspace-scope.js';

/**
 * PD_PROMPT_CAPACITY_V1 Phase C / AC-12: read-model over the EXISTING
 * injection-event JSONL (`<stateDir>/logs/events_<date>.jsonl`, written by the
 * OpenClaw EventLog and the Codex shared path via appendEventLogLine).
 *
 * Honesty rules this model enforces (SPEC §6):
 * - NO logs ≠ zero injections: an activation with no events is simply absent
 *   from `rows`; the caller reports "unknown", never "0 proven injections".
 * - Duplicate lines (identical serialized payloads — rollover/replay) count
 *   once; the dedupe count is reported, not hidden.
 * - Statistics never mix entities: rows are keyed by (workspaceDir,
 *   activationId); the same runId across different workspaces/sessions stays
 *   separate.
 * - Old events missing identity fields (runId) still count as injection FACTS
 *   but flag `runIdComplete` false — the numbers degrade to "known counts,
 *   incomplete binding", never to zero.
 * - Model self-report (principle_applications kind self_reported) is a
 *   separate signal and is deliberately NOT read here: self-report ≠
 *   compliance.
 *
 * Untrusted input discipline: every line is parsed as `unknown` and narrowed
 * with typeof guards (rc-1..rc-5); structurally invalid lines are counted in
 * `parseFailures` and skipped loudly, never guessed (rc-3).
 */

export interface InjectionEvidenceRow {
  workspaceDir: string;
  activationId: string;
  hostKind: 'openclaw' | 'codex' | 'workbuddy' | 'unknown';
  hostIdentityComplete: boolean;
  eventIdentityComplete: boolean;
  /** Deduplicated injection facts: this activation appeared in the injected set. */
  provenInjections: number;
  /** Raw matching events before dedupe. */
  rawEventCount: number;
  duplicateEventsDeduped: number;
  sessions: string[];
  runIds: string[];
  /** False when any counted event lacked runId (old events / hosts without turn ids). */
  runIdComplete: boolean;
  lastEventAt: string | null;
}

export interface InjectionEventEvidenceReport {
  filesRead: string[];
  lines: number;
  parseFailures: number;
  rows: InjectionEvidenceRow[];
  note: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

export function readInjectionEventEvidence(input: { stateDir: string }): InjectionEventEvidenceReport {
  const logsRoot = path.resolve(input.stateDir, 'logs');
  const filesRead: string[] = [];
  if (!fs.existsSync(logsRoot)) {
    return {
      filesRead,
      lines: 0,
      parseFailures: 0,
      rows: [],
      note: 'no_logs: the injection-event log directory does not exist — injection/coverage numbers are UNKNOWN, not zero',
    };
  }
  const files = fs.readdirSync(logsRoot)
    .filter((name) => name.startsWith('events_') && name.endsWith('.jsonl'))
    .sort();
  let lines = 0;
  let parseFailures = 0;
  // Rows are separated by workspace, host, and activation. Old hostless events
  // remain in an explicit unknown bucket and cannot merge with either host.
  const rows = new Map<string, InjectionEvidenceRow & { seen: Set<string> }>();
  for (const name of files) {
    // Containment guard: only bare event filenames inside the resolved logs
    // root are ever read — a crafted name cannot escape the directory.
    const filePath = path.resolve(logsRoot, name);
    if (!filePath.startsWith(logsRoot + path.sep) || path.basename(name) !== name) continue;
    filesRead.push(filePath);
    const raw = fs.readFileSync(filePath, 'utf8');
    for (const line of raw.split('\n')) {
      if (line.trim().length === 0) continue;
      lines += 1;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        parseFailures += 1;
        continue;
      }
      if (!isRecord(parsed)) {
        parseFailures += 1;
        continue;
      }
      if (nonEmptyString(parsed.type) !== 'runtime_v2_prompt_activations_injected') continue;
      const ts = nonEmptyString(parsed.ts) ?? null;
      const {data} = parsed;
      if (!isRecord(data)) {
        parseFailures += 1;
        continue;
      }
      const workspaceDir = nonEmptyString(data.workspaceDir);
      const sessionId = nonEmptyString(data.sessionId) ?? nonEmptyString(parsed.sessionId);
      const runId = nonEmptyString(data.runId);
      const eventId = nonEmptyString(data.eventId);
      const rawHostKind = data.hostKind;
      // Known-host membership comes from the roster predicate (review R1: the
      // hand-typed openclaw|codex check classified real WorkBuddy injection
      // events as the unknown bucket, contradicting this row's own type).
      const hostKind = isPromptInjectionTargetHost(rawHostKind) ? rawHostKind : 'unknown';
      const {activationIds} = data;
      if (workspaceDir === undefined || sessionId === undefined || !Array.isArray(activationIds)
        || !activationIds.every((id): id is string => typeof id === 'string')) {
        // rc-3/rc-4: identity binding incomplete → loud skip, never a guess.
        parseFailures += 1;
        continue;
      }
      const dedupeKey = eventId !== undefined
        ? JSON.stringify(['event', hostKind, eventId])
        : JSON.stringify(['legacy', hostKind, workspaceDir, sessionId, runId ?? null, ts, activationIds.join(','), data.injectedCharCount, data.selectionPolicy ?? null, data.rotationStartIndex ?? null]);
      for (const activationId of activationIds) {
        const rowKey = JSON.stringify([workspaceDir, hostKind, activationId]);
        let row = rows.get(rowKey);
        if (row === undefined) {
          row = {
            workspaceDir,
            activationId,
            hostKind,
            hostIdentityComplete: hostKind !== 'unknown',
            eventIdentityComplete: true,
            provenInjections: 0,
            rawEventCount: 0,
            duplicateEventsDeduped: 0,
            sessions: [],
            runIds: [],
            runIdComplete: true,
            lastEventAt: null,
            seen: new Set<string>(),
          };
          rows.set(rowKey, row);
        }
        row.rawEventCount += 1;
        if (hostKind === 'unknown') row.hostIdentityComplete = false;
        if (eventId === undefined) row.eventIdentityComplete = false;
        if (!row.seen.has(dedupeKey)) {
          row.seen.add(dedupeKey);
          row.provenInjections += 1;
          if (!row.sessions.includes(sessionId)) row.sessions.push(sessionId);
          if (runId !== undefined && !row.runIds.includes(runId)) row.runIds.push(runId);
          if (ts !== null && (row.lastEventAt === null || ts > row.lastEventAt)) row.lastEventAt = ts;
        } else {
          row.duplicateEventsDeduped += 1;
        }
        if (runId === undefined) row.runIdComplete = false;
      }
    }
  }
  return {
    filesRead,
    lines,
    parseFailures,
    rows: [...rows.values()].map((row) => ({
      workspaceDir: row.workspaceDir,
      activationId: row.activationId,
      hostKind: row.hostKind,
      hostIdentityComplete: row.hostIdentityComplete,
      eventIdentityComplete: row.eventIdentityComplete,
      provenInjections: row.provenInjections,
      rawEventCount: row.rawEventCount,
      duplicateEventsDeduped: row.duplicateEventsDeduped,
      sessions: row.sessions,
      runIds: row.runIds,
      runIdComplete: row.runIdComplete,
      lastEventAt: row.lastEventAt,
    })),
    note: 'absence from rows means UNKNOWN (no logs), never zero; self-report is a separate signal and is not compliance evidence; rows never merge workspaces',
  };
}

/**
 * One Adaptive Activation turn, as recorded on the SAME injection event that
 * carries the final assembly. `appendedActivationId` is the assembly fact
 * (present only when the id reached `activationIds`), never a model-selection
 * claim; `scored` states whether a scoring request actually left the process.
 */
export interface AdaptiveInjectionRecord {
  ts: string | null;
  runId: string | null;
  sessionId: string;
  resultCode: string;
  scored: boolean;
  appendedActivationId: string | null;
  activationIds: string[];
}

export interface AdaptiveInjectionRecordsReport {
  filesRead: string[];
  lines: number;
  parseFailures: number;
  /** Newest first. Absence means "no Adaptive fact was recorded", not "no append". */
  records: AdaptiveInjectionRecord[];
}

/**
 * Read-model for the Console's "what happened last time" card. Reads only the
 * bounded `adaptive` fact already present on injection events (ids + codes),
 * and never re-derives it from model output. Old events without the field are
 * simply absent — there is no back-fill and no guess (rc-9).
 */
export function readAdaptiveInjectionRecords(input: {
  stateDir: string;
  workspaceDir?: string;
  hostKind?: 'openclaw' | 'codex' | 'workbuddy';
  limit?: number;
}): AdaptiveInjectionRecordsReport {
  const logsRoot = path.resolve(input.stateDir, 'logs');
  const filesRead: string[] = [];
  const limit = Math.max(1, Math.min(input.limit ?? 20, 100));
  if (!fs.existsSync(logsRoot)) {
    return {filesRead, lines: 0, parseFailures: 0, records: []};
  }
  const files = fs.readdirSync(logsRoot)
    .filter((name) => name.startsWith('events_') && name.endsWith('.jsonl'))
    .sort();
  let lines = 0;
  let parseFailures = 0;
  const records: AdaptiveInjectionRecord[] = [];
  for (const name of files) {
    const filePath = path.resolve(logsRoot, name);
    if (!filePath.startsWith(logsRoot + path.sep) || path.basename(name) !== name) continue;
    filesRead.push(filePath);
    const raw = fs.readFileSync(filePath, 'utf8');
    for (const line of raw.split('\n')) {
      if (line.trim().length === 0) continue;
      lines += 1;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        parseFailures += 1;
        continue;
      }
      if (!isRecord(parsed)) {
        parseFailures += 1;
        continue;
      }
      if (nonEmptyString(parsed.type) !== 'runtime_v2_prompt_activations_injected') continue;
      const {data} = parsed;
      if (!isRecord(data)) {
        parseFailures += 1;
        continue;
      }
      const {adaptive} = data;
      // No Adaptive fact on this event = this turn did not run Adaptive (or
      // predates it). Not a parse failure: nothing was recorded.
      if (adaptive === undefined) continue;
      if (!isRecord(adaptive)) {
        parseFailures += 1;
        continue;
      }
      const resultCode = nonEmptyString(adaptive.resultCode);
      const sessionId = nonEmptyString(data.sessionId) ?? nonEmptyString(parsed.sessionId);
      const workspaceDir = nonEmptyString(data.workspaceDir);
      const {activationIds} = data;
      if (resultCode === undefined || sessionId === undefined || workspaceDir === undefined
        || typeof adaptive.scored !== 'boolean' || !Array.isArray(activationIds)
        || !activationIds.every((id): id is string => typeof id === 'string')) {
        // rc-3/rc-4: a malformed Adaptive fact is skipped loudly, never guessed.
        parseFailures += 1;
        continue;
      }
      if (input.workspaceDir !== undefined && workspaceDir !== input.workspaceDir) continue;
      const rawHostKind = data.hostKind;
      const hostKind = isPromptInjectionTargetHost(rawHostKind) ? rawHostKind : 'unknown';
      if (input.hostKind !== undefined && hostKind !== input.hostKind) continue;
      records.push({
        ts: nonEmptyString(parsed.ts) ?? null,
        runId: nonEmptyString(data.runId) ?? null,
        sessionId,
        resultCode,
        scored: adaptive.scored,
        appendedActivationId: nonEmptyString(adaptive.appendedActivationId) ?? null,
        activationIds,
      });
    }
  }
  records.sort((a, b) => {
    if (a.ts === b.ts) return 0;
    if (a.ts === null) return 1;
    if (b.ts === null) return -1;
    return a.ts < b.ts ? 1 : -1;
  });
  return {filesRead, lines, parseFailures, records: records.slice(0, limit)};
}

// ── Event-level INTENT injection read model (SPEC-PD-INTENT-ACTIVATION-V2-001 §4.6) ──

export type IntentInjectionEvidenceStatus = 'available' | 'no_logs' | 'degraded';

export interface IntentInjectionEvidenceReport {
  readonly status: IntentInjectionEvidenceStatus;
  readonly windowDays: number;
  readonly injectionsTotal: number;
  readonly injectionsByHost: {
    readonly openclaw: number;
    readonly codex: number;
    readonly workbuddy: number;
  };
  readonly observedHosts: readonly ('openclaw' | 'codex' | 'workbuddy')[];
  readonly filesRead: readonly string[];
  readonly omittedFiles: readonly string[];
  readonly parseFailures: number;
}

const DEFAULT_INTENT_EVIDENCE_MAX_FILE_BYTES = 16 * 1024 * 1024;
const EVENT_DATE_FILENAME_RE = /^events_(\d{4}-\d{2}-\d{2})\.jsonl$/;
const INTENT_HOST_ORDER: readonly ('openclaw' | 'codex' | 'workbuddy')[] = ['openclaw', 'codex', 'workbuddy'];

function utcDateKey(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/**
 * Event-level 7-day read model counting `data.intentInjected === true` across
 * `runtime_v2_prompt_activations_injected` events for a single workspace.
 * Independent of `activationIds.length` so zero-principle workspaces still
 * report real intent injections honestly (NO logs ≠ 0 injections).
 */
export function readIntentInjectionEvidence(input: {
  readonly stateDir: string;
  readonly workspaceDir: string;
  readonly windowDays?: number;
  readonly now?: Date;
  readonly maxFileBytes?: number;
}): IntentInjectionEvidenceReport {
  const windowDays = Math.max(1, Math.trunc(input.windowDays ?? 7));
  const nowMs = (input.now ?? new Date()).getTime();
  const cutoffMs = nowMs - windowDays * 86_400_000;
  const maxFileBytes = Math.max(1024, Math.trunc(input.maxFileBytes ?? DEFAULT_INTENT_EVIDENCE_MAX_FILE_BYTES));
  const logsRoot = path.resolve(input.stateDir, 'logs');

  const emptyCounts = { openclaw: 0, codex: 0, workbuddy: 0 };
  if (!fs.existsSync(logsRoot)) {
    return {
      status: 'no_logs',
      windowDays,
      injectionsTotal: 0,
      injectionsByHost: emptyCounts,
      observedHosts: [],
      filesRead: [],
      omittedFiles: [],
      parseFailures: 0,
    };
  }

  const allowedDateKeys = new Set<string>();
  for (let dayOffset = 0; dayOffset <= windowDays + 1; dayOffset += 1) {
    allowedDateKeys.add(utcDateKey(nowMs - dayOffset * 86_400_000));
  }

  let allNames: string[];
  try {
    allNames = fs.readdirSync(logsRoot)
      .filter((name) => name.startsWith('events_') && name.endsWith('.jsonl'))
      .sort();
  } catch {
    return {
      status: 'degraded',
      windowDays,
      injectionsTotal: 0,
      injectionsByHost: emptyCounts,
      observedHosts: [],
      filesRead: [],
      omittedFiles: [],
      parseFailures: 0,
    };
  }

  const targetWorkspaceKey = canonicalizeWorkspacePath(input.workspaceDir);
  const filesRead: string[] = [];
  const omittedFiles: string[] = [];
  const counts = { openclaw: 0, codex: 0, workbuddy: 0 };
  const seen = new Set<string>();
  let parseFailures = 0;
  let degraded = false;

  for (const name of allNames) {
    const dateMatch = EVENT_DATE_FILENAME_RE.exec(name);
    if (dateMatch && dateMatch[1] !== undefined && !allowedDateKeys.has(dateMatch[1])) {
      continue;
    }
    const filePath = path.resolve(logsRoot, name);
    if (!filePath.startsWith(logsRoot + path.sep) || path.basename(name) !== name) {
      continue;
    }
    let stat: fs.Stats;
    try {
      stat = fs.statSync(filePath);
    } catch {
      omittedFiles.push(filePath);
      degraded = true;
      continue;
    }
    if (stat.size > maxFileBytes) {
      omittedFiles.push(filePath);
      degraded = true;
      continue;
    }
    let raw: string;
    try {
      raw = fs.readFileSync(filePath, 'utf8');
    } catch {
      omittedFiles.push(filePath);
      degraded = true;
      continue;
    }
    filesRead.push(filePath);
    for (const line of raw.split('\n')) {
      if (line.trim().length === 0) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        parseFailures += 1;
        degraded = true;
        continue;
      }
      if (!isRecord(parsed)) {
        parseFailures += 1;
        degraded = true;
        continue;
      }
      if (nonEmptyString(parsed.type) !== 'runtime_v2_prompt_activations_injected') continue;
      const tsStr = nonEmptyString(parsed.ts);
      if (tsStr === undefined) continue;
      const tsMs = Date.parse(tsStr);
      if (!Number.isFinite(tsMs) || tsMs < cutoffMs) continue;
      const { data } = parsed;
      if (!isRecord(data)) {
        parseFailures += 1;
        degraded = true;
        continue;
      }
      if (data.intentInjected !== true) continue;
      const eventWorkspace = nonEmptyString(data.workspaceDir);
      if (eventWorkspace === undefined || canonicalizeWorkspacePath(eventWorkspace) !== targetWorkspaceKey) {
        continue;
      }
      const rawHost = data.hostKind;
      if (!isPromptInjectionTargetHost(rawHost)) continue;
      const eventId = nonEmptyString(data.eventId);
      const sessionId = nonEmptyString(data.sessionId) ?? nonEmptyString(parsed.sessionId) ?? '';
      const runId = nonEmptyString(data.runId) ?? null;
      const docHash = nonEmptyString(data.intentDocHash) ?? null;
      const dedupeKey = eventId !== undefined
        ? JSON.stringify(['intent_event', rawHost, eventId])
        : JSON.stringify(['intent_legacy', rawHost, targetWorkspaceKey, sessionId, runId, tsStr, docHash]);
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      counts[rawHost] += 1;
    }
  }

  const observedHosts = INTENT_HOST_ORDER.filter((host) => counts[host] > 0);
  const injectionsTotal = counts.openclaw + counts.codex + counts.workbuddy;
  const hasAnyLogs = filesRead.length > 0 || omittedFiles.length > 0;
  return {
    status: !hasAnyLogs ? 'no_logs' : (degraded ? 'degraded' : 'available'),
    windowDays,
    injectionsTotal,
    injectionsByHost: counts,
    observedHosts,
    filesRead,
    omittedFiles,
    parseFailures,
  };
}
