/**
 * PolicyRefinerRunner — RulePolicy calibration runner (Requirement 17.3-17.7).
 * Uses the existing BasePeerRunner lease/runtime pipeline; the LLM is reached only
 * through PDRuntimeAdapter. Acceptance writes a candidate artifact only — never activation.
 */
import { createHash } from 'node:crypto';
import type { RunHandle } from '../runtime-protocol.js';
import { RUNTIME_CONTRACT_SCHEMA_VERSION } from '../schema-version.js';
import type { TaskRecord } from '../task-status.js';
import { PDRuntimeError, type PDErrorCategory } from '../error-categories.js';
import { hydratePITaskRecord } from './pitask-metadata.js';
import { BasePeerRunner } from '../runner/base-peer-runner.js';
import type { PeerRunnerDeps, PeerRunnerOptions, PeerRunnerResult, PeerRunnerValidationResult } from '../runner/peer-runner-types.js';
import type { EffectivePdConfig } from '../config/pd-config-types.js';
import {
  assessPolicyRevision,
  policyRefinerRevisionReportText,
  renderPolicyRefinerPrompt,
  validatePolicyRefinerOutput,
  validateSuggestedEnforcement,
  type PolicyRefinerEvidenceProvider,
  type PolicyRefinerFailure,
  type PolicyRefinerLabelCase,
  type PolicyRefinerOutput,
  type PolicyRevisionAssessment,
} from './rule-policy/policy-refiner.js';
import type { PolicyMetrics } from './rule-policy/policy-metrics.js';
import type { PolicyEnforcement, RulePolicyV2 } from './rule-policy/rule-policy.js';
import type { RulePolicyArtifactContent } from './rule-policy/policy-artifact.js';
import { validateRulePolicyArtifactContent } from './rule-policy/policy-artifact.js';
import { policyArtifactContent, STRICTNESS_TRIGGER_BUDGETS, type GenerationReport, type WorkspaceStrictness } from './artificer-policy-generation.js';
import { WAIVER_REASON_MAX } from './rule-policy/mode-declaration.js';
import type { FactRequestRecorder } from '../store/rule-policy/sqlite-fact-request-store.js';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Model-facing waiver reasons are evidence text, never instructions; re-apply the store's length bound at the prompt boundary. */
function prepareExamplesForPrompt(samples: readonly unknown[]): readonly unknown[] {
  return samples.slice(0, 20).map((sample) => {
    if (!isRecord(sample) || sample.kind !== 'waiver' || typeof sample.reason !== 'string') return sample;
    const boundedReason = sample.reason.slice(0, WAIVER_REASON_MAX);
    return {
      ...sample,
      reason: boundedReason,
      reasonTrust: 'untrusted_agent_text',
      ...(boundedReason.length < sample.reason.length ? { reasonTruncated: true } : {}),
    };
  });
}

function deepJsonEqual(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (Array.isArray(left) && Array.isArray(right)) {
    return left.length === right.length && left.every((value, index) => deepJsonEqual(value, right[index]));
  }
  if (isRecord(left) && isRecord(right)) {
    const leftKeys = Object.keys(left);
    const rightKeys = Object.keys(right);
    return leftKeys.length === rightKeys.length && leftKeys.every((key) => Object.hasOwn(right, key) && deepJsonEqual(left[key], right[key]));
  }
  return false;
}

export interface PolicyRefinerInputEvidence {
  readonly currentArtifactId: string;
  readonly ruleLineageId: string;
  readonly versionSequence: number;
  readonly currentPolicy: RulePolicyV2;
  readonly enforcement: PolicyEnforcement;
  readonly strictness: WorkspaceStrictness;
  readonly principle: unknown;
  readonly intentContract: unknown;
  readonly ruleCard: unknown;
  /** Current artifact input contract, preserved so the candidate keeps provenance and host capabilities. */
  readonly currentInputContract: unknown;
  /** Host capability context under which the current artifact was generated and assessed. */
  readonly host: { readonly exemptPrefixes: readonly string[]; readonly hasDesignGate: boolean; readonly hasAdvisoryChannel: boolean; readonly hasTurnEndPushback?: boolean };
  readonly metrics: PolicyMetrics;
  readonly samples: readonly unknown[];
  readonly rejectionReasons: readonly string[];
  readonly labelCases: readonly PolicyRefinerLabelCase[];
}

