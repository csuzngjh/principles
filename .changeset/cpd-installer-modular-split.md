---
"create-principles-disciple": patch
---

Modularize the installer implementation into responsibility modules without changing the public installer import paths, export surface, or intended runtime behavior; review-driven hardening also corrects local POSIX shim quoting and keeps the npm pack destination out of shell-visible argv.
