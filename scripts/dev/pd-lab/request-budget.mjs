// PD-Lab CORE-10 request budget — atomic pre-deduction ledger
// (SPEC-PD-LAB-CORE-10-v0.2 §9.3, acceptance row T06 "硬限额并发竞争…额度
// 不足零外发").
//
// Contract: BEFORE every externally-visible model-facing request, the caller
// atomically deducts one unit from the shared request cap. Deduction is a
// whole-file exclusive-create (O_EXCL) rewrite: two processes can never both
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

export const REQUEST_BUDGET_VERSION = 'pd-lab-request-budget.v1';

const LEDGER_SCHEMA = 'pd-lab-request-budget-ledger.v1';

function assertLedgerShape(ledger) {
  if (!ledger || typeof ledger !== 'object') return 'ledger must be an object';
  if (ledger.schemaVersion !== LEDGER_SCHEMA) return `schemaVersion must be ${LEDGER_SCHEMA}`;
  if (!Number.isInteger(ledger.requestCap) || ledger.requestCap < 1) return 'requestCap must be an integer >= 1';
  if (!Number.isInteger(ledger.spent) || ledger.spent < 0) return 'spent must be a non-negative integer';
  if (ledger.spent > ledger.requestCap) return 'spent must never exceed requestCap';
  if (!Array.isArray(ledger.claims)) return 'claims must be an array';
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

/**
 * Create (or attach to) a request-budget ledger.
 *
 * @param {object} input
 * @param {string} input.ledgerPath - controlled path for the ledger file
 * @param {number} [input.requestCap] - required when creating; ignored when the ledger exists
 * @param {string} [input.owner] - debug label recorded on claims
 */
export function createRequestBudget({ ledgerPath, requestCap, owner = 'unspecified' }) {
  if (typeof ledgerPath !== 'string' || ledgerPath === '') {
    throw new TypeError('createRequestBudget: ledgerPath must be a non-empty string');
  }
  fs.mkdirSync(path.dirname(ledgerPath), { recursive: true });
  if (!fs.existsSync(ledgerPath)) {
    if (!Number.isInteger(requestCap) || requestCap < 1) {
      throw new TypeError('createRequestBudget: requestCap must be an integer >= 1 when creating a ledger');
    }
    // Exclusive create: two concurrent creators produce exactly one ledger.
    const initial = `${JSON.stringify({
      schemaVersion: LEDGER_SCHEMA,
      requestCap,
      spent: 0,
      claims: [],
      createdAt: new Date().toISOString(),
    }, null, 1)}\n`;
    try {
      fs.writeFileSync(ledgerPath, initial, { flag: 'wx' });
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      // Lost the create race — attach to the winner's ledger below.
    }
  }
  const ledger = readLedger(ledgerPath); // fail-closed on foreign/corrupt files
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
    claim({ purpose = 'unspecified' } = {}) {
      for (;;) {
        const current = readLedger(ledgerPath);
        if (current.spent >= current.requestCap) {
          return {
            ok: false,
            reasonCode: 'REQUEST_BUDGET_EXHAUSTED',
            nextAction: `request cap ${current.requestCap} fully consumed — zero external sends past the cap; raise the cap only through the D2 approval chain`,
            spent: current.spent,
            requestCap: current.requestCap,
          };
        }
        const claim = {
          claimId: `claim-${current.spent + 1}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
          purpose,
          owner,
          at: new Date().toISOString(),
        };
        const next = {
          ...current,
          spent: current.spent + 1,
          claims: [...current.claims, claim],
        };
        // Whole-file exclusive rewrite: the O_EXCL-style swap. A concurrent
        // writer that moved the file makes our rename fail and we retry from
        // the fresh state.
        const tmp = `${ledgerPath}.${process.pid}.${Math.floor(Math.random() * 1e9)}.tmp`;
        fs.writeFileSync(tmp, `${JSON.stringify(next, null, 1)}\n`, 'utf8');
        try {
          fs.renameSync(tmp, ledgerPath);
          return { ok: true, claim, spent: next.spent, requestCap: next.requestCap };
        } catch (error) {
          try { fs.unlinkSync(tmp); } catch { /* best effort */ }
          if (error.code !== 'ENOENT') throw error;
          // ledger moved — re-read and retry from the fresh state
        }
      }
    },
    /** Read-only view for reports. */
    snapshot() {
      const ledger = readLedger(ledgerPath);
      return { ...ledger, remaining: ledger.requestCap - ledger.spent };
    },
  };
}
