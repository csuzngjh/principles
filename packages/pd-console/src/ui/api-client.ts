/**
 * Core Console UI HTTP transport (`request`) and shared record type guard
 * extracted from `ui/api.ts` (PRI-1359 P2-5).
 */
import type { ApiResponse } from '../types.js';
import { validateErrorResponse, validateHeaders } from './utils/validators.js';
import { TARGET_PROBLEM_CODES } from './utils/console-target.js';
import { currentTargetHeaders, isTargetAddressable, notifyTargetProblem } from './utils/console-target-store.js';

// ── Auth ──────────────────────────────────────────────────────────────────────

// The Console has no credential. Remove any token a previous version left in
// this browser (localStorage primary, sessionStorage legacy migration source)
// so a dead secret does not linger on disk. Silent and idempotent.
try {
  globalThis.localStorage?.removeItem("pd_token");
  globalThis.sessionStorage?.removeItem("pd_token");
} catch {
  // Storage can be blocked (private mode / policy); nothing to clean then.
}

/**
 * Send a request to the Console API.
 *
 * Two overloads:
 * 1. request(path, options?) → ApiResponse<unknown>
 *    For endpoints without a runtime validator (health checks, etc.).
 *    The caller receives unvalidated data and must not assume a specific shape.
 *
 * 2. request<T>(path, options, validate) → ApiResponse<T>
 *    For endpoints with a runtime validator. The validator is applied to the
 *    raw response; if validation fails, returns an error envelope instead.
 */
export function request(
  path: string,
  options?: RequestInit,
): Promise<ApiResponse<unknown>>;
export function request<T>(
  path: string,
  options: RequestInit | undefined,
  validate: (value: unknown) => T | null,
): Promise<ApiResponse<T>>;
export async function request<T = unknown>(
  path: string,
  options?: RequestInit,
  validate?: (value: unknown) => T | null,
): Promise<ApiResponse<T>> {
  // Which workspace this request is for. An aggregate Console answers a
  // business request only for the target it names (SPEC-PD-MULTI-HOST-
  // GOVERNANCE-CONSOLE-001 §4.2); a single-workspace instance addresses
  // nothing, exactly as before. A caller's own header always wins.
  const targetHeaders = currentTargetHeaders(path);
  const headers: Record<string, string> = {
    ...(Object.keys(targetHeaders).length > 0 ? targetHeaders : {}),
    "Content-Type": "application/json",
  };

  try {
    const response = await fetch(path, {
      ...options,
      headers: {
        ...headers,
        ...(validateHeaders(options?.headers) ?? {}),
      },
    });

    if (!response.ok) {
      let errorMessage = `HTTP ${response.status}`;
      let errorCode: string | undefined;
      let nextAction: string | undefined;
      let reason: string | undefined;
      try {
        const raw = await response.json();
        const parsed = validateErrorResponse(raw);
        if (parsed) {
          if (parsed.message) {
            errorMessage = parsed.message;
          } else if (parsed.error) {
            errorMessage = parsed.error;
          }
          // The human-readable message and the stable machine code are
          // separate facts: keep the code so callers can branch on it
          // (e.g. report_not_generated) without string-matching prose.
          if (parsed.error) {
            ({ error: errorCode } = parsed);
          }
          if (parsed.reason) {
            ({ reason } = parsed);
          }
          if (parsed.nextAction) {
            ({ nextAction } = parsed);
          }
        }
      } catch {
        // ignore parse errors
      }
      // A refusal about the target is also the shell's business: it re-samples
      // the catalog so the next request is prepared against what is true now.
      if (errorCode !== undefined && TARGET_PROBLEM_CODES.has(errorCode) && isTargetAddressable(path)) {
        notifyTargetProblem(errorCode);
      }
      return { success: false, error: errorMessage, code: errorCode, reason, nextAction, status: response.status };
    }

    const raw = await response.json();
    const apiData = (raw && typeof raw === "object" && Object.hasOwn(raw, "success") && Object.hasOwn(raw, "data"))
      ? (raw as { data: unknown }).data
      : raw;

    if (validate) {
      const validated = validate(apiData);
      if (validated !== null) {
        return { success: true, data: validated };
      }
      return {
        success: false,
        error: "Response validation failed: unexpected data shape from server",
        nextAction: "Try refreshing the page. If the problem persists, report it.",
      };
    }

    // No validator provided — returns ApiResponse<unknown>.
    // The caller must not assume a specific data shape.
    return { success: true, data: apiData };
  } catch (err) {
    return {
      success: false,
      error: err instanceof Error ? err.message : "Network error",
    };
  }
}


export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

