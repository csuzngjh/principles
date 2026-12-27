---
"@principles/core": patch
---

Remove the duplicate `ruleTests` input projection from PolicyRefiner model requests. The complete existing rule tests remain in `currentRule.tests`, and Owner-labeled cases remain in `labeledCases`. The output contract and deterministic revision, historical-test, replay, and promotion gates are unchanged.
