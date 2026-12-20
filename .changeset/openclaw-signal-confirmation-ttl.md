---
"principles-disciple": patch
---

Align the OpenClaw `signal_confirmations` durable confirmation queue with the shared Stage-2 candidate TTL (SPEC-PD-ADAPTIVE-CUE-ENGINE-001 §6.2.5): pending rows older than 72h are now terminated as `abandoned(ttl_expired)` before the next confirmation batch, with no model call and no attempts consumed, so stale candidates cannot wait forever when no model is configured and never occupy batch slots. Adds `TrajectoryDatabase.expireStaleSignalConfirmations`, invokes it at the start of `batchConfirmPendingSignals`, logs `SIGNAL_CONFIRMATION_TTL_EXPIRED`, and leaves fresh, Pain-Inbox-routed and terminal rows untouched.
