/**
 * Pain signal ingress normalization, provenance inference, claim material
 * parsing, and pending task persistence extracted from PainSignalBridge
 * (PRI-1359 P2-3).
 *
 * Strictly acyclic: depends only on pain-signal-bridge-types.ts and leaf
 * runtime modules — never on PainSignalBridge.
 */
import type { LocalCliPainReceiptMarker } from './controlled-pain-submission.js';
import type { RuntimeStateManager } from './store/runtime-state-manager.js';
import type { PainProvenance } from './admission-gate.js';
import { normalizePainProvenance } from './admission-gate.js';
import {
  assessClaimEvidence,
  detectSyntheticFixture,
  type ClaimAwareEvidenceAssessment,
} from './claim-aware-evidence-assessment.js';
import { fingerprintMaterial } from './store/candidate/admission-document.js';
import {
  parsePainIngressV1Payload,
  checkIngressTopLevelConsistency,
  deriveProvenanceFromIngressFacts,
  isRecord,
} from './pain-ingress-payload.js';
import type { PainCorrectionEvidence } from './context-payload.js';
import { deviationAnchorToPainAnchor } from './context-payload.js';
import {
  boundCorrectionEvidenceText,
  createDiagnosticianTaskId,
  type PainDetectedData,
} from './pain-signal-bridge-types.js';

export function severityFromScore(score: number | undefined): string {
  if (score === undefined) return 'moderate';
  if (score >= 70) return 'severe';
  if (score >= 40) return 'moderate';
  return 'mild';
}

/** PRI-624: bounded, validated evidence-count recovery from a submitted task's diagnosticJson (rc-1). */
export function countSubmittedEvidence(diagnosticJson: string | undefined): number {
  if (typeof diagnosticJson !== 'string' || diagnosticJson.length === 0) return 0;
  try {
    const parsed: unknown = JSON.parse(diagnosticJson);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return 0;
    const {evidence} = (parsed as { evidence?: unknown });
    return Array.isArray(evidence) ? evidence.length : 0;
  } catch {
    return 0;
  }
}

/** Owner-explicit sources — mirrors shouldShortCircuitEmptyEvidence and the plugin funnel's MANUAL_SOURCES (PRI-642). */
const OWNER_MANUAL_SOURCES = new Set(['manual', 'pain', 'skill:pain']);

export function inferProvenance(data: PainDetectedData): PainProvenance {
  if (OWNER_MANUAL_SOURCES.has(data.source) && (!data.sessionId || data.sessionId === 'cli' || data.sessionId === 'unknown')) {
    return 'owner_reported_no_host_trace';
  }
  if (data.sessionId && data.sessionId !== 'cli' && data.sessionId !== 'unknown') {
    return 'host_context_bound';
  }
  return 'automatic_hook';
}

/**
 * PRI-642 SPEC §9: re-entry validation of the persisted diagnostic payload.
 *
 * The payload is the single authority for admission provenance and the
 * input-evidence count; when the versioned `painIngress` namespace is
 * present it must agree with the legacy top-level fields produced by the
 * same builder.
 *
 * A payload WITHOUT top-level provenance (pre-PRI-453-style raw rows) goes
 * through the SPEC §9 legacy normalization branch: `inferProvenance`
 * re-derives the classification from the payload's OWN persisted fields
 * (`source`, `sessionIdHint`) exactly as the historical writer did. It
 * never fabricates `host_context_bound` — binding is derived only when the
 * payload itself carries a real (non-sentinel) session hint; a manual
 * source without a session normalizes to `owner_reported_no_host_trace`.
 */
