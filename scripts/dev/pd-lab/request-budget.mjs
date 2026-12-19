// PD-Lab CORE-10 request budget — atomic pre-deduction ledger
// (SPEC-PD-LAB-CORE-10-v0.2 §9.3, acceptance row T06 "硬限额并发竞争…额度
// 不足零外发").
//
// Contract: BEFORE every externally-visible model-facing request, the caller
// atomically deducts one unit from the shared request cap. Deduction is a
// locked read-modify-rename: two processes can never both
// hold the same unit, a crashed holder's claim is durable on disk (restart
// safe), and an exhausted cap refuses with a structured reason so the caller
// sends NOTHING (zero external sends past the cap).
//
// The ledger is a small JSON file at an execution-side controlled path. The
// harness points at it through PD_LAB_REQUEST_BUDGET_FILE; without the
// variable set, budget enforcement is OFF and the authorized execution side
// is expected to configure it for any real (D2-carrying) run.
//
// This module OWNS file I/O for the ledger only. Every other PD-Lab scoring
// module stays pure.

import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { qualifyT6 } from './t6-qualification.mjs';

export const REQUEST_BUDGET_VERSION = 'pd-lab-request-budget.v1';

const LEDGER_SCHEMA = 'pd-lab-request-budget-ledger.v1';

function assertLedgerShape(ledger) {
  if (!ledger || typeof ledger !== 'object') return 'ledger must be an object';
  if (ledger.schemaVersion !== LEDGER_SCHEMA) return `schemaVersion must be ${LEDGER_SCHEMA}`;
  if (!Number.isInteger(ledger.requestCap) || ledger.requestCap < 1) return 'requestCap must be an integer >= 1';
  if (!Number.isInteger(ledger.spent) || ledger.spent < 0) return 'spent must be a non-negative integer';
  if (ledger.spent > ledger.requestCap) return 'spent must never exceed requestCap';
  if (!Array.isArray(ledger.claims) || ledger.claims.length !== ledger.spent || ledger.claims.some(c => !c || typeof c.claimId !== 'string') || new Set(ledger.claims.map(c => c.claimId)).size !== ledger.spent) return 'claims must have unique ids and match spent';
  if (ledger.costCapMicros !== undefined && (!Number.isSafeInteger(ledger.costCapMicros) ||
      !Number.isSafeInteger(ledger.reservedMicros) || ledger.reservedMicros < 0 ||
      ledger.reservedMicros > ledger.costCapMicros || ledger.claims.some(c => !Number.isSafeInteger(c.costMicros) || c.costMicros < 1)
      || ledger.claims.reduce((sum,c) => sum+c.costMicros,0) !== ledger.reservedMicros)) return 'invalid cost reservations';
  return null;
}

