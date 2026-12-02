/**
 * Formation Context — bounded projection of ALREADY-PERSISTED formation
 * evidence into a peer runner's prompt payload (PRI-838 / PRI-839).
 *
 * PRI-835 (Formation Context Connectivity Audit) established the gap this
 * module closes: the identifiers that link a formation back to its evidence —
 * `scribe.sourceTrace.dreamerArtifactId`, the dreamer artifact's
 * `lineageArtifactIds` — are ALREADY persisted and ALREADY reach the runner.
 * They were simply never resolved into prompt *content*.
 *
 *   ⇒ This is a CONNECTION fix, not a capability addition:
 *     no new artifact kind, no new storage, no new authority, no feature flag,
 *     no change to any output schema or validator.
 *
 * `ArtifactSummary / deriveArtifactSummary` (artifact-summary.ts) is the only
 * bounded-projection implementation that survived PRI-819 R-06 in this layer,
 * and this module deliberately mirrors its contracts rather than inventing a
 * second idiom:
 *   - pure projection over structured output that is already persisted;
 *   - untrusted JSON is read with `Object.hasOwn` + `typeof` / `Array.isArray`
 *     guards — never an `as` cast (rc-1 / rc-2 / rc-5 / ERR-013);
 *   - every emitted value is clamped, and every value dropped by the bound is
 *     accounted for in `truncationNotes` or `omittedFields` (rc-9 — degradation
 *     must be observable, never silent);
 *   - deterministic: identical input yields byte-identical output.
 *
 * Deliberately NOT restored: the retired PRI-634 Layer 0/1/2 plane
 * (`ContextManifest` / `PromptBudgetManager` / `CandidateLineage`). PRI-819 R-06
 * removed it for never graduating, and PRI-835 explicitly rules out reviving
 * it. The budget below is a small, local, explicit cap — not a budget manager.
 *
 * Consumers (materially different → not a speculative seam):
 *   - Scribe   (PRI-838): dreamer proposals + source diagnosis + provenance;
 *   - Artificer(PRI-839): bounded, priority-ranked candidate set + differences;
 *   - Evaluator(PRI-843/846): pain-faithfulness grounding + mismatch routing;
 *   - Owner Decision Review (PRI-858): bounded diagnosis + pain provenance
 *     projected onto the decision snapshot (observation only, read-only store).
 *
 * @see docs/audit/PRI-835-formation-context-connectivity-audit.md (§DC-1, §DC-3, §6.1 C1/C2)
 */

// ── Budget contract ──────────────────────────────────────────────────────────

import { isAuthoredSnapshotSection } from '../intent/intent-snapshot.js';

export const FORMATION_CONTEXT_VERSION = 'formation-context.v1';

/** `DreamerOutputV1Schema` allows 1..5 candidates — the bound matches the schema. */
export const FORMATION_CANDIDATE_LIMIT = 5;

/** Per-field clamp. Mirrors `SUMMARY_FIELD_MAX_CHARS` (artifact-summary.ts). */
export const FORMATION_FIELD_MAX_CHARS = 400;

export const FORMATION_DIAGNOSIS_EVIDENCE_LIMIT = 8;
const FORMATION_DIAGNOSIS_VIOLATED_LIMIT = 8;
/**
 * Step 3 timeline caps (Dreamer / Philosopher `evidenceTimeline`). The timeline
 * duplicates evidence already present in `predecessorOutput`, so it must not
 * grow with the evidence count: post-hoc Owner clarifications are scarce and
 * decision-critical (larger bound), decision-time entries mirror the evidence
 * projection limit. Anything dropped is counted in `omittedFromTimeline` (rc-9).
 */
export const FORMATION_TIMELINE_VISIBLE_LIMIT = FORMATION_DIAGNOSIS_EVIDENCE_LIMIT;
export const FORMATION_TIMELINE_POST_HOC_LIMIT = 16;
const FORMATION_DIAGNOSIS_RECOMMENDATION_LIMIT = 5;
const FORMATION_DREAMER_CONTEXT_REF_LIMIT = 8;

/**
 * Hard cap on the SERIALIZED formation block. The projection is trimmed to fit
 * it — never truncated mid-JSON — and every dropped item is recorded in
 * `truncationNotes`.
 *
 * PRI-815 Phase A measured the cost of this information channel at +24.9%
 * tokens for the frozen three-block payload; 8000 chars ≈ 2000 tokens keeps
 * that proportion for a smaller real-world field mix.
 */
export const FORMATION_TOTAL_MAX_CHARS = 8000;

/**
 * Per-section caps. They exist so the degradation ORDER is sensible: without
 * them a single oversized diagnosis could only be satisfied by dropping every
 * candidate, which is the wrong trade (the proposals are the unique content).
 */
export const FORMATION_PROPOSALS_MAX_CHARS = 4000;
export const FORMATION_DIAGNOSIS_MAX_CHARS = 3500;
/**
 * SIA v1.2: the captured INTENT.md sections the strategic basis is read from.
 * Bounded separately from the diagnosis block so a long INTENT.md trims the
 * snapshot (recorded) instead of dropping the whole diagnosis.
 */
export const FORMATION_INTENT_SECTIONS_MAX_CHARS = 2000;
const FORMATION_INTENT_SECTION_MAX_CHARS = 600;
const FORMATION_INTENT_SECTION_LIMIT = 5;
/** Lineage ids are identity, not content — capped last, and only as a last resort. */
export const FORMATION_LINEAGE_ID_LIMIT = 16;

/**
 * Diagnostic stage task kinds that can carry the source diagnosis, in
 * descending authority. `diag_router` emits the canonical
 * `DiagnosticianOutputV2`; the earlier stages emit narrower schemas handled by
 * the tolerant readers below.
 */
export const FORMATION_DIAGNOSIS_TASK_KINDS = ['diag_router', 'diag_distiller', 'diag_rootcause'] as const;

// ── Projected shapes ─────────────────────────────────────────────────────────

/**
 * One Dreamer proposal, projected and clamped.
 *
 * Both orderings are exposed so a consumer never has to guess which one it is
 * reading:
 *   - `candidateIndex` — the order the Dreamer authored;
 *   - `priorityRank`   — a DERIVED 1-based reading aid (see `rankCandidates`).
 */
export interface FormationCandidateProjection {
  readonly candidateIndex: number;
  readonly priorityRank: number;
  readonly badDecision: string;
  readonly betterDecision: string;
  readonly rationale: string;
  readonly confidence: number | null;
  readonly riskLevel: string | null;
  readonly strategicPerspective: string | null;
}

interface FormationDiagnosisViolatedPrinciple {
  readonly principleId: string | null;
  readonly title: string | null;
  readonly rationale: string;
}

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
 * Clamp one field to the per-field budget (mirrors `artifact-summary.ts`).
 */
function clamp(text: string, max: number = FORMATION_FIELD_MAX_CHARS): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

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

