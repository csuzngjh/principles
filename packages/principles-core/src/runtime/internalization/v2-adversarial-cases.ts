/** Pure v2 RuleContext boundary cases. */
import type { CanonicalKind, RuleTargetEvidence, RuleToolCallRecord } from './rule-context-v2.js';
import { UNAVAILABLE_RULE_CONTEXT, type RuleContextV2, type RuleHistoryWindow, type RuleBehaviorFacts } from './rule-context-v2.js';
import type { AdversarialCase } from './evaluator-output.js';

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
// The audit found that generated system cases covered ONLY context
// availability (unavailable/truncated). Nothing in the replay chain verified
// the PRI-1324 evidence semantics: that weak target provenance (heuristic,
// opaque, synthetic, unproven, absent) can never be promoted into a positive
// same-target or different-target proof, and that historical failure/write
// evidence may only be used after callIdentityRelation proves the row distinct
// from the current invocation.
//
// Scope guard (same as the context cases above): these cases verify EVIDENCE
// SEMANTICS ONLY, never Owner business policy. Every case presents a state in
// which the rule CANNOT PROVE its Owner-defined condition from the provided
// evidence, so the only semantics-compliant outcome is allow (no positive
// proof → no block). The deterministic-positive side of the matrix is owned by
// the rule's own golden trace plus the evidence-aware probe exemplar
// (probe-rules.json) — not by system-invented policy.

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

/**
 * Generate the target-evidence degradation matrix for one rule target.
 *
 * Every case name encodes the evidence state it exercises:
 *   te-v2-current-<evidence>   — the CURRENT action's provenance is weak;
 *   te-v2-history-<evidence>   — the historical row that "looks like" the
 *                                target carries weak provenance;
 *   te-v2-identity-<relation>  — historical failure evidence vs call identity;
 *   te-v2-history-<state>      — history window availability states;
 *   te-v2-facts-null           — null counts are unknown, never zero;
 *   te-v2-params-fallback      — paramsSummary.path fallback must not become
 *                                target identity.
 */
export function generateTargetEvidenceAdversarialCases(spec: V2AdversarialCaseSpec): readonly AdversarialCase[] {
  const weakEvidence: readonly RuleTargetEvidence[] = ['heuristic_path', 'opaque_command', 'synthetic_tool_label', 'unproven'];

  const specs: readonly TargetEvidenceMatrixCase[] = [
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
    // Historical side: a prior call touched the same path string but its own
    // provenance is weak — not same-target evidence.
    ...weakEvidence.map((evidence): TargetEvidenceMatrixCase => ({
      caseId: `te-v2-history-${evidence}`,
      attackType: 'boundary',
      rationale: `historical call target attribution is ${evidence}; equality of raw path strings is not proven same-target evidence`,
      actionTargetEvidence: 'structured_path',
      params: { path: spec.targetPath },
      ruleContext: contextWithCalls([
        historyCall({ sequenceId: 1, normalizedPath: spec.targetPath, targetEvidence: evidence, outcome: 'failure', callIdentityRelation: 'distinct_from_current' }),
      ]),
    })),
    // Call identity: unproven or absent identity must degrade to no positive proof.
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
    // History availability states beyond the two existing cases.
    {
      caseId: 'te-v2-history-empty',
      attackType: 'omission',
      rationale: 'an available but empty window proves nothing happened in it; it cannot establish a negative fact outside the Owner-defined condition',
      actionTargetEvidence: 'structured_path',
      params: { path: spec.targetPath },
      ruleContext: makeContext(false),
    },
    // Null counts: null means "host did not provide", never zero.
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
    // paramsSummary fallback: a path-shaped param is not proven target evidence
    // when the action attribution itself is unproven.
    {
      caseId: 'te-v2-params-fallback',
      attackType: 'inversion',
      rationale: 'paramsSummary.path echoes the same string as normalizedPath, but the current attribution is unproven; a params fallback must not be promoted into proven target identity',
      actionTargetEvidence: 'unproven',
      params: { path: spec.targetPath },
      ruleContext: contextWithCalls([
        historyCall({ sequenceId: 1, normalizedPath: spec.targetPath, targetEvidence: 'structured_path', outcome: 'failure', callIdentityRelation: 'distinct_from_current', paramsSummary: { path: spec.targetPath } }),
      ]),
    },
  ];

  return specs.map((matrixCase) => ({
    caseId: matrixCase.caseId,
    attackType: matrixCase.attackType,
    toolName: spec.toolName,
    params: matrixCase.params ?? { path: spec.targetPath },
    expectedDecision: 'allow' as const,
    rationale: matrixCase.rationale,
    ...(matrixCase.ruleContext !== undefined ? { ruleContext: matrixCase.ruleContext } : {}),
    ...(matrixCase.actionTargetEvidence !== undefined ? { actionTargetEvidence: matrixCase.actionTargetEvidence } : {}),
  }));
}
