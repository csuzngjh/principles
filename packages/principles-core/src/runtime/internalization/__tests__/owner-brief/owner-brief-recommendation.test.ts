/**
 * T2 recommendation hard rules (S9, S18) and T4 evaluator applicability (facts.evaluatorApplies, S17).
 * Synthetic data only; the rules are exercised through validateBriefOutput, the production gate.
 */
import { describe, expect, it } from 'vitest';
import * as OB from '../../owner-brief/ownerbrief.js';
import { assembleOwnerBriefInput, type BriefSubjectRows } from '../../owner-brief/owner-brief-input.js';
import { BRIEFER_SYSTEM_PROMPT, BRIEF_REVIEWER_SYSTEM_PROMPT } from '../../owner-brief/prompts.js';
import { G, goodOutput, promptRows, ruleRows } from './brief-test-helpers.js';

function inputOf(rows: BriefSubjectRows): OB.BrieferInput {
  const assembled = assembleOwnerBriefInput(rows, G);
  if (!assembled.ok) throw new Error('fixture not assemblable');
  return OB.buildBrieferInput(assembled.principle, assembled.context);
}

/** Same input with some facts replaced: the validator reads only `input.facts`, so this isolates one rule at a time. */
function withFacts(input: OB.BrieferInput, patch: Partial<OB.BrieferFacts>): OB.BrieferInput {
  return { ...input, facts: { ...input.facts, ...patch } };
}

const ADOPT = { action: 'adopt', basis: 'evidence', reason: '事故后果明确,采用的代价小。' };
const DEFER_RISK = { action: 'defer', basis: 'risk', reason: '风险里有需要您先确认的地方。' };
const DEFER_OVERLAP = { action: 'defer', basis: 'overlap', reason: 'PD 提示它与另一条候选原则重叠,建议先合并再决定。' };
const NONE = { action: 'none', basis: 'none', reason: '' };

const s9 = (result: OB.ValidateBriefResult): string[] => result.errors.filter((e) => e.code === 'S9').map((e) => `${e.path}: ${e.message}`);

describe('T2: no evaluator conclusion means no recommendation (S9 is an error, not a warning)', () => {
  const rule = inputOf(ruleRows());

  it('baseline: a rule subject with an approved review and no obstacles may be adopted', () => {
    expect(rule.facts).toMatchObject({ evaluatorApplies: true, evaluatorDecision: 'approved', failedChecks: [], overlapsWithPending: [], conflictsWith: [] });
    const result = OB.validateBriefOutput(goodOutput(rule, { recommendation: ADOPT }), rule, G);
    expect(result.errors, JSON.stringify(result.errors)).toEqual([]);
    expect(result.ok).toBe(true);
  });

  it.each([
    ['adopt', ADOPT],
    ['defer (risk)', DEFER_RISK],
    ['defer (overlap)', DEFER_OVERLAP],
    ['decline', { action: 'decline', basis: 'risk', reason: '风险大于收益。' }],
  ])('evaluatorDecision null: %s is rejected as an ERROR; none is accepted', (_name, recommendation) => {
    const input = withFacts(rule, { evaluatorDecision: null, overlapsWithPending: _name.includes('overlap') ? ['其他候选原则'] : [] });
    const result = OB.validateBriefOutput(goodOutput(input, { recommendation }), input, G);
    expect(result.ok).toBe(false);
    expect(s9(result).some((m) => m.startsWith('recommendation:') && m.includes('只能是 none'))).toBe(true);
    expect(result.warnings.filter((w) => w.code === 'S9')).toEqual([]);
    const none = OB.validateBriefOutput(goodOutput(input, { recommendation: NONE }), input, G);
    expect(s9(none)).toEqual([]);
  });

  it('evaluatorDecision null and a non-none basis is rejected even when the action is none', () => {
    const input = withFacts(rule, { evaluatorDecision: null });
    const result = OB.validateBriefOutput(goodOutput(input, { recommendation: { action: 'none', basis: 'risk', reason: '' } }), input, G);
    expect(s9(result).length).toBeGreaterThan(0);
  });

  it.each([
    ['adopt', ADOPT],
    ['defer (overlap)', DEFER_OVERLAP],
  ])('a channel without automatic review (evaluatorApplies=false): %s is rejected even if a decision value is present', (_name, recommendation) => {
    const input = withFacts(rule, { evaluatorApplies: false, overlapsWithPending: ['其他候选原则'] });
    const result = OB.validateBriefOutput(goodOutput(input, { recommendation }), input, G);
    expect(s9(result).some((m) => m.includes('没有自动评审'))).toBe(true);
    const none = OB.validateBriefOutput(goodOutput(input, { recommendation: NONE }), input, G);
    expect(s9(none)).toEqual([]);
  });

  it('a prompt subject (no automatic review) is assembled with evaluatorApplies=false and only none validates', () => {
    const prompt = inputOf(promptRows());
    expect(prompt.facts).toMatchObject({ evaluatorApplies: false, evaluatorDecision: null });
    expect(OB.validateBriefOutput(goodOutput(prompt, { recommendation: NONE }), prompt, G).ok).toBe(true);
    expect(s9(OB.validateBriefOutput(goodOutput(prompt, { recommendation: DEFER_RISK }), prompt, G)).length).toBeGreaterThan(0);
  });
});

