---
"@principles/host-runtime": patch
"@principles/core": patch
---

Make R5 idle turn audit tuning configurable through an optional workspace `idleAudit` config section (safe-clamped with historical default fallback and explicit caller precedence), reuse scored audit evidence and verification facts instead of re-reading `trajectory.db`, and support bounded multi-session drain per cycle via `maxSessionsPerCycle`.
