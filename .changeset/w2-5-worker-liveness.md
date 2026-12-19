---
"@principles/host-runtime": minor
"principles-disciple": patch
"@principles/codex-adapter": patch
"@principles/workbuddy-adapter": patch
"create-principles-disciple": patch
---

Extract shared worker liveness and lifecycle helpers (`worker-liveness`) into `@principles/host-runtime` and migrate `principles-disciple` (OpenClaw worker), `@principles/codex-adapter`, and `@principles/workbuddy-adapter` to reuse the single authoritative implementation (W2-5).
