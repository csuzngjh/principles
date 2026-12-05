---
"principles-disciple": patch
"create-principles-disciple": patch
"@principles/core": patch
---

Retire OpenClaw-only legacy static prompt injection. The prompt hook now injects only validated Runtime behavior directives, plus INTENT.md when Intent Engineering is explicitly enabled; HEARTBEAT.md, THINKING_OS.md, the fixed governance header, and static core-principle blocks no longer enter the host prompt. Deprecated workspace config keys remain parseable for compatibility, fresh installs no longer ship the retired templates, and installer workspace detection now treats PRINCIPLES.md as the current principles marker while retaining the read-only legacy THINKING_OS.md probe. The @principles/core patch carries only source-comment/test-description corrections around the frozen core-principle registry; it does not change exports, registry data, or runtime semantics.
