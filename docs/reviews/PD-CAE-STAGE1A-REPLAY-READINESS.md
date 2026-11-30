# PD-CAE Stage 1A — Final Offline Replay & Evidence Readiness Report

> 工单：PRI-1314（父工单 PRI-1306）  
> 执行基线：`655a074ce2dc4bf776885303e04776f60996099c`（`origin/main`，`chore: version packages [version-packages] (#2836)`）  
> 执行分支：`ai/PRI-1314-pd-cae-stage1a-readiness`  
> 执行性质：offline-only evidence audit；未读取真实 production workspace 用户轨迹；未修改生产源码、生产 RuleCode、ABI、DB/migration、依赖、lockfile、生产配置或 feature flags。  
> 关键依赖状态：PRI-1324 的 F-1/F-2 PR #2834 已合并；post-merge remediation PR #2838 在评估时仍为 OPEN，未计入评估基线行为。
> Post-evaluation status update（2026-11-30）：PR #2838 已在 `0906c318e5e200e75371861fa736c7ae068e8de9` 合并（head `bce15e0ba981d0193e9d0f132bd8a669364c04f0`，CI 绿），current `origin/main` 已包含该修复。该事件关闭评估基线中的 malformed direct-path fallback 缺口和 backfill fixture 时间炸弹，但不 retroactively 改变本报告对 `655a074ce` 的证据评级。

---

## 1. Executive Summary

本报告回答的问题是：**PD 当前是否已经具备足够可信的行为轨迹证据、规则判断能力和跨宿主泛化能力，从而有资格进入下一阶段。**

结论分三层，不能合并：

1. **Stage 1A 离线评估任务本身可以完成并交付**：fixture contract、golden trace、production assembly parity、mutation oracle、holdout sealing、三宿主 characterization 均已从评估时的 current main（`655a074ce`）重新检查/执行。离线测试基础设施不是空壳，且大量使用真实 production provider、assembler、gate、RuleCode runtime。
2. **证据就绪总体评级为 LIMITED**：当前证据支持狭窄的、明确边界的 offline replay 与 conservative decision audit；不支持生产级行为轨迹治理能力结论。UNKNOWN/INCONCLUSIVE 的保守姿态较 PRI-1313 明显改善，但 ordering、真实 host effect、生产覆盖率分母、OpenClaw identity/context 边界仍未证明。
3. **可以进入的“下一阶段”只能是 offline/narrow hardening 型 Stage 1B，不是 Shadow 或 Live**：若 Owner 将 Stage 1B 定义为继续离线复跑、修复证据语义、扩大 fixture/holdout、审计既有生产 RuleCode，则可有条件启动；若 Stage 1B 被理解为 Shadow Trial 或任何真实宿主治理扩展，则当前答案是否定的。

最重要的评估基线限制：

- **ordering readiness = BLOCKED**：rowid/`sequenceId`/`created_at` 是写入/插入可见性，不是动作发生时间或因果顺序；verified UPDATE 有 hindsight leakage，verified INSERT 缺 project scope。
- **OpenClaw production behavior-evidence readiness = BLOCKED**：session-only reader、无可靠物理调用身份、内容形状 dedupe、weak outcome provenance、无 host effect 证明。
- **broad generalization = BLOCKED**：formal holdout 样本很小且 inconclusive-heavy；OpenClaw development positive controls 当前出现 FN/approval-tier miss；评估基线仍有 malformed direct-path extraction bypass。
- **PR #2838 在评估时 OPEN 是实质依赖，不是流程细节**：本审计独立复现了其在评估基线描述的 direct-path fallback 缺陷；该缺陷可使 action `normalizedPath` 为空，从而让 production gate 在 rule evaluation 前 neutral allow。该缺口已在 post-evaluation merge `0906c318e` 中关闭，但评级仍按评估基线记录。

因此，本报告的总体决策不是“PD 已经成功”，而是：**PD 的离线证据基础设施已达到可审计、可复跑、保守降级的第一阶段形态；PD 的生产行为轨迹治理能力仍未就绪。**

---

## 2. Execution Baseline

### 2.1 Git / environment baseline

| Item | Value |
|---|---|
| Evaluated `origin/main` HEAD | `655a074ce2dc4bf776885303e04776f60996099c` |
| Known baseline delta | 0 commits beyond the recorded baseline |
| F-1/F-2 merged PR | #2834, merge commit `316a7437059c5047a1aebc22a441c9712b11c20f` |
| Post-merge remediation PR | #2838 was OPEN at evaluation time, then-head `06aa31772343b6bbcd48b1502a0bc82c2b0372d1`; post-evaluation merged at `0906c318e5e200e75371861fa736c7ae068e8de9` from remediated head `bce15e0ba981d0193e9d0f132bd8a669364c04f0` |
| Execution worktree | `D:\Code\_worktrees\principles\PRI-1314-pd-cae-stage1a-readiness` |
| Test platform used for authoritative local replay | WSL Linux, Node `v22.22.2`, npm `10.9.7`, Vitest `5.1.0` |
| Windows diagnostic platform | Windows PowerShell, Node `v26.12.1`, Vitest `5.1.0` |

