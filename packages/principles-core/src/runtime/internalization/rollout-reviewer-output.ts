import { Type } from '@sinclair/typebox';

export interface RolloutReviewerReview {
  readonly decision: 'approve_rollout' | 'needs_revision' | 'reject';
  readonly summary: string;
  readonly confidence: number;
  readonly requiredChanges: readonly string[];
  readonly rolloutRisks: readonly string[];
  readonly safetyChecks: readonly string[];
}

export interface RolloutReviewerSourceTrace {
  /**
   * Code-chain reviews only (PRI-720): the reviewed evaluator artifact.
   * Optional at the durable schema level; required per review mode by
   * DefaultRolloutReviewerValidator (code_chain vs principle_semantic).
   */
  readonly evaluatorArtifactId?: string;
  readonly artificerArtifactId?: string;
  readonly scribeArtifactId?: string;
  readonly philosopherArtifactId?: string;
  readonly dreamerArtifactId?: string;
}

export interface RolloutReviewerOutputV1 {
  readonly taskId: string;
  /** Code-chain reviews: the reviewed evaluator artifact (validator-enforced). */
  readonly sourceEvaluatorArtifactId?: string;
  /**
   * PRI-720 principle semantic mode: the reviewed source is the SCRIBE
   * principle artifact. Required (and validated against the runner-owned
   * authority) when the review runs in principle semantic mode; absent on
   * code-chain reviews.
   */
  readonly sourceScribeArtifactId?: string;
  readonly review: RolloutReviewerReview;
  readonly sourceTrace: RolloutReviewerSourceTrace;
  readonly risks: readonly string[];
  readonly generatedAt: string;
}

/** PRI-720: which contract the rollout review runs under. */
export type RolloutReviewMode = 'principle_semantic' | 'code_chain';

/** Reads one field off an untrusted record without `as` casts (rc-1/rc-2). */
function readTraceField(source: unknown, field: string): unknown {
  if (typeof source !== 'object' || source === null) return undefined;
  return Reflect.get(source, field);
}

export const ROLLOUT_REVIEWER_DECISIONS = ['approve_rollout', 'needs_revision', 'reject'] as const;

export const RolloutReviewerReviewSchema = Type.Object({
  decision: Type.Union([
    Type.Literal('approve_rollout'),
    Type.Literal('needs_revision'),
    Type.Literal('reject'),
  ]),
  summary: Type.String({ minLength: 1, pattern: '\\S' }),
  confidence: Type.Number({ minimum: 0, maximum: 1 }),
  requiredChanges: Type.Array(Type.String({ pattern: '\\S' })),
  rolloutRisks: Type.Array(Type.String()),
  safetyChecks: Type.Array(Type.String()),
});

export const RolloutReviewerSourceTraceSchema = Type.Object({
  // Mode-specific identity is checked by the durable-output validator.
  evaluatorArtifactId: Type.Optional(Type.String({ minLength: 1 })),
  artificerArtifactId: Type.Optional(Type.String()),
  scribeArtifactId: Type.Optional(Type.String()),
  philosopherArtifactId: Type.Optional(Type.String()),
  dreamerArtifactId: Type.Optional(Type.String()),
});

export const RolloutReviewerOutputV1Schema = Type.Object({
  taskId: Type.String({ minLength: 1 }),
  // PRI-720: per-mode presence is enforced by DefaultRolloutReviewerValidator
  // (code_chain requires sourceEvaluatorArtifactId, principle_semantic requires
  // sourceScribeArtifactId) — the schema keeps both optional so one output
  // contract serves both review modes.
  sourceEvaluatorArtifactId: Type.Optional(Type.String({ minLength: 1 })),
  sourceScribeArtifactId: Type.Optional(Type.String({ minLength: 1 })),
  review: RolloutReviewerReviewSchema,
  sourceTrace: RolloutReviewerSourceTraceSchema,
  risks: Type.Array(Type.String()),
  generatedAt: Type.String({ minLength: 1 }),
});

/** The model supplies judgment only; the runner assembles the durable V1 envelope. */
export type RolloutReviewerModelOutput = Pick<RolloutReviewerOutputV1, 'review' | 'risks'>;
export const RolloutReviewerModelOutputSchema = Type.Pick(RolloutReviewerOutputV1Schema, ['review', 'risks']);

export interface RolloutReviewerValidationResult {
  readonly valid: boolean;
  readonly errors: readonly string[];
  readonly errorCategory?: string;
}

