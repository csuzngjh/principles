import type { TargetAddress } from "./utils/console-target.js";
/**
 * Pain Perception, Ingestion Flow Status, and Pain Inbox Console UI API client
 * extracted from `ui/api.ts` (PRI-1359 P2-5).
 */
import type { ApiResponse } from '../types.js';
import { isPlainRecord, request } from './api-client.js';
import type { ItemSource } from './utils/console-target.js';

// ── Pain Perception, Flow Status & Pain Inbox APIs (SPEC-PD-PAIN-DETECTION-UPGRADE-001 R1–R3) ──

export type PainInboxHostKind = 'openclaw' | 'codex' | 'workbuddy';

export interface PainPerceptionHostData {
  readonly host: PainInboxHostKind;
  readonly hostEnabled: boolean;
  readonly ingestionFlagEnabled: boolean;
  readonly consentDecision: string;
  readonly consentState: string;
  readonly consentDisclosureVersion: string | null;
  readonly consentDecidedAt: string | null;
  readonly currentDisclosureVersion: string;
  readonly currentDisclosureText: string;
  readonly liveKeywordEnabled?: boolean;
}

export interface PainPerceptionData {
  readonly workspaceName: string;
  readonly workspaceDir: string;
  readonly llmConfigured: boolean;
  readonly flags: {
    readonly automatic_pain_submission: boolean;
    readonly workbuddy_live_keyword_pain: boolean;
    readonly workbuddy_conversation_ingestion: boolean;
  };
  readonly hosts: {
    readonly openclaw: PainPerceptionHostData;
    readonly codex: PainPerceptionHostData;
    readonly workbuddy: PainPerceptionHostData;
  };
}

export type FlowMetricStatusData = 'known' | 'empty' | 'unavailable';

/**
 * One metric of one source (SPEC-PD-MULTI-HOST-GOVERNANCE-CONSOLE-001 §7.1).
 * A known value is a non-negative integer; unknown, unavailable or
 * nothing-recorded is `null` with a status and a reason — never 0.
 */
export interface FlowMetricData {
  readonly value: number | null;
  readonly status: FlowMetricStatusData;
  readonly reason: string | null;
  readonly asOf: string;
  readonly lastVerifiedAt: string | null;
  readonly coverageStart: string | null;
  /** Sum of the readable parts when a total has unreadable parts; else null. */
  readonly knownLowerBound: number | null;
}

export interface IngestionFlowMetricsData {
  readonly windowDays: number;
  readonly sinceIso: string;
  readonly userTurns: {
    readonly openclaw: FlowMetricData;
    readonly codex: FlowMetricData;
    readonly workbuddy: FlowMetricData;
  };
  readonly totalUserTurns: FlowMetricData;
  readonly activeInbox: FlowMetricData;
  readonly approvedLast7d: FlowMetricData;
  readonly dismissedLast7d: FlowMetricData;
  readonly acknowledgedLast7d: FlowMetricData;
  readonly sourceRevokedLast7d: FlowMetricData;
  readonly painEventsLast7d: FlowMetricData;
  readonly signalQueuePending: FlowMetricData;
  readonly signalQueueAbandonedLast7d: FlowMetricData;
}

export interface StuckPainItemData {
  readonly painId: string;
  readonly taskId: string;
  readonly createdAt: string;
  readonly ageMinutes: number;
  readonly recoveryState: string | null;
  readonly recoveryReasonCode: string | null;
}

export interface SubmissionRefusalItemData {
  readonly refusedAt: string;
  readonly reasonCode: string;
  readonly refusalCode: string | null;
  readonly painId: string | null;
}

export interface SubmissionRefusalsData {
  readonly total: number;
  readonly recent: SubmissionRefusalItemData[];
}

export interface SignalHealthData {
  readonly stage2Invocations: number;
  readonly stage2Confirmed: number;
  readonly stage2DiscoverySkipped: number;
}

