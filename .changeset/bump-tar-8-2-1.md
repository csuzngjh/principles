---
"create-principles-disciple": patch
---

tar range bump to ^8.2.1 (resolved 7.5.22 -> 8.2.1) in packages/create-principles-disciple (installer runtime dependency for archive extraction). Dependency major-range bump with no code change in this PR; only the installer manifest range, the root lockfile (nested resolution 8.2.1), and this declaration changed. CI smoke/install checks re-prove the extraction surface against 8.2.1.
