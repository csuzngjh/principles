---
"@principles/core": patch
---

Exclude non-UUID ledger rows (such as legacy T-01..T-10 bootstrap seeds) from exact-dedup survivors, reuse candidates, and canonical trusted-principle exposure so downstream identity resolution cannot fail with target_ineligible.
