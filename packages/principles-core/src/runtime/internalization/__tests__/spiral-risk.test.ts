import { describe, expect, it } from 'vitest';
import {
  FACT_CATALOG,
  FACT_CATALOG_VERSION,
  isFactId,
} from '../rule-policy/fact-catalog.js';
import {
  SPIRAL_RISK_DEFAULTS,
  computeSessionSpiralRisk,
  type SpiralRiskActivitySample,
} from '../rule-policy/spiral-risk.js';

function makeRows(
  outcomesNewestFirst: readonly string[],
  baseMs = Date.UTC(2026, 11, 30, 12, 0, 0),
  stepMs = 10_000,
): SpiralRiskActivitySample[] {
  return outcomesNewestFirst.map((outcome, index) => ({
    outcome,
    createdAt: new Date(baseMs - (index + 1) * stepMs).toISOString(),
  }));
}

describe('FACT_CATALOG v4 spiral risk facts', () => {
  it('registers session.failRate15 and session.spiralRiskScore at catalog version 4', () => {
    expect(FACT_CATALOG_VERSION).toBe(4);
    expect(isFactId('session.failRate15')).toBe(true);
    expect(isFactId('session.spiralRiskScore')).toBe(true);
    expect(FACT_CATALOG['session.failRate15'].type).toBe('number');
    expect(FACT_CATALOG['session.spiralRiskScore'].type).toBe('number');
    expect(FACT_CATALOG['session.spiralRiskScore'].numericBound).toBeUndefined();
  });
});

describe('computeSessionSpiralRisk', () => {
  const nowMs = Date.UTC(2026, 11, 30, 12, 0, 0);

  it('returns unknown when there are no executed tool calls (ignoring blocked/unknown)', () => {
    const result = computeSessionSpiralRisk({
      rowsNewestFirst: makeRows(['blocked', 'unknown'], nowMs),
      currentActionKind: 'execute',
      nowMs,
    });
    expect(result.failRate15).toEqual({ unknown: true, reason: 'no_tool_calls_in_session' });
    expect(result.spiralRiskScore).toEqual({ unknown: true, reason: 'no_tool_calls_in_session' });
    expect(result.diagnostics.executedCountInSegment).toBe(0);
  });

  it('returns unknown for a truncated incomplete segment without inventing a rate or one-sided bound', () => {
    const sample = (count: number) => computeSessionSpiralRisk({
      rowsNewestFirst: makeRows(Array(count).fill('failure'), nowMs), currentActionKind: 'execute', nowMs, truncated: true,
    });
    expect(sample(3).failRate15).toEqual({ unknown: true, reason: 'scan_limit_reached' });
    expect(sample(15).failRate15).toBe(1);
    expect(sample(15).spiralRiskScore).toEqual({ unknown: true, reason: 'scan_limit_reached' });
    const isolated = computeSessionSpiralRisk({
      rowsNewestFirst: [...makeRows(['failure','failure','failure'], nowMs), { createdAt: nowMs-86_400_000, outcome: 'failure' }],
      currentActionKind: 'execute', nowMs, truncated: true,
    });
    expect(typeof isolated.spiralRiskScore).toBe('number');
  });

  it('enforces cold-start guard (< 3 executed calls) on spiralRiskScore while reporting failRate15', () => {
    const result = computeSessionSpiralRisk({
      rowsNewestFirst: makeRows(['failure', 'failure'], nowMs),
      currentActionKind: 'execute',
      nowMs,
    });
    expect(result.failRate15).toBe(1);
    expect(result.spiralRiskScore).toEqual({ unknown: true, reason: 'insufficient_tool_history' });
  });

  it('exhibits the 43.4% phase transition and exempts read/search tools', () => {
    // 6/15 = 0.40 < 0.434 -> stable zone (< 0)
    const below = computeSessionSpiralRisk({
      rowsNewestFirst: makeRows([
        ...Array(6).fill('failure'),
        ...Array(9).fill('success'),
      ], nowMs),
      currentActionKind: 'execute',
      nowMs,
    });
    expect(below.failRate15).toBeCloseTo(6 / 15, 6);
    expect(typeof below.spiralRiskScore).toBe('number');
    expect(below.spiralRiskScore as number).toBeLessThan(0);

    // 7/15 = 0.4667 > 0.434 -> positive risk zone for execute
    const aboveExecute = computeSessionSpiralRisk({
      rowsNewestFirst: makeRows([
        ...Array(7).fill('failure'),
        ...Array(8).fill('success'),
      ], nowMs),
      currentActionKind: 'execute',
      nowMs,
    });
    const expectedScore = Math.log(16) * (7 / 15 - SPIRAL_RISK_DEFAULTS.phaseTransitionRate);
    expect(aboveExecute.failRate15).toBeCloseTo(7 / 15, 6);
    expect(aboveExecute.spiralRiskScore as number).toBeCloseTo(expectedScore, 6);
    expect(aboveExecute.spiralRiskScore as number).toBeGreaterThan(0);
    expect(aboveExecute.diagnostics.spiralRiskScoreV2).not.toBeNull();

    // Same failure history, but next tool is read or search -> safe exemption (-1) keeps score < 0
    for (const safeKind of ['read', 'search'] as const) {
      const safeResult = computeSessionSpiralRisk({
        rowsNewestFirst: makeRows([
          ...Array(7).fill('failure'),
          ...Array(8).fill('success'),
        ], nowMs),
        currentActionKind: safeKind,
        nowMs,
      });
      expect(safeResult.diagnostics.safeExempt).toBe(true);
      expect(safeResult.spiralRiskScore as number).toBeLessThan(0);
    }
  });

  it('naturally exits the high-risk zone after consecutive successes push failures out of the 15-call window', () => {
    // 9 recent successes followed by 7 older failures -> newest 15 has 6 failures (6/15 = 0.40 < 0.434)
    const recovered = computeSessionSpiralRisk({
      rowsNewestFirst: makeRows([
        ...Array(9).fill('success'),
        ...Array(7).fill('failure'),
      ], nowMs),
      currentActionKind: 'execute',
      nowMs,
    });
    expect(recovered.failRate15).toBeCloseTo(6 / 15, 6);
    expect(recovered.spiralRiskScore as number).toBeLessThan(0);
  });

  it('resets the active window across a 12-hour cross-day wall-clock gap', () => {
    const fourteenHoursAgo = nowMs - 14 * 60 * 60 * 1000;
    // Today: 3 successes; Yesterday (14h ago): 10 consecutive failures
    const rows: SpiralRiskActivitySample[] = [
      { outcome: 'success', createdAt: new Date(nowMs - 10_000).toISOString() },
      { outcome: 'success', createdAt: new Date(nowMs - 20_000).toISOString() },
      { outcome: 'success', createdAt: new Date(nowMs - 30_000).toISOString() },
      ...Array.from({ length: 10 }, (_, idx) => ({
        outcome: 'failure',
        createdAt: new Date(fourteenHoursAgo - idx * 10_000).toISOString(),
      })),
    ];
    const result = computeSessionSpiralRisk({
      rowsNewestFirst: rows,
      currentActionKind: 'execute',
      nowMs,
    });
    expect(result.diagnostics.executedCountInSegment).toBe(3);
    expect(result.failRate15).toBe(0);
    expect(result.spiralRiskScore as number).toBeLessThan(0);
  });
});
