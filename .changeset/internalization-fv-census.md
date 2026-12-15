---
"@principles/core": patch
---

Add SPEC-PD-FORMAL-VERIFICATION-002 PR A verification infrastructure for the internalization task state machine — no production behavior change. An independent reference oracle now cross-checks the readiness gate and transition-arbitration decisions over exhaustive matrix and fast-check property space; topology and successor-identity invariants are pinned with property tests; and a trigger-based SQLite census dynamically verifies that production write paths only produce documented status-transition edges. The census compiles the first evidence-backed transition table (normal vs exceptional edges with named entry points), documenting where the nominal `canTransitionTo` table diverges from reality (missing `retry_wait → leased` direct re-lease; sanctioned `failed → pending` recovery; unfenced writer findings) as input to Owner decisions before any enforcement work.
