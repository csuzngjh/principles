---
"@principles/core": patch
"@principles/host-runtime": patch
"@principles/pd-cli": patch
"create-principles-disciple": patch
---

Use the existing profile availability contract for explicit pre-response SDK transport exceptions in the Pi adapter, rather than repeatedly trying output formats on a known unavailable route. Preserve the authorized profile order and existing response, deadline, single-request, and nonavailability guards.
