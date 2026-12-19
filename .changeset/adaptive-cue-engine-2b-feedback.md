---
"@principles/host-runtime": patch
---

Add the shared cue-feedback write path of SPEC-PD-ADAPTIVE-CUE-ENGINE-001 (phase 2B): one contribution per workspace, domain, target and original detection in `trajectory.db` (`governance_cue_feedback`), idempotent redelivery, same-source replacement, exclusion of unresolved classifier conflicts, precedence of an explicit Owner semantic answer, no revival of inactive targets, and derived per-cue TP / FP / exposure statistics plus bounded MISS references. Stores identifiers, verdicts and offsets only; does not touch admission, Pain or the legacy `correction_keywords.json` store. Also splits the admission rule version (`SHARED_CORRECTION_RULE_VERSION`, unchanged value 2) from the lexicon snapshot revision (`storeRevision`), so lexicon changes no longer re-key the STRONG rate-limit bucket.
