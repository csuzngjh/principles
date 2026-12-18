import { createHash } from 'node:crypto';
import type { PIArtifactSnapshot, CanActivateResult, ChannelWriter, WriterInput, WriterResult, ActivationRiskLevel, ApprovalEnqueueInput } from '../activation-types.js';
import { runPolicyTests, buildPolicyCaseMatrix, runPolicyCaseMatrix } from '../../internalization/rule-policy/policy-testing.js';
import { validateRulePolicyArtifactContent, isRulePolicyArtifactContent } from '../../internalization/rule-policy/policy-artifact.js';
import { MODE_DECLARATION_EXEMPT_PREFIXES } from '../../internalization/rule-policy/mode-declaration.js';
import { isRuleHostEvaluableKind } from '../../internalization/rule-host-input-builder.js';

const DESTRUCTIVE_TOOL_PREFIXES: readonly string[] = ['edit', 'write', 'delete', 'bash', 'exec', 'remove'];

function objectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Validate a declarative RulePolicyV2 artifact for activation. The policy's
 * durable artifact is data: there is no executable implementation and no
 * JavaScript golden trace. The production admission check is the deterministic
 * policy validator plus execution of every embedded trigger test.
 */
function validatePolicyArtifactForActivation(parsed: Record<string, unknown>): { policy: boolean; ok: boolean; reason?: string } {
  if (!isRulePolicyArtifactContent(parsed)) return { policy: false, ok: false };
  const envelope = validateRulePolicyArtifactContent(parsed);
  if (!envelope.ok) {
    return { policy: true, ok: false, reason: `policy_missing:${envelope.errors.slice(0, 3).join('; ')}` };
  }
  const { content } = envelope;
  const contractCapabilities = objectRecord(content.inputContract) && objectRecord(content.inputContract.hostCapabilities)
    ? content.inputContract.hostCapabilities
    : {};
  const hasTurnEndPushback = contractCapabilities.hasTurnEndPushback === true;
  const usesTurnEnd = content.rulePolicy.appliesTo.includes('turn_end');
  if (usesTurnEnd && !hasTurnEndPushback) {
    return {
      policy: true,
      ok: false,
      reason: 'host_capability_unavailable:hasTurnEndPushback — turn_end activation requires a host with turn-end pushback delivery (currently OpenClaw)',
    };
  }
  const notEvaluableKinds = content.rulePolicy.appliesTo.filter((kind) => kind !== 'turn_end' && (kind === 'communicate' || !isRuleHostEvaluableKind(kind)));
  if (notEvaluableKinds.length > 0) {
    return {
      policy: true,
      ok: false,
      reason: `policy_kind_not_evaluable:${notEvaluableKinds.join(',')} — canonical kind is admitted to the schema/replay vocabulary but not to production RuleHost evaluation`,
    };
  }
  const env = {
    locale: 'en' as const,
    platform: process.platform,
    ruleId: content.ruleId,
    effectiveExemptPrefixes: MODE_DECLARATION_EXEMPT_PREFIXES,
  };
  const tests = runPolicyTests(content.rulePolicy, [], env);
  const failedTest = tests.results.find((result) => !result.pass);
  if (failedTest !== undefined) {
    return { policy: true, ok: false, reason: `policy_tests_failed:${failedTest.id}` };
  }
  const matrixBuild = buildPolicyCaseMatrix(content.rulePolicy, content.rulePolicy.suggestedEnforcement, { exemptPrefixes: env.effectiveExemptPrefixes, hasTurnEndPushback });
  if (!matrixBuild.evaluable) {
    return { policy: true, ok: false, reason: matrixBuild.reason };
  }
  const matrixResults = runPolicyCaseMatrix(matrixBuild.cases, env);
  const failedMatrix = matrixResults.find((result) => !result.pass);
  if (failedMatrix !== undefined) {
    return { policy: true, ok: false, reason: `policy_tests_failed:${failedMatrix.id}` };
  }
  return { policy: true, ok: true };
}

function parseContentJson(contentJson: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(contentJson);
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
}

function hasImplementationCode(parsed: Record<string, unknown>): boolean {
  return typeof parsed.implementationCode === 'string' && parsed.implementationCode.trim().length > 0;
}

function assessRiskLevel(parsed: Record<string, unknown>): ActivationRiskLevel {
  const policyRecord = isRulePolicyArtifactContent(parsed) && objectRecord(parsed.rulePolicy) ? parsed.rulePolicy : null;
  const policy = policyRecord !== null ? policyRecord.appliesTo : parsed.affectedTools;
  if (!Array.isArray(policy)) {
    return 'high';
  }
  const hasDestructive = policy.some((tool: unknown) => {
    if (typeof tool !== 'string') return false;
    const toolLower = tool.toLowerCase();
    return DESTRUCTIVE_TOOL_PREFIXES.some((prefix) => toolLower.includes(prefix));
  });
  return hasDestructive ? 'critical' : 'high';
}

/**
 * Extract and validate the `evidenceRefs` field from parsed artifact
 * contentJson. Returns the validated `string[]` when present and well-formed,
 * or `null` when absent / malformed. Callers treat `null` as "no evidenceRefs".
 */
export function extractEvidenceRefs(parsed: Record<string, unknown>): string[] | null {
  if (!Object.hasOwn(parsed, 'evidenceRefs')) return null;
  const refs = parsed.evidenceRefs;
  if (!Array.isArray(refs) || refs.length === 0) return null;
  const valid: string[] = [];
  for (const ref of refs) {
    if (typeof ref !== 'string' || ref.trim() === '') return null;
    valid.push(ref);
  }
  return valid;
}