Execution-environment finding: Windows is not a valid platform for POSIX-shaped golden fixture dynamic assembly because fixture rows use logical `/repo` while Windows resolution turns it into a drive-qualified path. This was already recorded in the holdout freeze metadata and was reproduced by Agent A/B. It is an environmental non-comparability, not a product regression. Correct package-cwd WSL/Linux execution is used for authoritative local dynamic replay evidence in this report.

### 2.2 Authoritative document baseline

| Document / artifact | Role in this audit |
|---|---|
| `docs/specs/PD-CAE-SPEC-v1.1-20261128.md` | stage gates, stop conditions, no-hard-claim contract |
| `docs/reviews/PD-CAE-STAGE1A-REPLAY-CONTRACT.md` | frozen fixture, evidence, ordering, attribution, coverage, decision semantics |
| `docs/reviews/PRI-1308-BEHAVIORHISTORY-OUTCOME-ORDERING-CHARACTERIZATION.md` | outcome/writer/ordering characterization and production defects |
| `docs/reviews/PRI-1309-THREE-HOST-EVIDENCE-CHARACTERIZATION.md` | host identity/facts/attribution/hostEffect boundaries |
| `docs/reviews/PD-CAE-STAGE1A-GOLDEN-TRACE-FIXTURE-CATALOG.md` | fixture-pack design and contract-expression gaps |
| `docs/reviews/PD-CAE-STAGE1A-PRODUCTION-ASSEMBLY-PARITY.md` | historical pre-F-1/F-2 parity baseline |
| `docs/reviews/PD-CAE-STAGE1A-COVERAGE-MATRIX.md` | denominator taxonomy, funnel separation, NOT MEASURED register |
| `docs/reviews/PRI-1313-EVALUATION-RESULTS.md` + holdout/mutation catalog | original mutation results, F-1/F-2/F-3 findings |
| `packages/host-runtime/tests/golden-trajectory/mutation-corpus/results/*` | current machine-readable pinned observations and freeze records |
| PR #2834 / PR #2838 bodies and diffs | F-1/F-2 remediation and post-merge gap evidence; #2838 was open during evaluation and merged post-evaluation |

Historical documents are not treated as implementation truth when current code/tests supersede them. In particular, older statements that OpenClaw facts degradation was non-conservative and that epistemic support was 9/14 are stale after PRI-1324.

---

## 3. Scope & Restrictions

### 3.1 Allowed and actually used

- read production source, tests, committed fixtures/oracles;
- materialize fixture rows into throwaway SQLite workspaces;
- invoke production providers, shared behavior-history assembly, production gate, and real RuleCode evaluator in tests;
- execute offline golden trace, assembly parity, mutation oracle, holdout compare/seal checks;
- write audit documentation.

### 3.2 Not done / not authorized

- no real production workspace user trajectory was read;
- no production RuleCode was changed or activated;
- no production ABI/schema/migration/config/feature flag was changed;
- no Shadow or Live mode was started;
- no host tool-interception capability was expanded;
- no second replay engine, assembler, event store, temporal engine, or behavior database was created;
- In the unavailable-history and inconclusive-control paths, UNKNOWN was not converted to NO and INCONCLUSIVE was not converted to PASS. One separately disclosed production limitation remains: OpenClaw dedupe collapse can assemble `priorReadOfTarget=no` where the epistemic value is only `unknown`; it is counted as a known limitation, not as clean support.

---

## 4. Test Inventory

The test inventory was discovered from the current repository rather than copied from prior PR prose. Commands are recorded in package cwd form because several tests resolve contract/schema paths relative to package cwd.

| Group | Package cwd | Test files | Purpose |
|---|---|---|---|
| core-rule-v2 | `packages/principles-core` | `rule-context-v2.test.ts`; `rule-host-input-builder.test.ts` | RuleContextV2 ABI、target evidence、unified action builder、evaluable-kind contract |
| behavior-history-evidence | `packages/host-runtime` | `behavior-history`; `workspace-behavior-evidence`; `three-host-outcome-provenance`; `production-pain-evidence*` | outcome/ordering、writer provenance、unknown poisoning、host outcome matrix |
| provider-codex | `packages/codex-adapter` | `codex-rule-context-provider`; `g1-host-runtime-contract`; `host-adapter` | Codex provider attribution/degradation and adapter contract |
| provider-workbuddy | `packages/host-runtime` | `workbuddy-rule-context-provider.test.ts` | strict WorkBuddy attribution/identity/facts degradation |
| provider-openclaw | `packages/openclaw-plugin` | `rule-context-assembler`; `openclaw-host-runtime-identity` | OpenClaw assembly, conservative degradation, identity/dedupe characterization |
| golden-host-runtime | `packages/host-runtime` | golden fixture pack; production assembly parity; mutation oracle | 17 Codex/WorkBuddy fixtures, parity, mutation/holdout seals and v2 compare |
| golden-openclaw | `packages/openclaw-plugin` | OpenClaw golden trajectory; production assembly parity; mutation oracle | 7 OpenClaw fixtures, real-reader parity, OpenClaw mutation pins |
| gate-attribution | `packages/host-runtime` | target-attribution matrix; v2 isolation; codex v2; metadata; missing artifact | production gate admission/suspension/target-attribution boundaries |
| host-effect-workbuddy | `packages/workbuddy-adapter` | `host-contract.test.ts` | frozen real host payload decode/contract evidence only; no new physical blocking probe |
| host-effect-openclaw | `packages/openclaw-plugin` | gate/context/e2e/pipeline/evidence acquisition tests | OpenClaw contract-level host-effect and evidence acquisition boundary |
| codex-target-backfill | `packages/codex-adapter` | `codex-evidence-recorder`; `target-evidence-backfill.e2e` | ancillary Codex ingestion/backfill evidence; not a core Stage 1A readiness oracle |

