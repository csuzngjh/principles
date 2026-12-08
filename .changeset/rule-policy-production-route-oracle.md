---
"@principles/host-runtime": patch
---

Extract RulePolicy production-route reachability into a single host-runtime assessment seam shared by the live gate and offline golden replay, preserving current write/execute/agent admission behavior while making non-admission of OpenClaw communication tools explicitly testable.
