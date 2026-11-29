/**
 * R1 budget clamp regression — one-shot startRun must never promise more
 * budget than the parent pipeline still has (2026-11-29 consent-reaudit R1).
 *
 * The defect: DiagRouterRunner / DiagDistillerRunner passed the full per-stage
 * `resolvedOptions.timeoutMs` to `runtimeAdapter.startRun` even when running
 * under a parent deadline, so a blocking one-shot invocation could overrun the
 * parent pipeline's remaining budget (measured: 600s spent with ~379s of
 * parent left). The fix clamps the request budget at the final write point:
 *
 *   timeoutMs: Math.min(this.resolvedOptions.timeoutMs, this.remainingParentBudgetMs())
 *
 * These tests exercise the REAL runner pipeline (lease → buildContext →
 * invokeRuntime → startRun) through the shared diag-runner harness:
 *   (a) runWithDeadline(parentTask, now + 200s) with stage timeoutMs 600s
 *       → the captured startRun timeoutMs is clamped to the parent remainder;
 *   (b) run(parentTask) with NO parent deadline
 *       → the captured startRun timeoutMs is the unclamped stage value
 *       (remainingParentBudgetMs() is Infinity when standalone).
 *
 * ERR entries considered:
 *   - rc-7 (loop state freshness): the clamp reads the LIVE remaining budget at
 *     the startRun call site, not a stale value captured at run start.
 */
import { describe, it, expect } from 'vitest';
import { createDiagRunnerHarness } from './__fixtures__/diag-runner-harness.js';
import type { DiagDistillerHarness, DiagRouterHarness } from './__fixtures__/diag-runner-harness.js';
import { DiagRouterRunner } from '../diag-router-runner.js';
import { DiagDistillerRunner } from '../diag-distiller-runner.js';

/** Stage budget intentionally LARGER than the parent deadline in case (a). */
const STAGE_TIMEOUT_MS = 600_000;
/** Parent remaining budget handed to runWithDeadline in case (a). */
const PARENT_REMAINING_MS = 200_000;
/**
 * The runner reaches startRun within milliseconds of the run call; anything
 * still above this floor proves the clamp tracked the PARENT remainder rather
 * than collapsing to some tiny poll interval.
 */
const CLAMP_FLOOR_MS = 150_000;

/** Monotonic-by-contract clock — same basis as BasePeerRunner's default clock. */
function monotonicNow(): number {
  const perf = (globalThis as { performance?: { now?: () => number } }).performance;
  return typeof perf?.now === 'function' ? perf.now() : Date.now();
}

function capturedStartRunTimeoutMs(harness: DiagRouterHarness | DiagDistillerHarness): unknown {
  const adapter = harness.deps._runtimeAdapter.startRun;
  if (!adapter) throw new Error('harness runtime adapter exposes no startRun mock');
  const [firstCall] = adapter.mock.calls;
  return firstCall?.[0]?.timeoutMs;
}

describe('R1 — diag runner startRun budget clamp', () => {
  describe('DiagRouterRunner (Stage C)', () => {
    it('(a) runWithDeadline clamps startRun timeoutMs to the remaining parent budget', async () => {
      const harness = createDiagRunnerHarness('router');
      const runner = new DiagRouterRunner(harness.deps, { ...harness.options, timeoutMs: STAGE_TIMEOUT_MS });

      const deadline = monotonicNow() + PARENT_REMAINING_MS;
      const result = await runner.runWithDeadline(harness.taskId, deadline);

      // The full real pipeline (lease → context → invoke → validate → commit)
      // must still succeed — the clamp narrows the request, not the pipeline.
      expect(result.status).toBe('succeeded');
      expect(harness.deps._runtimeAdapter.startRun).toHaveBeenCalledTimes(1);

      const timeoutMs = capturedStartRunTimeoutMs(harness);
      expect(typeof timeoutMs).toBe('number');
      // Clamp active: never more than the parent budget that remained.
      expect(timeoutMs as number).toBeLessThanOrEqual(PARENT_REMAINING_MS);
      // …and it tracked the live parent remainder, not some degenerate value.
      expect(timeoutMs as number).toBeGreaterThan(CLAMP_FLOOR_MS);
    });

    it('(b) standalone run() keeps the full stage timeoutMs (no parent deadline → Infinity)', async () => {
      const harness = createDiagRunnerHarness('router');
      const runner = new DiagRouterRunner(harness.deps, { ...harness.options, timeoutMs: STAGE_TIMEOUT_MS });

      const result = await runner.run(harness.taskId);

      expect(result.status).toBe('succeeded');
      expect(harness.deps._runtimeAdapter.startRun).toHaveBeenCalledTimes(1);
      expect(capturedStartRunTimeoutMs(harness)).toBe(STAGE_TIMEOUT_MS);
    });
  });

  describe('DiagDistillerRunner (Stage B)', () => {
    it('(a) runWithDeadline clamps startRun timeoutMs to the remaining parent budget', async () => {
      const harness = createDiagRunnerHarness('distiller');
      const runner = new DiagDistillerRunner(harness.deps, { ...harness.options, timeoutMs: STAGE_TIMEOUT_MS });

      const deadline = monotonicNow() + PARENT_REMAINING_MS;
      const result = await runner.runWithDeadline(harness.taskId, deadline);

      expect(result.status).toBe('succeeded');
      expect(harness.deps._runtimeAdapter.startRun).toHaveBeenCalledTimes(1);

      const timeoutMs = capturedStartRunTimeoutMs(harness);
      expect(typeof timeoutMs).toBe('number');
      expect(timeoutMs as number).toBeLessThanOrEqual(PARENT_REMAINING_MS);
      expect(timeoutMs as number).toBeGreaterThan(CLAMP_FLOOR_MS);
    });

    it('(b) standalone run() keeps the full stage timeoutMs (no parent deadline → Infinity)', async () => {
      const harness = createDiagRunnerHarness('distiller');
      const runner = new DiagDistillerRunner(harness.deps, { ...harness.options, timeoutMs: STAGE_TIMEOUT_MS });

      const result = await runner.run(harness.taskId);

      expect(result.status).toBe('succeeded');
      expect(harness.deps._runtimeAdapter.startRun).toHaveBeenCalledTimes(1);
      expect(capturedStartRunTimeoutMs(harness)).toBe(STAGE_TIMEOUT_MS);
    });
  });
});
