---
"@principles/core": minor
"@principles/host-runtime": minor
"@principles/codex-adapter": minor
"@principles/workbuddy-adapter": minor
"principles-disciple": minor
"@principles/pd-cli": minor
"@principles/pd-mcp-server": minor
---

Add the SPEC v0.7 native decision registration path across the three hosts, MCP, CLI, and Console. Assemble only V2 mode declarations, store trusted invocation provenance for idempotent registration, and read decisions with their original host identity and actual registration time. Retired V1 rows remain untouched and do not block new V2 registration. Preserve existing authorization, deterministic evidence validation, and the single correction-feedback ledger.
