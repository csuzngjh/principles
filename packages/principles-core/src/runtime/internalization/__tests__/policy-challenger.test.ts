import { describe, expect, it } from 'vitest';
import {
  CHALLENGER_TRIAL_APPLICABLE_BUDGET,
  CHALLENGER_TRIAL_WINDOW_MS,
  compareChallengerDecisions,
  describePolicyChallengerRuleDiff,
  evaluateChallengerTrial,
  type ChallengerComparisonDecision,
} from '../rule-policy/policy-challenger.js';
import type { RulePolicyV2 } from '../rule-policy/rule-policy.js';

function decision(input: Partial<ChallengerComparisonDecision> & Pick<ChallengerComparisonDecision, 'mode' | 'toolCallId' | 'conclusion'>): ChallengerComparisonDecision {
  return {
    decisionId: `${input.mode}-${input.toolCallId}`,
    hostKind: 'codex',
    projectWorkspacePath: '/workspace/project',
    hostSessionId: 'session-1',
    decidedAt: '2026-12-08T00:00:00.000Z',
    ...input,
  };
}

describe('compareChallengerDecisions', () => {
  it('separates missing, conflicting and repeated Owner feedback on paired live blocks', () => {
    const rows = ['a', 'b', 'c'].flatMap(toolCallId => [
      decision({ mode: 'live', toolCallId, conclusion: 'block' }),
      decision({ mode: 'challenger', toolCallId, conclusion: toolCallId === 'a' ? 'unknown' : 'block' }),
    ]);
    expect(compareChallengerDecisions(rows)).toMatchObject({ reviewedLiveBlocks: 0, liveFalsePositives: null, missedCorrectBlocks: null });
    const vote = (id: string, label: string) => ({ targetKind: 'decision', actorKind: 'owner', targetId: 'live-' + id, label });
    expect(compareChallengerDecisions(rows, [
      vote('a', 'correct_block'), vote('a', 'correct_block'), vote('b', 'false_positive'),
      vote('c', 'correct_block'), vote('c', 'false_positive'),
    ])).toMatchObject({ reviewedLiveBlocks: 2, disputedLiveBlocks: 1, liveFalsePositives: 1,
      missedCorrectBlocks: 1, retainedFalsePositives: 1, challengerUnknown: 1 });
  });

  it('pairs only the complete physical-call identity and keeps unpaired rows out of comparison counts', () => {
    const comparison = compareChallengerDecisions([
      decision({ mode: 'live', toolCallId: 'call-1', conclusion: 'block' }),
      decision({ mode: 'challenger', toolCallId: 'call-1', conclusion: 'observe' }),
      decision({ mode: 'live', toolCallId: 'call-1', hostSessionId: 'session-2', conclusion: 'block' }),
      decision({ mode: 'challenger', toolCallId: 'call-1', hostKind: 'openclaw', conclusion: 'observe' }),
      decision({ mode: 'shadow', toolCallId: 'call-1', conclusion: 'block' }),
    ]);

    expect(comparison.liveDecisions).toBe(2);
    expect(comparison.challengerDecisions).toBe(2);
    expect(comparison.pairedDecisions).toBe(1);
    expect(comparison.fewerBlocks).toBe(1);
    expect(comparison.moreBlocks).toBe(0);
    expect(comparison.liveBlocks).toBe(1);
    expect(comparison.challengerBlocks).toBe(0);
  });

  it('classifies changed and unchanged paired conclusions and carries both policy reasons', () => {
    const comparison = compareChallengerDecisions([
      decision({ mode: 'live', toolCallId: 'same', conclusion: 'observe', trace: { notes: ['unrelated', 'policy_reason:live obligation'] } }),
      decision({ mode: 'challenger', toolCallId: 'same', conclusion: 'block', decidedAt: '2026-12-08T00:00:01.000Z', trace: { notes: ['policy_reason:challenger obligation'] } }),
      decision({ mode: 'live', toolCallId: 'unchanged', conclusion: 'remind' }),
      decision({ mode: 'challenger', toolCallId: 'unchanged', conclusion: 'remind' }),
    ]);

    expect(comparison.unchanged).toBe(1);
    expect(comparison.changed).toBe(1);
    expect(comparison.moreBlocks).toBe(1);
    expect(comparison.diffs).toHaveLength(1);
    expect(comparison.diffs[0]).toMatchObject({
      toolCallId: 'same',
      liveReason: 'live obligation',
      challengerReason: 'challenger obligation',
      decidedAt: '2026-12-08T00:00:01.000Z',
    });
  });

  it('keeps aggregate counts complete while exposing at most twenty diff rows in time order', () => {
    const rows: ChallengerComparisonDecision[] = [];
    for (let index = 0; index < 21; index += 1) {
      const toolCallId = `call-${String(index).padStart(2, '0')}`;
      rows.push(decision({ mode: 'live', toolCallId, conclusion: 'observe', decidedAt: `2026-12-08T00:00:${String(index).padStart(2, '0')}.000Z` }));
      rows.push(decision({ mode: 'challenger', toolCallId, conclusion: 'block', decidedAt: `2026-12-08T00:00:${String(index).padStart(2, '0')}.500Z` }));
    }
    const comparison = compareChallengerDecisions(rows);
    expect(comparison.pairedDecisions).toBe(21);
    expect(comparison.changed).toBe(21);
    expect(comparison.diffs).toHaveLength(20);
    expect(comparison.diffs[0]?.toolCallId).toBe('call-00');
    expect(comparison.diffs[19]?.toolCallId).toBe('call-19');
  });
});