function isOwnerMessageSource(sourceRef: string, sourceKind?: EvidenceSourceKind): boolean {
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

function classifyDiagnosisEvidenceEntries(
  diagnosisContent: unknown,
  maxItems?: number,
): {
  readonly decisionBoundaryAt?: string;
  readonly entries: readonly FormationDiagnosisEvidence[];
} {
  if (diagnosisContent === null || typeof diagnosisContent !== 'object' || Array.isArray(diagnosisContent)) {
    return { entries: [] };
  }
  // Security boundary (P0 anti-spoofing): read `decisionBoundaryAt` and
  // `capturedAt` EXCLUSIVELY from server-authored `evidenceVisibility` or
  // embedded ISO timestamps in `sourceRef` — NEVER from LLM-authored fields
  // (`diagnosisContent.decisionBoundaryAt` or `evidence[].capturedAt`).
  const rawVisRecord: unknown = Object.hasOwn(diagnosisContent, 'evidenceVisibility')
    ? Reflect.get(diagnosisContent, 'evidenceVisibility')
    : undefined;
  const serverVis = isValidDeterministicEvidenceVisibilityRecord(rawVisRecord) ? rawVisRecord : undefined;
  const decisionBoundaryAt = serverVis?.decisionBoundaryAt;

  const rawEvidence: unknown = Object.hasOwn(diagnosisContent, 'evidence')
    ? Reflect.get(diagnosisContent, 'evidence')
    : undefined;
  const rawList = Array.isArray(rawEvidence)
    ? (maxItems !== undefined ? rawEvidence.slice(0, maxItems) : rawEvidence)
    : [];

  const projected: FormationDiagnosisEvidence[] = [];
  for (const rawEntry of rawList) {
    if (rawEntry === null || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) continue;
    const rawRef: unknown = Object.hasOwn(rawEntry, 'sourceRef') ? Reflect.get(rawEntry, 'sourceRef') : undefined;
    const rawNote: unknown = Object.hasOwn(rawEntry, 'note') ? Reflect.get(rawEntry, 'note') : undefined;
    if (typeof rawRef !== 'string' || rawRef.trim() === '' || typeof rawNote !== 'string' || rawNote.trim() === '') {
      continue;
    }
    const sourceRef = rawRef;
    const serverEntry = serverVis !== undefined && Object.hasOwn(serverVis.bySourceRef, sourceRef)
      ? serverVis.bySourceRef[sourceRef]
      : undefined;
    const capturedAt = serverEntry?.capturedAt ?? extractIsoTimestampFromSourceRef(sourceRef);

    // Deterministic re-check always overrides: owner_correction and post-boundary
    // Owner messages can never be reclassified as decision-time visible, and
    // non-Owner post-boundary events are never mislabeled as Owner clarifications.
    const computedVisibility = classifyEvidenceVisibility({
      sourceRef,
      sourceKind: serverEntry?.sourceKind,
      capturedAt,
      decisionBoundaryAt,
    }) ?? (serverEntry?.visibility === 'visible_at_decision_time'
      || (serverEntry?.visibility === 'post_hoc_owner_clarification'
        && isOwnerMessageSource(sourceRef, serverEntry.sourceKind))
      ? serverEntry.visibility
      : undefined);

    projected.push({
      sourceRef: clamp(sourceRef),
      note: clamp(rawNote),
      ...(capturedAt !== undefined ? { capturedAt } : {}),
      ...(computedVisibility !== undefined ? { visibility: computedVisibility } : {}),
    });
  }

  return {
    ...(decisionBoundaryAt !== undefined ? { decisionBoundaryAt } : {}),
    entries: projected,
  };
}

/**
 * Deterministically partition a persisted diagnosis artifact's evidence into
 * `visibleAtDecisionTime` and `postHocOwnerClarifications`.
 *
 * Uses ONLY server-authored `evidenceVisibility` metadata and deterministic
 * `classifyEvidenceVisibility(...)` rules — NEVER trusts LLM-authored
 * `decisionBoundaryAt`, `capturedAt`, or `visibility` fields. Returns
 * `undefined` when zero evidence items were classified (avoiding empty-column
 * directive injection).
 */
export function partitionDiagnosisEvidenceByVisibility(
  diagnosisContent: unknown,
): FormationEvidenceTimeline | undefined {
  const { decisionBoundaryAt, entries } = classifyDiagnosisEvidenceEntries(diagnosisContent);
  const visibleAll = entries.filter((item) => item.visibility === 'visible_at_decision_time');
  const postHocAll = entries.filter((item) => item.visibility === 'post_hoc_owner_clarification');

  if (visibleAll.length === 0 && postHocAll.length === 0) {
    return undefined;
  }

  const visibleAtDecisionTime = visibleAll.slice(0, FORMATION_TIMELINE_VISIBLE_LIMIT);
  const postHocOwnerClarifications = postHocAll.slice(0, FORMATION_TIMELINE_POST_HOC_LIMIT);
  const omittedFromTimeline =
    (visibleAll.length - visibleAtDecisionTime.length) + (postHocAll.length - postHocOwnerClarifications.length);

  return {
    ...(decisionBoundaryAt !== undefined ? { decisionBoundaryAt } : {}),
    visibleAtDecisionTime,
    postHocOwnerClarifications,
    ...(omittedFromTimeline > 0 ? { omittedFromTimeline } : {}),
  };
}

/**
 * SIA v1.2 (SPEC §9.2): Stage A's intent tension, projected verbatim (clamped)
 * as the ONLY strategic reading entry point for downstream stages. It is a
 * tension TYPE — never a strategic-relevance state (SPEC §7.1).
 */
export interface FormationIntentTensionProjection {
  readonly source: string;
  readonly evidenceStrength: string | null;
  readonly relatedIntentFields: readonly string[];
  readonly evidence: readonly string[];
  readonly explanation: string | null;
  readonly intentDocHash: string | null;
}

/** SIA v1.2: the captured INTENT.md sections carried by the Stage A artifact. */
export interface FormationIntentSnapshotProjection {
  readonly contentHash: string;
  readonly capturedAt: string;
  readonly sections: readonly { readonly key: string; readonly text: string }[];
}

/** SIA v1.2: identity-only reference recorded in `provenance` (survives budget drops). */
export interface FormationStrategicIntentRef {
  readonly contentHash: string;
  readonly capturedAt: string;
  readonly intentVersionId?: string;
}

export interface FormationDiagnosisProjection {
  readonly artifactId: string;
  readonly taskId: string;
  /** The diagnostic stage this projection came from (`diag_router`, …). */
  readonly stage: string;
  readonly rootCause: string | null;
  readonly summary: string | null;
  readonly violatedPrinciples: readonly FormationDiagnosisViolatedPrinciple[];
  readonly evidence: readonly FormationDiagnosisEvidence[];
  /** Step 3 (Exp-2): deterministic timestamp of the reviewed decision point. */
  readonly decisionBoundaryAt?: string;
  /** Step 3 (Exp-2): evidence deterministically visible at or before decisionBoundaryAt. */
  readonly visibleAtDecisionTimeEvidence?: readonly FormationDiagnosisEvidence[];
  /** Step 3 (Exp-2): post-hoc Owner clarifications (future expectations only, never past knowledge). */
  readonly postHocOwnerClarifications?: readonly FormationDiagnosisEvidence[];
  /** `description` of each recommendation, bounded; kind is prefixed inline. */
  readonly recommendations: readonly string[];
  readonly confidence: number | null;
  /** SIA v1.2: Stage A intent tension (absent when Stage A produced none). */
  readonly intentTension?: FormationIntentTensionProjection;
  /** SIA v1.2: the fixed IntentSnapshot Stage A captured (absent on legacy artifacts). */
  readonly intentSnapshot?: FormationIntentSnapshotProjection;
  /** Field names the tolerant readers could not resolve (rc-9). */
  readonly omittedFields: readonly string[];
}

export interface FormationProvenance {
  readonly sourceDreamerArtifactId: string;
  readonly sourceDreamerTaskId: string;
  readonly sourceDiagnosisArtifactId: string | null;
  readonly sourceDiagnosisTaskId: string | null;
  readonly sourcePainId: string | null;
  readonly lineageArtifactIds: readonly string[];
  /** SIA v1.2: strategic snapshot identity (absent for legacy formations). */
  readonly strategicIntent?: FormationStrategicIntentRef;
}

export interface FormationContext {
  readonly version: string;
  /** ALL candidates the Dreamer proposed — never only the selected one. */
  readonly dreamerProposals: readonly FormationCandidateProjection[];
  /** `DreamerOutput.contextRefs` — the evidence references the Dreamer consumed. */
  readonly dreamerContextRefs: readonly string[];
  readonly sourceDiagnosis?: FormationDiagnosisProjection;
  readonly provenance: FormationProvenance;
  readonly truncationNotes: readonly string[];
}

// ── Runtime guards (rc-1 / rc-2 / rc-5, mirroring artifact-summary.ts) ──────

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Reads a non-empty string by OWN property key. Empty/whitespace-only counts as absent. */
function readString(source: unknown, key: string): string | null {
  if (!isRecord(source) || !Object.hasOwn(source, key)) return null;
  const value = source[key];
  if (typeof value !== 'string') return null;
  return value.trim() === '' ? null : value;
}

function readArray(source: unknown, key: string): readonly unknown[] | null {
  if (!isRecord(source) || !Object.hasOwn(source, key)) return null;
  const value = source[key];
  return Array.isArray(value) ? value : null;
}

/** rc-1: no blind `as number` — a finite number or nothing. */
function readNumber(source: unknown, key: string): number | null {
  if (!isRecord(source) || !Object.hasOwn(source, key)) return null;
  const value = source[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** Parses untrusted contentJson. Returns null when it is not a JSON object. */
function parseContentJson(contentJson: string): Record<string, unknown> | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(contentJson);
  } catch {
    return null;
  }
  return isRecord(parsed) ? parsed : null;
}

// ── Candidate priority (PRI-839) ─────────────────────────────────────────────

const RISK_ORDER: Readonly<Record<string, number>> = { low: 0, medium: 1, high: 2 };

/**
 * `DreamerOutput` carries NO explicit priority field, so priority is DERIVED
 * deterministically from the signals the Dreamer did author:
 *
 *   1. `confidence` DESC — the Dreamer's own confidence in the proposal;
 *   2. `riskLevel` ASC (low < medium < high) — least risky first on a tie;
 *   3. `candidateIndex` ASC — authored order as the final tiebreak.
 *
 * This is a READING AID over Dreamer-authored evidence, **not a new
 * authority**. The Philosopher critique remains the sole authority on which
 * proposals were rejected — which is exactly why the prompt contract that
 * consumes this projection states "do NOT revive a proposal the critique
 * explicitly rejected".
 */
function rankCandidates<T extends { readonly confidence: number | null; readonly riskLevel: string | null; readonly candidateIndex: number }>(
  candidates: readonly T[],
): readonly (T & { readonly priorityRank: number })[] {
  const ordered = [...candidates].sort((a, b) => {
    const confidenceDelta = (b.confidence ?? -1) - (a.confidence ?? -1);
    if (confidenceDelta !== 0) return confidenceDelta;
    const riskDelta = (RISK_ORDER[a.riskLevel ?? ''] ?? 3) - (RISK_ORDER[b.riskLevel ?? ''] ?? 3);
    if (riskDelta !== 0) return riskDelta;
    return a.candidateIndex - b.candidateIndex;
  });
  return ordered.map((candidate, index) => ({ ...candidate, priorityRank: index + 1 }));
}

/**
 * Deterministic, factual summary of how the proposals differ — a bounded
 * alternative to dumping every candidate verbatim. States only what the
 * evidence actually shows (count, risk spread, distinct better-decisions);
 * it never editorialises about which proposal is "best".
 */
export function summarizeCandidateDifferences(
  candidates: readonly FormationCandidateProjection[],
): string {
  if (candidates.length === 0) return 'No dreamer proposals were available.';
  if (candidates.length === 1) {
    return `1 proposal available (candidateIndex ${candidates[0]?.candidateIndex ?? 0}); no alternatives were proposed.`;
  }
  const riskCounts = new Map<string, number>();
  for (const candidate of candidates) {
    const risk = candidate.riskLevel ?? 'unspecified';
    riskCounts.set(risk, (riskCounts.get(risk) ?? 0) + 1);
  }
  const riskSpread = [...riskCounts.entries()]
    .map(([risk, count]) => `${risk}=${count}`)
    .join(', ');
  const distinctBetterDecisions = new Set(candidates.map((candidate) => candidate.betterDecision)).size;
  const confidences = candidates
    .map((candidate) => candidate.confidence)
    .filter((confidence): confidence is number => confidence !== null);
  const confidenceRange = confidences.length === 0
    ? 'unspecified'
    : `${Math.min(...confidences)}..${Math.max(...confidences)}`;
  return [
    `${candidates.length} mutually distinct proposals (this is a bounded top-${candidates.length} view, not necessarily the full set).`,
    `risk spread: ${riskSpread}`,
    `distinct better-decisions: ${distinctBetterDecisions}`,
    `dreamer confidence range: ${confidenceRange}`,
  ].join(' ');
}

// ── Dreamer projection ───────────────────────────────────────────────────────

interface DreamerProjection {
  readonly candidates: readonly FormationCandidateProjection[];
  readonly contextRefs: readonly string[];
  readonly sourcePainId: string | null;
  /** VALID proposals dropped by the candidate bound (malformed entries excluded). */
  readonly omittedCandidateCount: number;
  /** Candidates dropped by the bound and malformed entries skipped (rc-9). */
  readonly truncationNotes: readonly string[];
}

/**
 * Project a Dreamer artifact's contentJson into a bounded candidate set.
 *
 * Never throws. A malformed candidate is SKIPPED and recorded, so one bad
 * element cannot discard the whole formation's alternatives.
 */
export function projectDreamerProposals(
  dreamerContent: Record<string, unknown>,
): DreamerProjection {
  const truncationNotes: string[] = [];

  const rawContextRefs = readArray(dreamerContent, 'contextRefs') ?? [];
  const contextRefStrings = rawContextRefs.filter(
    (entry): entry is string => typeof entry === 'string' && entry.trim() !== '',
  );
  if (contextRefStrings.length > FORMATION_DREAMER_CONTEXT_REF_LIMIT) {
    truncationNotes.push(
      `dreamer contextRefs truncated: ${contextRefStrings.length} -> ${FORMATION_DREAMER_CONTEXT_REF_LIMIT}`,
    );
  }
  const contextRefs = contextRefStrings
    .slice(0, FORMATION_DREAMER_CONTEXT_REF_LIMIT)
    .map((ref) => clamp(ref));

  const rawCandidates = readArray(dreamerContent, 'candidates') ?? [];
  const projected: FormationCandidateProjection[] = [];
  let malformed = 0;

  for (let index = 0; index < rawCandidates.length; index += 1) {
    const entry = rawCandidates[index];
    const badDecision = readString(entry, 'badDecision');
    const betterDecision = readString(entry, 'betterDecision');
    const rationale = readString(entry, 'rationale');
    if (badDecision === null || betterDecision === null || rationale === null) {
      // rc-9: a malformed candidate is an observable loss, never a silent one.
      malformed += 1;
      continue;
    }
    const authoredIndex = readNumber(entry, 'candidateIndex');
    const strategicPerspective = readString(entry, 'strategicPerspective');
    projected.push({
      candidateIndex: authoredIndex ?? index,
      priorityRank: 0, // assigned by rankCandidates below
      badDecision: clamp(badDecision),
      betterDecision: clamp(betterDecision),
      rationale: clamp(rationale),
      confidence: readNumber(entry, 'confidence'),
      riskLevel: readString(entry, 'riskLevel'),
      strategicPerspective: strategicPerspective === null ? null : clamp(strategicPerspective),
    });
  }

  if (malformed > 0) {
    truncationNotes.push(`dreamer candidates skipped as malformed: ${malformed}`);
  }

  const withinBound = projected.slice(0, FORMATION_CANDIDATE_LIMIT);
  if (projected.length > withinBound.length) {
    truncationNotes.push(
      `dreamer candidates truncated: ${projected.length} -> ${withinBound.length} (bounded projection)`,
    );
  }

  return {
    candidates: rankCandidates(withinBound),
    contextRefs,
    sourcePainId: readString(dreamerContent, 'sourcePainId'),
    omittedCandidateCount: projected.length - withinBound.length,
    truncationNotes,
  };
}

// ── Diagnosis projection ─────────────────────────────────────────────────────

/**
 * SIA v1.2 (SPEC §9.2): project Stage A's `intentTension` verbatim, clamped.
 * Returns null when the value is not a usable tension object — the caller
 * records the loss in `omittedFields` (rc-9).
 */
function projectIntentTension(value: unknown): FormationIntentTensionProjection | null {
  if (!isRecord(value)) return null;
  const source = readString(value, 'source');
  if (source === null) return null;
  const relatedIntentFields = (readArray(value, 'relatedIntentFields') ?? [])
    .filter((entry): entry is string => typeof entry === 'string' && entry.trim() !== '');
  const evidence = (readArray(value, 'evidence') ?? [])
    .filter((entry): entry is string => typeof entry === 'string' && entry.trim() !== '')
    .slice(0, 3)
    .map((entry) => clamp(entry));
  const explanation = readString(value, 'explanation');
  return {
    source,
    evidenceStrength: readString(value, 'evidenceStrength'),
    relatedIntentFields,
    evidence,
    explanation: explanation === null ? null : clamp(explanation),
    intentDocHash: readString(value, 'intentDocHash'),
  };
}

/**
 * SIA v1.2 (SPEC §9.5) + SPEC §20.1: project the fixed IntentSnapshot Stage A
 * captured. The section TEXT is the strategic basis the Scribe must use; it is
 * clamped per section and capped by `FORMATION_INTENT_SECTIONS_MAX_CHARS` at
 * budget time.
 *
 * Only OWNER-AUTHORED sections survive: `missing` / `placeholder` entries are
 * dropped, and any entry whose body re-classifies as template / blank content
 * is dropped too (historical snapshots carry no `placeholder` marker, so the
 * text is re-classified with the same deterministic rules). Returning `null`
 * when nothing survives keeps "no usable strategic basis" distinguishable from
 * "a snapshot with an empty section list".
 */
function projectIntentSnapshot(value: unknown): FormationIntentSnapshotProjection | null {
  if (!isRecord(value)) return null;
  const contentHash = readString(value, 'contentHash');
  const capturedAt = readString(value, 'capturedAt');
  if (contentHash === null || capturedAt === null) return null;
  const lang = readString(value, 'lang');
  const sections = (readArray(value, 'sections') ?? [])
    .slice(0, FORMATION_INTENT_SECTION_LIMIT)
    .flatMap((entry) => {
      const key = readString(entry, 'key');
      const text = readString(entry, 'text');
      if (key === null || text === null) return [];
      if (lang === 'zh-CN' || lang === 'en') {
        if (!isAuthoredSnapshotSection(entry, lang)) return [];
      } else if (isRecord(entry) && (entry.missing === true || entry.placeholder === true)) {
        return [];
      }
      return [{ key, text: clamp(text, FORMATION_INTENT_SECTION_MAX_CHARS) }];
    });
  if (sections.length === 0) return null;
  return { contentHash, capturedAt, sections };
}

/**
 * Tolerant projection over a diagnostic stage artifact. `diag_router` emits the
 * canonical `DiagnosticianOutputV2`; earlier stages expose a narrower schema,
 * so unresolvable fields are recorded in `omittedFields` instead of failing.
 */
export function projectDiagnosisOutput(
  diagnosisContent: Record<string, unknown>,
  identity: { readonly artifactId: string; readonly taskId: string; readonly stage: string },
): FormationDiagnosisProjection {
  const omittedFields: string[] = [];

  const rootCause = readString(diagnosisContent, 'rootCause');
  if (rootCause === null) omittedFields.push('rootCause');
  const summary = readString(diagnosisContent, 'summary');
  if (summary === null) omittedFields.push('summary');

  const rawViolated = readArray(diagnosisContent, 'violatedPrinciples') ?? [];
  if (rawViolated.length === 0) omittedFields.push('violatedPrinciples');
  const violatedPrinciples = rawViolated
    .slice(0, FORMATION_DIAGNOSIS_VIOLATED_LIMIT)
    .map((entry): FormationDiagnosisViolatedPrinciple | null => {
      const rationale = readString(entry, 'rationale');
      if (rationale === null) return null;
      const principleId = readString(entry, 'principleId');
      const title = readString(entry, 'title');
      return {
        principleId,
        title: title === null ? null : clamp(title),
        rationale: clamp(rationale),
      };
    })
    .filter((entry): entry is FormationDiagnosisViolatedPrinciple => entry !== null);
  if (rawViolated.length > FORMATION_DIAGNOSIS_VIOLATED_LIMIT) {
    omittedFields.push(
      `violatedPrinciples[${FORMATION_DIAGNOSIS_VIOLATED_LIMIT}..${rawViolated.length - 1}]`,
    );
  }

  const rawEvidence = readArray(diagnosisContent, 'evidence') ?? [];
  if (rawEvidence.length === 0) omittedFields.push('evidence');
  // Single index-aligned pass avoids clamped-sourceRef Map collisions (P2-2).
  const classifiedEvidence = classifyDiagnosisEvidenceEntries(
    diagnosisContent,
    FORMATION_DIAGNOSIS_EVIDENCE_LIMIT,
  );
  const evidence = classifiedEvidence.entries;
  const visibleAtDecisionTimeEvidence = evidence.filter((item) => item.visibility === 'visible_at_decision_time');
  const postHocOwnerClarifications = evidence.filter((item) => item.visibility === 'post_hoc_owner_clarification');
  const temporalTimeline: FormationEvidenceTimeline | undefined =
    visibleAtDecisionTimeEvidence.length > 0 || postHocOwnerClarifications.length > 0
      ? {
          ...(classifiedEvidence.decisionBoundaryAt !== undefined
            ? { decisionBoundaryAt: classifiedEvidence.decisionBoundaryAt }
            : {}),
          visibleAtDecisionTime: visibleAtDecisionTimeEvidence,
          postHocOwnerClarifications,
        }
      : undefined;
  if (rawEvidence.length > FORMATION_DIAGNOSIS_EVIDENCE_LIMIT) {
    omittedFields.push(
      `evidence[${FORMATION_DIAGNOSIS_EVIDENCE_LIMIT}..${rawEvidence.length - 1}]`,
    );
  }

  const rawRecommendations = readArray(diagnosisContent, 'recommendations') ?? [];
  if (rawRecommendations.length === 0) omittedFields.push('recommendations');
  const recommendations = rawRecommendations
    .slice(0, FORMATION_DIAGNOSIS_RECOMMENDATION_LIMIT)
    .map((entry): string | null => {
      const description = readString(entry, 'description');
      if (description === null) return null;
      const kind = readString(entry, 'kind');
      return clamp(kind === null ? description : `[${kind}] ${description}`);
    })
    .filter((entry): entry is string => entry !== null);
  if (rawRecommendations.length > FORMATION_DIAGNOSIS_RECOMMENDATION_LIMIT) {
    omittedFields.push(
      `recommendations[${FORMATION_DIAGNOSIS_RECOMMENDATION_LIMIT}..${rawRecommendations.length - 1}]`,
    );
  }

  const confidence = readNumber(diagnosisContent, 'confidence');
  if (confidence === null) omittedFields.push('confidence');

  const rawTension: unknown = Object.hasOwn(diagnosisContent, 'intentTension')
    ? diagnosisContent.intentTension
    : undefined;
  const projectedTension = rawTension === undefined ? null : projectIntentTension(rawTension);
  if (rawTension !== undefined && projectedTension === null) omittedFields.push('intentTension');

  const rawSnapshot: unknown = Object.hasOwn(diagnosisContent, 'intentSnapshot')
    ? diagnosisContent.intentSnapshot
    : undefined;
  const projectedSnapshot = rawSnapshot === undefined ? null : projectIntentSnapshot(rawSnapshot);
  if (rawSnapshot !== undefined && projectedSnapshot === null) omittedFields.push('intentSnapshot');

  // SPEC §20.1 / P1-1: the strategic half of the diagnosis is credible ONLY
  // when the SERVER captured an authored snapshot. Without one, a model-authored
  // `intentTension` has no verifiable basis: it is a self-report about sections
  // nobody proved the Owner wrote, so it must not reach any peer prompt at all
  // (downstream relevance then reads `not_configured` / `insufficient_evidence`
  // and no `owner_intent` conflict can be confirmed from it).
  let intentTension: FormationIntentTensionProjection | null = null;
  if (projectedSnapshot === null) {
    if (projectedTension !== null) omittedFields.push('intentTension');
  } else if (projectedTension !== null) {
    // Snapshot present: the tension may only cite sections that survived the
    // authored filter. A legacy / hand-built artifact that cites a template or
    // missing section is narrowed here, so Dreamer / Philosopher / Scribe never
    // receive a strategic claim the server would refuse at approval time.
    const authored = new Set(projectedSnapshot.sections.map((section) => section.key));
    const kept = projectedTension.relatedIntentFields.filter((field) => authored.has(field));
    if (kept.length !== projectedTension.relatedIntentFields.length) {
      omittedFields.push('intentTension.relatedIntentFields');
    }
    intentTension = kept.length === 0 ? null : { ...projectedTension, relatedIntentFields: kept };
  }
  const intentSnapshot = projectedSnapshot;
  return {
    artifactId: identity.artifactId,
    taskId: identity.taskId,
    stage: identity.stage,
    rootCause: rootCause === null ? null : clamp(rootCause),
    summary: summary === null ? null : clamp(summary),
    violatedPrinciples,
    evidence,
    ...(temporalTimeline !== undefined
      ? {
          ...(temporalTimeline.decisionBoundaryAt !== undefined ? { decisionBoundaryAt: temporalTimeline.decisionBoundaryAt } : {}),
          visibleAtDecisionTimeEvidence: temporalTimeline.visibleAtDecisionTime,
          postHocOwnerClarifications: temporalTimeline.postHocOwnerClarifications,
        }
      : {}),
    recommendations,
    confidence,
    ...(intentTension !== null ? { intentTension } : {}),
    ...(intentSnapshot !== null ? { intentSnapshot } : {}),
    omittedFields,
  };
}

// ── Resolution ───────────────────────────────────────────────────────────────

/**
 * P1-2 (`intent_engineering` off): remove the strategic half of a Stage A
 * artifact before it reaches a peer prompt. Ordinary diagnosis material —
 * `rootCause` / `summary` / `violatedPrinciples` / `evidence` /
 * `recommendations` / `confidence` — is preserved verbatim.
 *
 * Returns the input unchanged when it is not a record (never fabricates).
 */
export function stripStrategicDiagnosisKeys(content: unknown): unknown {
  if (!isRecord(content)) return content;
  const stripped: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(content)) {
    if (key === 'intentSnapshot' || key === 'intentTension') continue;
    stripped[key] = entry;
  }
  return stripped;
}

