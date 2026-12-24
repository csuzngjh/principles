---
"@principles/core": patch
"@principles/pd-cli": patch
"create-principles-disciple": patch
---

Recover the original durable promotion receipt when an Owner retries the same decision after a lost response, without re-running promotion readiness or recording another decision. Conflicting requests and activation state changes still require a fresh review.
