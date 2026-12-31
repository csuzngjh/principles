/**
 * Adaptive Activation settings view (append-only v1).
 *
 * One domain slice of the validators barrel: ../validators.ts owns the module's
 * Runtime Contract rules and re-exports everything here, so consumers keep
 * importing from `../validators.js`.
 */

import { isBoolean, isNonNegativeSafeInteger, isObject, isString } from './primitives.js';

// ── Adaptive Activation settings (Codex desktop, append-only v1) ─────────────

export type AdaptiveCandidateEmptyStateData =
  | 'ok'
  | 'zero'
  | 'prompt_disabled'
  | 'db_missing'
  | 'read_failed';

const ADAPTIVE_EMPTY_STATES: ReadonlySet<string> = new Set([
  'ok', 'zero', 'prompt_disabled', 'db_missing', 'read_failed',
]);

export type AdaptiveEvidenceStatusData = 'observed' | 'not_observed' | 'unknown';

const ADAPTIVE_EVIDENCE_STATUSES: ReadonlySet<string> = new Set([
  'observed', 'not_observed', 'unknown',
]);

export type AdaptiveEvidenceReasonData =
  | 'observed'
  | 'observed_partial'
  | 'no_adaptive_fact'
  | 'logs_unreadable'
  | 'records_unreadable';

const ADAPTIVE_EVIDENCE_REASONS: ReadonlySet<string> = new Set([
  'observed', 'observed_partial', 'no_adaptive_fact', 'logs_unreadable', 'records_unreadable',
]);

export interface AdaptiveEvidenceData {
  status: AdaptiveEvidenceStatusData;
  reason: AdaptiveEvidenceReasonData;
  parseFailures: number;
  logFilesRead: number;
}

export interface AdaptiveInjectionRecordData {
  ts: string | null;
  runId: string | null;
  sessionId: string;
  resultCode: string;
  scored: boolean;
  appendedActivationId: string | null;
  activationIds: string[];
}

export type AdaptiveActivationHostData = 'codex' | 'workbuddy' | 'openclaw';

export interface AdaptiveActivationViewData {
  sharedModelState?: 'selected' | 'unselected' | 'invalid';
  workspaceDir: string;
  /**
   * PRI-1127: the selected host's real switch state. OPTIONAL on the wire so
   * an older Console response (Codex-only) still validates; the UI falls back
   * to `codex` when it is absent. Never a second truth.
   */
  host?: {
    kind: AdaptiveActivationHostData;
    integrationEnabled?: boolean;
    flag: string;
    enabled: boolean;
    serviceConfigured: boolean;
    saved: boolean;
  };
  codex: { enabled: boolean; serviceConfigured: boolean; saved: boolean; timing: 'sync' | 'background' };
  service: {
    presetId: string;
    endpoint: string;
    model: string;
    provider: string | null;
    responseModels: string[];
    apiKeyEnv: string;
    credentialSeenInConsoleProcess: boolean;
  };
  replaceableActivationIds: string[];
  appendOnlyEligible: boolean;
  otherHostAaEnabled: ('openclaw' | 'codex' | 'workbuddy')[];
  candidates: {
    validCount: number;
    blockingWarnings: string[];
    aborted: boolean;
    emptyState: AdaptiveCandidateEmptyStateData;
  };
  lastRecord: AdaptiveInjectionRecordData | null;
  /** PRI-1127 result fields; optional for older responses, derived when absent. */
  lastRound?: {
    runId: string | null;
    appendedActivationId: string | null;
    appendedPrincipleText?: string | null;
    activationIds: string[];
    independentRequestSent: boolean;
    matchedBy: readonly ['workspace', 'host', 'turn'];
  } | null;
  evidence: AdaptiveEvidenceData;
  sendPrincipleContext?: boolean;
  autoDiscovered?: {
    endpoint: string;
    model: string;
    apiKeyEnv: string;
  } | null;
  availablePresets?: {
    id: string;
    label: string;
    catalogProvider: string | null;
    model: string;
    endpoint: string;
    apiKeyEnv: string;
    credentialReady: boolean;
  }[];
}

function isNullableString(v: unknown): v is string | null {
  return v === null || isString(v);
}

function validateAdaptiveRecord(v: unknown): AdaptiveInjectionRecordData | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'ts') || !isNullableString(v.ts)) return null;
  if (!Object.hasOwn(v, 'runId') || !isNullableString(v.runId)) return null;
  if (!Object.hasOwn(v, 'sessionId') || !isString(v.sessionId)) return null;
  if (!Object.hasOwn(v, 'resultCode') || !isString(v.resultCode)) return null;
  if (!Object.hasOwn(v, 'scored') || !isBoolean(v.scored)) return null;
  if (!Object.hasOwn(v, 'appendedActivationId') || !isNullableString(v.appendedActivationId)) return null;
  if (!Object.hasOwn(v, 'activationIds') || !Array.isArray(v.activationIds)) return null;
  if (!v.activationIds.every(isString)) return null;
  return {
    ts: v.ts,
    runId: v.runId,
    sessionId: v.sessionId,
    resultCode: v.resultCode,
    scored: v.scored,
    appendedActivationId: v.appendedActivationId,
    activationIds: v.activationIds,
  };
}

