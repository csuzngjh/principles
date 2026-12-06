/**
 * Write-side hygiene shared by the append-only rule-policy stores (Mode_Store,
 * Decision_Ledger): redact every string of a JSON value with the evidence
 * sanitizer, and refuse secret shapes the sanitizer cannot redact.
 *
 * Both functions are pure and report problems as values; each store turns them
 * into its own typed error so messages and `nextAction` stay store-specific.
 */
import { sanitizeStringUnbounded } from '../evidence-sanitizer.js';

export const SANITIZE_MAX_DEPTH = 16;

export type JsonValue = null | boolean | number | string | readonly JsonValue[] | { readonly [key: string]: JsonValue };

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Secret shapes the shared sanitizer does not redact. The rule-policy tables are append-only
 * (or only purged by age), so one that got in could not be removed on demand: refuse instead of storing.
 */
const UNREDACTABLE_SECRET_PATTERNS: readonly { label: string; pattern: RegExp }[] = [
  { label: 'an AWS access key id', pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  { label: 'a PEM private key block', pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/ },
  { label: 'a Bearer token', pattern: /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/ },
];

export interface UnredactableSecretFinding {
  /** Where the secret sits (never the value itself). */
  fieldPath: string;
  /** Human label of the secret shape, e.g. "a Bearer token". */
  label: string;
}

/** First string holding an unredactable secret, or null. Values nested deeper than the limit are left to the sanitizer, which refuses them. */
export function findUnredactableSecret(value: unknown, fieldPath: string, depth: number): UnredactableSecretFinding | null {
  if (depth > SANITIZE_MAX_DEPTH) return null;
  if (typeof value === 'string') {
    const hit = UNREDACTABLE_SECRET_PATTERNS.find(({ pattern }) => pattern.test(value));
    return hit === undefined ? null : { fieldPath, label: hit.label };
  }
  if (Array.isArray(value)) {
    const items: unknown[] = value;
    for (const [index, item] of items.entries()) {
      const found = findUnredactableSecret(item, `${fieldPath}[${index}]`, depth + 1);
      if (found !== null) return found;
    }
    return null;
  }
  if (isPlainRecord(value)) {
    for (const [key, entry] of Object.entries(value)) {
      const found = findUnredactableSecret(entry, fieldPath === '' ? key : `${fieldPath}.${key}`, depth + 1);
      if (found !== null) return found;
    }
  }
  return null;
}

export type SanitizeJsonOutcome =
  | { ok: true; value: JsonValue }
  | { ok: false; reason: 'too_deep' }
  | { ok: false; reason: 'unsupported_type'; valueType: string };

export interface SanitizeJsonOptions {
  /** Drop object properties whose value is `undefined` (what JSON.stringify does) instead of refusing them. */
  skipUndefinedProperties?: boolean;
}

class SanitizeFailure extends Error {
  constructor(readonly outcome: Exclude<SanitizeJsonOutcome, { ok: true }>) {
    super(outcome.reason);
    this.name = 'SanitizeFailure';
  }
}

interface SanitizeContext {
  projectRoot: string;
  options: SanitizeJsonOptions;
}

function sanitizeNode(value: unknown, ctx: SanitizeContext, depth: number): JsonValue {
  if (depth > SANITIZE_MAX_DEPTH) throw new SanitizeFailure({ ok: false, reason: 'too_deep' });
  if (typeof value === 'string') return sanitizeStringUnbounded(value, ctx.projectRoot);
  if (value === null || typeof value === 'number' || typeof value === 'boolean') return value;
  if (Array.isArray(value)) {
    const items: unknown[] = value;
    return items.map((item) => sanitizeNode(item, ctx, depth + 1));
  }
  if (isPlainRecord(value)) {
    const entries = Object.entries(value).filter(([, entry]) => !(ctx.options.skipUndefinedProperties === true && entry === undefined));
    return Object.fromEntries(entries.map(([key, entry]) => [key, sanitizeNode(entry, ctx, depth + 1)]));
  }
  throw new SanitizeFailure({ ok: false, reason: 'unsupported_type', valueType: typeof value });
}

/** Runs the existing evidence sanitizer over every string of a JSON value; keys are kept. */
export function sanitizeJsonValue(value: unknown, projectRoot: string, options: SanitizeJsonOptions = {}): SanitizeJsonOutcome {
  try {
    return { ok: true, value: sanitizeNode(value, { projectRoot, options }, 0) };
  } catch (error) {
    if (error instanceof SanitizeFailure) return error.outcome;
    throw error;
  }
}
