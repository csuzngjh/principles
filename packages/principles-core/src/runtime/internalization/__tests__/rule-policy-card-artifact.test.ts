import { describe, expect, it } from 'vitest';
import { validateRulePolicyArtifactContent } from '../rule-policy/policy-artifact.js';
import { renderRulePolicyCard, rulePolicyCardHostFromArtifact } from '../rule-policy/rule-policy-card.js';
import { EvaluatorPromptBuilder, EVALUATOR_POLICY_PROTOCOL_INSTRUCTION } from '../evaluator-prompt-builder.js';
import { validPolicyArtifact } from './policy-artifact-test-fixture.js';

describe('RulePolicy artifact envelope and P-8 card', () => {
  it('validates the common artifact envelope including generation evidence shape', () => {
    const result = validateRulePolicyArtifactContent(validPolicyArtifact());
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.content.ruleId).toBe('rule-policy-eval');
      expect(result.content.generationReport.final.matrixFailures).toEqual([]);
    }
  });


  it('accepts and preserves structured activation identity evidence without opening the unknown-field boundary', () => {
    const artifact = {
      ...validPolicyArtifact(),
      identityResolution: {
        candidateId: 'b6613112-173a-4185-a5e1-1e383836ab16',
        basis: 'owner_rule_binding',
        principleId: 'a1100000-0000-4000-8000-000000000099',
        bindingRevision: 1,
        decisionId: '91729143-2a43-4132-a797-2c8300888836',
      },
      sourceTrace: {
        scribeArtifactId: 'pi-art-scribe-owner-bound',
        dreamerArtifactId: 'pi-art-dreamer-owner-bound',
      },
    };
    const result = validateRulePolicyArtifactContent(artifact);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.content.identityResolution).toEqual(artifact.identityResolution);
      expect(result.content.sourceTrace).toEqual(artifact.sourceTrace);
    }
    expect(validateRulePolicyArtifactContent({ ...artifact, unexpected: true }).ok).toBe(false);
    expect(validateRulePolicyArtifactContent({ ...artifact, identityResolution: { ...artifact.identityResolution, bindingRevision: 0 } }).ok).toBe(false);
    expect(validateRulePolicyArtifactContent({ ...artifact, sourceTrace: { scribeArtifactId: '' } }).ok).toBe(false);
  });

  it('rejects an envelope whose generation report evidence is incomplete', () => {
    const artifact = validPolicyArtifact();
    const report = artifact.generationReport as Record<string, unknown>;
    delete report.strictness;
    const result = validateRulePolicyArtifactContent(artifact);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.join('\n')).toContain('generationReport.strictness');
  });

  it('rejects generation evidence that is structurally valid but not approval-clean', () => {
    const mutate = (edit: (report: { final: { test: { failed: number }; matrixFailures: string[]; replay: { sourceCaseTriggered: boolean } } }) => void) => {
      const artifact = JSON.parse(JSON.stringify(validPolicyArtifact())) as { generationReport: { final: { test: { failed: number }; matrixFailures: string[]; replay: { sourceCaseTriggered: boolean } } } };
      edit(artifact.generationReport);
      return artifact;
    };
    const cases = [
      { artifact: mutate((report) => { report.final.test.failed = 1; }), message: 'final.test.failed must be 0' },
      { artifact: mutate((report) => { report.final.matrixFailures = ['matrix-case']; }), message: 'matrixFailures must be empty' },
      { artifact: mutate((report) => { report.final.replay.sourceCaseTriggered = false; }), message: 'sourceCaseTriggered must be true' },
    ];
    for (const item of cases) {
      const result = validateRulePolicyArtifactContent(item.artifact);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.errors.join('\n')).toContain(item.message);
    }
  });

  it('renders the formal Chinese and English card with host limitations from the artifact contract', () => {
    const validated = validateRulePolicyArtifactContent(validPolicyArtifact());
    expect(validated.ok).toBe(true);
    if (!validated.ok) return;
    const host = rulePolicyCardHostFromArtifact(validated.content);
    const zh = renderRulePolicyCard(validated.content.rulePolicy, null, host, 'zh-CN');
    const en = renderRulePolicyCard(validated.content.rulePolicy, validated.content.rulePolicy.suggestedEnforcement, host, 'en');
    expect(zh.title).toBe('investigate broad writes');
    expect(zh.summary).toContain('要求 AI 先完成');
    expect(zh.details.join('\n')).toContain('执行力度: 未定');
    expect(zh.details.join('\n')).toContain('无已知宿主限制');
    expect(zh.promptLine).toContain('先完成');
    expect(en.summary).toContain('the agent must first complete');
    expect(en.details.join('\n')).toContain('Enforcement');
    expect(en.details.join('\n')).toContain('no known host limitations');
  });

  it('renders pushback as pushback and states a missing turn-end capability only for turn_end cards', () => {
    const validated = validateRulePolicyArtifactContent(validPolicyArtifact());
    expect(validated.ok).toBe(true);
    if (!validated.ok) return;
    const policy = {
      ...validated.content.rulePolicy,
      appliesTo: ['turn_end' as const],
      trigger: { fact: 'turn.hasWrites' as const },
      suggestedEnforcement: { start: 'pushback' as const, escalateAfterReminders: null, waiverQuota: 0 },
    };
    const withoutCapability = renderRulePolicyCard(policy, policy.suggestedEnforcement, { exemptPrefixes: [], hasDesignGate: true, hasAdvisoryChannel: true, hasTurnEndPushback: false }, 'zh-CN');
    const text = withoutCapability.details.join('\n');
    expect(text).toContain('推回核对');
    expect(text).not.toContain('拦截');
    expect(text).toContain('没有本轮结束推回能力');
    const unrelated = renderRulePolicyCard(validated.content.rulePolicy, null, { exemptPrefixes: [], hasDesignGate: true, hasAdvisoryChannel: true, hasTurnEndPushback: false }, 'zh-CN');
    expect(unrelated.details.join('\n')).not.toContain('没有本轮结束推回能力');
  });

  it('lists host limitations automatically instead of hiding them', () => {
    const validated = validateRulePolicyArtifactContent(validPolicyArtifact());
    expect(validated.ok).toBe(true);
    if (!validated.ok) return;
    const card = renderRulePolicyCard(validated.content.rulePolicy, null, { exemptPrefixes: [], hasDesignGate: false, hasAdvisoryChannel: false }, 'zh-CN');
    const text = card.details.join('\n');
    expect(text).toContain('没有提醒通道');
    expect(text).toContain('没有设计批准事实');
  });
});

