/**
 * Property 30: replay is read-only by construction and consistent with sequential
 * per-call judgement. The property compares the reported first enforced position
 * with an independent loop over the same reconstructed decision-point inputs.
 */
import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import type { ModeStateFact } from '../rule-context-v2.js';
import type { RuleHostInput } from '../rule-host-contracts.js';
import { evaluatePolicy, type PolicyEnv } from '../rule-policy/policy-evaluator.js';
import { simulatePolicyReplay, type SessionTimeline } from '../rule-policy/policy-replay.js';
import type { ExprFacts } from '../rule-policy/rule-expression.js';
import type { RulePolicyV2 } from '../rule-policy/rule-policy.js';

const ENV: PolicyEnv = { locale: 'en', platform: 'linux', ruleId: 'rule-property-30', effectiveExemptPrefixes: [] };

const POLICY: RulePolicyV2 = {
  version: 2,
  principleId: 'P-property-30',
  appliesTo: ['write'],
  trigger: { cmp: '>=', left: { fact: 'session.writeTargets' }, right: { const: 2 } },
  obligation: {
    label: 'large change',
    acts: ['investigate'],
    customChecks: [],
    freshAfter: 'session',
    scope: { enforce: false },
    requireEvidenceCrossCheck: false,
  },
  suggestedEnforcement: { start: 'remind', escalateAfterReminders: null, waiverQuota: 1 },
  extraExemptPrefixes: [],
  messages: { why: 'large changes need investigation' },
  tests: [
    { id: 'source-trigger', origin: 'source', description: 'source', facts: { 'session.writeTargets': 2 }, expect: 'trigger' },
    { id: 'positive-one', origin: 'positive', description: 'positive', facts: { 'session.writeTargets': 0 }, expect: 'no_trigger' },
    { id: 'positive-two', origin: 'positive', description: 'positive', facts: { 'session.writeTargets': 1 }, expect: 'no_trigger' },
    { id: 'negative-one', origin: 'negative', description: 'negative', facts: { 'session.writeTargets': 2 }, expect: 'trigger' },
    { id: 'negative-two', origin: 'negative', description: 'negative', facts: { 'session.writeTargets': 3 }, expect: 'trigger' },
  ],
};

function absentModeState(): ModeStateFact {
  return {
    version: 1,
    status: 'absent',
    acts: {},
    scopePaths: null,
    scopeRevision: null,
    latestSituationClass: null,
    waiversByRule: {},
    remindersByRule: {},
    declareHint: null,
    waiveHint: null,
    suggestedFile: null,
  };
}

function input(sequence: number): RuleHostInput {
  return {
    action: {
      toolName: 'edit',
      normalizedPath: `src/file-${sequence}.ts`,
      paramsSummary: {},
      canonicalKind: 'write',
      targetEvidence: 'structured_path',
      targetPaths: [`src/file-${sequence}.ts`],
    },
    workspace: { isRiskPath: false },
    session: { sessionId: 'session-property' },
    evolution: { epTier: 0 },
    derived: { estimatedLineChanges: 1, bashRisk: 'normal' },
  };
}

function facts(value: number | null): ExprFacts {
  return value === null ? {} : { 'session.writeTargets': value };
}

function independentFirstTrigger(timeline: SessionTimeline): number | null {
  for (const call of timeline.calls) {
    const evaluation = evaluatePolicy({
      policy: POLICY,
      enforcement: POLICY.suggestedEnforcement,
      input: call.input,
      facts: call.facts,
      modeState: absentModeState(),
      env: ENV,
    });
    if (evaluation.conclusion === 'observe' || evaluation.conclusion === 'remind' || evaluation.conclusion === 'block') return call.sequence;
  }
  return null;
}

describe('Property 30: replay consistency', () => {
  it('reported first trigger position equals sequential evaluatePolicy position', () => {
    const values = fc.array(fc.oneof(fc.integer({ min: 0, max: 3 }), fc.constant(null)), { minLength: 1, maxLength: 8 });
    fc.assert(fc.property(values, (timelineValues) => {
      const timeline: SessionTimeline = {
        sessionId: 'session-property',
        calls: timelineValues.map((value, index) => ({
          sequence: index + 1,
          toolCallId: index + 1,
          input: input(index + 1),
          facts: facts(value),
        })),
      };
      const report = simulatePolicyReplay(POLICY, [timeline], ENV);
      const expected = independentFirstTrigger(timeline);
      const actual = report.firstTriggers.length === 0 ? null : report.firstTriggers[0]?.sequence ?? null;
      expect(actual).toBe(expected);
    }), { numRuns: 100 });
  });

});