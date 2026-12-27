import { describe, it, expect } from 'vitest';
import { Value } from '@sinclair/typebox/value';
import type { TSchema } from '@sinclair/typebox';
import { Type } from '@sinclair/typebox';
import { resolveOutputSchema } from '../output-schema-registry.js';
import { EvaluatorOutputV1Schema, DefaultEvaluatorValidator } from '../../internalization/evaluator-output.js';
import { DefaultSchemaPromptAdapter } from '../schema-prompt-adapter.js';
import { DiagnosticianOutputV2Schema, DiagRouterOutputSchema, type DiagnosticianOutputV2 } from '../../diagnostician-output.js';
import { buildRecordDiagnosisV1Tool, buildSchemaToolDefinition } from '../tools/diagnostician-tool.js';
import { DefaultDiagnosticianValidator } from '../../runner/default-validator.js';

/**
 * PRI-1146: recommendations is now a discriminated union. Merge the properties
 * of every union variant so annotation assertions can still find field-level
 * descriptions (triggerPattern/action live in both variants; abstractedPrinciple
 * in the shared base spread into each variant).
 */
function recommendationVariantProperties(): Record<string, TSchema> {
  const recSchema = DiagnosticianOutputV2Schema.properties.recommendations as TSchema;
  const items = recSchema.items as TSchema & { anyOf?: TSchema[] };
  const merged: Record<string, TSchema> = {};
  for (const variant of items.anyOf ?? []) {
    const props = (variant as { properties?: Record<string, TSchema> }).properties;
    if (props) Object.assign(merged, props);
  }
  return merged;
}

