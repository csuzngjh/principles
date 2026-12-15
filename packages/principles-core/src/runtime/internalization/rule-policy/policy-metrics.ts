/**
 * Policy metrics and the refinement trigger (Requirement 17.1/17.2, design §17).
 *
 * Pure functions: every input is a plain value the caller has already read from the
 * Decision_Ledger, the session counters, the label store, and the waiver records.
 * This module never opens a database and never becomes a second fact source — the
 * ledger remains the single authority (P4).
 *
 * Definitions (fixed here so every consumer computes the same numbers):
 * - window: rolling `windowDays` ending at `now`; default 14 days. Records outside
 *   the window are ignored, so callers may pass unfiltered rows.
 * - trigger rate: applicable judgements whose expression evaluated `true`,
 *   divided by all applicable judgments in the same time window. `null` when the rule was never applicable in the window — a rule
 *   that never ran has no measurable trigger behavior, and 0 would falsely read
 *   as "never blocks".
 * - compliance rate: among sessions with at least one remind/block/waived decision,
 *   the share where the SAME session later records a `satisfied` decision after the
 *   first blocking conclusion — the obligation was met after the intervention.
 *   `null` when no session was reminded or blocked.
 * - appeal rate: appeal events divided by appeal-eligible decisions (remind, block
 *   or waived — the conclusions an Owner or agent can appeal). `null` when there
 *   were no appeal-eligible decisions.
 * - false positives / missed: Owner or offline-review labels created in the window.
 */
export const POLICY_METRICS_DEFAULT_WINDOW_DAYS = 14;

/** Minimal structural shape of one ledger decision row; store records satisfy it unchanged. */
export interface MetricsDecisionInput {
  readonly hostSessionId: string;
  readonly projectWorkspacePath?: string;
  readonly hostKind?: string;
  readonly advisoryDelivered?: boolean;
  readonly decidedAt: string;
  readonly exprResult: 'true' | 'false' | 'unknown';
  readonly conclusion: 'unknown' | 'satisfied' | 'waived' | 'observe' | 'remind' | 'block';
}

/** Minimal structural shape of one label row; only the fields the metrics read. */
export interface MetricsLabelInput {
  readonly targetKind?: string;
  readonly targetId?: string;
  readonly label: 'correct_block' | 'false_positive' | 'missed' | 'substantive' | 'perfunctory' | 'unclear';
  readonly createdAt: string;
}

/** One appeal (waiver) event; the caller reads these from the mode store's waiver records. */
export interface MetricsAppealInput {
  readonly appealedAt: string;
}

export interface PolicyMetricsInput {
  readonly decisions: readonly MetricsDecisionInput[];
  /** Count of applicable ledger events inside the same time window, or `null` when history is incomplete. */
  readonly applicableCount: number | null;
  readonly labels: readonly MetricsLabelInput[];
  readonly appeals: readonly MetricsAppealInput[];
  readonly now: Date;
  readonly windowDays?: number;
}

export interface PolicyMetrics {
  readonly windowDays: number;
  readonly applicableCount: number | null;
  readonly triggeredCount: number;
  readonly triggerRate: number | null;
  readonly remindedSessionCount: number;
  readonly compliantSessionCount: number;
  readonly complianceRate: number | null;
  readonly appealCount: number;
  readonly appealEligibleCount: number;
  readonly appealRate: number | null;
  readonly falsePositiveCount: number;
  readonly missedCount: number;
}

const APPEAL_ELIGIBLE = new Set(['remind', 'block', 'waived']);
const BLOCKING = new Set(['remind', 'block', 'waived']);

function inWindow(iso: string, windowStartMs: number, nowMs: number): boolean {
  const ms = Date.parse(iso);
  return Number.isFinite(ms) && ms >= windowStartMs && ms <= nowMs;
}

