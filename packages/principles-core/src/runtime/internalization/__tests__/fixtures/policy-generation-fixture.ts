/**
 * Shared RulePolicy-generation test fixtures (PRI-1338, task 21.2).
 *
 * One canonical valid policy + evidence provider + behavior pack so every
 * ArtificerRunner/adversarial-loop test migrated off the deleted free-code
 * generation path exercises the SAME known-good policy contract. The fixture
 * policy passes the real assessPolicyDraft pipeline (validate → tests → fixed
 * matrix → replay) against the fixture evidence provider; do not weaken it.
 */
import type { BehaviorExamplePack } from '../../behavior-example-pack.js';
import type { PolicyGenerationEvidenceProvider } from '../../artificer-policy-generation.js';
import type { RulePolicyV2 } from '../../rule-policy/rule-policy.js';
import type { ReplayTimelineCall } from '../../rule-policy/policy-replay.js';

export function fixtureFacts(kind: string): { readonly 'action.kind': string } {
  return { 'action.kind': kind };
}

function fixtureTestCase(input: { id: string; origin: 'source' | 'positive' | 'negative'; kind: string; expectTrigger: boolean }) {
  return { id: input.id, origin: input.origin, description: `${input.origin} ${input.id}`, facts: fixtureFacts(input.kind), expect: input.expectTrigger ? 'trigger' as const : 'no_trigger' as const };
}

export function fixturePolicy(overrides: Partial<RulePolicyV2> = {}): RulePolicyV2 {
  return {
    version: 2,
    principleId: 'fixture-principle',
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
      fixtureTestCase({ id: 'source-model', origin: 'source', kind: 'read', expectTrigger: true }),
      fixtureTestCase({ id: 'positive-a', origin: 'positive', kind: 'write', expectTrigger: true }),
      fixtureTestCase({ id: 'positive-b', origin: 'positive', kind: 'write', expectTrigger: true }),
      fixtureTestCase({ id: 'negative-a', origin: 'negative', kind: 'read', expectTrigger: false }),
      fixtureTestCase({ id: 'negative-b', origin: 'negative', kind: 'search', expectTrigger: false }),
    ],
    ...overrides,
  };
}

/** Model-facing generation output envelope for the P-5 loop. */
export function fixturePolicyModelOutput(overrides: Partial<RulePolicyV2> = {}) {
  return { kind: 'policy', policy: fixturePolicy(overrides), rationale: 'fixture policy' };
}

function fixtureCall(sequence: number, kind: string): ReplayTimelineCall {
  return {
    sequence,
    toolCallId: sequence,
    input: {
      action: { toolName: 'edit', normalizedPath: 'src/a.ts', paramsSummary: {}, canonicalKind: 'write', targetPaths: ['src/a.ts'] },
      workspace: { isRiskPath: false },
      session: { sessionId: `s${sequence}` },
      evolution: { epTier: 0 },
      derived: { estimatedLineChanges: 1, bashRisk: 'normal' },
    },
    facts: fixtureFacts(kind),
  };
}

export function fixturePolicyEvidenceProvider(): PolicyGenerationEvidenceProvider {
  const sourceCase = { id: 'source-1', origin: 'source' as const, description: 'PD reconstructed source case', facts: fixtureFacts('write'), expect: 'trigger' as const };
  return {
    prepareSource: () => Promise.resolve({ sourceCase }),
    prepare: () => Promise.resolve({
      sourceCase,
      sessions: [
        { sessionId: 's1', calls: [fixtureCall(1, 'write')] },
        { sessionId: 's2', calls: [fixtureCall(2, 'read')] },
        { sessionId: 's3', calls: [fixtureCall(3, 'read')] },
        { sessionId: 's4', calls: [fixtureCall(4, 'read')] },
      ],
      host: { exemptPrefixes: ['.principles/modes/'], hasDesignGate: true, hasAdvisoryChannel: true },
    }),
  };
}

export function fixtureBehaviorExamplePack(): BehaviorExamplePack {
  const ruleContext = {
    version: 2 as const,
    history: { status: 'available' as const, truncated: false, calls: [] },
    facts: { priorReadOfTarget: 'unknown' as const, readCount: 0, writeCount: 0, uniqueWritePathCount: 0, sameActionBlockCount: null },
  };
  return {
    sourceNegativeCase: { caseId: 'negative-1', kind: 'negative', toolName: 'edit', params: { path: 'src/a.ts' }, expectedDecision: 'block', ruleContext },
    ownerDesiredOutcome: 'verify writes',
    positiveCounterexamples: [
      { caseId: 'positive-1', kind: 'positive', toolName: 'read', params: { path: 'src/a.ts' }, expectedDecision: 'allow', ruleContext },
    ],
    evidenceRefs: ['pain:1', 'tool_call:1'],
    redactionNotes: [],
  };
}
