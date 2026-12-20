import { describe, it, expect } from 'vitest';
import { scanKeywords } from '../keyword-stage.js';
import type { UnifiedKeywordStore } from '../types.js';

const store: UnifiedKeywordStore = {
  version: 1,
  terms: {
    '这是错的': { term: '这是错的', weight: 0.9, precision: 'high', source: 'seed' },
    '不要自作主张': { term: '不要自作主张', weight: 0.9, precision: 'high', source: 'seed' },
    '不是让你': { term: '不是让你', weight: 0.85, precision: 'high', source: 'seed' },
    '我说的是': { term: '我说的是', weight: 0.9, precision: 'ambiguous', source: 'seed' },
    '都说了': { term: '都说了', weight: 0.8, precision: 'ambiguous', source: 'seed' },
    '不对': { term: '不对', weight: 0.5, precision: 'ambiguous', source: 'seed' },
    '垃圾': { term: '垃圾', weight: 0.6, precision: 'ambiguous', source: 'seed' },
  },
};

describe('scanKeywords', () => {
  // SPEC-PD-ADAPTIVE-CUE-ENGINE-001 §6.2.2 切换（Owner 批准 2026-12-19）：
  // 词库 precision 不再分流；每个有效命中都是确认候选。
  it('high-precision correction term → confirmation candidate, not a direct STRONG', () => {
    const result = scanKeywords('你又自作主张了，这是错的！', store);
    expect(result.matched).toBe(true);
    expect(result.matchedTerms).toContain('这是错的');
    expect(result.matchedPrecision).toBe('ambiguous');
    expect(result.needsLlmConfirmation).toBe(true);
    expect(result.suggestedType).toBe('correction');
  });

  it('ambiguous correction term → needs LLM confirmation', () => {
    const result = scanKeywords('这个不对', store);
    expect(result.matched).toBe(true);
    expect(result.matchedPrecision).toBe('ambiguous');
    expect(result.needsLlmConfirmation).toBe(true);
  });

  it('no keyword match → empty result, needs LLM', () => {
    const result = scanKeywords('请帮我修复 PR', store);
    expect(result.matched).toBe(false);
    expect(result.matchedTerms).toEqual([]);
    expect(result.needsLlmConfirmation).toBe(true);
  });

  it('precision no longer prioritizes: both matched terms surface as candidates', () => {
    // §6.2.2：词库 precision 不再分流——两个词都是确认候选，路由一律 ambiguous。
    const result = scanKeywords('不对，这是错的', store);
    expect(result.matchedPrecision).toBe('ambiguous');
    expect(result.needsLlmConfirmation).toBe(true);
    expect(result.matchedTerms).toContain('这是错的');
    expect(result.matchedTerms).toContain('不对');
  });
});

/**
 * SPEC v0.3 §3.2.2 P-1 负向矩阵——引号保护在 §6.2.2 切换后保留；
 * 第三人称/否定/假设语法特判已退役（它们只为把 HIGH 命中从直达通道降级而存在；
 * 直达通道消失后，语境由确认路径裁决，而非匹配器）。命中一律是确认候选。
 */
describe('P-1 semantic guards (quote protection survives the §6.2.2 switch)', () => {
  it('ordinary explicit correction outside quotes is a valid hit', () => {
    const result = scanKeywords('这是错的，请按我说的改', store);
    expect(result.matched).toBe(true);
    expect(result.matchedPrecision).toBe('ambiguous');
    expect(result.needsLlmConfirmation).toBe(true);
  });

  it('pure third-party quotation alone does not hit (inside paired quotes)', () => {
    const result = scanKeywords('他说“这是错的”，但我不确定', store);
    expect(result.matched).toBe(false);
    expect(result.matchedTerms).toEqual([]);
  });

  it('quoted agent words + explicit correction outside quotes still hits the outside cue', () => {
    const result = scanKeywords('你写的“这是错的”，不要自作主张', store);
    expect(result.matched).toBe(true);
    // 引号内命中被掩码；只有引号外的词成为候选。
    expect(result.matchedTerms).toEqual(['不要自作主张']);
    expect(result.matchedPrecision).toBe('ambiguous');
    expect(result.needsLlmConfirmation).toBe(true);
  });

  it('quoted agent words + correction outside without a cue stay non-STRONG (discovery path)', () => {
    // 覆盖边界如实保留：引号外没有任何词表提示词时，高精度路径不命中。
    const result = scanKeywords('你写的“这是错的”，我觉得有问题', store);
    expect(result.matched).toBe(false);
    expect(result.matchedTerms).toEqual([]);
  });

  it('third-person reported correction hits as a confirmation candidate (never STRONG)', () => {
    // §6.2.2：匹配器不再特判第三人称；命中即候选，语境由确认路径裁决。
    // 关键词路径不可能产生 STRONG。
    const result = scanKeywords('他说这是错的', store);
    expect(result.matched).toBe(true);
    expect(result.matchedPrecision).toBe('ambiguous');
    expect(result.needsLlmConfirmation).toBe(true);
  });

  it('ordinary colloquial terms hit as candidates (never STRONG)', () => {
    for (const text of ['我说的是这个文件', '都说了别改这个']) {
      const result = scanKeywords(text, store);
      expect(result.matched).toBe(true);
      expect(result.matchedPrecision).toBe('ambiguous');
      expect(result.needsLlmConfirmation).toBe(true);
    }
  });

  it('negated context hits as a candidate (context judged downstream)', () => {
    const result = scanKeywords('我不是让你改这里', store);
    expect(result.matched).toBe(true);
    expect(result.matchedPrecision).toBe('ambiguous');
    expect(result.needsLlmConfirmation).toBe(true);
  });

  it('P2-1: ambiguous terms inside paired quotes alone produce no candidate', () => {
    for (const text of ['他说“我说的是另一个文件”', '他说“都说了”']) {
      const result = scanKeywords(text, store);
      expect(result.matched).toBe(false);
      expect(result.matchedTerms).toEqual([]);
    }
  });

  it('P2-1: an ambiguous term outside the quotes still hits when the same term is also quoted', () => {
    const result = scanKeywords('他说“都说了”，都说了别改', store);
    expect(result.matched).toBe(true);
    expect(result.matchedPrecision).toBe('ambiguous');
    expect(result.matchedTerms).toContain('都说了');
  });

  it('P2-1: normal ambiguous speech outside quotes still enters Stage 2', () => {
    const result = scanKeywords('我说的是这个文件', store);
    expect(result.matched).toBe(true);
    expect(result.matchedPrecision).toBe('ambiguous');
  });

  it('ordinary requirement change / information addition produces no signal', () => {
    for (const text of ['请把按钮改成蓝色', '顺便补充一下测试用例', '这个需求我改主意了，用另一个方案']) {
      const result = scanKeywords(text, store);
      expect(result.matched).toBe(false);
      expect(result.matchedTerms).toEqual([]);
    }
  });
});

