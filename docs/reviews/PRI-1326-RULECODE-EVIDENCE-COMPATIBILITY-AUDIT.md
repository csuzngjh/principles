# PRI-1326 — Production RuleCode Evidence Compatibility Audit

> 工单：PRI-1326
> 执行基线：`fe6944073`（worktree branch `ai/PRI-1326-pd-rulecode-p1-production-rulecode`）
> 执行性质：read-only audit；未激活/停用任何生产规则，未修改生产 workspace，未实现迁移。
> 隐私边界：真实本地 workspace 只以聚合计数、结构化类别和不可逆短指纹记录；未复制 Owner 原则文本、规则 reason、路径、命令或用户轨迹内容。

---

## 1. Executive Summary

本审计回答的问题：**现有、生成中、未来生成的生产 RuleCode，是否兼容 PRI-1324 / Stage 1A 冻结的 evidence semantics。**

结论分三层：

1. **当前活跃生产面没有发现正在执行的 raw-path 证据误用。**三个已安装 workspace 中，当前只有 Codex workspace 有 1 个 active `code_tool_hook` activation，且为 **shadow**；它读取 `input.context.facts` 的 design-gate 类事实，不读取 history，不使用 `normalizedPath`。WorkBuddy 和 OpenClaw 当前 active `code_tool_hook` rows 均为 0；没有发现 active live RuleCode。
2. **历史/非活跃 artifact 库存证明风险真实且曾经可到达 live。**OpenClaw workspace 有 5 个 validated rule artifacts、当前均非 active；其中 2 个曾有 `code_tool_hook` activation（一个 shadow、一个 live，现均已 deactivated）。这些 artifact 中存在历史 `normalizedPath` 比较、`paramsSummary` path/command fallback、raw current-path scan 等模式，且未使用 `targetEvidence` / `structured_path` guard / `callIdentityRelation`。因此问题不是理论假设：旧 RuleCode 曾进入 live activation 通道，只是当前已不在 active 状态。
3. **预防链仍未机器闭环：未来 RuleCode 仍可带着同类缺陷通过生成、评估和 activation。**Artificer prompt 已明确教授正确语义，但 validator/activation gate 只检查结构、证据引用、replay、版本声明等；没有静态或 replay 级别的 evidence-compatibility gate。deterministic template generator 仍直接生成 `input.action.normalizedPath` regex 匹配而无 `targetEvidence` guard。系统 v2 adversarial cases 只覆盖 unavailable/truncated context，不覆盖 target provenance、call identity 或 evidence-state matrix。

**总体 verdict：`NOT_READY_FOR_RULECODE_EXPANSION`。**
这不表示当前有一个 active live 事故；它表示：**在当前 prevention chain 未修复前，不应扩大 RuleCode Shadow/Live 使用，也不应把旧 artifact 视为可直接 reactivate/migrate 的安全资产。**

---

## 2. Scope, Method, and Evidence Classes

### 2.1 In scope

- sqlite activation artifacts：`activations ⋈ pi_artifacts`，区分 active/deactivated、shadow/live；
- deterministic template generation；
- Artificer / prompt-generated RuleCode；
- Evaluator replay / adversarial coverage；
- activation-time admission；
- production host runtime consumption；
- `normalizedPath`、`targetEvidence`、history availability、`callIdentityRelation`、`yes/no/unknown` / null-count evidence semantics。

### 2.2 Out of scope / not done

- 未实现 broad migration；
- 未 activate/deactivate production rules；
- 未扩大 Shadow/Live/host blocking authority；
- 未 redesign RuleContext ABI、rule engine 或 event store；
- 未复制敏感规则文本或用户轨迹内容。

### 2.3 Evidence classification

| Evidence class | Meaning in this report |
|---|---|
| Production-active | Current local installed workspace state with `deactivated_at IS NULL` |
| Production-historical | Real workspace artifact/activation rows that are currently deactivated or never activated |
| Production-source | Current repository production code path |
| Fixture/test-only | Repository test fixture or test harness evidence; not proof of production prevalence |

The sqlite scan used read-only SQLite connections. Executable-code classification first masked comments and string literals, then counted structural categories. This is a conservative audit scanner, not a full JavaScript parser; counts are evidence for triage, not a complete formal proof.

---

## 3. Correct Semantic Baseline

The following semantics are the compatibility baseline used for classification:

1. `normalizedPath` is not standalone proof of target identity. It must be interpreted together with `targetEvidence`.
2. Positive same-target comparison is strong only when both current and historical target evidence are `structured_path`.
3. `heuristic_path`, `opaque_command`, `synthetic_tool_label`, `unproven`, or missing evidence must not be promoted into positive same-target or different-target proof.
4. `callIdentityRelation` must distinguish the current call from historical rows before using historical failure/write evidence as evidence about the current action.
5. `unavailable`, truncated, incomplete, shell/mixed, or otherwise partial history is not complete-history evidence; `unknown` must not be converted to `no`, and null counts must not be treated as zero.
6. `paramsSummary` raw paths/commands may be evidence inputs, but they are not normalized/proven target evidence merely because they exist.

