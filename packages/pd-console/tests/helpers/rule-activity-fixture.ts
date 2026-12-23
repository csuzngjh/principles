/**
 * Fixtures for the `GET /api/rule-policy/activity` shape the UI parses
 * (SPEC-PD-RULE-POLICY-IMPACT-001 R2). Every verdict count has a category, and
 * an entry's `impact` agrees with its counts, as the server guarantees and the
 * parser checks.
 */
import type { UiOutcomeCounts, UiRuleActivityImpact } from '../../src/ui/pages/activation/rule-activity.js';

export const ZERO_COUNTS: UiOutcomeCounts = {
  followed: 0,
  not_triggered: 0,
  recorded_only: 0,
  reminded: 0,
  reminder_undelivered: 0,
  blocked: 0,
  unexecutable: 0,
  pushback_requested: 0,
  pushback_undelivered: 0,
  pushback_would_send: 0,
  waived: 0,
  undecidable: 0,
};

export function withCounts(partial: Partial<UiOutcomeCounts> = {}): UiOutcomeCounts {
  return { ...ZERO_COUNTS, ...partial };
}

type ImpactOverrides = Partial<Omit<UiRuleActivityImpact, 'evaluated' | 'notTriggered' | 'undecidable' | 'blockDecisions'>> & {
  counts?: UiOutcomeCounts;
};

/**
 * An `impact` consistent with the counts and with the server's rules: no
 * restriction unless one is given, the unit read from the evaluation point, and
 * `confirmedBlocks` / `hostBlockConfirmation` only where they apply.
 */
export function impactOf(overrides: ImpactOverrides = {}): UiRuleActivityImpact {
  const { counts = ZERO_COUNTS, ...rest } = overrides;
  const evaluationPoint = rest.evaluationPoint ?? 'tool_call';
  const configuredStart = rest.configuredStart ?? 'remind';
  const restriction = rest.restriction === undefined ? null : rest.restriction;
  const unit = rest.unit ?? (evaluationPoint === 'turn_end' ? 'turn' : evaluationPoint === 'tool_call' ? 'call' : 'unknown');
  // The server counts the verdicts that concluded "block": for a rule judged after the turn those are the unexecutable ones.
  const blockDecisions = evaluationPoint === 'turn_end' ? counts.unexecutable : counts.blocked;
  return {
    hosts: [],
    evaluationPoint,
    configuredStart,
    effectiveAction: restriction === null ? configuredStart : null,
    restriction,
    unit,
    evaluated: Object.values(counts).reduce((sum, value) => sum + value, 0),
    notTriggered: counts.not_triggered,
    undecidable: counts.undecidable,
    blockDecisions,
    confirmedBlocks: unit === 'turn' ? 0 : null,
    hostBlockConfirmation: unit === 'call' ? 'unavailable' : null,
    pushbackAttempts: 0,
    behaviorChange: 'unknown',
    nextAction: restriction === null ? null : 'review_enforcement',
    ...rest,
  };
}
