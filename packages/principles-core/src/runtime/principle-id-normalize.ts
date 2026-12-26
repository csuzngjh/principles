/**
 * Pure, I/O-free ledger principle UUID normalization helper.
 *
 * Shared across `runtime/activation` and `runtime/internalization/rule-policy`
 * so activation code never depends downward on rule-policy internals.
 */
export const LEDGER_PRINCIPLE_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Normalize a principle id: trim whitespace and lowercase when it matches a ledger UUID. */
export function normalizePrincipleId(value: string): string {
  const trimmed = value.trim();
  return LEDGER_PRINCIPLE_ID_RE.test(trimmed) ? trimmed.toLowerCase() : trimmed;
}
