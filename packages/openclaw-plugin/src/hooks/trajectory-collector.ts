/**
 * Trajectory Collector - before_message_write hook (PRI-346, remediated).
 *
 * P0 consent re-audit remediation (2026-11-29, Fix-A/Fix-B/Fix-C): the old
 * "fallback trajectory collection" branch of this hook persisted conversation
 * body text into trajectory.db whenever llm_output was blocked by a missing
 * allowConversationAccess — an unauthorized capture path with no truncation
 * on assistant rawText and no duplicate suppression. Per the Owner's
 * fail-closed consent rule, that is GONE:
 *
 *   - Body persistence from this hook: REMOVED. Body capture happens only on
 *     the authorized paths (llm_output handler / signal collector), each of
 *     which now checks the unified authority in
 *     core/conversation-capture-auth.ts (host flag === true AND OpenClaw
 *     consent ledger = granted).
 *   - What remains here: (1) the structured CONVERSATION_HOOK_BLOCKED
 *     observability record (rc-9, ERR-002) when the host flag denies the
 *     conversation hooks, and (2) the PRI-532 self-report capture, which has
 *     its own feature-flag authority (principle_receipt_self_report) and
 *     persists only bounded matched-marker digests, never free text.
 *
 * before_message_write is NOT in OpenClaw's CONVERSATION_HOOK_NAMES, so the
 * host always delivers it; this hook is synchronous and must return
 * immediately — hence no SQLite work here at all anymore.
 *
 * JSONL writing was removed (no consumers — verified zero readers across the
 * codebase; PRI-347 already removed tool_call/llm_output JSONL writers).
 * ERR-002: fallback observations are logged, never silent.
 */

import type {
  PluginHookAgentContext,
  PluginHookBeforeMessageWriteEvent
} from '../openclaw-sdk.js';
import { SystemLogger } from '../core/system-logger.js';
import { checkConversationAccessConfig, isExplicitConversationAccessOptOut } from '../core/config-health.js';
import { recordSelfReportFromText } from '../core/principle-application-ledger.js';

/**
 * Extract text content from a message (string or content-part array).
 * Used only for the in-memory self-report scan below — never persisted from
 * this hook.
 */
function extractContent(content: unknown): string {
  if (typeof content === 'string') {
    return content;
  }
  if (Array.isArray(content)) {
    return content
      .filter((part: unknown) => part && typeof part === 'object' && (part as { type?: string }).type === 'text')
      .map((part: unknown) => (part as { text: string }).text)
      .join('\n');
  }
  return '';
}

/**
 * PRI-346 (remediated): observation-only message write hook.
 *
 * De-duplication contract is unchanged: when the host flag authorizes the
 * conversation hooks, llm_output is the authoritative capture path and this
 * hook does nothing. When the flag does NOT authorize them, this hook used to
 * write body text as a fallback — that branch is removed (unauthorized
 * capture); only the structured observability record and the separately
 * flag-gated self-report scan remain.
 */
export function handleBeforeMessageWrite(
  event: PluginHookBeforeMessageWriteEvent,
  ctx: PluginHookAgentContext & { workspaceDir?: string; pluginConfig?: unknown }
): void {
  const { workspaceDir } = ctx;
  if (!workspaceDir) return;

  const msg = event.message;
  if (!msg || !msg.role) return;

  // Only observe user and assistant messages
  if (msg.role !== 'user' && msg.role !== 'assistant') return;

  const accessCheck = checkConversationAccessConfig(ctx.pluginConfig);
  // An explicit `false` is the Owner's opt-out decision: honor it silently.
  if (isExplicitConversationAccessOptOut(ctx.pluginConfig)) {
    return;
  }
  if (accessCheck.authorized) {
    // llm_output is working — no-op (de-dup, case D).
    return;
  }

  const content = extractContent(msg.content);

  if (msg.role === 'assistant') {
    // PRI-532: self-report capture has its OWN authority (feature flag
    // principle_receipt_self_report) and persists only bounded matched-marker
    // digests — it is not conversation body ingestion.
    const captureSessionId = ctx.sessionId ?? (event.sessionKey as string | undefined) ?? 'unknown';
    try {
      recordSelfReportFromText(workspaceDir, content, captureSessionId, ctx.logger);
    } catch {
      // capture must never block the sync before_message_write hook
    }
  }

  // ERR-002: Structured observability — the host denies the conversation
  // hooks; nothing is captured from this hook. No silent fallback.
  SystemLogger.log(workspaceDir, 'CONVERSATION_HOOK_BLOCKED', JSON.stringify({
    reason: accessCheck.reason,
    nextAction: accessCheck.nextAction,
    hook: 'llm_output',
    role: msg.role,
  }));
}
