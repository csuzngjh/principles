---
"@principles/core": patch
---

Add additive `004` SQLite schema tables (`principles`, `rule_candidate_bindings`, `principle_ledger_meta`) and offline importer preparation with read-only `scripts/migrate-principle-ledger-to-sqlite.mjs --dry-run`; confirmed migration is deferred until the P4-3c SQLite reader/writer cutover (PRI-1361 P4-3b).
