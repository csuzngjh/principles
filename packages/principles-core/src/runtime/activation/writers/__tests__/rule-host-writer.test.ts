import { describe, it, expect } from 'vitest';
import type { PIArtifactSnapshot, WriterInput } from '../../activation-types.js';
import { createRuleArtifact } from '../../../activation/__tests__/helpers.js';

function artifactWithContent(content: Record<string, unknown>, overrides: Partial<PIArtifactSnapshot> = {}): PIArtifactSnapshot {
  return createRuleArtifact({ contentJson: JSON.stringify(content), ...overrides });
}

function validPolicyContent(): Record<string, unknown> {
  return JSON.parse(createRuleArtifact().contentJson) as Record<string, unknown>;
}

function input(overrides: Partial<WriterInput> = {}): WriterInput {
  return {
    artifactId: 'art-rule-001',
    channel: 'code_tool_hook',
    principleId: 'a0000000-0000-4000-8000-000000000001',
    idempotencyKey: 'art-rule-001::code_tool_hook',
    now: '2026-05-17T00:00:00.000Z',
    ...overrides,
  };
}

describe('RuleHostWriter policy-only activation boundary', () => {
  async function writer() {
    const { RuleHostWriter } = await import('../rule-host-writer.js');
    return new RuleHostWriter();
  }

  it('accepts a valid RulePolicy artifact after rerunning embedded tests and the fixed matrix', async () => {
    const result = await (await writer()).canActivate(createRuleArtifact());
    expect(result).toMatchObject({ ok: true, riskLevel: 'critical' });
  });

  it('rejects a non-rule artifact', async () => {
    const result = await (await writer()).canActivate(createRuleArtifact({ artifactKind: 'principle' }));
    expect(result).toMatchObject({ ok: false, reason: 'artifact_kind_not_rule' });
  });

  it('rejects an artifact whose validation status is not validated', async () => {
    const result = await (await writer()).canActivate(createRuleArtifact({ validationStatus: 'pending' }));
    expect(result).toMatchObject({ ok: false, reason: 'artifact_validation_status_pending' });
  });

  it('rejects malformed contentJson', async () => {
    const result = await (await writer()).canActivate(createRuleArtifact({ contentJson: '{not-json' }));
    expect(result).toMatchObject({ ok: false, reason: 'content_json_parse_failed' });
  });

  it('rejects historical implementationCode as read-only and non-executable', async () => {
    const content = validPolicyContent();
    delete content.rulePolicy;
    content.implementationCode = 'function evaluate() { return { decision: "block", matched: true, reason: "legacy" }; }';
    const result = await (await writer()).canActivate(artifactWithContent(content));
    expect(result.ok).toBe(false);
    expect(result.reason).toContain('legacy_rulecode_not_executable');
  });

  it('rejects an artifact that is neither RulePolicy nor historical RuleCode', async () => {
    const result = await (await writer()).canActivate(artifactWithContent({ ruleId: 'rule-x' }));
    expect(result).toMatchObject({ ok: false, reason: 'artifact_not_rule_policy' });
  });

  it('rejects a policy-shaped artifact whose envelope is invalid', async () => {
    const content = validPolicyContent();
    content.factCatalogVersion = 999;
    const result = await (await writer()).canActivate(artifactWithContent(content));
    expect(result.ok).toBe(false);
    expect(result.reason).toContain('policy_missing');
  });

  it('rejects when an embedded policy test no longer passes under the canonical runner', async () => {
    const content = validPolicyContent();
    const policy = content.rulePolicy as { tests: Record<string, unknown>[] };
    policy.tests[0] = { ...policy.tests[0], facts: { 'session.writeTargets': 2 } };
    const result = await (await writer()).canActivate(artifactWithContent(content));
    expect(result.ok).toBe(false);
    expect(result.reason).toContain('policy_tests_failed:source-case');
  });

  it('activation always creates the shadow action; live promotion stays outside the writer', async () => {
    const result = await (await writer()).activate(input(), createRuleArtifact());
    expect(result.action).toBe('code_tool_hook_shadow_activate');
    expect(result.activationId).toMatch(/^act_code_rule-001_[a-f0-9]{64}$/);
  });

  it('approval context exposes policy scope and evidence without mentioning executable code', async () => {
    const context = (await writer()).buildApprovalContext(input(), createRuleArtifact(), 0.88);
    expect(context.triggerReason).toContain('RulePolicy candidate requires human approval');
    expect(context.confidenceExplanation).toContain('88%');
    expect(context.confidenceExplanation).toContain('deterministic policy validation');
    expect(context.effectDescription).toContain('write');
    expect(context.rejectionEffect).toContain('not be activated');
  });
});

describe('RuleHostWriter dispatcher integration', () => {
  it('routes a valid RulePolicy artifact to Owner approval even when auto_activate is requested', async () => {
    const { RuleHostWriter } = await import('../rule-host-writer.js');
    const {
      ActivationDispatcher,
      MemoryActivationStateStore,
      MemoryArtifactReadModel,
      MemoryApprovalQueueStore,
    } = await import('../../index.js');
    const stateStore = new MemoryActivationStateStore();
    const artifactStore = new MemoryArtifactReadModel();
    const approvalStore = new MemoryApprovalQueueStore();
    const dispatcher = new ActivationDispatcher(artifactStore, stateStore, {
      writers: [new RuleHostWriter()],
      approvalQueueStore: approvalStore,
    });
    artifactStore.addArtifact(createRuleArtifact());

    const result = await dispatcher.dispatch({
      artifactId: 'art-rule-001',
      channel: 'code_tool_hook',
      rolloutDecision: 'auto_activate',
      actor: { kind: 'system', source: 'rollout_reviewer' },
      now: '2026-05-17T00:00:00.000Z',
      confirm: true,
      confidence: 0.88,
    });

    expect(result.decision).toBe('queued_for_approval');
    if (result.decision === 'queued_for_approval') {
      expect(result.riskLevel).toBe('high');
    }
    const [record] = await approvalStore.listPending();
    expect(record).toBeDefined();
    if (record === undefined) throw new Error('expected one pending approval');
    expect(record.summary).toContain('rule-001');
    expect(record.confidenceExplanation).toContain('deterministic policy validation');
    expect(record.effectDescription).toContain('write');
  });

  it('does not enqueue a historical implementationCode artifact', async () => {
    const { RuleHostWriter } = await import('../rule-host-writer.js');
    const {
      ActivationDispatcher,
      MemoryActivationStateStore,
      MemoryArtifactReadModel,
      MemoryApprovalQueueStore,
    } = await import('../../index.js');
    const stateStore = new MemoryActivationStateStore();
    const artifactStore = new MemoryArtifactReadModel();
    const approvalStore = new MemoryApprovalQueueStore();
    const dispatcher = new ActivationDispatcher(artifactStore, stateStore, {
      writers: [new RuleHostWriter()],
      approvalQueueStore: approvalStore,
    });
    const content = validPolicyContent();
    delete content.rulePolicy;
    content.implementationCode = 'function evaluate() { throw new Error("must never run"); }';
    artifactStore.addArtifact(artifactWithContent(content));

    const result = await dispatcher.dispatch({
      artifactId: 'art-rule-001',
      channel: 'code_tool_hook',
      rolloutDecision: 'require_approval',
      actor: { kind: 'system', source: 'rollout_reviewer' },
      now: '2026-05-17T00:00:00.000Z',
      confirm: true,
    });

    expect(result.decision).toBe('refused');
    expect(await approvalStore.listPending()).toEqual([]);
  });
});
