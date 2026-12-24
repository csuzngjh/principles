/** Shared RulePolicy artifact envelope contract (Requirement 15.6; design.md §16.5). */
import { COGNITIVE_ACT_REGISTRY_VERSION } from './cognitive-acts.js';
import { FACT_CATALOG_VERSION } from './fact-catalog.js';
import {
  policyEvaluationPointOf,
  validateRulePolicyV2,
  validatePolicyEnforcement,
  type PolicyActionKind,
  type PolicyEnforcementHost,
  type PolicyEvaluationPoint,
  type RulePolicyV2,
} from './rule-policy.js';
import { rulePolicyCardHostFromArtifact } from './rule-policy-card.js';
import type { PolicyTestReport } from './policy-testing.js';
import type { ReplayReport } from './policy-replay.js';
import type { CandidateIdentityReceipt } from '../../types/rule-candidate-binding.js';

export interface PolicyArtifactGenerationReport {
  readonly rounds: number;
  readonly strictness: 'loose' | 'medium' | 'strict';
  readonly triggerBudget: number;
  readonly attempts: readonly { readonly round: number; readonly failures: readonly unknown[] }[];
  readonly warnings?: readonly { readonly kind: 'sample_insufficient'; readonly summary: string; readonly sampleSize: number }[];
  readonly final: {
    readonly test: PolicyTestReport;
    readonly matrixFailures: readonly string[];
    readonly replay: ReplayReport;
  };
}

export interface RulePolicyArtifactSourceTrace {
  readonly scribeArtifactId?: string;
  readonly dreamerArtifactId?: string;
}

export interface RulePolicyArtifactContent {
  readonly ruleId: string;
  readonly ruleLineageId: string;
  readonly rulePolicy: RulePolicyV2;
  readonly factCatalogVersion: number;
  readonly actRegistryVersion: number;
  readonly meta: {
    readonly ruleId: string;
    readonly versionSequence: number;
    readonly ruleLineageId: string;
  };
  readonly inputContract: unknown;
  readonly generationReport: PolicyArtifactGenerationReport;
  readonly identityResolution?: CandidateIdentityReceipt;
  readonly sourceTrace?: RulePolicyArtifactSourceTrace;
}

function rec(value: unknown): value is Record<string, unknown> { return typeof value === 'object' && value !== null && !Array.isArray(value); }
function text(value: unknown): value is string { return typeof value === 'string' && value.trim().length > 0; }
function positiveInt(value: unknown): value is number { return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1; }

function nonNegativeInt(value: unknown): value is number { return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0; }
function finiteNumber(value: unknown): value is number { return typeof value === 'number' && Number.isFinite(value); }
function stringArray(value: unknown): value is readonly string[] { return Array.isArray(value) && value.every((item) => typeof item === 'string'); }

function validIdentityReceipt(value: unknown): value is CandidateIdentityReceipt {
  if (!rec(value)) return false;
  const { basis } = value;
  return text(value.candidateId)
    && text(value.principleId)
    && (basis === 'derived_candidate' || basis === 'principle_reuse' || basis === 'owner_rule_binding' || basis === 'source_declared_relation')
    && (value.bindingRevision === undefined || positiveInt(value.bindingRevision))
    && (value.decisionId === undefined || text(value.decisionId))
    && (basis === 'source_declared_relation'
      ? typeof value.sourceAssociationDigest === 'string' && /^[a-f0-9]{64}$/.test(value.sourceAssociationDigest)
        && value.bindingRevision === undefined && value.decisionId === undefined
      : value.sourceAssociationDigest === undefined);
}

function validSourceTrace(value: unknown): value is RulePolicyArtifactSourceTrace {
  if (!rec(value)) return false;
  const scribeValid = value.scribeArtifactId === undefined || text(value.scribeArtifactId);
  const dreamerValid = value.dreamerArtifactId === undefined || text(value.dreamerArtifactId);
  return scribeValid && dreamerValid && (value.scribeArtifactId !== undefined || value.dreamerArtifactId !== undefined);
}

