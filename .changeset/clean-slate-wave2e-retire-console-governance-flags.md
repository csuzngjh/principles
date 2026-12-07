---
"@principles/core": patch
"create-principles-disciple": patch
---

Clean-Slate Wave 2E: retire the graduated `principle_governance_projection_v2` and `governance_experience_v1` feature flags (removing their 403 gates on Console governance/owner-decision endpoints, removing them from `namingPolicy.frozenWireLiterals`, and deleting the legacy `!experienceMode` FocusPage queue UI while keeping `/api/governance/queue` for DebtPage).
