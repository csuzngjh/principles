/**
 * Per-workspace execution observability for `pd service status` — a minimal,
 * read-only projection over facts the runtime ALREADY persists in
 * `<workspace>/.pd/state.db` (`tasks` + `runs`). It answers the Owner's
 * backlog/execution questions without any new database, scheduler, config,
 * or scheduling/lease/retry behavior change.
 *
 * Honesty contract (rc-9 / ERR-182 lineage — every clause is its own witness):
 *   - scope is the six internalization runner kinds ONLY, labeled on the
 *     document itself; no other task kind is silently folded in or dropped
 *     without a label;
 *   - `statusPendingCount` is a STATUS witness (rows whose status column is
 *     'pending'), never proof that a task is dependency-ready or otherwise
 *     eligible to execute; queue.readiness is the separate exact witness
 *     derived through the production InternalizationQueueReadModel;
 *   - `retryWait*` is backoff evidence, NOT failure evidence — a retry_wait
 *     task is recovering after a transient failure, not dead;
 *   - `leasedCount` is a lease-status witness, NOT successful execution —
 *     leased work can still fail, time out, or be swept;
 *   - an empty queue is an EMPTY QUEUE, never a "backlog" — zero is a true
 *     count read from the store, and it is only reported when the store was
 *     actually read;
 *   - a missing/unreadable/corrupt state.db degrades to `unavailable` with a
 *     structured reason + nextAction — counts are NEVER fabricated as zero;
 *   - skip semantics are not persisted in run facts, so nothing about skips
 *     is reported (rather than fabricated);
 *   - no task ids, no payloads, no error text, no prompt/conversation
 *     content — counts, timestamps, durations and task kinds only.
 *
 * The module is split in two on purpose (P5 verification seam):
 *   - `projectExecutionObservability` — the pure projection, unit-testable
 *     without SQLite;
 *   - `readWorkspaceExecutionObservability` — the bounded readonly store
 *     reader that gathers exactly the rows the projection needs through the
 *     PRODUCTION readers (SqliteTaskStore/SqliteRunStore plus the existing
 *     InternalizationQueueReadModel), never raw SQL.
 */
import * as fs from 'node:fs';
import {
  SqliteConnection,
  SqliteTaskStore,
  SqliteRunStore,
  isPeerRunnerKind,
  isRetryWaitBackoffElapsed,
  PEER_RUNNER_KINDS,
  createInternalizationQueueReadModel,
} from '@principles/core/runtime';
import { resolveStateDbPath } from '@principles/core/runtime/storage-paths';
import { bounded } from '../workspace-discovery.js';
import { loadPdConfig, computeFlagsFromLoadResult } from '../../pd-config-loader.js';

// ── Constants (bounded reads — the status command is operator-initiated, no
//    background scans, no timers) ──

export const EXECUTION_OBSERVABILITY_WINDOW_HOURS = 24;
/** Mirrors the store method's own default ceiling; newest-first windowing. */
export const EXECUTION_OBSERVABILITY_RUN_SAMPLE_LIMIT = 2000;
/** leased rows are transient and few in practice; the cap only guards pathology. */
export const EXECUTION_OBSERVABILITY_LEASED_SCAN_LIMIT = 500;
/** retry_wait rows are transient; the cap only guards pathology. */
export const EXECUTION_OBSERVABILITY_RETRY_WAIT_SCAN_LIMIT = 2000;
/** A contended store degrades fast instead of stalling the status read. */
export const EXECUTION_OBSERVABILITY_BUSY_TIMEOUT_MS = 1000;

// ── Document types (the additive service-status section) ──

export type ExecutionObservabilityScope = 'internalization_runner_tasks';

export interface ExecutionObservabilityOldestWaiting {
  readonly status: 'pending' | 'retry_wait';
  readonly taskKind: string;
  readonly createdAt: string;
  /** Milliseconds between createdAt and the read time; null when createdAt does not parse. */
  readonly ageMs: number | null;
}

