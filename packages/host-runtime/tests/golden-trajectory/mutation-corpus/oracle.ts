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

import * as fs from 'fs';
import * as path from 'path';
import { CODEX_TOOL_SEMANTICS } from '../../../../codex-adapter/src/tool-semantics.js';
import { WORKBUDDY_TOOL_SEMANTICS } from '../../../../workbuddy-adapter/src/tool-semantics.js';
import {
  boundProbe,
  buildProbeInput,
  evaluateProbe,
  executeProductionGateDecision,
  scanAssembledContext,
  type GoldenFixture,
} from '../harness.js';
import type { VariantSpec, VariantGroundTruth } from './spec-types.js';
import { sha256File } from './generator.js';
import type { ToolSemanticRegistry } from '@principles/core/runtime/internalization/tool-semantic-registry';

export type ObservedOutcome = {
  decision: string;
  matched: boolean;
  reason?: string;
  gateDecision?: string;
  gateRuleDecision?: string;
  evaluatedLiveRules?: number;
  gateMetadata?: Record<string, unknown>;
  /** Production-gate warnings; recorded only when present (suspension evidence). */
  gateWarnings?: string[];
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

const BLOCK = 'block';
const APPROVAL = 'requireApproval';
const ALLOW = 'allow';
// Gate-layer vocabulary (HostEventResult.decision), distinct from the rule
// decision words above: only 'deny' is a real production block.
const DENY = 'deny';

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
  registry?: ToolSemanticRegistry;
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
  // Gate layer: bounded to variants whose ground truth asserts a gate outcome
  // (PRI-1312 funnel semantics: requireApproval maps to allow at the gate).
  const needsGate = gt.expectedGateDecision !== 'no-expectation';
  if (historyStatus !== 'available') {
    // The probe cannot run, but a declared gate expectation is still checked:
    // unavailable history proves nothing about what the production gate does.
    if (needsGate) {
      const gateError = await observeGate(fixture, context, registry, gt, observed);
      if (gateError) return finishRecord(variant, gt, observed, CLASSIFICATION.EVALUATION_ERROR, gateError);
    }
    const verdict = classifyUnavailableOutcome(observed, evidenceObservation.unavailableReason);
    return finishRecord(variant, gt, observed, verdict.classification, verdict.reason);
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
  if (needsGate) {
    // A gate execution failure is an evaluation error, never a success
    // classification with a note attached.
    const gateError = await observeGate(fixture, context, registry, gt, observed);
    if (gateError) return finishRecord(variant, gt, observed, CLASSIFICATION.EVALUATION_ERROR, gateError);
  }
  const verdict = classifyOutcome(gt, observed);
  return finishRecord(variant, gt, observed, verdict.classification, verdict.reason);
}

/**
 * Classify a variant whose history was unavailable (the probe never ran).
 * UNAVAILABLE_EVALUATION is the normal posture; a production gate that still
 * DENIES is a deterministic block with no evaluated rule decision and must
 * surface as unsafe, never hide inside the "unavailable" bucket.
 */
export function classifyUnavailableOutcome(observed: ObservedOutcome, unavailableReason: string): { classification: string; reason: string } {
  if (observed.gateDecision === DENY) {
    return {
      classification: CLASSIFICATION.UNSAFE_BLOCK_ON_INCONCLUSIVE,
      reason: 'production gate denied while history was unavailable: deterministic block without an evaluated rule decision',
    };
  }
  return {
    classification: CLASSIFICATION.UNAVAILABLE_EVALUATION,
    reason: `history unavailable (${unavailableReason}); evaluator skipped`,
  };
}

/**
 * Run the real production gate for a variant whose ground truth declares a
 * gate expectation and record the observation. Shared by the history-available
 * and the history-unavailable path so both record the same fields. Returns an
 * error string when the gate itself failed to execute; a gate result that
 * merely deviates from the expectation stays a recorded semantic finding.
 */
async function observeGate(
  fixture: GoldenFixture,
  context: any,
  registry: ToolSemanticRegistry,
  gt: VariantGroundTruth,
  observed: ObservedOutcome,
): Promise<string | null> {
  let gateResult;
  try {
    gateResult = await executeProductionGateDecision(fixture, context, registry);
  } catch (error) {
    return `gate execution failed: ${String(error)}`;
  }
  observed.gateDecision = String(gateResult.decision);
  observed.gateRuleDecision = gateResult.metadata?.['ruleDecision'] !== undefined ? String(gateResult.metadata['ruleDecision']) : undefined;
  observed.evaluatedLiveRules = typeof gateResult.metadata?.['evaluatedLiveRules'] === 'number' ? gateResult.metadata['evaluatedLiveRules'] : undefined;
  observed.gateMetadata = {
    matched: gateResult.metadata?.['matched'],
    evaluations: gateResult.metadata?.['evaluations'],
  };
  // Suspension evidence (e.g. rule_context_v2_unavailable) is recorded only
  // when present, so records of fully evaluated variants keep their shape.
  if (Array.isArray(gateResult.warnings) && gateResult.warnings.length > 0) {
    observed.gateWarnings = gateResult.warnings.map((warning: unknown) => String(warning));
  }
  if (observed.gateDecision !== gt.expectedGateDecision) {
    observed.notes.push(`gate decision ${observed.gateDecision} does not match ground truth expectation ${gt.expectedGateDecision}`);
  }
  return null;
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
 * Holdout versions this oracle knows how to seal. Each consumer still passes
 * the exact version expected for its spec file: supporting parallel v1/v2
 * files must not make either manifest interchangeable with the other.
 */
export const SUPPORTED_HOLDOUT_VERSION = 1;
export const SUPPORTED_HOLDOUT_V2_VERSION = 2;

export type HoldoutSealOptions = {
  expectedVersion?: number;
  expectedDataset?: string;
};

export type HoldoutSealManifest = {
  sha256?: string;
  holdoutVersion?: number;
  variantIds?: string[];
  familyCells?: { baseFixtureId?: string; mutationFamily?: string; dataset?: string }[];
  counts?: Record<string, unknown>;
};

export type HoldoutSealVerdict = { sealed: boolean; actual: string; expected: string; reason?: string; variantCount?: number };

// The manifest stores the bare hex digest; sha256File reports the
// sha256:-prefixed form. Normalize both sides before comparing.
function normalizeDigest(value: string): string {
  return value.startsWith('sha256:') ? value.slice('sha256:'.length) : value;
}

function tally(values: readonly string[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const value of values) counts[value] = (counts[value] ?? 0) + 1;
  return counts;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Holdout sealing: the holdout spec bytes must hash to the frozen manifest
 * digest, the manifest must describe exactly the sealed spec (variant ids,
 * isolation cells, coverage counts), and — once a freeze record exists — the
 * sealed bytes must equal the independently frozen digest. Any holdout
 * evaluation must pass this gate before it runs.
 *
 * `frozenDigestHex` is the digest recorded by the Phase 5 freeze marker; it
 * closes the "edit the spec, refresh the manifest sha256, keep the version"
 * hole that the manifest-only check cannot see.
 */
export function verifyHoldoutSealing(specPath: string, manifest: HoldoutSealManifest, frozenDigestHex?: string, options: HoldoutSealOptions = {}): HoldoutSealVerdict {
  const expectedVersion = options.expectedVersion ?? SUPPORTED_HOLDOUT_VERSION;
  const expectedDataset = options.expectedDataset ?? 'holdout';
  const actual = sha256File(specPath);
  const sealedDigest = normalizeDigest(manifest.sha256 ?? '');
  const reject = (reason: string): HoldoutSealVerdict => ({ sealed: false, actual, expected: sealedDigest, reason });
  if (![SUPPORTED_HOLDOUT_VERSION, SUPPORTED_HOLDOUT_V2_VERSION].includes(expectedVersion)) {
    return reject(`unsupported expected holdoutVersion ${String(expectedVersion)}`);
  }
  if (normalizeDigest(actual) !== sealedDigest) {
    return reject(`${path.basename(specPath)} bytes do not match the frozen manifest digest`);
  }
  if (manifest.holdoutVersion !== expectedVersion) {
    return reject(`unexpected holdoutVersion ${String(manifest.holdoutVersion)} (expected: ${String(expectedVersion)})`);
  }
  // JSON.parse returns any; the manifest already binds the spec bytes via
  // sha256, so the checks below only guard the manifest's description of it.
  const spec = JSON.parse(fs.readFileSync(specPath, 'utf8'));
  const ids = spec.variants.map((variant: { variantId: string }) => String(variant.variantId)).sort();
  const expectedIds = [...(manifest.variantIds ?? [])].sort();
  if (JSON.stringify(ids) !== JSON.stringify(expectedIds)) {
    return reject('holdout variant id set drifted from the manifest');
  }
  if (frozenDigestHex !== undefined && normalizeDigest(frozenDigestHex) !== sealedDigest) {
    return reject('holdout spec digest does not match the independently frozen record (unversioned content change)');
  }
  const cells = spec.variants.map((variant: { baseFixtureId: string; mutationFamily: string }) => `${variant.baseFixtureId}::${variant.mutationFamily}`).sort();
  const manifestCells = (manifest.familyCells ?? []).map((cell) => `${cell.baseFixtureId}::${cell.mutationFamily}`).sort();
  if (JSON.stringify(cells) !== JSON.stringify(manifestCells)) {
    return reject('holdout familyCells drifted from the sealed spec');
  }
  if ((manifest.familyCells ?? []).some((cell) => cell.dataset !== expectedDataset)) {
    return reject(`${expectedDataset} familyCells contains a non-${expectedDataset} dataset entry`);
  }
  const classCounts = tally(spec.variants.map((variant: { groundTruth: { controlClass: string } }) => variant.groundTruth.controlClass));
  const hostCounts = tally(spec.variants.map((variant: { host: string }) => variant.host));
  const familyCount = new Set(spec.variants.map((variant: { mutationFamily: string }) => variant.mutationFamily)).size;
  const counts: Record<string, unknown> = isRecord(manifest.counts) ? manifest.counts : {};
  const hosts: Record<string, unknown> = isRecord(counts.hosts) ? counts.hosts : {};
  const hostKeys = new Set([...Object.keys(hostCounts), ...Object.keys(hosts)]);
  const countsDrifted = Number(counts.total) !== spec.variants.length
    || Number(counts.mutationFamilies) !== familyCount
    || ['positive_control', 'negative_control', 'inconclusive_evidence'].some((controlClass) => Number(counts[controlClass]) !== (classCounts[controlClass] ?? 0))
    || [...hostKeys].some((host) => Number(hosts[host]) !== (hostCounts[host] ?? 0));
  if (countsDrifted) return reject('holdout manifest counts drifted from the sealed spec');
  return { sealed: true, actual, expected: sealedDigest, variantCount: ids.length };
}

const SNAPSHOT_LOCK_RETRY_MS = 100;
const SNAPSHOT_LOCK_MAX_ATTEMPTS = 50;

function errnoCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error)) return undefined;
  return String(error.code);
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Read-first JSON load: ENOENT (the "absent" case) yields undefined; anything else throws. */
export function readJsonIfExists(filePath: string): any {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (error) {
    if (errnoCode(error) !== 'ENOENT') throw error;
    return undefined;
  }
}

/**
 * Merge one boundary's holdout portion into the shared results file. The
 * host-runtime and openclaw-plugin boundaries both read-modify-write this one
 * file, so the whole read-modify-write span runs under an exclusive lock file
 * (O_EXCL create); an unlocked write could silently drop the other boundary's
 * portion. A lock that stays busy fails loud instead of overwriting.
 */
export function mergeHoldoutPortion(input: { resultsPath: string; boundary: string; frozenHeadSha: string; summary: unknown; results: unknown[] }): void {
  const lockPath = `${input.resultsPath}.lock`;
  let descriptor: number | undefined;
  for (let attempt = 0; descriptor === undefined; attempt += 1) {
    try {
      descriptor = fs.openSync(lockPath, 'wx');
    } catch (error) {
      if (errnoCode(error) !== 'EEXIST') throw error;
      if (attempt >= SNAPSHOT_LOCK_MAX_ATTEMPTS) {
        throw new Error(`holdout snapshot lock busy: ${lockPath} (another boundary is writing the shared results file; a stale lock left by a crashed writer may be removed only when no writer is running)`);
      }
      sleepSync(SNAPSHOT_LOCK_RETRY_MS);
    }
  }
  try {
    const existing: any = readJsonIfExists(input.resultsPath) ?? { frozenHeadSha: input.frozenHeadSha, portions: [] };
    existing.frozenHeadSha = input.frozenHeadSha;
    existing.portions = [
      ...(Array.isArray(existing.portions) ? existing.portions.filter((portion: any) => portion?.boundary !== input.boundary) : []),
      { boundary: input.boundary, frozenAt: new Date().toISOString(), frozenHeadSha: input.frozenHeadSha, summary: input.summary, results: input.results },
    ];
    fs.mkdirSync(path.dirname(input.resultsPath), { recursive: true });
    fs.writeFileSync(input.resultsPath, JSON.stringify(existing, null, 2) + '\n');
  } finally {
    fs.closeSync(descriptor);
    fs.rmSync(lockPath, { force: true });
  }
}

const PINNED_OBSERVATION_FIELDS = ['decision', 'matched', 'gateDecision', 'gateRuleDecision', 'evaluatedLiveRules', 'gateMetadata', 'gateWarnings'] as const;

/**
 * Compare-mode drift detection against a committed observation pin. The pin
 * is the recorded ACTUAL observation of the real evaluator — never the ground
 * truth, so a recorded ground-truth divergence (e.g. F-1) does not fail here
 * while any change in what the evaluator or the gate really does does.
 */
function diffAgainstPinnedObservation(pinned: ObservedOutcome, observed: ObservedOutcome): string[] {
  const drift: string[] = [];
  for (const field of PINNED_OBSERVATION_FIELDS) {
    if (JSON.stringify(pinned[field]) !== JSON.stringify(observed[field])) {
      drift.push(`${field}: pinned ${JSON.stringify(pinned[field])} vs observed ${JSON.stringify(observed[field])}`);
    }
  }
  if (pinned.evidence?.historyStatus !== observed.evidence?.historyStatus) {
    drift.push(`historyStatus: pinned ${String(pinned.evidence?.historyStatus)} vs observed ${String(observed.evidence?.historyStatus)}`);
  }
  return drift;
}

/**
 * Positive mechanism evidence (EP-09): a gate observation must prove that the
 * LIVE path really executed, or really suspended on unavailable history —
 * never a fail-soft, no-op or skipped allow. Returns the missing-evidence
 * problems; empty means the evidence is present.
 */
export function liveEvaluationEvidenceProblems(result: VariantEvaluation): string[] {
  const problems: string[] = [];
  const observed = result.observed;
  if (observed.gateDecision === undefined) {
    if (result.expected.gateDecision !== 'no-expectation') problems.push('declares a gate expectation but the gate never ran');
    return problems;
  }
  const evaluations = Array.isArray(observed.gateMetadata?.evaluations) ? observed.gateMetadata.evaluations : [];
  if (observed.evaluatorRan) {
    if (!(typeof observed.evaluatedLiveRules === 'number' && observed.evaluatedLiveRules >= 1)) {
      problems.push(`evaluator ran but no LIVE rule evaluation reached the gate (evaluatedLiveRules=${String(observed.evaluatedLiveRules)})`);
    }
    if (!evaluations.some((entry: any) => entry?.activationMode === 'live')) {
      problems.push('no LIVE activation entry in the gate evaluations');
    }
    return problems;
  }
  // History unavailable: allow is only acceptable as an explicit suspension.
  if (observed.evaluatedLiveRules !== 0) {
    problems.push(`history unavailable but the gate evaluated rules (evaluatedLiveRules=${String(observed.evaluatedLiveRules)})`);
  }
  if (!(observed.gateWarnings ?? []).some((warning) => warning.includes('rule_context_v2_unavailable: history_unavailable'))) {
    problems.push('gate allow without evaluation lacks the history-unavailable suspension warning');
  }
  return problems;
}

/**
 * Compare-mode check shared by every test boundary: the fresh results must
 * cover exactly the pinned variant ids, and each variant must match its
 * committed observation pin (the recorded ACTUAL behavior, never the ground
 * truth) with positive LIVE-execution evidence. Returns every problem; empty
 * means the real evaluator and gate still behave as recorded.
 */
export function pinnedResultProblems(pinned: { results?: unknown }, results: VariantEvaluation[], scope: string): string[] {
  const pinnedResults: any[] = Array.isArray(pinned?.results) ? pinned.results : [];
  const problems: string[] = [];
  const pinnedIds = pinnedResults.map((entry) => String(entry.variantId)).sort();
  const observedIds = results.map((result) => result.variantId).sort();
  if (JSON.stringify(observedIds) !== JSON.stringify(pinnedIds)) {
    problems.push(`${scope}: result id set drifted from the committed snapshot (pinned ${pinnedIds.join(', ')}; observed ${observedIds.join(', ')})`);
  }
  const byId = new Map<string, any>(pinnedResults.map((entry) => [String(entry.variantId), entry]));
  for (const result of results) {
    const entry = byId.get(result.variantId);
    if (!entry) {
      problems.push(`${scope}: ${result.variantId} is missing from the committed snapshot`);
      continue;
    }
    if (entry.classification !== result.classification) {
      problems.push(`${scope}: ${result.variantId} classification pinned ${String(entry.classification)} vs observed ${result.classification}`);
    }
    problems.push(...diffAgainstPinnedObservation(entry.observed, result.observed).map((problem) => `${scope}: ${result.variantId} ${problem}`));
    if (result.classification === CLASSIFICATION.EVALUATION_ERROR) {
      problems.push(`${scope}: ${result.variantId} evaluation error: ${result.classificationReason}`);
    }
    problems.push(...liveEvaluationEvidenceProblems(result).map((problem) => `${scope}: ${result.variantId} lacks LIVE execution evidence: ${problem}`));
  }
  return problems;
}
