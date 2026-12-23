---
"@principles/core": minor
"@principles/host-runtime": patch
"create-principles-disciple": patch
---

Reserve a turn-end pushback before sending it (SPEC-PD-RULE-POLICY-IMPACT-001 W1, T04). The turn-end hook counted the session's sent pushbacks and then sent, with an in-process counter for sends whose ledger row was not written yet, so several host processes deciding at the same time each saw a free day and each sent. A turn now takes a slot in a new `policy_pushback_sends` table of the workspace `state.db` first: the slot is what holds the five-per-session-day cap and the one-pushback-per-turn rule, across processes. `SqliteDecisionLedgerStore` gains `reserveTurnEndPushback`, `recordTurnEndPushbackOutcome`, `flagTurnEndPushbackUnverified` and `getTurnEndPushbackSend`; reservations are purged together with the decisions of their day. A replay of a turn never sends a second pushback. One whose sender went away without reporting is recorded as unverified (`pushback_send_unverified`) and still counts against the day. When the slot cannot be taken nothing is sent and the hook says why. The Console no longer calls a pushback without a recorded send "not sent".
