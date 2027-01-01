/**
 * Shared worker liveness and lifecycle helpers (W2-5).
 *
 * Single authoritative implementation reused by the OpenClaw, Codex, and
 * WorkBuddy workspace workers. Liveness facts are worker-owned runtime state
 * (CR-08 §9.3), never governance truth.
 */
import { randomUUID } from 'node:crypto';
import { tryAcquireExclusiveLockSync, acquireExclusiveLock, releaseExclusiveLock, releaseExitedProcessLock, ownsExclusiveLock, type ExclusiveLockHandle } from './product-telemetry/control-state-lock.js';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { atomicWriteFileSync } from './atomic-write-file.js';
import type { ConsumerCycleLogger } from './internalization-consumer-cycle.js';

export const WORKER_LIVENESS_STAGE_DEADLINE_MS = {
  ownership_check: 60_000,
  declaration: 60_000,
  catch_up: 5 * 60_000,
  reconcile: 5 * 60_000,
  post_processing: 5 * 60_000,
  pain_evidence_recovery: 5 * 60_000,
  downstream_cycle: 10 * 60_000,
  diagnosis_execution: 15 * 60_000,
} as const;

export type WorkerLivenessStage = keyof typeof WORKER_LIVENESS_STAGE_DEADLINE_MS;
export type WorkerCycleDriver = 'service_host' | 'manual';
export type WorkerLivenessMode = 'ready' | 'paused' | 'degraded';

export interface WorkerLivenessSettlement {
  readonly cycleStartedAt: Date;
  readonly mode: WorkerLivenessMode;
  readonly reason?: string;
}

