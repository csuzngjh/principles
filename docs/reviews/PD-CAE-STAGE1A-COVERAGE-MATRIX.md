# PD-CAE Stage 1A — Coverage & Evidence Readiness Matrix

> Baseline: `1b50814cec7b850d8b34c464d8f44c167b35f017` (`origin/main` at branch update; OpenClaw citation lines rechecked after merge)
> Scope: static production source, existing tests, Stage 0/1A characterization documents, PRI-1310 fixtures, PRI-1311 parity report.
> Data boundary: no production workspace database was read; no real user trajectory was queried; no production instrumentation or host experiment was added.

## 1. Executive Summary

**Verdict: PASS_WITH_LIMITATIONS.** This matrix establishes the evidence boundary for Codex, WorkBuddy, and OpenClaw. It does **not** show that any host is production-closed-loop ready.

Central findings:

1. **No production-traffic coverage rate is measurable from the available evidence.** The total host-call denominator, hook-unreachable count, real unknown/NULL/truncated proportions, and real host-effect rates are all `NOT MEASURED` or `NOT_MEASURABLE_OFFLINE` under the Stage 1A data boundary.
2. **The PRI-1310 fixture pack is a curated semantic test population, not a frequency model.** It contains 24 fixtures: 14 evidence-fidelity and 10 rule-logic-isolated. All 24 current fixture oracle records are constructed as `hookRouted=true` and `gateEntry=evaluated`; therefore the pack has no pre-gate-routing/admission variation to measure. Independently, fixture `hookRouted` is an oracle gate-routing label, not host-capability delivery evidence, so it cannot measure real hook reachability either.
3. **Host visibility, pre-gate routing, RuleHost admission, semantic attribution, evaluation, and host effect are different layers.** Codex has narrow PreToolUse routing but strong identity; WorkBuddy has a broad declared matcher surface and the strongest existing deny-channel probe; OpenClaw has broad declared in-process hook registration but weaker identity, dedupe, context-scope, and facts-degradation evidence. Actual delivered hook reachability remains unmeasured for every host.
4. **PRI-1311 conformance results remain valid but narrow:** RuleContextV2 assembly parity 24/24; full RuleHostInput parity 20/20 available-history fixtures **within the compared carrier boundary**, while systematic session/enrichment carrier gaps remain explicitly excluded; unavailable-history suspension 4/4 across the selected Codex/WorkBuddy fixtures. These are offline assembly-boundary results, not production traffic coverage.
5. **The 9/14 versus 5/14 epistemic split is fixture oracle-truth alignment, not a production readiness score.** Nine evidence-fidelity fixtures are evidence-supported within the curated oracle population; five remain known production limitations / epistemically inconclusive. Neither number may be rendered as a production percentage or semantic correctness rate.
6. **Production Conformance Readiness and Epistemic Evidence Readiness remain separate axes.** A conformance PASS proves fidelity to current production behavior, including defects; it does not prove that the behavior is epistemically justified.

Pilot recommendation: **Codex is the conditional first Offline Replay pilot only**; WorkBuddy is the best existing narrow deny-channel verification surface; **OpenClaw is not the first pilot**. No host is ready for production Shadow/Live authorization.

## 2. Scope & Evidence Sources

| Source | Use | Boundary |
|---|---|---|
| Static production source | hook wiring, admission, target extraction, outcome/identity behavior | proves code path/capability, not runtime frequency |
| Existing tests | characterization and probe evidence | proves tested boundary only |
| Stage 0 audit (`PD-CAE-STAGE0-REALITY-AUDIT.md`) | frozen production reality and host matrix | narrative evidence backed by source citations |
| Replay contract (`PD-CAE-STAGE1A-REPLAY-CONTRACT.md`) | denominator taxonomy, six target classes, hostEffect levels | contract, not traffic statistics |
| PRI-1310 fixture catalog and fixture JSON | offline semantic population | test-only production-shaped rows; no ingestion replay |
| PRI-1311 parity report | production assembly/replay boundary | not production usage distribution |

Explicitly not used: production workspace DBs, user trajectory data, live host experiments, new telemetry. `AUTHORIZED_REAL_SAMPLE = 0` for this report.

## 3. Terminology & Denominator Contract

The overloaded word “host-declared” is split into precise terms:

| Term | Meaning | Denominator consequence |
|---|---|---|
| semantic-declared | raw tool name exists in the host `ToolSemanticRegistry` declaration | semantic vocabulary fact only; not proof of delivery or evaluability |
| hook-visible / host-capability-visible | invocation belongs to the population the installed PD hooks are declared to receive | denominator is all host invocations, currently unavailable |
| pre-gate-routed | invocation reaches the PreToolUse / before-tool production gate | independent of post-tool evidence capture |
| evidence-captured | PostToolUse / after-tool evidence is recorded | independent of pre-gate routing |
| RuleHost-evaluable | canonical kind is `write`, `execute`, or `agent` | subset of pre-gate-routed events |
| mechanically gate-entered | RuleHost-evaluable and `normalizedPath` is non-empty | mechanical admission only; not semantic resource attribution |
| context-assembled | provider returns schema-valid context and history status is available at the invocation level | assembly fact only; does not imply any rule evaluated |
| context-eligible rule candidate | a specific rule candidate is not suspended by context/version/designGate prerequisites | invocation × rule-candidate state |
| evaluated rule candidate | rule implementation runtime is actually invoked for that candidate | invocation × rule-candidate state |
| matched | a rule matched | denominator is evaluated invocation × rule candidates |
| wouldBlock | invocation-level merged live rule outcome would block under enforcement | counterfactual decision intent, not a real host block |
| hostEffect | actual host execution effect | requires host-specific verification evidence |

