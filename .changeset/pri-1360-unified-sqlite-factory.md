---
"@principles/host-runtime": patch
---

Introduce unified SQLite connection factory (`workspace-database.ts`, PRI-1360 P3-1) with consistent `busy_timeout`, race-safe WAL switching, Clean-Slate schema convergence ordering, and guaranteed half-open handle cleanup; migrate the first 14 `host-runtime` modules (22 call sites).
