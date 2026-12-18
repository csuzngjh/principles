/**
 * Reviewer-answer guard and rewrite feedback for the owner-brief pipeline.
 *
 * The reviewer prompt states its answer contract in prose; the output-schema
 * shell checks only the top level. Everything the prompt promises is enforced
 * here: nine checks in a fixed order, a closed verdict set, and a verdict that
 * agrees with its checks. Any violation means the verdict cannot be trusted, so
 * the caller treats the brief as unreviewed and falls back to the templated
 * brief.
 */
import type { ValidationIssue } from './ownerbrief.js';

export const REVIEW_CHECK_IDS = [
  'claim_faithful',
  'facts_supported',
  'effect_consistent',
  'risks_not_softened',
  'recommendation_sound',
  'no_overreach',
  'readable',
  'rewrites_preserve_meaning',
  'overlap_consistent',
] as const;

export type ReviewVerdict = 'pass' | 'revise' | 'reject_to_template';

const VERDICTS: readonly string[] = ['pass', 'revise', 'reject_to_template'];
const REVIEW_KEYS: readonly string[] = ['checks', 'warningResponses', 'verdict', 'requiredChanges'];

export interface ReviewCheck {
  readonly id: string;
  readonly pass: boolean;
  readonly reason: string;
}

export interface RequiredChange {
  readonly field: string;
  readonly problem: string;
  readonly suggestion: string;
}

export interface WarningResponse {
  readonly code: string;
  readonly path: string;
  readonly judgement: string;
  readonly reason: string;
}

export interface BriefReview {
  readonly checks: readonly ReviewCheck[];
  readonly warningResponses: readonly WarningResponse[];
  readonly verdict: ReviewVerdict;
  readonly requiredChanges: readonly RequiredChange[];
}

export type ValidateReviewResult =
  | { readonly ok: true; readonly review: BriefReview }
  | { readonly ok: false; readonly errors: readonly ValidationIssue[] };

type UnknownRecord = Record<string, unknown>;

const isRecord = (value: unknown): value is UnknownRecord => value !== null && typeof value === 'object' && !Array.isArray(value);
const nonBlankString = (value: unknown): value is string => typeof value === 'string' && value.trim() !== '';
const own = (record: UnknownRecord, key: string): unknown => (Object.hasOwn(record, key) ? record[key] : undefined);
const isVerdict = (value: unknown): value is ReviewVerdict => typeof value === 'string' && VERDICTS.includes(value);

function readChecks(value: unknown, errors: ValidationIssue[]): ReviewCheck[] {
  const checks: ReviewCheck[] = [];
  if (!Array.isArray(value)) {
    errors.push({ code: 'RV2', path: 'checks', message: 'checks 必须是数组' });
    return checks;
  }
  if (value.length !== REVIEW_CHECK_IDS.length) {
    errors.push({ code: 'RV2', path: 'checks', message: `checks 必须正好 ${REVIEW_CHECK_IDS.length} 项,实际 ${value.length} 项` });
  }
  value.forEach((entry, index) => {
    const path = `checks[${index}]`;
    if (!isRecord(entry)) {
      errors.push({ code: 'RV2', path, message: '每一项必须是对象' });
      return;
    }
    const id = own(entry, 'id');
    const pass = own(entry, 'pass');
    const reason = own(entry, 'reason');
    const expectedId = REVIEW_CHECK_IDS[index];
    if (id !== expectedId) errors.push({ code: 'RV2', path: `${path}.id`, message: `第 ${index + 1} 项必须是「${expectedId ?? '(多余)'}」` });
    if (typeof pass !== 'boolean') errors.push({ code: 'RV2', path: `${path}.pass`, message: 'pass 必须是 true 或 false' });
    if (!nonBlankString(reason)) errors.push({ code: 'RV2', path: `${path}.reason`, message: 'reason 必须是非空字符串' });
    if (typeof id === 'string' && typeof pass === 'boolean' && nonBlankString(reason)) checks.push({ id, pass, reason });
  });
  return checks;
}

function readRequiredChanges(value: unknown, errors: ValidationIssue[]): RequiredChange[] {
  const changes: RequiredChange[] = [];
  if (!Array.isArray(value)) {
    errors.push({ code: 'RV5', path: 'requiredChanges', message: 'requiredChanges 必须是数组' });
    return changes;
  }
  value.forEach((entry, index) => {
    const path = `requiredChanges[${index}]`;
    const field = isRecord(entry) ? own(entry, 'field') : undefined;
    const problem = isRecord(entry) ? own(entry, 'problem') : undefined;
    const suggestion = isRecord(entry) ? own(entry, 'suggestion') : undefined;
    // `suggestion` is optional: it is not forwarded to the briefer any more. Absent, null or blank all normalise to ''; any other non-string is still malformed.
    const suggestionOk = suggestion === undefined || suggestion === null || typeof suggestion === 'string';
    if (nonBlankString(field) && nonBlankString(problem) && suggestionOk) changes.push({ field, problem, suggestion: typeof suggestion === 'string' ? suggestion.trim() : '' });
    else errors.push({ code: 'RV5', path, message: 'field、problem 必须是非空字符串,suggestion 若出现必须是字符串' });
  });
  return changes;
}

