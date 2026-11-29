/**
 * PRI-1319 / PD Evidence Integrity SPEC v1.1 §3–§4 — claim-aware evidence
 * assessment.
 *
 * The admission gate historically counted evidence ARRAYS (`inputEvidenceCount`,
 * `evidenceCount`). The 2026-11-29 diagnostic-input audit proved that counting
 * is not sufficiency: a narrative fixture with `evidence:[]` produced model
 * output whose evidence array held two SELF-references (the diagnosis task id
 * and the parent run id), and lineage metadata cannot testify that a behaviour
 * happened. This module classifies what each cited source actually IS and what
 * claim layer it can support, so the admission gate can judge evidence by
 * claim type instead of array length.
 *
 * Logical categories are the SPEC's product semantics (§3.1); they are derived
 * from EXISTING record fields (sourceRef spelling, pain source, correction
 * evidence channel, ingress correlation) — no new persisted enum is introduced
 * here. Classification feeds the admission check trail; it never upgrades a
 * source's strength on its own.
 *
 * Runtime contracts: rc-2 (untrusted record fields read as unknown and
 * validated), rc-3 (required pieces fail loud as invalid refs), rc-5
 * (Object.hasOwn for key membership), rc-8 (bounded note text), ERR-179
 * (every evidence reference is validated as a non-empty trimmed string, not
 * merely array length).
 */
import type { PainProvenance } from './admission-gate.js';
import { hostKindFromGovernanceSourceRef } from './source-material-authorization.js';
import { isOwnerStatementEvidence } from './evidence-guards.js';

/** What a cited source actually is (SPEC v1.1 §3.1 product semantics). */
export type EvidenceSourceCategory =
  | 'owner_statement'
  | 'owner_behavior_report'
  | 'behavior_artifact'
  | 'host_context'
  | 'authorization_record'
  | 'model_inference'
  | 'lineage_metadata'
  | 'synthetic_fixture';

/** The five claim layers the admission gate must keep apart (SPEC §4.1). */
export type ClaimLayer =
  | 'experience_report'
  | 'behavior_event'
  | 'root_cause'
  | 'recurrence_pattern'
  | 'principle_generalization';

/** SPEC §4.3 evaluation outcomes (semantic states, not a DB enum). */
export type ClaimSupportStatus =
  | 'supported'
  | 'reported_only'
  | 'insufficient'
  | 'conflicted'
  | 'unavailable'
  | 'synthetic_only';

/** Bound on the assessment we persist — admission_json is size-guarded. */
const MAX_NOTE_CHARS = 200;
const MAX_ENTRIES_SUMMARIZED = 16;

/**
 * Synthetic-fixture markers, all drawn from EXISTING producer conventions
 * (pd-cli synthetic-baseline / pain-flood runners, demo-story runner and the
 * acceptance-fixture spelling used by the audited RUN). A pain is
 * synthetic-MARKED when any marker matches; `syntheticOnly` additionally
 * requires that no Owner statement and no bound host context stand behind it.
 */
const SYNTHETIC_PAIN_SOURCES: readonly string[] = ['synthetic-baseline', 'pain-flood-simulation'];
const SYNTHETIC_SOURCE_REF_PREFIXES: readonly string[] = ['synthetic:', 'synthetic-flood:', 'demo-fixture://'];
const SYNTHETIC_REASON_MARKER = 'SYNTHETIC ACCEPTANCE FIXTURE';

export interface SyntheticDetection {
  readonly syntheticMarked: boolean;
  readonly markers: readonly string[];
}

export interface ClaimEvidenceEntryInput {
  readonly sourceRef?: unknown;
  readonly note?: unknown;
}

export interface ClaimAwareEvidenceAssessmentInput {
  /** The pain's OWN submitted evidence entries (`diagnosisTarget.evidence`). */
  readonly inputEvidence?: readonly ClaimEvidenceEntryInput[];
  /** The diagnostician OUTPUT evidence entries (may repeat input refs). */
  readonly outputEvidence?: readonly ClaimEvidenceEntryInput[];
  /** Owner statement carried with the pain (correction evidence), raw. */
  readonly correctionEvidence?: unknown;
  readonly provenance?: PainProvenance;
  /** True when the pain's host/session correlation is verified (bound). */
  readonly sessionBound?: boolean;
  /** Lineage ids that belong to the pain/diagnosis itself (self-references). */
  readonly selfRefs?: readonly string[];
  /** Pain-level synthetic markers detection result. */
  readonly syntheticDetection?: SyntheticDetection;
}