function validTestResults(value: unknown, total: number): boolean {
  return Array.isArray(value) && value.length === total && value.every((result) => rec(result)
    && typeof result.id === 'string'
    && (result.origin === 'source' || result.origin === 'positive' || result.origin === 'negative')
    && (result.expected === 'trigger' || result.expected === 'no_trigger')
    && (result.actual === 'true' || result.actual === 'false' || result.actual === 'unknown')
    && typeof result.pass === 'boolean'
    && stringArray(result.unknownFactIds));
}

function validReplayEntries(value: unknown, sample: boolean): boolean {
  return Array.isArray(value) && value.every((entry) => rec(entry)
    && typeof entry.sequence === 'number'
    && Number.isSafeInteger(entry.sequence)
    && entry.sequence >= 1
    && (entry.evaluationPoint === 'tool_call' || entry.evaluationPoint === 'turn_end')
    && (entry.evaluationPoint === 'turn_end'
      ? typeof entry.turnEndId === 'number' && Number.isSafeInteger(entry.turnEndId)
      : typeof entry.toolCallId === 'number' && Number.isSafeInteger(entry.toolCallId))
    && (entry.cause === 'trigger' || entry.cause === 'scope')
    && (entry.conclusion === 'observe' || entry.conclusion === 'remind' || entry.conclusion === 'block' || entry.conclusion === 'pushback')
    && typeof entry.reason === 'string'
    && (!sample || stringArray(entry.explanation))
    && (sample ? typeof entry.sessionIdPrefix === 'string' : typeof entry.sessionId === 'string'));
}

function validateGenerationReport(value: Record<string, unknown>, errors: string[]): void {
  if (!positiveInt(value.rounds)) errors.push('generationReport.rounds must be a positive integer');
  if (value.strictness !== 'loose' && value.strictness !== 'medium' && value.strictness !== 'strict') errors.push('generationReport.strictness must be loose, medium, or strict');
  if (!finiteNumber(value.triggerBudget) || value.triggerBudget < 0 || value.triggerBudget > 1) errors.push('generationReport.triggerBudget must be in [0,1]');
  if (!Array.isArray(value.attempts) || !value.attempts.every((attempt) => rec(attempt) && positiveInt(attempt.round) && Array.isArray(attempt.failures))) errors.push('generationReport.attempts must contain round/failures objects');
  if (!rec(value.final)) { errors.push('generationReport.final must be an object'); return; }
  const { test } = value.final;
  if (!rec(test) || !nonNegativeInt(test.total) || !nonNegativeInt(test.passed) || !nonNegativeInt(test.failed) || !validTestResults(test.results, test.total) || test.passed + test.failed !== test.total) errors.push('generationReport.final.test must have consistent total/passed/failed/results');
  if (rec(test) && nonNegativeInt(test.failed) && test.failed !== 0) errors.push('generationReport.final.test.failed must be 0 for a durable approved policy artifact');
  if (!stringArray(value.final.matrixFailures)) errors.push('generationReport.final.matrixFailures must be strings');
  if (stringArray(value.final.matrixFailures) && value.final.matrixFailures.length > 0) errors.push('generationReport.final.matrixFailures must be empty for a durable approved policy artifact');
  const { replay } = value.final;
  if (!rec(replay)) { errors.push('generationReport.final.replay must be an object'); return; }
  if (typeof replay.sourceCaseTriggered !== 'boolean' || !stringArray(replay.sourceCaseMissingFactIds)) errors.push('generationReport.final.replay source case fields are invalid');
  if (replay.sourceCaseTriggered === false) errors.push('generationReport.final.replay.sourceCaseTriggered must be true for a durable approved policy artifact');
  if (value.warnings !== undefined && (!Array.isArray(value.warnings) || !value.warnings.every((warning) => rec(warning) && warning.kind === 'sample_insufficient' && typeof warning.summary === 'string' && nonNegativeInt(warning.sampleSize)))) errors.push('generationReport.warnings must be sample_insufficient entries');
  for (const key of ['sessionsWithApplicableActions', 'sessionsFirstTriggered', 'applicableJudgements', 'unknownJudgements', 'targetUnprovenJudgements', 'judgementTriggerApplicableJudgements', 'judgementTriggerTriggeredJudgements', 'judgementTriggerExcludedSessions']) {
    if (!nonNegativeInt(replay[key])) errors.push(`generationReport.final.replay.${key} must be a non-negative integer`);
  }
  for (const key of ['triggerShare', 'judgementTriggerShare', 'unknownShare', 'targetUnprovenShare']) {
    if (!finiteNumber(replay[key]) || replay[key] < 0 || replay[key] > 1) errors.push(`generationReport.final.replay.${key} must be in [0,1]`);
  }
  if (replay.judgementTriggerBasis !== undefined && replay.judgementTriggerBasis !== 'excluding_source_session' && replay.judgementTriggerBasis !== 'including_source_session') errors.push('generationReport.final.replay.judgementTriggerBasis is invalid');
  for (const key of ['judgementTriggerBudgetApplicableJudgements', 'judgementTriggerBudgetTriggeredJudgements']) {
    if (replay[key] !== undefined && !nonNegativeInt(replay[key])) errors.push(`generationReport.final.replay.${key} must be a non-negative integer`);
  }
  if (replay.judgementTriggerBudgetShare !== undefined && (!finiteNumber(replay.judgementTriggerBudgetShare) || replay.judgementTriggerBudgetShare < 0 || replay.judgementTriggerBudgetShare > 1)) errors.push('generationReport.final.replay.judgementTriggerBudgetShare must be in [0,1]');
  if (!validatePolicyEnforcement(replay.simulatedEnforcement).ok) errors.push('generationReport.final.replay.simulatedEnforcement is invalid');
  if (replay.simulatedEnforcementSource !== 'suggested' && replay.simulatedEnforcementSource !== 'observe_fallback') errors.push('generationReport.final.replay.simulatedEnforcementSource is invalid');
  if (!validReplayEntries(replay.firstTriggers, false) || !validReplayEntries(replay.samples, true)) errors.push('generationReport.final.replay firstTriggers/samples must have the replay entry shape');
}

