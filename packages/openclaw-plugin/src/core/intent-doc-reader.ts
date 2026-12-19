/**
 * OpenClaw's INTENT.md presentation adapter. The shared reader owns bounded
 * reads, identity validation, and hashing. OpenClaw still reads its current
 * workspace config, and the prompt builder still owns escaping and limits.
 */
import * as path from 'node:path';
import {
  getIntentFilename,
  parseIntentDocSections,
  validateIntentDocSections,
  type IntentDocReference,
  type IntentDocSections,
  type IntentDocWarning,
  type IntentLang,
} from '@principles/core/runtime';
import { createHostIntentDocReader, resetHostIntentDocCacheForTest } from '@principles/host-runtime';
import { loadPdConfigForPlugin } from '@principles/host-runtime';

export type SafeReadIntentDocReason =
  | 'flag_disabled'
  | 'not_found'
  | 'oversized'
  | 'read_error';

export interface IntentDoc {
  /** Raw INTENT.md content (unescaped — caller escapes for prompt injection). */
  raw: string;
  /** Parsed sections from the raw content. */
  sections: IntentDocSections;
  /** SHA-256 content hash for deduplication and audit. */
  contentHash: string;
  /** Absolute path to the INTENT.md file. */
  path: string;
  /** ISO timestamp when the doc was read. */
  readAt: string;
  /** Validation warnings (missing/empty/too_vague sections). */
  warnings: IntentDocWarning[];
}

export interface SafeReadIntentDocResult {
  /** True when the doc was successfully read and parsed. */
  ok: boolean;
  /** True when the INTENT.md file exists on disk. */
  found: boolean;
  /** True when the intent_engineering flag is enabled. */
  flagEnabled: boolean;
  /** The parsed IntentDoc, present only when ok=true. */
  doc?: IntentDoc;
  /** Structured reason for a degraded path (present when ok=false). */
  reason?: SafeReadIntentDocReason;
  /** Next action for the operator (present when ok=false). */
  nextAction?: string;
  /** Validation warnings (always present, empty when no warnings). */
  warnings: IntentDocWarning[];
}

// The projection lives only as long as the shared cached reference. Using a
// WeakMap also keeps the parsed object and its read timestamp stable on hits.
const parsedDocs = new WeakMap<IntentDocReference, IntentDoc>();

export function resetIntentDocCacheForTest(workspaceDir?: string, lang?: IntentLang): void {
  resetHostIntentDocCacheForTest(workspaceDir, lang);
}

export function safeReadIntentDoc(
  workspaceDir: string,
  lang: IntentLang,
  options?: { logger?: { debug?: (msg: string) => void; warn?: (msg: string) => void } },
): SafeReadIntentDocResult {
  const logger = options?.logger;
  const config = loadPdConfigForPlugin(workspaceDir);
  if (!config.ok) {
    logger?.warn?.(`[PD:Config] Config validation failed: ${config.errors.map((error) => error.reason).join('; ')} — using defaults`);
  }
  const readAt = Date.now();
  const result = createHostIntentDocReader({
    workspaceDir,
    effectiveConfig: config.effective,
    lang,
    logger: {
      warn: (message) => logger?.warn?.(
        message.replace(/^\[host-runtime:intent\] read failed:/, '[PD:Intent] safeReadIntentDoc failed:')
          .replace(/^\[host-runtime:intent\]/, '[PD:Intent]'),
      ),
    },
  }).readIntentDoc();

  const { doc: reference, ...status } = result;
  if (status.reason === 'flag_disabled') {
    return {
      ...status,
      nextAction: `Enable the intent_engineering feature flag in .pd/config.yaml to read ${getIntentFilename(lang)}.`,
      warnings: [],
    };
  }
  if (!status.ok || !reference) return { ...status, warnings: [] };
  let doc = parsedDocs.get(reference);
  if (doc === undefined) {
    try {
      const sections = parseIntentDocSections(reference.raw);
      doc = {
        ...reference,
        // Keep the adapter's existing presentation path for all callers.
        path: path.join(workspaceDir, '.principles', getIntentFilename(lang)),
        sections,
        readAt: new Date(readAt).toISOString(),
        warnings: validateIntentDocSections(sections),
      };
      parsedDocs.set(reference, doc);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logger?.warn?.(`[PD:Intent] safeReadIntentDoc failed: workspace=${workspaceDir}, lang=${lang}, error=${message}`);
      return {
        ok: false,
        found: false,
        flagEnabled: true,
        reason: 'read_error',
        nextAction: `Check filesystem permissions for .principles/${getIntentFilename(lang)}.`,
        warnings: [],
      };
    }
  }
  return { ...status, doc, warnings: doc.warnings };
}
