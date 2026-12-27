---
"@principles/core": patch
---

Dreamer L1 and L2 model output schemas require candidates and contextRefs rather than asking the model to repeat runner-owned valid, taskId, generatedAt and sourcePainId fields. Preserve the optional source principle selection, candidate validation, historical echo correction, and unchanged durable DreamerOutputV1 artifact and run payload. The exported L2 submit tool schema reflects the compact model contract.
