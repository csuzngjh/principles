---
'@principles/host-runtime': patch
'@principles/pd-cli': patch
---

Re-anchor sentinel pain_events rows to the verified host session during evidence recovery (Owner decision 2026-12-08, option A). MCP-ingested pains whose host-session claim never verified at submit time kept the `cli`/`unknown` sentinel in `pain_events.session_id` forever — and the behavior-example pack assembler matches Owner-selected tool calls against exactly that field, so RuleCode evidence attach was structurally impossible for those pains (artificer permanently parked in needs_human_review). Recovery already correlates the real session first-party from the submit tool_call row; it now completes the capture record by re-anchoring sentinel rows — never overwriting real capture provenance (SQL-level guard + conflict surfacing), audited in recovery_actions.jsonl, idempotent, and independent of the diagnosis reopen discipline.