describe('T2: adopt additionally needs approved, no pending overlap, no conflict, no failed check', () => {
  const rule = inputOf(ruleRows());
  const adoptErrors = (patch: Partial<OB.BrieferFacts>): string[] => {
    const input = withFacts(rule, patch);
    return s9(OB.validateBriefOutput(goodOutput(input, { recommendation: ADOPT }), input, G));
  };

  it.each([
    ['decision revise', { evaluatorDecision: 'revise' }, '不是 approved'],
    ['decision rejected', { evaluatorDecision: 'rejected' }, '不是 approved'],
    ['overlapsWithPending', { overlapsWithPending: ['其他候选原则'] }, '重叠'],
    ['conflictsWith', { conflictsWith: ['已有原则'] }, '冲突'],
    ['failedChecks', { failedChecks: ['schema'] }, '未通过的确定性检查'],
    ['openMaterialGates', { openMaterialGates: 1 }, '材料门禁'],
  ])('adopt is rejected with %s', (_name, patch, fragment) => {
    expect(adoptErrors(patch).some((m) => m.includes(fragment)), JSON.stringify(adoptErrors(patch))).toBe(true);
  });

  it('overlapsWithActive alone does not block adopt (only pending overlaps do)', () => {
    expect(adoptErrors({ overlapsWithActive: ['已生效的原则'] })).toEqual([]);
  });

  it('with a pending overlap the allowed recommendation is defer with basis overlap (the old positive case, now only where a review applies)', () => {
    const input = withFacts(rule, { overlapsWithPending: ['其他候选原则'] });
    const result = OB.validateBriefOutput(goodOutput(input, { recommendation: DEFER_OVERLAP }), input, G);
    expect(s9(result)).toEqual([]);
    expect(result.ok).toBe(true);
  });

  it('the conflict message tells the writer what to do instead', () => {
    expect(adoptErrors({ conflictsWith: ['已有原则'] }).join('\n')).toMatch(/defer|decline|先放放|先确认/);
  });
});

