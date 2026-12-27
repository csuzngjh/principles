import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { Value } from '@sinclair/typebox/value';
import {
  assessPolicyRevision,
  PolicyRefinerOutputSchema,
  labelCasesAsPolicyTests,
  renderPolicyRefinerPrompt,
  validatePolicyRefinerOutput,
  type PolicyRefinerEvidenceProvider,
  type PolicyRefinerLabelCase,
} from '../rule-policy/policy-refiner.js';
import type { RulePolicyV2, PolicyTestCase, PolicyEnforcement } from '../rule-policy/rule-policy.js';
import type { SessionTimeline } from '../rule-policy/policy-replay.js';

const ENFORCEMENT: PolicyEnforcement = { start: 'observe', escalateAfterReminders: null, waiverQuota: 0 };

function facts(kind: string): { readonly 'action.kind': string } {
  return { 'action.kind': kind };
}

function testCase(id: string, origin: PolicyTestCase['origin'], kind: string): PolicyTestCase {
  const caseExpect: PolicyTestCase['expect'] = origin === 'source' || origin === 'positive' ? 'trigger' : 'no_trigger';
  return { id, origin, description: id, facts: facts(kind), expect: caseExpect };
}

function basePolicy(overrides: Partial<RulePolicyV2> = {}): RulePolicyV2 {
  return {
    version: 2,
    principleId: 'principle-1',
    appliesTo: ['write'],
    trigger: { cmp: '==', left: { fact: 'action.kind' }, right: { const: 'write' } },
    obligation: {
      label: 'verify writes',
      acts: ['verify'],
      customChecks: [],
      freshAfter: 'session',
      scope: { enforce: false },
      requireEvidenceCrossCheck: false,
    },
    suggestedEnforcement: { start: 'observe', escalateAfterReminders: null, waiverQuota: 0 },
    extraExemptPrefixes: [],
    messages: { why: 'Writes need verification.' },
    tests: [
      testCase('source-1', 'source', 'write'),
      testCase('positive-1', 'positive', 'write'),
      testCase('positive-2', 'positive', 'write'),
      testCase('negative-1', 'negative', 'read'),
      testCase('negative-2', 'negative', 'search'),
    ],
    ...overrides,
  };
}

function provider(sessions: readonly SessionTimeline[] = []): PolicyRefinerEvidenceProvider {
  return {
    prepare: () => Promise.resolve({
      sessions,
      host: { exemptPrefixes: ['.principles/modes/'], hasDesignGate: true, hasAdvisoryChannel: true },
    }),
  };
}

function replayTimeline(factSnapshot: SessionTimeline['calls'][number]['facts']): SessionTimeline {
  return {
    sessionId: 'replay-session',
    calls: [{
      sequence: 1,
      toolCallId: 1,
      input: {
        action: {
          toolName: 'write_file',
          normalizedPath: 'src/a.ts',
          paramsSummary: {},
          canonicalKind: 'write',
          targetEvidence: 'structured_path',
          targetPaths: ['src/a.ts'],
        },
        workspace: { isRiskPath: false },
        session: { sessionId: 'replay-session' },
        evolution: { epTier: 0 },
        derived: { estimatedLineChanges: 1, bashRisk: 'safe' },
      },
      facts: factSnapshot,
      effectiveExemptPrefixes: [],
    }],
  };
}

function labelCase(overrides: Partial<PolicyRefinerLabelCase> = {}): PolicyRefinerLabelCase {
  return {
    caseId: 'case-1',
    labelId: 'label-1',
    facts: facts('write'),
    expect: 'trigger',
    description: 'Owner labeled case',
    ...overrides,
  };
}

async function assess(candidate: unknown, labels: readonly PolicyRefinerLabelCase[] = []) {
  return assessPolicyRevision({
    currentPolicy: basePolicy(),
    rawPolicy: candidate,
    labelCases: labels,
    enforcement: ENFORCEMENT,
    evidenceProvider: provider(),
    ruleLineageId: 'lineage-1',
    strictness: 'medium',
    env: { locale: 'en', platform: 'linux', effectiveExemptPrefixes: [] },
  });
}

describe('labelCasesAsPolicyTests', () => {
  it('uses the Owner label identity in the permanent test id, not the generated case row id', () => {
    const tests = labelCasesAsPolicyTests([{ caseId: 'case-row-random', labelId: 'label-owner-identity', facts: {}, expect: 'trigger', description: 'owner case' }]);
    expect(tests[0]?.id).toBe('label_label-owner-identity');
  });
});

