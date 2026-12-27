/**
 * ScribeOutputV1 — Output schema for the Scribe peer runner.
 *
 * The Scribe reads a Philosopher artifact and produces a formal principle
 * draft with statement, rationale, applicability, and anti-patterns.
 * This is the third stage in the internalization pipeline
 * (Dreamer → Philosopher → Scribe → Artificer).
 *
 * @see docs/adr/0003-peer-agent-state-machine-orchestration.md
 */

import { Type } from '@sinclair/typebox';
import type { IntentContractV1, ScribeExecutionConditionsV1 } from './intent-contract.js';
import {
  STRATEGIC_CONFLICT_STATUS_VALUES,
  STRATEGIC_RELEVANCE_VALUES,
  isValidIntentContractV1,
  isValidScribeExecutionConditionsV1,
} from './intent-contract.js';
import { collectScribeIntentMaterial, isTextualBasisAnchored, findUndeclaredApprovalDependency } from './textual-basis-anchor.js';

export interface ScribePrincipleDraft {
  readonly title: string;
  readonly statement: string;
  readonly rationale: string;
  readonly applicability: readonly string[];
  readonly antiPatterns: readonly string[];
  readonly confidence: number;
}

export interface ScribeSourceTrace {
  readonly dreamerArtifactId?: string;
  readonly philosopherArtifactId: string;
}

export interface ScribeOutputV1 {
  readonly taskId: string;
  readonly sourcePhilosopherArtifactId: string;
  readonly principleDraft: ScribePrincipleDraft;
  readonly sourceTrace: ScribeSourceTrace;
  readonly risks: readonly string[];
  readonly generatedAt: string;
  /**
   * PRI-703 Phase 1 (Owner decision 2026-09-07): structured Owner-intent
   * contract — the single alignment anchor for rule generation / evaluation /
   * repair. Optional on the wire for backward compatibility: scribe outputs
   * that predate this field lack it and downstream stages degrade
   * best-effort (rc-9 observable, never silent). Present-but-malformed is a
   * hard validator rejection — a corrupted anchor is worse than none.
   */
  readonly intentContract?: IntentContractV1;
  /**
   * SPEC-RULECODE-QUALITY-001 A1: machine-readable execution conditions —
   * which trusted external facts (e.g. design_approval) the principle's
   * enforcement depends on, each grounded in Owner-attributed text. Consumed
   * by the artificer intent preflight BEFORE any generation call. Optional on
   * the wire (legacy scribe artifacts predate it); present-but-malformed is
   * a hard validator rejection — a corrupted condition record is worse than
   * none. The declaration is a SCRIBE semantic judgment, never an Owner
   * decision; the fact itself is resolved by a host trusted-facts port.
   */
  readonly executionConditions?: ScribeExecutionConditionsV1;
  /**
   * r6 review fix (P1-2, 2026-10-12): structured channel for Owner-attributed
   * requirements the scribe did NOT carry into the intentContract (narrowed,
   * partially carried, or dropped). Each entry states the requirement and why
   * it is not carried. This is the machine-consumed governance surface — the
   * pipeline surfaces it on the result and the evaluator is obliged to treat
   * these requirements as uncovered (never satisfied by implication); an
   * unresolved gap can only be closed by the Owner. Optional on the wire;
   * present-but-malformed is a hard validator rejection.
   */
  readonly ownerRequirementGaps?: readonly string[];
}

const ScribePrincipleDraftSchema = Type.Object({
  title: Type.String({ minLength: 1 }),
  statement: Type.String({ minLength: 1 }),
  rationale: Type.String({ minLength: 1 }),
  applicability: Type.Array(Type.String()),
  antiPatterns: Type.Array(Type.String()),
  confidence: Type.Number({ minimum: 0, maximum: 1 }),
});

const ScribeSourceTraceSchema = Type.Object({
  dreamerArtifactId: Type.Optional(Type.String()),
  philosopherArtifactId: Type.String({ minLength: 1 }),
});