describe('T2: count assertions in recommendation.reason (S18, warning only; 窄覆盖,已知会误报二次确认)', () => {
  const rule = inputOf(ruleRows());
  const warnings = (reason: string): string[] =>
    OB.validateBriefOutput(goodOutput(rule, { recommendation: { action: 'adopt', basis: 'evidence', reason } }), rule, G).warnings.filter((w) => w.code === 'S18').map((w) => w.path);

  it('warns when the reason states a count of two or more occurrences that the source never states', () => {
    expect(warnings('同样的问题已经出现两次,所以建议采用。')).toEqual(['recommendation.reason']);
    expect(warnings('同样的问题出现了 3 次。')).toEqual(['recommendation.reason']);
    expect(warnings('已连续发生五回。')).toEqual(['recommendation.reason']);
  });

  it('does not warn on "one occurrence", ordinals, or unrelated numbers', () => {
    expect(warnings('只有一次事故作依据。')).toEqual([]);
    expect(warnings('这是第二次提出同样的要求。')).toEqual([]);
    expect(warnings('备份保留 7 天。')).toEqual([]);
  });

  it('does not warn when the same phrase appears in the source material (it is quoted, not invented)', () => {
    const input = { ...rule, evidence: rule.evidence.map((e, i) => (i === 0 ? { ...e, text: `${e.text}同样的操作出现两次。` } : e)) };
    const result = OB.validateBriefOutput(goodOutput(input, { recommendation: { action: 'adopt', basis: 'evidence', reason: '同样的问题出现两次,建议采用。' } }), input, G);
    expect(result.warnings.filter((w) => w.code === 'S18')).toEqual([]);
  });

  it('is a warning: it never makes the brief fail on its own', () => {
    const result = OB.validateBriefOutput(goodOutput(rule, { recommendation: { action: 'adopt', basis: 'evidence', reason: '问题出现两次,建议采用。' } }), rule, G);
    expect(result.ok).toBe(true);
  });
});

describe('T4: facts.evaluatorApplies is derived from the channel', () => {
  it.each([
    ['prompt', false],
    ['defer_archive', false],
    ['code_tool_hook', true],
    ['skill', true],
  ])('%s -> %s', (channel, applies) => {
    const rows = ruleRows({ channel: channel as BriefSubjectRows['channel'] });
    const assembled = assembleOwnerBriefInput(rows, G);
    if (!assembled.ok) throw new Error(`fixture not assemblable: ${assembled.reason}`);
    const input = OB.buildBrieferInput({ ...assembled.principle, channels: [channel] }, assembled.context);
    expect(input.facts.channel).toBe(channel === 'code_tool_hook' ? 'code_tool_hook' : channel);
    expect(input.facts.evaluatorApplies).toBe(applies);
    expect(OB.toModelInput(input).facts.evaluatorApplies).toBe(applies);
  });

  it('a rule-policy subject is always evaluated (its channel is code_tool_hook)', () => {
    expect(inputOf(ruleRows()).facts).toMatchObject({ channel: 'code_tool_hook', evaluatorApplies: true });
  });
});

describe('T4: S17 unknowns must not mention a review when the channel has none', () => {
  const prompt = inputOf(promptRows());
  const rule = inputOf(ruleRows());
  const s17 = (input: OB.BrieferInput, unknowns: string[]): string[] =>
    OB.validateBriefOutput(goodOutput(input, { unknowns }), input, G).errors.filter((e) => e.code === 'S17').map((e) => e.path);

  it.each([
    ['评审还没给出结论'],
    ['自动评审尚未完成,无法判断。'],
    ['尚未记录不适用的情形;评审结果未知'],
    // phrasings that turn "there is no automatic review" into "the review has not produced a result yet"
    ['这条通道没有自动评审,PD 尚未给出评审结论。'],
    ['这条原则所在通道没有自动评审,PD 尚未对它给出评审结论。'],
    ['自动评审没有给出结论。'],
    ['这条通道没有自动评审,未获得系统结论。'],
    ['这条通道没有自动评审,系统没有给出评审结论。'],
    ['自动评审环节没有可用结论,无法给出采纳建议。'],
  ])('fail sample (prompt channel): "%s"', (text) => {
    expect(s17(prompt, [text])).toEqual(['unknowns[0]']);
    expect(OB.validateBriefOutput(goodOutput(prompt, { unknowns: [text] }), prompt, G).ok).toBe(false);
  });

  it.each([
    ['尚未记录这条规则不适用的情形。'],
    ['这条原则所在通道没有自动检查,是否适用只能由您判断。'],
    ['不知道助手在别的项目里会怎样。'],
    // true statements about the channel mention "评审" and must pass
    ['这条通道没有自动评审。'],
    ['这条原则所在通道没有自动评审,无法给出评审结论。'],
    ['这条通道没有自动评审,没有系统的评估结论。'],
    ['这条通道没有自动评审,采用与否只能由您自己判断。'],
    // a "not given yet" phrase that is not about a review at all is none of S17's business

  ])('pass sample (prompt channel): "%s"', (text) => {
    expect(s17(prompt, [text])).toEqual([]);
    expect(OB.validateBriefOutput(goodOutput(prompt, { unknowns: [text] }), prompt, G).ok).toBe(true);
  });

  it('reports each offending item by index', () => {
    expect(s17(prompt, ['尚未记录这条规则不适用的情形。', '评审还没给出结论', '自动评审没有结果'])).toEqual(['unknowns[1]', 'unknowns[2]']);
  });

  it('is only about channels without review: where a review applies, "no conclusion yet" is a true statement', () => {
    const pending = withFacts(rule, { evaluatorDecision: null });
    expect(s17(pending, ['评审还没给出结论'])).toEqual([]);
    expect(s17(rule, ['评审还没给出结论'])).toEqual([]);
  });
});