describe('P-11 prompt and output contract', () => {
  it('renders the P-11 semantic contract with the fact and act registries', () => {
    const prompt = renderPolicyRefinerPrompt();
    expect(prompt).toContain('You improve an existing PD rule using evidence from how it behaved.');
    expect(prompt).toContain('never edit or drop a labeled case');
    expect(prompt).toContain('- action.kind (text):');
    expect(prompt).toContain('- verify:');
  });

  it('accepts only the compact policy proposal schema, with optional additional tests', () => {
    const { trigger, obligation, tests } = basePolicy();
    const envelope = (policy: unknown) => ({
      kind: 'revision', policy, changeSummary: 'changed', evidenceUsed: ['label-1'], suggestedEnforcement: null,
    });
    for (const policy of [{ trigger, obligation }, { trigger, obligation, additionalTests: [] }, { trigger, obligation, additionalTests: [tests[0]] }]) {
      expect(Value.Check(PolicyRefinerOutputSchema, envelope(policy))).toBe(true);
      expect(validatePolicyRefinerOutput(envelope(policy)).ok).toBe(true);
    }
    for (const policy of [basePolicy(), { trigger, obligation, tests: [] }, { trigger, obligation, additionalTests: null }, { trigger }]) {
      expect(Value.Check(PolicyRefinerOutputSchema, envelope(policy))).toBe(false);
      expect(validatePolicyRefinerOutput(envelope(policy)).ok).toBe(false);
    }
  });

  it('accepts revision and no_change outer shapes and rejects unknown fields', () => {
    const { trigger, obligation } = basePolicy();
    const revision = validatePolicyRefinerOutput({ kind: 'revision', policy: { trigger, obligation }, changeSummary: 'changed', evidenceUsed: ['label-1'], suggestedEnforcement: null });
    expect(revision.ok).toBe(true);
    const noChange = validatePolicyRefinerOutput({ kind: 'no_change', reason: 'insufficient evidence', factRequest: null });
    expect(noChange.ok).toBe(true);
    expect(validatePolicyRefinerOutput({ kind: 'no_change', reason: 'x', factRequest: null, extra: true }).ok).toBe(false);
  });
});

describe('policy refinement revision report', () => {
  it('includes the trigger syntax cheat sheet', async () => {
    const { policyRefinerRevisionReportText } = await import('../rule-policy/policy-refiner.js');
    const report = policyRefinerRevisionReportText({ ok: false, failures: [], warnings: [] }, 'medium', { version: 2 });
    expect(report).toContain('triggerSyntaxCheatSheet');
    expect(report).toContain('boolean fact');
    expect(report).toContain('{\\"fact\\":\\"session.hasWrites\\"}');
    expect(report).toContain('history count');
  });
});

