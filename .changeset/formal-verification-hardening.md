---
"@principles/core": patch
"@principles/host-runtime": patch
"@principles/pd-cli": patch
"principles-disciple": patch
"create-principles-disciple": patch
---

Harden recovery and RulePolicy evaluation semantics verified by the formal-verification stateful/model suites. Pain evidence recovery no longer treats an expired leased diagnosis as unchanged evidence and therefore can reopen the family instead of leaving recovered evidence behind a dead lease. RulePolicy time facts now require epoch milliseconds or ISO datetimes with an explicit timezone, reject impossible calendar dates and values outside the representable Date range, and keep that behavior independent of the host timezone. Registered win32 scope prefixes use the same lower-case policy keys as write targets, and `anyUnder`/`allUnder` path scans are charged to the expression step budget before adversarially large target lists can bypass it.
