/**
 * Governance queue with stagnation/degraded signals, failed-task detail and recovery result.
 *
 * One domain slice of the validators barrel: ../validators.ts owns the module's
 * Runtime Contract rules and re-exports everything here, so consumers keep
 * importing from `../validators.js`.
 */

import { isBoolean, isNumber, isObject, isString, readNullableNumber, readNullableString, validateArray } from './primitives.js';

// ── Governance / Activations validators ───────────────────────────────────────

export interface StagnationSignalData {
  type: string;
  principleId: string;
  daysSince: number;
  approvalId?: string;
}

function validateStagnationSignal(v: unknown): StagnationSignalData | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'type') || !isString(v.type)) return null;
  if (!Object.hasOwn(v, 'principleId') || !isString(v.principleId)) return null;
  if (!Object.hasOwn(v, 'daysSince') || !isNumber(v.daysSince)) return null;
  const result: StagnationSignalData = { type: v.type, principleId: v.principleId, daysSince: v.daysSince };
  if (Object.hasOwn(v, 'approvalId')) {
    if (!isString(v.approvalId) || !v.approvalId.trim()) return null;
    result.approvalId = v.approvalId;
  }
  return result;
}

const VALID_GOVERNANCE_STATES = new Set(['none', 'in_progress', 'owner_review_ready', 'degraded']);

const VALID_STATE_REASON_CODES = new Set([
  'state_db_missing', 'no_pipeline_activity', 'pending_approvals',
  'tasks_need_human_review',
  'pipeline_active', 'consumed_candidates', 'degraded_state',
]);

const VALID_NEXT_ACTION_CODES = new Set([
  'run_config_doctor', 'wait_for_pipeline', 'review_approvals',
  'review_failed_tasks',
  'check_degraded_signals', 'check_pipeline_status',
]);

const VALID_DEGRADED_REASON_CODES = new Set(['task_retry_wait', 'task_failed', 'approval_table_missing', 'trajectory_db_unavailable']);
const VALID_DEGRADED_NEXT_ACTION_CODES = new Set(['check_task_status', 'fix_and_retry', 'run_integrity_check', 'check_trajectory_db']);

export interface DegradedSignalData {
  reasonCode: string;
  nextActionCode: string;
  reason: string;
  nextAction: string;
  source: string;
}

function validateDegradedSignal(v: unknown): DegradedSignalData | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'reasonCode') || !isString(v.reasonCode)) return null;
  if (!VALID_DEGRADED_REASON_CODES.has(v.reasonCode)) return null;
  if (!Object.hasOwn(v, 'nextActionCode') || !isString(v.nextActionCode)) return null;
  if (!VALID_DEGRADED_NEXT_ACTION_CODES.has(v.nextActionCode)) return null;
  if (!Object.hasOwn(v, 'reason') || !isString(v.reason)) return null;
  if (!Object.hasOwn(v, 'nextAction') || !isString(v.nextAction)) return null;
  if (!Object.hasOwn(v, 'source') || !isString(v.source)) return null;
  return {
    reasonCode: v.reasonCode,
    nextActionCode: v.nextActionCode,
    reason: v.reason,
    nextAction: v.nextAction,
    source: v.source,
  };
}

export interface GovernanceQueueData {
  pendingReviewCount: number;
  behaviorDeviationCount: number;
  /** Governance Recovery Actions v1: needs_human_review internalization tasks (owner-attention items) */
  pendingHumanReviewCount?: number;
  stagnationSignals: StagnationSignalData[];
  pendingPrincipleIds?: string[];
  governanceState: 'none' | 'in_progress' | 'owner_review_ready' | 'degraded';
  stateReasonCode: string;
  nextActionCode: string;
  stateReason: string;
  nextAction: string;
  inProgressSummary?: string;
  degradedSignals?: DegradedSignalData[];
  evidenceInProgressCount?: number;
  gateBlocksToday?: number;
  note?: string;
  generatedAt?: string;
}

