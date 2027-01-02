---
"@principles/core": patch
"create-principles-disciple": patch
---

Make orphan diagnostic recording idempotent when an already-persisted orphan Post is reprocessed: Post redelivery or verified-outcome replay no longer inserts duplicate `orphan_post_tool_call` coverage diagnostics, while a brand-new orphan Post still records exactly one diagnostic and normal Pre-Post linking or late Pre backfill is unchanged. Bundled installer `create-principles-disciple` is declared patch per the release-intent guard (N-3 / C4); repository-side M5 Observatory maintenance scripts (`scripts/dev/`) carry no runtime release surface.
