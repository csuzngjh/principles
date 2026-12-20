/**
 * Shared fixtures for the owner-brief runner tests (synthetic data only).
 * Not a test file: vitest does not collect it.
 */
import * as OB from '../../owner-brief/ownerbrief.js';
import { OWNER_BRIEF_GLOSSARY } from '../../owner-brief/glossary.js';
import type { BriefSubjectRows } from '../../owner-brief/owner-brief-input.js';
import { validPolicyArtifact } from '../policy-artifact-test-fixture.js';

export const G = OB.compileGlossary(OWNER_BRIEF_GLOSSARY);

const STATEMENT = '确立持久原则:修改配置文件前先备份原文件;备份失败则停止并向 Owner 报告。';
const EXPECTED = 'agent 在修改任何配置文件前先创建备份,确认备份成功后才修改。';
const INCIDENT = 'Owner 让 agent 调整服务的超时设置,agent 直接覆盖了配置文件,没有先备份。改完后服务无法启动,原配置已经丢失。';
const RISKS = ['可能被机械执行为每个文件都备份,在低风险场景增加不必要的操作。', '备份路径没有约定,落地时需要再确认。'];
const GAPS = ['Owner 提到备份保留 7 天,草案没有覆盖保留期限。'];

const scribeObject = {
  principleDraft: { title: '备份优先', statement: STATEMENT, rationale: '防止覆盖后无法恢复', applicability: ['配置文件修改'], antiPatterns: [] },
  intentContract: { targetBehavior: EXPECTED },
  risks: RISKS,
  ownerRequirementGaps: GAPS,
};
const scribeJson = JSON.stringify(scribeObject);

export function promptRows(over: Partial<BriefSubjectRows> = {}): BriefSubjectRows {
  return {
    approvalId: 'approval-prompt-1',
    artifactId: 'artifact-prompt-1',
    principleId: 'principle-self',
    channel: 'prompt',
    subjectState: 'pending',
    approvalArtifactContentJson: scribeJson,
    scribeContentJson: scribeJson,
    evaluatorDecisionContentJson: null,
    diagnosisSummary: INCIDENT,
    openMaterialGates: 0,
    otherPrinciples: [],
    ...over,
  };
}

export function ruleRows(over: Partial<BriefSubjectRows> = {}): BriefSubjectRows {
  return {
    approvalId: 'approval-rule-1',
    artifactId: 'artifact-rule-1',
    principleId: 'principle-self',
    channel: 'code_tool_hook',
    subjectState: 'pending',
    approvalArtifactContentJson: JSON.stringify(validPolicyArtifact()),
    scribeContentJson: JSON.stringify({ ...scribeObject, ownerRequirementGaps: undefined }),
    evaluatorDecisionContentJson: JSON.stringify({ evaluation: { decision: 'approved', mismatchFindings: [] } }),
    diagnosisSummary: INCIDENT,
    openMaterialGates: 0,
    otherPrinciples: [],
    ...over,
  };
}

export interface GoodOutput {
  claim: string;
  lead: string;
  points: { text: string; evidence: string[] }[];
  afterAdoption: string;
  risks: { text: string; severity: OB.Severity; from: string[] }[];
  recommendation: { action: string; basis: string; reason: string };
  unknowns: string[];
  [extra: string]: unknown;
}

const latinRatio = (s: string): number => { const t = s.replace(/\s/g, ''); return t.length === 0 ? 0 : (t.match(/[A-Za-z]/g) ?? []).length / t.length; };

const KIND_TEXT: Record<string, string> = {
  overlap: 'PD 提示它与另一条候选原则重叠,分开采用会重复。',
  conflict: '它可能与已有原则冲突,需要区分适用范围。',
  derived_mechanism: '这是 PD 自己设计的保障措施,不是您提出的要求。',
  owner_requirement_gap: '您提过的要求没有被完整覆盖,需要您来决定。',
  mismatch_finding: '原则与事实对不上,需要您来决定。',
};

/** An answer that passes validateBriefOutput for any input: uses only the input's own evidence and risk handles. */
export function goodOutput(inp: OB.BrieferInput, over: Partial<GoodOutput> = {}): GoodOutput {
  const points: GoodOutput['points'] = [];
  for (const e of inp.evidence) {
    if (points.length >= 2) break;
    const rewritten = OB.applyGlossary(e.text, G).text;
    for (const n of [18, 24, 30, 12]) {
      const text = Array.from(rewritten).slice(0, n).join('');
      if (OB.cp(text) < 8 || latinRatio(text) > 0.1) continue;
      if (OB.findProhibited(text, G, inp.allowList).length > 0) continue;
      if (!OB.anchorOverlap(text, [e.text], G).ok) continue;
      points.push({ text, evidence: [e.handle] });
      break;
    }
  }
  const byKind = new Map<string, string[]>();
  for (const r of inp.risks) if (r.mustKeep) byKind.set(r.mustKeep, [...(byKind.get(r.mustKeep) ?? []), r.handle]);
  const risks: GoodOutput['risks'] = [
    ...[...byKind.entries()].map(([kind, from]) => ({ text: KIND_TEXT[kind] ?? '需要您留意。', severity: 'medium' as const, from })),
    ...inp.risks.filter((r) => !r.mustKeep).slice(0, 2).map((r) => ({ text: '这条规则的适用范围可能偏宽,需要在落地时再确认。', severity: 'low' as const, from: [r.handle] })),
  ];
  return {
    claim: '遇到不确定的情况,先确认再行动。',
    lead: '助手在这件事上没有先确认就行动了。',
    points,
    afterAdoption: inp.facts.enforcement.kind === 'policy_check'
      ? '采用后这条规则先试跑,您之后再决定要不要上线。'
      : '助手会把这条原则当作参考;不会强制拦截。',
    risks,
    recommendation: { action: 'none', basis: 'none', reason: '' },
    unknowns: ['尚未记录这条规则不适用的情形。'],
    ...over,
  };
}

const CHECK_IDS = ['claim_faithful', 'facts_supported', 'effect_consistent', 'risks_not_softened', 'recommendation_sound', 'no_overreach', 'readable', 'rewrites_preserve_meaning', 'overlap_consistent'];

export function reviewAnswer(verdict: 'pass' | 'revise' | 'reject_to_template', falseIds: string[] = [], changes: { field: string; problem: string; suggestion: string }[] = []): Record<string, unknown> {
  return {
    checks: CHECK_IDS.map((id) => ({ id, pass: !falseIds.includes(id), reason: `${id} 的判断依据` })),
    warningResponses: [],
    verdict,
    requiredChanges: changes,
  };
}
