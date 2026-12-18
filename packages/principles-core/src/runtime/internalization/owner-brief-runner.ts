/**
 * OwnerBriefRunner: turns one pending approval subject into a plain-language
 * Owner brief. Calibration-style task (same queue, outside the peer DAG), built
 * on BasePeerRunner. Scheduled only when the workspace opts in.
 *
 * Pipeline inside ONE task, at most five model calls:
 *   briefer x1 -> validateBriefOutput
 *     (only length/count/wording-of-"no review" errors S2/S3/S17: retry x1 with the validator's own feedback -> validateBriefOutput)
 *   -> reviewer x1 -> (revise) rewrite x1 -> validateBriefOutput -> reviewer x1 (the rewrite is shown only if it passes)
 * Any other validation failure never retries the model and never fails the task:
 * it degrades to the deterministic templated brief (origin 'templated'), which is
 * an Owner-approved fallback. Only transport/timeout failures go through
 * retryOrFail; the length retry above is a different mechanism and does not share
 * its budget. The artifact is a derived cache of what the Owner sees: it is
 * never linked to a principle and never authoritative.
 */
import { createHash } from 'node:crypto';
import type { RunHandle, RunStatus, StartRunInput } from '../runtime-protocol.js';
import { RUNTIME_CONTRACT_SCHEMA_VERSION } from '../schema-version.js';
import type { TaskRecord } from '../task-status.js';
import { PDRuntimeError, type PDErrorCategory } from '../error-categories.js';
import { BasePeerRunner } from '../runner/base-peer-runner.js';
import type { PeerRunnerDeps, PeerRunnerOptions, PeerRunnerResult, PeerRunnerValidationResult } from '../runner/peer-runner-types.js';
import { hydratePITaskRecord } from './pitask-metadata.js';
import * as OB from './owner-brief/ownerbrief.js';
import { OWNER_BRIEF_GLOSSARY } from './owner-brief/glossary.js';
import { BRIEFER_SYSTEM_PROMPT, BRIEF_REVIEWER_SYSTEM_PROMPT } from './owner-brief/prompts.js';
import { BRIEF_REVIEW_OUTPUT_SCHEMA_REF, OWNER_BRIEF_OUTPUT_SCHEMA_REF } from './owner-brief/owner-brief-output.js';
import { renderReviewFeedback, validateReviewOutput, type ReviewVerdict } from './owner-brief/brief-review.js';
import {
  assembleOwnerBriefInput,
  type BriefInputNote,
  type BriefSubjectIdentity,
  type BriefSubjectRows,
} from './owner-brief/owner-brief-input.js';

/** `inputArtifactRefs[].artifactType` of the single approval subject a brief task is about. */
export const OWNER_BRIEF_SUBJECT_REF_TYPE = 'approval_subject';

const LOCAL_RUN_PREFIX = 'owner-brief-local:';
const GLOSSARY = OB.compileGlossary(OWNER_BRIEF_GLOSSARY);
const DETAIL_LIMIT = 600;
/** rc-9: a degradation always says what happens next. */
const FALLBACK_NEXT_ACTION = 'The Owner reads the templated brief together with the original text; a new brief is generated when the approval subject changes.';
const INCIDENT_EMPTY_NEXT_ACTION = 'No diagnosis summary is available for this approval subject, so no model was asked. The Owner reads the templated brief together with the original text; a new brief is generated once the subject has a diagnosis summary.';
const REWRITE_REVIEW_FAILED_NEXT_ACTION = 'The rewritten brief did not pass the second review, so the Owner reads the templated brief together with the original text; a new brief is generated when the approval subject changes.';
const nextActionFor = (code: OwnerBriefFallbackCode): string => {
  if (code === 'incident_empty') return INCIDENT_EMPTY_NEXT_ACTION;
  if (code === 'rewrite_review_failed') return REWRITE_REVIEW_FAILED_NEXT_ACTION;
  return FALLBACK_NEXT_ACTION;
};

