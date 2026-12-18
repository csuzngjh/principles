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
  type IntentDocReadReason,
  type IntentDocReadResult,
  type IntentDocReference,
  type IntentDocSections,
  type IntentDocWarning,
  type IntentLang,
} from '@principles/core/runtime';
import { createHostIntentDocReader } from '@principles/host-runtime';
import { loadPdConfigForPlugin } from './pd-config-loader.js';

export { resetHostIntentDocCacheForTest as resetIntentDocCacheForTest } from '@principles/host-runtime';

export type SafeReadIntentDocReason = IntentDocReadReason;

export interface IntentDoc extends IntentDocReference {
  /** Parsed sections from the raw content. */
  sections: IntentDocSections;
  /** ISO timestamp when the doc was read. */
  readAt: string;
  /** Validation warnings (missing/empty/too_vague sections). */
  warnings: IntentDocWarning[];
}

export interface SafeReadIntentDocResult extends Omit<IntentDocReadResult, 'doc'> {
  /** The parsed IntentDoc, present only when ok=true. */
  doc?: IntentDoc;
  /** Validation warnings (always present, empty when no warnings). */
  warnings: IntentDocWarning[];
}

// The projection lives only as long as the shared cached reference. Using a
// WeakMap also keeps the parsed object and its read timestamp stable on hits.
const parsedDocs = new WeakMap<IntentDocReference, IntentDoc>();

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
