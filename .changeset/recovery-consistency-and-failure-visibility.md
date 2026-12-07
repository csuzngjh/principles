---
"@principles/host-runtime": patch
"@principles/core": patch
---

Incident 2026-12-07 follow-ups: (1) evidence recovery now writes the host-session binding through the ingress schema's verifiedHostSession channel, keeping the persisted payload consistent — an unbound v1 block coexisting with a session hint previously hard-failed re-entry validation forever (ingress_payload_mismatch:unbound_session_hint); (2) deterministic-invalid persisted facts now transition the diagnostician task to needs_human_review with a durable validationFailure record instead of silently spinning every worker cycle with zero trace; (3) evidence recovery no longer reopens the diagnosis family when neither evidence nor binding facts changed — a validation rerun had reset a completed family for no reason. Recovery can reopen needs_human_review families (terminal-until-recovered is recoverable by exactly this authority).
