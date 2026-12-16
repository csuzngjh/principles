---
"@principles/core": patch
"principles-disciple": patch
"create-principles-disciple": patch
---

Fix RulePolicy evaluator prompt construction for production-sized generated policies. Valid RulePolicy artifact envelopes no longer duplicate their complete `rulePolicy` and `generationReport` payloads inside the evaluator prompt when the same authoritative evidence is already carried by the `policyReview` projection. The compaction is prompt-only and lossless-reconstructible: stored artifacts, deterministic replay, evaluator output shape, and Owner approval semantics are unchanged. This prevents otherwise valid generated rules from exhausting every evaluator attempt with `prompt input exceeds 50000 characters` solely because a real source-case history and bounded generation evidence were carried twice.