/**
 * P1-2 (`intent_engineering` off): remove the strategic projection from a
 * FormationContext. The Scribe still builds the V1 contract from the ordinary
 * diagnosis material, but no snapshot, tension or `provenance.strategicIntent`
 * may reach its prompt while the flag is off.
 */
export function stripStrategicIntentFromFormationContext(
  context: FormationContext,
): FormationContext {
  const diagnosis = context.sourceDiagnosis;
  const strippedDiagnosis: FormationDiagnosisProjection | undefined = diagnosis === undefined
    ? undefined
    : {
        artifactId: diagnosis.artifactId,
        taskId: diagnosis.taskId,
        stage: diagnosis.stage,
        rootCause: diagnosis.rootCause,
        summary: diagnosis.summary,
        violatedPrinciples: diagnosis.violatedPrinciples,
        evidence: diagnosis.evidence,
        ...(diagnosis.decisionBoundaryAt !== undefined ? { decisionBoundaryAt: diagnosis.decisionBoundaryAt } : {}),
        ...(diagnosis.visibleAtDecisionTimeEvidence !== undefined
          ? { visibleAtDecisionTimeEvidence: diagnosis.visibleAtDecisionTimeEvidence }
          : {}),
        ...(diagnosis.postHocOwnerClarifications !== undefined
          ? { postHocOwnerClarifications: diagnosis.postHocOwnerClarifications }
          : {}),
        recommendations: diagnosis.recommendations,
        confidence: diagnosis.confidence,
        omittedFields: diagnosis.omittedFields,
      };
  const { provenance } = context;
  return {
    ...context,
    ...(strippedDiagnosis !== undefined ? { sourceDiagnosis: strippedDiagnosis } : {}),
    provenance: {
      sourceDreamerArtifactId: provenance.sourceDreamerArtifactId,
      sourceDreamerTaskId: provenance.sourceDreamerTaskId,
      sourceDiagnosisArtifactId: provenance.sourceDiagnosisArtifactId,
      sourceDiagnosisTaskId: provenance.sourceDiagnosisTaskId,
      sourcePainId: provenance.sourcePainId,
      lineageArtifactIds: provenance.lineageArtifactIds,
    },
  };
}

