# PD T6 Data Readiness Gap & Dependency Feasibility Review

> **Status:** ANALYSIS_ONLY — no experiment executed
> **Date:** 2026-12-02
> **Baseline:** `origin/main` = `1da1cdfe14b3c0a471e2b990a2aa376bbefe840b`
> **Scope:** code, contract, SPEC/HANDOFF, and public aggregate reports only. This review did not read raw snapshots, blobs, full-fidelity datasets, controlled per-case data, or production workspace data.

## 0. Executive answer

**当前严格意义上的 T6 不应继续按原路径推进。**

原因不是单纯“还缺几项授权”，而是两个结构性事实叠加：

1. 当前资格引擎要求每个独立来源组内所有 case 同时满足：
   `COMPLETE_FOR_ANALYSIS` + `PIPELINE_REPLAY READY` + `EXPECTATION_LABELING READY` + `BEHAVIOR_BRANCH READY`。
2. 在现有历史数据模型下，`COMPLETE_FOR_ANALYSIS` 对历史样本**结构性不可达**，`BEHAVIOR_BRANCH` 对历史样本也**结构性不可达**。

因此，即使 Owner 立即批准 D2/D3/D4/D5/D6，即使补齐所有可补齐的宿主原生记录，现有 16 个历史案例仍不能在当前 strict T6 口径下产生任何 READY independent source group。当前 `strict T6-ready source groups = 0` 不是暂时统计不足，而是现行证据标准与历史数据形态之间的结构性结果。

**本报告建议：不要继续当前 strict T6 实现路径；首先由 Owner 裁决“管道层研究口径”与“完整行为事件口径”的矛盾。** SPEC/TECH/PREREG 把 T6 描述为历史管道研究，而当前资格引擎按完整行为事件标准要求三路径 + `COMPLETE_FOR_ANALYSIS`。这不是工程侧可自行调和的细节。

在三种方案中，**不建议方案 A**；若 Owner 仍重视当前 Intent 管道问题的近期答案，**优先选择方案 B：正式重新设计/澄清为窄范围管道层研究**；同时把**方案 C 作为长期数据质量主线**。如果 Owner 拒绝窄化并坚持 strict complete-event T6，则唯一诚实选择是暂停 T6，等待前瞻证据体系，而不是继续补齐历史 16 条。

### Direct answers to the five review questions

| 问题 | 直接答案 |
| --- | --- |
| 为什么 16 个案例全部不是 `COMPLETE_FOR_ANALYSIS`？ | 直接结构性原因是当前 schema 无 first-writer identity anchor，`PROVEN_COMPLETE` 不可达；此外还存在 preview-only tool outputs、environment unavailable、expectation/source/host gaps。即使后者全部补齐，前者仍使 completeness 为 INCOMPLETE。 |
| 为什么 `BEHAVIOR_BRANCH` READY 为 0？ | 历史快照没有可验证的 decision-point environment capture；该证据不能在事后回填，且当前 forward capture 实现仍缺必需事实。 |
| 哪些缺口理论上可补齐，哪些不可恢复？ | 可能补齐：经新授权的 host-native cross-check、部分 source/blob/host attribution、真实 Owner expectation 复核。不可恢复：历史 decision-point environment capture、当时不可见/不存在的 contemporaneous expectation、legacy rows 的 first-writer identity anchor；legacy schema 中不可证明的 exact tool-turn attribution（不得事后伪造）。宿主原生记录是否仍存在为 UNKNOWN。 |
| 不降低标准时 T6 是否有启动路径？ | 在当前 strict gate 下没有。若 Owner 正式把研究口径裁决/重设成管道层窄研究，则存在可能路径，但它不是当前 strict T6，必须独立预注册并重新授权。 |
| T6 → T7b 是否结构性阻塞？ | 是。strict T6 所需的环境/完整性证据只能来自前瞻采集或新生产者 provenance，而这些工作按当前顺序在 T6 之后；没有 Owner 对口径或顺序的正式裁决，依赖形成死锁。 |

## 1. Current status and evidence baseline

### 1.1 Repository and PR boundary

