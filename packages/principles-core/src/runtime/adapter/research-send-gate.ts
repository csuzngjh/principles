/**
 * Research send gate (SPEC-PD-LAB-CORE-10 v0.3 §6.2).
 *
 * A FetchFunction wrapper installed as the LAST position that can stop a
 * send: it is handed to PiAiRuntimeAdapterConfig.fetch / L2AgentLoopAdapter
 * config.fetch / probe calls so authorization and budget cover EVERY actual
 * wire attempt. Production behavior is unchanged — the gate exists only when
 * a research caller constructs and injects it.
 *
 * Per physical attempt the gate:
 *  1. refuses while an emergency stop is active (v0.3 §6.2-6);
 *  2. re-verifies the authorization window from a trusted clock (§6.2-3);
 *  3. re-reads the decision revocation registry and refuses if any bound
 *     decision has been revoked (freshness checked at send time, not at
 *     gate-construction time, §6.2-4/6);
 *  4. atomically reserves one attempt (independent attemptId, role, model,
 *     endpoint — shared cap + role sub-limits, §6.2-4/5);
 *  5. performs exactly ONE inner send with redirects refused (opaque
 *     redirect responses settle failed and are never followed, §6.2-4);
 *  6. persists the outcome (sent / failed / unknown). A network error or
 *     abort before a response settles `unknown` and KEEPS the reservation —
 *     no auto-refund, no blind resend (§6.2-6).
 *
 * Error messages carry attempt ids and reason codes only — never request
 * bodies, credentials or response payloads (§6.2-4).
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { FetchFunction } from '@earendil-works/pi-ai';
import { BUDGET_ROLES, type BudgetRole, type RequestBudgetModelBinding } from '../request-budget.js';

export const RESEARCH_SEND_GATE_VERSION = 'pd-lab-research-send-gate.v1';

/** Revocation registry schema shared with scripts/dev/pd-lab/decision-revocations.json. */
const REVOCATION_SCHEMA = 'pd-lab-decision-revocations.v1';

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

