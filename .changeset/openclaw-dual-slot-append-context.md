---
"@principles/core": minor
"principles-disciple": minor
"create-principles-disciple": minor
---

Enable OpenClaw dual-slot `appendContext` per-turn principle injection by default (`contextInjection.dualSlotAppendContext: 'on'`), keeping `alwaysOn` principles in `prependSystemContext` for KV-cache prefix stability while routing dynamic principles to `appendContext` under 4-slot `SIZE GUARD` budget control.
