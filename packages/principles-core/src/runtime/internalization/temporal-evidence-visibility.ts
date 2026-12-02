/**
 * Temporal Evidence Visibility — deterministic decision-time visibility of
 * formation evidence (SPEC-PD-PIPELINE-CONVERGENCE-3STAGE-001 Step 3, Exp-2).
 *
 * The pure classification core: vocabulary, the shared prompt-boundary
 * directive, the strict ISO-8601 timestamp primitives, the evidence visibility
 * classifier, the `decisionBoundaryAt` resolver and the runtime guard for the
 * server-authored `evidenceVisibility` record. 100% deterministic, zero LLM
 * input, zero I/O and zero imports — a leaf module, so it can take part in no
 * module cycle.
 *
 * Split out of formation-context.ts as a pure structural move: every definition
 * is unchanged and stays re-exported from `./formation-context.js`, so no
 * consumer had to change. What deliberately stayed there: the clamped projection
 * (`classifyDiagnosisEvidenceEntries` / `partitionDiagnosisEvidenceByVisibility`)
 * and the timeline caps — they depend on formation-context's private `clamp` and
 * budget contract.
 */

export type EvidenceTimeVisibility =
  | 'visible_at_decision_time'
  | 'post_hoc_owner_clarification';

export type EvidenceSourceKind =
  | 'owner_correction'
  | 'user_turn'
  | 'assistant_turn'
  | 'tool_call'
  | 'system'
  | 'evidence';

export interface DeterministicEvidenceVisibilityEntry {
  readonly visibility: EvidenceTimeVisibility;
  readonly capturedAt?: string;
  readonly sourceKind?: EvidenceSourceKind;
}

/**
 * Server-authored deterministic visibility record attached by Stage A and passed
 * through by Stage C (never part of any LLM output schema).
 */
export interface DeterministicEvidenceVisibilityRecord {
  readonly decisionBoundaryAt?: string;
  readonly bySourceRef: Readonly<Record<string, DeterministicEvidenceVisibilityEntry>>;
}

export interface FormationDiagnosisEvidence {
  readonly sourceRef: string;
  readonly note: string;
  readonly capturedAt?: string;
  readonly visibility?: EvidenceTimeVisibility;
}

/** Two-column deterministic temporal evidence split consumed by Dreamer/Philosopher/Scribe prompts. */
export interface FormationEvidenceTimeline {
  readonly decisionBoundaryAt?: string;
  readonly visibleAtDecisionTime: readonly FormationDiagnosisEvidence[];
  readonly postHocOwnerClarifications: readonly FormationDiagnosisEvidence[];
  /** Classified entries dropped by the timeline caps; present only when > 0 (rc-9). */
  readonly omittedFromTimeline?: number;
}

/**
 * Shared prompt-boundary directive for Dreamer / Philosopher / Scribe (P4):
 * separates contemporaneous decision-time evidence from post-hoc Owner
 * clarifications so future expectations are never misattributed as past
 * willful non-compliance.
 */
export const TEMPORAL_EVIDENCE_VISIBILITY_BLOCK = `DECISION-TIME VISIBILITY SEPARATION (DETERMINISTICALLY COMPUTED BY SYSTEM — DO NOT RE-LABEL):

- Evidence is partitioned deterministically by timestamp comparison (\`capturedAt <= decisionBoundaryAt\`) and event source type into two separate columns:
  1. \`visibleAtDecisionTime\` / \`visibleAtDecisionTimeEvidence\` (\`visible_at_decision_time\`): material that existed at or before the host's decision point (\`decisionBoundaryAt\`).
  2. \`postHocOwnerClarifications\` (\`post_hoc_owner_clarification\`): Owner corrections, clarifications, or feedback received AFTER the decision point.
- HARD ATTRIBUTION RULE: \`postHocOwnerClarifications\` defines FUTURE behavioral expectations ONLY. NEVER treat a post-hoc Owner clarification as information the host already knew or knowingly violated at the original decision point.
- Only cite \`visibleAtDecisionTime\` / \`visibleAtDecisionTimeEvidence\` material when characterizing what the host could actually observe before acting.
- The two columns are a bounded view. If \`omittedFromTimeline\` is present, that many classified entries were dropped by a size cap; the complete evidence list remains in \`predecessorOutput.evidence\` (Dreamer / Philosopher) or \`formationContext.sourceDiagnosis.evidence\` (Scribe). Never treat an absent column entry as evidence that the event did not happen.`;