interface RolloutReviewerValidatorOptions {
  /** Runner-owned source artifact id the output must echo exactly (rc-6). */
  expectedSourceArtifactId?: string;
  /** PRI-720: review contract mode; defaults to the legacy code_chain. */
  reviewMode?: RolloutReviewMode;
}

export interface RolloutReviewerValidator {
  validate(
    output: RolloutReviewerOutputV1,
    taskId: string,
    options?: RolloutReviewerValidatorOptions,
  ): Promise<RolloutReviewerValidationResult>;
}

export class DefaultRolloutReviewerValidator implements RolloutReviewerValidator {
  // eslint-disable-next-line @typescript-eslint/class-methods-use-this
  async validate(
    output: RolloutReviewerOutputV1,
    taskId: string,
    options?: RolloutReviewerValidatorOptions,
  ): Promise<RolloutReviewerValidationResult> {
    const errors: string[] = [];

    if (typeof output !== 'object' || output === null) {
      return { valid: false, errors: ['Output is not an object'], errorCategory: 'output_invalid' };
    }

    if (output.taskId !== taskId) {
      errors.push(`taskId mismatch: expected ${taskId}, got ${String(output.taskId)}`);
    }

    const expectedSourceArtifactId = options?.expectedSourceArtifactId;
    const reviewMode = options?.reviewMode ?? 'code_chain';

    // PRI-720: the lineage field under review depends on the review mode —
    // code_chain reviews the evaluator artifact; principle_semantic reviews
    // the exact SCRIBE principle artifact (reviewed = validated = approved =
    // activated identity).
    const sourceField = reviewMode === 'principle_semantic' ? 'sourceScribeArtifactId' : 'sourceEvaluatorArtifactId';
    const traceField = reviewMode === 'principle_semantic' ? 'scribeArtifactId' : 'evaluatorArtifactId';
    const sourceValue = reviewMode === 'principle_semantic' ? output.sourceScribeArtifactId : output.sourceEvaluatorArtifactId;
    const traceValue = readTraceField(output.sourceTrace, traceField);

    if (typeof sourceValue !== 'string' || sourceValue.trim() === '') {
      errors.push(`${sourceField} must be non-empty string (${reviewMode} review)`);
    } else if (expectedSourceArtifactId && sourceValue !== expectedSourceArtifactId) {
      errors.push(`${sourceField} mismatch: expected ${expectedSourceArtifactId}, got ${sourceValue}`);
    }

    if (typeof output.review !== 'object' || output.review === null) {
      errors.push('review must be an object');
    } else {
      const rv = output.review as unknown as Record<string, unknown>;
      if (!ROLLOUT_REVIEWER_DECISIONS.includes(rv.decision as 'approve_rollout' | 'needs_revision' | 'reject')) {
        errors.push(`review.decision must be one of ${ROLLOUT_REVIEWER_DECISIONS.join('/')}, got ${String(rv.decision)}`);
      }
      if (typeof rv.summary !== 'string' || (rv.summary).trim() === '') errors.push('review.summary must be non-empty string');
      if (typeof rv.confidence !== 'number' || !Number.isFinite(rv.confidence)) errors.push('review.confidence must be number');
      else if (rv.confidence < 0 || rv.confidence > 1) errors.push('review.confidence must be in [0, 1]');
      if (!Array.isArray(rv.requiredChanges)) errors.push('review.requiredChanges must be an array');
      else if (!(rv.requiredChanges as unknown[]).every(e => typeof e === 'string')) errors.push('review.requiredChanges must be an array of strings');

      // PD-BEHAVIOR-FIDELITY-001 Gate 2: 语义一致性门。R3 实测
      // (rollout_reviewer-408fe3a1) 的诊断是：评审者看见了 statement 的豁免
      // 与 ownerRequirementGaps，仍 approve_rollout 且 requiredChanges=[]。
      //
      // 这里只做**结构性自相矛盾**的确定性阻断（decision 与 requiredChanges
      // 互斥/空转），语义判断交给 Reviewer：Gate 4 的真实复验证明"非空 gaps
      // 一律禁止 approve"会误杀忠实原则——门禁复验中 Scribe 已从 statement
      // 删除豁免，只把"未采纳的上游建议"作为披露写进 gaps。技能分工保持
      // LLM 判语义、validator 判结构。
      const { decision } = rv;
      if (reviewMode === 'principle_semantic'
        && typeof decision === 'string'
        && (ROLLOUT_REVIEWER_DECISIONS as readonly string[]).includes(decision)) {
        const requiredChanges = Array.isArray(rv.requiredChanges) ? rv.requiredChanges : [];
        if (decision === 'approve_rollout' && requiredChanges.length > 0) {
          errors.push('review.decision approve_rollout contradicts a non-empty review.requiredChanges — a required semantic change means the principle is not approvable; return needs_revision and list it, or drop it from requiredChanges if it is not actually required');
        }
        if (decision === 'reject' && requiredChanges.length > 0) {
          errors.push('review.decision reject requires empty review.requiredChanges; use needs_revision for actionable fixes');
        }
        if (decision === 'needs_revision' && (requiredChanges.length === 0
          || requiredChanges.some(value => typeof value !== 'string' || !value.trim()))) {
          errors.push('review.decision needs_revision requires at least one concrete review.requiredChanges entry naming the semantic fix the Scribe must make');
        }
      }
      if (!Array.isArray(rv.rolloutRisks)) errors.push('review.rolloutRisks must be an array');
      else if (!(rv.rolloutRisks as unknown[]).every(e => typeof e === 'string')) errors.push('review.rolloutRisks must be an array of strings');
      if (!Array.isArray(rv.safetyChecks)) errors.push('review.safetyChecks must be an array');
      else if (!(rv.safetyChecks as unknown[]).every(e => typeof e === 'string')) errors.push('review.safetyChecks must be an array of strings');
    }

    if (typeof output.sourceTrace !== 'object' || output.sourceTrace === null) {
      errors.push('sourceTrace must be an object');
    } else {
      const st = output.sourceTrace as unknown as Record<string, unknown>;
      if (reviewMode === 'code_chain') {
        if (typeof st.evaluatorArtifactId !== 'string' || (st.evaluatorArtifactId).trim() === '') {
          errors.push('sourceTrace.evaluatorArtifactId must be non-empty string');
        } else if (expectedSourceArtifactId && st.evaluatorArtifactId !== expectedSourceArtifactId) {
          errors.push(`sourceTrace.evaluatorArtifactId mismatch: expected ${expectedSourceArtifactId}, got ${st.evaluatorArtifactId}`);
        }
      } else {
        if (typeof st.scribeArtifactId !== 'string' || (st.scribeArtifactId).trim() === '') {
          errors.push('sourceTrace.scribeArtifactId must be non-empty string (principle semantic review)');
        } else if (expectedSourceArtifactId && st.scribeArtifactId !== expectedSourceArtifactId) {
          errors.push(`sourceTrace.scribeArtifactId mismatch: expected ${expectedSourceArtifactId}, got ${st.scribeArtifactId}`);
        }
        if (st.evaluatorArtifactId !== undefined && typeof st.evaluatorArtifactId !== 'string') {
          errors.push('sourceTrace.evaluatorArtifactId must be string if present');
        }
      }
      if (st.artificerArtifactId !== undefined && typeof st.artificerArtifactId !== 'string') {
        errors.push('sourceTrace.artificerArtifactId must be string if present');
      }
      if (st.scribeArtifactId !== undefined && typeof st.scribeArtifactId !== 'string') {
        errors.push('sourceTrace.scribeArtifactId must be string if present');
      }
      if (st.philosopherArtifactId !== undefined && typeof st.philosopherArtifactId !== 'string') {
        errors.push('sourceTrace.philosopherArtifactId must be string if present');
      }
      if (st.dreamerArtifactId !== undefined && typeof st.dreamerArtifactId !== 'string') {
        errors.push('sourceTrace.dreamerArtifactId must be string if present');
      }
    }

    if (!Array.isArray(output.risks)) {
      errors.push('risks must be an array');
    } else if (!(output.risks as unknown[]).every(e => typeof e === 'string')) {
      errors.push('risks must be an array of strings');
    }

    if (typeof sourceValue === 'string' && sourceValue.trim() !== '' && traceValue !== undefined) {
      if (typeof traceValue !== 'string' || traceValue.trim() === '') {
        errors.push(`sourceTrace.${traceField} must be non-empty string when present`);
      } else if (sourceValue !== traceValue) {
        errors.push(`${sourceField} and sourceTrace.${traceField} must match`);
      }
    }

    if (typeof output.generatedAt !== 'string' || output.generatedAt.trim() === '') {
      errors.push('generatedAt must be non-empty string');
    }

    return errors.length > 0
      ? { valid: false, errors, errorCategory: 'output_invalid' }
      : { valid: true, errors: [] };
  }
}
