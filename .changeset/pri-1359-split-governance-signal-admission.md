---
"@principles/host-runtime": patch
---

Internal refactor (PRI-1359): split `governance-signal-admission.ts` into cohesive, strictly acyclic modules (`governance-admission-storage`, `shared-correction-keyword-store`, `governance-ingress-facts`, `governance-continuation`) behind a verbatim re-export facade with zero behavior or public API changes.
