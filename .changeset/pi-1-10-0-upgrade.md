---
'@principles/core': patch
'create-principles-disciple': patch
---

chore(deps): bump @earendil-works/pi-agent-core and @earendil-works/pi-ai to 1.10.0 across principles-core, create-principles-disciple (installer manifest + vendored core payload), and all release-locks.

Supersedes closed PR #3058 (pi-agent-core 1.6.0 -> 1.9.1): that branch failed Export Surface Gate / packaged install smoke / quick-check because release-locks and the installer nested lock were not re-resolved. This change re-resolves all 10 release-locks via scripts/generate-release-locks.mjs, regenerates the installer nested lock via isolated `npm install --package-lock-only` (per check-installer-lock-specs nextAction), and aligns the vendored core payload deps (pi-agent-core 1.2.0 -> 1.10.0, pi-ai 1.2.0 -> 1.10.0) with the workspace core (pi-agent-core 1.2.0 -> 1.10.0, pi-ai 1.8.0 -> 1.10.0).