The correct pattern already exists in the offline probe fixtures: current and historical path comparisons are gated on `structured_path`, and identity-unproven rows degrade to no positive proof. Those fixtures are useful as a reference implementation but are **test-only evidence**, not production prevalence evidence.

---

## 4. Production Inventory

### 4.1 Installed workspace inventory

| Workspace | Rule artifacts total | Active `code_tool_hook` rows | Active live rows | Activation observation |
|---|---:|---:|---:|---|
| Codex production workspace | 1 | 1 | 0 | one active shadow activation |
| WorkBuddy production workspace | 0 | 0 | 0 | none |
| OpenClaw production workspace | 5 | 0 | 0 | two deactivated historical activations: one shadow, one live |

### 4.2 Active artifact classification

The single active artifact is in the Codex workspace:

- activation mode: `code_tool_hook_shadow_activate`;
- validation status: `validated`;
- `requiresContextVersion`: 2;
- evidence refs present: 4;
- reads `input.context` / `context.facts`: yes;
- reads history: no;
- uses `input.action.normalizedPath`: no;
- scans historical `normalizedPath`: no;
- uses `targetEvidence`: no;
- uses `callIdentityRelation`: no;
- raw `paramsSummary` path fallback: no.

Classification: **currently compatible with the narrow path/evidence audit scope**, because it does not depend on target-path provenance or history. It appears design-gate/fact oriented. This is not a broad correctness certification of the rule; it is only the evidence-compatibility classification.

### 4.3 Inactive/historical artifact classification

OpenClaw's five validated artifacts are currently inactive. Aggregate classification:

| Pattern class | Count among 5 |
|---|---:|
| `requiresContextVersion = 2` | 4 |
| no v2 declaration / legacy-shaped artifact | 1 |
| reads `input.context` | 4 |
| reads history | 2 |
| historical `normalizedPath` scan/comparison | 1 |
| raw `paramsSummary` path/command fallback | 1 |
| current `input.action.normalizedPath` scan | 1 |
| uses `targetEvidence` | 0 |
| uses `callIdentityRelation` | 0 |
| explicit `structured_path` guard | 0 |

Two artifacts have particularly important reachability evidence:

- artifact fingerprint `f9a49916b3dd`: validated v2, formerly shadow-activated, now deactivated; scans historical call paths using `normalizedPath` without `targetEvidence` / `structured_path` / unavailable-context guard evidence;
- artifact fingerprint `2f82cee56644`: validated v2, formerly **live**-activated, now deactivated; uses `paramsSummary` command/path-ish fallback in target logic without `targetEvidence` or `structured_path` guard evidence.

A third legacy-shaped artifact (`9606abaf4aba`) scans current `input.action.normalizedPath` without provenance evidence. These fingerprints are truncated SHA-256 digests of local artifact identifiers, included only to make the inventory auditable without copying sensitive content.

### 4.4 Interpretation

- **No active live production exposure was found.** The risky artifacts are deactivated or never active.
- **The exposure is not hypothetical.** A raw/provenance-unaware artifact previously reached `code_tool_hook_live_activate` in a real workspace. Current deactivation removes immediate exposure but does not remove reactivation/migration risk.
- **Validated does not mean evidence-compatible.** All five OpenClaw artifacts are marked validated, including rows with provenance-unaware target logic. This proves that validation status alone cannot answer the PRI-1326 compatibility question.

---

## 5. Findings

### F-1 — P1 latent/reactivation risk: validated historical artifacts are not evidence-compatible

**Severity:** P1 if reactivated or migrated as-is; currently latent because no affected row is active.
**Reachability:** production-historical; one formerly live, one formerly shadow, both deactivated.
**Evidence class:** production-historical.

Validated OpenClaw artifacts contain at least these incompatible classes:

1. historical `normalizedPath` comparison without requiring both rows to have `structured_path` evidence;
2. raw `paramsSummary` path/command fallback treated as target evidence;
3. current `input.action.normalizedPath` use without checking current `targetEvidence`;
4. no `callIdentityRelation` use where historical rows could otherwise be confused with the current call.

Because these artifacts remain validated and stored, they can be copied, used as examples, migrated, or potentially reactivated unless an activation-time gate blocks them. The correct remediation is not blanket deletion; it is explicit compatibility classification and prevention of unsafe reactivation.

### F-2 — P1 systemic prevention gap: no machine-enforced evidence-compatibility gate

**Severity:** P1 systemic prevention gap.
**Reachability:** future generated RuleCode and legacy reactivation.
**Evidence class:** production-source + production-historical corroboration.

