import { describe, expect, it } from 'vitest';
import {
  EvaluatorPromptBuilder,
  EVALUATOR_PROMPT_CONTRACT_VERSION,
  projectAttemptsDigest,
} from '../evaluator-prompt-builder.js';
import { validPolicyArtifact } from './policy-artifact-test-fixture.js';

const DETAIL_COUNT = 76;
const SUMMARY_CHARS = 4_102;

function artifactWithLargeAttempts(): Record<string, unknown> {
  const artifact = validPolicyArtifact();
  const report = artifact.generationReport as Record<string, unknown>;
  const details = Array.from({ length: DETAIL_COUNT }, (_, index) => ({
    path: `tests[${index}].facts.history[${index}].commandClasses`,
    message: `DETAIL_MARKER_${String(index).padStart(3, '0')} is required`,
  }));
  report.rounds = 2;
  report.attempts = [
    {
      round: 1,
      failures: [
        { kind: 'validation', summary: 'S'.repeat(SUMMARY_CHARS), details },
        { kind: 'test', summary: 'short summary', details: { id: 'source_case' } },
        { kind: 'evidence', summary: 'no details' },
      ],
    },
    { round: 2, failures: [] },
  ];
  return artifact;
}

function build(artifact: unknown) {
  return new EvaluatorPromptBuilder().buildPrompt({
    taskId: 'eval-attempts-digest',
    contextHash: 'hash-attempts-digest',
    sourceArtificerArtifactId: 'pi-art-attempts-digest',
    artificerArtifact: artifact,
    scribeArtifact: { principleDraft: { statement: 'Verify externally before writing final conclusions.' } },
  });
}

interface ReviewShape {
  policyReview?: { generationReport?: Record<string, unknown> & { attempts?: unknown } };
}

describe('evaluator attempts digest (lossy, disclosed, prompt-only)', () => {
  it('projects attempts to kind / 160-char summary prefix / detailCount and keeps the rest of generationReport', () => {
    const artifact = artifactWithLargeAttempts();
    const original = artifact.generationReport as Record<string, unknown>;
    const prompt = build(artifact);
    const review = (prompt.promptInput as unknown as ReviewShape).policyReview?.generationReport;
    expect(review).toBeDefined();
    expect(review?.attempts).toEqual([
      {
        round: 1,
        failures: [
          { kind: 'validation', summary: 'S'.repeat(160), detailCount: DETAIL_COUNT },
          { kind: 'test', summary: 'short summary', detailCount: 1 },
          { kind: 'evidence', summary: 'no details', detailCount: 0 },
        ],
      },
      { round: 2, failures: [] },
    ]);
    for (const key of ['rounds', 'strictness', 'triggerBudget', 'final', 'warnings']) {
      expect(review?.[key]).toEqual(original[key]);
    }
    expect(review?.evaluatorAttemptsNote).toEqual(expect.stringContaining('stored artifact'));
    expect(review?.evaluatorAttemptsNote).toEqual(expect.stringContaining('160'));
  });

  it('does not mutate the artifact passed in', () => {
    const artifact = artifactWithLargeAttempts();
    const snapshot = structuredClone(artifact);
    build(artifact);
    expect(artifact).toEqual(snapshot);
  });

  it('drops the omitted detail payload from the serialized prompt', () => {
    const artifact = artifactWithLargeAttempts();
    const prompt = build(artifact);
    expect(prompt.message).not.toContain('DETAIL_MARKER_000');
    expect(prompt.message).not.toContain('DETAIL_MARKER_075');
    expect(prompt.message).not.toContain('S'.repeat(161));
    const baseline = JSON.stringify(artifact.generationReport).length;
    expect(prompt.message.length).toBeLessThan(baseline);
  });

  it('declares the projection in the system prompt and bumps the contract to v15', () => {
    const prompt = build(artifactWithLargeAttempts());
    expect(EVALUATOR_PROMPT_CONTRACT_VERSION).toBe('evaluator-output-v1.prompt.v15');
    expect(prompt.systemPrompt).toContain('ATTEMPTS PROJECTION');
    expect(prompt.systemPrompt).toContain('superseded drafts');
    expect(prompt.systemPrompt).toContain('NOT part of the artifact under review');
  });

  it('handles an artifact with empty attempts', () => {
    const artifact = validPolicyArtifact();
    (artifact.generationReport as Record<string, unknown>).attempts = [];
    const review = (build(artifact).promptInput as unknown as ReviewShape).policyReview?.generationReport;
    expect(review?.attempts).toEqual([]);
    expect(review?.evaluatorAttemptsNote).toBeDefined();
  });

  it('leaves non-RulePolicy artifacts on the existing path', () => {
    const prompt = build({ implementationPlan: { summary: 'x' } });
    expect((prompt.promptInput as unknown as ReviewShape).policyReview).toBeUndefined();
    expect(prompt.systemPrompt).not.toContain('ATTEMPTS PROJECTION');
    expect(prompt.message).not.toContain('evaluatorAttemptsNote');
  });

  it('projectAttemptsDigest is pure and size-independent of detail payloads', () => {
    const small = [{ round: 1, failures: [{ kind: 'test', summary: 'x', details: ['a'] }] }];
    const big = [{ round: 1, failures: [{ kind: 'test', summary: 'x', details: ['a'.repeat(100_000), 'b'] }] }];
    const snapshot = structuredClone(big);
    const bigDigest = projectAttemptsDigest(big);
    expect(bigDigest[0]?.failures[0]?.detailCount).toBe(2);
    expect(JSON.stringify(bigDigest).length).toBe(JSON.stringify(projectAttemptsDigest(small)).length);
    expect(big).toEqual(snapshot);
  });

  it('fails loudly on a malformed failure entry instead of guessing', () => {
    expect(() => projectAttemptsDigest([{ round: 1, failures: ['not-an-object'] }])).toThrow(/attempts/);
    expect(() => projectAttemptsDigest([{ round: 1, failures: [{ kind: 'test', summary: 5 }] }])).toThrow(/attempts/);
  });
});
