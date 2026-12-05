import type { PluginHookLlmOutputEvent, PluginHookAgentContext, TokenUsage } from '../openclaw-sdk.js';
import { trackLlmOutput, getInjectedPrincipleIds } from '../core/session-tracker.js';
import { WorkspaceContext } from '../core/workspace-context.js';
import { sanitizeAssistantText } from './message-sanitize.js';
import { isConversationCaptureAuthorized } from '../core/conversation-capture-auth.js';
import { recordSelfReportFromText } from '../core/principle-application-ledger.js';

/**
 * Extract enhanced fields from lastAssistant (complete AssistantMessage) in hook payload.
 * Pure function — no I/O, no side effects. ERR-001 compliant.
 */
export function extractAssistantEnhancedFields(lastAssistant: unknown): {
    stopReason: string | null;
    thinkingBlocksCount: number | null;
} {
    if (!lastAssistant || typeof lastAssistant !== 'object' || Array.isArray(lastAssistant)) {
        return { stopReason: null, thinkingBlocksCount: null };
    }

    const obj = lastAssistant as Record<string, unknown>;

    // stopReason: typeof guard
    const stopReason = typeof obj.stopReason === 'string' ? obj.stopReason : null;

    // thinkingBlocksCount: iterate content array, count thinking/redacted_thinking blocks
    let thinkingBlocksCount: number | null = null;
    if (Array.isArray(obj.content)) {
        let count = 0;
        for (const block of obj.content) {
            if (block && typeof block === 'object' && !Array.isArray(block)) {
                const blockType = (block as Record<string, unknown>).type;
                if (blockType === 'thinking' || blockType === 'redacted_thinking') {
                    count++;
                }
            }
        }
        thinkingBlocksCount = count;
    }

    return { stopReason, thinkingBlocksCount };
}

export function handleLlmOutput(
    event: PluginHookLlmOutputEvent,
    ctx: PluginHookAgentContext & { workspaceDir?: string; pluginConfig?: unknown }
): void {
    if (!ctx.workspaceDir || !ctx.sessionId) return;

    // Fix-A (P0 consent re-audit 2026-11-29): the host only delivers
    // llm_output when allowConversationAccess === true, but the host flag alone
    // is NOT consent. Body persistence additionally requires the workspace
    // consent ledger to be granted; without it this handler keeps the usage
    // counters and the (separately flag-gated) self-report scan, and persists
    // NO assistant text anywhere.
    const captureAuth = isConversationCaptureAuthorized(ctx.workspaceDir, ctx.pluginConfig);

    const wctx = WorkspaceContext.fromHookContext(ctx);
    const {config} = wctx;

    // Track this turn in the core session memory
    const trigger = (event as { trigger?: string }).trigger ?? undefined;
    const usage = event.usage as TokenUsage | undefined;
    const sessionId = (ctx as { sessionId?: string }).sessionId ?? 'unknown';
    const workspaceDir = (ctx as { workspaceDir?: string }).workspaceDir;
    const sessionKey = (ctx as { sessionKey?: string }).sessionKey ?? 'unknown';
    trackLlmOutput(sessionId, usage, config, workspaceDir, sessionKey, trigger);

    // We need actual assistant text to analyze
    if (!event.assistantTexts || event.assistantTexts.length === 0) return;

    const text = event.assistantTexts.join('\n');

    // PRI-532: capture agent self-report 📌 lines into the receipt ledger
    // (flag-gated inside the helper; never throws; 60s flag cache; persists a
    // sha256 fingerprint only — F13 — never verbatim text).
    try {
        recordSelfReportFromText(workspaceDir ?? '', text, ctx.sessionId, (ctx as { logger?: { warn?: (m: string) => void } }).logger);
    } catch {
        // capture must never affect the trajectory/observability path (rc-9 is
        // handled per-row inside the helper; this guard is for the scan itself)
    }
    const enhancedFields = extractAssistantEnhancedFields(event.lastAssistant);
    const createdAt = new Date().toISOString();
    if (!captureAuth.authorized) {
        // rc-9: observable, structured denial — no body persistence this turn.
        (ctx as { logger?: { warn?: (m: string) => void } }).logger?.warn?.(
            `[PD:LLM] assistant body capture denied: ${captureAuth.reason} (usage/self-report recorded, trajectory body skipped)`,
        );
        return;
    }
    try {
        wctx.trajectory?.recordAssistantTurn?.({
            sessionId: ctx.sessionId,
            runId: event.runId ?? 'unknown',
            provider: event.provider ?? 'unknown',
            model: event.model ?? 'unknown',
            rawText: text,
            sanitizedText: sanitizeAssistantText(text),
            usageJson: event.usage || {},
            empathySignalJson: {}, // Historical NOT NULL JSON column; no signal is derived here.
            stopReason: enhancedFields.stopReason,
            thinkingBlocksCount: enhancedFields.thinkingBlocksCount,
            createdAt,
        });
    } catch (error) {
        ctx.logger?.warn?.(`[PD:LLM] Failed to persist assistant turn to trajectory: ${String(error)}`);
    }

    // PRI-768 v5 follow-up: task_outcomes had schema + writer API but ZERO
    // production callers, so the terminal node of the evidence chain
    // (user_turn → … → effect receipt → outcome) was never recorded. Write
    // one bounded outcome row per turn that produced assistant output:
    // ids come from the shared injection container the prompt hook populates
    // (same source as presence receipts), taskId is the host run id so the
    // row joins assistant_turns.run_id. Observability only — never throws.
    try {
        const injectedIds = getInjectedPrincipleIds(sessionId);
        wctx.trajectory?.recordTaskOutcome?.({
            sessionId,
            taskId: event.runId ?? null,
            outcome: 'completed',
            summary: text.slice(0, 400),
            principleIdsJson: injectedIds ?? [],
        });
    } catch (error) {
        ctx.logger?.warn?.(`[PD:LLM] Failed to record task outcome: ${String(error)}`);
    }

    // ── Pain emission (SPEC PD-PAIN-SEMANTICS-AND-DETECTION-ARCHITECTURE-001
    // Phase 0): the legacy Semantic Confusion detection path (DetectionService
    // funnel) was retired — error is not Pain. Its detection branch and Pain
    // writes are gone; GFI was removed entirely in GFI-COMPLETE-REMOVAL-001.
    // Natural-language empathy rollback was retired with the legacy empathy
    // event store; the tag remains sanitizer-only evidence text, never a
    // control operation.

}
