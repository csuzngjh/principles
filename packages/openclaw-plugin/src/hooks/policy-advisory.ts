/**
 * RulePolicyV2 reminder delivery for OpenClaw (SPEC-PD-RULE-POLICY-001 Requirement 12.5, design §13, V13).
 *
 * Channel: the gate decides in `before_tool_call`; OpenClaw has no way to add text to a call it lets
 * through from there. The synchronous `tool_result_persist` hook can: it receives the toolResult
 * message before it is appended to the session (so the model sees it on its next step) and a returned
 * `{ message }` replaces it. Both hooks carry the same physical `toolCallId` (OpenClaw
 * src/plugins/hook-types.ts, src/agents/session-tool-result-guard.ts), and `before_tool_call` always
 * precedes the result, so the reminder is staged by `toolCallId` and appended when the result arrives.
 *
 * The staged map is a process-local, bounded, expiring hand-over, never a source of truth: the reminder
 * text lives only in the gate result. A reminder that cannot be delivered is logged with its reason and
 * next action and leaves the durable degraded-enforcement marker (no silent fallback, rc-9).
 */
import { confirmPolicyAdvisoryDelivered, liveAdvisoryOf, liveAdvisoryRuleIdsOf, recordDegradedEnforcement } from '@principles/host-runtime';
import type { HostEventResult } from '@principles/core/host';
import type {
  PluginHookBeforeToolCallEvent,
  PluginHookToolContext,
  PluginHookToolResultPersistContext,
  PluginHookToolResultPersistEvent,
  PluginHookToolResultPersistResult,
} from '../openclaw-sdk.js';

const MAX_PENDING = 64;
const PENDING_TTL_MS = 10 * 60 * 1000;
const MAX_REASON = 300;

interface PendingAdvisory {
  text: string;
  toolName: string;
  workspaceDir: string | undefined;
  sessionId: string | undefined;
  ruleIds: readonly string[];
  stagedAt: number;
}

export interface PolicyAdvisoryLogger {
  warn?: (message: string) => void;
}

export interface PolicyAdvisoryChannel {
  /** Called with every allowed gate result of `before_tool_call`; stages the live reminder, if any. */
  stage(event: PluginHookBeforeToolCallEvent, context: PluginHookToolContext, result: HostEventResult): void;
  /** The `tool_result_persist` handler: appends the staged reminder to this call's toolResult. */
  appendToToolResult(event: PluginHookToolResultPersistEvent, context: PluginHookToolResultPersistContext): PluginHookToolResultPersistResult | undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonBlank(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value : undefined;
}

export function createPolicyAdvisoryChannel(logger: PolicyAdvisoryLogger | undefined, now: () => number = Date.now): PolicyAdvisoryChannel {
  const pending = new Map<string, PendingAdvisory>();

  const degrade = (workspaceDir: string | undefined, reason: string, nextAction: string): void => {
    const bounded = reason.slice(0, MAX_REASON);
    logger?.warn?.(`[PD:policy-advisory] ${bounded}; nextAction=${nextAction}`);
    if (workspaceDir !== undefined) recordDegradedEnforcement(workspaceDir, bounded);
  };

  const prune = (at: number): void => {
    for (const [id, entry] of pending) {
      if (at - entry.stagedAt > PENDING_TTL_MS) pending.delete(id);
    }
  };

  return {
    stage(event, context, result) {
      const text = liveAdvisoryOf(result);
      if (text === undefined) return;
      const workspaceDir = nonBlank(context.workspaceDir);
      const toolCallId = nonBlank(event.toolCallId) ?? nonBlank(context.toolCallId);
      if (toolCallId === undefined) {
        degrade(
          workspaceDir,
          `advisory_delivery_unavailable: before_tool_call of ${event.toolName} carried no toolCallId, so the reminder cannot be matched to its result`,
          'upgrade OpenClaw to a build whose before_tool_call carries toolCallId; until then the rule only observes on this host',
        );
        return;
      }
      const at = now();
      prune(at);
      if (pending.size >= MAX_PENDING) {
        const [oldest] = pending.keys();
        if (oldest !== undefined) pending.delete(oldest);
        degrade(workspaceDir, 'advisory_delivery_unavailable: too many reminders waiting for their tool results, the oldest was dropped', 'check that tool results of allowed calls reach tool_result_persist');
      }
      pending.set(toolCallId, { text, toolName: event.toolName, workspaceDir, sessionId: nonBlank(context.sessionId), ruleIds: liveAdvisoryRuleIdsOf(result), stagedAt: at });
    },

    appendToToolResult(event, context) {
      const toolCallId = nonBlank(event.toolCallId) ?? nonBlank(context.toolCallId);
      if (toolCallId === undefined) return undefined;
      const entry = pending.get(toolCallId);
      if (entry === undefined) return undefined;
      pending.delete(toolCallId);
      if (now() - entry.stagedAt > PENDING_TTL_MS) {
        degrade(entry.workspaceDir, `advisory_delivery_unavailable: the result of ${entry.toolName} arrived after the reminder expired`, 'the reminder was dropped; no action unless this repeats');
        return undefined;
      }
      const resultToolName = nonBlank(event.toolName) ?? nonBlank(context.toolName);
      if (event.isSynthetic === true || (resultToolName !== undefined && resultToolName !== entry.toolName)) {
        degrade(entry.workspaceDir, `advisory_delivery_unavailable: the result for ${entry.toolName} is not that tool's own result (synthetic or other tool)`, 'the reminder was dropped for this call; no action unless this repeats');
        return undefined;
      }
      const { message } = event;
      if (!isRecord(message) || message.role !== 'toolResult' || !Array.isArray(message.content)) {
        degrade(entry.workspaceDir, `advisory_delivery_unavailable: the result of ${entry.toolName} is not a toolResult message with content blocks`, 'report the OpenClaw toolResult shape; the rule only observes for this call');
        return undefined;
      }
      // The synchronous host contract replaces/appends the returned message. Reaching this
      // return is the strongest delivery boundary OpenClaw exposes; only now count the reminder.
      if (entry.workspaceDir === undefined || entry.sessionId === undefined) {
        degrade(entry.workspaceDir, `advisory_delivery_unconfirmed: the staged reminder of ${entry.toolName} lacks workspace or session identity`, 'the reminder is delivered but cannot count toward escalation; inspect the OpenClaw hook context');
      } else {
        const confirmation = confirmPolicyAdvisoryDelivered({
          workspaceDir: entry.workspaceDir,
          projectWorkspacePath: entry.workspaceDir,
          hostKind: 'openclaw',
          hostSessionId: entry.sessionId,
          toolCallId,
          ruleIds: entry.ruleIds,
        });
        if (!confirmation.ok) {
          degrade(entry.workspaceDir, `advisory_delivery_unconfirmed: ${confirmation.reason}`, 'the reminder is delivered but cannot count toward escalation; inspect state.db writability');
        } else if (confirmation.ruleIds.length === 0) {
          degrade(entry.workspaceDir, 'advisory_delivery_unconfirmed: no unconfirmed ledger reminder matched this physical tool call', 'the reminder is delivered but cannot count toward escalation; inspect gate ledger warnings for the call');
        }
      }
      return { message: { ...message, content: [...message.content, { type: 'text', text: entry.text }] } };
    },
  };
}
