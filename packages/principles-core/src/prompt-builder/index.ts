/**
 * @principles/core/prompt-builder — Pure prompt-building primitives.
 *
 * Framework-agnostic prompt injection logic extracted from the OpenClaw plugin.
 * These functions have no I/O dependencies and can be used by any host.
 *
 * Phase: PRI-75 Prompt Injection SDK Migration Phase 1 (attitude/correction/minimal/size)
 *        PRI-75 Prompt Injection SDK Migration Phase 2 (principle selection)
 *        PRI-75 Prompt Injection SDK Migration Phase 3 (routing guidance)
 *        PRI-74 Routing Guidance Migration (follow-up to PRI-75 Phase 3)
 *        PRI-81 Focus Compression Migration (Phase B)
 */

// Types
export type { SizeGuardOptions, TruncateResult } from './types.js';
export type { RoutingInput, RoutingClassification } from './routing-guidance.js';
export type { CoreLogger, ModelConfigObject } from './model-config.js';

// Functions
export { detectCorrectionCue } from './correction-cue.js';
export { escapeXml } from './xml-escape.js';
export { extractMessageContent } from './message-extraction.js';
export { isMinimalTrigger } from './minimal-trigger.js';
export { truncateInjectionToBudget } from './size-guard.js';
export { containsKeyword, computeCombinedText, classifyTaskKind, buildReason, buildBlockers, READER_KEYWORDS, EDITOR_KEYWORDS, HIGH_ENTROPY_KEYWORDS } from './routing-guidance.js';
export { isValidModelFormat, resolveModelFromConfig } from './model-config.js';


// Principle Context (SPEC v1.1 §8.3): only the display helpers used by the
// surviving status/history/rollback commands remain on the focus source file.
export { extractVersion, extractDate } from './focus-compression.js';
