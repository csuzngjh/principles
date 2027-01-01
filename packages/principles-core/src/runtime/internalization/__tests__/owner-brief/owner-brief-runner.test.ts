/**
 * OwnerBriefRunner (S6) with a fake adapter: complete paths, degradation rules,
 * call budget and artifact contract. No real model, no scan, no Console.
 */
import { describe, expect, it, vi } from 'vitest';
import { OwnerBriefRunner, type OwnerBriefArtifactContent, type OwnerBriefSubjectReader } from '../../owner-brief-runner.js';
import { MemoryPIArtifactStore } from '../../pi-artifact-store.js';
import { createPITaskDiagnosticJson } from '../../pitask-metadata.js';
import { TestDoubleRuntimeAdapter } from '../../../adapter/test-double-runtime-adapter.js';
import { PDRuntimeError } from '../../../error-categories.js';
import { installFencedLeaseMock } from '../../../__tests__/fixtures/fenced-state-manager.js';
import type { RuntimeStateManager } from '../../../store/runtime-state-manager.js';
import type { RunStatus, StartRunInput } from '../../../runtime-protocol.js';
import type { TaskRecord } from '../../../task-status.js';
import * as OB from '../../owner-brief/ownerbrief.js';
import { BRIEFER_SYSTEM_PROMPT, BRIEF_REVIEWER_SYSTEM_PROMPT } from '../../owner-brief/prompts.js';
import { renderReviewFeedback } from '../../owner-brief/brief-review.js';
import { assembleOwnerBriefInput, type BriefSubjectRows } from '../../owner-brief/owner-brief-input.js';
import { G, goodOutput, promptRows, reviewAnswer, ruleRows } from './brief-test-helpers.js';

const TASK_ID = 'owner-brief-task-001';
const CHANGE = { field: 'points[0]', problem: '与原文不符', suggestion: '改成原文的说法' };

type Reply = unknown | ((input: StartRunInput) => unknown);

interface Script {
  /** Replies for the briefer calls in order (first = briefer, second = rewrite). */
  briefer?: Reply[];
  reviewer?: Reply[];
  /** Throw this from startRun for the n-th model call (1-based). */
  throwOnCall?: Record<number, Error>;
  /** Make the n-th run end with this non-succeeded status. */
  statusOnCall?: Record<number, RunStatus['status']>;
}

function task(channel: string, approvalId: string): TaskRecord {
  return {
    taskId: TASK_ID,
    taskKind: 'owner_brief',
    status: 'pending',
    attemptCount: 0,
    maxAttempts: 3,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    diagnosticJson: createPITaskDiagnosticJson({
      dependencyTaskIds: [],
      channel: channel as 'prompt',
      timeoutMs: 300000,
      inputArtifactRefs: [{ artifactType: 'approval_subject', ref: approvalId }],
      outputArtifactRefs: [],
    }),
  };
}

function makeRunner(opts: { rows?: BriefSubjectRows | null; script?: Script; shouldRetry?: boolean; readerThrows?: boolean } = {}) {
  const rows = opts.rows === undefined ? promptRows() : opts.rows;
  const script = opts.script ?? {};
  const current = task(rows?.channel ?? 'prompt', rows?.approvalId ?? 'approval-prompt-1');
  const artifactStore = new MemoryPIArtifactStore();
  const starts: StartRunInput[] = [];
  const payloads = new Map<string, unknown>();
  const statuses = new Map<string, RunStatus['status']>();
  const sequences = { briefer: [...(script.briefer ?? [])], reviewer: [...(script.reviewer ?? [])] };
  const adapter = new TestDoubleRuntimeAdapter({
    onStartRun: (input) => {
      starts.push(input);
      const n = starts.length;
      const thrown = script.throwOnCall?.[n];
      if (thrown) throw thrown;
      const role = input.outputSchemaRef === 'brief-review-output' ? 'reviewer' : 'briefer';
      if (sequences[role].length === 0) throw new Error(`unscripted ${role} call #${n}`);
      const reply = sequences[role].shift();
      const runId = `run-${n}`;
      payloads.set(runId, typeof reply === 'function' ? (reply as (i: StartRunInput) => unknown)(input) : reply);
      const forced = script.statusOnCall?.[n];
      if (forced) statuses.set(runId, forced);
      return { runId, runtimeKind: 'test-double', startedAt: new Date().toISOString() };
    },
    onPollRun: (runId) => ({ runId, status: statuses.get(runId) ?? 'succeeded' }),
    onFetchOutput: (runId) => ({ runId, payload: payloads.get(runId) }),
  });
  const manager = installFencedLeaseMock({
    acquireLease: vi.fn().mockResolvedValue(current),
    getTask: vi.fn().mockImplementation((id: string) => Promise.resolve(id === TASK_ID ? current : null)),
    getValidRunsByTaskTolerant: vi.fn().mockResolvedValue({ runs: [], degradedRuns: [] }),
    updateRunOutput: vi.fn().mockResolvedValue(undefined),
    markTaskSucceeded: vi.fn().mockResolvedValue(undefined),
    markTaskFailed: vi.fn().mockResolvedValue(undefined),
    markTaskRetryWait: vi.fn().mockResolvedValue(undefined),
    markTaskNeedsHumanReview: vi.fn().mockResolvedValue(undefined),
    getRetryPolicy: vi.fn().mockReturnValue({ shouldRetry: () => opts.shouldRetry ?? false }),
  }) as unknown as RuntimeStateManager;
  const updateRun = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(manager, 'runStore', { value: { updateRun } });
  Object.defineProperty(manager, 'commitPIArtifactAndFinalize', {
    value: vi.fn().mockImplementation(async (input: {
      readonly resultRef: string;
      readonly artifact: Parameters<MemoryPIArtifactStore['upsertArtifact']>[0];
    }) => {
      const artifact = await artifactStore.upsertArtifact(input.artifact);
      return { artifact, task: { ...current, status: 'succeeded', resultRef: input.resultRef }, resultRef: input.resultRef };
    }),
  });
  const reader: OwnerBriefSubjectReader = {
    read: vi.fn().mockImplementation(() => (opts.readerThrows ? Promise.reject(new Error('db gone')) : Promise.resolve(rows))),
  };
  const emitTelemetry = vi.fn();
  const runner = new OwnerBriefRunner(
    { stateManager: manager, runtimeAdapter: adapter, eventEmitter: { emitTelemetry }, artifactStore, subjectReader: reader },
    { owner: 'test', runtimeKind: 'test-double', pollIntervalMs: 1, timeoutMs: 1000 },
  );
  const events = (name: string): { payload?: Record<string, unknown> }[] =>
    emitTelemetry.mock.calls.map((c) => c[0] as { eventType: string; payload?: Record<string, unknown> }).filter((e) => e.eventType === name);
  return { runner, artifactStore, starts, manager, reader, events, rows, updateRun };
}