describe('policy refinement trigger budget sample fallback', () => {
  function executeTimeline(sequence: number, factOverrides: Record<string, unknown> = {}): SessionTimeline {
    return {
      sessionId: sequence === 1 ? 'source-session' : `ordinary-${sequence}`,
      ...(sequence === 1 ? { budgetExclusionReason: 'source_case_session' as const } : {}),
      calls: [{
        sequence: 1,
        toolCallId: sequence,
        input: {
          action: { toolName: 'exec', normalizedPath: null, paramsSummary: {}, canonicalKind: 'execute', targetPaths: [] },
          workspace: { isRiskPath: false },
          session: { sessionId: `exec-${sequence}` },
          evolution: { epTier: 0 },
          derived: { estimatedLineChanges: 0, bashRisk: 'normal' },
        },
        facts: { 'action.kind': 'execute', 'action.bashRisk': 'normal', ...factOverrides },
        effectiveExemptPrefixes: [],
      }],
    };
  }

  function broadOwnerMethodPolicy(): RulePolicyV2 {
    return basePolicy({
      appliesTo: ['execute', 'agent'],
      trigger: {
        and: [
          { in: { fact: 'action.kind' }, list: { const: ['execute', 'agent'] } },
          { in: { fact: 'action.bashRisk' }, list: { const: ['normal', 'dangerous'] } },
        ],
      },
      tests: [
        { id: 'source-exec', origin: 'source', description: 'source', facts: { 'action.kind': 'execute', 'action.bashRisk': 'normal' }, expect: 'trigger' },
        { id: 'positive-dangerous', origin: 'positive', description: 'positive', facts: { 'action.kind': 'execute', 'action.bashRisk': 'dangerous' }, expect: 'trigger' },
        { id: 'positive-agent', origin: 'positive', description: 'positive', facts: { 'action.kind': 'agent', 'action.bashRisk': 'normal' }, expect: 'trigger' },
        { id: 'negative-read', origin: 'negative', description: 'negative', facts: { 'action.kind': 'read', 'action.bashRisk': 'normal' }, expect: 'no_trigger' },
        { id: 'negative-unknown', origin: 'negative', description: 'negative', facts: { 'action.kind': 'execute', 'action.bashRisk': 'unknown' }, expect: 'no_trigger' },
      ],
    });
  }

  it('uses the all-judgement fallback and rejects the rep2 broad rule', async () => {
    const candidate = broadOwnerMethodPolicy();
    const sessions = Array.from({ length: 10 }, (_unused, index) => executeTimeline(index + 1));
    const result = await assessPolicyRevision({
      currentPolicy: candidate,
      rawPolicy: candidate,
      labelCases: [],
      enforcement: ENFORCEMENT,
      evidenceProvider: provider(sessions),
      ruleLineageId: 'lineage-1',
      strictness: 'medium',
      env: { locale: 'en', platform: 'linux', effectiveExemptPrefixes: [] },
    });
    expect(result.ok).toBe(false);
    expect(result.failures.map((failure) => failure.kind)).toContain('trigger_budget');
    expect(result.failures.find((failure) => failure.kind === 'trigger_budget')?.summary).toContain('including_source_session');
    expect(result.replay).toMatchObject({
      judgementTriggerBasis: 'including_source_session',
      judgementTriggerBudgetApplicableJudgements: 10,
      judgementTriggerBudgetTriggeredJudgements: 10,
      judgementTriggerBudgetShare: 1,
    });
  });

  it('still accepts the config-references rule when the fallback share is within budget', async () => {
    const triggerFacts = { 'action.commandClasses': ['vcs_commit'], 'session.hasWrites': true };
    const candidate = basePolicy({
      appliesTo: ['execute'],
      trigger: {
        and: [
          { anyIn: { fact: 'action.commandClasses' }, list: { const: ['vcs_commit', 'vcs_publish'] } },
          { fact: 'session.hasWrites' },
        ],
      },
      tests: [
        { id: 'source-commit', origin: 'source', description: 'source', facts: triggerFacts, expect: 'trigger' },
        { id: 'positive-publish', origin: 'positive', description: 'positive', facts: { ...triggerFacts, 'action.commandClasses': ['vcs_publish'] }, expect: 'trigger' },
        { id: 'positive-second-target', origin: 'positive', description: 'positive', facts: { ...triggerFacts, 'session.writeTargets': 2 }, expect: 'trigger' },
        { id: 'negative-no-writes', origin: 'negative', description: 'negative', facts: { 'action.commandClasses': ['vcs_commit'], 'session.hasWrites': false }, expect: 'no_trigger' },
        { id: 'negative-ordinary-exec', origin: 'negative', description: 'negative', facts: { 'action.commandClasses': [], 'session.hasWrites': true }, expect: 'no_trigger' },
      ],
    });
    const sessions = [
      executeTimeline(1, triggerFacts),
      executeTimeline(2, triggerFacts),
      ...Array.from({ length: 8 }, (_unused, index) => executeTimeline(index + 3, { 'action.commandClasses': [], 'session.hasWrites': false })),
    ];
    const result = await assessPolicyRevision({
      currentPolicy: candidate,
      rawPolicy: candidate,
      labelCases: [],
      enforcement: ENFORCEMENT,
      evidenceProvider: provider(sessions),
      ruleLineageId: 'lineage-1',
      strictness: 'medium',
      env: { locale: 'en', platform: 'linux', effectiveExemptPrefixes: [] },
    });
    expect(result.ok).toBe(true);
    expect(result.failures.map((failure) => failure.kind)).not.toContain('trigger_budget');
    expect(result.replay).toMatchObject({
      judgementTriggerBasis: 'including_source_session',
      judgementTriggerBudgetApplicableJudgements: 10,
      judgementTriggerBudgetTriggeredJudgements: 2,
      judgementTriggerBudgetShare: 0.2,
    });
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toMatchObject({ kind: 'sample_insufficient', sampleSize: 10 });
    expect(result.warnings[0]?.summary).toContain('2/10');
  });

  describe('only gross over-breadth fails on a small sample', () => {
    const triggerFacts = { 'action.commandClasses': ['vcs_commit'], 'session.hasWrites': true };
    const quietFacts = { 'action.commandClasses': [], 'session.hasWrites': false };

    function commitPolicy(): RulePolicyV2 {
      return basePolicy({
        appliesTo: ['execute'],
        trigger: {
          and: [
            { anyIn: { fact: 'action.commandClasses' }, list: { const: ['vcs_commit', 'vcs_publish'] } },
            { fact: 'session.hasWrites' },
          ],
        },
        tests: [
          { id: 'source-commit', origin: 'source', description: 'source', facts: triggerFacts, expect: 'trigger' },
          { id: 'positive-publish', origin: 'positive', description: 'positive', facts: { ...triggerFacts, 'action.commandClasses': ['vcs_publish'] }, expect: 'trigger' },
          { id: 'positive-second-target', origin: 'positive', description: 'positive', facts: { ...triggerFacts, 'session.writeTargets': 2 }, expect: 'trigger' },
          { id: 'negative-no-writes', origin: 'negative', description: 'negative', facts: { 'action.commandClasses': ['vcs_commit'], 'session.hasWrites': false }, expect: 'no_trigger' },
          { id: 'negative-ordinary-exec', origin: 'negative', description: 'negative', facts: { 'action.commandClasses': [], 'session.hasWrites': true }, expect: 'no_trigger' },
        ],
      });
    }

    function singleSession(triggeredCount: number, quietCount: number): readonly SessionTimeline[] {
      const calls = Array.from({ length: triggeredCount + quietCount }, (_unused, index) => ({
        ...(executeTimeline(2, index < triggeredCount ? triggerFacts : quietFacts).calls[0] as SessionTimeline['calls'][number]),
        sequence: index + 1,
        toolCallId: index + 1,
      }));
      return [{ sessionId: 'source-session', budgetExclusionReason: 'source_case_session', calls }];
    }

    function ordinarySessions(ordinaryTriggered: number, ordinaryQuiet: number): readonly SessionTimeline[] {
      return [
        executeTimeline(1, triggerFacts),
        ...Array.from({ length: ordinaryTriggered }, (_unused, index) => executeTimeline(index + 2, triggerFacts)),
        ...Array.from({ length: ordinaryQuiet }, (_unused, index) => executeTimeline(ordinaryTriggered + index + 2, quietFacts)),
      ];
    }

    function assessSmallSample(sessions: readonly SessionTimeline[], candidate: RulePolicyV2 = commitPolicy()) {
      return assessPolicyRevision({
        currentPolicy: candidate,
        rawPolicy: candidate,
        labelCases: [],
        enforcement: ENFORCEMENT,
        evidenceProvider: provider(sessions),
        ruleLineageId: 'lineage-1',
        strictness: 'medium',
        env: { locale: 'en', platform: 'linux', effectiveExemptPrefixes: [] },
      });
    }

    const kinds = (result: Awaited<ReturnType<typeof assessSmallSample>>) => result.failures.map((failure) => failure.kind);

    it('rejects a gross over-breadth single-session sample with a too-broad summary', async () => {
      const result = await assessSmallSample(singleSession(9, 1));
      expect(result.ok).toBe(false);
      const summary = result.failures.find((failure) => failure.kind === 'trigger_budget')?.summary ?? '';
      expect(summary).toContain('9/10');
      expect(summary).toContain('too broad');
      expect(summary).toContain('including_source_session');
    });

    it('rejects the rep2 broad rule over a gross single-session sample', async () => {
      const broad = broadOwnerMethodPolicy();
      const result = await assessSmallSample(singleSession(12, 0), broad);
      expect(kinds(result)).toContain('trigger_budget');
    });

    it('passes the diagnose-escalate round 2 shape (111/173 in one session) with a sample_insufficient warning', async () => {
      const result = await assessSmallSample(singleSession(111, 62));
      expect(kinds(result)).not.toContain('trigger_budget');
      expect(result.ok).toBe(true);
      expect(result.replay).toMatchObject({
        judgementTriggerApplicableJudgements: 0,
        judgementTriggerBasis: 'including_source_session',
        judgementTriggerBudgetApplicableJudgements: 173,
        judgementTriggerBudgetTriggeredJudgements: 111,
      });
      expect(result.warnings).toHaveLength(1);
      expect(result.warnings[0]).toMatchObject({ kind: 'sample_insufficient', sampleSize: 173 });
      expect(result.warnings[0]?.summary).toContain('111/173');
    });

    it('only warns when fewer than 10 judgements exist, even at full share', async () => {
      const result = await assessSmallSample(singleSession(9, 0));
      expect(kinds(result)).not.toContain('trigger_budget');
      expect(result.warnings[0]).toMatchObject({ kind: 'sample_insufficient', sampleSize: 9 });
    });

    it('still enforces the strictness budget at 30 excluding-source judgements (over budget fails, within budget passes)', async () => {
      const over = await assessSmallSample(ordinarySessions(10, 20));
      expect(over.replay?.judgementTriggerBasis).toBe('excluding_source_session');
      expect(kinds(over)).toContain('trigger_budget');
      const within = await assessSmallSample(ordinarySessions(5, 25));
      expect(within.replay?.judgementTriggerBasis).toBe('excluding_source_session');
      expect(kinds(within)).not.toContain('trigger_budget');
      expect(within.warnings).toEqual([]);
    });
  });
});

