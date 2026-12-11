---
"@principles/core": major
"@principles/host-runtime": major
"@principles/pd-cli": major
"principles-disciple": major
"create-principles-disciple": patch
---

Retire the executable RuleCode generation and evaluation chain. Rule activation and host enforcement now admit only declarative RulePolicyV2 artifacts; historical code-bearing artifacts remain read-only evidence and are never compiled or executed.
