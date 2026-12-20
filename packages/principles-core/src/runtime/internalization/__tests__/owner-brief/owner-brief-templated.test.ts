/**
 * T5 templated-brief defects: self-reference wording, the pipeline-stage label, and
 * incident sentences that start with a connective. Synthetic data on unrelated topics.
 */
import { describe, expect, it } from 'vitest';
import * as OB from '../../owner-brief/ownerbrief.js';
import { OWNER_BRIEF_GLOSSARY } from '../../owner-brief/glossary.js';

const G = OB.compileGlossary(OWNER_BRIEF_GLOSSARY);

const SELF_ID = 'c0ffee11-aaaa-4bbb-8ccc-000000000001';
const OTHER_ID = 'beadfeed-1111-4222-8333-000000000002';
const STRANGER_ID = 'f00dcafe-2222-4333-8444-000000000003';

function principle(over: Partial<OB.OwnerBriefPrinciple> = {}): OB.OwnerBriefPrinciple {
  return {
    id: SELF_ID,
    status: 'candidate',
    channels: ['prompt'],
    statement: '确立持久原则:给番茄浇水前先看土壤湿度。',
    incident: '园丁连续三天给番茄浇水,没有看土壤湿度。根部发黑,叶片发黄。',
    expected: '园丁浇水前先检查土壤湿度。',
    risks: [],
    ...over,
  };
}

const other = (): OB.OwnerBriefPrinciple => principle({ id: OTHER_ID, statement: '确立持久原则:修剪玫瑰时先消毒剪刀。', incident: '剪刀没消毒,病害扩散。', expected: '修剪前先消毒。' });
const templated = (p: OB.OwnerBriefPrinciple, others: OB.OwnerBriefPrinciple[] = []): OB.OwnerBriefV1 =>
  OB.buildTemplatedBrief(p, { principles: [p, ...others] }, G);
const riskTexts = (brief: OB.OwnerBriefV1): string[] => brief.costAndRisk.map((r) => r.text);

describe('T5.1 a risk that names the principle itself reads "这条原则自身"', () => {
  const SELF_FULL = `与既有候选原则 ${SELF_ID} 高度重叠,分开采用会重复。`;
  const SELF_PREFIX = '与候选原则 c0ffee11 的适用范围有重叠,需要合并。';

  it('full id (golden)', () => {
    const p = principle({ risks: [SELF_FULL] });
    expect(riskTexts(templated(p, [other()]))).toEqual(['与既有候选原则这条原则自身高度重叠,分开采用会重复。']);
  });

  it('8-character prefix of a known id (golden)', () => {
    const p = principle({ risks: [SELF_PREFIX] });
    expect(riskTexts(templated(p, [other()]))).toEqual(['与候选原则这条原则自身的适用范围有重叠,需要合并。']);
  });

  it('a different known principle gets its short label; an id that is not a known principle stays verbatim (golden)', () => {
    const p = principle({ risks: [`与既有候选原则 ${OTHER_ID} 重叠。`, `与既有候选原则 ${STRANGER_ID} 重叠。`] });
    // The template never turns an id it cannot resolve into a claim about "另一条候选原则".
    expect(riskTexts(templated(p, [other()]))).toEqual(['与既有候选原则「修剪玫瑰时先消毒剪刀」重叠。', `与既有候选原则 ${STRANGER_ID} 重叠。`]);
  });

  it('the same sentence can name itself and another principle', () => {
    const p = principle({ risks: [`${SELF_ID} 与 ${OTHER_ID} 的范围交叉。`] });
    expect(riskTexts(templated(p, [other()]))).toEqual(['这条原则自身与「修剪玫瑰时先消毒剪刀」的范围交叉。']);
  });

  it('never "另一条候选原则" for the principle itself, and no id fragment is left', () => {
    const p = principle({ risks: [SELF_FULL, SELF_PREFIX] });
    for (const text of riskTexts(templated(p, [other()]))) {
      expect(text).toContain('这条原则自身');
      expect(text).not.toContain('另一条候选原则');
      expect(text).not.toMatch(/c0ffee11/i);
    }
  });

  it('works for gaps and mismatches as well as risks, and without the principle being in the context list', () => {
    const p = principle({ gaps: [`缺口:${SELF_ID} 没有覆盖保留期限。`], mismatches: [`不匹配:c0ffee11 与现状不符。`] });
    const brief = OB.buildTemplatedBrief(p, { principles: [other()] }, G);
    expect(riskTexts(brief)).toEqual(['缺口:这条原则自身没有覆盖保留期限。', '不匹配:这条原则自身与现状不符。']);
  });

  it('agrees with the briefer input: its self_reference marker is set exactly where the templated brief says "自身"', () => {
    const p = principle({ risks: [SELF_FULL, SELF_PREFIX, `与既有候选原则 ${OTHER_ID} 重叠。`, `与既有候选原则 ${STRANGER_ID} 重叠。`, '这条规则的适用范围可能偏宽。'] });
    const principles = [p, other()];
    const input = OB.buildBrieferInput(p, { principles, evaluatorDecision: null, G });
    const marked = input.risks.map((r) => r.note === 'self_reference');
    const worded = riskTexts(OB.buildTemplatedBrief(p, { principles }, G)).map((t) => t.includes('这条原则自身'));
    expect(marked).toEqual([true, true, false, false, false]);
    expect(worded).toEqual(marked);
  });

  it('computeRelations reports the same self reference as upstream data quality, and the brief wording does not depend on it', () => {
    const p = principle({ risks: [SELF_FULL] });
    const relations = OB.computeRelations([p, other()]);
    expect(JSON.stringify(relations.dataQuality)).toContain(p.id.slice(0, 8));
    expect(riskTexts(OB.buildTemplatedBrief(p, { principles: [p, other()], relations: relations.relations }, G))[0]).toContain('这条原则自身');
  });
});

