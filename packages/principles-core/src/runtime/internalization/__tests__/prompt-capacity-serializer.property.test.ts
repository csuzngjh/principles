/**
 * Serializer in-range parity (pipeline-prompt-capacity design.md Correctness
 * Property 1, validates Requirement 1.3).
 *
 * Property 1: for every acyclic JSON-compatible value whose native
 * `JSON.stringify(value)` is at most PROMPT_RUNAWAY_CEILING_CHARS long,
 * `serializePromptInput(value)` returns exactly the native string. Values that
 * native stringify cannot represent (`undefined`, top-level functions) map to
 * the documented 'null'. The three known deviations from native semantics
 * (bigint, true cycle, repeated reference) are covered as examples below.
 *
 * Boundary generators place payloads at the former 50,000-character cap and
 * around the 200,000 ceiling, including exactly 200,000 characters.
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { PROMPT_RUNAWAY_CEILING_CHARS, serializePromptInput } from '../prompt-serializer.js';

const NUM_RUNS = 200;
const OLD_CAP = 50_000;

const specialStrings = fc.constantFrom(
  '',
  '\u200b\u200d\u2060\ufeff',
  '\ud83d\ude00', // paired surrogate (emoji)
  '\ud800', // lone high surrogate
  '\udc00', // lone low surrogate
  '中文测试，日本語、한국어',
  '"quoted" \\ back\\slash \n\t\u0000\u001f',
);

const jsonString = fc.oneof(fc.string({ unit: 'binary' }), specialStrings);

const jsonNumber = fc.oneof(
  fc.double({ noNaN: true, noDefaultInfinity: true }),
  fc.constantFrom(-0, 0, Number.MAX_VALUE, -Number.MAX_VALUE, Number.MIN_VALUE, Number.MAX_SAFE_INTEGER, 1e21, 1e-7),
);

const { value: jsonValue } = fc.letrec<{ value: unknown; array: unknown; object: unknown }>((tie) => ({
  value: fc.oneof(
    { depthSize: 'small', withCrossShrink: true },
    fc.constant(null),
    fc.boolean(),
    jsonNumber,
    jsonString,
    tie('array'),
    tie('object'),
  ),
  array: fc.array(tie('value'), { maxLength: 6 }),
  object: fc.dictionary(jsonString, tie('value'), { maxKeys: 6 }),
}));

/** `{"p":"aaa…"}` is n + 8 characters for an ASCII payload of n characters. */
function objectOfLength(totalChars: number): { p: string } {
  return { p: 'a'.repeat(totalChars - 8) };
}

/** `["aaa…"]` is n + 4 characters. */
function arrayOfLength(totalChars: number): string[] {
  return ['a'.repeat(totalChars - 4)];
}

const boundaryLengths = fc.oneof(
  fc.integer({ min: OLD_CAP - 1_000, max: OLD_CAP + 1_000 }),
  fc.integer({ min: 190_000, max: PROMPT_RUNAWAY_CEILING_CHARS }),
  fc.constantFrom(
    OLD_CAP - 1,
    OLD_CAP,
    OLD_CAP + 1,
    PROMPT_RUNAWAY_CEILING_CHARS - 1,
    PROMPT_RUNAWAY_CEILING_CHARS,
  ),
);

const boundaryValue = fc.tuple(boundaryLengths, fc.boolean()).map(([len, asArray]) =>
  asArray ? arrayOfLength(len) : objectOfLength(len),
);

/** Many small elements whose total lands near the old cap and the ceiling. */
const paddedArray = fc
  .tuple(fc.constantFrom(OLD_CAP, 195_000, PROMPT_RUNAWAY_CEILING_CHARS), fc.integer({ min: -600, max: 0 }))
  .map(([target, delta]) => {
    const goal = target + delta;
    const prefix = Array.from({ length: Math.floor(goal / 100) - 1 }, () => 'x'.repeat(97));
    const base = JSON.stringify([...prefix, '']).length;
    return [...prefix, 'x'.repeat(goal - base)];
  });

function assertParity(value: unknown): void {
  const native = JSON.stringify(value);
  if (native === undefined) {
    expect(serializePromptInput(value)).toBe('null');
  } else if (native.length <= PROMPT_RUNAWAY_CEILING_CHARS) {
    expect(serializePromptInput(value)).toBe(native);
  }
}

describe('Feature: pipeline-prompt-capacity, Property 1: 范围内的序列化与原生一致', () => {
  it('matches native JSON.stringify for arbitrary acyclic JSON values', () => {
    fc.assert(
      fc.property(fc.oneof({ weight: 8, arbitrary: jsonValue }, fc.constant(undefined), fc.constant(() => 1)), (value) => {
        assertParity(value);
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it('serializes shared (non-cyclic) references in full, equal to native', () => {
    fc.assert(
      fc.property(jsonValue, fc.boolean(), (value, nested) => {
        // Only object/array values can be shared by reference.
        if (typeof value !== 'object' || value === null) return;
        const dag = nested ? { a: value, b: [value, { c: value }] } : [value, value];
        assertParity(dag);
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it('matches native JSON.stringify for payloads around the old 50,000 cap and the ceiling', () => {
    fc.assert(
      fc.property(fc.oneof(boundaryValue, paddedArray), (value) => {
        assertParity(value);
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it('accepts exactly the ceiling and rejects one character more', () => {
    for (const make of [objectOfLength, arrayOfLength]) {
      const atCeiling = make(PROMPT_RUNAWAY_CEILING_CHARS);
      expect(JSON.stringify(atCeiling).length).toBe(PROMPT_RUNAWAY_CEILING_CHARS);
      expect(serializePromptInput(atCeiling)).toBe(JSON.stringify(atCeiling));
      expect(() => serializePromptInput(make(PROMPT_RUNAWAY_CEILING_CHARS + 1))).toThrow();
    }
  });

  it('maps values native stringify cannot represent to "null"', () => {
    expect(serializePromptInput(undefined)).toBe('null');
    expect(serializePromptInput(() => 1)).toBe('null');
    expect(serializePromptInput(Symbol('s'))).toBe('null');
  });

  it('serializes bigint as an "<n>n" string', () => {
    expect(serializePromptInput({ n: 12n })).toBe('{"n":"12n"}');
    expect(serializePromptInput(-5n)).toBe('"-5n"');
  });

  it('replaces a true ancestor cycle with "[Circular]"', () => {
    const node: Record<string, unknown> = { name: 'a' };
    node.self = node;
    expect(serializePromptInput(node)).toBe('{"name":"a","self":"[Circular]"}');
  });

  it('serializes a repeated reference (DAG) in full', () => {
    const shared = { k: 1 };
    expect(serializePromptInput({ a: shared, b: { c: shared }, d: [shared, shared] })).toBe(
      JSON.stringify({ a: { k: 1 }, b: { c: { k: 1 } }, d: [{ k: 1 }, { k: 1 }] }),
    );
  });
});
