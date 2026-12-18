import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { EvaluatorPromptBuilder, projectAttemptsDigest } from '../evaluator-prompt-builder.js';
import { validPolicyArtifact } from './policy-artifact-test-fixture.js';

// Feature: pipeline-prompt-capacity, Property 4: 修改历史精简的不变量
// **Validates: Requirements 3.1, 3.2, 3.3, 3.5**

const KINDS = ['validation', 'test', 'matrix', 'source_case', 'trigger_budget', 'evidence'] as const;
const BOUNDARY = 160;

interface FailureSpec {
  kind: (typeof KINDS)[number];
  summary: string;
  /** 'absent' omits the key; otherwise the value carried as `details`. */
  details: { present: false } | { present: true; value: unknown };
}
interface RoundSpec {
  round: number;
  failures: FailureSpec[];
}

const unit = fc.oneof(
  { weight: 4, arbitrary: fc.constantFrom('a', 'Z', ' ', '中', '文', '😀', '𠮷') },
  { weight: 1, arbitrary: fc.string({ minLength: 1, maxLength: 1 }) },
);
const summaryArb = fc.oneof(
  fc.string({ unit, minLength: 0, maxLength: 6_000 }),
  // Surrogate pair straddling the 160-unit boundary (index 159 + 160).
  fc.tuple(fc.constantFrom('😀', '𠮷', '🎉'), fc.string({ unit, maxLength: 400 }), fc.integer({ min: 156, max: 163 }))
    .map(([pair, tail, pad]) => 'x'.repeat(pad) + pair + tail),
  fc.integer({ min: 0, max: 400 }).map((n) => '中'.repeat(n)),
);
const scalarArb = fc.oneof(fc.string({ maxLength: 40 }), fc.integer(), fc.boolean(), fc.constant(null));
const detailEntryArb = fc.oneof(
  fc.string({ maxLength: 60 }),
  fc.dictionary(fc.string({ minLength: 1, maxLength: 6 }), fc.string({ maxLength: 40 }), { maxKeys: 3 }),
);
const detailsArb: fc.Arbitrary<FailureSpec['details']> = fc.oneof(
  fc.constant({ present: false as const }),
  fc.array(detailEntryArb, { maxLength: 200 }).map((value) => ({ present: true as const, value })),
  scalarArb.map((value) => ({ present: true as const, value })),
  fc.dictionary(fc.string({ minLength: 1, maxLength: 6 }), fc.string({ maxLength: 40 }), { maxKeys: 4 })
    .map((value) => ({ present: true as const, value })),
);
const failureArb: fc.Arbitrary<FailureSpec> = fc.record({
  kind: fc.constantFrom(...KINDS),
  summary: summaryArb,
  details: detailsArb,
});
const roundsArb: fc.Arbitrary<RoundSpec[]> = fc
  .uniqueArray(fc.integer({ min: 1, max: 60 }), { maxLength: 6 })
  .chain((numbers) => fc.tuple(...numbers.map((round) => fc.array(failureArb, { maxLength: 6 }).map((failures) => ({ round, failures })))) as fc.Arbitrary<RoundSpec[]>);

function toAttempts(specs: readonly RoundSpec[]): Record<string, unknown>[] {
  return specs.map((spec) => ({
    round: spec.round,
    failures: spec.failures.map((failure) => ({
      kind: failure.kind,
      summary: failure.summary,
      ...(failure.details.present ? { details: failure.details.value } : {}),
    })),
  }));
}

function inflate(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((entry) => (typeof entry === 'string' ? entry + 'P'.repeat(5_000) : { pad: 'P'.repeat(5_000), entry }));
  if (typeof value === 'string') return value + 'P'.repeat(5_000);
  if (typeof value === 'object' && value !== null) return { ...value, __pad: 'P'.repeat(5_000) };
  return value;
}
function inflateSpecs(specs: readonly RoundSpec[]): RoundSpec[] {
  return specs.map((spec) => ({
    round: spec.round,
    failures: spec.failures.map((failure) => ({
      ...failure,
      details: failure.details.present ? { present: true as const, value: inflate(failure.details.value) } : failure.details,
    })),
  }));
}

function artifactFor(specs: readonly RoundSpec[]): Record<string, unknown> {
  const artifact = validPolicyArtifact();
  const report = artifact.generationReport as Record<string, unknown>;
  report.rounds = specs.length === 0 ? 1 : Math.max(...specs.map((spec) => spec.round));
  report.attempts = toAttempts(specs);
  return artifact;
}