describe('DefaultSchemaPromptAdapter', () => {
  const adapter = new DefaultSchemaPromptAdapter();

  it('Evaluator model-facing registry omits ledger in both generated JSON and tool schema', () => {
    const schema = resolveOutputSchema('evaluator-output');
    expect(schema).toBeDefined();
    if (!schema) return;
    expect(JSON.stringify(schema)).not.toContain('requirementLedger');
    const tool = buildSchemaToolDefinition('evaluator-output', schema, adapter);
    expect(tool.parameters).not.toHaveProperty('properties.evaluation.properties.requirementLedger');
    expect(tool.parameters).toHaveProperty('properties.evaluation.properties.priorRequirementStatuses');
    expect(tool.parameters).toHaveProperty('properties.evaluation.additionalProperties', false);
    expect(adapter.generateExample(schema)).not.toContain('requirementLedger');
    expect(adapter.generateConstraints(schema)).not.toContain('requirementLedger');
    expect(adapter.generateSchemaSummary(schema)).not.toContain('requirementLedger');
    expect(JSON.stringify(schema)).toContain('priorRequirementStatuses');
    expect(JSON.stringify(EvaluatorOutputV1Schema)).toContain('requirementLedger');
  });

  it('Evaluator model schema omits only known runner-owned fields, not optional upstream trace or V2 semantics', async () => {
    const schema = resolveOutputSchema('evaluator-output');
    if (!schema) throw Error('Evaluator model schema missing');
    const tool = buildSchemaToolDefinition('evaluator-output', schema, adapter);
    for (const field of ['taskId', 'sourceArtificerArtifactId', 'generatedAt']) {
      expect(tool.parameters).not.toHaveProperty(`properties.${field}`);
      expect(adapter.generateExample(schema)).not.toContain(`"${field}"`);
      expect(EvaluatorOutputV1Schema.properties).toHaveProperty(field);
    }
    for (const field of ['artificerArtifactId', 'scribeArtifactId']) {
      expect(tool.parameters).not.toHaveProperty(`properties.sourceTrace.properties.${field}`);
    }
    for (const field of ['dreamerArtifactId', 'philosopherArtifactId']) {
      expect(tool.parameters).toHaveProperty(`properties.sourceTrace.properties.${field}`);
    }
    const judgment = {
      evaluation: { decision: 'approved', summary: 'Faithful', score: 0.9, strengths: [], concerns: [], requiredChanges: [] },
      risks: [],
    };
    expect(Value.Check(schema, judgment)).toBe(true);
    expect(Value.Check(schema, { ...judgment, sourceTrace: { dreamerArtifactId: 'dreamer', philosopherArtifactId: 'philosopher' } })).toBe(true);
    expect(Value.Check(schema, { ...judgment, sourceTrace: { dreamerArtifactId: 7 } })).toBe(false);
    expect(Value.Check(schema, { ...judgment, evaluation: { ...judgment.evaluation, score: '0.9' } })).toBe(false);
    // The established V2 extensions remain open at the raw root; the durable validator owns their strict checks.
    const coverage = { intentConsistency: { aligned: true, explanation: 'Matches' }, scopePrecision: { verdict: 'precise', explanation: 'Narrow' }, traceCoverage: { sufficient: true, gaps: [], explanation: 'Complete' } };
    expect(Value.Check(schema, { ...judgment, codeReview: coverage })).toBe(true);
    expect((await new DefaultEvaluatorValidator().validate(judgment, 'task', 'artificer')).valid).toBe(false);
    expect(Value.Check(EvaluatorOutputV1Schema, judgment)).toBe(false);
  });

  describe('generateExample()', () => {
    it('generateExample matches snapshot', () => {
      const example = adapter.generateExample(DiagnosticianOutputV2Schema);
      expect(example).toMatchSnapshot();
    });

    it('produces JSON that passes Value.Check for DiagnosticianOutputV2Schema', () => {
      const json = adapter.generateExample(DiagnosticianOutputV2Schema);
      const parsed = JSON.parse(json);
      expect(Value.Check(DiagnosticianOutputV2Schema, parsed)).toBe(true);
    });

    it('Stage C example and provider-tool schema never advertise the four upstream facts', () => {
      const example: unknown = JSON.parse(adapter.generateExample(DiagRouterOutputSchema));
      expect(Value.Check(DiagRouterOutputSchema, example)).toBe(true);
      expect(Value.Check(DiagnosticianOutputV2Schema, example)).toBe(false);
      const tool = buildSchemaToolDefinition('diag-router-output', DiagRouterOutputSchema, adapter);
      for (const field of ['diagnosisId', 'rootCause', 'evidence', 'confidence']) {
        expect(example).not.toHaveProperty(field);
        expect(DiagRouterOutputSchema.properties).not.toHaveProperty(field);
        expect(tool.parameters).not.toHaveProperty(`properties.${field}`);
      }
    });

    it('produces JSON containing all required top-level fields', () => {
      const json = adapter.generateExample(DiagnosticianOutputV2Schema);
      const parsed = JSON.parse(json);
      expect(parsed).toHaveProperty('valid');
      expect(parsed).toHaveProperty('diagnosisId');
      expect(parsed).toHaveProperty('summary');
      expect(parsed).toHaveProperty('rootCause');
      expect(parsed).toHaveProperty('violatedPrinciples');
      expect(parsed).toHaveProperty('evidence');
      expect(parsed).toHaveProperty('recommendations');
      expect(parsed).toHaveProperty('confidence');
      // PRI-1146 V2: the root schemaVersion literal is required.
      expect(parsed).toHaveProperty('schemaVersion', 'diagnostician-output-v2');
    });

    it('PD-SPEC-001 V2: example shows exactly ONE principle recommendation and omits abstractedPrinciple', () => {
      // The rendered example is the RAW-output contract: the orchestrator
      // injects abstractedPrinciple from Stage B AFTER validation, so a model
      // imitating the example must neither pad recommendations nor hand-write
      // abstractedPrinciple. The old five-kind example taught both violations.
      const json = adapter.generateExample(DiagnosticianOutputV2Schema);
      const parsed = JSON.parse(json);
      const recs = parsed.recommendations as Record<string, unknown>[];
      expect(recs).toHaveLength(1);
      expect(recs[0]?.kind).toBe('principle');
      expect(recs[0]?.description).toBe('Example principle recommendation');
      expect(recs[0]?.recommendationRef).toBe('principle-1');
      expect(recs[0]?.abstractedPrinciple).toBeUndefined();
      expect(recs[0]?.principleAssociation).toBeUndefined();
    });

    it('PD-SPEC-001 V2: every recommendation kind remains individually legal (five-kind matrix)', async () => {
      // Per-kind required fields are no longer DEMONSTRATED in the example;
      // they are documented in the generated CONSTRAINTS (describeUnionVariants)
      // and guarded here: each kind, built per its variant contract, passes the
      // production DefaultDiagnosticianValidator (with the Stage B principle
      // injection simulated, exactly as DiagRouterRunner.postFetchTransform does).
      const validator = new DefaultDiagnosticianValidator();
      const base = JSON.parse(adapter.generateExample(DiagnosticianOutputV2Schema)) as Record<string, unknown>;
      const injectedPrinciple = {
        kind: 'principle',
        description: 'Example principle recommendation',
        recommendationRef: 'principle-1',
        abstractedPrinciple: 'Example abstracted principle text under 200 chars',
      };
      const kindRecs: Record<string, Record<string, unknown>> = {
        principle: injectedPrinciple,
        rule: {
          kind: 'rule',
          description: 'Example rule recommendation',
          recommendationRef: 'rule-1',
          triggerPattern: 'pattern-to-match',
          action: 'action-to-take',
          principleAssociation: {
            status: 'linked',
            relation: 'implements',
            target: { type: 'recommendation_ref', recommendationRef: 'principle-1' },
            rationale: 'This rule operationalizes the principle above',
            evidenceRefs: ['source-ref-1'],
          },
        },
        implementation: { kind: 'implementation', description: 'Example implementation recommendation', recommendationRef: 'implementation-1' },
        prompt: { kind: 'prompt', description: 'Example prompt recommendation', recommendationRef: 'prompt-1' },
        defer: { kind: 'defer', description: 'Example defer recommendation', recommendationRef: 'defer-1' },
      };
      for (const [kind, rec] of Object.entries(kindRecs)) {
        const recommendations = kind === 'principle' ? [rec] : [injectedPrinciple, rec];
        const refs = recommendations.map(r => r.recommendationRef);
        expect(new Set(refs).size, `${kind}: recommendationRef must stay unique within the artifact`).toBe(refs.length);
        const payload = { ...base, recommendations };
        // Runtime-guarded narrowing (rc-2): the TypeBox check is the gate; the
        // cast only satisfies the validator's typed parameter AFTER that gate.
        const typed = Value.Check(DiagnosticianOutputV2Schema, payload) ? (payload) : undefined;
        expect(typed, `${kind}: payload must satisfy DiagnosticianOutputV2Schema`).toBeDefined();
        const result = await validator.validate(typed as DiagnosticianOutputV2, 'diag-router');
        expect(result.valid, `${kind} must be legal per DefaultDiagnosticianValidator — errors: ${result.errors.join('; ')}`).toBe(true);
      }
    });

    it('confidence is a number between 0 and 1', () => {
      const json = adapter.generateExample(DiagnosticianOutputV2Schema);
      const parsed = JSON.parse(json);
      expect(typeof parsed.confidence).toBe('number');
      expect(parsed.confidence).toBeGreaterThanOrEqual(0);
      expect(parsed.confidence).toBeLessThanOrEqual(1);
    });
  });
});

