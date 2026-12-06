---
"@principles/core": minor
"@principles/host-runtime": minor
---

Add the first RulePolicy generation slice for SPEC-PD-RULE-POLICY-001 task 21.1. `@principles/core` adds the P-5 Artificer policy output contract, workspace strictness configuration, deterministic validate/test/matrix/replay assessment with PD-overridden source-case facts, bounded three-round revision, unsupported/fact-request diagnostics, and policy artifact envelope persistence while leaving the legacy free-code branch in place for task 21.2 removal. `@principles/host-runtime` wires production Artificer execution to read-only trajectory-backed generation evidence using the same fact reconstruction path as replay.
