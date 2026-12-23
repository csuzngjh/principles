/**
 * Example-based checks for `summarizeRuleActivity` (spec rule-policy-owner-visibility, task 1.1;
 * Requirements 2.1-2.9, 1.6, 6.4). Property tests live in a separate file.
 */
import { describe, it, expect } from 'vitest';
import { COGNITIVE_ACTS } from '../rule-policy/cognitive-acts.js';
import { FACT_CATALOG } from '../rule-policy/fact-catalog.js';
import {
  summarizeRuleActivity,
  type RuleActivityDecisionInput,
  type RuleOutcomeCategory,
} from '../rule-policy/rule-activity-summary.js';

const NOW = new Date('2026-12-21T12:00:00.000Z');
const SINCE = new Date('2026-12-14T12:00:00.000Z');

function row(overrides: Partial<RuleActivityDecisionInput> = {}): RuleActivityDecisionInput {
  return {
    decidedAt: '2026-12-20T08:00:00.000Z',
    conclusion: 'satisfied',
    advisoryDelivered: false,
    missingActs: [],
    facts: {},
    ...overrides,
  };
}

function summarize(decisions: readonly RuleActivityDecisionInput[], locale: 'zh-CN' | 'en' = 'en') {
  return summarizeRuleActivity({ decisions, since: SINCE, now: NOW, locale });
}

describe('summarizeRuleActivity', () => {
  // Without exprResult or notes (the shape every row had before SPEC-PD-RULE-POLICY-IMPACT-001).
  it('maps each conclusion to exactly one category and zero-fills the others', () => {
    const cases: readonly (readonly [Partial<RuleActivityDecisionInput>, RuleOutcomeCategory])[] = [
      [{ conclusion: 'satisfied' }, 'followed'],
      [{ conclusion: 'remind', advisoryDelivered: true }, 'reminded'],
      [{ conclusion: 'remind', advisoryDelivered: false }, 'reminder_undelivered'],
      [{ conclusion: 'block' }, 'blocked'],
      [{ conclusion: 'observe' }, 'recorded_only'],
      [{ conclusion: 'waived' }, 'waived'],
      [{ conclusion: 'unknown' }, 'undecidable'],
      [{ conclusion: 'something_new' }, 'undecidable'],
      [{ conclusion: 'constructor' }, 'undecidable'],
    ];
    for (const [overrides, expected] of cases) {
      const digest = summarize([row(overrides)]);
      expect(digest.counts[expected]).toBe(1);
      expect(Object.values(digest.counts).reduce((a, b) => a + b, 0)).toBe(1);
      expect(Object.keys(digest.counts)).toHaveLength(12);
      expect(digest.moments).toHaveLength(1);
      expect(digest.moments[0]?.category).toBe(expected);
    }
  });

  it('uses an inclusive window and treats unparsable times as outside it', () => {
    const digest = summarize([
      row({ decidedAt: SINCE.toISOString(), conclusion: 'block' }),
      row({ decidedAt: NOW.toISOString(), conclusion: 'block' }),
      row({ decidedAt: '2026-12-14T11:59:59.999Z', conclusion: 'block' }),
      row({ decidedAt: '2026-12-21T12:00:00.001Z', conclusion: 'block' }),
      row({ decidedAt: 'not a time', conclusion: 'block' }),
    ]);
    expect(digest.counts.blocked).toBe(2);
    expect(digest.latestAt).toBe(NOW.toISOString());
  });

  it('returns an empty digest with null latestAt when nothing is in the window', () => {
    const digest = summarize([row({ decidedAt: '2026-01-01T00:00:00.000Z' })]);
    expect(digest.latestAt).toBeNull();
    expect(digest.moments).toEqual([]);
    expect(Object.values(digest.counts).every((n) => n === 0)).toBe(true);
  });

  it('keeps the newest three moments, newest first', () => {
    const times = ['2026-12-15T00:00:00.000Z', '2026-12-19T00:00:00.000Z', '2026-12-17T00:00:00.000Z', '2026-12-20T00:00:00.000Z', '2026-12-16T00:00:00.000Z'];
    const digest = summarize(times.map((decidedAt) => row({ decidedAt })));
    expect(digest.moments.map((m) => m.decidedAt)).toEqual([
      '2026-12-20T00:00:00.000Z',
      '2026-12-19T00:00:00.000Z',
      '2026-12-17T00:00:00.000Z',
    ]);
    expect(digest.latestAt).toBe('2026-12-20T00:00:00.000Z');
    expect(digest.counts.followed).toBe(5);
  });

  it('labels the action kind from the catalog and ignores values that are not catalog keys', () => {
    const labels = FACT_CATALOG['action.kind'].enumLabels;
    const writeLabel = labels?.write;
    expect(writeLabel).toBeDefined();
    const zh = summarize([row({ facts: { 'action.kind': 'write' } })], 'zh-CN');
    const en = summarize([row({ facts: { 'action.kind': 'write' } })], 'en');
    expect(zh.moments[0]?.actionLabel).toBe(writeLabel?.['zh-CN']);
    expect(en.moments[0]?.actionLabel).toBe(writeLabel?.en);
    for (const bad of ['no_such_kind', 'constructor', '__proto__', 42, null, undefined]) {
      expect(summarize([row({ facts: { 'action.kind': bad } })]).moments[0]?.actionLabel).toBeNull();
    }
    expect(summarize([row()]).moments[0]?.actionLabel).toBeNull();
  });

  it('names missing steps from the registry and keeps unknown ids raw', () => {
    const digest = summarize([row({ missingActs: ['verify', 'made_up_step', 'constructor'] })], 'zh-CN');
    expect(digest.moments[0]?.missingSteps).toEqual([
      { name: COGNITIVE_ACTS.verify.text['zh-CN'].name, recognized: true },
      { name: 'made_up_step', recognized: false },
      { name: 'constructor', recognized: false },
    ]);
  });

  it('shows only the file name of the first target, for both separator styles', () => {
    expect(summarize([row({ facts: { 'action.targets': ['/home/u/project/src/a.ts', 'other.ts'] } })]).moments[0]?.targetName).toBe('a.ts');
    expect(summarize([row({ facts: { 'action.targets': ['C:\\Users\\u\\project\\b.ts'] } })]).moments[0]?.targetName).toBe('b.ts');
    for (const bad of [[], 'a.ts', ['a.ts', 3], [3], null, {}]) {
      expect(summarize([row({ facts: { 'action.targets': bad } })]).moments[0]?.targetName).toBeNull();
    }
    expect(summarize([row({ facts: { 'action.targets': ['dir/'] } })]).moments[0]?.targetName).toBeNull();
  });

  it('shortens Chinese and surrogate-pair file names by code points without splitting a pair', () => {
    const chinese = `${'规'.repeat(70)}.md`;
    const chineseName = summarize([row({ facts: { 'action.targets': [`/docs/${chinese}`] } })]).moments[0]?.targetName ?? '';
    expect(Array.from(chineseName)).toHaveLength(60);
    expect(chineseName).toBe('规'.repeat(60));

    // 59 BMP chars then an astral emoji: a UTF-16 slice(0, 60) would cut the pair in half.
    const emojiName = `${'a'.repeat(59)}😀😀😀.txt`;
    const shortened = summarize([row({ facts: { 'action.targets': [`dir\\${emojiName}`] } })]).moments[0]?.targetName ?? '';
    expect(Array.from(shortened)).toHaveLength(60);
    expect(shortened).toBe(`${'a'.repeat(59)}😀`);
    expect(shortened).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
    expect(shortened).not.toMatch(/[\\/]/);
  });

  it('never carries session ids, tool-call ids, full paths or other fields in a moment', () => {
    const digest = summarize([
      row({
        facts: {
          'action.kind': 'write',
          'action.targets': ['/secret/dir/file.ts'],
          hostSessionId: 'sess-123',
          toolCallId: 'call-456',
          message: 'the full message body',
        },
      }),
    ]);
    const [moment] = digest.moments;
    expect(Object.keys(moment ?? {}).sort()).toEqual(['actionLabel', 'category', 'decidedAt', 'missingSteps', 'targetName']);
    const serialized = JSON.stringify(digest);
    for (const leaked of ['sess-123', 'call-456', '/secret/dir', 'full message body']) {
      expect(serialized).not.toContain(leaked);
    }
  });
});

