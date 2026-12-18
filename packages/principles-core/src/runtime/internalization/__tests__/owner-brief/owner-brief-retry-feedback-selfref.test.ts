/**
 * Retry feedback and self-reference wording of the GENERATED brief.
 *  - every S2/S3 validator message carries the limit AND the actual value, so renderRetryFeedback
 *    contains code, field path, limit and actual value (system text only, no model words);
 *  - a risk that upstream data attached to the principle itself (note: self_reference) is written as
 *    "这条原则自身", the same wording the templated brief uses; writing it as another candidate principle is rejected.
 * Synthetic data only.
 */
import { describe, expect, it } from 'vitest';
import * as OB from '../../owner-brief/ownerbrief.js';
import { BRIEFER_SYSTEM_PROMPT, BRIEF_REVIEWER_SYSTEM_PROMPT } from '../../owner-brief/prompts.js';
import { assembleOwnerBriefInput, type BriefSubjectRows } from '../../owner-brief/owner-brief-input.js';
import { G, goodOutput, ruleRows } from './brief-test-helpers.js';

function inputOf(rows: BriefSubjectRows): OB.BrieferInput {
  const assembled = assembleOwnerBriefInput(rows, G);
  if (!assembled.ok) throw new Error('fixture not assemblable');
  return OB.buildBrieferInput(assembled.principle, assembled.context);
}

const rule = inputOf(ruleRows());
const L = OB.LIMITS;
const issuesOf = (input: OB.BrieferInput, output: unknown, code: string): OB.ValidationIssue[] =>
  OB.validateBriefOutput(output, input, G).errors.filter((e) => e.code === code);
const firstPoint = (): { text: string; evidence: string[] } => {
  const [point] = goodOutput(rule).points;
  if (!point) throw new Error('fixture has no point');
  return point;
};
const extraRisk = { text: '这条规则的适用范围可能偏宽,需要在落地时再确认。', severity: 'low' as const, from: ['R2'] };

describe('retry feedback: every S2/S3 message carries code, path, limit and actual value', () => {
  type Case = { name: string; input: OB.BrieferInput; output: unknown; code: 'S2' | 'S3'; path: string; limit: number | number[]; actual: number };
  const noEvidence: OB.BrieferInput = { ...rule, evidence: [] };
  const cases: Case[] = [
    { name: 'claim too long', input: rule, output: goodOutput(rule, { claim: '遇到不确定的情况,先确认再行动,备份不成功就先停下来问您,而不是自己猜着继续往下做下去。' }), code: 'S2', path: 'claim', limit: L.claim, actual: OB.cp('遇到不确定的情况,先确认再行动,备份不成功就先停下来问您,而不是自己猜着继续往下做下去。') },
    { name: 'too many points', input: rule, output: goodOutput(rule, { points: Array.from({ length: L.points + 1 }, () => firstPoint()) }), code: 'S3', path: 'points', limit: L.points, actual: L.points + 1 },
    { name: 'too many unknowns', input: rule, output: goodOutput(rule, { unknowns: Array.from({ length: L.unknowns + 1 }, (_, i) => `尚未确认的事项 ${i + 1}。`) }), code: 'S3', path: 'unknowns', limit: L.unknowns, actual: L.unknowns + 1 },
    { name: 'too many ordinary risks', input: rule, output: goodOutput(rule, { risks: [...goodOutput(rule).risks, ...Array.from({ length: L.ordinaryRisks + 1 }, () => extraRisk)] }), code: 'S3', path: 'risks', limit: [L.ordinaryRisks, L.totalRisks], actual: L.ordinaryRisks + 1 + goodOutput(rule).risks.length },
    { name: 'points written although there is no incident text', input: noEvidence, output: goodOutput(rule, { unknowns: ['没有找到当时的记录。'] }), code: 'S3', path: 'points', limit: 0, actual: goodOutput(rule).points.length },
    { name: 'no incident text and no unknowns', input: noEvidence, output: goodOutput(rule, { points: [], unknowns: [] }), code: 'S3', path: 'unknowns', limit: 1, actual: 0 },
    { name: 'incident text but no point', input: rule, output: goodOutput(rule, { points: [] }), code: 'S3', path: 'points', limit: 1, actual: 0 },
  ];

  it.each(cases)('$name', ({ input, output, code, path, limit, actual }) => {
    const found = issuesOf(input, output, code).filter((e) => e.path === path);
    expect(found.length, JSON.stringify(OB.validateBriefOutput(output, input, G).errors)).toBeGreaterThan(0);
    const limits = Array.isArray(limit) ? limit : [limit];
    for (const issue of found) {
      expect(limits.some((x) => issue.message.includes(String(x))), `limit missing in: ${issue.message}`).toBe(true);
      if (!issue.message.includes(`现在 ${actual}`) && !issue.message.includes(`有 ${actual}`)) throw new Error(`actual value ${actual} missing in: ${issue.message}`);
    }
    const feedback = OB.renderRetryFeedback(found);
    expect(feedback).toContain(`[${code}] ${path}:`);
    expect(limits.some((x) => feedback.includes(String(x)))).toBe(true);
    expect(feedback).toContain(String(actual));
  });

  it('the first-layer total (S2) already carries limit and actual', () => {
    const long = '遇到不确定的情况,先确认再行动,备份不成功就先停下来问您,';
    const output = goodOutput(rule, { claim: long.slice(0, 20), lead: long.repeat(4).slice(0, L.lead), afterAdoption: long.repeat(5).slice(0, L.after), points: Array.from({ length: L.points }, () => ({ ...firstPoint(), text: long.repeat(3).slice(0, L.point) })) });
    const found = issuesOf(rule, output, 'S2').filter((e) => e.path === 'firstLayer');
    expect(found).toHaveLength(1);
    expect(found[0]?.message).toMatch(/首层合计 \d+ 字,硬上限 \d+ 字/);
  });
});

