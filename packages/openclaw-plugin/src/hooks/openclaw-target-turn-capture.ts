/**
 * OpenClaw live user-turn capture for exact target-turn evidence.
 *
 * The worker/read-back path consumes the host-neutral governance observation
 * store, while OpenClaw's ordinary interaction row lives in user_turns. This
 * is the connection between those existing mechanisms: when the real prompt
 * hook persists a user interaction and the workspace has granted OpenClaw
 * conversation-ingestion consent, the SAME admitted utterance is appended as
 * one live governance observation keyed by the host's exact turn identity:
 * the native message id when OpenClaw supplies one, otherwise the AUTOINCREMENT
 * rowid of the `user_turns` row persisted with that same interaction. The rowid
 * is unique for the life of the host store and is identical for a cached replay,
 * so the fallback is a host-persisted exact identity, never a nearby-turn guess.
 *
 * No transcript scan, no retry queue, no second evidence authority: the write
 * is idempotent on the logical observation key and missing/revoked consent is
 * an ordinary no-write. Capture failures are observable and never block the
 * prompt path.
 */
import { ingestGovernanceObservations, readSourceMaterialAuthorization } from '@principles/host-runtime';
import { SystemLogger } from '../core/system-logger.js';
import type { PluginLogger } from '../openclaw-sdk.js';

function usableHostId(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.trim() === value && value.length <= 200;
}

function bounded(value: string): string {
  return Array.from(value).slice(0, 120).join('');
}

/**
 * SPEC-PD-PAIN-EVIDENCE-AUTORECOVERY-001 (D6): a consent-blocked capture is a
 * first-class observable fact, never a silent gap. Emitted at most once per
 * session per blocking reason per process — the dedupe is deliberate flooding
 * protection, not the detection mechanism (the patrol detects gaps from the
 * persisted data itself; this event exists for observability/health surfaces).
 */
const captureBlockedNotified = new Set<string>();
const CAPTURE_BLOCKED_NOTIFY_KEYS_MAX = 500;

function emitCaptureBlockedOnce(workspaceDir: string, sessionId: string, reason: string): void {
  const key = `${sessionId}|${reason}`;
  if (captureBlockedNotified.has(key)) return;
  if (captureBlockedNotified.size < CAPTURE_BLOCKED_NOTIFY_KEYS_MAX) captureBlockedNotified.add(key);
  try {
    SystemLogger.log(workspaceDir, 'CAPTURE_BLOCKED', JSON.stringify({
      sessionId,
      reason,
      surface: 'target_turn_capture',
      note: 'capture gap is observable and recoverable through automatic evidence recovery when authorization exists',
    }));
  } catch {
    /* observability must never break the prompt path */
  }
}

export function captureOpenclawUserTurnForTargetEvidence(input: {
  readonly workspaceDir: string;
  readonly sessionId: string;
  readonly hostTurnId: unknown;
  /** Exact persisted user_turns row identity used when the embedded OpenClaw
   * entry supplies no native message id. Callers prefix it `user-turn-row:` so
   * it cannot be confused with a per-session ordinal. */
  readonly fallbackHostTurnId?: string;
  readonly text: unknown;
  readonly logger?: Partial<PluginLogger>;
  readonly now?: Date;
}): void {
  const hostTurnId = usableHostId(input.hostTurnId) ? input.hostTurnId : input.fallbackHostTurnId;
  if (!usableHostId(input.sessionId) || !usableHostId(hostTurnId) || typeof input.text !== 'string' || input.text.length === 0) return;
  const authorization = readSourceMaterialAuthorization({ workspaceDir: input.workspaceDir, hostKind: 'openclaw' });
  if (authorization.status === 'blocked') {
    emitCaptureBlockedOnce(input.workspaceDir, input.sessionId, authorization.reason);
    input.logger?.warn?.(`[PD:Prompt] target-turn capture blocked (${bounded(authorization.reason)}) — the gap is recoverable through automatic evidence recovery once authorization exists`);
    return;
  }
  try {
    const result = ingestGovernanceObservations({
      workspaceDir: input.workspaceDir,
      observations: [{
        hostKind: 'openclaw',
        rolloutIdentity: input.sessionId,
        rootSessionId: input.sessionId,
        hostTurnId,
        kind: 'user_turn',
        logicalObservationKey: `openclaw|${input.sessionId}|${hostTurnId}|user`,
        visibleText: input.text,
        source: 'live_hook',
        completeness: 'complete',
        observedAt: (input.now ?? new Date()).toISOString(),
      }],
      ...(input.now !== undefined ? { now: input.now } : {}),
    });
    if (!result.ok) {
      input.logger?.warn?.(`[PD:Prompt] target-turn governance capture failed: ${bounded(result.reason ?? 'unknown')}`);
    }
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    input.logger?.warn?.(`[PD:Prompt] target-turn governance capture error: ${bounded(detail)}`);
  }
}
