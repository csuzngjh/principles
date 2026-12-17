/**
 * A historical "verified" session did NOT certify the named behavior turn.
 * Only the two trusted writer callbacks may issue this scoped witness. Never
 * infer it from stored text, a hint, status, _meta or a transcript. The hash
 * detects inconsistent/cross-task copies, NOT a hostile DB administrator;
 * the writer boundary, not hashing, is the trust boundary.
 */
import { createHash } from 'node:crypto';
import { resolveBehaviorTarget } from './host-submission-context.js';
import { isSentinelSessionId, normalizeRequestedTargetTurnId, parsePainIngressV1Payload } from './pain-ingress-payload.js';
import { isGovernanceSourceRef, hostKindFromGovernanceSourceRef, isOwnerManualCorrectionEvidence, type SourceMaterialHostKind } from './source-material-authorization.js';
import type { TaskRecord } from './task-status.js';
import { isBehaviorIdentityRefusalReason, type PainRecoveryReceiptRef } from './pain-admission-disposition.js';

export type TargetWitness = {
  readonly version: 1 | 2;
  readonly source: 'host_adapter' | 'receipt_adapter';
  readonly digest: string;
};
type Scope = {
  workspaceDir: string;
  painId: string;
  taskId: string;
  hostKind: SourceMaterialHostKind;
  sessionId: string;
  submissionTurnId?: string;
  toolCallId: string;
  targetTurnId: string;
};