const ScribeStrategicConflictSchema = Type.Object({
  against: Type.Union([Type.Literal('core_principle'), Type.Literal('owner_intent')]),
  ref: Type.String({ minLength: 1 }),
  status: Type.Union([Type.Literal('potential'), Type.Literal('confirmed')]),
  evidenceRefs: Type.Array(Type.String({ minLength: 1 }), { minItems: 1 }),
});

/**
 * SIA v1.2 (SPEC §8.2): the model-authored part of the V2 contract.
 *
 * Only `conflicts[]` (and optionally `corePrincipleRefs`) are model-authored.
 * `relevance` / `rationale` / `conflictStatus` / `strategicIntent` are
 * SERVER-derived at the success boundary (intent-contract.ts
 * `assembleIntentContractV2`) — they are accepted on the wire so a model that
 * volunteers them is observed, but they never become the authority.
 */
const ScribeStrategicAssessmentSchema = Type.Object({
  relevance: Type.Optional(Type.Union([
    Type.Literal('relevant'),
    Type.Literal('not_applicable'),
    Type.Literal('insufficient_evidence'),
    Type.Literal('not_configured'),
  ])),
  rationale: Type.Optional(Type.String({ minLength: 1 })),
  conflictStatus: Type.Optional(Type.Union([
    Type.Literal('none'),
    Type.Literal('potential'),
    Type.Literal('confirmed'),
  ])),
  conflicts: Type.Optional(Type.Array(ScribeStrategicConflictSchema)),
});

const ScribeIntentContractSchema = Type.Object({
  ownerIntent: Type.String({ minLength: 1 }),
  targetBehavior: Type.String({ minLength: 1 }),
  forbiddenBehavior: Type.String({ minLength: 1 }),
  evidenceSource: Type.String({ minLength: 1 }),
  validationExpectation: Type.String({ minLength: 1 }),
  // SIA v1.2 additive keys. Declared here because the live runtime contract is
  // emitted with `additionalProperties: false` on strict decoding endpoints —
  // an undeclared key would make the V2 surface impossible to emit there.
  // `strategicIntent` is deliberately NOT declared: it is server-authored only.
  schemaVersion: Type.Optional(Type.Literal(2)),
  strategicAssessment: Type.Optional(ScribeStrategicAssessmentSchema),
  corePrincipleRefs: Type.Optional(Type.Array(Type.String())),
});

const ScribeExecutionConditionsSchema = Type.Object({
  version: Type.Literal(1),
  requiredFacts: Type.Array(Type.Object({
    factKind: Type.String({ minLength: 1 }),
    required: Type.Boolean(),
    textualBasis: Type.String({ minLength: 1 }),
  })),
});

export const ScribeOutputV1Schema = Type.Object({
  taskId: Type.String({ minLength: 1 }),
  sourcePhilosopherArtifactId: Type.String({ minLength: 1 }),
  principleDraft: ScribePrincipleDraftSchema,
  sourceTrace: ScribeSourceTraceSchema,
  risks: Type.Array(Type.String()),
  generatedAt: Type.String({ minLength: 1 }),
  // New Scribe generation requires both RuleCode anchors. Legacy artifact
  // readers remain compatible through the optional fields on ScribeOutputV1
  // and the extraction helpers; this schema only describes new model output.
  intentContract: ScribeIntentContractSchema,
  executionConditions: ScribeExecutionConditionsSchema,
  // r6 review fix (P1-2): optional structured coverage-gap channel. This
  // schema is a LIVE runtime contract (output-schema-registry → pi-ai
  // adapter → response_format json_schema with additionalProperties:false on
  // strict decoding endpoints) — an absent field would make declared gaps
  // IMPOSSIBLE for the model to emit there, silently disabling the whole
  // disposition path. Element-level validation stays with the hand-rolled
  // DefaultScribeValidator (same discipline as intentContract).
  ownerRequirementGaps: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
});