/** Port: reads the rows one approval subject needs. The production implementation lands with the scan/Console phase. */
export interface OwnerBriefSubjectReader {
  read(approvalId: string): Promise<BriefSubjectRows | null>;
  assertCurrent?(taskId: string): void;
}

export interface OwnerBriefRunnerDeps extends PeerRunnerDeps {
  readonly subjectReader: OwnerBriefSubjectReader;
}

export type OwnerBriefFallbackCode =
  | 'incident_empty'
  | 'briefer_output_unusable'
  | 'briefer_validation_failed'
  | 'reviewer_output_unusable'
  | 'reviewer_output_invalid'
  | 'reviewer_rejected'
  | 'rewrite_output_unusable'
  | 'rewrite_validation_failed'
  | 'rewrite_review_failed';

export interface OwnerBriefArtifactContent {
  readonly evidenceSourceRefs?: readonly string[];
  readonly schemaVersion: 1;
  readonly kind: 'owner_brief';
  readonly subject: BriefSubjectIdentity;
  readonly brief: OB.OwnerBriefV1;
  readonly generation: {
    readonly origin: 'generated' | 'templated';
    readonly promptContractVersion: string;
    readonly calls: { readonly briefer: number; readonly retry: number; readonly reviewer: number; readonly rewrite: number };
    /** True when the length/count feedback retry was made (calls.retry = 1), whether or not it helped. */
    readonly retried: boolean;
    /** Verdict of the first review (of the briefer or retry output). */
    readonly reviewVerdict: ReviewVerdict | null;
    /** Verdict of the second review (of the rewrite). Null when there was no rewrite or the second review produced no usable verdict. */
    readonly rewriteReviewVerdict: ReviewVerdict | null;
    /** True only when the brief that is shown IS the single rewrite round's output (a generated rewrite that passed the second review). A rewrite that was made but not shown is calls.rewrite = 1 with rewritten = false. */
    readonly rewritten: boolean;
    readonly fallback: { readonly code: OwnerBriefFallbackCode; readonly detail: string; readonly nextAction: string } | null;
    readonly inputNotes: readonly BriefInputNote[];
  };
}

export type OwnerBriefRunnerResult = PeerRunnerResult<OwnerBriefArtifactContent>;

interface OwnerBriefContext {
  readonly evidenceSourceRefs?: readonly string[];
  readonly contextHash: string;
  readonly subject: BriefSubjectIdentity;
  readonly principle: OB.OwnerBriefPrinciple;
  readonly principles: readonly OB.OwnerBriefPrinciple[];
  /** The complete validator input (model view + derivedFrom + rulePolicy + inputIssues). */
  readonly briefInput: OB.BrieferInput;
  readonly inputNotes: readonly BriefInputNote[];
}

type Role = 'briefer' | 'retry' | 'reviewer' | 'rewrite';
/** briefer 1 + retry 1 + reviewer 2 (first draft, rewrite) + rewrite 1 = 5 model calls at most. */
const CALL_CAPS: Readonly<Record<Role, number>> = { briefer: 1, retry: 1, reviewer: 2, rewrite: 1 };
/** Only these validator codes are format slips that a retry with the validator's own feedback can fix: length/count overruns (S2/S3) and an unknown that words "no automatic review" as "review not finished" (S17). */
const RETRIABLE_CODES: ReadonlySet<string> = new Set(['S2', 'S3', 'S17']);

type ModelCall =
  | { readonly kind: 'payload'; readonly payload: unknown }
  | { readonly kind: 'unusable'; readonly detail: string }
  | { readonly kind: 'run_failed'; readonly handle: RunHandle };

interface PipelineState {
  readonly calls: { briefer: number; retry: number; reviewer: number; rewrite: number };
  content?: OwnerBriefArtifactContent;
}

function bounded(text: string): string {
  return text.length > DETAIL_LIMIT ? `${text.slice(0, DETAIL_LIMIT)}…` : text;
}

