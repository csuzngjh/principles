#!/usr/bin/env node
/**
 * CORE-10 budget contention fixture: claims N units from the ledger passed
 * as argv[2] and prints {claimed, refused} as JSON. Used by the isolation
 * suite to prove concurrent processes can never both hold the same unit.
 */
// v0.3 §6.2: the ledger engine is the canonical core implementation (the
// same one a pd-cli child attaches to).
import { createRequestBudget } from '@principles/core/runtime/request-budget';

const ledgerPath = process.argv[2];
const wanted = Number(process.argv[3] ?? '3');
const budget = createRequestBudget({ ledgerPath, owner: `contender-${process.pid}` });
let claimed = 0;
let refused = 0;
for (let i = 0; i < wanted; i += 1) {
  const verdict = budget.claim({ purpose: `contender-${process.pid}-${i}` });
  if (verdict.ok) claimed += 1;
  else refused += 1;
}
process.stdout.write(JSON.stringify({ pid: process.pid, claimed, refused }));
