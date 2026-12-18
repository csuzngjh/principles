---
"principles-disciple": patch
"create-principles-disciple": patch
---

Harden `@principles/openclaw-plugin` runtime invariants (Batch 1): canonicalize workspace singleton map keys and `PathResolver` suffix stripping across Windows path variants, close ledger/receipt SQLite connections in `WorkspaceContext.dispose()`, bound in-memory session and cooldown maps with clock-rollback resilience, enforce multi-workspace isolation across session/cooldown/retention-sweep state, and replace the unbounded `listToolCallsForSession` hot-path call in `before_prompt_build` with a bounded projection query.