describe('DiagnosticianOutputV2Schema annotations', () => {
  it('rootCause has description annotation for category prefix', () => {
    const rootCauseSchema = DiagnosticianOutputV2Schema.properties.rootCause as TSchema;
    expect(rootCauseSchema.description).toMatch(/category prefix/i);
  });

  it('confidence has description annotation', () => {
    const confidenceSchema = DiagnosticianOutputV2Schema.properties.confidence as TSchema;
    expect(typeof confidenceSchema.description).toBe('string');
    expect((confidenceSchema.description as string).length).toBeGreaterThan(0);
  });

  it('abstractedPrinciple has description annotation', () => {
    const absPrinciple = recommendationVariantProperties().abstractedPrinciple;
    expect(absPrinciple).toBeDefined();
    expect(typeof absPrinciple?.description).toBe('string');
  });

  it('triggerPattern has description annotation', () => {
    const trigger = recommendationVariantProperties().triggerPattern;
    expect(trigger).toBeDefined();
    expect(typeof trigger?.description).toBe('string');
  });

  it('action has description annotation', () => {
    const {action} = recommendationVariantProperties();
    expect(action).toBeDefined();
    expect(typeof action?.description).toBe('string');
  });
});

describe('generateConstraints()', () => {
  const adapter = new DefaultSchemaPromptAdapter();

  it('generateConstraints matches snapshot', () => {
    const constraints = adapter.generateConstraints(DiagnosticianOutputV2Schema);
    expect(constraints).toMatchSnapshot();
  });

  it('includes rootCause with category prefix description', () => {
    const constraints = adapter.generateConstraints(DiagnosticianOutputV2Schema);
    expect(constraints).toContain('rootCause');
    expect(constraints).toContain('category prefix');
  });

  it('includes confidence with number description', () => {
    const constraints = adapter.generateConstraints(DiagnosticianOutputV2Schema);
    expect(constraints).toContain('confidence');
    expect(constraints).toContain('NOT a string');
  });

  it('renders recommendations as a required object array with per-kind variants (PRI-1146)', () => {
    // PRI-1146: recommendations is a discriminated union of objects. D-01
    // review: `unknown[]` hid both the element kind and the collection bound;
    // the renderer now prints `object[]` plus each variant's required fields.
    const constraints = adapter.generateConstraints(DiagnosticianOutputV2Schema);
    expect(constraints).toContain('recommendations: object[] {minItems: 1} (required)');
    expect(constraints).toContain('variant kind "rule"');
  });

  it('renders array bounds, nested arrays inside item objects, and literal unions (D-01)', () => {
    const schema = Type.Object({
      entries: Type.Array(
        Type.Object({
          labels: Type.Array(Type.String(), { minItems: 1, maxItems: 3 }),
          mode: Type.Union([Type.Literal('a'), Type.Literal('b')]),
        }),
        { minItems: 1, maxItems: 5 },
      ),
    });

    const constraints = adapter.generateConstraints(schema);

    expect(constraints).toContain('entries: object[] {minItems: 1, maxItems: 5} (required)');
    // Nested array inside an array item: element type and both bounds.
    expect(constraints).toContain('.labels: string[] {minItems: 1, maxItems: 3} (required)');
    // All-literal union on an item field → exact enum values.
    expect(constraints).toContain('.mode: union {enum: a | b} (required)');
  });

  it('marks required fields as required (schemaVersion literal included)', () => {
    const constraints = adapter.generateConstraints(DiagnosticianOutputV2Schema);
    expect(constraints).toContain('valid: boolean');
    expect(constraints).toContain('(required)');
    expect(constraints).toContain('schemaVersion: string (required)');
  });

  it('marks optional fields as optional', () => {
    const constraints = adapter.generateConstraints(DiagnosticianOutputV2Schema);
    expect(constraints).toContain('ambiguityNotes');
    expect(constraints).toContain('(optional)');
  });
});