export interface IngestionFlowStatusData {
  readonly generatedAt: string;
  readonly trajectoryDbPresent: boolean;
  readonly trajectoryDbReadable: boolean;
  readonly degraded: boolean;
  readonly degradationReason?: string;
  /** True / false when the inbox was read (or has recorded nothing); null when it could not be. */
  readonly hasConfirmableCandidates: boolean | null;
  readonly metrics: IngestionFlowMetricsData;
  readonly perception: PainPerceptionData;
  readonly stuckPains: StuckPainItemData[];
  readonly submissionRefusals: SubmissionRefusalsData | null;
  readonly signalHealth: SignalHealthData | null;
}

export interface PainInboxItemData {
  readonly itemId: string;
  /**
   * The workspace this signal is a record of — stamped by the all-hosts read
   * (SPEC-PD-MULTI-HOST-GOVERNANCE-CONSOLE-001 §4.2), so the row's own action
   * names that workspace. Absent from what one workspace answers on its own.
   */
  readonly workspace?: ItemSource | null;
  readonly source: string;
  readonly hostKind: PainInboxHostKind;
  readonly signalKind: string;
  readonly excerpt: string;
  readonly assistantContext?: string;
  /** 'explicit' = Owner back-reference; 'inferred' = derived latest-turn anchor (or unprovable legacy snapshot). */
  readonly assistantContextKind?: 'explicit' | 'inferred';
  readonly reasoning: string | null;
  readonly confidence: number | null;
  readonly emotionTone: string | null;
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly snoozedUntil: string | null;
  readonly status: 'inbox_candidate' | 'inbox_approving';
}

export interface PainInboxListData {
  readonly items: PainInboxItemData[];
  readonly snoozedCount: number;
}

export interface PainInboxApproveResultData {
  readonly ok: boolean;
  readonly disposition: string;
  readonly canonicalPainId?: string | null;
  readonly diagnosticianTaskId?: string | null;
}

export interface PainInboxDismissResultData {
  readonly ok: boolean;
  readonly disposition: string;
}

export type PainInboxSnoozePreset = '24h' | '3d' | '7d';

type PainInboxSnoozeResult =
  | { readonly disposition: 'snoozed'; readonly snoozedUntil: string }
  | { readonly disposition: 'unsnoozed' | 'already_resolved' };

function parseSnoozeTimestamp(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && new Date(ms).toISOString() === value ? value : null;
}

function parseSnoozeResult(raw: unknown, action: 'snooze' | 'unsnooze'): PainInboxSnoozeResult | null {
  if (!isPlainRecord(raw) || raw.ok !== true) return null;
  if (raw.disposition === 'already_resolved') return { disposition: 'already_resolved' };
  if (action === 'unsnooze' && raw.disposition === 'unsnoozed') return { disposition: 'unsnoozed' };
  if (action === 'snooze' && raw.disposition === 'snoozed') {
    const snoozedUntil = parseSnoozeTimestamp(raw.snoozedUntil);
    if (snoozedUntil) return { disposition: 'snoozed', snoozedUntil };
  }
  return null;
}

function isInboxHostKind(value: unknown): value is PainInboxHostKind {
  return value === 'openclaw' || value === 'codex' || value === 'workbuddy';
}

function parsePainPerceptionHost(raw: unknown): PainPerceptionHostData | null {
  if (!isPlainRecord(raw)) return null;
  if (!isInboxHostKind(raw.host)) return null;
  if (typeof raw.hostEnabled !== 'boolean' || typeof raw.ingestionFlagEnabled !== 'boolean') return null;
  if (typeof raw.consentDecision !== 'string' || typeof raw.consentState !== 'string') return null;
  const disclosureVersion = typeof raw.consentDisclosureVersion === 'string' ? raw.consentDisclosureVersion : null;
  const decidedAt = typeof raw.consentDecidedAt === 'string' ? raw.consentDecidedAt : null;
  const liveKeywordEnabled = typeof raw.liveKeywordEnabled === 'boolean' ? raw.liveKeywordEnabled : undefined;
  if (typeof raw.currentDisclosureVersion !== 'string' || typeof raw.currentDisclosureText !== 'string') return null;
  return {
    host: raw.host,
    hostEnabled: raw.hostEnabled,
    ingestionFlagEnabled: raw.ingestionFlagEnabled,
    consentDecision: raw.consentDecision,
    consentState: raw.consentState,
    consentDisclosureVersion: disclosureVersion,
    consentDecidedAt: decidedAt,
    currentDisclosureVersion: raw.currentDisclosureVersion,
    currentDisclosureText: raw.currentDisclosureText,
    ...(liveKeywordEnabled !== undefined ? { liveKeywordEnabled } : {}),
  };
}

