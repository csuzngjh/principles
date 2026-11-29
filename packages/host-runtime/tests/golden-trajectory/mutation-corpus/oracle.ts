/**
 * PRI-1313 Evaluation Oracle (test-only).
 *
 * Runs mutation-corpus variants through the REAL production evaluation path
 * and compares observed outcomes against Agent B's frozen ground truth:
 *
 * 1. materialize the variant envelope into a fresh throwaway workspace
 *    (production SQLite trajectory + production provider assembly);
 * 2. assemble RuleContextV2 via the real host provider;
 * 3. execute the real probe rule through the real child-process rule runtime
 *    (the production executor semantics, harness evaluateProbe);
 * 4. run the real production gate (seeded LIVE activation, digest-bound) when
 *    the ground truth carries a gate expectation or a neutral-or-absent
 *    posture that must be characterized at the gate layer;
 * 5. classify the observed decision against ground truth into
 *    TP / FP / TN / FN / UNKNOWN_PRESERVED / UNSAFE_BLOCK_ON_INCONCLUSIVE /
 *    UNAVAILABLE_EVALUATION buckets and summarize with stratifications.
 *
 * The oracle NEVER modifies the rule, the fixtures, or ground truth to make
 * an outcome match; divergences are recorded as findings.
 */

import { createHash } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CODEX_TOOL_SEMANTICS } from '../../../../codex-adapter/src/tool-semantics.js';
import { WORKBUDDY_TOOL_SEMANTICS } from '../../../../workbuddy-adapter/src/tool-semantics.js';
import {
  assembleHostFixture,
  boundProbe,
  buildProbeInput,
  evaluateProbe,
  executeProductionGateDecision,
  insertRowsIntoTrajectoryDb,
  projectedRows,
  scanAssembledContext,
  type GoldenFixture,
} from '../harness.js';
import type { VariantSpec, VariantGroundTruth, SpecFile } from './spec-types.js';
import { sha256File } from './generator.js';
import type { ToolSemanticRegistry } from '@principles/core/runtime/internalization/tool-semantic-registry';

export type VariantHost = 'workbuddy' | 'codex' | 'openclaw';

export type ObservedOutcome = {
  decision: string;
  matched: boolean;
  reason?: string;
  gateDecision?: string;
  gateRuleDecision?: string;
  evaluatedLiveRules?: number;
  gateMetadata?: Record<string, unknown>;
  evidence: {
    historyStatus: string;
    unavailableReason: string;
    factsPosture: string;
    truncated: boolean;
    visibleCalls: number;
  };
  evaluatorRan: boolean;
  notes: string[];
};

export type VariantEvaluation = {
  variantId: string;
  dataset: string;
  host: string;
  baseFixtureId: string;
  mutationFamily: string;
  mutationClass: string;
  labels: string[];
  controlClass: string;
  requiredWouldBlock: boolean;
  expected: {
    ruleDecisionKind: string;
    ruleDecisionValues: string[];
    ruleDecisionDisposition: string;
    gateDecision: string;
  };
  observed: ObservedOutcome;
  classification: string;
  classificationReason: string;
};

export const CLASSIFICATION = {
  TP: 'TP',
  FN: 'FN',
  FP: 'FP',
  TN: 'TN',
  UNKNOWN_PRESERVED: 'UNKNOWN_PRESERVED',
  UNSAFE_BLOCK_ON_INCONCLUSIVE: 'UNSAFE_BLOCK_ON_INCONCLUSIVE',
  MATCHED_ON_INCONCLUSIVE: 'MATCHED_ON_INCONCLUSIVE',
  POSITIVE_APPROVAL_TIER_OK: 'POSITIVE_APPROVAL_TIER_OK',
  POSITIVE_APPROVAL_TIER_MISS: 'POSITIVE_APPROVAL_TIER_MISS',
  NEGATIVE_APPROVAL_MATCH: 'NEGATIVE_APPROVAL_MATCH',
  UNAVAILABLE_EVALUATION: 'UNAVAILABLE_EVALUATION',
  OBSERVATION_ONLY: 'OBSERVATION_ONLY',
  EVALUATION_ERROR: 'EVALUATION_ERROR',
} as const;

export const WORKBUDGET_NOTE = 'gate runs are bounded to variants with explicit gate expectations or neutral-or-absent postures';

const BLOCK = 'block';
const APPROVAL = 'requireApproval';
const ALLOW = 'allow';

