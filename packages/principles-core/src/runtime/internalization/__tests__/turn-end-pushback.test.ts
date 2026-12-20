import { describe, expect, it } from 'vitest';
import { buildToolSemanticRegistry } from '../tool-semantic-registry.js';
import type { ModeStateFact } from '../rule-context-v2.js';
import { analyzeTurnEndMessages, turnHasWritesFactValue, type CodeModeWriteRecognizer } from '../rule-policy/turn-end.js';
import { evaluateTurnEndPolicy, type PolicyEnv } from '../rule-policy/policy-evaluator.js';
import { renderTurnEndPushbackMessage } from '../rule-policy/policy-messages.js';
import { buildPolicyCaseMatrix, runPolicyCaseMatrix } from '../rule-policy/policy-testing.js';
import { simulatePolicyReplay } from '../rule-policy/policy-replay.js';
import { validateRulePolicyV2, type RulePolicyV2, type PolicyEnforcement } from '../rule-policy/rule-policy.js';

const registryResult = buildToolSemanticRegistry();
if (!registryResult.ok) throw new Error('baseline registry invalid');
const REGISTRY = registryResult.registry;
const ENV: PolicyEnv = { locale: 'zh-CN', platform: 'linux', ruleId: 'rule-turn-end', effectiveExemptPrefixes: ['.principles/', 'memory/'] };

function assistant(content: readonly unknown[]): unknown {
  return { role: 'assistant', content, timestamp: 1 };
}

function textAssistant(text = '已完成'): unknown {
  return assistant([{ type: 'text', text }]);
}

function toolCall(id: string, name: string, args: Record<string, unknown>): unknown {
  return { type: 'toolCall', id, name, arguments: args };
}

function toolResult(id: string, name: string, isError = false): unknown {
  return { role: 'toolResult', toolCallId: id, toolName: name, content: [], isError, timestamp: 2 };
}

function analyze(messages: readonly unknown[], recognizeCodeModeWrite?: CodeModeWriteRecognizer) {
  return analyzeTurnEndMessages({
    messages,
    toolSemantics: REGISTRY,
    projectRoot: '/repo',
    platform: 'linux',
    effectiveExemptPrefixes: ['.principles/', 'memory/'],
    ...(recognizeCodeModeWrite === undefined ? {} : { recognizeCodeModeWrite }),
  });
}

function turnPolicy(start: PolicyEnforcement['start'] = 'pushback'): RulePolicyV2 {
  return {
    version: 2,
    principleId: '8352bbaa-e19d-4cb7-b0ce-ca036b792a0c',
    appliesTo: ['turn_end'],
    trigger: { fact: 'turn.hasWrites' },
    obligation: {
      label: '交付前逐项核对',
      acts: ['verify'],
      customChecks: [
        { id: 'criteria_checked', act: 'verify', question: '逐项对照 Owner 验收口径，哪些已覆盖、哪些未覆盖' },
        { id: 'prerequisites_checked', act: 'verify', question: '盘点缺少的前提条件' },
        { id: 'untested_scope_stated', act: 'verify', question: '写明未测范围' },
      ],
      freshAfter: 'session.lastWriteAt',
      scope: { enforce: false },
      requireEvidenceCrossCheck: false,
    },
    suggestedEnforcement: { start, escalateAfterReminders: null, waiverQuota: 0 },
    extraExemptPrefixes: ['memory/'],
    messages: { why: '交付性写入后必须对照验收口径核对。' },
    tests: [
      { id: 'source-1', origin: 'source', description: 'source', facts: { 'turn.hasWrites': true }, expect: 'trigger' },
      { id: 'pos-1', origin: 'positive', description: 'positive 1', facts: { 'turn.hasWrites': true }, expect: 'trigger' },
      { id: 'pos-2', origin: 'positive', description: 'positive 2', facts: { 'turn.hasWrites': true }, expect: 'trigger' },
      { id: 'neg-1', origin: 'negative', description: 'negative 1', facts: { 'turn.hasWrites': false }, expect: 'no_trigger' },
      { id: 'neg-2', origin: 'negative', description: 'negative 2', facts: { 'turn.hasWrites': false }, expect: 'no_trigger' },
    ],
  };
}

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

