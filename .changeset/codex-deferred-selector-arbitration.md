---
"@principles/host-runtime": patch
"@principles/codex-adapter": patch
---

Route Codex deferred adaptive selection through the same shared scorer arbitration. An already-selected whole-prompt scorer prevents a separate background gap job for that turn, including replays.