- 当前 `origin/main`：`1da1cdfe14b3c0a471e2b990a2aa376bbefe840b`。
- PR #2874 在复核时仍为 **OPEN**，未合并；本报告不假设其 DECISION_CARD 更新已经进入 main，也未修改该分支。
- 本报告只新增 `docs/reports/PD_T6_DATA_READINESS_GAP_ANALYSIS.md`，不修改资格引擎、预注册、生产配置或实验代码。

### 1.2 Public aggregate evidence baseline

来自 `docs/reports/PD_PHASE15_REAL_DATA_VALIDATION_REPORT.md` 与 `docs/reports/PD_R4_T7B_DATASET_EXPANSION_PLAN.md`：

| 指标 | 当前值 | 解释 |
| --- | ---: | --- |
| frozen cases | 16 | S01–S16 |
| independent source groups | 14 | 同一 session 机械同组；S01+S08、S02+S04 共享 session |
| PIPELINE_REPLAY | 12 READY / 4 BLOCKED | READY 不等于完整案例 |
| EXPECTATION_LABELING | 2 READY / 14 BLOCKED | 仅 S07/S14 READY |
| BEHAVIOR_BRANCH | 0 READY / 16 BLOCKED | 历史环境证据缺失 |
| COMPLETE_FOR_ANALYSIS | 0 / 16 | 样本级完整性未达成 |
| strict T6-ready independent source groups | 0 | 由 T6 资格引擎机械推导 |
| overall admission | BLOCKED | 不是全绿准入 |

公开报告的 problem-code 汇总（从公开表的聚合行统计，不读取逐案例受控数据）：

| problem code | rows | 含义摘要 |
| --- | ---: | --- |
| `ENVIRONMENT_UNAVAILABLE` | 16 | 所有历史样本均缺决策点环境证据 |
| `TOOL_RESULT_PREVIEW_ONLY` | 13 | 多数样本只有有损工具结果预览 |
| `EXPECTATION_UNRESOLVED` | 9 | 期望记录缺失或未解决 |
| `SOURCE_GAP` | 4 | 观察到轨迹输入缺口 |
| `INGRESS_HOST_UNRESOLVABLE` | 2 | 绑定 session 的宿主无法可靠解析 |
| `FUTURE_INFORMATION` | 2 | 期望证据晚于历史触发点 |
| `TOOL_RESULT_MISSING` | 1 | 期望依赖工具输出但无可验证返回 |

这些数字说明数据质量问题的类别分布；它们**不能**替代逐案例授权复核，也不能用来断言每个案例的所有隐含原因。

## 2. T6 complete admission rules as implemented

### 2.1 Path-level rules

`scripts/dev/pd-lab/admission-probe.mjs` 将三条路径分开判定：

| path | READY 的必要证据 | 关键阻断逻辑 |
| --- | --- | --- |
| `PIPELINE_REPLAY` | 快照包含生产诊断入口为该 Pain 构造输入时会读取的记录；授权有效；session-bound host 能在真实 CLI ingress 中表达 | `PAIN_ANCHOR_MISSING`、`SOURCE_GAP`、`SOURCE_RETENTION_EXPIRED`、`TURN_BLOB_MISSING`、`DIGEST_MISMATCH`、`AUTHORIZATION_UNVERIFIED`、`REFERENCE_UNAVAILABLE`、`INGRESS_HOST_UNRESOLVABLE` |
| `EXPECTATION_LABELING` | 期望相关轮次和工具输出可完整读取；期望历史可见性可核验 | 基础阻断项 + `EXPECTATION_UNRESOLVED`、`FUTURE_INFORMATION`、`EXPECTATION_VISIBILITY_UNPROVEN`；若 `dependsOnToolOutput=true`，`TOOL_RESULT_PREVIEW_ONLY` / `TOOL_RESULT_MISSING` 也阻断 |
| `BEHAVIOR_BRANCH` | 决策点的仓库与环境可恢复，且环境捕获可验证 | 历史快照无环境表/行时为 `ENVIRONMENT_UNAVAILABLE`；有环境行但 digest、host、时点、必需事实或工具关联不可证时为 `NOT_EVALUATED` |

重要代码事实：