describe('evaluateChallengerTrial', () => {
  const activatedAt = '2026-12-01T00:00:00.000Z';

  it('is incomplete below both thresholds and reports exact remaining budget', () => {
    const status = evaluateChallengerTrial({ activatedAt, now: '2026-12-07T23:59:59.999Z', applicableJudgments: 49 });
    expect(status).toEqual({
      complete: false,
      elapsedMs: CHALLENGER_TRIAL_WINDOW_MS - 1,
      applicableJudgments: 49,
      remainingMs: 1,
      remainingJudgments: 1,
    });
  });

  it('completes exactly at fifty applicable challenger judgments', () => {
    expect(evaluateChallengerTrial({ activatedAt, now: activatedAt, applicableJudgments: CHALLENGER_TRIAL_APPLICABLE_BUDGET }))
      .toEqual({ complete: true, reason: 'judgment_budget', elapsedMs: 0, applicableJudgments: 50 });
  });

  it('completes exactly at seven elapsed days', () => {
    expect(evaluateChallengerTrial({ activatedAt, now: '2026-12-08T00:00:00.000Z', applicableJudgments: 0 }))
      .toEqual({ complete: true, reason: 'time_window', elapsedMs: CHALLENGER_TRIAL_WINDOW_MS, applicableJudgments: 0 });
  });

  it('clamps invalid timestamps and negative judgment counts instead of fabricating completion', () => {
    expect(evaluateChallengerTrial({ activatedAt: 'not-a-date', now: 'also-invalid', applicableJudgments: -2 })).toEqual({
      complete: false,
      elapsedMs: 0,
      applicableJudgments: 0,
      remainingMs: CHALLENGER_TRIAL_WINDOW_MS,
      remainingJudgments: CHALLENGER_TRIAL_APPLICABLE_BUDGET,
    });
  });
});

