---
"@principles/core": patch
---

Retire legacy parent inference for internalization successor lookup; successor identity now requires an explicit persisted parentTaskId, and unparented historical rows are no longer inferred as successors.
