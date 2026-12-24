/**
 * Session traffic classification for the Principle Usage read model
 * (PRI-1371, Pain B2).
 *
 * The state-store ledger (`principle_applications`) has no host column and
 * no session-kind flag, so "real" usage cannot be separated from host-internal
 * maintenance traffic by a direct GROUP BY. This classifier buckets a
 * session id by exact prefix only, fail-closed:
 *
 * - non-string / empty id → `unknown` (never guessed into a bucket);
 * - `internal` only for openclaw `internal-session-effects-*` keys — the
 *   exact prefix the OpenClaw host uses for its internal maintenance
 *   sessions. A fuzzy `internal-session%` match would mis-bucket future
 *   host keys, so any rename degrades to `unknown` loudly;
 * - probe/self-test prefixes → `probe`;
 * - everything else → `non_internal`. The UI may only call this bucket
 *   "其余会话" (other sessions); the ledger proves nothing about who the
 *   session belonged to.
 *
 * Pure function, no I/O. Codex sub-agent rollouts are deliberately NOT
 * classified here (PRI-1371 §5.14-5, pending B1 unification).
 */

export type SessionTrafficClass = 'internal' | 'probe' | 'non_internal' | 'unknown';

export type SessionTrafficHostKind = 'openclaw' | 'codex' | 'workbuddy';

export const INTERNAL_SESSION_PREFIX = 'internal-session-effects-';

export const PROBE_SESSION_PREFIXES: readonly string[] = [
  'pd-smoke-',
  'pd-e2e-',
  'pd-post',
  'session-e2e-',
];

export function classifySessionTraffic(
  hostKind: SessionTrafficHostKind,
  sessionId: unknown,
): SessionTrafficClass {
  if (typeof sessionId !== 'string' || sessionId.length === 0) return 'unknown';
  if (hostKind === 'openclaw' && sessionId.startsWith(INTERNAL_SESSION_PREFIX)) {
    return 'internal';
  }
  for (const prefix of PROBE_SESSION_PREFIXES) {
    if (sessionId.startsWith(prefix)) return 'probe';
  }
  return 'non_internal';
}
