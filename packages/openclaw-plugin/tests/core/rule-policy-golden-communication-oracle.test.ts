/**
 * Golden replay oracle for the first completion/coverage RuleCode boundary.
 *
 * Rows 215/1686/1896 are production provenance anchors. The params are
 * intentionally sanitized: this oracle tests routing and mechanical facts, not
 * the prose content of Owner-visible messages. Keeping the rows structural
 * avoids turning the repository into a second store of private message text.
 */
import { describe, expect, it } from 'vitest';
import {
  assessRulePolicyProductionRoute,
  reconstructPolicySourceCaseFromRows,
  type PolicyReplayTrajectoryRow,
} from '@principles/host-runtime';
import {
  runPolicyTests,
  type PolicyEnv,
  type RulePolicyV2,
} from '@principles/core/runtime/internalization/rule-policy-gate';
import type { FactId } from '@principles/core/runtime/internalization/rule-policy-facts';
import { OPENCLAW_TOOL_SEMANTICS } from '../../src/constants/tool-semantics.js';

const SESSION = '548bde9a-88b8-47c2-9ea4-75e6beed816f';
const PROJECT = 'D:\\.openclaw\\workspace';

const GOLDEN_ROWS: readonly PolicyReplayTrajectoryRow[] = [
  {
    id: 215,
    sessionId: SESSION,
    toolName: 'message',
    outcome: 'success',
    paramsJson: '{}',
    createdAt: '2026-12-06T10:58:25.069Z',
    projectDir: PROJECT,
    hostKind: 'openclaw',
    toolUseId: 'tool_call:c7f38cce-994a-406c-b35f-27fab44a3f31:message:14',
  },
  {
    id: 1686,
    sessionId: SESSION,
    toolName: 'progress_card',
    outcome: 'success',
    paramsJson: '{}',
    createdAt: '2026-12-07T09:05:40.394Z',
    projectDir: PROJECT,
    hostKind: 'openclaw',
    toolUseId: 'tool_call:f9a69468-9475-48ed-b313-3f64e359324e:progress_card:66',
  },
  {
    id: 1896,
    sessionId: SESSION,
    toolName: 'progress_card',
    outcome: 'success',
    paramsJson: '{}',
    createdAt: '2026-12-07T10:10:58.971Z',
    projectDir: PROJECT,
    hostKind: 'openclaw',
    toolUseId: 'tool_call:8daa01f8-c5bd-4af7-9745-5c9df8ff50d9:progress_card:66',
  },
];

function policyWithTrigger(trigger: RulePolicyV2['trigger']): RulePolicyV2 {
  return {
    version: 2,
    principleId: 'P-GOLDEN-COMMUNICATION-ORACLE',
    appliesTo: ['write'],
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
    rows: GOLDEN_ROWS,
    toolCallId,
    policy,
    options: {
      toolSemantics: OPENCLAW_TOOL_SEMANTICS,
      platform: 'win32',
      neededFactIds: new Set<FactId>(['action.kind', 'action.tool']),
    },
  });
  expect(reconstructed, `row ${toolCallId} must reconstruct`).not.toBeNull();
  return reconstructed!;
}

describe('golden communication oracle — production rows 215/1686/1896', () => {
  it('proves the current production route never admits message/progress_card delivery moments', () => {
    const assessments = GOLDEN_ROWS.map((row) => assessRulePolicyProductionRoute({
      toolName: row.toolName,
      params: {},
      projectDir: row.projectDir,
      toolSemantics: OPENCLAW_TOOL_SEMANTICS,
    }));

    expect(assessments.map((entry) => ({
      toolName: entry.toolName,
      canonicalKind: entry.canonicalKind,
      admitted: entry.admitted,
      reason: entry.reason,
    }))).toEqual([
      { toolName: 'message', canonicalKind: 'other', admitted: false, reason: 'canonical_kind_not_evaluable' },
      { toolName: 'progress_card', canonicalKind: 'other', admitted: false, reason: 'canonical_kind_not_evaluable' },
      { toolName: 'progress_card', canonicalKind: 'other', admitted: false, reason: 'canonical_kind_not_evaluable' },
    ]);
  });

  it('reconstructs mechanical action facts through the production replay seam', () => {
    const probe = policyWithTrigger({ const: true });
    const rows = [215, 1686, 1896].map((id) => reconstruct(probe, id));
    expect(rows.map((row) => row.facts['action.kind'])).toEqual(['other', 'other', 'other']);
    expect(rows.map((row) => row.facts['action.tool'])).toEqual(['message', 'progress_card', 'progress_card']);
  });

  it('shows expression-level evidence is not sufficient evidence of production reachability', () => {
    // This is an expression probe, not an admissible production policy: the
    // current schema has no communication action family, so appliesTo cannot
    // yet name the surface this trigger is meant to govern.
    const messageTriggerProbe = policyWithTrigger({
      cmp: '==',
      left: { fact: 'action.tool' },
      right: { const: 'message' },
    });
    const cases = [215, 1686, 1896].map((id) => {
      const source = reconstruct(messageTriggerProbe, id);
      return {
        id: `golden-${id}`,
        origin: 'source' as const,
        description: `golden row ${id}`,
        facts: source.facts,
        expect: 'trigger' as const,
      };
    });
    const report = runPolicyTests(messageTriggerProbe, cases, env);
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
    });
    expect(route.admitted).toBe(false);
  });
});