export function validatePersistedIngressFacts(diagnosticJson: string | undefined): { provenance: PainProvenance; evidenceCount: number; errorCode: null; correctionEvidence?: PainCorrectionEvidence } | { provenance: null; evidenceCount: null; errorCode: string } {
  if (typeof diagnosticJson !== 'string' || diagnosticJson.length === 0) {
    return { provenance: null, evidenceCount: null, errorCode: 'diagnostic_payload_invalid:missing' };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(diagnosticJson);
  } catch {
    return { provenance: null, evidenceCount: null, errorCode: 'diagnostic_payload_invalid:unparseable' };
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { provenance: null, evidenceCount: null, errorCode: 'diagnostic_payload_invalid:not_an_object' };
  }
  if (!isRecord(parsed)) {
    return { provenance: null, evidenceCount: null, errorCode: 'diagnostic_payload_invalid:not_an_object' };
  }
  const record = parsed;

  // CR-02: the persisted correction evidence (including an explicit Owner
  // statement) is part of the re-entry material — validated, never fabricated.
  const persistedCorrection = record.correctionEvidence;
  const correctionEvidence: PainCorrectionEvidence | undefined
    = typeof persistedCorrection === 'object' && persistedCorrection !== null && !Array.isArray(persistedCorrection)
      && typeof (persistedCorrection as Record<string, unknown>).text === 'string'
      && ((persistedCorrection as Record<string, unknown>).text as string).length > 0
      ? persistedCorrection as PainCorrectionEvidence
      : undefined;

  const evidenceCount = countSubmittedEvidence(diagnosticJson);
  const hasProvenanceField = Object.hasOwn(record, 'provenance');
  const provenance = hasProvenanceField ? normalizePainProvenance(record.provenance) : undefined;

  if (Object.hasOwn(record, 'painIngress')) {
    if (provenance === undefined) {
      // A rev-2 payload must carry both namespaces consistently; a missing
      // top-level provenance beside a painIngress block is a contradiction
      // (rc-3), not a legacy row.
      return { provenance: null, evidenceCount: null, errorCode: 'diagnostic_payload_invalid:provenance_missing' };
    }
    const ingress = parsePainIngressV1Payload(record.painIngress);
    if (!ingress.ok) {
      return { provenance: null, evidenceCount: null, errorCode: ingress.reasonCode };
    }
    const mismatch = checkIngressTopLevelConsistency({
      payload: ingress.payload,
      topLevelProvenance: record.provenance,
      topLevelSessionIdHint: Object.hasOwn(record, 'sessionIdHint') ? record.sessionIdHint : null,
      topLevelEvidenceCount: evidenceCount,
    });
    if (mismatch !== null) {
      return { provenance: null, evidenceCount: null, errorCode: mismatch };
    }
    return {
      provenance: deriveProvenanceFromIngressFacts(ingress.payload.origin, ingress.payload.correlation),
      evidenceCount,
      errorCode: null,
      ...(correctionEvidence !== undefined ? { correctionEvidence } : {}),
    };
  }

  // Legacy payload without the v1 namespace: the persisted top-level
  // provenance is the authority. This branch fabricates nothing — it only
  // reads what the writer persisted.
  if (provenance !== undefined) {
    return { provenance, evidenceCount, errorCode: null, ...(correctionEvidence !== undefined ? { correctionEvidence } : {}) };
  }

  // Legacy normalization branch (SPEC §9): no top-level provenance and no
  // painIngress block — re-derive from the payload's own persisted fields
  // exactly as the historical writer did (never a host-bound default).
  const recordData: PainDetectedData = {
    painId: typeof record.sourcePainId === 'string' ? record.sourcePainId : '',
    painType: 'user_frustration',
    source: typeof record.source === 'string' ? record.source : '',
    reason: typeof record.reasonSummary === 'string' ? record.reasonSummary : '',
    sessionId: typeof record.sessionIdHint === 'string' ? record.sessionIdHint : undefined,
  };
  return { provenance: inferProvenance(recordData), evidenceCount, errorCode: null, ...(correctionEvidence !== undefined ? { correctionEvidence } : {}) };
}

/**
 * PRI-1274 (B1 / P1-3): the task's current admission-disposition state from
 * the `recovery` block, or null when absent/malformed. Read-only helper for
 * the execution gate; the worker reconcile owns flipping it.
 */
export function readRecoveryState(diagnosticJson: string | undefined): string | null {
  if (typeof diagnosticJson !== 'string' || diagnosticJson.length === 0) return null;
  try {
    const parsed: unknown = JSON.parse(diagnosticJson);
    if (!isRecord(parsed) || !isRecord(parsed.recovery)) return null;
    return typeof parsed.recovery.state === 'string' ? parsed.recovery.state : null;
  } catch {
    return null;
  }
}

/**
 * PRI-1319 / SPEC v1.1 §4: the raw pain material the claim-aware evidence
 * assessment needs, read defensively from the persisted payload. Read-only
 * (rc-2/rc-5): malformed payloads degrade to "no material" — the assessment
 * then honestly reports insufficient support instead of inventing entries.
 */
