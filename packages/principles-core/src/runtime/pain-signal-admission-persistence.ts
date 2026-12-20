/**
 * Pain diagnosis persistence and store-level admission evaluation extracted
 * from PainSignalBridge (PRI-1359 P2-3).
 *
 * Strictly acyclic: depends only on pain-signal-bridge-types.ts,
 * pain-signal-ingress-helpers.ts, and leaf runtime modules — never on
 * PainSignalBridge.
 */
import { missingBehaviorProof, resolvePersistedBehaviorTarget } from './behavior-target-provenance.js';
import type { RuntimeStateManager, CandidateRecord } from './store/runtime-state-manager.js';
import type { AdmissionDecision } from './admission-gate.js';
import type { DiagnosticianOutputV2 } from './diagnostician-output.js';
import { DiagnosticianOutputV2Schema } from './diagnostician-output.js';
import { Value } from '@sinclair/typebox/value';
import { evaluateCandidateAdmissions } from './admission-gate.js';
import { isOwnerStatementEvidence } from './evidence-guards.js';
import { isRecord } from './pain-ingress-payload.js';
import type { ClaimAwareEvidenceAssessment } from './claim-aware-evidence-assessment.js';
import {
  denyAllSourceMaterialAuthorization,
  findUnauthorizedSourceRef,
  isOwnerManualCorrectionEvidence,
  type SourceMaterialAuthorizationPort,
} from './source-material-authorization.js';
import {
  ADMISSION_POLICY_VERSION,
  fingerprintMaterial,
  fingerprintStatement,
} from './store/candidate/admission-document.js';
import { parseRootCauseCategory } from './store/pain-diagnosis/pain-diagnosis-store.js';
import type { PainSignalBridgeOptions } from './pain-signal-bridge-types.js';
import {
  validatePersistedIngressFacts,
  buildClaimAssessmentForAdmission,
} from './pain-signal-ingress-helpers.js';

/**
 * Pain Diagnosis Persistence: link the diagnostician's root-cause attribution
 * to the canonical pain_id in state.db pain_diagnoses. Runs BEFORE admission
 * so the attribution is durable even when every candidate is later rejected —
 * the pain's diagnosis history must not depend on admission outcome.
 * Persistence is auxiliary to the admission→intake flow: failures degrade
 * observably via telemetry and never break the main pipeline
 * (rc-9-no-silent-fallback).
 *
 * PRI-935: module-level single authority. The bridge's onDiagnosisComplete
 * and the CLI diagnosis paths (`pd diagnose run`, `pd pain retry`) all write
 * through this function so the pain_diagnoses ledger cannot drift per-caller.
 * Callers own the `pain_diagnosis_persistence` flag gate — this function
 * persists whenever invoked.
 */
export async function persistPainDiagnosis(deps: {
  stateManager: RuntimeStateManager;
  eventEmitter?: PainSignalBridgeOptions['eventEmitter'];
}, opts: {
  painId: string;
  taskId: string;
  diagnosticianOutput: DiagnosticianOutputV2;
  artifactId: string | null;
}): Promise<void> {
  const { painId, taskId, diagnosticianOutput, artifactId } = opts;
  const category = parseRootCauseCategory(diagnosticianOutput.rootCause);
  if (!category) {
    deps.eventEmitter?.emitTelemetry({
      eventType: 'pain_diagnosis_persist_skipped',
      traceId: painId,
      timestamp: new Date().toISOString(),
      payload: {
        reason: 'unparseable_root_cause_prefix',
        nextAction: 'Inspect the diagnostician output — rootCause must start with "People: "/"Design: "/"Assumption: "/"Tooling: ".',
        rootCausePreview: diagnosticianOutput.rootCause.slice(0, 80),
      },
    });
    return;
  }
  try {
    await deps.stateManager.recordPainDiagnosis({
      painId,
      taskId,
      diagnosisId: diagnosticianOutput.diagnosisId,
      category,
      rootCause: diagnosticianOutput.rootCause,
      evidence: diagnosticianOutput.evidence,
      confidence: typeof diagnosticianOutput.confidence === 'number' ? diagnosticianOutput.confidence : null,
      artifactId,
    });
  } catch (error) {
    deps.eventEmitter?.emitTelemetry({
      eventType: 'pain_diagnosis_persist_failed',
      traceId: painId,
      timestamp: new Date().toISOString(),
      payload: {
        reason: error instanceof Error ? error.message : String(error),
        nextAction: 'Inspect state.db pain_diagnoses and re-run the diagnosis if the attribution history is required.',
        taskId,
      },
    });
  }
}
export type CandidateRunResolution =
  | { ok: true; output: DiagnosticianOutputV2; sourceRunId: string }
  | { ok: false; reason: string };

