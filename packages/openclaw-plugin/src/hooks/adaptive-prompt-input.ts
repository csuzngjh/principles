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
function applicabilityPhrases(principle: ActivatedPrinciple): string[] {
  return (principle.applicability ?? []).slice(0, 32).map(normalize).filter((phrase) =>
    phrase.length <= 160 && (/[\p{Script=Han}]{4,}/u.test(phrase) ||
      /[a-z0-9]{3,}\s+[a-z0-9]{3,}/u.test(phrase)));
}
function normalize(text: string): string {
  return text.normalize('NFKC').toLowerCase().trim().replace(/\s+/g, ' ');
}
function containsPhrase(text: string, phrase: string): boolean {
  const index = text.indexOf(phrase);
  if (index < 0) return false;
  if (/[\p{Script=Han}]/u.test(phrase)) return true;
  // A Latin phrase may not match part of a longer word.
  return !/[a-z0-9]/.test(text[index - 1] ?? '') &&
    !/[a-z0-9]/.test(text[index + phrase.length] ?? '');
}

/** Local-only context hint, using the same authorized feasible plans as the Decisions path. */
export function selectContextRelevantGap(
  prompt: string,
  candidates: Parameters<AdaptivePriorityProvider>[1],
  options: Parameters<AdaptivePriorityProvider>[2],
): { target?: ActivatedPrinciple; reason: 'matched_context' | 'ambiguous_context' | 'no_context_match' } {
  // Bound work without turning a truncated partial phrase into a match.
  if (prompt.length > 60_000) return { reason: 'no_context_match' };
  const normalized = normalize(prompt);
  const matches = candidates.filter((candidate) => applicabilityPhrases(candidate).some((phrase) => containsPhrase(normalized, phrase)));
  if (matches.length !== 1) return { reason: matches.length ? 'ambiguous_context' : 'no_context_match' };
  const target = matches[0]!;
  const outgoing = options.replacementByActivationId.get(target.activationId);
  if (outgoing) {
    // Only a concrete already-authorized ordinary replacement from the packer
    // is considered. Require a different explicit applicability; missing or
    // matching applicability cannot support a local swap. Shared final
    // revalidation still enforces all authority, risk and budget constraints.
    const outgoingPhrases = applicabilityPhrases(outgoing);
    if (outgoingPhrases.length === 0 || outgoingPhrases.some((phrase) => containsPhrase(normalized, phrase))) {
      return { reason: 'ambiguous_context' };
    }
  }
  return { target, reason: 'matched_context' };
}
