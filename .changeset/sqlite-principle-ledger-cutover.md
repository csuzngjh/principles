---
"@principles/core": patch
"@principles/host-runtime": patch
"@principles/pd-cli": patch
"principles-disciple": patch
"create-principles-disciple": patch
---

Use the existing state.db as the sole runtime principle ledger authority. Preserve admission, reuse evidence, Owner decision history, activation and recall contracts with native row transactions. Provide a one-time offline lossless migration through the standalone installer for existing workspaces instead of a permanent JSON fallback.

Remove obsolete JSON file APIs LedgerFileAvailability, getLedgerFilePathPublic, readLedgerFileState and saveLedger. External readers use readLedgerState. Existing principle add/update/evidence/metrics operations retain their contract.

For the first SQLite-only release, existing users close their relevant host applications and run the official signed standalone installer once. The installer verifies and migrates their existing data; users do not run maintenance scripts or delete files. Subsequent compatible updates use the normal update path.
