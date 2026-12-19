/**
 * PD-Lab request budget — atomic pre-deduction ledger (canonical engine).
 *
 * SPEC-PD-LAB-CORE-10 v0.3 §6.2/§6.3: BEFORE every externally-visible
 * model-facing request the caller atomically reserves one unit from the
 * shared request cap. Deduction is a locked read-modify-rename: two processes
 * can never both hold the same unit, a crashed holder's claim is durable on
 * disk (restart safe), and an exhausted cap refuses with a structured reason
 * so the caller sends NOTHING (zero external sends past the cap).
 *
 * v0.3 extensions over the v0.2 ledger (same schemaVersion, additive fields):
 *  - attempt claims (`claimAttempt`): every PHYSICAL wire attempt carries its
 *    own attemptId, role (calibration/generation/judge/aux), model binding and
 *    endpoint, so one CLI logical step can never cover several sends and the
 *    same call is never charged twice (§6.2-5). Role sub-limits (`roleCaps`)
 *    are enforced on top of the shared cap.
 *  - outcome settlement (`settleAttempt`): sent/failed/unknown evidence is
 *    persisted per attempt. There is NO refund and NO auto-retry: an unknown
 *    outcome keeps its reservation until an operator reconciles (§6.2-6).
 *  - emergency stop (`requestEmergencyStop`): a stop marker next to the
 *    ledger refuses every further claim. It stops the NEXT send; it never
 *    claims that already-sent data can be recalled (§6.2-6).
 *  - logical step records (`recordStep`): CLI-level steps are recorded for
 *    reconciliation but are NOT counted in `spent` — only physical attempts
 *    consume budget.
 *
 * Historical note: this engine previously lived at
 * scripts/dev/pd-lab/request-budget.mjs (v0.2). It moved here so the pd-cli
 * child process can attach to the SAME ledger semantics as the harness
 * (v0.3 §6.2-1: authorization must cover every actual send) without a second
 * ledger implementation.
 */
import fs from 'node:fs';
import path from 'node:path';

export const REQUEST_BUDGET_VERSION = 'pd-lab-request-budget.v1';

const LEDGER_SCHEMA = 'pd-lab-request-budget-ledger.v1';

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

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validModelBinding(model: unknown): boolean {
  return (
    isPlainObject(model) &&
    typeof model.provider === 'string' && model.provider.trim() !== '' &&
    typeof model.modelId === 'string' && model.modelId.trim() !== '' &&
    typeof model.version === 'string' && model.version.trim() !== ''
  );
}

function validStopMarker(raw: string): boolean {
  try {
    const marker = JSON.parse(raw) as unknown;
    return isPlainObject(marker) &&
      typeof marker.reason === 'string' && marker.reason.trim() !== '' &&
      !Number.isNaN(Date.parse(String(marker.at)));
  } catch {
    return false;
  }
}