export interface ExecutionObservabilityReadiness {
  /** False when the exact queue read model itself could not be evaluated. */
  readonly available: boolean;
  readonly reason?: string;
  /** Exact actionable readiness from InternalizationQueueReadModel; null when unavailable. */
  readonly readyCount: number | null;
  readonly oldestReadyAgeMs: number | null;
  readonly oldestReadyTaskKind: string | null;
  readonly blockedCount: number;
  readonly dependencyFailedCount: number;
  readonly retryWaitPendingCount: number;
  readonly leaseConflictCount: number;
  readonly unresolvableCount: number;
  readonly invalidMetadataCount: number;
  readonly suppressedCount: number;
  readonly noReadyReason: string | null;
}

export interface ExecutionObservabilityQueue {
  /**
   * Rows with status='pending' among the runner kinds (exact SQL COUNT).
   * STATUS WITNESS ONLY — not proof of eligibility/actionability.
   */
  readonly statusPendingCount: number;
  /** Rows with status='retry_wait' among the runner kinds (exact SQL COUNT). */
  readonly retryWaitCount: number;
  /**
   * Scan-derived split of retry_wait by the backoff witness (leaseExpiresAt):
   * `due` = backoff elapsed per the production rule isRetryWaitBackoffElapsed
   * (a missing/unparseable deadline reads as elapsed — the same rule the
   * lease acquisition path applies); `inBackoff` = deadline still ahead.
   * Lower bounds when retryWaitScanReachedLimit is true.
   */
  readonly retryWaitDueCount: number;
  readonly retryWaitInBackoffCount: number;
  readonly retryWaitScanReachedLimit: boolean;
  /** Rows with status='leased' among the runner kinds (scan-derived). */
  readonly leasedCount: number;
  /**
   * Leased rows whose leaseExpiresAt parses and is already at/past the read
   * time — the same witness the pipeline-health model uses. These are lease
   * rows the recovery sweep has not reclaimed yet, NOT failed executions.
   */
  readonly expiredActiveLeaseCount: number;
  readonly leasedScanReachedLimit: boolean;
  /** Rows with status='failed' among the runner kinds (exact SQL COUNT). */
  readonly failedCount: number;
  /** Rows with status='needs_human_review' among the runner kinds (exact SQL COUNT). */
  readonly needsHumanReviewCount: number;
  /** Oldest waiting task across pending/retry_wait by creation time, or null when none wait. */
  readonly oldestWaiting: ExecutionObservabilityOldestWaiting | null;
  /** Exact actionable readiness — distinct from raw status counts above. */
  readonly readiness: ExecutionObservabilityReadiness;
}

export interface ExecutionObservabilityDuration {
  readonly sampleCount: number;
  readonly p50Ms: number | null;
  readonly p95Ms: number | null;
  readonly maxMs: number | null;
}

export interface ExecutionObservabilityRunner {
  readonly taskKind: string;
  /** Runs of this kind started inside the window. */
  readonly sampleCount: number;
  /** executionStatus === 'succeeded' exactly. */
  readonly succeededCount: number;
  /** executionStatus === 'failed' exactly (timed_out/cancelled are NOT folded in). */
  readonly failedCount: number;
  /**
   * Durations of samples with a usable startedAt→endedAt pair
   * (nearest-rank percentiles). durationMs.sampleCount < sampleCount is
   * visible evidence that some runs are still active or lack usable
   * timestamps — the gap is data, never silently dropped.
   */
  readonly durationMs: ExecutionObservabilityDuration;
}

export interface ExecutionObservabilityRuns {
  readonly windowHours: number;
  readonly sinceIso: string;
  readonly sampleLimit: number;
  /**
   * True when the raw window query hit its LIMIT — the OLDER part of the
   * window may be missing, so window counts are lower bounds. The raw query
   * spans all task kinds; non-runner samples also consume the budget.
   */
  readonly windowSampleCapHit: boolean;
  /** Runner-kind runs started inside the window (an attempt that actually started). */
  readonly attemptedCount: number;
  /** executionStatus === 'succeeded' exactly. */
  readonly succeededCount: number;
  /** executionStatus === 'failed' exactly — see countsByExecutionStatus for the rest. */
  readonly failedCount: number;
  /** Verbatim per-executionStatus counts over runner-kind samples — no interpretation. */
  readonly countsByExecutionStatus: Readonly<Record<string, number>>;
  /** executionStatus 'running' or 'queued' — started but not terminally recorded. */
  readonly activeRunCount: number;
  readonly runners: readonly ExecutionObservabilityRunner[];
  /**
   * The runner kind with the highest single-run duration in the window
   * (measurement explicit: max_duration_ms). Null when no runner produced a
   * usable duration sample.
   */
  readonly slowestRunner: {
    readonly taskKind: string;
    readonly measurement: 'max_duration_ms';
    readonly durationMs: number;
  } | null;
}

