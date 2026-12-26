import { describe, expect, it } from 'vitest';
import {
  OUTPUT_SCHEMA_REGISTRY,
  resolveOutputSchema,
} from '../adapter/output-schema-registry.js';
import { DiagnosticianOutputV2Schema, DiagRouterOutputSchema } from '../diagnostician-output.js';

/**
 * Clean-Slate Wave 2C: version-neutral single-standard contract refs.
 *
 * Historically `OUTPUT_SCHEMA_REF_ALIASES` kept bidirectional compatibility
 * aliases between each stage's neutral ref and its pre-cutover `-v1`/`-v2`
 * spelling. Wave 2C retires `OUTPUT_SCHEMA_REF_ALIASES`: only canonical
 * version-neutral keys exist in `OUTPUT_SCHEMA_REGISTRY`, and any versioned
 * `-v1`/`-v2` ref fails loud (`resolveOutputSchema` returns `undefined`).
 */
const RETIRED_VERSIONED_PAIRS: readonly (readonly [string, string])[] = [
  ['diag-rootcause-output', 'diag-rootcause-output-v1'],
  ['diag-distiller-output', 'diag-distiller-output-v1'],
  ['dreamer-output', 'dreamer-output-v1'],
  ['philosopher-output', 'philosopher-output-v1'],
  ['scribe-output', 'scribe-output-v1'],
  ['evaluator-output', 'evaluator-output-v1'],
  ['rollout-reviewer-output', 'rollout-reviewer-output-v1'],
  ['correction-observer-output', 'correction-observer-output-v1'],
  ['signal-classification-output', 'signal-classification-output-v2'],
  ['reuse-evaluation-output', 'reuse-evaluation-output-v1'],
  ['learning-lab-actor-action', 'learning-lab-actor-action-v1'],
];

describe('output schema registry version-neutral single contract', () => {
  it('owns exactly the 18 version-neutral canonical keys', () => {
    // 11 retired-pair survivors + diagnostician-output + adaptive-selection-output
    // + artificer-policy-output (the free-code artificer-rule-output key is retired
    // with task 21.2; policy generation is the only artificer contract)
    // + policy-refiner-output (RulePolicy calibration contract)
    // + owner-brief-output + brief-review-output (Owner-brief module shells).
    expect(OUTPUT_SCHEMA_REGISTRY.size).toBe(RETIRED_VERSIONED_PAIRS.length + 7);
    for (const [neutral, versioned] of RETIRED_VERSIONED_PAIRS) {
      expect(OUTPUT_SCHEMA_REGISTRY.has(neutral), neutral).toBe(true);
      expect(OUTPUT_SCHEMA_REGISTRY.has(versioned), versioned).toBe(false);
    }
    expect(OUTPUT_SCHEMA_REGISTRY.has('artificer-rule-output')).toBe(false);
    expect(OUTPUT_SCHEMA_REGISTRY.has('artificer-policy-output')).toBe(true);
    expect(OUTPUT_SCHEMA_REGISTRY.has('diagnostician-output')).toBe(true);
    expect(resolveOutputSchema('diag-router-output')).toBe(DiagRouterOutputSchema);
    expect(OUTPUT_SCHEMA_REGISTRY.has('adaptive-selection-output')).toBe(true);
    expect(OUTPUT_SCHEMA_REGISTRY.has('policy-refiner-output')).toBe(true);
    expect(OUTPUT_SCHEMA_REGISTRY.has('owner-brief-output')).toBe(true);
    expect(OUTPUT_SCHEMA_REGISTRY.has('brief-review-output')).toBe(true);
  });

  for (const [neutral, versioned] of RETIRED_VERSIONED_PAIRS) {
    it(`resolves ${neutral} and rejects retired ${versioned} (fail-loud contract)`, () => {
      expect(resolveOutputSchema(neutral)).toBeDefined();
      expect(resolveOutputSchema(versioned)).toBeUndefined();
    });
  }

  it('PRI-1146 Clean Break: diagnostician-output resolves to the V2 schema, diagnostician-output-v1 does not resolve', () => {
    expect(resolveOutputSchema('diagnostician-output')).toBe(DiagnosticianOutputV2Schema);
    expect(resolveOutputSchema('diagnostician-output-v1')).toBeUndefined();
  });

  it('retired v1 classification ref stays unresolvable (fail-loud contract preserved)', () => {
    expect(resolveOutputSchema('signal-classification-output-v1')).toBeUndefined();
  });

  it('resolves the policy refiner calibration contract', () => {
    expect(resolveOutputSchema('policy-refiner-output')).toBe(OUTPUT_SCHEMA_REGISTRY.get('policy-refiner-output'));
    expect(resolveOutputSchema('policy-refiner-output-v1')).toBeUndefined();
  });

  it('unknown, absent and empty refs still resolve to undefined', () => {
    expect(resolveOutputSchema('no-such-contract')).toBeUndefined();
    expect(resolveOutputSchema('')).toBeUndefined();
    expect(resolveOutputSchema(null)).toBeUndefined();
    expect(resolveOutputSchema(undefined)).toBeUndefined();
  });
});