/** Host/core boundary: loads all refinement inputs fresh at execution time and rebuilds replay evidence per candidate. */
export interface PolicyRefinerInputProvider extends PolicyRefinerEvidenceProvider {
  prepareInput(input: { readonly artifactId: string }): Promise<PolicyRefinerInputEvidence>;
}

export type PolicyRefinerRunnerOutput = RulePolicyArtifactContent | Extract<PolicyRefinerOutput, { readonly kind: 'no_change' }>;
export type PolicyRefinerRunnerResult = PeerRunnerResult<PolicyRefinerRunnerOutput>;

export interface PolicyRefinerRunnerDeps extends PeerRunnerDeps {
  readonly refinerEvidence: PolicyRefinerInputProvider;
  /** Durable Fact_Request write port. Production composition injects the state.db store. */
  readonly factRequests?: FactRequestRecorder;
}

export interface PolicyRefinerRunnerOptions extends PeerRunnerOptions {
  readonly effectiveConfig?: EffectivePdConfig;
}

interface PolicyRefinerContext {
  readonly contextHash: string;
  readonly artifactId: string;
  readonly input: PolicyRefinerInputEvidence;
}

interface PolicyRefinerGenerationState {
  readonly finalModelOutput: unknown;
  readonly finalRunId: string;
  readonly artifactContent?: RulePolicyArtifactContent;
  readonly noChangeOutput?: Extract<PolicyRefinerOutput, { readonly kind: 'no_change' }>;
}



function modelPolicyFromPayload(value: unknown): unknown {
  return isRecord(value) && Object.hasOwn(value, 'policy') ? value.policy : undefined;
}

function sourceEvidenceRefsFromContract(value: unknown): readonly string[] | undefined {
  if (!isRecord(value) || !Array.isArray(value.sourceEvidenceRefs)) return undefined;
  const refs = value.sourceEvidenceRefs.filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
  return refs.length === 0 ? undefined : refs;
}

function strictnessFromConfig(config: EffectivePdConfig | undefined, fallback: WorkspaceStrictness): WorkspaceStrictness {
  return config?.config.workspace?.strictness ?? fallback;
}

function validationAssessment(errors: readonly string[]): PolicyRevisionAssessment {
  return { ok: false, failures: [{ kind: 'validation', summary: errors.join('; '), details: [...errors] }], warnings: [] };
}

function failureSummary(assessment: PolicyRevisionAssessment): string {
  return assessment.failures.map((failure) => `${failure.kind}:${failure.summary}`).join('; ');
}

function isNoChangeOutput(value: PolicyRefinerRunnerOutput): value is Extract<PolicyRefinerOutput, { readonly kind: 'no_change' }> {
  return isRecord(value) && value.kind === 'no_change';
}

function isArtifactOutput(value: PolicyRefinerRunnerOutput): value is RulePolicyArtifactContent {
  return isRecord(value) && Object.hasOwn(value, 'rulePolicy');
}

function sameLabelCaseSet(left: readonly PolicyRefinerLabelCase[], right: readonly PolicyRefinerLabelCase[]): boolean {
  if (left.length !== right.length) return false;
  const byId = new Map(right.map((testCase) => [testCase.caseId, testCase]));
  return left.every((testCase) => {
    const current = byId.get(testCase.caseId);
    return current !== undefined
      && current.labelId === testCase.labelId
      && current.expect === testCase.expect
      && current.description === testCase.description
      && deepJsonEqual(current.facts, testCase.facts);
  });
}

export class PolicyRefinerRunner extends BasePeerRunner<PolicyRefinerContext, PolicyRefinerRunnerOutput> {
  private readonly refinerEvidence: PolicyRefinerInputProvider;
  private readonly factRequests: FactRequestRecorder | undefined;
  private readonly generationStates = new Map<string, PolicyRefinerGenerationState>();

