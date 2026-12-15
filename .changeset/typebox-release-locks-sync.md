---
"create-principles-disciple": patch
"@principles/core": patch
---

chore(deps): sync typebox to 1.4.9 across release-locks

Dependabot bumped typebox to ^1.4.9 in create-principles-disciple and
principles-core, but the pre-generated component release locks still
pinned typebox@1.4.8, which broke `npm ci` in the packaged-install
smoke test. This regenerates the pinned typebox entries (version,
resolved URL, integrity) in all eight release-locks so they satisfy
the ^1.4.9 range declared by both packages.
