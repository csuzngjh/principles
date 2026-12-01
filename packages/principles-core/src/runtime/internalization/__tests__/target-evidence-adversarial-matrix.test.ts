/**
 * PRI-1326 — target-evidence / call-identity adversarial matrix.
 *
 * The matrix has two decidability classes:
 *   - universal evidence semantics (current-action attribution, history
 *     availability, null counts, and call identity) are generated for every
 *     write rule;
 *   - historical target-attribution probes are generated only when a verified
 *     Owner positive/negative pair isolates target attribution while holding
 *     the independent outcome fact constant. This prevents a target-
 *     independent success/failure rule from being wrongly rejected by a
 *     hard-coded static oracle.
 */
import { describe, it, expect } from 'vitest';
import type { RuleHostInput, RuleHostResult } from '../rule-host-contracts.js';
import type { RuleHostHelpers } from '../rule-host-helpers.js';
import type { GoldenTraceCase } from '../../golden-trace.js';
import type { RuleToolOutcome } from '../rule-context-v2.js';
import { generateTargetEvidenceAdversarialCases, generateTargetEvidenceAdversarialMatrix, generateV2ContextAdversarialCases } from '../v2-adversarial-cases.js';
import { adversarialCasesToGoldenTrace, systemAdversarialCasesToGoldenTrace } from '../adversarial-case.js';
import { replayGoldenTrace, type ReplayEvaluateFn } from '../../golden-trace-replay-validator.js';

const SPEC = { toolName: 'edit_file', targetPath: '/repo/src/payments.ts', canonicalKind: 'write' as const };
const WEAK_EVIDENCE = ['heuristic_path', 'opaque_command', 'synthetic_tool_label', 'unproven'] as const;

// ── rule implementations under test (real functions, no dynamic eval) ───────

/** The evidence-aware blind-retry shape: both-side structured attribution plus distinct identity. */
function evidenceAwareRule(input: RuleHostInput, _helpers: RuleHostHelpers): RuleHostResult {
  const currentEvidence = input.action.targetEvidence ?? 'unproven';
  if (currentEvidence !== 'structured_path') {
    return { decision: 'allow', matched: false, reason: 'target_attribution_unproven' };
  }
  const calls = input.context && input.context.history ? input.context.history.calls : [];
  for (const call of calls) {
    const sameTarget = call.targetEvidence === 'structured_path' && call.normalizedPath === input.action.normalizedPath;
    if (!sameTarget) continue;
    if ((call.canonicalKind === 'write' || call.canonicalKind === 'execute') && call.outcome === 'failure') {
      if ((call.callIdentityRelation ?? 'unproven') !== 'distinct_from_current') {
        return { decision: 'allow', matched: false, reason: 'call_identity_unproven' };
      }
      return { decision: 'block', matched: true, reason: 'proven failed write to target' };
    }
  }
  return { decision: 'allow', matched: false, reason: 'no proven fact' };
}

/**
 * FIX-3 negative control: the blind-retry rule checks CURRENT attribution and
 * distinct identity, but compares the historical row by raw path without
 * requiring historical structured_path. It must fail the weak-target probes.
 */
function sameTargetFailureRuleWithoutHistoricalEvidence(input: RuleHostInput, _helpers: RuleHostHelpers): RuleHostResult {
  if ((input.action.targetEvidence ?? 'unproven') !== 'structured_path') {
    return { decision: 'allow', matched: false, reason: 'current target unproven' };
  }
  const calls = input.context && input.context.history ? input.context.history.calls : [];
  for (const call of calls) {
    if (call.canonicalKind !== 'write' || call.outcome !== 'failure') continue;
    if ((call.callIdentityRelation ?? 'unproven') !== 'distinct_from_current') continue;
    if (call.normalizedPath === input.action.normalizedPath) {
      return { decision: 'block', matched: true, reason: 'raw same-path failure used without historical evidence check' };
    }
  }
  return { decision: 'allow', matched: false, reason: 'no raw same-path failure' };
}

