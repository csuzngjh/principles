import { validateRulePolicyArtifactContent } from './rule-policy/policy-artifact.js';

/**
 * Activation candidate content contract for the `code_tool_hook` channel.
 *
 * Current executable truth: the only activatable rule artifact is a validated
 * RulePolicyV2 envelope. Historical code-bearing artifacts are read-only
 * evidence and are never activation candidates. Checking the content here
 * keeps kind/validated historical artifacts from reaching the writer, where
 * they would fail later with less actionable Owner-facing detail.
 */
type RuleActivationContentGap =
  | 'content_json_unparseable'
  | 'rulePolicyV2';

type RuleActivationContentCheck =
  | { readonly ok: true }
  | { readonly ok: false; readonly missingFields: readonly RuleActivationContentGap[] };

/**
 * Parse contentJson with a bounded shape check and return whether it is a
 * current activatable RulePolicyV2 artifact. Pure function: no I/O and no
 * injected dependencies.
 */
export function checkRuleActivationContent(contentJson: string): RuleActivationContentCheck {
  let parsed: unknown;
  try {
    parsed = JSON.parse(contentJson);
  } catch {
    return { ok: false, missingFields: ['content_json_unparseable'] };
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { ok: false, missingFields: ['content_json_unparseable'] };
  }
  return validateRulePolicyArtifactContent(parsed).ok
    ? { ok: true }
    : { ok: false, missingFields: ['rulePolicyV2'] };
}