function build(artifact: unknown) {
  return new EvaluatorPromptBuilder().buildPrompt({
    taskId: 'eval-attempts-digest-pbt',
    contextHash: 'hash-attempts-digest-pbt',
    sourceArtificerArtifactId: 'pi-art-attempts-digest-pbt',
    artificerArtifact: artifact,
    scribeArtifact: { principleDraft: { statement: 'Verify externally before writing final conclusions.' } },
  });
}

interface Digest { round: number; failures: { kind: string; summary: string; detailCount: number }[] }
interface ReviewShape {
  policyReview?: { generationReport?: Record<string, unknown> & { attempts?: Digest[]; evaluatorAttemptsNote?: unknown } };
}

function expectDigestMatches(digest: readonly Digest[], original: readonly Record<string, unknown>[]): void {
  expect(digest.map((entry) => entry.round)).toEqual(original.map((entry) => entry.round));
  digest.forEach((entry, i) => {
    const failures = (original[i]?.failures ?? []) as { kind: string; summary: string; details?: unknown }[];
    expect(entry.failures.map((f) => f.kind)).toEqual(failures.map((f) => f.kind));
    entry.failures.forEach((projected, j) => {
      const source = failures[j];
      if (source === undefined) throw new Error('projected failure count differs from the original');
      const expectedCount = Array.isArray(source.details) ? source.details.length : source.details === undefined ? 0 : 1;
      expect(projected.detailCount).toBe(expectedCount);
      expect(projected.summary.length).toBeLessThanOrEqual(BOUNDARY);
      expect(source.summary.startsWith(projected.summary)).toBe(true);
      if (source.summary.length <= BOUNDARY) expect(projected.summary).toBe(source.summary);
    });
  });
}

function scribble(value: unknown): void {
  if (Array.isArray(value)) {
    value.push('MUTATED');
    value.forEach(scribble);
  } else if (typeof value === 'object' && value !== null) {
    const record = value as Record<string, unknown>;
    for (const key of Object.keys(record)) {
      scribble(record[key]);
      if (typeof record[key] === 'string') record[key] = 'MUTATED';
      if (typeof record[key] === 'number') record[key] = -1;
    }
    record.__mutated = true;
  }
}

describe('evaluator attempts digest properties', () => {
  it('Feature: pipeline-prompt-capacity, Property 4: 修改历史精简的不变量', () => {
    fc.assert(
      fc.property(roundsArb, (specs) => {
        // --- exported projection ---
        const attempts = toAttempts(specs);
        const attemptsSnapshot = structuredClone(attempts);
        const digest = projectAttemptsDigest(attempts as never) as unknown as Digest[];
        expect(attempts).toEqual(attemptsSnapshot);
        expectDigestMatches(digest, attemptsSnapshot);

        // output shares no mutable reference with the input
        const digestSerialized = JSON.stringify(digest);
        scribble(digest);
        expect(attempts).toEqual(attemptsSnapshot);
        expect(JSON.stringify(projectAttemptsDigest(attempts as never))).toBe(digestSerialized);

        // size independence: same counts, wildly different details payload sizes
        const inflated = toAttempts(inflateSpecs(specs));
        expect(JSON.stringify(projectAttemptsDigest(inflated as never))).toBe(digestSerialized);

        // --- full evaluator prompt path ---
        const artifact = artifactFor(specs);
        const artifactSnapshot = structuredClone(artifact);
        const reportSnapshot = artifactSnapshot.generationReport as Record<string, unknown>;
        const prompt = build(artifact);
        expect(artifact).toEqual(artifactSnapshot);

        const review = (prompt.promptInput as unknown as ReviewShape).policyReview?.generationReport;
        expect(review).toBeDefined();
        for (const key of ['final', 'rounds', 'strictness', 'triggerBudget', 'warnings']) {
          expect(review?.[key]).toEqual(reportSnapshot[key]);
        }
        expectDigestMatches(review?.attempts ?? [], reportSnapshot.attempts as Record<string, unknown>[]);
        expect(typeof review?.evaluatorAttemptsNote).toBe('string');
        expect((review?.evaluatorAttemptsNote as string).length).toBeGreaterThan(0);

        // prompt-path digest is identical regardless of details size
        const inflatedPrompt = build(artifactFor(inflateSpecs(specs)));
        const inflatedReview = (inflatedPrompt.promptInput as unknown as ReviewShape).policyReview?.generationReport;
        expect(JSON.stringify(inflatedReview?.attempts)).toBe(JSON.stringify(review?.attempts));

        // mutating the projected attempts does not touch the input artifact
        scribble(review?.attempts);
        expect(artifact).toEqual(artifactSnapshot);
      }),
      { numRuns: 100 },
    );
  });
});
