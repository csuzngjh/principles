/** RulePolicy challenger-trial pure logic (Requirement 17.5): comparison and completion math. */
import type { PdLocale } from './cognitive-acts.js';
import { explainExpression } from './policy-messages.js';
import type { RulePolicyV2 } from './rule-policy.js';

export const CHALLENGER_TRIAL_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
export const CHALLENGER_TRIAL_APPLICABLE_BUDGET = 50;

export interface ChallengerComparisonDecision {
  readonly decisionId: string;
  readonly mode: 'live' | 'shadow' | 'challenger';
  readonly hostKind: string;
  readonly projectWorkspacePath: string;
  readonly hostSessionId: string;
  readonly toolCallId: string;
  readonly decidedAt: string;
  readonly conclusion: 'unknown' | 'satisfied' | 'waived' | 'observe' | 'remind' | 'block';
  readonly trace?: { readonly notes?: readonly string[] };
}

export interface ChallengerDecisionDiff {
  readonly hostKind: string;
  readonly projectWorkspacePath: string;
  readonly hostSessionId: string;
  readonly toolCallId: string;
  readonly liveConclusion: ChallengerComparisonDecision['conclusion'];
  readonly challengerConclusion: ChallengerComparisonDecision['conclusion'];
  readonly liveReason: string | null;
  readonly challengerReason: string | null;
  readonly decidedAt: string;
}

/** One unpaired ledger row: the call only one side judged (display-bounded sample). */
export interface ChallengerUnpairedDecision {
  readonly hostKind: string;
  readonly hostSessionId: string;
  readonly toolCallId: string;
  readonly conclusion: ChallengerComparisonDecision['conclusion'];
  readonly decidedAt: string;
}

export interface PolicyChallengerComparison {
  readonly liveDecisions: number;
  readonly challengerDecisions: number;
  readonly pairedDecisions: number;
  /** Only live decisions can receive Owner labels. Unreviewed pairs are unknown. */
  readonly reviewedLiveBlocks: number;
  readonly disputedLiveBlocks: number;
  readonly liveFalsePositives: number | null;
  readonly missedCorrectBlocks: number | null;
  readonly retainedFalsePositives: number | null;
  readonly liveUnknown: number;
  readonly challengerUnknown: number;
  readonly liveReminders: number;
  readonly challengerReminders: number;
  readonly unchanged: number;
  readonly changed: number;
  readonly liveBlocks: number;
  readonly challengerBlocks: number;
  readonly moreBlocks: number;
  readonly fewerBlocks: number;
  /** Calls only the live version judged (never a diff row); a large value means the challenger skipped calls the live rule acted on. */
  readonly liveOnly: number;
  /** Calls only the challenger judged. */
  readonly challengerOnly: number;
  readonly liveOnlySamples: readonly ChallengerUnpairedDecision[];
  readonly challengerOnlySamples: readonly ChallengerUnpairedDecision[];
  readonly diffs: readonly ChallengerDecisionDiff[];
}

export type ChallengerTrialStatus =
  | { readonly complete: false; readonly elapsedMs: number; readonly applicableJudgments: number; readonly remainingMs: number; readonly remainingJudgments: number }
  | { readonly complete: true; readonly reason: 'time_window' | 'judgment_budget'; readonly elapsedMs: number; readonly applicableJudgments: number };

function decisionKey(decision: ChallengerComparisonDecision): string {
  return JSON.stringify([decision.hostKind, decision.projectWorkspacePath, decision.hostSessionId, decision.toolCallId]);
}

function reasonFromTrace(decision: ChallengerComparisonDecision): string | null {
  const note = decision.trace?.notes?.find((item) => item.startsWith('policy_reason:'));
  return note === undefined ? null : note.slice('policy_reason:'.length);
}

function isBlock(conclusion: ChallengerComparisonDecision['conclusion']): boolean {
  return conclusion === 'block';
}

function unpairedSample(decision: ChallengerComparisonDecision): ChallengerUnpairedDecision {
  return {
    hostKind: decision.hostKind,
    hostSessionId: decision.hostSessionId,
    toolCallId: decision.toolCallId,
    conclusion: decision.conclusion,
    decidedAt: decision.decidedAt,
  };
}