export interface WorkspaceExecutionObservabilityOk {
  readonly state: 'ok';
  readonly scope: ExecutionObservabilityScope;
  readonly runnerKinds: readonly string[];
  readonly generatedAt: string;
  readonly queue: ExecutionObservabilityQueue;
  readonly runs: ExecutionObservabilityRuns;
  /** Stable semantic caveats — the strict-readings contract, carried on the document itself. */
  readonly notes: readonly string[];
}

export interface WorkspaceExecutionObservabilityUnavailable {
  readonly state: 'unavailable';
  readonly scope: ExecutionObservabilityScope;
  readonly reason: 'state_db_missing' | 'state_db_unreadable' | 'state_db_corrupt';
  /** Bounded, control-character-free detail (never payload/content-bearing). */
  readonly detail: string;
  readonly nextAction: string;
  readonly generatedAt: string;
}

export type WorkspaceExecutionObservability =
  | WorkspaceExecutionObservabilityOk
  | WorkspaceExecutionObservabilityUnavailable;

// ── Projection input types (narrow structural shapes — the real store
//    records satisfy them, tests can fabricate them) ──

export interface ObservabilityTaskRow {
  readonly taskKind: string;
  readonly createdAt: string;
  readonly leaseExpiresAt?: string;
}

export interface ObservabilityRunRow {
  readonly taskKind: string;
  readonly startedAt: string;
  readonly endedAt: string | null;
  readonly executionStatus: string;
}

export interface ExecutionObservabilityAggregate {
  readonly pendingCount: number;
  readonly oldestPendingCreatedAt: string | null;
  readonly oldestPendingTaskKind: string | null;
  readonly failedCount: number;
  readonly needsHumanReviewCount: number;
  readonly retryWaitCount: number;
}

export interface ExecutionObservabilityProjectionInput {
  readonly nowMs: number;
  readonly windowHours: number;
  readonly aggregate: ExecutionObservabilityAggregate;
  /** Scanned rows with status='leased' (any kind — the projection filters). */
  readonly leasedTasks: readonly ObservabilityTaskRow[];
  /** Scanned rows with status='retry_wait' (any kind — the projection filters). */
  readonly retryWaitTasks: readonly ObservabilityTaskRow[];
  readonly leasedScanReachedLimit: boolean;
  readonly retryWaitScanReachedLimit: boolean;
  /** Windowed run samples (any kind — the projection filters to runner kinds). */
  readonly runSamples: readonly ObservabilityRunRow[];
  readonly runSampleLimit: number;
  /** Exact readiness input from the production queue read model; absent only in pure-projection fixtures. */
  readonly readiness?: ExecutionObservabilityReadiness;
}

// ── Pure helpers ──

