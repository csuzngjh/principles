/**
 * Trigger Cooldown Tracker — PRI-363
 *
 * Manages cooldown state for trigger controller decisions.
 *
 * This is a plugin-layer concern because:
 * - Core (trigger-controller) is stateless and pure
 * - Cooldown state needs to persist across tool calls
 * - The map is scoped to the plugin's lifecycle
 *
 * EP-05: Loop State Freshness — each check reads fresh state from the map.
 * ERR-001: No `as` casts on map access.
 * ERR-002: Every rejected decision includes reason + nextAction.
 */

import { normalizeWorkspaceKey } from '../utils/io.js';

const DEFAULT_COOLDOWN_MS = 15 * 60 * 1000; // 15 minutes
const MAX_COOLDOWN_ENTRIES = 2048;

/**
 * Canonical episode key tuple: JSON-serialized [workspaceKey|null, sessionId, source, errorHash].
 * Avoids delimiter collisions with Windows drive colons and OpenClaw session keys (`agent:main:...`).
 */
function buildEpisodeKey(
  source: string,
  sessionId: string | undefined,
  errorHash: string | undefined,
  workspaceDir?: string,
): string {
  const wsKey = workspaceDir && workspaceDir.trim().length > 0
    ? normalizeWorkspaceKey(workspaceDir)
    : null;
  const sid = sessionId || 'unknown';
  const hash = errorHash || 'no-hash';
  return JSON.stringify([wsKey, sid, source, hash]);
}

function evictExpiredOrOldest(cooldownMap: Map<string, number>, now: number): void {
  for (const [key, ts] of cooldownMap.entries()) {
    const elapsed = now - ts;
    if (elapsed < 0 || elapsed >= DEFAULT_COOLDOWN_MS) {
      cooldownMap.delete(key);
    }
  }
  while (cooldownMap.size >= MAX_COOLDOWN_ENTRIES) {
    const oldestKey = cooldownMap.keys().next().value;
    if (oldestKey === undefined) break;
    cooldownMap.delete(oldestKey);
  }
}

/**
 * Check whether cooldown is currently active for a given episode.
 * Clock-rollback safe: if `now < lastDiagnosedAt` (`elapsed < 0`), cooldown is
 * treated as expired rather than remaining permanently locked.
 */
export function isCooldownActive(
  source: string,
  sessionId: string | undefined,
  errorHash: string | undefined,
  cooldownMap: ReadonlyMap<string, number>,
  workspaceDir?: string,
): boolean {
  const episodeKey = buildEpisodeKey(source, sessionId, errorHash, workspaceDir);
  const lastDiagnosedAt = cooldownMap.get(episodeKey);

  if (lastDiagnosedAt === undefined) {
    return false;
  }

  const elapsed = Date.now() - lastDiagnosedAt;
  return elapsed >= 0 && elapsed < DEFAULT_COOLDOWN_MS;
}

/**
 * Mark an episode as diagnosed (set cooldown timestamp).
 * Bounds map size to MAX_COOLDOWN_ENTRIES by evicting expired/oldest entries.
 */
export function markEpisodeAsDiagnosed(
  source: string,
  sessionId: string | undefined,
  errorHash: string | undefined,
  cooldownMap: Map<string, number>,
  workspaceDir?: string,
): void {
  const episodeKey = buildEpisodeKey(source, sessionId, errorHash, workspaceDir);
  const now = Date.now();
  if (cooldownMap.has(episodeKey)) {
    cooldownMap.delete(episodeKey);
  } else if (cooldownMap.size >= MAX_COOLDOWN_ENTRIES) {
    evictExpiredOrOldest(cooldownMap, now);
  }
  cooldownMap.set(episodeKey, now);
}

/**
 * Clear all cooldown state (for tests).
 */
export function clearCooldownState(cooldownMap: Map<string, number>): void {
  cooldownMap.clear();
}

/**
 * Get the cooldown timestamp for a given episode (for tests).
 */
export function getCooldownTimestamp(
  source: string,
  sessionId: string | undefined,
  errorHash: string | undefined,
  cooldownMap: ReadonlyMap<string, number>,
  workspaceDir?: string,
): number | undefined {
  const episodeKey = buildEpisodeKey(source, sessionId, errorHash, workspaceDir);
  return cooldownMap.get(episodeKey);
}

// ── Shared Cooldown Map (PRI-454) ───────────────────────────────────────────
//
// Module-level singleton Map shared across all Gate B paths.
// Replaces the per-file TRIGGER_COOLDOWN_MAP in after-tool-call-helpers.ts.
// All paths (gate-block, llm, empathy, manual pain) use this single Map
// to ensure unified cooldown state.

const SHARED_COOLDOWN_MAP = new Map<string, number>();

/**
 * Check whether cooldown is currently active using the shared Map.
 */
export function isSharedCooldownActive(
  source: string,
  sessionId: string | undefined,
  errorHash: string | undefined,
  workspaceDir?: string,
): boolean {
  return isCooldownActive(source, sessionId, errorHash, SHARED_COOLDOWN_MAP, workspaceDir);
}

/**
 * Mark an episode as diagnosed using the shared Map.
 */
export function markSharedEpisodeAsDiagnosed(
  source: string,
  sessionId: string | undefined,
  errorHash: string | undefined,
  workspaceDir?: string,
): void {
  markEpisodeAsDiagnosed(source, sessionId, errorHash, SHARED_COOLDOWN_MAP, workspaceDir);
}

/**
 * Clear all shared cooldown state (for tests).
 */
export function resetSharedCooldownForTest(): void {
  SHARED_COOLDOWN_MAP.clear();
}