// ── Failed task detail (GET /api/failed-tasks/:id) ───────────────────────
// PRI-747 F22 / PRI-749: the server endpoint (task + run history) has existed
// since the failed-task observability spec; this validator + the api.ts
// wrapper connect the UI to it. Server contract: { task: TaskRecord, runs:
// RunRecord[], lastError, pendingAgentDraft } — pendingAgentDraft is always
// null today (not wired server-side) and is intentionally not projected.

/** One execution attempt of a failed task (RunRecord projection). */
export interface FailedTaskDetailRun {
  runId: string;
  /** Owning task id — validated to equal the detail's taskId (rc-6 lineage). */
  taskId: string;
  attemptNumber: number;
  executionStatus: string;
  startedAt: string;
  endedAt: string | null;
  reason: string | null;
  errorCategory: string | null;
}

/** P1-3: one failed stage projected onto a parent task (diagnosticJson.failed_stage). */
export interface FailedStageProjection {
  stageTaskId: string;
  stageTaskKind: string;
  errorCategory: string | null;
  terminalReason: string | null;
  attemptCount: number;
  maxAttempts: number;
  validatorErrors: string[];
}

/**
 * P1-3: failure diagnostics projected server-side from the task's
 * diagnosticJson. Read-only projection of persisted facts (no new truth):
 *   - terminal_reason / terminal error — why execution stopped and the
 *     classified cause, kept separate so `max_attempts_exceeded` never
 *     replaces the real error;
 *   - validator errors of the newest attempt (structured);
 *   - failed_stage — the stage facts projected onto a parent task.
 */
/** P1-4: structured Owner-facing human-review context. */
export interface FailedHumanReviewProjection {
  reasonCode: string | null;
  detail: string | null;
  missingFields: string[];
  nextAction: string | null;
  sourceRunId: string | null;
  sourceArtifactId: string | null;
  createdAt: string | null;
}

/** P1-4: identity preflight outcome recorded by the producer. */
export interface FailedIdentityPreflightProjection {
  status: string | null;
  reasonCode: string | null;
  detail: string | null;
  nextAction: string | null;
  /** P1-3: pre-generation blocks state `stage` + `generated: false`. */
  stage: string | null;
  generated: boolean | null;
}

/**
 * Capacity facts projected from the task's `output_failure_details`
 * (`prompt_too_large` / `context_overflow`). Missing facts stay `null`.
 */
export interface FailedOutputFailureProjection {
  finalFailureReason: string | null;
  actualChars: number | null;
  limitChars: number | null;
  capSource: string | null;
  estimatedInputTokens: number | null;
  budgetTokens: number | null;
  /**
   * When the runner recorded these details (ISO-8601). Lets the summary tell
   * details of the current execution from details left by an earlier one.
   */
  recordedAt: string | null;
}

export interface FailedTaskDiagnostics {
  terminalReason: string | null;
  terminalErrorCategory: string | null;
  validatorErrors: string[];
  outputFailure: FailedOutputFailureProjection | null;
  failedStage: FailedStageProjection | null;
  humanReview: FailedHumanReviewProjection | null;
  identityPreflight: FailedIdentityPreflightProjection | null;
  evidenceSummary: string[];
}

/** Validated shape of GET /api/failed-tasks/:id. */
export interface FailedTaskDetailData {
  taskId: string;
  taskKind: string;
  status: string;
  createdAt: string;
  updatedAt: string;
  attemptCount: number;
  maxAttempts: number;
  lastError: string | null;
  runs: FailedTaskDetailRun[];
  /** Absent when the server could not project any structured failure facts. */
  diagnostics?: FailedTaskDiagnostics;
}

function validateFailedTaskDetailRun(v: unknown): FailedTaskDetailRun | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'runId') || !isString(v.runId)) return null;
  // Required by the RunRecord contract and by the lineage check in
  // validateFailedTaskDetail (rc-6): a run must name the task it belongs to.
  if (!Object.hasOwn(v, 'taskId') || !isString(v.taskId)) return null;
  if (!Object.hasOwn(v, 'attemptNumber') || !isNumber(v.attemptNumber)) return null;
  if (!Object.hasOwn(v, 'executionStatus') || !isString(v.executionStatus)) return null;
  if (!Object.hasOwn(v, 'startedAt') || !isString(v.startedAt)) return null;
  const endedAt = readNullableString(v, 'endedAt');
  if (!endedAt.valid) return null;
  const reason = readNullableString(v, 'reason');
  if (!reason.valid) return null;
  const errorCategory = readNullableString(v, 'errorCategory');
  if (!errorCategory.valid) return null;
  return {
    runId: v.runId,
    taskId: v.taskId,
    attemptNumber: v.attemptNumber,
    executionStatus: v.executionStatus,
    startedAt: v.startedAt,
    endedAt: endedAt.value,
    reason: reason.value,
    errorCategory: errorCategory.value,
  };
}

