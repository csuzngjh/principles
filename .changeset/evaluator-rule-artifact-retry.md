---
"@principles/core": patch
---

Retry a failed evaluator RulePolicy artifact commit from the persisted completion intent instead of marking the task successful without a rule. Recovery preserves the verdict and deterministic rule ID and allows rollout to continue to the existing Owner approval queue.