describe('generateSchemaSummary()', () => {
  const adapter = new DefaultSchemaPromptAdapter();

  it('delegates to deriveSchemaSummary and returns non-empty string', () => {
    const summary = adapter.generateSchemaSummary(DiagnosticianOutputV2Schema);
    expect(typeof summary).toBe('string');
    expect(summary.length).toBeGreaterThan(0);
  });
});

describe('buildRecordDiagnosisV1Tool()', () => {
  const adapter = new DefaultSchemaPromptAdapter();

  it('returns a Tool with name record_diagnosis_v1', () => {
    const tool = buildRecordDiagnosisV1Tool(adapter, DiagnosticianOutputV2Schema);
    expect(tool.name).toBe('record_diagnosis_v1');
  });

  it('description contains schema-derived constraints', () => {
    const tool = buildRecordDiagnosisV1Tool(adapter, DiagnosticianOutputV2Schema);
    expect(tool.description).toContain('category prefix');
  });

  it('parameters reference the schema', () => {
    const tool = buildRecordDiagnosisV1Tool(adapter, DiagnosticianOutputV2Schema);
    expect(tool.parameters).toBe(DiagnosticianOutputV2Schema);
  });
});

describe('buildSchemaToolDefinition() (PRI-284)', () => {
  const adapter = new DefaultSchemaPromptAdapter();

  it('derives tool name from schemaRef (dreamer-output-v1 → record_dreamer_output_v1)', () => {
    const tool = buildSchemaToolDefinition('dreamer-output-v1', DiagnosticianOutputV2Schema, adapter);
    expect(tool.name).toBe('record_dreamer_output_v1');
  });

  it('description includes schemaRef and constraints', () => {
    const tool = buildSchemaToolDefinition('evaluator-output-v1', DiagnosticianOutputV2Schema, adapter);
    expect(tool.description).toContain('evaluator-output-v1');
    expect(tool.description).toContain('category prefix');
  });

  it('parameters reference the passed schema', () => {
    const tool = buildSchemaToolDefinition('philosopher-output-v1', DiagnosticianOutputV2Schema, adapter);
    expect(tool.parameters).toBe(DiagnosticianOutputV2Schema);
  });
});

