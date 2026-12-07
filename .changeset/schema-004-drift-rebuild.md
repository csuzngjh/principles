---
"@principles/core": patch
"@principles/pd-cli": patch
---

Fix schema-004 data-preserving runtime rebuilds for same-version baseline drift. `pd runtime init --confirm --rebuild-preserve-data` now applies to any incompatible schema-004 `state.db` whose current baseline validation fails closed — including databases that already have `mode_declarations` but drifted on later objects such as `activation_decisions` — while healthy schema-004 databases are left untouched and non-004 databases still refuse rebuild. The core incompatibility error now carries a structured `state_schema_baseline_incompatible` reason code for the CLI repair path.
