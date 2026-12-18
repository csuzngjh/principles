/**
 * P1-3 — failure summary projection for the Failed Tasks detail panel.
 *
 * The Owner must be able to answer: which stage failed, what error type, the
 * latest error, how many attempts were used, whether the retry budget is
 * available, and what to do next. These tests pin that projection to facts
 * already present in GET /api/failed-tasks/:id — no invented values.
 */
import { describe, it, expect } from 'vitest';
import { deriveFailureSummary } from '../../../src/ui/pages/failed-tasks/failure-summary.js';
import type { FailedHumanReviewProjection, FailedTaskDetailData, FailedTaskDetailRun } from '../../../src/ui/utils/validators.js';

function run(overrides: Partial<FailedTaskDetailRun>): FailedTaskDetailRun {
  return {
    runId: 'run-1',
    taskId: 'task-1',
    attemptNumber: 1,
    executionStatus: 'failed',
    startedAt: '2026-11-12T07:45:45.000Z',
    endedAt: '2026-11-12T07:46:00.000Z',
    reason: 'Validation failed',
    errorCategory: 'output_invalid',
    ...overrides,
  };
}

function detail(overrides: Partial<FailedTaskDetailData> = {}): FailedTaskDetailData {
  return {
    taskId: 'task-1',
    taskKind: 'diag_router',
    status: 'failed',
    createdAt: '2026-11-12T07:40:00.000Z',
    updatedAt: '2026-11-12T07:50:00.000Z',
    attemptCount: 3,
    maxAttempts: 3,
    lastError: 'max_attempts_exceeded',
    runs: [],
    ...overrides,
  };
}

