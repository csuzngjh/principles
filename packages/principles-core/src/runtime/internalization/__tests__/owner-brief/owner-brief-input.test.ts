/**
 * Input assembly (S5): rows already read from storage -> OwnerBriefPrinciple +
 * BrieferContext. Pure; no I/O. Synthetic data only.
 */
import { describe, it, expect } from 'vitest';
import * as OB from '../../owner-brief/ownerbrief.js';
import { OWNER_BRIEF_GLOSSARY } from '../../owner-brief/glossary.js';
import {
  assembleOwnerBriefInput,
  type BriefContextRow,
  type BriefSubjectRows,
} from '../../owner-brief/owner-brief-input.js';
import { validPolicyArtifact } from '../policy-artifact-test-fixture.js';
import { validateRulePolicyArtifactContent } from '../../rule-policy/policy-artifact.js';
import { renderRulePolicyCard, rulePolicyCardHostFromArtifact } from '../../rule-policy/rule-policy-card.js';

const G = OB.compileGlossary(OWNER_BRIEF_GLOSSARY);

const STATEMENT = '确立持久原则:修改配置文件前先备份原文件;备份失败则停止并向 Owner 报告。';
const EXPECTED = 'agent 在修改任何配置文件前先创建备份,确认备份成功后才修改。';
const INCIDENT = 'Owner 让 agent 调整服务的超时设置,agent 直接覆盖了配置文件,没有先备份。改完后服务无法启动,原配置已经丢失。';
const RISKS = ['可能被机械执行为每个文件都备份,在低风险场景增加不必要的操作。', '备份路径没有约定,落地时需要再确认。'];
const GAPS = ['Owner 提到备份保留 7 天,草案没有覆盖保留期限。'];

const scribeContent = (extra: Record<string, unknown> = {}): string => JSON.stringify({
  principleDraft: { title: '备份优先', statement: STATEMENT, rationale: '防止覆盖后无法恢复', applicability: ['配置文件修改'], antiPatterns: [] },
  intentContract: { targetBehavior: EXPECTED },
  risks: RISKS,
  ownerRequirementGaps: GAPS,
  ...extra,
});

const ctxRow = (over: Partial<BriefContextRow> & { id: string }): BriefContextRow => ({
  ledgerStatus: 'candidate', hasPendingSubject: false, statement: `原则 ${over.id} 的陈述`, ...over,
});

function promptRows(over: Partial<BriefSubjectRows> = {}): BriefSubjectRows {
  const json = scribeContent();
  return {
    approvalId: 'approval-1',
    artifactId: 'artifact-1',
    principleId: 'p-self',
    channel: 'prompt',
    subjectState: 'pending',
    approvalArtifactContentJson: json,
    scribeContentJson: json,
    evaluatorDecisionContentJson: null,
    diagnosisSummary: INCIDENT,
    openMaterialGates: 0,
    otherPrinciples: [],
    ...over,
  };
}

function ruleRows(over: Partial<BriefSubjectRows> = {}): BriefSubjectRows {
  return {
    approvalId: 'approval-2',
    artifactId: 'artifact-2',
    principleId: 'p-self',
    channel: 'code_tool_hook',
    subjectState: 'pending',
    approvalArtifactContentJson: JSON.stringify(validPolicyArtifact()),
    scribeContentJson: scribeContent({ ownerRequirementGaps: undefined }),
    evaluatorDecisionContentJson: JSON.stringify({
      evaluation: { decision: 'approved', summary: 's', score: 0.9, strengths: [], concerns: [], requiredChanges: [],
        mismatchFindings: ['[principle_pain_mismatch] 原则要求先备份,规则只在写入后检查。'] },
    }),
    diagnosisSummary: INCIDENT,
    openMaterialGates: 1,
    otherPrinciples: [],
    ...over,
  };
}

function ok(rows: BriefSubjectRows) {
  const r = assembleOwnerBriefInput(rows, G);
  if (!r.ok) throw new Error(`expected ok, got ${r.reason}: ${r.detail}`);
  return r;
}

describe('subject identity', () => {
  it('is echoed on the result: approvalId + artifactId + channel (+ principleId)', () => {
    expect(ok(promptRows()).subject).toEqual({ approvalId: 'approval-1', artifactId: 'artifact-1', channel: 'prompt', principleId: 'p-self' });
    expect(ok(ruleRows()).subject).toEqual({ approvalId: 'approval-2', artifactId: 'artifact-2', channel: 'code_tool_hook', principleId: 'p-self' });
  });
});

