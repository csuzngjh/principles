---
"@principles/core": patch
"@principles/host-runtime": patch
"principles-disciple": patch
"create-principles-disciple": patch
---

Pain Inbox feedback for OpenClaw now strips only the attachment envelopes the host actually emits (`[media attached: …]` / `[media attached: N files]` / `[media attached i/N: …]`, leading or trailing), instead of two envelope shapes that do not exist in OpenClaw. Batch confirmation recovers the real Owner turn text before classifying a legacy queue row, and a candidate whose feedback text cannot be recovered is never classified or rejected as a false positive: it is retried a bounded number of times and then abandoned with a visible reason. Console inbox items distinguish an explicitly referenced AI reply from an inferred (related) reply.