/** Resolve the persisted diagnosis material that actually minted one candidate. */
export async function resolveCandidateRunOutput(
  stateManager: Pick<RuntimeStateManager, 'getRun' | 'getArtifact'>,
  candidate: Pick<CandidateRecord, 'candidateId' | 'sourceRunId' | 'artifactId' | 'taskId'>,
): Promise<CandidateRunResolution> {
  const refuse = (reason: string): CandidateRunResolution => ({ ok: false, reason: `candidate_round_unresolved:${candidate.candidateId}:${reason}` });
  const sourceRunId = typeof candidate.sourceRunId === 'string' ? candidate.sourceRunId : '';
  if (sourceRunId.length === 0) return refuse('missing_source_run_id');
  let run;
  try {
    run = await stateManager.getRun(sourceRunId);
  } catch {
    return refuse('source_run_lookup_failed');
  }
  if (run === null || run === undefined) return refuse('source_run_missing');
  if (run.taskId !== candidate.taskId) return refuse('source_run_task_mismatch');
  if (run.executionStatus !== 'succeeded') return refuse('source_run_not_succeeded');

  const artifactId = typeof candidate.artifactId === 'string' ? candidate.artifactId : '';
  if (artifactId.length > 0) {
    let artifact;
    try {
      artifact = await stateManager.getArtifact(artifactId);
    } catch {
      return refuse('artifact_lookup_failed');
    }
    // Some legacy candidates may have no artifact row. A present row must
    // identify the same task and run as the candidate's source.
    if (artifact && (artifact.runId !== sourceRunId || artifact.taskId !== candidate.taskId)) {
      return refuse('artifact_run_mismatch');
    }
  }

  let output: DiagnosticianOutputV2 | undefined;
  if (typeof run.outputPayload === 'string' && run.outputPayload.length > 0) {
    try {
      const parsed: unknown = JSON.parse(run.outputPayload);
      if (Value.Check(DiagnosticianOutputV2Schema, parsed)) output = parsed;
    } catch {
      // Refuse this candidate; never substitute a different run's output.
    }
  }
  if (output === undefined) return refuse('owning_output_unparseable');
  return { ok: true, output, sourceRunId };
}

/**
 * SPEC-CODEX-PAIN-CLOSURE-001 CR-03 (§7.2): full-gate re-evaluation from
 * PERSISTED materials only (task diagnosticJson + candidate's source run), shared
 * by the CLI mutation paths so their write permission can never contradict
 * the production gate on the same material. The evaluation is PERSISTED as a
 * new admission version (append-only; idempotent by material fingerprint).
 *
 * PRI-1267 review round (2026-11-18): `persist: false` runs the SAME
 * evaluation over the SAME materials WITHOUT the admission-document write —
 * the preview (`--dry-run`) path must return the exact verdict the real write
 * would face (cli-4-dry-run-confirm-mutex: a preview never mutates persisted
 * state) while keeping ONE evaluation implementation (P4 — no second
 * read-only evaluator).
 */
export async function evaluateAndPersistAdmissionFromStore(
  stateManager: Pick<RuntimeStateManager, 'getTask' | 'getRunsByTask' | 'getRun' | 'getArtifact' | 'getCandidatesByTaskId' | 'appendAdmissionEvaluation'> & { readonly workspaceDir?: string },
  candidateIds: readonly string[],
  input: { taskId: string; persist?: boolean; /** PRI-1283 R2: admission re-verification port; absent = fail-closed for governance-sourced material. */ sourceMaterialAuthorization?: SourceMaterialAuthorizationPort },
): Promise<
  { ok: true; decisions: Map<string, { decision: AdmissionDecision; reason: string; nextAction: string }> }
  | { ok: false; reason: string; nextAction: string }
