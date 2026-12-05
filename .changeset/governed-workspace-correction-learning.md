---
"@principles/core": patch
"principles-disciple": patch
"@principles/host-runtime": minor
"@principles/codex-adapter": patch
"@principles/workbuddy-adapter": patch
"create-principles-disciple": patch
---

Use the existing correction observer in Codex and WorkBuddy workers for retained user turns after workspace consent, with bounded optimization and a workspace cooldown. No new feature flag, process or storage migration.

Correction optimization defaults on for all three hosts, but only with explicit conversation consent and a configured model. Existing explicit opt-outs, including values saved by older installers, are not rewritten.

Correction-observer failures log only safe error categories. Hosts share a cooldown without treating another host’s completion as their own processed input.