`hook-unreachable` means pre-hook/host-delivery unreachable only: the host never invoked PD, the hook is not installed/enabled, the matcher misses, or host-side validation rejects before hook delivery. It belongs only to the host-capability dimension, is excluded from observed-call denominators, is retained as a blind-spot row, and is never silently converted into zero, PASS, or FAIL. PD-internal post-delivery failures — decode failure, workspace-resolution failure, timeout, adapter fail-open/fail-closed, or feature-flag bypass — are separate ingress/admission states, not hook-unreachable.

Metric reporting contract: every row must state Metric, Numerator, Denominator, Unit, Source, Computability, Scope, and Limitation. No denominator means no percentage. Exact fixture counts are descriptive counts over a curated population, not inferential production rates.

Status vocabulary:

| Status | Meaning |
|---|---|
| `MEASURED_FIXTURE_EXACT` | exact count over the curated fixture population |
| `MEASURED_STATIC_CONTRACT` | static production capability/contract fact |
| `MEASURED_PRODUCTION_TEST` | production-path characterization, not production frequency |
| `NOT_MEASURED_NO_AUTHORIZED_SAMPLE` | measurable in principle, but no authorized real sample exists |
| `NOT_MEASURABLE_OFFLINE` | structurally impossible from offline replay/fixture evidence alone |
| `UNVERIFIED` | claim not established by available evidence |
| `NOT_COMPARABLE` | requested comparison is invalid across the boundaries |
| `NOT_EXPRESSIBLE` | current schema/ABI cannot express the distinction |
| `N/A_DENOMINATOR_ZERO` | denominator is zero; ratio is null, not zero |

## 4. Host Capability / Hook Coverage Matrix

### 4.1 Static hook routing facts

| Host | Hook type and timing | Static routing fact | Identity / outcome capability | Coverage limitation |
|---|---|---|---|---|
| Codex | PreToolUse subprocess before execution; PostToolUse after execution; lifecycle hooks exist separately | the PreToolUse matcher regex has exactly three alternatives (`Bash`, `apply_patch`, `pd_submit_pain`); PostToolUse matcher `.*` (`plugins/principles-disciple/hooks/hooks.json:3-28`) | `tool_use_id` host-authoritative; project scope relatively strong; verified transcript can upgrade outcome | non-matcher PreToolUse tools do not reach the gate; `pd_submit_pain` is hook-observed but not file-write evaluable; shell text-only outcome often remains unknown |
| WorkBuddy | PreToolUse, PostToolUse, PostToolUseFailure subprocess hooks | all three tool hooks use matcher `*` (`packages/workbuddy-adapter/plugin/hooks/hooks.json:3-37`) | `call_id` optional, `tool_use_id` fallback; strict hostKind filtering; structured success/failure channel split | missing `call_id` must remain UNKNOWN; unknown/MCP tools may be hook-routed but remain non-evaluable; schema-invalid/unknown-tool calls can be rejected before hooks; designGate absent |
| OpenClaw | in-process `before_tool_call` / `after_tool_call`; additional lifecycle/prompt/conversation hooks exist but are not RuleHost tool-gate paths | plugin registration is broad at the hook boundary (`packages/openclaw-plugin/src/index.ts:628-673,679-773`) | shared lane currently drops native `toolCallId`/`runId`; outcome evidence often shape-inferred | actual host delivery of every tool type is not observable offline; workspace-resolution failure skips the hook before dispatch; hook breadth is not evidence quality |

### 4.2 Semantic-declared tool surfaces

| Host | Semantic-declared raw tools | Important distinction |
|---|---|---|
| Codex | `Bash → execute`; `apply_patch → write/file-header-patch` (`packages/codex-adapter/src/tool-semantics.ts:34-41`) | `pd_submit_pain` is in the PreToolUse matcher but deliberately not declared as a file write; it resolves conservatively as non-file/other |
| WorkBuddy | `Read → read`; `Glob/Grep → search`; `Write/Edit → write`; `Bash → execute` (`packages/workbuddy-adapter/src/tool-semantics.ts:34-41`) | read/search are semantic-declared and hook-visible but are not RuleHost-evaluable |
| OpenClaw | `exec → execute`; `write/edit/apply_patch → write`; `sessions_spawn → agent` (`packages/openclaw-plugin/src/constants/tool-semantics.ts:72-77`) | read/search tools are real host tools but deliberately omitted from the dispatchability declaration because they never enter RuleHost evaluation |

The shared resolver may merge declarations from co-installed hosts (`packages/host-runtime/src/host-tool-semantic-resolver.ts:188-202`). Therefore `workspace-declared` / `hasHostTool` is not proof that a tool can physically reach a particular host's hook path.

### 4.3 Hook reachability metrics

| Metric | Numerator | Denominator | Unit | Source | Computability | Scope | Limitation |
|---|---|---|---|---|---|---|---|
| Codex static PreToolUse matcher alternative inventory | 3 alternatives observed | N/A — host tool universe unavailable | static matcher alternative | `plugins/principles-disciple/hooks/hooks.json` | `MEASURED_STATIC_CONTRACT` | static capability | inventory only; no ratio or tool-call coverage; one alternative is a non-evaluable observability surface |
| Codex real PreToolUse hook-visible calls | null | all Codex invocations | host invocation | none authorized | `NOT_MEASURABLE_OFFLINE` | production traffic | host-side denominator required |
| WorkBuddy static tool-hook channel inventory | 3 channels observed | N/A — host tool universe unavailable | hook channel | WorkBuddy hooks.json | `MEASURED_STATIC_CONTRACT` | static capability | registration inventory is not delivery frequency or coverage |
| WorkBuddy real hook-visible calls | null | all WorkBuddy invocations | host invocation | none authorized | `NOT_MEASURABLE_OFFLINE` | production traffic | host-side denominator required |
| OpenClaw static shared tool-hook channel inventory | 2 channels observed (`before_tool_call`, `after_tool_call`) | N/A — host tool universe unavailable | hook channel | `openclaw-plugin/src/index.ts` | `MEASURED_STATIC_CONTRACT` | static capability | broad registration is not proof that every host tool is delivered |
| OpenClaw real hook-visible calls | null | all OpenClaw invocations | host invocation | none authorized | `NOT_MEASURABLE_OFFLINE` | production traffic | host-side denominator required |
| hook-unreachable calls, any host | null | all host invocations | host invocation | none authorized | `NOT_MEASURABLE_OFFLINE` | production traffic | blind spot; excluded from observed-call denominators, never omitted |

