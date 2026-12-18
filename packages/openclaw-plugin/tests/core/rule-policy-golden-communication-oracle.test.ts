/**
 * Golden replay oracle for the first completion/coverage RuleCode boundary.
 *
 * Rows 215/1686/1896 are production provenance anchors. The params are
 * intentionally sanitized: this oracle tests routing and mechanical facts, not
 * the prose content of Owner-visible messages. Session/tool-use identifiers and
 * the workspace path are pseudonymized because this is a public repository;
 * row ids, tool names, and relative ordering carry the provenance needed for this
 * mechanical oracle; timestamps are synthetic but preserve the production order.
 */
import { describe, expect, it } from 'vitest';
import {
  assessRulePolicyProductionRoute,
  buildPolicyReplaySessionTimelines,
  reconstructPolicySourceCaseFromRows,
  type PolicyReplayTrajectoryRow,
} from '@principles/host-runtime';
import {
  evaluatePolicy,
  runPolicyTests,
  simulatePolicyReplay,
  validateRulePolicyV2,
  type PolicyEnv,
  type RulePolicyV2,
} from '@principles/core/runtime/internalization/rule-policy-gate';
import type { FactId } from '@principles/core/runtime/internalization/rule-policy-facts';
import type { ModeStateFact } from '@principles/core/runtime/internalization/rule-context-v2';
import { OPENCLAW_TOOL_SEMANTICS } from '../../src/constants/tool-semantics.js';

const SESSION = 'golden-pseudonymized-session';
const PROJECT = 'D:\\pd-golden-workspace';

const GOLDEN_ROWS: readonly PolicyReplayTrajectoryRow[] = [
  {
    id: 215,
    sessionId: SESSION,
    toolName: 'message',
    outcome: 'success',
    paramsJson: '{}',
    createdAt: '2026-01-01T00:00:00.000Z',
    projectDir: PROJECT,
    hostKind: 'openclaw',
    toolUseId: 'golden-tool-use-215',
  },
  {
    id: 1686,
    sessionId: SESSION,
    toolName: 'progress_card',
    outcome: 'success',
    paramsJson: '{}',
    createdAt: '2026-01-01T00:01:00.000Z',
    projectDir: PROJECT,
    hostKind: 'openclaw',
    toolUseId: 'golden-tool-use-1686',
  },
  {
    id: 1896,
    sessionId: SESSION,
    toolName: 'progress_card',
    outcome: 'success',
    paramsJson: '{}',
    createdAt: '2026-01-01T00:02:00.000Z',
    projectDir: PROJECT,
    hostKind: 'openclaw',
    toolUseId: 'golden-tool-use-1896',
  },
];

/**
 * Every production message/progress_card row in the same pseudonymized session,
 * in production order. Payloads stay empty: this fixture measures traffic-shape
 * noise of mechanical triggers, never the prose content of Owner-visible messages.
 */
const COMMUNICATION_TRAFFIC_ROWS: readonly PolicyReplayTrajectoryRow[] = ([
  [215, 'message'],
  [219, 'message'],
  [256, 'progress_card'],
  [781, 'progress_card'],
  [797, 'message'],
  [799, 'progress_card'],
  [801, 'progress_card'],
  [925, 'progress_card'],
  [1051, 'message'],
  [1053, 'progress_card'],
  [1084, 'progress_card'],
  [1087, 'progress_card'],
  [1126, 'progress_card'],
  [1146, 'progress_card'],
  [1150, 'progress_card'],
  [1543, 'progress_card'],
  [1682, 'progress_card'],
  [1686, 'progress_card'],
  [1896, 'progress_card'],
  [1898, 'progress_card'],
  [2059, 'progress_card'],
  [2073, 'progress_card'],
  [2272, 'progress_card'],
] as const).map(([id, toolName], index): PolicyReplayTrajectoryRow => ({
  id,
  sessionId: SESSION,
  toolName,
  outcome: 'success',
  paramsJson: '{}',
  createdAt: new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString(),
  projectDir: PROJECT,
  hostKind: 'openclaw',
  toolUseId: `golden-tool-use-${id}`,
}));

function policyWithTrigger(trigger: RulePolicyV2['trigger']): RulePolicyV2 {
  return {
    version: 2,
    principleId: 'P-GOLDEN-COMMUNICATION-ORACLE',
    appliesTo: ['communicate'],
    trigger,
    obligation: {
      label: 'coverage reconciliation probe',
      acts: ['verify'],
      customChecks: [],
      freshAfter: 'session',
      scope: { enforce: false },
      requireEvidenceCrossCheck: false,
    },
    suggestedEnforcement: { start: 'observe', escalateAfterReminders: null, waiverQuota: 0 },
    extraExemptPrefixes: [],
    messages: { why: 'golden oracle probe' },
    tests: [],
  };
}