describe('runtime safety hardening', () => {
  const adapter = new DefaultSchemaPromptAdapter();

  describe('deep schema recursion', () => {
    it('does not stack overflow on deeply nested schema', () => {
      let deep: Record<string, unknown> = { type: 'string' };
      for (let i = 0; i < 20; i++) {
        deep = { type: 'object', properties: { nested: deep as TSchema }, required: ['nested'] };
      }
      const result = adapter.generateExample(deep as TSchema);
      expect(typeof result).toBe('string');
      expect(() => JSON.parse(result)).not.toThrow();
    });

    it('does not stack overflow on deeply nested anyOf', () => {
      let deep: Record<string, unknown> = { type: 'string' };
      for (let i = 0; i < 20; i++) {
        deep = { anyOf: [deep as TSchema] };
      }
      const result = adapter.generateExample(deep as TSchema);
      expect(typeof result).toBe('string');
    });

    it('does not stack overflow on deeply nested array items', () => {
      let deep: Record<string, unknown> = { type: 'string' };
      for (let i = 0; i < 20; i++) {
        deep = { type: 'array', items: deep };
      }
      const result = adapter.generateExample(deep as TSchema);
      expect(typeof result).toBe('string');
    });
  });

  describe('malformed schema shapes', () => {
    it('returns fallback for null schema', () => {
      const result = adapter.generateConstraints(null as unknown as TSchema);
      expect(result).toBe('(unknown schema)');
    });

    it('returns fallback for non-object schema', () => {
      const result = adapter.generateConstraints('string' as unknown as TSchema);
      expect(result).toBe('(unknown schema)');
    });

    it('returns fallback for object schema without properties', () => {
      const result = adapter.generateConstraints({ type: 'object' } as unknown as TSchema);
      expect(result).toBe('(object schema without properties)');
    });

    it('returns fallback for empty schema', () => {
      const result = adapter.generateExample({} as unknown as TSchema);
      expect(typeof result).toBe('string');
      expect(result).toBe('null');
    });

    it('generateConstraints returns type info for non-object schema', () => {
      const result = adapter.generateConstraints({ type: 'string' } as unknown as TSchema);
      expect(result).toBe('type: string');
    });

    it('generateConstraints returns fallback for schema with no type', () => {
      const result = adapter.generateConstraints({ anyOf: [] } as unknown as TSchema);
      expect(result).toBe('(complex schema)');
    });

    it('handles schema with properties containing non-object values', () => {
      const schema = {
        type: 'object',
        properties: {
          valid: { type: 'boolean' },
          bad: null,
          alsoBad: 42,
        },
        required: ['valid'],
      } as unknown as TSchema;
      const result = adapter.generateConstraints(schema);
      expect(result).toContain('valid: boolean');
      expect(result).not.toContain('bad');
    });
  });

  describe('diagnostician schema recommendation kinds (PD-SPEC-001 V2)', () => {
    it('renders the single principle recommendation even when generateValueForSchema returns non-record', () => {
      const minimalSchema = {
        type: 'object',
        properties: {
          recommendations: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                kind: {
                  anyOf: [
                    { const: 'principle' },
                    { const: 'rule' },
                    { const: 'implementation' },
                    { const: 'prompt' },
                    { const: 'defer' },
                  ],
                },
              },
            },
          },
        },
        required: ['recommendations'],
      } as unknown as TSchema;

      const example = adapter.generateExample(minimalSchema);
      const parsed = JSON.parse(example);
      expect(Array.isArray(parsed.recommendations)).toBe(true);
      const recs = parsed.recommendations as Record<string, unknown>[];
      // V2: the fallback branch renders the same raw-output-correct single
      // principle recommendation as the primary branch (no padding, no
      // hand-written abstractedPrinciple).
      expect(recs).toHaveLength(1);
      expect(recs[0]?.kind).toBe('principle');
      expect(recs[0]?.recommendationRef).toBe('principle-1');
      expect(recs[0]?.abstractedPrinciple).toBeUndefined();
    });
  });
});
