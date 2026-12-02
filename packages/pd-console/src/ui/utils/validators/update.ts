/**
 * Update status/history, apply/recovery/transaction results and the rule compatibility scan view.
 *
 * One domain slice of the validators barrel: ../validators.ts owns the module's
 * Runtime Contract rules and re-exports everything here, so consumers keep
 * importing from `../validators.js`.
 */

import type {
  CompatibilityScanEvidenceView,
  CompatibilityScanUnscannableView,
  CompatibilityScanViewData,
} from '../../../shared/compatibility-scan-contract.js';
import {
  isBoolean,
  isNonNegativeSafeInteger,
  isNumber,
  isObject,
  isString,
  validateArray,
} from './primitives.js';

// ── Update validators ─────────────────────────────────────────────────────────
// Contract aligned with the ReleaseManager check response.

export interface UpdateStatusData {
  currentVersion: string;
  latestVersion: string;
  hasUpdate: boolean;
  /** PRI-848 (SPEC §12.1): explicit state; optional while servers older than the state contract are possible. */
  state?: 'up_to_date' | 'update_available' | 'update_blocked' | 'check_failed';
  error?: string;
  /** Owner-facing explanation carried by blocked checks (policy refusal message). */
  message?: string;
  /** PRI-738 legacy-updater retirement: why a check degraded / what to do next. */
  reason?: string;
  nextAction?: string;
  /** PR-C: present on governed checks — the reported currentVersion comes from the active release identity. */
  versionSource?: 'active-release';
}

const UPDATE_STATES = ['up_to_date', 'update_available', 'update_blocked', 'check_failed'] as const;

export function validateUpdateStatus(v: unknown): UpdateStatusData | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'currentVersion') || !isString(v.currentVersion)) return null;
  if (!Object.hasOwn(v, 'latestVersion') || !isString(v.latestVersion)) return null;
  if (!Object.hasOwn(v, 'hasUpdate') || !isBoolean(v.hasUpdate)) return null;
  const result: UpdateStatusData = {
    currentVersion: v.currentVersion,
    latestVersion: v.latestVersion,
    hasUpdate: v.hasUpdate,
  };
  if (Object.hasOwn(v, 'state') && isString(v.state) && (UPDATE_STATES as readonly string[]).includes(v.state)) {
    result.state = v.state as UpdateStatusData['state'];
  }
  if (Object.hasOwn(v, 'error') && isString(v.error)) {
    result.error = v.error;
  }
  if (Object.hasOwn(v, 'message') && isString(v.message)) result.message = v.message;
  if (Object.hasOwn(v, 'reason') && isString(v.reason)) result.reason = v.reason;
  if (Object.hasOwn(v, 'nextAction') && isString(v.nextAction)) result.nextAction = v.nextAction;
  if (Object.hasOwn(v, 'versionSource') && v.versionSource === 'active-release') {
    result.versionSource = v.versionSource;
  }
  return result;
}

export interface UpdateHistoryEntryData {
  id: string;
  timestamp: string;
  fromVersion: string;
  toVersion: string;
  success: boolean;
  kind: UpdateHistoryKind;
  backupPath?: string;
  reason?: string;
  nextAction?: string;
}

export const UPDATE_HISTORY_KINDS = [
  'update',
  'reinstall',
  'legacy_migration',
  'rollback',
  'refusal',
  'failure',
  'recovery',
  'unknown',
] as const;

export type UpdateHistoryKind = (typeof UPDATE_HISTORY_KINDS)[number];

function isUpdateHistoryKind(value: unknown): value is UpdateHistoryKind {
  return typeof value === 'string' && (UPDATE_HISTORY_KINDS as readonly string[]).includes(value);
}

