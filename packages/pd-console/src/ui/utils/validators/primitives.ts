/**
 * Shared primitive guards, nullable readers, generic helpers and the error/headers envelope validators.
 *
 * One domain slice of the validators barrel: ../validators.ts owns the module's
 * Runtime Contract rules and re-exports everything here, so consumers keep
 * importing from `../validators.js`.
 */

// ── Primitive guards ──────────────────────────────────────────────────────────

export function isString(v: unknown): v is string {
  return typeof v === 'string';
}

export function isNumber(v: unknown): v is number {
  return typeof v === 'number' && !Number.isNaN(v);
}

export function isBoolean(v: unknown): v is boolean {
  return typeof v === 'boolean';
}

export function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

// ── Nullable field readers (no `as` casts) ────────────────────────────────────

/** Result of reading a nullable string field from untrusted data. */
type NullableStringResult =
  | { valid: true; value: string | null }
  | { valid: false };

/** Read a nullable string field from an untrusted object. */
export function readNullableString(v: Record<string, unknown>, key: string): NullableStringResult {
  if (!Object.hasOwn(v, key)) return { valid: true, value: null };
  const val = v[key];
  if (val === null || typeof val === 'string') return { valid: true, value: val };
  return { valid: false };
}

/** Result of reading a nullable number field from untrusted data. */
type NullableNumberResult =
  | { valid: true; value: number | null }
  | { valid: false };

/** Read a nullable number field from an untrusted object. */
export function readNullableNumber(v: Record<string, unknown>, key: string): NullableNumberResult {
  if (!Object.hasOwn(v, key)) return { valid: true, value: null };
  const val = v[key];
  if (val === null || (typeof val === 'number' && !Number.isNaN(val))) return { valid: true, value: val };
  return { valid: false };
}

// ── Generic array element validator ───────────────────────────────────────────

export function validateArray<T>(v: unknown, validateElement: (el: unknown) => T | null): T[] | null {
  if (!Array.isArray(v)) return null;
  const result: T[] = [];
  for (const el of v) {
    const validated = validateElement(el);
    if (validated === null) return null;
    result.push(validated);
  }
  return result;
}

export function hasOwnFields(value: Record<string, unknown>, fields: string[]): boolean {
  return fields.every(field => Object.hasOwn(value, field));
}

export function isStringEnum(value: unknown, allowed: Set<string>): value is string {
  return typeof value === 'string' && allowed.has(value);
}

// ── Error response validator (best-effort) ────────────────────────────────────

/**
 * Best-effort error envelope validator.
 *
 * Unlike success-data validators, this does NOT fail on missing fields —
 * error responses are inherently unreliable and the caller only needs
 * whatever fields the server happened to return. Missing/wrong-type fields
 * are silently omitted rather than causing a null return.
 */
export interface ErrorResponse {
  error?: string;
  message?: string;
  reason?: string;
  nextAction?: string;
}

export function validateErrorResponse(v: unknown): ErrorResponse | null {
  if (!isObject(v)) return null;

  const result: ErrorResponse = {};

  if (Object.hasOwn(v, 'message') && isString(v.message)) {
    result.message = v.message;
  }
  if (Object.hasOwn(v, 'error') && isString(v.error)) {
    result.error = v.error;
  }
  // N4 (PR-1083 review): surfacing the machine-readable `reason` field lets
  // the UI branch on structured error codes instead of parsing natural
  // language out of nextAction. Previously `nextAction.includes("32KB")`
  // would silently regress to "saveFailed" the moment the backend phrased
  // the cap differently or returned localized text.
  if (Object.hasOwn(v, 'reason') && isString(v.reason)) {
    result.reason = v.reason;
  }
  if (Object.hasOwn(v, 'nextAction') && isString(v.nextAction)) {
    result.nextAction = v.nextAction;
  }

  return result;
}

// ── Request headers validator ─────────────────────────────────────────────────

/**
 * Validates that `options.headers` is a plain object with string values.
 * Returns null if the value is not a valid headers object.
 * Used instead of `as Record<string, string>` on untrusted RequestInit.headers.
 */
export function validateHeaders(v: unknown): Record<string, string> | null {
  if (v === undefined || v === null) return null;
  if (!isObject(v)) return null;

  const result: Record<string, string> = {};
  for (const key of Object.keys(v)) {
    const value = v[key];
    if (!isString(value)) return null;
    result[key] = value;
  }
  return result;
}

/** Counts: non-negative safe integers only (rejects NaN, ±Infinity, floats, negatives). */
export function isNonNegativeSafeInteger(v: unknown): v is number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
}