function readStringArray(v: Record<string, unknown>, key: string): string[] | null {
  if (!Object.hasOwn(v, key)) return [];
  const value = v[key];
  if (!Array.isArray(value)) return null;
  const out: string[] = [];
  for (const entry of value) {
    if (!isString(entry)) return null;
    out.push(entry);
  }
  return out;
}

function validateFailedStageProjection(v: unknown): FailedStageProjection | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'stageTaskId') || !isString(v.stageTaskId)) return null;
  if (!Object.hasOwn(v, 'stageTaskKind') || !isString(v.stageTaskKind)) return null;
  if (!Object.hasOwn(v, 'attemptCount') || !isNumber(v.attemptCount)) return null;
  if (!Object.hasOwn(v, 'maxAttempts') || !isNumber(v.maxAttempts)) return null;
  const validatorErrors = readStringArray(v, 'validatorErrors');
  if (validatorErrors === null) return null;
  const errorCategory = readNullableString(v, 'errorCategory');
  const terminalReason = readNullableString(v, 'terminalReason');
  if (!errorCategory.valid || !terminalReason.valid) return null;
  return {
    stageTaskId: v.stageTaskId,
    stageTaskKind: v.stageTaskKind,
    errorCategory: errorCategory.value,
    terminalReason: terminalReason.value,
    attemptCount: v.attemptCount,
    maxAttempts: v.maxAttempts,
    validatorErrors,
  };
}

function validateFailedHumanReview(v: unknown): FailedHumanReviewProjection | null {
  if (!isObject(v)) return null;
  const reasonCode = readNullableString(v, 'reasonCode');
  const detail = readNullableString(v, 'detail');
  const nextAction = readNullableString(v, 'nextAction');
  const sourceRunId = readNullableString(v, 'sourceRunId');
  const sourceArtifactId = readNullableString(v, 'sourceArtifactId');
  const createdAt = readNullableString(v, 'createdAt');
  if (!reasonCode.valid || !detail.valid || !nextAction.valid || !sourceRunId.valid || !sourceArtifactId.valid || !createdAt.valid) {
    return null;
  }
  const missingFields = Object.hasOwn(v, 'missingFields') && Array.isArray(v.missingFields)
    ? v.missingFields.filter((entry): entry is string => typeof entry === 'string')
    : [];
  return {
    reasonCode: reasonCode.value,
    detail: detail.value,
    missingFields,
    nextAction: nextAction.value,
    sourceRunId: sourceRunId.value,
    sourceArtifactId: sourceArtifactId.value,
    createdAt: createdAt.value,
  };
}

function validateFailedIdentityPreflight(v: unknown): FailedIdentityPreflightProjection | null {
  if (!isObject(v)) return null;
  const status = readNullableString(v, 'status');
  const reasonCode = readNullableString(v, 'reasonCode');
  const detail = readNullableString(v, 'detail');
  const nextAction = readNullableString(v, 'nextAction');
  const stage = readNullableString(v, 'stage');
  if (!status.valid || !reasonCode.valid || !detail.valid || !nextAction.valid || !stage.valid) return null;
  const generatedRaw = Object.hasOwn(v, 'generated') ? v.generated : null;
  if (generatedRaw !== null && typeof generatedRaw !== 'boolean') return null;
  return {
    status: status.value,
    reasonCode: reasonCode.value,
    detail: detail.value,
    nextAction: nextAction.value,
    stage: stage.value,
    generated: typeof generatedRaw === 'boolean' ? generatedRaw : null,
  };
}

