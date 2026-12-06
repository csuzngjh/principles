---
"@principles/core": minor
"@principles/host-runtime": minor
"@principles/pd-cli": minor
"principles-disciple": patch
"create-principles-disciple": patch
---
Add the SPEC-PD-RULE-POLICY-001 phase 2 mode surface. `@principles/core` gains the cognitive-act registry with verbatim prompts and output validators, mode declaration validators, and an append-only `mode_declarations` table in the `state.db` baseline and the new `@principles/core/runtime/internalization/rule-policy-modes` subpath. `@principles/host-runtime` gains the `rule-policy-paths-fs` subpath. `@principles/pd-cli` gains `pd mode declare|waive|show`. `mode_declare` and `mode_waive` become registered recovery control surfaces; the `pd` command recognizer accepts only an absolute executable path supplied through `trustedPdBinaries` (bare `pd` is not trusted), and the host-runtime recovery probe reports the two new capabilities, and the console activations model (shipped inside create-principles-disciple) lists them. The built-in exemption for rule-policy write targets moves to `.principles/modes/`. Existing `004` workspaces are not migrated automatically: they fail closed as baseline drift. Owner-opted-in rebuild is available as `pd runtime init --confirm --rebuild-preserve-data`, which archives the old database, recreates the current baseline, and imports compatible rows; plain `pd runtime init --confirm` still refuses to overwrite the old database.