async function storedContent(store: MemoryPIArtifactStore): Promise<{ record: Awaited<ReturnType<MemoryPIArtifactStore['listBySourceTaskId']>>[number]; content: OwnerBriefArtifactContent }> {
  const [record] = await store.listBySourceTaskId(TASK_ID);
  if (!record) throw new Error('no artifact written');
  return { record, content: JSON.parse(record.contentJson) as OwnerBriefArtifactContent };
}

function inputFor(rows: BriefSubjectRows): OB.BrieferInput {
  const assembled = assembleOwnerBriefInput(rows, G);
  if (!assembled.ok) throw new Error('fixture not assemblable');
  return OB.buildBrieferInput(assembled.principle, assembled.context);
}

const goodFor = (rows: BriefSubjectRows, over: Parameters<typeof goodOutput>[1] = {}) => goodOutput(inputFor(rows), over);

describe('happy path: briefer passes validation, reviewer passes', () => {
  it('succeeds with a generated brief and writes one owner_brief artifact', async () => {
    const rows = promptRows();
    const { runner, artifactStore, starts } = makeRunner({ rows, script: { briefer: [goodFor(rows)], reviewer: [reviewAnswer('pass')] } });
    const result = await runner.run(TASK_ID);
    expect(result.status).toBe('succeeded');
    expect(starts.map((s) => s.outputSchemaRef)).toEqual(['owner-brief-output', 'brief-review-output']);
    const { record, content } = await storedContent(artifactStore);
    expect(record.artifactKind).toBe('owner_brief');
    expect(record.validationStatus).toBe('validated');
    expect(record.sourcePrincipleId).toBeUndefined();
    expect(record.sourceRuleId).toBeUndefined();
    // Unlinked on purpose: the approval subject is bound inside the content, so
    // no lineage-closure reader (Console governance projection) claims the brief.
    expect(record.lineageArtifactIds).toEqual([]);
    expect(record.contentJson).toContain(content.subject.artifactId);
    expect(record.sourceTaskId).toBe(TASK_ID);
    expect(content.subject).toEqual({ approvalId: 'approval-prompt-1', artifactId: 'artifact-prompt-1', channel: 'prompt', principleId: 'principle-self' });
    expect(content.brief.origin).toBe('generated');
    expect(content.generation).toMatchObject({ origin: 'generated', reviewVerdict: 'pass', fallback: null, rewritten: false, calls: { briefer: 1, reviewer: 1, rewrite: 0 } });
    expect(content.generation.promptContractVersion).toBe(OB.BRIEFER_CONTRACT_VERSION);
  });

  it('stores derivedFrom, computed from the same rows by the shared input function', async () => {
    const rows = promptRows();
    const { runner, artifactStore } = makeRunner({ rows, script: { briefer: [goodFor(rows)], reviewer: [reviewAnswer('pass')] } });
    await runner.run(TASK_ID);
    const { content } = await storedContent(artifactStore);
    expect(content.brief.derivedFrom).toEqual(inputFor(rows).derivedFrom);
  });

  it('keeps only the digest in runs so revocation can erase the single derived copy', async () => {
    const rows = promptRows();
    const { runner, starts, updateRun } = makeRunner({ rows, script: { briefer: [goodFor(rows)], reviewer: [reviewAnswer('pass')] } });
    await runner.run(TASK_ID);
    expect(starts[0]?.inputPayload).toContain("principle");
    expect(updateRun).toHaveBeenCalledWith(expect.any(String), { inputPayload: expect.stringMatching(/^\{"digest":"[a-f0-9]{64}"\}$/) }, { taskId: TASK_ID, owner: 'test', leaseGeneration: 1 });
  });

  it('sends the prompts verbatim and a payload without system-internal fields', async () => {
    const rows = promptRows();
    const { runner, starts } = makeRunner({ rows, script: { briefer: [goodFor(rows)], reviewer: [reviewAnswer('pass')] } });
    await runner.run(TASK_ID);
    const [first, second] = starts;
    expect(first?.systemPrompt).toBe(OB.renderPrompt(BRIEFER_SYSTEM_PROMPT, G));
    expect(second?.systemPrompt).toBe(BRIEF_REVIEWER_SYSTEM_PROMPT);
    expect(first?.timeoutMs).toBe(1000);
    const briefPayload = JSON.parse(String(first?.inputPayload)) as Record<string, unknown>;
    for (const internal of ['derivedFrom', '_relatedIds', 'rulePolicy', 'inputIssues']) expect(Object.hasOwn(briefPayload, internal)).toBe(false);
    expect(briefPayload.promptContractVersion).toBe(OB.BRIEFER_CONTRACT_VERSION);
    const reviewPayload = JSON.parse(String(second?.inputPayload)) as Record<string, unknown>;
    expect(Object.keys(reviewPayload).sort()).toEqual(['brief', 'source', 'validatorWarnings']);
  });
});

