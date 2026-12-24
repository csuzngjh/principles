/**
 * Shared contract for GET /api/ingestion/principle-usage (PRI-1371).
 *
 * Single source of truth for the server read model and the UI fetcher:
 * the UI validates every field against this shape before rendering, and
 * the server only ever emits these fields. The contract carries counts,
 * timestamps, IDs and reason codes only — never session text, never raw
 * `resolution`/`reason` prose, never absolute paths.
 *
 * Honesty rules encoded here:
 * - Each section has an explicit `state`; `not_collected` (the host never
 *   produces this fact) and `not_found` (source readable, zero rows) are
 *   distinct states and must never be collapsed into a bare 0.
 * - `absent` = the store/table does not exist (uninitialized);
 *   `unreadable` = it exists but could not be read.
 * - Injection counts and verifiable-behavior evidence are separate
 *   sections by construction; no combined score exists in this contract.
 */

export type PrincipleUsageHostKind = 'openclaw' | 'codex' | 'workbuddy';

export type SectionState = 'observed' | 'not_found' | 'not_collected' | 'unreadable' | 'absent';

export type SourceId = 'state_db' | 'trajectory_db' | 'event_logs' | 'consent_ledger';

export type SourceState = 'available' | 'absent' | 'unreadable';

export interface SourceStatus {
  readonly id: SourceId;
  readonly state: SourceState;
  readonly reasonCode?: string;
  readonly nextActionCode?: string;
}

export interface SectionFact<T> {
  readonly state: SectionState;
  readonly value: T | null;
  readonly source: string;
  readonly reasonCode?: string;
  readonly nextActionCode?: string;
  /** Only set for injection coverage: whether a bounded read truncated. */
  readonly truncated?: boolean;
}

export interface TrafficBucket {
  readonly sessions: number;
  readonly events: number;
}

export interface HostAuthorization {
  readonly consentDecision: 'granted' | 'revoked' | 'not_present' | 'unreadable';
  readonly state: 'authorized' | 'blocked';
  readonly reasonCode?: string;
}

export interface LastTurnFact {
  readonly at: string;
  readonly trafficClass: 'internal' | 'probe' | 'non_internal' | 'unknown';
}

export interface CheckpointFact {
  /** Checkpoints recorded in the window (governance_transcript_checkpoints). */
  readonly count: number;
  readonly lastUpdatedAt: string | null;
}

export interface ConfirmationFailureFact {
  readonly total: number;
  readonly byReason: readonly { readonly reasonCode: string; readonly count: number }[];
}

export interface PainFact {
  readonly count: number;
}

export interface ApprovalsFact {
  readonly pending: number;
  readonly decided: number;
  /** Approvals carry no host column; this fact is workspace-scoped. */
  readonly scope: 'workspace';
}

export interface InjectionsFact {
  readonly count: number;
  readonly windowDays: number;
  readonly coverage: 'ledger' | 'event_log' | 'mixed';
  readonly truncated?: boolean;
}

export interface SelfReportsFact {
  readonly count: number;
}

export interface VerifiableBehaviorFact {
  readonly runtimeVerified: number;
  readonly episodes: number;
  readonly effects: number;
  readonly outcomes: number;
  readonly opportunities: number;
  readonly opportunitiesUnproven: number;
}

export interface HostUsageSections {
  readonly lastUserTurn: SectionFact<LastTurnFact>;
  readonly lastReply: SectionFact<LastTurnFact>;
  readonly checkpoints: SectionFact<CheckpointFact>;
  readonly confirmationFailures: SectionFact<ConfirmationFailureFact>;
  readonly pain: SectionFact<PainFact>;
  readonly approvals: SectionFact<ApprovalsFact>;
  readonly injections: SectionFact<InjectionsFact>;
  readonly selfReports: SectionFact<SelfReportsFact>;
  readonly verifiableBehavior: SectionFact<VerifiableBehaviorFact>;
}

export interface Breakpoint {
  readonly id: string;
  readonly hostKind: PrincipleUsageHostKind;
  readonly state: SectionState;
  readonly reasonCode: string;
  readonly nextActionCode?: string;
}

export interface HostUsageBlock {
  readonly hostKind: PrincipleUsageHostKind;
  readonly authorization: HostAuthorization;
  /** null when the host enablement flag could not be determined. */
  readonly hostEnabled: boolean | null;
  readonly traffic: Readonly<{
    internal: TrafficBucket;
    nonInternal: TrafficBucket;
    probe: TrafficBucket;
    unknown: TrafficBucket;
  }>;
  readonly sections: HostUsageSections;
  readonly breakpoints: readonly Breakpoint[];
}

export interface PrincipleUsageView {
  readonly schemaVersion: 'pd.principleUsage.v1';
  readonly generatedAt: string;
  readonly window: { readonly days: 7; readonly sinceIso: string; readonly untilIso: string };
  readonly workspace: { readonly name: string };
  readonly sources: readonly SourceStatus[];
  readonly hosts: Readonly<Record<PrincipleUsageHostKind, HostUsageBlock>>;
  readonly degraded: boolean;
  readonly degradationReason?: string;
  /** i18n keys for the fixed reading-path notes (never raw prose). */
  readonly notes: readonly string[];
}

/** Fixed 7-day window: the event log is pruned after 7 days, so a wider
 * window would report retention loss as "no usage". */
export const PRINCIPLE_USAGE_WINDOW_DAYS = 7;

/** Capability names whose `unsupported` declaration means the host never
 * produces a self-report, so the section is `not_collected`, not 0. */
export const SELF_REPORT_CAPABILITY = 'application_self_report';

/** Closed reason-code set for abandoned confirmations. Raw resolution
 * text never leaves the server; only these codes do. */
export const CONFIRMATION_FAILURE_REASON_CODES = [
  'classifier_unavailable',
  'ttl_expired',
  'source_revoked',
  'attempts_exhausted',
  'other',
] as const;

export type ConfirmationFailureReasonCode = (typeof CONFIRMATION_FAILURE_REASON_CODES)[number];

export const INJECTION_IS_NOT_BEHAVIOR_CHANGE_NOTE =
  'pages.principleUsage.note.injectionIsNotBehaviorChange';
