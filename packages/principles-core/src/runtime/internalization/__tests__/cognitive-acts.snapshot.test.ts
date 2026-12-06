/**
 * Review gate for cognitive-act wording (Requirement 2.1, 2.4; design.md P-2).
 *
 * The literals below are copied from design.md P-2 on purpose: the spec lives
 * outside the repository, so any wording change must edit this file too and
 * therefore pass review. The snapshot additionally pins the full registry text.
 */
import { describe, expect, it } from 'vitest';
import {
  COGNITIVE_ACTS,
  STATE_PRESETS,
  type CognitiveActId,
  type PdLocale,
} from '../rule-policy/cognitive-acts.js';

const P2_WORDING: Record<CognitiveActId, Record<PdLocale, { title: string; oneLine: string }>> = {
  clarify: {
    'zh-CN': { title: '澄清：确认你在解决正确的问题', oneLine: '用自己的话说清目标、完成标准、约束和不确定的地方。' },
    en: {
      title: 'Clarify: make sure you are solving the right problem',
      oneLine: 'State the goal, the done criteria, the constraints, and what you are unsure about, in your own words.',
    },
  },
  investigate: {
    'zh-CN': { title: '调查：先看清现状，再动手', oneLine: '查清与任务相关的真实实现、已有能力和影响面，每条发现注明证据。' },
    en: {
      title: 'Investigate: see how things actually are before you change them',
      oneLine: 'Find the real implementation, existing capabilities, and blast radius, with evidence for each finding.',
    },
  },
  weigh: {
    'zh-CN': { title: '权衡：比较做法，再做选择', oneLine: '至少比较两个可行做法，说明选择和放弃了什么。' },
    en: {
      title: 'Weigh: compare approaches before choosing one',
      oneLine: 'Compare at least two workable approaches and say what you chose and what you gave up.',
    },
  },
  anticipate: {
    'zh-CN': { title: '预判：想清楚会坏什么、怎么退回来', oneLine: '写出可能的破坏、不可逆的部分，以及出问题时怎么发现、怎么回退。' },
    en: {
      title: 'Anticipate: know what could break and how you would undo it',
      oneLine: 'Write down what could break, what cannot be undone, and how you would notice and roll back.',
    },
  },
  diagnose: {
    'zh-CN': { title: '诊断：停止重试，先找原因', oneLine: '描述失败现象，提出可能的原因，为每个原因设计一个能证伪它的检查。' },
    en: {
      title: 'Diagnose: stop retrying and find the cause',
      oneLine: 'Describe the failure, propose likely causes, and design a check that could rule out each one.',
    },
  },
  scope: {
    'zh-CN': { title: '收敛：划定这次做什么、不做什么', oneLine: '列出这次会改动的文件或目录，以及明确不做的事。' },
    en: {
      title: 'Scope: decide what this change will and will not touch',
      oneLine: 'List the files or directories you will change, and what you will deliberately not do.',
    },
  },
  verify: {
    'zh-CN': { title: '验证：对照目标检查结果', oneLine: '对照完成标准逐项检查，写出实际做了哪些检查和结果，没查到的如实写出。' },
    en: {
      title: 'Verify: check the result against the goal',
      oneLine:
        'Check each done criterion, record the checks you actually ran and their results, and state what you did not check.',
    },
  },
  escalate: {
    'zh-CN': { title: '请示：这一步需要 Owner 决定', oneLine: '停下来，把需要 Owner 决定的问题写清楚，等待 Owner 在 PD 中给出决定。' },
    en: {
      title: "Escalate: this step needs the Owner's decision",
      oneLine: "Stop, write down the question the Owner must decide, and wait for the Owner's decision in PD.",
    },
  },
};

const ACT_IDS = Object.keys(P2_WORDING) as CognitiveActId[];
const LOCALES: PdLocale[] = ['zh-CN', 'en'];

describe('cognitive act registry wording (P-2 gate)', () => {
  it('registers exactly the eight P-2 acts', () => {
    expect(Object.keys(COGNITIVE_ACTS).sort()).toEqual([...ACT_IDS].sort());
  });

  for (const id of ACT_IDS) {
    for (const locale of LOCALES) {
      it(`${id} (${locale}) title and oneLine match P-2 verbatim`, () => {
        const text = COGNITIVE_ACTS[id].text[locale];
        expect(text.title).toBe(P2_WORDING[id][locale].title);
        expect(text.oneLine).toBe(P2_WORDING[id][locale].oneLine);
      });
    }
  }

  it('full act text, skeletons and presets match the reviewed snapshot', () => {
    const acts = ACT_IDS.map((id) =>
      LOCALES.map((locale) => {
        const { name, title, oneLine, doList, dontList, fixedNote } = COGNITIVE_ACTS[id].text[locale];
        return {
          id,
          locale,
          name,
          title,
          oneLine,
          doList,
          dontList,
          fixedNote: fixedNote ?? null,
          outputSkeleton: COGNITIVE_ACTS[id].outputSkeleton[locale],
        };
      }),
    ).flat();
    expect(JSON.stringify(acts, null, 2)).toMatchSnapshot('acts');
    expect(JSON.stringify(STATE_PRESETS, null, 2)).toMatchSnapshot('state-presets');
  });
});