Hook-unreachable is heterogeneous but strictly pre-delivery: host never invoked the hook, hook disabled/not installed, matcher miss, or schema-invalid/unknown-tool rejection before hooks. Workspace-resolution failure, adapter fail-open/fail-closed, timeout, and feature-flag bypass occur after hook delivery or inside PD ingress and must be counted, when measurable, as distinct `PD ingress/admission failure` states. WorkBuddy runtime failure may additionally have a fail-closed host effect; that is a host-effect lane, not hook unreachability.

## 5. RuleHost Admission Matrix

Production evaluability is defined by `isRuleHostEvaluableKind`: only `write`, `execute`, and `agent` are evaluable (`packages/principles-core/src/runtime/internalization/rule-host-input-builder.ts:312-314`). The production gate then requires a non-empty mechanical `normalizedPath`; otherwise it returns neutral allow with `evaluatedLiveRules=0` (`packages/host-runtime/src/production-rulehost-gate.ts:351-360`).

| Admission class | Production behavior | Matrix treatment |
|---|---|---|
| evaluable kind + non-empty target | may proceed to activation/context/rule evaluation | mechanically gate-entered only |
| non-evaluable kind (`read`, `search`, `other`, most MCP/unknown) | neutral allow, `evaluatedLiveRules=0` | hook-visible but not RuleHost-evaluable |
| no target / empty normalizedPath | neutral allow, `evaluatedLiveRules=0` | mechanically skipped before rule evaluation |
| malformed/mismatched tool input | fail-open allow plus warning | admission failure, not rule evaluation |
| activation DB missing/unreadable or activation/control invalid | fail-open/skipped with warning/fault | governance admission failure, not rule evaluation |
| unsupported artifact/context version or unqualified artifact | skipped | artifact/context qualification failure |
| unavailable/invalid/missing context for context-dependent v2 rules | skipped with precise fault when available | not evaluated |
| design-gate-only exception | narrow exception when actionable designGate fact exists | not general context availability |
| runtime source/batch/deadline failure | fail-open or skipped according to production path | degraded evaluation, not clean allow |

Context-unavailable suspension is explicit in `production-rulehost-gate.ts:757-791`; decision mapping is separate at `production-rulehost-gate.ts:1025-1052`.

Host-specific admission notes:

- **Codex:** narrow matcher means many host tools never reach this admission logic at all. `apply_patch` and Bash can be mechanically admitted while remaining synthetic/opaque rather than truly resource-attributed.
- **WorkBuddy:** broad matcher means read/search/unknown/MCP calls can be hook-routed but still skipped as non-evaluable. Missing current `call_id` can make context unavailable through `workbuddy_pre_tool_scope_mismatch`; strict hostKind/project attribution can conservatively reject mixed or unattributed history.
- **OpenClaw:** the declared in-process registration surface is broad; if the host delivers them, write/execute/agent families can enter routing, but read/search and other tools remain non-evaluable. Actual delivery is unmeasured. Workspace-resolution failure occurs after hook invocation but before shared dispatch, so it is a PD ingress failure rather than either hook-unreachable or a context-unavailable funnel row.
- **OpenClaw qualification asymmetry:** the visible v2 artifact host-qualification branch in `production-rulehost-gate.ts:695-728` applies only when `hostKind` is `codex` or `workbuddy`; OpenClaw does not pass through that exact branch. This report records the static asymmetry as a follow-up question, not as a proven defect or intentional design decision.

Production-frequency metrics for every admission class remain `NOT_MEASURED_NO_AUTHORIZED_SAMPLE` because no real gate census exists.

## 6. Target Attribution Quality Matrix

Frozen classes: `resource-attributed`, `synthetic-target`, `opaque-command`, `no-target`, `attribution-unprovable`, `multi-target`.

The mechanical extraction chain is: direct path-like parameters; bash mutation regex first-token extraction; opaque bash command fallback; synthetic `<tool:name>` placeholder for pathless write tools (`packages/principles-core/src/runtime/internalization/rule-host-input-builder.ts:232-258`).

Contract definitions (`PD-CAE-STAGE1A-REPLAY-CONTRACT.md` §6):

- `no-target`: the call inherently has no target resource (for example pure query/no-parameter tools); expected outcome is the missing-target early skip.
- `attribution-unprovable`: a target may exist, but current evidence cannot attribute it honestly (for example incomplete path input or a relative path without a base). Opaque-command and synthetic-target remain separate mutually exclusive classes, not subcases of this class.
- For evaluable-kind calls, the six classes are intended as a mutually exclusive, exhaustive partition; each call belongs to exactly one class.

Fixture counts are split by evaluation mode. Evidence-fidelity counts are the only counts eligible for evidence-readiness reasoning; rule-logic-isolated counts are mechanism/logic evidence only.

| Class | Production meaning | Evidence-fidelity fixtures | Rule-logic-isolated fixtures | Limitation |
|---|---|---|---|---|
| resource-attributed | direct structured resource path; strongest same-resource evidence | 9/14 | 9/10 | only class that can support strong same-resource reasoning |
| synthetic-target | synthetic placeholder such as `<tool:apply_patch>` | 1/14 | 0/10 | mechanical target, not real resource identity |
| opaque-command | command string used as target-like value | 4/14 | 1/10 | shell text is not a resource |
| no-target | proven absent target input | 0/14 | 0/10 | zero means not exercised in this pack, not zero production prevalence |
| attribution-unprovable | target present/intended but not honestly bindable | 0/14 exact-label fixtures | 0/10 exact-label fixtures | schema/scenario coverage gap; real frequency unknown |
| multi-target | multiple resources collapsed/invisible | 0/14 exact-label fixtures | 0/10 exact-label fixtures | schema/scenario coverage gap; real frequency unknown |