const ISO_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

/**
 * Strict ISO-8601 timestamp parser (ERR-146: rejects non-ISO strings and
 * impossible calendar dates such as 2026-02-30 that Date.parse silently rolls).
 */
export function parseIsoTimestampMs(value: unknown): number | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!ISO_TIMESTAMP_RE.test(trimmed)) return null;
  const year = Number(trimmed.slice(0, 4));
  const month = Number(trimmed.slice(5, 7));
  const day = Number(trimmed.slice(8, 10));
  const hour = Number(trimmed.slice(11, 13));
  const minute = Number(trimmed.slice(14, 16));
  const second = Number(trimmed.slice(17, 19));
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
    return null;
  }
  // Verify exact calendar date (prevents Feb 30 -> Mar 2 rollover).
  const utcCheck = new Date(Date.UTC(year, month - 1, day));
  if (utcCheck.getUTCFullYear() !== year || utcCheck.getUTCMonth() !== month - 1 || utcCheck.getUTCDate() !== day) {
    return null;
  }
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * The ref conventions the SERVER itself issues with an embedded event
 * timestamp: the `evidence-ref-binding.ts` citation refs and the
 * `<sourceKind>:<ts>` aliases of the server visibility record.
 *
 * P2-1 (PR #2865 remediation): only these may yield a time from the ref text —
 * and only in their EXACT form `<prefix>:<timestamp>` (PR #2872 review F6). A
 * timestamp-looking substring inside a longer identifier is a Turn-ID guess,
 * never the event's time.
 */
const SERVER_TIMESTAMPED_REF_PREFIXES: readonly string[] = [
  'tool_call:',
  'agent_turn:',
  'assistant_turn:',
  'owner_message:',
  'user_turn:',
  'system_event:',
  'system:',
];

/** Extract the event timestamp of a server-issued timestamped sourceRef such as `agent_turn:2026-11-11T16:55:52.656Z` or `owner_message:2026-12-01T18:01:00+08:00`. The ref must be EXACTLY `<prefix>:<valid ISO timestamp>` with no surrounding whitespace; any other shape yields `undefined`. */
export function extractIsoTimestampFromSourceRef(sourceRef: string): string | undefined {
  const prefix = SERVER_TIMESTAMPED_REF_PREFIXES.find((candidate) => sourceRef.startsWith(candidate));
  if (prefix === undefined) return undefined;
  const remainder = sourceRef.slice(prefix.length);
  if (remainder.length === 0 || remainder !== remainder.trim()) return undefined;
  return parseIsoTimestampMs(remainder) !== null ? remainder : undefined;
}

/** The system-written ref of the diagnosis target's correction statement (PRI-844). */
function isOwnerCorrectionSourceRef(sourceRef: string): boolean {
  return sourceRef === 'owner_correction' || sourceRef.startsWith('owner_correction:');
}

/** Owner-REPORTED pain / feedback (`owner_reported:<channel>` — pain ingress and the triage `owner_reported` kind). */
function isOwnerReportedSourceRef(sourceRef: string): boolean {
  return sourceRef.startsWith('owner_reported:');
}

/**
 * The trusted classification of a user-authored message for temporal
 * attribution (P2-2, PR #2865 remediation). An ordinary follow-up user message
 * is context — it is NOT an Owner correction merely because it arrived after
 * the decision boundary.
 */
export type OwnerMessageClassification =
  | 'owner_correction'
  | 'owner_feedback'
  | 'ordinary_user_message'
  | 'unknown';

/**
 * Classify a message source for the `post_hoc_owner_clarification` column.
 *
 * Trusted inputs only (never LLM-authored): the `sourceRef` conventions the
 * system itself writes, and a server-recorded `sourceKind`. Whether a
 * correction statement is credibly Owner-authored is NOT decided here — that
 * is the ONE judgment `isOwnerManualCorrectionEvidence` makes where the
 * correction record is available (the context assembler), and its verdict
 * reaches this function as `sourceKind: 'owner_correction'`.
 */
export function classifyOwnerMessageSource(input: {
  readonly sourceRef: string;
  readonly sourceKind?: EvidenceSourceKind;
}): OwnerMessageClassification {
  const { sourceRef, sourceKind } = input;
  if (sourceKind === 'owner_correction' || isOwnerCorrectionSourceRef(sourceRef)) {
    return 'owner_correction';
  }
  if (isOwnerReportedSourceRef(sourceRef)) {
    return 'owner_feedback';
  }
  if (sourceKind === 'user_turn' || sourceRef.startsWith('user_turn:') || sourceRef.startsWith('owner_message:')) {
    // A user turn with no trusted correction / Owner-reported provenance:
    // ordinary context, not an Owner clarification.
    return 'ordinary_user_message';
  }
  return 'unknown';
}

/** Only a trusted Owner correction / Owner-reported feedback may enter the post-hoc column. */
export function isOwnerClarificationSource(sourceRef: string, sourceKind: EvidenceSourceKind | undefined): boolean {
  const classification = classifyOwnerMessageSource({ sourceRef, sourceKind });
  return classification === 'owner_correction' || classification === 'owner_feedback';
}

/**
 * Deterministic evidence visibility classifier (SPEC-PD-PIPELINE-CONVERGENCE-3STAGE-001 Step 3).
 *
 * Rules (100% deterministic, zero LLM input):
 *   1. A trusted Owner correction (`owner_correction` kind / `owner_correction`
 *      sourceRef) or Owner-reported feedback (`owner_reported:` sourceRef) ->
 *      ALWAYS `'post_hoc_owner_clarification'` (an Owner act, whatever the clock says).
 *   2. Otherwise, when both `capturedAt` (explicit or embedded ISO in `sourceRef`)
 *      and `decisionBoundaryAt` are valid ISO-8601 timestamps:
 *        - `capturedAt <= decisionBoundaryAt` -> `'visible_at_decision_time'`
 *        - `capturedAt > decisionBoundaryAt` -> `undefined`: a later tool call,
 *          assistant turn or ORDINARY user follow-up is context, never an
 *          Owner clarification and never decision-time visible.
 *   3. Time information incomplete -> `undefined` (unknown; never fabricated
 *      as decision-time visible).
 */
export function classifyEvidenceVisibility(input: {
  readonly sourceRef: string;
  readonly sourceKind?: EvidenceSourceKind;
  readonly capturedAt?: string;
  readonly decisionBoundaryAt?: string;
}): EvidenceTimeVisibility | undefined {
  if (isOwnerClarificationSource(input.sourceRef, input.sourceKind)) {
    return 'post_hoc_owner_clarification';
  }
  const boundaryMs = parseIsoTimestampMs(input.decisionBoundaryAt);
  if (boundaryMs === null) return undefined;
  const effectiveCapturedAt = input.capturedAt ?? extractIsoTimestampFromSourceRef(input.sourceRef);
  const capturedMs = parseIsoTimestampMs(effectiveCapturedAt);
  if (capturedMs === null) return undefined;
  return capturedMs <= boundaryMs ? 'visible_at_decision_time' : undefined;
}

/**
 * Classification of a host-originating timeline event for decision-boundary
 * purposes (SPEC-PD-PIPELINE-CONVERGENCE-3STAGE-001 Step 3, P1-3).
 *
 *   - `tool_call`        the reviewed tool-execution REQUEST — the canonical
 *                        decision point of the host action under review;
 *   - `tool_result`      the execution RESULT — always later than the request,
 *                        never a decision point (it must not move the boundary);
 *   - `assistant_turn`   a host assistant message;
 *   - `user_turn`        a user message (never a decision point);
 *   - `system`           internal/system record;
 *   - `diagnostician_run` the diagnostician's OWN model execution record —
 *                        timeline B, never part of the reviewed host trajectory.
 */
export type HostTimelineEventKind =
  | 'tool_call'
  | 'tool_result'
  | 'assistant_turn'
  | 'user_turn'
  | 'system'
  | 'diagnostician_run';

/**
 * Where a timeline event came from. Only authenticated host-trajectory sources
 * may establish the original decision boundary (P1-1): the fullTrace bound to
 * the source pain, the authorized promoted evidence window, and the authorized
 * trajectory reader bound to the target session/turn. Run-history rows of the
 * diagnostician's own task are `diagnostician_run` and are never consulted.
 */
export type HostTimelineEventOrigin = 'fulltrace' | 'promoted_window' | 'trajectory_reader' | 'diagnostician_run';

export interface HostTimelineEvent {
  readonly kind: HostTimelineEventKind;
  readonly at: string;
  readonly origin: HostTimelineEventOrigin;
}

/**
 * Event kinds that can anchor the reviewed decision: the tool-execution
 * REQUEST, or a host assistant message when no tool call is on record.
 */
const DECISION_ANCHOR_KINDS: ReadonlySet<HostTimelineEventKind> = new Set(['tool_call', 'assistant_turn']);
/** Event origins trusted to anchor the reviewed decision. */
const DECISION_ANCHOR_ORIGINS: ReadonlySet<HostTimelineEventOrigin> = new Set([
  'fulltrace',
  'promoted_window',
  'trajectory_reader',
]);

/**
 * Deterministically resolve the original decision boundary from host timeline
 * events (pure; P1-1 / P1-3, PR #2865 remediation).
 *
 * Rules — all deterministic, zero LLM input:
 *   1. ONLY events with an authenticated origin participate; `diagnostician_run`
 *      rows and events with an unparseable timestamp are ignored entirely.
 *   2. `tool_result`, `user_turn` and `system` events can never anchor the
 *      boundary. `tool_call` anchors it: when at least one trusted
 *      `tool_call` exists, the boundary is the LATEST trusted `tool_call`
 *      and later `tool_result` / `assistant_turn` events cannot move it.
 *   3. Without any trusted `tool_call`, the latest trusted `assistant_turn`
 *      anchors the boundary.
 *   4. `upperBoundExclusiveMs` (the Owner correction time) restricts the
 *      anchor to events strictly before it; if nothing qualifies, the result
 *      is `undefined` — never a post-correction event.
 *   5. No trusted anchor ⇒ `undefined` (unknown). Never fabricated from
 *      diagnostician run time, task creation time or completion time.
 */
export function resolveHostDecisionBoundary(input: {
  readonly events: readonly HostTimelineEvent[];
  readonly upperBoundExclusiveMs?: number;
}): { readonly decisionBoundaryAt: string; readonly anchorKind: 'tool_call' | 'assistant_turn'; readonly origin: HostTimelineEventOrigin } | undefined {
  const trusted = input.events
    .filter((event) => DECISION_ANCHOR_ORIGINS.has(event.origin) && DECISION_ANCHOR_KINDS.has(event.kind))
    .map((event) => ({ event, ms: parseIsoTimestampMs(event.at) }))
    .filter((entry): entry is { event: HostTimelineEvent; ms: number } => entry.ms !== null);
  const upperBoundMs = input.upperBoundExclusiveMs;
  const bounded = upperBoundMs !== undefined
    ? trusted.filter((entry) => entry.ms < upperBoundMs)
    : trusted;
  if (bounded.length === 0) return undefined;

  const pickLatest = (kind: HostTimelineEventKind): { event: HostTimelineEvent; ms: number } | undefined => {
    let latest: { event: HostTimelineEvent; ms: number } | undefined;
    for (const entry of bounded) {
      if (entry.event.kind !== kind) continue;
      // Strictly later wins; equal timestamps keep the first seen (input order
      // is the deterministic tie-break), so the result never depends on
      // iteration accidents.
      if (latest === undefined || entry.ms > latest.ms) {
        latest = entry;
      }
    }
    return latest;
  };

  // tool_call is the canonical anchor: the reviewed tool-execution request.
  const toolCall = pickLatest('tool_call');
  if (toolCall !== undefined) {
    return {
      decisionBoundaryAt: toolCall.event.at.trim(),
      anchorKind: 'tool_call',
      origin: toolCall.event.origin,
    };
  }
  const assistantTurn = pickLatest('assistant_turn');
  if (assistantTurn !== undefined) {
    return {
      decisionBoundaryAt: assistantTurn.event.at.trim(),
      anchorKind: 'assistant_turn',
      origin: assistantTurn.event.origin,
    };
  }
  return undefined;
}

/** Re-verify a persisted `decisionBoundaryAt` against the trusted events of THIS assembly (P1-1 §4). */
export function isPersistedBoundaryCorroborated(
  persistedBoundaryAt: string | undefined,
  events: readonly HostTimelineEvent[],
): boolean {
  if (persistedBoundaryAt === undefined) return false;
  const ms = parseIsoTimestampMs(persistedBoundaryAt);
  if (ms === null) return false;
  return events.some(
    (event) => DECISION_ANCHOR_ORIGINS.has(event.origin)
      && DECISION_ANCHOR_KINDS.has(event.kind)
      && parseIsoTimestampMs(event.at) === ms,
  );
}

const VALID_VISIBILITIES: ReadonlySet<string> = new Set([
  'visible_at_decision_time',
  'post_hoc_owner_clarification',
]);

const VALID_SOURCE_KINDS: ReadonlySet<string> = new Set([
  'owner_correction',
  'user_turn',
  'assistant_turn',
  'tool_call',
  'system',
  'evidence',
]);

/** Runtime trust-boundary guard (rc-1/rc-2/rc-5) for server-authored `evidenceVisibility`. */
export function isValidDeterministicEvidenceVisibilityRecord(
  value: unknown,
): value is DeterministicEvidenceVisibilityRecord {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  if (Object.hasOwn(value, 'decisionBoundaryAt')) {
    const boundary: unknown = Reflect.get(value, 'decisionBoundaryAt');
    if (boundary !== undefined && parseIsoTimestampMs(boundary) === null) return false;
  }
  if (!Object.hasOwn(value, 'bySourceRef')) return false;
  const bySourceRef: unknown = Reflect.get(value, 'bySourceRef');
  if (bySourceRef === null || typeof bySourceRef !== 'object' || Array.isArray(bySourceRef)) return false;
  for (const [key, entry] of Object.entries(bySourceRef)) {
    if (key.trim() === '') return false;
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) return false;
    if (!Object.hasOwn(entry, 'visibility')) return false;
    const vis: unknown = Reflect.get(entry, 'visibility');
    if (typeof vis !== 'string' || !VALID_VISIBILITIES.has(vis)) return false;
    if (Object.hasOwn(entry, 'capturedAt')) {
      const cap: unknown = Reflect.get(entry, 'capturedAt');
      if (cap !== undefined && parseIsoTimestampMs(cap) === null) return false;
    }
    if (Object.hasOwn(entry, 'sourceKind')) {
      const kind: unknown = Reflect.get(entry, 'sourceKind');
      if (kind !== undefined && (typeof kind !== 'string' || !VALID_SOURCE_KINDS.has(kind))) return false;
    }
  }
  return true;
}