export function validateUpdateHistoryEntry(v: unknown): UpdateHistoryEntryData | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'id') || !isString(v.id)) return null;
  if (!Object.hasOwn(v, 'timestamp') || !isString(v.timestamp)) return null;
  if (!Object.hasOwn(v, 'fromVersion') || !isString(v.fromVersion)) return null;
  if (!Object.hasOwn(v, 'toVersion') || !isString(v.toVersion)) return null;
  if (!Object.hasOwn(v, 'success') || !isBoolean(v.success)) return null;
  if (!Object.hasOwn(v, 'kind') || !isUpdateHistoryKind(v.kind)) return null;
  const entry: UpdateHistoryEntryData = {
    id: v.id,
    timestamp: v.timestamp,
    fromVersion: v.fromVersion,
    toVersion: v.toVersion,
    success: v.success,
    kind: v.kind,
  };
  if (Object.hasOwn(v, 'backupPath') && isString(v.backupPath)) {
    entry.backupPath = v.backupPath;
  }
  if (Object.hasOwn(v, 'reason') && isString(v.reason)) {
    entry.reason = v.reason;
  }
  if (Object.hasOwn(v, 'nextAction') && isString(v.nextAction)) {
    entry.nextAction = v.nextAction;
  }
  return entry;
}

export interface UpdateHistoryData {
  updates: UpdateHistoryEntryData[];
}

export function validateUpdateHistory(v: unknown): UpdateHistoryData | null {
  // Backend returns a bare array; wrap it into { updates: [...] }.
  if (Array.isArray(v)) {
    const updates = validateArray(v, validateUpdateHistoryEntry);
    if (updates === null) return null;
    return { updates };
  }
  // Also accept { updates: [...] } shape for forward-compat.
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'updates') || !Array.isArray(v.updates)) return null;
  const updates = validateArray(v.updates, validateUpdateHistoryEntry);
  if (updates === null) return null;
  return { updates };
}

export interface UpdateHistoryPruneResultData {
  removed: number;
  remaining: number;
  backupPath?: string;
  prunedTransactionIds: string[];
}

export function validateUpdateHistoryPruneResult(v: unknown): UpdateHistoryPruneResultData | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'removed') || !isNumber(v.removed)) return null;
  if (!Object.hasOwn(v, 'remaining') || !isNumber(v.remaining)) return null;
  // rc-3: the server always sends the ledger ids (even when empty) — a
  // missing or malformed array fails loud instead of degrading silently.
  if (!Object.hasOwn(v, 'prunedTransactionIds') || !Array.isArray(v.prunedTransactionIds)) return null;
  if (!v.prunedTransactionIds.every((id) => isString(id) && id.length > 0)) return null;
  const result: UpdateHistoryPruneResultData = {
    removed: v.removed,
    remaining: v.remaining,
    prunedTransactionIds: v.prunedTransactionIds,
  };
  if (Object.hasOwn(v, 'backupPath') && isString(v.backupPath)) {
    result.backupPath = v.backupPath;
  }
  return result;
}

// ── Apply Update Result ──────────────────────────────────────────────────────

export interface ApplyUpdateResultData {
  success: boolean;
  message: string;
  /** PRI-848 (SPEC §12.1): a policy refusal is a structured non-success, never a success-shaped "no update applied". */
  refusal?: boolean;
  /** PRI-848: explicit result state. `update_in_progress` = the detached
   * executor accepted the transaction; poll the transaction endpoint until it
   * reaches a terminal phase. */
  state?: 'update_blocked' | 'awaiting_restart' | 'update_in_progress';
  /** PRI-848: queryable transaction id of the confirmed update (SPEC §12.1 continuation contract). */
  transactionId?: string;
  updatedFiles?: string[];
  backupPath?: string;
  newVersion?: string;
  /** True when the update only covered the OpenClaw plugin (Codex adapter not updated). */
  partialUpdate?: boolean;
  /** True when a console restart is needed to load the new code (full update). */
  requiresRestart?: boolean;
  /** Structured error reason (e.g. 'file_locked' for EPERM). */
  reason?: string;
  /** Suggested next action when the update fails. */
  nextAction?: string;
  /** Present when the OpenClaw gateway could not be stopped/restarted around the update (PRI-723). */
  gatewayNotice?: string;
  /**
   * The console process that accepted the transaction. The page keeps it as
   * its baseline for the release handover: the first transaction answer it
   * can read may already come from the successor.
   */
  serverPid?: number;
}