function templatedBrief(context: OwnerBriefContext): OB.OwnerBriefV1 {
  return OB.buildTemplatedBrief(context.principle, { principles: context.principles }, GLOSSARY);
}

function issueSummary(issues: readonly OB.ValidationIssue[]): string {
  return bounded(issues.map((issue) => `${issue.code}@${issue.path}: ${issue.message}`).join('; '));
}

export class OwnerBriefRunner extends BasePeerRunner<OwnerBriefContext, OwnerBriefArtifactContent> {
  private readonly subjectReader: OwnerBriefSubjectReader;
  private readonly states = new Map<string, PipelineState>();

  constructor(deps: OwnerBriefRunnerDeps, options: PeerRunnerOptions) {
    super(deps, options, {
      runnerName: 'owner_brief',
      expectedTaskKind: 'owner_brief',
      defaultAgentId: 'owner_brief',
      resultRefPrefix: 'owner_brief',
    });
    this.subjectReader = deps.subjectReader;
  }

  // eslint-disable-next-line @typescript-eslint/class-methods-use-this
  get permanentErrorCategories(): ReadonlySet<PDErrorCategory> {
    return new Set<PDErrorCategory>(['storage_unavailable', 'workspace_invalid', 'capability_missing', 'cancelled', 'input_invalid']);
  }

  async buildContext(taskId: string): Promise<OwnerBriefContext> {
    const task = await this.stateManager.getTask(taskId);
    if (!task) throw new PDRuntimeError('input_invalid', `Task ${taskId} not found`);
    const piTask = hydratePITaskRecord(task);
    if (piTask === null || piTask.taskKind !== 'owner_brief') {
      throw new PDRuntimeError('input_invalid', `owner_brief task ${taskId} metadata is malformed`, { reasonCode: 'owner_brief_metadata_invalid' });
    }
    const refs = piTask.inputArtifactRefs.filter((ref) => ref.artifactType === OWNER_BRIEF_SUBJECT_REF_TYPE);
    const [onlyRef] = refs;
    if (refs.length !== 1 || piTask.inputArtifactRefs.length !== 1 || onlyRef === undefined) {
      throw new PDRuntimeError('input_invalid', `owner_brief task ${taskId} must reference exactly one approval subject`, { reasonCode: 'owner_brief_subject_ref_invalid' });
    }
    let rows: BriefSubjectRows | null;
    try {
      rows = await this.subjectReader.read(onlyRef.ref);
    } catch (error) {
      throw new PDRuntimeError('input_invalid', `owner_brief_subject_unreadable: ${error instanceof Error ? error.message : String(error)}`, { reasonCode: 'owner_brief_subject_unreadable' });
    }
    if (rows === null || rows.approvalId !== onlyRef.ref) {
      throw new PDRuntimeError('input_invalid', `approval subject ${onlyRef.ref} was not found`, { reasonCode: 'owner_brief_subject_not_found' });
    }
    const assembled = assembleOwnerBriefInput(rows, GLOSSARY);
    if (!assembled.ok) {
      throw new PDRuntimeError('input_invalid', `owner brief cannot be generated: ${assembled.reason}: ${assembled.detail}`, { reasonCode: `owner_brief_${assembled.reason}` });
    }
    const briefInput = OB.buildBrieferInput(assembled.principle, assembled.context);
    const contextHash = createHash('sha256').update(JSON.stringify({
      subject: assembled.subject, briefInput,
    })).digest('hex');
    return {
      contextHash,
      evidenceSourceRefs: rows.evidenceSourceRefs ?? [],
      subject: assembled.subject,
      principle: assembled.principle,
      principles: assembled.context.principles,
      briefInput,
      inputNotes: assembled.notes,
    };
  }

  // eslint-disable-next-line @typescript-eslint/class-methods-use-this
  protected override getInvocationInputPayload(context: OwnerBriefContext): string {
    return JSON.stringify({ digest: context.contextHash });
  }

