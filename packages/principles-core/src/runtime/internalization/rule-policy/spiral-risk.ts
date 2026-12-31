/**
 * Pure symbolic tool-failure spiral risk computation (SPEC-PD-SYMBOLIC-DECISION-LAYER-001 v0.2).
 *
 * Zero I/O, zero external dependencies, deterministic.
 * Implements the PySR complexity-7 phase-transition formula:
 *   spiralRiskScore = ln(1 + N_exec) * (failRate15 - 0.434) - safe
 * alongside the complexity-14 shadow comparison diagnostic score.
 */
import type { ActionKind } from './fact-catalog.js';

export const SPIRAL_RISK_DEFAULTS = {
  /** Sliding window size over executed (non-blocked) tool calls. */
  windowSize: 15,
  /** Short window size for failure acceleration (shadow V2 diagnostic). */
  shortWindowSize: 5,
  /** Minimum executed calls required before emitting a numeric spiralRiskScore. */
  minExecutedCalls: 3,
  /** PySR complexity-7 phase-transition failure-rate inflection point. */
  phaseTransitionRate: 0.434,
  /** Wall-clock idle gap (ms) that starts a fresh active segment (default 12h). */
  staleSessionGapMs: 12 * 60 * 60 * 1000,
  /** Default non-blocking remind threshold (positive risk zone above 43.4%). */
  defaultRemindThreshold: 0.0,
  /** Minimum executed calls between consecutive brake reminders in a session. */
  remindCooldownCalls: 5,
} as const;

export interface SpiralRiskConfig {
  readonly windowSize: number;
  readonly shortWindowSize: number;
  readonly minExecutedCalls: number;
  readonly phaseTransitionRate: number;
  readonly staleSessionGapMs: number;
  readonly defaultRemindThreshold: number;
  readonly remindCooldownCalls: number;
}

export interface SpiralRiskActivitySample {
  readonly outcome: string;
  readonly createdAt: string | number;
}

export interface SpiralRiskInput {
  /** Session tool call rows strictly before current call, newest first. */
  readonly truncated?: boolean;
  readonly rowsNewestFirst: readonly SpiralRiskActivitySample[];
  /** Canonical kind of the tool call currently being judged. */
  readonly currentActionKind: ActionKind;
  /** Current timestamp in epoch ms (used for 12h cross-day gap reset). */
  readonly nowMs?: number;
}

export interface SpiralRiskUnknown {
  readonly unknown: true;
  readonly reason: string;
}

export interface SpiralRiskDiagnostics {
  readonly executedCountInSegment: number;
  readonly windowCount: number;
  readonly windowFailures: number;
  readonly failRate5: number | null;
  readonly accel: number | null;
  readonly safeExempt: boolean;
  /** PySR complexity-14 shadow comparison score (diagnostic only, never gates). */
  readonly spiralRiskScoreV2: number | null;
}

export interface SpiralRiskResult {
  readonly failRate15: number | SpiralRiskUnknown;
  readonly spiralRiskScore: number | SpiralRiskUnknown;
  readonly diagnostics: SpiralRiskDiagnostics;
}

