---
"@principles/core": patch
---

Close the exact abandoned run when recovering a task whose execution lease expired. Older runs without a recorded lease association are preserved without guessing which run belonged to the lease.
