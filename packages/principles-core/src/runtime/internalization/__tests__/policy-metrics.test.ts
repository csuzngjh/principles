import { describe, expect, it } from 'vitest';
import {
  computePolicyMetrics,
  shouldRefine,
  POLICY_METRICS_DEFAULT_WINDOW_DAYS,
  type MetricsDecisionInput,
} from '../rule-policy/policy-metrics.js';
import { STRICTNESS_TRIGGER_BUDGETS } from '../artificer-policy-generation.js';

const NOW = new Date('2026-12-07T12:00:00.000Z');
const isoDaysAgo = (days: number, hours = 0) => new Date(NOW.getTime() - days * 86400000 - hours * 3600000).toISOString();

function decision(over: Partial<MetricsDecisionInput>): MetricsDecisionInput {
  return { hostSessionId: 's1', decidedAt: isoDaysAgo(1), exprResult: 'true', conclusion: 'block', ...over };
}

describe('computePolicyMetrics', () => {
  it('does not turn duplicate or disputed annotations into independent examples', () => {
    const repeated = { targetKind: 'decision', targetId: 'a', label: 'false_positive' as const, createdAt: isoDaysAgo(1) };
    const other = { ...repeated, targetId: 'b' };
    const metrics = computePolicyMetrics({ decisions: [], applicableCount: 0, appeals: [], now: NOW,
      labels: [repeated, repeated, other, { ...other, label: 'correct_block' }] });
    expect(metrics.falsePositiveCount).toBe(1);
    expect(shouldRefine({ metrics, strictnessBudget: 1 }).refine).toBe(false);
  });

  it('computes trigger rate against the applicable-count denominator', () => {
    const metrics = computePolicyMetrics({
      decisions: [decision({}), decision({ exprResult: 'false', conclusion: 'satisfied' })],
      applicableCount: 10,
      labels: [],
      appeals: [],
      now: NOW,
    });
    expect(metrics.triggeredCount).toBe(1);
    expect(metrics.triggerRate).toBeCloseTo(0.1);
  });

  it('counts each triggered applicable judgement in the trigger-rate numerator', () => {
    const metrics = computePolicyMetrics({
      decisions: [
        decision({ hostSessionId: 'same-session', decidedAt: isoDaysAgo(2) }),
        decision({ hostSessionId: 'same-session', decidedAt: isoDaysAgo(1) }),
        decision({ hostSessionId: 'other-session', exprResult: 'false', conclusion: 'satisfied' }),
      ],
      applicableCount: 10,
      labels: [],
      appeals: [],
      now: NOW,
    });
    expect(metrics.triggeredCount).toBe(2);
    expect(metrics.triggerRate).toBeCloseTo(0.2);
  });

  it('returns null trigger rate when the rule was never applicable', () => {
    const metrics = computePolicyMetrics({ decisions: [decision({})], applicableCount: 0, labels: [], appeals: [], now: NOW });
    expect(metrics.triggerRate).toBeNull();
  });

  it('ignores records outside the default 14-day window', () => {
    const metrics = computePolicyMetrics({
      decisions: [decision({ decidedAt: isoDaysAgo(15) })],
      applicableCount: 10,
      labels: [{ label: 'missed', createdAt: isoDaysAgo(15) }],
      appeals: [{ appealedAt: isoDaysAgo(15) }],
      now: NOW,
    });
    expect(metrics.triggeredCount).toBe(0);
    expect(metrics.missedCount).toBe(0);
    expect(metrics.appealCount).toBe(0);
    expect(metrics.windowDays).toBe(POLICY_METRICS_DEFAULT_WINDOW_DAYS);
  });

  it('counts compliance only when satisfaction follows the first blocking conclusion in the same session', () => {
    const metrics = computePolicyMetrics({
      decisions: [
        decision({ hostSessionId: 's1', decidedAt: isoDaysAgo(2), conclusion: 'remind' }),
        decision({ hostSessionId: 's1', decidedAt: isoDaysAgo(1), exprResult: 'true', conclusion: 'satisfied' }),
        decision({ hostSessionId: 's2', decidedAt: isoDaysAgo(2), conclusion: 'block' }),
        // satisfied BEFORE the block does not count
        decision({ hostSessionId: 's3', decidedAt: isoDaysAgo(3), exprResult: 'true', conclusion: 'satisfied' }),
        decision({ hostSessionId: 's3', decidedAt: isoDaysAgo(2), conclusion: 'block' }),
      ],
      applicableCount: 20,
      labels: [],
      appeals: [],
      now: NOW,
    });
    expect(metrics.remindedSessionCount).toBe(3);
    expect(metrics.compliantSessionCount).toBe(1);
    expect(metrics.complianceRate).toBeCloseTo(1 / 3);
  });

  it('returns null compliance when nothing was reminded or blocked', () => {
    const metrics = computePolicyMetrics({ decisions: [], applicableCount: 5, labels: [], appeals: [], now: NOW });
    expect(metrics.complianceRate).toBeNull();
  });

  it('computes appeal rate over appeal-eligible decisions (remind/block/waived)', () => {
    const metrics = computePolicyMetrics({
      decisions: [
        decision({ conclusion: 'remind' }),
        decision({ conclusion: 'block', hostSessionId: 's2' }),
        decision({ conclusion: 'observe', hostSessionId: 's3' }),
      ],
      applicableCount: 10,
      labels: [],
      appeals: [{ appealedAt: isoDaysAgo(1) }],
      now: NOW,
    });
    expect(metrics.appealEligibleCount).toBe(2);
    expect(metrics.appealRate).toBeCloseTo(0.5);
  });

  it('counts false-positive and missed labels in the window', () => {
    const metrics = computePolicyMetrics({
      decisions: [],
      applicableCount: 0,
      labels: [
        { label: 'false_positive', createdAt: isoDaysAgo(1) },
        { label: 'false_positive', createdAt: isoDaysAgo(2) },
        { label: 'missed', createdAt: isoDaysAgo(1) },
        { label: 'correct_block', createdAt: isoDaysAgo(1) },
        { label: 'unclear', createdAt: isoDaysAgo(1) },
      ],
      appeals: [],
      now: NOW,
    });
    expect(metrics.falsePositiveCount).toBe(2);
    expect(metrics.missedCount).toBe(1);
  });
});