function readNullableFiniteNumber(v: Record<string, unknown>, key: string): { valid: true; value: number | null } | { valid: false } {
  const result = readNullableNumber(v, key);
  if (!result.valid) return result;
  if (result.value !== null && !Number.isFinite(result.value)) return { valid: false };
  return result;
}

/**
 * A malformed field drops only this block (the capacity rows then read as
 * unavailable); it never fails the surrounding diagnostics and never coerces.
 */
function validateFailedOutputFailure(v: unknown): FailedOutputFailureProjection | null {
  if (!isObject(v)) return null;
  const finalFailureReason = readNullableString(v, 'finalFailureReason');
  const capSource = readNullableString(v, 'capSource');
  const actualChars = readNullableFiniteNumber(v, 'actualChars');
  const limitChars = readNullableFiniteNumber(v, 'limitChars');
  const estimatedInputTokens = readNullableFiniteNumber(v, 'estimatedInputTokens');
  const budgetTokens = readNullableFiniteNumber(v, 'budgetTokens');
  const recordedAt = readNullableString(v, 'recordedAt');
  if (
    !finalFailureReason.valid || !capSource.valid || !actualChars.valid
    || !limitChars.valid || !estimatedInputTokens.valid || !budgetTokens.valid
    || !recordedAt.valid
  ) {
    return null;
  }
  return {
    finalFailureReason: finalFailureReason.value,
    actualChars: actualChars.value,
    limitChars: limitChars.value,
    capSource: capSource.value,
    estimatedInputTokens: estimatedInputTokens.value,
    budgetTokens: budgetTokens.value,
    recordedAt: recordedAt.value,
  };
}

function validateFailedTaskDiagnostics(v: unknown): FailedTaskDiagnostics | null {
  if (!isObject(v)) return null;
  const validatorErrors = readStringArray(v, 'validatorErrors');
  if (validatorErrors === null) return null;
  const terminalReason = readNullableString(v, 'terminalReason');
  const terminalErrorCategory = readNullableString(v, 'terminalErrorCategory');
  if (!terminalReason.valid || !terminalErrorCategory.valid) return null;
  const outputFailure = Object.hasOwn(v, 'outputFailure') ? validateFailedOutputFailure(v.outputFailure) : null;
  const failedStage = Object.hasOwn(v, 'failedStage') ? validateFailedStageProjection(v.failedStage) : null;
  const humanReview = Object.hasOwn(v, 'humanReview') ? validateFailedHumanReview(v.humanReview) : null;
  const identityPreflight = Object.hasOwn(v, 'identityPreflight') ? validateFailedIdentityPreflight(v.identityPreflight) : null;
  const evidenceSummary = Object.hasOwn(v, 'evidenceSummary') && Array.isArray(v.evidenceSummary)
    ? v.evidenceSummary.filter((entry): entry is string => typeof entry === 'string')
    : [];
  return {
    terminalReason: terminalReason.value,
    terminalErrorCategory: terminalErrorCategory.value,
    validatorErrors,
    outputFailure,
    failedStage,
    humanReview,
    identityPreflight,
    evidenceSummary,
  };
}

