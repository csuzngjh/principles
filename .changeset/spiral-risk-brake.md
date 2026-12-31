---
"@principles/core": minor
"@principles/host-runtime": minor
---

Implement the non-blocking 43% tool-failure spiral risk brake (`SPEC-PD-SYMBOLIC-DECISION-LAYER-001 v0.2`): add pure `computeSessionSpiralRisk` and `SPIRAL_RISK_DEFAULTS`, bump `FACT_CATALOG_VERSION` to 4 with `session.failRate15` and `session.spiralRiskScore`, add closed-world `spiralBrake` config (`off` | `shadow` | `remind`, default `shadow`), and wire `spiral-brake-evaluator` into the production policy gate with cross-process ledger cooldown, replay dedup, and activity-read caching.
