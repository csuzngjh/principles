---
"@principles/host-runtime": minor
---

Implement SPEC-PD-IDLE-AUDIT-THREE-STATE-001 v0.4: upgrade R5 idle-turn-audit to a Clean-Slate single-segment principle verdict contract (`followed` / `violated` / `not_applicable` / `uncertain`), add the zero-free-text `idle_audit_principle_verdicts` table with single-transaction persistence and pre-write authorization gating, consolidate session injection JSONL reading into `readSessionInjectionEvents()`, and extend `summarizeIdleTurnAuditEffectiveness()` with untruncated principle-level metrics and `model_omitted` observability.
