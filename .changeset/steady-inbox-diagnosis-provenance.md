---
"@principles/host-runtime": patch
"@principles/codex-adapter": patch
"@principles/workbuddy-adapter": patch
---

Preserve the evaluated Pain Inbox provenance when creating diagnosis tasks. The worker can process approved stall and idle-audit signals without weakening consent or the automatic submission gate.

Background workers recover matching queued Inbox tasks from the old writer using a fenced update. Repaired tasks retain their original IDs, evidence, and authorization requirements.