Exact execution form: each row was run from the listed package cwd as `npx vitest run <exact inventory files> --reporter=json --outputFile=<scratch-json>`; the inventory file lists above are the complete input file sets. The “Tests/files” denominator in the execution table is the exact test-file count, not Vitest nested-suite count.

Additional diagnostic evidence:

- Windows PowerShell golden fixture probe produced 12 passed / 25 failed of 37, but that artifact is contaminated by wrong-cwd/schema-copy failures as well as `/repo` path-resolution mismatches. It is retained only as evidence that Windows execution needs careful cwd/platform classification; it is not used as a product or fixture verdict.
- Correct package-cwd WSL probe for the same file: **37/37 passed**.
- Agent A targeted evidence/attribution suites passed on the evaluated baseline; Agent B OpenClaw golden/parity/mutation suites passed twice on Windows because OpenClaw rebases fixture paths differently. Their raw logs remain in local scratch `.tmp/pri1314/agent-a/` and `.tmp/pri1314/agent-b/` and are not committed as evidence artifacts.

---

## 5. Execution Results

| Group | Environment | Tests/files | Passed | Failed | Skipped | Exit | Duration | Result classification |
|---|---|---:|---:|---:|---:|---:|---:|---|
| core-rule-v2 | WSL Linux package cwd | 198 / 2 | 198 | 0 | 0 | 0 | 6.9s | PASS |
| behavior-history-evidence | WSL Linux package cwd | 101 / 5 | 101 | 0 | 0 | 0 | 151.4s | PASS |
| provider-codex | WSL Linux package cwd | 36 / 3 | 36 | 0 | 0 | 0 | 53.6s | PASS |
| provider-workbuddy | WSL Linux package cwd | 18 / 1 | 18 | 0 | 0 | 0 | 27.2s | PASS |
| provider-openclaw | WSL Linux package cwd | 32 / 2 | 32 | 0 | 0 | 0 | 42.1s | PASS |
| golden-host-runtime | WSL Linux package cwd | 75 / 3 | 75 | 0 | 0 | 0 | 129.1s | PASS — includes fixture/parity/mutation/holdout-v2 compare |
| golden-openclaw | WSL Linux package cwd | 24 / 3 | 24 | 0 | 0 | 0 | 29.9s | PASS |
| gate-attribution | WSL Linux package cwd | 44 / 5 | 44 | 0 | 0 | 0 | 103.1s | PASS |
| host-effect-workbuddy | WSL Linux package cwd | 41 / 1 | 21 | 20 | 0 | 1 | 5.6s | environmental non-comparability: frozen real payloads carry Windows absolute cwd values |
| host-effect-workbuddy | Windows PowerShell package cwd | 41 / 1 | 41 | 0 | 0 | 0 | 1.6s | PASS on the payload platform |
| host-effect-openclaw | WSL Linux package cwd | 41 / 5 | 41 | 0 | 0 | 0 | 22.2s | PASS |
| codex-target-backfill | WSL Linux package cwd | 16 / 2 | 12 | 4 | 0 | 1 | 105.9s | harness-timeout subprocess termination observed during evaluation; not evidence of a governance decision; remains an environment/reliability caveat separate from the CI-shaped failure |
| codex-target-backfill | Windows PowerShell package cwd | 16 / 2 | 14 | 2 | 0 | 1 | diagnostic-only | evaluation-time ancillary failure; post-evaluation triage proved the CI-shaped failure was a fixed-timestamp retention fixture time bomb and merged a test-only repair in PR #2838; not used as CAE readiness evidence |

Determinism check:

| Repeated group | Run 1 | Run 2 | Deterministic? |
|---|---|---|---|
| core-rule-v2 | 198/198 pass, exit 0 | 198/198 pass, exit 0 | YES |
| behavior-history-evidence | 101/101 pass, exit 0 | 101/101 pass, exit 0 | YES |
| golden-host-runtime | 75/75 pass, exit 0 | 75/75 pass, exit 0 | YES |
| golden-openclaw | 24/24 pass, exit 0 | 24/24 pass, exit 0 | YES |

No pass/fail count drift occurred in the repeated key suites. Duration differences are environmental and not semantic evidence.

Interpretation rules used throughout:

- a green compare/pin test means current behavior matches pinned observations; it does not mean the pinned behavior is desired;
- rule-logic-isolated fixtures validate probe logic under explicit assumptions and never count as production evidence fidelity;
- offline `gateDecision=deny` is not host execution prevention;
- production-frequency denominators are NOT MEASURED unless explicitly stated otherwise.

---

## 6. Outcome Readiness — **LIMITED**

Positive evidence:

- Live writer outcome vocabulary is genuinely `success | failure | unknown`; RuleContextV2/BehaviorHistory accepts only `success | failure | blocked`.
- One persisted invalid/exact `unknown` row makes the whole history window unavailable; it is not silently skipped or treated as absence.
- Unavailable history yields `priorReadOfTarget=unknown` and null counts, not fabricated negative evidence.
- Codex transcript verified outcome upgrade exists and is host-specific; WorkBuddy/OpenClaw are not incorrectly credited with the same capability.
- WorkBuddy has the strongest structured PostToolUse/PostToolUseFailure outcome channel; OpenClaw text-only outcomes remain weak/unknown.