/** Fresh model output; the trusted runner supplies lineage, trace and generation time. */
export const ScribeModelOutputSchema = Type.Omit(
  ScribeOutputV1Schema, ['taskId', 'sourcePhilosopherArtifactId', 'sourceTrace', 'generatedAt'],
  { additionalProperties: false },
);

export interface ScribeValidationResult {
  readonly valid: boolean;
  readonly errors: readonly string[];
  readonly errorCategory?: string;
}

/**
 * SPEC-PRI-1047 修复 A: Scribe 成功边界的锚定材料入参。可选——缺省时
 * DefaultScribeValidator 跳过锚定检查（与上游材料不可解析时的降级语义
 * 一致：该缺口由 artificer intent preflight 的既有停点兜底）。提供时必须
 * 是与 preflight 同口径（collectUpstreamNormalisedText）计算出的上游材料
 * 归一化文本，ScribeRunner 负责传入，validator 自身不做 I/O。
 */
interface ScribeAnchoringOptions {
  readonly upstreamAnchorMaterial?: { readonly normalisedText: string } | null;
  /**
   * SIA v1.2 (SPEC §8.2 / §12): strategic intent anchoring is enabled so the
   * resulting contract is assembled as a complete IntentContractV2 at the
   * success boundary.
   */
  readonly strategicAnchoring?: boolean;
}

export interface ScribeValidator {
  /**
   * Validate untrusted LLM/runtime output.
   *
   * Receives `unknown` — must perform runtime validation before
   * treating as ScribeOutputV1 (ERR-001, ERR-005).
   */
  validate(
    output: unknown,
    taskId: string,
    expectedSourcePhilosopherArtifactId?: string,
    anchoring?: ScribeAnchoringOptions,
  ): Promise<ScribeValidationResult>;
}

/** Runtime type guard: true if v is a non-null plain object (not an array). */
function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/**
 * SIA v1.2 (SPEC §8.2): validate the MODEL-authored portion of the strategic
 * contract. The authoritative V2 is assembled by the server at the success
 * boundary; this check only stops malformed / out-of-mode surfaces before
 * they are accepted as a successful scribe output. Returns null when fine.
 */