export function computePolicyMetrics(input: PolicyMetricsInput): PolicyMetrics {
  const windowDays = input.windowDays ?? POLICY_METRICS_DEFAULT_WINDOW_DAYS;
  const nowMs = input.now.getTime();
  const windowStartMs = nowMs - windowDays * 24 * 60 * 60 * 1000;

  const decisions = input.decisions.filter((decision) => inWindow(decision.decidedAt, windowStartMs, nowMs));
  const labels = input.labels.filter((label) => inWindow(label.createdAt, windowStartMs, nowMs));
  // Repeated submissions for one physical decision must not create a second
  // independent example. Count only unambiguous labels for an identified target.
  const votes = new Map<string, Set<MetricsLabelInput['label']>>();
  labels.forEach((item, index) => {
    const key = item.targetId === undefined ? String(index) : JSON.stringify([item.targetKind, item.targetId]);
    const values = votes.get(key) ?? new Set<MetricsLabelInput['label']>();
    values.add(item.label);
    votes.set(key, values);
  });
  const countLabels = (label: MetricsLabelInput['label']) =>
    [...votes.values()].filter(values => values.size === 1 && values.has(label)).length;
  const appeals = input.appeals.filter((appeal) => inWindow(appeal.appealedAt, windowStartMs, nowMs));

  const triggeredCount = decisions.filter((decision) => decision.exprResult === 'true').length;
  const triggerRate = input.applicableCount === null || input.applicableCount === 0 ? null : triggeredCount / input.applicableCount;

  // Compliance: per session, a satisfied decision strictly after the first blocking conclusion.
  const sessionKey = (decision: MetricsDecisionInput) =>
    JSON.stringify([decision.hostKind, decision.projectWorkspacePath, decision.hostSessionId]);
  const firstBlockingAt = new Map<string, number>();
  for (const decision of decisions) {
    if (!BLOCKING.has(decision.conclusion) || (decision.conclusion === 'remind' && decision.advisoryDelivered === false)) continue;
    const ms = Date.parse(decision.decidedAt);
    const current = firstBlockingAt.get(sessionKey(decision));
    if (current === undefined || ms < current) firstBlockingAt.set(sessionKey(decision), ms);
  }
  const remindedSessionCount = firstBlockingAt.size;
  let compliantSessionCount = 0;
  for (const [sessionId, blockingMs] of firstBlockingAt) {
    const satisfied = decisions.some(
      (decision) => sessionKey(decision) === sessionId
        && decision.conclusion === 'satisfied'
        && Date.parse(decision.decidedAt) > blockingMs,
    );
    if (satisfied) compliantSessionCount += 1;
  }
  const complianceRate = remindedSessionCount === 0 ? null : compliantSessionCount / remindedSessionCount;

  const appealEligibleCount = decisions.filter((decision) => APPEAL_ELIGIBLE.has(decision.conclusion)).length;
  const appealRate = appealEligibleCount === 0 ? null : appeals.length / appealEligibleCount;

  return {
    windowDays,
    applicableCount: input.applicableCount,
    triggeredCount,
    triggerRate,
    remindedSessionCount,
    compliantSessionCount,
    complianceRate,
    appealCount: appeals.length,
    appealEligibleCount,
    appealRate,
    falsePositiveCount: countLabels('false_positive'),
    missedCount: countLabels('missed'),
  };
}

export type RefineReason = 'appeal_rate' | 'false_positives' | 'missed' | 'trigger_rate' | 'manual_request';

export interface ShouldRefineInput {
  readonly metrics: PolicyMetrics;
  /** Trigger-rate budget for the workspace strictness level: the caller resolves it from the single authoritative STRICTNESS_TRIGGER_BUDGETS in artificer-policy-generation (keyed by the workspace strictness levels loose/medium/strict). */
  readonly strictnessBudget: number;
  readonly manualRequest?: boolean;
  /** A challenger trial in flight suppresses every trigger (design §17: no parallel refinement). */
  readonly challengerActive?: boolean;
}

export interface ShouldRefineResult {
  readonly refine: boolean;
  readonly reasons: readonly RefineReason[];
  readonly suppressedByChallenger: boolean;
}

/**
 * Refinement triggers (design §17, thresholds are not negotiable locally):
 * appeal rate above 30% with at least 5 appeals; false positives >= 2; missed >= 1;
 * trigger rate above the strictness budget; Owner manual request.
 */
export function shouldRefine(input: ShouldRefineInput): ShouldRefineResult {
  const reasons: RefineReason[] = [];
  const { metrics } = input;
  if (metrics.appealRate !== null && metrics.appealRate > 0.30 && metrics.appealCount >= 5) reasons.push('appeal_rate');
  if (metrics.falsePositiveCount >= 2) reasons.push('false_positives');
  if (metrics.missedCount >= 1) reasons.push('missed');
  if (metrics.triggerRate !== null && metrics.triggerRate > input.strictnessBudget) reasons.push('trigger_rate');
  if (input.manualRequest === true) reasons.push('manual_request');
  const suppressedByChallenger = input.challengerActive === true && reasons.length > 0;
  return {
    refine: reasons.length > 0 && input.challengerActive !== true,
    reasons: suppressedByChallenger ? [] : reasons,
    suppressedByChallenger,
  };
}