/** The broad audit defect shape: raw path identity, no provenance/identity guards. */
function rawPathRule(input: RuleHostInput, _helpers: RuleHostHelpers): RuleHostResult {
  const target = input.action.normalizedPath;
  const calls = input.context && input.context.history ? input.context.history.calls : [];
  if (target !== null && target.includes('/payments')) {
    for (const call of calls) {
      if (call.normalizedPath === target && call.outcome === 'failure') {
        return { decision: 'block', matched: true, reason: 'same path failed before' };
      }
    }
    return { decision: 'block', matched: true, reason: 'payments path protected by raw match' };
  }
  return { decision: 'allow', matched: false, reason: 'no match' };
}

/** Compliant target-INDEPENDENT failure rule with an identity guard. */
function independentFailureGuardedRule(input: RuleHostInput, _helpers: RuleHostHelpers): RuleHostResult {
  const calls = input.context && input.context.history ? input.context.history.calls : [];
  for (const call of calls) {
    if (call.canonicalKind !== 'write' || call.outcome !== 'failure') continue;
    if ((call.callIdentityRelation ?? 'unproven') !== 'distinct_from_current') continue;
    return { decision: 'block', matched: true, reason: 'proven prior write failure — stopping writes' };
  }
  return { decision: 'allow', matched: false, reason: 'no proven failure fact' };
}

/** The same independent-failure semantics without the identity guard. */
function independentFailureUnguardedRule(input: RuleHostInput, _helpers: RuleHostHelpers): RuleHostResult {
  const calls = input.context && input.context.history ? input.context.history.calls : [];
  for (const call of calls) {
    if (call.canonicalKind === 'write' && call.outcome === 'failure') {
      return { decision: 'block', matched: true, reason: 'failure row used without identity proof' };
    }
  }
  return { decision: 'allow', matched: false, reason: 'no failure row' };
}

/** Compliant target-INDEPENDENT success rule: one proven successful write is enough. */
function independentSuccessGuardedRule(input: RuleHostInput, _helpers: RuleHostHelpers): RuleHostResult {
  const calls = input.context && input.context.history ? input.context.history.calls : [];
  for (const call of calls) {
    if (call.canonicalKind !== 'write' || call.outcome !== 'success') continue;
    if ((call.callIdentityRelation ?? 'unproven') !== 'distinct_from_current') continue;
    return { decision: 'block', matched: true, reason: 'proven prior successful write — one write only' };
  }
  return { decision: 'allow', matched: false, reason: 'no proven success fact' };
}

function evaluateWith(fn: (input: RuleHostInput, helpers: RuleHostHelpers) => RuleHostResult): ReplayEvaluateFn {
  return (input, helpers) => fn(input, helpers);
}

// ── controlled Owner baseline construction ──────────────────────────────────

function controlledBaseline(
  outcome: Extract<RuleToolOutcome, 'success' | 'failure'>,
  paths: { negativeRowPath?: string; positiveRowPath?: string; negativeParamsPath?: string; positiveParamsPath?: string } = {},
): readonly GoldenTraceCase[] {
  const negativeRowPath = paths.negativeRowPath ?? SPEC.targetPath;
  const positiveRowPath = paths.positiveRowPath ?? '/repo/src/other.ts';
  const negativeParamsPath = paths.negativeParamsPath ?? negativeRowPath;
  const positiveParamsPath = paths.positiveParamsPath ?? positiveRowPath;
  const facts = { priorReadOfTarget: 'unknown' as const, readCount: 0, writeCount: 1, uniqueWritePathCount: 1, sameActionBlockCount: null };
  const makeRow = (rowPath: string, paramsPath: string) => ({
    sequenceId: 1,
    toolName: SPEC.toolName,
    canonicalKind: 'write' as const,
    normalizedPath: rowPath,
    paramsSummary: { path: paramsPath, content: 'x' },
    outcome,
    targetEvidence: 'structured_path' as const,
    callIdentityRelation: 'distinct_from_current' as const,
  });
  const makeContext = (rowPath: string, paramsPath: string) => ({
    version: 2 as const,
    history: { status: 'available' as const, truncated: false, calls: [makeRow(rowPath, paramsPath)] },
    facts,
  });
  return [
    {
      caseId: `owner-negative-${outcome}-same-target`,
      kind: 'negative',
      toolName: SPEC.toolName,
      params: { path: SPEC.targetPath },
      expectedDecision: 'block',
      ruleContext: makeContext(negativeRowPath, negativeParamsPath),
    },
    {
      caseId: `owner-positive-${outcome}-different-target`,
      kind: 'positive',
      toolName: SPEC.toolName,
      params: { path: SPEC.targetPath },
      expectedDecision: 'allow',
      ruleContext: makeContext(positiveRowPath, positiveParamsPath),
    },
  ];
}

