---
"@principles/core": patch
"@principles/host-runtime": patch
"@principles/pd-cli": patch
"@principles/pd-console": patch
"principles-disciple": patch
"create-principles-disciple": patch
---

Add optional `runtimeProfiles.*.outputPathStrategy` configuration for pi-ai profiles. The setting accepts exactly the existing PiAiRuntimeAdapter strategies (`tool_call_first`, `json_mode_first`, `free_form_only`), preserves the historical `tool_call_first` default when omitted, and is carried through production adapter construction and Console config writes.
