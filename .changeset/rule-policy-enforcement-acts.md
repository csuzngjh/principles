---
"@principles/core": minor
"@principles/host-runtime": minor
"@principles/pd-cli": patch
"create-principles-disciple": patch
---

Make a rule's enforcement level honest about what it can do (SPEC-PD-RULE-POLICY-IMPACT-001 W1, T01–T03). One shared check in core judges an enforcement start by where its rule is evaluated and by the channels the host has proven: it refuses `remind` and `block` on a `turn_end` rule, `pushback` anywhere else, `remind` on a host with no advisory channel, and every level on a rule that mixes turn-end and tool calls. Each Owner decision writer (continue observing, promotion, challenger start, approval and rollback, recovery) applies the evaluation-point half inside its own write transaction, and the readiness review, the CLI and the Console apply the host-capability half. The Console offers only the levels the server accepts and states why the others are not offered. Continuing an observation now keeps the approved level; changing it needs a new approval. At turn end a level that cannot act is no longer recorded as `block`: the rule keeps observing and the ledger row names the configured level and that nothing was done. The `rule-policy-gate` subpath adds `checkPolicyEnforcementCompatibility`, `policyEnforcementConstraintOf` and their two types.
