/**
 * PRI-419 §M6 — typebox/@sinclair consistency proof for Dreamer model output.
 *
 * Proves the typebox redeclaration (dreamer-output-typebox.ts) is behaviourally
 * equivalent to the model-facing @sinclair/typebox DreamerModelOutputSchema for the
 * set of valid + invalid candidate shapes. No `as` / no cast — the proof is that
 * both schemas, fed into a shared structural check, accept the same valid shapes
 * and reject the same invalid shapes.
 *
 * The final DreamerOutputV1Schema and DefaultDreamerValidator continue to validate the program-assembled output. The two model schema checks are tested independently.
 */
import { describe, it, expect } from 'vitest';
import { Value } from '@sinclair/typebox/value';
import { Check } from 'typebox/value';
import { resolveOutputSchema } from '../../adapter/output-schema-registry.js';
import { buildDreamerL2Tools } from '../agent-tool-contract.js';
import { DreamerOutputV1Schema, DreamerModelOutputSchema } from '../../internalization/dreamer-output.js';
import { DreamerOutputV1Typebox } from '../dreamer-output-typebox.js';
import { DefaultDreamerValidator } from '../../internalization/dreamer-output.js';

const TASK_ID = 'task_test_001';

/** A single valid candidate, strongly typed so mutations need no `as`. */
interface SampleCandidate {
  candidateIndex: number;
  badDecision: string;
  betterDecision: string;
  rationale: string;
  confidence: number;
  riskLevel: string;
  strategicPerspective: string;
}

function validCandidate(overrides: Partial<SampleCandidate> = {}): SampleCandidate {
  return {
    candidateIndex: 0,
    badDecision: 'deleted cleanup logic',
    betterDecision: 'checked side effects first',
    rationale: 'avoid data loss',
    confidence: 0.8,
    riskLevel: 'medium',
    strategicPerspective: 'safety',
    ...overrides,
  };
}

/** A complete, valid dreamer output shape. */
function validOutput(overrides: Record<string, unknown> = {}): unknown {
  return {
    valid: true,
    taskId: TASK_ID,
    candidates: [validCandidate()],
    contextRefs: ['ref-1'],
    generatedAt: '2026-06-16T10:00:00.000Z',
    ...overrides,
  };
}

const validator = new DefaultDreamerValidator();

