/**
 * Pain submit receipt recovery — PRI-1274 B1 fallback path
 * (SPEC-PD-FEEDBACK-RESILIENCE-001 v0.7 §G2, TD §1.3 "兜底路径").
 *
 * When a `pd_submit_pain` MCP request carried NO trusted host `_meta`, the
 * original Pain/Task is legally persisted unbound. The host's formal
 * tool-completion event (Codex PostToolUse) then carries PD's own structured
 * receipt (`pd.pain-submit-receipt.v1`) plus host-authoritative identity
 * (session/turn/tool-use ids from the EVENT, never from model parameters).
 * This module validates that receipt strictly and restores the submission
 * identity on the SAME original task via the existing expected-value CAS
 * (`updateTaskIfDiagnosticJsonUnchanged` with full status/lease
 * preconditions) — never a second Pain/Task, queue or lease. A later
 * independently witnessed completion can only append an observation; it
 * does not change the original task, lease, evidence or diagnosis.
 *
 * Match rules (SPEC TD §1.3.3): exact workspace + hostKind + tool name
 * (caller-enforced) + receipt schema/capability/status + exact
 * painId/taskId + the deterministic taskId↔painId mapping + original task
 * `input_ref` + the original task's own hostKind/workspace + the receipt's
 * `sessionAssociation` reason. Idempotent replay of the SAME physical call
 * folds; a receipt with a DIFFERENT toolCallId against an already-bound task
 * is ambiguous. `submit_unconfirmed` must be confirmed by an exact-ID
 * read-back before it may recover identity. Nothing here reads transcripts,
 * prompts, reasons or anchor text — the persisted metadata is exactly the
 * receipt identity fields plus the recovery disposition.
 *
 * Security boundary (P1-2, review round 2): the fallback may ONLY repair a
 * submission the main path left unbound because trusted metadata was absent
 * (`codex_host_metadata_missing`). A receipt whose `sessionAssociation`
 * records a SAFETY REFUSAL — `host_context_conflict`,
 * `host_context_invalid:*`, `blocked_by_consent`,
 * `codex_target_turn_invalid` — is rejected: the PostToolUse fallback must
 * never overturn a fail-closed decision the MCP path already made.
 */

import { isBehaviorTargetReceiptRef, issueTargetWitness, resolvePersistedBehaviorTarget, targetBodyDigest, type TargetWitness } from './behavior-target-provenance.js';
import { resolveBehaviorTarget } from './host-submission-context.js';
import { RuntimeStateManager } from './store/runtime-state-manager.js';
import type { LatePainReceiptObservation } from './store/sqlite-late-pain-receipt-store.js';
import type { TaskRecord } from './task-status.js';
import { createDiagnosticianTaskId } from './pain-signal-bridge.js';
import { isSentinelSessionId, normalizeRequestedTargetTurnId, parsePainIngressV1Payload } from './pain-ingress-payload.js';
import {
  SUBMIT_PAIN_CAPABILITY_ID,
  SUBMIT_PAIN_RECEIPT_SCHEMA_VERSION,
} from './pain-submit-capability.js';
import { PAIN_RECOVERY_DISPOSITION_SCHEMA_VERSION, isBehaviorIdentityRefusalReason, targetEvidenceWaitRequired } from './pain-admission-disposition.js';
import type { PainRecoveryDisposition, PainRecoveryReceiptRef } from './pain-admission-disposition.js';
import { validatePersistedPainEvidence, validateScopedTargetTurnEvidenceEntries, type TargetTurnEvidenceRead } from './pain-target-evidence-reconcile.js';
import type { PainEvidenceEntry } from './pain-signal-bridge.js';
import { isGovernanceSourceRef, type SourceMaterialAuthorizationPort, type SourceMaterialDenialReason } from './source-material-authorization.js';

// Re-exported for the existing consumers of this module's surface (the
// canonical definitions live in the leaf `pain-admission-disposition.ts`).
export type {
  PainRecoveryState,
  PainRecoveryDisposition,
  PainRecoveryReceiptRef,
} from './pain-admission-disposition.js';
export { PAIN_RECOVERY_DISPOSITION_SCHEMA_VERSION } from './pain-admission-disposition.js';

/** The association outcome of the ORIGINAL submit, as carried on the receipt
 * (P1-2: retained through validation — the fallback's security boundary). */
export type ReceiptSessionAssociation =
  | { readonly status: 'verified'; readonly sessionId: string; readonly submissionTurnId?: string; readonly targetTurnId?: string }
  | { readonly status: 'unverified'; readonly detail: string }
  | { readonly status: 'absent' };

/** The strict receipt surface this recovery accepts. */
export interface ValidatedPainSubmitReceipt {
  readonly status: 'submitted' | 'submit_unconfirmed';
  readonly painId: string;
  readonly taskId: string;
  readonly workspaceDir: string;
  readonly sessionAssociation: ReceiptSessionAssociation;
}

export type PainSubmitReceiptValidation =
  | { readonly ok: true; readonly receipt: ValidatedPainSubmitReceipt }
  | { readonly ok: false; readonly reasonCode: string };

const RECEIPT_ALLOWED_KEYS = [
  'schemaVersion', 'capability', 'status', 'painId', 'taskId', 'workspaceDir',
  'diagnosis', 'anchor', 'provenance', 'warnings', 'error', 'nextAction', 'sessionAssociation',
] as const;

/**
 * The ONLY unbound causes the PostToolUse fallback is allowed to repair
 * (P1-2). Each entry is the designated fallback territory of one host —
 * the cause arises ONLY when the trusted request `_meta` was absent AND the
 * caller supplied no claim of its own, so the completion event's own host
 * identity is the designated repair source:
 *  - `codex_host_metadata_missing` (Codex, PRI-1274);
 *  - `host_session_claim_empty` (non-Codex hosts, PRI-1275 WorkBuddy and
 *    PRI-1276 OpenClaw) — the unbound outcome when no `_meta` identity
 *    existed and NO claim was supplied at all.
 * Every cause that records a REFUSAL of something the caller actually
 * supplied stays refused here — a specific claim existed and was rejected,
 * so the completion event must not overturn that recorded decision:
 * `host_session_not_in_workspace_trajectory` (claim failed the trajectory
 * check) and `host_session_claim_unusable` (claim carried only empty /
 * sentinel spellings — PRI-1275 review round; before that split the sentinel
 * case was folded into `host_session_claim_empty` and therefore became
 * recoverable, contradicting this contract).
 * The rest — a conflict the main path detected, malformed metadata, a
 * consent refusal, an invalid target turn — also stays refused.
 */
