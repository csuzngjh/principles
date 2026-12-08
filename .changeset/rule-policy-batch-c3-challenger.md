---
"@principles/core": minor
"@principles/host-runtime": minor
"@principles/pd-cli": minor
---

SPEC-PD-RULE-POLICY-001 task 27.2 (PRI-1338): RulePolicy challenger trials, Owner approval/rejection, rollback, and rejection feedback.

Adds the 7-day/50-applicable-judgment challenger trial contract, same-physical-call live/challenger comparison, automatic activation of pending Refiner candidates as non-enforcing challengers, Owner-approved atomic replacement through the existing Owner decision service, atomic challenger rejection with feedback into later Refiner input, rollback to previously approved versions through the same promotion authority, and `pd rule challenger status|approve|reject` plus `pd rule rollback` / `pd rule versions` operator surfaces. Challenger trials remain evidence-only until an authenticated configured Owner explicitly promotes them.