Host/mode split:

| Host | Evidence-fidelity target distribution | Rule-logic-isolated target distribution | Attribution limitation |
|---|---|---|---|
| Codex | opaque-command 4/5, synthetic-target 1/5, resource-attributed 0/5 | opaque-command 1/1 | the two main matcher tools are weakly attributable: Bash is opaque/heuristic and apply_patch collapses to synthetic `<tool:apply_patch>` |
| WorkBuddy | resource-attributed 4/4 | resource-attributed 7/7 | structured `Write`/`Edit` paths are strong in fixtures; Bash attribution remains heuristic when present in production |
| OpenClaw | resource-attributed 5/5 | resource-attributed 2/2 | fixture population does not exercise OpenClaw synthetic/opaque/no-target/multi-target current calls even though production tests characterize those mechanisms |

Rules: non-empty `normalizedPath` is never proof of resource identity; identical shell strings are not resource identity; apply_patch synthetic placeholders are not resources; multi-resource operations cannot honestly compress into one scalar path; unproven attribution remains UNKNOWN.

## 7. Context Availability & Degradation Matrix

Shared facts:

- A single invalid/non-final outcome such as persisted `unknown` makes the entire history window unavailable rather than merely degrading one row (`packages/host-runtime/src/behavior-history.ts:37-40`).
- `sequenceId`/rowid and `created_at` are insertion/write evidence, not causal ordering evidence (`workspace-behavior-evidence.ts:130-135`; `behavior-history.ts:72-79`).
- Codex/WorkBuddy providers conservatively degrade facts for truncated/execute/other windows.
- OpenClaw uses a 20-row session-only reader and directly computes facts without equivalent conservative degradation (`packages/openclaw-plugin/src/core/rule-context-assembler.ts:45,74-85`; `packages/openclaw-plugin/src/core/trajectory.ts:1031-1054`).
- Codex/WorkBuddy readers use a 100-row window with project/time cutoff/current-row exclusion; OpenClaw lacks equivalent project/host/time filtering.
- Verified-update timing is not expressible at decision time; PRI-1310 uses conservative pre-update projection.

| Context condition | Codex | WorkBuddy | OpenClaw | Epistemic consequence |
|---|---|---|---|---|
| context available | measured in offline fixtures | measured in offline fixtures | measured in offline fixtures | not production frequency |
| unknown row poisoning | whole window unavailable | whole window unavailable | whole window unavailable | conservative fail-closed, coverage loss |
| truncated facts | degrades to unknown/null | degrades to unknown/null | may emit pseudo-`no` | OpenClaw output is not epistemic NO |
| execute/other in window | conservative degradation | conservative degradation | not conservatively degraded | OpenClaw pseudo-`no` risk |
| project scope mismatch | incomplete/foreign visibility risk | strict hostKind conflict/refusal | session-only reader contamination risk | attribution remains UNKNOWN |
| host attribution conflict | foreign rows may enter because hostKind is not passed | strict refusal as unprovable/conflict | foreign/project rows can affect target facts | host semantics differ; do not pool |
| verified update timing | decision-time visibility not expressible | not equivalent proven | not equivalent proven | conservative pre-update view required |
| history window unavailable | suspension verified for 3 selected Codex unavailable-history fixtures | suspension verified for 1 selected WorkBuddy unavailable/conflict fixture | shared implementation path exists, but no OpenClaw unavailable-history fixture was verified in PRI-1311 | 4/4 suspension is host-skewed fixture evidence and is not full-input parity |

Frozen PRI-1311 numbers:

| Metric | Numerator | Denominator | Unit | Source | Computability | Scope | Limitation |
|---|---|---|---|---|---|---|---|
| RuleContextV2 assembly parity | 24 | 24 | fixture | `PD-CAE-STAGE1A-PRODUCTION-ASSEMBLY-PARITY.md` §§1/7 | `MEASURED_FIXTURE_EXACT` | offline fixture/test | not production traffic |
| full RuleHostInput parity within compared carrier boundary | 20 | 20 available-history fixtures | fixture | `PD-CAE-STAGE1A-PRODUCTION-ASSEMBLY-PARITY.md` §§1/7 | `MEASURED_FIXTURE_EXACT` | offline fixture/test | excludes 4 unavailable-history fixtures; systematic session/enrichment carrier gaps remain outside the compared boundary |
| unavailable-history suspension | 4 | 4 selected unavailable-history fixtures | fixture | `PD-CAE-STAGE1A-PRODUCTION-ASSEMBLY-PARITY.md` §§1/7 | `MEASURED_FIXTURE_EXACT` | offline fixture/test | Codex 3 + WorkBuddy 1; OpenClaw fixture-absent/unverified; `NOT_COMPARABLE` for full Action/Input parity |
| evidence-supported oracle-truth alignment | 9 | 14 evidence-fidelity fixtures | fixture | parity report epistemic assertions | `MEASURED_FIXTURE_EXACT` | offline curated fixture population | not production-attainable evidence rate |
| known-limitation/inconclusive epistemic cases | 5 | 14 evidence-fidelity fixtures | fixture | parity report epistemic assertions | `MEASURED_FIXTURE_EXACT` | offline curated fixture population | must remain limitation, not PASS |

OpenClaw contributes 3 of the 5 known limitations through dedupe-collapse, execute-pseudo-`no`, and truncated-pseudo-`no`. The remaining two classes are Codex foreign-row visibility and Codex synthetic apply_patch attribution. These are exact curated counts, not prevalence estimates.

