---
"@principles/host-runtime": patch
---

Complete unified SQLite connection factory migration for all remaining 31 call sites in `@principles/host-runtime` (53 → 0 raw `new Database(` outside `workspace-database.ts`) and add permanent architecture regression guard test (PRI-1360 P3-2).
