---
"principles-disciple": patch
"create-principles-disciple": patch
---

Slim `packages/openclaw-plugin` (Batch 2 cleanup, A1–A7): remove unreachable dead files and pass-through re-export shims, strip dead `EventLog` stats/recording methods and dead `session-tracker` disk persistence, remove retired slash-command workspace resolvers and env-help helpers, narrow top-level public exports in `src/index.ts` and `src/openclaw-worker.ts`, and remove unused runtime npm dependencies (`commander`, `micromatch`; move test-only `@sinclair/typebox` and `js-yaml` to `devDependencies`). `create-principles-disciple` is included to keep the bundled plugin release cohort aligned.