function parsePainPerception(raw: unknown): PainPerceptionData | null {
  if (!isPlainRecord(raw)) return null;
  if (typeof raw.workspaceName !== 'string' || typeof raw.workspaceDir !== 'string' || typeof raw.llmConfigured !== 'boolean') {
    return null;
  }
  if (!isPlainRecord(raw.flags) || !isPlainRecord(raw.hosts)) return null;
  const f = raw.flags;
  if (
    typeof f.automatic_pain_submission !== 'boolean' ||
    typeof f.workbuddy_live_keyword_pain !== 'boolean' ||
    typeof f.workbuddy_conversation_ingestion !== 'boolean'
  ) {
    return null;
  }
  const openclaw = parsePainPerceptionHost(raw.hosts.openclaw);
  const codex = parsePainPerceptionHost(raw.hosts.codex);
  const workbuddy = parsePainPerceptionHost(raw.hosts.workbuddy);
  if (!openclaw || !codex || !workbuddy) return null;
  return {
    workspaceName: raw.workspaceName,
    workspaceDir: raw.workspaceDir,
    llmConfigured: raw.llmConfigured,
    flags: {
      automatic_pain_submission: f.automatic_pain_submission,
      workbuddy_live_keyword_pain: f.workbuddy_live_keyword_pain,
      workbuddy_conversation_ingestion: f.workbuddy_conversation_ingestion,
    },
    hosts: { openclaw, codex, workbuddy },
  };
}

function parseStuckPains(raw: unknown): StuckPainItemData[] {
  if (!Array.isArray(raw)) return [];
  const items: StuckPainItemData[] = [];
  for (const entry of raw) {
    if (!isPlainRecord(entry)) continue;
    if (
      typeof entry.painId !== 'string' ||
      typeof entry.taskId !== 'string' ||
      typeof entry.createdAt !== 'string' ||
      typeof entry.ageMinutes !== 'number'
    ) {
      continue;
    }
    items.push({
      painId: entry.painId,
      taskId: entry.taskId,
      createdAt: entry.createdAt,
      ageMinutes: entry.ageMinutes,
      recoveryState: typeof entry.recoveryState === 'string' ? entry.recoveryState : null,
      recoveryReasonCode: typeof entry.recoveryReasonCode === 'string' ? entry.recoveryReasonCode : null,
    });
  }
  return items;
}

function parseSubmissionRefusals(raw: unknown): SubmissionRefusalsData | null {
  // null in → null out: an unreadable witness must stay distinguishable from
  // "nothing was ever refused" (the honest-degradation contract of the route).
  if (!isPlainRecord(raw)) return null;
  if (typeof raw.total !== 'number' || !Array.isArray(raw.recent)) return null;
  const recent: SubmissionRefusalItemData[] = [];
  for (const entry of raw.recent) {
    if (!isPlainRecord(entry)) continue;
    if (typeof entry.refusedAt !== 'string' || typeof entry.reasonCode !== 'string') continue;
    recent.push({
      refusedAt: entry.refusedAt,
      reasonCode: entry.reasonCode,
      refusalCode: typeof entry.refusalCode === 'string' ? entry.refusalCode : null,
      painId: typeof entry.painId === 'string' ? entry.painId : null,
    });
  }
  return { total: raw.total, recent };
}