describe('Evaluator P-6 policy prompt projection', () => {
  it('uses the policy protocol and supplies rule JSON, card, test report, and replay report', () => {
    const result = new EvaluatorPromptBuilder().buildPrompt({
      taskId: 'eval-policy-prompt',
      contextHash: 'hash-policy-prompt',
      sourceArtificerArtifactId: 'pi-art-policy-prompt',
      artificerArtifact: validPolicyArtifact(),
      scribeArtifact: { principleDraft: { statement: 'Investigate broad writes.' } },
    });
    expect(result.systemPrompt).toContain('Trigger fit');
    expect(result.systemPrompt).toContain('Negative tests');
    expect(result.systemPrompt).toContain('test and replay reports from PD are the only evidence');
    expect(result.systemPrompt.startsWith(EVALUATOR_POLICY_PROTOCOL_INSTRUCTION)).toBe(true);
    const input = result.promptInput as unknown as { policyReview?: Record<string, unknown> };
    expect(input.policyReview).toBeDefined();
    expect(input.policyReview?.rulePolicy).toBeDefined();
    expect(input.policyReview?.ruleCard).toMatchObject({ title: 'investigate broad writes' });
    expect(input.policyReview?.testReport).toMatchObject({ total: 5, passed: 5, failed: 0 });
    expect(input.policyReview?.replayReport).toMatchObject({ sourceCaseTriggered: true });
  });

  it('keeps a production-sized RulePolicy artifact inside the evaluator prompt budget without duplicating the policy payload', () => {
    const artifact = validPolicyArtifact();
    const policy = artifact.rulePolicy as Record<string, unknown>;
    const tests = policy.tests as Record<string, unknown>[];
    const history = Array.from({ length: 100 }, (_, index) => ({
      kind: index % 3 === 0 ? 'other' : 'execute',
      tool: index % 3 === 0 ? 'browser' : 'exec',
      outcome: index % 4 === 0 ? 'failure' : 'success',
      commandClasses: [],
      targets: [],
    }));
    tests[0] = {
      ...tests[0],
      facts: {
        'action.kind': 'write',
        'action.tool': 'write',
        'action.targets': ['memory/2026-12-13.md'],
        'session.writeTargets': 3,
        'session.hasWrites': true,
        history,
      },
    };
    const generationReport = artifact.generationReport as Record<string, unknown>;
    const validationDetails = Array.from({ length: 25 }, (_, index) => ([
      { path: `tests[1].facts.history[${index}].commandClasses`, message: 'is required' },
      { path: `tests[1].facts.history[${index}].targets`, message: 'is required' },
      { path: `tests[1].facts.history[${index}].commandClasses`, message: 'must be an array' },
      { path: `tests[1].facts.history[${index}].targets`, message: 'must be an array' },
    ])).flat();
    generationReport.rounds = 3;
    generationReport.attempts = [
      {
        round: 1,
        failures: [{
          kind: 'validation',
          summary: validationDetails.map((detail) => `${detail.path}: ${detail.message}`).join('; '),
          details: validationDetails,
        }],
      },
      { round: 2, failures: [{ kind: 'test', summary: '1 test case(s) failed', details: [{ id: 'source_case', expected: 'trigger', actual: 'false', pass: false }] }] },
    ];
    const before = JSON.stringify(artifact);

    const result = new EvaluatorPromptBuilder().buildPrompt({
      taskId: 'eval-policy-prompt-large',
      contextHash: 'hash-policy-prompt-large',
      sourceArtificerArtifactId: 'pi-art-policy-prompt-large',
      artificerArtifact: artifact,
      scribeArtifact: { principleDraft: { statement: 'Verify externally before writing final conclusions.' } },
    });

    expect(result.message.length).toBeLessThan(50_000);
    expect(result.systemPrompt).toContain('PAYLOAD PROJECTION');
    expect(JSON.stringify(artifact)).toBe(before);
    const input = result.promptInput as unknown as {
      artificerArtifact?: Record<string, unknown>;
      policyReview?: { rulePolicy?: Record<string, unknown>; generationReport?: Record<string, unknown> };
    };
    expect(input.policyReview?.rulePolicy).toEqual(artifact.rulePolicy);
    const { attempts: projectedAttempts, evaluatorAttemptsNote, ...projectedRest } = input.policyReview?.generationReport ?? {};
    const { attempts: originalAttempts, ...originalRest } = artifact.generationReport as Record<string, unknown>;
    expect(projectedRest).toEqual(originalRest);
    expect(evaluatorAttemptsNote).toEqual(expect.stringContaining('stored artifact'));
    expect(projectedAttempts).toEqual([
      { round: 1, failures: [{ kind: 'validation', summary: expect.any(String), detailCount: 100 }] },
      { round: 2, failures: [{ kind: 'test', summary: '1 test case(s) failed', detailCount: 1 }] },
    ]);
    expect(originalAttempts).toHaveLength(2);
    expect(input.artificerArtifact?.rulePolicy).toBeUndefined();
    expect(input.artificerArtifact?.generationReport).toBeUndefined();
    expect(input.artificerArtifact?.inputContract).toBeDefined();
    expect(input.artificerArtifact?.evaluatorPolicyPayloadNote).toEqual(expect.stringContaining('policyReview'));
  });
});
