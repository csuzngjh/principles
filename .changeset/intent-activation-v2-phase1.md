---
"@principles/core": minor
"@principles/host-runtime": minor
"principles-disciple": minor
"@principles/codex-adapter": minor
"create-principles-disciple": minor
---

Implement SPEC-PD-INTENT-ACTIVATION-V2-001 Phase 1: keep authored intent active without a feature toggle, replace the unparsed v1 `<intent_friction>`/`<intent_check>` wrapper with the compact entity-safe `<intent_anchor>` + `<intent_doc>` block, decouple and unify intent injection across OpenClaw (`4000` chars), Codex, and WorkBuddy (`1500` chars per turn), couple authored `stopEscalation` excerpts into the Spiral Risk Brake reminder, add contemporaneous hash-verified R5 intent auditing (`idle_audit_intent_verdicts`), and surface workspace-scoped 7-day telemetry, live injection preview, and atomic optimistic-locked saves in `pd-console`.