function parseSignalHealth(raw: unknown): SignalHealthData | null {
  if (!isPlainRecord(raw)) return null;
  if (
    typeof raw.stage2Invocations !== 'number' ||
    typeof raw.stage2Confirmed !== 'number' ||
    typeof raw.stage2DiscoverySkipped !== 'number'
  ) {
    return null;
  }
  return {
    stage2Invocations: raw.stage2Invocations,
    stage2Confirmed: raw.stage2Confirmed,
    stage2DiscoverySkipped: raw.stage2DiscoverySkipped,
  };
}

function isCount(raw: unknown): raw is number {
  return typeof raw === 'number' && Number.isInteger(raw) && raw >= 0;
}

function parseFlowMetric(raw: unknown): FlowMetricData | null {
  if (
    !isPlainRecord(raw) ||
    (raw.value !== null && !isCount(raw.value)) ||
    (raw.status !== 'known' && raw.status !== 'empty' && raw.status !== 'unavailable') ||
    (raw.reason !== null && typeof raw.reason !== 'string') ||
    typeof raw.asOf !== 'string' ||
    (raw.lastVerifiedAt !== null && typeof raw.lastVerifiedAt !== 'string') ||
    (raw.coverageStart !== null && typeof raw.coverageStart !== 'string') ||
    (raw.knownLowerBound !== null && !isCount(raw.knownLowerBound))
  ) {
    return null;
  }
  // a known metric IS its value; anything else must not carry one
  if (raw.status === 'known' ? raw.value === null : raw.value !== null) return null;
  return {
    value: raw.value,
    status: raw.status,
    reason: raw.reason,
    asOf: raw.asOf,
    lastVerifiedAt: raw.lastVerifiedAt,
    coverageStart: raw.coverageStart,
    knownLowerBound: raw.knownLowerBound,
  };
}

const FLOW_METRIC_KEYS = [
  'totalUserTurns', 'activeInbox', 'approvedLast7d', 'dismissedLast7d', 'acknowledgedLast7d',
  'sourceRevokedLast7d', 'painEventsLast7d', 'signalQueuePending', 'signalQueueAbandonedLast7d',
] as const;

function parseFlowMetrics(raw: unknown): IngestionFlowMetricsData | null {
  if (!isPlainRecord(raw) || typeof raw.windowDays !== 'number' || typeof raw.sinceIso !== 'string') return null;
  if (!isPlainRecord(raw.userTurns)) return null;
  const userTurns = {
    openclaw: parseFlowMetric(raw.userTurns.openclaw),
    codex: parseFlowMetric(raw.userTurns.codex),
    workbuddy: parseFlowMetric(raw.userTurns.workbuddy),
  };
  if (userTurns.openclaw === null || userTurns.codex === null || userTurns.workbuddy === null) return null;
  const singles: Partial<Record<(typeof FLOW_METRIC_KEYS)[number], FlowMetricData>> = {};
  for (const key of FLOW_METRIC_KEYS) {
    const metric = parseFlowMetric(raw[key]);
    if (metric === null) return null;
    singles[key] = metric;
  }
  return {
    windowDays: raw.windowDays,
    sinceIso: raw.sinceIso,
    userTurns: { openclaw: userTurns.openclaw, codex: userTurns.codex, workbuddy: userTurns.workbuddy },
    ...singles,
  } as IngestionFlowMetricsData;
}

