/**
 * Pain signal observability for Runtime v2 entry points.
 *
 * Design intent (PRI-453): This writer serves paths that do NOT have legacy
 * event-log writers — specifically `pd pain record` CLI,
 * `gate-block-helper.ts`, and `lifecycle.ts`. Hook paths that already write
 * via legacy `recordPainSignal` + `recordPainEvent` pass
 * `recordObservability: false` to avoid triple-write.
 *
 * `gate-block-helper.ts` has a legacy `recordGateBlock` call but no legacy
 * `recordPainSignal` or `recordPainEvent` for pain events — it relies on
 * this SDK writer for all pain observability (events_*.jsonl + evolution.jsonl
 * + trajectory.db with canonicalPainId).
 *
 * `pd pain record` does not have a WorkspaceContext, so it uses this small
 * core writer to avoid an observability gap. (PRI-770: the legacy
 * `evolution_tasks` queue tables this file used to mirror were retired — the
 * evolution.jsonl stream and trajectory.db pain_events write remain.)
 */
import type Database from 'better-sqlite3';
import { openCoreSqliteDatabase } from './store/sqlite-open.js';
import * as fs from 'fs';
import * as nodePath from 'path';
import type { PainDetectedData } from './pain-signal-bridge.js';
import { boundCorrectionEvidenceText } from './pain-signal-bridge.js';
import { sanitizeString } from './evidence-sanitizer.js';
import { DEFAULT_PAIN_SCORE } from './pain-severity.js';
import { applyTrajectorySchemaBase, convergeTrajectorySchemaVersion } from './trajectory-schema.js';
import { claimFirstWriterProvenance, invalidateSessionNoPainLabelsAfterPain } from './forward-evidence.js';
import { forwardObservationScopeAuthorized, inspectForwardObservationAuthorization } from './forward-observation-scope.js';

export interface PainSignalObservabilityResult {
  eventLogPath?: string;
  evolutionStreamPath?: string;
  trajectoryPainEventId?: number;
  warnings: string[];
}

export interface RecordPainSignalObservabilityOptions {
  workspaceDir: string;
  stateDir: string;
  data: PainDetectedData;
  /** PRI-406: Canonical pain identity to write into pain_events.canonical_pain_id. */
  canonicalPainId?: string;
  /** PRI-406: Runtime task ID to write into pain_events.runtime_task_id. */
  runtimeTaskId?: string;
}

function nowIso(): string {
  return new Date().toISOString();
}

function todayUtc(ts: string): string {
  return ts.slice(0, 10);
}

function severityFromScore(score: number): 'mild' | 'moderate' | 'severe' {
  if (score >= 70) return 'severe';
  if (score >= 40) return 'moderate';
  return 'mild';
}

function appendJsonLine(filePath: string, value: unknown): void {
  fs.mkdirSync(nodePath.dirname(filePath), { recursive: true });
  fs.appendFileSync(filePath, `${JSON.stringify(value)}\n`, 'utf8');
}

/**
 * PRI-750: shared event-JSONL line writer — same `events_<date>.jsonl` file and
 * entry shape as the OpenClaw EventLog, reused by the Codex host path (which
 * cannot import the plugin). Lives in this registered audit-observability seam;
 * best-effort — a failed write is not raised here, callers degrade (rc-9).
 */
export function appendEventLogLine(
  stateDir: string,
  entry: { ts: string; type: string; category: string; sessionId: string | undefined; data: unknown },
): void {
  const date = entry.ts.slice(0, 10);
  appendJsonLine(nodePath.join(stateDir, 'logs', `events_${date}.jsonl`), {
    ts: entry.ts,
    date,
    type: entry.type,
    category: entry.category,
    sessionId: entry.sessionId,
    data: entry.data,
  });
}

function getSessionsColumns(db: Database.Database): string[] {
  const cols = db.prepare('PRAGMA table_info(sessions)').all() as { name: string }[];
  return cols.map((c) => c.name);
}

/**
 * Ensure trajectory.db has the full canonical schema (tables + migrations +
 * indexes) by delegating to the single DDL authority (PRI-802).
 *
 * Views are intentionally NOT created on this path (Profile A): the Thinking
 * Activity analytics views were retired (2026-08-19) along with their writer,
 * and no reader needs them on the pain record path.
 *
 * PRI-1135: applyTrajectorySchemaBase ends with convergeTrajectorySchemaVersion, which
 * converges the schema_version ROW through the SAME single writer
 * (convergeTrajectorySchemaVersion) the plugin lifecycle uses. The old
 * "core never touches the version row" P1-A note was stale after PR #2332;
 * there is still only one implementation of the version-row write.
 */
function ensureTrajectorySchema(db: Database.Database): { tables: string[]; warnings: string[] } {
  return applyTrajectorySchemaBase(db);
}