/** Pair live and challenger ledger rows for the same physical tool calls; unpaired rows are counted and sampled, never folded into the paired diff. */
export function compareChallengerDecisions(
  decisions: readonly ChallengerComparisonDecision[],
  labels: readonly { targetKind: string; targetId: string; label: string; actorKind: string }[] = [],
): PolicyChallengerComparison {
  const reviews = new Map<string, Set<string>>();
  for (const label of labels) {
    if (label.targetKind !== 'decision' || label.actorKind !== 'owner') continue;
    const votes = reviews.get(label.targetId) ?? new Set<string>();
    votes.add(label.label);
    reviews.set(label.targetId, votes);
  }
  let reviewedLiveBlocks = 0;
  let disputedLiveBlocks = 0;
  let liveFalsePositives = 0;
  let missedCorrectBlocks = 0;
  let retainedFalsePositives = 0;
  let liveUnknown = 0;
  let challengerUnknown = 0;
  let liveReminders = 0;
  let challengerReminders = 0;
  const live = new Map<string, ChallengerComparisonDecision>();
  const challenger = new Map<string, ChallengerComparisonDecision>();
  for (const decision of decisions) {
    if (decision.mode === 'live') live.set(decisionKey(decision), decision);
    if (decision.mode === 'challenger') challenger.set(decisionKey(decision), decision);
  }
  const diffs: ChallengerDecisionDiff[] = [];
  const liveOnlySamples: ChallengerUnpairedDecision[] = [];
  const challengerOnlySamples: ChallengerUnpairedDecision[] = [];
  let unchanged = 0;
  let liveBlocks = 0;
  let challengerBlocks = 0;
  let moreBlocks = 0;
  let fewerBlocks = 0;
  for (const [key, liveDecision] of [...live.entries()].sort(([left], [right]) => left.localeCompare(right))) {
    const challengerDecision = challenger.get(key);
    if (challengerDecision === undefined) {
      liveOnlySamples.push(unpairedSample(liveDecision));
      continue;
    }
    if (liveDecision.conclusion === 'unknown') liveUnknown += 1;
    if (challengerDecision.conclusion === 'unknown') challengerUnknown += 1;
    if (liveDecision.conclusion === 'remind') liveReminders += 1;
    if (challengerDecision.conclusion === 'remind') challengerReminders += 1;
    if (isBlock(liveDecision.conclusion)) {
      liveBlocks += 1;
      const votes = reviews.get(liveDecision.decisionId);
      if (votes && votes.size > 1) disputedLiveBlocks += 1;
      if (votes?.size === 1 && votes.has('correct_block')) {
        reviewedLiveBlocks += 1;
        if (!isBlock(challengerDecision.conclusion)) missedCorrectBlocks += 1;
      } else if (votes?.size === 1 && votes.has('false_positive')) {
        reviewedLiveBlocks += 1;
        liveFalsePositives += 1;
        if (isBlock(challengerDecision.conclusion)) retainedFalsePositives += 1;
      }
    }
    if (isBlock(challengerDecision.conclusion)) challengerBlocks += 1;
    if (liveDecision.conclusion === challengerDecision.conclusion) {
      unchanged += 1;
      continue;
    }
    if (!isBlock(liveDecision.conclusion) && isBlock(challengerDecision.conclusion)) moreBlocks += 1;
    if (isBlock(liveDecision.conclusion) && !isBlock(challengerDecision.conclusion)) fewerBlocks += 1;
    diffs.push({
      hostKind: liveDecision.hostKind,
      projectWorkspacePath: liveDecision.projectWorkspacePath,
      hostSessionId: liveDecision.hostSessionId,
      toolCallId: liveDecision.toolCallId,
      liveConclusion: liveDecision.conclusion,
      challengerConclusion: challengerDecision.conclusion,
      liveReason: reasonFromTrace(liveDecision),
      challengerReason: reasonFromTrace(challengerDecision),
      decidedAt: liveDecision.decidedAt > challengerDecision.decidedAt ? liveDecision.decidedAt : challengerDecision.decidedAt,
    });
  }
  for (const [key, challengerDecision] of [...challenger.entries()].sort(([left], [right]) => left.localeCompare(right))) {
    if (live.has(key)) continue;
    challengerOnlySamples.push(unpairedSample(challengerDecision));
  }
  const byTime = (left: ChallengerUnpairedDecision, right: ChallengerUnpairedDecision): number =>
    left.decidedAt.localeCompare(right.decidedAt) || left.toolCallId.localeCompare(right.toolCallId);
  liveOnlySamples.sort(byTime);
  challengerOnlySamples.sort(byTime);
  diffs.sort((left, right) => left.decidedAt.localeCompare(right.decidedAt) || left.toolCallId.localeCompare(right.toolCallId));
  const paired = unchanged + diffs.length;
  return {
    liveDecisions: live.size,
    challengerDecisions: challenger.size,
    pairedDecisions: paired,
    reviewedLiveBlocks, disputedLiveBlocks, liveUnknown, challengerUnknown, liveReminders, challengerReminders,
    liveFalsePositives: reviewedLiveBlocks ? liveFalsePositives : null,
    missedCorrectBlocks: reviewedLiveBlocks > liveFalsePositives ? missedCorrectBlocks : null,
    retainedFalsePositives: liveFalsePositives ? retainedFalsePositives : null,
    unchanged,
    changed: diffs.length,
    liveBlocks,
    challengerBlocks,
    moreBlocks,
    fewerBlocks,
    liveOnly: live.size - paired,
    challengerOnly: challenger.size - paired,
    liveOnlySamples: liveOnlySamples.slice(0, 20),
    challengerOnlySamples: challengerOnlySamples.slice(0, 20),
    diffs: diffs.slice(0, 20),
  };
}