describe('deriveFailureSummary (P1-3)', () => {
  it('projects stage, newest failed run error type and the recorded latest error', () => {
    const summary = deriveFailureSummary(detail({
      runs: [
        // Newest first, as the server returns them.
        run({ runId: 'run-3', attemptNumber: 3, errorCategory: 'output_invalid', reason: 'schema rejected' }),
        run({ runId: 'run-2', attemptNumber: 2, errorCategory: 'output_invalid', reason: 'schema rejected' }),
        run({ runId: 'run-1', attemptNumber: 1, errorCategory: 'output_invalid', reason: 'schema rejected' }),
      ],
    }));

    expect(summary.stage).toBe('diag_router');
    expect(summary.errorCategory).toBe('output_invalid');
    // P1-3: the real error text wins over the budget marker, which is reported
    // separately as the terminal reason.
    expect(summary.latestError).toBe('schema rejected');
    expect(summary.terminalReason).toBe('max_attempts_exceeded');
    expect(summary.attemptCount).toBe(3);
    expect(summary.maxAttempts).toBe(3);
  });

  it('does not let max_attempts_exceeded replace the classified cause (legacy row)', () => {
    // Row written BEFORE the P1-3 fix: the terminal write overwrote the newest
    // run's category and the task's last_error with the budget marker.
    const summary = deriveFailureSummary(detail({
      lastError: 'max_attempts_exceeded',
      runs: [
        run({ runId: 'run-3', attemptNumber: 3, errorCategory: 'max_attempts_exceeded', reason: 'Max attempts exceeded: Validation failed: recommendations[].abstractedPrinciple is required when kind is "principle"' }),
        run({ runId: 'run-2', attemptNumber: 2, errorCategory: 'output_invalid', reason: 'Validation failed: recommendations[].abstractedPrinciple is required when kind is "principle"' }),
        run({ runId: 'run-1', attemptNumber: 1, errorCategory: 'output_invalid', reason: 'Validation failed: recommendations[].abstractedPrinciple is required when kind is "principle"' }),
      ],
    }));

    expect(summary.errorCategory).toBe('output_invalid');
    expect(summary.terminalReason).toBe('max_attempts_exceeded');
    expect(summary.latestError).toContain('abstractedPrinciple');
    expect(summary.nextActionCode).toBe('force_recovery_required');
  });

  it('surfaces the structured diagnostics: terminal cause, validator error and failed stage', () => {
    const summary = deriveFailureSummary(detail({
      taskKind: 'diagnostician',
      attemptCount: 1,
      maxAttempts: 3,
      lastError: 'output_invalid',
      runs: [run({ errorCategory: 'output_invalid', reason: 'Stage C (router) failed' })],
      diagnostics: {
        terminalReason: null,
        terminalErrorCategory: 'output_invalid',
        validatorErrors: ['recommendations[0].abstractedPrinciple is required when kind is "principle"'],
        failedStage: {
          stageTaskId: 'diag_router-task-1',
          stageTaskKind: 'diag_router',
          errorCategory: 'output_invalid',
          terminalReason: 'max_attempts_exceeded',
          attemptCount: 3,
          maxAttempts: 3,
          validatorErrors: ['recommendations[0].abstractedPrinciple is required when kind is "principle"'],
        },
      },
    }));

    expect(summary.errorCategory).toBe('output_invalid');
    expect(summary.latestValidatorError).toContain('abstractedPrinciple');
    expect(summary.latestError).toBe('Stage C (router) failed');
    // The parent did not exhaust its own budget — the stage did.
    expect(summary.terminalReason).toBeNull();
    // Next step is category-specific: a schema-invalid output points at the
    // output contract, not at a generic retry.
    expect(summary.nextActionCode).toBe('inspect_output_schema');
  });

  it('ignores a succeeded run when picking the error type', () => {
    const summary = deriveFailureSummary(detail({
      attemptCount: 2,
      maxAttempts: 3,
      lastError: 'Validation failed',
      runs: [
        run({ runId: 'run-2', attemptNumber: 2, executionStatus: 'succeeded', errorCategory: null, reason: 'task_completed' }),
        run({ runId: 'run-1', attemptNumber: 1, errorCategory: 'timeout', reason: 'adapter timeout' }),
      ],
    }));

    expect(summary.errorCategory).toBe('timeout');
  });

  it('reports the attempt budget as exhausted only when it is truly spent', () => {
    expect(deriveFailureSummary(detail({ attemptCount: 2, maxAttempts: 3 })).budgetExhausted).toBe(false);
    expect(deriveFailureSummary(detail({ attemptCount: 2, maxAttempts: 3 })).remainingAttempts).toBe(1);
    expect(deriveFailureSummary(detail({ attemptCount: 3, maxAttempts: 3 })).budgetExhausted).toBe(true);
    expect(deriveFailureSummary(detail({ attemptCount: 5, maxAttempts: 3 })).remainingAttempts).toBe(0);
  });

  it('maps the next action from the observed error category', () => {
    expect(deriveFailureSummary(detail({ attemptCount: 1, runs: [run({ errorCategory: 'rate_limit' })] })).nextActionCode)
      .toBe('wait_rate_limit');
    expect(deriveFailureSummary(detail({ attemptCount: 1, runs: [run({ errorCategory: 'output_invalid' })] })).nextActionCode)
      .toBe('inspect_output_schema');
    expect(deriveFailureSummary(detail({ attemptCount: 1, runs: [run({ errorCategory: 'storage_unavailable' })] })).nextActionCode)
      .toBe('check_storage');
    expect(deriveFailureSummary(detail({ attemptCount: 1, runs: [run({ errorCategory: 'timeout' })] })).nextActionCode)
      .toBe('retry_budget_available');
    expect(deriveFailureSummary(detail({ attemptCount: 1, runs: [] })).nextActionCode)
      .toBe('investigate_runtime');
    // Exhausted budget dominates the category-specific advice.
    expect(deriveFailureSummary(detail({ attemptCount: 3, runs: [run({ errorCategory: 'rate_limit' })] })).nextActionCode)
      .toBe('force_recovery_required');
  });
});

