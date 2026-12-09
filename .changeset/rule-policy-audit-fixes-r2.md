---
"@principles/core": minor
"@principles/host-runtime": minor
"@principles/pd-cli": minor
"create-principles-disciple": patch
---

RulePolicy audit fixes (PRI-1338, R2 batch): the fixed evaluator case matrix now derives its action kind, freshness base and design-gate resolution from the rule instead of hard-coding write/2026-01-02, so execute-only, agent-only, time-freshAfter and escalate rules can be generated, refined and approved; rollback idempotency keys include the unique current activation id and the promotion replay verifies the promoted activation is still live, so ping-pong rollbacks can no longer report a false success; the Refiner no-regression gate refuses kill-switch `not(known(...))` triggers on facts no case carries, widened exempt prefixes, appliesTo changes, message edits, obligation weakening, whole-test edits, reserved `label_` test ids and vacuous label-case bypasses; the three host-facing rule texts (messages.why, obligation.label, customChecks question) are sanitized with one shared rule set (NFKC normalization, command/approval/instruction-override detection, angle brackets, format characters); and challenger approval payloads (CLI `pd rule challenger status` and the Console governance panel) now carry the old/new rule diff, the Refiner change summary and single-sided comparison counts.