/** Narrow task view — phase identity lives on the task row, never on the artifact. */
export interface FormationTaskView {
  readonly taskKind: string;
  readonly status: string;
  readonly dependencyTaskIds: readonly string[];
}

/**
 * Minimal artifact view the resolver reads — deliberately NOT `PIArtifactRecord`:
 * the Owner Decision review store (PRI-858) projects the same durable facts
 * through the narrower `DecisionArtifactRecord`, and a read-only consumer must
 * not be forced to fabricate write-surface columns (updatedAt et al.) just to
 * satisfy the type. `PIArtifactRecord` structurally satisfies this view, so
 * existing runners keep passing `this.artifactStore` unchanged.
 */
export interface FormationArtifactView {
  readonly artifactId: string;
  readonly sourceTaskId: string;
  readonly contentJson: string;
  readonly lineageArtifactIds: readonly string[];
}

export interface FormationArtifactReader {
  getArtifactById(artifactId: string): Promise<FormationArtifactView | null>;
  listBySourceTaskId(sourceTaskId: string): Promise<readonly FormationArtifactView[]>;
}

export interface FormationContextResolverParams {
  /**
   * Untrusted. The dreamer artifact id the upstream stage copied out of the
   * philosopher artifact (`philosopher.sourceDreamerArtifactId`).
   */
  readonly sourceDreamerArtifactId: string | undefined;
  readonly artifactStore: FormationArtifactReader;
  /**
   * Resolves a task row (with hydrated PI dependency ids).
   *
   * Required because every PI artifact is written with `artifact_kind =
   * 'principle'` — the stage identity of a lineage artifact exists ONLY on its
   * task row, so the diagnosis cannot be identified from the artifact alone.
   */
  readonly lookupTask: (taskId: string) => Promise<FormationTaskView | null>;
  readonly emitEvent: (eventName: string, taskId: string, payload: Record<string, unknown>) => void;
  /** The consuming task, for event attribution only. */
  readonly taskId: string;
}

