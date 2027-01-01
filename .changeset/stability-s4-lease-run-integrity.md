---
"@principles/core": patch
---

Keep expired-lease repair and late execution writes tied to the exact run acquisition. Report historical running rows without a verified binding rather than guessing their outcome or relabeling them while a newer run is live.
