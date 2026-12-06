---
"@principles/host-runtime": patch
---

Connect RulePolicy decision-ledger retention to the existing trajectory retention sweep. The sweep now reports policy-decision purge success, skip, or degradation separately so a governance-ledger cleanup failure remains observable without falsifying the trajectory result.