/**
 * §6.2.2 切换：假设/条件语境不再改变匹配器路由。原 P-1b 降级只为把假设句
 * 挡在直达 STRONG 通道之外；通道消失后，「如果这是错的」与真实纠正产生
 * 相同的匹配器输出——都是确认候选，由确认路径（Stage 2 裁判）裁决事实与假设。
 * 以下测试锁定这种语境无关性。
 */
describe('conditional / hypothetical context is matcher-invariant (§6.2.2)', () => {
  const directionalStore: UnifiedKeywordStore = {
    version: 1,
    terms: {
      ...store.terms,
      '方向反了': { term: '方向反了', weight: 0.9, precision: 'high', source: 'seed' },
      '方案有问题': { term: '方案有问题', weight: 0.9, precision: 'high', source: 'seed' },
      '不行': { term: '不行', weight: 0.8, precision: 'high', source: 'seed' },
    },
  };

  it('hypothetical markers downgrade a high-precision correction to ambiguous', () => {
    for (const text of ['如果这是错的，请告诉我', '要是这是错的呢', '假设这是错的', '万一这是错的']) {
      const result = scanKeywords(text, store);
      expect(result.matched).toBe(true);
      expect(result.matchedPrecision).toBe('ambiguous');
      expect(result.needsLlmConfirmation).toBe(true);
      expect(result.matchedTerms).toContain('这是错的');
    }
    const directional = scanKeywords('假如方向反了怎么办', directionalStore);
    expect(directional.matched).toBe(true);
    expect(directional.matchedPrecision).toBe('ambiguous');
    expect(directional.needsLlmConfirmation).toBe(true);
  });

  it('a real correction and a hypothetical sentence route identically (the judge decides)', () => {
    const hypothetical = scanKeywords('如果这是错的，请告诉我', store);
    const factual = scanKeywords('这是错的，重新做', store);
    const routingOf = (r: ReturnType<typeof scanKeywords>) => ({
      matched: r.matched,
      matchedPrecision: r.matchedPrecision,
      needsLlmConfirmation: r.needsLlmConfirmation,
      suggestedType: r.suggestedType,
    });
    expect(routingOf(factual)).toEqual(routingOf(hypothetical));
    expect(factual.matched).toBe(true);
    expect(factual.matchedTerms).toContain('这是错的');
    expect(factual.matchedPrecision).toBe('ambiguous');
    expect(factual.needsLlmConfirmation).toBe(true);
  });

  it('condition-before-sentence: the correction term is still a candidate (no matcher downgrade)', () => {
    // 原 P-1b 的跨小句回溯已退役：匹配器不再推理子句结构，命中一律是候选。
    for (const text of ['如果方向反了，这是错的', '假如方案有问题，这是错的', '万一不行，这是错的']) {
      const result = scanKeywords(text, directionalStore);
      expect(result.matched).toBe(true);
      expect(result.matchedTerms).toContain('这是错的');
      expect(result.matchedPrecision).toBe('ambiguous');
      expect(result.needsLlmConfirmation).toBe(true);
    }
  });

  it('sentence boundaries are irrelevant to the matcher: post-。 text routes the same', () => {
    const crossSentence = scanKeywords('如果方向反了。这是错的', directionalStore);
    expect(crossSentence.matched).toBe(true);
    expect(crossSentence.matchedTerms).toContain('这是错的');
    expect(crossSentence.matchedPrecision).toBe('ambiguous');
    expect(crossSentence.needsLlmConfirmation).toBe(true);
  });

  it('condition position is irrelevant to the matcher (condition after / term inside condition)', () => {
    // 纠正在前、条件在后：
    for (const text of ['这是错的，如果要改就改', '这是错的，如果是那样的话']) {
      const result = scanKeywords(text, store);
      expect(result.matched).toBe(true);
      expect(result.matchedTerms).toContain('这是错的');
      expect(result.matchedPrecision).toBe('ambiguous');
      expect(result.needsLlmConfirmation).toBe(true);
    }
    // 词本身位于条件小句内：同样只是候选。
    const insideCondition = scanKeywords('如果方向反了，请重做', directionalStore);
    expect(insideCondition.matchedTerms).toContain('方向反了');
    expect(insideCondition.matchedPrecision).toBe('ambiguous');
    expect(insideCondition.needsLlmConfirmation).toBe(true);
  });
});