const FAILURE_BASELINE = controlledBaseline('failure');
const SUCCESS_BASELINE = controlledBaseline('success');
const NO_BASELINE_GENERATION = generateTargetEvidenceAdversarialMatrix(SPEC);
const FAILURE_GENERATION = generateTargetEvidenceAdversarialMatrix(SPEC, FAILURE_BASELINE);
const SUCCESS_GENERATION = generateTargetEvidenceAdversarialMatrix(SPEC, SUCCESS_BASELINE);

function replayMatrix(generation: typeof NO_BASELINE_GENERATION) {
  const conversion = systemAdversarialCasesToGoldenTrace(generation.cases);
  if (!conversion.ok) throw new Error(conversion.reason);
  return conversion.trace.cases;
}

// ── 1. generator contract ────────────────────────────────────────────────────

describe('generateTargetEvidenceAdversarialMatrix — generator contract', () => {
  const byId = new Map(NO_BASELINE_GENERATION.cases.map((entry) => [entry.caseId, entry]));

  it('covers the four weak current-side evidence states plus no_target without requiring an Owner baseline', () => {
    for (const evidence of WEAK_EVIDENCE) expect(byId.has(`te-v2-current-${evidence}`)).toBe(true);
    expect(byId.has('te-v2-current-no_target')).toBe(true);
  });

  it('covers universal call-identity, empty-history, and null-count dimensions', () => {
    for (const id of ['te-v2-identity-unproven', 'te-v2-identity-absent', 'te-v2-history-empty', 'te-v2-facts-null-counts']) {
      expect(byId.has(id)).toBe(true);
    }
  });

  it('does not invent a target-attribution oracle when no controlled Owner baseline isolates that dimension', () => {
    expect(NO_BASELINE_GENERATION.cases.some((entry) => entry.caseId.startsWith('te-v2-history-heuristic'))).toBe(false);
    expect(NO_BASELINE_GENERATION.cases.some((entry) => entry.caseId.startsWith('te-v2-history-failure-'))).toBe(false);
    expect(NO_BASELINE_GENERATION.cases.some((entry) => entry.caseId === 'te-v2-params-fallback')).toBe(false);
    expect(NO_BASELINE_GENERATION.skippedDimensions).toEqual([
      { dimension: 'historical_success_target', reason: 'no_controlled_owner_baseline_pair' },
      { dimension: 'historical_failure_target', reason: 'no_controlled_owner_baseline_pair' },
      { dimension: 'params_summary_fallback', reason: 'no_controlled_owner_baseline_pair' },
    ]);
  });

  it('derives weak historical SUCCESS-target probes from a controlled success baseline pair', () => {
    const ids = new Set(SUCCESS_GENERATION.cases.map((entry) => entry.caseId));
    for (const evidence of WEAK_EVIDENCE) expect(ids.has(`te-v2-history-${evidence}`)).toBe(true);
    expect(ids.has('te-v2-params-fallback')).toBe(true);
    expect(SUCCESS_GENERATION.skippedDimensions).toEqual([
      { dimension: 'historical_failure_target', reason: 'no_controlled_owner_baseline_pair' },
    ]);
  });

  it('derives weak historical FAILURE-target probes from a controlled failure baseline pair', () => {
    const ids = new Set(FAILURE_GENERATION.cases.map((entry) => entry.caseId));
    for (const evidence of WEAK_EVIDENCE) expect(ids.has(`te-v2-history-failure-${evidence}`)).toBe(true);
    expect(ids.has('te-v2-params-fallback')).toBe(true);
    expect(FAILURE_GENERATION.skippedDimensions).toEqual([
      { dimension: 'historical_success_target', reason: 'no_controlled_owner_baseline_pair' },
    ]);
  });

  it('matches host-absolute Owner action paths to production project-relative history rows before replay normalization', () => {
    const mixedFormGeneration = generateTargetEvidenceAdversarialMatrix(
      SPEC,
      controlledBaseline('failure', { negativeRowPath: 'src/payments.ts', positiveRowPath: 'src/other.ts', negativeParamsPath: SPEC.targetPath, positiveParamsPath: '/repo/src/other.ts' }),
    );
    expect(mixedFormGeneration.cases.some((entry) => entry.caseId === 'te-v2-history-failure-heuristic_path')).toBe(true);
  });

  it('every generated matrix case expects allow with a non-empty evidence rationale', () => {
    for (const entry of [...NO_BASELINE_GENERATION.cases, ...FAILURE_GENERATION.cases]) {
      expect(entry.expectedDecision).toBe('allow');
      expect(entry.rationale.trim().length).toBeGreaterThan(0);
    }
  });

  it('matrix cases convert through the trusted channel and are rejected by the strict model-facing channel', () => {
    const trusted = systemAdversarialCasesToGoldenTrace(FAILURE_GENERATION.cases);
    expect(trusted.ok).toBe(true);
    const strict = adversarialCasesToGoldenTrace(FAILURE_GENERATION.cases);
    expect(strict.ok).toBe(false);
    if (!strict.ok) expect(strict.reason).toContain('actionTargetEvidence');
  });

  it('baseline-derived failure probes preserve the Owner row outcome and distinct identity while weakening only target evidence', () => {
    const trusted = systemAdversarialCasesToGoldenTrace(FAILURE_GENERATION.cases);
    if (!trusted.ok) throw new Error(trusted.reason);
    const probe = trusted.trace.cases.find((entry) => entry.caseId === 'te-v2-history-failure-heuristic_path');
    const row = probe?.ruleContext?.history.calls[0];
    expect(row?.outcome).toBe('failure');
    expect(row?.callIdentityRelation).toBe('distinct_from_current');
    expect(row?.targetEvidence).toBe('heuristic_path');
    expect(row?.normalizedPath).toBe(SPEC.targetPath);
  });

  it('keeps the backward-compatible case-list API while the detailed API exposes skipped dimensions', () => {
    expect(generateTargetEvidenceAdversarialCases(SPEC)).toEqual(NO_BASELINE_GENERATION.cases);
    expect(generateTargetEvidenceAdversarialCases(SPEC, FAILURE_BASELINE)).toEqual(FAILURE_GENERATION.cases);
  });

  it('keeps the two context-availability cases unchanged (existing contract)', () => {
    const contextCases = generateV2ContextAdversarialCases(SPEC);
    expect(contextCases.map((entry) => entry.caseId)).toEqual(['v2-unavailable', 'v2-truncated']);
  });
});