Current controls are strong in other dimensions but do not enforce this audit's semantics:

- Artificer output validation requires implementation code, golden cases, v2 declarations, case-level `ruleContext`, and exact evidence refs, but does not inspect implementation code for raw target/evidence misuse.
- `RuleHostWriter.canActivate` checks artifact parseability, version declaration, v2 content constraints, reliability, replay, scope, evidence refs, and shadow acceptance metadata. It does not perform a static or semantic scan for raw `normalizedPath`, missing `targetEvidence`, missing `callIdentityRelation`, or raw `paramsSummary` fallback.
- Runtime admission does scan for retired RuleHost contract symbols, which proves a compatibility-scan seam already exists, but that scan targets retired ABI symbols rather than evidence semantics.
- The activation compatibility read model is useful operator evidence, but it likewise scans legacy contract dependencies, not evidence-aware target semantics.
- The v2 adversarial cases generated by the evaluator cover only unavailable and truncated context. They do not generate a target-provenance or call-identity matrix.
- RuleCode verification obligations currently specialize in design-approval facts; they do not derive mandatory target-evidence counterfactuals.

Therefore the correct instructions in the Artificer prompt are advisory rather than enforceable. A future model can follow the prompt most of the time yet still emit a rule that treats weak evidence as positive proof; nothing in the machine chain reliably stops it.

Related contract-enforcement gap: comments state that v1 rules must not read `input.context`, but the inspected validator only enforces case-level `ruleContext` consistency; it does not scan implementation code for hidden context reads. Since the production gate builds one shared input object and can pass context regardless of a rule's declaration, a legacy/v1 rule could silently become context-dependent without triggering v2 unavailable-context protections.

### F-3 — P2 latent generator defect: deterministic template generation emits raw `normalizedPath` matching

**Severity:** P2 latent under current reachability; P1 if compiler output is promoted into a production activation path.
**Reachability:** generation-path/latent; no active production instance found.
**Evidence class:** production-source; no current production artifact instance found.

`packages/principles-core/src/runtime/internalization/template-generator.ts` emits path matching equivalent to:

```text
new RegExp(...).test(input.action.normalizedPath || '')
```

There is no accompanying `targetEvidence` guard. The template test explicitly expects `input.action.normalizedPath`, so this is current intentional behavior rather than accidental drift.

The OpenClaw evolution reducer synchronously invokes the deterministic compiler for non-`manual_only` principles. However, current reachability is limited:

- `registerCompiledRule` now creates the legacy implementation as `lifecycleState: 'candidate'`, not active;
- the current shared production gate consumes sqlite activation artifacts, not the legacy principle-tree implementation ledger;
- no current `.state/principles/implementations` or `.state/compiled-rules` files were found in the inspected OpenClaw production workspace.

Thus F-3 is not evidence of active production enforcement. It is still a future-generation hazard and must be fixed before deterministic generation is considered evidence-compatible or before any legacy promotion/migration path is revived.

### F-4 — P2 test/fixture prevalence can teach the wrong pattern, but is not production prevalence

**Severity:** P2 documentation/training-risk.
**Reachability:** tests/examples/generator prompts only.
**Evidence class:** fixture/test-only.

Repository tests contain many inline RuleCode strings using raw `input.action.normalizedPath` equality, substring, or regex matching. These examples are appropriate for narrow host wiring tests where path extraction itself is the controlled input, but they are not evidence-compatible exemplars for target semantics.

At the same time, the golden trajectory probe fixture already contains the correct evidence-aware pattern: require `structured_path` on current and historical rows, treat weak evidence as unknown, and check `callIdentityRelation`. The repository therefore contains both old-style wiring fixtures and new evidence-aware probes. The audit conclusion should not treat test-only raw-path examples as production incidents; instead, migration guidance should clearly separate host-wiring fixtures from semantic exemplars.

---

## 6. Reachability Assessment

| Layer | Current state | Evidence-compat risk |
|---|---|---|
| Active live production RuleCode | none found in the three installed workspaces | no current active exposure found |
| Active shadow production RuleCode | one Codex design-gate/fact rule | no path/history target-evidence misuse found |
| Inactive validated artifacts | five OpenClaw artifacts; several raw/provenance-unaware patterns | reactivation/migration hazard |
| Deterministic template generation | emits raw current-path regex | latent generator defect |
| Artificer generation | prompt teaches correct semantics | prompt-only; not machine-enforced |
| Evaluator replay/adversarial | strong for structure/design-gate/context availability | no target-provenance matrix |
| Activation admission | strong for ABI/replay/shadow metadata | no evidence-semantics compatibility scan |
| Runtime execution | has retired-symbol scan seam | no evidence-semantics scan |

---

## 7. Minimum Safe Remediation Order

This audit does not implement remediation. The minimum safe order is:

1. **Add a fail-closed activation/admission compatibility scan.** Reuse the existing retired-contract scan seam concept, but add a dedicated evidence-semantics scanner. It should flag or block: raw current/historical `normalizedPath` comparison without `structured_path` evidence; `paramsSummary` path fallback used as proven target evidence; missing `callIdentityRelation` when historical rows are used for current-action proof; hidden `input.context` reads in undeclared/v1 rules.
2. **Add target-evidence adversarial/replay cases.** System-generated cases should cover structured vs heuristic/opaque/synthetic/unproven evidence, unavailable/truncated/incomplete history, null counts, and proven/unproven call identity. These cases verify semantics, not Owner business policy.
3. **Classify and quarantine legacy artifacts.** Do not delete them. Mark compatibility state explicitly, prevent unsafe reactivation, and regenerate/migrate only through the new gate. Any artifact that cannot be proven compatible should remain non-activatable for target-dependent use.
4. **Fix deterministic template generation.** Either generate evidence-aware matching or refuse/degrade path-dependent deterministic rules when provenance cannot be expressed. Update the template test that currently expects raw `input.action.normalizedPath`.
5. **Extend the activation compatibility read model.** Surface evidence-compatibility status in operator/Owner-facing audit output, using the existing scan/read-model pattern rather than creating a second source of truth.
6. **Separate fixture intent.** Label host-wiring fixtures as wiring-only and keep the evidence-aware probe as the semantic exemplar. Avoid using old inline examples as generation reference material.
7. **Only then consider wider Shadow expansion.** Live remains unauthorized until the Stage 1A blockers and the RuleCode compatibility gate are both closed.

---

## 8. What This Audit Does Not Prove

- It does not prove that all historical artifacts are harmless or harmful in business terms; it classifies evidence-semantics compatibility only.
- It does not prove production prevalence of bad decisions. No active live RuleCode was found.
- It does not prove that the one active shadow rule is correct in all respects; only that it does not exhibit the path/history evidence misuse within this audit scope.
- It does not prove every possible workspace in the world is covered. The inventory covers the three workspaces declared by the local canonical install metadata.
- It does not authorize Shadow or Live expansion.

---

## 9. Final Verdict

| Question | Verdict |
|---|---|
| Is there an active live raw-path RuleCode incident in inspected production workspaces? | **No evidence found** |
| Is there an active shadow RuleCode using raw target evidence? | **No evidence found** |
| Are validated historical artifacts all evidence-compatible? | **No** |
| Can validation/activation currently prevent future incompatible RuleCode? | **No** |
| Is deterministic template generation evidence-compatible? | **No; latent generator defect** |
| Is RuleCode evidence compatibility ready for broader Shadow/Live use? | **NOT_READY** |

Required next decision: Owner should authorize a narrow remediation ticket beginning with the activation/admission compatibility scan and target-evidence replay matrix, before any migration or Shadow/Live expansion.

---

## 10. Source Evidence Index

Key production-source anchors inspected for this audit:

| Evidence point | Source anchor |
|---|---|
| deterministic template emits raw current-path regex | `packages/principles-core/src/runtime/internalization/template-generator.ts:41` |
| template test expects the raw-path generation shape | `packages/openclaw-plugin/tests/core/template-generator.test.ts:21` |
| Artificer v2 structural obligations | `packages/principles-core/src/runtime/internalization/artificer-runner.ts:518-563` |
| Artificer output validator structure / `ruleContext` / `evidenceRefs` checks | `packages/principles-core/src/runtime/internalization/artificer-output.ts:261-405` |
| activation admission gates | `packages/principles-core/src/runtime/activation/writers/rule-host-writer.ts:204-388` |
| evaluator-generated v2 cases cover unavailable/truncated context only | `packages/principles-core/src/runtime/internalization/v2-adversarial-cases.ts:28-40` |
| design-approval system counterfactuals | `packages/principles-core/src/runtime/internalization/rulecode-verification-obligations.ts:41-80` |
| production gate skips targetless actions before rule evaluation | `packages/host-runtime/src/production-rulehost-gate.ts:363` |
| production gate runtime compatibility seam and shared host input assembly | `packages/host-runtime/src/production-rulehost-gate.ts:735-870` |
| OpenClaw deterministic compiler invocation | `packages/openclaw-plugin/src/core/evolution-reducer.ts:410-417` |
| deterministic compiler output starts as legacy `candidate` | `packages/openclaw-plugin/src/core/principle-compiler/ledger-registrar.ts:90-95` |
| existing compatibility read-model pattern | `packages/principles-core/src/runtime/activation-compatibility-read-model.ts:89` |
| evidence-aware semantic probe exemplar | `packages/host-runtime/tests/fixtures/golden-trajectory/probe-rules.json` |

The source anchors identify implementation truth. They are not a claim that every line in those ranges is defective.