function stringArray(v: unknown): string[] | null {
  if (!Array.isArray(v) || !v.every(isString)) return null;
  return v;
}

export function validateAdaptiveActivationView(v: unknown): AdaptiveActivationViewData | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'workspaceDir') || !isString(v.workspaceDir)) return null;

  if (!Object.hasOwn(v, 'codex') || !isObject(v.codex)) return null;
  const { codex } = v;
  if (!isBoolean(codex.enabled) || !isBoolean(codex.serviceConfigured) || !isBoolean(codex.saved)) return null;
  if (codex.timing !== 'sync' && codex.timing !== 'background') return null;

  if (!Object.hasOwn(v, 'service') || !isObject(v.service)) return null;
  const {service} = v;
  if (!isString(service.presetId) || !isString(service.endpoint) || !isString(service.model)) return null;
  if (!isNullableString(service.provider) || !isString(service.apiKeyEnv)) return null;
  if (!isBoolean(service.credentialSeenInConsoleProcess)) return null;
  const responseModels = stringArray(service.responseModels);
  if (responseModels === null) return null;

  if (!Object.hasOwn(v, 'replaceableActivationIds')) return null;
  const replaceableActivationIds = stringArray(v.replaceableActivationIds);
  if (replaceableActivationIds === null) return null;
  if (!Object.hasOwn(v, 'appendOnlyEligible') || !isBoolean(v.appendOnlyEligible)) return null;

  if (!Object.hasOwn(v, 'otherHostAaEnabled') || !Array.isArray(v.otherHostAaEnabled)) return null;
  const otherHostAaEnabled: ('openclaw' | 'codex' | 'workbuddy')[] = [];
  for (const entry of v.otherHostAaEnabled) {
    if (entry !== 'openclaw' && entry !== 'codex' && entry !== 'workbuddy') return null;
    otherHostAaEnabled.push(entry);
  }

  if (!Object.hasOwn(v, 'candidates') || !isObject(v.candidates)) return null;
  const {candidates} = v;
  if (!isNonNegativeSafeInteger(candidates.validCount) || !isBoolean(candidates.aborted)) return null;
  if (!Object.hasOwn(candidates, 'blockingWarnings')) return null;
  const blockingWarnings = stringArray(candidates.blockingWarnings);
  if (blockingWarnings === null) return null;
  if (!isString(candidates.emptyState) || !ADAPTIVE_EMPTY_STATES.has(candidates.emptyState)) return null;

  if (!Object.hasOwn(v, 'lastRecord')) return null;
  const lastRecord = v.lastRecord === null ? null : validateAdaptiveRecord(v.lastRecord);
  if (v.lastRecord !== null && lastRecord === null) return null;

  // Evidence tri-state is REQUIRED and closed. A payload that only carries a
  // record (or only its absence) is rejected: UNKNOWN must never be inferred
  // as NOT_OBSERVED by a missing field.
  if (!Object.hasOwn(v, 'evidence') || !isObject(v.evidence)) return null;
  const {evidence} = v;
  if (!isString(evidence.status) || !ADAPTIVE_EVIDENCE_STATUSES.has(evidence.status)) return null;
  if (!isString(evidence.reason) || !ADAPTIVE_EVIDENCE_REASONS.has(evidence.reason)) return null;
  if (!isNonNegativeSafeInteger(evidence.parseFailures)) return null;
  if (!isNonNegativeSafeInteger(evidence.logFilesRead)) return null;

  // PRI-1127: host scope is optional on the wire (older Codex-only responses),
  // but when present it must be a closed, fully typed fact.
  let host: AdaptiveActivationViewData['host'];
  if (Object.hasOwn(v, 'host') && v.host !== null && v.host !== undefined) {
    if (!isObject(v.host)) return null;
    const h = v.host;
    if ((h.kind !== 'codex' && h.kind !== 'workbuddy' && h.kind !== 'openclaw') || !isString(h.flag)
      || !isBoolean(h.enabled) || !isBoolean(h.serviceConfigured) || !isBoolean(h.saved)) return null;
    if (h.integrationEnabled !== undefined && !isBoolean(h.integrationEnabled)) return null;
    host = {
      kind: h.kind, flag: h.flag, enabled: h.enabled, serviceConfigured: h.serviceConfigured, saved: h.saved,
      ...(h.integrationEnabled !== undefined ? { integrationEnabled: h.integrationEnabled } : {}),
    };
  } else {
    // Derived ONLY from the existing Codex fact — never invented.
    host = {
      kind: 'codex', flag: 'host.codex.adaptive_activation',
      enabled: codex.enabled, serviceConfigured: codex.serviceConfigured, saved: codex.saved,
    };
  }

  // Result fields are always derived from the SAME validated record. An older
  // response without `lastRound` gets the identical derivation; a present one
  // is type-checked but `matchedBy` is a fixed contract, never trusted.
  let lastRound: AdaptiveActivationViewData['lastRound'] = null;
  if (lastRecord !== null) {
    lastRound = {
      runId: lastRecord.runId,
      appendedActivationId: lastRecord.appendedActivationId,
      activationIds: [...lastRecord.activationIds],
      independentRequestSent: lastRecord.scored,
      matchedBy: ['workspace', 'host', 'turn'] as const,
    };
  }
  if (Object.hasOwn(v, 'lastRound') && v.lastRound !== null && v.lastRound !== undefined) {
    // A same-turn result cannot exist without the injection record it was
    // derived from. Accepting it would let a payload claim an append that no
    // record backs (rc-1: derived facts stay derived).
    if (lastRecord === null) return null;
    if (!isObject(v.lastRound)) return null;
    const r = v.lastRound;
    if (!isNullableString(r.runId) || !isNullableString(r.appendedActivationId)
      || !isBoolean(r.independentRequestSent) || !Array.isArray(r.activationIds)
      || !r.activationIds.every(isString)) return null;
    if (r.runId !== lastRecord.runId || r.appendedActivationId !== lastRecord.appendedActivationId
      || r.independentRequestSent !== lastRecord.scored
      || r.activationIds.length !== lastRecord.activationIds.length
      || r.activationIds.some((id, index) => id !== lastRecord.activationIds[index])) return null;
    if (Object.hasOwn(r, 'appendedPrincipleText') && r.appendedPrincipleText !== undefined && !isNullableString(r.appendedPrincipleText)) return null;
    if (typeof r.appendedPrincipleText === 'string' && lastRound !== null) {
      lastRound = { ...lastRound, appendedPrincipleText: r.appendedPrincipleText };
    }
  }

  let sendPrincipleContext: boolean | undefined;
  if (Object.hasOwn(v, 'sendPrincipleContext') && v.sendPrincipleContext !== undefined) {
    if (!isBoolean(v.sendPrincipleContext)) return null;
    ({ sendPrincipleContext } = v);
  }

  let autoDiscovered: AdaptiveActivationViewData['autoDiscovered'];
  if (Object.hasOwn(v, 'autoDiscovered') && v.autoDiscovered !== undefined) {
    if (v.autoDiscovered === null) {
      autoDiscovered = null;
    } else if (isObject(v.autoDiscovered)
      && isString(v.autoDiscovered.endpoint)
      && isString(v.autoDiscovered.model)
      && isString(v.autoDiscovered.apiKeyEnv)) {
      autoDiscovered = {
        endpoint: v.autoDiscovered.endpoint,
        model: v.autoDiscovered.model,
        apiKeyEnv: v.autoDiscovered.apiKeyEnv,
      };
    } else {
      return null;
    }
  }

  let availablePresets: AdaptiveActivationViewData['availablePresets'];
  if (Object.hasOwn(v, 'availablePresets') && v.availablePresets !== undefined) {
    if (!Array.isArray(v.availablePresets)) return null;
    const parsedPresets: NonNullable<AdaptiveActivationViewData['availablePresets']> = [];
    for (const item of v.availablePresets) {
      if (!isObject(item)
        || !isString(item.id)
        || !isString(item.label)
        || !isNullableString(item.catalogProvider)
        || !isString(item.model)
        || !isString(item.endpoint)
        || !isString(item.apiKeyEnv)
        || !isBoolean(item.credentialReady)) return null;
      parsedPresets.push({
        id: item.id,
        label: item.label,
        catalogProvider: item.catalogProvider,
        model: item.model,
        endpoint: item.endpoint,
        apiKeyEnv: item.apiKeyEnv,
        credentialReady: item.credentialReady,
      });
    }
    availablePresets = parsedPresets;
  }

  return {
    workspaceDir: v.workspaceDir,
    ...(v.sharedModelState === 'selected' || v.sharedModelState === 'unselected' || v.sharedModelState === 'invalid' ? { sharedModelState: v.sharedModelState } : {}),
    host,
    codex: { enabled: codex.enabled, serviceConfigured: codex.serviceConfigured, saved: codex.saved, timing: codex.timing },
    service: {
      presetId: service.presetId,
      endpoint: service.endpoint,
      model: service.model,
      provider: service.provider,
      responseModels,
      apiKeyEnv: service.apiKeyEnv,
      credentialSeenInConsoleProcess: service.credentialSeenInConsoleProcess,
    },
    replaceableActivationIds,
    appendOnlyEligible: v.appendOnlyEligible,
    otherHostAaEnabled,
    candidates: {
      validCount: candidates.validCount,
      blockingWarnings,
      aborted: candidates.aborted,
      emptyState: candidates.emptyState as AdaptiveCandidateEmptyStateData,
    },
    lastRecord,
    lastRound,
    evidence: {
      status: evidence.status as AdaptiveEvidenceStatusData,
      reason: evidence.reason as AdaptiveEvidenceReasonData,
      parseFailures: evidence.parseFailures,
      logFilesRead: evidence.logFilesRead,
    },
    ...(sendPrincipleContext !== undefined ? { sendPrincipleContext } : {}),
    ...(autoDiscovered !== undefined ? { autoDiscovered } : {}),
    ...(availablePresets !== undefined ? { availablePresets } : {}),
  };
}
