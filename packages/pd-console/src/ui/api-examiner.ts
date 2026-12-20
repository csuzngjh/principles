/**
 * Examiner v0.9 & v0.10.1 Console UI API client extracted from `ui/api.ts` (PRI-1359 P2-5).
 */
import type { ApiResponse } from '../types.js';
import { request } from './api-client.js';

// ── Examiner (SPEC-PD-EXAMINER-001 v0.9 §8, offline-first) ────────────────────

/** Owner-facing gate row — state is a machine code the UI translates. */
export interface ExaminerGate {
  id: 'gate1_challenge_trust' | 'gate2_behavior_evaluation' | 'gate3_llm_authoring' | 'gate4_product_integration';
  state: 'BLOCKED' | 'NOT_READY' | 'NOT_STARTED' | 'ACTIVE';
}

/** Study-list entry with metadata (was a bare directory-name string list). */
export interface ExaminerStudySummary {
  studyId: string;
  readOnly: boolean;
  targetPrincipleId: string | null;
  experimentMode: string | null;
  createdAt: string | null;
  reportStatus: string | null;
  hasExaminerResult: boolean;
  pointEstimate: { status: string; value: number | null } | null;
  problemCode?: 'manifest_unreadable' | 'report_unreadable';
}

export interface ExaminerOverviewData {
  spec: string;
  executionScopeCode: string;
  gates: ExaminerGate[];
  hostInjectionCapability: Record<string, string>;
  fullConclusionMinimumLevel: string;
  studies: ExaminerStudySummary[];
}

export interface ExaminerPrincipleItem {
  id: string;
  version: string;
  text: string;
  status: string;
}

export interface ExaminerStudyStatusData {
  studyId: string;
  experimentMode: string;
  interventionType: string;
  targetPrincipleId: string | null;
  plannedPairs: number | null;
  runStarted: boolean;
  runFinished: boolean;
  unitStates: Record<string, number>;
  reportStatus: string | null;
  /** v0.10.1: read-only boundary + production snapshot + async console runs. */
  readOnly?: boolean;
  access?: string;
  productionSnapshot?: ExaminerProductionSnapshot | null;
  consoleRuns?: {
    runs: ExaminerConsoleRun[];
    current: ExaminerConsoleRun | null;
    asyncModes: string[];
    /** Present when the ledger is corrupt/unreadable (the runs are NOT zero). */
    ledgerProblem?: { code: string; message: string } | null;
  };
}

export interface ExaminerPreflightCheck {
  id: string;
  severity: string;
  ok: boolean;
  detail: string;
}

export interface ExaminerPreflightData {
  studyId: string;
  ok: boolean;
  status: string;
  blockers: ExaminerPreflightCheck[];
  warnings: ExaminerPreflightCheck[];
  checks: ExaminerPreflightCheck[];
}

export interface ExaminerReportData {
  studyId: string;
  report: {
    status: string;
    scope?: { executionMode?: string; controlArm?: string; treatmentArm?: string };
    examiner?: {
      experimentMode: string;
      interventionType: string;
      targetPrincipleId: string | null;
      primaryEndpoint: { id: string } | null;
      applicability: { applicablePairs: number; notApplicablePairs: number };
      itt: {
        plannedApplicablePairs: number;
        determinedPairs: number;
        unknownPairs: number;
        cells: Record<string, number>;
        pointEstimate: { status: string; value?: number; numerator?: number; denominator?: number };
        lowerBound: { status: string; value?: number };
        upperBound: { status: string; value?: number };
      };
      treatmentFidelity: {
        plannedTreatmentUnits: number;
        contextPresent: number;
        runtimeLoaded: number;
        actualInjectionRate: { status: string; value?: number };
        controlContamination: { units: number; ofControlChains: number };
        capacityEvictions: { units: number };
      };
      randomization: { strategy: string; verified: boolean } | null;
    } | null;
    dimensions?: Record<string, unknown>;
    limitations?: string[];
  };
  verification: { checks: { ok: boolean }[] };
  note: string;
}

export async function fetchExaminerOverview(): Promise<ApiResponse<ExaminerOverviewData>> {
  return request<ExaminerOverviewData>('/api/examiner/overview', undefined, (v) => {
    if (v !== null && typeof v === 'object' && Object.hasOwn(v, 'studies')) return v as ExaminerOverviewData;
    return null;
  });
}