function validateModelStrategicSurface(untrustedContract: unknown, strategicAnchoring: boolean): string | null {
  if (!isRecord(untrustedContract)) return 'intentContract must be an object';
  const contract = untrustedContract;
  const hasSchemaVersion = Object.hasOwn(contract, 'schemaVersion') && contract.schemaVersion !== undefined;
  const hasAssessment = Object.hasOwn(contract, 'strategicAssessment') && contract.strategicAssessment !== undefined;
  const hasRefs = Object.hasOwn(contract, 'corePrincipleRefs') && contract.corePrincipleRefs !== undefined;

  if (!strategicAnchoring) {
    // SPEC §12: with the switch off the contract keeps its V1 shape, so there
    // is no such thing as an "incomplete V2".
    return hasSchemaVersion || hasAssessment || hasRefs
      ? 'intentContract must stay in V1 shape when intent anchoring is disabled (no schemaVersion / strategicAssessment / corePrincipleRefs)'
      : null;
  }

  if (hasSchemaVersion && contract.schemaVersion !== 2) {
    return 'intentContract.schemaVersion must be 2 when present';
  }
  if (hasAssessment) {
    if (!isRecord(contract.strategicAssessment)) {
      return 'intentContract.strategicAssessment must be an object';
    }
    const assessment = contract.strategicAssessment;
    if (Object.hasOwn(assessment, 'relevance') && assessment.relevance !== undefined
      && !(STRATEGIC_RELEVANCE_VALUES as readonly string[]).includes(String(assessment.relevance))) {
      return 'intentContract.strategicAssessment.relevance must be one of relevant | not_applicable | insufficient_evidence | not_configured';
    }
    if (Object.hasOwn(assessment, 'conflictStatus') && assessment.conflictStatus !== undefined
      && !(STRATEGIC_CONFLICT_STATUS_VALUES as readonly string[]).includes(String(assessment.conflictStatus))) {
      return 'intentContract.strategicAssessment.conflictStatus must be one of none | potential | confirmed';
    }
    if (Object.hasOwn(assessment, 'conflicts') && assessment.conflicts !== undefined) {
      if (!Array.isArray(assessment.conflicts)) {
        return 'intentContract.strategicAssessment.conflicts must be an array';
      }
      for (const [index, conflict] of assessment.conflicts.entries()) {
        // REVIEW FIX (PR #2652 comment 9): element-level parity with the
        // assembler. Checking only "evidenceRefs is a non-empty array" let
        // `[null]` reach assembly and fail there; the trust boundary is the
        // right place to reject a malformed conflict.
        if (!isRecord(conflict)) {
          return `intentContract.strategicAssessment.conflicts[${index}] must be an object`;
        }
        if (conflict.against !== 'core_principle' && conflict.against !== 'owner_intent') {
          return `intentContract.strategicAssessment.conflicts[${index}].against must be core_principle | owner_intent`;
        }
        if (typeof conflict.ref !== 'string' || conflict.ref.trim() === '') {
          return `intentContract.strategicAssessment.conflicts[${index}].ref must be a non-empty string`;
        }
        if (conflict.status !== 'potential' && conflict.status !== 'confirmed') {
          return `intentContract.strategicAssessment.conflicts[${index}].status must be potential | confirmed`;
        }
        if (!Array.isArray(conflict.evidenceRefs) || conflict.evidenceRefs.length === 0
          || !conflict.evidenceRefs.every((ref: unknown) => typeof ref === 'string' && ref.trim() !== '')) {
          return `intentContract.strategicAssessment.conflicts[${index}].evidenceRefs must be a non-empty array of non-empty strings`;
        }
      }
    }
  }
  if (hasRefs && !Array.isArray(contract.corePrincipleRefs)) {
    return 'intentContract.corePrincipleRefs must be an array';
  }
  return null;
}

export class DefaultScribeValidator implements ScribeValidator {
  private readonly requireRuleCodeContracts: boolean;

  constructor(options: { readonly requireRuleCodeContracts?: boolean } = {}) {
    this.requireRuleCodeContracts = options.requireRuleCodeContracts ?? false;
  }

