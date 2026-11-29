# AGENT_A_GOLDEN_TRACE_ARCHITECTURE.md

> Read-only architecture investigation for PRI-1310. No production files were modified.

## Bottom line

The existing Golden Trace model is a decision-oriented RuleCode test-vector format, not a trajectory fixture format. `GoldenTraceCase.ruleContext` is consumed as an already-assembled override; no existing replay path derives RuleContextV2 from production-shaped `tool_calls` rows. PRI-1310 therefore requires a thin test-only envelope loader/projection harness, but must reuse existing production assembly and evaluator seams rather than create a replay engine.

## Canonical existing structures

- `packages/principles-core/src/runtime/golden-trace.ts`
  - `GoldenTraceDecision`: `allow | block | propose_correction`.
  - `GoldenTraceCaseKind`: `negative | positive`; positive cases must expect `allow`.
  - optional case-level `ruleContext`.
  - `createSyntheticRuleHostInput()` reuses `buildRuleHostAction()`, `buildRuleHostInput()`, bash-risk classification, line estimation, and optional host tool semantics.
- `packages/principles-core/src/runtime/internalization/rule-context-v2.ts`
  - `RuleContextV2 = { version: 2, history, facts }`.
  - history rows contain production-derived `sequenceId`, `canonicalKind`, `normalizedPath`, outcome.
  - facts use YES/NO/UNKNOWN and nullable counts.
  - `validateRuleContextV2()` enforces the unavailable invariant.
- `packages/host-runtime/src/behavior-history.ts`
  - production-shaped rows are assembled by `assembleBehaviorHistory()`.
  - invalid outcome or malformed params poison the entire window.
- `computeBehaviorFacts()` is shared fact computation in `rule-context-v2.ts`.

## Production assembly entry points

- OpenClaw: `packages/openclaw-plugin/src/core/rule-context-assembler.ts`
  - `buildProductionRuleContext(sessionId, targetPath, dataSource, projectDir)`.
  - session-only, insertion-id window of 20, no host/project/cutoff/current-id filtering.
  - no conservative facts degradation.
- Codex: `packages/host-runtime/src/codex-rule-context-provider.ts`
  - 100-row cutoff/current-id-aware read through `readWorkspaceRuleContextRowsBefore()`.
  - read side is not hostKind-filtered.
  - conservative unknown/null facts when truncated or execute/other participates.
- WorkBuddy: `packages/host-runtime/src/workbuddy-rule-context-provider.ts`
  - strict `hostKind='workbuddy'` filtering.
  - foreign/unattributed/mixed evidence yields precise unavailable reasons.
  - same conservative degradation as Codex.
- Shared reader: `packages/host-runtime/src/workspace-behavior-evidence.ts`
  - SQL visibility ordering is `created_at DESC, id DESC`, reversed for the visible window.
  - this is not causal ordering.

## Rule evaluator entry points

Canonical replay/pre-activation path:

`evaluateRefinerRuleHostGate()` → `createProductionGateDeps()` → `compileHardenedRuleEvaluator()` → `evaluateInRefinerSandbox()`.

Production enforcement path:

`createProductionRuleHostGate()` → `createNodeRuleImplementationRuntime().evaluateBatch()` → result normalization/merge.

PRI-1310 uses both existing seams without implementing another evaluator: the replay/pre-activation `evaluateInSandbox` path for the frozen GoldenTrace allow/block vocabulary, and the production `createNodeRuleImplementationRuntime().evaluateBatch()` path for direct rule-logic-isolated evaluation. F12 additionally exercises the production shared gate so `ruleDecision`, `gateDecision`, and host-effect provenance remain distinct.

## Architectural reuse decision

The implemented harness follows the required boundary:

```text
fixture rows (test-only)
  → as-of-decision projection (test-only)
  → real host provider/assembly path
  → production-derived RuleContextV2/action
  → existing Golden Trace / production RuleCode replay seam
```

The projection layer only filters visible rows and applies `preUpdateOutcome`. It does not compute canonical kind, normalized path, facts, target attribution, causal ordering, or rule decisions.

## Key traps confirmed

1. Do not treat authored `ruleContext` as simulation input; it is only valid for explicit override mode.
2. Do not duplicate provider semantics in test code.
3. Do not use final DB state as decision-time state.
4. Do not treat rowid, insertion order, or `created_at` as causal order.
5. Do not treat non-null `normalizedPath` as resource identity.
6. UNKNOWN/unavailable must not become NO, YES, failure, or success.
7. `requireApproval` is not host pause; `wouldBlock` is not proven host effect.
8. Codex verified-transcript capability is host-specific and must not be extrapolated.
9. WorkBuddy strict attribution and OpenClaw/Codex visibility semantics must remain distinct.

## Package-direction resolution

The shared fixture pack is test-only and lives under `packages/host-runtime/tests`. Host-runtime tests exercise Codex/WorkBuddy production providers. OpenClaw execution was moved into `packages/openclaw-plugin/tests/golden-trajectory/` so OpenClaw-owned tests use the production `TrajectoryDatabase.getRuleHostContextRows` reader and production assembler without reversing production package direction. The openclaw test imports only the shared test harness source for fixture validation/materialization helpers; it does not create any production dependency, new package, or replay engine.

## Verification command

```bash
cd packages/host-runtime && npx vitest run tests/golden-trajectory/golden-trajectory-fixture-pack.test.ts
cd packages/openclaw-plugin && npx vitest run tests/golden-trajectory/openclaw-golden-trajectory.test.ts
```