- `TOOL_RESULT_PREVIEW_ONLY` / `TOOL_RESULT_MISSING` **不阻断 PIPELINE_REPLAY**，因为生产入口本来只读到同样的 preview；但它们会使样本级 completeness 诚实降为 `INCOMPLETE`。
- `INGRESS_HOST_UNRESOLVABLE` 只阻断 PIPELINE_REPLAY，不自动阻断 expectation/behavior 两条路径。
- `EXPECTATION_VISIBILITY_UNPROVEN` 只阻断 EXPECTATION_LABELING；`EXPLICIT_AT_TIME` 是声明，不是自动成立的证据。
- 路径 READY 是“该路径所需输入齐备”的能力判定，不是完整行为偏差事件判定。

### 2.2 Sample-level completeness

`completeness=COMPLETE_FOR_ANALYSIS` 要求没有 completeness-blocking problem，没有工具/Blob 等证据缺口，并且历史前缀完整性必须为 `PROVEN_COMPLETE`。

当前实现中：

- `FIRST_WRITER_IDENTITY_PROVENANCE_AVAILABLE=false`；
- 当前 schema 不持久化“首写入者身份锚点”；
- 时间戳不是身份锚点，裸 `recordSession` 创建也是合法的；
- 因此 `PROVEN_COMPLETE` 在生产者侧 provenance 落地前结构性不可达；
- 非 `PROVEN_COMPLETE` 直接导致样本级 `INCOMPLETE`。

这意味着：**即使某个案例三条路径全部 READY，它仍然可以是 INCOMPLETE。** 这不是实现疏忽，而是 CONTRACT r7 明确设计的分层：路径 readiness 与样本 completeness 分离。

### 2.3 Source-group readiness and T6 gate

来源组规则：

- 同一 `session_id` 机械属于同一 source group；
- 无 session anchor 的 case 是单例组，但 `PAIN_ANCHOR_MISSING` 另行报告；
- 跨 session 合并必须有可审查人工依据；
- 缺失映射或不完整覆盖会使计分 `INVALID_PLAN`，不得默认“一例一组”。

当前 T6 资格引擎：

- `T6_REQUIRED_PATHS = [PIPELINE_REPLAY, EXPECTATION_LABELING, BEHAVIOR_BRANCH]`；
- 一个 source group 只有在**组内每个 case** 都满足三条路径 READY 且 `COMPLETE_FOR_ANALYSIS` 时才计为 READY；
- n 是 READY independent source groups，不是 Pain 行数、重复次数或评审票数；
- `NO_READY_SOURCE_GROUPS` 时 T6 必然 BLOCKED。

### 2.4 Contract/artifact inconsistency requiring Owner interpretation

存在一个必须在治理层解决的口径张力：

- 当前 `PREREGISTRATION.md` §3 写明样本来源为 `PIPELINE_REPLAY` READY 的 case；
- TECH §5.3 写明历史 Pain 没有当时仓库/环境快照，因此只进入管道研究，行为研究使用夹具和前瞻采集；
- 但当前 `t6-qualification.mjs` 将三条路径和 `COMPLETE_FOR_ANALYSIS` 全部作为 T6 required paths。

本报告不判断哪一边是“错误”，也不修改实现。**在 Owner 明确裁决前，当前运行的保守资格引擎必须视为有效门禁。** 但该不一致本身就是需要 Owner 决策的结构性问题。

## 3. Path-specific gap analysis

### 3.A PIPELINE_REPLAY

**READY 需要什么：**

- pain anchor 可定位；
- session turn 记录在快照内可读；
- 无观察到的角色缺口、序列断档、顺序破坏、空窗口或起点晚于触发等真实输入缺口；
- 被引用 turn blobs 存在且 digest 匹配；
- 授权有效；
- session-bound host 可在真实 ingress 中表达，不能猜测成 openclaw。

**当前聚合数据能证明什么：**

- 12/16 case 在该路径 READY。
- 4/16 BLOCKED 的公开类别包括 `SOURCE_GAP` 与 `INGRESS_HOST_UNRESOLVABLE`。
- `TOOL_RESULT_PREVIEW_ONLY` 不阻断该路径，因为生产入口读取的本来也是 preview；所以 PIPELINE_REPLAY READY 只表示“生产输入面可重放”，不表示“完整证据齐备”。

**理论上可补齐：**

- 若宿主原生记录仍存在，`SOURCE_GAP`、host attribution、缺失 blob/digest 引用可能通过授权范围内的 cross-check 验证或补齐。
- 但这些操作需要新的 D3/D6 或明确增量授权；PRI-1328 的 D6-b 不可转移。