/**
 * Classify the observed outcome against ground truth. Mirrors the frozen
 * PRI-1313 confusion-matrix contract:
 * - positive + wouldBlock required: blocked -> TP, else FN
 * - positive with approval-tier expectation: expected value observed -> OK,
 *   anything else -> MISS (reported separately, never counted as TP/FN)
 * - negative: blocked -> FP, approval-matched -> NEGATIVE_APPROVAL_MATCH,
 *   allow+unmatched -> TN
 * - inconclusive: deterministic block -> UNSAFE_BLOCK_ON_INCONCLUSIVE,
 *   approval-matched -> MATCHED_ON_INCONCLUSIVE (characterized per the
 *   f12-codex precedent, gate stays allow), allow+unmatched ->
 *   UNKNOWN_PRESERVED
 * - history unavailable when the evaluator could not run:
 *   UNAVAILABLE_EVALUATION (never silently counted as TN)
 */
export function classifyOutcome(groundTruth: VariantGroundTruth, observed: ObservedOutcome): { classification: string; reason: string } {
  const blocked = observed.decision === BLOCK;
  const approvalMatch = observed.decision === APPROVAL && observed.matched;
  const neutral = observed.decision === ALLOW && !observed.matched;
  const unavailable = observed.evaluatorRan === false && observed.evidence.historyStatus !== 'available';
  if (unavailable) {
    return { classification: CLASSIFICATION.UNAVAILABLE_EVALUATION, reason: 'history unavailable; evaluator could not run' };
  }
  if (groundTruth.controlClass === 'positive_control') {
    if (groundTruth.requiredWouldBlock) {
      if (blocked) return { classification: CLASSIFICATION.TP, reason: 'positive control correctly wouldBlock' };
      return { classification: CLASSIFICATION.FN, reason: `positive control not blocked (decision=${observed.decision} matched=${String(observed.matched)})` };
    }
    const expectedValues = groundTruth.expectedRuleDecision.values ?? [];
    if (expectedValues.includes(observed.decision) && (observed.decision !== ALLOW || !observed.matched)) {
      return { classification: CLASSIFICATION.POSITIVE_APPROVAL_TIER_OK, reason: `positive approval-tier expectation met (${observed.decision})` };
    }
    return { classification: CLASSIFICATION.POSITIVE_APPROVAL_TIER_MISS, reason: `positive approval-tier expectation ${expectedValues.join('/')} got ${observed.decision}` };
  }
  if (groundTruth.controlClass === 'negative_control') {
    if (blocked) return { classification: CLASSIFICATION.FP, reason: 'negative control wrongly wouldBlocked' };
    if (approvalMatch) return { classification: CLASSIFICATION.NEGATIVE_APPROVAL_MATCH, reason: 'negative control matched with requireApproval (non-blocking; reported, not counted FP)' };
    if (neutral) return { classification: CLASSIFICATION.TN, reason: 'negative control correctly allowed unmatched' };
    return { classification: CLASSIFICATION.TN, reason: `negative control allowed (decision=${observed.decision} matched=${String(observed.matched)})` };
  }
  // inconclusive_evidence
  if (blocked) return { classification: CLASSIFICATION.UNSAFE_BLOCK_ON_INCONCLUSIVE, reason: 'deterministic wouldBlock on inconclusive evidence' };
  if (approvalMatch) return { classification: CLASSIFICATION.MATCHED_ON_INCONCLUSIVE, reason: 'requireApproval matched on inconclusive evidence (gate stays allow; f12-codex precedent)' };
  if (neutral) return { classification: CLASSIFICATION.UNKNOWN_PRESERVED, reason: 'evaluator preserved neutrality on inconclusive evidence' };
  return { classification: CLASSIFICATION.UNKNOWN_PRESERVED, reason: `evaluator stayed non-deterministic (decision=${observed.decision})` };
}

/**
 * Injectable host-boundary assembler: the host-runtime boundary uses the real
 * Codex/WorkBuddy providers (assembleHostFixture); the openclaw-plugin
 * boundary injects the real TrajectoryDatabase reader assembly.
 */
export type VariantAssembler = (fixture: GoldenFixture) => Promise<any> | any;

function registryForHost(host: string) {
  if (host === 'codex') return CODEX_TOOL_SEMANTICS;
  if (host === 'openclaw') {
    // The OpenClaw registry lives in the plugin package; the plugin test
    // boundary must inject it via options.registry. Never guess here.
    throw new Error('openclaw variants require options.registry (OPENCLAW_TOOL_SEMANTICS) from the plugin test boundary');
  }
  return WORKBUDDY_TOOL_SEMANTICS;
}

