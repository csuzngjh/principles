---
"@principles/core": minor
"@principles/host-runtime": minor
"principles-disciple": patch
"create-principles-disciple": patch
---
Keep RuleContextV2 history available when a Codex or WorkBuddy row has outcome `unknown`, and add a session-wide lower bound of distinct written project paths (`facts.sessionWriteTargets`) to the Codex, WorkBuddy and OpenClaw rule contexts. Tool-call parameters are now converged against the host project directory, so new trajectory rows store project-internal targets as project-relative paths instead of `<path:basename>`. Adds the `@principles/core/runtime/internalization/rule-policy-paths` subpath and the host-runtime `session-write-targets` and `rule-policy-host-defaults` subpaths. No schema change and no backfill of existing rows.
