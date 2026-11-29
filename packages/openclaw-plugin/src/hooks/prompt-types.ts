/**
 * Type definitions for prompt assembly.
 *
 * Extracted from hooks/prompt.ts per PRI-444 to enable independent testing
 * of pure-logic helpers without importing the full hook module.
 *
 * ERR checklist:
 * EP-01: All unknown inputs use typeof/Object.hasOwn guards, never `as`
 * EP-03: Pure functions never swallow errors silently
 * EP-09: Pure functions are independently unit-testable without mocks
 */

import type { PluginLogger, OpenClawPluginApi } from '../openclaw-sdk.js';

/** Cached file entry for TTL-based file reading. */
export interface CachedFile {
  content: string;
  mtime: number;   // file modification time at read
  loadedAt: number; // when we cached it
}

/** Per-workspace empathy session state. */
export interface EmpathySessionState {
  turnCounter: number;
  keywordCache: { store: unknown; lang: string } | null;
}

/** API surface exposed to the prompt hook by the plugin runtime. */
export interface PromptHookApi {
  pluginConfig?: Record<string, unknown>;
  /**
   * FULL plugin entry (including `hooks`) — the shape
   * checkConversationAccessConfig / isConversationCaptureAuthorized need.
   * `pluginConfig` above is only the entry's `config` sub-object, which is
   * NOT sufficient for the capture-authorization decision. Populated by
   * index.ts via getPluginEntry(api.config, api.id); absent = unauthorized
   * (fail-closed).
   */
  pluginEntry?: unknown;
  config?: {
    // Retired with the empathy engine (GFI-COMPLETE-REMOVAL-001); accepted so
    // legacy settings still parse, but no behavior depends on it.
    empathy_engine?: {
      enabled?: boolean;
    };
  };
  runtime: OpenClawPluginApi['runtime'];
  logger: PluginLogger;
  /** Host-declared plugin artifact root (PRI-1110 identity cross-check only). */
  rootDir?: string;
}

/** Result of extracting the user message from the raw prompt text. */
export interface ExtractedUserMessage {
  /** Cleaned user message (empty string for boot checks). */
  message: string;
  /** True if the message appears to be from another agent (skip user-interaction-only injections). */
  isAgentToAgent: boolean;
}

/** Input for formatting core principles into prompt text. */
export interface CorePrincipleEntry {
  id: string;
  text: string;
}

/** Parts assembled into appendSystemContext. Order = priority (low → high). */
export interface AppendSystemContextParts {
  behavioralConstraints?: string;
  /**
   * PRI-467: Intent Engineering friction block. Bounded + escaped INTENT.md
   * reference. Positioned as the stable reference data (lower priority than
   * principles). Only populated when intent_engineering flag is on and
   * INTENT.md is valid.
   *
   * Principle Context (SPEC v1.1 §9.2): projectContext/workingMemory parts
   * were retired with the legacy CURRENT_FOCUS injection chain.
   */
  intentBlock?: string;
  thinkingOs?: string;
  corePrinciples?: string;
}

/** Input for the heartbeat checklist wrapper. */
export interface HeartbeatChecklistInput {
  content: string;
}
