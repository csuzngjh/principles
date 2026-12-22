---
"principles-disciple": minor
"@principles/host-runtime": minor
---

Batch confirmation now pauses without charging candidates when the Stage-2 classifier is unavailable, and records the outage reason. The shared classifier also recognizes connection failures when the provider SDK hides the socket error in `details.providerEvidence` or reports a generic "Connection error."