export async function fetchExaminerPrinciples(): Promise<ApiResponse<{ principles: ExaminerPrincipleItem[] }>> {
  return request<{ principles: ExaminerPrincipleItem[] }>('/api/examiner/principles', undefined, (v) => {
    if (v && typeof v === 'object' && Array.isArray((v as { principles?: unknown }).principles)) return v as { principles: ExaminerPrincipleItem[] };
    return null;
  });
}

export async function createExaminerStudy(input: { targetPrincipleId: string; experimentMode: string; repetitionsPerCase: number; suiteKey?: string }): Promise<ApiResponse<{ studyId: string; experimentMode: string; plannedPairs: number | null; suiteKey?: string; productionSnapshotMarkers?: string[]; note: string }>> {
  return request<{ studyId: string; experimentMode: string; plannedPairs: number | null; suiteKey?: string; productionSnapshotMarkers?: string[]; note: string }>(
    '/api/examiner/studies',
    { method: 'POST', body: JSON.stringify(input) },
    (v) => {
      if (v && typeof (v as { studyId?: unknown }).studyId === 'string') return v as { studyId: string; experimentMode: string; plannedPairs: number | null; suiteKey?: string; productionSnapshotMarkers?: string[]; note: string };
      return null;
    },
  );
}

export async function fetchExaminerStudyStatus(studyId: string): Promise<ApiResponse<ExaminerStudyStatusData>> {
  return request<ExaminerStudyStatusData>(`/api/examiner/studies/${encodeURIComponent(studyId)}`, undefined, (v) => {
    if (v && typeof (v as { studyId?: unknown }).studyId === 'string') return v as ExaminerStudyStatusData;
    return null;
  });
}

export async function runExaminerPreflight(studyId: string): Promise<ApiResponse<ExaminerPreflightData>> {
  return request<ExaminerPreflightData>(`/api/examiner/studies/${encodeURIComponent(studyId)}/preflight`, { method: 'POST' }, (v) => {
    if (v && typeof (v as { ok?: unknown }).ok === 'boolean') return v as ExaminerPreflightData;
    return null;
  });
}

export async function runExaminerStudy(studyId: string): Promise<ApiResponse<{ units: { unit: unknown; state: string }[] }>> {
  return request<{ units: { unit: unknown; state: string }[] }>(`/api/examiner/studies/${encodeURIComponent(studyId)}/run`, { method: 'POST', body: JSON.stringify({ mode: 'offline-stub' }) }, (v) => {
    if (v && Array.isArray((v as { units?: unknown }).units)) return v as { units: { unit: unknown; state: string }[] };
    return null;
  });
}

export async function generateExaminerReport(studyId: string): Promise<ApiResponse<{ status: string; written: boolean }>> {
  return request<{ status: string; written: boolean }>(`/api/examiner/studies/${encodeURIComponent(studyId)}/report`, { method: 'POST' }, (v) => {
    if (v && typeof (v as { status?: unknown }).status === 'string') return v as { status: string; written: boolean };
    return null;
  });
}

export async function fetchExaminerReport(studyId: string): Promise<ApiResponse<ExaminerReportData>> {
  return request<ExaminerReportData>(`/api/examiner/studies/${encodeURIComponent(studyId)}/report`, undefined, (v) => {
    if (v && (v as { report?: unknown }).report) return v as ExaminerReportData;
    return null;
  });
}

// ── Examiner v0.10.1 (production evidence · suites · async runs) ────────────

export interface ExaminerEvidenceLaneStatus {
  status: string;
  reason?: string;
  nextAction?: string;
  /** Stable machine code for the degraded reason — UI copy keys off this. */
  reasonCode?: string;
}