const env: PolicyEnv = {
  locale: 'zh-CN',
  platform: 'win32',
  ruleId: 'golden-communication-oracle',
  effectiveExemptPrefixes: [],
};

function reconstruct(policy: RulePolicyV2, toolCallId: number) {
  const reconstructed = reconstructPolicySourceCaseFromRows({
    rows: COMMUNICATION_TRAFFIC_ROWS,
    toolCallId,
    policy,
    options: {
      toolSemantics: OPENCLAW_TOOL_SEMANTICS,
      platform: 'win32',
      neededFactIds: new Set<FactId>(['action.kind', 'action.tool']),
      allowNonAdmittedRoute: true,
    },
  });
  expect(reconstructed, `row ${toolCallId} must reconstruct`).not.toBeNull();
  return reconstructed!;
}

function validMessageCandidate(): RulePolicyV2 {
  const draft = policyWithTrigger({
    cmp: '==',
    left: { fact: 'action.tool' },
    right: { const: 'message' },
  });
  const caseFor = (toolCallId: number, origin: 'source' | 'positive' | 'negative', expect: 'trigger' | 'no_trigger') => ({
    id: `${origin}-${toolCallId}`,
    origin,
    description: `production row ${toolCallId} (${origin} expression case)`,
    facts: reconstruct(draft, toolCallId).facts,
    expect,
  });
  const tests: RulePolicyV2['tests'] = [
    caseFor(215, 'source', 'trigger'),
    caseFor(219, 'positive', 'trigger'),
    caseFor(797, 'positive', 'trigger'),
    caseFor(1686, 'negative', 'no_trigger'),
    caseFor(1896, 'negative', 'no_trigger'),
  ];
  return { ...draft, tests };
}