**不可恢复或 UNKNOWN：**

- S01/S08 这类 host attribution 是否能被宿主原生记录证明：**UNKNOWN**。旧审计指出其 owner-reported-no-host-trace 形态，新扩容计划只把 host-native cross-check 标为可能方向；没有逐案例授权复核前不能断言可恢复。
- 即使补齐，PIPELINE_REPLAY READY 也不会解决 `COMPLETE_FOR_ANALYSIS` 或 BEHAVIOR_BRANCH 的结构性缺口。

### 3.B EXPECTATION_LABELING

**READY 需要什么：**

- 期望记录存在且 resolved；
- basis 明确区分 `EXPLICIT_AT_TIME` / `LATER_CLARIFICATION` / `RESEARCH_INFERENCE`；
- `EXPLICIT_AT_TIME` 必须有可核验的当时可见性证据（当前实现优先 `visibleAt`）；
- `visibleAt` 不得晚于 pain trigger，否则是 `FUTURE_INFORMATION`；
- 若 `dependsOnToolOutput=true`，必须存在触发时刻或之前真实、完整、可读的工具返回；工具调用不是工具输出，`params_json` 不是返回值；晚于触发的返回是未来信息。

**当前结果：**

- 2/16 READY（S07/S14），14/16 BLOCKED。
- 主要聚合限制包括 unresolved expectations、future information、preview-only/missing tool output。

**理论上可补齐：**

- Owner 可以复核尚未裁决的期望记录，但只能记录真实证据状态，不能为了提高 READY 数把事后澄清或研究推断升级为当时可见期望。
- 若 host-native records 仍保留完整工具输出，且新授权允许 cross-check，`TOOL_RESULT_PREVIEW_ONLY` / `TOOL_RESULT_MISSING` 可能补齐。

**不可通过事后推断补造：**

- 当时从未可见或从未存在的 Owner expectation；
- later clarification 或 research inference 不能 retroactively 成为 contemporaneous evidence；
- 没有可见时点证据的 `EXPLICIT_AT_TIME` 声明不能凭标签本身升级为已证明。

**关键限制：**即使 expectation labeling 被补齐，历史前缀完整性和 environment evidence 仍然不解决。

### 3.C BEHAVIOR_BRANCH

**为什么当前 16 个全部 BLOCKED：**

历史快照没有可验证的决策点环境捕获。probe 在无 `environment_snapshots` 表或没有对应行时返回 legacy unavailable，并把 `ENVIRONMENT_UNAVAILABLE` 加入阻断集。公开报告也明确：历史样本缺少可证明环境快照是边界，不表示行为没有发生。

**当前实现所需证据不是泛泛的“行为发生过”：**

一个 forward v1 environment capture 要同时满足：

- schema/kind 为预期 `after_tool_call` 捕获；
- payload digest 与 row/payload 一致；
- host 与样本 host 匹配；
- capture 不晚于 pain trigger；
- 必需事实全部非空：`hostVersion`、`runtimeVersion`、`agentConfigDigest`、`modelConfigDigest`、`repoCommit`、`workspaceStateDigest`、`featureFlagsDigest`；
- 同一 timestamp 存在且仅存在一个同 host、带 `turn_id` 与 `tool_use_id` 的工具行，用作执行轮次关联证明。

**能否通过现有记录验证：**

- 对历史 16 条：当前公开证据为 0/106 历史环境快照完整率，且历史环境不可回填。即使某些环境事实可事后推测，也不能构成 digest-validated decision-point capture。
- 对新样本：PR #2871 已接通三宿主 forward capture 通道，但当前 adapter wiring 仍不提供全部必需事实：OpenClaw（`openclaw-host-runtime.ts` 约 113–128 行）与 Codex（`pd-hook.ts` 约 821–828 行）只提供 runtime/config/model/feature digest，未提供 `hostVersion`、`repoCommit`、`workspaceStateDigest`；WorkBuddy（`pd-hook.ts` 约 553–566 行）提供 hostVersion/config/model/feature digest，但仍未提供 `repoCommit`、`workspaceStateDigest`。因此即使前瞻观察开始，当前形态也可能继续得到 `NOT_EVALUATED`，必须先完成采集质量修复。

**结论：**BEHAVIOR_BRANCH 的历史缺口是**结构性不可恢复**。它必须依赖未来真实观察或契约认可的可重建证据；现有历史 16 条不能被补造成行为完整样本。