The phrase “full RuleHostInput parity” is valid only inside the defined compared carrier boundary: canonical replay still lacks the production `session.sessionId` carrier, and OpenClaw production enrichment can carry `evolution.epTier=1` where canonical replay carries `0`. Those systematic differences are explicit non-parity boundaries, not hidden PASS evidence.

## 8. Evaluation Funnel

Two dimensions remain separate:

1. **Dimension A — Host Capability Coverage:** all host invocations, including calls PD cannot see.
2. **Dimension B — Observed Call Evaluation Funnel:** invocations that entered a PD evidence or gate path.

Two funnels also remain separate:

- **Mechanical Gate Funnel:** host-visible/declared population → hook invoked → PD ingress/admission → pre-gate-routed → RuleHost-evaluable → mechanically gate-entered → context assembled → context-eligible rule candidate → evaluated rule candidate → matched/ruleDecision → merged live wouldBlock.
- **Semantically-Attributable Funnel:** only the subset whose target is truly resource-attributed and whose context evidence can support the proposition being evaluated.

Unit contract: invocation-level rows use one host invocation. Rule-outcome rows use one invocation × rule candidate. These units are never mixed in one ratio. **Rule candidate** means one live or shadow activation row that reaches candidate consideration after store-level activation discovery but before artifact/context/contract skip filters; live and shadow candidates are separate cohorts. This is a measurement denominator, not the post-filter production `candidates` array passed to `evaluateBatch`. Existing telemetry does not persist that pre-skip candidate universe, so these rows remain unmeasured. Invocation-level `wouldBlock` refers only to the merged live outcome; shadow decisions remain separate counterfactual observations.

| Stage | Numerator | Denominator | Unit | Source | Computability | Scope | Limitation |
|---|---|---|---|---|---|---|---|
| A: hook-visible | null | all host invocations | host invocation | static hook config only | `NOT_MEASURABLE_OFFLINE` | production traffic | total host-call denominator unavailable |
| A: hook-unreachable (pre-delivery only) | null | all host invocations | host invocation | none authorized | `NOT_MEASURABLE_OFFLINE` | production traffic | explicit blind spot; never zero by default |
| B: declared/registered but not routed | null | declared/registered hook-visible invocations | host invocation | host hook registration + matcher | `NOT_MEASURED_NO_AUTHORIZED_SAMPLE` | production traffic | registration alone cannot measure delivery |
| B: hook invoked | null | hook-visible invocations | host invocation | host delivery evidence | `NOT_MEASURED_NO_AUTHORIZED_SAMPLE` | production traffic | distinct from successful PD processing |
| B: PD ingress/admission failure after delivery | null | hook-invoked invocations | host invocation | adapter/runtime telemetry | `NOT_MEASURED_NO_AUTHORIZED_SAMPLE` | production traffic | decode/workspace/timeout/flag/fail-open states; not hook-unreachable |
| B: pre-gate-routed | null in production | successfully ingressed hook invocations | host invocation | host matcher/runtime | `NOT_MEASURED_NO_AUTHORIZED_SAMPLE` | production traffic | independent of post-tool capture |
| B: evidence-captured | null in production | hook-invoked invocations | host invocation | after-tool writer | `NOT_MEASURED_NO_AUTHORIZED_SAMPLE` | production traffic | independent of pre-gate routing; missed hooks invisible |
| B: RuleHost-evaluable kind | null in production | pre-gate-routed invocations | host invocation | semantic registry + gate | `NOT_MEASURED_NO_AUTHORIZED_SAMPLE` | production traffic | semantic-declared does not imply evaluable |
| B: mechanically gate-entered | null in production | RuleHost-evaluable invocations | host invocation | target extraction + gate | `NOT_MEASURED_NO_AUTHORIZED_SAMPLE` | production traffic | non-empty normalizedPath is not attribution |
| B: context assembled and history available | null in production | mechanically gate-entered invocations | host invocation | context provider + gate | `NOT_MEASURED_NO_AUTHORIZED_SAMPLE` | production traffic | invocation-level assembly fact only; does not imply any rule evaluated |
| B: context-eligible rule candidates | null in production | mechanically gate-entered invocation × pre-skip rule candidates | invocation × rule candidate | artifact contract + context gate | `NOT_MEASURED_NO_AUTHORIZED_SAMPLE` | production traffic | per-rule context/version/designGate eligibility; sibling rules can differ |
| B: rule evaluation dispatched | null in production | mechanically gate-entered invocation × pre-skip rule candidates | invocation × rule candidate | provider + gate metadata | `NOT_MEASURED_NO_AUTHORIZED_SAMPLE` | production traffic | denominator is pre-skip candidate universe; artifact/context/contract skips remain visible in principle |
| B: matched | null in production | evaluated invocation × rule candidates | invocation × rule candidate | RuleHost result | `NOT_MEASURED_NO_AUTHORIZED_SAMPLE` | production traffic | no production rule-match census |
| B: ruleDecision=block per candidate | null in production | evaluated invocation × rule candidates | invocation × rule candidate | RuleHost result | `NOT_MEASURED_NO_AUTHORIZED_SAMPLE` | production traffic | per-rule decision intent; not merged invocation outcome or hostEffect |
| B: merged live wouldBlock | null in production | invocations with a completed merged live evaluation outcome | host invocation | merged live decision semantics | `NOT_MEASURED_NO_AUTHORIZED_SAMPLE` | production traffic | invocation-level counterfactual only; not hostEffect; shadow cohort reported separately if ever measured |
| fixture hook-routed invariant — evidence-fidelity | 14 | 14 evidence-fidelity fixture current invocations | fixture | fixture oracle fields | `MEASURED_FIXTURE_EXACT` | curated fixture population | construction invariant; cannot measure unreachable |
| fixture hook-routed invariant — rule-logic-isolated | 10 | 10 rule-logic fixture current invocations | fixture | fixture oracle fields | `MEASURED_FIXTURE_EXACT` | curated fixture population | construction invariant; logic evidence only |
| fixture evaluable-kind invariant — evidence-fidelity | 14 | 14 evidence-fidelity fixture current invocations | fixture | fixture oracle fields | `MEASURED_FIXTURE_EXACT` | curated fixture population | zero non-evaluable fixtures means not exercised, not zero production prevalence |
| fixture evaluable-kind invariant — rule-logic-isolated | 10 | 10 rule-logic fixture current invocations | fixture | fixture oracle fields | `MEASURED_FIXTURE_EXACT` | curated fixture population | logic evidence only |
| fixture mechanical gate-entry invariant — evidence-fidelity | 14 | 14 evidence-fidelity fixture current invocations | fixture | fixture oracle fields | `MEASURED_FIXTURE_EXACT` | curated fixture population | `gateEntry=evaluated` is mechanical oracle classification, not proof that every rule executed |
| fixture mechanical gate-entry invariant — rule-logic-isolated | 10 | 10 rule-logic fixture current invocations | fixture | fixture oracle fields | `MEASURED_FIXTURE_EXACT` | curated fixture population | logic evidence only |
| fixture evidence-fidelity population | 14 | 24 fixtures | fixture | PRI-1310 catalog | `MEASURED_FIXTURE_EXACT` | curated fixture population | rule-logic-isolated excluded from evidence readiness |

