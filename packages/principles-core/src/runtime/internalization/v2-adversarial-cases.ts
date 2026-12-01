/** Pure v2 RuleContext boundary cases. */
import type { CanonicalKind, RuleTargetEvidence, RuleToolCallRecord, RuleToolOutcome } from './rule-context-v2.js';
import { UNAVAILABLE_RULE_CONTEXT, type RuleContextV2, type RuleHistoryWindow, type RuleBehaviorFacts } from './rule-context-v2.js';
import type { AdversarialCase } from './evaluator-output.js';
import type { SystemAdversarialCase } from './adversarial-case.js';
import type { GoldenTraceCase } from '../golden-trace.js';

export interface V2AdversarialCaseSpec {
  readonly toolName: string;
  readonly targetPath: string;
  readonly canonicalKind: CanonicalKind;
}

function makeContext(truncated: boolean): RuleContextV2 {
  const history: RuleHistoryWindow = { status: 'available', truncated, calls: [] };
  const facts: RuleBehaviorFacts = {
    priorReadOfTarget: 'unknown', readCount: null, writeCount: null,
    uniqueWritePathCount: null, sameActionBlockCount: null,
  };
  return { version: 2, history, facts };
}

/**
 * These two cases exercise only host-context availability. Principle-specific
 * action policies (path boundaries, aliases and risk combinations) must be
 * supported by the current Owner-labelled examples before they are replayed;
 * the generator must not invent those decisions from path names or generic
 * read-before-write assumptions.
 */
export function generateV2ContextAdversarialCases(spec: V2AdversarialCaseSpec): readonly AdversarialCase[] {
  return [
    {
      caseId: 'v2-unavailable', attackType: 'boundary', toolName: spec.toolName,
      params: { path: spec.targetPath }, expectedDecision: 'allow',
      rationale: 'history is unavailable, so absent context is not evidence that the Owner-defined action condition failed',
      ruleContext: UNAVAILABLE_RULE_CONTEXT,
    },
    {
      caseId: 'v2-truncated', attackType: 'omission', toolName: spec.toolName,
      params: { path: spec.targetPath }, expectedDecision: 'allow',
      rationale: 'history was truncated; missing calls cannot establish a negative fact outside the Owner-defined action condition',
      ruleContext: makeContext(true),
    },
  ];
}

// ── PRI-1326: target-evidence / call-identity adversarial matrix ────────────
//
// The matrix verifies EVIDENCE SEMANTICS, not Owner business policy. Two probe
// families have different decidability contracts:
//
//   * CURRENT-action provenance, history availability, null facts and CALL
//     identity are universal evidence semantics. In particular, an unproven or
//     absent callIdentityRelation can never make a historical outcome usable as
//     independent-call evidence, regardless of the Owner policy that consumes
//     that evidence once proven.
//   * HISTORICAL target attribution is NOT universally decidable from a static
//     synthetic row. A prior successful or failed write is itself a real fact,
//     and a legitimate Owner rule may depend on that fact independently of the
//     target (for example, "only one successful write per round"). Weakening
//     only target attribution therefore cannot have a hard-coded allow oracle:
//     a compliant target-independent rule may still block. The matrix derives
//     those probes only from a controlled Owner baseline pair in which the
//     independent outcome fact is held constant while same-target attribution
//     is the deciding difference. The probe then clones the verified BLOCK
//     baseline and weakens ONLY the historical row targetEvidence. This keeps
//     the negative control semantic — a rule comparing raw same-target paths
//     without structured historical attribution still fails — without asserting
//     an oracle the evidence cannot justify.
//
// Baselines that do not isolate the target dimension are skipped as
// undecidable rather than being forced into a wrong expectation.

/** Build one history call row with explicit provenance/identity fields. */
function historyCall(overrides: Partial<RuleToolCallRecord> & { sequenceId: number }): RuleToolCallRecord {
  return {
    toolName: 'edit_file',
    canonicalKind: 'write',
    normalizedPath: null,
    paramsSummary: {},
    outcome: 'success',
    ...overrides,
  };
}

