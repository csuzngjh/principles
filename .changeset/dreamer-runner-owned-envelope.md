---
"@principles/core": patch
---

Dreamer V2.2 (Owner-approved deterministic wire projection of the frozen V2.1 semantic prompt): L1 and L2 model output schemas require candidates and contextRefs rather than asking the model to repeat runner-owned valid, taskId, generatedAt and sourcePainId fields. Preserve the optional source principle selection, candidate validation, historical echo correction, and unchanged durable DreamerOutputV1 artifact and run payload. The exported L2 submit tool schema reflects the compact model contract. The historical V2.1 snapshot, experiment fingerprints, candidate exploration/evidence rules, language directives, and SIA grounding remain unchanged; the V2.2 contract test proves byte identity outside the explicitly removed metadata fields and matching output example/heading.

These checks verify deterministic prompt and data contracts offline. Historical PD-Lab scores apply to V2.1 only: real-model candidate quality and cost for V2.2 have not been measured.