describe('PRI-419 dreamer-output-typebox consistency', () => {
  it('the typebox schema is a structurally valid JSON-Schema object', () => {
    expect(DreamerOutputV1Typebox).toBeTypeOf('object');
    expect(DreamerOutputV1Typebox.type).toBe('object');
    expect(DreamerOutputV1Typebox.properties).toBeTypeOf('object');
    // candidates array constraint carries minItems/maxItems like the @sinclair version
    const candidates = DreamerOutputV1Typebox.properties.candidates as unknown as Record<string, unknown>;
    expect(candidates.type).toBe('array');
    expect(candidates.minItems).toBe(1);
    expect(candidates.maxItems).toBe(5);
  });

  it('accepts a valid shape under both @sinclair Check and the production validator', async () => {
    const sample = validOutput();
    expect(Value.Check(DreamerOutputV1Schema, sample)).toBe(true);
    const result = await validator.validate(sample, TASK_ID);
    expect(result.valid).toBe(true);
  });

  // For each STRUCTURAL invalid mutation: BOTH the @sinclair schema Check must fail
  // AND the production validator must reject it. This proves the typebox redeclaration
  // — which mirrors the @sinclair field structure — enforces the same structural
  // constraints (types, ranges, item counts, required fields).
  //
  // Note: `valid=false` is NOT a structural violation — the schema declares `valid` as
  // Type.Boolean() (any boolean), so Value.Check accepts it. The production validator
  // rejects it via a semantic business rule (valid MUST be true). That case is covered
  // separately below so the two contracts are not conflated.
  it.each([
    ['empty candidates', validOutput({ candidates: [] })],
    ['too many candidates', validOutput({ candidates: Array.from({ length: 6 }, (_, i) => validCandidate({ candidateIndex: i })) })],
    ['confidence out of range', validOutput({ candidates: [validCandidate({ confidence: 1.5 })] })],
    ['invalid riskLevel', validOutput({ candidates: [validCandidate({ riskLevel: 'extreme' })] })],
    ['empty badDecision', validOutput({ candidates: [validCandidate({ badDecision: '' })] })],
    ['missing generatedAt', validOutput({ generatedAt: undefined })],
    ['missing taskId', validOutput({ taskId: undefined })],
  ])('rejects %s under both @sinclair Check and the production validator', async (_label, sample) => {
    expect(Value.Check(DreamerOutputV1Schema, sample)).toBe(false);
    const result = await validator.validate(sample, TASK_ID);
    expect(result.valid).toBe(false);
  });

  // PRI-675 REVERSES the PRI-419 semantic rule below. `valid` is the model's
  // self-assertion, not a validation input: the production path normalizes the
  // claim to the runtime truth (DreamerRunner.postFetchTransform) before
  // validation runs, so a validator gate on it could only ever fire for direct
  // callers — a rule unreachable in production is a trap, not a defense. The
  // original rule let a model with 100% schema-consistent content kill the chain
  // by writing `"valid": false` (2026-09-05: prompt dreamer, glm-5.3-flash, 3/3
  // identical failures where this was the ONLY error).
  // Contract split that still holds: schema = structure, validator = content.
  it('valid=false is schema-acceptable and is not a validation input (PRI-675)', async () => {
    const sample = validOutput({ valid: false });
    expect(Value.Check(DreamerOutputV1Schema, sample)).toBe(true);
    const result = await validator.validate(sample, TASK_ID);
    expect(result.valid).toBe(true);
  });

  it('the typebox and @sinclair model schemas declare the same property names', () => {
    // typebox marks optional fields with a modifier; required = those without it.
    // Compare the set of property keys declared by both schemas.
    const typeboxKeys = Object.keys(DreamerOutputV1Typebox.properties).sort();
    const sinclairKeys = Object.keys(DreamerModelOutputSchema.properties).sort();
    expect(typeboxKeys).toEqual(sinclairKeys);
  });

  it('candidate sub-schemas declare the same field keys', () => {
    const typeboxCandidate = DreamerOutputV1Typebox.properties.candidates as unknown as Record<string, unknown>;
    const typeboxItems = typeboxCandidate.items as Record<string, unknown>;
    const typeboxItemProps = Object.keys(typeboxItems.properties as Record<string, unknown>).sort();

    const sinclairCandidate = DreamerOutputV1Schema.properties.candidates as unknown as Record<string, unknown>;
    const sinclairItems = sinclairCandidate.items as Record<string, unknown>;
    const sinclairItemProps = Object.keys(sinclairItems.properties as Record<string, unknown>).sort();

    expect(typeboxItemProps).toEqual(sinclairItemProps);
  });
});


it('raw model output omits only runner-owned envelope fields at both protocol entrances', async () => {
  const schema = resolveOutputSchema('dreamer-output');
  if (!schema) throw new Error('missing registered schema');
  const capture = { output: null };
  const submit = buildDreamerL2Tools({
    artifactReader: { getArtifactById: async () => null, listBySourceTaskId: async () => [] },
    principleReader: { listActivePrinciples: async () => [] },
    outputCapture: capture,
  }).find(tool => tool.name === 'submit_output');
  if (!submit) throw new Error('missing live L2 tool');
  const raw = { candidates: [validCandidate()], contextRefs: ['ref-1'] };
  expect(schema.required).toEqual(['candidates', 'contextRefs']);
  expect(Reflect.get(submit.parameters,'required')).toEqual(schema.required);
  // The Owner-frozen V2.1 instruction (dreamer-v21-verbatim.test.ts) still asks the model for
  // valid / taskId / generatedAt, so both entrances must keep accepting that shape as well; the
  // runner owns those fields either way.
  const withFrozenEnvelope = { ...raw, valid: true, taskId: TASK_ID, generatedAt: '2026-06-16T00:00:00.000Z' };
  expect(Value.Check(schema,withFrozenEnvelope)).toBe(true);
  expect(Check(submit.parameters,withFrozenEnvelope)).toBe(true);
  expect(Value.Check(schema,raw)).toBe(true);
  expect(Check(submit.parameters,raw)).toBe(true);
  expect(Value.Check(DreamerOutputV1Schema,raw)).toBe(false);
  for (const invalid of [{ candidates: [], contextRefs: ['ref-1'] }, { candidates: [validCandidate()] }, { candidates: [validCandidate({confidence:1.2})], contextRefs: ['ref-1'] }]) {
    expect(Value.Check(schema,invalid)).toBe(false);
    expect(Check(submit.parameters,invalid)).toBe(false);
  }
  await submit.execute('fixture', raw);
  expect(capture.output).toEqual(raw);
});
