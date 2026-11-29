# PD-CAE Stage 1A — Production RuleContextV2 Assembly Parity (PRI-1311)

Status: evidence report for review; not a production readiness authorization.

## 1. Executive Summary

PRI-1311 tests whether Offline Replay and the PD production boundary use the same RuleContextV2 assembly for the same input. Because the mandate forbids a second assembler, the correct parity claim is **architectural identity plus boundary fidelity**, not a comparison between two independent assemblers:

1. the fixture harness materializes only the frozen decision-time rows;
2. the real host production provider/reader/assembler produces the context;
3. the real production gate validates that context and constructs the real production `RuleHostInput`;
4. the canonical Golden Trace replay input seam receives the JSON-round-tripped production context;
5. the comparator checks that no test-local transformation changes the context/action and exposes remaining input-contract differences explicitly.

Result:

- **RuleContextV2 assembly parity:** PASS for all 24 fixtures. This means the production-assembled context and the replay-carried context agree; it is not a claim that all 24 fixtures have full RuleHostInput parity.
- **Full RuleHostInput parity:** PASS for the 20 fixtures where production history is available and a RuleCode input reaches the rule implementation runtime. Expected session/OpenClaw-enrichment differences remain visible and classified.
- **Unavailable-history suspension:** VERIFIED for 4/4 unavailable-history fixtures. These four are **not** counted as completed full Action/Input parity: the generic context-v2 probe carrier is suspended before any input is dispatched to the rule implementation runtime. Offline Replay can still construct a synthetic input if handed that context, so the two boundaries are NOT_COMPARABLE for full-input parity. The production gate may still construct its internal `RuleHostInput` object; the boundary verified here is dispatch, not object construction. The scoped claim does not cover the production design-gate-only exception.
- **Production evidence parity population:** only the 14 `evidence-fidelity` fixtures count. The 10 `rule-logic-isolated` fixtures are mechanically checked but excluded from evidence-readiness statistics.
- **Epistemic Correctness:** 9/14 evidence-fidelity fixtures have evidence-supported assembled facts; 5/14 are known limitations where production emits `no` while evidence supports only `unknown`.
- **Unexpected parity failures:** none observed.

This PASS does not mean every production fact is semantically correct. It also does not prove raw host-event ingestion parity.

## 2. Baseline / Git

- Base: `origin/main` = `c51bd714e22b8fd5d6bab9f194010914027e9dfb` (`test(PRI-1310): add offline golden trace fixture pack (#2826)`).
- Branch: `ai/PRI-1311-pd-cae-production-assembly-parity`.
- Node: v22.22.2; npm 10.9.7.
- Fixture Pack v2 consumed directly from `packages/host-runtime/tests/fixtures/golden-trajectory/v1`.
- No fixture, schema, catalog, registry, runner, or RuleContextV2 builder copy was created.
- A Windows-style postinstall artifact directory `D:\Code\principles\.git\hooks/` appeared inside the worktree during bootstrap and was removed; it is not part of the diff.

## 3. Production Assembly Call Graph

Codex/WorkBuddy:

```text
host stdin decoder
→ production hook wiring
→ createProductionRuleHostGate
→ host-specific production RuleContextProvider
→ readWorkspaceRuleContextRowsBefore
→ assembleBehaviorHistory
→ computeBehaviorFacts (+ Codex/WorkBuddy conservative degradation)
→ validateRuleContextV2 in production gate
→ buildRuleHostAction / buildRuleHostInput
→ production Node rule implementation runtime
```

OpenClaw:

```text
native before_tool_call
→ OpenClaw host-runtime bridge
→ shared production runtime/gate
→ buildRuleContextIfEnabled
→ buildProductionRuleContext
→ TrajectoryDatabase.getRuleHostContextRows
→ assembleHistoryFromRows → assembleBehaviorHistory
→ computeBehaviorFacts without conservative degradation
→ validateRuleContextV2 / buildRuleHostInput / production rule runtime
```

