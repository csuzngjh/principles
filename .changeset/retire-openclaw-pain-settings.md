---
"principles-disciple": major
"@principles/pd-cli": patch
"create-principles-disciple": patch
---

Retire the OpenClaw-only `.state/pain_settings.json` config and template. Trajectory storage uses the runtime defaults, and the session loop detector uses an 8,000-token input threshold (the retired template used 4,000). No YAML keys are added for these internal values. `pd config doctor` reports an existing legacy file without modifying it; no migration is required.
