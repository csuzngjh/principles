import { expect, it, vi } from 'vitest';
import type { PeerRunnerDeps } from '../../runner/peer-runner-types.js';
import type { PhilosopherValidator } from '../../internalization/philosopher-output.js';
import type { PhilosopherRunner } from '../../internalization/philosopher-runner.js';
import type { ScribeRunner } from '../../internalization/scribe-runner.js';
import type { EvaluatorRunner } from '../../internalization/evaluator-runner.js';

/** Run through the real lease, validation and commit path, not a helper in isolation. */
export function checkValidatorCategory(
  taskId: string,
  setup: (validator: PhilosopherValidator) => Promise<{
    runner: PhilosopherRunner | ScribeRunner | EvaluatorRunner;
    deps: PeerRunnerDeps;
  }>,
): void {
  it.each([
    { category: 'not_a_real_category', valid: true, rejected: true },
    { category: '', valid: true, rejected: true },
    { category: 'invalid_without_errors', valid: true, rejected: true, empty: true },
    { category: null, valid: true, rejected: false },
    { category: undefined, valid: true, rejected: false },
    { category: 'input_invalid', valid: true, rejected: false },
    { category: 'input_invalid', valid: false, rejected: false },
  ])('validator returns valid=$valid with errorCategory=$category', async ({ category, valid, rejected, empty }) => {
    const errors = Object.freeze(empty ? [] : ['second', 'first', 'second']);
    // A runtime dependency can return null even though the static contract omits it.
    const validate = vi.fn().mockResolvedValue({ valid, errors, errorCategory: category });
    const { runner, deps } = await setup({ validate });
    const validation = vi.spyOn(runner, 'validateOutput');
    const succeed = vi.spyOn(runner, 'succeedTask');
    const create = vi.spyOn(deps.artifactStore, 'createArtifact');
    const upsert = vi.spyOn(deps.artifactStore, 'upsertArtifact');

    const result = await runner.run(taskId);
    expect(validate).toHaveBeenCalledTimes(1);
    expect(validation).toHaveBeenCalledTimes(1);
    const normalized = await validation.mock.results[0]?.value;
    const expectedErrors = rejected ? [...errors, `invalid errorCategory: ${category}`] : errors;
    const expectedCategory = rejected ? 'output_invalid' : category ?? undefined;
    expect(normalized).toStrictEqual({ valid: valid && !rejected, errors: expectedErrors, errorCategory: expectedCategory });
    if (!rejected) expect(normalized?.errors).toBe(errors);

    if (valid && !rejected) {
      expect(result.status).toBe('succeeded');
      expect(deps.stateManager.markTaskSucceeded).toHaveBeenCalledTimes(1);
      return;
    }
    expect(result.status).toBe('failed');
    expect(result.errorCategory).toBe(expectedCategory);
    const prefix = rejected ? 'Max attempts exceeded: ' : '';
    if (rejected) expect(result.terminalReason).toBe('max_attempts_exceeded');
    expect(result.failureReason).toBe(`${prefix}Validation failed: ${expectedErrors.join('; ')}`);
    expect(succeed).not.toHaveBeenCalled();
    expect(deps.stateManager.markTaskSucceeded).not.toHaveBeenCalled();
    expect((deps.stateManager as unknown as { updateRunOutput: ReturnType<typeof vi.fn> }).updateRunOutput).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
    expect(upsert).not.toHaveBeenCalled();
    expect(await deps.artifactStore.listBySourceTaskId(taskId)).toHaveLength(0);
  });
}
