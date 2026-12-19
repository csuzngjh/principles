/**
 * Shared worker liveness and lifecycle helpers (W2-5).
 *
 * Single authoritative implementation reused by the OpenClaw, Codex, and
 * WorkBuddy workspace workers. Liveness facts are worker-owned runtime state
 * (CR-08 §9.3), never governance truth.
 */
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
  const resolved = resolveLivenessFilePath(workspaceDir, fileName);
  if (resolved === null) return;
  try {
    if (!directoryExists(resolved.stateDir)) fs.mkdirSync(resolved.stateDir, { recursive: true });
    let current: Record<string, unknown> = {};
    try {
      const parsed: unknown = JSON.parse(fs.readFileSync(resolved.file, 'utf8'));
      if (isPlainRecord(parsed)) current = parsed;
    } catch {
      current = {};
    }
    const merged = { ...current, ...patch, updatedAt: new Date().toISOString() };
    atomicWriteFileSync(resolved.file, JSON.stringify(merged), { mode: 0o600 });
  } catch {
    // Liveness bookkeeping must never break the cycle (rc-9: the cycle report
    // remains the observable degradation channel).
  }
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
  writeWorkerLiveness(workspaceDir, fileName, {
    runningStage: null,
    stageDeadline: null,
    lastCycleCompletedAt: new Date().toISOString(),
    lastCycleDurationMs: Date.now() - settlement.cycleStartedAt.getTime(),
    lastCycleMode: settlement.mode,
    lastCycleDriver: resolveWorkerCycleDriver(),
    ...(settlement.reason !== undefined ? { lastDegradedReason: settlement.reason } : {}),
    ...invocationIdLivenessPatch(),
  });
}