function isPolicyArtifactGenerationReport(value: unknown): value is PolicyArtifactGenerationReport {
  if (!rec(value)) return false;
  const errors: string[] = [];
  validateGenerationReport(value, errors);
  return errors.length === 0;
}

/** Validate the durable policy artifact envelope at evaluator/activation/consumer boundaries. */
export function validateRulePolicyArtifactContent(value: unknown):
  | { readonly ok: true; readonly content: RulePolicyArtifactContent }
  | { readonly ok: false; readonly errors: readonly string[] } {
  if (!rec(value)) return { ok: false, errors: ['artifact content must be an object'] };
  const errors: string[] = [];
  const { identityResolution, sourceTrace } = value;
  const allowed = new Set(['ruleId', 'ruleLineageId', 'rulePolicy', 'factCatalogVersion', 'actRegistryVersion', 'meta', 'inputContract', 'generationReport', 'identityResolution', 'sourceTrace']);
  const unknown = Object.keys(value).filter((key) => !allowed.has(key));
  if (unknown.length > 0) errors.push(`unknown fields: ${unknown.join(',')}`);
  if (!text(value.ruleId)) errors.push('ruleId must be a non-empty string');
  if (!text(value.ruleLineageId)) errors.push('ruleLineageId must be a non-empty string');
  if (!positiveInt(value.factCatalogVersion)) errors.push('factCatalogVersion must be a positive integer');
  if (!positiveInt(value.actRegistryVersion)) errors.push('actRegistryVersion must be a positive integer');
  if (positiveInt(value.factCatalogVersion) && value.factCatalogVersion > FACT_CATALOG_VERSION) errors.push(`factCatalogVersion ${value.factCatalogVersion} is newer than supported ${FACT_CATALOG_VERSION}`);
  if (positiveInt(value.actRegistryVersion) && value.actRegistryVersion > COGNITIVE_ACT_REGISTRY_VERSION) errors.push(`actRegistryVersion ${value.actRegistryVersion} is newer than supported ${COGNITIVE_ACT_REGISTRY_VERSION}`);
  const policy = validateRulePolicyV2(value.rulePolicy);
  if (!policy.ok) errors.push(...policy.errors.map((error) => `rulePolicy.${error.path}: ${error.message}`));
  if (!rec(value.meta)) {
    errors.push('meta must be an object');
  } else {
    if (value.meta.ruleId !== value.ruleId) errors.push('meta.ruleId must echo ruleId');
    if (value.meta.ruleLineageId !== value.ruleLineageId) errors.push('meta.ruleLineageId must echo ruleLineageId');
    if (!positiveInt(value.meta.versionSequence)) errors.push('meta.versionSequence must be a positive integer');
  }
  if (identityResolution !== undefined && !validIdentityReceipt(identityResolution)) errors.push('identityResolution must be a structured candidate identity receipt');
  if (sourceTrace !== undefined && !validSourceTrace(sourceTrace)) errors.push('sourceTrace must contain non-empty scribeArtifactId and/or dreamerArtifactId');
  if (!rec(value.generationReport)) {
    errors.push('generationReport must be an object');
  } else {
    validateGenerationReport(value.generationReport, errors);
  }
  const { generationReport } = value;
  if (errors.length > 0 || !policy.ok || !rec(value.meta) || !isPolicyArtifactGenerationReport(generationReport)) return { ok: false, errors };
  return {
    ok: true,
    content: {
      ruleId: value.ruleId as string,
      ruleLineageId: value.ruleLineageId as string,
      rulePolicy: policy.policy,
      factCatalogVersion: value.factCatalogVersion as number,
      actRegistryVersion: value.actRegistryVersion as number,
      meta: {
        ruleId: value.ruleId as string,
        versionSequence: value.meta.versionSequence as number,
        ruleLineageId: value.ruleLineageId as string,
      },
      inputContract: value.inputContract,
      generationReport,
      ...(identityResolution === undefined || !validIdentityReceipt(identityResolution) ? {} : { identityResolution }),
      ...(sourceTrace === undefined || !validSourceTrace(sourceTrace) ? {} : { sourceTrace }),
    },
  };
}

