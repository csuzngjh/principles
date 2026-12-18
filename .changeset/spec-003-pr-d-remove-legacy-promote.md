---
"@principles/core": patch
---

Remove the unused, unguarded `SqliteActivationStateStore.promoteActivation` legacy method so all RuleCode promotions go through the audited `SqliteActivationSafetyStore.commitPromotion` boundary (SPEC-PD-FORMAL-VERIFICATION-003 PR D / OD-4).
