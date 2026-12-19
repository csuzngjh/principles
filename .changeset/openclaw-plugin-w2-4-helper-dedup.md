---
"principles-disciple": patch
"create-principles-disciple": patch
---

Consolidate duplicate `isRecord*` guards into `src/utils/io.ts`, reuse `getOwnValue` in `src/index.ts`, deduplicate run tracking and zero-signal helpers in `signal-collector-host.ts`, switch `writeConsumedAdmission` to `atomicWriteFileSync`, and remove unused C5 re-exports (`loadFeatureFlagFromWorkspace`, `isRecord`, `PrincipleTreeLedgerAdapter`, `loadContextInjectionConfig`).
