---
'@principles/core': minor
'@principles/host-runtime': minor
'@principles/pd-cli': minor
---

SPEC-PD-RULE-POLICY-001 task 27.1 + 27.3 (PRI-1338): RulePolicy refinement runner, trigger scan, and queue/entry-point wiring.

Adds the core `policy_refiner` calibration runner. It reads the current live policy fresh, invokes the model only through `PDRuntimeAdapter` with the P-11 contract, runs at most three revision rounds with fresh deterministic feedback, enforces the no-regression gate over permanent rule tests, Owner-labeled cases, the fixed matrix, replay, strictness budget, and `label_case_not_evaluable`, and writes only a pending candidate artifact — never activates or replaces the live policy. A valid `no_change` result writes no artifact.

The host consumer cycle now scans live policies through the same metrics/trigger pure functions, deduplicates queued refinement work, and enqueues executable `policy_refiner` tasks. The shared executor and `pd runtime internalization run-once --runner policy_refiner` dispatch them; queue actionability and full-chain runner scope include the calibration kind. Host evidence assembly joins current artifact provenance, host capabilities, live-mode decisions, labels/cases, waiver reasons, replay timelines, and rendered rule cards without mutating governance state.