/**
 * Drops items from the TAIL until `render(kept)` serializes within `maxChars`,
 * recording every drop in `notes`. Never slices a string mid-value and never
 * emits partial JSON — the unit of degradation is a whole item (rc-9).
 */
function trimSection<T>(params: {
  readonly items: readonly T[];
  readonly maxChars: number;
  readonly render: (kept: readonly T[]) => unknown;
  readonly describe: (dropped: T) => string;
  readonly notes: string[];
}): readonly T[] {
  const { items, maxChars, render, describe, notes } = params;
  let kept = items;
  while (kept.length > 0 && JSON.stringify(render(kept)).length > maxChars) {
    const dropped = kept[kept.length - 1];
    kept = kept.slice(0, -1);
    if (dropped !== undefined) notes.push(describe(dropped));
  }
  return kept;
}

/**
 * Reduces the remaining unbounded terms until the WHOLE serialized context fits
 * `FORMATION_TOTAL_MAX_CHARS`, recording each step. Order — identity and
 * bookkeeping before content, content last:
 *
 *   1. `lineageArtifactIds` below the per-id limit,
 *   2. `dreamerContextRefs` (references, not content) dropped entirely,
 *   3. `truncationNotes` collapsed to a bounded summary — the notes describe the
 *      degradation, so they are the correct sacrifice once degradation is the
 *      only thing keeping the block over budget,
 *   4. whole `dreamerProposals` items dropped from the tail as the last resort.
 *
 * Never truncates mid-value and never emits partial JSON (rc-9): every step drops
 * a whole item and records it. Terminates because each branch strictly shrinks a
 * finite array.
 */
