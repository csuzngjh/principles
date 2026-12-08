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
      platform: 'win32',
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
});