/** A process id as this file accepts one: a positive safe integer (the console's `serverPid`). */
export function isProcessId(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

export function validateApplyUpdateResult(v: unknown): ApplyUpdateResultData | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'success') || typeof v.success !== 'boolean') return null;
  if (!Object.hasOwn(v, 'message') || !isString(v.message)) return null;
  const result: ApplyUpdateResultData = {
    success: v.success,
    message: v.message,
  };
  if (Object.hasOwn(v, 'refusal') && typeof v.refusal === 'boolean') {
    result.refusal = v.refusal;
  }
  if (Object.hasOwn(v, 'state') && isString(v.state)
    && (v.state === 'update_blocked' || v.state === 'awaiting_restart' || v.state === 'update_in_progress')) {
    result.state = v.state;
  }
  if (Object.hasOwn(v, 'transactionId') && isString(v.transactionId)) {
    result.transactionId = v.transactionId;
  }
  if (isProcessId(v.serverPid)) {
    result.serverPid = v.serverPid;
  }
  if (Object.hasOwn(v, 'updatedFiles') && Array.isArray(v.updatedFiles)) {
    result.updatedFiles = v.updatedFiles.filter((f: unknown): f is string => typeof f === 'string');
  }
  if (Object.hasOwn(v, 'backupPath') && isString(v.backupPath)) {
    result.backupPath = v.backupPath;
  }
  if (Object.hasOwn(v, 'newVersion') && isString(v.newVersion)) {
    result.newVersion = v.newVersion;
  }
  if (Object.hasOwn(v, 'partialUpdate') && typeof v.partialUpdate === 'boolean') {
    result.partialUpdate = v.partialUpdate;
  }
  if (Object.hasOwn(v, 'requiresRestart') && typeof v.requiresRestart === 'boolean') {
    result.requiresRestart = v.requiresRestart;
  }
  if (Object.hasOwn(v, 'reason') && isString(v.reason)) {
    result.reason = v.reason;
  }
  if (Object.hasOwn(v, 'nextAction') && isString(v.nextAction)) {
    result.nextAction = v.nextAction;
  }
  if (Object.hasOwn(v, 'gatewayNotice') && isString(v.gatewayNotice)) {
    result.gatewayNotice = v.gatewayNotice;
  }
  return result;
}

// ── Update recovery / transaction validators (PRI-848, SPEC §12.1) ──────────

export interface UpdateRecoveryItem {
  transactionId: string;
  lastState: string | null;
  lastAt: string | null;
  productVersion: string | null;
  tornTailDetected: boolean;
}

export interface UpdateRecoverySuperseded {
  transactionId: string;
  reason: string;
}

export interface UpdateRecoveryData {
  needsRecovery: boolean;
  unfinished: UpdateRecoveryItem[];
  broken: { transactionId: string; reason: string }[];
  /**
   * PRI-896: non-terminal journals the live release has already superseded.
   * Reported separately (rc-9: never a silent drop) but never hold the alarm.
   */
  superseded: UpdateRecoverySuperseded[];
  /**
   * PRI-1069/1070 (G1 P0-4): terminal `failed` transactions whose detail
   * carries a restore-inconsistency marker — the physical install is NOT what
   * the terminal state implies. They stay alarmed until a later completed
   * install records their recovery.
   */
  recoveryRequired: { transactionId: string; reason: string }[];
  /**
   * rc-9 (PRI-896/CR-2): active.json could not be read, so recovery had no
   * live-release evidence and every non-terminal journal is conservatively an
   * alarm. When true the alarm is retained for lack of a readable active
   * record — repair active.json rather than the journals.
   */
  activeRecordUnreadable?: boolean;
  nextAction?: string;
}

