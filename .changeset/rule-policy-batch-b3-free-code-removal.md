---
"@principles/core": major
"@principles/host-runtime": patch
"@principles/pd-cli": patch
---

Remove the free-code RuleCode generation path for SPEC-PD-RULE-POLICY-001 task 21.2. `@principles/core` deletes the `ArtificerL2Adapter` generation assembly, the `artificer-l2-tool-contract` / `artificer-output-typebox` generation-side helpers, and the runner fallback that produced `implementationCode` when no policy evidence was wired; Artificer generation is now exclusively the RulePolicyV2 policy contract introduced in task 21.1. The `./runtime` entry point no longer exports the generation-only symbols `ArtificerL2Adapter`, `ArtificerL2AdapterConfig`, `ArtificerL2OutputCapture`, `ArtificerL2ToolContext`, `ARTIFICER_L2_TOOL_WHITELIST`, `buildArtificerL2Tools`, `ArtificerRuleOutputTypebox`, `ArtificerSourceTraceTypebox`, `GoldenTraceCaseInputTypebox`, and `RULECODE_SPEC_TEXT`. Existing code-bearing artifacts remain reviewable and activatable through the retained evaluation surfaces (`artificer-code-bearing` is intentionally kept until task 35); only the generation branch is removed. `@principles/host-runtime` and `@principles/pd-cli` rewire their internalization assembly and pipeline fixtures onto the policy evidence path with no operator-facing surface change.
