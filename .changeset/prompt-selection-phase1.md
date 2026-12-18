---
"@principles/core": minor
"@principles/host-runtime": minor
---

Phase 1 foundation for task-relevant prompt selection: batch SQLite artifact and approval-authority reads (eliminating N+1 queries), surface `principleDraft.applicability` and `title` metadata onto `ActivatedPrinciple`, and add pure two-tier selector `selectPromptDirectivesByTier`.