interface TrajectoryRecordOptions {
  stateDir: string;
  data: Pick<PainDetectedData, 'source' | 'reason' | 'score' | 'sessionId' | 'correctionEvidence' | 'hostKind'>;
  timestamp: string;
  /** Native MCP display chronology stays anchored to the actual accepted Task. */
  canonicalCreatedAt?: string;
  workspaceDir?: string;
  /** PRI-406: Canonical pain identity to write into pain_events.canonical_pain_id. */
  canonicalPainId?: string;
  /** PRI-406: Runtime task ID to write into pain_events.runtime_task_id. */
  runtimeTaskId?: string;
}

function writeTrajectorySession(
  db: Database.Database,
  { sessionId, timestamp, preserveExisting = false }: { sessionId: string; timestamp: string; preserveExisting?: boolean },
): void {
  const keepOriginalSession = Number(preserveExisting);
  if (getSessionsColumns(db).includes('metadata_json')) {
    db.prepare(`
      INSERT INTO sessions (session_id, started_at, updated_at, metadata_json)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(session_id) DO UPDATE SET updated_at = excluded.updated_at WHERE ? = 0
    `).run(sessionId, timestamp, timestamp, JSON.stringify({ source: 'pd-runtime-v2' }), keepOriginalSession);
  } else {
    db.prepare(`
      INSERT INTO sessions (session_id, started_at, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(session_id) DO UPDATE SET updated_at = excluded.updated_at WHERE ? = 0
    `).run(sessionId, timestamp, timestamp, keepOriginalSession);
  }
}

