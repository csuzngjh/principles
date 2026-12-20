---
"@principles/core": patch
---

Calibrate the Stage-2 signal classifier prompt (SPEC-PD-ADAPTIVE-CUE-ENGINE-001 §6.2.5): add an explicit confidence rubric, state that identifying a prior assistant turn is enough (no file/line detail required), and spell out the semantic boundaries for hypothetical/conditional fragments (none), reported third-party remarks without a user correction request (none), direct rejection of a prior assistant turn/action (correction), and wrong-target/negation corrections when a prior action is present. The rules use generic wording only — no frozen test sentences are embedded. Real-model retest on the same frozen scenarios/context arms improved terminal decisions and latency (main experiment: correction admissions 8/18 → 14/18 with both context sentences now terminal none; p50 5.7s → 3.7s, p95/max 25.5s → 8.0s; full evidence in PR body).