function parseTimestampMs(value: string | number): number | null {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function isExecutedOutcome(outcome: string): outcome is 'success' | 'failure' {
  return outcome === 'success' || outcome === 'failure';
}

function resolveSpiralRiskConfig(overrides?: Partial<SpiralRiskConfig>): SpiralRiskConfig {
  if (!overrides) return SPIRAL_RISK_DEFAULTS;
  return {
    windowSize: overrides.windowSize ?? SPIRAL_RISK_DEFAULTS.windowSize,
    shortWindowSize: overrides.shortWindowSize ?? SPIRAL_RISK_DEFAULTS.shortWindowSize,
    minExecutedCalls: overrides.minExecutedCalls ?? SPIRAL_RISK_DEFAULTS.minExecutedCalls,
    phaseTransitionRate: overrides.phaseTransitionRate ?? SPIRAL_RISK_DEFAULTS.phaseTransitionRate,
    staleSessionGapMs: overrides.staleSessionGapMs ?? SPIRAL_RISK_DEFAULTS.staleSessionGapMs,
    defaultRemindThreshold: overrides.defaultRemindThreshold ?? SPIRAL_RISK_DEFAULTS.defaultRemindThreshold,
    remindCooldownCalls: overrides.remindCooldownCalls ?? SPIRAL_RISK_DEFAULTS.remindCooldownCalls,
  };
}

/**
 * Compute `session.failRate15`, `session.spiralRiskScore`, and shadow diagnostics
 * from authoritative newest-first session tool-call activity rows.
 */
export function computeSessionSpiralRisk(
  input: SpiralRiskInput,
  config?: Partial<SpiralRiskConfig>,
): SpiralRiskResult {
  const cfg = resolveSpiralRiskConfig(config);
  const safeExempt = input.currentActionKind === 'read' || input.currentActionKind === 'search';
  const safeNumeric = safeExempt ? 1 : 0;
  const anchorMs = typeof input.nowMs === 'number' && Number.isFinite(input.nowMs) ? input.nowMs : null;

  const activeSegment: ('success' | 'failure')[] = [];
  let newerTimestampMs: number | null = anchorMs;

  let completeSegment = !input.truncated;
  for (const row of input.rowsNewestFirst) {
    if (!isExecutedOutcome(row.outcome)) continue;
    const rowMs = parseTimestampMs(row.createdAt);
    if (rowMs !== null && newerTimestampMs !== null) {
      const gapMs = newerTimestampMs - rowMs;
      if (gapMs > cfg.staleSessionGapMs) {
        completeSegment = true;
        break;
      }
    }
    activeSegment.push(row.outcome);
    if (rowMs !== null) {
      newerTimestampMs = rowMs;
    }
  }

  const executedCount = activeSegment.length;
  if (executedCount === 0) {
    return {
      failRate15: { unknown: true, reason: completeSegment ? 'no_tool_calls_in_session' : 'scan_limit_reached' },
      spiralRiskScore: { unknown: true, reason: completeSegment ? 'no_tool_calls_in_session' : 'scan_limit_reached' },
      diagnostics: {
        executedCountInSegment: 0,
        windowCount: 0,
        windowFailures: 0,
        failRate5: null,
        accel: null,
        safeExempt,
        spiralRiskScoreV2: null,
      },
    };
  }

  const windowCount = Math.min(cfg.windowSize, executedCount);
  let windowFailures = 0;
  for (let i = 0; i < windowCount; i += 1) {
    if (activeSegment[i] === 'failure') windowFailures += 1;
  }
  const failRate15 = windowFailures / windowCount;

  let failRate5: number | null = null;
  let accel: number | null = null;
  let spiralRiskScoreV2: number | null = null;
  const depth = Math.log(1 + executedCount);

  if (executedCount >= cfg.shortWindowSize) {
    let shortFailures = 0;
    for (let i = 0; i < cfg.shortWindowSize; i += 1) {
      if (activeSegment[i] === 'failure') shortFailures += 1;
    }
    failRate5 = shortFailures / cfg.shortWindowSize;
    accel = failRate5 - failRate15;
    spiralRiskScoreV2 = (3 * failRate15 + accel - 1.433) * (safeNumeric + Math.log(Math.max(1, depth)));
  }

  if (!completeSegment || executedCount < cfg.minExecutedCalls) {
    return {
      failRate15: !completeSegment && windowCount < cfg.windowSize ? { unknown: true, reason: 'scan_limit_reached' } : failRate15,
      spiralRiskScore: { unknown: true, reason: completeSegment ? 'insufficient_tool_history' : 'scan_limit_reached' },
      diagnostics: {
        executedCountInSegment: executedCount,
        windowCount,
        windowFailures,
        failRate5,
        accel,
        safeExempt,
        spiralRiskScoreV2: completeSegment ? spiralRiskScoreV2 : null,
      },
    };
  }

  const spiralRiskScore = depth * (failRate15 - cfg.phaseTransitionRate) - safeNumeric;
  return {
    failRate15,
    spiralRiskScore,
    diagnostics: {
      executedCountInSegment: executedCount,
      windowCount,
      windowFailures,
      failRate5,
      accel,
      safeExempt,
      spiralRiskScoreV2,
    },
  };
}
