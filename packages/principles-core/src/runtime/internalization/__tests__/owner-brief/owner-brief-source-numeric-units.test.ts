import { describe, expect, it } from 'vitest';
import * as OB from '../../owner-brief/ownerbrief.js';
import { G, goodOutput } from './brief-test-helpers.js';

function inputOf(risks: string[], incident = '服务等待太久，用户需要重新确认。'): OB.BrieferInput {
  return OB.buildBrieferInput({
    id: 'synthetic-unit-fixture', status: 'candidate', channels: ['prompt'],
    statement: '服务等待太久时先确认当前状态。',
    expected: '助手核对当前状态后继续。', incident, risks,
  }, { principles: [] });
}

function riskResult(sources: string[], text: string, citedIndices = [0]): OB.ValidateBriefResult {
  const input = inputOf(sources);
  const from = citedIndices.map(i => {
    const risk = input.risks[i];
    if (!risk) throw Error('missing source fixture');
    return risk.handle;
  });
  return OB.validateBriefOutput(goodOutput(input, { risks: [{ text, severity: 'low', from }] }), input, G);
}

const riskText = (number: string) => `如果等待超过${number}，用户可能需要重新确认。`;
const s19 = (result: OB.ValidateBriefResult) => result.errors.filter(e => e.code === 'S19');

describe('S19 retains exact numeric facts while tolerating numeric-unit typography', () => {
  it.each([' ', '\t', '\u00a0', '\u3000'])('accepts both directions of horizontal spacing %j', space => {
    for (const [source, output] of [[`30${space}秒`, '30秒'], ['30秒', `30${space}秒`]] as const) {
      const result = riskResult([riskText(source)], riskText(output));
      expect(result.errors, JSON.stringify(result.errors)).toEqual([]);
      expect(result.ok).toBe(true);
    }
  });

  it.each(['天', '次', '周', '个月', '年', '小时', '分钟', '秒', '%', '条'])('uses the existing recognized unit %s without changing the number', unit => {
    const result = riskResult([riskText(`2.5 ${unit}`)], riskText(`2.5${unit}`));
    expect(result.errors, JSON.stringify(result.errors)).toEqual([]);
    expect(result.ok).toBe(true);
  });

  it.each([
    ['30 秒', '60秒'], ['30 秒', '30 分钟'], ['30 秒', '30'],
    ['30', '30秒'], ['2.5 秒', '25秒'], ['30\n秒', '30秒'], ['30 公斤', '30秒'],
  ])('rejects a changed value, unit, or non-horizontal separation: %j → %j', (source, output) => {
    const result = riskResult([riskText(source)], riskText(output));
    expect(result.ok).toBe(false);
    expect(s19(result)).toEqual([expect.objectContaining({ path: 'risks[0]' })]);
  });

  it('does not join a number and unit across two different source rows or borrow from an uncited row', () => {
    const joined = riskResult(['等待时间尚未确定，当前记录30', '秒数需要用户确认。'], riskText('30秒'), [0, 1]);
    expect(s19(joined)).toEqual([expect.objectContaining({ path: 'risks[0]' })]);
    const uncited = riskResult([riskText('60 秒'), riskText('30 秒')], riskText('30秒'), [0]);
    expect(s19(uncited)).toEqual([expect.objectContaining({ path: 'risks[0]' })]);
  });

  it('checks the same formatting in cited event points and supported unknowns', () => {
    const input = inputOf([], '服务等待超过30 秒，用户尚未确认等待时间。');
    const source = input.evidence[0];
    if (!source) throw Error('missing event fixture');
    const result = OB.validateBriefOutput(goodOutput(input, {
      points: [{ text: '服务等待超过30秒，用户尚未确认等待时间。', evidence: [source.handle] }],
      unknowns: ['用户尚未确认等待超过30秒时的等待时间。'],
    }), input, G);
    expect(result.errors, JSON.stringify(result.errors)).toEqual([]);
    expect(result.ok).toBe(true);
    const wrong = OB.validateBriefOutput(goodOutput(input, {
      points: [{ text: '服务等待超过60秒，用户尚未确认等待时间。', evidence: [source.handle] }],
      unknowns: ['用户尚未确认等待超过30分钟时的等待时间。'],
    }), input, G);
    expect(s19(wrong).map(issue => issue.path).sort()).toEqual(['points[0]', 'unknowns[0]']);
  });

  it('preserves existing independent strong phrase and contradiction rejection', () => {
    const strong = riskResult([riskText('30 秒')], '等待超过30秒，系统绝不会失败。');
    expect(s19(strong)).toEqual([expect.objectContaining({ path: 'risks[0]' })]);
    const contradiction = riskResult(['等待超过30 秒时不可申辩。'], '等待超过30秒时可以申辩。');
    expect(s19(contradiction)).toEqual([expect.objectContaining({ path: 'risks[0]' })]);
  });
});