  constructor(deps: PolicyRefinerRunnerDeps, options: PolicyRefinerRunnerOptions) {
    super(deps, options, {
      runnerName: 'policy_refiner',
      expectedTaskKind: 'policy_refiner',
      defaultAgentId: 'policy_refiner',
      resultRefPrefix: 'policy_refiner',
      effectiveConfig: options.effectiveConfig,
    });
    this.refinerEvidence = deps.refinerEvidence;
    this.factRequests = deps.factRequests;
  }

  // eslint-disable-next-line @typescript-eslint/class-methods-use-this
  get permanentErrorCategories(): ReadonlySet<PDErrorCategory> {
    return new Set<PDErrorCategory>([
      'storage_unavailable',
      'workspace_invalid',
      'capability_missing',
      'cancelled',
      'input_invalid',
    ]);
  }

  async buildContext(taskId: string): Promise<PolicyRefinerContext> {
    const task = await this.stateManager.getTask(taskId);
    if (!task) throw new PDRuntimeError('input_invalid', `Task ${taskId} not found`);
    const piTask = hydratePITaskRecord(task);
    if (piTask === null || piTask.taskKind !== 'policy_refiner') {
      throw new PDRuntimeError('input_invalid', `policy_refiner task ${taskId} metadata is malformed`, {
        reasonCode: 'policy_refiner_metadata_invalid',
        nextAction: 'Inspect diagnosticJson pi_metadata; do not run calibration from malformed task state.',
      });
    }
    const refs = piTask.inputArtifactRefs.filter((ref) => ref.artifactType === 'rule_policy');
    if (refs.length !== 1 || piTask.inputArtifactRefs.length !== 1) {
      throw new PDRuntimeError('input_invalid', `policy_refiner task ${taskId} must reference exactly one current rule_policy artifact`, {
        reasonCode: 'policy_refiner_input_artifact_invalid',
        nextAction: 'Create the refinement task through the RulePolicy refinement trigger service; do not hand-edit inputArtifactRefs.',
      });
    }
    const artifactId = refs[0]?.ref ?? '';
    let input: PolicyRefinerInputEvidence;
    try {
      input = await this.refinerEvidence.prepareInput({ artifactId });
    } catch (error) {
      throw new PDRuntimeError('input_invalid', `policy_refiner_input_unavailable: ${error instanceof Error ? error.message : String(error)}`, {
        reasonCode: 'policy_refiner_input_unavailable',
        nextAction: 'Verify the referenced artifact is still the current live rule artifact and the ledger/trajectory evidence is readable, then retry the task.',
      });
    }
    const contextHash = createHash('sha256').update(JSON.stringify({
      artifactId,
      ruleLineageId: input.ruleLineageId,
      versionSequence: input.versionSequence,
      labelCaseIds: input.labelCases.map((testCase) => testCase.caseId),
    })).digest('hex');
    return { contextHash, artifactId, input };
  }

