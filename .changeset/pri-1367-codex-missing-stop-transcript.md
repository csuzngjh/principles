---
"@principles/codex-adapter": patch
---

Record a pathless Codex Stop event through the shared ingestion pipeline so the missing-transcript reason is logged durably, without creating a checkpoint or substituting another session.
