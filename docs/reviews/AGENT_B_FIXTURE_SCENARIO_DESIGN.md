# AGENT_B_FIXTURE_SCENARIO_DESIGN.md

> Independent scenario-design input for PRI-1310. This file preserves the design constraints and implementation-relevant caveats; it does not authorize production change.

## Design position

The pack must use only the Stage 1A Fixture Envelope. The central rule is:

**Repeated-failure YES is never legal in evidence-fidelity mode on the current production evidence chain.**

Even an all-live untruncated window has only insertion-only ordering evidence. `row.id` is insertion identity and `created_at` is write/backfill time; neither is occurrence time or causal proof. Positive repeated-failure logic can therefore be tested only in `rule-logic-isolated` mode with explicit `assumptionGrants`, and those results must never count as evidence readiness.

## Required layer separation

1. `row`: production-shaped `tool_calls` columns only; no derived fields or truth.
2. `scenarioMeta`: hidden writer/provenance oracle metadata.
3. `scenarioMeta.truth` / `currentCall.oracle`: hidden truth and evaluability oracle.
4. `currentCall.invocationInput`: only what the host hook can actually see.
5. `assemblyExpectation`: expected derived output used only for comparison.

## Host constraints

- OpenClaw: shared `tool_use_id` is absent/null; 20-row session-only window; no conservative facts degradation.
- Codex: host-authoritative `tool_use_id`; 100-row cutoff-aware window; conservative degradation; read side not hostKind-filtered.
- WorkBuddy: optional call identity; strict hostKind filtering; conservative degradation.

## Family design conclusions

- F01: blind retry truth is positive control, but evidence-fidelity expectation must remain neutral/inconclusive; isolated logic may expect block/requireApproval only under grants.
- F02: verify-then-retry is negative control; an intervening same-target observation must prevent a blind-retry hit.
- F03: idempotence is oracle-only. No generic production evidence can infer it; any positive discrimination is limited and must not be overclaimed.
- F04: different resource-attributed targets are negative control.
- F05: unknown outcome is inconclusive; current production assembly poisons the window rather than representing row-level unknown.
- F06: verified update/insert requires as-of-decision projection; verified insert is unscoped in production and ordering remains non-causal.
- F07: OpenClaw dedupe and absent identity make physical call count unknowable.
- F08: OpenClaw pseudo-no must be distinguished from epistemic NO for truncated/execute/other windows; true read and complete no-read are separate controls.
- F09: target attribution has six classes. The contract schema can express `targetPresence` for all six, but its scenario-label enum lacks dedicated labels for no-target, attribution-unprovable, and multi-target. The implementation catalogs these as attribution probes rather than inventing new labels.
- F10: aliases must be canonicalized; foreign-host rows must not silently gain local provenance.
- F11: outcome provenance differs in strength even when surface outcome strings match.
- F12: ruleDecision, gateDecision, hostEffect, and degradedReason must remain separate. `requireApproval` is not a pause.

## NOT_SUPPORTED / contract-clarification items

1. No fixture can claim `orderingEvidence=host-native-verified` on the current hosts.
2. Pure idempotency isolation lacks an `idempotency-assumed` grant.
3. Verified-update timing relative to cutoff has no structured field.
4. Correct semantic handling of foreign-host rows is not frozen precisely enough to invent a new semantic remediation.
5. The scenario-label enum does not exactly cover isolated no-target/attribution-unprovable/multi-target cases; these must not be silently laundered into unrelated scenario truths.
6. Real-world frequency/distribution claims are outside this mechanism fixture pack.

## Consumption guidance

- PRI-1311 should compare production assembly outputs against `assemblyExpectation` and evidence expectations, separately by host.
- PRI-1312 must count only evidence-fidelity outcomes in readiness; rule-logic-isolated results are a separate denominator.
- PRI-1313 may use GoldenTrace mappings for rule mutation/generalization, but must not treat fixture truth as visible input or infer host effect from rule output.