export interface ExaminerEvidenceData {
  asOf: string;
  principleId: string;
  principle: {
    id: string;
    text: string;
    status: string;
    ruleCount: number;
    derivedFromPainIds: string[];
    evaluability: string;
    painPreventedCount: number;
    adherenceRate: number;
    valueScore: number;
    runtimeDeactivated?: boolean;
  };
  activation: ExaminerEvidenceLaneStatus & {
    prompt: { activationId: string; action: string; status: string; activatedAt: string | null; deactivatedAt: string | null; enforcement?: string; warning?: string }[];
    ruleCode: { activationId: string; action: string; mode?: string; status: string; enforcement?: string; targetRef: string; warning?: string }[];
    promptInjectionRoute?: unknown;
  };
  injection: {
    status: 'available' | 'degraded';
    globalReason?: string;
    reasonCode?: string;
    statuses: { activationId: string; status: string; inCurrentWindow?: boolean; costChars?: number; budget?: number; route?: string; reason?: string }[];
    budgetProvenance?: { capacitySource?: string; capacityStatus?: string; contextWindowTokens?: string; policyVersion?: string; fallbackReason?: string };
    warnings: string[];
  };
  receipts: ExaminerEvidenceLaneStatus & {
    effectCount: number;
    presenceCount: number;
    lastEffectAt?: string | null;
    /** ReceiptEvidenceCoverage — carries reasonCode/nextActionCode when degraded. */
    coverage?: { sourceStatus?: string; validationStatus?: string; reasonCode?: string; nextActionCode?: string } | null;
    events?: unknown[];
  };
  evidenceAudit: ExaminerEvidenceLaneStatus & {
    counts: { deliveries: number; applications: number; episodes: number; effects: number; outcomes: number };
    /** P1-3: pagination truth — hasMore=true means MORE records exist beyond this read. */
    pages?: Record<'delivery' | 'application' | 'behavior_episode' | 'effect' | 'outcome', { hasMore: boolean; nextCursor: { recordedAt: string; evidenceId: string } | null }>;
    anyHasMore?: boolean;
    deliveryConfirmations: { prepared: number; submitted: number; hostAccepted: number; contextPresent: number; runtimeLoaded: number };
    applicationProof: { agentClaimed: number; runtimeVerified: number };
    unresolvedReferences: number;
    capabilityDeclarations: { hostKind: string; capability: string; status: string; maxConfirmation?: string; note?: string }[];
    samples: {
      deliveries: { evidenceId: string; recordedAt: string; sourceKind: string; confirmation: string; outcome: string; targetKind: string }[];
      applications: { evidenceId: string; recordedAt: string; sourceKind: string; proofMethod: string; action: string }[];
      episodes: { evidenceId: string; recordedAt: string; sourceKind: string; summary: string }[];
      effects: { evidenceId: string; recordedAt: string; sourceKind: string; summary: string }[];
      outcomes: { evidenceId: string; recordedAt: string; sourceKind: string; summary: string }[];
    };
    asOf: string | null;
    coverage?: unknown;
  };
}

export async function fetchExaminerPrincipleEvidence(principleId: string): Promise<ApiResponse<ExaminerEvidenceData>> {
  return request<ExaminerEvidenceData>(`/api/examiner/principles/${encodeURIComponent(principleId)}/evidence`, undefined, (v) => {
    if (v && typeof (v as { principleId?: unknown }).principleId === 'string' && (v as { principle?: unknown }).principle) return v as ExaminerEvidenceData;
    return null;
  });
}

export interface ExaminerEligibilityCheck {
  id: string;
  status: 'PASS' | 'WARNING' | 'BLOCKED';
  reasonCode: string;
  detail: string | null;
  evidence: string[];
  nextAction: string | null;
}

export interface ExaminerEligibilityData {
  status: 'ELIGIBLE' | 'DEGRADED' | 'BLOCKED';
  principleId: string;
  /** Stable machine code of the first blocker (null when creatable). */
  reasonCode: string | null;
  blockingReasonCode: string | null;
  /** First actionable next step in English; the UI renders localized copy. */
  nextAction: string | null;
  summary: string;
  checks: ExaminerEligibilityCheck[];
  experimentMode: string;
  suiteKey: string;
  productionSnapshotMarkers: string[];
  note: string;
}

