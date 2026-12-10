import { describe, expect, it } from 'vitest';
import { approvalReviewMaterial } from '../../src/server/models/approval-review-material.js';
import { validPolicyArtifact } from '../helpers/policy-artifact.js';

describe('approvalReviewMaterial RulePolicy artifact', () => {
  it('returns a non-empty exact review body rendered by the shared P-8 card', () => {
    const material = approvalReviewMaterial({ artifactId: 'artifact-policy', channel: 'code_tool_hook', contentJson: JSON.stringify(validPolicyArtifact()) });
    expect(material.availability).toBe('available');
    expect(material.statement).toBe('investigate broad writes');
    expect(material.rationale).toBe('broad writes need investigation');
    expect(material.targetBehavior).toContain('要求 AI 先完成');
    expect(material.exactBody?.kind).toBe('rule_policy');
    expect(material.exactBody?.text).toContain('触发条件');
    expect(material.exactBody?.text).toContain('执行力度');
    expect(material.exactBody?.text).toContain('原因');
  });


  it('shows sample-insufficient generation evidence as a card limitation', () => {
    const artifact = validPolicyArtifact() as Record<string, unknown>;
    (artifact.generationReport as Record<string, unknown>).warnings = [{ kind: 'sample_insufficient', summary: 'only 4 applicable judgement(s) after excluding the source session; trigger rate is advisory', sampleSize: 4 }];
    const material = approvalReviewMaterial({ artifactId: 'artifact-policy', channel: 'code_tool_hook', contentJson: JSON.stringify(artifact) });
    expect(material.availability).toBe('available');
    expect(material.exactBody?.text).toContain('证据限制');
    expect(material.exactBody?.text).toContain('only 4 applicable judgement(s)');
  });

  it('keeps the legacy implementationCode exact-body path unchanged', () => {
    const material = approvalReviewMaterial({ artifactId: 'artifact-code', channel: 'code_tool_hook', contentJson: JSON.stringify({ implementationCode: 'function evaluate(input) { return { decision: "allow", matched: false, reason: "legacy" }; }' }) });
    expect(material.availability).toBe('available');
    expect(material.exactBody?.text).toContain('function evaluate');
  });
});
