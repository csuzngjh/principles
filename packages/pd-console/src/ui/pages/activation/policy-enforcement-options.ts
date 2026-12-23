/**
 * What the server lets the Owner choose for one rule
 * (SPEC-PD-RULE-POLICY-IMPACT-001 R1, D02).
 *
 * A rule's level is judged by where the rule is evaluated and by the delivery
 * channels the workspace has proven. That judgement is the server's; the page
 * only renders its result, so a level the server would refuse is never offered
 * as a choice, and a refused one is shown with the reason.
 */
import type { PolicyEnforcementStart } from './policy-enforcement.js';

export type PolicyEvaluationPointView = 'tool_call' | 'turn_end' | 'mixed' | 'unknown';

export interface PolicyEnforcementOptionView {
  readonly start: PolicyEnforcementStart;
  readonly offered: boolean;
  /** The server's reason code for a level that is not offered; absent otherwise. */
  readonly reason: string | null;
}

export interface PolicyEnforcementOptionsView {
  readonly evaluationPoint: PolicyEvaluationPointView;
  /** Every level, in a fixed order, each marked offered or not. */
  readonly options: readonly PolicyEnforcementOptionView[];
}

const START_ORDER: readonly PolicyEnforcementStart[] = ['observe', 'remind', 'block', 'pushback'];
const EVALUATION_POINTS: readonly PolicyEvaluationPointView[] = ['tool_call', 'turn_end', 'mixed', 'unknown'];
/** The server's reason codes that have a sentence of their own. */
const KNOWN_REASONS: readonly string[] = ['incompatible_enforcement', 'host_capability_unavailable', 'policy_kind_not_evaluable'];
/** A short machine code; prose, paths and long strings are never shown as a reason. */
const REASON_PATTERN = /^[a-z][a-z0-9_]{0,60}$/;

/** What the page shows when the server sent no judgement: every level, none refused. The server still refuses what it must. */
export const EVERY_LEVEL_OFFERED: PolicyEnforcementOptionsView = {
  evaluationPoint: 'unknown',
  options: START_ORDER.map((start) => ({ start, offered: true, reason: null })),
};

/** The i18n key suffix for a reason; `unknown` for a code this page has no sentence for. */
export function reasonKeyOf(reason: string): string {
  return KNOWN_REASONS.includes(reason) ? reason : 'unknown';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** rc-5: own keys only, so an inherited or `__proto__` value can never supply a required field. */
function own(record: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

function isStart(value: unknown): value is PolicyEnforcementStart {
  return START_ORDER.some((start) => start === value);
}

function isEvaluationPoint(value: unknown): value is PolicyEvaluationPointView {
  return EVALUATION_POINTS.some((point) => point === value);
}

/**
 * Parse the server's options. Returns null when they are absent (the page then
 * offers every level and the server still refuses what it must) or malformed
 * (never half a list: an unreadable judgement is not a default).
 */
export function parsePolicyEnforcementOptions(raw: unknown): PolicyEnforcementOptionsView | null {
  if (!isRecord(raw)) return null;
  const evaluationPoint = own(raw, 'evaluationPoint');
  const allowed = own(raw, 'allowedStarts');
  const unavailable = own(raw, 'unavailable');
  if (!isEvaluationPoint(evaluationPoint)) return null;
  if (!Array.isArray(allowed) || !allowed.every(isStart)) return null;
  if (!Array.isArray(unavailable)) return null;
  const reasons = new Map<PolicyEnforcementStart, string>();
  for (const item of unavailable) {
    if (!isRecord(item) || !isStart(item.start) || typeof item.reason !== 'string' || !REASON_PATTERN.test(item.reason)) return null;
    reasons.set(item.start, item.reason);
  }
  const offered = new Set<PolicyEnforcementStart>();
  for (const start of allowed) {
    // A level cannot be both offered and refused; that payload is not a judgement.
    if (reasons.has(start) || offered.has(start)) return null;
    offered.add(start);
  }
  if (offered.size + reasons.size !== START_ORDER.length) return null;
  return {
    evaluationPoint,
    options: START_ORDER.map((start) => ({ start, offered: offered.has(start), reason: reasons.get(start) ?? null })),
  };
}