No level may be calculated by subtracting or extrapolating from another level without direct evidence. Denominator-zero ratios are null/`N/A`, never zero.

### Telemetry sufficiency warning

Existing adapter telemetry is not a trustworthy production funnel:

- Codex/WorkBuddy can persist entries from `metadata.evaluations`, but early mechanical skips often have no per-rule evaluation entries and are not a census of hook delivery or admission.
- OpenClaw's compatibility fallback can persist a `rulehost_evaluated` row with decision `allow` even when the shared gate returned before evaluation; the production-path tests characterize this as early-skip telemetry contamination (`packages/openclaw-plugin/tests/hooks/gate-rule-host-pipeline.test.ts:529-584`).
- `evaluationFaults` are process-deduped diagnostic events, not one-row-per-call funnel evidence.
- `no_rules_armed` is not successful semantic governance.

Therefore current telemetry cannot support production conversion rates without a separately authorized instrumentation redesign.

## 9. Host Effect Verification Matrix

Four dimensions remain separate: `ruleDecision`, `gateDecision`, `hostEffect`, `degradedReason` (`PD-CAE-STAGE1A-REPLAY-CONTRACT.md` §9).

| Host | block/gate evidence | hostEffect level | Limit |
|---|---|---|---|
| Codex | output encoder can emit PreToolUse `permissionDecision:'deny'` (`packages/codex-adapter/src/codec/output-encoder.ts:20-37`) | `contract-only`, more precisely `permission-decision-encoded` | no proof that the real host consumed stdout, paused execution, prevented the tool, or surfaced the reason |
| WorkBuddy | output encoder emits PreToolUse deny only with reason (`packages/workbuddy-adapter/src/codec/output-encoder.ts:44-63`); frozen probe contract records that deny blocks execution/reaches the model (`packages/workbuddy-adapter/tests/fixtures/host-contract/hook-runtime-contract.json:55`) | `probe-verified` for the tested deny channel only | cannot generalize to every path, identity-missing case, designGate, or current offline replay call |
| OpenClaw | shared deny maps to `{ block:true, blockReason }`; `requireApproval` is recorded and then returns no pause object (`packages/openclaw-plugin/src/hooks/gate.ts:650-690`) | `contract-only` / execution unverified | requireApproval telemetry or hook return interpretation is not proof of pause/prevention |
| OpenClaw auto-correct lane | production code can return mutated `params` for a valid live correction proposal (`packages/openclaw-plugin/src/hooks/gate.ts:692-715`) | `contract-only` / application unverified | correction decision, correction delivery, host application, and corrected-target accuracy are separate; no real end-to-end application rate is measured |

Universal rules: wouldBlock is not hostEffect; requireApproval is not host pause; ruleDecision and gateDecision are not physical enforcement evidence; a shadow/replay decision is counterfactual decision intent until host execution is independently verified.

## 10. Codex / WorkBuddy / OpenClaw Comparison

| Dimension | Codex | WorkBuddy | OpenClaw |
|---|---|---|---|
| hook breadth | narrow PreToolUse matcher; broad PostToolUse matcher | broad declared `*` Pre/Post/Failure matcher surface | broad declared in-process before/after tool registration; actual delivery unmeasured |
| semantic-declared surface | Bash + apply_patch only | Read/Glob/Grep/Write/Edit/Bash | exec/write/edit/apply_patch/sessions_spawn dispatchability declaration |
| identity | strongest: required host-authoritative `tool_use_id` | optional `call_id`; missing identity stays UNKNOWN | native toolCallId/runId not propagated to shared identity |
| outcome | live shell often unknown; verified transcript path exists | strongest structured channel split | shape-inferred success is weak |
| scope | project/time cutoff but hostKind attribution incomplete | strict hostKind filtering | session-only, 20-row reader |
| facts degradation | conservative | conservative | not conservative; pseudo-`no` risk |
| host effect | permission-decision-encoded only | best deny probe evidence | contract-only/unverified |
| first pilot suitability | conditional offline replay pilot | narrow deny-channel validation surface | not first pilot |

## 11. Pilot Readiness Assessment

### Codex — conditional Offline Replay pilot

Codex is **not ready as the first repeated-failure pilot until the shell-outcome-unknown / verified-upgrade provenance problem is solved and verified**. After that precondition, it may be used for controlled offline replay research because identity/project scope and assembly parity are relatively strong. It remains not production-closed-loop ready because hook coverage is narrow, ordering is insertion-only, verified UPDATE timing creates decision-time hindsight risk, semantic attribution for the main matcher tools is weak, and hostEffect is not proven.

