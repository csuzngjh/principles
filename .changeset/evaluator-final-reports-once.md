---
"@principles/core": patch
---

Evaluator prompt contract v16 carries the complete deterministic reports once. Prompt readers use `policyReview.generationReport.final.test` and `policyReview.generationReport.final.replay` in place of the duplicate v15 `policyReview.testReport` and `policyReview.replayReport` fields. Preserve all report content, evidence, independent semantic review, persisted artifacts and evaluator output. Recalibrate the existing evaluator prompt overhead from the original full worst-case fixture; the 80% cap and provider capacity preflight are unchanged.
