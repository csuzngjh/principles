---
"@principles/core": major
"create-principles-disciple": patch
---

Retire the legacy target-evidence boolean-probe compatibility path under the Clean-Slate contract. Waiting target-evidence reconciliation now requires the structured exact-turn reader, the invalid-ready legacy sweep/cursor and picker guard are removed, and receipt replay re-admission is limited to current waiting/unset recovery states. Codex, OpenClaw, and WorkBuddy workers already wire their structured host evidence readers and source-material authorization ports.
