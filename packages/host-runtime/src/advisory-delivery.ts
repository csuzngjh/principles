/**
 * Host-side reading of the gate's reminder text (SPEC-PD-RULE-POLICY-001 Requirement 12.5).
 *
 * The production gate puts the reminder of the LIVE RulePolicyV2 rules in `metadata.advisory` of
 * an allow result (never shadow, never challenger, never a RuleCode rule). Each host adapter
 * hands that text to the model through its own channel; this is the one place that validates it.
 */
import { RULE_HOST_ADVISORY_MAX } from '@principles/core/runtime/internalization/rule-policy-gate';
import type { HostEventResult } from '@principles/core/host';

/**
 * The reminder to deliver for an allowed call, or undefined. `metadata` is untrusted at this
 * boundary (rc-1): anything but a non-blank string on an allow result is no reminder, and the
 * text is bounded to the contract length.
 */
export function liveAdvisoryOf(result: HostEventResult): string | undefined {
  if (result.decision !== 'allow') return undefined;
  const advisory: unknown = result.metadata !== undefined && Object.hasOwn(result.metadata, 'advisory') ? result.metadata.advisory : undefined;
  if (typeof advisory !== 'string' || advisory.trim().length === 0) return undefined;
  return advisory.slice(0, RULE_HOST_ADVISORY_MAX);
}