function evaluate(args: { policy: RulePolicyV2; facts: Record<string, unknown>; modeState?: ModeStateFact; turn?: { success: boolean; finalAssistantHasToolCall: boolean; triggeredByPushback: boolean } }) {
  const { policy, facts } = args;
  const modeState = args.modeState ?? absentModeState();
  const turn = args.turn ?? { success: true, finalAssistantHasToolCall: false, triggeredByPushback: false };
  return evaluateTurnEndPolicy({
    policy,
    enforcement: { start: 'pushback', escalateAfterReminders: null, waiverQuota: 0 },
    facts,
    modeState,
    env: ENV,
    turn,
  });
}

describe('turn_end policy validation', () => {
  it('accepts observe and pushback for a turn_end policy', () => {
    expect(validateRulePolicyV2(turnPolicy('pushback')).ok).toBe(true);
    expect(validateRulePolicyV2(turnPolicy('observe')).ok).toBe(true);
  });

  it.each(['remind', 'block'] as const)('rejects %s for turn_end', (start) => {
    const result = validateRulePolicyV2(turnPolicy(start));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.some((error) => error.path === 'suggestedEnforcement.start')).toBe(true);
  });

  it('rejects pushback for a policy that does not apply to turn_end', () => {
    const policy = structuredClone(turnPolicy('pushback')) as unknown as { appliesTo: string[] };
    policy.appliesTo = ['write'];
    const result = validateRulePolicyV2(policy);
    expect(result.ok).toBe(false);
  });

  it('rejects pushback when turn_end is mixed with a tool action kind', () => {
    const policy = structuredClone(turnPolicy('pushback')) as unknown as { appliesTo: string[] };
    policy.appliesTo = ['write', 'turn_end'];
    const result = validateRulePolicyV2(policy);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.some((error) => error.path === 'suggestedEnforcement.start')).toBe(true);
  });
});

describe('turn.hasWrites fact computation', () => {
  it('is true for a successful direct write outside exemptions', () => {
    const result = analyze([
      assistant([toolCall('c1', 'write', { path: 'src/a.ts' })]),
      toolResult('c1', 'write'),
      textAssistant(),
    ]);
    expect(result.hasWrites).toBe('yes');
    expect(turnHasWritesFactValue(result)).toBe(true);
    expect(result.finalAssistantHasToolCall).toBe(false);
  });

  it('is false when every successful write target is exempt', () => {
    const result = analyze([
      assistant([toolCall('c1', 'write', { path: 'memory/note.md' }), toolCall('c2', 'write', { path: '.principles/modes/a.json' })]),
      toolResult('c1', 'write'),
      toolResult('c2', 'write'),
      textAssistant(),
    ]);
    expect(result.hasWrites).toBe('no');
  });

  it('treats an unproven write target conservatively as a deliverable write', () => {
    const result = analyze([
      assistant([toolCall('c1', 'write', { path: '<path:ux-report.md>' })]),
      toolResult('c1', 'write'),
      textAssistant(),
    ]);
    expect(result.hasWrites).toBe('yes');
    expect(result.deliverableWrites[0]).toMatchObject({ targetProven: false });
  });

  it('does not count a failed write as a successful write', () => {
    const result = analyze([
      assistant([toolCall('c1', 'write', { path: 'src/a.ts' })]),
      toolResult('c1', 'write', true),
      textAssistant(),
    ]);
    expect(result.hasWrites).toBe('no');
  });

  it('keeps missing execution evidence explicitly unknown instead of classified as no write', () => {
    const result = analyze([
      assistant([toolCall('c1', 'write', { path: 'src/a.ts' })]),
      textAssistant(),
    ]);
    expect(result.hasWrites).toBe('unknown');
    expect(turnHasWritesFactValue(result)).toEqual({ unknown: true, reason: 'write_execution_evidence_incomplete' });
  });

  it('returns the latest successful write completion time for freshAfter fact assembly', () => {
    const result = analyze([
      assistant([toolCall('c1', 'write', { path: 'src/a.ts' }), toolCall('c2', 'write', { path: 'src/b.ts' })]),
      { role: 'toolResult', toolCallId: 'c1', toolName: 'write', content: [], isError: false, timestamp: '2026-12-13T10:00:00.000Z' },
      { role: 'toolResult', toolCallId: 'c2', toolName: 'write', content: [], isError: false, timestamp: '2026-12-13T10:02:00.000Z' },
      textAssistant(),
    ]);
    expect(result.latestWriteCompletedAt).toBe('2026-12-13T10:02:00.000Z');
  });

  it('uses the injected Code Mode write recognition before applying exemptions', () => {
    const code = 'await write({path:"src/generated.ts",content:"x"})';
    const result = analyze([
      assistant([toolCall('c1', 'exec', { code })]),
      toolResult('c1', 'exec'),
      textAssistant(),
    ], (candidate) => candidate === code
      ? { status: 'complete', writes: [{ kind: 'write', path: 'src/generated.ts', targetProven: true }] }
      : { status: 'complete', writes: [] });
    expect(result.hasWrites).toBe('yes');
    expect(result.deliverableWrites[0]).toMatchObject({ toolName: 'exec', targetPaths: ['src/generated.ts'] });
  });

  it('handles multiple recognized write and edit calls independently', () => {
    const result = analyze([
      assistant([toolCall('c1', 'exec', { code: 'multiple' })]),
      toolResult('c1', 'exec'),
      textAssistant(),
    ], () => ({
      status: 'complete',
      writes: [
        { kind: 'write', path: 'src/a.ts', targetProven: true },
        { kind: 'edit', path: 'memory/note.md', targetProven: true },
      ],
    }));
    expect(result.hasWrites).toBe('yes');
    expect(result.deliverableWrites).toHaveLength(1);
    expect(result.deliverableWrites[0]).toMatchObject({ targetPaths: ['src/a.ts'] });
    expect(result.successfulWriteCalls).toBe(2);
  });

  it('treats a recognized write with a non-literal path as deliverable but target-unproven', () => {
    const result = analyze([
      assistant([toolCall('c1', 'exec', { code: 'variable' })]),
      toolResult('c1', 'exec'),
      textAssistant(),
    ], () => ({ status: 'complete', writes: [{ kind: 'write', targetProven: false }] }));
    expect(result.hasWrites).toBe('yes');
    expect(result.deliverableWrites[0]).toMatchObject({ targetProven: false });
    expect(result.deliverableWrites[0]?.targetPaths).toBeUndefined();
  });

  it.each([
    [{ status: 'incomplete', reason: 'parse_failed', writes: [] }, 'parse_failed'],
    [{ status: 'incomplete', reason: 'size_limit_exceeded', writes: [] }, 'size_limit_exceeded'],
  ] as const)('marks Code Mode evidence unknown when recognition is incomplete (%s)', (recognition, reason) => {
    const result = analyze([
      assistant([toolCall('c1', 'exec', { code: 'broken' })]),
      toolResult('c1', 'exec'),
      textAssistant(),
    ], () => recognition);
    expect(result.hasWrites).toBe('unknown');
    expect(result.unavailableReason).toBe(reason);
    expect(turnHasWritesFactValue(result)).toEqual({ unknown: true, reason });
  });

  it('marks the final assistant message when it still contains a tool call', () => {
    const result = analyze([assistant([toolCall('c1', 'write', { path: 'src/a.ts' })])]);
    expect(result.finalAssistantHasToolCall).toBe(true);
  });
});