function parseMs(iso: string | null | undefined): number | null {
  if (typeof iso !== 'string' || iso.length === 0) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

/** Nearest-rank percentile over a NON-EMPTY ascending array. */
function percentile(sorted: readonly number[], p: number): number {
  const rank = Math.max(1, Math.ceil(p * sorted.length));
  return sorted[Math.min(sorted.length - 1, rank - 1)] ?? 0;
}

function summarizeDurations(samples: readonly number[]): ExecutionObservabilityDuration {
  const clean = samples.filter((value) => Number.isFinite(value) && value >= 0).slice().sort((a, b) => a - b);
  if (clean.length === 0) {
    return { sampleCount: 0, p50Ms: null, p95Ms: null, maxMs: null };
  }
  return {
    sampleCount: clean.length,
    p50Ms: percentile(clean, 0.5),
    p95Ms: percentile(clean, 0.95),
    maxMs: clean[clean.length - 1] ?? null,
  };
}

const OBSERVABILITY_NOTES: readonly string[] = [
  'statusPendingCount is a status witness, not proof a task is dependency-ready or otherwise actionable; queue.readiness is the exact actionable-readiness witness when available.',
  'queue.readiness describes eligibility inside the internalization queue only; it does not prove the next background cycle will scan or dispatch those kinds because consumer feature flags, host binding, ownership admission and scheduler state are separate witnesses.',
  'exact readiness reuses the production queue read model; its candidate scan is currently unbounded by design (exactness), while run samples/leased/retry scans in this section are explicitly capped.',
  'retry_wait rows are recovering after transient failures (backoff evidence), not failures.',
  'leased rows are in-flight or stale lease witnesses, not successful executions.',
  'an empty queue is an empty queue — zero counts here were really read from state.db; they are not a backlog and not a fabrication.',
  'run window counts cover the six internalization runner kinds only; scheduler/run-once success is business-task-neutral evidence.',
  'skip outcomes are not persisted in run facts, so nothing about skips is reported here.',
];

// ── Pure projection ──

export function projectExecutionObservability(input: ExecutionObservabilityProjectionInput): WorkspaceExecutionObservabilityOk {
  const { nowMs } = input;
  const generatedAt = new Date(nowMs).toISOString();

  // ── Queue (runner kinds only — the aggregate counts are already scoped
  //    by the store method; the scanned rows are filtered here) ──
  const retryWaitRunner = input.retryWaitTasks.filter((task) => isPeerRunnerKind(task.taskKind));
  let retryWaitDueCount = 0;
  let retryWaitInBackoffCount = 0;
  let oldestRetry: { createdAt: string; taskKind: string } | null = null;
  for (const task of retryWaitRunner) {
    if (isRetryWaitBackoffElapsed('retry_wait', task.leaseExpiresAt, nowMs)) {
      retryWaitDueCount += 1;
    } else {
      retryWaitInBackoffCount += 1;
    }
    if (oldestRetry === null || task.createdAt < oldestRetry.createdAt) {
      oldestRetry = { createdAt: task.createdAt, taskKind: task.taskKind };
    }
  }

  const leasedRunner = input.leasedTasks.filter((task) => isPeerRunnerKind(task.taskKind));
  let expiredActiveLeaseCount = 0;
  for (const task of leasedRunner) {
    // Same witness as the pipeline-health read model: a parseable deadline
    // already at/past now. Missing/unparseable deadlines are unknown, not
    // expired — they are never folded into this count.
    const expiresAtMs = parseMs(task.leaseExpiresAt);
    if (expiresAtMs !== null && expiresAtMs <= nowMs) {
      expiredActiveLeaseCount += 1;
    }
  }

  // Oldest waiting across pending + retry_wait, creation-time based (the
  // pending side reuses the store aggregate's own MIN(created_at) witness).
  let oldestWaiting: ExecutionObservabilityOldestWaiting | null = null;
  const consider = (status: 'pending' | 'retry_wait', createdAt: string, taskKind: string): void => {
    if (oldestWaiting === null || createdAt < oldestWaiting.createdAt) {
      const createdMs = parseMs(createdAt);
      oldestWaiting = {
        status,
        taskKind,
        createdAt,
        ageMs: createdMs !== null ? Math.max(0, nowMs - createdMs) : null,
      };
    }
  };
  if (input.aggregate.oldestPendingCreatedAt !== null && input.aggregate.oldestPendingTaskKind !== null) {
    consider('pending', input.aggregate.oldestPendingCreatedAt, input.aggregate.oldestPendingTaskKind);
  }
  if (oldestRetry !== null) {
    consider('retry_wait', oldestRetry.createdAt, oldestRetry.taskKind);
  }

  const queue: ExecutionObservabilityQueue = {
    statusPendingCount: input.aggregate.pendingCount,
    retryWaitCount: input.aggregate.retryWaitCount,
    retryWaitDueCount,
    retryWaitInBackoffCount,
    retryWaitScanReachedLimit: input.retryWaitScanReachedLimit,
    leasedCount: leasedRunner.length,
    expiredActiveLeaseCount,
    leasedScanReachedLimit: input.leasedScanReachedLimit,
    failedCount: input.aggregate.failedCount,
    needsHumanReviewCount: input.aggregate.needsHumanReviewCount,
    oldestWaiting,
    readiness: input.readiness ?? {
      available: false,
      reason: 'not_evaluated',
      readyCount: null,
      oldestReadyAgeMs: null,
      oldestReadyTaskKind: null,
      blockedCount: 0,
      dependencyFailedCount: 0,
      retryWaitPendingCount: 0,
      leaseConflictCount: 0,
      unresolvableCount: 0,
      invalidMetadataCount: 0,
      suppressedCount: 0,
      noReadyReason: null,
    },
  };

  // ── Runs (windowed, runner kinds only) ──
  const runnerSamples = input.runSamples.filter((sample) => isPeerRunnerKind(sample.taskKind));
  // executionStatus strings are untrusted DB content: aggregate in a Map and
  // materialize via Object.fromEntries (own-property creation) so a hostile
  // or corrupt key like "__proto__" can never mutate the prototype chain.
  const statusCounts = new Map<string, number>();
  let succeededCount = 0;
  let failedCount = 0;
  let activeRunCount = 0;
  const byKind = new Map<string, { samples: number; succeeded: number; failed: number; durations: number[] }>();
  for (const sample of runnerSamples) {
    statusCounts.set(sample.executionStatus, (statusCounts.get(sample.executionStatus) ?? 0) + 1);
    if (sample.executionStatus === 'succeeded') succeededCount += 1;
    if (sample.executionStatus === 'failed') failedCount += 1;
    if (sample.executionStatus === 'running' || sample.executionStatus === 'queued') activeRunCount += 1;
    let bucket = byKind.get(sample.taskKind);
    if (bucket === undefined) {
      bucket = { samples: 0, succeeded: 0, failed: 0, durations: [] };
      byKind.set(sample.taskKind, bucket);
    }
    bucket.samples += 1;
    if (sample.executionStatus === 'succeeded') bucket.succeeded += 1;
    if (sample.executionStatus === 'failed') bucket.failed += 1;
    const startedMs = parseMs(sample.startedAt);
    const endedMs = parseMs(sample.endedAt);
    if (startedMs !== null && endedMs !== null) {
      const durationMs = endedMs - startedMs;
      if (durationMs >= 0) bucket.durations.push(durationMs);
    }
  }

  const runners: ExecutionObservabilityRunner[] = [...byKind.entries()]
    .map(([taskKind, bucket]) => ({
      taskKind,
      sampleCount: bucket.samples,
      succeededCount: bucket.succeeded,
      failedCount: bucket.failed,
      durationMs: summarizeDurations(bucket.durations),
    }))
    // Deterministic order: worst max duration first, then name — the array
    // itself is stable evidence independent of object key ordering.
    .sort((a, b) => (b.durationMs.maxMs ?? -1) - (a.durationMs.maxMs ?? -1) || a.taskKind.localeCompare(b.taskKind));

  let slowestRunner: ExecutionObservabilityRuns['slowestRunner'] = null;
  for (const runner of runners) {
    if (runner.durationMs.maxMs === null) continue;
    if (slowestRunner === null || runner.durationMs.maxMs > slowestRunner.durationMs) {
      slowestRunner = { taskKind: runner.taskKind, measurement: 'max_duration_ms', durationMs: runner.durationMs.maxMs };
    }
  }

  const runs: ExecutionObservabilityRuns = {
    windowHours: input.windowHours,
    sinceIso: new Date(nowMs - input.windowHours * 3_600_000).toISOString(),
    sampleLimit: input.runSampleLimit,
    windowSampleCapHit: input.runSamples.length >= input.runSampleLimit,
    attemptedCount: runnerSamples.length,
    succeededCount,
    failedCount,
    countsByExecutionStatus: Object.fromEntries(statusCounts),
    activeRunCount,
    runners,
    slowestRunner,
  };

  return {
    state: 'ok',
    scope: 'internalization_runner_tasks',
    runnerKinds: [...PEER_RUNNER_KINDS],
    generatedAt,
    queue,
    runs,
    notes: OBSERVABILITY_NOTES,
  };
}

// ── Store reader (bounded, readonly, never throws) ──

export interface ReadExecutionObservabilityOptions {
  /** Injectable clock for tests. */
  readonly nowMs?: number;
  readonly windowHours?: number;
  readonly runSampleLimit?: number;
}

function unavailable(input: {
  readonly reason: WorkspaceExecutionObservabilityUnavailable['reason'];
  readonly detail: string;
  readonly nextAction: string;
  readonly nowMs: number;
}): WorkspaceExecutionObservabilityUnavailable {
  return {
    state: 'unavailable',
    scope: 'internalization_runner_tasks',
    reason: input.reason,
    detail: bounded(input.detail, 200),
    nextAction: input.nextAction,
    generatedAt: new Date(input.nowMs).toISOString(),
  };
}

function isCorruptionMessage(message: string): boolean {
  return /not a database|database disk image is malformed|database is corrupt/i.test(message);
}

export type StateDbPresence = 'present' | 'missing' | 'unreadable' | 'not_file';

/**
 * Presence inspection that preserves filesystem failure semantics. `existsSync`
 * folds EACCES/EPERM into false, which would falsely turn an unreadable store
 * into "no persisted facts"; this probe only reports `missing` for genuine
 * ENOENT/ENOTDIR and keeps permission/I-O failures observable.
 */
export function inspectStateDbPresence(
  dbPath: string,
  statLike: (candidate: string) => { isFile(): boolean } = (candidate) => fs.statSync(candidate),
): StateDbPresence {
  try {
    return statLike(dbPath).isFile() ? 'present' : 'not_file';
  } catch (error) {
    const { code } = error as { readonly code?: unknown };
    return code === 'ENOENT' || code === 'ENOTDIR' ? 'missing' : 'unreadable';
  }
}

/**
 * Evaluate exact actionable readiness through the production queue read model.
 * This derive-on-read witness answers a different question from raw status
 * counts: dependency/actionability/retry-due readiness. Task ids and samples
 * are intentionally reduced to counts + oldest age before output.
 */
async function readExactReadiness(workspaceDir: string, nowMs: number): Promise<ExecutionObservabilityReadiness> {
  let handle: Awaited<ReturnType<typeof createInternalizationQueueReadModel>> | null = null;
  try {
    const enabledChannels = new Set(computeFlagsFromLoadResult(loadPdConfig(workspaceDir)).enabledChannels);
    handle = await createInternalizationQueueReadModel({ workspaceDir, readonly: true, bootstrapIfMissing: false, enabledChannels });
    const snapshot = await handle.readModel.getSnapshot();
    let oldestReadyAgeMs: number | null = null;
    let oldestReadyTaskKind: string | null = null;
    for (const task of snapshot.readyTasks) {
      if (typeof task.createdAt !== 'string') continue;
      const createdMs = parseMs(task.createdAt);
      if (createdMs === null) continue;
      const ageMs = Math.max(0, nowMs - createdMs);
      if (oldestReadyAgeMs === null || ageMs > oldestReadyAgeMs) {
        oldestReadyAgeMs = ageMs;
        oldestReadyTaskKind = task.taskKind;
      }
    }
    return {
      available: true,
      readyCount: snapshot.readyTasks.length,
      oldestReadyAgeMs,
      oldestReadyTaskKind,
      blockedCount: snapshot.blockedSummary.count,
      dependencyFailedCount: snapshot.dependencyFailedSummary.count,
      retryWaitPendingCount: snapshot.retryWaitPendingSummary.count,
      leaseConflictCount: snapshot.leaseConflictSummary.count,
      unresolvableCount: snapshot.unresolvableSummary.count,
      invalidMetadataCount: snapshot.invalidMetadataCount,
      // The section is scoped to the six peer runner kinds. The shared queue
      // read model also reports non-MVP runner kinds as suppressed diagnostics;
      // those are outside this section's scope and must not inflate the count.
      suppressedCount: snapshot.suppressedTasks.filter((task) => isPeerRunnerKind(task.taskKind)).length,
      noReadyReason: snapshot.noReadyTasks?.reason ?? null,
    };
  } catch {
    return {
      available: false,
      reason: 'exact_readiness_unavailable',
      readyCount: null,
      oldestReadyAgeMs: null,
      oldestReadyTaskKind: null,
      blockedCount: 0,
      dependencyFailedCount: 0,
      retryWaitPendingCount: 0,
      leaseConflictCount: 0,
      unresolvableCount: 0,
      invalidMetadataCount: 0,
      suppressedCount: 0,
      noReadyReason: null,
    };
  } finally {
    if (handle !== null) await handle.close().catch(() => undefined);
  }
}

/**
 * Read one workspace's execution observability. NEVER throws: every failure
 * degrades to `unavailable` with reason + nextAction so one broken workspace
 * can never fail the whole service-status composition, and the read path
 * can never affect background execution (readonly connection, no bootstrap,
 * bounded busy timeout, no writes, no schema migration).
 */
export async function readWorkspaceExecutionObservability(
  workspaceDir: string,
  options?: ReadExecutionObservabilityOptions,
): Promise<WorkspaceExecutionObservability> {
  const nowMs = options?.nowMs ?? Date.now();
  const windowHours = options?.windowHours ?? EXECUTION_OBSERVABILITY_WINDOW_HOURS;
  const runSampleLimit = options?.runSampleLimit ?? EXECUTION_OBSERVABILITY_RUN_SAMPLE_LIMIT;

  const dbPath = resolveStateDbPath(workspaceDir);
  const presence = inspectStateDbPresence(dbPath);
  if (presence === 'missing') {
    // Absence is not corruption and not a fake zero: no runtime facts were
    // ever persisted here, and this reader must not create the file.
    return unavailable({
      reason: 'state_db_missing',
      detail: `no state.db at ${bounded(dbPath, 120)} — no persisted runtime facts exist for this workspace`,
      nextAction: 'No tasks or runs were ever persisted here. Once background execution (pd service run-once / worker) processes work in this workspace, state.db appears and this section fills in.',
      nowMs,
    });
  }
  if (presence === 'unreadable' || presence === 'not_file') {
    return unavailable({
      reason: 'state_db_unreadable',
      detail: presence === 'not_file'
        ? 'state.db path exists but is not a regular file.'
        : 'state.db existence could not be verified because the workspace state path is unreadable.',
      nextAction: 'Inspect .pd/state.db and its parent directory permissions. This is an unreadable witness, not proof that no tasks or runs were ever persisted; background execution is unaffected by this read failure.',
      nowMs,
    });
  }

  let connection: SqliteConnection | null = null;
  try {
    connection = new SqliteConnection({
      workspaceDir,
      readonly: true,
      bootstrapIfMissing: false,
      busyTimeoutMs: EXECUTION_OBSERVABILITY_BUSY_TIMEOUT_MS,
    });
    const taskStore = new SqliteTaskStore(connection);
    const runStore = new SqliteRunStore(connection);

    const sinceIso = new Date(nowMs - windowHours * 3_600_000).toISOString();
    // Production readers only — exact SQL counts for the accumulating
    // statuses, bounded scans for the transient statuses, bounded windowed
    // run samples. No raw SQL, no payload columns are read into the output.
    const aggregate = await taskStore.aggregatePipelineHealth();
    const leasedTasks = await taskStore.listTasks({
      status: 'leased',
      orderBy: 'updated_at_asc',
      limit: EXECUTION_OBSERVABILITY_LEASED_SCAN_LIMIT,
    });
    const retryWaitTasks = await taskStore.listTasks({
      status: 'retry_wait',
      orderBy: 'updated_at_asc',
      limit: EXECUTION_OBSERVABILITY_RETRY_WAIT_SCAN_LIMIT,
    });
    const runSamples = await runStore.listStageRunSamples({ sinceIso, limit: runSampleLimit });
    const readiness = await readExactReadiness(workspaceDir, nowMs);

    return projectExecutionObservability({
      nowMs,
      windowHours,
      aggregate,
      leasedTasks,
      retryWaitTasks,
      leasedScanReachedLimit: leasedTasks.length >= EXECUTION_OBSERVABILITY_LEASED_SCAN_LIMIT,
      retryWaitScanReachedLimit: retryWaitTasks.length >= EXECUTION_OBSERVABILITY_RETRY_WAIT_SCAN_LIMIT,
      runSamples,
      runSampleLimit,
      readiness,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const reason = isCorruptionMessage(message) ? 'state_db_corrupt' : 'state_db_unreadable';
    return unavailable({
      reason,
      detail: reason === 'state_db_corrupt'
        ? 'state.db exists but SQLite reported database corruption or an invalid database format.'
        : 'state.db exists but could not be opened or read within the bounded readonly attempt.',
      nextAction: 'Inspect .pd/state.db in this workspace (permissions, corruption, a process holding an exclusive lock). Background execution is unaffected by this read failure; other workspaces are still reported.',
      nowMs,
    });
  } finally {
    if (connection !== null) {
      try {
        connection.close();
      } catch {
        // best-effort close — the read result is already settled
      }
    }
  }
}
