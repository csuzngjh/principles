/**
 * PD-Lab research budget/gate contract types (shared by the
 * `pd-lab-request-budget` io-seam modules).
 *
 * SPEC-PD-LAB-CORE-10 v0.3 §6.2/§6.3. This module deliberately holds the
 * type/contract surface ONLY: the two seam modules expose exactly one factory
 * each through their narrow subpaths (`./runtime/request-budget`,
 * `./runtime/research-send-gate`), and every type a caller might name lives
 * here where it stays core-internal. Rationale: the core export-surface gate
 * requires a live external consumer per admitted public symbol — the budget
 * types have none (scripts consume the factories and bind structurally), so
 * exporting them from the subpath modules would freeze a dead surface.
 * Internal consumers import the names from this file via relative paths.
 */
import type { FetchFunction } from '@earendil-works/pi-ai';

// ── request-budget ledger contracts ─────────────────────────────────────────

export const REQUEST_BUDGET_VERSION = 'pd-lab-request-budget.v1';

export const LEDGER_SCHEMA = 'pd-lab-request-budget-ledger.v1';

/** Research roles a send can be bound to (v0.3 §6.1: judge and generation
 *  permissions are separate; calibration is its own pre-approved purpose). */
export const BUDGET_ROLES = ['calibration', 'generation', 'judge', 'aux'] as const;
export type BudgetRole = (typeof BUDGET_ROLES)[number];

export type AttemptOutcomeStatus = 'sent' | 'failed' | 'unknown';

export interface RequestBudgetModelBinding {
  provider: string;
  modelId: string;
  version: string;
}

export interface RequestBudgetClaim {
  claimId: string;
  purpose: string;
  owner: string;
  at: string;
  costMicros?: number;
  /** v0.3: present on physical-attempt claims only. */
  attemptId?: string;
  role?: BudgetRole;
  model?: RequestBudgetModelBinding;
  endpoint?: string;
  parentStepId?: string;
  outcome?: {
    status: AttemptOutcomeStatus;
    at: string;
    httpStatus?: number;
    detailDigest?: string;
  };
}

export interface RequestBudgetStep {
  stepId: string;
  purpose: string;
  owner: string;
  at: string;
}

export interface RequestBudgetLedger {
  schemaVersion: typeof LEDGER_SCHEMA;
  requestCap: number;
  spent: number;
  claims: RequestBudgetClaim[];
  createdAt: string;
  costCapMicros?: number;
  reservedMicros?: number;
  roleCaps?: Partial<Record<BudgetRole, number>>;
  steps?: RequestBudgetStep[];
}

export interface RequestBudgetClient {
  ledgerPath: string;
  requestCap: number;
  spent(): number;
  remaining(): number;
  claim(input?: { costMicros?: number; purpose?: string }): { ok: true; claim: RequestBudgetClaim; spent: number; requestCap: number } | { ok: false; reasonCode: string; nextAction: string; spent?: number; requestCap?: number };
  claimAttempt(input: {
    role: BudgetRole;
    purpose?: string;
    model: RequestBudgetModelBinding;
    endpoint: string;
    costMicros: number;
    parentStepId?: string;
  }): { ok: true; claim: RequestBudgetClaim; spent: number; requestCap: number } | { ok: false; reasonCode: string; nextAction: string; spent?: number; requestCap?: number };
  recordStep(input: { purpose: string }): { stepId: string };
  settleAttempt(input: { claimId: string; status: AttemptOutcomeStatus; httpStatus?: number; detailDigest?: string }): { ok: true; claim: RequestBudgetClaim } | { ok: false; reasonCode: string; nextAction: string; kept?: RequestBudgetClaim['outcome'] };
  checkEmergencyStop(): { stopped: boolean; reason?: string; at?: string };
  requestEmergencyStop(input: { reason: string }): { ok: true } | { ok: false; reasonCode: string; kept?: { reason: string; at: string } };
  snapshot(): RequestBudgetLedger & { remaining: number };
}

// ── research send gate contracts ────────────────────────────────────────────

export const RESEARCH_SEND_GATE_VERSION = 'pd-lab-research-send-gate.v1';

/** Revocation registry schema shared with scripts/dev/pd-lab/decision-revocations.json. */
export const REVOCATION_SCHEMA = 'pd-lab-decision-revocations.v1';

export interface RevocationEntry {
  decisionId: string;
  revokedAt: string;
  reason?: string;
}

export interface ResearchSendBinding {
  /** Batch identity the gate is bound to; recorded on every attempt claim. */
  batchId: string;
  role: BudgetRole;
  purpose: string;
  model: RequestBudgetModelBinding;
  /** The single https endpoint attempts may target. */
  endpoint: string;
  window: { effectiveAt: string; expiresAt: string };
  /** Decision ids whose revocation status must stay fresh at every send. */
  decisionRefs: string[];
  /** Per-attempt maximum charge in millionths of the D2 currency. */
  costMicrosMax: number;
}

/** Minimal budget surface the gate needs (satisfied by createRequestBudget). */
export interface ResearchSendGateBudget {
  claimAttempt(input: {
    role: BudgetRole;
    purpose?: string;
    model: RequestBudgetModelBinding;
    endpoint: string;
    costMicros: number;
    parentStepId?: string;
  }): { ok: true; claim: { claimId: string; attemptId?: string } } | { ok: false; reasonCode: string; nextAction: string; spent?: number; requestCap?: number };
  settleAttempt(input: { claimId: string; status: 'sent' | 'failed' | 'unknown'; httpStatus?: number; detailDigest?: string }): { ok: true; claim: unknown } | { ok: false; reasonCode: string; nextAction: string; kept?: unknown };
  checkEmergencyStop(): { stopped: boolean; reason?: string; at?: string };
}

export class ResearchSendRefusal extends Error {
  readonly reasonCode: string;
  readonly attemptId?: string;
  constructor(reasonCode: string, message: string, attemptId?: string) {
    super(message);
    this.name = 'ResearchSendRefusal';
    this.reasonCode = reasonCode;
    this.attemptId = attemptId;
  }
}

export interface ResearchSendGateInput {
  budget: ResearchSendGateBudget;
  binding: ResearchSendBinding;
  innerFetch: FetchFunction;
  /** Fresh-read revocation registry path; when omitted, revocation checking is skipped. */
  revocationRegistryPath?: string;
  now?: () => Date;
  parentStepId?: string;
}