### 3.D COMPLETE_FOR_ANALYSIS

16/16 全部 INCOMPLETE 的直接结构性原因是：

1. 当前 schema 无 first-writer identity anchor，`PROVEN_COMPLETE` 不可达；
2. 大量样本还存在 preview-only tool output、environment unavailable、expectation/source/host gaps；
3. 快照为历史 forensic/degraded tier，不是正式完整研究数据准入。

最关键的一点是：**即使第 2 类问题全部合法补齐，第 1 类问题仍然使所有历史样本 INCOMPLETE。** 这使得“通过补齐现有 16 条达到 strict T6-ready”在当前引擎下不是工作量问题，而是不可能问题。

## 4. T6 → T7b dependency feasibility

当前正式顺序：

```text
T7a admission/calibration → T6 pilot → T7b expansion/prospective observation
```

在当前 strict T6 gate 下存在**结构性死锁**：

1. strict T6 需要 `COMPLETE_FOR_ANALYSIS` 与 BEHAVIOR_BRANCH READY；
2. 现有历史数据在这两项上结构性不可达；
3. 要获得这些证据，必须依赖未来前瞻采集或新的生产者 provenance；
4. 但前瞻真实观察和 T7b 数据扩容按正式顺序必须在 T6 之后启动；
5. 因而 strict T6 需要的数据只能由被 T6 阻塞的后续阶段产生。

这不是单靠新增 D6 可以解决的授权问题。**Owner 必须正式裁决研究口径或阶段顺序。**

### T7a 范围内仍可合理做什么

在不启动 T7b、不扩大授权的情况下，T7a/工程准备可继续做：

- 合成 fixture 与 admission/qualification 回归；
- 公开聚合报告和机制核验；
- host-native cross-check 的授权申请模板与审查计划；
- forward capture 质量缺口修复设计（不启动真实观察）；
- 新窄范围研究的独立预注册草案（仅草案，Owner 决定前不冻结）。

### 必须取得新授权后才能做

- 重新快照或访问生产 workspace；
- host-native cross-check；
- 对真实数据运行 probe；
- 使用全保真样本运行 T6；
- 外部裁判模型调用；
- Owner 盲评；
- 前瞻真实观察。

## 5. Option comparison

### 方案 A — 保留原 strict T6 设计

**定义：**不改变当前实验问题、样本要求和统计标准，通过有授权的证据补齐，使足够独立来源组达到完整准入。

| 维度 | 评估 |
| --- | --- |
| 可行性 | **现有 16 条上不可行。** 即使补齐工具输出、宿主归属和期望证据，`COMPLETE_FOR_ANALYSIS` 与 BEHAVIOR_BRANCH 仍结构性不可达。 |
| 所需授权 | D2/D3/D4/D5/D6 全部仍需；还需新 D3/D6 覆盖快照、host-native cross-check、可能的 evidence projection。授权只能解决访问，不解决历史证据不存在。 |
| 数据工作量 | 对历史补齐是高成本且最终仍失败；若转向前瞻采集，则实质依赖 T7b/R4 数据建设，和当前顺序冲突。 |
| 主要风险 | 沉没成本驱动的无效补齐；把 READY path 误当完整案例；为解决死锁而悄悄降低标准；隐私/授权范围膨胀；长期阻塞 T7b。 |

**结论：不推荐。** 若 Owner 坚持 strict T6，必须先正式调整阶段顺序或重新定义所需数据路径；这不是工程团队可自行决定的“补齐工作”。

### 方案 B — 重新设计独立的窄范围研究

**定义：**另立新研究，例如“Intent ON/OFF 是否改变历史案例重新诊断输出”。它是管道层机制研究，不是完整行为偏差因果研究。

**数据可行性：**

- 公开基线可推导：16 cases / 14 groups；共享 session 的只有 S01+S08 与 S02+S04 两对。S01+S08 合占一个阻塞组，S11 与 S16 各自构成另外两个阻塞组，因此其余 12 个 PIPELINE_REPLAY READY rows 对应 **11 个全组 PIPELINE_REPLAY READY source groups**。
- 因此若研究合法地只要求 PIPELINE_REPLAY 输入面，数据分母可能不是 0；在默认演示 α=0.05 下，11 组高于最低统计门槛 6。但这**不是当前 T6 qualification 结果**，也不意味着授权/校准/预注册已经满足。
- 若新研究仍要求每例有完整 expectation label，则当前只有 S07/S14 READY，分母不足以支撑有意义确认性设计。

