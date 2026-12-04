---
"@principles/core": major
"@principles/pd-cli": patch
---

Require a durable effective verdict for evaluator and rollout reviewer transitions. TransitionDecisionInput no longer accepts legacyRunnerDecision; transitionInputFromTask now takes replay options as its second argument. Malformed evaluator replay evidence no longer interprets sandbox errors as RuleHost decisions or infers an error classification from a decision. Existing task and artifact writers require no change. CLI promotion commands now describe the durable-verdict requirement rather than advertising a removed fallback.