describe('reviewer asks for changes: one rewrite round', () => {
  it('rewrites once and accepts the rewrite when it validates', async () => {
    const rows = promptRows();
    const first = goodFor(rows);
    const second = goodFor(rows, { claim: '改配置文件前先备份;备份不成功就先停下来告诉您。' });
    const { runner, artifactStore, starts, events } = makeRunner({
      rows,
      script: { briefer: [first, second], reviewer: [reviewAnswer('revise', ['readable'], [CHANGE]), reviewAnswer('pass')] },
    });
    const result = await runner.run(TASK_ID);
    expect(result.status).toBe('succeeded');
    expect(starts.map((s) => s.outputSchemaRef)).toEqual(['owner-brief-output', 'brief-review-output', 'owner-brief-output', 'brief-review-output']);
    const rewritePrompt = String(starts[2]?.systemPrompt);
    expect(rewritePrompt.startsWith(OB.renderPrompt(BRIEFER_SYSTEM_PROMPT, G))).toBe(true);
    expect(rewritePrompt).toBe(OB.renderPrompt(BRIEFER_SYSTEM_PROMPT, G));
    expect(JSON.parse(String(starts[2]?.inputPayload))).toMatchObject({revisionFeedback:renderReviewFeedback([CHANGE],first,['readable'])});
    const { content } = await storedContent(artifactStore);
    expect(content.brief.origin).toBe('generated');
    expect(content.brief.claim).toBe('改配置文件前先备份;备份不成功就先停下来告诉您。');
    expect(content.generation).toMatchObject({ reviewVerdict: 'revise', fallback: null, rewritten: true, calls: { briefer: 1, reviewer: 2, rewrite: 1 } });
    expect(events('owner_brief_rewrite_requested')).toHaveLength(1);
    expect(events('owner_brief_templated_fallback')).toHaveLength(0);
  });

  it('degrades to templated when the rewrite does not validate (task still succeeds)', async () => {
    const rows = promptRows();
    const { runner, artifactStore, starts, events } = makeRunner({
      rows,
      script: { briefer: [goodFor(rows), goodFor(rows, { claim: '' })], reviewer: [reviewAnswer('revise', ['readable'], [CHANGE])] },
    });
    const result = await runner.run(TASK_ID);
    expect(result.status).toBe('succeeded');
    expect(starts).toHaveLength(3);
    const { content } = await storedContent(artifactStore);
    expect(content.brief.origin).toBe('templated');
    expect(content.generation.fallback?.code).toBe('rewrite_validation_failed');
    expect(content.generation.calls).toEqual({ briefer: 1, retry: 0, reviewer: 1, rewrite: 1 });
    // a rewrite was attempted but the brief that is shown is the templated one, not a rewritten one
    expect(content.generation.rewritten).toBe(false);
    expect(events('owner_brief_templated_fallback')).toHaveLength(1);
  });

  it('never loops: a reviewer that always says revise still costs at most 5 model calls (4 here: the second revise ends it)', async () => {
    const rows = promptRows();
    const revise = reviewAnswer('revise', ['readable'], [CHANGE]);
    const { runner, starts } = makeRunner({
      rows,
      script: {
        briefer: [goodFor(rows), goodFor(rows, { claim: '改配置文件前先备份;备份不成功就先停下来告诉您。' }), goodFor(rows)],
        reviewer: [revise, revise, revise],
      },
    });
    await runner.run(TASK_ID);
    expect(starts.length).toBeLessThanOrEqual(5);
  });
});

describe('degradation to the templated brief (validation failures never retry the model)', () => {
  it('reviewer rejects -> templated, no rewrite', async () => {
    const rows = promptRows();
    const { runner, artifactStore, starts } = makeRunner({ rows, script: { briefer: [goodFor(rows)], reviewer: [reviewAnswer('reject_to_template', ['claim_faithful'])] } });
    expect((await runner.run(TASK_ID)).status).toBe('succeeded');
    expect(starts).toHaveLength(2);
    const { content } = await storedContent(artifactStore);
    expect(content.brief.origin).toBe('templated');
    expect(content.generation).toMatchObject({ reviewVerdict: 'reject_to_template', fallback: { code: 'reviewer_rejected' } });
  });

  it('briefer answer fails validateBriefOutput -> templated after ONE call (no retry, no reviewer)', async () => {
    const rows = promptRows();
    const { runner, artifactStore, starts } = makeRunner({ rows, script: { briefer: [goodFor(rows, { claim: '' })] } });
    expect((await runner.run(TASK_ID)).status).toBe('succeeded');
    expect(starts).toHaveLength(1);
    const { content } = await storedContent(artifactStore);
    expect(content.brief.origin).toBe('templated');
    expect(content.generation.fallback?.code).toBe('briefer_validation_failed');
    expect(content.generation.fallback?.detail).toContain('S1');
    expect(content.generation.calls).toEqual({ briefer: 1, retry: 0, reviewer: 0, rewrite: 0 });
  });

  it('adapter reports an output_invalid schema miss (repair is off) -> templated, one call', async () => {
    const rows = promptRows();
    const { runner, artifactStore, starts } = makeRunner({ rows, script: { throwOnCall: { 1: new PDRuntimeError('output_invalid', 'schema miss') } } });
    expect((await runner.run(TASK_ID)).status).toBe('succeeded');
    expect(starts).toHaveLength(1);
    const { content } = await storedContent(artifactStore);
    expect(content.generation.fallback?.code).toBe('briefer_output_unusable');
  });

  it('reviewer answer fails its guard -> templated (an unverifiable brief is not shown as generated)', async () => {
    const rows = promptRows();
    const { runner, artifactStore } = makeRunner({ rows, script: { briefer: [goodFor(rows)], reviewer: [{ checks: [], verdict: 'pass', requiredChanges: [] }] } });
    expect((await runner.run(TASK_ID)).status).toBe('succeeded');
    const { content } = await storedContent(artifactStore);
    expect(content.brief.origin).toBe('templated');
    expect(content.generation.fallback?.code).toBe('reviewer_output_invalid');
  });

  it('reviewer says pass while a safety check is false -> templated', async () => {
    const rows = promptRows();
    const inconsistent = { ...reviewAnswer('pass'), checks: (reviewAnswer('pass', ['effect_consistent']) as { checks: unknown }).checks };
    const { runner, artifactStore } = makeRunner({ rows, script: { briefer: [goodFor(rows)], reviewer: [inconsistent] } });
    await runner.run(TASK_ID);
    const { content } = await storedContent(artifactStore);
    expect(content.generation.fallback?.code).toBe('reviewer_output_invalid');
  });

  it('the templated brief is the deterministic one from the module and passes validateTemplated', async () => {
    const rows = promptRows();
    const { runner, artifactStore } = makeRunner({ rows, script: { briefer: [goodFor(rows, { claim: '' })] } });
    await runner.run(TASK_ID);
    const { content } = await storedContent(artifactStore);
    const assembled = assembleOwnerBriefInput(rows, G);
    if (!assembled.ok) throw new Error('fixture');
    expect(content.brief).toEqual(OB.buildTemplatedBrief(assembled.principle, { principles: assembled.context.principles }, G));
    expect(OB.validateTemplated(content.brief).ok).toBe(true);
    expect(content.brief.derivedFrom).toEqual(inputFor(rows).derivedFrom);
  });

  it('fallback is observable: structured reason + nextAction in the artifact and in the telemetry event (rc-9)', async () => {
    const rows = promptRows();
    const { runner, events, artifactStore } = makeRunner({ rows, script: { briefer: [goodFor(rows, { claim: '' })] } });
    await runner.run(TASK_ID);
    const [event] = events('owner_brief_templated_fallback');
    expect(event?.payload).toMatchObject({ reasonCode: 'briefer_validation_failed' });
    expect(typeof event?.payload?.nextAction).toBe('string');
    expect(String(event?.payload?.nextAction).length).toBeGreaterThan(10);
    const { content } = await storedContent(artifactStore);
    expect(content.generation.fallback?.nextAction).toBe(event?.payload?.nextAction);
  });
});

