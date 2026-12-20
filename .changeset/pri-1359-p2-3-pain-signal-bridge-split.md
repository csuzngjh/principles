---
"@principles/core": patch
---

Decompose `pain-signal-bridge.ts` (2,922L) into 3 strictly acyclic internal modules (`pain-signal-bridge-types.ts`, `pain-signal-ingress-helpers.ts`, `pain-signal-admission-persistence.ts`) behind a verbatim re-export facade with zero public API or runtime behavior changes (PRI-1359 P2-3).
