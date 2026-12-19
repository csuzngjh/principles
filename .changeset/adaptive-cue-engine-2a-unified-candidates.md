---
"@principles/core": patch
---

Add the SPEC-PD-ADAPTIVE-CUE-ENGINE-001 §3.1 candidate attribution to the synchronous keyword scan (`collectSync` / `scanKeywords`): one scan pass now returns, beside the unchanged high / ambiguous / zero-hit routing, the valid hits of the fixed `correction` target as non-overlapping half-open UTF-16 ranges of the original input, plus the keyword-store snapshot revision that produced them. No admission, model-call, rate-limit or persistence behavior changes (phase 2A only).
