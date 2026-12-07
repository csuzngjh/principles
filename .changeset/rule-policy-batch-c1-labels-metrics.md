---
'@principles/core': minor
'@principles/pd-cli': minor
---

SPEC-PD-RULE-POLICY-001 tasks 25 + 26 (PRI-1338): Owner labels with generated test cases, and policy metrics with the refinement trigger.

`pd rule label` records Owner labels through the existing Owner identity mechanism. Labels on a decision (`correct_block` / `false_positive`) generate test cases from the decision's fact snapshot; a `missed` label rebuilds the selected call's facts through the same trajectory reconstruction the replay engine uses; `substantive` / `perfunctory` / `unclear` register without a case. Label and case commit atomically — a refused or failed command writes no state. `pd runtime init --confirm --rebuild-preserve-data` is verified to preserve `policy_labels` / `policy_label_cases` rows unchanged.

`computePolicyMetrics` / `shouldRefine` (core-internal for now; the Refiner batch consumes them) compute trigger, compliance and appeal rates plus false-positive and missed counts over a default 14-day window, and fire exactly on the design thresholds — suppressed while a challenger trial is active.
