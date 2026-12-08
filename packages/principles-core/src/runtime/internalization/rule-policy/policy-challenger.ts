/** RulePolicy challenger-trial pure logic (Requirement 17.5): comparison and completion math. */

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

export interface PolicyChallengerComparison {
  readonly liveDecisions: number;
  readonly challengerDecisions: number;
  readonly pairedDecisions: number;
  readonly unchanged: number;
  readonly changed: number;
  readonly liveBlocks: number;
  readonly challengerBlocks: number;
  readonly moreBlocks: number;
  readonly fewerBlocks: number;
  readonly diffs: readonly ChallengerDecisionDiff[];
}

export type ChallengerTrialStatus =
  | { readonly complete: false; readonly elapsedMs: number; readonly applicableJudgments: number; readonly remainingMs: number; readonly remainingJudgments: number }
  | { readonly complete: true; readonly reason: 'time_window' | 'judgment_budget'; readonly elapsedMs: number; readonly applicableJudgments: number };

function decisionKey(decision: ChallengerComparisonDecision): string {
  return `${decision.hostKind}${decision.projectWorkspacePath}${decision.hostSessionId}${decision.toolCallId}`;
}

function reasonFromTrace(decision: ChallengerComparisonDecision): string | null {
  const note = decision.trace?.notes?.find((item) => item.startsWith('policy_reason:'));
  return note === undefined ? null : note.slice('policy_reason:'.length);
}

function isBlock(conclusion: ChallengerComparisonDecision['conclusion']): boolean {
  return conclusion === 'block';
}

/** Pair live and challenger ledger rows for the same physical tool calls; unpaired rows are counted but never compared. */
export function compareChallengerDecisions(decisions: readonly ChallengerComparisonDecision[]): PolicyChallengerComparison {
  const live = new Map<string, ChallengerComparisonDecision>();
  const challenger = new Map<string, ChallengerComparisonDecision>();
  for (const decision of decisions) {
    if (decision.mode === 'live') live.set(decisionKey(decision), decision);
    if (decision.mode === 'challenger') challenger.set(decisionKey(decision), decision);
  }
  const diffs: ChallengerDecisionDiff[] = [];
  let unchanged = 0;
  let liveBlocks = 0;
  let challengerBlocks = 0;
  let moreBlocks = 0;
  let fewerBlocks = 0;
  for (const [key, liveDecision] of [...live.entries()].sort(([left], [right]) => left.localeCompare(right))) {
    const challengerDecision = challenger.get(key);
    if (challengerDecision === undefined) continue;
    if (isBlock(liveDecision.conclusion)) liveBlocks += 1;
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
  diffs.sort((left, right) => left.decidedAt.localeCompare(right.decidedAt) || left.toolCallId.localeCompare(right.toolCallId));
  const paired = unchanged + diffs.length;
  return {
    liveDecisions: live.size,
    challengerDecisions: challenger.size,
    pairedDecisions: paired,
    unchanged,
    changed: diffs.length,
    liveBlocks,
    challengerBlocks,
    moreBlocks,
    fewerBlocks,
    diffs: diffs.slice(0, 20),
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