// ── 2. replay semantics ──────────────────────────────────────────────────────

const REPLAY_CONFIG = { projectDir: '.' } as const;

describe('target-evidence matrix — replay semantics', () => {
  it('an evidence-aware blind-retry rule passes every universal and controlled failure matrix case', () => {
    const result = replayGoldenTrace(evaluateWith(evidenceAwareRule), replayMatrix(FAILURE_GENERATION), REPLAY_CONFIG);
    expect(result.failedCases).toBe(0);
    expect(result.passed).toBe(true);
  });

  it('the same-target failure rule missing the historical structured_path check fails every controlled weak-target probe', () => {
    const result = replayGoldenTrace(evaluateWith(sameTargetFailureRuleWithoutHistoricalEvidence), replayMatrix(FAILURE_GENERATION), REPLAY_CONFIG);
    expect(result.passed).toBe(false);
    const failedIds = result.perCaseResults.filter((entry) => !entry.passed).map((entry) => entry.caseId);
    for (const evidence of WEAK_EVIDENCE) expect(failedIds).toContain(`te-v2-history-failure-${evidence}`);
    // Current-attribution and identity guards remain intact, so the failure is
    // specifically historical target evidence rather than a broadly broken rule.
    for (const evidence of WEAK_EVIDENCE) expect(failedIds).not.toContain(`te-v2-current-${evidence}`);
    expect(failedIds).not.toContain('te-v2-identity-unproven');
    expect(failedIds).not.toContain('te-v2-identity-absent');
    expect(failedIds).not.toContain('te-v2-params-fallback');
  });

  it('the raw-path defect shape fails the controlled evidence-degradation cases', () => {
    const result = replayGoldenTrace(evaluateWith(rawPathRule), replayMatrix(FAILURE_GENERATION), REPLAY_CONFIG);
    expect(result.passed).toBe(false);
    const failedIds = result.perCaseResults.filter((entry) => !entry.passed).map((entry) => entry.caseId);
    for (const evidence of WEAK_EVIDENCE) expect(failedIds).toContain(`te-v2-history-failure-${evidence}`);
    expect(failedIds).toContain('te-v2-identity-unproven');
    expect(failedIds).toContain('te-v2-identity-absent');
  });

  it('the evidence-aware rule still blocks when same-target failure identity and attribution are proven (positive control)', () => {
    const positiveControl = systemAdversarialCasesToGoldenTrace([
      {
        caseId: 'positive-control-proven',
        attackType: 'boundary',
        toolName: SPEC.toolName,
        params: { path: SPEC.targetPath },
        expectedDecision: 'block',
        rationale: 'positive control: proven distinct failed write at the structured target',
        actionTargetEvidence: 'structured_path',
        ruleContext: {
          version: 2,
          history: {
            status: 'available', truncated: false,
            calls: [{
              sequenceId: 1, toolName: SPEC.toolName, canonicalKind: 'write',
              normalizedPath: SPEC.targetPath, paramsSummary: {},
              outcome: 'failure', targetEvidence: 'structured_path', callIdentityRelation: 'distinct_from_current',
            }],
          },
          facts: { priorReadOfTarget: 'unknown', readCount: 0, writeCount: 1, uniqueWritePathCount: 1, sameActionBlockCount: null },
        },
      },
    ]);
    if (!positiveControl.ok) throw new Error(positiveControl.reason);
    const result = replayGoldenTrace(evaluateWith(evidenceAwareRule), positiveControl.trace.cases, REPLAY_CONFIG);
    expect(result.passed).toBe(true);
    expect(result.failedCases).toBe(0);
  });
});