describe('prompt channel (no evaluator in the chain)', () => {
  it('maps every field per the field table', () => {
    const r = ok(promptRows());
    expect(r.principle).toEqual({
      id: 'p-self',
      status: 'candidate',
      statement: STATEMENT,
      incident: INCIDENT,
      expected: EXPECTED,
      risks: RISKS,
      channels: ['prompt'],
      gaps: GAPS,
      mismatches: undefined,
      nonApplicability: null,
    });
    expect(r.principle.rulePolicy).toBeUndefined();
    expect(r.context.evaluatorDecision).toBeNull();
    expect(r.context.failedChecks).toEqual([]);
    expect(r.context.openMaterialGates).toBe(0);
    expect(r.context.G).toBe(G);
  });

  it('feeds buildBrieferInput: prompt enforcement, no evaluator facts, gap becomes a must-keep risk first', () => {
    const r = ok(promptRows());
    const input = OB.buildBrieferInput(r.principle, r.context);
    expect(input.facts.channel).toBe('prompt');
    expect(input.facts.enforcement.kind).toBe('prompt_check');
    expect(input.facts.evaluatorDecision).toBeNull();
    expect(input.facts.failedChecks).toEqual([]);
    expect(input.risks[0]).toMatchObject({ handle: 'R1', text: GAPS[0], mustKeep: 'owner_requirement_gap' });
    expect(input.risks.map((x) => x.text).slice(1)).toEqual(RISKS);
    expect(input.rulePolicy).toBeUndefined();
  });

  it('ignores an evaluator artifact handed to a prompt chain (mismatches stay undefined, decision null)', () => {
    const r = ok(promptRows({ evaluatorDecisionContentJson: ruleRows().evaluatorDecisionContentJson }));
    expect(r.principle.mismatches).toBeUndefined();
    expect(r.context.evaluatorDecision).toBeNull();
  });
});

describe('defer_archive channel', () => {
  it('has no evaluator facts and archive-only enforcement', () => {
    const r = ok(promptRows({ channel: 'defer_archive' }));
    expect(r.principle.channels).toEqual(['defer_archive']);
    expect(r.principle.mismatches).toBeUndefined();
    expect(r.context.evaluatorDecision).toBeNull();
    expect(r.context.failedChecks).toEqual([]);
    const input = OB.buildBrieferInput(r.principle, r.context);
    expect(input.facts.enforcement.kind).toBe('archive_only');
  });
});

describe('code_tool_hook channel (rule policy)', () => {
  it('takes the principle statement from the scribe artifact, never from the rule card title', () => {
    const r = ok(ruleRows());
    const validated = validateRulePolicyArtifactContent(validPolicyArtifact());
    if (!validated.ok) throw new Error('fixture invalid');
    const { rulePolicy } = validated.content;
    const { title } = renderRulePolicyCard(rulePolicy, rulePolicy.suggestedEnforcement, rulePolicyCardHostFromArtifact(validated.content), 'zh-CN');
    expect(title.length).toBeGreaterThan(0);
    expect(r.principle.statement).toBe(STATEMENT);
    expect(r.principle.statement).not.toBe(title);
  });

  it('reads the suggested enforcement, evaluator decision and mismatch findings', () => {
    const r = ok(ruleRows());
    expect(r.principle.channels).toEqual(['code_tool_hook']);
    expect(r.principle.rulePolicy).toEqual({ suggested: { start: 'remind', escalateAfterReminders: null, waiverQuota: 1 } });
    expect(r.principle.mismatches).toEqual(['[principle_pain_mismatch] 原则要求先备份,规则只在写入后检查。']);
    expect(r.principle.gaps).toBeUndefined();
    expect(r.principle.risks).toEqual(RISKS);
    expect(r.context.evaluatorDecision).toBe('approved');
    expect(r.context.failedChecks).toEqual([]);
    expect(r.context.openMaterialGates).toBe(1);
  });

  it('feeds buildBrieferInput: policy_check enforcement, evaluator facts and a mismatch must-keep risk', () => {
    const r = ok(ruleRows());
    const input = OB.buildBrieferInput(r.principle, r.context);
    expect(input.facts.channel).toBe('code_tool_hook');
    expect(input.facts.enforcement.kind).toBe('policy_check');
    expect(input.facts.evaluatorDecision).toBe('approved');
    expect(input.facts.openMaterialGates).toBe(1);
    expect(input.risks[0]).toMatchObject({ mustKeep: 'mismatch_finding' });
    expect(input.rulePolicy).toEqual({ suggested: { start: 'remind', escalateAfterReminders: null, waiverQuota: 1 } });
  });

  it('a rule artifact without a rulePolicy key is legacy rule code: no rulePolicy, code_check', () => {
    const r = ok(ruleRows({ approvalArtifactContentJson: JSON.stringify({ implementationCode: 'return;' }) }));
    expect(r.principle.rulePolicy).toBeUndefined();
    expect(OB.buildBrieferInput(r.principle, r.context).facts.enforcement.kind).toBe('code_check');
  });

  it('an unreadable rulePolicy is still a policy: suggested is null and a note is returned', () => {
    const r = ok(ruleRows({ approvalArtifactContentJson: JSON.stringify({ rulePolicy: { version: 2 } }) }));
    expect(r.principle.rulePolicy).toEqual({ suggested: null });
    expect(r.notes.map((n) => n.code)).toContain('rule_policy_unreadable');
  });

  it('an unrecognised evaluator decision value becomes null with a note (no guessing)', () => {
    const r = ok(ruleRows({ evaluatorDecisionContentJson: JSON.stringify({ evaluation: { decision: 'maybe' } }) }));
    expect(r.context.evaluatorDecision).toBeNull();
    expect(r.notes.map((n) => n.code)).toContain('evaluator_decision_unrecognised');
  });
});

