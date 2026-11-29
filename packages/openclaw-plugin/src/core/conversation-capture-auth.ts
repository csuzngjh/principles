/**
 * Unified conversation-capture authorization for the OpenClaw plugin (P0
 * consent re-audit remediation, Fix-A).
 *
 * Owner rule (2026-11-29 directive §2.2A): conversation body text may be
 * persisted ONLY with explicit valid authorization. Every capture surface in
 * this plugin (before_message_write fallback, before_prompt_build signal
 * collector, llm_output, lifecycle transcript reads) must ask this ONE
 * authority — no hook may have its own weaker gate.
 *
 * Both halves must hold:
 *   1. HOST FLAG — plugins.entries.principles-disciple.hooks.allowConversationAccess
 *      must be EXACTLY true. Absent and false both deny (absent was previously
 *      silently auto-granted at import time; that auto-grant is removed).
 *   2. CONSENT LEDGER — the workspace conversation-ingestion-consent.json v3
 *      record for hostKind 'openclaw' must be decision=granted
 *      (readSourceMaterialAuthorization is per-call, fail-closed on
 *      missing/pending/revoked/failed/unreadable).
 *
 * Body capture here means persisting conversation text or body-derived
 * fields. Fact-only metadata (session/turn/time, usage counters, bounded
 * self-report marker digests under their own flag) is not body capture.
 */
import { checkConversationAccessConfig } from './config-health.js';
import { readSourceMaterialAuthorization } from '@principles/host-runtime';

export interface ConversationCaptureAuthResult {
  readonly authorized: boolean;
  /** Structured denial reason (rc-9) — 'host_flag:<reason>' or 'consent:<reason>'. */
  readonly reason?: string;
}

export function isConversationCaptureAuthorized(
  workspaceDir: string,
  pluginConfig: unknown,
): ConversationCaptureAuthResult {
  const flag = checkConversationAccessConfig(pluginConfig);
  if (!flag.authorized) {
    return { authorized: false, reason: `host_flag:${flag.reason ?? 'not_true'}` };
  }
  const consent = readSourceMaterialAuthorization({ workspaceDir, hostKind: 'openclaw' });
  if (consent.status === 'blocked') {
    return { authorized: false, reason: `consent:${consent.reason}` };
  }
  return { authorized: true };
}
