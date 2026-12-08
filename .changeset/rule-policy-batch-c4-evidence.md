---
"@principles/core": minor
"@principles/host-runtime": minor
"@principles/pd-cli": minor
---

SPEC-PD-RULE-PRECONDITION-EVIDENCE tasks 28/29: declaration credibility evidence, durable Fact_Request capture, and offline declaration audit inputs.

Computes investigate/verify cross-check scores for `pd mode declare` from the same host-semantics/path normalization used by production evidence, persists them with the declaration, and returns them in the CLI result. Adds the durable `fact_requests` store keyed by normalized observe fingerprints, wires Artificer `fact_unavailable` and Refiner `no_change` fact requests into production runner assembly, and exposes a read-only list port for Console/Owner inspection. Adds the sampled offline `declaration_audit` scan using the verbatim P-12 judge prompt; it writes `offline_review` Policy_Label evidence only and never changes judgments, decisions, or activation state. `workspace.declarationAuditSampleRatio` controls sampling (default 0/disabled; set a value in `(0,1]` such as `0.2` to opt in).