export interface ClassifiedEvidenceEntry {
  readonly index: number;
  /** Trimmed, validated ref; empty/invalid refs keep their raw spelling. */
  readonly sourceRef: string;
  readonly refValid: boolean;
  readonly category: EvidenceSourceCategory;
  /**
   * Same-event independence group: identical refs (and the pain's own
   * lineage ids) collapse into ONE group so duplicated citations of a single
   * event never inflate distinct-event counts (SPEC §4.2.D).
   */
  readonly independenceGroup: string;
}

export interface ClaimLayerAssessment {
  readonly claimLayer: ClaimLayer;
  readonly status: ClaimSupportStatus;
  readonly basis: string;
}

/** Compact, persistable assessment summary (goes into admission_json). */
export interface ClaimAssessmentSummary {
  readonly syntheticOnly: boolean;
  readonly syntheticMarkers: readonly string[];
  readonly distinctEventCount: number;
  readonly ownerExperienceReportPresent: boolean;
  readonly ownerBehaviorReportOnly: boolean;
  readonly categoriesPresent: readonly EvidenceSourceCategory[];
  readonly layerStatuses: Readonly<Record<ClaimLayer, ClaimSupportStatus>>;
}

export interface ClaimAwareEvidenceAssessment {
  readonly entries: readonly ClassifiedEvidenceEntry[];
  readonly layers: Readonly<Record<ClaimLayer, ClaimLayerAssessment>>;
  readonly summary: ClaimAssessmentSummary;
}

function asTrimmedString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function isSyntheticSourceRef(sourceRef: string): boolean {
  return SYNTHETIC_SOURCE_REF_PREFIXES.some((prefix) => sourceRef.startsWith(prefix));
}

function boundedNote(value: unknown): string {
  const text = typeof value === 'string' ? value.trim() : '';
  if (text.length === 0) return '';
  return Array.from(text).slice(0, MAX_NOTE_CHARS).join('');
}

/**
 * Detect pain-level synthetic-fixture markers from fields that are already
 * persisted on the pain/task record. Only DEFINITE markers count — an
 * unmarked narrative is never classified synthetic merely for being weak.
 */
export function detectSyntheticFixture(input: {
  readonly source?: unknown;
  readonly reasonSummary?: unknown;
  readonly simulated?: unknown;
  readonly evidence?: readonly ClaimEvidenceEntryInput[];
}): SyntheticDetection {
  const markers: string[] = [];
  const source = asTrimmedString(input.source);
  if (source.length > 0 && SYNTHETIC_PAIN_SOURCES.includes(source)) {
    markers.push(`source:${source}`);
  }
  if (input.simulated === true) {
    markers.push('simulated:true');
  }
  const reasonSummary = typeof input.reasonSummary === 'string' ? input.reasonSummary : '';
  if (reasonSummary.includes(SYNTHETIC_REASON_MARKER)) {
    markers.push('reason_summary_fixture_marker');
  }
  for (const entry of input.evidence ?? []) {
    const sourceRef = asTrimmedString(
      entry !== null && typeof entry === 'object' && Object.hasOwn(entry, 'sourceRef')
        ? (entry as Record<string, unknown>).sourceRef
        : undefined,
    );
    if (sourceRef.length > 0 && isSyntheticSourceRef(sourceRef)) {
      markers.push(`evidence_source_ref:${sourceRef.slice(0, 60)}`);
    }
  }
  return { syntheticMarked: markers.length > 0, markers };
}

