---
"@principles/core": patch
"@principles/host-runtime": patch
"@principles/pd-cli": patch
"principles-disciple": patch
"create-principles-disciple": patch
---

Harden recovery and RulePolicy evaluation semantics verified by the formal-verification stateful/model suites. RulePolicy time facts now require epoch milliseconds or ISO datetimes with an explicit timezone, reject impossible calendar dates and values outside the representable Date range, and keep that behavior independent of the host timezone. Registered win32 scope prefixes use the same lower-case policy keys as write targets, `countHistory` step accounting matches the per-node budget, and pathlist facts are capped at fact coercion (`targets_limit_exceeded`) so `anyUnder`/`allUnder` scans are bounded without penalizing legitimate large writes. The stateful recovery suite now also pins single ownership of expired leases: the recovery sweep reclaims them with retry accounting intact, and zero-change evidence recovery never reopens a family.
