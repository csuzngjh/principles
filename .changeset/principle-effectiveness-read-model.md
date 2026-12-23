---
"@principles/core": minor
"@principles/pd-cli": minor
"create-principles-disciple": patch
---

Add the read-only principle effectiveness report (PRI-1295). Core adds `readPrincipleEffectiveness` to the `./runtime` subpath; pd-cli adds `pd principles effectiveness --principle-id <id> [--json]`, which reports delivery, runtime-verified behavior evidence and same-anchor Pain recurrence for one principle without scoring, ranking or writing any state.
