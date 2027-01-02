---
'@principles/core': patch
'@principles/host-runtime': patch
'@principles/pd-cli': patch
'@principles/codex-adapter': patch
'@principles/workbuddy-adapter': patch
---

Use the same bounded correction observer deadline on all supported hosts, honor shorter parent/caller budgets, and distinguish verified model timeouts from invalid or explicitly truncated outputs. Also recognize API keys saved in the PD Console through the same credential resolver used at model dispatch, without exposing key values.