const NOOP_WORKER_LOGGER: ConsumerCycleLogger = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function directoryExists(dir: string): boolean {
  try {
    return fs.statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

export function createWorkerLogger(logger?: ConsumerCycleLogger): ConsumerCycleLogger {
  return logger ?? NOOP_WORKER_LOGGER;
}

/**
 * Attribution contract (PRI-1264 / TD §5.2 F13) — producer side only.
 *
 * `PD_INVOCATION_SOURCE` is attribution, never a security boundary: only
 * `'service_host'` is live as a supervised driver; everything else (including
 * legacy `'companion'` env leftovers) is attributed as `'manual'`.
 */
export function resolveWorkerCycleDriver(): WorkerCycleDriver {
  return process.env.PD_INVOCATION_SOURCE === 'service_host' ? 'service_host' : 'manual';
}

/**
 * F13 (TD §5.2): records the Service Host invocation id when present, and
 * explicitly clears `lastInvocationId` to `null` on manual cycles so a manual
 * run never keeps masquerading under a prior shadow invocation's id.
 */
export function invocationIdLivenessPatch(): Record<string, unknown> {
  const invocationId = process.env.PD_INVOCATION_ID;
  return typeof invocationId === 'string' && invocationId.length > 0
    ? { lastInvocationId: invocationId }
    : { lastInvocationId: null };
}

function resolveLivenessFilePath(workspaceDir: string, fileName: string): { stateDir: string; file: string } | null {
  if (
    fileName.length === 0
    || fileName === '.'
    || fileName === '..'
    || fileName.includes('/')
    || fileName.includes('\\')
    || path.basename(fileName) !== fileName
  ) {
    return null;
  }
  const root = path.resolve(workspaceDir);
  const stateDir = path.join(root, '.state');
  const file = path.join(stateDir, fileName);
  // Defense in depth: keep all liveness reads/writes strictly under <workspace>/.state/.
  if (!stateDir.startsWith(root + path.sep) || !file.startsWith(stateDir + path.sep)) {
    return null;
  }
  return { stateDir, file };
}

/** Read the persisted liveness record verbatim, or null when absent/unreadable/invalid. */
export function readWorkerLiveness(workspaceDir: string, fileName: string): Record<string, unknown> | null {
  const resolved = resolveLivenessFilePath(workspaceDir, fileName);
  if (resolved === null) return null;
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(resolved.file, 'utf8'));
    return isPlainRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

type WriteResult = 'written' | 'superseded' | 'unavailable';
interface LivenessTarget { workspaceDir: string; fileName: string }
interface LivenessWriteGuard {
  accepts: (current: Record<string, unknown>) => boolean;
  held?: ExclusiveLockHandle;
}

function updateWorkerLiveness(
  { workspaceDir, fileName }: LivenessTarget, patch: Record<string, unknown>,
  { accepts, held }: LivenessWriteGuard,
): WriteResult {
  const resolved = resolveLivenessFilePath(workspaceDir, fileName);
  if (resolved === null) return 'unavailable';
  const lock = held ?? tryAcquireExclusiveLockSync(resolved.file);
  if (!lock) return 'unavailable';
  try {
    let current: Record<string, unknown> = {};
    try {
      const parsed: unknown = JSON.parse(fs.readFileSync(resolved.file, 'utf8'));
      if (isPlainRecord(parsed)) current = parsed;
    } catch {
      current = {};
    }
    if (!accepts(current)) return 'superseded';
    const merged = { ...current, ...patch, updatedAt: new Date().toISOString() };
    atomicWriteFileSync(resolved.file, JSON.stringify(merged), {
      mode: 0o600,
      beforeCommit: () => { if (!ownsExclusiveLock(lock)) throw new Error('worker_liveness_lock_lost'); },
    });
    return 'written';
  } catch {
    // Liveness bookkeeping must never break the cycle (rc-9: the cycle report
    // remains the observable degradation channel).
    return 'unavailable';
  } finally {
    if (held === undefined) releaseExclusiveLock(lock);
  }
}

/**
 * Atomically merge `patch` into `<workspaceDir>/.state/<fileName>` with
 * owner-only file mode (`0o600`). Errors are swallowed because liveness
 * bookkeeping must never break a worker cycle (the cycle report remains the
 * observable degradation channel).
 */
export function writeWorkerLiveness(
  workspaceDir: string,
  fileName: string,
  patch: Record<string, unknown>,
): void {
  updateWorkerLiveness({ workspaceDir, fileName }, patch, { accepts: () => true });
}

function writeCycleSettlement(
  target: LivenessTarget, settlement: WorkerLivenessSettlement,
  { driver, invocation, paused, accepts, held }: LivenessWriteGuard & {
    driver: WorkerCycleDriver; invocation: Record<string, unknown>; paused: boolean;
  },
): WriteResult {
  return updateWorkerLiveness(target, {
    runningStage: paused && settlement.mode === 'paused' ? 'paused' : null,
    stageDeadline: null, lastCycleCompletedAt: new Date().toISOString(),
    lastCycleDurationMs: Math.max(0, Date.now() - settlement.cycleStartedAt.getTime()),
    lastCycleMode: settlement.mode, lastCycleDriver: driver,
    ...(settlement.reason === undefined ? {} : { lastDegradedReason: settlement.reason }),
    ...invocation,
  }, { accepts, held });
}

/**
 * Settle the liveness record on cycle completion or early exit so no stale
 * `runningStage` / `stageDeadline` survives a finished cycle.
 */
export function finalizeWorkerLiveness(
  workspaceDir: string,
  fileName: string,
  settlement: WorkerLivenessSettlement,
): void {
  writeCycleSettlement({ workspaceDir, fileName }, settlement, {
    driver: resolveWorkerCycleDriver(), invocation: invocationIdLivenessPatch(), paused: false,
    accepts: (current) => !Object.hasOwn(current, 'cycleId') &&
      (typeof current.lastCycleStartedAt !== 'string' || current.lastCycleStartedAt === settlement.cycleStartedAt.toISOString()),
  });
}

export interface WorkerCycleLiveness {
  stage(stage: WorkerLivenessStage | 'paused'): void;
  settle(mode: WorkerLivenessMode, reason?: string): void;
}

/** The worker may finish its heartbeat before its optional observation tail.
 * Neither a stale stage nor a late finish may mutate a subsequently admitted cycle. */
export async function withWorkerCycleLiveness<T extends { mode: WorkerLivenessMode | 'manual_action_required'; reason?: string }>(
  { workspaceDir, fileName }: LivenessTarget, startedAt: Date,
  run: (liveness: WorkerCycleLiveness) => Promise<T>,
): Promise<T> {
  const started = startedAt.toISOString();
  const driver = resolveWorkerCycleDriver();
  const invocation = invocationIdLivenessPatch();
  const id = typeof invocation.lastInvocationId === 'string' ? invocation.lastInvocationId : randomUUID();
  // Keep the occurrence identity in the same record after settlement. Timestamp
  // equality alone cannot distinguish two manual cycles starting in the same ms.
  let previousId: unknown;
  let attempted = false;
  let claimed = false;
  let paused = false;
  let settled = false;
  const accepts = (current: Record<string, unknown>): boolean => claimed
    ? current.cycleId === id && current.lastCycleStartedAt === started && current.runningStage != null
    : current.cycleId === previousId && (typeof current.lastCycleStartedAt !== 'string' || current.lastCycleStartedAt <= started);
  const close = (mode: WorkerLivenessMode, reason?: string, held?: ExclusiveLockHandle): WriteResult => {
    if (!attempted || settled) return 'superseded';
    const result = writeCycleSettlement({ workspaceDir, fileName },
      { cycleStartedAt: startedAt, mode, ...(reason === undefined ? {} : { reason }) },
      { driver, invocation: { ...invocation, cycleId: id, lastCycleStartedAt: started }, paused, accepts, held });
    settled = result !== 'unavailable';
    return result;
  };
  const closeAfterReturn = async (mode: WorkerLivenessMode, reason?: string): Promise<void> => {
    if (close(mode, reason) !== 'unavailable') return;
    const resolved = resolveLivenessFilePath(workspaceDir, fileName);
    if (!resolved) return;
    const lock = await acquireExclusiveLock(resolved.file, { timeoutMs: 250 });
    if (lock.ok) {
      try { close(mode, reason, lock.handle); } finally { releaseExclusiveLock(lock.handle); }
    }
  };
  const cycle: WorkerCycleLiveness = {
    stage(stage) {
      if (settled) return;
      if (!attempted) previousId = readWorkerLiveness(workspaceDir, fileName)?.cycleId;
      attempted = true;
      paused = stage === 'paused';
      const result = updateWorkerLiveness({ workspaceDir, fileName }, {
        cycleId: id, runningStage: stage,
        stageDeadline: stage === 'paused' ? null : new Date(Date.now() + WORKER_LIVENESS_STAGE_DEADLINE_MS[stage]).toISOString(),
        lastCycleStartedAt: started, lastCycleDriver: driver,
      }, { accepts });
      if (result === 'written') claimed = true;
      if (result === 'superseded') settled = true;
    },
    settle(mode, reason) { close(mode, reason); },
  };
  try {
    const result = await run(cycle);
    await closeAfterReturn(result.mode === 'manual_action_required' ? 'paused' : result.mode, result.reason);
    return result;
  } catch (error) {
    await closeAfterReturn('degraded', 'worker_cycle_exception');
    throw error;
  }
}

/** A killed child cannot execute its finally block. Only its supervisor, after
 * observing close, can finish its recorded invocation; never infer a task outcome. */
export async function settleTerminatedWorkerInvocation(
  { workspaceDir, fileName }: LivenessTarget, invocationId: string, { reason, exitedPid }: { reason: string; exitedPid?: number },
): Promise<WriteResult> {
  const current = readWorkerLiveness(workspaceDir, fileName);
  if (!current || current.cycleId !== invocationId || current.runningStage == null || current.runningStage === 'paused' || typeof current.lastCycleStartedAt !== 'string') return 'superseded';
  const started = current.lastCycleStartedAt;
  const startMs = Date.parse(started);
  if (!Number.isFinite(startMs)) return 'unavailable';
  const resolved = resolveLivenessFilePath(workspaceDir, fileName);
  if (!resolved) return 'unavailable';
  if (exitedPid !== undefined) releaseExitedProcessLock(resolved.file, exitedPid);
  const lock = await acquireExclusiveLock(resolved.file, { timeoutMs: 250 });
  if (!lock.ok) return 'unavailable';
  try {
    return writeCycleSettlement({ workspaceDir, fileName },
      { cycleStartedAt: new Date(startMs), mode: 'degraded', reason }, {
        driver: 'service_host', invocation: { lastInvocationId: invocationId }, paused: false, held: lock.handle,
        accepts: (latest) => latest.cycleId === invocationId && latest.lastCycleStartedAt === started &&
          latest.runningStage != null && latest.runningStage !== 'paused' && latest.lastCycleDriver === 'service_host',
      });
  } finally { releaseExclusiveLock(lock.handle); }
}
