---
"@principles/host-runtime": patch
"principles-disciple": patch
---

Unify Runtime prompt-injection event construction through `@principles/host-runtime` and split the OpenClaw prompt hook's evidence-commit and adaptive-delivery responsibilities into internal modules. This is a behavior-preserving refactor: prompt content, event fields, fail-open semantics, journal records, selection metadata, and exported hook symbols remain unchanged.