export function validateUpdateRecovery(v: unknown): UpdateRecoveryData | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'needsRecovery') || typeof v.needsRecovery !== 'boolean') return null;
  const unfinished: UpdateRecoveryItem[] = [];
  if (Object.hasOwn(v, 'unfinished') && Array.isArray(v.unfinished)) {
    for (const item of v.unfinished) {
      if (!isObject(item) || !Object.hasOwn(item, 'transactionId') || !isString(item.transactionId)) continue;
      unfinished.push({
        transactionId: item.transactionId,
        lastState: Object.hasOwn(item, 'lastState') && isString(item.lastState) ? item.lastState : null,
        lastAt: Object.hasOwn(item, 'lastAt') && isString(item.lastAt) ? item.lastAt : null,
        productVersion: Object.hasOwn(item, 'productVersion') && isString(item.productVersion) ? item.productVersion : null,
        tornTailDetected: Object.hasOwn(item, 'tornTailDetected') && typeof item.tornTailDetected === 'boolean' ? item.tornTailDetected : false,
      });
    }
  }
  const broken: { transactionId: string; reason: string }[] = [];
  if (Object.hasOwn(v, 'broken') && Array.isArray(v.broken)) {
    for (const item of v.broken) {
      if (!isObject(item) || !Object.hasOwn(item, 'transactionId') || !isString(item.transactionId)) continue;
      if (!Object.hasOwn(item, 'reason') || !isString(item.reason)) continue;
      broken.push({ transactionId: item.transactionId, reason: item.reason });
    }
  }
  const superseded: UpdateRecoverySuperseded[] = [];
  if (Object.hasOwn(v, 'superseded') && Array.isArray(v.superseded)) {
    for (const item of v.superseded) {
      if (!isObject(item) || !Object.hasOwn(item, 'transactionId') || !isString(item.transactionId)) continue;
      if (!Object.hasOwn(item, 'reason') || !isString(item.reason)) continue;
      superseded.push({ transactionId: item.transactionId, reason: item.reason });
    }
  }
  const recoveryRequired: { transactionId: string; reason: string }[] = [];
  if (Object.hasOwn(v, 'recoveryRequired') && Array.isArray(v.recoveryRequired)) {
    for (const item of v.recoveryRequired) {
      if (!isObject(item) || !Object.hasOwn(item, 'transactionId') || !isString(item.transactionId)) continue;
      if (!Object.hasOwn(item, 'reason') || !isString(item.reason)) continue;
      recoveryRequired.push({ transactionId: item.transactionId, reason: item.reason });
    }
  }
  const result: UpdateRecoveryData = { needsRecovery: v.needsRecovery, unfinished, broken, superseded, recoveryRequired };
  if (Object.hasOwn(v, 'activeRecordUnreadable') && typeof v.activeRecordUnreadable === 'boolean') {
    result.activeRecordUnreadable = v.activeRecordUnreadable;
  }
  if (Object.hasOwn(v, 'nextAction') && isString(v.nextAction)) result.nextAction = v.nextAction;
  return result;
}

// ── Update transaction validators (PRI-848/853, SPEC §12.1) ─────────────────

/** How far along its current stage an update is. Observational: absent whenever it is unknown. */
export interface UpdateTransactionProgress {
  /** When the installer last reported (ISO-8601). */
  at: string;
  /** What the installer is doing, in its own words. */
  step?: string;
  /** The installer's weighted completion, 0–100. */
  percent?: number;
  bytesReceived?: number;
  bytesTotal?: number;
}

/**
 * Who switches the answering console to the new release once an update has
 * activated it: the console itself, the Companion that launched it, or nobody
 * (a restart by hand). Mirrors the server's `ReleaseHandoverOwner`.
 */
