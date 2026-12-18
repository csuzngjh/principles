/**
 * pipeline-prompt-capacity task 2.2: property test for the effective prompt cap
 * resolver (design D1).
 *
 * Feature: pipeline-prompt-capacity, Property 3: 有效上限的解析不变量
 *
 * **Validates: Requirements 2.1, 2.3, 2.5**
 */
import { describe, it, expect } from 'vitest';
import fc from 'fast-check';
import { estimateTextTokens } from '@earendil-works/pi-ai/utils/estimate';
import {
  CHARS_PER_ESTIMATED_TOKEN,
  resolveContextBudget,
  resolveEffectivePromptCap,
} from '../context-budget.js';
import { PROMPT_RUNAWAY_CEILING_CHARS } from '../../internalization/prompt-serializer.js';
import type { RuntimeModelInfo } from '../../runtime-protocol.js';

const NUM_RUNS = 200;
const MAX_SYSTEM_CHARS = 200_000;

type WindowValue = number | null | undefined;

const invalidWindow = fc.constantFrom<WindowValue>(
  undefined,
  null,
  0,
  -0,
  -1,
  -4096,
  -1e9,
  Number.NaN,
  Number.POSITIVE_INFINITY,
  Number.NEGATIVE_INFINITY,
);
const validWindow = fc.oneof(fc.integer({ min: 1, max: 2_000 }), fc.integer({ min: 1_000, max: 2_000_000 }));
const anyWindow: fc.Arbitrary<WindowValue> = fc.oneof(invalidWindow, validWindow);

type OutputMode =
  | { kind: 'absent' }
  | { kind: 'zero' }
  | { kind: 'geWindow'; extra: number }
  | { kind: 'typical'; value: number };
const outputMode: fc.Arbitrary<OutputMode> = fc.oneof(
  fc.constant<OutputMode>({ kind: 'absent' }),
  fc.constant<OutputMode>({ kind: 'zero' }),
  fc.record({ kind: fc.constant('geWindow' as const), extra: fc.integer({ min: 0, max: 100_000 }) }),
  fc.record({ kind: fc.constant('typical' as const), value: fc.integer({ min: 1, max: 65_536 }) }),
);
const systemLength = fc.integer({ min: 0, max: MAX_SYSTEM_CHARS });


/**
 * Windows chosen so the window-derived allowance lands on (or within a few
 * tokens of) the runaway ceiling, which random windows almost never hit. This
 * exercises the windowChars === ceiling tie that decides capSource.
 */
const TIE_INPUT_TOKENS = Math.ceil(PROMPT_RUNAWAY_CEILING_CHARS / CHARS_PER_ESTIMATED_TOKEN);
const boundaryCase: fc.Arbitrary<[{ w: WindowValue; m: OutputMode } | undefined, number]> = fc
  .tuple(systemLength, fc.integer({ min: 0, max: 65_536 }), fc.integer({ min: -400, max: 400 }))
  .map(([sysLen, reserve, offset]) => {
    const sysTokens = estimateTextTokens('x'.repeat(sysLen));
    const window = Math.max(1, Math.ceil((TIE_INPUT_TOKENS + sysTokens) / 0.9) + reserve + offset);
    const m: OutputMode = reserve === 0 ? { kind: 'absent' } : { kind: 'typical', value: reserve };
    return [{ w: window, m }, sysLen];
  });

function maxOutputFor(mode: OutputMode, window: WindowValue): number | undefined {
  const base = typeof window === 'number' && Number.isFinite(window) && window > 0 ? window : 0;
  switch (mode.kind) {
    case 'absent':
      return undefined;
    case 'zero':
      return 0;
    case 'geWindow':
      return base + mode.extra;
    case 'typical':
      return mode.value;
  }
}

function modelInfo(window: WindowValue, maxOutput: number | undefined): RuntimeModelInfo {
  const info: Record<string, unknown> = { provider: 'p', model: 'm' };
  if (window !== undefined) info.contextWindowTokens = window;
  if (maxOutput !== undefined) info.maxOutputTokens = maxOutput;
  return info as unknown as RuntimeModelInfo;
}

describe('resolveEffectivePromptCap property (pipeline-prompt-capacity)', () => {
  it('Feature: pipeline-prompt-capacity, Property 3: 有效上限的解析不变量', () => {
    fc.assert(
      fc.property(
        fc.oneof(
          fc.tuple(fc.option(anyWindow.chain((w) => outputMode.map((m) => ({ w, m }))), { nil: undefined }), systemLength),
          boundaryCase,
        ),
        ([spec, sysLen]) => {
          const sys = 'x'.repeat(sysLen);
          const info = spec === undefined ? null : modelInfo(spec.w, maxOutputFor(spec.m, spec.w));
          const result = resolveEffectivePromptCap(info, sys);

          // 1. integer in [0, ceiling]
          expect(Number.isInteger(result.capChars)).toBe(true);
          expect(result.capChars).toBeGreaterThanOrEqual(0);
          expect(result.capChars).toBeLessThanOrEqual(PROMPT_RUNAWAY_CEILING_CHARS);

          const window = spec?.w;
          const hasWindow = typeof window === 'number' && Number.isFinite(window) && window > 0;
          if (spec === undefined || !hasWindow) {
            // 3. no positive finite window
            expect(result).toEqual({
              capChars: PROMPT_RUNAWAY_CEILING_CHARS,
              capSource: 'runaway_ceiling',
              contextWindowTokens: null,
            });
            return;
          }

          // 2. positive finite window: independent reference model
          const maxOut = maxOutputFor(spec.m, window) ?? 0;
          const { budgetTokens } = resolveContextBudget(window, maxOut);
          const inputTokens = budgetTokens - estimateTextTokens(sys);
          const windowChars = Math.floor(inputTokens * CHARS_PER_ESTIMATED_TOKEN);
          const expectedCap = Math.min(PROMPT_RUNAWAY_CEILING_CHARS, Math.max(0, windowChars));
          const expectedSource =
            windowChars < PROMPT_RUNAWAY_CEILING_CHARS || inputTokens <= 0 ? 'model_window' : 'runaway_ceiling';
          expect(result.capChars).toBe(expectedCap);
          expect(result.capSource).toBe(expectedSource);
          expect(result.contextWindowTokens).toBe(window);
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });

  it('Property 3: cap is monotonic non-decreasing in the context window (all else equal)', () => {
    fc.assert(
      fc.property(
        fc.tuple(validWindow, validWindow),
        outputMode,
        systemLength,
        ([a, b], mode, sysLen) => {
          const [w1, w2] = a <= b ? [a, b] : [b, a];
          const sys = 'x'.repeat(sysLen);
          // Same absolute reservation for both windows.
          const maxOut = maxOutputFor(mode, w1);
          const c1 = resolveEffectivePromptCap(modelInfo(w1, maxOut), sys).capChars;
          const c2 = resolveEffectivePromptCap(modelInfo(w2, maxOut), sys).capChars;
          expect(c1).toBeLessThanOrEqual(c2);
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });

  it('Property 3: a longer system prompt never increases the cap', () => {
    fc.assert(
      fc.property(
        validWindow,
        outputMode,
        fc.tuple(systemLength, systemLength),
        (w, mode, [a, b]) => {
          const [short, long] = a <= b ? [a, b] : [b, a];
          const info = modelInfo(w, maxOutputFor(mode, w));
          const capShort = resolveEffectivePromptCap(info, 'x'.repeat(short)).capChars;
          const capLong = resolveEffectivePromptCap(info, 'x'.repeat(long)).capChars;
          expect(capLong).toBeLessThanOrEqual(capShort);
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });
});
