/**
 * Types for @principles/core/prompt-builder
 *
 * Phase: PRI-75 Prompt Injection SDK Migration Phase 1
 */

export interface SizeGuardOptions {
  /** When true, also strip thinking_os, reflection_log in addition to project_context */
  diagnosticianMode?: boolean;
  /**
   * PRI-1065: total character ceiling for all three components. Callers that
   * resolved a model-aware principle budget pass it here
   * (`resolveTotalInjectionBudgetChars`) so the ceiling grows with the window
   * instead of pinning the total to the legacy constant. Absent ⇒ the
   * policy's unknown-capacity total (11000 at v2: 4000 principle + 7000 background).
   */
  totalBudgetChars?: number;
  /** Content strings for exact-match replacement (matching plugin behavior) */
  blocks?: {
    projectContextContent?: string;
    /** PRI-467: intent block content (full buildIntentFrictionBlock output) for exact-match stripping */
    intentBlockContent?: string;
    thinkingOsContent?: string;
  };
  /**
   * Optional 4th slot (SPEC-PD-OPENCLAW-DUAL-SLOT-CONTEXT-001): per-turn dynamic
   * directives appended after the user prompt. Included in totalBudgetChars and
   * stripped whole-directive-at-a-time from the tail before diagnostician/fallback.
   */
  appendContext?: string;
}

export interface TruncateResult {
  prependSystemContext: string;
  prependContext: string;
  appendSystemContext: string;
  /** Present when `options.appendContext` was supplied. */
  appendContext?: string;
  truncated: boolean;
  truncationLog: string[];
}