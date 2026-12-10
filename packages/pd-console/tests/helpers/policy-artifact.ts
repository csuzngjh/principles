import { MODE_DECLARATION_EXEMPT_PREFIXES } from '@principles/core/runtime/internalization/rule-policy-modes';

/** Valid RulePolicy artifact fixture shared by Console consumer tests. */
export function validPolicyArtifact(): Record<string, unknown> {
  return {
    ruleId: 'rule-policy-console',
    ruleLineageId: 'lineage-policy-console',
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
        { id: 'source-case', origin: 'source', description: 'source-case', facts: { 'session.writeTargets': 3 }, expect: 'trigger' },
        { id: 'positive-three', origin: 'positive', description: 'positive-three', facts: { 'session.writeTargets': 3 }, expect: 'trigger' },
        { id: 'positive-four', origin: 'positive', description: 'positive-four', facts: { 'session.writeTargets': 4 }, expect: 'trigger' },
        { id: 'negative-one', origin: 'negative', description: 'negative-one', facts: { 'session.writeTargets': 1 }, expect: 'no_trigger' },
        { id: 'negative-two', origin: 'negative', description: 'negative-two', facts: { 'session.writeTargets': 2 }, expect: 'no_trigger' },
      ],
    },
    factCatalogVersion: 1,
    actRegistryVersion: 1,
    meta: { ruleId: 'rule-policy-console', versionSequence: 1, ruleLineageId: 'lineage-policy-console' },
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
          judgementTriggerShare: 0,
          judgementTriggerApplicableJudgements: 0,
          judgementTriggerTriggeredJudgements: 0,
          judgementTriggerExcludedSessions: 0,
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
  };
}
