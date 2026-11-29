import {
  sanitizeString as coreSanitizeString,
  sanitizeValue as coreSanitizeValue,
  sanitizeToolParams as coreSanitizeToolParams,
  convergePath,
  MAX_EVIDENCE_VALUE_CHARS,
} from '@principles/core/runtime';

const INTERNAL_TAG_PATTERNS = [
  /\[EMOTIONAL_DAMAGE_DETECTED(?::(?:mild|moderate|severe))?\]/gi,
  /\[EMPATHY_ROLLBACK_REQUEST\]/gi,
  /<empathy\s+[^>]*\/?>(?:<\/empathy>)?/gi,
];

/**
 * Type predicate: true if msg is an assistant message with content.
 * Used for safe narrowing after spread operations on message union.
 */
function isAssistantMessageWithContent(
  msg: unknown
): msg is { role: 'assistant'; content: string } {
  return (
    msg !== null &&
    typeof msg === 'object' &&
    (msg as { role?: string }).role === 'assistant' &&
    typeof (msg as { content?: unknown }).content === 'string'
  );
}

// Re-export core constants and functions for backward compatibility
export { MAX_EVIDENCE_VALUE_CHARS, convergePath };

/**
 * Sanitize a single string value for evidence storage.
 * Delegates to core sanitizer with optional workspaceDir for path convergence.
 */
export function sanitizeForEvidence(value: unknown, workspaceDir?: string): string {
  if (value === null || value === undefined) return '';
  return coreSanitizeString(String(value), workspaceDir);
}

/**
 * Recursively sanitize any value for evidence storage.
 * Delegates to core sanitizer.
 */
export function sanitizeValueForEvidence(value: unknown, workspaceDir?: string): unknown {
  return coreSanitizeValue(value, 0, workspaceDir);
}

/**
 * Sanitize tool-call params for evidence/trajectory storage.
 * Delegates to core sanitizer — accepts unknown, runtime-validates.
 *
 * ERR-001: no `as` casts on input
 * ERR-055: ANY-segment sensitive field matching
 * ERR-056: token redaction on ALL strings via recursive sanitizeValue
 */
export function sanitizeToolParamsForEvidence(
  params: unknown,
  workspaceDir?: string,
): Record<string, unknown> {
  return coreSanitizeToolParams(params, workspaceDir);
}

/**
 * REMOVED (Fix-G, P0 consent re-audit 2026-11-29): the former
 * `handleBeforeMessageWrite` in this file was a SECOND before_message_write
 * handler that was never registered (index.ts registers only
 * trajectory-collector's). Dead code is a bypass-shaped trap: an auditor can
 * not tell from the surface list whether it ran. It is deleted, not
 * registered — the sanitizer functions below remain the single in-repo
 * authority for evidence-text sanitization.
 */
export function sanitizeAssistantText(text: string): string {
  let result = text;
  for (const pattern of INTERNAL_TAG_PATTERNS) {
    result = result.replace(pattern, '');
  }
  return result
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}


