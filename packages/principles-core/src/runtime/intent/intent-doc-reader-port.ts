/**
 * IntentDocReader — port interface for reading INTENT.md from the host layer.
 *
 * PRI-468 / SPEC §12 — the diagnostician Stage A runner needs INTENT.md
 * content to optionally produce `intentTension`. Core cannot do I/O, so it
 * defines this port; the host provides a concrete implementation that
 * reads INTENT.md safely.
 *
 * Contract (SPEC §12):
 *   - Implementations MUST NOT throw — all error paths return a structured
 *     `reason` + `nextAction` (EP-03 / ERR-002: no silent fallback).
 *   - `doc.raw` is unescaped; the caller is responsible for escaping when
 *     injecting into a prompt (SPEC §12.2 trust boundary).
 *
 * This interface is intentionally minimal — it returns only the fields the
 * diagnostician runner needs: `raw` (for prompt injection) and
 * `contentHash` (for `intentTension.intentDocHash` lineage). Validation
 * warnings are NOT surfaced here because the diagnostician does not act on
 * them; they remain visible via `pd intent show`.
 */

/**
 * A successfully read INTENT.md reference.
 *
 * `raw` is the unescaped file content. `contentHash` is the SHA-256 hash
 * used for `intentTension.intentDocHash` lineage (SPEC §16.2).
 */
export interface IntentDocReference {
  /** Raw INTENT.md content (unescaped — caller escapes for prompt injection). */
  readonly raw: string;
  /** SHA-256 content hash for deduplication and audit (e.g. "sha256:abc..."). */
  readonly contentHash: string;
  /** Absolute path to the INTENT.md file (for telemetry only — never read by core). */
  readonly path: string;
}

/**
 * Structured reason for a degraded read path.
 *
 * Mirrors `SafeReadIntentDocReason` from the plugin layer (PRI-467), but
 * defined here so core has no plugin-layer import.
 */
export type IntentDocReadReason =
  | 'flag_disabled'
  | 'not_found'
  | 'oversized'
  | 'read_error';

/**
 * Result of reading INTENT.md.
 *
 * When `ok === true`, `doc` is present. When `ok === false`, `reason` and
 * `nextAction` are present (EP-03 / ERR-002: no silent fallback).
 */
export interface IntentDocReadResult {
  /** True when the doc was successfully read and parsed. */
  readonly ok: boolean;
  /** True when the INTENT.md file exists on disk (false when not_found). */
  readonly found: boolean;
  /** Always true for active readers (kept on the port contract for callers). */
  readonly flagEnabled: boolean;
  /** The parsed IntentDoc, present only when ok=true. */
  readonly doc?: IntentDocReference;
  /** Structured reason for a degraded path (present when ok=false). */
  readonly reason?: IntentDocReadReason;
  /** Next action for the operator (present when ok=false). */
  readonly nextAction?: string;
}

/**
 * Port interface for reading INTENT.md.
 *
 * Core defines this interface; the host provides a concrete implementation
 * that safely reads INTENT.md for the workspace.
 *
 * The implementation is expected to be a closure bound to a specific
 * workspaceDir (created in `pain-signal-runtime-factory.ts`), so this
 * method takes no arguments.
 */
export interface IntentDocReader {
  /**
   * Read INTENT.md for the bound workspace.
   *
   * NEVER throws — all error paths return a structured result.
   */
  readIntentDoc(): IntentDocReadResult;
}

/**
 * No-op IntentDocReader for unit tests that don't configure INTENT.md.
 */
export class NullIntentDocReader implements IntentDocReader {
  // eslint-disable-next-line @typescript-eslint/class-methods-use-this
  readIntentDoc(): IntentDocReadResult {
    return {
      ok: false,
      found: false,
      flagEnabled: true,
      reason: 'not_found',
      nextAction: 'No IntentDocReader configured — create or wire INTENT.md reader if strategic anchoring is needed.',
    };
  }
}