function enforceTotalBudget(params: {
  readonly context: FormationContext;
  readonly notes: readonly string[];
}): FormationContext {
  const { context: initialContext, notes: initialNotes } = params;
  let context = initialContext;
  const notes = [...initialNotes];

  const size = (candidate: FormationContext): number => JSON.stringify(candidate).length;

  if (size(context) <= FORMATION_TOTAL_MAX_CHARS) return context;

  // 1. Lineage ids: identity, not content — cap to the last-resort limit.
  if (context.provenance.lineageArtifactIds.length > FORMATION_LINEAGE_ID_LIMIT) {
    notes.push(
      `lineageArtifactIds truncated to ${FORMATION_LINEAGE_ID_LIMIT} to satisfy FORMATION_TOTAL_MAX_CHARS=${FORMATION_TOTAL_MAX_CHARS}`,
    );
    context = {
      ...context,
      provenance: {
        ...context.provenance,
        lineageArtifactIds: context.provenance.lineageArtifactIds.slice(0, FORMATION_LINEAGE_ID_LIMIT),
      },
      truncationNotes: notes,
    };
  }

  // 2. Dreamer contextRefs are references to evidence the prompt cannot read
  //    anyway — cheaper to lose than any projected proposal.
  if (context.dreamerContextRefs.length > 0 && size(context) > FORMATION_TOTAL_MAX_CHARS) {
    notes.push(
      `dreamerContextRefs dropped (${context.dreamerContextRefs.length} refs) to satisfy FORMATION_TOTAL_MAX_CHARS=${FORMATION_TOTAL_MAX_CHARS}`,
    );
    context = { ...context, dreamerContextRefs: [], truncationNotes: notes };
  }

  // 3. Collapse the notes themselves. Keeping raw notes here would be circular:
  //    they exist to explain the drops, and they are the term keeping us over.
  if (size(context) > FORMATION_TOTAL_MAX_CHARS && context.truncationNotes.length > 1) {
    const collapsed = [
      ...context.truncationNotes.slice(0, 1),
      `… ${context.truncationNotes.length - 1} further truncation note(s) collapsed to satisfy FORMATION_TOTAL_MAX_CHARS=${FORMATION_TOTAL_MAX_CHARS}`,
    ];
    context = { ...context, truncationNotes: collapsed };
  }

  // 4. Last resort: drop whole trailing proposals. Sections were already sized
  //    against their own caps, so reaching here means the aggregate bound is the
  //    binding constraint.
  while (context.dreamerProposals.length > 0 && size(context) > FORMATION_TOTAL_MAX_CHARS) {
    const dropped = context.dreamerProposals[context.dreamerProposals.length - 1];
    context = {
      ...context,
      dreamerProposals: context.dreamerProposals.slice(0, -1),
      truncationNotes: [
        ...context.truncationNotes,
        `dreamer candidate dropped to satisfy FORMATION_TOTAL_MAX_CHARS=${FORMATION_TOTAL_MAX_CHARS}: candidateIndex ${dropped?.candidateIndex ?? 'unknown'}`,
      ],
    };
  }

  // 5. Diagnosis block as the final content sacrifice.
  if (context.sourceDiagnosis !== undefined && size(context) > FORMATION_TOTAL_MAX_CHARS) {
    context = {
      ...context,
      truncationNotes: [
        ...context.truncationNotes,
        `diagnosis block dropped entirely to satisfy FORMATION_TOTAL_MAX_CHARS=${FORMATION_TOTAL_MAX_CHARS}`,
      ],
    };
    const { sourceDiagnosis: _dropped, ...rest } = context;
    context = rest;
  }

  // 6. If a pathological note set still exceeds the cap, keep collapsing to the
  //    last note. The bound is a hard prompt-boundary contract.
  while (context.truncationNotes.length > 1 && size(context) > FORMATION_TOTAL_MAX_CHARS) {
    context = {
      ...context,
      truncationNotes: context.truncationNotes.slice(0, context.truncationNotes.length - 1),
    };
  }

  return context;
}

/**
 * Apply the budget contract. Degradation order — cheapest information loss first:
 *   1. trailing dreamer candidates, then
 *   2. trailing diagnosis evidence, then violatedPrinciples, then recommendations,
 *   3. the diagnosis block as a whole,
 *   4. lineage ids (identity, not content) as the last resort.
 *
 * Every step records a `truncationNote`, so a quality regression can always be
 * traced back to whether the bound — not the evidence — cut the input.
 */