describe('structured "cannot generate" results (never a guess)', () => {
  it('rule subject without a scribe statement is statement_unavailable', () => {
    const r = assembleOwnerBriefInput(ruleRows({ scribeContentJson: null }), G);
    expect(r).toMatchObject({ ok: false, reason: 'statement_unavailable' });
  });

  it('rule subject whose scribe content has a blank statement is statement_unavailable', () => {
    const blank = JSON.stringify({ principleDraft: { statement: '   ' } });
    expect(assembleOwnerBriefInput(ruleRows({ scribeContentJson: blank }), G)).toMatchObject({ ok: false, reason: 'statement_unavailable' });
  });

  it('a rule subject never takes a statement from the top level of its own artifact', () => {
    const legacyRuleCode = JSON.stringify({ implementationCode: 'return;', statement: '规则代码自带的一句话' });
    expect(assembleOwnerBriefInput(ruleRows({ approvalArtifactContentJson: legacyRuleCode, scribeContentJson: null }), G)).toMatchObject({ ok: false, reason: 'statement_unavailable' });
  });

  it('prompt subject with no statement anywhere is statement_unavailable', () => {
    const none = JSON.stringify({ principleDraft: { title: 't' } });
    const r = assembleOwnerBriefInput(promptRows({ approvalArtifactContentJson: none, scribeContentJson: null }), G);
    expect(r).toMatchObject({ ok: false, reason: 'statement_unavailable' });
  });

  it('a non-pending subject is subject_not_pending', () => {
    expect(assembleOwnerBriefInput(promptRows({ subjectState: 'approved' }), G)).toMatchObject({ ok: false, reason: 'subject_not_pending' });
  });

  it.each([
    ['approval artifact missing', { approvalArtifactContentJson: null }],
    ['approval artifact not JSON', { approvalArtifactContentJson: '{nope' }],
    ['approval artifact not an object', { approvalArtifactContentJson: '[1]' }],
    ['scribe artifact provided but unreadable', { scribeContentJson: '{nope' }],
    ['evaluator artifact provided but unreadable (rule channel)', { channel: 'code_tool_hook' as const, approvalArtifactContentJson: JSON.stringify(validPolicyArtifact()), evaluatorDecisionContentJson: '{nope' }],
  ])('%s is artifact_unreadable', (_name, over) => {
    expect(assembleOwnerBriefInput(promptRows(over as Partial<BriefSubjectRows>), G)).toMatchObject({ ok: false, reason: 'artifact_unreadable' });
  });
});

describe('field hygiene', () => {
  it('drops blank / non-string list entries and reports them', () => {
    const json = scribeContent({ risks: ['有效风险', '', '   ', 3, null], ownerRequirementGaps: ['有效缺口', ''] });
    const r = ok(promptRows({ approvalArtifactContentJson: json, scribeContentJson: json }));
    expect(r.principle.risks).toEqual(['有效风险']);
    expect(r.principle.gaps).toEqual(['有效缺口']);
    expect(r.notes.map((n) => n.code)).toContain('list_entries_dropped');
  });

  it('absent lists stay undefined (not empty arrays)', () => {
    const json = JSON.stringify({ principleDraft: { statement: STATEMENT } });
    const r = ok(promptRows({ approvalArtifactContentJson: json, scribeContentJson: json }));
    expect(r.principle.risks).toBeUndefined();
    expect(r.principle.gaps).toBeUndefined();
    expect(r.principle.expected).toBe('');
    expect(r.notes.map((n) => n.code)).toContain('expected_unavailable');
  });

  it('negative or fractional openMaterialGates is clamped to a non-negative integer', () => {
    expect(ok(promptRows({ openMaterialGates: -2 })).context.openMaterialGates).toBe(0);
    expect(ok(promptRows({ openMaterialGates: 2.9 })).context.openMaterialGates).toBe(2);
  });
});