Negative evidence / unresolved limits:

- `unknown` is not representable as a valid per-row RuleContext outcome; a single live shell unknown can poison the entire window. This is conservative but coarse and reduces evaluable coverage.
- Verified UPDATE rewrites outcome in place while preserving original `created_at`; an old decision cutoff can later expose information that was not knowable at decision time.
- Verified INSERT is late backfill, lacks `project_dir` in the current INSERT shape, and can make scoped history incomplete/unavailable.
- Verified writer accounting and non-integer-exit silent-drop defects remain production-reliability limitations.
- `blocked` is contract-valid but no production writer currently creates such rows; real blocking evidence lives elsewhere (`gate_blocks`), so `blocked` fixture rows must not be mistaken for host observations.

Judgment: outcome provenance is understood and conservatively handled at the evaluation boundary, but the production evidence model is not strong enough for fine-grained or high-confidence outcome claims.

---

## 7. Ordering Readiness — **BLOCKED**

Positive evidence:

- Tests explicitly prove that `sequenceId` is the SQLite rowid copy, not a causal order.
- RuleContext readers use insertion/write-time visibility (`created_at`, rowid tie-break), while BehaviorExamplePack uses a different rowid ordering contract; these are not conflated.
- Fixture pack contains real insertion/causal inversion and decision-time cutoff projections.
- repeated-failure YES is prohibited in evidence-fidelity mode unless legitimate causal evidence exists; isolated rule logic must carry explicit assumption grants.

Blocking evidence:

- No `occurredAt` or host-native causal ordering evidence exists in the current `tool_calls → BehaviorHistory → RuleContextV2` chain.
- `created_at` is write/backfill time, not action occurrence time.
- Verified UPDATE creates hindsight leakage; verified INSERT creates late rows and inversion/scope problems.
- Therefore PD cannot currently prove that a failure occurred before a retry, cannot distinguish effective verified retry from blind retry in production evidence, and cannot support repeated-failure YES as a production evidence claim.

Judgment: database ordering is adequate for deterministic replay mechanics but **not** for causal behavior governance.

---

## 8. Target Attribution Readiness — **LIMITED**

Positive evidence after PRI-1324:

- `targetEvidence` is a closed six-value taxonomy: `structured_path`, `heuristic_path`, `synthetic_tool_label`, `opaque_command`, `no_target`, `unproven`.
- Positive same-target evidence requires both current and historical `structured_path` plus equal normalized paths.
- synthetic apply_patch labels, shell strings, heuristic shell extraction, missing evidence, and unprovable attribution no longer count as positive same-resource evidence.
- unproven target evidence degrades target-sensitive facts: `priorReadOfTarget` becomes `unknown` and `uniqueWritePathCount` becomes `null`; operation-kind `readCount`/`writeCount` may remain numeric but must not be interpreted as target-attributed evidence.
- production-boundary tests characterize direct structured path as the only strong resource-attributed class.

Negative evidence / unresolved limits:

- Shell mutation extraction is heuristic and first-token oriented; multi-target operations collapse or hide targets.
- Native/pathless `apply_patch` collapses to synthetic `<tool:apply_patch>`; multi-file patch contents are invisible to scalar target attribution.
- Some production tool families are structurally opaque-command or synthetic-target shaped, especially shell and pathless/multi-file patch forms; their real prevalence is NOT_MEASURED.
- The evaluated baseline still contained the malformed direct-path fallback defect documented by then-open PR #2838. Independently reproduced in this audit:

```text
write {file_path:0,path:"/project/src/ok.ts"}       -> normalizedPath="", targetEvidence="unproven"
bash  {file_path:0,command:"touch src/x.ts"}       -> normalizedPath="", targetEvidence="unproven"
control valid direct path                           -> normalizedPath="src/ok.ts", targetEvidence="structured_path"
control bash mutation                               -> normalizedPath="src/x.ts", targetEvidence="heuristic_path"
```

Because the production gate treats empty target as non-evaluable/neutral allow, this defect can bypass rule evaluation even when a later valid direct key or Bash mutation candidate exists. The same builder is also used when persisted rows are assembled into historical `RuleToolCallRecord`s, so malformed stored historical input can lose later-key/Bash fallback attribution and weaken prior evidence consumed by facts or RuleCode. It was a production semantic limitation of the evaluated baseline in both current-action admission and historical evidence assembly, not a hypothetical concern. Post-evaluation, PR #2838 merged the narrow fix and regression coverage.

Judgment: structured direct-path attribution is usable for narrow offline evidence; broad production target attribution is not yet trustworthy.

---

## 9. Three-Host Readiness

### 9.1 Host capability matrix