describe('risk text limit: 60 characters (was 50); every other limit is unchanged', () => {
  const riskOfLength = (n: number): string => Array.from('这条规则的适用范围可能偏宽,需要在落地时再确认。'.repeat(5)).slice(0, n).join('');
  const withRiskLength = (n: number): unknown => goodOutput(rule, { risks: [{ text: riskOfLength(n), severity: 'low', from: ['R1'] }, { text: '这条规则的适用范围可能偏宽。', severity: 'low', from: ['R2'] }] });

  it('pins the limits', () => {
    expect(L).toMatchObject({ claim: 40, lead: 60, point: 40, after: 80, risk: 60, reason: 60, unknown: 50, points: 4, ordinaryRisks: 4, totalRisks: 6, unknowns: 3, firstLayerTarget: 200, firstLayerHard: 240 });
  });

  it('60 characters pass, 61 are an S2 error that names the limit and the actual length', () => {
    expect(issuesOf(rule, withRiskLength(60), 'S2')).toEqual([]);
    expect(OB.validateBriefOutput(withRiskLength(60), rule, G).ok).toBe(true);
    const over = issuesOf(rule, withRiskLength(61), 'S2');
    expect(over).toHaveLength(1);
    expect(over[0]).toMatchObject({ code: 'S2', path: 'risks[0].text' });
    expect(over[0]?.message).toContain('有 61 字,上限 60 字');
    expect(OB.renderRetryFeedback(over)).toContain('[S2] risks[0].text:');
    expect(OB.renderRetryFeedback(over)).toContain('有 61 字,上限 60 字');
  });

  it('the briefer prompt tells the model the new limit (the placeholder is filled from LIMITS)', () => {
    const rendered = OB.renderPrompt(BRIEFER_SYSTEM_PROMPT, G);
    expect(rendered).toContain('每条 ≤60 字):');
    expect(rendered).not.toContain('每条 ≤50 字):');
  });

  it('the first-layer budget does not count risk texts, so the wider limit cannot create first-layer warnings', () => {
    const longRisks = goodOutput(rule, { risks: [{ text: riskOfLength(60), severity: 'low', from: ['R1'] }, { text: riskOfLength(60), severity: 'low', from: ['R2'] }] });
    const base = OB.validateBriefOutput(goodOutput(rule), rule, G).warnings.filter((w) => w.path === 'firstLayer');
    expect(OB.validateBriefOutput(longRisks, rule, G).warnings.filter((w) => w.path === 'firstLayer')).toEqual(base);
  });

  it('the templated brief keeps its own, wider limit', () => {
    expect(OB.TEMPLATED_LIMITS.risk).toBe(220);
  });
});
describe('self-reference wording of the generated brief (T5.1 aligned with the templated brief)', () => {
  const SELF_ID = 'c0ffee11-aaaa-4bbb-8ccc-000000000001';
  const OTHER_ID = 'beadfeed-1111-4222-8333-000000000002';
  const mk = (id: string, over: Partial<OB.OwnerBriefPrinciple> = {}): OB.OwnerBriefPrinciple => ({
    id, status: 'candidate', channels: ['prompt'], statement: '确立持久原则:给番茄浇水前先看土壤湿度。', incident: '园丁连续三天给番茄浇水,没有看土壤湿度。根部发黑,叶片发黄。', expected: '园丁浇水前先检查土壤湿度。', risks: [], ...over,
  });
  const selfOnly = mk(SELF_ID, { risks: [`与既有候选原则 ${SELF_ID} 高度重叠,分开采用会重复。`, '这条规则的适用范围可能偏宽。'] });
  const mixed = mk(SELF_ID, { risks: [`与既有候选原则 ${SELF_ID} 高度重叠。`, `与既有候选原则 ${OTHER_ID} 高度重叠。`] });
  const other = mk(OTHER_ID, { statement: '确立持久原则:修剪玫瑰时先消毒剪刀。', incident: '剪刀没消毒,病害扩散。', risks: [] });
  const build = (p: OB.OwnerBriefPrinciple, ps: OB.OwnerBriefPrinciple[]): OB.BrieferInput => OB.buildBrieferInput(p, { principles: ps, evaluatorDecision: null, G });
  const withRisk = (input: OB.BrieferInput, text: string, handle = 'R1'): unknown =>
    goodOutput(input, { risks: [{ text, severity: 'medium', from: [handle] }, ...goodOutput(input).risks.filter((r) => !r.from.includes(handle))] });
  const s7 = (input: OB.BrieferInput, output: unknown): string[] => issuesOf(input, output, 'S7').map((e) => e.message);
  const withEvaluator = (input: OB.BrieferInput): OB.BrieferInput => ({ ...input, facts: { ...input.facts, channel: 'code_tool_hook', evaluatorApplies: true, evaluatorDecision: 'approved' } });

  it('premise: a self reference is not an overlap — it is in neither overlap list nor in related[], and carries the marker', () => {
    const input = build(selfOnly, [selfOnly, other]);
    expect(input.risks[0]).toMatchObject({ handle: 'R1', mustKeep: 'overlap', note: 'self_reference' });
    expect(input.risks[0]?.text).toContain('〔本条〕');
    expect(input.facts.overlapsWithPending).toEqual([]);
    expect(input.facts.overlapsWithActive).toEqual([]);
    expect(input.related).toEqual([]);
  });

  it.each([
    ['记录里写着它与这条原则自身重叠。'],
    ['PD 的记录把这条原则自身当成了重叠对象,这是数据错误。'],
  ])('writing "这条原则自身" passes: %s', (text) => {
    const input = build(selfOnly, [selfOnly, other]);
    const output = withRisk(input, text);
    expect(s7(input, output)).toEqual([]);
    const result = OB.validateBriefOutput(output, input, G);
    expect(result.errors, JSON.stringify(result.errors)).toEqual([]);
  });

  it.each([
    ['PD 提示它可能与其他候选原则重叠。'],
    ['它与另一条候选原则高度重叠,分开采用会重复。'],
    ['记录里它与另一条待您决定的原则重叠。'],
    ['它和别的候选原则有交叉。'],
  ])('writing it as another principle is rejected (S7): %s', (text) => {
    const input = build(selfOnly, [selfOnly, other]);
    const messages = s7(input, withRisk(input, text));
    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain('这条原则自身');
  });

  it('the rejection applies only to a risk made purely of self-reference handles (a merged risk that also covers a real overlap may name "其他")', () => {
    const input = build(mixed, [mixed, other]);
    expect(input.risks.map((r) => r.note ?? null)).toEqual(['self_reference', null]);
    const output = goodOutput(input, { risks: [{ text: '它与自己和其他候选原则都有重叠记录,分开采用会重复。', severity: 'medium', from: ['R1', 'R2'] }] });
    expect(s7(input, output)).toEqual([]);
  });

  it('one source risk that names the principle itself AND a real other principle: writing both correctly passes (S7 is not applied)', () => {
    const both = mk(SELF_ID, { risks: [`与既有候选原则 ${SELF_ID}、${OTHER_ID} 高度重叠,建议合并。`] });
    const input = build(both, [both, other]);
    expect(input.risks[0]).toMatchObject({ handle: 'R1', mustKeep: 'overlap', note: 'self_reference' });
    expect(input.risks[0]?.text).toMatch(/〔本条〕/);
    expect(input.risks[0]?.text).toMatch(/〔P1〕/);
    const right = withRisk(input, '它与另一条待您决定的原则「修剪玫瑰时先消毒剪刀」重叠;记录里还写着它与这条原则自身重叠。');
    expect(s7(input, right)).toEqual([]);
    expect(OB.validateBriefOutput(right, input, G).errors, JSON.stringify(OB.validateBriefOutput(right, input, G).errors)).toEqual([]);
    expect(s7(input, withRisk(input, '它与其他候选原则高度重叠,建议合并。'))).toEqual([]);
  });

  it('a self-only risk written as another candidate principle is still rejected, even when other principles exist elsewhere in the input', () => {
    const input = build(mixed, [mixed, other]);
    expect(input.risks[0]?.text).not.toMatch(/〔P\d+〕/);
    expect(s7(input, goodOutput(input, { risks: [{ text: '它与另一条候选原则高度重叠。', severity: 'medium', from: ['R1'] }, { text: '它与另一条待您决定的原则重叠,分开采用会重复。', severity: 'medium', from: ['R2'] }] }))).toHaveLength(1);
  });
  it('a genuine overlap risk (no marker) is still written as another principle', () => {
    const input = build(mixed, [mixed, other]);
    const output = goodOutput(input, { risks: [{ text: '记录里它与这条原则自身重叠。', severity: 'medium', from: ['R1'] }, { text: '它与另一条待您决定的原则重叠,分开采用会重复。', severity: 'medium', from: ['R2'] }] });
    expect(s7(input, output)).toEqual([]);
  });

  it('the recommendation rules do not treat a self reference as an overlap', () => {
    const input = withEvaluator(build(selfOnly, [selfOnly, other]));
    const adopt = OB.validateBriefOutput(goodOutput(input, { risks: [{ text: '记录里它与这条原则自身重叠,应是记录有误。', severity: 'medium', from: ['R1'] }, { text: '这条规则的适用范围可能偏宽,需要在落地时再确认。', severity: 'low', from: ['R2'] }], recommendation: { action: 'adopt', basis: 'evidence', reason: '事故后果明确。' } }), input, G);
    expect(adopt.errors.filter((e) => e.code === 'S9' && e.message.includes('重叠'))).toEqual([]);
    const overlapBasis = OB.validateBriefOutput(goodOutput(input, { recommendation: { action: 'defer', basis: 'overlap', reason: '它与另一条候选原则重叠。' } }), input, G);
    expect(overlapBasis.errors.some((e) => e.code === 'S9' && e.path === 'recommendation.basis')).toBe(true);
  });

  it('prompts: no copyable example sentence that carries a judgement ("应是记录有误"), and the self-reference bullet has no worked example at all', () => {
    for (const prompt of [BRIEFER_SYSTEM_PROMPT, BRIEF_REVIEWER_SYSTEM_PROMPT]) {
      expect(prompt).not.toContain('应是记录有误');
      expect(prompt).not.toContain('记录有误');
    }
    const bullet = BRIEFER_SYSTEM_PROMPT.split('\n').find((line) => line.includes('self_reference') && line.includes('这条原则自身'));
    expect(bullet).toBe('- 如果某条风险带 `note: "self_reference"`,说明上游数据把这条原则自己当成了"重叠对象",这是数据错误。把 `〔本条〕` 写成"这条原则自身",**不要写成"另一条候选原则"或"其他候选原则"**。');
  });

  it('prompts: the recommendation table row for pending overlaps only applies when a review applies and has a conclusion', () => {
    const rows = BRIEFER_SYSTEM_PROMPT.split('\n').filter((line) => line.startsWith('| ') && line.includes('overlapsWithPending'));
    expect(rows).toEqual(['| `facts.overlapsWithPending` 不为空,**且** `evaluatorApplies` 为 `true`、`evaluatorDecision` 不为 `null`(否则 `recommendation` 一律 `none`) | `defer`(建议先合并再决定) | `overlap` |']);
    // the other table rows are untouched
    expect(BRIEFER_SYSTEM_PROMPT).toContain('| `evaluatorDecision` 为 `null` | `none`(不替系统编结论) | `none` |');
    expect(BRIEFER_SYSTEM_PROMPT).toContain('| 拿不准 | `none` | `none` |');
  });
  it('prompts: the briefer is told to write "这条原则自身", the reviewer checks for it, and the old "其他候选原则" instruction is gone', () => {
    expect(BRIEFER_SYSTEM_PROMPT).toMatch(/写成"这条原则自身"/);
    expect(BRIEFER_SYSTEM_PROMPT).toMatch(/不要写成"另一条候选原则"或"其他候选原则"/);
    expect(BRIEFER_SYSTEM_PROMPT).not.toContain('你只能写成"PD 提示它可能与其他候选原则重叠"');
    expect(BRIEFER_SYSTEM_PROMPT).not.toContain('绝不能写成"与自己重叠"');
    expect(BRIEF_REVIEWER_SYSTEM_PROMPT).toMatch(/应写成"这条原则自身",不得写成"另一条候选原则"或"其他候选原则"/);
    expect(BRIEF_REVIEWER_SYSTEM_PROMPT).not.toContain('简报不得写成"与自己重叠"');
  });

});