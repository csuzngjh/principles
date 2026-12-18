import { createHash } from 'node:crypto';
import { computeRuleCandidateReviewDigest } from '../../principle-tree/rule-candidate-binding.js';
import type { SourceMaterialHostKind } from '../../source-material-authorization.js';
import type { readPrivateSourcePolicyDraft } from '../../store/candidate/sqlite-source-rule-private-draft.js';
import { evaluatePolicy, type PolicyEvaluationRequest } from './policy-evaluator.js';
import { validateRulePolicyV2, type RulePolicyV2 } from './rule-policy.js';
import { sourceRuleBehaviorBoundaryDigest } from './owner-reviewed-rule-boundary.js';

type PrivatePolicy = NonNullable<ReturnType<typeof readPrivateSourcePolicyDraft>>;
type PrivateDraft = Pick<PrivatePolicy,'artifact'|'artifactDigest'> & {readonly design:Pick<PrivatePolicy['design'],'fact'|'consentHosts'>};
type CaseInput = Pick<PolicyEvaluationRequest, 'input' | 'facts' | 'modeState'>;
export interface IndependentNativeRuleCase extends CaseInput {
  readonly nativeOccurrenceId: string;
  readonly hostKind: SourceMaterialHostKind;
  /** Canonical host/project/session lineage group, not a label invented by the generator. */
  readonly independenceGroup: string;
}

/**
 * This is the output of a trusted independent reader, not an HTTP/model DTO.
 * The caller must supply the exact workspace, approved behavioral boundary
 * and authorized separate host observations under their consistency authority.
 * No labels from generated tests are inputs to this verifier.
 */
export interface IndependentNativeRuleEvidence {
  readonly workspaceDir: string;
  readonly sourceDigest: string;
  readonly principleVersion: number;
  readonly principleDigest: string;
  readonly artifactDigest: string;
  readonly forwardScopeGenerationDigest?: string;
  readonly referencePolicy: RulePolicyV2;
  readonly cases: readonly IndependentNativeRuleCase[];
}
type QualityVerdict =
  | { readonly status: 'passed'; readonly independentEvidenceDigest: string }
  | { readonly status: 'insufficient' | 'failed' };

/** Compare real native outcomes against an independent approved boundary, not against model expectations. */
export function gradePrivateSourcePolicy(input: {
  readonly workspaceDir: string;
  readonly draft: PrivateDraft;
  readonly evidence: IndependentNativeRuleEvidence;
}): QualityVerdict {
  const { draft, evidence } = input;
  const { fact } = draft.design;
  if (input.workspaceDir !== evidence.workspaceDir || fact.sourceDigest !== evidence.sourceDigest
    || fact.principleVersion !== evidence.principleVersion || fact.principleDigest !== evidence.principleDigest
    || draft.artifactDigest !== evidence.artifactDigest || evidence.cases.length < 3 || evidence.cases.length > 12) {
    return { status: 'insufficient' };
  }
  const reference = validateRulePolicyV2(evidence.referencePolicy);
  const candidate = draft.artifact.rulePolicy;
  if (!reference.ok || reference.policy.principleId !== fact.principleId || candidate.principleId !== fact.principleId) {
    return { status: 'insufficient' };
  }
  if (sourceRuleBehaviorBoundaryDigest(reference.policy)!==sourceRuleBehaviorBoundaryDigest(candidate)) return { status: 'failed' };
  const generationSessions: unknown = draft.artifact.inputContract && typeof draft.artifact.inputContract === 'object'
    ? Reflect.get(draft.artifact.inputContract, 'generationSessionDigests') : undefined;
  if (!Array.isArray(generationSessions) || !generationSessions.length
    || !generationSessions.every(id => typeof id === 'string' && /^[0-9a-f]{64}$/.test(id))) return { status: 'insufficient' };
  const occurrences = new Set<string>();
  const groups = new Set<string>();
  const sessions = new Set<string>();
  const covered = new Set<'positive' | 'negative' | 'already_done'>();
  for (const example of evidence.cases) {
    const session = example.input.session.sessionId;
    if (!draft.design.consentHosts.includes(example.hostKind) || !example.nativeOccurrenceId || !example.independenceGroup || !session || occurrences.has(example.nativeOccurrenceId)
      || groups.has(example.independenceGroup) || sessions.has(session)
      || generationSessions.includes(createHash('sha256').update(session).digest('hex'))) return { status: 'insufficient' };
    occurrences.add(example.nativeOccurrenceId);
    groups.add(example.independenceGroup);
    sessions.add(session);
    // One fixed impersonation-free RuleHost evaluation, no live interception.
    // Clear waiver/reminder history so a generation rule cannot hide an unsafe obligation.
    const judge = (policy: RulePolicyV2) => evaluatePolicy({
      policy, input: example.input, facts: example.facts,
      modeState: example.modeState ? { ...example.modeState, remindersByRule: {}, waiversByRule: {} } : undefined,
      enforcement: { start: 'remind', escalateAfterReminders: null, waiverQuota: 0 },
      env: { locale: 'en', platform: process.platform, ruleId: 'private-quality', effectiveExemptPrefixes: [] },
    });
    const expected = judge(reference.policy);
    const actual = judge(candidate);
    if (expected.conclusion === 'unknown' || actual.conclusion === 'unknown') return { status: 'insufficient' };
    if (computeRuleCandidateReviewDigest([actual.conclusion,actual.reason,actual.missing,actual.outOfScope])
      !== computeRuleCandidateReviewDigest([expected.conclusion,expected.reason,expected.missing,expected.outOfScope])) {
      return { status: 'failed' };
    }
    if (expected.reason === 'obligation_unmet' && expected.conclusion === 'remind') covered.add('positive');
    if (expected.reason === 'trigger_false' && expected.conclusion === 'not_triggered') covered.add('negative');
    if (expected.reason === 'obligation_satisfied' && expected.conclusion === 'satisfied') covered.add('already_done');
  }
  return covered.size === 3
    ? { status: 'passed', independentEvidenceDigest: computeRuleCandidateReviewDigest({ ...evidence,
      cases:[...evidence.cases].sort((left,right)=>left.nativeOccurrenceId.localeCompare(right.nativeOccurrenceId)) }) }
    : { status: 'insufficient' };
}