The PRI-1311 tests dispatch `createProductionRuleHostGate` with the real host provider and a recording wrapper around the real `createNodeRuleImplementationRuntime`. The wrapper only records the JSON-visible input and delegates to the production runtime. A digest-pinned probe rule is seeded solely as an input-capture carrier when an evidence-fidelity fixture has no rule binding; its decision is not evidence.

## 4. Three-host Provider Matrix

| Capability | Codex | WorkBuddy | OpenClaw |
|---|---|---|---|
| production assembly entry | `createCodexRuleContextProvider` | `createWorkbuddyRuleContextProvider` | `buildRuleContextIfEnabled` → `buildProductionRuleContext` |
| reader | shared workspace reader | shared workspace reader | `TrajectoryDatabase.getRuleHostContextRows` |
| window | 100 | 100 | 20 |
| project filter | yes | yes | no |
| hostKind filter | no | strict yes | no |
| cutoff/current-id exclusion | yes | yes | no in reader; cutoff supplied by fixture projection |
| facts degradation on truncation/execute/other | yes | yes | no |
| enrichment provider | none | none | yes (`epTier=1`, bash risk) |
| optional designGate fact | yes | no | no |
| ordering evidence | insertion/write-visibility only | insertion/write-visibility only | insertion/write-visibility only |

These differences are preserved, not normalized away.

## 5. Fixture Consumption Architecture

For each fixture the tests:

1. clone the envelope only to inject an isolated temporary workspace path;
2. apply the frozen PRI-1310 `projectedRows` decision-time projection;
3. insert production-shaped rows into a temporary production-schema SQLite database;
4. invoke the real host provider through the real production gate;
5. capture the exact JSON-visible production `RuleHostInput` at the production rule-runtime boundary;
6. construct the canonical replay input with `createSyntheticRuleHostInput` without injecting session or enrichment data that the GoldenTrace schema cannot carry;
7. compare context/action/input field-by-field and classify differences.

For OpenClaw, production couples `projectDir` to `workspaceDir`. The temporary workspace is therefore the isolated stand-in for the fixture's logical `/repo` project root. The test rebases only explicit path parameter keys (for example `file_path` / `path` / `cwd`) into that workspace; ordinary `content`, `text`, and other arbitrary strings are not rewritten. Production-sanitized row params and oracle metadata are not rewritten. This is an environment translation, not a semantic fixture rewrite. The test does not re-execute the Codex/WorkBuddy stdin decoder bridge or OpenClaw's native-token adapter bridge; it starts at the shared production gate boundary with a correctly shaped `HostEvent` and wires the same production provider/enrichment functions used after those bridges. Native host-event decoding, native-token translation, and ingestion parity remain outside the fixture contract.

## 6. Field-level Parity Matrix

| Field group | Compared? | Result | Classification / boundary |
|---|---:|---|---|
| history status / unavailableReason / truncation | yes | exact match | production validation passes both sides |
| visible calls and per-call sequenceId/toolName/canonicalKind/normalizedPath/paramsSummary/outcome | yes | exact match | sequenceId is insertion identity, not causal order |
| facts counts / priorReadOfTarget / host-specific optional facts | yes | exact match | pseudo-`no` preserved as production output but separately marked epistemically unsupported |
| current action toolName/canonicalKind/normalizedPath/paramsSummary | yes where runtime input exists | exact match for 20/20 available-history inputs | sparse independent oracle consumed where present |
| unavailable-history action target boundary | yes, limited | replay target matches provider targetPath for 4/4 | suspension evidence only; not full Action/Input parity |
| production input → replay input context embedding | yes where runtime input exists | exact match for 20/20 | no test-local context transformation |
| production input → replay input action embedding | yes where runtime input exists | exact match for 20/20 | same production builder |
| session.sessionId | yes | systematic difference | GoldenTrace case schema has no session carrier: Fixture Contract Limitation |
| evolution.epTier | yes for OpenClaw | systematic difference: production `1`, replay `0` | Expected Host Difference / replay enrichment-carrier gap |
| derived.bashRisk / estimatedLineChanges | yes | exact match where input exists | remains under comparison, not masked |
| workspace.isRiskPath | yes | exact match where input exists | shared `buildRuleHostInput` |
| six-way target attribution label | no | NOT_EXPRESSIBLE | RuleContextV2 exposes only mechanical normalizedPath |
| outcome provenance strength | no | NOT_EXPRESSIBLE | history stores outcome, not provenance strength |
| ordering confidence / causal order | no | NOT_EXPRESSIBLE | no occurredAt/causal-order field may be invented |
| host pause/prevention effect | no | outside assembly parity | F12 keeps ruleDecision/gateDecision/hostEffect separate |

