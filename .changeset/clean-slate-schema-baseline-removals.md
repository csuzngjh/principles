---
"@principles/core": patch
"@principles/host-runtime": patch
"principles-disciple": patch
"create-principles-disciple": patch
"@principles/pd-cli": patch
---

Collapse state.db and trajectory.db onto clean-slate baseline schemas, reject pre-baseline databases without migration, and remove legacy trajectory migration helpers from the public export surface.