describe('deriveFailureSummary (P1-4 structured Owner diagnosis)', () => {
  const diagnostics = (
    humanReview: FailedHumanReviewProjection | null,
    evidenceSummary: string[] = [],
  ): FailedTaskDetailData['diagnostics'] => ({
    terminalReason: null,
    terminalErrorCategory: null,
    validatorErrors: [],
    failedStage: null,
    humanReview,
    identityPreflight: null,
    evidenceSummary,
  });

  it('surfaces missing evidence and never allows the system to fill it in', () => {
    const summary = deriveFailureSummary(detail({
      taskKind: 'artificer',
      status: 'needs_human_review',
      attemptCount: 0,
      lastError: null,
      diagnostics: diagnostics({
        reasonCode: 'owner_behavior_examples_required',
        detail: JSON.stringify({
          missingFields: ['sourcePainId', 'ownerDesiredOutcome'],
          nextAction: 'Provide the examples via the evidence recovery entry.',
        }),
        missingFields: ['sourcePainId', 'ownerDesiredOutcome'],
        nextAction: 'Provide the examples via the evidence recovery entry.',
        sourceRunId: 'evidence-preflight',
        sourceArtifactId: null,
        createdAt: '2026-11-12T06:38:08.126Z',
      }),
    }));

    expect(summary.reasonCode).toBe('owner_behavior_examples_required');
    expect(summary.missingFields).toEqual(['sourcePainId', 'ownerDesiredOutcome']);
    expect(summary.problemClass).toBe('owner_evidence_required');
    expect(summary.ownerActionRequired).toBe(true);
    expect(summary.autoRetryAllowed).toBe(false);
    expect(summary.safetyBoundary).toContain('不会代填');
    expect(summary.nextActionCode).toBe('owner_evidence_required');
  });

  it('keeps an old Scribe association park out of the Owner action queue', () => {
    const summary = deriveFailureSummary(detail({
      taskKind: 'scribe',
      status: 'needs_human_review',
      attemptCount: 0,
      lastError: null,
      diagnostics: diagnostics({
        reasonCode: 'awaiting_owner_binding',
        detail: 'Owner must bind the principle identity.',
        missingFields: [],
        nextAction: 'Bind the Owner identity.',
        sourceRunId: null,
        sourceArtifactId: null,
        createdAt: null,
      }),
    }));

    expect(summary.problemClass).toBe('rule_review_not_ready');
    expect(summary.autoRetryAllowed).toBe(false);
    expect(summary.ownerActionRequired).toBe(false);
    expect(summary.safetyBoundary).toContain('无需手动关联');
    expect(summary.nextActionCode).toBe('rule_review_not_ready');
  });

  it('a pre-generation identity block says nothing was generated (production scribe rows', () => {
    // Production rows: humanReviewContext.detail === '' and only the
    // identityPreflight block carries the cause. The page must not render a
    // blank concrete reason nor imply a failed generation.
    const base = detail({ taskKind: 'scribe', status: 'needs_human_review', attemptCount: 0, lastError: null });
    const summary = deriveFailureSummary({
      ...base,
      diagnostics: {
        ...diagnostics({
          reasonCode: null,
          detail: '',
          missingFields: [],
          nextAction: null,
          sourceRunId: null,
          sourceArtifactId: null,
          createdAt: null,
        }),
        identityPreflight: {
          status: null,
          reasonCode: 'awaiting_owner_binding',
          detail: 'missing',
          nextAction: 'Review the candidate identity and current ledger evidence in the Owner Console.',
          stage: 'preflight_before_generation',
          generated: false,
        },
      },
    });

    expect(summary.problemClass).toBe('rule_review_not_ready');
    expect(summary.concreteReason).toContain('尚未生成任何产物');
    expect(summary.concreteReason).not.toContain('missing');
    expect(summary.concreteReason).not.toBe('');
  });

  it.each(['source_rule_waiting_for_evidence', 'source_rule_dispatch_unconfirmed', 'source_rule_awaiting_independent_quality'])(
    'does not turn %s into a request to add evidence or retry',
    reasonCode => {
      const summary = deriveFailureSummary(detail({
        taskKind: 'scribe', status: 'needs_human_review',
        diagnostics: diagnostics({
          reasonCode, detail: '', missingFields: [], nextAction: null,
          sourceRunId: null, sourceArtifactId: null, createdAt: null,
        }),
      }));
      expect(summary).toMatchObject({
        problemClass: 'rule_review_not_ready', nextActionCode: 'rule_review_not_ready',
        ownerActionRequired: false, autoRetryAllowed: false,
      });
    },
  );

  it('keeps a safety failure blocked and non-bypassable', () => {
    const summary = deriveFailureSummary(detail({
      status: 'needs_human_review',
      attemptCount: 1,
      lastError: null,
      diagnostics: diagnostics({
        reasonCode: 'gate_decision_not_accepted_shadow',
        detail: 'Expected block but got allow',
        missingFields: [],
        nextAction: 'Fix rule execution; do not skip the test.',
        sourceRunId: null,
        sourceArtifactId: null,
        createdAt: null,
      }),
    }));

    expect(summary.problemClass).toBe('safety_blocked');
    expect(summary.autoRetryAllowed).toBe(false);
    expect(summary.safetyBoundary).toContain('不能通过重试');
    expect(summary.nextActionCode).toBe('blocked_safety');
  });

  it('reports a product defect with its concrete reason and evidence, not a blank error', () => {
    const summary = deriveFailureSummary(detail({
      taskKind: 'rollout_reviewer',
      attemptCount: 1,
      lastError: null,
      diagnostics: diagnostics({
        reasonCode: 'candidate_kind_invalid',
        detail: 'candidate_kind_invalid',
        missingFields: [],
        nextAction: 'Map the candidate kind to its legal channel.',
        sourceRunId: 'run-2',
        sourceArtifactId: 'pi-art-1',
        createdAt: null,
      }, ['humanReview.detail: candidate_kind_invalid', 'identityPreflight: {"status":"failed"}']),
    }));

    expect(summary.problemClass).toBe('product_defect');
    expect(summary.ownerActionRequired).toBe(false);
    expect(summary.autoRetryAllowed).toBe(true);
    expect(summary.safetyBoundary).toContain('系统修复中');
    expect(summary.concreteReason).toBe('candidate_kind_invalid');
    expect(summary.evidenceSummary).toHaveLength(2);
    expect(summary.latestError).not.toBe('');
    expect(summary.latestError).not.toBeUndefined();
  });

  it('reports budget exhaustion as a hard limit', () => {
    const summary = deriveFailureSummary(detail({
      attemptCount: 3,
      maxAttempts: 3,
      lastError: 'max_attempts_exceeded',
      runs: [run({ errorCategory: 'max_attempts_exceeded' })],
    }));

    expect(summary.problemClass).toBe('budget_exhausted');
    expect(summary.autoRetryAllowed).toBe(false);
    expect(summary.safetyBoundary).toContain('重试上限');
  });
});

