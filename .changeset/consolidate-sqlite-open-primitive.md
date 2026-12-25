---
"@principles/core": patch
"@principles/host-runtime": patch
---

Consolidate workspace SQLite open primitive onto `@principles/core/runtime/sqlite-open` and remove duplicated `new Database(...)` logic from `@principles/host-runtime` (PRI-1360 P3-1).
