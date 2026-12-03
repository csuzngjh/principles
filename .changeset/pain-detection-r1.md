---
"@principles/core": minor
"@principles/host-runtime": minor
"@principles/workbuddy-adapter": minor
"@principles/pd-cli": minor
"@principles/pd-console": minor
"create-principles-disciple": minor
---

Implement SPEC-PD-PAIN-DETECTION-UPGRADE-001 (v0.6) Phase R1: flip the four existing pain perception feature flags to default-on (zero new flags), add shared exclusive file locking and `grantConsentIfAbsent` to the v3 conversation-ingestion consent ledger (preserving W1 fail-closed WorkBuddy consent), add `Stage2ContextHydrator` for Codex/WorkBuddy Gate 3 context hydration, and add Console `/api/config/pain-perception` control and consent endpoints.
