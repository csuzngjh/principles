---
"principles-disciple": patch
"create-principles-disciple": patch
---

Remove the dead `packages/openclaw-plugin/src/config/` directory (`errors.ts`, `defaults/runtime.ts`, `index.ts`) by inlining the 3 live runtime constants (`TWO_HOURS_MS`, `TRAJECTORY_GATE_BLOCK_RETRY_DELAY_MS`, `TRAJECTORY_GATE_BLOCK_MAX_RETRIES`) and a minimal `PathResolutionError` directly into their sole consumers, and normalize the remaining 5 Windows raw workspace/stateDir path-key caches (`_processedSignalRunKeys`, `_signalCollectorHosts`, `signalClassifierWarnedWorkspaces`, `startedWorkspaces`, `recordedRuleHostFaultKeys`) with `normalizeWorkspaceKey`.