function insertTrajectoryPainEvent(db: Database.Database, opts: TrajectoryRecordOptions): number {
  const { data, workspaceDir, timestamp, canonicalPainId, runtimeTaskId } = opts;
  const result = db.prepare(`
    INSERT INTO pain_events (
      session_id, source, score, reason, severity, origin, confidence, text, created_at,
      canonical_pain_id, runtime_task_id, host_kind
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    data.sessionId ?? 'cli',
    data.source,
    data.score ?? DEFAULT_PAIN_SCORE,
    sanitizeString(data.reason ?? '', workspaceDir),
    severityFromScore(data.score ?? DEFAULT_PAIN_SCORE),
    data.source === 'manual' ? 'user_manual' : 'system_infer',
    1,
    // Preserve the Owner's bounded verbatim correction when the original writer carries it.
    data.correctionEvidence
      ? boundCorrectionEvidenceText(data.correctionEvidence, workspaceDir).text
      : sanitizeString(data.reason ?? '', workspaceDir),
    opts.canonicalCreatedAt ?? timestamp,
    canonicalPainId ?? null,
    runtimeTaskId ?? null,
    data.hostKind ?? null,
  );
  return Number(result.lastInsertRowid);
}

/** PRI-640: id of the pain_events row (undefined when the dedup row could not be re-read); warnings carry host_kind conflict evidence. */
function recordTrajectoryPainEvent(opts: TrajectoryRecordOptions): { id?: number; warnings: string[] } {
  const { stateDir, data, timestamp, workspaceDir, canonicalPainId, runtimeTaskId } = opts;
  const dbPath = nodePath.join(stateDir, 'trajectory.db');
  if (!fs.existsSync(dbPath)) {
    throw new Error(`trajectory.db does not exist at ${dbPath}; nextAction=run pd runtime init --confirm --workspace <dir>`);
  }
  const db = openCoreSqliteDatabase(dbPath, { wal: false });
  try {
    ensureTrajectorySchema(db);

    const sessionId = data.sessionId ?? 'cli';
    writeTrajectorySession(db, { sessionId, timestamp });

    // Try INSERT; on UNIQUE constraint violation for canonical_pain_id, do UPDATE instead.
    // SQLite UPSERT (ON CONFLICT) does not support partial unique indexes, so we
    // handle the conflict manually.
    const warnings: string[] = [];
    try {
      return db.transaction(() => {
        const id = insertTrajectoryPainEvent(db, opts);
        if (typeof data.sessionId === 'string' && data.sessionId.trim().length > 0 && workspaceDir !== undefined && forwardObservationScopeAuthorized(workspaceDir, data.hostKind)) {
          claimFirstWriterProvenance(db, {
            hostKind: data.hostKind ?? 'unknown',
            sessionId,
            writerKind: 'pain_signal_observability_writer',
            evidenceTable: 'pain_events',
            evidenceRowid: id,
            sourceEventIdentity: { sessionId, canonicalPainId: canonicalPainId ?? null, runtimeTaskId: runtimeTaskId ?? null },
            writeTime: timestamp,
          });
          invalidateSessionNoPainLabelsAfterPain(db, {
            hostKind: data.hostKind ?? 'unknown',
            sessionId,
            observedAt: timestamp,
          });
        }
        return { id, warnings };
      })();
    } catch (insertErr: unknown) {
      // If UNIQUE constraint violation on canonical_pain_id, upsert manually
      if (
        canonicalPainId &&
        insertErr instanceof Error &&
        insertErr.message.includes('UNIQUE constraint failed') &&
        insertErr.message.includes('canonical_pain_id')
      ) {
        return db.transaction(() => {
          db.prepare(`
            UPDATE pain_events
            SET runtime_task_id = COALESCE(?, runtime_task_id),
                host_kind = COALESCE(host_kind, ?)
            WHERE canonical_pain_id = ?
          `).run(runtimeTaskId ?? null, data.hostKind ?? null, canonicalPainId);
          const rawRow = db.prepare('SELECT id, host_kind, session_id FROM pain_events WHERE canonical_pain_id = ?').get(canonicalPainId);
          // Runtime Contract #1/#2: validate DB row instead of `as` cast
          if (rawRow && typeof rawRow === 'object' && typeof Object.getOwnPropertyDescriptor(rawRow, 'id')?.value === 'number') {
            // PRI-640 §16: keep the first durable host attribution; never overwrite.
            // A differing re-attempt is surfaced as a bounded warning (rc-9-no-silent-fallback).
            const durableHostKind = Object.getOwnPropertyDescriptor(rawRow, 'host_kind')?.value;
            const durableSessionId = Object.getOwnPropertyDescriptor(rawRow, 'session_id')?.value;
            if (data.hostKind && typeof durableHostKind === 'string' && durableHostKind !== data.hostKind) {
              warnings.push(`host_kind_conflict:kept=${durableHostKind},rejected=${data.hostKind}`);
            }
            if (typeof durableSessionId === 'string' && durableSessionId.trim().length > 0 && workspaceDir !== undefined && forwardObservationScopeAuthorized(workspaceDir, typeof durableHostKind === 'string' ? durableHostKind : data.hostKind)) {
              invalidateSessionNoPainLabelsAfterPain(db, {
                hostKind: typeof durableHostKind === 'string' ? durableHostKind : data.hostKind ?? 'unknown',
                sessionId: durableSessionId,
                observedAt: timestamp,
              });
            }
            return { id: (rawRow as { id: number }).id, warnings };
          }
          return { id: undefined, warnings };
        }).immediate();
      }
      throw insertErr;
    }
  } finally {
    db.close();
  }
}

/**
 * Insert-only display projection of a proven accepted Codex MCP Task. This is
 * NOT another pain admission, append-only audit event or forward observation.
 * It uses the original Task timestamp, never the time of a retry.
 */
export function restoreOriginalMcpPainProjection(input: {
  readonly workspaceDir: string;
  readonly painId: string;
  readonly taskId: string;
  readonly reason: string;
  readonly sessionId: string | null;
  readonly createdAt: string;
  readonly isCurrent: () => boolean;
}): 'present' | 'restored' | 'conflict' | 'deferred' {
  try {
    if (!input.isCurrent()) return 'deferred';
    const stateDir = nodePath.join(input.workspaceDir, '.state');
    const dbPath = nodePath.join(stateDir, 'trajectory.db');
    const dbStat = fs.lstatSync(dbPath);
    if (!fs.lstatSync(stateDir).isDirectory() || !dbStat.isFile() || dbStat.nlink !== 1) return 'deferred';
    const db = openCoreSqliteDatabase(dbPath, { fileMustExist: true, busyTimeoutMs: 250, wal: false });
    try {
      return db.transaction((): 'present' | 'restored' | 'conflict' | 'deferred' => {
        if (!input.isCurrent()) return 'deferred';
        // Check the existing baseline without schema initialization or implicit repair.
        convergeTrajectorySchemaVersion(db);
        const existing: unknown = db.prepare(
          'SELECT runtime_task_id, source, host_kind, session_id, reason, text, created_at FROM pain_events WHERE canonical_pain_id = ?',
        ).get(input.painId);
        if (existing !== undefined) {
          const originalDisplay = sanitizeString(input.reason, input.workspaceDir);
          return typeof existing === 'object' && existing !== null
            && Reflect.get(existing, 'runtime_task_id') === input.taskId
            && Reflect.get(existing, 'source') === 'mcp_agent_assisted'
            && Reflect.get(existing, 'host_kind') === 'codex'
            && Reflect.get(existing, 'session_id') === (input.sessionId ?? 'cli')
            && Reflect.get(existing, 'reason') === originalDisplay
            && Reflect.get(existing, 'text') === originalDisplay
            && Reflect.get(existing, 'created_at') === input.createdAt ? 'present' : 'conflict';
        }
        // The normal writer also claims first-writer provenance for an explicit
        // forward pilot. Do not preempt that broader writer from this repair path,
        // while keeping single-owner local default workspaces restorable.
        if (input.sessionId !== null) {
          const auth = inspectForwardObservationAuthorization(input.workspaceDir, 'codex');
          if (auth.ok && (auth.mode === 'real_pilot' || auth.mode === 'synthetic_fixture')) return 'deferred';
        }
        writeTrajectorySession(db, {
          sessionId: input.sessionId ?? 'cli', timestamp: input.createdAt, preserveExisting: true,
        });
        insertTrajectoryPainEvent(db, {
          workspaceDir: input.workspaceDir, stateDir, timestamp: input.createdAt,
          canonicalPainId: input.painId, runtimeTaskId: input.taskId,
          data: {
            source: 'mcp_agent_assisted', hostKind: 'codex', reason: input.reason,
            ...(input.sessionId === null ? {} : { sessionId: input.sessionId }),
          },
        });
        if (!input.isCurrent()) throw new Error('native_projection_authority_changed');
        return 'restored';
      }).immediate();
    } finally {
      db.close();
    }
  } catch {
    return 'deferred';
  }
}

function writePainSignalObservability(
  opts: RecordPainSignalObservabilityOptions,
  canonicalCreatedAt?: string,
): PainSignalObservabilityResult {
  const timestamp = nowIso();
  const warnings: string[] = [];
  const score = opts.data.score ?? DEFAULT_PAIN_SCORE;
  const sessionId = opts.data.sessionId ?? 'cli';
  const date = todayUtc(timestamp);

  const result: PainSignalObservabilityResult = { warnings };

  try {
    const eventLogPath = nodePath.join(opts.stateDir, 'logs', `events_${date}.jsonl`);
    appendJsonLine(eventLogPath, {
      ts: timestamp,
      date,
      type: 'pain_signal',
      category: 'detected',
      sessionId,
      workspaceDir: opts.workspaceDir,
      data: {
        eventId: opts.data.painId,
        score,
        source: opts.data.source,
        reason: sanitizeString(opts.data.reason ?? '', opts.workspaceDir),
        severity: severityFromScore(score),
        origin: opts.data.source === 'manual' ? 'user_manual' : 'system_infer',
      },
    });
    result.eventLogPath = eventLogPath;
  } catch (err) {
    warnings.push(`event log write failed: ${err instanceof Error ? err.message : String(err)}`);
  }

  try {
    const evolutionStreamPath = nodePath.join(opts.workspaceDir, 'memory', 'evolution.jsonl');
    // Sanitize: store only safe bounded fields, not the full PainDetectedData
    const sanitizedData = {
      painId: opts.data.painId,
      painType: opts.data.painType,
      source: opts.data.source,
      reason: sanitizeString(opts.data.reason ?? '', opts.workspaceDir),
      score: opts.data.score,
      sessionId: opts.data.sessionId,
      provenance: opts.data.provenance,
      evidenceCount: opts.data.evidence?.length ?? 0,
    };
    appendJsonLine(evolutionStreamPath, {
      ts: timestamp,
      type: 'pain_detected',
      data: sanitizedData,
    });
    result.evolutionStreamPath = evolutionStreamPath;
  } catch (err) {
    warnings.push(`evolution stream write failed: ${err instanceof Error ? err.message : String(err)}`);
  }

  try {
    const trajectory = recordTrajectoryPainEvent({
      stateDir: opts.stateDir, data: opts.data, timestamp, workspaceDir: opts.workspaceDir,
      canonicalCreatedAt, canonicalPainId: opts.canonicalPainId, runtimeTaskId: opts.runtimeTaskId,
    });
    result.trajectoryPainEventId = trajectory.id;
    warnings.push(...trajectory.warnings);
  } catch (err) {
    warnings.push(`trajectory pain_events write failed: ${err instanceof Error ? err.message : String(err)}`);
  }

  return result;
}

/**
 * Record observability for a Runtime v2 pain signal without reviving the legacy
 * `evolution_tasks` queue. Best-effort: failures are returned as warnings so
 * diagnosis can still proceed.
 */
export function recordPainSignalObservability(
  opts: RecordPainSignalObservabilityOptions,
): PainSignalObservabilityResult {
  return writePainSignalObservability(opts);
}

/** Native MCP uses the persisted Task time for its recoverable canonical row, never for append-only audit events. */
export function recordAcceptedMcpPainObservability(
  opts: RecordPainSignalObservabilityOptions,
  taskCreatedAt: string,
): PainSignalObservabilityResult {
  return writePainSignalObservability(opts, taskCreatedAt);
}
