/**
 * Output-schema shells for the two owner-brief model calls.
 *
 * The adapter checks a parsed answer against the TypeBox schema named by
 * `outputSchemaRef` before our guards run, and a schema miss can trigger the
 * adapter's repair loop (extra model calls). These shells are therefore
 * deliberately loose: they pin only the top-level shape. Every semantic rule
 * stays in the hand-written guards (`validateBriefOutput`, `validateReviewOutput`),
 * so a semantic defect reaches the guard and is reported there.
 *
 * `recommendation` also lists its three sub-keys: the strict-schema converter
 * (`typeboxToOpenAIJsonSchema`) forces `additionalProperties:false` on every
 * object, so an object without declared properties would collapse to `{}` for
 * providers that decode against the schema.
 */
import { Type } from '@sinclair/typebox';

/** Registry key (OUTPUT_SCHEMA_REGISTRY) for the briefer answer. */
export const OWNER_BRIEF_OUTPUT_SCHEMA_REF = 'owner-brief-output';
/** Registry key (OUTPUT_SCHEMA_REGISTRY) for the reviewer answer. */
export const BRIEF_REVIEW_OUTPUT_SCHEMA_REF = 'brief-review-output';

export const OwnerBriefOutputSchema = Type.Object({
  claim: Type.String(),
  lead: Type.String(),
  points: Type.Array(Type.Unknown()),
  afterAdoption: Type.String(),
  risks: Type.Array(Type.Unknown()),
  recommendation: Type.Object({
    action: Type.String(),
    basis: Type.String(),
    reason: Type.String(),
  }, { additionalProperties: true }),
  unknowns: Type.Array(Type.Unknown()),
});

export const BriefReviewOutputSchema = Type.Object({
  checks: Type.Array(Type.Unknown()),
  warningResponses: Type.Optional(Type.Array(Type.Unknown())),
  verdict: Type.String(),
  requiredChanges: Type.Array(Type.Unknown()),
});