export class RuleHostWriter implements ChannelWriter {
  readonly channel = 'code_tool_hook' as const;

  // eslint-disable-next-line @typescript-eslint/class-methods-use-this
  async canActivate(artifact: PIArtifactSnapshot): Promise<CanActivateResult> {
    if (artifact.artifactKind !== 'rule') {
      return { ok: false, reason: 'artifact_kind_not_rule', riskLevel: 'high' };
    }

    if (artifact.validationStatus !== 'validated') {
      return { ok: false, reason: `artifact_validation_status_${artifact.validationStatus}`, riskLevel: 'high' };
    }

    if (Buffer.byteLength(artifact.contentJson, 'utf8') > 512 * 1024) {
      return { ok: false, reason: 'artifact_content_budget_exceeded', riskLevel: 'high' };
    }
    const parsed = parseContentJson(artifact.contentJson);
    if (!parsed) {
      return { ok: false, reason: 'content_json_parse_failed', riskLevel: 'high' };
    }

    const policyAdmission = validatePolicyArtifactForActivation(parsed);
    if (policyAdmission.policy) {
      return policyAdmission.ok
        ? { ok: true, riskLevel: assessRiskLevel(parsed) }
        : { ok: false, reason: policyAdmission.reason ?? 'policy_artifact_invalid', riskLevel: 'high' };
    }

    if (hasImplementationCode(parsed)) {
      return {
        ok: false,
        reason: 'legacy_rulecode_not_executable:historical code-bearing artifact is read-only and cannot be activated',
        riskLevel: 'high',
      };
    }

    return { ok: false, reason: 'artifact_not_rule_policy', riskLevel: 'high' };
  }

  // eslint-disable-next-line @typescript-eslint/class-methods-use-this
  async activate(input: WriterInput, artifact: PIArtifactSnapshot): Promise<WriterResult> {
    const ruleId = typeof artifact.sourceRuleId === 'string' && artifact.sourceRuleId.trim().length > 0
      ? artifact.sourceRuleId.trim()
      : input.principleId;

    // Owner approval creates a SHADOW activation first. The production
    // shadow -> live transition is the sanctioned promotion path.
    const artifactVersion = createHash('sha256').update(artifact.artifactId, 'utf8').digest('hex');
    return {
      activationId: `act_code_${ruleId}_${artifactVersion}`,
      action: 'code_tool_hook_shadow_activate',
      targetRef: `impl://${ruleId}_${artifactVersion}`,
    };
  }

  // eslint-disable-next-line @typescript-eslint/class-methods-use-this
  buildApprovalContext(
    _input: WriterInput,
    artifact: PIArtifactSnapshot,
    confidence?: number,
  ): Pick<ApprovalEnqueueInput, 'summary' | 'triggerReason' | 'confidenceExplanation' | 'effectDescription' | 'rejectionEffect'> {
    const ruleId = typeof artifact.sourceRuleId === 'string' && artifact.sourceRuleId.trim().length > 0
      ? artifact.sourceRuleId.trim()
      : artifact.artifactId;

    const parsed = parseContentJson(artifact.contentJson);
    const rawPainReason = parsed?.painReasonSummary;
    const painReasonSummary = typeof rawPainReason === 'string'
      ? rawPainReason.trim()
      : '';
    const policyRecord = parsed !== null && isRulePolicyArtifactContent(parsed) && objectRecord(parsed.rulePolicy) ? parsed.rulePolicy : null;
    const policyAppliesTo = policyRecord?.appliesTo;
    const legacyAffectedTools = parsed?.affectedTools;
    const affectedTools = Array.isArray(policyAppliesTo)
      ? policyAppliesTo.filter((t): t is string => typeof t === 'string')
      : Array.isArray(legacyAffectedTools)
        ? legacyAffectedTools.filter((t): t is string => typeof t === 'string')
        : [];
    const evidenceRefs = parsed ? extractEvidenceRefs(parsed) : null;

    const summary = `Rule activation request for code_tool_hook: ${ruleId}`;

    const triggerReason = painReasonSummary.length > 0
      ? painReasonSummary
      : 'RulePolicy candidate requires human approval before activation.';

    const validConfidence = typeof confidence === 'number' && Number.isFinite(confidence) && confidence >= 0 && confidence <= 1;
    const confidenceExplanation = validConfidence
      ? `Confidence: ${Math.round(confidence * 100)}%. Evaluated through deterministic policy validation.`
      : 'Confidence score unavailable. Manual review recommended.';

    const toolsClause = affectedTools.length > 0
      ? `This rule will intercept tool calls: ${affectedTools.join(', ')}. After approval, matching calls will be evaluated against the declarative policy.`
      : 'This candidate may affect code_tool_hook behavior after approval. Tool scope is not specified.';
    const evidenceClause = evidenceRefs && evidenceRefs.length > 0
      ? ` Evidence backing this rule: ${evidenceRefs.join(', ')}.`
      : '';
    const effectDescription = `${toolsClause}${evidenceClause}`;

    const rejectionEffect = 'The rule will not be activated. Current tool calls will continue unchanged.';

    return { summary, triggerReason, confidenceExplanation, effectDescription, rejectionEffect };
  }
}
