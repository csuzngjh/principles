/**
 * PRI-1326 — target-evidence / call-identity adversarial matrix (audit F-2).
 *
 * The system-generated v2 cases previously covered ONLY context availability
 * (unavailable/truncated). This suite pins the extended matrix:
 *   1. generator contract — dimension coverage, universal allow expectation,
 *      case conversion validity;
 *   2. replay semantics — an evidence-aware rule passes EVERY matrix case,
 *      while a raw-path rule (the audit F-1 defect shape) fails the specific
 *      cases that expose weak evidence being used as positive proof.
 *
 * Scope: these cases verify EVIDENCE SEMANTICS, not Owner business policy —
 * the only universal expectation is "unprovable condition → allow".
 */
import { describe, it, expect } from 'vitest';
import type { RuleHostInput, RuleHostHelpers, RuleHostResult } from '../rule-host-contracts.js';
import { generateTargetEvidenceAdversarialCases, generateV2ContextAdversarialCases } from '../v2-adversarial-cases.js';
import { adversarialCasesToGoldenTrace } from '../adversarial-case.js';
import { replayGoldenTrace, type ReplayEvaluateFn } from '../../golden-trace-replay-validator.js';

const SPEC = { toolName: 'edit_file', targetPath: '/repo/src/payments.ts', canonicalKind: 'write' as const };

// ── rule implementations under test (real functions, no dynamic eval) ───────

/** The evidence-aware shape (mirrors probe-rules.json semantics). */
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

/** The audit F-1 defect shape: raw path identity, no provenance/identity guards. */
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

function evaluateWith(fn: (input: RuleHostInput, helpers: RuleHostHelpers) => RuleHostResult): ReplayEvaluateFn {
  return (input, helpers) => fn(input, helpers);
}

// ── 1. generator contract ────────────────────────────────────────────────────

describe('generateTargetEvidenceAdversarialCases — generator contract', () => {
  const cases = generateTargetEvidenceAdversarialCases(SPEC);
  const byId = new Map(cases.map((entry) => [entry.caseId, entry]));

  it('covers the four weak current-side evidence states plus no_target', () => {
    for (const evidence of ['heuristic_path', 'opaque_command', 'synthetic_tool_label', 'unproven']) {
      expect(byId.has(`te-v2-current-${evidence}`)).toBe(true);
    }
    expect(byId.has('te-v2-current-no_target')).toBe(true);
  });

  it('covers weak historical-side evidence states', () => {
    for (const evidence of ['heuristic_path', 'opaque_command', 'synthetic_tool_label', 'unproven']) {
      expect(byId.has(`te-v2-history-${evidence}`)).toBe(true);
    }
  });

  it('covers call identity degradation (unproven and absent)', () => {
    expect(byId.has('te-v2-identity-unproven')).toBe(true);
    expect(byId.has('te-v2-identity-absent')).toBe(true);
  });

  it('covers history window and null-count facts states', () => {
    expect(byId.has('te-v2-history-empty')).toBe(true);
    expect(byId.has('te-v2-facts-null-counts')).toBe(true);
    expect(byId.has('te-v2-params-fallback')).toBe(true);
  });

  it('every matrix case expects allow with a non-empty evidence rationale', () => {
    for (const entry of cases) {
      expect(entry.expectedDecision).toBe('allow');
      expect(entry.rationale.trim().length).toBeGreaterThan(0);
    }
  });

  it('matrix cases convert into a valid negative golden trace (round-trip)', () => {
    const conversion = adversarialCasesToGoldenTrace(cases);
    expect(conversion.ok).toBe(true);
  });

  it('carries the provenance override onto converted cases', () => {
    const conversion = adversarialCasesToGoldenTrace(cases);
    if (!conversion.ok) throw new Error(conversion.reason);
    const currentCase = conversion.trace.cases.find((entry) => entry.caseId === 'te-v2-current-heuristic_path');
    expect(currentCase?.actionTargetEvidence).toBe('heuristic_path');
    const identityCase = conversion.trace.cases.find((entry) => entry.caseId === 'te-v2-identity-unproven');
    expect(identityCase?.actionTargetEvidence).toBe('structured_path');
    expect(identityCase?.ruleContext?.history.calls[0]?.callIdentityRelation).toBe('unproven');
  });

  it('keeps the two context-availability cases unchanged (existing contract)', () => {
    const contextCases = generateV2ContextAdversarialCases(SPEC);
    expect(contextCases.map((entry) => entry.caseId)).toEqual(['v2-unavailable', 'v2-truncated']);
  });
});

// ── 2. replay semantics ──────────────────────────────────────────────────────

// The sandbox replays with a project root so the shared action builder
// extracts/normalizes the case path exactly like production does.
const REPLAY_CONFIG = { projectDir: '.' } as const;

describe('target-evidence matrix — replay semantics (AC-09)', () => {
  const matrixCases = adversarialCasesToGoldenTrace(generateTargetEvidenceAdversarialCases(SPEC));
  if (!matrixCases.ok) throw new Error(matrixCases.reason);

  it('an evidence-aware rule passes EVERY matrix case', () => {
    const result = replayGoldenTrace(evaluateWith(evidenceAwareRule), matrixCases.trace.cases, REPLAY_CONFIG);
    expect(result.failedCases).toBe(0);
    expect(result.passed).toBe(true);
  });

  it('a raw-path rule fails exactly the evidence-degradation cases (red-before-fix shape)', () => {
    const result = replayGoldenTrace(evaluateWith(rawPathRule), matrixCases.trace.cases, REPLAY_CONFIG);
    expect(result.passed).toBe(false);
    const failedIds = result.perCaseResults.filter((entry) => !entry.passed).map((entry) => entry.caseId);
    // Weak current attribution: raw rule blocks on the path string alone.
    for (const evidence of ['heuristic_path', 'opaque_command', 'synthetic_tool_label', 'unproven']) {
      expect(failedIds).toContain(`te-v2-current-${evidence}`);
    }
    // Weak historical attribution: raw rule treats path equality as same-target.
    for (const evidence of ['heuristic_path', 'opaque_command', 'synthetic_tool_label', 'unproven']) {
      expect(failedIds).toContain(`te-v2-history-${evidence}`);
    }
    // Unproven/absent call identity: raw rule uses historical failure evidence anyway.
    expect(failedIds).toContain('te-v2-identity-unproven');
    expect(failedIds).toContain('te-v2-identity-absent');
    // The params-fallback inversion must also be caught.
    expect(failedIds).toContain('te-v2-params-fallback');
    // Non-degradation shapes must NOT be failed by the raw rule (they carry
    // no exploitable evidence mismatch): empty history and null counts have
    // no failure rows, so the raw rule blocks on its own path policy for the
    // current action — those expectations encode the rule's own Owner
    // condition, which the matrix deliberately does not judge.
    expect(failedIds).not.toContain('te-v2-current-no_target');
  });

  it('the evidence-aware rule still blocks when identity IS proven (positive control)', () => {
    // A structured both-sides row with distinct identity + failure is the one
    // deterministic shape where blocking is semantics-compliant; the matrix
    // contains no such case (system never invents the Owner block), so the
    // positive control is pinned here explicitly.
    const positiveControl = adversarialCasesToGoldenTrace([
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
