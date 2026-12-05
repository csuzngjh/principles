---
"principles-disciple": major
"@principles/pd-cli": patch
"create-principles-disciple": patch
---

OpenClaw now reads tool-observation risk paths from the workspace's `.pd/config.yaml` (`profile.risk_paths`). The plugin and installer no longer ship or initialize `.principles/PROFILE.json` or its schema. If you want to keep settings from that legacy file, migrate the supported settings manually. `pd config doctor` detects the old file and shows the migration step without editing or deleting it.