describe('empty incident: no model call, templated brief (the lead would have no evidence)', () => {
  it.each([
    ['no diagnosis summary at all', null],
    ['empty string', ''],
    ['spaces only', '   '],
    ['blank lines only', '\n\n'],
    ['mixed whitespace and blank lines', '\n \t \n\n  '],
    ['sentence punctuation only (no sentence to cite)', '。。。 !'],
  ])('%s', async (_name, diagnosisSummary) => {
    const rows = promptRows({ diagnosisSummary });
    const { runner, artifactStore, starts, events } = makeRunner({ rows });
    const result = await runner.run(TASK_ID);
    expect(result.status).toBe('succeeded');
    expect(starts).toHaveLength(0);
    const { record, content } = await storedContent(artifactStore);
    expect(record.artifactKind).toBe('owner_brief');
    expect(content.brief.origin).toBe('templated');
    expect(OB.validateTemplated(content.brief).ok).toBe(true);
    // blank input is assembled as '' (hash of ''); a punctuation-only text keeps its own hash
    expect(content.brief.derivedFrom.incidentHash).toBe(OB.sha((diagnosisSummary ?? '').trim() === '' ? '' : diagnosisSummary));
    expect(content.generation).toMatchObject({
      origin: 'templated', reviewVerdict: null, rewritten: false, calls: { briefer: 0, reviewer: 0, rewrite: 0 },
      fallback: { code: 'incident_empty' },
    });
    expect(String(content.generation.fallback?.nextAction)).toMatch(/diagnosis/i);
    const [event] = events('owner_brief_templated_fallback');
    expect(event?.payload).toMatchObject({ reasonCode: 'incident_empty', nextAction: content.generation.fallback?.nextAction });
  });

  it('a non-empty incident still calls the briefer (the new branch is not a blanket fallback)', async () => {
    const rows = promptRows();
    const { runner, starts } = makeRunner({ rows, script: { briefer: [goodFor(rows)], reviewer: [reviewAnswer('pass')] } });
    await runner.run(TASK_ID);
    expect(starts).toHaveLength(2);
  });

  it('the rule channel is covered too', async () => {
    const rows = ruleRows({ diagnosisSummary: '  ' });
    const { runner, artifactStore, starts } = makeRunner({ rows });
    expect((await runner.run(TASK_ID)).status).toBe('succeeded');
    expect(starts).toHaveLength(0);
    const { content } = await storedContent(artifactStore);
    expect(content.generation.fallback?.code).toBe('incident_empty');
    expect(content.brief.afterAdoption.enforcement).toBe('policy_check');
  });
});

describe('rewrite feedback carries review comments, not new facts', () => {
  it('tells the briefer which checks failed, labels the comments as non-sources, and the sentence-level problem', async () => {
    const rows = promptRows();
    const { runner, starts } = makeRunner({
      rows,
      script: { briefer: [goodFor(rows), goodFor(rows)], reviewer: [reviewAnswer('revise', ['readable'], [{ field: 'points[0]', problem: '这句话和事件原文对不上', suggestion: '备份保留 30 天' }])] },
    });
    await runner.run(TASK_ID);
    expect(starts[2]?.systemPrompt).toBe(OB.renderPrompt(BRIEFER_SYSTEM_PROMPT, G));
    const feedback = String(starts[2]?.inputPayload);
    expect(feedback).toContain('readable');
    expect(feedback).toContain('points[0]');
    expect(feedback).toContain('这句话和事件原文对不上');
    expect(feedback).toMatch(/不是事实来源/);
    expect(feedback).toMatch(/只能依据/);
    // the reviewer's free-text suggestion never reaches the briefer
    expect(feedback).not.toContain('备份保留 30 天');
  });

  // Characterisation, and the reason the suggestion is withheld: evidence anchoring is a
  // bigram-overlap test, so a point that merely shares one word with its cited sentence passes
  // even when its substance is a "fact" the model could only have taken from reviewer text.
  it('the validator alone would NOT stop a rewrite from adopting reviewer-supplied substance', async () => {
    const rows = promptRows();
    const adopted = goodFor(rows);
    adopted.points = [{ text: '备份需要保留三十天并且每周校验一次', evidence: ['E1'] }];
    const { runner, artifactStore } = makeRunner({
      rows,
      script: { briefer: [goodFor(rows), adopted], reviewer: [reviewAnswer('revise', ['readable'], [CHANGE]), reviewAnswer('pass')] },
    });
    await runner.run(TASK_ID);
    const { content } = await storedContent(artifactStore);
    expect(content.brief.origin).toBe('generated');
    expect(content.generation.rewritten).toBe(true);
  });
});
describe('transport and timeout failures go through retryOrFail, never to the templated brief', () => {
  const transportCases: [string, Script, number][] = [
    ['briefer start throws a timeout', { throwOnCall: { 1: new PDRuntimeError('timeout', 'slow') } }, 1],
    ['briefer run ends failed', { briefer: [{}], statusOnCall: { 1: 'failed' } }, 1],
    ['briefer run ends timed_out', { briefer: [{}], statusOnCall: { 1: 'timed_out' } }, 1],
  ];
  it.each(transportCases)('%s: no artifact, retry wait when the policy allows', async (_name, script, calls) => {
    const { runner, artifactStore, starts, manager } = makeRunner({ script, shouldRetry: true });
    const result = await runner.run(TASK_ID);
    expect(result.status).not.toBe('succeeded');
    expect(starts).toHaveLength(calls);
    await expect(artifactStore.listBySourceTaskId(TASK_ID)).resolves.toHaveLength(0);
    expect(manager.markTaskRetryWait).toHaveBeenCalled();
    expect(manager.markTaskSucceeded).not.toHaveBeenCalled();
  });

  it('without a retry budget the task fails terminally; still no artifact', async () => {
    const { runner, artifactStore, manager } = makeRunner({ script: { throwOnCall: { 1: new PDRuntimeError('timeout', 'slow') } }, shouldRetry: false });
    const result = await runner.run(TASK_ID);
    expect(result.status).toBe('failed');
    await expect(artifactStore.listBySourceTaskId(TASK_ID)).resolves.toHaveLength(0);
    expect(manager.markTaskFailed).toHaveBeenCalled();
  });

  it('a reviewer timeout after a valid brief is also a retry, not a fallback', async () => {
    const rows = promptRows();
    const { runner, artifactStore, starts, manager } = makeRunner({ rows, shouldRetry: true, script: { briefer: [goodFor(rows)], throwOnCall: { 2: new PDRuntimeError('timeout', 'slow') } } });
    const result = await runner.run(TASK_ID);
    expect(result.status).not.toBe('succeeded');
    expect(starts).toHaveLength(2);
    await expect(artifactStore.listBySourceTaskId(TASK_ID)).resolves.toHaveLength(0);
    expect(manager.markTaskRetryWait).toHaveBeenCalled();
  });
});

