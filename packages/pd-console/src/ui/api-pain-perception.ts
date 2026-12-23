/**
 * Pain Perception, Ingestion Flow Status, and Pain Inbox Console UI API client
 * extracted from `ui/api.ts` (PRI-1359 P2-5).
 */
import type { ApiResponse } from '../types.js';
import { isPlainRecord, request } from './api-client.js';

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

export interface IngestionFlowCountsData {
  readonly windowDays: number;
  readonly sinceIso: string;
  readonly totalUserTurns: number;
  readonly userTurnsByHost: {
    readonly openclaw: number;
    readonly codex: number;
    readonly workbuddy: number;
  };
  readonly activeInboxCount: number;
  readonly approvedLast7d: number;
  readonly dismissedLast7d: number;
  readonly acknowledgedLast7d: number;
  readonly sourceRevokedLast7d: number;
  readonly painEventsLast7d: number;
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
  readonly hasConfirmableCandidates: boolean;
  readonly counts: IngestionFlowCountsData;
  readonly perception: PainPerceptionData;
  readonly stuckPains: StuckPainItemData[];
  readonly submissionRefusals: SubmissionRefusalsData | null;
  readonly signalHealth: SignalHealthData | null;
  readonly signalQueuePending: number | null;
  readonly signalQueueAbandonedLast7d: number | null;
}

export interface PainInboxItemData {
  readonly itemId: string;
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

function parseNullableCount(raw: unknown): number | null {
  return typeof raw === 'number' && Number.isFinite(raw) ? raw : null;
}

function parseIngestionFlowStatus(raw: unknown): IngestionFlowStatusData | null {
  if (!isPlainRecord(raw)) return null;
  if (
    typeof raw.generatedAt !== 'string' ||
    typeof raw.trajectoryDbPresent !== 'boolean' ||
    typeof raw.trajectoryDbReadable !== 'boolean' ||
    typeof raw.degraded !== 'boolean' ||
    (raw.degradationReason !== undefined && typeof raw.degradationReason !== 'string') ||
    typeof raw.hasConfirmableCandidates !== 'boolean'
  ) {
    return null;
  }
  const perception = parsePainPerception(raw.perception);
  if (!perception || !isPlainRecord(raw.counts)) return null;
  const c = raw.counts;
  if (
    typeof c.windowDays !== 'number' ||
    typeof c.sinceIso !== 'string' ||
    typeof c.totalUserTurns !== 'number' ||
    !isPlainRecord(c.userTurnsByHost) ||
    typeof c.userTurnsByHost.openclaw !== 'number' ||
    typeof c.userTurnsByHost.codex !== 'number' ||
    typeof c.userTurnsByHost.workbuddy !== 'number' ||
    typeof c.activeInboxCount !== 'number' ||
    typeof c.approvedLast7d !== 'number' ||
    typeof c.dismissedLast7d !== 'number' ||
    typeof c.acknowledgedLast7d !== 'number' ||
    typeof c.sourceRevokedLast7d !== 'number' ||
    typeof c.painEventsLast7d !== 'number'
  ) {
    return null;
  }
  return {
    generatedAt: raw.generatedAt,
    trajectoryDbPresent: raw.trajectoryDbPresent,
    trajectoryDbReadable: raw.trajectoryDbReadable,
    degraded: raw.degraded,
    ...(typeof raw.degradationReason === 'string' ? { degradationReason: raw.degradationReason } : {}),
    hasConfirmableCandidates: raw.hasConfirmableCandidates,
    counts: {
      windowDays: c.windowDays,
      sinceIso: c.sinceIso,
      totalUserTurns: c.totalUserTurns,
      userTurnsByHost: {
        openclaw: c.userTurnsByHost.openclaw,
        codex: c.userTurnsByHost.codex,
        workbuddy: c.userTurnsByHost.workbuddy,
      },
      activeInboxCount: c.activeInboxCount,
      approvedLast7d: c.approvedLast7d,
      dismissedLast7d: c.dismissedLast7d,
      acknowledgedLast7d: c.acknowledgedLast7d,
      sourceRevokedLast7d: c.sourceRevokedLast7d,
      painEventsLast7d: c.painEventsLast7d,
    },
    perception,
    stuckPains: parseStuckPains(raw.stuckPains),
    submissionRefusals: parseSubmissionRefusals(raw.submissionRefusals),
    signalHealth: parseSignalHealth(raw.signalHealth),
    signalQueuePending: parseNullableCount(raw.signalQueuePending),
    signalQueueAbandonedLast7d: parseNullableCount(raw.signalQueueAbandonedLast7d),
  };
}


function parsePainInboxItem(raw: unknown): PainInboxItemData | null {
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

function parsePainInboxList(raw: unknown): PainInboxListData | null {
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

export async function snoozePainInboxItem(itemId: string, preset: PainInboxSnoozePreset): Promise<ApiResponse<PainInboxSnoozeResult>> {
  return request(
    `/api/pain-inbox/${encodeURIComponent(itemId)}/snooze`,
    { method: 'POST', body: JSON.stringify({ preset }) },
    (raw) => parseSnoozeResult(raw, 'snooze'),
  );
}

export async function unsnoozePainInboxItem(itemId: string): Promise<ApiResponse<PainInboxSnoozeResult>> {
  return request(
    `/api/pain-inbox/${encodeURIComponent(itemId)}/unsnooze`,
    { method: 'POST' },
    (raw) => parseSnoozeResult(raw, 'unsnooze'),
  );
}

export async function approvePainInboxItem(
  itemId: string,
  opts?: { readonly ownerNote?: string; readonly acknowledgeOnly?: boolean },
): Promise<ApiResponse<PainInboxApproveResultData>> {
  return request<PainInboxApproveResultData>(
    `/api/pain-inbox/${encodeURIComponent(itemId)}/approve`,
    { method: 'POST', body: JSON.stringify(opts ?? {}) },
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
  reason?: string,
): Promise<ApiResponse<PainInboxDismissResultData>> {
  return request<PainInboxDismissResultData>(
    `/api/pain-inbox/${encodeURIComponent(itemId)}/dismiss`,
    { method: 'POST', body: JSON.stringify(reason ? { reason } : {}) },
    (raw) => {
      if (!isPlainRecord(raw) || typeof raw.ok !== 'boolean' || typeof raw.disposition !== 'string') return null;
      return { ok: raw.ok, disposition: raw.disposition };
    },
  );
}

// RulePolicy Owner governance overview and mutations (PRI-1338).
