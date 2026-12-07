import { MODE_DECLARATION_EXEMPT_PREFIXES } from '../rule-policy/mode-declaration.js';
/** Shared valid RulePolicy artifact fixture for consumer-boundary tests. */
export function validPolicyArtifact(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const testCase = (input: { id: string; origin: 'source' | 'positive' | 'negative'; count: number; expectation: 'trigger' | 'no_trigger' }) => ({
    id: input.id,
    origin: input.origin,
    description: input.id,
    facts: { 'session.writeTargets': input.count },
    expect: input.expectation,
  });
  return {
    ruleId: 'rule-policy-eval',
    ruleLineageId: 'lineage-policy-eval',
    rulePolicy: {
      version: 2,
      principleId: 'a1100000-0000-4000-8000-000000000099',
      appliesTo: ['write'],
      trigger: { cmp: '>=', left: { fact: 'session.writeTargets' }, right: { const: 3 } },
      obligation: {
        label: 'investigate broad writes',
        acts: ['investigate'],
        customChecks: [],
        freshAfter: 'session',
        scope: { enforce: false },
        requireEvidenceCrossCheck: false,
      },
      suggestedEnforcement: { start: 'remind', escalateAfterReminders: null, waiverQuota: 1 },
      extraExemptPrefixes: [],
      messages: { why: 'broad writes need investigation' },
      tests: [
        testCase({ id: 'source-case', origin: 'source', count: 3, expectation: 'trigger' }),
        testCase({ id: 'positive-three', origin: 'positive', count: 3, expectation: 'trigger' }),
        testCase({ id: 'positive-four', origin: 'positive', count: 4, expectation: 'trigger' }),
        testCase({ id: 'negative-one', origin: 'negative', count: 1, expectation: 'no_trigger' }),
        testCase({ id: 'negative-two', origin: 'negative', count: 2, expectation: 'no_trigger' }),
      ],
    },
    factCatalogVersion: 1,
    actRegistryVersion: 1,
    meta: { ruleId: 'rule-policy-eval', versionSequence: 1, ruleLineageId: 'lineage-policy-eval' },
    inputContract: { hostCapabilities: { hasDesignGate: true, hasAdvisoryChannel: true, exemptPrefixes: [...MODE_DECLARATION_EXEMPT_PREFIXES] } },
    generationReport: {
      rounds: 1,
      strictness: 'medium',
      triggerBudget: 0.25,
      attempts: [{ round: 1, failures: [] }],
      final: {
        test: {
          total: 5,
          passed: 5,
          failed: 0,
          results: [
            { id: 'source-case', origin: 'source', expected: 'trigger', actual: 'true', pass: true, unknownFactIds: [] },
            { id: 'positive-three', origin: 'positive', expected: 'trigger', actual: 'true', pass: true, unknownFactIds: [] },
            { id: 'positive-four', origin: 'positive', expected: 'trigger', actual: 'true', pass: true, unknownFactIds: [] },
            { id: 'negative-one', origin: 'negative', expected: 'no_trigger', actual: 'false', pass: true, unknownFactIds: [] },
            { id: 'negative-two', origin: 'negative', expected: 'no_trigger', actual: 'false', pass: true, unknownFactIds: [] },
          ],
        },
        matrixFailures: [],
        replay: {
          sourceCaseTriggered: true,
          sourceCaseMissingFactIds: [],
          sessionsWithApplicableActions: 0,
          sessionsFirstTriggered: 0,
          triggerShare: 0,
          unknownShare: 0,
          targetUnprovenShare: 0,
          applicableJudgements: 0,
          unknownJudgements: 0,
          targetUnprovenJudgements: 0,
          simulatedEnforcement: { start: 'remind', escalateAfterReminders: null, waiverQuota: 1 },
          simulatedEnforcementSource: 'suggested',
          firstTriggers: [],
          samples: [],
        },
      },
    },
    ...overrides,
  };
}
