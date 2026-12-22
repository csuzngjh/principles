---
"@principles/codex-adapter": patch
---

Rotate a Codex catch-up checkpoint that cannot be read to the back of the retry queue without advancing its byte offset or ordinal, so a missing or truncated transcript no longer starves valid sessions behind it.