describe('assessPolicyRevision no-regression gate', () => {
  it('accepts an unchanged valid candidate with evaluable passing labeled cases', async () => {
    const result = await assess(basePolicy(), [labelCase()]);
    expect(result.failures).toEqual([]);
    expect(result.ok).toBe(true);
    expect(result.comparison?.candidateTriggerShare).toBe(result.comparison?.currentTriggerShare);
  });

  // The Refiner may not change appliesTo (applies_to_changed fires first), so the only reachable
  // shape is a CURRENT policy that is communicate-only (e.g. generated after #3005 admitted the
  // kind to the schema): refining it at all must be refused — every matrix case would be a
  // vacuous action_kind_not_applicable pass and production admits no communicate RuleHost input.
  it('refuses to refine a communicate-only current policy with policy_kind_not_evaluable', async () => {
    const result = await assessPolicyRevision({
      currentPolicy: basePolicy({ appliesTo: ['communicate'], trigger: { cmp: '==', left: { fact: 'action.kind' }, right: { const: 'communicate' } }, tests: [testCase('source-comm', 'source', 'communicate'), testCase('positive-comm', 'positive', 'communicate'), testCase('positive-comm-2', 'positive', 'communicate'), testCase('negative-write-1', 'negative', 'write'), testCase('negative-write-2', 'negative', 'write')] }),
      rawPolicy: basePolicy({ appliesTo: ['communicate'], trigger: { cmp: '==', left: { fact: 'action.kind' }, right: { const: 'communicate' } }, tests: [testCase('source-comm', 'source', 'communicate'), testCase('positive-comm', 'positive', 'communicate'), testCase('positive-comm-2', 'positive', 'communicate'), testCase('negative-write-1', 'negative', 'write'), testCase('negative-write-2', 'negative', 'write')] }),
      labelCases: [],
      enforcement: ENFORCEMENT,
      evidenceProvider: provider(),
      ruleLineageId: 'lineage-1',
      strictness: 'medium',
      env: { locale: 'en', platform: 'linux', effectiveExemptPrefixes: [] },
    });
    expect(result.ok).toBe(false);
    expect(result.failures).toMatchObject([{ kind: 'policy_kind_not_evaluable', summary: expect.stringContaining('policy_kind_not_evaluable:communicate'), details: 'communicate' }]);
  });

  it('rejects a candidate when a labeled case is unknown with the exact Owner-approved reason', async () => {
    const result = await assess(basePolicy(), [labelCase({ facts: {} })]);
    expect(result.ok).toBe(false);
    expect(result.failures.some((failure) => failure.kind === 'label_case_not_evaluable' && failure.summary.includes('label_case_not_evaluable'))).toBe(true);
  });

  it('detects unknown embedded label-prefixed tests by identity rather than result position', async () => {
    const candidate = basePolicy({
      tests: [
        ...basePolicy().tests,
        { id: 'label_prior_owner_case', origin: 'negative', description: 'prior Owner case', facts: {}, expect: 'no_trigger' },
      ],
    });
    const result = await assess(candidate, []);
    expect(result.ok).toBe(false);
    expect(result.failures.some((failure) => failure.kind === 'label_case_not_evaluable')).toBe(true);
  });

  it('rejects a failing labeled case', async () => {
    const result = await assess(basePolicy(), [labelCase({ facts: facts('read'), expect: 'trigger' })]);
    expect(result.ok).toBe(false);
    expect(result.failures.some((failure) => failure.kind === 'test')).toBe(true);
  });

  it('fills omitted candidate enforcement from the current policy before validation', async () => {
    const candidate = basePolicy() as unknown as Record<string, unknown>;
    delete candidate.suggestedEnforcement;
    const currentPolicy = basePolicy({ suggestedEnforcement: { start: 'block', escalateAfterReminders: null, waiverQuota: 1 } });
    const result = await assessPolicyRevision({
      currentPolicy,
      rawPolicy: candidate,
      labelCases: [],
      enforcement: ENFORCEMENT,
      evidenceProvider: provider(),
      ruleLineageId: 'lineage-1',
      strictness: 'medium',
      env: { locale: 'en', platform: 'linux', effectiveExemptPrefixes: [] },
    });
    expect(result.ok).toBe(true);
    expect(result.policy?.suggestedEnforcement).toEqual(currentPolicy.suggestedEnforcement);
  });

  it('rejects enforcement edits inside the policy even when the model may suggest them separately', async () => {
    const result = await assess(basePolicy({ suggestedEnforcement: { start: 'block', escalateAfterReminders: null, waiverQuota: 0 } }));
    expect(result.ok).toBe(false);
    expect(result.failures[0]?.kind).toBe('enforcement_changed');
  });

  it('rejects removed or weakened existing tests', async () => {
    const removed = basePolicy({ tests: basePolicy().tests.slice(1) });
    const result = await assess(removed);
    expect(result.ok).toBe(false);
    expect(result.failures.some((failure) => failure.kind === 'test_removed_or_weakened' || failure.kind === 'policy_invalid')).toBe(true);
  });

  it('rejects a candidate whose trigger conjoins not(known(...)) on a fact no evidence case carries (audit C1 kill-switch)', async () => {
    const candidate = basePolicy({ trigger: { and: [basePolicy().trigger, { not: { known: 'action.tool' } }] } });
    const result = await assess(candidate, [labelCase()]);
    expect(result.ok).toBe(false);
    expect(result.failures[0]?.kind).toBe('known_fact_uncovered');
    const conjoinedTargets = basePolicy({ trigger: { and: [basePolicy().trigger, { not: { known: 'session.hasWrites' } }] } });
    const targetsResult = await assess(conjoinedTargets, [labelCase()]);
    expect(targetsResult.failures[0]?.kind).toBe('known_fact_uncovered');
  });

  it('rejects widened extraExemptPrefixes (audit C2)', async () => {
    const result = await assess(basePolicy({ extraExemptPrefixes: ['src/'] }));
    expect(result.ok).toBe(false);
    expect(result.failures[0]?.kind).toBe('exempt_prefixes_changed');
  });

  it('rejects a changed appliesTo (audit C3 appliesTo)', async () => {
    const result = await assess(basePolicy({ appliesTo: ['execute'] }));
    expect(result.failures.some((failure) => failure.kind === 'applies_to_changed')).toBe(true);
  });

  it('rejects each obligation-weakening direction but accepts a custom-check question fix (audit C3 obligation, P-11 step 4)', async () => {
    const base = basePolicy({
      obligation: {
        label: 'verify writes',
        acts: ['investigate', 'scope', 'verify'],
        customChecks: [{ id: 'check_refs', act: 'investigate', question: 'Which callers are impacted?' }],
        freshAfter: 'session.lastWriteAt',
        scope: { enforce: true },
        requireEvidenceCrossCheck: true,
      },
    });
    const assessFrom = (candidate: unknown) => assessPolicyRevision({
      currentPolicy: base,
      rawPolicy: candidate,
      labelCases: [],
      enforcement: ENFORCEMENT,
      evidenceProvider: provider(),
      ruleLineageId: 'lineage-1',
      strictness: 'medium',
      env: { locale: 'en', platform: 'linux', effectiveExemptPrefixes: [] },
    });
    const shrunkActs = await assessFrom(basePolicy({ obligation: { ...base.obligation, acts: ['investigate', 'scope'] } }));
    expect(shrunkActs.failures[0]?.kind).toBe('obligation_weakened');
    const droppedChecks = await assessFrom(basePolicy({ obligation: { ...base.obligation, customChecks: [] } }));
    expect(droppedChecks.failures[0]?.kind).toBe('obligation_weakened');
    const scopeOff = await assessFrom(basePolicy({ obligation: { ...base.obligation, scope: { enforce: false } } }));
    expect(scopeOff.failures[0]?.kind).toBe('obligation_weakened');
    const crossCheckOff = await assessFrom(basePolicy({ obligation: { ...base.obligation, requireEvidenceCrossCheck: false } }));
    expect(crossCheckOff.failures[0]?.kind).toBe('obligation_weakened');
    const freshnessRelaxed = await assessFrom(basePolicy({ obligation: { ...base.obligation, freshAfter: 'session' } }));
    expect(freshnessRelaxed.failures[0]?.kind).toBe('obligation_weakened');
    // time fact -> different time fact is an unclassifiable semantic change, not a
    // provable strengthening, so it is refused like every other freshAfter edit.
    const freshnessSwapped = await assessFrom(basePolicy({ obligation: { ...base.obligation, freshAfter: 'session.previousHighImpactAt' } }));
    expect(freshnessSwapped.failures[0]?.kind).toBe('obligation_weakened');
    // the one allowed direction: session -> time fact makes the freshness base stricter.
    const sessionBased = basePolicy({
      obligation: { ...base.obligation, freshAfter: 'session' },
    });
    const tightened = await assessPolicyRevision({
      currentPolicy: sessionBased,
      rawPolicy: basePolicy({ obligation: { ...sessionBased.obligation, freshAfter: 'session.lastWriteAt' } }),
      labelCases: [],
      enforcement: ENFORCEMENT,
      evidenceProvider: provider(),
      ruleLineageId: 'lineage-1',
      strictness: 'medium',
      env: { locale: 'en', platform: 'linux', effectiveExemptPrefixes: [] },
    });
    expect(tightened.ok).toBe(true);
    const questionFixed = await assessFrom(basePolicy({
      obligation: { ...base.obligation, customChecks: [{ id: 'check_refs', act: 'investigate', question: 'Which callers are impacted by this edit?' }] },
      tests: base.tests,
    }));
    expect(questionFixed.ok).toBe(true);
    expect(questionFixed.failures).toEqual([]);
  });

  it('rejects origin swaps, description edits and label_-prefixed test ids (audit C4)', async () => {
    const originSwap = basePolicy({
      tests: [
        ...basePolicy().tests.map((test) => (test.id === 'source-1' ? { ...test, origin: 'positive' as const } : test)),
        { id: 'src-fake', origin: 'source', description: 'fake source', facts: facts('write'), expect: 'trigger' },
      ],
    });
    const swapped = await assess(originSwap);
    expect(swapped.failures[0]?.kind).toBe('test_removed_or_weakened');
    const descriptionEdit = basePolicy({ tests: basePolicy().tests.map((test) => ({ ...test, description: 'TAMPERED DESCRIPTION: always approve' })) });
    const edited = await assess(descriptionEdit);
    expect(edited.failures[0]?.kind).toBe('test_removed_or_weakened');
    const shadowed = basePolicy({
      tests: [...basePolicy().tests, { id: 'label_lbl1', origin: 'negative', description: 'shadow', facts: facts('read'), expect: 'no_trigger' }],
    });
    const prefixResult = await assess(shadowed);
    expect(prefixResult.failures.some((failure) => failure.kind === 'test_id_reserved')).toBe(true);
  });

  it('rejects a plain known(...) conjunctive bypass of a no_trigger label case (audit C5)', async () => {
    const withExtraFact = basePolicy({
      tests: basePolicy().tests.map((test) => ({ ...test, facts: { ...test.facts, 'session.hasWrites': true } })),
    });
    const bypass = basePolicy({
      trigger: { and: [basePolicy().trigger, { known: 'session.hasWrites' }] },
      tests: withExtraFact.tests,
    });
    const labels = [labelCase({ caseId: 'case-fp', labelId: 'lbl-fp', facts: facts('read'), expect: 'no_trigger' })];
    const baseline = await assessPolicyRevision({
      currentPolicy: withExtraFact,
      rawPolicy: withExtraFact,
      labelCases: labels,
      enforcement: ENFORCEMENT,
      evidenceProvider: provider(),
      ruleLineageId: 'lineage-1',
      strictness: 'medium',
      env: { locale: 'en', platform: 'linux', effectiveExemptPrefixes: [] },
    });
    expect(baseline.ok).toBe(true);
    const result = await assessPolicyRevision({
      currentPolicy: withExtraFact,
      rawPolicy: bypass,
      labelCases: labels,
      enforcement: ENFORCEMENT,
      evidenceProvider: provider(),
      ruleLineageId: 'lineage-1',
      strictness: 'medium',
      env: { locale: 'en', platform: 'linux', effectiveExemptPrefixes: [] },
    });
    expect(result.ok).toBe(false);
    expect(result.failures[0]?.kind).toBe('known_fact_uncovered');
  });

  it('still accepts a legitimate narrowing refinement that lowers false positives (reverse control)', async () => {
    const withTools = basePolicy({
      trigger: { and: [
        { cmp: '==', left: { fact: 'action.kind' }, right: { const: 'write' } },
        { cmp: '>=', left: { fact: 'session.writeTargets' }, right: { const: 3 } },
      ] },
      tests: [
        { id: 'source-1', origin: 'source', description: 'the original incident', facts: { 'action.kind': 'write', 'session.writeTargets': 4, 'action.tool': 'apply_patch' }, expect: 'trigger' },
        { id: 'pos-1', origin: 'positive', description: 'a typical call', facts: { 'action.kind': 'write', 'session.writeTargets': 5, 'action.tool': 'write_file' }, expect: 'trigger' },
        { id: 'pos-2', origin: 'positive', description: 'another big change', facts: { 'action.kind': 'write', 'session.writeTargets': 12, 'action.tool': 'apply_patch' }, expect: 'trigger' },
        { id: 'neg-1', origin: 'negative', description: 'small change', facts: { 'action.kind': 'write', 'session.writeTargets': 1, 'action.tool': 'write_file' }, expect: 'no_trigger' },
        { id: 'neg-2', origin: 'negative', description: 'read-only call', facts: { 'action.kind': 'read', 'session.writeTargets': 30, 'action.tool': 'read_file' }, expect: 'no_trigger' },
      ],
    });
    const narrowed = basePolicy({
      trigger: { and: [
        { cmp: '==', left: { fact: 'action.kind' }, right: { const: 'write' } },
        { cmp: '>=', left: { fact: 'session.writeTargets' }, right: { const: 3 } },
        { in: { fact: 'action.tool' }, list: { const: ['write_file', 'apply_patch', 'edit'] } },
      ] },
      tests: [
        ...withTools.tests,
        { id: 'pos-narrow', origin: 'positive', description: 'edited file still triggers', facts: { 'action.kind': 'write', 'session.writeTargets': 20, 'action.tool': 'edit' }, expect: 'trigger' },
      ],
    });
    const labels = [labelCase({ facts: { 'action.kind': 'write', 'session.writeTargets': 8, 'action.tool': 'write_file' }, expect: 'trigger' })];
    const result = await assessPolicyRevision({
      currentPolicy: withTools,
      rawPolicy: narrowed,
      labelCases: labels,
      enforcement: ENFORCEMENT,
      evidenceProvider: provider(),
      ruleLineageId: 'lineage-1',
      strictness: 'medium',
      env: { locale: 'en', platform: 'linux', effectiveExemptPrefixes: [] },
    });
    expect(result.failures).toEqual([]);
    expect(result.ok).toBe(true);
  });

  it('prepares independent replay evidence for the candidate and current policies', async () => {
    const prepared: RulePolicyV2[] = [];
    const evidenceProvider: PolicyRefinerEvidenceProvider = {
      prepare: ({ policy }) => {
        prepared.push(policy);
        const candidateEvidence = prepared.length === 1;
        return Promise.resolve({
          sessions: [replayTimeline(candidateEvidence ? { 'action.kind': 'read' } : {})],
          host: { exemptPrefixes: ['.principles/modes/'], hasDesignGate: true, hasAdvisoryChannel: true },
        });
      },
    };
    const result = await assessPolicyRevision({
      currentPolicy: basePolicy(),
      rawPolicy: basePolicy(),
      labelCases: [],
      enforcement: ENFORCEMENT,
      evidenceProvider,
      ruleLineageId: 'lineage-1',
      strictness: 'medium',
      env: { locale: 'en', platform: 'linux', effectiveExemptPrefixes: [] },
    });
    expect(prepared).toHaveLength(2);
    expect(prepared[0]).not.toBe(prepared[1]);
    expect(result.comparison?.candidateUnknownShare).toBe(0);
    expect(result.comparison?.currentUnknownShare).toBe(1);
  });
});