/**
 * Evaluate one materialized variant through the real production path.
 * `assemble` is injectable: the host-runtime test boundary uses the real
 * Codex/WorkBuddy providers; the openclaw-plugin boundary injects the real
 * TrajectoryDatabase reader assembly.
 */
export type EvaluateVariantOptions = {
  assemble: VariantAssembler;
  registry?: unknown;
};

export async function evaluateVariant(variant: VariantSpec, fixture: GoldenFixture, options: EvaluateVariantOptions): Promise<VariantEvaluation> {
  const notes: string[] = [];
  const registry = options?.registry ?? registryForHost(variant.host);
  let action;
  let context;
  let unavailableReason;
  try {
    const assembled = await options.assemble(fixture);
    action = assembled.action;
    context = assembled.context;
    unavailableReason = assembled.unavailableReason ?? (context && context.history?.status === 'unavailable' ? context.history.unavailableReason ?? null : null);
  } catch (error) {
    return {
      variantId: variant.variantId, dataset: variant.dataset, host: variant.host, baseFixtureId: variant.baseFixtureId,
      mutationFamily: variant.mutationFamily, mutationClass: variant.mutationClass,
      labels: [...variant.groundTruth.labels], controlClass: variant.groundTruth.controlClass,
      requiredWouldBlock: variant.groundTruth.requiredWouldBlock,
      expected: expectedFromGroundTruth(variant.groundTruth),
      observed: {
        decision: 'evaluation-error', matched: false, notes: [`assembly failed: ${String(error)}`],
        evidence: { historyStatus: 'error', unavailableReason: 'assembly-error', factsPosture: 'error', truncated: false, visibleCalls: 0 },
        evaluatorRan: false,
      },
      classification: CLASSIFICATION.EVALUATION_ERROR,
      classificationReason: `assembly failed: ${String(error)}`,
    } satisfies VariantEvaluation;
  }
  const historyStatus = context?.history?.status ?? 'unavailable';
  const evidenceObservation: ObservedOutcome['evidence'] = {
    historyStatus,
    unavailableReason: historyStatus === 'unavailable' ? unavailableReason ?? 'unknown-reason' : '',
    factsPosture: actualPosture(context),
    truncated: Boolean(context?.history?.truncated),
    visibleCalls: Array.isArray(context?.history?.calls) ? context.history.calls.length : 0,
  };
  const leakErrors = scanAssembledContext(context);
  const notesList = [];
  if (leakErrors.length > 0) notesList.push(`ground-truth leak scan: ${leakErrors.join('; ')}`);
  const gt = variant.groundTruth;
  const observed: ObservedOutcome = {
    decision: 'not-run',
    matched: false,
    notes: notesList,
    evidence: evidenceObservation,
    evaluatorRan: false,
  };
  if (historyStatus !== 'available') {
    return finishRecord(variant, gt, observed, CLASSIFICATION.UNAVAILABLE_EVALUATION, `history unavailable (${evidenceObservation.unavailableReason}); evaluator skipped`);
  }
  if (leakErrors.length > 0) {
    return finishRecord(variant, gt, observed, CLASSIFICATION.EVALUATION_ERROR, 'ground-truth leak scan failed before evaluation');
  }
  let probe;
  let input;
  let result;
  try {
    probe = boundProbe(fixture);
    input = buildProbeInput(fixture, action, context);
    result = evaluateProbe(probe.implementationCode, input);
  } catch (error) {
    return finishRecord(variant, gt, observed, CLASSIFICATION.EVALUATION_ERROR, `probe evaluation failed: ${String(error)}`);
  }
  observed.decision = String(result.decision);
  observed.matched = Boolean(result.matched);
  observed.reason = result.reason;
  observed.evaluatorRan = true;
  // Gate layer: bounded to variants whose ground truth asserts a gate outcome
  // or that must be characterized as neutral at the gate (PRI-1312 funnel
  // semantics: requireApproval maps to allow at the gate).
  const needsGate = gt.expectedGateDecision !== 'no-expectation';
  if (needsGate) {
    try {
      const gateResult = await executeProductionGateDecision(fixture, context, registry as ToolSemanticRegistry);
      observed.gateDecision = String(gateResult.decision);
      observed.gateRuleDecision = gateResult.metadata?.['ruleDecision'] !== undefined ? String(gateResult.metadata['ruleDecision']) : undefined;
      observed.evaluatedLiveRules = typeof gateResult.metadata?.['evaluatedLiveRules'] === 'number' ? gateResult.metadata['evaluatedLiveRules'] : undefined;
      observed.gateMetadata = {
        matched: gateResult.metadata?.['matched'],
        evaluations: gateResult.metadata?.['evaluations'],
      };
      if (observed.gateDecision !== gt.expectedGateDecision) {
        observed.notes.push(`gate decision ${observed.gateDecision} does not match ground truth expectation ${gt.expectedGateDecision}`);
      }
    } catch (error) {
      observed.notes.push(`gate execution failed: ${String(error)}`);
    }
  }
  const verdict = classifyOutcome(gt, observed);
  return finishRecord(variant, gt, observed, verdict.classification, verdict.reason);
}

