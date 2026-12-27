---
"@principles/core": patch
---

Dreamer V2.2 (deterministic wire projection of the frozen V2.1 semantic prompt): remove runner-owned `valid`, `taskId`, `generatedAt`, and `sourcePainId` fields from the model output contract while keeping the historical V2.1 snapshot, exploration rules, language directives, and SIA grounding unchanged. Offline contract tests verify deterministic projection only; real-model candidate quality and cost for V2.2 remain unmeasured.
