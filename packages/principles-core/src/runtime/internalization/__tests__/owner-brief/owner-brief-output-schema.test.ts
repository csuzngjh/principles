/**
 * owner-brief output-schema shells (S4).
 *
 * The adapter validates a parsed model answer against the TypeBox schema named
 * by `outputSchemaRef` BEFORE our own guards run, and on a schema miss it may
 * re-ask the model (structured-output repair). The shells therefore describe
 * only the top-level shape; every semantic rule (counts, anchors, forbidden
 * words, verdict consistency) stays in the hand-written guards, so a shell must
 * never reject something a guard is supposed to catch and report.
 */
import { describe, it, expect } from 'vitest';
import { Value } from '@sinclair/typebox/value';
import { OUTPUT_SCHEMA_REGISTRY, resolveOutputSchema } from '../../../adapter/output-schema-registry.js';
import { typeboxToOpenAIJsonSchema } from '../../../adapter/schema-json-converter.js';
import {
  BRIEF_REVIEW_OUTPUT_SCHEMA_REF,
  BriefReviewOutputSchema,
  OWNER_BRIEF_OUTPUT_SCHEMA_REF,
  OwnerBriefOutputSchema,
} from '../../owner-brief/owner-brief-output.js';
import * as OB from '../../owner-brief/ownerbrief.js';
import { validateReviewOutput } from '../../owner-brief/brief-review.js';
import { assembleOwnerBriefInput } from '../../owner-brief/owner-brief-input.js';
import { G, goodOutput, promptRows, reviewAnswer } from './brief-test-helpers.js';

const BRIEF_KEYS = ['claim', 'lead', 'points', 'afterAdoption', 'risks', 'recommendation', 'unknowns'];
const REVIEW_KEYS = ['checks', 'verdict', 'requiredChanges'];

function validBrief(): Record<string, unknown> {
  return {
    claim: 'x', lead: 'y', points: [], afterAdoption: 'z', risks: [], unknowns: [],
    recommendation: { action: 'none', basis: 'none', reason: 'r' },
  };
}

describe('registry', () => {
  it('registers both refs, version-neutral, resolving to the exported schemas', () => {
    expect(OWNER_BRIEF_OUTPUT_SCHEMA_REF).toBe('owner-brief-output');
    expect(BRIEF_REVIEW_OUTPUT_SCHEMA_REF).toBe('brief-review-output');
    expect(OUTPUT_SCHEMA_REGISTRY.has('owner-brief-output')).toBe(true);
    expect(OUTPUT_SCHEMA_REGISTRY.has('brief-review-output')).toBe(true);
    expect(resolveOutputSchema('owner-brief-output')).toBe(OwnerBriefOutputSchema);
    expect(resolveOutputSchema('brief-review-output')).toBe(BriefReviewOutputSchema);
    expect(resolveOutputSchema('owner-brief-output-v1')).toBeUndefined();
    expect(resolveOutputSchema('brief-review-output-v1')).toBeUndefined();
  });
});

describe('owner-brief-output shell', () => {
  it('requires exactly the seven top-level keys the guard requires', () => {
    expect([...(OwnerBriefOutputSchema.required ?? [])].sort()).toEqual([...BRIEF_KEYS].sort());
  });

  it('accepts a well-formed answer', () => {
    expect(Value.Check(OwnerBriefOutputSchema, validBrief())).toBe(true);
  });

  it('does NOT reject semantic problems: they must reach validateBriefOutput', () => {
    // empty strings, garbage array elements, unknown extra keys, system-owned keys
    const sloppy = {
      ...validBrief(), claim: '', points: [1, 'x', null, { nope: true }], risks: ['??'],
      extraKey: 1, derivedFrom: {}, kind: 'x',
    };
    expect(Value.Check(OwnerBriefOutputSchema, sloppy)).toBe(true);
  });

  it.each(BRIEF_KEYS)('rejects a missing top-level key: %s', (key) => {
    const broken = validBrief();
    delete broken[key];
    expect(Value.Check(OwnerBriefOutputSchema, broken)).toBe(false);
  });

  it('rejects wrong top-level types', () => {
    expect(Value.Check(OwnerBriefOutputSchema, { ...validBrief(), claim: 3 })).toBe(false);
    expect(Value.Check(OwnerBriefOutputSchema, { ...validBrief(), points: 'a' })).toBe(false);
    expect(Value.Check(OwnerBriefOutputSchema, { ...validBrief(), recommendation: 'adopt' })).toBe(false);
    expect(Value.Check(OwnerBriefOutputSchema, null)).toBe(false);
    expect(Value.Check(OwnerBriefOutputSchema, [])).toBe(false);
  });

  it('keeps the recommendation sub-keys after the strict-schema conversion (no collapse to {})', () => {
    const converted = typeboxToOpenAIJsonSchema(OwnerBriefOutputSchema);
    const props = converted.properties as Record<string, { properties?: Record<string, unknown> }>;
    expect(Object.keys(props.recommendation?.properties ?? {}).sort()).toEqual(['action', 'basis', 'reason']);
  });
});

describe('brief-review-output shell', () => {
  const validReview = (): Record<string, unknown> => ({ checks: [], verdict: 'pass', requiredChanges: [] });

  it('requires exactly checks / verdict / requiredChanges; warningResponses is optional', () => {
    expect([...(BriefReviewOutputSchema.required ?? [])].sort()).toEqual([...REVIEW_KEYS].sort());
    expect(Value.Check(BriefReviewOutputSchema, validReview())).toBe(true);
    expect(Value.Check(BriefReviewOutputSchema, { ...validReview(), warningResponses: [] })).toBe(true);
  });

  it('does NOT enforce the nine-checks / verdict-consistency rules (guard territory)', () => {
    expect(Value.Check(BriefReviewOutputSchema, { checks: [{ id: 'x' }], verdict: 'whatever', requiredChanges: ['?'] })).toBe(true);
  });

  it.each(REVIEW_KEYS)('rejects a missing top-level key: %s', (key) => {
    const broken = validReview();
    delete broken[key];
    expect(Value.Check(BriefReviewOutputSchema, broken)).toBe(false);
  });

  it('rejects wrong top-level types', () => {
    expect(Value.Check(BriefReviewOutputSchema, { ...validReview(), checks: 'no' })).toBe(false);
    expect(Value.Check(BriefReviewOutputSchema, { ...validReview(), verdict: 1 })).toBe(false);
    expect(Value.Check(BriefReviewOutputSchema, 'pass')).toBe(false);
  });
});

describe('shells and guards agree on well-formed answers (round trip)', () => {
  it('an answer that passes validateBriefOutput also passes the briefer shell', () => {
    const assembled = assembleOwnerBriefInput(promptRows(), G);
    if (!assembled.ok) throw new Error('fixture');
    const input = OB.buildBrieferInput(assembled.principle, assembled.context);
    const answer = goodOutput(input);
    expect(OB.validateBriefOutput(answer, input, G).ok).toBe(true);
    expect(Value.Check(OwnerBriefOutputSchema, answer)).toBe(true);
  });

  it('an answer that passes validateReviewOutput also passes the reviewer shell', () => {
    const answer = reviewAnswer('revise', ['readable'], [{ field: 'points[0]', problem: 'p', suggestion: 's' }]);
    expect(validateReviewOutput(answer).ok).toBe(true);
    expect(Value.Check(BriefReviewOutputSchema, answer)).toBe(true);
  });
});