function classifyEntry(
  index: number,
  entry: ClaimEvidenceEntryInput,
  selfRefs: ReadonlySet<string>,
): ClassifiedEvidenceEntry {
  const sourceRef = asTrimmedString(
    entry !== null && typeof entry === 'object' && Object.hasOwn(entry, 'sourceRef')
      ? (entry as Record<string, unknown>).sourceRef
      : undefined,
  );
  const refValid = sourceRef.length > 0;
  if (!refValid) {
    // ERR-179: an empty/blank reference is recorded as an INVALID entry — it
    // can never support a claim, and it is not silently dropped.
    return { index, sourceRef, refValid: false, category: 'lineage_metadata', independenceGroup: 'invalid-ref' };
  }
  if (isSyntheticSourceRef(sourceRef)) {
    return { index, sourceRef, refValid: true, category: 'synthetic_fixture', independenceGroup: `synthetic:${sourceRef}` };
  }
  if (selfRefs.has(sourceRef)) {
    // Task/Run/Candidate ids of THIS pain/diagnosis are lineage metadata
    // (SPEC §3.3): they prove the diagnosis exists, not that the behaviour did.
    return { index, sourceRef, refValid: true, category: 'lineage_metadata', independenceGroup: `self:${sourceRef}` };
  }
  if (hostKindFromGovernanceSourceRef(sourceRef) !== null) {
    return { index, sourceRef, refValid: true, category: 'host_context', independenceGroup: sourceRef };
  }
  // Conversation-window citations (PRI-1319): `owner_message:<ts>` /
  // `agent_turn:<ts>` / `system_event:<ts>` / `tool_call:<ts>` refs resolve
  // ONLY against timestamps that exist in THIS context window
  // (collectTrustedEvidenceRefs), so a surviving citation is a real recorded
  // interaction from the authorized host context, never a free-form claim.
  if (/^(owner_message|agent_turn|system_event|tool_call):/.test(sourceRef)) {
    return { index, sourceRef, refValid: true, category: 'host_context', independenceGroup: sourceRef };
  }
  return {
    index,
    sourceRef,
    refValid: true,
    // Claimed external artifact: the gate records WHAT it claims to be;
    // resolvability remains the assembler/authorization layer's duty.
    category: 'behavior_artifact',
    independenceGroup: sourceRef,
  };
}

function layer(
  claimLayer: ClaimLayer,
  status: ClaimSupportStatus,
  basis: string,
): ClaimLayerAssessment {
  return { claimLayer, status, basis: boundedNote(basis) };
}

/**
 * Assess the pain's evidence against the five claim layers. Deterministic,
 * pure, no I/O — the gate and the bridge can both run it on the same material
 * and get the same classification.
 */