export type UpdateHandoverOwner = 'console' | 'companion' | 'manual';

function isUpdateHandoverOwner(value: unknown): value is UpdateHandoverOwner {
  return value === 'console' || value === 'companion' || value === 'manual';
}

export interface UpdateTransactionData {
  transactionId: string;
  exists: boolean;
  lastState: string | null;
  terminal: boolean;
  tornTailDetected?: boolean;
  startedAt?: string | null;
  lastAt?: string | null;
  productVersion?: string | null;
  reason?: string;
  /**
   * The Console process that answered. It changes when a release handover
   * replaces the process under the page — how the page tells that the new
   * version is the one now serving.
   */
  serverPid?: number;
  /** Absent from an older server; the page then assumes nothing switches on its own. */
  handover?: UpdateHandoverOwner;
  /** Null when nothing is known (an older executor, or a finished transaction). */
  progress?: UpdateTransactionProgress | null;
}

function validateUpdateTransactionProgress(v: unknown): UpdateTransactionProgress | null {
  if (!isObject(v) || !isString(v.at)) return null;
  const progress: UpdateTransactionProgress = { at: v.at };
  if (isString(v.step) && v.step.length > 0) progress.step = v.step;
  if (typeof v.percent === 'number' && Number.isFinite(v.percent) && v.percent >= 0 && v.percent <= 100) {
    progress.percent = v.percent;
  }
  // Bytes only mean something as a pair that adds up (rc-4); anything else is "unknown".
  if (isNonNegativeSafeInteger(v.bytesReceived) && isNonNegativeSafeInteger(v.bytesTotal)
    && v.bytesTotal > 0 && v.bytesReceived <= v.bytesTotal) {
    progress.bytesReceived = v.bytesReceived;
    progress.bytesTotal = v.bytesTotal;
  }
  return progress;
}

export function validateUpdateTransaction(v: unknown): UpdateTransactionData | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'transactionId') || !isString(v.transactionId)) return null;
  if (!Object.hasOwn(v, 'exists') || typeof v.exists !== 'boolean') return null;
  const result: UpdateTransactionData = {
    transactionId: v.transactionId,
    exists: v.exists,
    lastState: Object.hasOwn(v, 'lastState') && isString(v.lastState) ? v.lastState : null,
    terminal: Object.hasOwn(v, 'terminal') && typeof v.terminal === 'boolean' ? v.terminal : false,
    tornTailDetected: Object.hasOwn(v, 'tornTailDetected') && typeof v.tornTailDetected === 'boolean' ? v.tornTailDetected : false,
    startedAt: Object.hasOwn(v, 'startedAt') && isString(v.startedAt) ? v.startedAt : null,
    lastAt: Object.hasOwn(v, 'lastAt') && isString(v.lastAt) ? v.lastAt : null,
    productVersion: Object.hasOwn(v, 'productVersion') && isString(v.productVersion) ? v.productVersion : null,
    reason: Object.hasOwn(v, 'reason') && isString(v.reason) ? v.reason : undefined,
    serverPid: isProcessId(v.serverPid) ? v.serverPid : undefined,
    // An unknown value is "not said" — never a mode the page would wait on.
    handover: isUpdateHandoverOwner(v.handover) ? v.handover : undefined,
    progress: Object.hasOwn(v, 'progress') && v.progress !== null ? validateUpdateTransactionProgress(v.progress) : null,
  };
  return result;
}

// ── 5B-F: rule compatibility scan view (read-only endpoint) ─────────────────

const COMPATIBILITY_SCAN_STATUSES = new Set<string>([
  'clean',
  'incomplete',
  'legacy_dependency',
  'no_state_db',
  'scan_failed',
]);