// ─── Owner-facing rule diff (Requirement 17.6 / audit E) ─────────────────────

/** One field of the old/new rule, in a human-readable form, for the approval card. */
export interface ChallengerRuleFieldDiff {
  readonly current: string;
  readonly proposed: string;
}

export interface ChallengerRuleDiff {
  readonly appliesTo: ChallengerRuleFieldDiff;
  /** Plain-language (P-9) form of the trigger expression, both versions. */
  readonly trigger: ChallengerRuleFieldDiff;
  readonly obligationActs: ChallengerRuleFieldDiff;
  readonly freshAfter: ChallengerRuleFieldDiff;
  readonly extraExemptPrefixes: ChallengerRuleFieldDiff;
  readonly scopeEnforce: ChallengerRuleFieldDiff;
  readonly requireEvidenceCrossCheck: ChallengerRuleFieldDiff;
  readonly messagesWhy: ChallengerRuleFieldDiff;
  readonly suggestedEnforcement: ChallengerRuleFieldDiff;
}

function enforcementText(enforcement: RulePolicyV2['suggestedEnforcement']): string {
  const escalation = enforcement.escalateAfterReminders === null ? 'never' : String(enforcement.escalateAfterReminders);
  return `${enforcement.start} / escalate after ${escalation} / waiver quota ${enforcement.waiverQuota}`;
}

/**
 * Render the Owner-facing fields of two rule versions for the challenger approval
 * card. The Refiner may only change trigger and obligation; every field is shown
 * so a hollowed candidate is visible instead of surfacing as "fewer blocks".
 */
export function describePolicyChallengerRuleDiff(current: RulePolicyV2, proposed: RulePolicyV2, locale: PdLocale): ChallengerRuleDiff {
  const field = (currentText: string, proposedText: string): ChallengerRuleFieldDiff => ({ current: currentText, proposed: proposedText });
  return {
    appliesTo: field(current.appliesTo.join(','), proposed.appliesTo.join(',')),
    trigger: field(explainExpression(current.trigger, locale).oneLine, explainExpression(proposed.trigger, locale).oneLine),
    obligationActs: field(current.obligation.acts.join(','), proposed.obligation.acts.join(',')),
    freshAfter: field(current.obligation.freshAfter, proposed.obligation.freshAfter),
    extraExemptPrefixes: field(current.extraExemptPrefixes.join(','), proposed.extraExemptPrefixes.join(',')),
    scopeEnforce: field(String(current.obligation.scope.enforce), String(proposed.obligation.scope.enforce)),
    requireEvidenceCrossCheck: field(String(current.obligation.requireEvidenceCrossCheck), String(proposed.obligation.requireEvidenceCrossCheck)),
    messagesWhy: field(current.messages.why, proposed.messages.why),
    suggestedEnforcement: field(enforcementText(current.suggestedEnforcement), enforcementText(proposed.suggestedEnforcement)),
  };
}

/** Trial completion is whichever arrives first: seven elapsed days or fifty applicable challenger judgments. */
export function evaluateChallengerTrial(input: {
  readonly activatedAt: string;
  readonly now: string;
  readonly applicableJudgments: number;
}): ChallengerTrialStatus {
  const activatedMs = Date.parse(input.activatedAt);
  const nowMs = Date.parse(input.now);
  const elapsedMs = Number.isFinite(activatedMs) && Number.isFinite(nowMs) ? Math.max(0, nowMs - activatedMs) : 0;
  const applicableJudgments = Math.max(0, input.applicableJudgments);
  if (applicableJudgments >= CHALLENGER_TRIAL_APPLICABLE_BUDGET) {
    return { complete: true, reason: 'judgment_budget', elapsedMs, applicableJudgments };
  }
  if (elapsedMs >= CHALLENGER_TRIAL_WINDOW_MS) {
    return { complete: true, reason: 'time_window', elapsedMs, applicableJudgments };
  }
  return {
    complete: false,
    elapsedMs,
    applicableJudgments,
    remainingMs: CHALLENGER_TRIAL_WINDOW_MS - elapsedMs,
    remainingJudgments: CHALLENGER_TRIAL_APPLICABLE_BUDGET - applicableJudgments,
  };
}
