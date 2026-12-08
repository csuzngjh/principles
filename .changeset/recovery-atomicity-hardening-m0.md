---
"@principles/core": patch
"@principles/host-runtime": patch
---

Harden pain evidence recovery atomicity and lease fencing (SPEC-PD-FORMAL-VERIFICATION-001 M0): isolate JSON.parse for unparseable diagnosticJson and guard needs_human_review in PainSignalBridge; fence non-terminal recovery payload writes with CAS and prevent already-recovered succeeded families from regressing; make recovery attempt file writes atomic via temp+rename; check and increment lease_generation in DefaultRecoverySweep; allow expired leases to reopen cleanly in sqlite-family-reopen.
