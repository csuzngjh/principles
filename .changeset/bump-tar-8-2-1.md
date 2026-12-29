---
"create-principles-disciple": patch
---

tar major bump 7.5.22 -> 8.2.1 in packages/create-principles-disciple (installer runtime dependency for archive extraction). tar 8 removed the `sync` extract option in favor of the dedicated `extractSync` function: the three release tests that extracted archives migrated to `extractSync` (same synchronous-completion semantics they relied on; no assertion weakened). The vestigial `@types/tar@7` stub devDep is dropped (tar ships its own type definitions since v7+; npm flagged the stub as unnecessary). Locks resynced across all tiers (root, installer-nested, release-locks) so every manifest/lock pair validates under npm ci.
