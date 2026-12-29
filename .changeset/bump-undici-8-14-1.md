---
"@principles/core": patch
"create-principles-disciple": patch
---

undici 8.13.0 -> 8.14.1 in packages/principles-core and packages/create-principles-disciple (runtime dependency of both published packages). Patch-range dependency bump with no code change; the per-component release-locks already resolve 8.14.1, so only the manifests, root lockfile, and these declarations changed.