function assertLedgerShape(ledger: unknown): string | null {
  if (!isPlainObject(ledger)) return 'ledger must be an object';
  if (ledger.schemaVersion !== LEDGER_SCHEMA) return `schemaVersion must be ${LEDGER_SCHEMA}`;
  const { requestCap, spent, claims, costCapMicros, reservedMicros, roleCaps, steps } = ledger;
  if (typeof requestCap !== 'number' || !Number.isInteger(requestCap) || requestCap < 1) return 'requestCap must be an integer >= 1';
  if (typeof spent !== 'number' || !Number.isInteger(spent) || spent < 0) return 'spent must be a non-negative integer';
  if (spent > requestCap) return 'spent must never exceed requestCap';
  if (!Array.isArray(claims) || claims.length !== spent) {
    return 'claims must have unique ids and match spent';
  }
  const claimIds = new Set<string>();
  const attemptIds = new Set<string>();
  let reservedTotal = 0;
  for (const rawClaim of claims) {
    if (!isPlainObject(rawClaim) || typeof rawClaim.claimId !== 'string') {
      return 'claims must have unique ids and match spent';
    }
    if (claimIds.has(rawClaim.claimId)) {
      return 'claims must have unique ids and match spent';
    }
    claimIds.add(rawClaim.claimId);
    if (costCapMicros !== undefined) {
      if (typeof rawClaim.costMicros !== 'number' || !Number.isSafeInteger(rawClaim.costMicros) || rawClaim.costMicros < 1) {
        return 'invalid cost reservations';
      }
      reservedTotal += rawClaim.costMicros;
    }
    if (typeof rawClaim.attemptId === 'string') {
      if (attemptIds.has(rawClaim.attemptId)) return 'attemptIds must be unique across claims';
      attemptIds.add(rawClaim.attemptId);
    }
    if (rawClaim.outcome !== undefined) {
      if (!isPlainObject(rawClaim.outcome)) return 'claim outcome status must be sent/failed/unknown';
      const { status, at } = rawClaim.outcome;
      if (typeof status !== 'string' || !['sent', 'failed', 'unknown'].includes(status)) {
        return 'claim outcome status must be sent/failed/unknown';
      }
      if (typeof at !== 'string' || Number.isNaN(Date.parse(at))) return 'claim outcome at must be an ISO time';
      if (rawClaim.attemptId === undefined) return 'only attempt claims can carry an outcome';
    }
  }
  if (costCapMicros !== undefined) {
    if (typeof costCapMicros !== 'number' || !Number.isSafeInteger(costCapMicros) ||
        typeof reservedMicros !== 'number' || !Number.isSafeInteger(reservedMicros) ||
        reservedMicros < 0 || reservedMicros > costCapMicros ||
        reservedTotal !== reservedMicros) {
      return 'invalid cost reservations';
    }
  }
  // v0.3 additive fields — validated whenever present.
  if (roleCaps !== undefined) {
    if (!isPlainObject(roleCaps)) return 'roleCaps must be an object';
    for (const [role, cap] of Object.entries(roleCaps)) {
      if (!(BUDGET_ROLES as readonly string[]).includes(role)) return `unknown role '${role}' in roleCaps`;
      if (typeof cap !== 'number' || !Number.isInteger(cap) || cap < 0) return 'roleCaps entries must be integers >= 0';
      if (cap > requestCap) return 'roleCaps entries must not exceed requestCap';
    }
  }
  if (steps !== undefined) {
    if (!Array.isArray(steps)) return 'steps must have unique non-empty stepIds';
    const stepIds = new Set<string>();
    for (const rawStep of steps) {
      if (!isPlainObject(rawStep) || typeof rawStep.stepId !== 'string' || rawStep.stepId.trim() === '') {
        return 'steps must have unique non-empty stepIds';
      }
      if (stepIds.has(rawStep.stepId)) return 'steps must have unique non-empty stepIds';
      stepIds.add(rawStep.stepId);
    }
  }
  return null;
}

function readLedger(ledgerPath: string): RequestBudgetLedger | null {
  let raw: string;
  try {
    raw = fs.readFileSync(ledgerPath, 'utf8');
  } catch (error) {
    if ((error as { code?: string }).code === 'ENOENT') return null;
    throw new Error(`request-budget: ledger ${ledgerPath} is unreadable: ${(error as Error).message} [nextAction: repair or remove the ledger before running]`, { cause: error });
  }
  let ledger: unknown;
  try {
    ledger = JSON.parse(raw);
  } catch (error) {
    throw new Error(`request-budget: ledger ${ledgerPath} is not valid JSON [nextAction: quarantine the file and start a fresh ledger]`, { cause: error });
  }
  const shapeProblem = assertLedgerShape(ledger);
  if (shapeProblem) {
    throw new Error(`request-budget: ledger ${ledgerPath} invalid: ${shapeProblem} [nextAction: quarantine the file — never rewrite a foreign ledger]`);
  }
  return ledger as RequestBudgetLedger;
}

function readStopMarker(ledgerPath: string): { reason: string; at: string } | null {
  let raw: string;
  try {
    raw = fs.readFileSync(ledgerPath + '.stop', 'utf8');
  } catch (error) {
    if ((error as { code?: string }).code === 'ENOENT') return null;
    throw new Error(`request-budget: stop marker ${ledgerPath}.stop is unreadable: ${(error as Error).message} [nextAction: repair or remove the marker]`, { cause: error });
  }
  if (!validStopMarker(raw)) {
    throw new Error(`request-budget: stop marker ${ledgerPath}.stop is malformed [nextAction: quarantine the marker — never reinterpret an unreadable stop]`);
  }
  return JSON.parse(raw) as { reason: string; at: string };
}

