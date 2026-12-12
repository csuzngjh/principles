---
"@principles/core": patch
---

Close the generation-check loophole where a RulePolicy can pass every gate yet never trigger in production. Production evaluates `appliesTo` before the trigger expression (`action_kind_not_applicable`), so a test case whose facts prove `action.kind` outside `appliesTo` can never trigger regardless of the bare-expression result. Artifact tests and the replay source-case check now treat such trigger-positive cases as failures instead of passes. Evidence: WP-A production run artificer-c16cae24 produced `appliesTo: [write, execute, agent]` with a trigger requiring `action.kind == "communicate"` and passed 6/6 tests before this fix.