export function validateCompatibilityScanView(v: unknown): CompatibilityScanViewData | null {
  if (!isObject(v)) return null;
  const { status } = v;
  if (!isString(status) || !COMPATIBILITY_SCAN_STATUSES.has(status)) return null;
  const { scannedActivations } = v;
  const { findingsTotal } = v;
  if (!isNumber(scannedActivations) || !Number.isInteger(scannedActivations) || scannedActivations < 0) return null;
  if (!isNumber(findingsTotal) || !Number.isInteger(findingsTotal) || findingsTotal < 0) return null;
  if (!Object.hasOwn(v, 'unscannable') || !Array.isArray(v.unscannable)) return null;
  const unscannable: CompatibilityScanUnscannableView[] = [];
  for (const entry of v.unscannable) {
    if (!isObject(entry)) return null;
    const { reason } = entry;
    const { count } = entry;
    if (!isString(reason) || reason.length === 0) return null;
    if (!isNumber(count) || !Number.isInteger(count) || count <= 0) return null;
    if (!Object.hasOwn(entry, 'sampleActivationIds') || !Array.isArray(entry.sampleActivationIds)) return null;
    if (!entry.sampleActivationIds.every((id: unknown) => isString(id))) return null;
    unscannable.push({ reason, count, sampleActivationIds: [...entry.sampleActivationIds] as string[] });
  }
  const view: CompatibilityScanViewData = {
    status: status as CompatibilityScanViewData['status'],
    scannedActivations,
    unscannable,
    findingsTotal,
  };
  if (Object.hasOwn(v, 'reason') && isString(v.reason)) view.reason = v.reason;
  if (Object.hasOwn(v, 'nextAction') && isString(v.nextAction)) view.nextAction = v.nextAction;
  // PRI-1326 evidence block: optional for pre-upgrade servers; when present it
  // must be well-formed or the whole view is rejected (fail closed, rc-1/rc-3).
  if (Object.hasOwn(v, 'evidence')) {
    const rawEvidence = v.evidence;
    if (!isObject(rawEvidence)) return null;
    const { status: evidenceStatus } = rawEvidence;
    if (!isString(evidenceStatus)
      || !(evidenceStatus === 'clean' || evidenceStatus === 'evidence_incompatible' || evidenceStatus === 'incomplete')) return null;
    const { scannedArtifacts: evidenceScannedArtifacts } = rawEvidence;
    const { findingsTotal: evidenceFindingsTotal } = rawEvidence;
    const { unverifiedCount } = rawEvidence;
    if (!isNumber(evidenceScannedArtifacts) || !Number.isInteger(evidenceScannedArtifacts) || evidenceScannedArtifacts < 0) return null;
    if (!isNumber(evidenceFindingsTotal) || !Number.isInteger(evidenceFindingsTotal) || evidenceFindingsTotal < 0) return null;
    if (!isNumber(unverifiedCount) || !Number.isInteger(unverifiedCount) || unverifiedCount < 0) return null;
    const { byClass } = rawEvidence;
    if (!isObject(byClass)) return null;
    const classCounts: Record<string, number> = {};
    for (const key of Object.keys(byClass)) {
      const count = byClass[key];
      if (!isNumber(count) || !Number.isInteger(count) || count <= 0) return null;
      classCounts[key] = count;
    }
    const { activeArtifactIds } = rawEvidence;
    if (!Object.hasOwn(rawEvidence, 'activeArtifactIds') || !Array.isArray(activeArtifactIds)) return null;
    if (!activeArtifactIds.every((id: unknown) => isString(id))) return null;
    const evidence: CompatibilityScanEvidenceView = {
      status: evidenceStatus,
      scannedArtifacts: evidenceScannedArtifacts,
      findingsTotal: evidenceFindingsTotal,
      byClass: classCounts,
      activeArtifactIds: [...activeArtifactIds] as string[],
      unverifiedCount,
    };
    if (Object.hasOwn(rawEvidence, 'nextAction') && isString(rawEvidence.nextAction)) evidence.nextAction = rawEvidence.nextAction;
    view.evidence = evidence;
  }
  return view;
}
