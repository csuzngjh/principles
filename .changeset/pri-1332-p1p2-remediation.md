---
"@principles/core": minor
---

PRI-1332 (PR #2865 review remediation) — fail-closed evidence trust boundaries:

- Scribe fails closed — no model call — when a required upstream artifact (the dreamer the philosopher names, or the diagnosis of a succeeded diagnostic stage) is missing, purged, corrupt, or not succeeded; legitimately-absent optional stages still degrade as before.
- The decision boundary is derived only from authenticated host-trajectory sources; the diagnostician's own run records never anchor it and never carry temporal visibility labels.
- Only a credibly Owner-authored correction (`isOwnerManualCorrectionEvidence`) and exactly its host turn become `post_hoc_owner_clarification`; ordinary user turns are context.
- Evidence time is read only from server-issued timestamped refs or the server visibility record; unclassified entries stay unknown; an unverifiable `visible_at_decision_time` claim is not adoptable.
- diag_distiller persists schema-known fields only (model-injected trust fields are dropped at the writer).
