---
"@principles/host-runtime": patch
"@principles/codex-adapter": patch
"@principles/pd-cli": patch
"create-principles-disciple": patch
---

Keep Codex transcript ingestion moving when a turn holds several user messages or Codex archived an old rollout. A follow-up the user sends while a turn is still running is stored as an additional message of the turn instead of holding the checkpoint forever; a lineage conflict now names the exact record to quarantine; a rollout Codex compressed to `.jsonl.zst` is a closed transcript, no longer a permanent worker degradation.
