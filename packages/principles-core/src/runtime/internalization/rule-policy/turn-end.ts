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
  /** Latest successful write/edit completion time observed in this run, ISO when the host timestamp is parseable. */
  readonly latestWriteCompletedAt?: string;
}

export interface CodeModeRecognizedWrite {
  readonly kind: 'write' | 'edit';
  /** Literal target path when the recognizer proved one. */
  readonly path?: string;
  /** False means the program contains a write/edit call but its target is not a proven literal. */
  readonly targetProven: boolean;
}

/**
 * Structured projection of write/edit calls inside one Code Mode program.
 * `complete` means the recognizer inspected the whole program; `incomplete`
 * means parsing or a safety budget prevented a full inspection, so `reason`
 * is part of the evidence contract rather than an implementation detail.
 */
export interface CodeModeWriteRecognition {
  readonly status: 'complete' | 'incomplete';
  readonly writes: readonly CodeModeRecognizedWrite[];
  readonly reason?: string;
}

export type CodeModeWriteRecognizer = (code: unknown) => CodeModeWriteRecognition;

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

function successByToolCall(messages: readonly unknown[]): { readonly byId: ReadonlyMap<string, { readonly successful: boolean; readonly timestamp: unknown }>; readonly malformed: boolean } {
  const outcomes = new Map<string, { readonly successful: boolean; readonly timestamp: unknown }[]>();
  let malformed = false;
  for (const message of messages) {
    if (!rec(message) || message.role !== 'toolResult') continue;
    if (!nonempty(message.toolCallId) || typeof message.isError !== 'boolean') {
      malformed = true;
      continue;
    }
    const existing = outcomes.get(message.toolCallId) ?? [];
    existing.push({ successful: message.isError === false, timestamp: message.timestamp });
    outcomes.set(message.toolCallId, existing);
  }
  const byId = new Map<string, { readonly successful: boolean; readonly timestamp: unknown }>();
  for (const [id, values] of outcomes) {
    if (values.length === 1 && values.every((value) => value.successful === values[0]?.successful)) byId.set(id, values[0] as { readonly successful: boolean; readonly timestamp: unknown });
    else malformed = true;
  }
  return { byId, malformed };
}

function completionTime(value: unknown): string | null {
  const date = typeof value === 'number' && Number.isFinite(value)
    ? new Date(value)
    : typeof value === 'string'
      ? new Date(value)
      : null;
  return date !== null && Number.isFinite(date.getTime()) ? date.toISOString() : null;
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
  let latestWriteCompletedAt: string | undefined;

  let incompleteRecognitionReason: string | null = null;

  for (const message of input.messages) {
    for (const call of toolCallsOf(message)) {
      const kind = input.toolSemantics.resolve(call.toolName);
      const writeCandidates: { readonly params: Record<string, unknown>; readonly targetProven?: boolean }[] = [];
      if (kind === 'write') writeCandidates.push({ params: call.params });
      if (kind === 'execute' && input.recognizeCodeModeWrite !== undefined) {
        const execOutcomeKnown = call.id !== null && success.byId.has(call.id);
        const execOutcome = call.id === null ? undefined : success.byId.get(call.id);
        const execProvenFailed = execOutcomeKnown && execOutcome?.successful === false;
        if (!execProvenFailed) {
          let recognized: ReturnType<CodeModeWriteRecognizer>;
          try {
            recognized = input.recognizeCodeModeWrite(call.params.code);
          } catch {
            recognized = { status: 'incomplete', writes: [], reason: 'code_mode_write_recognizer_threw' };
          }
          if (recognized.status === 'incomplete') {
            malformedWriteEvidence = true;
            incompleteRecognitionReason ??= recognized.reason ?? 'code_mode_write_recognition_incomplete';
          }
          for (const write of recognized.writes) {
            writeCandidates.push({
              params: write.path === undefined ? call.params : { ...call.params, path: write.path },
              targetProven: write.targetProven,
            });
          }
        }
      }
      if (writeCandidates.length === 0) continue;

      const outcomeKnown = call.id !== null && success.byId.has(call.id);
      const outcome = call.id === null ? undefined : success.byId.get(call.id);
      const successful = outcomeKnown && outcome?.successful === true;
      if (!successful) {
        if (!outcomeKnown) unprovenWriteExecutions += writeCandidates.length;
        continue;
      }

      const completedAt = completionTime(outcome?.timestamp);
      if (completedAt !== null && (latestWriteCompletedAt === undefined || completedAt > latestWriteCompletedAt)) latestWriteCompletedAt = completedAt;
      for (const candidate of writeCandidates) {
        successfulWriteCalls += 1;
        const action = buildRuleHostAction(call.toolName, candidate.params, input.projectRoot, {
          canonicalKind: 'write',
          writePayloadFormat: input.toolSemantics.resolveWritePayloadFormat(call.toolName),
          platform: input.platform ?? process.platform,
        });
        const targetProven = candidate.targetProven === false
          ? false
          : Array.isArray(action.targetPaths) && action.targetPaths.length > 0;
        if (!targetProven || isExempt(action.targetPaths ?? [], input.effectiveExemptPrefixes) === false) {
          deliverableWrites.push({
            toolName: call.toolName,
            targetProven,
            ...(targetProven ? { targetPaths: action.targetPaths } : {}),
          });
        }
      }
      if (call.id === null || !success.byId.has(call.id)) malformedWriteEvidence = true;
    }
  }

  const evidenceIncomplete = malformedWriteEvidence || unprovenWriteExecutions > 0;
  const hasWrites: TurnEndWriteState = evidenceIncomplete
    ? 'unknown'
    : deliverableWrites.length > 0 ? 'yes' : 'no';
  return {
    hasWrites,
    finalAssistantHasToolCall,
    deliverableWrites,
    successfulWriteCalls,
    unprovenWriteExecutions,
    unavailableReason: evidenceIncomplete
      ? incompleteRecognitionReason ?? 'write_execution_evidence_incomplete'
      : null,
    ...(latestWriteCompletedAt === undefined ? {} : { latestWriteCompletedAt }),
  };
}

/** Expression value for `turn.hasWrites`; incomplete evidence remains an explicit unknown marker. */
export function turnHasWritesFactValue(analysis: TurnEndMessagesAnalysis): boolean | { readonly unknown: true; readonly reason: string } {
  if (analysis.hasWrites === 'yes') return true;
  if (analysis.hasWrites === 'no') return false;
  return { unknown: true, reason: analysis.unavailableReason ?? 'write_execution_evidence_incomplete' };
}
