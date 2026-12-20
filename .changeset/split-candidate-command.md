---
"@principles/pd-cli": patch
---

Split `commands/candidate.ts` (2,927L) into 4 cohesive acyclic modules (`candidate-shared.ts`, `candidate-inspect.ts`, `candidate-internalize.ts`, `candidate-review-helpers.ts`) behind the verbatim `candidate.ts` facade (PRI-1359 P2-4). Zero public API or behavior changes.