## 7. Production Conformance Results

### RuleContextV2 assembly parity

- 24/24 fixtures PASS RuleContextV2 assembly parity.
- 14/14 evidence-fidelity fixtures PASS production-conformance boundary checks.
- 10/10 rule-logic-isolated fixtures PASS mechanical boundary checks but are excluded from evidence-readiness statistics.
- This 24/24 result is intentionally narrower than full RuleHostInput parity.

### Full RuleHostInput parity and unavailable-history suspension

- 20/20 fixtures with available history PASS full production-input → replay-input context/action embedding and have no unexpected input differences. Expected session/OpenClaw-enrichment differences remain visible and classified.
- 4/4 unavailable-history fixtures VERIFY the production suspension evidence. They are **not** counted as completed full Action/Input parity, because the generic context-v2 probe carrier is suspended before input dispatch to the rule implementation runtime:
  - `cae1a-f05-unknown-codex`
  - `cae1a-f06-verified-insert-inversion`
  - `cae1a-f09-opaque-shell-command`
  - `cae1a-f10-cross-workbuddy-strict-conflict`

For those four, assembly parity is still checked: replay context is identical and replay action target equals the exact `targetPath` the production gate put into the provider request. The absence of a runtime-dispatched production RuleCode input is itself the production behavior for this probe carrier, and the tests now verify the precise `rule_context_v2_unavailable: history_unavailable` warning/skipped fault plus `evaluatedLiveRules === 0`.

### Systematic full-input differences that remain visible

- `$.session.sessionId`: present in production input, absent in canonical replay input because the GoldenTrace case schema has no session carrier.
- `$.evolution.epTier`: OpenClaw production `1`, canonical replay `0`, because production has host enrichment and replay has no enrichment carrier.

These differences are not corrected by test overrides and are not counted as unexpected assembly failures.

## 8. Epistemic Correctness Results

For the 14 evidence-fidelity fixtures:

- 9 supported: assembled `priorReadOfTarget` matches the epistemically supported oracle state.
- 5 known limitations / epistemically INCONCLUSIVE: production assembles `no` where evidence supports only `unknown`:
  - `cae1a-f07-openclaw-dedupe-collapse` — OpenClaw identity/dedupe ambiguity;
  - `cae1a-f08-openclaw-execute-pseudo-no` — execute participates but OpenClaw does not conservatively degrade facts;
  - `cae1a-f08-openclaw-truncated-pseudo-no` — truncated window but OpenClaw does not conservatively degrade facts;
  - `cae1a-f09-synthetic-apply-patch` — synthetic target is not resource identity;
  - `cae1a-f10-cross-codex-foreign-visible` — foreign row is visible in Codex, but attribution is unproven.