export async function fetchExaminerEligibility(
  principleId: string,
  options: { mode?: string; suiteKey?: string } = {},
): Promise<ApiResponse<ExaminerEligibilityData>> {
  const params = new URLSearchParams();
  if (options.mode !== undefined) params.set('mode', options.mode);
  if (options.suiteKey !== undefined) params.set('suite', options.suiteKey);
  const query = params.size > 0 ? `?${params.toString()}` : '';
  return request<ExaminerEligibilityData>(
    `/api/examiner/principles/${encodeURIComponent(principleId)}/eligibility${query}`,
    undefined,
    (v) => {
      if (!v || typeof v !== 'object') return null;
      const candidate = v as { status?: unknown; checks?: unknown };
      if (typeof candidate.status !== 'string' || !Array.isArray(candidate.checks)) return null;
      return v as ExaminerEligibilityData;
    },
  );
}

export interface ExaminerSuiteItem {
  key: string;
  title: string;
  description: string;
  caseCount: number;
  variantLabels: string[];
  goldProvenance: string;
  goldGate: string;
  suiteHash: string | null;
}

export async function fetchExaminerSuites(): Promise<ApiResponse<{ suites: ExaminerSuiteItem[]; note: string }>> {
  return request<{ suites: ExaminerSuiteItem[]; note: string }>('/api/examiner/suites', undefined, (v) => {
    if (v && Array.isArray((v as { suites?: unknown }).suites)) return v as { suites: ExaminerSuiteItem[]; note: string };
    return null;
  });
}

export interface ExaminerHostReadiness {
  host: string;
  maxProvableInjectionLevel: string;
  executionModes: string[];
  requirements: { id: string; detail: string }[];
  note: string;
}

export async function fetchExaminerHostReadiness(): Promise<ApiResponse<ExaminerHostReadiness>> {
  return request<ExaminerHostReadiness>('/api/examiner/hosts/openclaw/readiness', undefined, (v) => {
    if (v && typeof (v as { host?: unknown }).host === 'string' && Array.isArray((v as { requirements?: unknown }).requirements)) return v as ExaminerHostReadiness;
    return null;
  });
}

export interface ExaminerConsoleRunCheck {
  id: string;
  severity: string;
  ok: boolean;
  detail: string;
}

export interface ExaminerConsoleRun {
  runId: string;
  mode: string;
  status: 'RUNNING' | 'FINISHED' | 'FAILED' | 'ABANDONED';
  acceptedAt: string;
  finishedAt: string | null;
  outcome: string | null;
  reason: string | null;
  /** The dry-run checklist recorded on the terminal ledger event. */
  checks?: ExaminerConsoleRunCheck[];
}

export interface ExaminerProductionSnapshot {
  schema: string;
  asOf: string;
  targetPrincipleId: string;
  promptRoute: { status: string; routeName: string | null; note: string };
  budget: { chars: number | null; capacitySource: string | null; capacityStatus: string | null; policyVersion: string | null; unit: string };
  runtimeActivation: {
    /** P1-2: the activation read model verdict — degraded means UNKNOWN truth. */
    status?: 'ok' | 'degraded';
    reason?: string;
    nextAction?: string;
    promptActivePrincipleIds: string[];
    projectedInjectedPrincipleIds: string[] | null;
    ruleCodeActivations: { activationId: string; mode: string | null; status: string }[];
    /** P1-2: complete workspace-wide count (display list is capped at 50). */
    ruleCodeActivationTotal?: number;
  };
  ledgerActivePrincipleIds: string[];
  divergence: { activeInLedgerNotRuntime: string[]; activeInLedgerNotProjected: string[] | null };
  targetPrinciple: { runtimePromptActive: boolean; projectedInjected: boolean | null; ruleCodeActivationCount: number; ledgerRuleCount: number };
  experimentVsProduction: { studyBudgetChars: number; productionBudgetChars: number | null; markers: string[]; note: string };
}

export interface ExaminerAsyncRunAccepted {
  studyId: string;
  runId: string;
  mode: string;
  status: string;
  note: string;
}

export async function startExaminerAsyncRun(studyId: string, mode: 'host-dry-run' | 'f2-real-host'): Promise<ApiResponse<ExaminerAsyncRunAccepted>> {
  return request<ExaminerAsyncRunAccepted>(
    `/api/examiner/studies/${encodeURIComponent(studyId)}/run`,
    { method: 'POST', body: JSON.stringify({ mode }) },
    (v) => {
      if (v && typeof (v as { runId?: unknown }).runId === 'string') return v as ExaminerAsyncRunAccepted;
      return null;
    },
  );
}


