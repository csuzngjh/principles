---
"@principles/host-runtime": patch
"principles-disciple": patch
"create-principles-disciple": patch
---

Fix Stage-2 context-unavailable handling so missing/backfillable host context neither burns model attempts nor stalls classification (SPEC-PD-ADAPTIVE-CUE-ENGINE-001 §6.2.5 follow-up):

- `stage2-context-hydrator`: add `hydrateStage2ContextWithStatus()` with explicit reasons (`source_order_unproven` / `source_order_mixed` / `read_error` retryable; missing anchor/table/db and consent denial non-retryable) and restrict anchor lookup to real observation kinds; keep `hydrateStage2ContextForCandidate()` as the context view.
- Shared Stage-2 pending lifecycle (`governance_signal_admissions` payload): optional `review.contextDeferral` state; `claimPendingCorrectionCandidates` skips rows until `nextRetryAt` and scans past deferred rows; new `deferPendingCorrectionForContext()` CAS-records a deferral without incrementing `attempts` and releases the claim; `recordPendingCorrectionReview` preserves the accumulated deferral budget across retry attempts. `runStage2CorrectionCycle` defers only transient ordering/read waits with bounded backoff/max deferrals/deadline, emits `SIGNAL_STAGE2_CONTEXT_DEFERRED`, falls back to the normal no-context classification after the bounded wait with `SIGNAL_STAGE2_CONTEXT_FALLBACK`, and reports `contextDeferred`.
- OpenClaw queue (`signal_confirmations`): `TrajectoryDatabase.getAssistantTurnContextBeforeUserTurn()` reconstructs bounded facts only from assistant turns before the original user turn (never later replies); `updateSignalConfirmationContext()` backfills unknown snapshots only; `batchConfirmPendingSignals` backfills unknown/legacy rows before classification and logs `SIGNAL_CONFIRMATION_CONTEXT_BACKFILLED` / `..._UNAVAILABLE`.
