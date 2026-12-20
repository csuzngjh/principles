---
"@principles/pd-cli": patch
---

`pd runtime activation` rule-replacement handling no longer retires a newer shadow activation when an older, already-activated approval is retried; the superseded target must be an earlier revision of the approved artifact.