  async invokeRuntime(taskId: string, context: OwnerBriefContext): Promise<RunHandle> {
    const state: PipelineState = { calls: { briefer: 0, retry: 0, reviewer: 0, rewrite: 0 } };
    this.states.set(taskId, state);
    const { briefInput } = context;
    const briefPayload = JSON.stringify(OB.toModelInput(briefInput), null, 2);
    const brieferPrompt = OB.renderPrompt(BRIEFER_SYSTEM_PROMPT, GLOSSARY);

    const fallbackAfterReview = (f: { readonly code: OwnerBriefFallbackCode; readonly detail: string; readonly verdict: ReviewVerdict | null; readonly rewriteVerdict: ReviewVerdict | null }): RunHandle =>
      this.finish({ taskId, context, state, brief: templatedBrief(context), fallback: { code: f.code, detail: f.detail }, verdict: f.verdict, rewriteVerdict: f.rewriteVerdict, rewritten: false });
    const fallback = (code: OwnerBriefFallbackCode, detail: string, verdict: ReviewVerdict | null): RunHandle =>
      fallbackAfterReview({ code, detail, verdict, rewriteVerdict: null });

    // 0. no event text -> the lead would have no evidence to be checked against: do not ask a model at all
    // (blank, or nothing a person could read: whitespace and punctuation only)
    if (!/[\p{L}\p{N}]/u.test(context.principle.incident) || briefInput.evidence.length === 0) {
      return fallback('incident_empty', 'the approval subject has no incident text (no diagnosis summary)', null);
    }

    // 1. briefer
    const first = await this.callModel(taskId, state, { role: 'briefer', systemPrompt: brieferPrompt, inputPayload: briefPayload, schemaRef: OWNER_BRIEF_OUTPUT_SCHEMA_REF });
    if (first.kind === 'run_failed') return first.handle;
    if (first.kind === 'unusable') return fallback('briefer_output_unusable', first.detail, null);
    let draftPayload = first.payload;
    let draft = OB.validateBriefOutput(draftPayload, briefInput, GLOSSARY);

    // 1b. length/count overruns and the S17 wording slip only (S2/S3/S17): one retry whose prompt carries the validator's own messages, nothing from the model's answer.
    // Anything else (anchors, prohibited words, mustKeep, ...) is not a formatting slip and goes straight to the templated brief.
    if (!draft.ok) {
      if (!draft.errors.every((issue) => RETRIABLE_CODES.has(issue.code))) return fallback('briefer_validation_failed', issueSummary(draft.errors), null);
      this.emitEvent('retry_requested', taskId, { codes: [...new Set(draft.errors.map((issue) => issue.code))], errorCount: draft.errors.length });
      const retry = await this.callModel(taskId, state, { role: 'retry', systemPrompt: brieferPrompt + OB.renderRetryFeedback(draft.errors), inputPayload: briefPayload, schemaRef: OWNER_BRIEF_OUTPUT_SCHEMA_REF });
      if (retry.kind === 'run_failed') return retry.handle;
      if (retry.kind === 'unusable') return fallback('briefer_output_unusable', retry.detail, null);
      const retried = OB.validateBriefOutput(retry.payload, briefInput, GLOSSARY);
      if (!retried.ok) return fallback('briefer_validation_failed', issueSummary(retried.errors), null);
      draftPayload = retry.payload;
      draft = retried;
    }

    // 2. reviewer
    const model = OB.toModelInput(briefInput);
    const reviewPayloadFor = (briefOutput: unknown, warnings: readonly OB.ValidationIssue[]): string => JSON.stringify({
      brief: briefOutput,
      source: {
        statement: model.principle.statement,
        expectedBehavior: model.principle.expectedBehavior,
        evidence: model.evidence,
        risks: model.risks,
        facts: model.facts,
        related: model.related,
      },
      validatorWarnings: warnings,
    }, null, 2);
    const review = await this.callModel(taskId, state, { role: 'reviewer', systemPrompt: BRIEF_REVIEWER_SYSTEM_PROMPT, inputPayload: reviewPayloadFor(draftPayload, draft.warnings), schemaRef: BRIEF_REVIEW_OUTPUT_SCHEMA_REF });
    if (review.kind === 'run_failed') return review.handle;
    if (review.kind === 'unusable') return fallback('reviewer_output_unusable', review.detail, null);
    const verdict = validateReviewOutput(review.payload);
    if (!verdict.ok) return fallback('reviewer_output_invalid', issueSummary(verdict.errors), null);
    if (verdict.review.verdict === 'pass') return this.finish({ taskId, context, state, brief: draft.brief, fallback: null, verdict: 'pass', rewriteVerdict: null, rewritten: false });
    if (verdict.review.verdict === 'reject_to_template') return fallback('reviewer_rejected', bounded(verdict.review.checks.filter((c) => !c.pass).map((c) => c.id).join(', ')), 'reject_to_template');

    // 3. single rewrite round
    this.emitEvent('rewrite_requested', taskId, { changeCount: verdict.review.requiredChanges.length });
    const rewrite = await this.callModel(taskId, state, {
      role: 'rewrite',
      systemPrompt: brieferPrompt,
      inputPayload: JSON.stringify({ ...OB.toModelInput(briefInput), revisionFeedback: renderReviewFeedback(verdict.review.requiredChanges, draftPayload, verdict.review.checks.filter((check) => !check.pass).map((check) => check.id)) }),
      schemaRef: OWNER_BRIEF_OUTPUT_SCHEMA_REF,
    });
    if (rewrite.kind === 'run_failed') return rewrite.handle;
    if (rewrite.kind === 'unusable') return fallback('rewrite_output_unusable', rewrite.detail, 'revise');
    const rewriteResult = OB.validateBriefOutput(rewrite.payload, briefInput, GLOSSARY);
    if (!rewriteResult.ok) return fallback('rewrite_validation_failed', issueSummary(rewriteResult.errors), 'revise');

    // 4. the rewrite is shown only if the reviewer passes it as well (same input shape as the first review)
    const second = await this.callModel(taskId, state, { role: 'reviewer', systemPrompt: BRIEF_REVIEWER_SYSTEM_PROMPT, inputPayload: reviewPayloadFor(rewrite.payload, rewriteResult.warnings), schemaRef: BRIEF_REVIEW_OUTPUT_SCHEMA_REF });
    if (second.kind === 'run_failed') return second.handle;
    if (second.kind === 'unusable') return fallback('rewrite_review_failed', `second review output unusable: ${second.detail}`, 'revise');
    const secondVerdict = validateReviewOutput(second.payload);
    if (!secondVerdict.ok) return fallback('rewrite_review_failed', `second review output invalid: ${issueSummary(secondVerdict.errors)}`, 'revise');
    if (secondVerdict.review.verdict !== 'pass') {
      const failed = secondVerdict.review.checks.filter((c) => !c.pass).map((c) => c.id).join(', ');
      return fallbackAfterReview({ code: 'rewrite_review_failed', detail: bounded(`second review verdict ${secondVerdict.review.verdict}: ${failed}`), verdict: 'revise', rewriteVerdict: secondVerdict.review.verdict });
    }
    return this.finish({ taskId, context, state, brief: rewriteResult.brief, fallback: null, verdict: 'revise', rewriteVerdict: 'pass', rewritten: true });
  }

