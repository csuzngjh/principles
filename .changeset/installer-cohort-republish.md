---
"create-principles-disciple": patch
---

Republish the installer payload so its bundled runtime cohort is refreshed from the already-published npm artifacts. create-principles-disciple@1.159.13 still bundles @principles/host-runtime 5.5.1 and @principles/pd-cli 4.2.1 even though 5.5.2/4.3.1 are published; production upgrades therefore keep installing the pre-#2989 runtime. No installer behavior change.
