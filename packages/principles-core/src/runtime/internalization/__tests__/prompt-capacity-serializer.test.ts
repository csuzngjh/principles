/**
 * pipeline-prompt-capacity task 1.2 (red regression): the prompt serializer's
 * absolute limit is a runaway ceiling (200,000), not the old 50,000 cap, and
 * exceeding it is a structured PERMANENT failure (`input_invalid`), not a bare
 * RangeError that the runner classifies as retryable `execution_failed`.
 *
 * Incident: evaluator task 225dbc27 failed because the assembled prompt was
 * between 50,000 and the model window; the plain RangeError carried no details.
 *
 * Validates: Requirements 1.2, 1.3 (Property 2 shape, as examples).
 */
import { describe, it, expect } from 'vitest';
import { PDRuntimeError } from '../../error-categories.js';
import { PROMPT_RUNAWAY_CEILING_CHARS, serializePromptInput } from '../prompt-serializer.js';

function blobOfSerializedLength(total: number): { blob: string } {
  const overhead = JSON.stringify({ blob: '' }).length;
  return { blob: 'x'.repeat(total - overhead) };
}

describe('serializePromptInput — runaway ceiling (pipeline-prompt-capacity)', () => {
  it('exposes the 200,000 character runaway ceiling', () => {
    expect(PROMPT_RUNAWAY_CEILING_CHARS).toBe(200_000);
  });

  it('returns a 60,000 character value unchanged (above the old 50k cap, below the ceiling)', () => {
    const value = blobOfSerializedLength(60_000);
    const out = serializePromptInput(value);
    expect(out).toBe(JSON.stringify(value));
    expect(out.length).toBe(60_000);
  });

  it('throws a structured input_invalid PDRuntimeError above the ceiling', () => {
    const value = blobOfSerializedLength(200_001);
    const actual = JSON.stringify(value).length;
    expect(actual).toBe(200_001);

    let thrown: unknown;
    try {
      serializePromptInput(value);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(PDRuntimeError);
    const error = thrown as PDRuntimeError;
    expect(error.category).toBe('input_invalid');
    expect(error.details).toMatchObject({
      finalFailureReason: 'prompt_too_large',
      actualChars: actual,
      limitChars: 200_000,
      capSource: 'runaway_ceiling',
    });
    expect(typeof error.details?.nextAction).toBe('string');
    expect((error.details?.nextAction as string).length).toBeGreaterThan(0);
  });

  it('accepts a value of exactly 200,000 characters (boundary is exclusive of the limit)', () => {
    const value = blobOfSerializedLength(200_000);
    expect(serializePromptInput(value).length).toBe(200_000);
  });
});
