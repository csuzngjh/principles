---
"@principles/pd-cli": patch
"create-principles-disciple": patch
---

Console workspace identity (incident 2026-12-15): `/api/health` instance now reports the bound workspaceDir; `pd console open` never silently reuses a console bound to a different workspace or one that cannot prove its workspace — it binds a correct console on a fallback port instead; the console sidebar always shows which workspace it is bound to, with a plain-language hint when that workspace provably holds no conversation activity.
