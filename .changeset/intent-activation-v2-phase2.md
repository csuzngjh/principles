---
"@principles/core": patch
"@principles/host-runtime": minor
"principles-disciple": minor
"create-principles-disciple": minor
---

Implement SPEC-PD-INTENT-ACTIVATION-V2-001 Phase 2: add `intentFocusBoost` re-ranking in `local_symbolic` (preserving `relevanceThreshold` and idle-turn silence), dual-channel conversational intent proposals with 4 anti-whiplash guardrails (`intent_proposal_observations` & `intent_proposals` in `trajectory.db`, TTL/FIFO bounds, `source-revocation-sweep` purge), draft-assisted authoring (`POST /api/intent/draft` with consent gate, 429 concurrency guard, and deterministic fallback), 3-card primary + 2-card collapsed editor hierarchy, version rollback, pairwise 7-day Slow-Layer cooldown friction, and governed assessment of intent drift for hard-rule suitability (`POST /api/intent/escalate-rulehost` + Today page surface).

Review repair: reuse canonical pending-Pain writes and projections, preserve source authorization when drafting, and do not persist transient host input as Owner intent.

The Owner may request a hard-rule assessment, view its actual diagnosis outcome in the evidence chain, and only mechanically supported rule recommendations can continue to the existing approval process.