export function readPainClaimMaterial(diagnosticJson: string | undefined): {
  readonly evidenceEntries: readonly { sourceRef?: unknown; note?: unknown }[];
  readonly reasonSummary: string;
  readonly source: string;
  readonly simulated: boolean;
  readonly sessionBound: boolean;
} {
  if (typeof diagnosticJson !== 'string' || diagnosticJson.length === 0) {
    return { evidenceEntries: [], reasonSummary: '', source: '', simulated: false, sessionBound: false };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(diagnosticJson);
  } catch {
    return { evidenceEntries: [], reasonSummary: '', source: '', simulated: false, sessionBound: false };
  }
  if (!isRecord(parsed)) {
    return { evidenceEntries: [], reasonSummary: '', source: '', simulated: false, sessionBound: false };
  }
  const rawEvidence = Object.hasOwn(parsed, 'evidence') && Array.isArray(parsed.evidence) ? parsed.evidence : [];
  const evidenceEntries = rawEvidence
    .filter((entry): entry is Record<string, unknown> => typeof entry === 'object' && entry !== null && !Array.isArray(entry))
    .map((entry) => ({
      ...(Object.hasOwn(entry, 'sourceRef') ? { sourceRef: entry.sourceRef } : {}),
      ...(Object.hasOwn(entry, 'note') ? { note: entry.note } : {}),
    }));
  const reasonSummary = typeof parsed.reasonSummary === 'string' ? parsed.reasonSummary : '';
  const source = typeof parsed.source === 'string' ? parsed.source : '';
  const simulated = parsed.simulated === true;
  let sessionBound = false;
  if (isRecord(parsed.painIngress) && isRecord(parsed.painIngress.correlation)) {
    sessionBound = parsed.painIngress.correlation.status === 'bound';
  }
  return { evidenceEntries, reasonSummary, source, simulated, sessionBound };
}

/**
 * PRI-1319 / SPEC v1.1 §4-§5: the claim-aware assessment for one admission
 * evaluation. `selfRefs` carries every lineage id that belongs to THIS
 * pain/diagnosis (parent task id, its run ids, the candidate's own task id)
 * so citations of the diagnosis itself classify as lineage metadata instead
 * of behavior evidence.
 */
export function buildClaimAssessmentForAdmission(args: {
  readonly diagnosticJson: string | undefined;
  readonly outputEvidence: readonly { sourceRef?: unknown; note?: unknown }[];
  readonly correctionEvidence?: unknown;
  readonly provenance: PainProvenance | undefined;
  readonly selfRefs: readonly string[];
}): ClaimAwareEvidenceAssessment {
  const material = readPainClaimMaterial(args.diagnosticJson);
  return assessClaimEvidence({
    inputEvidence: material.evidenceEntries,
    outputEvidence: args.outputEvidence,
    correctionEvidence: args.correctionEvidence,
    provenance: args.provenance,
    sessionBound: material.sessionBound,
    selfRefs: args.selfRefs,
    syntheticDetection: detectSyntheticFixture({
      source: material.source,
      reasonSummary: material.reasonSummary,
      simulated: material.simulated,
      evidence: material.evidenceEntries,
    }),
  });
}

export function provenanceReason(provenance: PainProvenance): string {
  switch (provenance) {
    case 'host_context_bound':
      return 'Pain reported from an authenticated host session with a bound host context';
    case 'owner_reported_no_host_trace':
      return 'No authenticated host session provenance available for CLI-submitted pain; fullTrace unavailable';
    case 'automatic_hook':
      return 'Pain detected by automatic hook';
    // SPEC v0.8 §6.6.3: never phrased as an Owner report — the Owner
    // authorized the submission, the agent observed the behaviour.
    case 'agent_reported_owner_approved':
      return 'Agent-observed behaviour submitted through MCP with Owner authorization; no host session trace available';
  }
}

/** Detect change to the accepted display fields without persisting a second copy. */
export function mcpOriginalProjectionFingerprint(input: {
  workspaceDir: string;
  painId: string;
  taskId: string;
  reason: string;
  sessionId: string | null;
}): string {
  return fingerprintMaterial([JSON.stringify([
    'pd.mcp-original-pain-projection.v2', input.workspaceDir, 'codex', input.painId,
    input.taskId, 'mcp_agent_assisted', input.reason, input.sessionId,
  ])]);
}

