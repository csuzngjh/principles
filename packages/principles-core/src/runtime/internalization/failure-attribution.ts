/**
 * Shared failure-attribution vocabulary for internalization and activation.
 *
 * This is declarative diagnostic metadata only. The executable RuleCode
 * reliability validator that historically shared this vocabulary has been
 * retired; no replay or implementation-code validation lives here.
 */

export type FailureLayer = 'rule' | 'test' | 'adapter' | 'runtime' | 'principle' | 'evaluation' | 'unknown';

export interface RuleReliabilityFailure {
  readonly layer: FailureLayer;
  readonly reasonCode: string;
  /** Bounded human-readable evidence. */
  readonly evidence: string;
  readonly nextAction: string;
}

export type FailureAttribution =
  | 'FAILED_PRINCIPLE'
  | 'FAILED_RULE'
  | 'FAILED_EVALUATION'
  | 'FAILED_TEST'
  | 'INFRA_BLOCKED'
  | 'OWNER_BLOCKED'
  | 'UNKNOWN';

/** Map a failure layer to the operator-facing attribution answer. */
export function attributionFromLayer(layer: FailureLayer): FailureAttribution {
  switch (layer) {
    case 'principle': return 'FAILED_PRINCIPLE';
    case 'rule': return 'FAILED_RULE';
    case 'evaluation': return 'FAILED_EVALUATION';
    case 'test': return 'FAILED_TEST';
    case 'runtime': return 'INFRA_BLOCKED';
    default: return 'UNKNOWN';
  }
}