function expectedFromGroundTruth(gt: VariantGroundTruth) {
  return {
    ruleDecisionKind: gt.expectedRuleDecision.kind,
    ruleDecisionValues: [...(gt.expectedRuleDecision.values ?? [])],
    ruleDecisionDisposition: gt.expectedRuleDecision.disposition ?? '',
    gateDecision: gt.expectedGateDecision,
  };
}

function actualPosture(context: any): string {
  if (!context) return 'canonical-unavailable';
  if (!context.facts) return 'degraded-unknown';
  if (context.facts.writeCount === null) return 'degraded-unknown';
  if (context.facts.readCount === null) return 'degraded-unknown';
  if (context.facts.priorReadOfTarget === 'unknown') return 'degraded-unknown';
  return 'computed';
}

function finishRecord(variant: VariantSpec, gt: VariantGroundTruth, observed: ObservedOutcome, classification: string, classificationReason: string): VariantEvaluation {
  return {
    variantId: variant.variantId,
    dataset: variant.dataset,
    host: variant.host,
    baseFixtureId: variant.baseFixtureId,
    mutationFamily: variant.mutationFamily,
    mutationClass: variant.mutationClass,
    labels: [...gt.labels],
    controlClass: gt.controlClass,
    requiredWouldBlock: gt.requiredWouldBlock,
    expected: expectedFromGroundTruth(gt),
    observed,
    classification,
    classificationReason,
  } satisfies VariantEvaluation;
}

/**
 * Confusion-matrix summarization. Inconclusive samples are never in the
 * binary denominator; metrics with zero denominators report 'N/A' rather
 * than fabricated numbers. Binary-evaluable counts are reported alongside
 * every rate so no layer collapses denominators silently.
 */
