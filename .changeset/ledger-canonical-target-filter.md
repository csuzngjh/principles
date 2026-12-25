---
"@principles/core": patch
---

Enforce canonical UUID targets across principle resolution and reuse evidence handling: exclude non-UUID rows from dedup/reuse/trusted target pools, ignore legacy non-UUID evidence on replay, identity resolution and applied-decision conflict vetoes so explicit Owner decisions can recover stale target_ineligible or conflicting-applied state, reject non-UUID targets in appendReuseEvidence, require UUID consistency for getCanonicalPrincipleEligibility, and forbid completing a reuse decision with a different resulting principle.
