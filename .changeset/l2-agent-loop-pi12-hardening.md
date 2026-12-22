---
"@principles/core": patch
---

Harden `L2AgentLoopAdapter` for Pi 1.2: surface `stopReason: error | aborted` directly instead of retrying as empty responses, inject one in-place finalization nudge via `finishTurn`/`prepareNextTurn` before resetting the loop, record `tool_execution_end` `durationMs`/`isError` in telemetry, and mark failed `read_principles`/`read_artifact` tool results with `isError: true`.