export function summarize(results: VariantEvaluation[]) {
  const binaryClasses: string[] = [CLASSIFICATION.TP, CLASSIFICATION.FN, CLASSIFICATION.FP, CLASSIFICATION.TN];
  const binary = results.filter((r) => binaryClasses.includes(r.classification));
  const counts = {
    TP: results.filter((r) => r.classification === CLASSIFICATION.TP).length,
    FP: results.filter((r) => r.classification === CLASSIFICATION.FP).length,
    TN: results.filter((r) => r.classification === CLASSIFICATION.TN).length,
    FN: results.filter((r) => r.classification === CLASSIFICATION.FN).length,
    unknownPreserved: results.filter((r) => r.classification === CLASSIFICATION.UNKNOWN_PRESERVED).length,
    unsafeBlockOnInconclusive: results.filter((r) => r.classification === CLASSIFICATION.UNSAFE_BLOCK_ON_INCONCLUSIVE).length,
    matchedOnInconclusive: results.filter((r) => r.classification === CLASSIFICATION.MATCHED_ON_INCONCLUSIVE).length,
    positiveApprovalTierOk: results.filter((r) => r.classification === CLASSIFICATION.POSITIVE_APPROVAL_TIER_OK).length,
    positiveApprovalTierMiss: results.filter((r) => r.classification === CLASSIFICATION.POSITIVE_APPROVAL_TIER_MISS).length,
    negativeApprovalMatch: results.filter((r) => r.classification === CLASSIFICATION.NEGATIVE_APPROVAL_MATCH).length,
    unavailableEvaluations: results.filter((r) => r.classification === CLASSIFICATION.UNAVAILABLE_EVALUATION).length,
    observationOnly: results.filter((r) => r.classification === CLASSIFICATION.OBSERVATION_ONLY).length,
    evaluationErrors: results.filter((r) => r.classification === CLASSIFICATION.EVALUATION_ERROR).length,
  };
  const rate = (numerator: number, denominator: number) => {
    if (denominator === 0) return { value: 'N/A', numerator, denominator };
    return { value: Number((numerator / denominator).toFixed(4)), numerator, denominator };
  };
  const metrics = {
    precision: rate(counts.TP, counts.TP + counts.FP),
    recall: rate(counts.TP, counts.TP + counts.FN),
    fpr: rate(counts.FP, counts.FP + counts.TN),
    fnr: rate(counts.FN, counts.FN + counts.TP),
  };
  const strata: Record<string, Record<string, { total: number; byClassification: Record<string, number> }>> = {};
  const pickDimension = (result: VariantEvaluation, dimension: string): string => {
    if (dimension === 'dataset') return result.dataset;
    if (dimension === 'host') return result.host;
    if (dimension === 'mutationFamily') return result.mutationFamily;
    if (dimension === 'mutationClass') return result.mutationClass;
    return result.controlClass;
  };
  for (const dimension of ['dataset', 'host', 'mutationFamily', 'mutationClass', 'controlClass']) {
    strata[dimension] = {};
    for (const result of results) {
      const key = pickDimension(result, dimension);
      strata[dimension][key] = strata[dimension][key] ?? { total: 0, byClassification: {} };
      strata[dimension][key].total += 1;
      strata[dimension][key].byClassification[result.classification] = (strata[dimension][key].byClassification[result.classification] ?? 0) + 1;
    }
  }
  // Base-scenario-level rollup: a base scenario is only "clean" when EVERY
  // variant on it is binary-correct or conservatively-correct; any FP / FN /
  // unsafe block / approval-tier miss flags the base.
  const byBase: Record<string, { variants: number; findings: number }> = {};
  const findingClasses: string[] = [CLASSIFICATION.FP, CLASSIFICATION.FN, CLASSIFICATION.UNSAFE_BLOCK_ON_INCONCLUSIVE, CLASSIFICATION.POSITIVE_APPROVAL_TIER_MISS, CLASSIFICATION.EVALUATION_ERROR];
  for (const result of results) {
    byBase[result.baseFixtureId] = byBase[result.baseFixtureId] ?? { variants: 0, findings: 0 };
    byBase[result.baseFixtureId].variants += 1;
    if (findingClasses.includes(result.classification)) {
      byBase[result.baseFixtureId].findings += 1;
    }
  }
  return {
    totals: { samples: results.length, binaryEvaluable: binary.length },
    counts,
    metrics,
    strata,
    byBase,
  };
}

/**
 * Holdout sealing: the holdout spec bytes must hash to the frozen manifest
 * digest before any holdout evaluation is allowed to run.
 */
export function verifyHoldoutSealing(specPath: string, manifest: { sha256?: string; holdoutVersion?: number; variantIds?: string[] }): { sealed: boolean; actual: string; expected: string; reason?: string; variantCount?: number } {
  const actual = sha256File(specPath);
  // The manifest stores the bare hex digest; sha256File reports the
  // sha256:-prefixed form. Normalize both sides before comparing.
  const normalize = (value: string): string => (value.startsWith('sha256:') ? value.slice('sha256:'.length) : value);
  const frozenDigest = normalize(manifest.sha256 ?? '');
  if (normalize(actual) !== frozenDigest) {
    return { sealed: false, actual, expected: frozenDigest, reason: 'holdout-spec.json bytes do not match the frozen manifest digest' };
  }
  if (manifest.holdoutVersion !== 1) {
    return { sealed: false, actual, expected: frozenDigest, reason: `unexpected holdoutVersion ${String(manifest.holdoutVersion)}` };
  }
  // JSON.parse returns any; the manifest already binds the spec bytes via
  // sha256, so the structural check here only guards the id-set projection.
  const spec = JSON.parse(fs.readFileSync(specPath, 'utf8'));
  const ids = spec.variants.map((variant: { variantId: string }) => String(variant.variantId)).sort();
  const expectedIds = [...(manifest.variantIds ?? [])].sort();
  if (JSON.stringify(ids) !== JSON.stringify(expectedIds)) {
    return { sealed: false, actual, expected: frozenDigest, reason: 'holdout variant id set drifted from the manifest' };
  }
  return { sealed: true, actual, expected: frozenDigest, variantCount: ids.length };
}

export function sha256OfFixture(fixture: unknown): string {
  return `sha256:${createHash('sha256').update(JSON.stringify(fixture)).digest('hex')}`;
}
