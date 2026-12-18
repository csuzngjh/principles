---
"@principles/core": patch
"principles-disciple": patch
"create-principles-disciple": patch
---

Consolidate OpenClaw plugin Phase 2 Batch 3 internals (B1–B3):
- B1: Migrate file locking (`config-health.ts`, `trajectory.ts`) to `@principles/core/principle-tree-ledger`'s `withLock` (`Atomics.wait` + PID-liveness-only eviction), remove duplicate `src/utils/file-lock.ts`, and mark `@principles/core` `"sideEffects": false` so satellite bundles (`rulehost-evidence.js`, `governance-audit.js`) tree-shake unused ledger exports instead of inflating.
- B2: Consolidate `src/core/path-resolver.ts` into `src/utils/workspace-resolver.ts` as the single authoritative workspace/path resolver and remove `src/core/path-resolver.ts`.
- B3: Streamline `src/core/intent-doc-reader.ts` by reusing shared types from `@principles/core/runtime` and directly re-exporting `resetHostIntentDocCacheForTest` as `resetIntentDocCacheForTest`.