describe('T5.2 the pipeline-stage label is preserved by the glossary', () => {
  it.each([
    ['据此 Stage B 归纳出通用做法:浇水前先看土壤。', '据此 Stage B 归纳出通用做法:浇水前先看土壤。'],
    ['Stage B 归纳做法:浇水前先看土壤。', 'Stage B 归纳做法:浇水前先看土壤。'],
    ['冲突留空,待 Stage A 权威裁定。', '冲突留空,待 Stage A 权威裁定。'],
    ['stage 之间没有关系,Stage 也不是标签。', 'stage 之间没有关系,Stage 也不是标签。'],
    ['Stages B and C are unrelated words.', 'Stages B and C are unrelated words.'],
  ])('%s', (input, expected) => {
    expect(OB.applyGlossary(input, G).text).toBe(expected);
  });

  it('does not erase the deciding stage', () => {
    expect(OB.applyGlossary('待 Stage A 裁定', G).text).toContain('Stage A');
    expect(OB.applyGlossary('待 Stage B 裁定', G).text).toContain('Stage B');
  });

  it('templated brief: keeps the original stage', () => {
    const p = principle({
      statement: '确立持久原则:Stage B 归纳做法:浇水前先看土壤湿度。',
      incident: '园丁浇水过多,据此 Stage B 归纳出通用做法。根部发黑。',
      risks: ['冲突留空,待 Stage A 权威裁定。'],
    });
    expect(JSON.stringify(templated(p))).toContain('Stage A');
  });
});

describe('T5.3 incident sentences that start with a connective', () => {
  const lead = (incident: string): string => templated(principle({ incident })).whatHappened.lead;
  const points = (incident: string): string[] => templated(principle({ incident })).whatHappened.points.map((x) => x.text);

  it('sentence split really produces the half-sentences (the defect is in the input shape, not in the renderer)', () => {
    expect(OB.splitSentences('园丁浇水过多;且没有看土壤湿度。')).toEqual(['园丁浇水过多;', '且没有看土壤湿度。']);
  });

  it.each([
    ['且', '园丁浇水过多;且没有看土壤湿度。', '没有看土壤湿度。'],
    ['并且', '园丁浇水过多;并且没有看土壤湿度。', '没有看土壤湿度。'],
    ['而且', '园丁浇水过多;而且没有看土壤湿度。', '没有看土壤湿度。'],
    ['同时', '园丁浇水过多;同时没有看土壤湿度。', '没有看土壤湿度。'],
    ['同时 + 逗号', '园丁浇水过多;同时,没有看土壤湿度。', '没有看土壤湿度。'],
    ['并且 + 顿号', '园丁浇水过多;并且、没有看土壤湿度。', '没有看土壤湿度。'],
  ])('leading "%s" is stripped from the second sentence', (_name, incident, expected) => {
    expect(points(incident)).toEqual([expected]);
    expect(lead(incident)).toBe('园丁浇水过多;');
  });

  it('only a sentence-initial connective is touched; the same words inside a sentence, "并非", "且慢" and "同时代" are kept', () => {
    expect(points('园丁浇水过多。叶片发黄且根部发黑,同时土壤积水。')).toEqual(['叶片发黄且根部发黑,同时土壤积水。']);
    expect(points('园丁浇水过多。并非土壤太干。')).toEqual(['并非土壤太干。']);
    expect(points('园丁浇水过多。且慢,先看土壤。')).toEqual(['且慢,先看土壤。']);
    expect(points('园丁浇水过多。同时代的园丁也这样做。')).toEqual(['同时代的园丁也这样做。']);
  });

  it('sentence-to-point alignment is unchanged: each point still cites its own incident sentence by index', () => {
    const incident = '园丁浇水过多;且没有看土壤湿度。并且根部发黑;同时叶片发黄。';
    const brief = templated(principle({ incident }));
    expect(brief.whatHappened.points.map((x) => x.text)).toEqual(['没有看土壤湿度。', '根部发黑;', '叶片发黄。']);
    expect(brief.whatHappened.points.map((x) => x.ref.targets[0])).toEqual([
      { kind: 'incident_sentence', index: 1 },
      { kind: 'incident_sentence', index: 2 },
      { kind: 'incident_sentence', index: 3 },
    ]);
    expect(brief.whatHappened.lead).toBe('园丁浇水过多;');
  });

  it('a connective-only sentence is left as written (nothing to strip into)', () => {
    expect(points('园丁浇水过多。同时。')).toEqual(['同时。']);
  });

  it('no information is lost: every content character of the original survives (only the connective and its comma go)', () => {
    const incident = '园丁浇水过多;且没有看土壤湿度。并且根部发黑;同时,叶片发黄。';
    const brief = templated(principle({ incident }));
    const kept = [brief.whatHappened.lead, ...brief.whatHappened.points.map((x) => x.text)].join('');
    const squash = (s: string): string => s.replace(/并且|而且|同时|且|[,、]/g, '');
    expect(squash(kept)).toBe(squash(incident));
  });

  it('the generated-brief path is untouched: the briefer still sees the original sentences', () => {
    const p = principle({ incident: '园丁浇水过多;且没有看土壤湿度。' });
    const input = OB.buildBrieferInput(p, { principles: [p], evaluatorDecision: null, G });
    expect(input.evidence.map((e) => e.text)).toEqual(['园丁浇水过多;', '且没有看土壤湿度。']);
  });
});