/** The flow status of ONE workspace — also the per-workspace validator of the Today rail's reads. */
export function parseIngestionFlowStatus(raw: unknown): IngestionFlowStatusData | null {
  if (!isPlainRecord(raw)) return null;
  if (
    typeof raw.generatedAt !== 'string' ||
    typeof raw.trajectoryDbPresent !== 'boolean' ||
    typeof raw.trajectoryDbReadable !== 'boolean' ||
    typeof raw.degraded !== 'boolean' ||
    (raw.degradationReason !== undefined && typeof raw.degradationReason !== 'string') ||
    (raw.hasConfirmableCandidates !== null && typeof raw.hasConfirmableCandidates !== 'boolean')
  ) {
    return null;
  }
  const perception = parsePainPerception(raw.perception);
  const metrics = parseFlowMetrics(raw.metrics);
  if (!perception || !metrics) return null;
  return {
    generatedAt: raw.generatedAt,
    trajectoryDbPresent: raw.trajectoryDbPresent,
    trajectoryDbReadable: raw.trajectoryDbReadable,
    degraded: raw.degraded,
    ...(typeof raw.degradationReason === 'string' ? { degradationReason: raw.degradationReason } : {}),
    hasConfirmableCandidates: raw.hasConfirmableCandidates,
    metrics,
    perception,
    stuckPains: parseStuckPains(raw.stuckPains),
    submissionRefusals: parseSubmissionRefusals(raw.submissionRefusals),
    signalHealth: parseSignalHealth(raw.signalHealth),
  };
}


/** One inbox signal — also the per-row validator of the all-hosts inbox read. */
export function parsePainInboxItem(raw: unknown): PainInboxItemData | null {
  if (!isPlainRecord(raw)) return null;
  if (
    typeof raw.id !== 'string' ||
    typeof raw.source !== 'string' ||
    !isInboxHostKind(raw.hostKind) ||
    typeof raw.signalKind !== 'string' ||
    typeof raw.excerpt !== 'string' ||
    typeof raw.createdAt !== 'string' ||
    typeof raw.expiresAt !== 'string'
  ) {
    return null;
  }
  return {
    // The API exposes the runtime's composite id; action routes consume it.
    itemId: raw.id,
    source: raw.source,
    hostKind: raw.hostKind,
    signalKind: raw.signalKind,
    excerpt: raw.excerpt,
    assistantContext: typeof raw.assistantContext === 'string' ? raw.assistantContext : undefined,
    assistantContextKind: raw.assistantContextKind === 'explicit' || raw.assistantContextKind === 'inferred'
      ? raw.assistantContextKind
      : undefined,
    reasoning: typeof raw.reasoning === 'string' ? raw.reasoning : null,
    confidence: typeof raw.confidence === 'number' ? raw.confidence : null,
    emotionTone: typeof raw.emotionTone === 'string' ? raw.emotionTone : null,
    createdAt: raw.createdAt,
    expiresAt: raw.expiresAt,
    snoozedUntil: parseSnoozeTimestamp(raw.snoozedUntil),
    status: raw.status === 'inbox_approving' ? 'inbox_approving' : 'inbox_candidate',
  };
}

/** The inbox of ONE workspace — also the per-workspace validator of the all-hosts inbox read. */
export function parsePainInboxList(raw: unknown): PainInboxListData | null {
  if (!isPlainRecord(raw) || !Array.isArray(raw.items)) return null;
  const items: PainInboxItemData[] = [];
  for (const entry of raw.items) {
    const parsed = parsePainInboxItem(entry);
    if (parsed !== null) items.push(parsed);
  }
  const count = raw.snoozedCount;
  return { items, snoozedCount: typeof count === 'number' && Number.isSafeInteger(count) && count >= 0 ? count : 0 };
}

export async function fetchPainPerceptionConfig(): Promise<ApiResponse<PainPerceptionData>> {
  return request<PainPerceptionData>('/api/config/pain-perception', undefined, parsePainPerception);
}

export async function patchPainPerceptionFlag(
  flagId: string,
  enabled: boolean,
): Promise<ApiResponse<PainPerceptionData>> {
  return request<PainPerceptionData>(
    '/api/config/pain-perception',
    { method: 'PATCH', body: JSON.stringify({ flagId, enabled }) },
    parsePainPerception,
  );
}