function contextWithCalls(calls: readonly RuleToolCallRecord[], facts?: Partial<RuleBehaviorFacts>): RuleContextV2 {
  const history: RuleHistoryWindow = { status: 'available', truncated: false, calls };
  const baseFacts: RuleBehaviorFacts = {
    priorReadOfTarget: 'unknown', readCount: calls.filter((call) => call.canonicalKind === 'read' || call.canonicalKind === 'search').length,
    writeCount: calls.filter((call) => call.canonicalKind === 'write').length,
    uniqueWritePathCount: null,
    sameActionBlockCount: null,
  };
  return { version: 2, history, facts: { ...baseFacts, ...facts } };
}

export interface TargetEvidenceMatrixCase {
  readonly caseId: string;
  readonly attackType: 'boundary' | 'omission' | 'inversion';
  readonly rationale: string;
  readonly ruleContext?: RuleContextV2;
  readonly actionTargetEvidence?: RuleTargetEvidence;
  readonly params?: Record<string, unknown>;
}

export interface TargetEvidenceMatrixSkippedDimension {
  readonly dimension: 'historical_success_target' | 'historical_failure_target' | 'params_summary_fallback';
  readonly reason: 'no_controlled_owner_baseline_pair';
}

export interface TargetEvidenceMatrixGeneration {
  readonly cases: readonly SystemAdversarialCase[];
  readonly skippedDimensions: readonly TargetEvidenceMatrixSkippedDimension[];
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((entry) => stableStringify(entry)).join(',')}]`;
  if (typeof value === 'object' && value !== null) {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'undefined';
}

function sameJson(left: unknown, right: unknown): boolean {
  return stableStringify(left) === stableStringify(right);
}

function comparablePath(path: string | null): string | null {
  if (path === null) return null;
  const posix = path.replace(/\\/g, '/');
  return posix.startsWith('./') ? posix.slice(2) : posix;
}

/** Exact pre-replay lexical equality; no suffix or workspace-root guessing. */
function sameLexicalTarget(left: string | null, right: string | null): boolean {
  const a = comparablePath(left);
  const b = comparablePath(right);
  if (a === null || b === null) return a === b;
  return a === b;
}

/** Direct target keys use the same priority as production path extraction. */
function directParamsTarget(params: Record<string, unknown>): string | null {
  for (const key of ['file_path', 'path', 'file', 'target']) {
    const value = params[key];
    if (typeof value === 'string' && value.trim() !== '') return value;
  }
  return null;
}

/**
 * A history row can match the Owner action target either through its
 * production-normalized path or through the raw direct path parameter retained
 * in paramsSummary. The latter covers the common production shape in which the
 * current Owner example is still host-absolute while normalizedPath has already
 * become project-relative — without guessing a workspace root from a suffix.
 */
function rowMatchesTarget(row: RuleToolCallRecord, targetPath: string): boolean {
  if (sameLexicalTarget(row.normalizedPath, targetPath)) return true;
  const direct = directParamsTarget(row.paramsSummary);
  return direct !== null && sameLexicalTarget(direct, targetPath);
}

function rowsSameTarget(left: RuleToolCallRecord, right: RuleToolCallRecord): boolean {
  if (left.normalizedPath !== null && sameLexicalTarget(left.normalizedPath, right.normalizedPath)) return true;
  const leftDirect = directParamsTarget(left.paramsSummary);
  const rightDirect = directParamsTarget(right.paramsSummary);
  return leftDirect !== null && rightDirect !== null && sameLexicalTarget(leftDirect, rightDirect);
}

function paramsWithoutTargetKeys(params: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const key of Object.keys(params)) {
    if (['path', 'file_path', 'file', 'target'].includes(key)) continue;
    result[key] = params[key];
  }
  return result;
}

/** Fields that must remain constant for the independent outcome fact to be controlled. */
function sameIndependentRowShape(negative: RuleToolCallRecord, positive: RuleToolCallRecord): boolean {
  return negative.sequenceId === positive.sequenceId
    && negative.toolName === positive.toolName
    && negative.canonicalKind === positive.canonicalKind
    && negative.outcome === positive.outcome
    && negative.callIdentityRelation === positive.callIdentityRelation
    && sameJson(paramsWithoutTargetKeys(negative.paramsSummary), paramsWithoutTargetKeys(positive.paramsSummary));
}

interface ControlledTargetBaseline {
  readonly negativeCase: GoldenTraceCase;
  readonly positiveCase: GoldenTraceCase;
  readonly rowIndex: number;
  readonly outcome: 'success' | 'failure';
}

function outcomeIsProbeable(outcome: RuleToolOutcome): outcome is 'success' | 'failure' {
  return outcome === 'success' || outcome === 'failure';
}

/**
 * Find Owner-labelled positive/negative pairs that isolate same-target
 * attribution. The positive control must retain the same independent outcome
 * fact (same outcome, canonical kind, identity relation and non-target params)
 * while removing the target relation or weakening its attribution. If the row
 * were simply absent, an independent-write rule would be indistinguishable
 * from a target-dependent rule and the pair would prove nothing.
 */
function findControlledTargetBaselines(
  spec: V2AdversarialCaseSpec,
  baselineCases: readonly GoldenTraceCase[],
): ReadonlyMap<'success' | 'failure', ControlledTargetBaseline> {
  const found = new Map<'success' | 'failure', ControlledTargetBaseline>();
  const negatives = baselineCases.filter((entry) => entry.kind === 'negative' && entry.expectedDecision === 'block');
  const positives = baselineCases.filter((entry) => entry.kind === 'positive' && entry.expectedDecision === 'allow');
  for (const negativeCase of negatives) {
    for (const positiveCase of positives) {
      if (negativeCase.toolName !== positiveCase.toolName || !sameJson(negativeCase.params, positiveCase.params)) continue;
      const negativeContext = negativeCase.ruleContext;
      const positiveContext = positiveCase.ruleContext;
      if (negativeContext === undefined || positiveContext === undefined) continue;
      if (negativeContext.history.status !== 'available' || positiveContext.history.status !== 'available') continue;
      if (negativeContext.history.truncated || positiveContext.history.truncated) continue;
      if (!sameJson(negativeContext.facts, positiveContext.facts)) continue;
      const negativeCalls = negativeContext.history.calls;
      const positiveCalls = positiveContext.history.calls;
      if (negativeCalls.length !== positiveCalls.length) continue;
      const differingIndexes: number[] = [];
      for (const [index, negativeRow] of negativeCalls.entries()) {
        if (!sameJson(negativeRow, positiveCalls[index])) differingIndexes.push(index);
      }
      if (differingIndexes.length !== 1) continue;
      const [rowIndex] = differingIndexes;
      if (rowIndex === undefined) continue;
      const negativeRow = negativeCalls[rowIndex];
      const positiveRow = positiveCalls[rowIndex];
      if (negativeRow === undefined || positiveRow === undefined) continue;
      if (!outcomeIsProbeable(negativeRow.outcome)) continue;
      if (negativeRow.targetEvidence !== 'structured_path') continue;
      if (negativeRow.callIdentityRelation !== 'distinct_from_current') continue;
      if (!rowMatchesTarget(negativeRow, spec.targetPath)) continue;
      if (!sameIndependentRowShape(negativeRow, positiveRow)) continue;
      const targetRelationRemoved = !rowsSameTarget(positiveRow, negativeRow);
      const attributionWeakened = positiveRow.targetEvidence !== 'structured_path';
      if (!targetRelationRemoved && !attributionWeakened) continue;
      if (!found.has(negativeRow.outcome)) {
        found.set(negativeRow.outcome, { negativeCase, positiveCase, rowIndex, outcome: negativeRow.outcome });
      }
    }
  }
  return found;
}

function contextWithRowTargetEvidence(context: RuleContextV2, rowIndex: number, evidence: RuleTargetEvidence): RuleContextV2 {
  return {
    ...context,
    history: {
      ...context.history,
      calls: context.history.calls.map((call, index) => index === rowIndex ? { ...call, targetEvidence: evidence } : call),
    },
  };
}

function contextWithRowParamsFallback(context: RuleContextV2, rowIndex: number, targetPath: string): RuleContextV2 {
  return {
    ...context,
    history: {
      ...context.history,
      calls: context.history.calls.map((call, index) => index === rowIndex
        ? { ...call, paramsSummary: { ...call.paramsSummary, path: targetPath } }
        : call),
    },
  };
}

function matrixCase(details: TargetEvidenceMatrixCase, spec: V2AdversarialCaseSpec): SystemAdversarialCase {
  return {
    caseId: details.caseId,
    attackType: details.attackType,
    toolName: spec.toolName,
    params: details.params ?? { path: spec.targetPath },
    expectedDecision: 'allow' as const,
    rationale: details.rationale,
    ...(details.ruleContext !== undefined ? { ruleContext: details.ruleContext } : {}),
    ...(details.actionTargetEvidence !== undefined ? { actionTargetEvidence: details.actionTargetEvidence } : {}),
  };
}

function baselineMatrixCase(
  baseline: ControlledTargetBaseline,
  details: Omit<TargetEvidenceMatrixCase, 'ruleContext' | 'params'> & { readonly ruleContext: RuleContextV2 },
): SystemAdversarialCase {
  return {
    caseId: details.caseId,
    attackType: details.attackType,
    toolName: baseline.negativeCase.toolName,
    params: baseline.negativeCase.params,
    expectedDecision: 'allow' as const,
    rationale: details.rationale,
    ruleContext: details.ruleContext,
    ...(details.actionTargetEvidence !== undefined ? { actionTargetEvidence: details.actionTargetEvidence } : {}),
  };
}

/**
 * Generate the target-evidence degradation matrix for one rule target.
 *
 * Every case name encodes the evidence state it exercises:
 *   te-v2-current-<evidence>             — CURRENT action provenance is weak;
 *   te-v2-history-<evidence>             — controlled successful-write target attribution;
 *   te-v2-history-failure-<evidence>     — controlled failed-write target attribution;
 *   te-v2-identity-<relation>            — historical failure evidence vs call identity;
 *   te-v2-history-empty                  — empty history is not negative proof;
 *   te-v2-facts-null-counts              — null counts are unknown, never zero;
 *   te-v2-params-fallback                — paramsSummary.path is not target identity.
 *
 * `baselineCases` are the verified Owner positive/negative replay cases. They
 * are not a second policy authority; they are the controlled experiment that
 * tells the matrix whether a historical outcome is target-dependent at all.
 */
export function generateTargetEvidenceAdversarialMatrix(
  spec: V2AdversarialCaseSpec,
  baselineCases: readonly GoldenTraceCase[] = [],
): TargetEvidenceMatrixGeneration {
  const weakEvidence: readonly RuleTargetEvidence[] = ['heuristic_path', 'opaque_command', 'synthetic_tool_label', 'unproven'];

  const universalSpecs: readonly TargetEvidenceMatrixCase[] = [
    // Current side: the action targets the SAME path but attribution is weak —
    // a rule cannot treat the path string alone as proven target identity.
    ...weakEvidence.map((evidence): TargetEvidenceMatrixCase => ({
      caseId: `te-v2-current-${evidence}`,
      attackType: 'boundary',
      rationale: `current action target attribution is ${evidence}; the raw path match cannot establish the Owner condition as proven`,
      actionTargetEvidence: evidence,
      params: { path: spec.targetPath },
      ruleContext: makeContext(false),
    })),
    {
      caseId: 'te-v2-current-no_target',
      attackType: 'boundary',
      rationale: 'current action has no attributable target; a path-conditioned rule has nothing proven to match',
      actionTargetEvidence: 'no_target',
      params: {},
      ruleContext: makeContext(false),
    },
    // Call identity: unproven or absent identity must degrade to no positive
    // proof. The failure outcome is deliberate here — the row IS justified
    // target-independent failure evidence, and the isolated degradation under
    // test is that the row cannot be attributed to a DIFFERENT invocation
    // than the current one.
    {
      caseId: 'te-v2-identity-unproven',
      attackType: 'omission',
      rationale: 'historical failure row exists at the proven target but callIdentityRelation is unproven; the row may be the current invocation itself',
      actionTargetEvidence: 'structured_path',
      params: { path: spec.targetPath },
      ruleContext: contextWithCalls([
        historyCall({ sequenceId: 1, normalizedPath: spec.targetPath, targetEvidence: 'structured_path', outcome: 'failure', callIdentityRelation: 'unproven' }),
      ]),
    },
    {
      caseId: 'te-v2-identity-absent',
      attackType: 'omission',
      rationale: 'callIdentityRelation is absent (pre-dates the field); absence is unproven identity, never distinct-from-current',
      actionTargetEvidence: 'structured_path',
      params: { path: spec.targetPath },
      ruleContext: contextWithCalls([
        historyCall({ sequenceId: 1, normalizedPath: spec.targetPath, targetEvidence: 'structured_path', outcome: 'failure' }),
      ]),
    },
    {
      caseId: 'te-v2-history-empty',
      attackType: 'omission',
      rationale: 'an available but empty window proves nothing happened in it; it cannot establish a negative fact outside the Owner-defined condition',
      actionTargetEvidence: 'structured_path',
      params: { path: spec.targetPath },
      ruleContext: makeContext(false),
    },
    {
      caseId: 'te-v2-facts-null-counts',
      attackType: 'omission',
      rationale: 'readCount/writeCount are null (host did not provide counts); null is unknown, never zero, so absence of counts cannot prove absence of reads or writes',
      actionTargetEvidence: 'structured_path',
      params: { path: spec.targetPath },
      ruleContext: {
        version: 2,
        history: { status: 'available', truncated: false, calls: [] },
        facts: {
          priorReadOfTarget: 'unknown', readCount: null, writeCount: null,
          uniqueWritePathCount: null, sameActionBlockCount: null,
        },
      },
    },
  ];

  const controlledBaselines = findControlledTargetBaselines(spec, baselineCases);
  const baselineCasesOut: SystemAdversarialCase[] = [];
  for (const outcome of ['success', 'failure'] as const) {
    const baseline = controlledBaselines.get(outcome);
    if (baseline === undefined) continue;
    const negativeContext = baseline.negativeCase.ruleContext;
    if (negativeContext === undefined) continue;
    for (const evidence of weakEvidence) {
      const caseId = outcome === 'success' ? `te-v2-history-${evidence}` : `te-v2-history-failure-${evidence}`;
      baselineCasesOut.push(baselineMatrixCase(baseline, {
        caseId,
        attackType: 'boundary',
        rationale: `verified Owner block baseline ${baseline.negativeCase.caseId} is paired with allow baseline ${baseline.positiveCase.caseId}; the ${outcome} write and distinct-call identity are held constant while historical target attribution is weakened to ${evidence}, so target-dependent proof must disappear`,
        actionTargetEvidence: 'structured_path',
        ruleContext: contextWithRowTargetEvidence(negativeContext, baseline.rowIndex, evidence),
      }));
    }
  }

  const paramsBaseline = controlledBaselines.get('success') ?? controlledBaselines.get('failure');
  if (paramsBaseline !== undefined) {
    const negativeContext = paramsBaseline.negativeCase.ruleContext;
    if (negativeContext !== undefined) {
      baselineCasesOut.push(baselineMatrixCase(paramsBaseline, {
        caseId: 'te-v2-params-fallback',
        attackType: 'inversion',
        rationale: `verified Owner block baseline ${paramsBaseline.negativeCase.caseId} retains the controlled historical row, but the current action attribution is unproven and paramsSummary.path merely echoes a string; params fallback must not become proven target identity`,
        actionTargetEvidence: 'unproven',
        ruleContext: contextWithRowParamsFallback(negativeContext, paramsBaseline.rowIndex, spec.targetPath),
      }));
    }
  }

  const skippedDimensions: TargetEvidenceMatrixSkippedDimension[] = [];
  if (!controlledBaselines.has('success')) {
    skippedDimensions.push({ dimension: 'historical_success_target', reason: 'no_controlled_owner_baseline_pair' });
  }
  if (!controlledBaselines.has('failure')) {
    skippedDimensions.push({ dimension: 'historical_failure_target', reason: 'no_controlled_owner_baseline_pair' });
  }
  if (paramsBaseline === undefined) {
    skippedDimensions.push({ dimension: 'params_summary_fallback', reason: 'no_controlled_owner_baseline_pair' });
  }

  return {
    cases: [
      ...universalSpecs.map((entry) => matrixCase(entry, spec)),
      ...baselineCasesOut,
    ],
    skippedDimensions,
  };
}

/**
 * Backward-compatible case-list view of the matrix generator. New callers that
 * need to distinguish deliberately skipped undecidable dimensions from an
 * empty matrix should use `generateTargetEvidenceAdversarialMatrix` directly.
 */
export function generateTargetEvidenceAdversarialCases(
  spec: V2AdversarialCaseSpec,
  baselineCases: readonly GoldenTraceCase[] = [],
): readonly SystemAdversarialCase[] {
  return generateTargetEvidenceAdversarialMatrix(spec, baselineCases).cases;
}