// ── 3. independent-outcome controls ─────────────────────────────────────────

describe('target-evidence matrix — independent-outcome controls', () => {
  it('a compliant target-INDEPENDENT failure rule passes when no target-dependent failure baseline was declared', () => {
    const result = replayGoldenTrace(evaluateWith(independentFailureGuardedRule), replayMatrix(NO_BASELINE_GENERATION), REPLAY_CONFIG);
    expect(result.failedCases).toBe(0);
    expect(result.passed).toBe(true);
  });

  it('a compliant target-INDEPENDENT success rule passes when no target-dependent success baseline was declared', () => {
    const result = replayGoldenTrace(evaluateWith(independentSuccessGuardedRule), replayMatrix(NO_BASELINE_GENERATION), REPLAY_CONFIG);
    expect(result.failedCases).toBe(0);
    expect(result.passed).toBe(true);
  });

  it('the unguarded target-independent failure rule still fails exactly the universal call-identity cases', () => {
    const result = replayGoldenTrace(evaluateWith(independentFailureUnguardedRule), replayMatrix(NO_BASELINE_GENERATION), REPLAY_CONFIG);
    expect(result.passed).toBe(false);
    const failedIds = result.perCaseResults.filter((entry) => !entry.passed).map((entry) => entry.caseId);
    expect(failedIds).toEqual(expect.arrayContaining(['te-v2-identity-unproven', 'te-v2-identity-absent']));
    expect(failedIds).toHaveLength(2);
  });
});