  async validateOutput(output: unknown, taskId: string, context: OwnerBriefContext): Promise<PeerRunnerValidationResult> {
    const expected = this.states.get(taskId)?.content;
    const errors: string[] = [];
    if (expected === undefined) {
      errors.push('owner_brief pipeline produced no result for this task');
    } else if (JSON.stringify(output) !== JSON.stringify(expected)) {
      errors.push('owner_brief output does not match the assembled pipeline result');
    } else {
      // `output` is now proven identical to the locally assembled, typed result: check that one.
      const { brief, generation } = expected;
      if (JSON.stringify(brief.derivedFrom) !== JSON.stringify(context.briefInput.derivedFrom)) errors.push('brief.derivedFrom does not match the task inputs');
      if (generation.origin !== brief.origin) errors.push('generation.origin disagrees with brief.origin');
      if (brief.origin === 'templated' && !OB.validateTemplated(brief).ok) errors.push('templated brief failed validateTemplated');
    }
    return errors.length === 0 ? { valid: true, errors: [] } : { valid: false, errors, errorCategory: 'output_invalid' };
  }
  // eslint-disable-next-line @typescript-eslint/max-params
  async succeedTask(
    taskId: string,
    runId: string,
    output: OwnerBriefArtifactContent,
    task: TaskRecord,
    contextHash: string,
  ): Promise<OwnerBriefRunnerResult> {
    try {
      this.subjectReader.assertCurrent?.(taskId);
      await this.stateManager.updateRunOutput(runId, JSON.stringify({ digest: contextHash, origin: output.brief.origin }));
    } catch (updateErr) {
      this.emitEvent('update_output_failed', taskId, { runId, errorMessage: updateErr instanceof Error ? updateErr.message : String(updateErr) });
      throw updateErr;
    }
    const artifactId = `pi-art-${taskId}-${runId}`;
    const now = new Date().toISOString();
    const resultRef = `${this.config.resultRefPrefix}://${runId}`;
    try {
      this.subjectReader.assertCurrent?.(taskId);
      await this.stateManager.commitPIArtifactAndFinalize({
        fence: this.requireLeaseFence(),
        runId,
        resultRef,
        artifact: {
          artifactId,
          artifactKind: 'owner_brief',
          sourceTaskId: taskId,
          // Deliberately unlinked. The brief is a presentation cache of ONE
          // approval subject, not a stage of the principle's formation: a lineage
          // edge to the subject artifact makes every lineage-closure reader treat
          // it as principle lineage (the Console governance projection then
          // reports weak lineage confidence and malformed task metadata).
          // Revocation locates the brief by content instead: `subject` and
          // `evidenceSourceRefs` below drive source-revocation-sweep.
          lineageArtifactIds: [],
          validationStatus: 'validated',
          contentJson: JSON.stringify(output),
          createdAt: now,
          updatedAt: now,
        },
      });
    } catch (artifactErr) {
      this.emitEvent('artifact_write_failed', taskId, { runId, errorMessage: artifactErr instanceof Error ? artifactErr.message : String(artifactErr) });
      if (artifactErr instanceof PDRuntimeError && artifactErr.category === 'lease_conflict') {
        return {
          status: 'failed',
          taskId,
          runId,
          errorCategory: 'lease_conflict',
          failureReason: `Lease lost during atomic brief commit; stale artifact and success writes were rolled back: ${artifactErr.message}`,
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
    this.states.delete(taskId);
    this.emitEvent('task_succeeded', taskId, { attemptCount: task.attemptCount, resultRef });
    return { status: 'succeeded', taskId, runId, artifactId, resultRef, contextHash, output, attemptCount: task.attemptCount };
  }

  /**
   * The output is assembled locally from validated parts, never echoed by a model:
   * the base default would stamp a stray generatedAt onto it, so keep it untouched.
   */
  // eslint-disable-next-line @typescript-eslint/class-methods-use-this
  protected override postFetchTransform(): void {
    // intentionally empty
  }

  protected override async pollUntilTerminal(runHandle: RunHandle): Promise<RunStatus> {
    if (runHandle.runId.startsWith(LOCAL_RUN_PREFIX)) return { runId: runHandle.runId, status: 'succeeded' };
    return super.pollUntilTerminal(runHandle);
  }

  protected override async fetchAndParseOutput(runId: string, taskId: string): Promise<unknown> {
    if (!runId.startsWith(LOCAL_RUN_PREFIX)) return super.fetchAndParseOutput(runId, taskId);
    const content = this.states.get(taskId)?.content;
    if (content === undefined) throw new PDRuntimeError('output_invalid', `owner_brief pipeline result missing for ${taskId}`);
    return structuredClone(content);
  }

  /**
   * One model call under the stage's call budget. A schema miss reported by the
   * adapter (`output_invalid`) is "unusable output" and degrades; everything
   * else (timeouts, transport, failed runs) is left to the base retry machinery.
   */
  private async callModel(
    taskId: string,
    state: PipelineState,
    call: { readonly role: Role; readonly systemPrompt: string; readonly inputPayload: string; readonly schemaRef: string },
  ): Promise<ModelCall> {
    if (state.calls[call.role] >= CALL_CAPS[call.role]) {
      throw new PDRuntimeError('input_invalid', `owner_brief call budget exceeded for ${call.role}`, { reasonCode: 'owner_brief_call_budget_exceeded' });
    }
    state.calls[call.role] += 1;
    this.assertParentBudget(`before owner_brief ${call.role} call`);
    this.subjectReader.assertCurrent?.(taskId);
    const input: StartRunInput = {
      agentSpec: { agentId: this.resolvedOptions.agentId, schemaVersion: RUNTIME_CONTRACT_SCHEMA_VERSION },
      taskRef: { taskId },
      inputPayload: call.inputPayload,
      contextItems: [],
      outputSchemaRef: call.schemaRef,
      timeoutMs: this.resolvedOptions.timeoutMs,
      systemPrompt: call.systemPrompt,
    };
    let handle: RunHandle;
    try {
      handle = await this.runtimeAdapter.startRun(input);
    } catch (error) {
      if (error instanceof PDRuntimeError && error.category === 'output_invalid') return { kind: 'unusable', detail: bounded(error.message) };
      throw error;
    }
    const status = await this.pollUntilTerminal(handle);
    if (status.status !== 'succeeded') return { kind: 'run_failed', handle };
    try {
      return { kind: 'payload', payload: await this.fetchAndParseOutput(handle.runId, taskId) };
    } catch (error) {
      if (error instanceof PDRuntimeError && error.category === 'output_invalid') return { kind: 'unusable', detail: bounded(error.message) };
      throw error;
    }
  }

  private finish(result: {
    readonly taskId: string;
    readonly context: OwnerBriefContext;
    readonly state: PipelineState;
    readonly brief: OB.OwnerBriefV1;
    readonly fallback: { readonly code: OwnerBriefFallbackCode; readonly detail: string } | null;
    readonly verdict: ReviewVerdict | null;
    readonly rewriteVerdict: ReviewVerdict | null;
    readonly rewritten: boolean;
  }): RunHandle {
    const { taskId, context, state } = result;
    if (result.fallback !== null) {
      this.emitEvent('templated_fallback', taskId, { reasonCode: result.fallback.code, detail: result.fallback.detail, nextAction: nextActionFor(result.fallback.code) });
    }
    state.content = {
      schemaVersion: 1,
      kind: 'owner_brief',
      subject: context.subject,
      evidenceSourceRefs: context.evidenceSourceRefs ?? [],
      brief: result.brief,
      generation: {
        origin: result.brief.origin,
        promptContractVersion: OB.BRIEFER_CONTRACT_VERSION,
        calls: { ...state.calls },
        retried: state.calls.retry > 0,
        reviewVerdict: result.verdict,
        rewriteReviewVerdict: result.rewriteVerdict,
        rewritten: result.rewritten,
        fallback: result.fallback === null ? null : { ...result.fallback, nextAction: nextActionFor(result.fallback.code) },
        inputNotes: context.inputNotes,
      },
    };
    return { runId: `${LOCAL_RUN_PREFIX}${taskId}`, runtimeKind: this.runtimeAdapter.kind(), startedAt: new Date().toISOString() };
  }
}