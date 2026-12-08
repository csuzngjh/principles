import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import {
  assessPolicyRevision,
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
  return { id, origin, description: id, facts: facts(kind), expect: kind === 'write' ? 'trigger' : 'no_trigger' };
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
  it('renders the verbatim P-11 contract with the fact and act registries', () => {
    const prompt = renderPolicyRefinerPrompt();
    expect(prompt).toContain('You improve an existing PD rule using evidence from how it behaved.');
    expect(prompt).toContain('never edit or drop a labeled case');
    expect(prompt).toContain('- action.kind (text):');
    expect(prompt).toContain('- verify:');
  });

  it('accepts revision and no_change outer shapes and rejects unknown fields', () => {
    const revision = validatePolicyRefinerOutput({ kind: 'revision', policy: {}, changeSummary: 'changed', evidenceUsed: ['label-1'], suggestedEnforcement: null });
    expect(revision.ok).toBe(true);
    const noChange = validatePolicyRefinerOutput({ kind: 'no_change', reason: 'insufficient evidence', factRequest: null });
    expect(noChange.ok).toBe(true);
    expect(validatePolicyRefinerOutput({ kind: 'no_change', reason: 'x', factRequest: null, extra: true }).ok).toBe(false);
  });
});

describe('assessPolicyRevision no-regression gate', () => {
  it('accepts an unchanged valid candidate with evaluable passing labeled cases', async () => {
    const result = await assess(basePolicy(), [labelCase()]);
    expect(result.failures).toEqual([]);
    expect(result.ok).toBe(true);
    expect(result.comparison?.candidateTriggerShare).toBe(result.comparison?.currentTriggerShare);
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
          const hardFailure = result.failures.some((failure) => ['test', 'label_case_not_evaluable', 'matrix', 'source_case', 'trigger_budget', 'test_removed_or_weakened', 'enforcement_changed', 'policy_invalid', 'principle_mismatch'].includes(failure.kind));
          expect(hardFailure).toBe(true);
        }
      }),
      { numRuns: 100 },
    );
  });
});
