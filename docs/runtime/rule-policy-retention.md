# RulePolicy operational-record retention

This document records the retention policy for the RulePolicy tables in the governance workspace `state.db`.

## `policy_decisions`

`policy_decisions` is an operational Decision_Ledger. Rows are deleted only through `SqliteDecisionLedgerStore.purgeDecisionsOlderThan`; the database trigger enforces the seven-day floor. Production cleanup shares the existing scheduled trajectory-retention sweep (`runTrajectoryRetention`) and uses that sweep's cutoff and configuration. A purge failure is reported in the sweep's `policyDecisions` result and never converts an otherwise completed trajectory sweep into a silent or false success.

**Active shadow exemption.** The purge never deletes a decision whose `activation_id` is a still-active `code_tool_hook_shadow_activate` activation. The shadow evidence summary refuses aggregate-only history, so once a sweep removed an unpromoted rule's early rows its `policy_session_counters` entry outlived them and the rule stayed `policy_shadow_aggregate_only`, unable to be promoted, until the Owner restarted the observation. The exemption is reported rather than silent: the purge result and the sweep's `policyDecisions.retainedForActiveShadow` carry `{ activations, decisions }` for the expired rows that were kept.

The accepted consequence is that a shadow activation which is never promoted, rejected or restarted keeps its decisions for as long as it stays active, whatever their age; they return to the ordinary age rule as soon as the activation is closed. A maximum observation lifetime would be a separate product decision and is not introduced here. An activation poisoned before the exemption existed does not recover by itself: the Console offers *Restart observation*, which closes it and opens a fresh window.

### Completeness of recent refinement windows

The purge records the actual deleted count and oldest/newest deleted judgment time per rule version, mode and session in `policy_decision_retention`, in the same SQLite transaction as the deletion. This compact record contains no tool data or text. It does not replace a decision or change the retention cutoff. An intact recent window can still be used after pruning only outside the window, even within a long-lived session. If the recorded deletion bounds overlap a window, or counts indicate an untracked gap, the denominator remains unavailable. The bounds intentionally do not reconstruct individual events across multiple sweeps. Standalone decision or counter writes cannot prove a complete one-to-one history after a purge.

## `policy_pushback_sends`

`policy_pushback_sends` is the lifecycle record of the pushbacks the turn-end hook sends. Before anything is sent, the whole original turn's immutable judgments and their counters commit atomically with its selected row (`reserved`), linked by `decision_id`. The sender then records `accepted`, `failed` or `settled`, and `pending_verification` marks a row whose sender went away without reporting. The row holds the session's five-per-day cap and the one-pushback-per-turn rule across processes. Older interrupted reservations without the original judgment remain receipt evidence only; current rule evaluations cannot reconstruct what was lost.

The table is not part of the schema baseline: a workspace that predates it gets the table the first time one of its turns reserves a slot. `purgeDecisionsOlderThan` purges it in the same transaction and under the same seven-day floor — an unlinked legacy row whose `created_at` is older than the cutoff is eligible; linked receipts are purged with their original judgment, not independently. Until then a row counts against its day's cap whatever its status, except `failed`. The cap is per UTC day, so a row older than a day limits nothing and is kept only as evidence.

## `policy_session_counters`

`policy_session_counters` is not independently time-purged in this batch. It contains only small per-rule/per-session monotonic counters (`rule_id`, host session identity, and integer counts) needed for escalation correctness. Deleting a live counter early would silently reset escalation state. Its upper bound is operational rather than time-based: one row per `(rule, host session)` pair. Sessions are finite host lifetimes, and rows contain no message text, paths, facts, or reasons. A correct cleanup rule needs lifecycle-aware evidence that the rule/session pair can no longer affect enforcement; that policy belongs to the later lifecycle work and must not be approximated by age alone.

## `mode_declarations`

`mode_declarations` is not independently time-purged in this batch. It is the authoritative host self-report used for recovery control, waiver accounting, and session fact evaluation. Deleting the current declaration would change enforcement behavior, and deleting historical declarations by age alone can destroy evidence needed to interpret waiver and declaration trust decisions. Its upper bound is one declaration history per bounded host session, with bounded fields; it does not store prompt or file content. A lifecycle-aware retention rule must be designed together with declaration-history semantics and Owner audit requirements.

## Non-goals

Labels and label cases are learning evidence and are not deleted by this operational sweep. No background daemon or feature flag is introduced; the existing host worker/manual trajectory-retention entry point remains the single production cleanup cadence.