describe('a retried task starts from fresh state (two distinct attempts)', () => {
  it('attempt 1 times out, attempt 2 succeeds: counters, artifact and verdict belong to attempt 2 only', async () => {
    const rows = promptRows();
    const { runner, artifactStore, starts, manager } = makeRunner({ rows, shouldRetry: true, script: { throwOnCall: { 1: new PDRuntimeError('timeout', 'slow') }, briefer: [goodFor(rows)], reviewer: [reviewAnswer('pass')] } });
    const first = await runner.run(TASK_ID);
    expect(first.status).not.toBe('succeeded');
    expect(manager.markTaskRetryWait).toHaveBeenCalledTimes(1);
    await expect(artifactStore.listBySourceTaskId(TASK_ID)).resolves.toHaveLength(0);
    const second = await runner.run(TASK_ID);
    expect(second.status).toBe('succeeded');
    expect(starts.map((s) => s.outputSchemaRef)).toEqual(['owner-brief-output', 'owner-brief-output', 'brief-review-output']);
    const { content } = await storedContent(artifactStore);
    expect(content.generation.calls).toEqual({ briefer: 1, retry: 0, reviewer: 1, rewrite: 0 });
    expect(content.generation.fallback).toBeNull();
  });
});

describe('call budget: at most five model calls (briefer 1, retry 1, reviewer 2, rewrite 1)', () => {
  it.each([
    ['pass', (r: BriefSubjectRows): Script => ({ briefer: [goodFor(r)], reviewer: [reviewAnswer('pass')] }), 2],
    ['revise + good rewrite', (r: BriefSubjectRows): Script => ({ briefer: [goodFor(r), goodFor(r)], reviewer: [reviewAnswer('revise', ['readable'], [CHANGE]), reviewAnswer('pass')] }), 4],
    ['revise + bad rewrite', (r: BriefSubjectRows): Script => ({ briefer: [goodFor(r), goodFor(r, { claim: '' })], reviewer: [reviewAnswer('revise', ['readable'], [CHANGE])] }), 3],
    ['reject', (r: BriefSubjectRows): Script => ({ briefer: [goodFor(r)], reviewer: [reviewAnswer('reject_to_template', ['claim_faithful'])] }), 2],
    ['bad briefer', (r: BriefSubjectRows): Script => ({ briefer: [goodFor(r, { claim: '' })] }), 1],
  ])('%s uses exactly the expected number of model calls', async (_name, build, expected) => {
    const rows = promptRows();
    const { runner, starts } = makeRunner({ rows, script: build(rows) });
    await runner.run(TASK_ID);
    expect(starts).toHaveLength(expected);
    expect(starts.length).toBeLessThanOrEqual(5);
  });
});

describe('inputs that cannot be turned into a brief fail permanently, without any model call', () => {
  it.each([
    ['reader returns null', { rows: null }],
    ['reader throws', { readerThrows: true }],
    ['subject not pending', { rows: promptRows({ subjectState: 'approved' }) }],
    ['statement unavailable', { rows: ruleRows({ scribeContentJson: null }) }],
  ])('%s', async (_name, opts) => {
    // A retry budget is available: permanent input failures must still not use it.
    const { runner, starts, artifactStore, manager } = makeRunner({ ...opts, shouldRetry: true });
    const result = await runner.run(TASK_ID);
    expect(manager.markTaskRetryWait).not.toHaveBeenCalled();
    expect(result.status).toBe('failed');
    expect(result.errorCategory).toBe('input_invalid');
    expect(starts).toHaveLength(0);
    await expect(artifactStore.listBySourceTaskId(TASK_ID)).resolves.toHaveLength(0);
    expect(manager.markTaskSucceeded).not.toHaveBeenCalled();
  });
});

describe('the validator receives the complete ValidatorInput', () => {
  it('a rule policy subject: the system-suggested waiver quota is visible to the guard (S16 both ways)', async () => {
    const rows = ruleRows();
    // The fixture policy suggests waiverQuota = 1. With no suggestion visible, ANY concrete count is rejected.
    const ok = goodFor(rows, { afterAdoption: '采用后这条规则先试跑;之后若上线,助手可以申辩 1 次,由您决定。' });
    const bad = goodFor(rows, { afterAdoption: '采用后这条规则先试跑;之后若上线,助手可以申辩 2 次,由您决定。' });
    const accepted = makeRunner({ rows, script: { briefer: [ok], reviewer: [reviewAnswer('pass')] } });
    await accepted.runner.run(TASK_ID);
    const acceptedContent = await storedContent(accepted.artifactStore);
    expect(acceptedContent.content.brief.origin).toBe('generated');
    expect(acceptedContent.content.brief.afterAdoption.enforcement).toBe('policy_check');
    expect(acceptedContent.content.brief.afterAdoption.executionNote).toContain('采用后,这条规则先进入试跑');

    const rejected = makeRunner({ rows, script: { briefer: [bad] } });
    await rejected.runner.run(TASK_ID);
    const rejectedContent = await storedContent(rejected.artifactStore);
    expect(rejectedContent.content.generation.fallback?.code).toBe('briefer_validation_failed');
    expect(rejectedContent.content.generation.fallback?.detail).toContain('系统建议的申辩次数是 1 次');
  });
});

