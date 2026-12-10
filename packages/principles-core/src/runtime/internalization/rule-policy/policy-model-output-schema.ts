import { Type } from '@sinclair/typebox';

/** Structured-output shape for a model-authored RulePolicyV2. Runtime validation remains fail-closed in rule-policy.ts. */
export const RulePolicyModelOutputSchema = Type.Object({
  version: Type.Literal(2),
  principleId: Type.String({ minLength: 1 }),
  appliesTo: Type.Array(Type.Union([Type.Literal('write'), Type.Literal('execute'), Type.Literal('agent')]), { minItems: 1, uniqueItems: true }),
  trigger: Type.Record(Type.String(), Type.Unknown()),
  obligation: Type.Object({
    label: Type.String({ minLength: 1 }),
    acts: Type.Array(Type.String({ minLength: 1 }), { minItems: 1 }),
    customChecks: Type.Array(Type.Object({
      id: Type.String({ pattern: '^[a-z0-9_]{1,32}$' }),
      act: Type.String({ minLength: 1 }),
      question: Type.String({ minLength: 1 }),
    })),
    freshAfter: Type.String({ minLength: 1 }),
    scope: Type.Object({ enforce: Type.Boolean() }),
    requireEvidenceCrossCheck: Type.Boolean(),
  }),
  suggestedEnforcement: Type.Object({
    start: Type.Union([Type.Literal('observe'), Type.Literal('remind'), Type.Literal('block')]),
    escalateAfterReminders: Type.Union([Type.Integer({ minimum: 1 }), Type.Null()]),
    waiverQuota: Type.Integer({ minimum: 0 }),
  }),
  extraExemptPrefixes: Type.Array(Type.String()),
  messages: Type.Object({ why: Type.String({ minLength: 1 }) }),
  tests: Type.Array(Type.Object({
    id: Type.String({ minLength: 1 }),
    origin: Type.Union([Type.Literal('source'), Type.Literal('positive'), Type.Literal('negative')]),
    description: Type.String({ minLength: 1 }),
    facts: Type.Record(Type.String(), Type.Unknown()),
    expect: Type.Union([Type.Literal('trigger'), Type.Literal('no_trigger')]),
  }), { minItems: 5 }),
});
