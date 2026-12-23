---
"@principles/core": patch
"@principles/codex-adapter": patch
"@principles/workbuddy-adapter": patch
---

Enable `host.openclaw.adaptive_activation`, `host.codex.adaptive_activation`, and `host.workbuddy.adaptive_activation` by default while keeping all three quiet and explicitly disableable via `.pd/config.yaml`. Keep Codex and WorkBuddy hooks quiet when `adaptiveActivation` is not yet configured, and allow initial shared service setup in Console Settings.