describe('evaluateTurnEndPolicy', () => {
  it('returns pushback when turn.hasWrites triggers and the verify obligation is unmet', () => {
    const evaluation = evaluate({ policy: turnPolicy(), facts: { 'turn.hasWrites': true, 'session.lastWriteAt': '2026-01-01T00:00:00.000Z' } });
    expect(evaluation).toMatchObject({ conclusion: 'pushback', reason: 'obligation_unmet' });
  });

  it('is satisfied when verify was recorded after the last write with every custom answer', () => {
    const modeState = absentModeState();
    const checks = turnPolicy().obligation.customChecks.map((check) => check.id);
    const evaluation = evaluate({
      policy: turnPolicy(),
      facts: {
        'turn.hasWrites': true,
        'session.lastWriteAt': '2026-01-01T00:00:00.000Z',
      },
      modeState: {
      ...modeState,
      status: 'declared',
        acts: { verify: { recordedAt: '2026-01-02T00:00:00.000Z', revision: 1, customAnswerIds: checks } },
      },
    });
    expect(evaluation).toMatchObject({ conclusion: 'satisfied', reason: 'obligation_satisfied' });
  });

  it('does not treat a verify registration before the last write as satisfying the obligation', () => {
    const modeState = absentModeState();
    const checks = turnPolicy().obligation.customChecks.map((check) => check.id);
    const evaluation = evaluate({
      policy: turnPolicy(),
      facts: {
        'turn.hasWrites': true,
        'session.lastWriteAt': '2026-01-02T00:00:00.000Z',
      },
      modeState: {
        ...modeState,
        status: 'declared',
        acts: { verify: { recordedAt: '2026-01-01T00:00:00.000Z', revision: 1, customAnswerIds: checks } },
      },
    });
    expect(evaluation).toMatchObject({ conclusion: 'pushback', reason: 'obligation_unmet' });
  });

  it.each([
    [{ success: false, finalAssistantHasToolCall: false, triggeredByPushback: false }, 'agent_end_not_success'],
    [{ success: true, finalAssistantHasToolCall: true, triggeredByPushback: false }, 'final_assistant_has_tool_call'],
    [{ success: true, finalAssistantHasToolCall: false, triggeredByPushback: true }, 'pushback_triggered_turn'],
  ] as const)('does not evaluate inadmissible turn state %#', (turn, reason) => {
    const evaluation = evaluate({ policy: turnPolicy(), facts: { 'turn.hasWrites': true }, turn });
    expect(evaluation).toMatchObject({ conclusion: 'not_triggered', reason });
  });
});