export function validateFailedTaskDetail(v: unknown): FailedTaskDetailData | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'task') || !isObject(v.task)) return null;
  if (!Object.hasOwn(v, 'runs') || !Array.isArray(v.runs)) return null;
  const t = v.task;
  if (!Object.hasOwn(t, 'taskId') || !isString(t.taskId)) return null;
  if (!Object.hasOwn(t, 'taskKind') || !isString(t.taskKind)) return null;
  if (!Object.hasOwn(t, 'status') || !isString(t.status)) return null;
  if (!Object.hasOwn(t, 'createdAt') || !isString(t.createdAt)) return null;
  // updatedAt is required on the server's TaskRecord (typebox: no .optional())
  // — required here too, so contract drift reaches the validation-error state
  // instead of a silently partial record (rc-3).
  if (!Object.hasOwn(t, 'updatedAt') || !isString(t.updatedAt)) return null;
  if (!Object.hasOwn(t, 'attemptCount') || !isNumber(t.attemptCount)) return null;
  if (!Object.hasOwn(t, 'maxAttempts') || !isNumber(t.maxAttempts)) return null;
  const taskLastError = readNullableString(t, 'lastError');
  if (!taskLastError.valid) return null;
  const topLastError = readNullableString(v, 'lastError');
  if (!topLastError.valid) return null;
  const runs = validateArray(v.runs, validateFailedTaskDetailRun);
  if (runs === null) return null;
  // rc-6-lineage-consistency: every run must belong to THIS task — a detail
  // response mixing another task's runs would display foreign failure reasons.
  for (const run of runs) {
    if (run.taskId !== t.taskId) return null;
  }
  // P1-3: optional structured diagnostics. An invalid block is DROPPED (never
  // fails the whole detail) — the summary falls back to run/task facts, and
  // the page still shows a truthful (if less specific) failure picture.
  let diagnostics: FailedTaskDiagnostics | undefined;
  if (Object.hasOwn(v, 'diagnostics')) {
    diagnostics = validateFailedTaskDiagnostics(v.diagnostics) ?? undefined;
  }
  return {
    taskId: t.taskId,
    taskKind: t.taskKind,
    status: t.status,
    createdAt: t.createdAt,
    updatedAt: t.updatedAt,
    attemptCount: t.attemptCount,
    maxAttempts: t.maxAttempts,
    lastError: topLastError.value ?? taskLastError.value,
    runs,
    ...(diagnostics !== undefined ? { diagnostics } : {}),
  };
}

// ── Recovery result (Governance Recovery Actions v1) ─────────────────────────

export interface RecoveryPlanData {
  snapshot: string;
  members: { taskId: string; status: string; attemptCount: number; maxAttempts: number }[];
}

export function validateRecoveryPlan(v: unknown): RecoveryPlanData | null {
  if (!isObject(v) || !isString(v.snapshot) || !/^[a-f0-9]{64}$/.test(v.snapshot) || !Array.isArray(v.members)) return null;
  const members: RecoveryPlanData['members'] = [];
  for (const member of v.members) {
    if (!isObject(member) || !isString(member.taskId) || !isString(member.status) ||
        !isNumber(member.attemptCount) || !Number.isSafeInteger(member.attemptCount) || member.attemptCount < 0 ||
        !isNumber(member.maxAttempts) || !Number.isSafeInteger(member.maxAttempts) || member.maxAttempts < 1) return null;
    if (members.some(previous => previous.taskId === member.taskId)) return null;
    members.push({ taskId: member.taskId, status: member.status, attemptCount: member.attemptCount, maxAttempts: member.maxAttempts });
  }
  if (members.length === 0 || !members.some(member => member.status === 'failed')) return null;
  return { snapshot: v.snapshot, members };
}

export interface RecoveryResultData {
  taskId: string;
  previousStatus: string;
  newStatus: string;
  /** 'recovered' (failed→pending) | 'requeued' (needs_human_review→pending) */
  result: string;
  /** True when the recovery force-reset an exhausted attempt budget */
  forceApplied?: boolean;
  recoveredTaskIds?: string[];
  auditProjectionFailedTaskIds?: string[];
  nextAction?: string;
}

export function validateRecoveryResult(v: unknown): RecoveryResultData | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'taskId') || !isString(v.taskId)) return null;
  if (!Object.hasOwn(v, 'previousStatus') || !isString(v.previousStatus)) return null;
  if (!Object.hasOwn(v, 'newStatus') || !isString(v.newStatus)) return null;
  if (!Object.hasOwn(v, 'result') || !isString(v.result)) return null;
  const result: RecoveryResultData = {
    taskId: v.taskId,
    previousStatus: v.previousStatus,
    newStatus: v.newStatus,
    result: v.result,
  };
  if (Object.hasOwn(v, 'forceApplied')) {
    if (!isBoolean(v.forceApplied)) return null;
    result.forceApplied = v.forceApplied;
  }
  for (const key of ['recoveredTaskIds', 'auditProjectionFailedTaskIds'] as const) {
    if (Object.hasOwn(v, key)) {
      if (!Array.isArray(v[key]) || !v[key].every(isString)) return null;
      result[key] = v[key];
    }
  }
  if (Object.hasOwn(v, 'nextAction')) {
    if (!isString(v.nextAction)) return null;
    result.nextAction = v.nextAction;
  }
  return result;
}

