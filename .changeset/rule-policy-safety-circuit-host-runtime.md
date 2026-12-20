---
"@principles/host-runtime": patch
---

Add a shared RulePolicyV2 safety circuit (`rule-policy-safety-circuit.ts`) that observes every live policy outcome before it is returned, and persist its window to `<workspace>/.state/rule-policy-safety-circuit.json` so `three_consecutive_errors` / `broad_consecutive_blocking` isolation survives the per-event Codex hook subprocess boundary. Protected recovery commands are now recognised in command position only, so a quoted argument such as `printf 'pd status'; npm test` no longer isolates a policy and forces it fail-open. Oversized shadow artifacts are skipped without reading their body, and a historical `implementationCode` row is reported as `activation_artifact_invalid` instead of a separate legacy-RuleCode reason.
