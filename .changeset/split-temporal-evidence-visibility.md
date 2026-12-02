---
"@principles/core": patch
---

Split the decision-time evidence visibility vocabulary, directive block and deterministic classifiers out of `formation-context.ts` into `temporal-evidence-visibility.ts`. Pure structural move: no behavior change and no public export change — the symbols stay re-exported from `formation-context.ts`.