/** Type guard used by pipeline stages that must choose code vs policy without executing either. */
export function isRulePolicyArtifactContent(value: unknown): boolean {
  return rec(value) && rec(value.rulePolicy) && value.rulePolicy.version === 2;
}

/** What an Owner enforcement for one artifact must be compatible with: where the policy is judged, and the delivery channels the generator sealed for its host. */
export interface PolicyEnforcementConstraint {
  readonly appliesTo: readonly PolicyActionKind[];
  readonly evaluationPoint: PolicyEvaluationPoint;
  /** The artifact's own snapshot. A caller that can see the workspace's current hosts offers them instead and keeps this as the fallback. */
  readonly host: PolicyEnforcementHost;
}

/**
 * Read the enforcement constraint of a durable artifact from its `rulePolicy`
 * and sealed `inputContract`. Returns null when the artifact carries no
 * readable RulePolicyV2: the production gate refuses such an artifact as well
 * (`policy_artifact_invalid`), so a caller has nothing to judge and must not
 * assume a permissive host.
 */
export function policyEnforcementConstraintOf(content: unknown): PolicyEnforcementConstraint | null {
  if (!rec(content) || !rec(content.rulePolicy)) return null;
  const policy = validateRulePolicyV2(content.rulePolicy);
  if (!policy.ok) return null;
  const { appliesTo } = policy.policy;
  const sealed = rulePolicyCardHostFromArtifact({ inputContract: content.inputContract });
  return {
    appliesTo,
    evaluationPoint: policyEvaluationPointOf(appliesTo),
    host: { hasAdvisoryChannel: sealed.hasAdvisoryChannel, hasTurnEndPushback: sealed.hasTurnEndPushback === true },
  };
}