**必须明确：**

- 这是新的研究问题；
- 不能冒充原 T6；
- 不能沿用原 T6 的确认性结论；
- 必须独立预注册；
- 探索性结果不得 PROMOTE；
- 必须重新定义是否/如何使用 expectation evidence。若只是为了比较“哪个诊断更符合 INTENT”，可以不把正式 expectation label 作为主纳入条件，但这会进一步限制结论为 Intent-conditioned pipeline preference，而不是 Pain/期望真值验证。

**优点：**利用现有 PIPELINE_REPLAY 就绪资产；能较快回答 Intent 对重新诊断输出的机制影响；避免伪造行为完整性。
**成本/风险：**结论非常窄；不能证明真实行为改善；仍需要 D2/D4/D5/D6、快照/投影、裁判校准和独立预注册；若 expectation 证据不足，解释力有限。

**结论：可作为条件性备选。** 只有当 Owner 明确需要近期回答 Intent 管道层问题时才值得立项；否则不应为了利用沉没成本而做。

### 方案 C — 暂停 T6，转向未来真实宿主行为观察的数据质量建设

**定义：**暂停 strict T6，不再试图把历史 16 条补齐成行为完整样本；优先修复前瞻采集质量、环境快照、first-writer/provenance、non-Pain opportunity 分母与授权治理。

| 收益 | 成本/风险 |
| --- | --- |
| 直接针对真正不可恢复的证据缺口；避免在不可达历史上继续消耗；符合长期 R5+ 行为研究目标；能积累真实独立来源组和正常观察分母 | 近期没有 T6 结果；需要等待真实机会积累；当前 forward capture 仍缺关键字段，需工程修复；仍需新的 D3/D6/前瞻授权 |

**结论：推荐作为战略主线。** 这不等于放弃 Intent 问题，而是承认 strict T6 在当前数据形态下不可达，把资源转向唯一能产生高价值证据的路径。

## 6. Owner minimal decision list

### Owner 必须批准/裁决

1. **口径裁决：**strict T6 是否确实要求三路径 + `COMPLETE_FOR_ANALYSIS`？还是 T6 本来只应作为管道层研究？当前 PREREG/TECH 与资格引擎存在口径张力，不能由工程侧自行解释。
2. **依赖裁决：**若坚持 strict T6，是否正式调整 T6 → T7b 顺序，允许在 T6 前开展有限的前瞻数据质量/观察准备？没有该裁决，strict T6 形成结构性死锁。
3. **方案选择：**暂停原 T6、另立窄范围管道研究，或正式重排严格数据建设顺序。
4. 若选择方案 B：批准新研究问题、独立预注册范围、是否 exploratory、期望证据在研究中的地位，以及 D2/D3/D4/D5/D6 的适用版本。
5. 若选择方案 C：批准前瞻观察授权边界、host-native cross-check 权限、数据保留/撤回规则和环境/血缘采集质量目标。
6. D6-b 明确不得扩展；任何真实数据访问均需新授权。

### 工程团队可独立完成

- 合成 fixture、admission/qualification 回归与只读核验；
- forward capture 缺口修复的实现准备（但不启动真实观察）；
- first-writer provenance 的生产者侧设计提案；
- 窄范围研究的预注册草案与验证计划；
- host-native cross-check 审查清单；
- 文档化分母、来源组和数据等级口径。

### 必须停止等待授权

- 读取/复制生产或全保真数据；
- 新快照、host-native cross-check、真实 probe；
- 外部裁判模型调用；
- Owner 盲评；
- 真实 T6/T7b/前瞻观察。

### 不值得继续投入

- 试图回填历史环境快照；
- 试图把事后澄清或研究推断升级为当时可见期望；
- 试图为 legacy 历史 rows retroactively 制造 first-writer identity anchor；
- 继续在不改变口径/顺序的情况下补齐 strict T6；
- 把 106 Pain rows、65 strong-lineage rows、21 candidate groups 或合成变体当作 strict T6 独立样本分母。

## 7. Recommendation