describe('T4: the prompts carry the evaluatorApplies rule (pinned without any external source file)', () => {
  it('briefer prompt: bullet for facts.evaluatorApplies, the none rule, and an example that obeys it', () => {
    expect(BRIEFER_SYSTEM_PROMPT).toContain('`facts.evaluatorApplies`');
    expect(BRIEFER_SYSTEM_PROMPT).toMatch(/`evaluatorApplies` 为 `false`,或 `evaluatorDecision` 为 `null` 时,`recommendation` 一律是 `none`/);
    expect(BRIEFER_SYSTEM_PROMPT).toMatch(/`unknowns` 里不要写"评审还没有结论"/);
    const tag = (name: string): unknown => JSON.parse(new RegExp(`<${name}>\\s*([\\s\\S]*?)\\s*</${name}>`).exec(BRIEFER_SYSTEM_PROMPT)?.[1] ?? 'null');
    const example = tag('example_input') as OB.ModelBrieferInput;
    const output = tag('example_output') as { recommendation: unknown; unknowns: string[] };
    expect(example.facts).toMatchObject({ channel: 'prompt', evaluatorApplies: false, evaluatorDecision: null });
    expect(output.recommendation).toEqual(NONE);
    expect(output.unknowns.join('')).not.toContain('评审');
  });

  it('briefer prompt: the line right after the worked example says its risk and unknown wording is a format demonstration only', () => {
    const lines = BRIEFER_SYSTEM_PROMPT.split('\n');
    const at = lines.findIndex((line) => line.startsWith('注意这个示例做对了什么'));
    expect(at).toBeGreaterThan(0);
    expect(lines[at + 1]).toBe('示例里的风险和未知项措辞只是格式示范,不要照抄;每条风险都必须来自 `risks[]` 的某一条(`from` 写对应句柄),每条未知项都必须在输入里有依据,没有依据就不要写。');
    // the worked example itself is not rewritten
    expect(lines[at - 2]).toBe('</example_output>');
    expect(BRIEFER_SYSTEM_PROMPT).toContain('"unknowns":["尚未记录这条规则不适用的情形。"]}');
  });
  it('reviewer prompt: a none recommendation is correct when there is no evaluator conclusion', () => {
    expect(BRIEF_REVIEWER_SYSTEM_PROMPT).toMatch(/`source\.facts\.evaluatorApplies` 为 `false`,或 `source\.facts\.evaluatorDecision` 为 `null` 时,没有评审结论可依,`recommendation` 为 `none`/);
    expect(BRIEF_REVIEWER_SYSTEM_PROMPT).toContain('不得因为"没给建议"判 false');
  });
});
it('rejects unsupported unknowns even without review wording', () => {
  const p = OB.buildBrieferInput({id:'x',status:'candidate',statement:'核对清单',incident:'忘记核对',expected:'核对'}, {principles:[]});
  const out = OB.validateBriefOutput(goodOutput(p, {unknowns:['某个需要您尚未给出结论的取舍,这里没有记录。']}),p,G);
  expect(out.errors.some(issue => issue.code === 'S19')).toBe(true);
});
