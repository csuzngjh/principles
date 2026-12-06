---
"@principles/core": minor
"@principles/host-runtime": minor
"@principles/pd-cli": minor
---

Add SPEC-PD-RULE-POLICY-001 Requirement 14 offline RulePolicy testing and replay. `@principles/core` gains the pure policy test runner, fixed evaluator-behavior case matrix, and replay simulation/report contracts; the existing `rule-policy-gate` subpath minimally exposes the replay entry points used across packages. `@principles/host-runtime` gains a read-only trajectory timeline reader and production-parity reconstruction of decision-point actions and facts, sharing the same realpath/unproven-target canonicalizer as the live policy gate. `@principles/pd-cli` adds `pd rule replay`, a read-only replay command with strict single-object `--json` output, artifact/catalog validation, and before/after hash evidence for `trajectory.db` plus its `-wal` sidecar when present. Replay uses the artifact's suggested enforcement (or explicitly reported `observe` fallback), does not simulate reminder escalation, fixes mode state as absent, and writes no database or filesystem state.