describe('validateOutput is the last gate before the artifact is written', () => {
  it('refuses an assembled result that differs from the pipeline result (no artifact, no success)', async () => {
    const rows = promptRows();
    const { runner, artifactStore, manager } = makeRunner({ rows, script: { briefer: [goodFor(rows)], reviewer: [reviewAnswer('pass')] } });
    const tampering = runner as unknown as { fetchAndParseOutput: (runId: string, taskId: string) => Promise<unknown> };
    const original = tampering.fetchAndParseOutput.bind(runner);
    tampering.fetchAndParseOutput = async (runId, taskId) => {
      const output = await original(runId, taskId);
      return typeof output === 'object' && output !== null ? { ...output, brief: { ...(output as { brief: object }).brief, claim: '被改过的说法' } } : output;
    };
    const result = await runner.run(TASK_ID);
    expect(result.status).toBe('failed');
    expect(result.errorCategory).toBe('output_invalid');
    await expect(artifactStore.listBySourceTaskId(TASK_ID)).resolves.toHaveLength(0);
    expect(manager.markTaskSucceeded).not.toHaveBeenCalled();
  });
});
describe('artifact contract', () => {
  it('writes exactly one row per task, unlinked, with the approval subject bound in the content', async () => {
    const rows = promptRows();
    const { runner, artifactStore } = makeRunner({ rows, script: { briefer: [goodFor(rows)], reviewer: [reviewAnswer('pass')] } });
    await runner.run(TASK_ID);
    const records = await artifactStore.listBySourceTaskId(TASK_ID);
    expect(records).toHaveLength(1);
    expect(records.every((r) => r.artifactKind === 'owner_brief' && r.lineageArtifactIds.length === 0 && r.sourcePrincipleId === undefined)).toBe(true);
    const [record] = records;
    if (!record) throw new Error('no artifact written');
    expect(JSON.parse(record.contentJson)).toMatchObject({ kind: 'owner_brief', subject: { artifactId: 'artifact-prompt-1', approvalId: 'approval-prompt-1' } });
  });

  it('a task of another kind is refused by the base lease check', async () => {
    const rows = promptRows();
    const { runner, starts, manager } = makeRunner({ rows, script: { briefer: [goodFor(rows)] } });
    const wrong = { ...task('prompt', 'approval-prompt-1'), taskKind: 'scribe' };
    (manager.acquireLease as unknown as ReturnType<typeof vi.fn>).mockResolvedValue(wrong);
    const result = await runner.run(TASK_ID);
    expect(result.status).not.toBe('succeeded');
    expect(starts).toHaveLength(0);
  });
});

// ───────────────────────── T1: one feedback retry for length / count overruns ─────────────────────────

const LONG_CLAIM = '遇到不确定的情况,先确认再行动,备份不成功就先停下来问您,而不是自己猜着继续往下做下去。';
const brieferPromptText = OB.renderPrompt(BRIEFER_SYSTEM_PROMPT, G);

function tooManyOrdinaryRisks(rows: BriefSubjectRows): ReturnType<typeof goodOutput> {
  const answer = goodFor(rows);
  const extra = { text: '这条规则的适用范围可能偏宽,需要在落地时再确认。', severity: 'low' as const, from: ['R2'] };
  return { ...answer, risks: [...answer.risks, extra, extra, extra, extra, extra] };
}

