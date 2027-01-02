---
"@principles/host-runtime": patch
"@principles/codex-adapter": patch
"@principles/pd-cli": patch
"@principles/pd-console": patch
"create-principles-disciple": patch
---

Replayed Codex transcript evidence rows no longer pass replay time off as event time: when a transcript record proves its own timestamp, a verified-outcome row inserted by a from-zero ingestion is stamped with that recorded event time (untrustworthy or absent timestamps keep the documented write-time stamp). Catch-up results now flag a from-zero live-root ingestion (`initial` plus the stable `transcript_initial_ingest` warning), so a re-read stays observable on the success path instead of being indistinguishable from live activity. (PRI-1378)

Normalize credible recorded times to fixed UTC millisecond precision, fall back to write time when future/invalid, and expose successful initial catch-up counts in CLI, service status, and the existing bounded Console ingestion-health window without classifying success as a degradation.
