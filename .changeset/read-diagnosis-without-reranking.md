---
"@principles/core": patch
"@principles/pd-cli": patch
"@principles/codex-adapter": patch
"principles-disciple": patch
---

Read saved diagnosis and reuse decisions without invoking the model again. A finished reuse no longer reports a missing new principle, and rereading does not consume a candidate. `pd pain retry`, the OpenClaw pain hook and the Codex worker recognise a candidate that waits on the Owner for any recorded reason (not only a reuse park) and show its own guidance instead of a bare degraded status.
