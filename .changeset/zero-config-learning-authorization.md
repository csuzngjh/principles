---
"@principles/core": patch
"@principles/host-runtime": patch
"principles-disciple": patch
"create-principles-disciple": patch
"@principles/codex-adapter": patch
"@principles/workbuddy-adapter": patch
---

SPEC-PD-ZERO-CONFIG-LEARNING-001: zero-configuration learning authorization. Installing and using PD in the Owner's own host is sufficient authorization for PD learning — the plugin now self-assembles the required internal pieces on first activation instead of silently running degraded. `host_identity_minimal_metadata` now defaults to enabled; the OpenClaw plugin grants conversation-ingestion consent on first activation when no record exists (never overwriting `revoked`/`pending`/`failed`), and the activation health check auto-repairs a missing `allowConversationAccess` host flag while never touching an explicit `false` opt-out. Disclosure copy is rewritten in user-facing language (no consent/evidence internals). Explicit opt-out and revocation remain fully honored and are re-read on every capture decision.
