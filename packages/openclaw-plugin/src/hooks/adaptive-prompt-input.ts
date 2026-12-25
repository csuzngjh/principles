import type { ActivatedPrinciple } from '@principles/core/runtime';
import type { AdaptivePriorityProvider } from '@principles/host-runtime';
import { isMinimalTrigger } from '@principles/core/prompt-builder';
import type { PluginHookAgentContext, PluginHookBeforePromptBuildEvent } from '../openclaw-sdk.js';
import { getOwnValue, resolveCurrentUserMessage } from './prompt-helpers.js';
import { isMachineGeneratedUserTurn, isUserInteractionTrigger } from '../core/signal-collector-host.js';

type PromptInput =
  | { kind: 'identified_instruction'; text: string; id: string }
  | { kind: 'unidentified_instruction' | 'prepared_context'; text: string }
  | { kind: 'unavailable' };

/** Classification of the input for advisory scoring, NOT an admission or historical identity. */
export function classifyAdaptivePromptInput(event: PluginHookBeforePromptBuildEvent, context: PluginHookAgentContext): PromptInput {
  const sessionId = context.sessionId;
  const provenance = getOwnValue(getOwnValue(context, 'inputProvenance'), 'kind');
  if (!sessionId?.trim() || !isUserInteractionTrigger(context.trigger) ||
      isMinimalTrigger(context.trigger, sessionId) || (typeof provenance === 'string' && provenance !== 'external_user')) {
    return { kind: 'unavailable' };
  }
  const hasRaw = Object.hasOwn(event, 'currentUserMessage');
  const text = getOwnValue(event, hasRaw ? 'currentUserMessage' : 'prompt');
  if (typeof text !== 'string' || !text.trim() || isMachineGeneratedUserTurn(text.trim())) return { kind: 'unavailable' };
  const resolved = resolveCurrentUserMessage(event, sessionId);
  if (!resolved.message.trim() || resolved.isAgentToAgent || isMachineGeneratedUserTurn(resolved.message.trim())) return { kind: 'unavailable' };
  if (!hasRaw) return { kind: 'prepared_context', text };
  const id = getOwnValue(event, 'currentUserMessageId');
  return typeof id === 'string' && id.trim()
    ? { kind: 'identified_instruction', text, id }
    : { kind: 'unidentified_instruction', text };
}

// Explicit applicability phrases are local, bounded positive evidence. This is
// not semantic inference or a Decisions score. Do not search messages history,
// extract an alleged current task, tokenize generic fragments or use text as ID.
function normalize(text: string): string {
  return text.normalize('NFKC').toLowerCase().trim().replace(/\s+/g, ' ');
}
function specific(phrase: string): boolean {
  return phrase.length <= 160 && (/[\p{Script=Han}]{4,}/u.test(phrase) ||
    /[a-z0-9]{3,}\s+[a-z0-9]{3,}/u.test(phrase));
}
function containsPhrase(text: string, phrase: string): boolean {
  for (let index = text.indexOf(phrase); index >= 0; index = text.indexOf(phrase, index + 1)) {
    if (/[\p{Script=Han}]/u.test(phrase)) return true;
    // A Latin phrase may not match part of a longer word.
    if (!/[a-z0-9]/.test(text[index - 1] ?? '') && !/[a-z0-9]/.test(text[index + phrase.length] ?? '')) return true;
  }
  return false;
}
function contextMatches(text: string, principle: ActivatedPrinciple): boolean {
  return (principle.applicability ?? []).slice(0, 32).some((raw) => {
    const phrase = normalize(raw);
    if (specific(phrase) && containsPhrase(text, phrase)) return true;
    // An applicability sentence is often long. Two DISTINCT explicit clauses
    // from the same scenario may support an advisory context hint. A single
    // generic fragment or token overlap is insufficient.
    const clauses = [...new Set(phrase.split(/[，,；;。.!?！？：:、]+/u).map(normalize).filter(specific))];
    const distinct = clauses.filter((clause) => !clauses.some((other) => other !== clause && other.includes(clause)));
    return distinct.filter((clause) => containsPhrase(text, clause)).length >= 2;
  });
}

/** A prepared context hint may append, never displace a Native directive. */
export function selectContextRelevantGap(
  prompt: string,
  candidates: Parameters<AdaptivePriorityProvider>[1],
  options: Parameters<AdaptivePriorityProvider>[2],
): { target?: ActivatedPrinciple; reason: 'matched_context' | 'ambiguous_context' | 'no_context_match' | 'no_appendable_gap' } {
  if (prompt.length > 60_000) return { reason: 'no_context_match' };
  const normalized = normalize(prompt);
  const matches = candidates.filter((candidate) => contextMatches(normalized, candidate));
  if (matches.length !== 1) return { reason: matches.length ? 'ambiguous_context' : 'no_context_match' };
  const target = matches[0]!;
  // Context can mention past work, negations or unrelated user speech. A
  // lexical match does NOT establish the omission safety required for a swap.
  if (options.replacementByActivationId.has(target.activationId)) return { reason: 'no_appendable_gap' };
  return { target, reason: 'matched_context' };
}