function readRevocationsFresh(registryPath: string): RevocationEntry[] {
  let raw: string;
  try {
    raw = readFileSync(registryPath, 'utf8');
  } catch (error) {
    throw new ResearchSendRefusal(
      'REVOCATION_REGISTRY_UNREADABLE',
      `research-send-gate: revocation registry ${registryPath} is unreadable: ${(error as Error).message} [nextAction: stop — never send against an unverifiable revocation state]`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new ResearchSendRefusal('REVOCATION_REGISTRY_UNREADABLE', `research-send-gate: revocation registry ${registryPath} is not valid JSON [nextAction: stop and quarantine]`);
  }
  const registry = parsed as { schemaVersion?: unknown; entries?: unknown };
  if (registry.schemaVersion !== REVOCATION_SCHEMA || !Array.isArray(registry.entries)) {
    throw new ResearchSendRefusal('REVOCATION_REGISTRY_UNREADABLE', `research-send-gate: revocation registry ${registryPath} must be ${REVOCATION_SCHEMA} with an entries array [nextAction: stop]`);
  }
  return registry.entries as RevocationEntry[];
}

function assertRevocationsFresh(registryPath: string, decisionRefs: string[]): void {
  const entries = readRevocationsFresh(registryPath);
  const revoked = new Map<string, RevocationEntry>();
  for (const entry of entries) {
    if (entry && typeof entry.decisionId === 'string' && typeof entry.revokedAt === 'string' && !Number.isNaN(Date.parse(entry.revokedAt))) {
      revoked.set(entry.decisionId, entry);
    }
  }
  for (const ref of decisionRefs) {
    const hit = revoked.get(ref);
    if (hit) {
      throw new ResearchSendRefusal(
        'DECISION_REVOKED',
        `research-send-gate: decision ${ref} was revoked at ${hit.revokedAt}${hit.reason ? ` (${hit.reason})` : ''} — zero sends; isolate the batch and notify the Owner [nextAction: stop]`,
      );
    }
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

/**
 * Build a gated FetchFunction. The returned function performs the full
 * §6.2 sequence for every invocation and must be the ONLY path by which the
 * caller reaches the network.
 */
export function createResearchSendGateFetch(input: ResearchSendGateInput): FetchFunction {
  const { budget, binding, innerFetch, revocationRegistryPath, parentStepId } = input;
  const now = input.now ?? (() => new Date());
  for (const [field, value] of [
    ['batchId', binding.batchId],
    ['purpose', binding.purpose],
  ] as const) {
    if (typeof value !== 'string' || value.trim() === '') {
      throw new TypeError(`createResearchSendGateFetch: binding.${field} must be a non-empty string`);
    }
  }
  if (!(BUDGET_ROLES as readonly string[]).includes(binding.role)) {
    throw new TypeError(`createResearchSendGateFetch: binding.role must be one of ${BUDGET_ROLES.join('/')}`);
  }
  if (typeof binding.endpoint !== 'string' || !binding.endpoint.startsWith('https://')) {
    throw new TypeError('createResearchSendGateFetch: binding.endpoint must be an https URL');
  }
  if (!Number.isSafeInteger(binding.costMicrosMax) || binding.costMicrosMax < 1) {
    throw new TypeError('createResearchSendGateFetch: binding.costMicrosMax must be an integer >= 1');
  }
  if (typeof innerFetch !== 'function') {
    throw new TypeError('createResearchSendGateFetch: innerFetch must be a function');
  }
  const effectiveAt = Date.parse(binding.window.effectiveAt);
  const expiresAt = Date.parse(binding.window.expiresAt);
  if (Number.isNaN(effectiveAt) || Number.isNaN(expiresAt) || effectiveAt >= expiresAt) {
    throw new TypeError('createResearchSendGateFetch: binding.window must be a forward interval');
  }

  return async function gatedFetch(url, init) {
    // 1. emergency stop — checked fresh on EVERY attempt.
    const stop = budget.checkEmergencyStop();
    if (stop.stopped) {
      throw new ResearchSendRefusal('EMERGENCY_STOP_ACTIVE', `research-send-gate: emergency stop active since ${stop.at} (${stop.reason}) — zero sends [nextAction: operator reconciles before any further attempt]`);
    }
    // 2. authorization window from the trusted clock.
    const instant = now().getTime();
    if (!(effectiveAt <= instant && instant < expiresAt)) {
      throw new ResearchSendRefusal('AUTHORIZATION_WINDOW_EXPIRED', `research-send-gate: binding window ${binding.window.effectiveAt}..${binding.window.expiresAt} does not cover ${new Date(instant).toISOString()} [nextAction: renew through the D2 approval chain]`);
    }
    // 3. revocation freshness — re-read per attempt, never cached.
    if (revocationRegistryPath !== undefined) {
      assertRevocationsFresh(revocationRegistryPath, binding.decisionRefs);
    }
    // Target check: the gate only fires at its bound endpoint.
    const target = typeof url === 'string' ? url : url instanceof globalThis.URL ? url.toString() : url.url;
    if (target !== binding.endpoint) {
      throw new ResearchSendRefusal('ENDPOINT_REFUSED', `research-send-gate: attempt target ${target} is not the authorized endpoint ${binding.endpoint} [nextAction: correct the model binding]`);
    }
    // 4. atomic reservation for THIS physical attempt.
    const reservation = budget.claimAttempt({
      role: binding.role,
      purpose: binding.purpose,
      model: binding.model,
      endpoint: binding.endpoint,
      costMicros: binding.costMicrosMax,
      ...(parentStepId === undefined ? {} : { parentStepId }),
    });
    if (!reservation.ok) {
      throw new ResearchSendRefusal(reservation.reasonCode, `research-send-gate: reservation refused (${reservation.reasonCode}) — zero sends [nextAction: ${reservation.nextAction}]`);
    }
    const attemptId = reservation.claim.attemptId ?? reservation.claim.claimId;
    const settleDigest = (detail: string) => createHash('sha256').update(detail).digest('hex');
    try {
      // 5. exactly ONE inner send; redirects are captured and refused, never
      // followed (uncontrolled redirect = uncontrolled egress).
      const response = await innerFetch(url, { ...init, redirect: 'manual' });
      const {status} = response;
      if ([301, 302, 303, 307, 308].includes(status)) {
        budget.settleAttempt({ claimId: reservation.claim.claimId, status: 'failed', httpStatus: status, detailDigest: settleDigest('redirect-refused') });
        throw new ResearchSendRefusal('REDIRECT_REFUSED', `research-send-gate: attempt ${attemptId} received redirect ${status} — uncontrolled egress is refused, never followed [nextAction: pin the endpoint]`, attemptId);
      }
      // 6. a response arrived: outcome known, reservation stands as charged.
      budget.settleAttempt({ claimId: reservation.claim.claimId, status: 'sent', httpStatus: status });
      return response;
    } catch (error) {
      if (error instanceof ResearchSendRefusal) throw error;
      // Network error / abort before a response: outcome unknown. The
      // reservation is KEPT — payment state is uncertain until an operator
      // reconciles. No auto-refund, no blind resend (§6.2-6).
      budget.settleAttempt({
        claimId: reservation.claim.claimId,
        status: 'unknown',
        detailDigest: settleDigest(error instanceof Error ? `${error.name}: ${error.message}` : 'non-error throw'),
      });
      throw new ResearchSendRefusal('ATTEMPT_OUTCOME_UNKNOWN', `research-send-gate: attempt ${attemptId} ended without a response — reservation kept for reconciliation, resend requires a fresh authorization [nextAction: reconcile the ledger]`, attemptId);
    }
  };
}