function applyBudget(context: FormationContext): FormationContext {
  const notes = [...context.truncationNotes];

  const dreamerProposals = trimSection({
    items: context.dreamerProposals,
    maxChars: FORMATION_PROPOSALS_MAX_CHARS,
    render: (kept) => kept,
    describe: (dropped) =>
      `dreamer candidate dropped to satisfy FORMATION_PROPOSALS_MAX_CHARS=${FORMATION_PROPOSALS_MAX_CHARS}: candidateIndex ${dropped.candidateIndex}`,
    notes,
  });

  let { sourceDiagnosis } = context;
  if (sourceDiagnosis !== undefined) {
    // REVIEW FIX (PR #2652 P1-2): degradation order — the strategic basis is
    // the LAST thing to lose information, not the first:
    //   1. trailing diagnosis evidence,
    //   2. violatedPrinciples, then recommendations,
    //   3. the root-cause narrative,
    //   4. the captured INTENT sections,
    //   5. the whole diagnosis block only when no snapshot exists.
    // Previously the snapshot sections were trimmed FIRST, so a long INTENT.md
    // could starve exactly the basis Scribe must anchor the contract to.
    const hasTemporalSplit = sourceDiagnosis.visibleAtDecisionTimeEvidence !== undefined
      || sourceDiagnosis.postHocOwnerClarifications !== undefined;
    const deriveTemporalViews = (kept: readonly FormationDiagnosisEvidence[]) =>
      hasTemporalSplit
        ? {
            visibleAtDecisionTimeEvidence: kept.filter((item) => item.visibility === 'visible_at_decision_time'),
            postHocOwnerClarifications: kept.filter((item) => item.visibility === 'post_hoc_owner_clarification'),
          }
        : {};
    // Lockstep budget trim (P1-2): dropping an evidence entry drops its
    // corresponding duplicate in visibleAtDecisionTimeEvidence /
    // postHocOwnerClarifications in the same step so `evidence` is never
    // emptied while split columns stay populated.
    const evidence = trimSection({
      items: sourceDiagnosis.evidence,
      maxChars: FORMATION_DIAGNOSIS_MAX_CHARS,
      render: (kept) => ({ ...sourceDiagnosis, evidence: kept, ...deriveTemporalViews(kept) }),
      describe: (dropped) =>
        `diagnosis evidence dropped to satisfy FORMATION_DIAGNOSIS_MAX_CHARS=${FORMATION_DIAGNOSIS_MAX_CHARS}: ${dropped.sourceRef}`,
      notes,
    });
    const { visibleAtDecisionTimeEvidence, postHocOwnerClarifications } = deriveTemporalViews(evidence);
    const violatedPrinciples = trimSection({
      items: sourceDiagnosis.violatedPrinciples,
      maxChars: FORMATION_DIAGNOSIS_MAX_CHARS,
      render: (kept) => ({
        ...sourceDiagnosis,
        evidence,
        ...(visibleAtDecisionTimeEvidence !== undefined ? { visibleAtDecisionTimeEvidence } : {}),
        ...(postHocOwnerClarifications !== undefined ? { postHocOwnerClarifications } : {}),
        violatedPrinciples: kept,
      }),
      describe: () =>
        `diagnosis violatedPrinciples entry dropped to satisfy FORMATION_DIAGNOSIS_MAX_CHARS=${FORMATION_DIAGNOSIS_MAX_CHARS}`,
      notes,
    });
    const recommendations = trimSection({
      items: sourceDiagnosis.recommendations,
      maxChars: FORMATION_DIAGNOSIS_MAX_CHARS,
      render: (kept) => ({
        ...sourceDiagnosis,
        evidence,
        ...(visibleAtDecisionTimeEvidence !== undefined ? { visibleAtDecisionTimeEvidence } : {}),
        ...(postHocOwnerClarifications !== undefined ? { postHocOwnerClarifications } : {}),
        violatedPrinciples,
        recommendations: kept,
      }),
      describe: () =>
        `diagnosis recommendation dropped to satisfy FORMATION_DIAGNOSIS_MAX_CHARS=${FORMATION_DIAGNOSIS_MAX_CHARS}`,
      notes,
    });

    // Root cause is narrative: drop it before the strategic basis.
    let { rootCause } = sourceDiagnosis;
    if (
      rootCause !== null
      && JSON.stringify({
        ...sourceDiagnosis,
        evidence,
        ...(visibleAtDecisionTimeEvidence !== undefined ? { visibleAtDecisionTimeEvidence } : {}),
        ...(postHocOwnerClarifications !== undefined ? { postHocOwnerClarifications } : {}),
        violatedPrinciples,
        recommendations,
        rootCause,
      }).length > FORMATION_DIAGNOSIS_MAX_CHARS
    ) {
      rootCause = null;
      notes.push(
        `diagnosis rootCause dropped to satisfy FORMATION_DIAGNOSIS_MAX_CHARS=${FORMATION_DIAGNOSIS_MAX_CHARS} before touching the strategic snapshot`,
      );
    }

    // Strategic basis: trimmed only after everything above has been sacrificed.
    let snapshot = sourceDiagnosis.intentSnapshot;
    if (snapshot !== undefined) {
      const sections = trimSection({
        items: snapshot.sections,
        maxChars: FORMATION_INTENT_SECTIONS_MAX_CHARS,
        render: (kept) => ({ ...snapshot, sections: kept }),
        describe: (dropped) =>
          `intent snapshot section dropped to satisfy FORMATION_INTENT_SECTIONS_MAX_CHARS=${FORMATION_INTENT_SECTIONS_MAX_CHARS}: ${dropped.key}`,
        notes,
      });
      snapshot = { ...snapshot, sections };
    }

    const trimmed: FormationDiagnosisProjection = {
      ...sourceDiagnosis,
      rootCause,
      evidence,
      ...(visibleAtDecisionTimeEvidence !== undefined ? { visibleAtDecisionTimeEvidence } : {}),
      ...(postHocOwnerClarifications !== undefined ? { postHocOwnerClarifications } : {}),
      violatedPrinciples,
      recommendations,
      ...(snapshot !== undefined ? { intentSnapshot: snapshot } : {}),
    };
    if (JSON.stringify(trimmed).length > FORMATION_DIAGNOSIS_MAX_CHARS) {
      if (trimmed.intentSnapshot !== undefined) {
        // Never silently drop the whole strategic basis: keep the snapshot as
        // the sole diagnosis content and record the degradation explicitly.
        notes.push(
          'diagnosis narrative dropped to preserve the captured strategic snapshot (degraded: downstream receives the strategic basis without diagnosis narrative)',
        );
        sourceDiagnosis = {
          ...trimmed,
          rootCause: null,
          summary: null,
          evidence: [],
          ...(visibleAtDecisionTimeEvidence !== undefined ? { visibleAtDecisionTimeEvidence: [] } : {}),
          ...(postHocOwnerClarifications !== undefined ? { postHocOwnerClarifications: [] } : {}),
          violatedPrinciples: [],
          recommendations: [],
        };
      } else {
        notes.push(
          `diagnosis block dropped entirely: it exceeds FORMATION_DIAGNOSIS_MAX_CHARS=${FORMATION_DIAGNOSIS_MAX_CHARS} even after trimming`,
        );
        sourceDiagnosis = undefined;
      }
    } else {
      sourceDiagnosis = trimmed;
    }
  }

  // Built field-by-field (not spread from `context`) so a section that was
  // dropped above is genuinely ABSENT rather than present-and-undefined.
  const bounded: FormationContext = {
    version: context.version,
    dreamerProposals,
    dreamerContextRefs: context.dreamerContextRefs,
    provenance: context.provenance,
    ...(sourceDiagnosis !== undefined ? { sourceDiagnosis } : {}),
    truncationNotes: notes,
  };

  // Final guard: the per-section caps bound the two CONTENT blocks, but three
  // terms remain unbounded above the section level — `provenance.lineageArtifactIds`,
  // `dreamerContextRefs`, and `truncationNotes` itself — and every drop recorded
  // by `trimSection` GROWS the last of those. A single lineage truncation is
  // therefore not sufficient: it must be re-checked and the ladder continued.
  return enforceTotalBudget({ context: bounded, notes });
}

