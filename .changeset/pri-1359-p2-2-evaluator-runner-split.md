---
"@principles/core": patch
---

Decompose `evaluator-runner.ts` (2,991L) into 4 strictly acyclic internal modules (`evaluator-runner-types.ts`, `evaluator-rule-artifact-assembly.ts`, `evaluator-repair-seeder.ts`, `evaluator-context-builder.ts`) behind a verbatim re-export facade with zero public API or runtime behavior changes (PRI-1359 P2-2).
