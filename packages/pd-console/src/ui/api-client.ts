/**
 * Core Console UI HTTP transport (`request`) and shared record type guard
 * extracted from `ui/api.ts` (PRI-1359 P2-5).
 */
import type { ApiResponse } from '../types.js';
import { validateErrorResponse, validateHeaders } from './utils/validators.js';
import { TARGET_PROBLEM_CODES, targetRequestHeaders, type TargetAddress } from './utils/console-target.js';
import { currentRequestAddress, isTargetAddressable, notifyTargetProblem } from './utils/console-target-store.js';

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
 * `RequestInit` plus the one thing the Console adds: `target` names the
 * workspace a request is for, whatever scope the shell is in — a row's own
 * action (the row is stamped with its workspace), a detail page's read, a
 * per-workspace card. It is a catalog target or a row's source: anything that
 * names a workspace and its verified revision. It never reaches `fetch`.
 */
export type RequestOptions = RequestInit & {
  target?: TargetAddress;
  /** The request reads ACROSS the scope (a merged read): which workspace the page shown reads does not apply to it. */
  scope?: "all";
};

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
 *
 * Which workspace the request reads is decided when it starts
 * (`currentRequestAddress`): the `target` it names itself, else the shell's
 * current scope — a selected target, the all-hosts scope for a merged read,
 * or nothing on a single-workspace instance. A request the scope cannot
 * address is refused here, unsent.
 */
export function request(
  path: string,
  options?: RequestOptions,
): Promise<ApiResponse<unknown>>;
export function request<T>(
  path: string,
  options: RequestOptions | undefined,
  validate: (value: unknown) => T | null,
): Promise<ApiResponse<T>>;
export async function request<T = unknown>(
  path: string,
  options?: RequestOptions,
  validate?: (value: unknown) => T | null,
): Promise<ApiResponse<T>> {
  // The addressing is not part of what goes over the wire as init.
  const { target, scope, ...init } = options ?? {};
  let url = path;
  let scopeHeaders: Record<string, string>;
  if (target !== undefined) {
    scopeHeaders = targetRequestHeaders(target);
  } else {
    // Evaluated as the request starts: a scope change afterwards never moves
    // a request already in flight, and a late answer never lands in a new one.
    const address = currentRequestAddress(path, init.method ?? 'GET', scope === "all");
    if ('refused' in address) {
      return {
        success: false,
        code: address.refused.code,
        status: 428,
        error: address.refused.message,
        nextAction: address.refused.nextAction,
      };
    }
    url = address.path;
    scopeHeaders = address.headers;
  }
  const headers: Record<string, string> = {
    ...scopeHeaders,
    "Content-Type": "application/json",
  };

  try {
    const response = await fetch(url, {
      ...init,
      headers: {
        ...headers,
        ...(validateHeaders(init.headers) ?? {}),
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
    const apiData = (raw && typeof raw === 'object' && Object.hasOwn(raw, 'success') && Object.hasOwn(raw, 'data'))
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