| Dimension | Codex | WorkBuddy | OpenClaw |
|---|---|---|---|
| Hook / channel breadth | narrow pre-gate matcher; broader post evidence | broad declared Pre/Post/Failure surface | broad declared in-process registration, actual delivery unmeasured |
| Host identity | strong host-native `tool_use_id` exists, but relational identity deliberately stays unproven in shared context | optional `call_id`; strict provider can prove distinct only when both IDs/attribution are trustworthy | native toolCallId not propagated; runId is not toolCallId |
| Outcome provenance | live shell often text-only unknown; transcript verified upgrade exists Codex-only | strongest structured success/failure/failure-channel evidence | shape-inferred success weak; explicit errors stronger; text-only unknown |
| Scope/filtering | project/time cutoff but incomplete hostKind filtering | strict host/session/project/hostKind filtering | session-only, small window; no equivalent project/host/time strictness |
| Facts degradation | conservative | conservative | uses shared conservative assembly on the evaluated baseline |
| Target attribution | main matcher tools often opaque/synthetic | direct Write/Edit paths strong in fixture scope | fixture paths strong, but production identity/scope weak |
| Host effect | permission-decision encoded; physical prevention unverified | narrow probe-verified deny channel only | contract-only; requireApproval is not pause; auto-correct application unverified |
| Stage suitability | conditional offline replay pilot only | narrow deny-channel verification surface | not first pilot / production evidence blocked |

### 9.2 Host verdicts

- **Codex Host Readiness — LIMITED.** Useful for controlled offline replay research because project scope and transcript upgrade lanes exist. Not production-closed-loop ready because identity relation is conservative/unproven, foreign/unattributed rows can be visible, text-only shell outcomes poison windows, and hostEffect is unverified.
- **WorkBuddy Host Readiness — LIMITED.** Best narrow evidence surface due strict attribution and structured outcome channels, but optional call identity, strict unavailability on mixed/legacy rows, no production prevalence measurement, and narrow probe scope prevent general readiness.
- **OpenClaw Host Readiness — BLOCKED.** Assembly now degrades conservatively, but the production evidence substrate remains too weak: session-only context, no reliable physical call identity, dedupe collapse, weak outcome provenance, no verified host execution effect, and development positive-control misses.

No host is ready for Shadow/Live expansion on current evidence.

---

## 10. Production Assembly Parity — **LIMITED**（机械 parity 通过；生产证据就绪仍有限）

Positive evidence:

- The parity harness uses the real production gate, real production providers or the same provider function used by production, real RuleCode implementation runtime, and the canonical replay input seam.
- Unavailable-history cases are not counted as full-input parity: production dispatch suspension is separately asserted through precise warnings/faults.
- Full-input differences are explicit rather than hidden:
  - Codex/WorkBuddy: canonical replay lacks production `$.session.sessionId`;
  - OpenClaw: additionally lacks production enrichment `$.evolution.epTier` (`production=1`, replay=`0`).
- Current machine-asserted epistemic population is **14 evidence-fidelity fixtures: 13 evidence-supported, 1 known production limitation, 0 missing/unexpected labels**. This supersedes the older pre-remediation 9/5 split.
- The remaining known limitation is OpenClaw dedupe collapse: assembled `priorReadOfTarget=no` while epistemic truth is only `unknown`.

Important scope caveats:

- The context-equality portion is a delivery/pass-through parity check: captured production context is fed into the canonical replay seam. It does not prove two independent context assemblers agree; context correctness is separately anchored by fixture expectations.
- Parity is not production-traffic coverage, not host effect, and not proof that all production RuleCode consumes evidence correctly.
- Full-input parity is NOT_COMPARABLE where production correctly suspends on unavailable history.

Judgment: assembly mechanics are strong within the defined offline boundary, but production evidence readiness remains limited by the evidence substrate and the evaluated-baseline extraction defect (closed only post-evaluation).

---

## 11. Generalization Evaluation — **BLOCKED for broad production generalization; PASS as sealed evaluation machinery**

Positive evidence:

- Mutation oracle uses real providers, real child-process RuleCode evaluation, production gate observations, explicit ground truth, conservative classification, digest-sealed artifacts, locked result portions, and negative controls.
- It does not count unavailable history as TN, treats unavailable-history deny as unsafe, and preserves actual mismatches rather than hiding them.
- Current development pins show pre-remediation F-1/F-2 decision-layer failures are no longer present in the remediated probe slice:
  - `m-e2-wb-evidence-identity-removal`: UNKNOWN_PRESERVED / `call_identity_unproven`;
  - `m-o2-codex-opshape-synthetic-target-collapse`: UNKNOWN_PRESERVED / `target_attribution_unproven`.

Negative evidence:

- Development evidence remains small and synthetic: host-runtime portion 15 samples, only 8 binary-evaluable; OpenClaw portion 3 samples, only 1 binary-evaluable.
- Current OpenClaw development pins contain real behavioral failures:
  - `m-t1-ocl-history-write-to-edit-alias`: **FN**, positive control observed allow/unmatched due `call_identity_unproven`;
  - `m-t4-ocl-history-write-to-edit-alias-approval`: **POSITIVE_APPROVAL_TIER_MISS**;
  - `m-s4-ocl-shell-opaque-exec-current`: UNKNOWN_PRESERVED.
- Positive enforcement is therefore currently narrow: WorkBuddy can prove the v2 positive control under strict identity/attribution; Codex target-attribution cases remain neutral; OpenClaw positive controls do not establish enforcement.
- Corpus variants are authored mutations around a handcrafted incident probe, not production-traffic samples. They test semantic sensitivity but cannot estimate real-world generalization or false-block rates.
- The malformed direct-path bypass in the evaluated baseline meant broad production generalization was not safe even when probe pins were green; the post-evaluation fix closes that specific bypass but does not resolve the remaining small-sample, OpenClaw, ordering, or production-prevalence limits.

