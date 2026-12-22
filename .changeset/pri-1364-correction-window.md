---
"@principles/core": minor
"@principles/host-runtime": minor
---

Keep the corrected reply available to OpenClaw root-cause diagnosis: the context assembler now reads the plugin-table correction identity (session, turn index, referenced reply id) through an optional reader method and pins only the target reply plus its earlier history, instead of substituting another window. Promotion behavior is unchanged.