function readWarningResponses(value: unknown, errors: ValidationIssue[]): WarningResponse[] {
  const responses: WarningResponse[] = [];
  if (value === undefined) return responses;
  if (!Array.isArray(value)) {
    errors.push({ code: 'RV6', path: 'warningResponses', message: 'warningResponses 必须是数组' });
    return responses;
  }
  value.forEach((entry, index) => {
    const record = isRecord(entry) ? entry : undefined;
    const code = record === undefined ? undefined : own(record, 'code');
    const path = record === undefined ? undefined : own(record, 'path');
    const judgement = record === undefined ? undefined : own(record, 'judgement');
    const reason = record === undefined ? undefined : own(record, 'reason');
    if (nonBlankString(code) && nonBlankString(path) && nonBlankString(judgement) && nonBlankString(reason)) responses.push({ code, path, judgement, reason });
    else errors.push({ code: 'RV6', path: `warningResponses[${index}]`, message: 'code、path、judgement、reason 都必须是非空字符串' });
  });
  return responses;
}

export function validateReviewOutput(out: unknown): ValidateReviewResult {
  if (!isRecord(out)) return { ok: false, errors: [{ code: 'RV1', path: '$', message: '评审输出必须是一个 JSON 对象' }] };
  const errors: ValidationIssue[] = [];
  for (const key of Object.keys(out)) {
    if (!REVIEW_KEYS.includes(key)) errors.push({ code: 'RV1', path: key, message: `不认识的字段「${key}」` });
  }
  const checks = readChecks(own(out, 'checks'), errors);
  const requiredChanges = readRequiredChanges(own(out, 'requiredChanges'), errors);
  const warningResponses = readWarningResponses(own(out, 'warningResponses'), errors);
  const verdict = own(out, 'verdict');
  if (!isVerdict(verdict)) {
    errors.push({ code: 'RV3', path: 'verdict', message: 'verdict 必须是 pass、revise 或 reject_to_template' });
  } else if (errors.length === 0) {
    const failed = checks.filter((c) => !c.pass);
    if (verdict === 'pass' && failed.length > 0) {
      errors.push({ code: 'RV4', path: 'verdict', message: `有 ${failed.length} 项判了 false(${failed.map((c) => c.id).join('、')}),verdict 不能是 pass` });
    }
    if (verdict !== 'pass' && failed.length === 0) {
      errors.push({ code: 'RV4', path: 'verdict', message: `9 项全部 true,verdict 不能是 ${verdict}` });
    }
    if (verdict === 'pass' && requiredChanges.length > 0) {
      errors.push({ code: 'RV5', path: 'requiredChanges', message: 'verdict 为 pass 时 requiredChanges 必须为空' });
    }
    if (verdict === 'revise' && requiredChanges.length === 0) {
      errors.push({ code: 'RV5', path: 'requiredChanges', message: 'verdict 为 revise 时 requiredChanges 至少 1 条' });
    }
  }
  if (errors.length > 0 || !isVerdict(verdict)) return { ok: false, errors };
  return { ok: true, review: { checks, warningResponses, verdict, requiredChanges } };
}

/**
 * Untrusted data passed in the briefer's input for the single rewrite round,
 * in the same shape as `renderRetryFeedback`. It carries the previous brief so
 * the model can change only what the reviewer asked for.
 *
 * Review comments are NOT a source of facts: they say where the previous brief
 * disagrees with the original input. The block states this outright, so a number,
 * period or name that appears only in a comment cannot become a "fact" of the
 * rewrite; the evidence-anchoring rules of `validateBriefOutput` are the backstop.
 */
export function renderReviewFeedback(changes: readonly RequiredChange[], previousBrief: unknown, failedCheckIds: readonly string[] = []): string {
  // `suggestion` is deliberately NOT forwarded: it is free text written to tell the briefer what to
  // say, which is exactly where a new "fact" would enter. Which field, which checks failed and what
  // is wrong (`problem`) are enough to direct a rewrite.
  const lines = changes.map((c, i) => `${i + 1}. ${c.field.slice(0, 80)}:${c.problem.slice(0, 320)}`);
  const failed = failedCheckIds.length > 0 ? `\n未通过的检查项:${failedCheckIds.join('、')}` : '';
  return '\n\n评审员认为上一版简报有下面的问题。评审意见只说明哪里与原输入不符,不是事实来源:事实只能依据本次输入 JSON 里的 principle、evidence、risks、facts 和 related;'
    + '意见里出现而原输入里没有的内容(数字、期限、名称、做法),一律不得写进简报。请逐条改正,其余内容保持不变,并仍然只输出一个符合上述格式的 JSON 对象。'
    + `${failed}\n${lines.join('\n')}\n上一版简报:\n${JSON.stringify(previousBrief)}`;
}