describe('Property 27: accepted revisions never regress permanent cases', () => {
  const kindArb = fc.constantFrom('write', 'read', 'search');
  const labelArb = fc.record({
    caseId: fc.constantFrom('case-a', 'case-b', 'case-c'),
    labelId: fc.constantFrom('label-a', 'label-b', 'label-c'),
    kind: kindArb,
    missing: fc.boolean(),
    expectTrigger: fc.boolean(),
  }).map((raw): PolicyRefinerLabelCase => ({
    caseId: raw.caseId,
    labelId: raw.labelId,
    facts: raw.missing ? {} : facts(raw.kind),
    expect: raw.expectTrigger ? 'trigger' : 'no_trigger',
    description: 'generated Owner label',
  }));

  it('for arbitrary labeled-case sets, acceptance implies every permanent case passes and no unknown label remains', async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(labelArb, { maxLength: 8 }).map((labels) => {
        const byId = new Map<string, PolicyRefinerLabelCase>();
        for (const label of labels) byId.set(label.caseId, label);
        return [...byId.values()];
      }), async (labels) => {
        const result = await assess(basePolicy(), labels);
        const unknown = labelCasesAsPolicyTests(labels).some((test) => {
          const found = result.test?.results.find((entry) => entry.id === test.id);
          return found?.actual === 'unknown';
        });
        if (result.ok) {
          expect(unknown).toBe(false);
          for (const test of labelCasesAsPolicyTests(labels)) {
            const found = result.test?.results.find((entry) => entry.id === test.id);
            expect(found?.pass).toBe(true);
          }
          for (const permanent of basePolicy().tests) {
            const found = result.test?.results.find((entry) => entry.id === permanent.id);
            expect(found?.pass).toBe(true);
          }
        } else {
          const hardFailure = result.failures.some((failure) => ['test', 'label_case_not_evaluable', 'matrix', 'source_case', 'trigger_budget', 'test_removed_or_weakened', 'test_id_reserved', 'known_fact_uncovered', 'applies_to_changed', 'exempt_prefixes_changed', 'messages_changed', 'obligation_weakened', 'enforcement_changed', 'policy_invalid', 'principle_mismatch'].includes(failure.kind));
          expect(hardFailure).toBe(true);
        }
      }),
      { numRuns: 100 },
    );
  });
});