describe('T1 length/count overruns get exactly one retry with validator feedback', () => {
  it('the fixture overrun really is a length-only failure', () => {
    const rows = promptRows();
    expect(OB.cp(LONG_CLAIM)).toBeGreaterThan(OB.LIMITS.claim);
    const result = OB.validateBriefOutput(goodFor(rows, { claim: LONG_CLAIM }), inputFor(rows), G);
    expect(result.ok).toBe(false);
    expect(new Set(result.errors.map((e) => e.code))).toEqual(new Set(['S2']));
    const many = OB.validateBriefOutput(tooManyOrdinaryRisks(rows), inputFor(rows), G);
    expect(many.errors.map((e) => e.code)).toContain('S3');
    expect(many.errors.every((e) => e.code === 'S2' || e.code === 'S3')).toBe(true);
  });

  it('S2-only: retries once with renderRetryFeedback(first errors), then reviews and succeeds', async () => {
    const rows = promptRows();
    const first = goodFor(rows, { claim: LONG_CLAIM });
    const firstErrors = OB.validateBriefOutput(first, inputFor(rows), G).errors;
    const { runner, artifactStore, starts, events } = makeRunner({ rows, script: { briefer: [first, goodFor(rows)], reviewer: [reviewAnswer('pass')] } });
    expect((await runner.run(TASK_ID)).status).toBe('succeeded');
    expect(starts.map((s) => s.outputSchemaRef)).toEqual(['owner-brief-output', 'owner-brief-output', 'brief-review-output']);
    expect(starts[1]?.systemPrompt).toBe(brieferPromptText + OB.renderRetryFeedback(firstErrors));
    expect(starts[1]?.inputPayload).toBe(starts[0]?.inputPayload);
    const { content } = await storedContent(artifactStore);
    expect(content.brief.origin).toBe('generated');
    expect(content.generation).toMatchObject({ retried: true, rewritten: false, reviewVerdict: 'pass', fallback: null, calls: { briefer: 1, retry: 1, reviewer: 1, rewrite: 0 } });
    expect(events('owner_brief_retry_requested')).toHaveLength(1);
    expect(events('owner_brief_retry_requested')[0]?.payload).toMatchObject({ codes: ['S2'] });
  });

  it('S3-only and S2+S3 are retried as well', async () => {
    const rows = promptRows();
    for (const first of [tooManyOrdinaryRisks(rows), { ...tooManyOrdinaryRisks(rows), claim: LONG_CLAIM }]) {
      const { runner, starts } = makeRunner({ rows, script: { briefer: [first, goodFor(rows)], reviewer: [reviewAnswer('pass')] } });
      expect((await runner.run(TASK_ID)).status).toBe('succeeded');
      expect(starts).toHaveLength(3);
    }
  });

  it('the feedback carries codes, paths, limits and actual counts only: no text from the model answer', async () => {
    const rows = promptRows();
    const first = goodFor(rows, { claim: LONG_CLAIM });
    const { runner, starts } = makeRunner({ rows, script: { briefer: [first, goodFor(rows)], reviewer: [reviewAnswer('pass')] } });
    await runner.run(TASK_ID);
    const feedback = String(starts[1]?.systemPrompt).slice(brieferPromptText.length);
    expect(feedback).toMatch(/S2/);
    expect(feedback).toContain('claim');
    expect(feedback).toContain(`有 ${OB.cp(LONG_CLAIM)} 字,上限 ${OB.LIMITS.claim} 字`);
    for (const piece of [LONG_CLAIM.slice(0, 12), LONG_CLAIM.slice(10, 24), first.lead, first.afterAdoption]) expect(feedback).not.toContain(piece);
  });

  it.each([
    ['S1 (empty claim)', (r: BriefSubjectRows) => goodFor(r, { claim: '' })],
    ['S2 mixed with S10 (long claim + a blocking promise)', (r: BriefSubjectRows) => goodFor(r, { claim: LONG_CLAIM, afterAdoption: '采用后会强制拦截助手的相关动作。' })],
    ['S9 (recommendation without an evaluator)', (r: BriefSubjectRows) => goodFor(r, { recommendation: { action: 'adopt', basis: 'evidence', reason: '依据明确。' } })],
  ])('other failures never retry: %s', async (_name, build) => {
    const rows = promptRows();
    const { runner, artifactStore, starts } = makeRunner({ rows, script: { briefer: [build(rows)] } });
    expect((await runner.run(TASK_ID)).status).toBe('succeeded');
    expect(starts).toHaveLength(1);
    const { content } = await storedContent(artifactStore);
    expect(content.generation).toMatchObject({ retried: false, calls: { briefer: 1, retry: 0, reviewer: 0, rewrite: 0 }, fallback: { code: 'briefer_validation_failed' } });
  });

  it('a failing retry degrades to the templated brief: two briefer calls, no reviewer, detail from the RETRY answer', async () => {
    const rows = promptRows();
    const second = goodFor(rows, { claim: `${LONG_CLAIM}而且还要再多写几句话来保证超过上限。` });
    const { runner, artifactStore, starts } = makeRunner({ rows, script: { briefer: [goodFor(rows, { claim: LONG_CLAIM }), second] } });
    expect((await runner.run(TASK_ID)).status).toBe('succeeded');
    expect(starts).toHaveLength(2);
    const { content } = await storedContent(artifactStore);
    expect(content.brief.origin).toBe('templated');
    expect(content.generation).toMatchObject({ retried: true, calls: { briefer: 1, retry: 1, reviewer: 0, rewrite: 0 }, fallback: { code: 'briefer_validation_failed' } });
    expect(content.generation.fallback?.detail).toContain(`有 ${OB.cp(String(second.claim))} 字`);
    expect(content.generation.fallback?.nextAction.length).toBeGreaterThan(10);
  });

  it('a retry whose answer is unusable degrades with its own code; a retry that times out goes to retryOrFail', async () => {
    const rows = promptRows();
    const unusable = makeRunner({ rows, script: { briefer: [goodFor(rows, { claim: LONG_CLAIM })], throwOnCall: { 2: new PDRuntimeError('output_invalid', 'schema miss') } } });
    expect((await unusable.runner.run(TASK_ID)).status).toBe('succeeded');
    expect((await storedContent(unusable.artifactStore)).content.generation).toMatchObject({ retried: true, fallback: { code: 'briefer_output_unusable' } });

    const slow = makeRunner({ rows, shouldRetry: true, script: { briefer: [goodFor(rows, { claim: LONG_CLAIM })], throwOnCall: { 2: new PDRuntimeError('timeout', 'slow') } } });
    expect((await slow.runner.run(TASK_ID)).status).not.toBe('succeeded');
    await expect(slow.artifactStore.listBySourceTaskId(TASK_ID)).resolves.toHaveLength(0);
    expect(slow.manager.markTaskRetryWait).toHaveBeenCalled();
  });

  it.each([
    ['S17 alone', { unknowns: ['自动评审没有给出结论。'] }],
    ['S17 together with S2', { unknowns: ['自动评审没有给出结论。'], claim: LONG_CLAIM }],
  ])('a "review still pending" unknown (S17) on a channel without review is retried with feedback: %s', async (_name, over) => {
    const rows = promptRows();
    const first = goodFor(rows, over);
    const firstErrors = OB.validateBriefOutput(first, inputFor(rows), G).errors;
    expect(firstErrors.some((e) => e.code === 'S17')).toBe(true);
    const { runner, starts, artifactStore } = makeRunner({ rows, script: { briefer: [first, goodFor(rows)], reviewer: [reviewAnswer('pass')] } });
    expect((await runner.run(TASK_ID)).status).toBe('succeeded');
    expect(starts).toHaveLength(3);
    expect(starts[1]?.systemPrompt).toBe(brieferPromptText + OB.renderRetryFeedback(firstErrors));
    const feedback = String(starts[1]?.systemPrompt).slice(brieferPromptText.length);
    expect(feedback).toContain('[S17] unknowns[0]:');
    expect(feedback).not.toContain('自动评审没有给出结论');
    const { content } = await storedContent(artifactStore);
    expect(content.generation).toMatchObject({ retried: true, fallback: null, calls: { briefer: 1, retry: 1, reviewer: 1, rewrite: 0 } });
  });

  it('S17 mixed with any non-retriable code still goes straight to the templated brief', async () => {
    const rows = promptRows();
    const { runner, starts, artifactStore } = makeRunner({ rows, script: { briefer: [goodFor(rows, { unknowns: ['自动评审没有给出结论。'], afterAdoption: '采用后会强制拦截助手的相关动作。' })] } });
    await runner.run(TASK_ID);
    expect(starts).toHaveLength(1);
    expect((await storedContent(artifactStore)).content.generation).toMatchObject({ retried: false, fallback: { code: 'briefer_validation_failed' } });
  });
  it('a reviewer answer whose requiredChanges carry no suggestion is usable: the rewrite goes ahead (no reviewer_output_invalid)', async () => {
    const rows = promptRows();
    const noSuggestion = { ...reviewAnswer('revise', ['readable']), requiredChanges: [{ field: 'points[0]', problem: '与原文不符' }, { field: 'claim', problem: '多了一个例外', suggestion: '' }] };
    const { runner, starts, artifactStore } = makeRunner({ rows, script: { briefer: [goodFor(rows), goodFor(rows)], reviewer: [noSuggestion, reviewAnswer('pass')] } });
    expect((await runner.run(TASK_ID)).status).toBe('succeeded');
    expect(starts).toHaveLength(4);
    const { content } = await storedContent(artifactStore);
    expect(content.generation).toMatchObject({ rewritten: true, fallback: null, reviewVerdict: 'revise', rewriteReviewVerdict: 'pass' });
    expect(starts[2]?.systemPrompt).toBe(brieferPromptText);
    const feedback = String(starts[2]?.inputPayload);
    expect(feedback).toContain('points[0]');
    expect(feedback).toContain('多了一个例外');
  });
  it('worst case is exactly five model calls: briefer, retry, reviewer, rewrite, second reviewer', async () => {
    const rows = promptRows();
    const { runner, starts, artifactStore } = makeRunner({
      rows,
      script: { briefer: [goodFor(rows, { claim: LONG_CLAIM }), goodFor(rows), goodFor(rows, { claim: '遇到不确定的情况,先确认再行动。' })], reviewer: [reviewAnswer('revise', ['readable'], [CHANGE]), reviewAnswer('pass')] },
    });
    expect((await runner.run(TASK_ID)).status).toBe('succeeded');
    expect(starts).toHaveLength(5);
    const { content } = await storedContent(artifactStore);
    expect(content.generation.calls).toEqual({ briefer: 1, retry: 1, reviewer: 2, rewrite: 1 });
    expect(content.generation).toMatchObject({ retried: true, rewritten: true });
  });
});

