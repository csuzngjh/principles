---
'@principles/core': patch
'@principles/host-runtime': patch
'@principles/pd-cli': patch
'create-principles-disciple': patch
---

Approving a RulePolicy into shadow now records the Owner's digest-binding decision in the same transaction as the activation, so shadow rules are actually evaluated. Previously the approval path wrote only the activation row; the gate skipped every shadow rule with `policy_digest_unbound`. `pd runtime activation approve` and the Console approve route pass the authenticated Owner identity and refuse (rule approvals only, before any write) when none is registered. `pd activation list --json` now reports `evaluable` and, when false, `reason` for each rule activation.
