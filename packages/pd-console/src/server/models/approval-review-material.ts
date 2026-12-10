import { renderRulePolicyCard, rulePolicyCardHostFromArtifact, validateRulePolicyArtifactContent, type PolicyArtifactGenerationReport, type RulePolicyArtifactContent, type RulePolicyCard, type RulePolicyCardHost, type PdLocale } from '@principles/core/runtime/internalization/rule-policy-gate';
import { rulePolicyGenerationWarningsFromArtifact } from './rule-policy-generation-warnings.js';
export interface ApprovalReviewMaterial {
  availability: 'available' | 'missing' | 'unreadable'; artifactId: string;
  statement: string | null; rationale: string | null; scope: string[]; risks: string[] | null; targetBehavior: string | null;
  exactBody: { kind: 'principle' | 'rule_code' | 'rule_policy'; text: string } | null;
}
function record(value: unknown): value is Record<string, unknown> { return value !== null && typeof value === 'object' && !Array.isArray(value); }
function text(value: unknown): string | null { return typeof value === 'string' && value.trim() !== '' ? value : null; }
function policyCardFor(content: RulePolicyArtifactContent, locale: PdLocale): { card: RulePolicyCard; report: PolicyArtifactGenerationReport } {
  const host: RulePolicyCardHost = rulePolicyCardHostFromArtifact(content);
  return {
    card: renderRulePolicyCard(content.rulePolicy, content.rulePolicy.suggestedEnforcement, host, locale, rulePolicyGenerationWarningsFromArtifact(content, locale)),
    report: content.generationReport,
  };
}

/** Whitelisted normative fields only; raw artifact JSON is never returned. */
export function approvalReviewMaterial(input: { artifactId: string; channel: string; contentJson: string | null; locale?: PdLocale }): ApprovalReviewMaterial {
  const { artifactId, channel, contentJson } = input;
  const locale = input.locale ?? 'zh-CN';
  const result: ApprovalReviewMaterial = { artifactId, availability: contentJson === null ? 'missing' : 'unreadable', statement: null, rationale: null, scope: [], risks: null, targetBehavior: null, exactBody: null };
  if (contentJson === null) return result;
  let parsed: unknown;
  try { parsed = JSON.parse(contentJson); } catch { return result; }
  if (!record(parsed)) return result;
  if (record(parsed.intentContract)) result.targetBehavior = text(parsed.intentContract.targetBehavior);
  if (Array.isArray(parsed.risks) && parsed.risks.every(item => typeof item === 'string')) result.risks = parsed.risks;
  const draft = record(parsed.principleDraft) ? parsed.principleDraft : parsed;
  result.statement = text(draft.statement);
  result.rationale = text(draft.rationale);
  if (Array.isArray(draft.applicability) && draft.applicability.every(item => typeof item === 'string')) result.scope = draft.applicability;
  if (channel === 'code_tool_hook') {
    const policy = validateRulePolicyArtifactContent(parsed);
    if (policy.ok) {
      const { card, report } = policyCardFor(policy.content, locale);
      result.statement = card.title;
      result.rationale = policy.content.rulePolicy.messages.why;
      result.targetBehavior = card.summary;
      const evidence = `测试证据: ${report.final.test.passed}/${report.final.test.total} 通过；固定矩阵失败 ${report.final.matrixFailures.length} 个；来源用例触发: ${report.final.replay.sourceCaseTriggered ? '是' : '否'}`;
      result.exactBody = { kind: 'rule_policy', text: [card.summary, ...card.details, evidence].join('\n') };
      result.availability = 'available';
      return result;
    }
  }
  const body = channel === 'code_tool_hook' ? text(parsed.implementationCode) : result.statement;
  if (body !== null) {
    result.exactBody = { kind: channel === 'code_tool_hook' ? 'rule_code' : 'principle', text: body };
    result.availability = 'available';
  }
  return result;
}
