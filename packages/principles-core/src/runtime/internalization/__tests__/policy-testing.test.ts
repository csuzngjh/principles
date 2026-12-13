import { describe, expect, it } from 'vitest';
import type { PolicyEnv } from '../rule-policy/policy-evaluator.js';
import {
  buildPolicyCaseMatrix,
  runPolicyCaseMatrix,
  runPolicyTests,
  policyKindNotEvaluableOf,
  MATRIX_EVALUABLE_KINDS,
} from '../rule-policy/policy-testing.js';
import type { PolicyMatrixBuild } from '../rule-policy/policy-testing.js';
import { MODE_DECLARATION_EXEMPT_PREFIXES } from '../rule-policy/mode-declaration.js';
import type { Expr } from '../rule-policy/rule-expression.js';
import type { PolicyTestCase, RulePolicyV2 } from '../rule-policy/rule-policy.js';

const ENV: PolicyEnv = { locale: 'en', platform: 'linux', ruleId: 'rule-test', effectiveExemptPrefixes: [] };

function testCase(id: string, expectation: 'trigger' | 'no_trigger', facts: PolicyTestCase['facts']): PolicyTestCase {
  return { id, origin: 'positive', description: id, facts, expect: expectation };
}

function withOrigin(test: PolicyTestCase, origin: PolicyTestCase['origin']): PolicyTestCase {
  return { ...test, origin };
}

function policy(trigger: Expr, tests: readonly PolicyTestCase[] = []): RulePolicyV2 {
  return {
    version: 2,
    principleId: 'P-test',
    appliesTo: ['write'],
    trigger,
    obligation: {
      label: 'test rule',
      acts: ['investigate'],
      customChecks: [],
      freshAfter: 'session',
      scope: { enforce: false },
      requireEvidenceCrossCheck: false,
    },
    suggestedEnforcement: { start: 'remind', escalateAfterReminders: null, waiverQuota: 1 },
    extraExemptPrefixes: [],
    messages: { why: 'test trigger' },
    tests,
  };
}

describe('runPolicyTests', () => {
  const subject = policy({ cmp: '>=', left: { fact: 'session.writeTargets' }, right: { const: 3 } }, [
    withOrigin(testCase('source-triggers', 'trigger', { 'session.writeTargets': 3 }), 'source'),
    testCase('positive-small-change', 'no_trigger', { 'session.writeTargets': 1 }),
  ]);

  it('passes true trigger cases and false no-trigger cases', () => {
    const report = runPolicyTests(subject, [], ENV);
    expect(report).toMatchObject({ total: 2, passed: 2, failed: 0 });
    expect(report.results.map((result) => result.pass)).toEqual([true, true]);
  });

  it('treats a missing fact as unknown, neither true nor a pass', () => {
    const missing = policy(subject.trigger, [withOrigin(testCase('unknown-case', 'trigger', {}), 'source')]);
    const report = runPolicyTests(missing, [], ENV);
    expect(report.failed).toBe(1);
    expect(report.results[0]).toMatchObject({ actual: 'unknown', pass: false, unknownFactIds: ['session.writeTargets'] });
  });

  it('runs extra permanent cases with artifact cases', () => {
    const report = runPolicyTests(subject, [withOrigin(testCase('owner-negative', 'no_trigger', { 'session.writeTargets': 0 }), 'negative')], ENV);
    expect(report.total).toBe(3);
    expect(report.results[2]).toMatchObject({ id: 'owner-negative', pass: true });
  });
});

describe('buildPolicyCaseMatrix', () => {
  it('covers every fixed evaluator behavior and all generated cases pass', () => {
    const subject = policy({ const: true }, [withOrigin(testCase('source-triggers', 'trigger', {}), 'source')]);
    const build = buildPolicyCaseMatrix(subject, { start: 'remind', escalateAfterReminders: null, waiverQuota: 1 }, { exemptPrefixes: MODE_DECLARATION_EXEMPT_PREFIXES });
    expect(build.evaluable).toBe(true);
    if (!build.evaluable) return;
    expect(build.cases.map((entry) => entry.id)).toEqual([
      'recovery-control',
      'mode-file-exempt',
      'target-unproven',
      'unknown-trigger',
      'enforcement-observe',
      'enforcement-remind',
      'enforcement-block',
      'reminder-below-escalation',
      'reminder-at-escalation',
      'waiver-active',
      'waiver-stale-freshness',
      'freshness-unknown',
      'scope-inside',
      'scope-outside-trigger-false',
    ]);
    const results = runPolicyCaseMatrix(build.cases);
    expect(results.filter((result) => !result.pass)).toEqual([]);
  });

  it('mode-file-exempt is red when the host default is omitted', () => {
    const subject = policy({ const: true });
    const build = buildPolicyCaseMatrix(subject, { start: 'block', escalateAfterReminders: null, waiverQuota: 1 }, { exemptPrefixes: [] });
    expect(build.evaluable).toBe(true);
    if (!build.evaluable) return;
    const result = runPolicyCaseMatrix(build.cases).find((entry) => entry.id === 'mode-file-exempt');
    expect(result).toMatchObject({ pass: false, actual: { conclusion: 'block' } });
  });
});

