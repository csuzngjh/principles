export const PREVIOUS_POLICY_JSON_LIMIT = 20000;
const PREVIOUS_POLICY_TRUNCATION_MARKER = String.fromCharCode(10) + '...[truncated]';

/** Serialize the model's previous policy into revision evidence without letting one malformed draft crowd out the fresh gate report. */
export function previousPolicyReport(policy: unknown): { readonly previousPolicyJson?: { readonly text: string; readonly truncated: boolean; readonly maxCharacters: number } } {
  if (policy === undefined) return {};
  let serialized: string | undefined;
  try { serialized = JSON.stringify(policy, null, 2); } catch { return {}; }
  if (serialized === undefined) return {};
  const truncated = serialized.length > PREVIOUS_POLICY_JSON_LIMIT;
  const text = truncated
    ? `${serialized.slice(0, PREVIOUS_POLICY_JSON_LIMIT - PREVIOUS_POLICY_TRUNCATION_MARKER.length)}${PREVIOUS_POLICY_TRUNCATION_MARKER}`
    : serialized;
  return {
    previousPolicyJson: {
      text,
      truncated,
      maxCharacters: PREVIOUS_POLICY_JSON_LIMIT,
    },
  };
}