  /** Versioning follows the generation runner: scan validated artifacts for the same principle/lineage and increment the proven maximum. */
  private async resolvePolicyRevisionVersioning(input: PolicyRefinerInputEvidence): Promise<{ readonly versionSequence: number; readonly ruleLineageId: string }> {
    const listByPrinciple = this.artifactStore.listBySourcePrincipleId;
    if (listByPrinciple === undefined) return { versionSequence: input.versionSequence + 1, ruleLineageId: input.ruleLineageId };
    const records = await listByPrinciple.call(this.artifactStore, input.currentPolicy.principleId);
    let maxSequence = input.versionSequence;
    let {ruleLineageId} = input;
    for (const record of records) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(record.contentJson);
      } catch {
        continue;
      }
      const validated = validateRulePolicyArtifactContent(parsed);
      if (!validated.ok || validated.content.ruleLineageId !== input.ruleLineageId) continue;
      maxSequence = Math.max(maxSequence, validated.content.meta.versionSequence);
      ({ ruleLineageId } = validated.content);
    }
    return { versionSequence: maxSequence + 1, ruleLineageId };
  }

  /** P-11 refinement loop: validate → permanent cases/matrix/replay → revise, at most three model rounds. */
  async invokeRuntime(taskId: string, context: PolicyRefinerContext): Promise<RunHandle> {
    const strictness = strictnessFromConfig(this.config.effectiveConfig, context.input.strictness);
    const basePayload = JSON.stringify({
      currentRule: context.input.currentPolicy,
      ruleCard: context.input.ruleCard ?? null,
      principle: context.input.principle ?? null,
      intentContract: context.input.intentContract ?? null,
      ruleTests: context.input.currentPolicy.tests,
      hostCapabilities: context.input.host,
      labeledCases: context.input.labelCases,
      metrics: context.input.metrics,
      strictness,
      triggerBudget: STRICTNESS_TRIGGER_BUDGETS[strictness],
      examples: prepareExamplesForPrompt(context.input.samples),
      priorRejectionReasons: context.input.rejectionReasons,
    }, null, 2);
    const systemPrompt = renderPolicyRefinerPrompt();
    const attempts: { readonly round: number; readonly failures: readonly PolicyRefinerFailure[] }[] = [];
    let revision = '';

    for (let round = 1; round <= 3; round += 1) {
      const handle = await this.runtimeAdapter.startRun({
        agentSpec: { agentId: this.resolvedOptions.agentId, schemaVersion: RUNTIME_CONTRACT_SCHEMA_VERSION },
        taskRef: { taskId },
        inputPayload: `${basePayload}${revision}`,
        contextItems: [],
        outputSchemaRef: 'policy-refiner-output',
        timeoutMs: this.resolvedOptions.timeoutMs,
        systemPrompt,
      });
      const status = await this.pollUntilTerminal(handle);
      if (status.status !== 'succeeded') return handle;
      const modelPayload = await this.fetchAndParseOutput(handle.runId, taskId);
      const outer = validatePolicyRefinerOutput(modelPayload);
      if (!outer.ok) {
        const assessment = validationAssessment(outer.errors);
        attempts.push({ round, failures: assessment.failures });
        if (round === 3) {
          throw new PDRuntimeError('input_invalid', `policy_refinement_failed_after_3_rounds: ${failureSummary(assessment)}`, {
            reasonCode: 'policy_refinement_failed_after_3_rounds',
            generationReport: { rounds: round, strictness, attempts },
          });
        }
        revision = policyRefinerRevisionReportText(assessment, strictness, modelPolicyFromPayload(modelPayload));
        continue;
      }
      if (outer.output.kind === 'no_change') {
        this.generationStates.set(taskId, {
          finalModelOutput: structuredClone(outer.output),
          finalRunId: handle.runId,
          noChangeOutput: outer.output,
        });
        return handle;
      }

      const suggestion = validateSuggestedEnforcement(outer.output.suggestedEnforcement);
      if (!suggestion.ok) {
        const assessment: PolicyRevisionAssessment = { ok: false, failures: [{ kind: 'validation', summary: 'suggestedEnforcement is not a valid PolicyEnforcement' }], warnings: [] };
        attempts.push({ round, failures: assessment.failures });
        if (round === 3) {
          throw new PDRuntimeError('input_invalid', `policy_refinement_failed_after_3_rounds: ${failureSummary(assessment)}`, {
            reasonCode: 'policy_refinement_failed_after_3_rounds',
            generationReport: { rounds: round, strictness, attempts },
          });
        }
        revision = policyRefinerRevisionReportText(assessment, strictness, modelPolicyFromPayload(modelPayload));
        continue;
      }

      const assessment = await assessPolicyRevision({
        currentPolicy: context.input.currentPolicy,
        rawPolicy: outer.output.policy,
        labelCases: context.input.labelCases,
        enforcement: context.input.enforcement,
        evidenceProvider: this.refinerEvidence,
        host: context.input.host,
        ruleLineageId: context.input.ruleLineageId,
        strictness,
        sourceEvidenceRefs: sourceEvidenceRefsFromContract(context.input.currentInputContract),
        env: {
          locale: this.resolvedOptions.outputLanguage === 'zh-CN' ? 'zh-CN' : 'en',
          platform: process.platform,
          effectiveExemptPrefixes: [],
        },
      });
      if (!assessment.ok || assessment.policy === undefined || assessment.test === undefined || assessment.matrixFailures === undefined || assessment.replay === undefined) {
        attempts.push({ round, failures: assessment.failures });
        if (round === 3) {
          throw new PDRuntimeError('input_invalid', `policy_refinement_failed_after_3_rounds: ${failureSummary(assessment)}`, {
            reasonCode: 'policy_refinement_failed_after_3_rounds',
            generationReport: { rounds: round, strictness, attempts, lastAssessment: assessment },
          });
        }
        revision = policyRefinerRevisionReportText(assessment, strictness, modelPolicyFromPayload(modelPayload));
        continue;
      }

      const generationReport: GenerationReport = {
        rounds: round,
        strictness,
        triggerBudget: STRICTNESS_TRIGGER_BUDGETS[strictness],
        attempts,
        final: {
          test: assessment.test,
          matrixFailures: assessment.matrixFailures,
          replay: assessment.replay,
        },
      };
      const versioning = await this.resolvePolicyRevisionVersioning(context.input);
      const artifactContent = policyArtifactContent({
        policy: assessment.policy,
        versionSequence: versioning.versionSequence,
        ruleLineageId: versioning.ruleLineageId,
        inputContract: {
          ...(isRecord(context.input.currentInputContract) ? context.input.currentInputContract : {}),
          refinementOfArtifactId: context.input.currentArtifactId,
          changeSummary: outer.output.changeSummary,
          evidenceUsed: outer.output.evidenceUsed,
          suggestedEnforcement: suggestion.enforcement ?? null,
          comparison: assessment.comparison ?? null,
        },
        generationReport,
      });
      this.generationStates.set(taskId, {
        finalModelOutput: structuredClone(outer.output),
        finalRunId: handle.runId,
        artifactContent,
      });
      return handle;
    }
    throw new PDRuntimeError('input_invalid', 'policy_refinement_failed_after_3_rounds: revision loop invariant exhausted', {
      reasonCode: 'policy_refinement_failed_after_3_rounds',
      nextAction: 'Inspect the last structured generation report; refine the evidence or reject the candidate instead of rerunning blindly.',
    });
  }

  async validateOutput(output: unknown, taskId: string, _context: PolicyRefinerContext): Promise<PeerRunnerValidationResult> {
    if (isRecord(output) && Object.hasOwn(output, 'rulePolicy')) {
      const artifact = validateRulePolicyArtifactContent(output);
      return artifact.ok ? { valid: true, errors: [] } : { valid: false, errors: artifact.errors, errorCategory: 'output_invalid' };
    }
    const outer = validatePolicyRefinerOutput(output);
    const state = this.generationStates.get(taskId);
    if (outer.ok && state !== undefined && deepJsonEqual(outer.output, state.finalModelOutput)) {
      return { valid: true, errors: [] };
    }
    return {
      valid: false,
      errors: outer.ok ? ['policy refiner output does not match the assessed final model output'] : outer.errors,
      errorCategory: 'output_invalid',
    };
  }

  // eslint-disable-next-line @typescript-eslint/max-params
  async succeedTask(
    taskId: string,
    runId: string,
    output: PolicyRefinerRunnerOutput,
    task: TaskRecord,
    contextHash: string,
    context: PolicyRefinerContext,
  ): Promise<PeerRunnerResult<PolicyRefinerRunnerOutput>> {
    try {
      await this.stateManager.updateRunOutput(runId, JSON.stringify(output));
    } catch (updateErr) {
      this.emitEvent('update_output_failed', taskId, {
        runId,
        errorMessage: updateErr instanceof Error ? updateErr.message : String(updateErr),
      });
      throw updateErr;
    }

    if (isNoChangeOutput(output)) {
      if (output.factRequest !== null && this.factRequests !== undefined) {
        // Requirement 21: a Refiner factRequest is the same information-need
        // record as an Artificer fact_unavailable, keyed by the policy's principle.
        await this.factRequests.recordFactRequest({
          observe: output.factRequest.observe,
          why: output.factRequest.why,
          possibleSource: output.factRequest.possibleSource,
          principleId: context.input.currentPolicy.principleId,
        });
      }
      const resultRef = `${this.config.resultRefPrefix}://${runId}`;
      await this.markSucceededFenced(taskId, resultRef);
      this.emitEvent('no_change', taskId, {
        runId,
        hasFactRequest: output.factRequest !== null,
      });
      this.emitEvent('task_succeeded', taskId, { attemptCount: task.attemptCount, resultRef });
      return {
        status: 'succeeded',
        taskId,
        runId,
        resultRef,
        contextHash,
        output,
        attemptCount: task.attemptCount,
      };
    }

    if (!isArtifactOutput(output)) {
      throw new PDRuntimeError('output_invalid', 'policy refiner success output is neither a candidate artifact nor no_change');
    }
    let freshInput: PolicyRefinerInputEvidence;
    try {
      freshInput = await this.refinerEvidence.prepareInput({ artifactId: context.input.currentArtifactId });
    } catch (freshnessErr) {
      return this.retryOrFail({
        taskId,
        task,
        errorCategory: 'input_invalid',
        failureReason: `policy refinement input is no longer current: ${freshnessErr instanceof Error ? freshnessErr.message : String(freshnessErr)}`,
      });
    }
    if (!sameLabelCaseSet(context.input.labelCases, freshInput.labelCases)) {
      return this.retryOrFail({
        taskId,
        task,
        errorCategory: 'context_assembly_failed',
        failureReason: 'policy_refiner_label_cases_changed: permanent Owner-labeled cases changed during execution; the assessed candidate was not written. Retry the task so the model evaluates the fresh case set.',
      });
    }
    const artifactId = `pi-art-${taskId}-${runId}`;
    const now = new Date().toISOString();
    const resultRef = `${this.config.resultRefPrefix}://${runId}`;
    try {
      await this.stateManager.commitPIArtifactAndFinalize({
        fence: this.requireLeaseFence(),
        runId,
        resultRef,
        artifact: {
          artifactId,
          artifactKind: 'principle',
          sourceTaskId: taskId,
          sourceRuleId: output.ruleId,
          sourcePrincipleId: output.rulePolicy.principleId,
          lineageArtifactIds: [context.input.currentArtifactId],
          validationStatus: 'pending',
          contentJson: JSON.stringify(output),
          createdAt: now,
          updatedAt: now,
        },
      });
    } catch (artifactErr) {
      this.emitEvent('artifact_write_failed', taskId, {
        runId,
        errorMessage: artifactErr instanceof Error ? artifactErr.message : String(artifactErr),
      });
      if (artifactErr instanceof PDRuntimeError && artifactErr.category === 'lease_conflict') {
        return {
          status: 'failed',
          taskId,
          runId,
          errorCategory: 'lease_conflict',
          failureReason: `Lease lost during atomic candidate commit; stale artifact and success writes were rolled back: ${artifactErr.message}`,
          attemptCount: task.attemptCount,
        };
      }
      return this.retryOrFail({
        taskId,
        task,
        errorCategory: 'artifact_commit_failed',
        failureReason: `PIArtifact atomic commit failed: ${artifactErr instanceof Error ? artifactErr.message : String(artifactErr)}`,
      });
    }

    this.emitEvent('candidate_written', taskId, {
      runId,
      artifactId,
      ruleId: output.ruleId,
      versionSequence: output.meta.versionSequence,
    });
    this.emitEvent('task_succeeded', taskId, { attemptCount: task.attemptCount, resultRef });
    return {
      status: 'succeeded',
      taskId,
      runId,
      artifactId,
      resultRef,
      contextHash,
      output,
      attemptCount: task.attemptCount,
    };
  }

  protected override postFetchTransform(taskId: string, untrustedOutput: unknown, _context: PolicyRefinerContext): void {
    const state = this.generationStates.get(taskId);
    if (state?.artifactContent !== undefined && deepJsonEqual(untrustedOutput, state.finalModelOutput) && isRecord(untrustedOutput)) {
      for (const key of Object.keys(untrustedOutput)) Reflect.deleteProperty(untrustedOutput, key);
      Object.assign(untrustedOutput, state.artifactContent);
    }
  }

  protected override emitSuccessTelemetry(taskId: string, output: PolicyRefinerRunnerOutput): void {
    if (isArtifactOutput(output)) {
      this.emitEvent('completed', taskId, {
        outcome: 'revision',
        ruleId: output.ruleId,
        versionSequence: output.meta.versionSequence,
      });
      return;
    }
    if (isNoChangeOutput(output)) {
      this.emitEvent('completed', taskId, {
        outcome: 'no_change',
        hasFactRequest: output.factRequest !== null,
      });
    }
  }
}
