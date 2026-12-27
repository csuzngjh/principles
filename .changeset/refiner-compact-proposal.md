---
"@principles/core": patch
---

PolicyRefiner model responses now propose only complete trigger and obligation objects, optional genuinely new tests, and the existing change summary, evidence and enforcement suggestion. PD assembles the original V2 identity, static fields and all existing tests from the current policy before the unchanged deterministic revision and replay gates. Refiner consumers use this compact model wire shape; the persisted RulePolicyV2, Owner approval and challenger lifecycle are unchanged.
