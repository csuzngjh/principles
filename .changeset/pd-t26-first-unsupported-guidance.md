---
"@principles/codex-adapter": patch
---

Clarify that a first transcript rejected as unsupported will not be retried in the background; a later authenticated Codex event is processed as a fresh event when its format is supported.