export async function grantPainPerceptionConsent(
  host: PainInboxHostKind,
): Promise<ApiResponse<PainPerceptionData>> {
  return request<PainPerceptionData>(
    '/api/config/pain-perception/grant-consent',
    { method: 'POST', body: JSON.stringify({ host, acknowledgedDisclosure: true }) },
    (raw) => (isPlainRecord(raw) ? parsePainPerception(raw.perception) : null),
  );
}

export async function revokePainPerceptionConsent(
  host: PainInboxHostKind,
): Promise<ApiResponse<PainPerceptionData>> {
  return request<PainPerceptionData>(
    '/api/config/pain-perception/revoke-consent',
    { method: 'POST', body: JSON.stringify({ host }) },
    (raw) => (isPlainRecord(raw) ? parsePainPerception(raw.perception) : null),
  );
}

export async function fetchIngestionFlowStatus(): Promise<ApiResponse<IngestionFlowStatusData>> {
  return request<IngestionFlowStatusData>('/api/ingestion/flow-status', undefined, parseIngestionFlowStatus);
}

export async function fetchPainInbox(
  host?: PainInboxHostKind,
  opts?: { readonly includeSnoozed?: boolean },
): Promise<ApiResponse<PainInboxListData>> {
  const params = new URLSearchParams();
  if (host) params.set('host', host);
  if (opts?.includeSnoozed) params.set('includeSnoozed', 'true');
  const qs = params.size > 0 ? `?${params}` : '';
  return request<PainInboxListData>(`/api/pain-inbox${qs}`, undefined, parsePainInboxList);
}

export async function snoozePainInboxItem(itemId: string, preset: PainInboxSnoozePreset, target?: TargetAddress | null): Promise<ApiResponse<PainInboxSnoozeResult>> {
  return request(
    `/api/pain-inbox/${encodeURIComponent(itemId)}/snooze`,
    { target: target ?? undefined, method: 'POST', body: JSON.stringify({ preset }) },
    (raw) => parseSnoozeResult(raw, 'snooze'),
  );
}

export async function unsnoozePainInboxItem(itemId: string, target?: TargetAddress | null): Promise<ApiResponse<PainInboxSnoozeResult>> {
  return request(
    `/api/pain-inbox/${encodeURIComponent(itemId)}/unsnooze`,
    { target: target ?? undefined, method: 'POST' },
    (raw) => parseSnoozeResult(raw, 'unsnooze'),
  );
}

export async function approvePainInboxItem(
  itemId: string,
  opts?: { readonly ownerNote?: string; readonly acknowledgeOnly?: boolean }, target?: TargetAddress | null): Promise<ApiResponse<PainInboxApproveResultData>> {
  return request<PainInboxApproveResultData>(
    `/api/pain-inbox/${encodeURIComponent(itemId)}/approve`,
    { target: target ?? undefined, method: 'POST', body: JSON.stringify(opts ?? {}) },
    (raw) => {
      if (!isPlainRecord(raw) || typeof raw.ok !== 'boolean' || typeof raw.disposition !== 'string') return null;
      return {
        ok: raw.ok,
        disposition: raw.disposition,
        canonicalPainId: typeof raw.canonicalPainId === 'string' ? raw.canonicalPainId : null,
        diagnosticianTaskId: typeof raw.diagnosticianTaskId === 'string' ? raw.diagnosticianTaskId : null,
      };
    },
  );
}

export async function dismissPainInboxItem(
  itemId: string,
  reason?: string, target?: TargetAddress | null): Promise<ApiResponse<PainInboxDismissResultData>> {
  return request<PainInboxDismissResultData>(
    `/api/pain-inbox/${encodeURIComponent(itemId)}/dismiss`,
    { target: target ?? undefined, method: 'POST', body: JSON.stringify(reason ? { reason } : {}) },
    (raw) => {
      if (!isPlainRecord(raw) || typeof raw.ok !== 'boolean' || typeof raw.disposition !== 'string') return null;
      return { ok: raw.ok, disposition: raw.disposition };
    },
  );
}

// RulePolicy Owner governance overview and mutations (PRI-1338).