/**
 * SPEC-PD-RULE-POLICY-IMPACT-001 R2: a category states what the row can prove.
 * Rows carry the ledger fields `expr_result` and the trace notes.
 */
describe('summarizeRuleActivity with ledger expression results and trace notes', () => {
  const TURN_END = 'evaluation_point:turn_end';
  const turnEnd = (overrides: Partial<RuleActivityDecisionInput>): RuleActivityDecisionInput =>
    row({ notes: [TURN_END], ...overrides });

  it('a block or remind verdict reached after the turn had ended is unexecutable, never blocked', () => {
    const digest = summarize([
      turnEnd({ conclusion: 'block', exprResult: 'true' }),
      turnEnd({ conclusion: 'remind', exprResult: 'true', advisoryDelivered: false }),
      row({ conclusion: 'block', exprResult: 'true', notes: ['evaluation_point:tool_call'] }),
    ]);
    expect(digest.counts).toMatchObject({ unexecutable: 2, blocked: 1, reminder_undelivered: 0 });
    expect(Object.values(digest.counts).reduce((a, b) => a + b, 0)).toBe(3);
  });

  // The installed "交付前逐项核对" rule (SPEC D01): 146 turn verdicts of a turn_end rule approved with block.
  it('partitions the installed anomaly as 59 + 55 + 32, with nothing blocked and no pushback', () => {
    const repeat = (count: number, overrides: Partial<RuleActivityDecisionInput>): RuleActivityDecisionInput[] =>
      Array.from({ length: count }, () => turnEnd(overrides));
    const digest = summarize([
      ...repeat(59, { conclusion: 'block', exprResult: 'true', decidedAt: '2026-12-20T08:00:00.000Z' }),
      ...repeat(55, { conclusion: 'observe', exprResult: 'false', notes: [TURN_END, 'policy_conclusion:not_triggered'], decidedAt: '2026-12-20T07:00:00.000Z' }),
      ...repeat(32, { conclusion: 'unknown', exprResult: 'unknown', decidedAt: '2026-12-20T06:00:00.000Z' }),
    ]);
    expect(digest.counts).toMatchObject({ unexecutable: 59, not_triggered: 55, undecidable: 32 });
    expect(digest.counts.blocked).toBe(0);
    expect(digest.counts.pushback_requested + digest.counts.pushback_undelivered + digest.counts.pushback_would_send).toBe(0);
    expect(Object.values(digest.counts).reduce((a, b) => a + b, 0)).toBe(146);
  });

  it('under the fixed runtime the same rule records a triggered turn as unexecutable too', () => {
    const digest = summarize([
      turnEnd({ conclusion: 'observe', exprResult: 'true', notes: [TURN_END, 'enforcement_incompatible:block', 'effective_action:none'] }),
      turnEnd({ conclusion: 'observe', exprResult: 'false', notes: [TURN_END, 'enforcement_incompatible:block', 'effective_action:none', 'policy_conclusion:not_triggered'] }),
    ]);
    expect(digest.counts).toMatchObject({ unexecutable: 1, not_triggered: 1, recorded_only: 0, blocked: 0 });
  });

  it('a pushback that was sent is a request; one with no send recorded is undelivered; in shadow it would send', () => {
    const digest = summarize([
      turnEnd({ conclusion: 'observe', exprResult: 'true', notes: [TURN_END, 'policy_conclusion:pushback', 'pushback_sent', 'pushback_settled:completed:ok'] }),
      turnEnd({ conclusion: 'observe', exprResult: 'true', notes: [TURN_END, 'policy_conclusion:pushback', 'pushback_unavailable'] }),
      turnEnd({ conclusion: 'observe', exprResult: 'true', notes: [TURN_END, 'policy_conclusion:pushback', 'pushback_failed:admission refused'] }),
      turnEnd({ conclusion: 'observe', exprResult: 'true', notes: [TURN_END, 'policy_conclusion:pushback', 'pushback_cap_reached'] }),
      turnEnd({ conclusion: 'observe', exprResult: 'true', notes: [TURN_END, 'policy_conclusion:pushback', 'pushback_shadow_would_send'] }),
    ]);
    expect(digest.counts).toMatchObject({ pushback_requested: 1, pushback_undelivered: 3, pushback_would_send: 1, recorded_only: 0 });
  });

  it('a pushback nobody can confirm was sent is undelivered and is never counted as a request', () => {
    const digest = summarize([
      // What the turn-end hook writes when the sender of a reserved pushback died before reporting.
      turnEnd({ conclusion: 'observe', exprResult: 'true', notes: [TURN_END, 'policy_conclusion:pushback', 'pushback_send_unverified'] }),
      turnEnd({ conclusion: 'observe', exprResult: 'true', notes: [TURN_END, 'policy_conclusion:pushback', 'pushback_send_unverified', 'pushback_unverified_record_failed:storage_unavailable'] }),
    ]);
    expect(digest.counts).toMatchObject({ pushback_undelivered: 2, pushback_requested: 0, recorded_only: 0 });
  });

  it('an observe verdict is not triggered when the expression was false, and stays recorded only without an expression result', () => {
    const digest = summarize([
      row({ conclusion: 'observe', exprResult: 'false' }),
      row({ conclusion: 'observe', exprResult: 'true' }),
      row({ conclusion: 'observe' }),
    ]);
    expect(digest.counts).toMatchObject({ not_triggered: 1, recorded_only: 2 });
  });

  it('reads notes only to classify: a moment never carries a session key from a note', () => {
    const digest = summarize([
      turnEnd({ conclusion: 'block', exprResult: 'true', notes: [TURN_END, 'pushback_key:pd-pushback:agent:main:session-42:run-7'] }),
    ]);
    expect(digest.counts.unexecutable).toBe(1);
    expect(JSON.stringify(digest)).not.toContain('session-42');
    expect(JSON.stringify(digest)).not.toContain('run-7');
    expect(JSON.stringify(digest)).not.toContain('pd-pushback');
  });

  it('ignores notes that are not a list of strings and an expression result that is not a known value', () => {
    const digest = summarize([
      // A note carried as one string is not a note list; non-string elements of a list are dropped.
      row({ conclusion: 'block', exprResult: 'true', notes: 'evaluation_point:turn_end' as unknown as readonly string[] }),
      // The ledger writes lowercase `false`; any other value is not read as "did not trigger".
      row({ conclusion: 'observe', exprResult: 'FALSE', notes: [1, null, TURN_END] as unknown as readonly string[] }),
      row({ conclusion: 'observe', exprResult: 'false', notes: [TURN_END, 'policy_conclusion:pushback', 'pushback_sent'] }),
    ]);
    expect(digest.counts).toMatchObject({ blocked: 1, recorded_only: 1, pushback_requested: 1, unexecutable: 0, not_triggered: 0 });
  });
});
