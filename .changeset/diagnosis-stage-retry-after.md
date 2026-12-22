---
"@principles/core": patch
---

Honor a diagnosis stage’s recorded retry deadline during an in-progress attempt and after restarting its parent. This avoids sending another model request before the recorded backoff has elapsed.