function readLedger(ledgerPath) {
  let raw;
  try {
    raw = fs.readFileSync(ledgerPath, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw new Error(`request-budget: ledger ${ledgerPath} is unreadable: ${error.message} [nextAction: repair or remove the ledger before running]`);
  }
  let ledger;
  try {
    ledger = JSON.parse(raw);
  } catch {
    throw new Error(`request-budget: ledger ${ledgerPath} is not valid JSON [nextAction: quarantine the file and start a fresh ledger]`);
  }
  const shapeProblem = assertLedgerShape(ledger);
  if (shapeProblem) {
    throw new Error(`request-budget: ledger ${ledgerPath} invalid: ${shapeProblem} [nextAction: quarantine the file — never rewrite a foreign ledger]`);
  }
  return ledger;
}

// Both creators and claimants hold the same lock. Never steal a stale lock:
// after a crash an operator must reconcile the durable ledger before reuse.
function exclusive(file, operation) {
  const lock = file + '.lock';
  const until = Date.now() + 5000;
  const signal = new Int32Array(new SharedArrayBuffer(4));
  for (;;) {
    try {
      fs.mkdirSync(lock);
      break;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      if (Date.now() >= until) throw new Error('BUDGET_LOCK_BUSY: reconcile outstanding claims before retry');
      Atomics.wait(signal, 0, 0, 10);
    }
  }
  try { return operation(); } finally { fs.rmdirSync(lock); }
}

/**
 * Create (or attach to) a request-budget ledger.
 *
 * @param {object} input
 * @param {string} input.ledgerPath - controlled path for the ledger file
 * @param {number} [input.requestCap] - required when creating; must match when attaching
 * @param {number} [input.costCapMicros] - cap in millionths of the D2 currency
 * @param {string} [input.owner] - debug label recorded on claims
 */
export function createRequestBudget({ ledgerPath, requestCap, costCapMicros, owner = 'unspecified' }) {
  if (typeof ledgerPath !== 'string' || ledgerPath === '') {
    throw new TypeError('createRequestBudget: ledgerPath must be a non-empty string');
  }
  fs.mkdirSync(path.dirname(ledgerPath), { recursive: true });
  const ledger = exclusive(ledgerPath, () => {
    const current = readLedger(ledgerPath);
    if (current) {
      if (requestCap !== undefined && requestCap !== current.requestCap) throw new Error('REQUEST_CAP_MISMATCH');
      if (costCapMicros !== undefined && current.costCapMicros !== costCapMicros) throw new Error("COST_CAP_MISMATCH");
      return current;
    }
    if (!Number.isSafeInteger(requestCap) || requestCap < 1) throw new TypeError('requestCap must be an integer >= 1');
    const initial = {schemaVersion: LEDGER_SCHEMA, requestCap, spent: 0, claims: [], createdAt: new Date().toISOString()};
    if (costCapMicros !== undefined) {
      if (!Number.isSafeInteger(costCapMicros) || costCapMicros < 1) throw new TypeError('invalid cost cap');
      Object.assign(initial,{costCapMicros,reservedMicros:0});
    }
    fs.writeFileSync(ledgerPath, JSON.stringify(initial), {flag:'wx', flush:true});
    return initial;
  });
  return {
    ledgerPath,
    requestCap: ledger.requestCap,
    spent: () => readLedger(ledgerPath).spent,
    remaining: () => readLedger(ledgerPath).requestCap - readLedger(ledgerPath).spent,
    /**
     * Atomically deduct ONE request unit. Returns {ok:true, claim} or
     * {ok:false, reasonCode, nextAction}. NEVER sends anything itself — the
     * caller must treat ok:false as "do not make the external call".
     */
    claim({ costMicros, purpose = 'unspecified' } = {}) {
      return exclusive(ledgerPath, () => {
        const current = readLedger(ledgerPath);
        if (!current || current.requestCap !== ledger.requestCap || current.createdAt !== ledger.createdAt || current.costCapMicros !== ledger.costCapMicros) {
          throw new Error('BUDGET_LEDGER_CHANGED');
        }
        if (current.spent >= current.requestCap) {
          return {
            ok: false,
            reasonCode: 'REQUEST_BUDGET_EXHAUSTED',
            nextAction: `request cap ${current.requestCap} fully consumed — zero external sends past the cap; raise the cap only through the D2 approval chain`,
            spent: current.spent,
            requestCap: current.requestCap,
          };
        }
        if (current.costCapMicros !== undefined && (!Number.isSafeInteger(costMicros) || costMicros < 1 ||
            current.reservedMicros + costMicros > current.costCapMicros)) {
          return {ok:false, reasonCode:'COST_CAP_REFUSED', nextAction:'verify per-request maximum charge and D2 cap'};
        }
        const claim = {
          ...(current.costCapMicros === undefined ? {} : {costMicros}),
          claimId: `claim-${current.spent + 1}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
          purpose,
          owner,
          at: new Date().toISOString(),
        };
        const next = {
          ...current,
          ...(current.costCapMicros === undefined ? {} : {reservedMicros:current.reservedMicros+costMicros}),
          spent: current.spent + 1,
          claims: [...current.claims, claim],
        };
        const tmp = ledgerPath + '.' + claim.claimId + '.tmp';
        fs.writeFileSync(tmp, JSON.stringify(next), { flag: 'wx', flush: true });
        fs.renameSync(tmp, ledgerPath);
        return { ok: true, claim, spent: next.spent, requestCap: next.requestCap };
      });
    },
    /** Read-only view for reports. */
    snapshot() {
      const ledger = readLedger(ledgerPath);
      return { ...ledger, remaining: ledger.requestCap - ledger.spent };
    },
  };
}

// A per-request boundary, not a wrapper around an entire CLI chain. The
// trusted executor supplies fresh, independently authenticated decisions and
// the provider's single-send function (automatic retries must be disabled).
// Every retry needs its own fresh authorization and durable reservation.
export function sendQualifiedRequest({input, evidence, binding, decisions, now, budget, model, verifyAuthority, sendOnce}) {
  const reject = reasonCode => ({ok:false,reasonCode,nextAction:'stop and reconcile the frozen study authorization'});
  const qualification = qualifyT6(input,evidence);
  const permitted = qualification.ok && (binding.mode === 'exploratory'
    ? qualification.status === 'EXPLORATORY_ONLY' && qualification.t6Permissions.exploratoryT6Allowed
    : binding.mode === 'confirmatory' && qualification.status === 'CONFIRMATORY_READY' && qualification.t6Permissions.confirmatoryT6Allowed);
  if (!permitted) return reject('T6_NOT_PERMITTED');
  const instant = Date.parse(now);
  if (!Number.isFinite(instant) || ![binding.experimentId,binding.purpose,binding.operator,binding.storage,
    binding.snapshotPath,binding.intentPath,binding.intentVersion].every(v => typeof v === 'string' && v.trim()) ||
    ![binding.snapshotSha256,binding.datasetSha256].every(v => /^[a-f0-9]{64}$/.test(v))) return reject('BINDING_INVALID');
  for (const scope of ['d2','d3','d4','d5','d6']) {
    const doc = decisions[scope];
    if (doc?.scope !== scope || doc.kind !== 'owner-decision' || doc.approved !== true ||
        doc.withdrawn !== false || !(Date.parse(doc.decidedAt) <= instant && instant < Date.parse(doc.expiresAt)) ||
        ['experimentId','purpose','datasetSha256'].some(k => doc[k] !== binding[k]) ||
        (scope !== 'd3' && scope !== 'd4' && JSON.stringify(doc) !== JSON.stringify(evidence.approvals[scope].document)) ||
        typeof verifyAuthority !== 'function' || verifyAuthority(doc) !== true) return reject(scope.toUpperCase()+'_DECISION_INVALID');
  }
  const {d2,d3,d4,d6} = decisions;
  if (d6.parameters.datasetSha256 !== binding.datasetSha256 || d6.snapshotSha256 !== binding.snapshotSha256 ||
      ['operator','storage','snapshotPath','snapshotSha256'].some(k => d3[k] !== binding[k]) ||
      !(Date.parse(d3.windowStart)<=instant && instant<Date.parse(d3.windowEnd))) return reject('D3_SNAPSHOT_MISMATCH');
  if (d4.intentPath !== binding.intentPath || d4.intentVersion !== binding.intentVersion ||
      !(Date.parse(d4.visibleAt)<=Date.parse(binding.cutoff) && Date.parse(binding.cutoff)<=instant)) return reject('D4_SCOPE_MISMATCH');
  if (!Buffer.isBuffer(binding.intentBytes) || createHash('sha256').update(binding.intentBytes).digest('hex') !== d4.intentSha256) {
    return reject('D4_CONTENT_MISMATCH');
  }
  const ledger = budget.snapshot();
  if (['provider','modelId','version'].some(k => model[k] !== d2.parameters.model[k]) ||
      d2.parameters.callBudget !== ledger.requestCap || d2.costCapMicros !== ledger.costCapMicros ||
      !Number.isSafeInteger(ledger.costCapMicros) || !/^[A-Z]{3}$/.test(d2.currency) ||
      binding.currency !== d2.currency || d2.ledgerPath !== budget.ledgerPath) return reject('D2_BUDGET_OR_MODEL_MISMATCH');
  const reservation = budget.claim({purpose:binding.purpose,costMicros:d2.maxRequestMicros});
  if (!reservation.ok) return reservation;
  return sendOnce(reservation.claim);
}