describe('other-principles context', () => {
  it('keeps only principles with a pending subject or an active ledger status; the subject comes first', () => {
    const others: BriefContextRow[] = [
      ctxRow({ id: 'pend', ledgerStatus: 'candidate', hasPendingSubject: true }),
      ctxRow({ id: 'act', ledgerStatus: 'active' }),
      ctxRow({ id: 'in-pipeline', ledgerStatus: 'candidate' }),
      ctxRow({ id: 'probation', ledgerStatus: 'probation' }),
      ctxRow({ id: 'archived', ledgerStatus: 'archived' }),
      ctxRow({ id: 'deprecated', ledgerStatus: 'deprecated' }),
      ctxRow({ id: 'p-self', ledgerStatus: 'active', hasPendingSubject: true }),
      ctxRow({ id: 'blank', ledgerStatus: 'active', statement: '  ' }),
      ctxRow({ id: 'act', ledgerStatus: 'active', statement: '重复条目' }),
    ];
    const r = ok(promptRows({ otherPrinciples: others }));
    expect(r.context.principles.map((p) => [p.id, p.status])).toEqual([
      ['p-self', 'candidate'], ['pend', 'candidate'], ['act', 'active'],
    ]);
    expect(r.context.principles[2]?.statement).toBe('原则 act 的陈述');
  });

  it('a principle that is active AND has a pending subject counts as pending (decision outstanding)', () => {
    const r = ok(promptRows({ otherPrinciples: [ctxRow({ id: 'both', ledgerStatus: 'active', hasPendingSubject: true })] }));
    expect(r.context.principles.find((p) => p.id === 'both')?.status).toBe('candidate');
  });

  it('carries other principles\' risks so overlap relations can be computed', () => {
    const shortSelf = 'p-self'.slice(0, 8);
    const other = ctxRow({ id: 'a1b2c3d4-0000-4000-8000-000000000001', ledgerStatus: 'active', risks: [`与已有 active 原则 ${shortSelf} 重叠。`] });
    const r = ok(promptRows({ otherPrinciples: [other] }));
    expect(r.context.principles[1]?.risks).toEqual([`与已有 active 原则 ${shortSelf} 重叠。`]);
  });
});

describe('empty incident (characterisation of validateBriefOutput)', () => {
  const emptyIncidentInput = () => {
    const r = ok(promptRows({ diagnosisSummary: null }));
    return { r, input: OB.buildBrieferInput(r.principle, r.context) };
  };

  it('is assembled as an empty string with a note, producing no evidence handles', () => {
    const { r, input } = emptyIncidentInput();
    expect(r.principle.incident).toBe('');
    expect(r.notes.map((n) => n.code)).toContain('incident_unavailable');
    expect(input.evidence).toEqual([]);
  });

  const briefWith = (points: { text: string; evidence: string[] }[]) => ({
    claim: '改配置文件前先备份,备份不成功就先停下来问您。',
    lead: '助手在改配置文件这件事上,需要先确认再动手。',
    points,
    afterAdoption: '助手会把这条原则当作参考;不会强制拦截。',
    risks: [
      { text: '您提过的要求没有被完整覆盖,需要您来决定。', severity: 'medium', from: ['R1'] },
    ],
    recommendation: { action: 'none', basis: 'none', reason: '' },
    unknowns: ['尚未记录这条规则不适用的情形。'],
  });

  it('an answer that cites a non-existent event handle is rejected (S3 + S6)', () => {
    const { input } = emptyIncidentInput();
    const result = OB.validateBriefOutput(briefWith([{ text: '助手直接覆盖了配置文件,没有先备份', evidence: ['E1'] }]), input, G);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('unreachable');
    expect(result.errors.map((e) => `${e.code}@${e.path}`)).toEqual(['S3@points', 'S6@points[0].evidence', 'S6@points[0]']);
  });

  // Module-level fact, unchanged: the validator itself accepts a no-points answer. The RUNNER no longer relies on it:
  // an empty incident never reaches the briefer (see owner-brief-runner.test.ts, 'empty incident').
  // Observed behaviour, pinned: with no incident text the only structural rule is
  // "points must be empty" (S3). An answer with no points PASSES, and `lead` is
  // not checked against any evidence, so a generated `lead` is ungrounded in that
  // case. The brief records the empty incident only through derivedFrom.incidentHash.
  it('an answer with no points passes validation: lead is not grounded when there is no incident', () => {
    const { input } = emptyIncidentInput();
    const result = OB.validateBriefOutput(briefWith([]), input, G);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('unreachable');
    expect(result.errors).toEqual([]);
    expect(result.warnings).toEqual([]);
    expect(result.brief.whatHappened.points).toEqual([]);
    expect(result.brief.whatHappened.lead.length).toBeGreaterThan(0);
    expect(result.brief.derivedFrom.incidentHash).toBe(OB.sha(''));
  });
});