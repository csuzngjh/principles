/**
 * Pure `agent_end.messages` analysis for the turn_end evaluation point.
 *
 * The host owns hook delivery and tool-result persistence. Core owns the
 * conservative semantic projection: a write counts only after successful
 * execution evidence, every unproven target is treated as a deliverable write,
 * and Code Mode recognition is injected rather than duplicated here.
 */
import { buildRuleHostAction } from '../rule-host-input-builder.js';
import type { ToolSemanticRegistry } from '../tool-semantic-registry.js';
import { matchesAnyPrefix } from './rule-policy-paths.js';

export type TurnEndWriteState = 'yes' | 'no' | 'unknown';

export interface TurnEndDeliverableWrite {
  readonly toolName: string;
  readonly targetProven: boolean;
  readonly targetPaths?: readonly string[];
}

export interface TurnEndMessagesAnalysis {
  /** yes: at least one successful non-exempt write; unknown: write execution evidence is incomplete. */
  readonly hasWrites: TurnEndWriteState;
  readonly finalAssistantHasToolCall: boolean;
  readonly deliverableWrites: readonly TurnEndDeliverableWrite[];
  readonly successfulWriteCalls: number;
  readonly unprovenWriteExecutions: number;
  readonly unavailableReason: string | null;
}

export type CodeModeWriteRecognizer = (code: unknown) => { readonly ok: true; readonly value: string } | { readonly ok: false };

function rec(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonempty(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

interface ToolCallRecord {
  readonly id: string | null;
  readonly toolName: string;
  readonly params: Record<string, unknown>;
}

function toolCallsOf(message: unknown): readonly ToolCallRecord[] {
  if (!rec(message) || message.role !== 'assistant' || !Array.isArray(message.content)) return [];
  const calls: ToolCallRecord[] = [];
  for (const block of message.content) {
    if (!rec(block) || block.type !== 'toolCall' || !nonempty(block.name)) continue;
    calls.push({
      id: nonempty(block.id) ? block.id : null,
      toolName: block.name,
      params: rec(block.arguments) ? block.arguments : {},
    });
  }
  return calls;
}

function successByToolCall(messages: readonly unknown[]): { readonly byId: ReadonlyMap<string, boolean>; readonly malformed: boolean } {
  const outcomes = new Map<string, boolean[]>();
  let malformed = false;
  for (const message of messages) {
    if (!rec(message) || message.role !== 'toolResult') continue;
    if (!nonempty(message.toolCallId) || typeof message.isError !== 'boolean') {
      malformed = true;
      continue;
    }
    const existing = outcomes.get(message.toolCallId) ?? [];
    existing.push(message.isError === false);
    outcomes.set(message.toolCallId, existing);
  }
  const byId = new Map<string, boolean>();
  for (const [id, values] of outcomes) {
    if (values.length === 1 && values.every((value) => value === values[0])) byId.set(id, values[0] === true);
    else malformed = true;
  }
  return { byId, malformed };
}

function isExempt(targetPaths: readonly string[], prefixes: readonly string[]): boolean {
  return targetPaths.every((target) => matchesAnyPrefix(target, prefixes));
}

/**
 * Analyze one OpenClaw `agent_end.messages` payload. The input is untrusted
 * host data; malformed portions degrade evidence instead of throwing.
 */
export function analyzeTurnEndMessages(input: {
  readonly messages: readonly unknown[];
  readonly toolSemantics: Pick<ToolSemanticRegistry, 'resolve' | 'resolveWritePayloadFormat'>;
  readonly projectRoot: string;
  readonly platform?: string;
  /** Built-in + host-default + rule-extra exemptions, already folded for the host platform. */
  readonly effectiveExemptPrefixes: readonly string[];
  readonly recognizeCodeModeWrite?: CodeModeWriteRecognizer;
}): TurnEndMessagesAnalysis {
  if (!Array.isArray(input.messages)) {
    return {
      hasWrites: 'unknown',
      finalAssistantHasToolCall: false,
      deliverableWrites: [],
      successfulWriteCalls: 0,
      unprovenWriteExecutions: 0,
      unavailableReason: 'agent_end_messages_not_array',
    };
  }

  const assistantMessages = input.messages.filter((message) => rec(message) && message.role === 'assistant');
  const finalAssistant = assistantMessages[assistantMessages.length - 1];
  const finalAssistantHasToolCall = toolCallsOf(finalAssistant).length > 0;
  const success = successByToolCall(input.messages);
  const deliverableWrites: TurnEndDeliverableWrite[] = [];
  let successfulWriteCalls = 0;
  let unprovenWriteExecutions = 0;
  let malformedWriteEvidence = success.malformed;

  for (const message of input.messages) {
    for (const call of toolCallsOf(message)) {
      const kind = input.toolSemantics.resolve(call.toolName);
      let writeParams: Record<string, unknown> | null = null;
      if (kind === 'write') writeParams = call.params;
      if (kind === 'execute' && input.recognizeCodeModeWrite !== undefined) {
        const recognized = input.recognizeCodeModeWrite(call.params.code);
        if (recognized.ok) writeParams = { ...call.params, path: recognized.value };
      }
      if (writeParams === null) continue;

      const outcomeKnown = call.id !== null && success.byId.has(call.id);
      const successful = outcomeKnown && success.byId.get(call.id ?? '') === true;
      if (!successful) {
        if (!outcomeKnown) unprovenWriteExecutions += 1;
        continue;
      }
      successfulWriteCalls += 1;

      const action = buildRuleHostAction(call.toolName, writeParams, input.projectRoot, {
        canonicalKind: 'write',
        writePayloadFormat: input.toolSemantics.resolveWritePayloadFormat(call.toolName),
        platform: input.platform ?? process.platform,
      });
      const targetProven = Array.isArray(action.targetPaths) && action.targetPaths.length > 0;
      if (!targetProven || isExempt(action.targetPaths ?? [], input.effectiveExemptPrefixes) === false) {
        deliverableWrites.push({
          toolName: call.toolName,
          targetProven,
          ...(targetProven ? { targetPaths: action.targetPaths } : {}),
        });
      }
      if (call.id === null || !success.byId.has(call.id)) malformedWriteEvidence = true;
    }
  }

  const hasWrites: TurnEndWriteState = deliverableWrites.length > 0
    ? 'yes'
    : malformedWriteEvidence || unprovenWriteExecutions > 0 ? 'unknown' : 'no';
  return {
    hasWrites,
    finalAssistantHasToolCall,
    deliverableWrites,
    successfulWriteCalls,
    unprovenWriteExecutions,
    unavailableReason: malformedWriteEvidence && deliverableWrites.length === 0 ? 'write_execution_evidence_incomplete' : null,
  };
}

/** Expression value for `turn.hasWrites`; incomplete evidence remains an explicit unknown marker. */
export function turnHasWritesFactValue(analysis: TurnEndMessagesAnalysis): boolean | { readonly unknown: true; readonly reason: string } {
  if (analysis.hasWrites === 'yes') return true;
  if (analysis.hasWrites === 'no') return false;
  return { unknown: true, reason: analysis.unavailableReason ?? 'write_execution_evidence_incomplete' };
}