function replayAbsentModeState(): ModeStateFact {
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

function measureCommunicationTraffic(policy: RulePolicyV2) {
  const timelines = buildPolicyReplaySessionTimelines(COMMUNICATION_TRAFFIC_ROWS, policy, {
    toolSemantics: OPENCLAW_TOOL_SEMANTICS,
    platform: 'win32',
    allowNonAdmittedRoute: true,
  });
  expect(timelines).toHaveLength(1);
  const modeState = replayAbsentModeState();
  const evaluations = timelines[0]!.calls.map((call) => ({
    toolCallId: call.toolCallId,
    toolName: call.input.action.toolName,
    evaluation: evaluatePolicy({
      policy,
      enforcement: policy.suggestedEnforcement,
      input: call.input,
      facts: call.facts,
      modeState,
      env,
    }),
  }));
  const summarize = (toolName: 'message' | 'progress_card') => {
    const rows = evaluations.filter((entry) => entry.toolName === toolName);
    return {
      total: rows.length,
      triggerTrue: rows.filter((entry) => entry.evaluation.exprResult === 'true').length,
      observe: rows.filter((entry) => entry.evaluation.conclusion === 'observe').length,
      remind: rows.filter((entry) => entry.evaluation.conclusion === 'remind').length,
      block: rows.filter((entry) => entry.evaluation.conclusion === 'block').length,
      notTriggered: rows.filter((entry) => entry.evaluation.conclusion === 'not_triggered').length,
      unknown: rows.filter((entry) => entry.evaluation.conclusion === 'unknown').length,
    };
  };
  return {
    replay: simulatePolicyReplay(policy, timelines, env),
    message: summarize('message'),
    progressCard: summarize('progress_card'),
  };
}

describe('golden communication oracle — production rows 215/1686/1896', () => {
  it('proves the current production route never admits message/progress_card delivery moments', () => {
    const assessments = GOLDEN_ROWS.map((row) => assessRulePolicyProductionRoute({
      toolName: row.toolName,
      params: {},
      projectDir: row.projectDir,
      toolSemantics: OPENCLAW_TOOL_SEMANTICS,
      platform: 'win32',
    }));

    expect(assessments.map((entry) => ({
      toolName: entry.toolName,
      canonicalKind: entry.canonicalKind,
      admitted: entry.admitted,
      reason: entry.reason,
    }))).toEqual([
      { toolName: 'message', canonicalKind: 'communicate', admitted: false, reason: 'canonical_kind_not_evaluable' },
      { toolName: 'progress_card', canonicalKind: 'communicate', admitted: false, reason: 'canonical_kind_not_evaluable' },
      { toolName: 'progress_card', canonicalKind: 'communicate', admitted: false, reason: 'canonical_kind_not_evaluable' },
    ]);
  });

  it('reconstructs mechanical action facts through the production replay seam', () => {
    const probe = policyWithTrigger({ const: true });
    const rows = [215, 1686, 1896].map((id) => reconstruct(probe, id));
    expect(rows.map((row) => row.facts['action.kind'])).toEqual(['communicate', 'communicate', 'communicate']);
    expect(rows.map((row) => row.facts['action.tool'])).toEqual(['message', 'progress_card', 'progress_card']);
  });

  it('shows expression-level evidence is not sufficient evidence of production reachability', () => {
    // This is now a schema-valid candidate policy, but production routing still
    // refuses the communicate family. The pair of results is the oracle's point:
    // expression reachability and production reachability are separate facts.
    const messageTriggerProbe = policyWithTrigger({
      cmp: '==',
      left: { fact: 'action.tool' },
      right: { const: 'message' },
    });
    const cases = [215, 1686, 1896].map((id) => {
      const source = reconstruct(messageTriggerProbe, id);
      const isSourceNegative = id === 215;
      return {
        id: `golden-${id}`,
        origin: (isSourceNegative ? 'source' : 'negative') as const,
        description: `golden row ${id}${isSourceNegative ? ' (Owner-labelled negative behavior)' : ' (Owner-labelled positive behavior; no-trigger case for this probe)'}`,
        facts: source.facts,
        expect: (isSourceNegative ? 'trigger' : 'no_trigger') as const,
      };
    });
    const report = runPolicyTests(messageTriggerProbe, cases, env);
    expect(report.failed).toBe(0);
    expect(report.results.map((result) => [result.id, result.actual])).toEqual([
      ['golden-215', 'true'],
      ['golden-1686', 'false'],
      ['golden-1896', 'false'],
    ]);

    const route = assessRulePolicyProductionRoute({
      toolName: 'message',
      params: {},
      projectDir: PROJECT,
      toolSemantics: OPENCLAW_TOOL_SEMANTICS,
      platform: 'win32',
    });
    expect(route.admitted).toBe(false);
  });

  it('replays a schema-valid observe candidate through the real replay engine and measures row-level conclusions', () => {
    const messageTriggerProbe = validMessageCandidate();
    const validity = validateRulePolicyV2(messageTriggerProbe);
    expect(validity.ok ? [] : validity.errors).toEqual([]);
    const timelines = buildPolicyReplaySessionTimelines(GOLDEN_ROWS, messageTriggerProbe, {
      toolSemantics: OPENCLAW_TOOL_SEMANTICS,
      platform: 'win32',
      allowNonAdmittedRoute: true,
    });
    expect(timelines).toHaveLength(1);
    expect(timelines[0]?.calls.map((call) => [call.toolCallId, call.input.action.canonicalKind])).toEqual([
      [215, 'communicate'],
      [1686, 'communicate'],
      [1896, 'communicate'],
    ]);

    const report = simulatePolicyReplay(messageTriggerProbe, timelines, env);
    expect(report.simulatedEnforcement.start).toBe('observe');
    expect(report.sessionsWithApplicableActions).toBe(1);
    expect(report.sessionsFirstTriggered).toBe(1);
    expect(report.applicableJudgements).toBe(3);
    expect(report.unknownJudgements).toBe(0);
    expect(report.targetUnprovenJudgements).toBe(0);
    expect(report.firstTriggers).toEqual([
      expect.objectContaining({
        toolCallId: 215,
        sequence: 1,
        cause: 'trigger',
        conclusion: 'observe',
        reason: 'obligation_unmet',
      }),
    ]);
  });

  it('measures ordinary communication-traffic noise for narrow and broad candidate triggers', () => {
    const narrowMessageCandidate = validMessageCandidate();
    const broadCommunicationCandidate = policyWithTrigger({
      cmp: '==',
      left: { fact: 'action.kind' },
      right: { const: 'communicate' },
    });

    expect(measureCommunicationTraffic(narrowMessageCandidate)).toEqual({
      replay: expect.objectContaining({
        sessionsWithApplicableActions: 1,
        sessionsFirstTriggered: 1,
        applicableJudgements: 23,
        unknownJudgements: 0,
        targetUnprovenJudgements: 0,
      }),
      message: { total: 4, triggerTrue: 4, observe: 4, remind: 0, block: 0, notTriggered: 0, unknown: 0 },
      progressCard: { total: 19, triggerTrue: 0, observe: 0, remind: 0, block: 0, notTriggered: 19, unknown: 0 },
    });

    expect(measureCommunicationTraffic(broadCommunicationCandidate)).toEqual({
      replay: expect.objectContaining({
        sessionsWithApplicableActions: 1,
        sessionsFirstTriggered: 1,
        applicableJudgements: 23,
        unknownJudgements: 0,
        targetUnprovenJudgements: 0,
      }),
      message: { total: 4, triggerTrue: 4, observe: 4, remind: 0, block: 0, notTriggered: 0, unknown: 0 },
      progressCard: { total: 19, triggerTrue: 19, observe: 19, remind: 0, block: 0, notTriggered: 0, unknown: 0 },
    });
  });
});