### WorkBuddy — narrow deny-channel verification surface, not full pilot

Useful for validating real deny-channel behavior within the already probed scope. Not full-chain ready because `call_id` is optional, identity conflict/missing cases remain, designGate is absent, the broad declared matcher surface includes many non-evaluable tools, and the deny probe cannot be generalized to all execution paths.

### OpenClaw — not first pilot

The declared hook-registration surface is broad, but actual delivered hook reachability is unmeasured; shared-lane identity loss, dedupe/physical-count ambiguity, session-only context, facts degradation, target-attribution gaps, contaminated funnel telemetry, and unverified host execution make it unsuitable as the first pilot. Hook breadth is not evidence quality.

## 12. NOT MEASURED Register

| Item | Status | Evidence required |
|---|---|---|
| total host invocations per host | `NOT_MEASURED_NO_AUTHORIZED_SAMPLE` | authorized host-side census/export contract |
| hook-unreachable calls | `NOT_MEASURABLE_OFFLINE` | host-declared event census plus PD routing ledger |
| production hook delivery rate | `NOT_MEASURED_NO_AUTHORIZED_SAMPLE` | authorized aggregate hook telemetry |
| production pre-gate routing distribution | `NOT_MEASURED_NO_AUTHORIZED_SAMPLE` | aggregate gate-entry telemetry |
| production evidence-capture rate | `NOT_MEASURED_NO_AUTHORIZED_SAMPLE` | denominator-aware after-hook telemetry |
| production non-evaluable/no-target skip rates | `NOT_MEASURED_NO_AUTHORIZED_SAMPLE` | durable admission funnel telemetry |
| production context unavailable/unknown/truncated proportions | `NOT_MEASURED_NO_AUTHORIZED_SAMPLE` | authorized aggregate, non-content metrics |
| unavailable-context reason distribution by host/reason | `NOT_MEASURED_NO_AUTHORIZED_SAMPLE` | durable structured context-fault telemetry |
| production unknown-outcome row proportion by host | `NOT_MEASURED_NO_AUTHORIZED_SAMPLE` | authorized aggregate outcome telemetry |
| verified-update/upgrade success, failure, and lag distribution | `NOT_MEASURED_NO_AUTHORIZED_SAMPLE` | authorized aggregate upgrade telemetry plus decision-time contract |
| insertion-order inversion frequency | `NOT_MEASURED_NO_AUTHORIZED_SAMPLE` | authorized occurrence-time/ordering evidence |
| outcome provenance-strength distribution | `NOT_MEASURED_NO_AUTHORIZED_SAMPLE` | persisted outcome-provenance classification |
| production target-attribution distribution by host/class | `NOT_MEASURED_NO_AUTHORIZED_SAMPLE` | contract extension plus audited production sample |
| PD ingress/admission failure distribution after hook delivery | `NOT_MEASURED_NO_AUTHORIZED_SAMPLE` | durable ingress/admission telemetry |
| production evaluated/matched/wouldBlock funnel | `NOT_MEASURED_NO_AUTHORIZED_SAMPLE` | aggregate RuleHost execution metrics with correct units |
| real host block/pause/prevention rate | `UNVERIFIED` / `NOT_MEASURED_NO_AUTHORIZED_SAMPLE` | host-specific execution probes or receipts |
| OpenClaw auto-correct delivery/application/corrected-target accuracy | `UNVERIFIED` / `NOT_MEASURED_NO_AUTHORIZED_SAMPLE` | authorized end-to-end host probe plus correction-outcome evidence |
| Codex non-matcher PreToolUse exposure | `NOT_MEASURED_NO_AUTHORIZED_SAMPLE` | host invocation census |
| WorkBuddy missing/conflicting `call_id` frequency | `NOT_MEASURED_NO_AUTHORIZED_SAMPLE` | aggregate identity-presence/conflict metric |
| OpenClaw dedupe collapse / redelivery frequency | `NOT_MEASURABLE_OFFLINE` without physical identity | stable host IDs or authorized controlled host experiment |
| OpenClaw real tool delivery loss before plugin hooks | `NOT_MEASURABLE_OFFLINE` | host-side delivery evidence |
| causal ordering correctness | `NOT_EXPRESSIBLE` at decision time / `NOT_MEASURED_NO_AUTHORIZED_SAMPLE` in production | explicit ordering evidence model |
| verified-update decision-time visibility rate | `NOT_EXPRESSIBLE` in current schema | contract/schema evidence extension |
| raw host-event → SQLite ingestion parity | `UNVERIFIED` in Stage 1A fixture harness | ingestion replay boundary explicitly authorized |
| production semantic correctness / false-block / false-allow rates | `NOT_MEASURED_NO_AUTHORIZED_SAMPLE` | authorized labelled production evaluation |
| behavior-change or task-outcome improvement | `NOT_MEASURED_NO_AUTHORIZED_SAMPLE` | separate outcome study, outside Stage 1A |

`NOT MEASURED` is not evidence of absence and not a failure grade. It is the correct evidence state under the Stage 1A boundary.

## 13. Known Limitations

1. Fixture rows are production-shaped test storage projections; host ingestion is not re-executed.
2. `fixture-synthetic-*` preview identity is not writer-validated production identity.
3. Verified-update timing is not expressible; evidence-fidelity uses conservative pre-update outcome.
4. assumptionGrants never count as evidence readiness.
5. Offline gate outcomes do not prove real host pause/prevention.
6. no-target / attribution-unprovable / multi-target remain under-exercised contract/scenario coverage gaps.
7. Host evidence capabilities are asymmetric; host-pooled ratios would hide those differences.
8. normalizedPath is not resource identity; shell text is not a resource.
9. rowid/created_at/sequenceId are insertion evidence, not causal ordering.
10. `sameActionBlockCount` is currently absent/null in production facts and cannot be negative evidence.
11. Outcome provenance strength is not persisted as a queryable production schema field.
12. Current funnel telemetry is incomplete and, for OpenClaw early skips, potentially contaminated.
13. Rule-logic-isolated fixtures validate rule logic under explicit assumptions but never count as production evidence-fidelity readiness.
14. Production-conformance PASS is not semantic correctness PASS.

