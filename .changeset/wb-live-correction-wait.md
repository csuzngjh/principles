---
"@principles/host-runtime": patch
"@principles/core": patch
"@principles/codex-adapter": patch
"@principles/workbuddy-adapter": patch
"@principles/pd-cli": patch
"principles-disciple": patch
---

Bridge the two WorkBuddy identity spaces and make a late-evidence correction recoverable (SPEC-PD-MULTI-HOST-GOVERNANCE-CONSOLE-001 §5.1.1/§5.3). A live WorkBuddy keyword correction whose transcript record is not committed yet now waits as `awaiting_evidence` on a native trigger identity instead of being abandoned; the Stop hook or the worker catch-up proves the mapping and continues the same admission row onto the canonical observation identity, bounded by a 24h deadline, source revocation and ambiguity refusal. Host workers only claim diagnostician tasks of their own host (plus unattributed ones), Stage-2 correction review runs before the host tool declaration write in both workers, and `pd health codex` reports the size and next check of waiting corrections.

`pd service status --json` now carries each workspace's binding evidence: every listing source (install manifest, or the claiming host and how the claim was established), the on-disk checks, the structured reason and next action of a non-authorized verdict, and the discovery sampling time (`discoverySampledAt`, absent when the manifest could not be read — then an empty list means "not sampled", never "no workspaces"). The Console status route verifies these rows field by field and refuses the whole document on an unknown value or an inconsistent binding instead of trusting `schemaVersion` alone.
