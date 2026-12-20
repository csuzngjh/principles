---
"@principles/core": patch
---

`recoverToShadow` validates an explicitly supplied policy enforcement before any write and refuses constraint-violating values, so a recovery can no longer leave the new shadow activation permanently `policy_digest_unbound`; an absent enforcement falls back to the least-privilege `observe` default. `detectRuleReplacementTarget` no longer supersedes a LATER revision (a lineage descendant, or an artifact with a strictly newer `createdAt`), so retrying an already-activated older approval cannot deactivate a newer shadow. The Evaluator's "Artificer artifact must be a valid RulePolicyV2" check for `code_tool_hook` tasks no longer depends on the Evaluator output version, so a V1 `approved` result can no longer produce a succeeded task with `ruleArtifactId: null`.