/**
 * Picks the diagnostic predecessor of the dreamer task, honouring
 * `FORMATION_DIAGNOSIS_TASK_KINDS` order (most authoritative first) and
 * requiring a succeeded task (an unfinished stage has no artifact to read).
 *
 * Exported for the Philosopher runner (SIA v1.2 / TECH §6.2): it must receive
 * the SAME diagnosis the Scribe reads, and the diagnosis is reachable only
 * through the dreamer's dependency set (a peer-runner task may not depend on a
 * diagnostician stage — `validateInternalizationGraph` rejects that edge).
 */
export async function resolveDiagnosisDependency(
  dreamerTask: FormationTaskView,
  lookupTask: (taskId: string) => Promise<FormationTaskView | null>,
): Promise<{ readonly taskId: string; readonly taskKind: string } | null> {
  const deps = await Promise.all(
    dreamerTask.dependencyTaskIds.map(async (depId) => ({ depId, task: await lookupTask(depId) })),
  );
  for (const stage of FORMATION_DIAGNOSIS_TASK_KINDS) {
    const match = deps.find(
      (entry) => entry.task !== null && entry.task.taskKind === stage && entry.task.status === 'succeeded',
    );
    if (match) return { taskId: match.depId, taskKind: stage };
  }
  return null;
}

async function resolveFormationContextUnsafe(
  params: FormationContextResolverParams,
): Promise<FormationContext | undefined> {
  const { sourceDreamerArtifactId, taskId, emitEvent } = params;

  if (sourceDreamerArtifactId === undefined || sourceDreamerArtifactId.trim() === '') {
    emitEvent('formation_context_skipped', taskId, { reason: 'dreamer_artifact_id_missing' });
    return undefined;
  }

  const dreamerArtifact = await params.artifactStore.getArtifactById(sourceDreamerArtifactId);
  if (!dreamerArtifact) {
    // rc-9: observable — the id was present, so its absence is a real gap.
    emitEvent('formation_dreamer_artifact_missing', taskId, { sourceDreamerArtifactId });
    return undefined;
  }

  const dreamerParsed = parseContentJson(dreamerArtifact.contentJson);
  if (!dreamerParsed) {
    emitEvent('formation_context_invalid', taskId, {
      sourceDreamerArtifactId,
      reason: 'dreamer_content_not_object',
    });
    return undefined;
  }

  const dreamerProjection = projectDreamerProposals(dreamerParsed);
  const truncationNotes = [...dreamerProjection.truncationNotes];
  if (dreamerProjection.candidates.length === 0) {
    // Degrade, do not fail: the diagnosis may still carry the source intent.
    truncationNotes.push('dreamer candidates empty or all malformed — proposals block is empty');
  }

  // ── Diagnosis: walk the dreamer task's predecessors, most-authoritative first.
  let sourceDiagnosis: FormationDiagnosisProjection | undefined;
  const dreamerTaskId = dreamerArtifact.sourceTaskId;
  const dreamerTask = await params.lookupTask(dreamerTaskId);
  if (!dreamerTask) {
    truncationNotes.push(`dreamer task ${dreamerTaskId} not resolvable — diagnosis not attempted`);
  } else {
    const diagnosisDep = await resolveDiagnosisDependency(dreamerTask, params.lookupTask);
    if (!diagnosisDep) {
      truncationNotes.push('no diagnostic stage found among dreamer dependencies — diagnosis omitted');
    } else {
      const artifacts = await params.artifactStore.listBySourceTaskId(diagnosisDep.taskId);
      const [diagnosisArtifact] = artifacts;
      const parsed = diagnosisArtifact ? parseContentJson(diagnosisArtifact.contentJson) : null;
      if (!diagnosisArtifact || !parsed) {
        truncationNotes.push(
          `diagnosis artifact for task ${diagnosisDep.taskId} (${diagnosisDep.taskKind}) unreadable — diagnosis omitted`,
        );
      } else {
        sourceDiagnosis = projectDiagnosisOutput(parsed, {
          artifactId: diagnosisArtifact.artifactId,
          taskId: diagnosisDep.taskId,
          stage: diagnosisDep.taskKind,
        });
      }
    }
  }

  const context: FormationContext = {
    version: FORMATION_CONTEXT_VERSION,
    dreamerProposals: dreamerProjection.candidates,
    dreamerContextRefs: dreamerProjection.contextRefs,
    ...(sourceDiagnosis !== undefined ? { sourceDiagnosis } : {}),
    provenance: {
      sourceDreamerArtifactId: dreamerArtifact.artifactId,
      sourceDreamerTaskId: dreamerTaskId,
      sourceDiagnosisArtifactId: sourceDiagnosis?.artifactId ?? null,
      sourceDiagnosisTaskId: sourceDiagnosis?.taskId ?? null,
      sourcePainId: dreamerProjection.sourcePainId,
      lineageArtifactIds: [...dreamerArtifact.lineageArtifactIds],
      // SPEC §9.2: the strategic snapshot reference rides in `provenance`
      // (identity, not content) so the existing budget ladder cannot drop it
      // without the consumer seeing `truncationNotes`.
      ...(sourceDiagnosis?.intentSnapshot !== undefined
        ? {
            strategicIntent: {
              contentHash: sourceDiagnosis.intentSnapshot.contentHash,
              capturedAt: sourceDiagnosis.intentSnapshot.capturedAt,
            },
          }
        : {}),
    },
    truncationNotes,
  };

  const bounded = applyBudget(context);

  emitEvent('formation_context_resolved', taskId, {
    version: bounded.version,
    candidateCount: bounded.dreamerProposals.length,
    hasDiagnosis: bounded.sourceDiagnosis !== undefined,
    diagnosisStage: bounded.sourceDiagnosis?.stage ?? null,
    truncationNoteCount: bounded.truncationNotes.length,
    serializedChars: JSON.stringify(bounded).length,
  });

  return bounded;
}

/**
 * Resolve the bounded formation context reachable from a dreamer artifact id.
 *
 * Degradation policy (PRI-838 Phase 4 Case 2 — degrade, never fail):
 *   - no dreamer id, or the dreamer artifact cannot be read/parsed
 *       ⇒ returns `undefined` (the caller keeps its previous prompt shape) and
 *         emits an observable event;
 *   - dreamer resolvable but the diagnosis is absent/unreadable
 *       ⇒ returns a context WITHOUT `sourceDiagnosis`, plus a truncation note.
 *
 * NEVER throws — including when the artifact store or the task lookup itself
 * fails. Formation evidence is an enrichment: a store error must not fail a
 * formation run, so every escaping failure is converted into an observable
 * event plus `undefined` (rc-9: degradation is never silent).
 */
export async function resolveFormationContext(
  params: FormationContextResolverParams,
): Promise<FormationContext | undefined> {
  try {
    return await resolveFormationContextUnsafe(params);
  } catch (error) {
    params.emitEvent('formation_context_failed', params.taskId, {
      reason: 'unexpected_error',
      errorMessage: error instanceof Error ? error.message : String(error),
    });
    return undefined;
  }
}
