/**
 * PRI-1319 (SPEC v1.1 §8.1/AC-07) — Stage A/B model input auditability.
 *
 * Before this change only Stage C persisted its model input (runs.input_payload);
 * the audit could not quote Stage A/B inputs verbatim. Both stage runners now
 * expose the exact prompt message through getInvocationInputPayload, so
 * BasePeerRunner lands it on the run row. These tests prove the actual
 * persisted VALUE (not a source string): updateRun is called with the real
 * prompt message containing the pain material.
 */
import type { vi } from 'vitest';
import { describe, expect, it } from 'vitest';
import {
  createDiagRunnerHarness,
  DISTILLER_TASK_ID,
  ROOTCAUSE_TASK_ID,
} from './__fixtures__/diag-runner-harness.js';

type MockFn = ReturnType<typeof vi.fn>;

describe('Stage A/B input payload persistence (PRI-1319)', () => {
  it('Stage A persists the exact prompt message to the run row', async () => {
    const h = createDiagRunnerHarness('rootcause');
    const {updateRun} = (h.deps._stateManager.runStore as { updateRun: MockFn });

    const result = await h.runner.run(ROOTCAUSE_TASK_ID);
    expect(result.status).toBe('succeeded');

    const persistCalls = updateRun.mock.calls.filter(
      (call: readonly unknown[]) => {
        const patch = call[1] as { inputPayload?: string } | undefined;
        return typeof patch?.inputPayload === 'string';
      },
    );
    expect(persistCalls.length).toBeGreaterThanOrEqual(1);
    const persistedMessage = (persistCalls[0]?.[1] as { inputPayload: string }).inputPayload;
    // The persisted input IS the model prompt: it carries the pain material
    // (the harness pain signal's verbatim reason) — hashable, quotable.
    expect(persistedMessage.length).toBeGreaterThan(200);
    expect(persistedMessage).toContain('painSignal');
    expect(persistedMessage).toContain('test reason');
  });

  it('Stage B persists the exact prompt message to the run row', async () => {
    const h = createDiagRunnerHarness('distiller');
    const {updateRun} = (h.deps._stateManager.runStore as { updateRun: MockFn });

    const result = await h.runner.run(DISTILLER_TASK_ID);
    expect(result.status).toBe('succeeded');

    const persistCalls = updateRun.mock.calls.filter(
      (call: readonly unknown[]) => {
        const patch = call[1] as { inputPayload?: string } | undefined;
        return typeof patch?.inputPayload === 'string';
      },
    );
    expect(persistCalls.length).toBeGreaterThanOrEqual(1);
    const persistedMessage = (persistCalls[0]?.[1] as { inputPayload: string }).inputPayload;
    expect(persistedMessage.length).toBeGreaterThan(200);
    expect(persistedMessage).toContain('rootCause');
  });
});
