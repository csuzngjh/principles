---
"@principles/host-runtime": patch
"principles-disciple": patch
---

Retire PD 1.0 dead code from the OpenClaw trajectory store (legacy file importers, legacy trust/principle-event writers, unused export/stats reporting methods, and zero-caller query duplicates) without touching the SQLite schema, and unify correction-signal infrastructure across hosts: OpenClaw's default keyword store now delegates to the shared 32-term seed store from `@principles/host-runtime`, and Stage-2 classifier credential resolution is unified so `.pd/credentials.yaml` file credentials enable OpenClaw Stage 2 exactly as they do for Codex/WorkBuddy (the temporary env-only `requireEnvCredential` branch is removed).
