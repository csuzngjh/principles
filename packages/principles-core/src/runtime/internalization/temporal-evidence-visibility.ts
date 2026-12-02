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
const EMBEDDED_ISO_GLOBAL_RE = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})/g;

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

/** Extract an embedded ISO-8601 timestamp (UTC or offset) from a sourceRef such as `agent_turn:2026-11-11T16:55:52.656Z` or `owner_message:2026-12-01T18:01:00+08:00`. */
export function extractIsoTimestampFromSourceRef(sourceRef: string): string | undefined {
  for (const hit of sourceRef.matchAll(EMBEDDED_ISO_GLOBAL_RE)) {
    const [candidate] = hit;
    if (candidate && parseIsoTimestampMs(candidate) !== null) return candidate;
  }
  return undefined;
}

function isPostHocOwnerSourceRef(sourceRef: string): boolean {
  return sourceRef === 'owner_correction'
    || sourceRef.startsWith('owner_correction:')
    || sourceRef.startsWith('owner_reported:');
}

export function isOwnerMessageSource(sourceRef: string, sourceKind?: EvidenceSourceKind): boolean {
  if (sourceKind === 'owner_correction' || sourceKind === 'user_turn') return true;
  return isPostHocOwnerSourceRef(sourceRef)
    || sourceRef.startsWith('user_turn:')
    || sourceRef.startsWith('owner_message:');
}

/**
 * Deterministic evidence visibility classifier (SPEC-PD-PIPELINE-CONVERGENCE-3STAGE-001 Step 3).
 *
 * Rules (100% deterministic, zero LLM input):
 *   1. Event source kind `'owner_correction'` or `owner_correction` / `owner_reported:`
 *      sourceRef -> ALWAYS `'post_hoc_owner_clarification'`.
 *   2. Otherwise, when both `capturedAt` (explicit or embedded ISO in `sourceRef`)
 *      and `decisionBoundaryAt` are valid ISO-8601 timestamps:
 *        - `capturedAt <= decisionBoundaryAt` -> `'visible_at_decision_time'`
 *        - `capturedAt > decisionBoundaryAt`:
 *            - ONLY Owner-originating events (`user_turn` / `owner_message:` /
 *              `user_turn:` / `owner_correction`) -> `'post_hoc_owner_clarification'`
 *            - non-Owner post-boundary events (`tool_call`, `assistant_turn`,
 *              `system`, etc.) -> `undefined` (never falsely labeled as an Owner
 *              clarification).
 *   3. Otherwise -> `undefined` (unknown; never fabricated).
 */
export function classifyEvidenceVisibility(input: {
  readonly sourceRef: string;
  readonly sourceKind?: EvidenceSourceKind;
  readonly capturedAt?: string;
  readonly decisionBoundaryAt?: string;
}): EvidenceTimeVisibility | undefined {
  if (input.sourceKind === 'owner_correction' || isPostHocOwnerSourceRef(input.sourceRef)) {
    return 'post_hoc_owner_clarification';
  }
  const boundaryMs = parseIsoTimestampMs(input.decisionBoundaryAt);
  if (boundaryMs === null) return undefined;
  const effectiveCapturedAt = input.capturedAt ?? extractIsoTimestampFromSourceRef(input.sourceRef);
  const capturedMs = parseIsoTimestampMs(effectiveCapturedAt);
  if (capturedMs === null) return undefined;
  if (capturedMs <= boundaryMs) {
    return 'visible_at_decision_time';
  }
  return isOwnerMessageSource(input.sourceRef, input.sourceKind)
    ? 'post_hoc_owner_clarification'
    : undefined;
}

const HOST_DECISION_TRACE_KINDS: ReadonlySet<string> = new Set([
  'tool_call',
  'tool_result',
  'assistant_message',
]);

/**
 * Deterministically resolve `decisionBoundaryAt` (real timestamp of the reviewed
 * tool call or host assistant response) from collected runtime evidence.
 *
 * Fail-closed rules:
 *   - When `correctionOccurredAt` (or a `correctionText`-matched user turn) sets
 *     an upper bound `corrMs`, ONLY host turns strictly before `corrMs` (`<`)
 *     qualify; never falls back to post-correction turns (e.g. apology turns).
 *   - `fullTraceTimeline` is filtered strictly to host-decision event kinds
 *     (`tool_call` / `tool_result` / `assistant_message`).
 *   - Returns `undefined` when no credible boundary exists — never fabricates now().
 */
export function resolveDecisionBoundaryAt(input: {
  readonly persistedDecisionBoundaryAt?: string;
  readonly conversationWindow?: readonly { readonly ts: string; readonly role: string; readonly text?: string }[];
  readonly fullTraceTimeline?: readonly { readonly ts: string; readonly kind?: string }[];
  readonly correctionOccurredAt?: string;
  readonly correctionText?: string;
}): string | undefined {
  if (parseIsoTimestampMs(input.persistedDecisionBoundaryAt) !== null) {
    return input.persistedDecisionBoundaryAt?.trim();
  }
  let corrMs = parseIsoTimestampMs(input.correctionOccurredAt);
  if (corrMs === null && typeof input.correctionText === 'string' && input.correctionText.trim() !== '') {
    const targetText = input.correctionText.trim();
    for (const entry of input.conversationWindow ?? []) {
      if (entry.role === 'user' && typeof entry.text === 'string' && entry.text.trim() === targetText) {
        const matchedMs = parseIsoTimestampMs(entry.ts);
        if (matchedMs !== null) {
          corrMs = matchedMs;
          break;
        }
      }
    }
  }

  // Primary runtime boundary: reviewed tool call or host assistant turn in conversationWindow.
  const hostTurns = (input.conversationWindow ?? [])
    .filter((entry) => entry.role === 'tool' || entry.role === 'assistant')
    .map((entry) => ({ ts: entry.ts.trim(), ms: parseIsoTimestampMs(entry.ts) }))
    .filter((entry): entry is { ts: string; ms: number } => entry.ms !== null);

  if (hostTurns.length > 0) {
    const pool = corrMs !== null
      ? hostTurns.filter((entry) => entry.ms < corrMs)
      : hostTurns;
    if (pool.length > 0) {
      let [latest] = pool;
      for (const entry of pool) {
        if (latest === undefined || entry.ms >= latest.ms) latest = entry;
      }
      if (latest !== undefined) return latest.ts;
    }
  }

  // Secondary runtime boundary: fullTrace timeline host-decision entries only.
  const traceEntries = (input.fullTraceTimeline ?? [])
    .filter((entry) => entry.kind !== undefined && HOST_DECISION_TRACE_KINDS.has(entry.kind))
    .map((entry) => ({ ts: entry.ts.trim(), ms: parseIsoTimestampMs(entry.ts) }))
    .filter((entry): entry is { ts: string; ms: number } => entry.ms !== null);
  if (traceEntries.length > 0) {
    const pool = corrMs !== null
      ? traceEntries.filter((entry) => entry.ms < corrMs)
      : traceEntries;
    if (pool.length > 0) {
      let [latest] = pool;
      for (const entry of pool) {
        if (latest === undefined || entry.ms >= latest.ms) latest = entry;
      }
      if (latest !== undefined) return latest.ts;
    }
  }

  return undefined;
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