// Both creators and claimants hold the same lock. Never steal a stale lock:
// after a crash an operator must reconcile the durable ledger before reuse.
function exclusive<T>(file: string, operation: () => T): T {
  const lock = file + '.lock';
  const until = Date.now() + 5000;
  const signal = new Int32Array(new SharedArrayBuffer(4));
  for (;;) {
    try {
      fs.mkdirSync(lock);
      break;
    } catch (error) {
      if ((error as { code?: string }).code !== 'EEXIST') throw error;
      if (Date.now() >= until) throw new Error('BUDGET_LOCK_BUSY: reconcile outstanding claims before retry', { cause: error });
      Atomics.wait(signal, 0, 0, 10);
    }
  }
  try { return operation(); } finally { fs.rmdirSync(lock); }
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

/**
 * Create (or attach to) a request-budget ledger.
 *
 * @param input.ledgerPath - controlled path for the ledger file
 * @param input.requestCap - required when creating; must match when attaching
 * @param input.costCapMicros - cap in millionths of the D2 currency
 * @param input.roleCaps - optional per-role attempt sub-limits (v0.3 §6.2-5)
 * @param input.owner - debug label recorded on claims
 */
export function createRequestBudget(input: {
  ledgerPath: string;
  requestCap?: number;
  costCapMicros?: number;
  roleCaps?: Partial<Record<BudgetRole, number>>;
  owner?: string;
}): RequestBudgetClient {
  const { ledgerPath, requestCap, costCapMicros, roleCaps, owner = 'unspecified' } = input;
  if (typeof ledgerPath !== 'string' || ledgerPath === '') {
    throw new TypeError('createRequestBudget: ledgerPath must be a non-empty string');
  }
  fs.mkdirSync(path.dirname(ledgerPath), { recursive: true });
  const ledger = exclusive(ledgerPath, () => {
    const current = readLedger(ledgerPath);
    if (current) {
      if (requestCap !== undefined && requestCap !== current.requestCap) throw new Error('REQUEST_CAP_MISMATCH');
      if (costCapMicros !== undefined && current.costCapMicros !== costCapMicros) throw new Error('COST_CAP_MISMATCH');
      if (roleCaps !== undefined && JSON.stringify(current.roleCaps ?? null) !== JSON.stringify(roleCaps)) throw new Error('ROLE_CAPS_MISMATCH');
      return current;
    }
    if (!Number.isSafeInteger(requestCap) || (requestCap ?? 0) < 1) throw new TypeError('requestCap must be an integer >= 1');
    const initial: RequestBudgetLedger = {
      schemaVersion: LEDGER_SCHEMA,
      requestCap: requestCap as number,
      spent: 0,
      claims: [],
      createdAt: new Date().toISOString(),
    };
    if (costCapMicros !== undefined) {
      if (!Number.isSafeInteger(costCapMicros) || costCapMicros < 1) throw new TypeError('invalid cost cap');
      Object.assign(initial, { costCapMicros, reservedMicros: 0 });
    }
    if (roleCaps !== undefined) {
      const probe: RequestBudgetLedger = { ...initial, roleCaps };
      const shapeProblem = assertLedgerShape(probe);
      if (shapeProblem) throw new TypeError(`invalid roleCaps: ${shapeProblem}`);
      initial.roleCaps = roleCaps;
    }
    fs.writeFileSync(ledgerPath, JSON.stringify(initial), { flag: 'wx', flush: true });
    return initial;
  });
  const readCurrent = (): RequestBudgetLedger => {
    const current = readLedger(ledgerPath);
    if (current === null) throw new Error('BUDGET_LEDGER_CHANGED: the ledger file disappeared mid-operation [nextAction: stop and reconcile]');
    return current;
  };
  const stopRefusal = () => {
    const marker = readStopMarker(ledgerPath);
    return marker === null ? null : {
      ok: false as const,
      reasonCode: 'EMERGENCY_STOP_ACTIVE',
      nextAction: `emergency stop recorded ${marker.at} (${marker.reason}) — the next send is blocked; reconcile with the operator before any further claim`,
    };
  };
  const persistClaim = (current: RequestBudgetLedger, claim: RequestBudgetClaim) => {
    const next: RequestBudgetLedger = {
      ...current,
      ...(current.costCapMicros === undefined ? {} : { reservedMicros: (current.reservedMicros ?? 0) + (claim.costMicros ?? 0) }),
      spent: current.spent + 1,
      claims: [...current.claims, claim],
    };
    const tmp = ledgerPath + '.' + claim.claimId + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(next), { flag: 'wx', flush: true });
    fs.renameSync(tmp, ledgerPath);
    return { ok: true as const, claim, spent: next.spent, requestCap: next.requestCap };
  };
  const budget: RequestBudgetClient = {
    ledgerPath,
    requestCap: ledger.requestCap,
    spent: () => readCurrent().spent,
    remaining: () => readCurrent().requestCap - readCurrent().spent,
    /**
     * Atomically deduct ONE request unit. Returns {ok:true, claim} or
     * {ok:false, reasonCode, nextAction}. NEVER sends anything itself — the
     * caller must treat ok:false as "do not make the external call".
     */
    claim({ costMicros, purpose = 'unspecified' } = {}) {
      const stopped = stopRefusal();
      if (stopped) return stopped;
      return exclusive(ledgerPath, () => {
        const current = readCurrent();
        if (current.requestCap !== ledger.requestCap || current.createdAt !== ledger.createdAt || current.costCapMicros !== ledger.costCapMicros) {
          throw new Error('BUDGET_LEDGER_CHANGED');
        }
        if (current.spent >= current.requestCap) {
          return {
            ok: false as const,
            reasonCode: 'REQUEST_BUDGET_EXHAUSTED',
            nextAction: `request cap ${current.requestCap} fully consumed — zero external sends past the cap; raise the cap only through the D2 approval chain`,
            spent: current.spent,
            requestCap: current.requestCap,
          };
        }
        if (current.costCapMicros !== undefined && (!Number.isSafeInteger(costMicros) || (costMicros ?? 0) < 1 ||
            (current.reservedMicros ?? 0) + (costMicros ?? 0) > current.costCapMicros)) {
          return { ok: false as const, reasonCode: 'COST_CAP_REFUSED', nextAction: 'verify per-request maximum charge and D2 cap' };
        }
        const claim: RequestBudgetClaim = {
          ...(current.costCapMicros === undefined ? {} : { costMicros: costMicros }),
          claimId: `claim-${current.spent + 1}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
          purpose,
          owner,
          at: new Date().toISOString(),
        };
        return persistClaim(current, claim);
      });
    },
    /**
     * v0.3 §6.2-4/5: atomically reserve one PHYSICAL attempt with its role,
     * model binding, endpoint and attemptId. A claim whose role would exceed
     * its role sub-limit refuses while the shared cap still has room.
     */
    claimAttempt({ role, purpose = 'unspecified', model, endpoint, costMicros, parentStepId }) {
      const stopped = stopRefusal();
      if (stopped) return stopped;
      if (!(BUDGET_ROLES as readonly string[]).includes(role)) {
        return { ok: false as const, reasonCode: 'ROLE_INVALID', nextAction: `role must be one of ${BUDGET_ROLES.join('/')}` };
      }
      if (!validModelBinding(model)) {
        return { ok: false as const, reasonCode: 'MODEL_BINDING_INVALID', nextAction: 'model must carry provider/modelId/version' };
      }
      if (typeof endpoint !== 'string' || !endpoint.startsWith('https://')) {
        return { ok: false as const, reasonCode: 'ENDPOINT_REFUSED', nextAction: 'only explicit https endpoints are sendable through the research gate' };
      }
      return exclusive(ledgerPath, () => {
        const current = readCurrent();
        if (current.requestCap !== ledger.requestCap || current.createdAt !== ledger.createdAt || current.costCapMicros !== ledger.costCapMicros) {
          throw new Error('BUDGET_LEDGER_CHANGED');
        }
        // roleCaps drift only matters when THIS client was created with a
        // roleCaps expectation; attaching without restating them is legal.
        if (roleCaps !== undefined && JSON.stringify(current.roleCaps ?? null) !== JSON.stringify(roleCaps)) {
          throw new Error('BUDGET_LEDGER_CHANGED');
        }
        if (current.spent >= current.requestCap) {
          return {
            ok: false as const,
            reasonCode: 'REQUEST_BUDGET_EXHAUSTED',
            nextAction: `request cap ${current.requestCap} fully consumed — zero external sends past the cap; raise the cap only through the D2 approval chain`,
            spent: current.spent,
            requestCap: current.requestCap,
          };
        }
        if (current.roleCaps !== undefined) {
          const used = current.claims.filter(one => one.role === role).length;
          const cap = current.roleCaps[role];
          if (cap !== undefined && used >= cap) {
            return {
              ok: false as const,
              reasonCode: 'ROLE_BUDGET_EXHAUSTED',
              nextAction: `role '${role}' sub-limit ${cap} consumed (${used} attempts) — raise only through the D2 approval chain`,
              spent: current.spent,
              requestCap: current.requestCap,
            };
          }
        }
        if (current.costCapMicros !== undefined && (!Number.isSafeInteger(costMicros) || costMicros < 1 ||
            (current.reservedMicros ?? 0) + costMicros > current.costCapMicros)) {
          return { ok: false as const, reasonCode: 'COST_CAP_REFUSED', nextAction: 'verify per-request maximum charge and D2 cap' };
        }
        const claim: RequestBudgetClaim = {
          ...(current.costCapMicros === undefined ? {} : { costMicros }),
          claimId: `claim-${current.spent + 1}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
          attemptId: `attempt-${current.spent + 1}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
          role,
          model: { provider: model.provider, modelId: model.modelId, version: model.version },
          endpoint,
          ...(parentStepId === undefined ? {} : { parentStepId }),
          purpose,
          owner,
          at: new Date().toISOString(),
        };
        return persistClaim(current, claim);
      });
    },
    /**
     * Record a logical CLI step for reconciliation. Steps are NOT charged —
     * only physical attempts consume budget (v0.3 §6.2-5).
     */
    recordStep({ purpose }) {
      return exclusive(ledgerPath, () => {
        const current = readCurrent();
        const step: RequestBudgetStep = {
          stepId: `step-${(current.steps?.length ?? 0) + 1}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
          purpose,
          owner,
          at: new Date().toISOString(),
        };
        const next: RequestBudgetLedger = { ...current, steps: [...(current.steps ?? []), step] };
        const tmp = ledgerPath + '.' + step.stepId + '.tmp';
        fs.writeFileSync(tmp, JSON.stringify(next), { flag: 'wx', flush: true });
        fs.renameSync(tmp, ledgerPath);
        return { stepId: step.stepId };
      });
    },
    /**
     * v0.3 §6.2-6: persist the outcome of one attempt. Conditional write —
     * applies only to attempt claims without an outcome; an already-settled
     * attempt is never rewritten (kept-not-applied).
     */
    settleAttempt({ claimId, status, httpStatus, detailDigest }) {
      return exclusive(ledgerPath, () => {
        const current = readCurrent();
        const index = current.claims.findIndex(entry => entry.claimId === claimId);
        const claim = index >= 0 ? current.claims[index] : undefined;
        if (claim === undefined) {
          return { ok: false as const, reasonCode: 'CLAIM_NOT_FOUND', nextAction: 'settle only claims from this ledger' };
        }
        if (claim.attemptId === undefined) {
          return { ok: false as const, reasonCode: 'CLAIM_NOT_AN_ATTEMPT', nextAction: 'legacy unit claims are immutable; use attempt claims for outcome evidence' };
        }
        if (claim.outcome !== undefined) {
          return { ok: false as const, reasonCode: 'ATTEMPT_ALREADY_SETTLED', nextAction: 'kept-not-applied; reconcile the existing outcome instead', kept: claim.outcome };
        }
        const settled: RequestBudgetClaim = {
          ...claim,
          outcome: {
            status,
            at: new Date().toISOString(),
            ...(httpStatus === undefined ? {} : { httpStatus }),
            ...(detailDigest === undefined ? {} : { detailDigest }),
          },
        };
        const claims = current.claims.slice();
        claims[index] = settled;
        const next: RequestBudgetLedger = { ...current, claims };
        const tmp = ledgerPath + '.' + claim.attemptId + '.settle.tmp';
        fs.writeFileSync(tmp, JSON.stringify(next), { flag: 'wx', flush: true });
        fs.renameSync(tmp, ledgerPath);
        return { ok: true as const, claim: settled };
      });
    },
    checkEmergencyStop() {
      const marker = readStopMarker(ledgerPath);
      return marker === null ? { stopped: false } : { stopped: true, reason: marker.reason, at: marker.at };
    },
    /**
     * v0.3 §6.2-6: an emergency stop blocks the NEXT send. It never claims
     * already-sent data can be recalled. Write-once: re-requesting a stop
     * keeps the first marker (kept-not-applied).
     */
    requestEmergencyStop({ reason }) {
      if (typeof reason !== 'string' || reason.trim() === '') {
        return { ok: false as const, reasonCode: 'STOP_REASON_REQUIRED', nextAction: 'state why the batch is stopped' };
      }
      const marker = { reason, at: new Date().toISOString() };
      try {
        fs.writeFileSync(ledgerPath + '.stop', JSON.stringify(marker), { flag: 'wx', flush: true });
        return { ok: true as const };
      } catch (error) {
        if ((error as { code?: string }).code !== 'EEXIST') throw error;
        const existing = readStopMarker(ledgerPath);
        return { ok: false as const, reasonCode: 'STOP_ALREADY_ACTIVE', kept: existing ?? undefined, nextAction: 'kept-not-applied; the first stop governs' };
      }
    },
    /** Read-only view for reports. */
    snapshot() {
      const current = readCurrent();
      return { ...current, remaining: current.requestCap - current.spent };
    },
  };
  return budget;
}
