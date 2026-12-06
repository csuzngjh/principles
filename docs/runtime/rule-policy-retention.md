# RulePolicy operational-record retention

This document records the retention policy for the RulePolicy tables in the governance workspace `state.db`.

## `policy_decisions`

`policy_decisions` is an operational Decision_Ledger. Rows are deleted only through `SqliteDecisionLedgerStore.purgeDecisionsOlderThan`; the database trigger enforces the seven-day floor. Production cleanup shares the existing scheduled trajectory-retention sweep (`runTrajectoryRetention`) and uses that sweep's cutoff and configuration. A purge failure is reported in the sweep's `policyDecisions` result and never converts an otherwise completed trajectory sweep into a silent or false success.

## `policy_session_counters`

`policy_session_counters` is not independently time-purged in this batch. It contains only small per-rule/per-session monotonic counters (`rule_id`, host session identity, and integer counts) needed for escalation correctness. Deleting a live counter early would silently reset escalation state. Its upper bound is operational rather than time-based: one row per `(rule, host session)` pair. Sessions are finite host lifetimes, and rows contain no message text, paths, facts, or reasons. A correct cleanup rule needs lifecycle-aware evidence that the rule/session pair can no longer affect enforcement; that policy belongs to the later lifecycle work and must not be approximated by age alone.

## `mode_declarations`

`mode_declarations` is not independently time-purged in this batch. It is the authoritative host self-report used for recovery control, waiver accounting, and session fact evaluation. Deleting the current declaration would change enforcement behavior, and deleting historical declarations by age alone can destroy evidence needed to interpret waiver and declaration trust decisions. Its upper bound is one declaration history per bounded host session, with bounded fields; it does not store prompt or file content. A lifecycle-aware retention rule must be designed together with declaration-history semantics and Owner audit requirements.

## Non-goals

Labels and label cases are learning evidence and are not deleted by this operational sweep. No background daemon or feature flag is introduced; the existing host worker/manual trajectory-retention entry point remains the single production cleanup cadence.