describe('shouldRefine', () => {
  const base = computePolicyMetrics({ decisions: [], applicableCount: 0, labels: [], appeals: [], now: NOW });
  const run = (metrics: typeof base, over: Record<string, unknown> = {}) =>
    shouldRefine({ metrics, strictnessBudget: STRICTNESS_TRIGGER_BUDGETS.medium, ...over });

  it('triggers on appeal rate above 30% with at least 5 appeals', () => {
    const metrics = { ...base, appealRate: 0.31, appealCount: 5 };
    expect(run(metrics).reasons).toContain('appeal_rate');
  });

  it('does not trigger on appeal rate when appeals are below 5 even at high rate', () => {
    const metrics = { ...base, appealRate: 0.9, appealCount: 4 };
    expect(run(metrics).reasons).not.toContain('appeal_rate');
  });

  it('does not trigger on 5 appeals at exactly 30%', () => {
    const metrics = { ...base, appealRate: 0.3, appealCount: 5 };
    expect(run(metrics).reasons).not.toContain('appeal_rate');
  });

  it('triggers on 2 false positives, 1 missed, budget exceedance, and manual request', () => {
    expect(run({ ...base, falsePositiveCount: 2 }).reasons).toContain('false_positives');
    expect(run({ ...base, falsePositiveCount: 1 }).reasons).not.toContain('false_positives');
    expect(run({ ...base, missedCount: 1 }).reasons).toContain('missed');
    expect(run({ ...base, triggerRate: 0.26 }).reasons).toContain('trigger_rate');
    expect(run({ ...base, triggerRate: 0.25 }).reasons).not.toContain('trigger_rate');
    expect(run(base, { manualRequest: true }).reasons).toContain('manual_request');
  });

  it('suppresses every trigger while a challenger trial is active', () => {
    const metrics = { ...base, missedCount: 3, falsePositiveCount: 5 };
    const result = run(metrics, { challengerActive: true, manualRequest: true });
    expect(result.refine).toBe(false);
    expect(result.suppressedByChallenger).toBe(true);
    expect(result.reasons).toEqual([]);
  });

  it('uses the documented strictness budgets', () => {
    expect(STRICTNESS_TRIGGER_BUDGETS).toEqual({ loose: 0.10, medium: 0.25, strict: 0.50 });
  });
});
