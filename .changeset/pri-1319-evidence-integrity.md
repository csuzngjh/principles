---
'@principles/core': minor
'@principles/host-runtime': minor
'principles-disciple': minor
'@principles/pd-cli': minor
'@principles/pd-mcp-server': minor
---

PRI-1319 evidence integrity hardening (SPEC v1.1): claim-aware admission gate with full check trail (additive optional admission_json fields; legacy confidence semantics and the 0.5 threshold unchanged; synthetic-only and lineage-only material now refused with dedicated reasons); OpenClaw session-binding claim verification and the governance trajectory reader can read the plugin's own user_turns/assistant_turns tables under the same consent gate (audit B-1/B-2); Stage A/B model inputs are persisted to runs.input_payload and the distiller/router outputs may carry optional parallel confidence dimensions; candidate internalize resolves split-pipeline lineage via the diag_router-<parent> fallback (real-pipeline defect: every MCP candidate was refused internalization).