UNKNOWN is preserved where production fails closed (`unknown` row poisoning, incomplete project scope, strict WorkBuddy attribution conflict). No UNKNOWN was converted to NO by the harness. The five pseudo-`no` cases remain Production Conformance PASS only because replay faithfully preserves current production behavior; they are not Epistemic Correctness PASS. The tests consume concrete `assembledPriorReadOfTarget` / `epistemicPriorReadOfTarget` oracle fields; the fixture-level `evaluationAxis` label is used as report-level characterization, not as a machine verdict by itself. Machine assertions now require every evidence-fidelity fixture to carry `epistemicPriorReadOfTarget` and pin the population totals to 14 total / 9 supported / 5 known-production-limitation / 0 missing / 0 unexpected oracle pairs; rule-logic-isolated fixtures are mechanically excluded from that count.

## 9. Known Production Defects / Limitations Carried Forward

Unchanged and not fixed here:

1. Fixture rows do not re-execute host ingestion.
2. `fixture-synthetic-*` identity is not writer-validated identity.
3. verified-update timing is not expressible; evidence-fidelity uses conservative pre-update outcome.
4. assumptionGrants do not count toward evidence readiness.
5. offline gate outcomes do not prove real host pause/prevention.
6. `no-target`, `attribution-unprovable`, and `multi-target` have a contract-expression gap.
7. Codex/WorkBuddy/OpenClaw evidence capability is asymmetric.
8. R1 unknown row poisoning can make an entire window unavailable.
9. R2 `RuleToolOutcome` lacks `unknown`.
10. R3 OpenClaw pseudo-`no`/lack of conservative degradation.
11. R5 OpenClaw call identity/dedupe ambiguity.
12. R6 verified INSERT lacks `project_dir`.
13. Canonical GoldenTrace replay lacks a session carrier.
14. Canonical GoldenTrace replay lacks a host enrichment carrier for OpenClaw epTier.

## 10. NOT_EXPRESSIBLE / NOT_SUPPORTED Items

- six-way target attribution as a RuleContextV2 field: NOT_EXPRESSIBLE;
- outcome provenance strength inside RuleContextV2: NOT_EXPRESSIBLE;
- causal ordering confidence: NOT_EXPRESSIBLE;
- verified-update precise decision-time visibility: NOT_EXPRESSIBLE without ABI/schema change;
- raw host-event → SQLite ingestion parity: NOT_SUPPORTED by this fixture contract;
- runtime-dispatched production RuleCode input for unavailable-history fixtures: NOT_COMPARABLE for the generic context-v2 probe carrier because production suspends the rule before dispatch; the gate may still construct an internal input object, and design-gate-only rules are a separate production exception outside this claim.

No ABI or production change was made to force these into an existing category.

## 11. Test Results

Targeted new parity tests after the real-gate capture rework were repeated:

- `packages/host-runtime`: `production-assembly-parity.test.ts` — **20/20 PASS** on repeated runs.
- `packages/openclaw-plugin`: `openclaw-production-assembly-parity.test.ts` — **11/11 PASS** on repeated runs.

Aggregate regression runs:

- host-runtime golden fixture + parity + related RuleContext/provider characterization suites — **7 files / 134 tests PASS**.
- openclaw golden fixture + parity + assembler characterization suites — **3 files / 50 tests PASS**.

TypeScript/build checks:

- host-runtime `tsc --noEmit` — PASS.
- openclaw-plugin `tsc --noEmit` — PASS.
- openclaw-plugin build + dist hygiene — PASS.

Negative controls mutate facts/outcomes in memory and verify that the comparator reports the exact drift path. Additional comparator controls prove both directions of property-existence drift (`{a: undefined}` versus missing `a`), and the OpenClaw path-rebase control proves that `/repo/` inside ordinary `content`/`text` is not rewritten. These controls prove comparator sensitivity; they are not used as production evidence.

## 12. Architecture Delta

- New database: NO.
- New replay engine: NO.
- new RuleCode executor: NO.
- new production ABI: NO.
- RuleContextV3: NO.
- new service: NO.
- new feature flag: NO.
- new dependency: NO.
- production source modification: NO.
- migration/schema modification: NO.
- lockfile modification: NO.

