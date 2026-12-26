---
"@principles/core": patch
"@principles/host-runtime": patch
"@principles/pd-cli": patch
"principles-disciple": patch
---

Use the existing state.db as the sole runtime principle ledger authority. Preserve admission, reuse evidence, Owner decision history, activation and recall contracts with native row transactions. Provide a one-time offline lossless migration for existing workspaces instead of a permanent JSON fallback.