export function issueTargetWitness(
  source: TargetWitness['source'],
  scope: Scope,
  exactUnconfirmedReceipt?: PainRecoveryReceiptRef,
): TargetWitness {
  // Version 2 is minted only by the trusted receipt writer after an exact
  // original-task lookup. The raw receipt is not rewritten as "submitted".
  const version = exactUnconfirmedReceipt === undefined ? 1 : 2;
  const tuple = [version, source, scope.workspaceDir, scope.painId, scope.taskId, scope.hostKind, scope.sessionId,
    scope.submissionTurnId ?? null, scope.toolCallId, scope.targetTurnId,
    ...(exactUnconfirmedReceipt === undefined ? [] : [
      exactUnconfirmedReceipt.schemaVersion, exactUnconfirmedReceipt.capability,
      exactUnconfirmedReceipt.status, exactUnconfirmedReceipt.toolCallId, exactUnconfirmedReceipt.receivedAt,
    ])];
  return { version, source, digest: createHash('sha256').update(JSON.stringify(tuple)).digest('hex') };
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
export function isBehaviorTargetScopeId(value: unknown): value is string {
  return typeof value === 'string' && value.trim() === value
    && normalizeRequestedTargetTurnId(value).ok && !isSentinelSessionId(value);
}

export function isBehaviorTargetReceiptRef(value: unknown): value is PainRecoveryReceiptRef {
  return record(value) && value.schemaVersion === 'pd.pain-submit-receipt.v1' && value.capability === 'pd_submit_pain'
    && (value.status === 'submitted' || value.status === 'submit_unconfirmed') && isBehaviorTargetScopeId(value.toolCallId)
    && typeof value.receivedAt === 'string' && Number.isFinite(Date.parse(value.receivedAt));
}

// Bind the body captured by the trusted reader, not just its sourceRef.
// A digest is only a consistency check inside the trusted storage boundary.
export function targetBodyDigest(entries: readonly unknown[]): string {
  return createHash('sha256').update(JSON.stringify(entries)).digest('hex');
}

// WorkBuddy uses a record ID, not a behavior turn, in its third field.
// Its exact reader must certify the action; we can check host/session here.
export function matchesTargetRef(
  ref: string,
  target: { readonly hostKind: SourceMaterialHostKind; readonly sessionId: string; readonly targetTurnId: string },
): boolean {
  const { hostKind, sessionId, targetTurnId } = target;
  if (hostKindFromGovernanceSourceRef(ref) !== hostKind) return false;
  const [, refSession, refTurn] = ref.split('|');
  return refSession === sessionId && !!refTurn && (hostKind === 'workbuddy' || refTurn === targetTurnId);
}

interface SealedTargetExcerpt {
  readonly sourceRef: string;
  readonly note: string;
  readonly capturedAt?: string;
}

type TargetResolution =
  | { status: 'not_mcp' }
  | { status: 'unverified'; independentOwner: boolean }
  | { status: 'verified'; hostKind: SourceMaterialHostKind; sessionId: string; targetTurnId: string; sealedExcerpts: readonly SealedTargetExcerpt[] };

type TargetTask = Pick<TaskRecord, 'taskId' | 'inputRef' | 'diagnosticJson'>;

export function resolvePersistedBehaviorTarget(task: TargetTask, workspaceDir: string | undefined): TargetResolution {
  let row: unknown;
  try { row = JSON.parse(task.diagnosticJson ?? 'null'); } catch { row = null; }
  if (!record(row)) return { status: 'not_mcp' }; // malformed task JSON has its own admission guard
  const raw = record(row.painIngress) ? row.painIngress : {};
  const origin = record(raw.origin) ? raw.origin : {};
  const recovery = record(row.recovery) ? row.recovery : {};
  if (row.source !== 'mcp_agent_assisted' && origin.channel !== 'mcp_agent_assisted'
    && !('targetWitness' in raw) && !('receiptRef' in recovery)
    && !(record(raw.verifiedHostSession) && 'targetTurnId' in raw.verifiedHostSession && 'sessionId' in raw.verifiedHostSession)) {
    return { status: 'not_mcp' };
  }

  const { sourcePainId, hostKind } = row;
  const sameScope = workspaceDir !== undefined && workspaceDir.length > 0 && row.workspaceDir === workspaceDir
    && row.source === 'mcp_agent_assisted' && typeof sourcePainId === 'string' && sourcePainId.length > 0
    && task.inputRef === sourcePainId && task.taskId === 'diagnosis_' + sourcePainId;
  // A wholly unbound, authorized report may be diagnosed from its own
  // statement. This is never permission to borrow a single host excerpt.
  const statementOnly = row.sessionIdHint == null && !('verifiedHostSession' in raw)
    && !('targetWitness' in raw) && !('requestedTargetTurnId' in raw)
    && (recovery.state === undefined || recovery.state === 'blocked_by_consent')
    && Array.isArray(row.evidence) && row.evidence.length === 0
    && origin.kind === 'owner_manual' && origin.channel === 'mcp_agent_assisted'
    && row.provenance === 'agent_reported_owner_approved'
    && typeof row.reasonSummary === 'string' && row.reasonSummary.trim() !== '';
  const denied = {
    status: 'unverified' as const,
    independentOwner: sameScope && (statementOnly || isOwnerManualCorrectionEvidence(row.correctionEvidence)
      || (record(row.anchor) && row.anchor.type === 'owner_expectation'
        && typeof row.anchor.ref === 'string' && row.anchor.ref.trim().length > 0)),
  };
  const witness = raw.targetWitness;
  if (!sameScope || (hostKind !== 'codex' && hostKind !== 'workbuddy' && hostKind !== 'openclaw')
    || origin.channel !== 'mcp_agent_assisted' || !record(witness) || (witness.version !== 1 && witness.version !== 2)
    || (witness.source !== 'host_adapter' && witness.source !== 'receipt_adapter')
    || recovery.state === 'waiting_for_receipt' || recovery.state === 'blocked_by_source_material_consent'
    || isBehaviorIdentityRefusalReason(recovery.reasonCode)
    || row.sourceRevocation !== undefined) return denied;

  const parsed = parsePainIngressV1Payload(raw);
  if (!parsed.ok) return denied;
  const session = parsed.payload.verifiedHostSession;
  if (!session || !isBehaviorTargetScopeId(session.sessionId) || row.sessionIdHint !== session.sessionId
    || !isBehaviorTargetScopeId(session.targetTurnId) || (session.submissionTurnId !== undefined && !isBehaviorTargetScopeId(session.submissionTurnId))) return denied;
  const ref = recovery.receiptRef;
  if (ref !== undefined && !isBehaviorTargetReceiptRef(ref)) return denied;
  const exactReceipt = ref?.status === 'submit_unconfirmed' ? ref : undefined;
  if (exactReceipt === undefined ? witness.version !== 1 : witness.version !== 2 || witness.source !== 'receipt_adapter') return denied;
  const call = session.toolCallId ?? ref?.toolCallId;
  if (!isBehaviorTargetScopeId(call) || (ref !== undefined && call !== ref.toolCallId)) return denied;

  const { sessionId, submissionTurnId, targetTurnId } = session;
  const expected = issueTargetWitness(witness.source, {
    workspaceDir, painId: sourcePainId, taskId: task.taskId, hostKind, sessionId, submissionTurnId, toolCallId: call, targetTurnId,
  }, exactReceipt);
  if (expected.digest !== witness.digest
    || resolveBehaviorTarget(parsed.payload.requestedTargetTurnId, targetTurnId).status !== 'verified') return denied;
  const entries = Array.isArray(row.evidence) ? row.evidence : [];
  const governed = entries.some(entry => record(entry) && typeof entry.sourceRef === 'string' && isGovernanceSourceRef(entry.sourceRef));
  if (('targetBodyDigest' in raw || governed) && raw.targetBodyDigest !== targetBodyDigest(entries)) return denied;
  const sealed = new Map<string, SealedTargetExcerpt>();
  for (const entry of entries) {
    if (!record(entry) || typeof entry.sourceRef !== 'string' || !isGovernanceSourceRef(entry.sourceRef)) continue;
    if (!matchesTargetRef(entry.sourceRef, { hostKind, sessionId, targetTurnId })
      || typeof entry.note !== 'string' || !entry.note.trim()) return denied;
    const prior = sealed.get(entry.sourceRef);
    if (prior?.note !== undefined && prior.note !== entry.note) return denied;
    if (!prior) {
      sealed.set(entry.sourceRef, {
        sourceRef: entry.sourceRef, note: entry.note,
        ...(typeof entry.capturedAt === 'string' && Number.isFinite(Date.parse(entry.capturedAt)) ? { capturedAt: entry.capturedAt } : {}),
      });
    }
  }
  return { status: 'verified', hostKind, sessionId, targetTurnId, sealedExcerpts: [...sealed.values()] };
}

export function missingBehaviorProof(task: TargetTask, workspaceDir: string | undefined): boolean {
  const target = resolvePersistedBehaviorTarget(task, workspaceDir);
  return target.status === 'unverified' && !target.independentOwner;
}

/** Ordinary transcript recovery cannot write a task owned by Core's exact
 * receipt/evidence path. Include older records with only a disposition. */
export function usesExactPainEvidenceRecovery(task: TargetTask, workspaceDir: string): boolean {
  if (resolvePersistedBehaviorTarget(task, workspaceDir).status !== 'not_mcp') return true;
  let row: unknown;
  try { row = JSON.parse(task.diagnosticJson ?? 'null'); } catch { return false; }
  if (!record(row) || !record(row.recovery)) return false;
  const { state, reasonCode } = row.recovery;
  return state === 'waiting_for_receipt' || state === 'waiting_for_target_evidence'
    || state === 'ready_for_diagnosis' || state === 'ambiguous_receipt'
    || isBehaviorIdentityRefusalReason(reasonCode);
}