export function validateGovernanceQueue(v: unknown): GovernanceQueueData | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'pendingReviewCount') || !isNumber(v.pendingReviewCount)) return null;
  if (!Object.hasOwn(v, 'behaviorDeviationCount') || !isNumber(v.behaviorDeviationCount)) return null;
  if (!Object.hasOwn(v, 'stagnationSignals') || !Array.isArray(v.stagnationSignals)) return null;
  if (!Object.hasOwn(v, 'governanceState') || !isString(v.governanceState)) return null;
  if (!VALID_GOVERNANCE_STATES.has(v.governanceState)) return null;
  if (!Object.hasOwn(v, 'stateReasonCode') || !isString(v.stateReasonCode)) return null;
  if (!VALID_STATE_REASON_CODES.has(v.stateReasonCode)) return null;
  if (!Object.hasOwn(v, 'nextActionCode') || !isString(v.nextActionCode)) return null;
  if (!VALID_NEXT_ACTION_CODES.has(v.nextActionCode)) return null;
  if (!Object.hasOwn(v, 'stateReason') || !isString(v.stateReason)) return null;
  if (!Object.hasOwn(v, 'nextAction') || !isString(v.nextAction)) return null;

  const signals = validateArray(v.stagnationSignals, validateStagnationSignal);
  if (signals === null) return null;

  const result: GovernanceQueueData = {
    pendingReviewCount: v.pendingReviewCount,
    behaviorDeviationCount: v.behaviorDeviationCount,
    stagnationSignals: signals,
    governanceState: VALID_GOVERNANCE_STATES.has(v.governanceState)
      ? v.governanceState as 'none' | 'in_progress' | 'owner_review_ready' | 'degraded'
      : 'none',
    stateReasonCode: v.stateReasonCode,
    nextActionCode: v.nextActionCode,
    stateReason: v.stateReason,
    nextAction: v.nextAction,
  };

  // Optional fields — fail loud when present but wrong type (ERR-009)
  if (Object.hasOwn(v, 'pendingPrincipleIds')) {
    if (!Array.isArray(v.pendingPrincipleIds) || !v.pendingPrincipleIds.every(isString)) return null;
    result.pendingPrincipleIds = v.pendingPrincipleIds;
  }
  if (Object.hasOwn(v, 'inProgressSummary')) {
    if (!isString(v.inProgressSummary)) return null;
    result.inProgressSummary = v.inProgressSummary;
  }
  if (Object.hasOwn(v, 'degradedSignals')) {
    if (!Array.isArray(v.degradedSignals)) return null;
    const ds = validateArray(v.degradedSignals, validateDegradedSignal);
    if (ds === null) return null;
    result.degradedSignals = ds;
  }
  if (Object.hasOwn(v, 'note')) {
    if (!isString(v.note)) return null;
    result.note = v.note;
  }
  if (Object.hasOwn(v, 'generatedAt')) {
    if (!isString(v.generatedAt)) return null;
    result.generatedAt = v.generatedAt;
  }
  // PRI-380: evidence in progress count
  if (Object.hasOwn(v, 'evidenceInProgressCount')) {
    if (!isNumber(v.evidenceInProgressCount)) return null;
    result.evidenceInProgressCount = v.evidenceInProgressCount;
  }
  // Governance Recovery Actions v1: needs_human_review task count
  if (Object.hasOwn(v, 'pendingHumanReviewCount')) {
    if (!isNumber(v.pendingHumanReviewCount)) return null;
    result.pendingHumanReviewCount = v.pendingHumanReviewCount;
  }
  // Wave 4: gate blocks today (seconds-level auto-blocks)
  if (Object.hasOwn(v, 'gateBlocksToday')) {
    if (!isNumber(v.gateBlocksToday)) return null;
    result.gateBlocksToday = v.gateBlocksToday;
  }
  return result;
}