describe('P-13 turn-end pushback message', () => {
  it('renders the exact Chinese template with only the custom check questions inserted', () => {
    expect(renderTurnEndPushbackMessage({ policy: turnPolicy(), locale: 'zh-CN' })).toBe(
      '【PD 审计 · 来自 Principles Disciple，不是 Owner 本人】你本轮写入了交付性文件，但还没有对照 Owner 的验收口径逐项核对。请现在逐项核对后再给出结论：\n'
      + '- 逐项对照 Owner 验收口径，哪些已覆盖、哪些未覆盖\n'
      + '- 盘点缺少的前提条件\n'
      + '- 写明未测范围\n'
      + '如果本会话里没有明确的验收口径，请写明这一点，并以 Owner 的原始要求为准。这条消息不代表 Owner 的任何批准或新要求。',
    );
  });

  it('renders the exact fixed English template', () => {
    expect(renderTurnEndPushbackMessage({ policy: turnPolicy(), locale: 'en' })).toBe(
      "[PD audit · from Principles Disciple, not the Owner] You wrote deliverable files this turn, but you have not checked them item by item against the Owner's acceptance criteria. Check each item now before giving a conclusion:\n"
      + '- 逐项对照 Owner 验收口径，哪些已覆盖、哪些未覆盖\n'
      + '- 盘点缺少的前提条件\n'
      + '- 写明未测范围\n'
      + "If this session does not contain explicit acceptance criteria, say so and use the Owner's original request as the baseline. This message does not represent any approval or new requirement from the Owner.",
    );
  });
});

describe('turn_end fixed matrix and replay', () => {
  it('builds a passing turn_end matrix including a pushback enforcement case', () => {
    const build = buildPolicyCaseMatrix(turnPolicy(), { start: 'pushback', escalateAfterReminders: null, waiverQuota: 0 }, { exemptPrefixes: ['.principles/'], hasTurnEndPushback: true });
    expect(build.evaluable, build.evaluable ? '' : build.reason).toBe(true);
    if (!build.evaluable) return;
    expect(build.cases.map((entry) => entry.id)).toContain('enforcement-pushback');
    const results = runPolicyCaseMatrix(build.cases, ENV);
    expect(results.filter((result) => !result.pass)).toEqual([]);
  });

  it('refuses pushback when the host capability bit is absent', () => {
    const build = buildPolicyCaseMatrix(turnPolicy(), { start: 'pushback', escalateAfterReminders: null, waiverQuota: 0 }, { exemptPrefixes: ['.principles/'] });
    expect(build).toMatchObject({ evaluable: false, kind: 'turn_end' });
    if (!build.evaluable) expect(build.reason).toContain('host_capability_unavailable:hasTurnEndPushback');
  });

  it('replays turn_end decision points and reports the first pushback', () => {
    const report = simulatePolicyReplay(turnPolicy(), [{
      sessionId: 'session-1',
      calls: [],
      turnEnds: [
        { sequence: 1, turnEndId: 10, state: { success: true, finalAssistantHasToolCall: false, triggeredByPushback: false }, facts: { 'turn.hasWrites': false } },
        { sequence: 2, turnEndId: 11, state: { success: true, finalAssistantHasToolCall: false, triggeredByPushback: false }, facts: { 'turn.hasWrites': true, 'session.lastWriteAt': '2026-01-01T00:00:00.000Z' } },
      ],
    }], ENV);
    expect(report.applicableJudgements).toBe(2);
    expect(report.sessionsFirstTriggered).toBe(1);
    expect(report.firstTriggers[0]).toMatchObject({ evaluationPoint: 'turn_end', turnEndId: 11, conclusion: 'pushback', reason: 'obligation_unmet' });
  });
});
