/**
 * Output Schema Registry — shared mapping from `outputSchemaRef` string to the
 * TypeBox schema that validates a runtime adapter's parsed output.
 *
 * Single source of truth for PiAiRuntimeAdapter (and any future
 * PDRuntimeAdapter). Extracted from pi-ai-runtime-adapter.ts so every caller
 * validates Stage A/B outputs against the correct schema
 * instead of hardcoding a stage-specific schema.
 *
 * Why this matters: the split diagnostician pipeline runs three stages, each
 * producing a DIFFERENT output shape:
 *   - Stage A (diag_rootcause) → DiagRootCauseOutputV1 (causalChain, rootCauseCategory)
 *   - Stage B (diag_distiller) → DiagDistillerOutputV1 (abstractedPrinciple, rationale)
 *   - Stage C (diag_router)    → DiagRouterOutput (violatedPrinciples,
 *     recommendations with recommendationRef + principleAssociation — PRI-1146 V2 Only)
 * Stage runners pass `outputSchemaRef` on StartRunInput to name which shape they
 * expect; adapters MUST resolve the schema from this registry rather than assume
 * a single stage's shape.
 */
import type { TSchema } from '@sinclair/typebox';
import { DiagnosticianOutputV2Schema, DiagRouterOutputSchema } from '../diagnostician-output.js';
import { DiagRootCauseModelOutputSchema } from '../diagnostician/diag-rootcause-output.js';
import { DiagDistillerModelOutputSchema } from '../diagnostician/diag-distiller-output.js';
import { DreamerModelOutputSchema } from '../internalization/dreamer-output.js';
import { PhilosopherModelOutputSchema } from '../internalization/philosopher-output.js';
import { ScribeModelOutputSchema } from '../internalization/scribe-output.js';
import { ArtificerPolicyGenerationOutputSchema } from '../internalization/artificer-policy-generation.js';
import { PolicyRefinerOutputSchema } from '../internalization/rule-policy/policy-refiner.js';
import { EvaluatorModelOutputSchema } from '../internalization/evaluator-output.js';
import { RolloutReviewerModelOutputSchema } from '../internalization/rollout-reviewer-output.js';
import { CorrectionObserverOutputV1Schema } from '../observer/correction-observer.js';
import { SignalClassificationOutputV2Schema } from '../signal-collector/types.js';
import { ReuseEvaluationOutputV1Schema } from '../principle-reuse/reuse-evaluation-output.js';
import { LearningLabActorActionV1Schema } from '../learning-lab/actor-action-output.js';
import { AdaptiveSelectionOutputV1Schema } from '../activation/adaptive-selection-output.js';
import {
  BRIEF_REVIEW_OUTPUT_SCHEMA_REF,
  BriefReviewOutputSchema,
  OWNER_BRIEF_OUTPUT_SCHEMA_REF,
  OwnerBriefOutputSchema,
} from '../internalization/owner-brief/owner-brief-output.js';

/**
 * Map of `outputSchemaRef` string → TypeBox schema. Keys match the
 * `outputSchemaRef` values passed by each runner's `invokeRuntime()`.
 */
export const OUTPUT_SCHEMA_REGISTRY: ReadonlyMap<string, TSchema> = new Map<string, TSchema>([
  // Version-neutral canonical keys only (Clean-Slate single standard).
  // Any historical versioned spelling (-v1/-v2) intentionally fails loud
  // (`resolveOutputSchema` returns undefined → `Unknown outputSchemaRef`).
  ['diagnostician-output', DiagnosticianOutputV2Schema],
  ['diag-router-output', DiagRouterOutputSchema],
  ['diag-rootcause-output', DiagRootCauseModelOutputSchema],
  ['diag-distiller-output', DiagDistillerModelOutputSchema],
  ['dreamer-output', DreamerModelOutputSchema],
  ['philosopher-output', PhilosopherModelOutputSchema],
  ['scribe-output', ScribeModelOutputSchema],
  ['artificer-policy-output', ArtificerPolicyGenerationOutputSchema],
  ['policy-refiner-output', PolicyRefinerOutputSchema],
  ['evaluator-output', EvaluatorModelOutputSchema],
  ['rollout-reviewer-output', RolloutReviewerModelOutputSchema],
  ['correction-observer-output', CorrectionObserverOutputV1Schema],
  ['signal-classification-output', SignalClassificationOutputV2Schema],
  // PRI-917 v0.3.2: the Semantic Reuse Evaluation Capability's proposal contract
  // (proposal-only — its outputs are never persisted; SPEC section 4.2/10).
  ['reuse-evaluation-output', ReuseEvaluationOutputV1Schema],
  // PRI-966 G2: the Learning Lab real-actor round contract — one environment
  // action per interactive round for the research actor. Production runners
  // never pass this ref; see learning-lab/actor-action-output.ts.
  ['learning-lab-actor-action', LearningLabActorActionV1Schema],
  // Phase-1 stability S5: the host-runtime adaptive principle selector
  // (`createSingleModelSelector`) passes this ref, so its answer is validated
  // by the same schema-gated path every other runner already uses. The host
  // still owns candidate lookup, digest re-verification and ambiguity checks;
  // this schema only rejects structurally incomplete answers.
  ['adaptive-selection-output', AdaptiveSelectionOutputV1Schema],
  // Owner-brief module phase 1: loose top-level shells; semantic rules live in
  // the owner-brief guards (see internalization/owner-brief/owner-brief-output.ts).
  [OWNER_BRIEF_OUTPUT_SCHEMA_REF, OwnerBriefOutputSchema],
  [BRIEF_REVIEW_OUTPUT_SCHEMA_REF, BriefReviewOutputSchema],
]);

/**
 * Resolve the TypeBox schema for a given `outputSchemaRef`.
 *
 * @param ref - the version-neutral outputSchemaRef string passed by a runner (e.g. 'diag-rootcause-output').
 * @returns the matching schema, or `undefined` when:
 *   - `ref` is undefined/null/empty (caller should apply its own default), OR
 *   - `ref` is a non-empty string not present in `OUTPUT_SCHEMA_REGISTRY`
 *     (including retired `-v1`/`-v2` spellings; caller should fail loud).
 * Callers MUST distinguish these two cases: an absent ref is "use default", an
 * unknown ref is a bug (fail loud per rc-3-fail-loud-missing).
 */
export function resolveOutputSchema(ref: string | undefined | null): TSchema | undefined {
  if (!ref) return undefined;
  return OUTPUT_SCHEMA_REGISTRY.get(ref);
}