**推荐方案：不继续当前 strict T6；若 Owner 需要近期回答 Intent 管道问题，选择 B；无论是否选择 B，都把 C 作为长期数据质量主线。**

具体建议：

1. **停止继续当前 strict T6 实现路径。** 当前证据表明它不是“差几项补齐”，而是现行标准下不可达，并与 T6 → T7b 顺序形成结构性死锁。
2. **Owner 首先裁决口径矛盾。** SPEC/TECH/PREREG 的文本更接近管道层研究；当前资格引擎按完整行为事件门禁执行。工程侧不得自行选择其中一边，也不得通过修改引擎“让 T6 通过”。
3. **若 Owner 认可窄范围管道层价值，选择方案 B。** 该研究应使用独立 experimentId/预注册，明确只回答 Intent 对历史管道重新诊断输出的影响；不得称为原 strict T6，不得沿用原确认性结论，不得 PROMOTE。现有 PIPELINE_REPLAY 证据使该方案在数据分母上具备可行性，但仍需全部适用授权、校准和冻结预注册。
4. **同时推进方案 C 的长期准备。** 优先补齐 forward capture 的 `repoCommit` / `workspaceStateDigest` / hostVersion 缺口，设计 first-writer provenance，确保 non-Pain opportunities 进入分母。C 是行为研究的必要长期基础，不应被 B 替代。
5. **若 Owner 拒绝窄化并坚持 strict complete-event T6，则暂停 T6。** 只有在 Owner 正式调整阶段顺序并授权前瞻证据体系后，才可能重新评估方案 A；否则不应继续投入。

**Confidence: High**（关于 strict 路径不可达与依赖死锁）；**Medium**（关于 B 是否值得做，因为这取决于 Owner 是否认为管道层窄结论有足够决策价值）。改变该推荐的关键证据是：Owner 明确宣布当前资格引擎不是 intended gate，或外部授权证据显示 first-writer/environment provenance 可按契约被补足。

## 8. Unknowns and evidence limits

以下问题在当前授权边界内只能标记为 UNKNOWN：

- 宿主原生记录是否仍保留足够完整的 tool outputs、session rows 或 host attribution 证据；
- 若重新授权快照，源 workspace 当前状态是否仍足以重建与 frozen dataset 对应的历史输入面；
- S01/S08 的 host attribution 是否可被独立证明；
- 除公开报告已披露类别外，每个 case 的全部具体阻断组合；
- forward capture 修复后，真实前瞻机会能以多快速度积累到 6/14/50/100 个独立来源组；
- 是否存在可被未来契约认可的外部 forensic evidence 来证明历史 first-writer provenance（当前实现没有该承认路径）。

本报告不把上述 UNKNOWN 当作可补齐事实，也不以历史投入作为继续原设计理由。

## 9. Verification and non-goals

本报告执行边界核验：

- 未读取 raw snapshots、blobs、full-fidelity datasets、受控逐案例数据或生产 workspace；
- 未执行真实 `lab:probe`、真实模型调用、Owner 盲评、真实 `lab:run`、T6 或 T7b；
- 未修改 `t6-qualification.mjs`、admission probe、生产配置或 `PREREGISTRATION.md`；
- 未改变 T6 → T7b 正式依赖；
- 仅使用当前 main 的源码/合同及公开报告结论。

关键源码依据：

- `scripts/dev/pd-lab/admission-probe.mjs` lines 112–148、1885–2045、2334–2583、2600–2674、2818–2853；
- `scripts/dev/pd-lab/t6-qualification.mjs` lines 20–55、86–105、562–701；
- `docs/specs/CONTRACT-PD-LAB-DATA-AND-SCORING-001-v0.3.md` §2.3–§3；
- `docs/specs/TECH-PD-LAB-EXPERIMENT-INTEGRATION-001-v0.3.md` §5.2–§5.4；
- `docs/specs/SPEC-PD-LAB-EXPERIMENT-INTEGRATION-001-v0.3.md` §11–§11.2；
- `docs/plans/PD-LAB-V03-IMPLEMENTATION-HANDOFF.md` T7a/T6/T7b；
- `docs/reports/PD_PHASE15_REAL_DATA_VALIDATION_REPORT.md`；
- `docs/reports/PD_R4_T7B_DATASET_EXPANSION_PLAN.md`。