export function buildDiagnosticJson(
  data: PainDetectedData,
  workspaceDir?: string,
  localCliReceipt?: LocalCliPainReceiptMarker,
): string {
  const provenance = data.provenance ?? inferProvenance(data);
  return JSON.stringify({
    sourcePainId: data.painId,
    reasonSummary: data.reason,
    source: data.source,
    severity: severityFromScore(data.score),
    sessionIdHint: data.sessionId ?? null,
    agentIdHint: data.agentId ?? null,
    provenance,
    provenanceReason: provenanceReason(provenance),
    ...(data.hostKind ? { hostKind: data.hostKind } : {}),
    ...(data.deviationAnchor ? { deviationAnchor: data.deviationAnchor } : {}),
    // D2 single-track: the structured anchor wins; when it is absent but a
    // verified deviation pair is present (historical/non-MCP entries), derive
    // the canonical anchor from that pair instead of losing it downstream.
    ...(data.anchor
      ? { anchor: data.anchor }
      : (data.deviationAnchor !== undefined
          ? (() => {
              const derived = deviationAnchorToPainAnchor(data.deviationAnchor);
              return derived !== undefined ? { anchor: derived } : {};
            })()
          : {})),
    evidence: data.evidence ?? [],
    ...(typeof data.decisionBoundaryAt === 'string' && data.decisionBoundaryAt.trim() !== ''
      ? { decisionBoundaryAt: data.decisionBoundaryAt.trim() }
      : {}),
    workspaceDir: workspaceDir ?? null,
    ...(localCliReceipt !== undefined ? { localCliReceipt } : {}),
    ...(typeof data.triggerBoundaryAt === 'string' && Number.isFinite(Date.parse(data.triggerBoundaryAt))
      && typeof data.sessionId === 'string' && data.sessionId.length > 0
      ? {
          trigger_boundary_anchor: {
            sessionId: data.sessionId,
            triggeredAt: data.triggerBoundaryAt,
            ...(typeof data.triggerBoundaryMaxTurnIndex === 'number'
              && Number.isSafeInteger(data.triggerBoundaryMaxTurnIndex)
              && data.triggerBoundaryMaxTurnIndex >= 0
              ? { maxTurnIndex: data.triggerBoundaryMaxTurnIndex }
              : {}),
          },
        }
      : {}),
    ...(data.mcpDeliveryReceipt === undefined ? {} : {
      mcpDeliveryReceipt: data.mcpDeliveryReceipt,
      ...(workspaceDir !== undefined && data.hostKind === 'codex' && data.source === 'mcp_agent_assisted'
        ? { mcpOriginalProjectionFingerprint: mcpOriginalProjectionFingerprint({
          workspaceDir, painId: data.painId, taskId: data.taskId ?? createDiagnosticianTaskId(data.painId),
          reason: data.reason, sessionId: data.sessionId ?? null,
        }) } : {}),
    }),
    // PRI-844: the Owner's verbatim correction rides as its own top-level
    // field (NOT inside evidence[], whose notes are capped at 200 chars).
    // Absent when the producer had no correction context — never fabricated.
    ...(data.correctionEvidence
      ? { correctionEvidence: boundCorrectionEvidenceText(data.correctionEvidence, workspaceDir) }
      : {}),
    // PRI-642 SPEC §9: one builder produces BOTH the legacy top-level fields
    // and the versioned nested namespace; re-entry validates consistency.
    ...(data.painIngress ? { painIngress: data.painIngress } : {}),
    // PRI-1274 (B1 / P1-3): the SAME `recovery` block the receipt fallback
    // writes — submit-time it marks `waiting_for_target_evidence`, which the
    // candidate picker excludes; only waiting tasks are worker-reconciled.
    ...(data.admissionDisposition ? { recovery: data.admissionDisposition } : {}),
  });
}

export async function persistPendingPainSignal(
  stateManager: Pick<RuntimeStateManager, 'createTask'>,
  data: PainDetectedData,
  scope?: string | { workspaceDir: string; localCliReceipt: LocalCliPainReceiptMarker },
): Promise<{ taskId: string; createdAt?: string }> {
  // Existing call sites still pass just the workspace. Only the controlled
  // local receipt caller supplies the marker, inside the same task write.
  const workspaceDir = typeof scope === 'object' ? scope.workspaceDir : scope;
  const localCliReceipt = typeof scope === 'object' ? scope.localCliReceipt : undefined;
  const taskId = data.taskId ?? createDiagnosticianTaskId(data.painId);
  const persisted = await stateManager.createTask({
    taskId,
    taskKind: 'diagnostician',
    inputRef: data.painId,
    status: 'pending',
    attemptCount: 0,
    maxAttempts: 3,
    diagnosticJson: buildDiagnosticJson(
      { ...data, triggerBoundaryAt: data.triggerBoundaryAt ?? new Date().toISOString() },
      workspaceDir,
      localCliReceipt,
    ),
  });
  // Ordinary submissions do not require a store-returned timestamp. The
  // registered MCP projection alone needs the exact original Task chronology.
  if (data.mcpDeliveryReceipt === undefined) return { taskId };
  const createdAt = persisted?.createdAt;
  if (typeof createdAt !== 'string' || !Number.isFinite(Date.parse(createdAt))) {
    throw new Error('mcp_delivery_task_created_at_unverified');
  }
  return { taskId, createdAt };
}

