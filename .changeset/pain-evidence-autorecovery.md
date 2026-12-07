---
"principles-disciple": minor
"@principles/host-runtime": minor
"@principles/pd-cli": patch
"create-principles-disciple": patch
---

SPEC-PD-PAIN-EVIDENCE-AUTORECOVERY-001: worker-automatic pain evidence recovery (Owner directive 2026-12-07 — automation is the product; CLI is for host agents; pains never suspend). The OpenClaw worker cycle now patrols recent pipeline pains BEFORE the target-evidence reconcile: evidence incompleteness is detected from existing data (censored skeleton rows, unbound-but-correlatable submissions), at most one recovery executes per cycle through the single shared recovery authority (extracted into host-runtime `runPainEvidenceRecovery`; the CLI is now a thin wrapper), consent is re-read per attempt (fail-closed), retry budgets persist across worker restarts, and unrecoverable pains go to honest terminal states with structured reasons instead of silent limbo. Capture-blocked writes now emit bounded deduped observability events instead of returning silently.