// Regression for the audited P1: single-sided differences were dropped entirely —
// live blocked two calls, the challenger fixed one false block, and the Owner saw
// pairedDecisions:1, unchanged:1, changed:0, fewerBlocks:0 with no hint that one
// live block disappeared.
describe('single-sided comparison differences (audit E)', () => {
  it('counts and samples calls only live decided, in time order, bounded at twenty', () => {
    const comparison = compareChallengerDecisions([
      decision({ mode: 'live', toolCallId: 'kept', conclusion: 'block', decidedAt: '2026-12-08T00:00:02.000Z' }),
      decision({ mode: 'challenger', toolCallId: 'kept', conclusion: 'observe', decidedAt: '2026-12-08T00:00:02.000Z' }),
      decision({ mode: 'live', toolCallId: 'fixed-false-block', conclusion: 'block', decidedAt: '2026-12-08T00:00:03.000Z' }),
      decision({ mode: 'live', toolCallId: 'new-call-live-only', conclusion: 'remind', decidedAt: '2026-12-08T00:00:01.000Z' }),
    ]);
    expect(comparison.pairedDecisions).toBe(1);
    expect(comparison.unchanged).toBe(0);
    expect(comparison.changed).toBe(1);
    expect(comparison.fewerBlocks).toBe(1);
    expect(comparison.liveOnly).toBe(2);
    expect(comparison.challengerOnly).toBe(0);
    expect(comparison.liveOnlySamples).toHaveLength(2);
    expect(comparison.liveOnlySamples[0]).toMatchObject({ toolCallId: 'new-call-live-only', conclusion: 'remind' });
    expect(comparison.liveOnlySamples[1]).toMatchObject({ toolCallId: 'fixed-false-block', conclusion: 'block' });
    expect(comparison.challengerOnlySamples).toEqual([]);
  });

  it('counts and samples calls only the challenger decided', () => {
    const comparison = compareChallengerDecisions([
      decision({ mode: 'challenger', toolCallId: 'challenger-only-call', conclusion: 'block', decidedAt: '2026-12-08T00:00:04.000Z' }),
    ]);
    expect(comparison.liveDecisions).toBe(0);
    expect(comparison.challengerDecisions).toBe(1);
    expect(comparison.pairedDecisions).toBe(0);
    expect(comparison.liveOnly).toBe(0);
    expect(comparison.challengerOnly).toBe(1);
    expect(comparison.challengerOnlySamples[0]).toMatchObject({ toolCallId: 'challenger-only-call', conclusion: 'block' });
    expect(comparison.liveOnlySamples).toEqual([]);
  });
});

describe('describePolicyChallengerRuleDiff', () => {
  function diffPolicy(overrides: Partial<RulePolicyV2>): RulePolicyV2 {
    return {
      version: 2,
      principleId: 'P-1',
      appliesTo: ['write'],
      trigger: { cmp: '>=', left: { fact: 'session.writeTargets' }, right: { const: 3 } },
      obligation: {
        label: 'verify writes',
        acts: ['verify'],
        customChecks: [],
        freshAfter: 'session',
        scope: { enforce: false },
        requireEvidenceCrossCheck: false,
      },
      suggestedEnforcement: { start: 'block', escalateAfterReminders: null, waiverQuota: 1 },
      extraExemptPrefixes: [],
      messages: { why: 'Writes need verification.' },
      tests: [],
      ...overrides,
    };
  }

  it('renders both sides of every Owner-facing field', () => {
    const current = diffPolicy({});
    const proposed = diffPolicy({
      trigger: { and: [
        { cmp: '>=', left: { fact: 'session.writeTargets' }, right: { const: 3 } },
        { anyUnder: { fact: 'action.targets' }, prefixes: ['src/'] },
      ] },
      obligation: { ...diffPolicy({}).obligation, acts: ['verify', 'investigate'], freshAfter: 'session.lastWriteAt' },
      extraExemptPrefixes: ['docs/'],
      messages: { why: 'Narrowed after evidence review.' },
    });
    const diff = describePolicyChallengerRuleDiff(current, proposed, 'en');
    expect(diff.appliesTo).toEqual({ current: 'write', proposed: 'write' });
    expect(diff.trigger.current).toContain('3');
    expect(diff.trigger.proposed.toLowerCase()).toContain('src/');
    expect(diff.obligationActs.proposed).toBe('verify,investigate');
    expect(diff.freshAfter.proposed).toBe('session.lastWriteAt');
    expect(diff.extraExemptPrefixes.proposed).toBe('docs/');
    expect(diff.messagesWhy.proposed).toBe('Narrowed after evidence review.');
    expect(diff.scopeEnforce.current).toBe('false');
    expect(diff.suggestedEnforcement.current).toContain('block');
  });
});
