---
"@principles/core": major
"@principles/host-runtime": major
"@principles/pd-cli": major
"@principles/pd-console": patch
"create-principles-disciple": patch
---

Retire the complete retired-RuleCode compatibility-scan chain under the Clean-Slate contract. RuleCode validation keeps its executable-text masking internally, but the legacy contract scanner, activation compatibility read model, hidden `pd runtime compatibility-scan` command, Console scan endpoint/display, host-runtime retired-symbol backstop, and installer upgrade preflight/visibility plumbing are removed as one current-path cleanup. Normal RuleHost admission evidence gates, live gate evaluation, and circuit behavior are unchanged.