export function assessClaimEvidence(input: ClaimAwareEvidenceAssessmentInput): ClaimAwareEvidenceAssessment {
  const selfRefs = new Set((input.selfRefs ?? []).map((ref) => ref.trim()).filter((ref) => ref.length > 0));
  const merged: ClassifiedEvidenceEntry[] = [];
  let nextIndex = 0;
  for (const entry of input.inputEvidence ?? []) {
    merged.push(classifyEntry(nextIndex++, entry, selfRefs));
  }
  for (const entry of input.outputEvidence ?? []) {
    merged.push(classifyEntry(nextIndex++, entry, selfRefs));
  }

  const ownerStatement = isOwnerStatementEvidence(input.correctionEvidence);
  const ownerReportedDirectly = input.provenance === 'owner_reported_no_host_trace';
  const ownerExperienceReportPresent = ownerStatement || ownerReportedDirectly;

  const syntheticDetection = input.syntheticDetection
    ?? detectSyntheticFixture({});
  const hasRealBehaviorSource = merged.some(
    (entry) => entry.refValid && (entry.category === 'behavior_artifact' || entry.category === 'host_context'),
  );
  const syntheticOnly = syntheticDetection.syntheticMarked
    && !ownerStatement
    && !hasRealBehaviorSource
    && input.sessionBound !== true;

  // Distinct events: real (non-synthetic, non-lineage) sources deduped by
  // independence group. Invalid refs and self-references never count.
  const distinctEventGroups = new Set(
    merged
      .filter((entry) => entry.refValid && (entry.category === 'behavior_artifact' || entry.category === 'host_context'))
      .map((entry) => entry.independenceGroup),
  );
  const distinctEventCount = distinctEventGroups.size;
  const ownerBehaviorReportOnly = ownerExperienceReportPresent && !hasRealBehaviorSource;

  const categoriesPresent = Array.from(new Set(merged.filter((entry) => entry.refValid).map((entry) => entry.category)));

  const layers: Record<ClaimLayer, ClaimLayerAssessment> = {
    experience_report: ownerExperienceReportPresent
      ? layer('experience_report', 'supported', ownerStatement
        ? 'owner statement evidence carries a credibly Owner-authored statement'
        : 'provenance owner_reported_no_host_trace records a direct Owner report')
      : syntheticOnly
        ? layer('experience_report', 'synthetic_only', 'synthetic fixture markers present and no Owner-authored statement')
        : layer('experience_report', 'insufficient', 'no Owner-authored statement and provenance does not record a direct Owner report'),
    behavior_event: syntheticOnly
      ? layer('behavior_event', 'synthetic_only', 'synthetic fixture material cannot testify a real behaviour event')
      : hasRealBehaviorSource
        ? layer('behavior_event', 'supported', `${distinctEventCount} distinct real source group(s) cited`)
        : ownerBehaviorReportOnly
          ? layer('behavior_event', 'reported_only', 'Owner-authored statement reports the behaviour; no original artifact verifies it yet')
          : layer('behavior_event', 'insufficient', 'only lineage metadata or narrative material is cited'),
    root_cause: hasRealBehaviorSource
      ? layer('root_cause', 'insufficient', 'event material exists; root-cause attribution stays the diagnostician assessed hypothesis (ambiguity preserved)')
      : layer('root_cause', 'insufficient', syntheticOnly
        ? 'no real event material; mechanism reasoning alone cannot establish a root cause'
        : 'no independently verifiable event material; root cause remains hypothesis with ambiguity unresolved'),
    recurrence_pattern: distinctEventCount >= 2
      ? layer('recurrence_pattern', 'insufficient', `${distinctEventCount} distinct source groups cited; independence of the underlying events is not proven by citation count alone`)
      : layer('recurrence_pattern', 'insufficient', 'fewer than two distinct real source groups; pattern claim stays preliminary/unverified'),
    principle_generalization: syntheticOnly
      ? layer('principle_generalization', 'synthetic_only', 'mechanism reasoning over synthetic material cannot ground a generalizable principle')
      : distinctEventCount >= 2
        ? layer('principle_generalization', 'insufficient', 'multiple distinct sources cited; cross-scenario empirical support is not established by admission material alone')
        : layer('principle_generalization', 'insufficient', 'single-event material may inspire a mechanism hypothesis but does not establish empirical generalization (scope must stay narrow)'),
  };

  const summary: ClaimAssessmentSummary = {
    syntheticOnly,
    syntheticMarkers: syntheticDetection.markers,
    distinctEventCount,
    ownerExperienceReportPresent,
    ownerBehaviorReportOnly,
    categoriesPresent,
    layerStatuses: {
      experience_report: layers.experience_report.status,
      behavior_event: layers.behavior_event.status,
      root_cause: layers.root_cause.status,
      recurrence_pattern: layers.recurrence_pattern.status,
      principle_generalization: layers.principle_generalization.status,
    },
  };

  return {
    entries: merged.slice(0, MAX_ENTRIES_SUMMARIZED),
    layers,
    summary,
  };
}

/**
 * True when the assessment shows NO real (non-synthetic) support on ANY
 * layer — the G01/G03 condition: lineage-only or synthetic-only material can
 * never satisfy claim-aware evidence sufficiency, regardless of confidence.
 */
export function claimEvidenceWhollyUnsupported(assessment: ClaimAwareEvidenceAssessment | undefined): boolean {
  if (assessment === undefined) return false;
  if (assessment.summary.syntheticOnly) return true;
  const statuses = Object.values(assessment.summary.layerStatuses);
  return statuses.every((status) => status === 'insufficient' || status === 'synthetic_only' || status === 'unavailable');
}
