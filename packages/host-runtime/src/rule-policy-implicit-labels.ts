/**
 * Implicit weak positive/negative sample derivation for RulePolicy refinement
 * (SPEC-PD-SYMBOLIC-DECISION-LAYER-001 Phase 2).
 *
 * Solves `policy_labels = 0` cold-start by deriving strictly tagged
 * `weak_implicit` samples from already-recorded decisions, waivers, and
 * trajectory session timelines. Never masquerades as Owner explicit labels.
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
  readonly command?: string;
  readonly outcome?: string;
}

export interface ImplicitSessionTimeline {
  readonly hostKind?: string;
  readonly projectWorkspacePath?: string;
  readonly hostSessionId: string;
  readonly events: readonly ImplicitTimelineEvent[];
  /** If bounded evidence omitted older rows, only a decision at or after
   * this instant can establish that its subsequent history is complete. */
  readonly completeAfterMs?: number;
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

const VERIFICATION_TOOL_PATTERN = /^(?:test|vitest|jest|pytest|verify|lint|tsc|check)$/i;
// Weak evidence must still be an observed verification. Don't treat printed text,
// introspection or a compound shell command's final status as a passing test.
const VERIFICATION_COMMAND = /^(?:(?:npm|pnpm|yarn) (?:run )?(?:test|check|typecheck|lint|verify)(?:$| )|(?:(?:npx|pnpm exec|yarn exec) )?(?:vitest|jest|pytest|tsc)(?:$| )|(?:python3? -m pytest|node --test|go test|cargo test)(?:$| ))/i;
const INSPECTION_ONLY = /(?:^| )(?:--(?:help|version|list(?:Tests)?|collect-only|markers|init|showConfig|show-config|listFilesOnly|passWithNoTests|fixtures(?:-per-test)?)|-list|-[hv]|list)(?:$|[ =])/i;

function sessionKey(value: {
  readonly hostKind: string;
  readonly projectWorkspacePath: string;
  readonly hostSessionId: string;
}): string {
  return `${value.hostKind}\0${value.projectWorkspacePath}\0${value.hostSessionId}`;
}

function parseTimestampMs(value: string): number {
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : NaN;
}

function isVerificationEvent(event: ImplicitTimelineEvent): boolean {
  if (typeof event.command === 'string') {
    if (!/^[a-z0-9_ ./@:+=\-\t]+$/i.test(event.command)) return false;
    const command = event.command.trim().replace(/[ \t]+/g, ' ');
    return VERIFICATION_COMMAND.test(command) && !INSPECTION_ONLY.test(command);
  }
  // If a concrete command exists it is stronger evidence than a generic tool label.
  return event.kind === 'test' || event.kind === 'verification' ||
    (typeof event.tool === 'string' && VERIFICATION_TOOL_PATTERN.test(event.tool));
}

/**
 * Derives bounded, class-balanced implicit weak positive/negative samples from
 * triggered decisions, waivers, and post-trigger session timelines:
 *
 * - `implicit_positive`: rule blocked/reminded, no waiver was filed after the
 *   trigger, and a subsequent verification/test action in the same session
 *   completed with `outcome === 'success'`.
 * - `implicit_negative`: rule triggered, agent filed a waiver/appeal after the
 *   trigger, at least one subsequent action completed with `outcome === 'success'`,
 *   and zero subsequent actions failed (`outcome === 'failure'`).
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
  const unscopedTimelinesBySessionId = new Map<string, ImplicitSessionTimeline>();
  for (const timeline of input.timelines) {
    if (timeline.hostKind !== undefined && timeline.projectWorkspacePath !== undefined) {
      timelinesByFullKey.set(
        sessionKey({
          hostKind: timeline.hostKind,
          projectWorkspacePath: timeline.projectWorkspacePath,
          hostSessionId: timeline.hostSessionId,
        }),
        timeline,
      );
    } else {
      unscopedTimelinesBySessionId.set(timeline.hostSessionId, timeline);
    }
  }

  const appealsBySession = new Map<string, ImplicitAppealRecord[]>();
  for (const appeal of input.appeals) {
    const key = sessionKey(appeal);
    const bucket = appealsBySession.get(key);
    if (bucket === undefined) appealsBySession.set(key, [appeal]);
    else bucket.push(appeal);
  }

  // Prefer the most recent decisions first so fresh evidence isn't starved by old rows.
  const orderedDecisions = [...input.decisions].sort((left, right) => {
    const rightMs = parseTimestampMs(right.decidedAt);
    const leftMs = parseTimestampMs(left.decidedAt);
    if (Number.isFinite(rightMs) && Number.isFinite(leftMs) && rightMs !== leftMs) {
      return rightMs - leftMs;
    }
    return right.decidedAt.localeCompare(left.decidedAt);
  });

  const positives: ImplicitPolicySample[] = [];
  const negatives: ImplicitPolicySample[] = [];
  const seenDecisionIds = new Set<string>();

  for (const decision of orderedDecisions) {
    if (positives.length >= maxSamples && negatives.length >= maxSamples) break;
    if (seenDecisionIds.has(decision.decisionId)) continue;
    const isActionableTrigger =
      decision.exprResult === 'true'
      && (decision.conclusion === 'block' || (decision.conclusion === 'remind' && decision.advisoryDelivered));
    if (!isActionableTrigger) continue;

    const decidedMs = parseTimestampMs(decision.decidedAt);
    if (!Number.isFinite(decidedMs)) continue;

    const key = sessionKey(decision);
    const timeline = timelinesByFullKey.get(key) ?? unscopedTimelinesBySessionId.get(decision.hostSessionId);
    if (timeline === undefined) continue;

    const hasAppeal = (appealsBySession.get(key) ?? []).some((appeal) => {
      const appealMs = parseTimestampMs(appeal.appealedAt);
      return Number.isFinite(appealMs) && appealMs >= decidedMs;
    });
    if (hasAppeal) {
      if (negatives.length >= maxSamples || (timeline.completeAfterMs !== undefined && decidedMs < timeline.completeAfterMs)) continue;
    } else if (positives.length >= maxSamples) continue;
    const afterTrigger = timeline.events.filter((ev) => {
      const evMs = parseTimestampMs(ev.at);
      return Number.isFinite(evMs) && evMs > decidedMs;
    });
    if (afterTrigger.length === 0) continue;

    if (!hasAppeal) {
      const passedVerification = afterTrigger.some(
        (ev) => isVerificationEvent(ev) && ev.outcome === 'success',
      );
      if (passedVerification) {
        seenDecisionIds.add(decision.decisionId);
        positives.push({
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
      const hadSubsequentSuccess = afterTrigger.some((ev) => ev.outcome === 'success');
      if (!hadSubsequentFailure && hadSubsequentSuccess) {
        seenDecisionIds.add(decision.decisionId);
        negatives.push({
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

  // Balance positive and negative quotas first, then fill any remaining slots.
  const halfQuota = Math.ceil(maxSamples / 2);
  const selectedPos = positives.slice(0, halfQuota);
  const selectedNeg = negatives.slice(0, Math.min(maxSamples - selectedPos.length, halfQuota));
  const combined: ImplicitPolicySample[] = [...selectedPos, ...selectedNeg];

  if (combined.length < maxSamples) {
    const remainingPos = positives.slice(selectedPos.length);
    const remainingNeg = negatives.slice(selectedNeg.length);
    for (const item of [...remainingPos, ...remainingNeg]) {
      if (combined.length >= maxSamples) break;
      combined.push(item);
    }
  }

  return combined;
}
