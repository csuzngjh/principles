/**
 * Serializer overflow (pipeline-prompt-capacity design.md Correctness Property 2,
 * validates Requirement 1.2).
 *
 * Property 2: for every JSON-compatible value whose NATIVE `JSON.stringify`
 * length exceeds PROMPT_RUNAWAY_CEILING_CHARS, `serializePromptInput` throws a
 * structured PDRuntimeError('input_invalid') carrying prompt_too_large details
 * (actualChars = native serialized length, not raw content length), and
 * `input_invalid` is in the evaluator runner's permanent-category set, so the
 * failure is never retried. Values are padded with characters that JSON-escape
 * (quotes, backslashes, control chars) so native length differs from content
 * length.
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { PDRuntimeError } from '../../error-categories.js';
import { EvaluatorRunner } from '../evaluator-runner.js';
import type { EvaluatorRunnerDeps } from '../evaluator-runner.js';
import { PROMPT_RUNAWAY_CEILING_CHARS, serializePromptInput } from '../prompt-serializer.js';

const NUM_RUNS = 150;

const nativeLength = (value: unknown): number => JSON.stringify(value).length;

/** Chunks that change length when JSON-escaped, plus CJK / astral content. */
const padChunk = fc.oneof(
  fc.constantFrom(
    '"',
    '\\',
    '"\\"\\',
    '\n\t\r',
    '\u0000\u001f\u0008',
    '中文测试，日本語、한국어',
    '\ud83d\ude00',
    '\ud800',
    '\u2028\u2029',
    'plain',
  ),
  fc.string({ minLength: 1, maxLength: 12, unit: 'binary' }),
);

const smallString = fc.string({ maxLength: 20, unit: 'binary' });

/** A value factory with one padding leaf; `pad` is what the size fill writes into it. */
type Builder = (pad: string) => unknown;

const builder: fc.Arbitrary<Builder> = fc.oneof(
  // big string
  fc.constant<Builder>((pad) => pad),
  // wide array of small strings plus the padding element
  fc
    .array(smallString, { maxLength: 3_000 })
    .map<Builder>((items) => (pad) => [...items, pad]),
  // deep-but-wide object
  fc
    .tuple(fc.integer({ min: 1, max: 8 }), fc.array(fc.tuple(smallString, smallString), { maxLength: 40 }))
    .map<Builder>(([depth, entries]) => (pad) => {
      const level = (): Record<string, unknown> => {
        const o: Record<string, unknown> = {};
        for (const [k, v] of entries) o[k] = v;
        return o;
      };
      let node: Record<string, unknown> = { pad };
      for (let i = 0; i < depth; i += 1) {
        const wrapper = level();
        wrapper[`nest${i}`] = node;
        node = wrapper;
      }
      return node;
    }),
  // array of arrays of small strings
  fc
    .array(fc.array(smallString, { maxLength: 20 }), { maxLength: 150 })
    .map<Builder>((rows) => (pad) => ({ rows, pad })),
);

const overflowValue = fc
  .tuple(builder, padChunk, fc.integer({ min: 1, max: 300_000 }))
  .map(([build, chunk, margin]) => {
    const target = PROMPT_RUNAWAY_CEILING_CHARS + margin;
    const baseLen = nativeLength(build(''));
    const escapedChunkLen = nativeLength(chunk) - 2;
    const deficit = Math.max(target - baseLen, 0);
    let pad = chunk.repeat(Math.floor(deficit / escapedChunkLen));
    const filled = nativeLength(build(pad));
    if (filled < target) pad += 'x'.repeat(target - filled);
    return build(pad);
  });

function capture(value: unknown): { returned: string | undefined; error: unknown } {
  let returned: string | undefined;
  let error: unknown;
  try {
    returned = serializePromptInput(value);
  } catch (err) {
    error = err;
  }
  return { returned, error };
}

function evaluatorPermanentCategories(): ReadonlySet<string> {
  // The constructor only stores deps; permanentErrorCategories is a pure getter,
  // so an empty deps object is enough to read the production set.
  const runner = new EvaluatorRunner({} as unknown as EvaluatorRunnerDeps, {
    owner: 'test',
    runtimeKind: 'evaluator',
    pollIntervalMs: 10,
    timeoutMs: 1000,
  });
  return runner.permanentErrorCategories;
}

describe('Feature: pipeline-prompt-capacity, Property 2: 超过绝对值必然以结构化永久失败终止', () => {
  it('the evaluator runner classifies input_invalid as a permanent category', () => {
    expect(evaluatorPermanentCategories().has('input_invalid')).toBe(true);
  });

  it('throws a structured, permanent prompt_too_large PDRuntimeError for any value above the ceiling', () => {
    const permanent = evaluatorPermanentCategories();
    fc.assert(
      fc.property(overflowValue, (value) => {
        const native = nativeLength(value);
        expect(native).toBeGreaterThan(PROMPT_RUNAWAY_CEILING_CHARS);

        const first = capture(value);
        expect(first.returned).toBeUndefined(); // no partial output
        expect(first.error).toBeInstanceOf(PDRuntimeError);
        const err = first.error as PDRuntimeError;
        expect(err.category).toBe('input_invalid');
        expect(permanent.has(err.category)).toBe(true);
        expect(err.message).toContain(String(PROMPT_RUNAWAY_CEILING_CHARS));

        const { details } = err;
        expect(details).toBeDefined();
        expect(details?.finalFailureReason).toBe('prompt_too_large');
        expect(details?.actualChars).toBe(native);
        expect(details?.actualChars as number).toBeGreaterThan(PROMPT_RUNAWAY_CEILING_CHARS);
        expect(details?.limitChars).toBe(PROMPT_RUNAWAY_CEILING_CHARS);
        expect(details?.capSource).toBe('runaway_ceiling');
        expect(typeof details?.nextAction === 'string' && details.nextAction.length > 0).toBe(true);

        // determinism: same value, identical failure
        const second = capture(value);
        expect(second.returned).toBeUndefined();
        expect(second.error).toBeInstanceOf(PDRuntimeError);
        expect((second.error as PDRuntimeError).category).toBe(err.category);
        expect((second.error as PDRuntimeError).message).toBe(err.message);
        expect((second.error as PDRuntimeError).details).toEqual(details);
      }),
      { numRuns: NUM_RUNS },
    );
  });
});
