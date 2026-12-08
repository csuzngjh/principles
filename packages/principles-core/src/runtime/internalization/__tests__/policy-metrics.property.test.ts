/**
 * Property 28: 指标与改进触发 (Validates Requirements 17.1, 17.2)
 *
 * For arbitrary decision/label/appeal inputs the metrics must stay consistent with
 * their definitions, out-of-window records must never leak in, and the refinement
 * trigger must fire exactly on the design thresholds — never while a challenger
 * trial is active.
 */
import { describe, it, expect } from 'vitest';
import fc from 'fast-check';
import {
  computePolicyMetrics,
  shouldRefine,
  type MetricsAppealInput,
  type MetricsDecisionInput,
  type MetricsLabelInput,
} from '../rule-policy/policy-metrics.js';

const NOW = new Date('2026-12-07T12:00:00.000Z');
const CONCLUSIONS = ['unknown', 'satisfied', 'waived', 'observe', 'remind', 'block'] as const;
const EXPR_RESULTS = ['true', 'false', 'unknown'] as const;
const LABELS = ['correct_block', 'false_positive', 'missed', 'substantive', 'perfunctory', 'unclear'] as const;

// Offsets in hours relative to NOW: negative = past, positive = future. Spans well beyond the window.
const offsetIso = fc.integer({ min: -24 * 40, max: 24 * 5 }).map((hours) => new Date(NOW.getTime() + hours * 3600000).toISOString());

const decisionArb: fc.Arbitrary<MetricsDecisionInput> = fc.record({
  hostSessionId: fc.constantFrom('s1', 's2', 's3', 's4'),
  decidedAt: offsetIso,
  exprResult: fc.constantFrom(...EXPR_RESULTS),
  conclusion: fc.constantFrom(...CONCLUSIONS),
});
const labelArb: fc.Arbitrary<MetricsLabelInput> = fc.record({ label: fc.constantFrom(...LABELS), createdAt: offsetIso });
const appealArb: fc.Arbitrary<MetricsAppealInput> = fc.record({ appealedAt: offsetIso });

// applicableCount is the session-counter denominator over the same evaluations that wrote
// the decision rows, so it can never be smaller than the number of decisions (ledger contract).
const inputArb = fc
  .record({
    decisions: fc.array(decisionArb, { maxLength: 40 }),
    extraApplicable: fc.nat({ max: 200 }),
    labels: fc.array(labelArb, { maxLength: 15 }),
    appeals: fc.array(appealArb, { maxLength: 15 }),
    windowDays: fc.constantFrom(7, 14, 30),
  })
  .map((raw) => ({
    decisions: raw.decisions,
    applicableCount: raw.decisions.length + raw.extraApplicable,
    labels: raw.labels,
    appeals: raw.appeals,
    windowDays: raw.windowDays,
  }));

const WINDOW_MS = (days: number) => days * 86400000;
const inWindow = (iso: string, windowDays: number) => {
  const ms = Date.parse(iso);
  return ms >= NOW.getTime() - WINDOW_MS(windowDays) && ms <= NOW.getTime();
};

