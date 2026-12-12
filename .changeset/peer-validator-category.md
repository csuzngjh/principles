---
"@principles/core": patch
---

Share the existing validator error-category check across Philosopher, Scribe and Evaluator. Invalid categories still fail before artifact or success writes, even if the validator reports success.
