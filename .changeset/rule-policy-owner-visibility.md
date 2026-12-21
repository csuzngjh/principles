---
"@principles/core": minor
"create-principles-disciple": patch
---

Make rule activity visible to the Owner (PRI-1362). Core adds the read-only `summarizeRuleActivity` summarizer to the `rule-policy-gate` subpath. The Console adds `GET /api/rule-policy/activity`, a one-sentence rule glance on the Today page, Owner-facing rule cards at the top of the rule panel, and collapses the technical blocks into a default-closed "technical details" section.