// ───────────────────────── T3: a rewrite must pass the reviewer again ─────────────────────────

describe('T3 the rewritten brief is reviewed a second time', () => {
  it('rewrite -> deterministic check -> reviewer #2 (same payload shape) -> shown only on pass', async () => {
    const rows = promptRows();
    const first = goodFor(rows);
    const second = goodFor(rows, { claim: '改配置文件前先备份;备份不成功就先停下来告诉您。' });
    const { runner, artifactStore, starts } = makeRunner({ rows, script: { briefer: [first, second], reviewer: [reviewAnswer('revise', ['readable'], [CHANGE]), reviewAnswer('pass')] } });
    expect((await runner.run(TASK_ID)).status).toBe('succeeded');
    expect(starts.map((s) => s.outputSchemaRef)).toEqual(['owner-brief-output', 'brief-review-output', 'owner-brief-output', 'brief-review-output']);
    const p1 = JSON.parse(String(starts[1]?.inputPayload)) as Record<string, unknown>;
    const p2 = JSON.parse(String(starts[3]?.inputPayload)) as Record<string, unknown>;
    expect(Object.keys(p2).sort()).toEqual(Object.keys(p1).sort());
    expect(p2.brief).toEqual(second);
    expect(p2.brief).not.toEqual(first);
    expect(p2.source).toEqual(p1.source);
    expect(starts[3]?.systemPrompt).toBe(BRIEF_REVIEWER_SYSTEM_PROMPT);
    const { content } = await storedContent(artifactStore);
    expect(content.brief.origin).toBe('generated');
    expect(content.brief.claim).toBe('改配置文件前先备份;备份不成功就先停下来告诉您。');
    expect(content.generation).toMatchObject({ rewritten: true, reviewVerdict: 'revise', rewriteReviewVerdict: 'pass', fallback: null, calls: { briefer: 1, retry: 0, reviewer: 2, rewrite: 1 } });
  });

  it.each([
    ['revise', reviewAnswer('revise', ['readable'], [CHANGE]), 'revise'],
    ['reject_to_template', reviewAnswer('reject_to_template', ['claim_faithful']), 'reject_to_template'],
  ])('a second verdict of %s degrades to the templated brief with rewrite_review_failed', async (_name, answer, verdict) => {
    const rows = promptRows();
    const { runner, artifactStore, events } = makeRunner({ rows, script: { briefer: [goodFor(rows), goodFor(rows)], reviewer: [reviewAnswer('revise', ['readable'], [CHANGE]), answer] } });
    expect((await runner.run(TASK_ID)).status).toBe('succeeded');
    const { content } = await storedContent(artifactStore);
    expect(content.brief.origin).toBe('templated');
    expect(content.generation).toMatchObject({ rewritten: false, reviewVerdict: 'revise', rewriteReviewVerdict: verdict, fallback: { code: 'rewrite_review_failed' }, calls: { briefer: 1, retry: 0, reviewer: 2, rewrite: 1 } });
    expect(content.generation.fallback?.nextAction).toContain('did not pass the second review');
    expect(events('owner_brief_templated_fallback')[0]?.payload).toMatchObject({ reasonCode: 'rewrite_review_failed' });
  });

  it('an invalid or unusable second review is not trusted either', async () => {
    const rows = promptRows();
    const invalid = makeRunner({ rows, script: { briefer: [goodFor(rows), goodFor(rows)], reviewer: [reviewAnswer('revise', ['readable'], [CHANGE]), { checks: [], verdict: 'pass', requiredChanges: [] }] } });
    await invalid.runner.run(TASK_ID);
    expect((await storedContent(invalid.artifactStore)).content.generation).toMatchObject({ rewritten: false, rewriteReviewVerdict: null, fallback: { code: 'rewrite_review_failed' } });

    const unusable = makeRunner({ rows, script: { briefer: [goodFor(rows), goodFor(rows)], reviewer: [reviewAnswer('revise', ['readable'], [CHANGE])], throwOnCall: { 4: new PDRuntimeError('output_invalid', 'schema miss') } } });
    await unusable.runner.run(TASK_ID);
    expect((await storedContent(unusable.artifactStore)).content.generation).toMatchObject({ fallback: { code: 'rewrite_review_failed' } });
    expect((await storedContent(unusable.artifactStore)).content.generation.fallback?.detail).toContain('second review output unusable');
    expect((await storedContent(invalid.artifactStore)).content.generation.fallback?.detail).toContain('second review output invalid');
  });

  it('a rewrite that fails the deterministic check never reaches the second review', async () => {
    const rows = promptRows();
    const { runner, starts, artifactStore } = makeRunner({ rows, script: { briefer: [goodFor(rows), goodFor(rows, { claim: '' })], reviewer: [reviewAnswer('revise', ['readable'], [CHANGE])] } });
    await runner.run(TASK_ID);
    expect(starts).toHaveLength(3);
    expect((await storedContent(artifactStore)).content.generation).toMatchObject({ fallback: { code: 'rewrite_validation_failed' }, calls: { briefer: 1, retry: 0, reviewer: 1, rewrite: 1 } });
  });

  it('a timeout during the second review is a retryOrFail, not a fallback', async () => {
    const rows = promptRows();
    const { runner, artifactStore, manager } = makeRunner({ rows, shouldRetry: true, script: { briefer: [goodFor(rows), goodFor(rows)], reviewer: [reviewAnswer('revise', ['readable'], [CHANGE])], throwOnCall: { 4: new PDRuntimeError('timeout', 'slow') } } });
    expect((await runner.run(TASK_ID)).status).not.toBe('succeeded');
    await expect(artifactStore.listBySourceTaskId(TASK_ID)).resolves.toHaveLength(0);
    expect(manager.markTaskRetryWait).toHaveBeenCalled();
  });
});