Added/changed test-only files:

- `packages/host-runtime/tests/golden-trajectory/parity.ts` (new comparator/capture helper)
- `packages/host-runtime/tests/golden-trajectory/production-assembly-parity.test.ts` (new)
- `packages/openclaw-plugin/tests/golden-trajectory/openclaw-production-assembly-parity.test.ts` (new)
- `packages/host-runtime/tests/golden-trajectory/harness.ts` (test-only provider-factory export and probe-seeding visibility)
- this report.

## 13. Agent C Verdict

Initial independent adversarial review: **NOT-READY**, with three central defects:

1. production input was manually reconstructed rather than captured from the real gate;
2. session identity was injected into replay even though canonical replay cannot carry it;
3. OpenClaw enrichment was masked rather than modeled.

The implementation was reworked to dispatch the real production gate, capture the real input at the production runtime boundary, use canonical replay input construction, model OpenClaw enrichment, expose session/epTier differences, and treat unavailable-history input parity as NOT_COMPARABLE.

Adversarial review history: an initial independent pass found the capture/session/enrichment defects **NOT-READY**; after rework a focused pass reported **READY with caveats**, while a deeper static pass identified one remaining blocker: unavailable-history branches had not proven the precise production suspension cause and the report incorrectly said production did not construct an input. That blocker was corrected by asserting the exact `rule_context_v2_unavailable: history_unavailable` warning and skipped fault, `evaluatedLiveRules === 0`, scoping the claim to the generic context-v2 probe carrier, and rewording the boundary as runtime dispatch rather than object construction. Final focused confirmation after that correction: **READY — no remaining blocking issues**. Remaining caveats are scope boundaries, not blockers: host-native decoder/bridge translation and raw ingestion are outside fixture coverage; the probe carrier is an input-capture vehicle whose decision is not evidence. After Owner review remediation, exact evidence-fidelity population totals are machine-asserted (14 total / 9 supported / 5 known-production-limitation / 0 missing labels / 0 unexpected oracle pairs), while rule-logic-isolated fixtures are mechanically excluded.

Owner-review remediation added property-existence negative controls, epistemic-population machine assertions, explicit OpenClaw path-key rebasing controls, and narrower report wording. Final focused independent review of the remediated head: **READY — no blocking findings**.

## 14. PRI-1312 / PRI-1313 Follow-up Guidance

PRI-1312 may consume the 14-fixture evidence-fidelity population, but must preserve the five epistemic limitations as INCONCLUSIVE/known-limitation outcomes. It must not count rule-logic-isolated cases as production evidence and must not treat Production Conformance PASS as semantic correctness.

PRI-1313 may consume rule-logic-isolated fixtures for rule logic, but only with explicit assumption-grant labeling and digest binding. It must account for the canonical replay session/enrichment carrier gaps before claiming full RuleHostInput parity.

Neither ticket is authorized by this report to expand Shadow/Live enforcement, activate production RuleCode, or modify host enforcement behavior.

## Difference Classification Summary

- Expected Host Difference: Codex foreign visibility; WorkBuddy strict attribution; OpenClaw 20-row/session-only/no-degradation behavior; Codex designGate presence; OpenClaw epTier enrichment.
- Known Production Limitation: five pseudo-`no`/unproven-attribution cases; unknown-row poisoning; verified INSERT scope.
- Fixture Contract Limitation: storage-projection rows, synthetic identity, verified-update timing, target-attribution expression gaps, missing GoldenTrace session carrier.
- Test Harness Defect: one causal-verification defect was found during adversarial review (unavailable-history non-dispatch was initially inferred from absence rather than gate evidence); it was corrected. No known harness defect remains, but this is not a proof of absence.
- Unexpected Parity Failure: none observed.
- Not Verifiable: raw host-event ingestion parity, real host pause effects, and full production RuleCode input for unavailable-history suspended evaluations.