## 14. Source Evidence Index

| Claim | Evidence |
|---|---|
| shared production chain | `docs/reviews/PD-CAE-STAGE0-REALITY-AUDIT.md` §3.1; `packages/host-runtime/src/production-rulehost-gate.ts` |
| evaluable kinds | `packages/principles-core/src/runtime/internalization/rule-host-input-builder.ts:312-314` |
| target extraction limits | `packages/principles-core/src/runtime/internalization/rule-host-input-builder.ts:232-258` |
| non-evaluable/no-target early allow | `packages/host-runtime/src/production-rulehost-gate.ts:351-360` |
| context provider fault classes | `packages/host-runtime/src/production-rulehost-gate.ts:362-417` |
| v2 host qualification asymmetry | `packages/host-runtime/src/production-rulehost-gate.ts:679-728` |
| context-unavailable suspension | `packages/host-runtime/src/production-rulehost-gate.ts:757-791` |
| decision merge / block-to-deny boundary | `packages/host-runtime/src/production-rulehost-gate.ts:1025-1052`; `packages/principles-core/src/runtime/internalization/rule-host-evaluator.ts` |
| Codex hook breadth | `plugins/principles-disciple/hooks/hooks.json:3-28` |
| Codex semantic declaration | `packages/codex-adapter/src/tool-semantics.ts:34-41` |
| WorkBuddy hook breadth | `packages/workbuddy-adapter/plugin/hooks/hooks.json:3-37` |
| WorkBuddy semantic declaration | `packages/workbuddy-adapter/src/tool-semantics.ts:34-41` |
| OpenClaw hook registration | `packages/openclaw-plugin/src/index.ts:628-773` |
| OpenClaw semantic declaration | `packages/openclaw-plugin/src/constants/tool-semantics.ts:72-77` |
| outcome/window poisoning | `packages/host-runtime/src/behavior-history.ts:37-40`; Stage 0 §4.4 |
| insertion/write-time ordering evidence | `packages/host-runtime/src/workspace-behavior-evidence.ts:130-135`; `packages/host-runtime/src/behavior-history.ts:72-79`; writer timestamp/insert path `packages/host-runtime/src/production-pain-evidence.ts:526-557` |
| Codex/WorkBuddy degradation | `packages/host-runtime/src/codex-rule-context-provider.ts:163-178`; `packages/host-runtime/src/workbuddy-rule-context-provider.ts:123-139`; PRI-1309 report |
| OpenClaw degradation gap | `packages/openclaw-plugin/src/core/rule-context-assembler.ts:45,74-85`; `packages/openclaw-plugin/src/core/trajectory.ts:1031-1054` |
| OpenClaw shared-lane identity drop | `packages/openclaw-plugin/src/host-runtime/openclaw-host-runtime.ts:214-223`; `packages/openclaw-plugin/tests/host-runtime/openclaw-host-runtime-identity.test.ts` |
| identity/dedupe limits | `packages/host-runtime/src/production-pain-evidence.ts:540-557`; PRI-1309 §§3/7/10 |
| OpenClaw early-skip telemetry contamination | `packages/openclaw-plugin/tests/hooks/gate-rule-host-pipeline.test.ts:529-584` |
| hostEffect levels | `docs/reviews/PRI-1309-THREE-HOST-EVIDENCE-CHARACTERIZATION.md` §9 |
| fixture counts and explicit gaps | `docs/reviews/PD-CAE-STAGE1A-GOLDEN-TRACE-FIXTURE-CATALOG.md` Counts and Explicit contract-expression gaps |
| PRI-1311 parity/readiness numbers | `docs/reviews/PD-CAE-STAGE1A-PRODUCTION-ASSEMBLY-PARITY.md` §§1,7-9 |
| denominator taxonomy | `docs/reviews/PD-CAE-STAGE1A-REPLAY-CONTRACT.md` §§8-9 |

## 15. Final Owner Decisions / Follow-ups

Owner decisions needed before any expansion:

1. whether to authorize a privacy-preserving host-call census denominator;
2. whether to authorize controlled host execution probes for Codex/OpenClaw hostEffect;
3. whether to prioritize OpenClaw identity propagation research before any pilot reconsideration;
4. whether to amend contracts/tests for exact no-target / attribution-unprovable / multi-target fixture coverage;
5. whether to design aggregate, non-content production telemetry for admission/context/evaluation funnels;
6. whether the OpenClaw v2 host-qualification asymmetry is intentional legacy compatibility or a defect requiring a separate fix.

Follow-up issue candidates, not fixed here:

- OpenClaw native `toolCallId/runId` propagation after stability/redelivery semantics are proven.
- OpenClaw conservative facts degradation alignment.
- Codex provider hostKind attribution strengthening.
- Verified-update decision-time visibility model.
- Exact target-attribution contract and fixture-label extension.
- Durable funnel/provenance/target-attribution instrumentation, with explicit privacy and authorization boundaries.
- Host-effect probes for Codex/OpenClaw with explicit Owner authorization.
- WorkBuddy evidence-recorder capability note inconsistency: comments still say no v2 context provider in part of `workbuddy-evidence-recorder.ts`, while the current `pd-hook.ts` path supplies one; this is a documentation/comment consistency defect, not a runtime fix in this PR.
- Similar stale Codex capability prose should be audited before it is used as readiness evidence; current wiring, not stale comments, is implementation truth.

**Final boundary:** this report is an evidence-boundary matrix. It does not authorize Shadow, Live, production RuleCode activation, new telemetry, or host enforcement expansion.