// Regression for the audited P1: the fixed matrix hard-coded the write canonical kind,
// a 2026-01-02 NOW, and no designGateResolution, so three legal P-5 template shapes
// (execute-only, time-valued freshAfter, escalate obligation) could never pass the
// generation/refinement/activation gate.
describe('buildPolicyCaseMatrix derives cases from the policy shape', () => {
  const ENFORCEMENT = { start: 'remind', escalateAfterReminders: null, waiverQuota: 1 } as const;
  const HOST = { exemptPrefixes: MODE_DECLARATION_EXEMPT_PREFIXES };

  function shapedPolicy(overrides: Partial<RulePolicyV2>): RulePolicyV2 {
    return { ...policy({ const: true }), ...overrides };
  }

  function expectWholeMatrixPasses(subject: RulePolicyV2): void {
    const build: PolicyMatrixBuild = buildPolicyCaseMatrix(subject, ENFORCEMENT, HOST);
    expect(build.evaluable, build.evaluable ? '' : build.reason).toBe(true);
    const results = runPolicyCaseMatrix(build.evaluable ? build.cases : []);
    const failed = results.filter((result) => !result.pass);
    expect(failed).toEqual([]);
  }

  it('an execute-only rule passes the whole matrix and skips write-specific cases', () => {
    const subject = shapedPolicy({
      appliesTo: ['execute'],
      trigger: { cmp: '==', left: { fact: 'action.kind' }, right: { const: 'execute' } },
      tests: [
        withOrigin(testCase('source-execute', 'trigger', { 'action.kind': 'execute' }), 'source'),
        withOrigin(testCase('negative-write', 'no_trigger', { 'action.kind': 'write' }), 'negative'),
      ],
    });
    const build = buildPolicyCaseMatrix(subject, ENFORCEMENT, HOST);
    expect(build.evaluable).toBe(true);
    if (!build.evaluable) return;
    expect(build.cases.map((entry) => entry.id)).not.toContain('mode-file-exempt');
    expect(build.cases.map((entry) => entry.id)).not.toContain('target-unproven');
    expect(build.cases.every((entry) => entry.turnEnd === undefined && entry.input.action.canonicalKind === 'execute')).toBe(true);
    expectWholeMatrixPasses(subject);
  });

  it('an agent-only rule passes the whole matrix', () => {
    const subject = shapedPolicy({
      appliesTo: ['agent'],
      trigger: { cmp: '==', left: { fact: 'action.kind' }, right: { const: 'agent' } },
      tests: [withOrigin(testCase('source-agent', 'trigger', { 'action.kind': 'agent' }), 'source')],
    });
    expectWholeMatrixPasses(subject);
  });

  it('a time-valued freshAfter rule passes even when the source facts record a later real-world time', () => {
    const subject = shapedPolicy({
      obligation: { ...policy({ const: true }).obligation, freshAfter: 'session.lastWriteAt' },
      tests: [
        withOrigin(testCase('source-write', 'trigger', { 'session.writeTargets': 4, 'session.lastWriteAt': '2026-12-08T09:00:00.000Z' }), 'source'),
      ],
    });
    expectWholeMatrixPasses(subject);
  });

  it('a time-valued freshAfter rule passes when the artifact cases omit the freshness fact', () => {
    const subject = shapedPolicy({
      obligation: { ...policy({ const: true }).obligation, freshAfter: 'session.toolFailureStreakStartAt' },
      tests: [
        withOrigin(testCase('source-write', 'trigger', { 'session.writeTargets': 4 }), 'source'),
      ],
    });
    expectWholeMatrixPasses(subject);
  });

  it('an escalate-obligation rule passes the whole matrix', () => {
    const subject = shapedPolicy({
      obligation: { ...policy({ const: true }).obligation, acts: ['escalate'], requireEvidenceCrossCheck: false },
      tests: [withOrigin(testCase('source-write', 'trigger', { 'session.writeTargets': 4 }), 'source')],
    });
    expectWholeMatrixPasses(subject);
  });

  it('a write rule still runs every write-specific matrix case', () => {
    const subject = shapedPolicy({});
    const build = buildPolicyCaseMatrix(subject, ENFORCEMENT, HOST);
    expect(build.evaluable).toBe(true);
    if (!build.evaluable) return;
    const ids = build.cases.map((entry) => entry.id);
    expect(ids).toEqual([
      'recovery-control',
      'mode-file-exempt',
      'target-unproven',
      'unknown-trigger',
      'enforcement-observe',
      'enforcement-remind',
      'enforcement-block',
      'reminder-below-escalation',
      'reminder-at-escalation',
      'waiver-active',
      'waiver-stale-freshness',
      'freshness-unknown',
      'scope-inside',
      'scope-outside-trigger-false',
    ]);
  });

  // communicate is in the schema/replay vocabulary (#3005) but production RuleHost evaluation
  // admits no RuleHost input for it: the matrix must refuse with a named reason instead of
  // handing gates a case list whose every entry answers action_kind_not_applicable.
  it('a communicate-only rule is refused as policy_kind_not_evaluable instead of producing vacuous cases', () => {
    const subject = shapedPolicy({
      appliesTo: ['communicate'],
      trigger: { cmp: '==', left: { fact: 'action.kind' }, right: { const: 'communicate' } },
      tests: [
        withOrigin(testCase('source-comm', 'trigger', { 'action.kind': 'communicate' }), 'source'),
        withOrigin(testCase('negative-write', 'no_trigger', { 'action.kind': 'write' }), 'negative'),
      ],
    });
    expect(policyKindNotEvaluableOf(subject)).toBe('communicate');
    expect(MATRIX_EVALUABLE_KINDS).toEqual(['write', 'execute', 'agent', 'turn_end']);
    const build = buildPolicyCaseMatrix(subject, ENFORCEMENT, HOST);
    expect(build).toMatchObject({ evaluable: false, kind: 'communicate' });
    if (!build.evaluable) expect(build.reason).toContain('policy_kind_not_evaluable:communicate');
  });
});