const RECOVERABLE_UNVERIFIED_DETAILS: ReadonlySet<string> = new Set([
  'codex_host_metadata_missing',
  'host_session_claim_empty',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyId(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.trim().length === value.length && value.length <= 200;
}

/** Bounded diagnostic text by CODE POINTS — never splits a surrogate pair
 * (a CJK store message must not render U+FFFD at the cut; EP-11). */
function boundedDetail(value: string, maxChars: number): string {
  return Array.from(value).slice(0, maxChars).join('');
}

/** Host identity value: non-empty, bounded, and never a sentinel spelling. */
function isUsableHostId(value: unknown): value is string {
  return isNonEmptyId(value) && normalizeRequestedTargetTurnId(value).ok && !isSentinelSessionId(value);
}

function validateSessionAssociation(value: unknown): ReceiptSessionAssociation | null {
  if (!isRecord(value)) return null;
  if (value.status === 'verified') {
    const allowed = ['status', 'sessionId', 'submissionTurnId', 'targetTurnId'] as const;
    for (const key of Object.keys(value)) {
      if (!(allowed as readonly string[]).includes(key)) return null;
    }
    if (!isUsableHostId(value.sessionId)) return null;
    const optionalTurn = (candidate: unknown): candidate is string => candidate === undefined || isUsableHostId(candidate);
    if (!optionalTurn(value.submissionTurnId) || !optionalTurn(value.targetTurnId)) return null;
    return {
      status: 'verified',
      sessionId: value.sessionId,
      ...(value.submissionTurnId === undefined ? {} : { submissionTurnId: value.submissionTurnId }),
      ...(value.targetTurnId === undefined ? {} : { targetTurnId: value.targetTurnId }),
    };
  }
  if (value.status === 'unverified') {
    const allowed = ['status', 'detail'] as const;
    for (const key of Object.keys(value)) {
      if (!(allowed as readonly string[]).includes(key)) return null;
    }
    if (typeof value.detail !== 'string' || value.detail.length === 0 || value.detail.length > 200) return null;
    return { status: 'unverified', detail: value.detail };
  }
  if (value.status === 'absent') {
    return Object.keys(value).length === 1 ? { status: 'absent' } : null;
  }
  return null;
}

/**
 * Strict validation of a parsed `pd.pain-submit-receipt.v1` document
 * (rc-1/rc-2/rc-3: guards, no `as`, unknown/malformed fields fail loud).
 *
 * Rejected on purpose: degraded transport forms (the minimal receipt lost
 * `schemaVersion`/`capability`; the plain-text statement), `refused` /
 * `failed` statuses (nothing recoverable was written), and any
 * painId/taskId pair that breaks the deterministic mapping. A present
 * `sessionAssociation` must match the receipt contract exactly — it is the
 * P1-2 security boundary, so a malformed value is invalid rather than
 * dropped.
 */
export function validatePainSubmitReceipt(
  value: unknown,
  options: { readonly workspaceDir: string },
): PainSubmitReceiptValidation {
  if (!isRecord(value)) return { ok: false, reasonCode: 'receipt_not_an_object' };
  for (const key of Object.keys(value)) {
    if (!(RECEIPT_ALLOWED_KEYS as readonly string[]).includes(key)) {
      return { ok: false, reasonCode: 'receipt_unknown_field' };
    }
  }
  if (value.schemaVersion !== SUBMIT_PAIN_RECEIPT_SCHEMA_VERSION) {
    return { ok: false, reasonCode: 'receipt_schema_version_mismatch' };
  }
  if (value.capability !== SUBMIT_PAIN_CAPABILITY_ID) {
    return { ok: false, reasonCode: 'receipt_capability_mismatch' };
  }
  if (typeof value.status !== 'string' || (value.status !== 'submitted' && value.status !== 'submit_unconfirmed')) {
    // Fixed code only — the raw status value is untrusted JSON and never
    // stringified into a reason code (it could be any JSON value).
    return { ok: false, reasonCode: 'receipt_status_not_recoverable' };
  }
  if (!isNonEmptyId(value.painId)) return { ok: false, reasonCode: 'receipt_pain_id_invalid' };
  if (!isNonEmptyId(value.taskId)) return { ok: false, reasonCode: 'receipt_task_id_invalid' };
  if (value.taskId !== createDiagnosticianTaskId(value.painId)) {
    return { ok: false, reasonCode: 'receipt_task_id_mapping_mismatch' };
  }
  if (typeof value.workspaceDir !== 'string' || value.workspaceDir.length === 0) {
    return { ok: false, reasonCode: 'receipt_workspace_invalid' };
  }
  // Exact-string workspace equality; the HOST adapter normalizes both sides
  // (path.resolve) BEFORE this check — platform path knowledge belongs to
  // the host layer, and Core stays path-free.
  if (value.workspaceDir !== options.workspaceDir) {
    return { ok: false, reasonCode: 'receipt_workspace_mismatch' };
  }
  const sessionAssociation = value.sessionAssociation === undefined
    ? { status: 'absent' } as const
    : validateSessionAssociation(value.sessionAssociation);
  if (sessionAssociation === null) {
    return { ok: false, reasonCode: 'receipt_session_association_invalid' };
  }
  return {
    ok: true,
    receipt: { status: value.status, painId: value.painId, taskId: value.taskId, workspaceDir: value.workspaceDir, sessionAssociation },
  };
}

/**
 * P1-2 gate: may THIS receipt's original unbound cause be repaired by the
 * PostToolUse fallback at all? Only `unverified` with an explicitly
 * recoverable detail passes; a `verified` original flows on to the normal
 * idempotent/conflict handling (never a fresh bind decision made here).
 */
export function isReceiptSessionAssociationRecoverable(
  association: ReceiptSessionAssociation,
): { readonly ok: true } | { readonly ok: false; readonly reasonCode: string; readonly detail?: string } {
  if (association.status === 'verified') return { ok: true };
  if (association.status === 'absent') {
    // No association record means the producer never said WHY the submission
    // was unbound — not a designated fallback cause. Fail closed.
    return { ok: false, reasonCode: 'session_association_not_recoverable', detail: 'absent' };
  }
  if (!RECOVERABLE_UNVERIFIED_DETAILS.has(association.detail)) {
    // `host_context_conflict`, `host_context_invalid:*`, `blocked_by_consent`,
    // `codex_target_turn_invalid`, … — safety refusals the main path already
    // made; the fallback must never overturn them (P1-2).
    return { ok: false, reasonCode: 'session_association_not_recoverable', detail: association.detail };
  }
  return { ok: true };
}

/** Host identity plus an exact adapter-resolved target-turn key from the completion path. */
export interface ReceiptEventIdentity {
  /** Host session id (`session_id` on the Codex PostToolUse payload). */
  readonly sessionId: string;
  /** Optional native host submission turn (`turn_id`). Absence never blocks recovery. */
  readonly submissionTurnId?: string;
  /** Exact target-turn key resolved by the adapter. It may be a PD-owned persisted row id,
   * not a fabricated native host message id. Neither submissionTurnId nor
   * the caller's untrusted request hint can stand in for this proof. */
  readonly targetTurnId?: string;
  /** The physical tool call id (`tool_use_id`) — the ambiguity key. */
  readonly toolCallId: string;
}

export type PainReceiptRecoveryOutcome =
  | { readonly status: 'recovered'; readonly painId: string; readonly taskId: string; readonly disposition: PainRecoveryDisposition }
  | { readonly status: 'already_bound'; readonly painId: string; readonly taskId: string }
  | { readonly status: 'fact_recorded'; readonly painId: string; readonly taskId: string; readonly inserted: boolean }
  | { readonly status: 'rejected'; readonly reasonCode: string; readonly detail?: string; readonly painId?: string; readonly taskId?: string;
    /** Present only when the recovery pass read the task and proved it had no
     * session binding at decision time; unknown-state rejections omit it. */
    readonly taskUnbound?: true;
    /** The submitted envelope and durable original root agree, but this late
     * event supplied no action proof. Do not represent this as a failed submit. */
    readonly originalTaskAccepted?: true };

/** Caller-resolved authorization (the quiet flag verdict — Core stays
 * flag-agnostic; both MCP prebind and this fallback share the same scope). */
export interface ReceiptRecoveryAuthorization {
  readonly minimalMetadataGranted: boolean;
}

export interface RecoverTaskIdentityFromReceiptOptions {
  readonly workspaceDir: string;
  /** The host whose completion event produced this receipt. PRI-1274 froze
   * 'codex'; PRI-1275 admits the WorkBuddy adapter and PRI-1276 the OpenClaw
   * plugin through the SAME CAS recovery (per-host producers, one shared
   * recovery authority). */
  readonly hostKind: 'codex' | 'workbuddy' | 'openclaw';
  readonly receipt: ValidatedPainSubmitReceipt;
  readonly identity: ReceiptEventIdentity;
  readonly authorization: ReceiptRecoveryAuthorization;
  /**
   * PRI-1296: host-layer structured read of the exact target turn. Only an
   * `available` result whose entries validate and whose host remains
   * authorized immediately before the CAS may make the task ready — the
   * entries themselves are persisted in the same write as the identity and
   * disposition. Absent → a target-dependent task waits; it never becomes
   * ready from absence of proof.
   */
  readonly readTargetTurnEvidence?: (sessionId: string, targetTurnId: string) => TargetTurnEvidenceRead;
  /**
   * PRI-1283 R2 port, consulted once more after entry validation and
   * immediately before the evidence CAS. Required for persisting source
   * material; absent → the evidence is not written and the task waits.
   */
  readonly sourceMaterialAuthorization?: SourceMaterialAuthorizationPort;
  /** OpenClaw receipt recovery requires a same-run target identity whenever
   * the original task has neither an Owner statement nor valid submitted evidence.
   * Missing correlation leaves the original task unbound; it must not silently
   * degrade to session-only READY admission. */
  readonly requireTargetTurnIdentity?: boolean;
  readonly now?: () => Date;
  /** Test seam; production uses the real manager. */
  readonly managerFactory?: (workspaceDir: string) => Promise<RuntimeStateManager>;
}

const TERMINAL_TASK_STATUSES: ReadonlySet<string> = new Set(['succeeded', 'failed', 'needs_human_review']);

function leaseActive(task: TaskRecord, nowMs: number): boolean {
  if (task.status !== 'leased') return false;
  const expiresAt = task.leaseExpiresAt === null || task.leaseExpiresAt === undefined
    ? null
    : Date.parse(task.leaseExpiresAt);
  return expiresAt !== null && !Number.isNaN(expiresAt) && expiresAt > nowMs;
}

interface ParsedDiagnosticJson {
  readonly record: Record<string, unknown>;
  readonly text: string;
}

function parseDiagnosticJson(task: TaskRecord): ParsedDiagnosticJson | null {
  if (task.diagnosticJson === null || task.diagnosticJson === undefined) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(task.diagnosticJson);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;
  return { record: parsed, text: task.diagnosticJson };
}

function buildReceiptRef(receipt: ValidatedPainSubmitReceipt, identity: ReceiptEventIdentity, nowIso: string): PainRecoveryReceiptRef {
  return {
    schemaVersion: SUBMIT_PAIN_RECEIPT_SCHEMA_VERSION,
    capability: SUBMIT_PAIN_CAPABILITY_ID,
    status: receipt.status,
    toolCallId: identity.toolCallId,
    receivedAt: nowIso,
  };
}

function readReceiptRef(value: unknown): PainRecoveryReceiptRef | undefined {
  if (!isBehaviorTargetReceiptRef(value)) return undefined;
  const { schemaVersion, capability, status, toolCallId, receivedAt } = value;
  return { schemaVersion, capability, status, toolCallId, receivedAt };
}

/** Continuity for repeated checks: a fresh disposition increments the
 * persisted attempt count instead of resetting it (SPEC TD §3 step 9). */
function nextAttemptCount(existingRecovery: unknown): number {
  if (isRecord(existingRecovery) && typeof existingRecovery.attemptCount === 'number'
    && Number.isInteger(existingRecovery.attemptCount) && existingRecovery.attemptCount >= 1) {
    return existingRecovery.attemptCount + 1;
  }
  return 1;
}

function mergeDisposition(diagnostic: ParsedDiagnosticJson, disposition: PainRecoveryDisposition): string {
  return JSON.stringify({ ...diagnostic.record, recovery: disposition });
}

/** The read-time task snapshot the CAS write re-asserts atomically (P1-4 +
 * review round 2 directive G): a worker that acquires a lease (minting a NEW
 * lease_generation), releases it, or pushes the task to a terminal state in
 * the read→write window defeats the UPDATE in the SAME statement as the
 * diagnostic_json comparison — including the ABA shape where status/owner/
 * expiresAt cycle back to the observed values but the generation moved. */
interface TaskCasPreconditions {
  readonly expectedStatus: string;
  readonly expectedLeaseOwner: string | null;
  readonly expectedLeaseExpiresAt: string | null;
  /** Fencing token: every lease takeover mints a new one (directive G1). */
  readonly expectedLeaseGeneration: number;
  readonly expectedAttemptCount: number;
}

/**
 * One evaluation pass against a freshly-read task row. Pure decision +
 * patch construction; the caller owns the read-CAS loop.
 */
type Evaluation =
  | { action: 'cas'; expectedJson: string; newJson: string; preconditions: TaskCasPreconditions; outcome: PainReceiptRecoveryOutcome }
  | { action: 'report'; outcome: PainReceiptRecoveryOutcome }
  | { action: 'observe'; fact: LatePainReceiptObservation }
  | { action: 'cas_disposition_only'; expectedJson: string; newJson: string; preconditions: TaskCasPreconditions; outcome: PainReceiptRecoveryOutcome };

type TargetEvidenceAdmission =
  | { readonly status: 'not_required' }
  | { readonly status: 'ready'; readonly entries: readonly PainEvidenceEntry[] }
  | { readonly status: 'waiting'; readonly reasonCode: string }
  | { readonly status: 'blocked'; readonly reason: SourceMaterialDenialReason };

/**
 * Decide target-turn admission from the structured evidence read. The
 * reader's entries are validated with the
 * same helper the worker reconcile uses, and the PRI-1283 authorization port
 * is consulted after validation and immediately before the caller attempts
 * the CAS. Only valid, still-authorized entries may become ready evidence.
 */
function resolveTargetEvidenceAdmission(input: {
  readonly sessionId: string;
  readonly targetTurnId: string | undefined;
  readonly submittedEvidenceCount: number;
  readonly hasOwnerStatement: boolean;
  readonly optionalEnrichment?: boolean;
  readonly hostKind: 'codex' | 'workbuddy' | 'openclaw';
  readonly readTargetTurnEvidence: ((sessionId: string, targetTurnId: string) => TargetTurnEvidenceRead) | undefined;
  readonly sourceMaterialAuthorization: SourceMaterialAuthorizationPort | undefined;
}): TargetEvidenceAdmission {
  if (input.targetTurnId === undefined) return { status: 'not_required' };
  const { targetTurnId } = input;
  const required = targetEvidenceWaitRequired({
    hasVerifiedSession: true,
    targetTurnId,
    submittedEvidenceCount: input.submittedEvidenceCount,
    hasOwnerStatement: input.hasOwnerStatement,
  });
  if (!required && input.optionalEnrichment !== true) return { status: 'not_required' };
  if (input.readTargetTurnEvidence === undefined) {
    return { status: 'waiting', reasonCode: 'target_turn_evidence_reader_unavailable' };
  }
  if (input.sourceMaterialAuthorization === undefined) {
    return { status: 'waiting', reasonCode: 'target_turn_source_material_authorization_unavailable' };
  }
  const beforeRead = input.sourceMaterialAuthorization.isHostSourceMaterialAuthorized(input.hostKind);
  if (!beforeRead.authorized) return { status: 'blocked', reason: beforeRead.reason };
  const read = input.readTargetTurnEvidence(input.sessionId, targetTurnId);
  if (read.status === 'not_found') {
    return { status: 'waiting', reasonCode: 'target_turn_text_pending' };
  }
  if (read.status === 'read_failed') {
    return { status: 'waiting', reasonCode: 'target_turn_read_failed' };
  }
  if (read.status === 'blocked_by_consent') {
    return { status: 'blocked', reason: read.reason };
  }
  const entries = validateScopedTargetTurnEvidenceEntries(read.entries, { hostKind: input.hostKind, sessionId: input.sessionId, targetTurnId });
  if (entries === null) {
    return { status: 'waiting', reasonCode: 'target_turn_evidence_invalid' };
  }
  const decision = input.sourceMaterialAuthorization.isHostSourceMaterialAuthorized(input.hostKind);
  if (!decision.authorized) {
    return { status: 'blocked', reason: decision.reason };
  }
  return { status: 'ready', entries };
}

/**
 * Re-evaluate target evidence on an already-bound replay. The target turn's
 * text may arrive after identity binding but before the worker reconcile sees
 * the waiting row. The replay is not an identity write — it only updates the
 * recovery disposition and, when the structured reader can prove the exact
 * turn, backfills the entries in the same CAS.
 */
function evaluateAlreadyBoundTargetEvidence(input: {
  readonly attestation?: { witness: TargetWitness; toolCallId: string; submissionTurnId?: string };
  readonly originalReceiptRef?: PainRecoveryReceiptRef;
  readonly knownTarget: boolean;
  readonly alreadySealed: boolean;
  readonly targetBearingReceipt: boolean;
  readonly diagnostic: ParsedDiagnosticJson;
  readonly priorNotes: readonly PainEvidenceEntry[];
  readonly sessionId: string;
  readonly targetTurnId: string | undefined;
  readonly hostKind: 'codex' | 'workbuddy' | 'openclaw';
  readonly readTargetTurnEvidence: ((sessionId: string, targetTurnId: string) => TargetTurnEvidenceRead) | undefined;
  readonly sourceMaterialAuthorization: SourceMaterialAuthorizationPort | undefined;
  readonly nowIso: string;
  readonly preconditions: TaskCasPreconditions;
  readonly outcome: PainReceiptRecoveryOutcome;
}): Evaluation {
  const { diagnostic, sessionId, targetTurnId, hostKind, readTargetTurnEvidence, sourceMaterialAuthorization, nowIso, preconditions, outcome } = input;
  const painIngress = isRecord(diagnostic.record.painIngress) ? diagnostic.record.painIngress : undefined;
  const verified = painIngress !== undefined && isRecord(painIngress.verifiedHostSession)
    ? painIngress.verifiedHostSession
    : undefined;
  const updatedPainIngress = painIngress !== undefined && verified !== undefined
    && targetTurnId !== undefined
    && input.attestation !== undefined
    ? {
      ...painIngress, targetWitness: input.attestation.witness,
      verifiedHostSession: {
        ...verified, targetTurnId, toolCallId: input.attestation.toolCallId,
        ...(input.attestation.submissionTurnId ? { submissionTurnId: input.attestation.submissionTurnId } : {}),
      },
    }
    : painIngress;
  const existingRecovery = diagnostic.record.recovery;
  const existingState = isRecord(existingRecovery) && typeof existingRecovery.state === 'string'
    ? existingRecovery.state
    : undefined;
  const {anchor} = diagnostic.record;
  const {priorNotes} = input;
  const hasOwnerStatement = isRecord(anchor) && anchor.type === 'owner_expectation';
  const hasIndependentInput = hasOwnerStatement || priorNotes.length > 0;
  const reconcilableState = existingState === undefined
    || existingState === 'waiting_for_target_evidence'
    || (existingState === 'waiting_for_receipt' && targetTurnId !== undefined
      && isRecord(existingRecovery) && existingRecovery.reasonCode === 'target_turn_identity_unavailable')
    // Only add optional material to still-pending work whose target was
    // proven by stored provenance or this call's independent attestation.
    // A bare historical 'ready' is never admission proof.
    || (existingState === 'ready_for_diagnosis' && hasIndependentInput && input.targetBearingReceipt
      && (input.knownTarget || input.attestation !== undefined));
  if (!reconcilableState || input.alreadySealed) return { action: 'report', outcome };

  const evidenceAdmission = resolveTargetEvidenceAdmission({
    sessionId,
    targetTurnId,
    submittedEvidenceCount: priorNotes.length,
    hasOwnerStatement,
    optionalEnrichment: input.targetBearingReceipt,
    hostKind,
    readTargetTurnEvidence,
    sourceMaterialAuthorization,
  });
  const existing = isRecord(existingRecovery) ? existingRecovery : {};
  const previousReceiptRef = readReceiptRef(existing.receiptRef);
  const receiptRef = previousReceiptRef ?? input.originalReceiptRef;
  const optionalBodyUnavailable = hasIndependentInput && evidenceAdmission.status !== 'ready';
  // Optional body access and minimal identity authorization are separate:
  // preserve newly attested identity/receipt once, but neither manufacture
  // an excerpt nor turn a complete independent report into a waiting task.
  const saveIdentityOnly = optionalBodyUnavailable && updatedPainIngress !== undefined && receiptRef !== undefined
    && (existingState === undefined || existingState === 'ready_for_diagnosis')
    && (input.attestation !== undefined || (input.knownTarget && previousReceiptRef === undefined));
  if (evidenceAdmission.status === 'not_required' || (optionalBodyUnavailable && !saveIdentityOnly)) {
    return { action: 'report', outcome };
  }
  // A task already waiting remains waiting when the read still cannot prove
  // the target turn: the check happened, but rewriting the same state would
  // only churn attemptCount and updated_at.
  if (!input.attestation && !saveIdentityOnly && existingState === 'waiting_for_target_evidence' && evidenceAdmission.status === 'waiting') {
    return { action: 'report', outcome };
  }

  const dispositionBase = {
    schemaVersion: PAIN_RECOVERY_DISPOSITION_SCHEMA_VERSION,
    attemptCount: nextAttemptCount(existingRecovery),
    lastCheckedAt: nowIso,
    ...(typeof existing.nextCheckAt === 'string' ? { nextCheckAt: existing.nextCheckAt } : {}),
    ...(receiptRef !== undefined ? { receiptRef } : {}),
  };
  let disposition: PainRecoveryDisposition;
  let newRecord: Record<string, unknown>;
  if (evidenceAdmission.status === 'ready') {
    disposition = {
      ...dispositionBase,
      state: 'ready_for_diagnosis',
      reasonCode: 'target_evidence_arrived',
      resolvedAt: nowIso,
    };
    const entries = [...priorNotes, ...evidenceAdmission.entries];
    newRecord = {
      ...diagnostic.record,
      evidence: [...entries],
      painIngress: {
        ...(updatedPainIngress ?? {}),
        targetBodyDigest: targetBodyDigest(entries),
        evidenceClass: { status: 'available', entryCount: entries.length },
      },
      recovery: disposition,
    };
  } else if (saveIdentityOnly) {
    disposition = {
      ...dispositionBase,
      state: 'ready_for_diagnosis',
      reasonCode: existingState === 'ready_for_diagnosis' && typeof existing.reasonCode === 'string'
        ? existing.reasonCode : 'target_turn_identity_confirmed',
      resolvedAt: existingState === 'ready_for_diagnosis' && typeof existing.resolvedAt === 'string'
        ? existing.resolvedAt : nowIso,
    };
    newRecord = { ...diagnostic.record, painIngress: updatedPainIngress, recovery: disposition };
  } else if (evidenceAdmission.status === 'blocked') {
    disposition = {
      ...dispositionBase,
      state: 'blocked_by_source_material_consent',
      reasonCode: `target_turn_source_material_${evidenceAdmission.reason}`,
    };
    newRecord = { ...diagnostic.record, ...(updatedPainIngress !== undefined ? { painIngress: updatedPainIngress } : {}), recovery: disposition };
  } else {
    disposition = {
      ...dispositionBase,
      state: 'waiting_for_target_evidence',
      reasonCode: evidenceAdmission.reasonCode,
    };
    newRecord = { ...diagnostic.record, ...(updatedPainIngress !== undefined ? { painIngress: updatedPainIngress } : {}), recovery: disposition };
  }
  return {
    action: 'cas',
    expectedJson: diagnostic.text,
    newJson: JSON.stringify(newRecord),
    preconditions,
    outcome,
  };
}

function evaluateRecoveryPass(input: {
  task: TaskRecord;
  diagnostic: ParsedDiagnosticJson;
  receipt: ValidatedPainSubmitReceipt;
  identity: ReceiptEventIdentity;
  authorized: boolean;
  readTargetTurnEvidence: ((sessionId: string, targetTurnId: string) => TargetTurnEvidenceRead) | undefined;
  sourceMaterialAuthorization: SourceMaterialAuthorizationPort | undefined;
  requireTargetTurnIdentity: boolean;
  observationOnly?: boolean;
  nowIso: string;
  /** The host whose completion event produced this receipt (P1-2.7 owner
   * check — the original task must belong to the SAME host). */
  hostKind: 'codex' | 'workbuddy' | 'openclaw';
}): Evaluation {
  const { task, diagnostic, receipt, identity, authorized, readTargetTurnEvidence, sourceMaterialAuthorization, requireTargetTurnIdentity, nowIso, hostKind } = input;
  const preconditions: TaskCasPreconditions = {
    expectedStatus: task.status,
    expectedLeaseOwner: task.leaseOwner ?? null,
    expectedLeaseExpiresAt: task.leaseExpiresAt ?? null,
    // Directive G2: the FULL snapshot the decision depends on — generation
    // (legacy rows read 0 through the TaskRecord mapping, which IS the
    // pre-takeover state) and the task's own attempt counter.
    expectedLeaseGeneration: task.leaseGeneration ?? 0,
    expectedAttemptCount: task.attemptCount,
  };

  if (task.inputRef !== receipt.painId) {
    return { action: 'report', outcome: { status: 'rejected', reasonCode: 'task_input_ref_mismatch', painId: receipt.painId, taskId: receipt.taskId } };
  }
  // P1-2.6/7: taskId/painId agreement alone proves nothing about WHO owns the
  // task — the original task must be a submission of the SAME host for THIS
  // workspace before that host's completion event may write identity onto it
  // (PRI-1275 admits the WorkBuddy adapter through the same rule).
  if (diagnostic.record.hostKind !== hostKind) {
    return { action: 'report', outcome: { status: 'rejected', reasonCode: 'task_host_kind_mismatch', painId: receipt.painId, taskId: receipt.taskId } };
  }
  if (diagnostic.record.workspaceDir !== receipt.workspaceDir) {
    return { action: 'report', outcome: { status: 'rejected', reasonCode: 'task_workspace_mismatch', painId: receipt.painId, taskId: receipt.taskId } };
  }
  const terminal = TERMINAL_TASK_STATUSES.has(task.status);
  // Lifecycle determines the lane, not whether proof happens to be present.
  // A released/reclaimed task may be pending again while its generation is
  // already nonzero; absence of proof must not regain the old CAS authority.
  const observing = terminal || task.status === 'leased' || (task.leaseGeneration ?? 0) > 0;
  const protectedReason = terminal ? 'task_terminal'
    : leaseActive(task, Date.parse(nowIso)) ? 'task_leased' : 'late_receipt_proof_unavailable';
  const submittedWithoutProof = observing && receipt.status === 'submitted' && identity.targetTurnId === undefined;
  const reject = (reasonCode: string, originalTaskAccepted?: true): Evaluation => ({
    action: 'report', outcome: {
      status: 'rejected', reasonCode, painId: receipt.painId, taskId: receipt.taskId,
      ...(originalTaskAccepted === true ? { originalTaskAccepted } : {}),
    },
  });
  if (!observing && input.observationOnly) return reject('late_receipt_task_state_changed');
  if (observing) {
    if (!authorized) return reject('blocked_by_consent');
    if (!submittedWithoutProof && (identity.targetTurnId === undefined || sourceMaterialAuthorization === undefined)) {
      return reject(protectedReason);
    }
    if (diagnostic.record.sourceRevocation !== undefined) return reject('late_receipt_source_revoked');
    const ingress = parsePainIngressV1Payload(diagnostic.record.painIngress);
    if (task.taskId !== receipt.taskId || task.taskKind !== 'diagnostician' || diagnostic.record.sourcePainId !== receipt.painId
      || diagnostic.record.source !== 'mcp_agent_assisted' || !ingress.ok
      || ingress.payload.origin.kind !== 'owner_manual' || ingress.payload.origin.channel !== 'mcp_agent_assisted') {
      return reject('late_receipt_root_mismatch');
    }
  }

  const existingHint = diagnostic.record.sessionIdHint;
  const hintPresent = typeof existingHint === 'string' && existingHint.length > 0;
  if (hintPresent && existingHint !== identity.sessionId) {
    // An already-verified, DIFFERENT identity is protected (never overwritten);
    // an event conflicting with a bound session is ambiguity, not truth.
    return { action: 'report', outcome: { status: 'rejected', reasonCode: 'identity_conflict', painId: receipt.painId, taskId: receipt.taskId } };
  }

  const painIngressForTarget = isRecord(diagnostic.record.painIngress) ? diagnostic.record.painIngress : undefined;
  const existingRecovery = diagnostic.record.recovery;
  const rawRef = isRecord(existingRecovery) ? existingRecovery.receiptRef : undefined;
  const existingRef = readReceiptRef(rawRef);
  if (rawRef !== undefined && existingRef === undefined) {
    return { action: 'report', outcome: { status: 'rejected', reasonCode: 'receipt_reference_invalid', painId: receipt.painId, taskId: receipt.taskId } };
  }
  let exactUnconfirmedReceipt: PainRecoveryReceiptRef | undefined;
  if (receipt.status === 'submit_unconfirmed') {
    // This is the exact row read for the CAS below, not a prior read or a
    // claimed id on the receipt. Bind its actual root and submission origin.
    const ingress = parsePainIngressV1Payload(painIngressForTarget);
    if (task.taskId !== receipt.taskId || task.taskKind !== 'diagnostician'
      || diagnostic.record.sourcePainId !== receipt.painId || diagnostic.record.source !== 'mcp_agent_assisted'
      || !ingress.ok || ingress.payload.origin.kind !== 'owner_manual' || ingress.payload.origin.channel !== 'mcp_agent_assisted') {
      return { action: 'report', outcome: { status: 'rejected', reasonCode: 'submit_unconfirmed_root_mismatch', painId: receipt.painId, taskId: receipt.taskId } };
    }
    if (diagnostic.record.sourceRevocation !== undefined) {
      return { action: 'report', outcome: { status: 'rejected', reasonCode: 'submit_unconfirmed_source_revoked', painId: receipt.painId, taskId: receipt.taskId } };
    }
    const expected = buildReceiptRef(receipt, identity, nowIso);
    if (rawRef !== undefined && (
      existingRef === undefined || existingRef.schemaVersion !== expected.schemaVersion
      || existingRef.capability !== expected.capability || existingRef.status !== expected.status
      || existingRef.toolCallId !== expected.toolCallId || typeof existingRef.receivedAt !== 'string'
      || !Number.isFinite(Date.parse(existingRef.receivedAt))
    )) {
      return { action: 'report', outcome: { status: 'rejected', reasonCode: 'submit_unconfirmed_receipt_mismatch', painId: receipt.painId, taskId: receipt.taskId } };
    }
    const receivedAt = typeof existingRef?.receivedAt === 'string' ? existingRef.receivedAt : nowIso;
    exactUnconfirmedReceipt = { ...expected, receivedAt };
  }
  if (diagnostic.record.sourceRevocation !== undefined) {
    return { action: 'report', outcome: { status: 'rejected', reasonCode: 'target_evidence_source_revoked', painId: receipt.painId, taskId: receipt.taskId } };
  }
  if (isRecord(existingRecovery) && isBehaviorIdentityRefusalReason(existingRecovery.reasonCode)) {
    // A late receipt cannot erase an original refusal or make the original
    // submission look unrecorded to the host. Keep the exact reason on its
    // task; return the observation-only outcome after execution began.
    return reject(observing ? 'late_receipt_observation_conflict' : existingRecovery.reasonCode);
  }
  const verified = painIngressForTarget?.verifiedHostSession;
  const receiptSubmissionTurn = receipt.sessionAssociation.status === 'verified' ? receipt.sessionAssociation.submissionTurnId : undefined;
  if (hintPresent && !authorized) {
    // A previous bind is neither a permanent grant nor permission to read.
    return { action: 'report', outcome: { status: 'rejected', reasonCode: 'blocked_by_consent', painId: receipt.painId, taskId: receipt.taskId } };
  }
  if (hintPresent && (!isRecord(verified) || verified.status !== 'verified' || verified.sessionId !== identity.sessionId
    || (verified.submissionTurnId !== undefined && identity.submissionTurnId !== undefined
      && verified.submissionTurnId !== identity.submissionTurnId)
    || (verified.submissionTurnId !== undefined && receiptSubmissionTurn !== undefined
      && verified.submissionTurnId !== receiptSubmissionTurn)
    || (verified.toolCallId !== undefined && verified.toolCallId !== identity.toolCallId))) {
    return { action: 'report', outcome: { status: 'rejected', reasonCode: 'identity_conflict', painId: receipt.painId, taskId: receipt.taskId } };
  }
  if (observing) {
    const association = receipt.sessionAssociation;
    // The validated envelope proves BOUND only when the actual root agrees.
    const expectedUnboundCause = hostKind === 'codex' ? 'codex_host_metadata_missing' : 'host_session_claim_empty';
    const associationConflicts = association.status === 'absent' || (association.status === 'verified' && !hintPresent)
      || (association.status === 'unverified' && association.detail !== expectedUnboundCause)
      || (!hintPresent && verified !== undefined)
      || (rawRef !== undefined && (!existingRef || existingRef.toolCallId !== identity.toolCallId
        || existingRef.schemaVersion !== SUBMIT_PAIN_RECEIPT_SCHEMA_VERSION || existingRef.capability !== SUBMIT_PAIN_CAPABILITY_ID
        || existingRef.status !== receipt.status || !Number.isFinite(Date.parse(existingRef.receivedAt))));
    if (submittedWithoutProof) {
      if (associationConflicts) return reject('late_receipt_observation_conflict');
      if (isRecord(existingRecovery) && (existingRecovery.state === 'blocked_by_consent'
        || existingRecovery.state === 'blocked_by_source_material_consent')) return reject('blocked_by_consent');
      // For a report-only outcome, the exact durable root and present
      // associations are sufficient. No transcript, action id or new write.
      if (association.status === 'verified' && association.targetTurnId !== undefined
        && (!isRecord(verified) || verified.targetTurnId !== association.targetTurnId)) {
        return reject('late_receipt_observation_conflict');
      }
      return reject(protectedReason, true);
    }
    // Verified scope so far is Codex PostToolUse's native
    // session_id + turn_id + tool_use_id. No run/generation IDs substitute
    // for a physical submission turn on the other adapters.
    if (hostKind !== 'codex' || identity.submissionTurnId === undefined) {
      return reject('late_receipt_physical_scope_unavailable');
    }
    if (associationConflicts) return reject('late_receipt_observation_conflict');
    const witness = resolveBehaviorTarget(
      painIngressForTarget?.requestedTargetTurnId,
      identity.targetTurnId,
      hintPresent && isRecord(verified) ? verified.targetTurnId : undefined,
    );
    if (witness.status !== 'verified') return reject('late_receipt_observation_conflict');
    return {
      action: 'observe',
      fact: {
        taskId: receipt.taskId, painId: receipt.painId, hostKind,
        sessionId: identity.sessionId, submissionTurnId: identity.submissionTurnId,
        toolCallId: identity.toolCallId, targetTurnId: witness.targetTurnId,
        receiptStatus: receipt.status, observedAt: nowIso,
        observedLeaseGeneration: task.leaseGeneration ?? 0,
        association: association.status === 'verified'
          ? ['verified', association.sessionId, association.submissionTurnId ?? null, association.targetTurnId ?? null]
          : ['unverified', association.detail],
      },
    };
  }
  const prior = resolvePersistedBehaviorTarget(task, receipt.workspaceDir);
  const alreadySealed = prior.status === 'verified' && prior.sealedExcerpts.length > 0;
  // Do not launder an older governed excerpt by folding it into a new seal.
  // Keep that original record untouched; only independent notes can be
  // appended to the newly proven action.
  if (!alreadySealed && Array.isArray(diagnostic.record.evidence) && diagnostic.record.evidence.some(
    (entry: unknown) => isRecord(entry) && typeof entry.sourceRef === 'string' && isGovernanceSourceRef(entry.sourceRef),
  )) {
    return { action: 'report', outcome: { status: 'rejected', reasonCode: 'target_evidence_existing_unverified', painId: receipt.painId, taskId: receipt.taskId } };
  }
  const target = resolveBehaviorTarget(
    painIngressForTarget?.requestedTargetTurnId,
    identity.targetTurnId ?? (prior.status === 'verified' ? prior.targetTurnId : undefined),
    hintPresent && isRecord(verified) ? verified.targetTurnId : undefined,
  );
  const targetTurnId = target.status === 'verified' ? target.targetTurnId : undefined;
  // No historical target, hint or ready state can mint a new witness.
  const submissionTurnId = identity.submissionTurnId
    ?? (isRecord(verified) && typeof verified.submissionTurnId === 'string' ? verified.submissionTurnId : undefined);
  const priorWitness = painIngressForTarget?.targetWitness;
  const needsWitness = prior.status !== 'verified'
    || (exactUnconfirmedReceipt !== undefined && (!isRecord(priorWitness) || priorWitness.version !== 2));
  const attestation = authorized && targetTurnId && (identity.targetTurnId || prior.status === 'verified') && needsWitness
    ? { witness: issueTargetWitness('receipt_adapter', {
      workspaceDir: receipt.workspaceDir, painId: receipt.painId, taskId: receipt.taskId, hostKind,
      sessionId: identity.sessionId, submissionTurnId, toolCallId: identity.toolCallId, targetTurnId,
    }, exactUnconfirmedReceipt), toolCallId: identity.toolCallId, submissionTurnId }
    : undefined;
  const priorNotes = validatePersistedPainEvidence(diagnostic.record.evidence);
  const invalidHistory = (): Evaluation => ({
    action: 'report',
    outcome: { status: 'rejected', reasonCode: 'target_evidence_existing_invalid', painId: receipt.painId, taskId: receipt.taskId },
  });
  const hasOwnerStatement = isRecord(diagnostic.record.anchor) && diagnostic.record.anchor.type === 'owner_expectation';

  const quarantine = (reasonCode: string): Evaluation => {
    const disposition: PainRecoveryDisposition = {
      schemaVersion: PAIN_RECOVERY_DISPOSITION_SCHEMA_VERSION,
      state: 'waiting_for_receipt', reasonCode,
      attemptCount: nextAttemptCount(existingRecovery),
      lastCheckedAt: nowIso,
      ...(existingRef !== undefined ? { receiptRef: existingRef } : {}),
    };
    return {
      action: 'cas_disposition_only',
      expectedJson: diagnostic.text,
      newJson: mergeDisposition(diagnostic, disposition),
      preconditions,
      outcome: {
        status: 'rejected', reasonCode, painId: receipt.painId, taskId: receipt.taskId,
        ...(!hintPresent ? { taskUnbound: true } : {}),
      },
    };
  };
  if (hintPresent && existingHint === identity.sessionId) {
    if (existingRef !== undefined && existingRef.toolCallId !== identity.toolCallId) {
      // Same session but a DIFFERENT physical call claiming the same task:
      // multi-match ambiguity — never a second identity write.
      return { action: 'report', outcome: { status: 'rejected', reasonCode: 'ambiguous_receipt', painId: receipt.painId, taskId: receipt.taskId } };
    }
    if (target.status === 'conflict' || target.status === 'invalid') return quarantine('target_turn_identity_' + target.status);
    // Same physical call replayed (or a prebound task whose _meta already
    // bound this session): identity remains idempotent, but evidence admission
    // is re-evaluated because target evidence may have arrived since binding.
    // A no-change replay still writes nothing.
    if (priorNotes === null) return invalidHistory();
    if (requireTargetTurnIdentity && targetTurnId === undefined && priorNotes.length === 0 && !hasOwnerStatement) {
      return { action: 'report', outcome: { status: 'rejected', reasonCode: 'target_turn_identity_unavailable', painId: receipt.painId, taskId: receipt.taskId } };
    }
    return evaluateAlreadyBoundTargetEvidence({
      attestation,
      originalReceiptRef: identity.targetTurnId === undefined ? undefined : exactUnconfirmedReceipt ?? buildReceiptRef(receipt, identity, nowIso),
      knownTarget: prior.status === 'verified',
      alreadySealed,
      targetBearingReceipt: identity.targetTurnId !== undefined,
      diagnostic,
      priorNotes,
      sessionId: identity.sessionId,
      targetTurnId,
      hostKind,
      readTargetTurnEvidence,
      sourceMaterialAuthorization,
      nowIso,
      preconditions,
      outcome: { status: 'already_bound', painId: receipt.painId, taskId: receipt.taskId },
    });
  }

  if (!authorized) {
    // Persist WHY the task stays unbound (rc-9) — a disposition-only write
    // touches no identity fields and respects every protection above. P2
    // review round: with the authorization OFF, NO receipt identity metadata
    // is persisted either — no receiptRef, no toolCallId.
    const disposition: PainRecoveryDisposition = {
      schemaVersion: PAIN_RECOVERY_DISPOSITION_SCHEMA_VERSION,
      state: 'blocked_by_consent',
      reasonCode: 'minimal_identity_metadata_not_granted',
      attemptCount: nextAttemptCount(existingRecovery),
      lastCheckedAt: nowIso,
    };
    return {
      action: 'cas_disposition_only',
      expectedJson: diagnostic.text,
      newJson: mergeDisposition(diagnostic, disposition),
      preconditions,
      outcome: { status: 'rejected', reasonCode: 'blocked_by_consent', painId: receipt.painId, taskId: receipt.taskId, taskUnbound: true },
    };
  }

  // Unbound + authorized + original task: bind the submission identity.
  if (!isRecord(diagnostic.record.painIngress)) {
    // An original pd_submit_pain task always carries the versioned ingress
    // block; without it this is not that task — fail closed, no mutation.
    return { action: 'report', outcome: { status: 'rejected', reasonCode: 'diagnostic_payload_invalid:pain_ingress_missing', painId: receipt.painId, taskId: receipt.taskId, taskUnbound: true } };
  }
  if (target.status === 'conflict' || target.status === 'invalid') return quarantine('target_turn_identity_' + target.status);
  if (priorNotes === null) return invalidHistory();
  const evidenceCount = priorNotes.length;
  // Legacy strict hosts may require the target before even recording a
  // session. Other hosts may keep the session, but cannot treat it as proof.
  const unresolved = targetTurnId === undefined && evidenceCount === 0 && !hasOwnerStatement;
  if (requireTargetTurnIdentity && unresolved) return quarantine('target_turn_identity_unavailable');
  const evidenceAdmission = resolveTargetEvidenceAdmission({
    sessionId: identity.sessionId,
    targetTurnId,
    submittedEvidenceCount: evidenceCount,
    hasOwnerStatement,
    hostKind,
    readTargetTurnEvidence,
    sourceMaterialAuthorization,
  });
  const disposition: PainRecoveryDisposition = {
    schemaVersion: PAIN_RECOVERY_DISPOSITION_SCHEMA_VERSION,
    state: unresolved ? 'waiting_for_receipt' : evidenceAdmission.status === 'waiting'
      ? 'waiting_for_target_evidence'
      : evidenceAdmission.status === 'blocked'
        ? 'blocked_by_source_material_consent'
        : 'ready_for_diagnosis',
    reasonCode: unresolved ? 'target_turn_identity_unavailable' : evidenceAdmission.status === 'waiting'
      ? evidenceAdmission.reasonCode
      : evidenceAdmission.status === 'blocked'
        ? `target_turn_source_material_${evidenceAdmission.reason}`
        : 'receipt_recovered',
    attemptCount: nextAttemptCount(existingRecovery),
    lastCheckedAt: nowIso,
    receiptRef: exactUnconfirmedReceipt ?? buildReceiptRef(receipt, identity, nowIso),
    ...(!unresolved && (evidenceAdmission.status === 'ready' || evidenceAdmission.status === 'not_required') ? { resolvedAt: nowIso } : {}),
  };
  const painIngress: Record<string, unknown> = { ...diagnostic.record.painIngress };
  const backfillEntries = evidenceAdmission.status === 'ready' && evidenceCount === 0
    ? evidenceAdmission.entries
    : undefined;
  if (backfillEntries !== undefined) {
    // PRI-1296: the real target-turn entries and the count class travel in
    // the SAME diagnostic_json CAS as the identity binding and the ready
    // disposition. No boolean, placeholder or follow-up write can represent
    // evidence completeness.
    painIngress.targetBodyDigest = targetBodyDigest(backfillEntries);
    painIngress.evidenceClass = { status: 'available', entryCount: backfillEntries.length };
  }
  if (attestation) painIngress.targetWitness = attestation.witness;
  painIngress.verifiedHostSession = {
    status: 'verified',
    sessionId: identity.sessionId,
    ...(identity.submissionTurnId === undefined ? {} : { submissionTurnId: identity.submissionTurnId }),
    ...(targetTurnId === undefined ? {} : { targetTurnId }),
  };
  const newRecord = {
    ...diagnostic.record,
    ...(backfillEntries !== undefined ? { evidence: [...backfillEntries] } : {}),
    sessionIdHint: identity.sessionId,
    painIngress,
    recovery: disposition,
  };
  return {
    action: 'cas',
    expectedJson: diagnostic.text,
    newJson: JSON.stringify(newRecord),
    preconditions,
    outcome: { status: 'recovered', painId: receipt.painId, taskId: receipt.taskId, disposition },
  };
}

/** Bounded CAS retry: re-read + re-evaluate on a lost race; a second loss is
 * a persistent concurrent writer and becomes an explicit degraded outcome
 * (never a blind retry and never a second Pain/Task). */
const MAX_CAS_ATTEMPTS = 2;

async function openManager(options: RecoverTaskIdentityFromReceiptOptions): Promise<RuntimeStateManager> {
  if (options.managerFactory !== undefined) return options.managerFactory(options.workspaceDir);
  const manager = new RuntimeStateManager({ workspaceDir: options.workspaceDir, bootstrapIfMissing: false });
  await manager.initialize();
  return manager;
}

/**
 * Attempt receipt-driven identity recovery on the original task. Never
 * throws: every failure is a structured outcome (rc-9).
 */
export async function recoverTaskIdentityFromReceipt(
  options: RecoverTaskIdentityFromReceiptOptions,
): Promise<PainReceiptRecoveryOutcome> {
  const now = options.now ?? (() => new Date());
  // P1-2 gate first — a receipt whose original submission was refused for a
  // safety reason is rejected BEFORE any store is opened or row read; the
  // fallback never re-litigates a fail-closed main-path decision.
  const associationGate = isReceiptSessionAssociationRecoverable(options.receipt.sessionAssociation);
  if (!associationGate.ok) {
    return {
      status: 'rejected',
      reasonCode: associationGate.reasonCode,
      ...(associationGate.detail === undefined ? {} : { detail: associationGate.detail }),
      painId: options.receipt.painId,
      taskId: options.receipt.taskId,
    };
  }
  // P2: event identity fields get the same unified format/sentinel check the
  // trusted `_meta` path applies — a sentinel or malformed id is a rejection,
  // never a bind.
  if (!isUsableHostId(options.identity.sessionId) || !isUsableHostId(options.identity.toolCallId)
    || (options.identity.submissionTurnId !== undefined && !isUsableHostId(options.identity.submissionTurnId))
    || (options.identity.targetTurnId !== undefined && !isUsableHostId(options.identity.targetTurnId))) {
    return { status: 'rejected', reasonCode: 'event_identity_invalid', painId: options.receipt.painId, taskId: options.receipt.taskId };
  }
  const association = options.receipt.sessionAssociation;
  if (options.workspaceDir !== options.receipt.workspaceDir
    || options.receipt.taskId !== createDiagnosticianTaskId(options.receipt.painId)
    || (association.status === 'verified' && (association.sessionId !== options.identity.sessionId
      || (association.submissionTurnId !== undefined && options.identity.submissionTurnId !== undefined
        && association.submissionTurnId !== options.identity.submissionTurnId)
      || (association.targetTurnId !== undefined && options.identity.targetTurnId !== undefined
        && association.targetTurnId !== options.identity.targetTurnId)))) {
    return { status: 'rejected', reasonCode: 'identity_conflict', painId: options.receipt.painId, taskId: options.receipt.taskId };
  }
  let manager: RuntimeStateManager | undefined;
  try {
    manager = await openManager(options);
    const evaluate = (task: TaskRecord, diagnostic: ParsedDiagnosticJson, observationOnly?: boolean) => evaluateRecoveryPass({
      task,
      diagnostic,
      receipt: options.receipt,
      identity: options.identity,
      authorized: options.authorization.minimalMetadataGranted,
      readTargetTurnEvidence: observationOnly ? undefined : options.readTargetTurnEvidence,
      sourceMaterialAuthorization: options.sourceMaterialAuthorization,
      requireTargetTurnIdentity: options.requireTargetTurnIdentity === true,
      observationOnly,
      nowIso: now().toISOString(),
      hostKind: options.hostKind,
    });
    for (let attempt = 1; attempt <= MAX_CAS_ATTEMPTS; attempt += 1) {
      // Confirm an unacknowledged write by exact lookup on this attempt.
      const task = await manager.getTask(options.receipt.taskId);
      if (options.receipt.status === 'submit_unconfirmed' && (task === null || task.inputRef !== options.receipt.painId)) {
        return { status: 'rejected', reasonCode: 'submit_unconfirmed_task_not_found', painId: options.receipt.painId, taskId: options.receipt.taskId };
      }
      if (task === null) {
        return { status: 'rejected', reasonCode: 'task_not_found', painId: options.receipt.painId, taskId: options.receipt.taskId };
      }
      const diagnostic = parseDiagnosticJson(task);
      if (diagnostic === null) {
        return { status: 'rejected', reasonCode: 'diagnostic_payload_invalid', painId: options.receipt.painId, taskId: options.receipt.taskId };
      }
      const evaluation = evaluate(task, diagnostic);
      if (evaluation.action === 'observe') {
        const { painId, taskId } = options.receipt;
        // Not the old lease: the SQLite transaction re-checks the real root
        // then inserts only a metadata observation. No task/run update,
        // scheduler signal, evidence read, model call or authorization mint.
        const written = await manager.recordLatePainReceipt(taskId, (latest) => {
          if (latest === null) return { status: 'rejected', reasonCode: 'task_not_found' };
          const current = parseDiagnosticJson(latest);
          if (current === null) return { status: 'rejected', reasonCode: 'diagnostic_payload_invalid' };
          const checked = evaluate(latest, current, true);
          if (checked.action === 'report' && checked.outcome.status === 'rejected') return checked.outcome;
          if (checked.action !== 'observe') return { status: 'rejected', reasonCode: 'late_receipt_task_state_changed' };
          if (!options.sourceMaterialAuthorization?.isHostSourceMaterialAuthorized(options.hostKind).authorized) {
            return { status: 'rejected', reasonCode: 'late_receipt_source_not_granted' };
          }
          return { status: 'append', fact: checked.fact };
        });
        return written.status === 'rejected'
          ? { ...written, painId, taskId }
          : { status: 'fact_recorded', painId, taskId, inserted: written.inserted };
      }
      if (evaluation.action === 'report') return evaluation.outcome;
      // P1-4: diagnostic_json, task status AND lease columns are asserted in
      // ONE conditional UPDATE — a worker acquiring the lease or finishing
      // the task between read and write defeats this write atomically.
      const updated = await manager.updateTaskIfDiagnosticJsonUnchanged(
        options.receipt.taskId,
        evaluation.expectedJson,
        { diagnosticJson: evaluation.newJson },
        {
          expectedStatus: evaluation.preconditions.expectedStatus,
          expectedLeaseOwner: evaluation.preconditions.expectedLeaseOwner,
          expectedLeaseExpiresAt: evaluation.preconditions.expectedLeaseExpiresAt,
          expectedLeaseGeneration: evaluation.preconditions.expectedLeaseGeneration,
          expectedAttemptCount: evaluation.preconditions.expectedAttemptCount,
        },
      );
      if (updated !== null) return evaluation.outcome;
      // CAS lost a race: loop once with a fresh read. A second loss is a
      // persistent concurrent writer — explicit degraded outcome, never a
      // blind retry.
      if (attempt === MAX_CAS_ATTEMPTS) {
        return { status: 'rejected', reasonCode: 'cas_conflict', painId: options.receipt.painId, taskId: options.receipt.taskId };
      }
    }
    // Unreachable: the loop returns on every path.
    return { status: 'rejected', reasonCode: 'cas_conflict' };
  } catch (error: unknown) {
    // Fixed reason code; the raw exception text (untrusted, possibly carrying
    // paths) rides ONLY as a bounded diagnostic detail, never in the code.
    const message = error instanceof Error ? error.message : String(error);
    return { status: 'rejected', reasonCode: 'recovery_store_error', detail: boundedDetail(message, 120), painId: options.receipt.painId, taskId: options.receipt.taskId };
  } finally {
    if (manager !== undefined) {
      try {
        await manager.close();
      } catch {
        // best-effort close; the outcome above is already authoritative
      }
    }
  }
}
