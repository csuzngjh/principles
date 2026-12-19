<!-- pd-error-record
{
  "schemaVersion": 1,
  "recordType": "pattern",
  "recordId": "P-ERR-235",
  "displayId": "ERR-235",
  "title": "A quota deduction described as atomic was an unlocked read-modify-write, and its tests called it only in sequence — simultaneous claimants broke the hard cap while the ledger under-reported the grants",
  "status": "active",
  "category": "Missing Tests & Verification",
  "ep": "EP-09",
  "createdAt": "2026-12-18",
  "source": "PR #3129 review (P1-2) / SPEC-PD-LAB-CORE-10 T06"
}
-->

- **What happened**: The PD-Lab CORE-10 request budget (PR #3129) was documented as an atomic pre-deduction ledger with a hard request cap, and its tests called `claim()` only in sequence. `claim()` was in fact an unlocked read-modify-rename over one JSON file. Reviewer counterexample, reproduced before the fix: request cap 1, four simultaneous claimant processes — two runs granted three and two claims (the other contenders lost the rename with EPERM) while the ledger on disk showed spent 1 / claims 1. The ledger contradicted what had been granted, and three external sends would have gone out past a cap of one.
- **Why it is wrong**: A bound that must hold under concurrency is decided at the interleaving, and a sequential test never produces one. "Atomic" in a doc comment is not a critical section. The ledger is also the evidence of spend: when grants and ledger rows diverge, the budget cannot be audited at all.
- **Correct approach**: Hold one cross-process lock (`mkdir` of a lock directory, atomic on every platform) around the whole read-check-write-rename section, bounded by a timeout that refuses with a structured reason (`BUDGET_LOCK_BUSY`) instead of stealing a lock a crashed holder left behind; an exhausted cap returns `REQUEST_BUDGET_EXHAUSTED` and the caller sends nothing. Authorization (D2–D6) is bound at the per-request boundary (`sendQualifiedRequest`), not around a whole CLI chain.
- **How to prevent**: (1) Whenever code or a document says atomic, exclusive or hard cap, name the critical-section primitive in the same place. (2) The regression test must start MORE contenders than the cap allows, from separate processes, released together, and assert both sides afterwards: exactly `cap` grants AND a ledger whose spent/claims equal the grants. Sequential calls, worker threads alone, or a cap larger than the contender count are not a guard. (3) Prove the test red against the pre-fix module before shipping the fix, and name only the test that actually went red as the guard. Gate: `scripts/__tests__/pd-lab-core10-isolation.test.ts` → "four simultaneous callers can obtain only one send permission" (red on the reviewed module: EPERM on the rename; green after the fix). The sibling child-process contention test in the same file passed against the pre-fix module in the local run, so it is a positive contention check, not the negative control.
- **Related, not the same root cause**: ERR-079 (hardening gaps in an existing concurrency primitive) and ERR-081 / ERR-213 (other read-then-act races) assume the exclusive section exists or address a different resource. This record names the pair "claimed atomicity without a critical section + sequential-only verification" as one cause.
- **Source**: PR #3129 review (P1-2), SPEC-PD-LAB-CORE-10 acceptance row T06
- **Date**: 2026-12-18