> {
  // SPEC review round-4 P1: resolve the REAL diagnosis lineage. A split-pipeline
  // candidate hangs off the diag_router SUBTASK; the PARENT diagnostician task
  // holds the original pain input (feedback + Owner statement + evidence) and
  // the router subtask's own succeeded runs hold the diagnostic output. A flat
  // pipeline keeps task === ingress === output source. The parent–child relation
  // is validated (subtask.inputRef === parent.taskId, parent kind/status) — a
  // mismatch refuses with a lineage reason instead of re-typing materials.
  const task = await stateManager.getTask(input.taskId);
  if (task === null) return { ok: false, reason: 'task_missing', nextAction: 'the diagnosis task no longer exists; re-run the diagnosis' };
  // Persisted rows always carry task_kind (NOT NULL DDL); an undefined kind
  // can only come from a partial test-double fixture and follows the flat path.
  const isSplitSubtask = typeof task.taskKind === 'string' && task.taskKind.startsWith('diag_');
  let ingressTask = task;
  if (isSplitSubtask) {
    const parentRef = typeof task.inputRef === 'string' ? task.inputRef : '';
    const parent = parentRef.length > 0 ? await stateManager.getTask(parentRef) : null;
    if (parent === null || parent.taskKind !== 'diagnostician' || parentRef !== task.inputRef || parent.status !== 'succeeded') {
      return { ok: false, reason: 'diagnosis_lineage_inconsistent', nextAction: 'the router subtask does not resolve to a succeeded diagnostician parent; re-run the diagnosis before intake' };
    }
    ingressTask = parent;
  } else if (typeof task.taskKind === 'string' && task.taskKind !== 'diagnostician') {
    return { ok: false, reason: 'diagnosis_lineage_inconsistent', nextAction: `candidate task kind '${task.taskKind}' is not a diagnostician task or split stage; re-run the diagnosis` };
  }
  if (missingBehaviorProof(ingressTask, stateManager.workspaceDir)) {
    return { ok: false, reason: 'target_identity_unverified', nextAction: 'Wait for independently verified behavior evidence.' };
  }
  const independent = resolvePersistedBehaviorTarget(ingressTask, stateManager.workspaceDir).status === 'unverified';
  const facts = validatePersistedIngressFacts(ingressTask.diagnosticJson);
  const reentry = independent && facts.errorCode === null
    ? { ...facts, evidenceCount: 0, correctionEvidence: isOwnerManualCorrectionEvidence(facts.correctionEvidence) ? facts.correctionEvidence : undefined }
    : facts;
  if (reentry.errorCode !== null) {
    return { ok: false, reason: reentry.errorCode, nextAction: 'the persisted diagnosis payload is unusable; re-run the diagnosis before intake' };
  }
  // PRI-1283 R2 — admission's LAST authorization re-verification. The
  // ingress evidence (task input) AND every candidate's own diagnostic output
  // evidence are re-checked against the LATEST consent state right before any
  // admission verdict is computed or persisted. Governed-but-unauthorized
  // material refuses the intake (fail closed); the R3 sweep cleans the
  // persisted copies so a re-run sees empty, not revoked, evidence.
  const authorization = input.sourceMaterialAuthorization ?? denyAllSourceMaterialAuthorization;
  {
    let ingressPayload: Record<string, unknown> | null = null;
    try {
      const parsed: unknown = JSON.parse(ingressTask.diagnosticJson ?? '{}');
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
        const record: Record<string, unknown> = {};
        for (const [key, value] of Object.entries(parsed)) record[key] = value;
        ingressPayload = record;
      }
    } catch {
      ingressPayload = null;
    }
    const ingressEvidence: unknown = independent ? [] : ingressPayload?.evidence;
    const ingressRefs = Array.isArray(ingressEvidence)
      ? ingressEvidence.map((entry) => (typeof entry === 'object' && entry !== null && !Array.isArray(entry) && typeof (entry as { sourceRef?: unknown }).sourceRef === 'string' ? (entry as { sourceRef: string }).sourceRef : ''))
      : [];
    const ingressBlocked = findUnauthorizedSourceRef(ingressRefs, authorization);
    if (ingressBlocked !== null) {
      return {
        ok: false,
        reason: `source_authorization_revoked:${ingressBlocked.reason}`,
        nextAction: `ingress evidence sourceRef '${ingressBlocked.sourceRef}' (host ${ingressBlocked.hostKind ?? 'unknown'}) is no longer authorized; run 'pd consent sweep-revoked --apply' and re-run the diagnosis before intake`,
      };
    }
    // PRI-1283 review round 2 (directive D2): the ingress ORIGIN is the
    // durable source attribution. After the R3 sweep removes the revoked
    // evidence excerpts, `painIngress.origin` (kept by the sweep) is what
    // still identifies the candidate's material as originating from a host
    // whose consent is no longer granted — such a diagnosis must never re-
    // enter internalization or downstream model stages, no matter how old its
    // admission verdict is. `origin.kind === 'owner_manual'` (explicit Owner
    // submission) is an Owner act and stays allowed (directive B).
    const ingressOriginNested: unknown = ingressPayload !== null && isRecord(ingressPayload.painIngress)
      ? ingressPayload.painIngress.origin
      : undefined;
    const ingressOrigin = isRecord(ingressOriginNested) ? ingressOriginNested : null;
    const painIngress = ingressPayload !== null && isRecord(ingressPayload.painIngress)
      ? ingressPayload.painIngress
      : null;
    const ingressCorrelation = painIngress !== null && isRecord(painIngress.correlation)
      ? painIngress.correlation
      : null;
    const sourceRevocation = ingressPayload !== null && isRecord(ingressPayload.sourceRevocation)
      ? ingressPayload.sourceRevocation
      : null;
    const codexRevocationTombstone = sourceRevocation !== null && isRecord(sourceRevocation.codex);
    const codexEvidenceRevoked = painIngress !== null
      && isRecord(painIngress.evidenceClass)
      && painIngress.evidenceClass.status === 'unavailable'
      && painIngress.evidenceClass.reason === 'source_revoked';
    const correctionIsOwnerManual = isOwnerManualCorrectionEvidence(ingressPayload?.correctionEvidence);
    const isCodexIngress = ingressPayload?.hostKind === 'codex' || ingressCorrelation?.hostKind === 'codex';
    const agentDerivedCodexIngress = isCodexIngress
      && !correctionIsOwnerManual
      && (
        ingressOrigin?.kind === 'agent_assisted'
        || (ingressOrigin?.kind === 'owner_manual' && ingressOrigin.channel === 'codex_explicit_agent')
        || codexRevocationTombstone
        || codexEvidenceRevoked
      );
    if (agentDerivedCodexIngress) {
      // The sweep tombstone is irreversible for this persisted payload. A
      // later grant authorizes NEW material; it cannot revive purged wording.
      if (codexRevocationTombstone || codexEvidenceRevoked) {
        return {
          ok: false,
          reason: 'source_authorization_revoked:agent_assisted_source_revoked',
          nextAction: 'this Agent-derived Codex correction was purged after source revocation; re-grant does not revive the old payload. Re-register from a newly authorized Owner turn',
        };
      }
      if (!authorization.isHostSourceMaterialAuthorized('codex').authorized) {
        return {
          ok: false,
          reason: 'source_authorization_revoked:ingress_origin_host_codex',
          nextAction: 'the Agent-derived Codex correction is no longer authorized; run the revocation sweep and create a new diagnosis from a newly authorized Owner turn',
        };
      }
    }
    if (ingressOrigin !== null && ingressOrigin.kind === 'automatic_hook' && typeof ingressOrigin.source === 'string') {
      const sourcePrefix = ingressOrigin.source.split(':')[0] ?? '';
      if ((sourcePrefix === 'codex' || sourcePrefix === 'workbuddy')
        && !authorization.isHostSourceMaterialAuthorized(sourcePrefix).authorized) {
        return {
          ok: false,
          reason: `source_authorization_revoked:ingress_origin_host_${sourcePrefix}`,
          nextAction: `the diagnosis material originates from host '${sourcePrefix}' whose conversation-ingestion consent is no longer granted; intake is refused (the R3 sweep keeps this attribution even after excerpts are purged)`,
        };
      }
    }
    const correctionBlockedByChannel = (() => {
      const correction = reentry.correctionEvidence;
      if (correction === undefined) return false;
      const channel = typeof (correction as { channel?: unknown }).channel === 'string' ? (correction as { channel: string }).channel : '';
      // PRI-1283 review round 3 (owner_manual ruling): credibly
      // Owner-authored statements — a direct Owner channel, or an
      // agent-assisted channel with a bound Owner confirmation record —
      // are Owner acts: not governed by the conversation-ingestion consent
      // ledger, surviving a revocation. An unconfirmed codex_explicit_agent
      // record is Agent-derived and stays governed below.
      if (isOwnerManualCorrectionEvidence(correction)) return false;
      const ingressHost = typeof ingressPayload?.hostKind === 'string' ? ingressPayload.hostKind : '';
      if (channel.startsWith('codex')) return !authorization.isHostSourceMaterialAuthorized('codex').authorized;
      if (channel.startsWith('workbuddy')) return !authorization.isHostSourceMaterialAuthorized('workbuddy').authorized;
      if (channel.length === 0 && (ingressHost === 'codex' || ingressHost === 'workbuddy')) {
        return !authorization.isHostSourceMaterialAuthorized(ingressHost).authorized;
      }
      return false;
    })();
    if (correctionBlockedByChannel) {
      return {
        ok: false,
        reason: 'source_authorization_revoked:correction_evidence',
        nextAction: 'the correction evidence originates from a host whose consent is no longer granted; run the revocation sweep and re-run the diagnosis before intake',
      };
    }
  }
  const ownerStatementPresent = isOwnerStatementEvidence(reentry.correctionEvidence);
  const candidates = (await stateManager.getCandidatesByTaskId(ingressTask.taskId))
    .filter((candidate) => candidateIds.includes(candidate.candidateId))
    .filter((candidate) => candidate.taskId === input.taskId || candidate.taskId === ingressTask.taskId);
  if (candidates.length !== candidateIds.length) {
    return { ok: false, reason: 'diagnosis_lineage_inconsistent', nextAction: 'requested candidates do not resolve through the validated diagnosis lineage; re-run the diagnosis' };
  }

  /**
   * SPEC review round-4 P1 (round binding): the diagnostic output is resolved
   * PER CANDIDATE from that candidate's OWN `source_run_id`, cross-checked
   * against its `artifact_id` + `task_id`. The previous shape picked the first
   * parseable run by reverse task order and evaluated EVERY candidate against
   * that one shared output, so a later round (r2) silently rewrote an earlier
   * round's (r1) admission basis — confidence, evidence count and material
   * fingerprint all came from the wrong diagnosis.
   *
   * Fail-closed (rc-3/rc-9): a missing run row, a non-succeeded run, a
   * run/task mismatch, an artifact that belongs to a different run, or an
   * unparseable owning output refuses the candidate. It NEVER falls back to
   * another historical successful run of the same task — substituting a
   * different round's material is the exact defect being closed.
   */
  // Resolve EVERY candidate's own round BEFORE any evaluation, so a single
  // unresolved round refuses the whole call with zero writes instead of
  // partially persisting a mixed-round admission set.
  const resolvedRounds = new Map<string, Extract<CandidateRunResolution, { ok: true }>>();
  for (const candidate of candidates) {
    const resolved = await resolveCandidateRunOutput(stateManager, candidate);
    if (!resolved.ok) {
      return {
        ok: false,
        reason: 'candidate_diagnosis_round_unresolved',
        nextAction: `candidate ${candidate.candidateId} does not resolve to its own diagnosis run output (${resolved.reason}); re-run the diagnosis for this round before intake`,
      };
    }
    resolvedRounds.set(candidate.candidateId, resolved);
  }

  // PRI-1319: the parent task's own lineage ids for claim-aware classification
  // (evidence citing the diagnosis itself is lineage metadata, not behavior
  // evidence), re-read from the SAME persisted payload the gate evaluates.
  let parentRunIds: string[];
  try {
    parentRunIds = (await stateManager.getRunsByTask(ingressTask.taskId)).map((run: { runId: string }) => run.runId);
  } catch {
    parentRunIds = [];
  }

  const decisions = new Map<string, { decision: AdmissionDecision; reason: string; nextAction: string }>();
  const evaluatedAt = new Date().toISOString();
  const assessmentsByCandidate = new Map<string, ClaimAwareEvidenceAssessment>();
  for (const candidate of candidates) {
    const round = resolvedRounds.get(candidate.candidateId);
    if (round === undefined) continue;
    const {output} = round;
    // PRI-1283 R2: the candidate's OWN output evidence gets the final check
    // (its notes quote source material resolved from this very run).
    const outputBlocked = findUnauthorizedSourceRef(
      Array.isArray(output.evidence) ? output.evidence.map((entry) => entry.sourceRef) : [],
      authorization,
    );
    if (outputBlocked !== null) {
      return {
        ok: false,
        reason: `source_authorization_revoked:${outputBlocked.reason}`,
        nextAction: `candidate ${candidate.candidateId} output evidence sourceRef '${outputBlocked.sourceRef}' is no longer authorized; intake is refused (PRI-1283 R2)`,
      };
    }
    const evidenceAssessment = buildClaimAssessmentForAdmission({
      diagnosticJson: independent ? undefined : ingressTask.diagnosticJson,
      outputEvidence: Array.isArray(output.evidence) ? output.evidence : [],
      correctionEvidence: reentry.correctionEvidence,
      provenance: reentry.provenance,
      selfRefs: [ingressTask.taskId, ...parentRunIds, candidate.taskId, round.sourceRunId],
    });
    assessmentsByCandidate.set(candidate.candidateId, evidenceAssessment);
    // The fingerprint is computed from THIS candidate's own material, so two
    // rounds never collide on the same idempotency key.
    const materialFingerprint = fingerprintMaterial([
      JSON.stringify(output),
      reentry.provenance,
      String(reentry.evidenceCount),
      ownerStatementPresent && reentry.correctionEvidence ? fingerprintStatement(reentry.correctionEvidence.text) : 'no-owner-statement',
      round.sourceRunId,
      candidate.candidateId,
    ]);
    const [admission] = evaluateCandidateAdmissions([candidate], output, {
      provenance: reentry.provenance,
      inputEvidenceCount: reentry.evidenceCount,
      ...(ownerStatementPresent ? { ownerStatementPresent } : {}),
      evidenceAssessment,
    });
    if (admission === undefined) continue;
    decisions.set(candidate.candidateId, {
      decision: admission.admission.decision,
      reason: admission.admission.reason,
      nextAction: admission.admission.nextAction,
    });
    // Preview mode: the verdict is computed from the same material fingerprint,
    // but nothing is appended — a dry-run leaves no admission version behind.
    if (input.persist === false) continue;
    const persisted = await stateManager.appendAdmissionEvaluation(candidate.candidateId, {
      evaluationId: `ae_${fingerprintMaterial([candidate.candidateId, materialFingerprint, ADMISSION_POLICY_VERSION]).slice(0, 16)}`,
      decision: admission.admission.decision,
      reason: admission.admission.reason,
      nextAction: admission.admission.nextAction,
      evaluatedAt,
      policyVersion: ADMISSION_POLICY_VERSION,
      provenance: reentry.provenance,
      inputEvidenceCount: reentry.evidenceCount,
      ownerStatementPresent,
      recommendationKind: candidate.rawRecommendationKind,
      confidence: output.confidence,
      materialFingerprint,
      materialSummary: {
        inputEvidenceCount: reentry.evidenceCount,
        outputEvidenceCount: output.evidence.length,
        ownerStatementPresent,
        ...(ownerStatementPresent && reentry.correctionEvidence ? { statementFingerprint: fingerprintStatement(reentry.correctionEvidence.text) } : {}),
      },
      // PRI-1319 (SPEC §5.4): persist the full check trail + compact claim
      // assessment on revalidation too, so Owner Review sees the same trail
      // whichever path produced the evaluation.
      ...(admission.admission.checks !== undefined ? { checks: admission.admission.checks } : {}),
      ...(assessmentsByCandidate.get(candidate.candidateId) !== undefined
        ? { claimAssessment: assessmentsByCandidate.get(candidate.candidateId)?.summary }
        : {}),
    });
    if (persisted.status === 'refused') {
      return { ok: false, reason: `admission_persistence_failed:${persisted.reason}`, nextAction: 'inspect state.db principle_candidates; the evaluation was not saved and intake is blocked' };
    }
  }
  return { ok: true, decisions };
}