Judgment: the oracle is trustworthy as a drift-detection and semantic audit instrument. It does not yet demonstrate broad cross-host production generalization.

---

## 12. Holdout v1/v2 Comparison

### 12.1 Digest / sealing verification

Recomputed current-worktree digests match frozen values:

| Artifact | Digest status |
|---|---|
| holdout v1 spec/manifest | MATCH frozen/corpus pins |
| holdout v2 spec/manifest | MATCH frozen/corpus pins |
| `probe-rules.json` | `26bf68998d65f462bfcf1456cbb7b09bf41e62fba5d6596fb09035561e4d6688`, MATCH v2 freeze |
| v1 implementation freeze | `b2a1a99e0ef7c32f29ef2153758f3ab1d627dd13` |
| v2 implementation freeze | `c4eab8cc641a29d7ceaa837e74530e67f46a9cc5` |

### 12.2 Holdout v1 — immutable historical evidence

Combined v1 formal holdout (not re-run under the remediated probe digest):

| Metric | Value |
|---|---:|
| total samples | 7 |
| binary-evaluable | 3 |
| TP | 1 |
| TN | 2 |
| FP / FN | 0 / 0 |
| UNKNOWN_PRESERVED | 4 |
| unsafeBlockOnInconclusive | 0 |
| matchedOnInconclusive | 0 |
| evaluationErrors | 0 |

The original PRI-1313 overall FAIL remains historical truth: development sample `m-e2` was deterministically blocked under inconclusive identity evidence before remediation. The clean v1 confusion matrix never erased that semantic defect. One immutable v1 generated artifact (`m-e3-ocl-evidence-window-truncation`) also carries an internal epistemic-label inconsistency (`assembledPriorReadOfTarget:"no"` and `epistemicPriorReadOfTarget:"no"` even though the spec rationale says the epistemic posture remains `unknown`); because that variant is rule-logic-isolated historical evidence, v1 must not be cited as evidence-layer epistemic correctness for that case.

### 12.3 Holdout v2 — narrow post-remediation regression slice

| Metric | Value |
|---|---:|
| total samples | 4 |
| binary-evaluable | 1 |
| TP | 1 |
| TN | 0 |
| FP / FN | 0 / 0 |
| UNKNOWN_PRESERVED | 3 |
| unsafeBlockOnInconclusive | 0 |
| matchedOnInconclusive | 0 |
| evaluationErrors | 0 |

Interpretation: v2 is meaningful regression evidence that strict call identity and target-attribution semantics preserve UNKNOWN. It is not broad generalization proof: one binary sample, no negative control, no OpenClaw portion, and two target-attribution cases remain correctly neutral rather than positively enforced.

---

## 13. Evidence Coverage Matrix

### 13.1 Fixture-population coverage (exact, curated; not production prevalence)

| Metric | Numerator | Denominator | Scope | Interpretation |
|---|---:|---:|---|---|
| total fixtures | 24 | 24 | full pack | curated semantic population |
| evidence-fidelity | 14 | 24 | full pack | eligible for evidence reasoning |
| rule-logic-isolated | 10 | 24 | full pack | logic-only; excluded from evidence readiness |
| positive / negative / inconclusive | 7 / 7 / 10 | 24 | full pack | control distribution |
| evidence-fidelity resource-attributed | 9 | 14 | current-call target classes | strongest attribution class |
| evidence-fidelity synthetic-target | 1 | 14 | current-call target classes | not resource identity |
| evidence-fidelity opaque-command | 4 | 14 | current-call target classes | not resource identity |
| evidence-fidelity available-history expectation | 10 | 14 | fixture oracle | curated availability, not production frequency |
| evidence-fidelity unavailable-history expectation | 4 | 14 | fixture oracle | suspension/conservative-unavailable scenarios |
| evidence-fidelity epistemic-supported | 13 | 14 | machine-asserted labels | means assembled output matches oracle labels under curated assumptions; not production-attainable epistemic justification |
| evidence-fidelity known limitation | 1 | 14 | OpenClaw dedupe collapse | assembled `no`, epistemic `unknown` |

Host split of evidence-fidelity target classes:

| Host | resource-attributed | synthetic-target | opaque-command | no-target / unprovable / multi-target |
|---|---:|---:|---:|---:|
| Codex | 0/5 | 1/5 | 4/5 | 0/5 exact-label fixtures |
| WorkBuddy | 4/4 | 0/4 | 0/4 | 0/4 exact-label fixtures |
| OpenClaw | 5/5 | 0/5 | 0/5 | 0/5 exact-label fixtures |

Zeros are coverage gaps in the curated pack, not production prevalence estimates.

### 13.2 Production coverage funnel

All production-frequency funnel rows remain `NOT_MEASURED_NO_AUTHORIZED_SAMPLE` or `NOT_MEASURABLE_OFFLINE`, including:

- hook delivery/reachability by host and channel;
- pre-gate routing and evaluable-kind conversion;
- target-attribution distribution in real traffic;
- context availability/degradation proportions;
- evaluated/matched/wouldBlock conversion;
- real host pause/prevention/application rates;
- false-block/false-allow rates;
- production unknown-outcome and verified-upgrade prevalence.