  // eslint-disable-next-line @typescript-eslint/max-params -- the 4th param is the optional anchoring material (SPEC-PRI-1047); folding it into an options object would break the established 3-param ScribeValidator call sites
  async validate(
    output: unknown,
    taskId: string,
    expectedSourcePhilosopherArtifactId?: string,
    anchoring?: ScribeAnchoringOptions,
  ): Promise<ScribeValidationResult> {
    const errors: string[] = [];

    if (!isRecord(output)) {
      return { valid: false, errors: ['Output is not an object'], errorCategory: 'output_invalid' };
    }

    // taskId — required field (ERR-013: use Object.hasOwn)
    if (!Object.hasOwn(output, 'taskId') || output.taskId !== taskId) {
      errors.push(`taskId mismatch: expected ${taskId}, got ${String(output.taskId)}`);
    }

    // sourcePhilosopherArtifactId — required, non-empty string (ERR-013)
    if (!Object.hasOwn(output, 'sourcePhilosopherArtifactId') || typeof output.sourcePhilosopherArtifactId !== 'string' || output.sourcePhilosopherArtifactId.trim() === '') {
      errors.push('sourcePhilosopherArtifactId must be non-empty string');
    } else if (expectedSourcePhilosopherArtifactId && output.sourcePhilosopherArtifactId !== expectedSourcePhilosopherArtifactId) {
      errors.push(`sourcePhilosopherArtifactId mismatch: expected ${expectedSourcePhilosopherArtifactId}, got ${output.sourcePhilosopherArtifactId}`);
    }

    // principleDraft — required nested object (ERR-001, ERR-005: use isRecord, not as)
    if (!Object.hasOwn(output, 'principleDraft') || !isRecord(output.principleDraft)) {
      errors.push('principleDraft must be an object');
    } else {
      const pd = output.principleDraft;
      if (!Object.hasOwn(pd, 'title') || typeof pd.title !== 'string' || pd.title.trim() === '') errors.push('principleDraft.title must be non-empty string');
      if (!Object.hasOwn(pd, 'statement') || typeof pd.statement !== 'string' || pd.statement.trim() === '') errors.push('principleDraft.statement must be non-empty string');
      if (!Object.hasOwn(pd, 'rationale') || typeof pd.rationale !== 'string' || pd.rationale.trim() === '') errors.push('principleDraft.rationale must be non-empty string');
      if (!Object.hasOwn(pd, 'applicability') || !Array.isArray(pd.applicability)) errors.push('principleDraft.applicability must be an array');
      else if (!pd.applicability.every((e: unknown) => typeof e === 'string')) errors.push('principleDraft.applicability must be an array of strings');
      if (!Object.hasOwn(pd, 'antiPatterns') || !Array.isArray(pd.antiPatterns)) errors.push('principleDraft.antiPatterns must be an array');
      else if (!pd.antiPatterns.every((e: unknown) => typeof e === 'string')) errors.push('principleDraft.antiPatterns must be an array of strings');
      if (!Object.hasOwn(pd, 'confidence') || typeof pd.confidence !== 'number') errors.push('principleDraft.confidence must be number');
      else if (pd.confidence < 0 || pd.confidence > 1) errors.push('principleDraft.confidence must be in [0, 1]');
    }

    // sourceTrace — required nested object (ERR-001, ERR-005: use isRecord, not as)
    if (!Object.hasOwn(output, 'sourceTrace') || !isRecord(output.sourceTrace)) {
      errors.push('sourceTrace must be an object');
    } else {
      const st = output.sourceTrace;
      if (!Object.hasOwn(st, 'philosopherArtifactId') || typeof st.philosopherArtifactId !== 'string' || st.philosopherArtifactId.trim() === '') {
        errors.push('sourceTrace.philosopherArtifactId must be non-empty string');
      } else if (expectedSourcePhilosopherArtifactId && st.philosopherArtifactId !== expectedSourcePhilosopherArtifactId) {
        errors.push(`sourceTrace.philosopherArtifactId mismatch: expected ${expectedSourcePhilosopherArtifactId}, got ${st.philosopherArtifactId}`);
      }
      // dreamerArtifactId — optional, but if present must be non-empty string
      if (Object.hasOwn(st, 'dreamerArtifactId') && st.dreamerArtifactId !== undefined) {
        if (typeof st.dreamerArtifactId !== 'string' || st.dreamerArtifactId.trim() === '') {
          errors.push('sourceTrace.dreamerArtifactId must be non-empty string when present');
        }
      }
    }

    // risks — required array of strings (ERR-005: validate element types)
    if (!Object.hasOwn(output, 'risks') || !Array.isArray(output.risks)) {
      errors.push('risks must be an array');
    } else if (!output.risks.every((e: unknown) => typeof e === 'string')) {
      errors.push('risks must be an array of strings');
    }

    // ownerRequirementGaps — r6 review fix (P1-2): structured governance
    // channel for uncovered Owner-attributed requirements. Optional on the
    // wire; present-but-malformed is a hard rejection (a corrupted gap
    // disclosure is worse than none — the pipeline surfaces it to the Owner).
    if (Object.hasOwn(output, 'ownerRequirementGaps') && output.ownerRequirementGaps !== undefined) {
      if (!Array.isArray(output.ownerRequirementGaps)) {
        errors.push('ownerRequirementGaps must be an array');
      } else if (!output.ownerRequirementGaps.every((e: unknown) => typeof e === 'string' && (e).trim() !== '')) {
        errors.push('ownerRequirementGaps must be an array of non-empty strings');
      }
    }

    // intentContract — PRI-703 Phase 1: optional, but present-but-malformed
    // is a hard rejection (the contract is the alignment anchor for rule
    // generation / evaluation / repair; a corrupted anchor is worse than none).
    const hasIntentContract = Object.hasOwn(output, 'intentContract') && output.intentContract !== undefined;
    if (this.requireRuleCodeContracts && !hasIntentContract) {
      errors.push('intentContract is required for new RuleCode generation');
    }
    // SIA v1.2 (SPEC §8.2): with intent anchoring enabled the server must be
    // able to assemble a complete V2 — a missing contract is the only case the
    // validator can reject here, because the strategic fields are server-owned.
    if (anchoring?.strategicAnchoring === true && !hasIntentContract) {
      errors.push('intentContract is required when intent anchoring is enabled (a complete IntentContractV2 cannot be assembled without it)');
    }
    if (hasIntentContract) {
      if (!isValidIntentContractV1(output.intentContract)) {
        errors.push('intentContract must contain non-empty string fields: ownerIntent, targetBehavior, forbiddenBehavior, evidenceSource, validationExpectation');
      } else {
        const surfaceError = validateModelStrategicSurface(output.intentContract, anchoring?.strategicAnchoring === true);
        if (surfaceError !== null) errors.push(surfaceError);
      }
    }

    // executionConditions — SPEC-RULECODE-QUALITY-001 A1: optional, but
    // present-but-malformed is a hard rejection (a corrupted condition
    // declaration must surface at the trust boundary, not downstream).
    const hasExecutionConditions = Object.hasOwn(output, 'executionConditions') && output.executionConditions !== undefined;
    if (this.requireRuleCodeContracts && !hasExecutionConditions) {
      errors.push('executionConditions is required for new RuleCode generation');
    }
    let executionConditionsValid = false;
    if (hasExecutionConditions) {
      executionConditionsValid = isValidScribeExecutionConditionsV1(output.executionConditions);
      if (!executionConditionsValid) {
        errors.push('executionConditions must be { version: 1, requiredFacts: [{ factKind: non-empty string, required: boolean, textualBasis: non-empty string }] }');
      }
    }

    // SPEC-PRI-1047 修复 A: Scribe 成功边界锚定检查——与 artificer intent
    // preflight 完全同一判定（textual-basis-anchor.ts）。仅在结构校验通过
    // 且调用方提供了上游锚定材料时执行：整条归一化 textualBasis 必须作为
    // 连续片段出现在「Scribe 意图材料 ∪ 上游材料」内。标签前缀、省略号
    // 跨接、转述与后段编造在此失败（output_invalid → lastValidatorErrors
    // 回喂下一次 attempt），错误引用不再可能先被标记成功。材料未提供 =
    // 上游不可解析/降级，该缺口由 preflight 的既有停点兜底，不是输出缺陷。
    if (this.requireRuleCodeContracts && executionConditionsValid
      && anchoring?.upstreamAnchorMaterial != null
      && anchoring.upstreamAnchorMaterial.normalisedText.length > 0
      && isRecord(output.executionConditions)
      && Array.isArray(output.executionConditions.requiredFacts)) {
      const combinedPool = collectScribeIntentMaterial(output).normalisedText
        + ' ' + anchoring.upstreamAnchorMaterial.normalisedText;
      for (const [index, fact] of output.executionConditions.requiredFacts.entries()) {
        if (!isRecord(fact)) continue;
        if (fact.required !== true) continue;
        if (typeof fact.textualBasis !== 'string' || typeof fact.factKind !== 'string') continue;
        if (!isTextualBasisAnchored(fact.textualBasis, combinedPool)) {
          errors.push(
            `executionConditions.requiredFacts[${index}] (factKind '${fact.factKind}') textualBasis ("${fact.textualBasis.replace(/\s+/g, ' ').slice(0, 120)}") is not a continuous verbatim span of the Owner-attributed material — rewrite it as one continuous original sentence copied from the source (no citation labels, no ellipsis-omitted reconstruction)`,
          );
        }
      }
    }

    // PRI-1047 Owner review R6 #2: 批准依赖声明审计——与 preflight 同一谓词
    // （findUndeclaredApprovalDependency）。修复前 requiredFacts 空数组/
    // required:false 的草案在本边界通过、持久化后在 preflight 死于
    // approval_dependency_undeclared（「Scribe 成功、下一站拒绝」断路复发）。
    // 在此失败可经 lastValidatorErrors 回喂修复。上游材料为空/不可解析时
    // 仍审计 scribe 意图材料池（本边界始终可得）；两池均不可得 = 降级，
    // 由 preflight 停点兜底。
    //
    // SIA v1.2: the audit is scoped to runs that actually carry upstream
    // material. `anchoring` now also carries the strategic-only flag, so the
    // guard tests the property it consumes (`upstreamAnchorMaterial` defined)
    // instead of `anchoring != null` — byte-identical behavior for every
    // pre-existing caller.
    if (this.requireRuleCodeContracts && executionConditionsValid
      && anchoring?.upstreamAnchorMaterial !== undefined
      && isRecord(output.executionConditions)
      && Array.isArray(output.executionConditions.requiredFacts)) {
      const declaredFacts = output.executionConditions.requiredFacts.flatMap((fact) => {
        if (!isRecord(fact) || typeof fact.factKind !== 'string' || typeof fact.required !== 'boolean') return [];
        return [{ factKind: fact.factKind, required: fact.required }];
      });
      const undeclared = findUndeclaredApprovalDependency({
        scribeMaterial: collectScribeIntentMaterial(output),
        upstreamNormalisedText: anchoring.upstreamAnchorMaterial?.normalisedText ?? '',
        requiredFacts: declaredFacts,
      });
      if (undeclared !== null) {
        errors.push(
          `executionConditions: ${undeclared.pool} material carries approval semantics (${undeclared.fields.join(', ')}) but no REQUIRED approval-kind fact is declared — declare the approval dependency (factKind e.g. 'design_approval', required: true) with its textual basis, or correct the draft text if it overstates the requirement`,
        );
      }
    }

    // generatedAt — required, non-empty string (ERR-013)
    if (!Object.hasOwn(output, 'generatedAt') || typeof output.generatedAt !== 'string' || output.generatedAt.trim() === '') {
      errors.push('generatedAt must be non-empty string');
    }

    return errors.length > 0
      ? { valid: false, errors, errorCategory: 'output_invalid' }
      : { valid: true, errors: [] };
  }
}

/**
 * EP002-R3 (live evidence, glm-5.3-flash structured-output path): the model
 * sometimes serializes the nested `intentContract` object as a JSON-encoded
 * STRING. The information content is complete — only the carrier is wrong —
 * so present-but-string is normalized in place to the parsed object before
 * validation instead of dead-ending as output_invalid. A string that does not
 * parse, or parses to a non-object, is left untouched and fails validation
 * loudly (rc-2/rc-9: normalization never invents data, never silently drops).
 *
 * Mutates `untrustedOutput` in place (BasePeerRunner.postFetchTransform
 * contract) and returns true when a normalization happened.
 */
export function normalizeStringEncodedIntentContract(untrustedOutput: unknown): boolean {
  if (typeof untrustedOutput !== 'object' || untrustedOutput === null || Array.isArray(untrustedOutput)) return false;
  if (!Object.hasOwn(untrustedOutput, 'intentContract')) return false;
  const raw: unknown = Reflect.get(untrustedOutput, 'intentContract');
  if (typeof raw !== 'string') return false;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return false; // unparseable string → validator rejects loudly
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return false;
  Reflect.set(untrustedOutput, 'intentContract', parsed);
  return true;
}
