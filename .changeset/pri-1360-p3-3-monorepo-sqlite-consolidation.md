---
"@principles/core": patch
"@principles/host-runtime": patch
"@principles/pd-cli": patch
"principles-disciple": patch
---

Complete monorepo-wide SQLite connection consolidation across `@principles/core`, `@principles/pd-cli`, `@principles/pd-console`, and `principles-disciple` (39 raw call sites consolidated to canonical factories + permanent monorepo zero-raw guard test, PRI-1360 P3-3).