describe('deriveFailureSummary capacity failures (pipeline-prompt-capacity 6.1-6.4)', () => {
  function capacityDetail(outputFailure: Partial<NonNullable<FailedTaskDetailData['diagnostics']>['outputFailure'] & object>, overrides: Partial<FailedTaskDetailData> = {}): FailedTaskDetailData {
    return detail({
      taskKind: 'evaluator',
      // A permanent failure after one attempt: no terminal_failure record.
      attemptCount: 1,
      maxAttempts: 3,
      lastError: '[input_invalid] capacity',
      runs: [run({ errorCategory: 'input_invalid', reason: '[input_invalid] capacity' })],
      diagnostics: {
        terminalReason: null,
        terminalErrorCategory: null,
        validatorErrors: [],
        failedStage: null,
        humanReview: null,
        identityPreflight: null,
        evidenceSummary: [],
        outputFailure: {
          finalFailureReason: null,
          actualChars: null,
          limitChars: null,
          capSource: null,
          estimatedInputTokens: null,
          budgetTokens: null,
          recordedAt: null,
          ...outputFailure,
        },
      },
      ...overrides,
    });
  }

  it('prompt_too_large: product_defect, stage, actualChars, limitChars, system_fix_in_progress', () => {
    const summary = deriveFailureSummary(capacityDetail({
      finalFailureReason: 'prompt_too_large', actualChars: 251_234, limitChars: 200_000, capSource: 'runaway_ceiling',
    }));
    expect(summary.problemClass).toBe('product_defect');
    expect(summary.stage).toBe('evaluator');
    expect(summary.nextActionCode).toBe('system_fix_in_progress');
    expect(summary.capacity).toEqual({ kind: 'prompt_too_large', actualChars: 251_234, limitChars: 200_000 });
    expect(summary.autoRetryAllowed).toBe(false);
    expect(summary.reasonCode).toBe('prompt_too_large');
  });

  it('context_overflow: product_defect, stage, estimatedInputTokens, budgetTokens, system_fix_in_progress', () => {
    const summary = deriveFailureSummary(capacityDetail({
      finalFailureReason: 'context_overflow', estimatedInputTokens: 910_000, budgetTokens: 885_254,
    }));
    expect(summary.problemClass).toBe('product_defect');
    expect(summary.nextActionCode).toBe('system_fix_in_progress');
    expect(summary.capacity).toEqual({ kind: 'context_overflow', estimatedInputTokens: 910_000, budgetTokens: 885_254 });
    expect(summary.autoRetryAllowed).toBe(false);
  });

  it('keeps product_defect and system_fix_in_progress even when the attempt budget is spent', () => {
    const summary = deriveFailureSummary(capacityDetail(
      { finalFailureReason: 'prompt_too_large', actualChars: 300_000, limitChars: 200_000 },
      { attemptCount: 3, maxAttempts: 3 },
    ));
    expect(summary.problemClass).toBe('product_defect');
    expect(summary.nextActionCode).toBe('system_fix_in_progress');
  });

  it.each([
    ['actualChars', { finalFailureReason: 'prompt_too_large', limitChars: 200_000, actualChars: null }],
    ['limitChars', { finalFailureReason: 'prompt_too_large', actualChars: 250_000, limitChars: null }],
  ] as const)('prompt_too_large with missing %s shows it as unavailable (null) and never infers it', (field, facts) => {
    const summary = deriveFailureSummary(capacityDetail({ ...facts, estimatedInputTokens: 123_456, budgetTokens: 99_999 }));
    expect(summary.capacity).toMatchObject({ kind: 'prompt_too_large', [field]: null });
    // No other field may be borrowed to fill the gap.
    expect(JSON.stringify(summary.capacity)).not.toContain('123456');
    expect(JSON.stringify(summary.capacity)).not.toContain('99999');
  });

  it.each([
    ['estimatedInputTokens', { finalFailureReason: 'context_overflow', budgetTokens: 885_254, estimatedInputTokens: null }],
    ['budgetTokens', { finalFailureReason: 'context_overflow', estimatedInputTokens: 910_000, budgetTokens: null }],
  ] as const)('context_overflow with missing %s shows it as unavailable (null) and never infers it', (field, facts) => {
    const summary = deriveFailureSummary(capacityDetail({ ...facts, actualChars: 777_777, limitChars: 200_000 }));
    expect(summary.capacity).toMatchObject({ kind: 'context_overflow', [field]: null });
    expect(JSON.stringify(summary.capacity)).not.toContain('777777');
  });

  it('shows every size as unavailable when none is present', () => {
    expect(deriveFailureSummary(capacityDetail({ finalFailureReason: 'prompt_too_large' })).capacity)
      .toEqual({ kind: 'prompt_too_large', actualChars: null, limitChars: null });
    expect(deriveFailureSummary(capacityDetail({ finalFailureReason: 'context_overflow' })).capacity)
      .toEqual({ kind: 'context_overflow', estimatedInputTokens: null, budgetTokens: null });
  });

  it('has no capacity block for other or absent failure reasons', () => {
    expect(deriveFailureSummary(capacityDetail({ finalFailureReason: 'schema_invalid', actualChars: 5 })).capacity).toBeNull();
    expect(deriveFailureSummary(capacityDetail({})).capacity).toBeNull();
    expect(deriveFailureSummary(detail()).capacity).toBeNull();
  });
});

