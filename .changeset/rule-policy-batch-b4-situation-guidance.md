---
'@principles/core': patch
'@principles/host-runtime': patch
'@principles/codex-adapter': patch
'@principles/workbuddy-adapter': patch
'principles-disciple': patch
---

SPEC-PD-RULE-POLICY-001 tasks 23.2–23.4 (PRI-1338): situation self-assessment prompt injection in all three hosts and OpenClaw block-copy routing.

- 23.3: while at least one RulePolicyV2 rule is live, every host injects the verbatim core-rendered P-1 guidance plus one card line per live rule; shadow-only or empty rule sets inject nothing. The text is rendered solely by core's `renderSituationGuidance` / `renderRulePolicyCard` through the new shared host-runtime assembly `buildSituationGuidanceInjection` — no host defines a word of its own.
- 23.4: an OpenClaw block whose winner is a RulePolicyV2 rule surfaces the rule's own rendered text verbatim as `blockReason`; non-policy blocks keep the existing copy. Codex and WorkBuddy verbatim passthrough of policy block text is locked with real-entry tests.
- 23.2: Property 17 (rule card determinism and completeness) covered by a fast-check property test, mutation-verified.
