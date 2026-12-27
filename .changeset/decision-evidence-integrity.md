---
"principles-disciple": patch
"@principles/core": patch
"@principles/host-runtime": patch
"@principles/codex-adapter": patch
"@principles/workbuddy-adapter": patch
"@principles/pd-mcp-server": patch
---

Keep registration guidance conditional on tool availability, bind retries to host attestations, retain original receipts and report incomplete evidence without claiming compliance. OpenClaw now registers a single native tool bound to the executing session instead of relying on MCP transport metadata.