describe('deriveFailureSummary capacity: facts only from the payload (pipeline-prompt-capacity 6.3/6.4 cross product)', () => {
  const reasons = [
    { reason: 'prompt_too_large', fields: ['actualChars', 'limitChars'] },
    { reason: 'context_overflow', fields: ['estimatedInputTokens', 'budgetTokens'] },
  ] as const;
  const present: Record<string, number> = { actualChars: 11_111, limitChars: 22_222, estimatedInputTokens: 33_333, budgetTokens: 44_444 };

  function build(reason: string, facts: Record<string, number | null>, extra: Partial<FailedTaskDetailData> = {}): FailedTaskDetailData {
    return detail({
      taskKind: 'evaluator',
      attemptCount: 2,
      maxAttempts: 7,
      diagnostics: {
        terminalReason: null, terminalErrorCategory: null, validatorErrors: [], failedStage: null,
        humanReview: null, identityPreflight: null, evidenceSummary: [],
        outputFailure: {
          finalFailureReason: reason, actualChars: null, limitChars: null, capSource: null,
          estimatedInputTokens: null, budgetTokens: null, recordedAt: null, ...facts,
        },
      },
      ...extra,
    });
  }

  for (const { reason, fields } of reasons) {
    it(`${reason}: every combination of present/missing size fields keeps present values and nulls the rest`, () => {
      for (const keepFirst of [true, false]) {
        for (const keepSecond of [true, false]) {
          const facts: Record<string, number | null> = {
            [fields[0]]: keepFirst ? present[fields[0]] : null,
            [fields[1]]: keepSecond ? present[fields[1]] : null,
          };
          // Distractors: every other size in the payload is set, and so are attempt counters.
          for (const other of Object.keys(present)) if (!fields.includes(other as never)) facts[other] = present[other];
          const capacity = deriveFailureSummary(build(reason, facts)).capacity as unknown as Record<string, unknown>;
          expect(capacity[fields[0]]).toBe(keepFirst ? present[fields[0]] : null);
          expect(capacity[fields[1]]).toBe(keepSecond ? present[fields[1]] : null);
          // Exactly kind + the two own fields: nothing from the other reason leaks in.
          expect(Object.keys(capacity).sort()).toEqual(['kind', ...fields].sort());
          // Attempt counters (2 / 7) are never used as a size.
          expect(Object.values(capacity)).not.toContain(2);
          expect(Object.values(capacity)).not.toContain(7);
        }
      }
    });
  }

  it('a missing failure stage in the payload (failedStage null) still reports the task kind as stage', () => {
    const summary = deriveFailureSummary(build('prompt_too_large', { actualChars: 1, limitChars: 2 }));
    expect(summary.stage).toBe('evaluator');
    expect(summary.capacity).toEqual({ kind: 'prompt_too_large', actualChars: 1, limitChars: 2 });
  });

  it('absent diagnostics yields no capacity block and no fabricated sizes', () => {
    const summary = deriveFailureSummary(detail({ diagnostics: undefined }));
    expect(summary.capacity).toBeNull();
  });
});
describe('deriveFailureSummary capacity: details must belong to the current execution (PR #3094 review)', () => {
  const T1 = '2026-12-01T10:00:30.000Z'; // capacity details recorded during the first execution
  const T2 = '2026-12-02T09:00:00.000Z'; // the recovered task's new run starts here

  function withDetails(recordedAt: string | null, overrides: Partial<FailedTaskDetailData>): FailedTaskDetailData {
    return detail({
      taskKind: 'evaluator',
      attemptCount: 3,
      maxAttempts: 3,
      diagnostics: {
        terminalReason: null, terminalErrorCategory: null, validatorErrors: [], failedStage: null,
        humanReview: null, identityPreflight: null, evidenceSummary: [],
        outputFailure: {
          finalFailureReason: 'prompt_too_large', actualChars: 251_234, limitChars: 200_000, capSource: 'runaway_ceiling',
          estimatedInputTokens: null, budgetTokens: null, recordedAt,
        },
      },
      ...overrides,
    });
  }

  const capacityRun = run({
    runId: 'run-cap', attemptNumber: 1, startedAt: '2026-12-01T10:00:00.000Z',
    errorCategory: 'input_invalid', reason: '[input_invalid] prompt too large',
  });

  it('(i) stale details: a later run failed with timeout and the budget is spent -> normal recovery diagnosis, not capacity', () => {
    const summary = deriveFailureSummary(withDetails(T1, {
      lastError: 'max_attempts_exceeded',
      runs: [
        run({ runId: 'run-new', attemptNumber: 3, startedAt: T2, errorCategory: 'timeout', reason: 'request timed out' }),
        capacityRun,
      ],
    }));
    expect(summary.capacity).toBeNull();
    expect(summary.reasonCode).not.toBe('prompt_too_large');
    expect(summary.problemClass).toBe('budget_exhausted');
    expect(summary.nextActionCode).toBe('force_recovery_required');
    expect(summary.autoRetryAllowed).toBe(false);
    expect(summary.errorCategory).toBe('timeout');
  });

  it('(i) stale details with budget remaining -> category-specific retry hint, retry still allowed', () => {
    const summary = deriveFailureSummary(withDetails(T1, {
      attemptCount: 2,
      lastError: 'request timed out',
      runs: [
        run({ runId: 'run-new', attemptNumber: 2, startedAt: T2, errorCategory: 'timeout', reason: 'request timed out' }),
        capacityRun,
      ],
    }));
    expect(summary.capacity).toBeNull();
    expect(summary.nextActionCode).toBe('retry_budget_available');
    expect(summary.autoRetryAllowed).toBe(true);
  });

  it('(ii) current failure: details recorded after the latest run started -> capacity diagnosis', () => {
    const summary = deriveFailureSummary(withDetails('2026-12-02T09:00:05.000Z', {
      attemptCount: 2,
      lastError: '[input_invalid] prompt too large',
      runs: [
        run({ runId: 'run-new', attemptNumber: 2, startedAt: T2, errorCategory: 'input_invalid', reason: '[input_invalid] prompt too large' }),
        capacityRun,
      ],
    }));
    expect(summary.capacity).toEqual({ kind: 'prompt_too_large', actualChars: 251_234, limitChars: 200_000 });
    expect(summary.problemClass).toBe('product_defect');
    expect(summary.nextActionCode).toBe('system_fix_in_progress');
    expect(summary.autoRetryAllowed).toBe(false);
  });

  it('(ii) details recorded at exactly the latest run start count as current', () => {
    const summary = deriveFailureSummary(withDetails(T2, {
      runs: [run({ startedAt: T2, errorCategory: 'input_invalid' })],
    }));
    expect(summary.capacity).not.toBeNull();
  });

  it('(ii) a latest run without errorCategory still shows capacity when the details are not older than it', () => {
    const summary = deriveFailureSummary(withDetails('2026-12-02T09:00:05.000Z', {
      runs: [run({ startedAt: T2, errorCategory: null, reason: null })],
    }));
    expect(summary.capacity).not.toBeNull();
  });

  it('recordedAt outranks the category: older details are stale even when the newest run is also input_invalid (a different input error)', () => {
    const summary = deriveFailureSummary(withDetails(T1, {
      runs: [run({ runId: 'run-new', startedAt: T2, errorCategory: 'input_invalid', reason: '[input_invalid] some other bad input' }), capacityRun],
    }));
    expect(summary.capacity).toBeNull();
  });

  it('does not depend on run order: the newest start decides', () => {
    const summary = deriveFailureSummary(withDetails(T1, {
      runs: [capacityRun, run({ runId: 'run-new', startedAt: T2, errorCategory: 'timeout', reason: 'request timed out' })],
    }));
    expect(summary.capacity).toBeNull();
  });

  describe('(iii) details without a usable recordedAt', () => {
    it.each([[null], ['not-a-date']])('recordedAt=%s: a newest run with a different classified category proves staleness', (recordedAt) => {
      const summary = deriveFailureSummary(withDetails(recordedAt, {
        runs: [run({ runId: 'run-new', startedAt: T2, errorCategory: 'timeout', reason: 'request timed out' }), capacityRun],
      }));
      expect(summary.capacity).toBeNull();
    });

    it.each([[null], ['not-a-date']])('recordedAt=%s: nothing proves staleness (newest run is input_invalid) -> capacity is kept', (recordedAt) => {
      const summary = deriveFailureSummary(withDetails(recordedAt, { runs: [capacityRun] }));
      expect(summary.capacity).not.toBeNull();
    });

    it('recordedAt=null and the newest run has no category: nothing proves staleness -> capacity is kept', () => {
      const summary = deriveFailureSummary(withDetails(null, { runs: [run({ errorCategory: null, reason: null })] }));
      expect(summary.capacity).not.toBeNull();
    });
  });

  it('(iv) no runs at all -> capacity is shown as before', () => {
    expect(deriveFailureSummary(withDetails(T1, { runs: [] })).capacity).not.toBeNull();
  });

  it('runs with unparseable startedAt cannot prove staleness -> capacity is kept', () => {
    const summary = deriveFailureSummary(withDetails(T1, { runs: [run({ startedAt: 'garbage', errorCategory: 'input_invalid' })] }));
    expect(summary.capacity).not.toBeNull();
  });
});