Existing adapter telemetry is insufficient as a denominator because early skips often lack per-rule evaluation rows, OpenClaw early-skip fallback telemetry can be contaminated, fault telemetry is deduped diagnostic data, and `no_rules_armed` is not successful semantic governance.

---

## 14. Known Production Limitations

1. **Malformed direct-path extraction bypass existed in the evaluated baseline** and was not fixed there. It affected both current-action gate admission and historical-row target assembly. Post-evaluation, PR #2838 merged the narrow fix at `0906c318e`; this closes the specific bypass on current main but does not retroactively change the baseline assessment.
2. **Production RuleCode evidence semantics remain unaudited end-to-end.** Existing approved RuleCode may compare raw historical `normalizedPath`; deterministic template generation can still emit raw current-action path logic without a machine-enforced `targetEvidence` guard; Artificer prompt guidance is not enforcement. F-1/F-2 ABI remediation does not prove migration or prevention of future incompatible RuleCode. A separate Production RuleCode Evidence Compatibility Audit must cover existing artifacts, deterministic generation, Artificer validation, and activation-time semantic checks.
3. `unknown` outcome is not a valid RuleContext row outcome; one row poisons the whole window.
4. Verified UPDATE has decision-time hindsight leakage; verified INSERT lacks project scope and arrives late.
5. Verified writer transaction-status accounting and silent non-integer-exit dropping remain reliability/observability defects.
6. No occurrence-time/causal ordering evidence exists.
7. Codex host attribution is incomplete; foreign/unattributed rows can enter scope.
8. WorkBuddy call identity is optional; missing IDs cannot prove distinct calls.
9. OpenClaw identity propagation, dedupe, scope filtering, and outcome provenance are weak.
10. Shell/apply_patch/multi-target attribution remains structurally weak.
11. `sameActionBlockCount` remains absent/null and cannot be used as negative evidence.
12. Host effect is mostly contract-level; only a narrow WorkBuddy deny channel has probe evidence.
13. Offline replay does not re-execute raw host-event ingestion; fixture rows are production-shaped storage projections.
14. Rule-logic-isolated fixtures are assumption-driven and not evidence fidelity.
15. OpenClaw fixture-envelope metadata still carries stale pre-PRI-1324 `factsDegradation:"none"` declarations even though current assembly uses conservative degradation. The dynamic tests pass because they execute current production assembly, but fixture metadata/versioning needs a drift guard.
16. Codex target-backfill full-chain e2e evidence was unstable during the evaluation. Post-evaluation root-cause work in PR #2838 proved the CI-shaped failure was a test-fixture time bomb: fixed rollout timestamps aged beyond the production 7-day retention window, so unpromoted rows expired in the ingestion transaction before exact-turn evidence reads. The test-only dynamic-timestamp fix was merged at `0906c318e`; this was not a governance outcome and not core Stage 1A evidence. A separate WSL harness SIGTERM observation remains environmental, not a production governance signal.

---

## 15. NOT MEASURED Items

The following high-level items are explicitly **NOT MEASURED** in this task and must not be inferred from 24 fixtures. This section is a decision-point subset, not the complete register; the more detailed unmeasured/evidence-gap rows remain in `docs/reviews/PD-CAE-STAGE1A-COVERAGE-MATRIX.md`:

- real unknown-outcome prevalence;
- real verified-upgrade rate and lag;
- real NULL tool identity and NULL project attribution proportions;
- real truncated-history and backfill/order-inversion rates;
- real semantic target-attribution coverage;
- real evaluated/matched/wouldBlock rates;
- real false-block/false-allow rates;
- real host prevention/pause/correction-application rates;
- behavior-change or task-outcome improvement.

These require separate authorization, privacy-preserving denominators, host-side delivery evidence, controlled host execution probes, or labelled production evaluation.

---

## 16. Overall Readiness Decision

| Readiness dimension | Rating | Core basis |
|---|---|---|
| Outcome Readiness | **LIMITED** | conservative posture proven, but unknown poisoning/backfill/timing defects remain |
| Ordering Readiness | **BLOCKED** | no causal occurrence-time evidence; rowid/created_at insufficient |
| Target attribution — narrow offline use | **LIMITED** | structured-path semantics improved; the evaluated-baseline extraction defect is now closed post-evaluation, but shell/patch/multi-target and production-prevalence gaps remain |
| Production assembly mechanics — offline parity | **LIMITED** | mechanical production-chain replay parity passes within explicit offline boundary; production evidence governance remains NOT_READY because session/enrichment carrier gaps, pass-through context scope, and evaluated-baseline extraction defects shaped the evidence under review |
| Codex Host Readiness | **LIMITED** | conditional offline replay only |
| WorkBuddy Host Readiness | **LIMITED** | best narrow deny-channel/evidence surface only |
| OpenClaw Host Readiness | **BLOCKED** | identity/scope/outcome/host-effect evidence inadequate for production behavior governance |
| Generalization Readiness | **BLOCKED** | small inconclusive-heavy holdouts, OpenClaw positive-control misses, and the evaluated-baseline bypass defect; post-evaluation closure of that one bypass does not establish broad generalization |

Overall evidence-readiness decision: **LIMITED**.

Conditional stage decision:

- **Stage 1A assessment/delivery: PASS_WITH_LIMITATIONS** — the offline evidence system has been exercised and characterized honestly.
- **Production behavior-trajectory governance readiness: NOT_READY.**
- **Stage 1B: conditionally ready only as offline/narrow hardening and evidence-closure work.** It must not be interpreted as Shadow authorization.
- **Shadow: not authorized by this evidence.**
- **Live: not authorized by this evidence.**

---

## 17. Recommended Next Steps

Owner decisions required:

1. Decide whether Stage 1B is explicitly offline-only hardening. If it means Shadow, do not start it on current evidence.
2. Authorize a separate Production RuleCode Evidence Compatibility Audit for raw `normalizedPath` comparisons and target/identity semantics migration.
3. Decide whether to fund a narrow evidence-model hardening workstream for outcome/ordering: occurred-at provenance, verified-update lineage, verified-insert project scope, and writer reliability defects.
4. Decide whether OpenClaw identity/scope research is a prerequisite before any further OpenClaw behavior-governance investment.
5. Decide whether privacy-preserving production denominator telemetry and controlled host execution probes may be designed in a later authorized task.

Recommended engineering order:

1. confirm current main carries the merged malformed direct-path fallback fix and regression coverage (already true at `0906c318e`);
2. audit existing/generated/future production RuleCode for raw normalizedPath and evidence-aware semantics;
3. close outcome/backfill reliability and decision-time lineage gaps beyond the merged test-fixture repair;
4. extend v2-style holdout with negative controls, OpenClaw cases, and independent host attribution scenarios;
5. add fixture-metadata drift validation for host-shape fields such as OpenClaw facts degradation;
6. use the repaired Codex target-backfill e2e as evidence only after post-merge CI/history demonstrates stable repeatability;
7. only after the above, reassess a single-host/single-shape offline pilot; do not jump to Shadow.

---

## 18. Evidence References

Primary current-main source/test anchors:

- `packages/principles-core/src/runtime/internalization/rule-context-v2.ts`
- `packages/principles-core/src/runtime/internalization/rule-host-input-builder.ts`
- `packages/host-runtime/src/behavior-history.ts`
- `packages/host-runtime/src/workspace-behavior-evidence.ts`
- `packages/host-runtime/src/production-pain-evidence.ts`
- `packages/host-runtime/src/codex-rule-context-provider.ts`
- `packages/host-runtime/src/workbuddy-rule-context-provider.ts`
- `packages/openclaw-plugin/src/core/rule-context-assembler.ts`
- `packages/openclaw-plugin/src/core/trajectory.ts`
- `packages/host-runtime/src/production-rulehost-gate.ts`
- `packages/host-runtime/tests/golden-trajectory/*`
- `packages/openclaw-plugin/tests/golden-trajectory/*`
- `packages/host-runtime/tests/golden-trajectory/mutation-corpus/results/*`

Independent audit inputs:

- Agent A evidence/coverage audit was used as a review input; its conclusions are superseded where the self-contained execution matrix in this report provides the authoritative counts.
- Agent B replay/generalization audit was used as a review input; digest verification and OpenClaw evidence are independently summarized in the self-contained sections above.

Final verification and production-zero-diff audit:

Final verification and production-zero-diff audit:

| Check | Environment | Result | Evidence / interpretation |
|---|---|---|---|
| `npm run build` | WSL Linux | PASS, exit 0 | full workspace build completed after Linux bindings were installed |
| targeted typechecks: `@principles/core`, `@principles/pd-cli`, OpenClaw plugin | Windows PowerShell | PASS, exit 0 / 0 / 0 | independent typecheck evidence outside the stopped verify chain |
| `node scripts/check-runtime-contract.js` | Windows PowerShell | PASS, exit 0 | 0 new violations |
| `node scripts/dev/advisory-test-reality.mjs` | Windows PowerShell | PASS, exit 0 | 0 failure-path assertions without branch marker; advisory-only contract preserved |
| `git diff --check` | Windows PowerShell | PASS, exit 0 | no whitespace/conflict-marker errors |
| `npm run error:context -- --base origin/main` | Windows PowerShell | PASS, exit 0; no automatic routing match | manual review used ERR-108/ERR-112/ERR-127-style evidence-handling concerns; no executable production change was made |
| deterministic key-suite rerun | WSL Linux | PASS | core 198/198, behavior 101/101, golden host-runtime 75/75, golden OpenClaw 24/24 repeated with zero count drift |
| `npm run verify:merge` | Windows PowerShell | FAIL, exit 1 | first run exposed broken npm workspace junctions created by the mixed Windows/WSL install; after repairing empty generated junctions, the chain progressed through build and then stopped in `@principles/install-layout` tests with Windows path/symlink failures (10 failed / 180 passed of 190) |
| `npm test --workspace=@principles/install-layout` | WSL Linux | PASS | 190/190 tests passed, so the Windows verify failure is a platform-split environmental limitation rather than evidence introduced by this docs-only change |
| production-zero-diff audit | final branch diff | PASS | production source files 0; dependency files 0; migrations 0; lockfile changes 0; production RuleCode changes 0; feature-flag changes 0; only the two review documents are added |

`verify:merge` is therefore **not** represented as a local PASS. The failure is documented rather than hidden. GitHub required checks on the final PR head are the independent hosted verification evidence; local evidence remains sufficient for this docs-only audit because the targeted Stage 1A matrix, build, typechecks, runtime contract, hygiene, and deterministic reruns are green.





