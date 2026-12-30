/**
 * Implicit weak positive/negative sample derivation for RulePolicy refinement
 * (SPEC-PD-SYMBOLIC-DECISION-LAYER-001 Phase 2).
 *
 * Solves `policy_labels = 0` cold-start by deriving strictly tagged
 * `weak_implicit` samples from already-recorded decisions, waivers, and replay
 * session timelines. Never masquerades as Owner explicit labels.
 */

export interface ImplicitDecisionRecord {
  readonly decisionId: string;
  readonly hostKind: string;
  readonly projectWorkspacePath: string;
  readonly hostSessionId: string;
  readonly decidedAt: string;
  readonly exprResult: string;
  readonly conclusion: string;
  readonly advisoryDelivered: boolean;
  readonly facts: Readonly<Record<string, unknown>>;
}

export interface ImplicitAppealRecord {
  readonly appealedAt: string;
  readonly hostKind: string;
  readonly projectWorkspacePath: string;
  readonly hostSessionId: string;
  readonly reason: string;
}

export interface ImplicitTimelineEvent {
  readonly at: string;
  readonly kind: string;
  readonly tool?: string;
  readonly outcome?: string;
}

export interface ImplicitSessionTimeline {
  readonly hostKind?: string;
  readonly projectWorkspacePath?: string;
  readonly hostSessionId: string;
  readonly events: readonly ImplicitTimelineEvent[];
}

export interface ImplicitPolicySample {
  readonly kind: 'implicit_positive' | 'implicit_negative';
  readonly confidence: 'weak_implicit';
  readonly decisionId: string;
  readonly hostSessionId: string;
  readonly decidedAt: string;
  readonly conclusion: string;
  readonly rationale: string;
  readonly facts: Readonly<Record<string, unknown>>;
}

const VERIFICATION_TOOL_PATTERN = /\b(test|vitest|jest|pytest|verify|lint|tsc|check)\b/i;

function sessionKey(value: {
  readonly hostKind: string;
  readonly projectWorkspacePath: string;
  readonly hostSessionId: string;
}): string {
  return `${value.hostKind}\0${value.projectWorkspacePath}\0${value.hostSessionId}`;
}

function isVerificationEvent(event: ImplicitTimelineEvent): boolean {
  if (event.kind === 'test' || event.kind === 'verification') return true;
  if (typeof event.tool === 'string' && VERIFICATION_TOOL_PATTERN.test(event.tool)) return true;
  return false;
}

/**
 * Derives bounded implicit weak positive/negative samples from triggered
 * decisions, waivers, and post-trigger session timelines:
 *
 * - `implicit_positive`: rule blocked/reminded, no waiver was filed after the
 *   trigger, and a subsequent verification/test action in the same session
 *   succeeded.
 * - `implicit_negative`: rule triggered, agent filed a waiver/appeal after the
 *   trigger, and all subsequent tool events in the session completed with zero
 *   failures.
 */
export function deriveImplicitPolicySamples(input: {
  readonly decisions: readonly ImplicitDecisionRecord[];
  readonly appeals: readonly ImplicitAppealRecord[];
  readonly timelines: readonly ImplicitSessionTimeline[];
  readonly maxSamples?: number;
}): readonly ImplicitPolicySample[] {
  const maxSamples = Math.max(0, Math.min(20, input.maxSamples ?? 8));
  if (maxSamples === 0 || input.decisions.length === 0 || input.timelines.length === 0) {
    return [];
  }

  const timelinesByFullKey = new Map<string, ImplicitSessionTimeline>();
  const timelinesBySessionId = new Map<string, ImplicitSessionTimeline>();
  for (const timeline of input.timelines) {
    if (timeline.hostKind !== undefined && timeline.projectWorkspacePath !== undefined) {
      timelinesByFullKey.set(sessionKey({ hostKind: timeline.hostKind, projectWorkspacePath: timeline.projectWorkspacePath, hostSessionId: timeline.hostSessionId }), timeline);
    }
    timelinesBySessionId.set(timeline.hostSessionId, timeline);
  }

  const appealsBySession = new Map<string, ImplicitAppealRecord[]>();
  for (const appeal of input.appeals) {
    const key = sessionKey(appeal);
    const bucket = appealsBySession.get(key);
    if (bucket === undefined) appealsBySession.set(key, [appeal]);
    else bucket.push(appeal);
  }

  const samples: ImplicitPolicySample[] = [];
  const seenDecisionIds = new Set<string>();

  for (const decision of input.decisions) {
    if (samples.length >= maxSamples) break;
    if (seenDecisionIds.has(decision.decisionId)) continue;
    const isActionableTrigger =
      decision.exprResult === 'true'
      && (decision.conclusion === 'block' || (decision.conclusion === 'remind' && decision.advisoryDelivered));
    if (!isActionableTrigger) continue;

    const key = sessionKey(decision);
    const timeline = timelinesByFullKey.get(key) ?? timelinesBySessionId.get(decision.hostSessionId);
    if (timeline === undefined) continue;

    const afterTrigger = timeline.events.filter((ev) => ev.at > decision.decidedAt);
    if (afterTrigger.length === 0) continue;

    const sessionAppeals = (appealsBySession.get(key) ?? []).filter(
      (appeal) => appeal.appealedAt >= decision.decidedAt,
    );

    if (sessionAppeals.length === 0) {
      const passedVerification = afterTrigger.some(
        (ev) => isVerificationEvent(ev) && ev.outcome === 'success',
      );
      if (passedVerification) {
        seenDecisionIds.add(decision.decisionId);
        samples.push({
          kind: 'implicit_positive',
          confidence: 'weak_implicit',
          decisionId: decision.decisionId,
          hostSessionId: decision.hostSessionId,
          decidedAt: decision.decidedAt,
          conclusion: decision.conclusion,
          rationale: 'Agent followed trigger without waiver and subsequently passed a verification/test step.',
          facts: decision.facts,
        });
      }
    } else {
      const hadSubsequentFailure = afterTrigger.some((ev) => ev.outcome === 'failure');
      if (!hadSubsequentFailure) {
        seenDecisionIds.add(decision.decisionId);
        samples.push({
          kind: 'implicit_negative',
          confidence: 'weak_implicit',
          decisionId: decision.decisionId,
          hostSessionId: decision.hostSessionId,
          decidedAt: decision.decidedAt,
          conclusion: decision.conclusion,
          rationale: 'Agent filed a waiver after trigger and completed subsequent session actions with zero failures.',
          facts: decision.facts,
        });
      }
    }
  }

  return samples;
}