describe('Property 28: metrics and refinement trigger', () => {
  it('metrics stay consistent with their definitions for arbitrary inputs', () => {
    fc.assert(
      fc.property(inputArb, (input) => {
        const metrics = computePolicyMetrics({ ...input, now: NOW });
        const decisions = input.decisions.filter((d) => inWindow(d.decidedAt, input.windowDays));
        const labels = input.labels.filter((l) => inWindow(l.createdAt, input.windowDays));
        const appeals = input.appeals.filter((a) => inWindow(a.appealedAt, input.windowDays));

        // counts derive only from in-window records
        expect(metrics.triggeredCount).toBe(new Set(decisions.filter((d) => d.exprResult === 'true').map((d) => d.hostSessionId)).size);
        expect(metrics.appealCount).toBe(appeals.length);
        expect(metrics.falsePositiveCount).toBe(labels.filter((l) => l.label === 'false_positive').length);
        expect(metrics.missedCount).toBe(labels.filter((l) => l.label === 'missed').length);

        // null-ness contracts
        expect(metrics.triggerRate === null).toBe(input.applicableCount === 0);
        expect(metrics.complianceRate === null).toBe(metrics.remindedSessionCount === 0);
        expect(metrics.appealRate === null).toBe(metrics.appealEligibleCount === 0);

        // rate arithmetic when defined
        if (metrics.triggerRate !== null) {
          expect(metrics.triggerRate).toBeCloseTo(metrics.triggeredCount / input.applicableCount, 10);
          expect(metrics.triggerRate).toBeGreaterThanOrEqual(0);
          expect(metrics.triggerRate).toBeLessThanOrEqual(1);
        }
        if (metrics.complianceRate !== null) {
          expect(metrics.complianceRate).toBeCloseTo(metrics.compliantSessionCount / metrics.remindedSessionCount, 10);
          expect(metrics.complianceRate).toBeGreaterThanOrEqual(0);
          expect(metrics.complianceRate).toBeLessThanOrEqual(1);
        }
        if (metrics.appealRate !== null) {
          expect(metrics.appealRate).toBeCloseTo(metrics.appealCount / metrics.appealEligibleCount, 10);
          expect(metrics.appealRate).toBeGreaterThanOrEqual(0);
        }
        expect(metrics.compliantSessionCount).toBeLessThanOrEqual(metrics.remindedSessionCount);
      }),
      { numRuns: 200 },
    );
  });

  it('records outside the window never change the metrics', () => {
    const outsideDecision = fc.record({
      hostSessionId: fc.constant('sX'),
      decidedAt: fc.integer({ min: 24 * 31, max: 24 * 400 }).map((h) => new Date(NOW.getTime() - h * 3600000).toISOString()),
      exprResult: fc.constantFrom(...EXPR_RESULTS),
      conclusion: fc.constantFrom(...CONCLUSIONS),
    });
    fc.assert(
      fc.property(inputArb, fc.array(outsideDecision, { minLength: 1, maxLength: 8 }), (input, noise) => {
        const clean = computePolicyMetrics({ ...input, now: NOW });
        const noisy = computePolicyMetrics({ ...input, decisions: [...input.decisions, ...noise], now: NOW });
        expect(noisy).toEqual(clean);
      }),
      { numRuns: 100 },
    );
  });

  it('shouldRefine fires exactly on the design thresholds and never during a challenger trial', () => {
    fc.assert(
      fc.property(
        fc.record({
          input: inputArb,
          budget: fc.double({ min: 0.05, max: 0.9, noNaN: true }),
          manualRequest: fc.boolean(),
          challengerActive: fc.boolean(),
        }),
        ({ input, budget, manualRequest, challengerActive }) => {
          const metrics = computePolicyMetrics({ ...input, now: NOW });
          const result = shouldRefine({ metrics, strictnessBudget: budget, manualRequest, challengerActive });

          const expectAppeal = metrics.appealRate !== null && metrics.appealRate > 0.3 && metrics.appealCount >= 5;
          const expectFp = metrics.falsePositiveCount >= 2;
          const expectMissed = metrics.missedCount >= 1;
          const expectTrigger = metrics.triggerRate !== null && metrics.triggerRate > budget;
          const anyExpected = expectAppeal || expectFp || expectMissed || expectTrigger || manualRequest;

          if (challengerActive) {
            expect(result.refine).toBe(false);
            expect(result.reasons).toEqual([]);
            expect(result.suppressedByChallenger).toBe(anyExpected);
          } else {
            expect(result.refine).toBe(anyExpected);
            expect(result.reasons.includes('appeal_rate')).toBe(expectAppeal);
            expect(result.reasons.includes('false_positives')).toBe(expectFp);
            expect(result.reasons.includes('missed')).toBe(expectMissed);
            expect(result.reasons.includes('trigger_rate')).toBe(expectTrigger);
            expect(result.reasons.includes('manual_request')).toBe(manualRequest);
            expect(result.suppressedByChallenger).toBe(false);
          }
        },
      ),
      { numRuns: 200 },
    );
  });
});
