# PD 持续可验证数据集生产与 PD-Lab 消费闭环

**SPEC-PD-LAB-CONTINUOUS-DATASET-001 · v0.2 · 2026-12-29 · 评审修订稿（替代 v0.1）**

> **授权与范围声明**：本文档仅定义技术规格与实施计划，**不代表任何真实数据采集、真实快照、真实模型调用或数据外发已获批准**。所有运行边界服从 §7 与 [PD-Lab 使用指南](../process/PD-LAB-USAGE.md)（D2–D6 逐轮授权门禁）。本规格对照远端 `main` 基线 `48532d4b7f` 核实源码事实（撰写工作树 `6b16e2d1fd` 较旧，实施必须基于届时主线）。

## 0. 术语与核心闭环速查

单 Owner 本机上的核心链路为：**宿主交互（`Pre → gate → Post → Stop`）→ 原始轨迹落库 → 纠正/异常触发 `Pain` → 晋升为 `canonical Pain` → `Pipeline` 诊断并产出候选原则 → 经 Owner 审批激活生效 → `PD-Lab` 离线隔离消费冻结数据并做双臂对比**。

| 术语 / 标识 | 本文定义与权威来源 |
| --- | --- |
| `PD` / `PD-Lab` | `PD`（Principles Disciple）是本机治理运行时；`PD-Lab` 是仓库内的离线实验与统计工具链（[PD-Lab 使用指南](../process/PD-LAB-USAGE.md)）。二者严格分层，不互相混包 |
| `Pipeline` | `Pain` 受理后依次执行诊断（Diagnostician）、方案/原则候选生成（Dreamer/Philosopher/Scribe）与校验的后台链 |
| `Pain` / `canonical Pain` | `Pain` 是检测到的问题或纠正信号；经去重、归属校验并完成晋升后形成唯一 `canonical Pain`（`.state/trajectory.db` `pain_events`） |
| `Pre / gate / Post / Stop` | 一次宿主工具或对话交互的四个钩子时点：`Pre`（调用前捕获）→ `gate`（规则门禁判定）→ `Post`（执行结果回传）→ `Stop`（回合结束候选） |
| `t0–t4` | 五个证据截止时点：`t0` 原决策前、`t1` 原行动与结果、`t2` 纠正或触发受理、`t3` 事后补充解释或历史诊断答案、`t4` 原则生效后的独立后续机会（见 [CONTRACT §2](CONTRACT-PD-LAB-DATA-AND-SCORING-001-v0.3.md)） |
| `用途 A / B / C` | 本机数据集三类用途：`用途 A`（Pipeline 诊断与产物回放）、`用途 B`（行为边界判断）、`用途 C`（原则生效后效果评估）。**与实验对比中的 `基线臂 A / 候选臂 B` 严格区分** |
| `PIPELINE_REPLAY` / `EXPECTATION_LABELING` / `BEHAVIOR_BRANCH` | `PD-Lab` 准入探针（`lab:probe`）评估的三条实验路径：Pipeline 诊断回放、期望标注、决策点行为分叉（见 [CONTRACT §2.4](CONTRACT-PD-LAB-DATA-AND-SCORING-001-v0.3.md)） |
| `COMPLETE_FOR_ANALYSIS` | 单个案例满足分析完整性要求的状态标记（无关键轨迹/时点缺口，见 [CONTRACT §2](CONTRACT-PD-LAB-DATA-AND-SCORING-001-v0.3.md)） |
| `PD-Lab T6 研究资格` | `lab:qualify`（`t6-qualification.mjs`）输出的三态实验资格结论：`CONFIRMATORY_READY` / `EXPLORATORY_ONLY` / `BLOCKED`。本规格实施切片编号统一改为 **`S0–S5`**，避免与 `T6` 重名 |
| `D2–D6` / `INTENT` / 签名溯源 | `PD-Lab` 逐轮人工授权门：`D2` 模型与预算、`D3` 真实快照、`D4` 真实 `INTENT`（注入实验工作区的意图文件）、`D5` Owner 盲评、`D6` 全保真数据使用。授权记录须带可核验签发溯源，不得伪造或跨轮次复用（见 [PD-Lab 使用指南 §5](../process/PD-LAB-USAGE.md)） |
| `PENDING_REVIEW` 与零人工审批边界 | 日常本地留证、事件切片与 `用途 A` 确定性结构复算**不需要逐事件人工审批**；`PENDING_REVIEW` 仅适用于进入正式研究的参考卡/跨会话人工复核流程 |
| `generation` / `旧 E1` | `generation` 指授权文件或实验计划的唯一摘要代次（`generationDigest`）；`旧 E1` 指历史有界前向观察试点授权，与实验编号 `E01` 无关 |
| `Ledger` vs `event-ledger` | `Ledger`（Principle Tree Ledger）是生产原则状态文件 `.state/principle_training_state.json`；`event-ledger` 是 `PD-Lab` 派生的数据集事件账本产物 |

---

## 1. 问题陈述与现状基线

### 1.1 核心断链问题

当前 `PD` 已在单 Owner 本机积累了大量 OpenClaw 交互与 61 条历史 `Pain`（含 4 条因证据引用未绑定 `evidence_ref_unbound` 失败的诊断任务），但从生产记录到 `PD-Lab` 真实消费的闭环在五个环节断裂：

1. **已确认合格研究样本为 0**：CORE-10 计划 100 个槽位，已落盘 24 个目录中 17 个无回执、6 个缺字段、1 个仅属工程验收；4,330 个观察机会的行为评估态全部为 `UNEVALUATED`。
2. **准入路径死锁**：当前 `PD-Lab T6` 资格门禁强制要求三路全部 `READY`，但历史案例与日常 dirty 工作区缺乏 `BEHAVIOR_BRANCH` 环境快照，导致仅需 `PIPELINE_REPLAY` 的诊断引用改进无法进入真实复算。
3. **保留期冲突与整库复制瓶颈**：部分宿主原表保留期短于一周（WorkBuddy 不足 4 天），而按高频整库复制 `.state/trajectory.db` + `.pd/state.db` 做同期冻结会迅速撞破本地磁盘预算并在 Windows 下触发 Hook 超时。
4. **工具链与持久化事实漂移**：现有 `historical-lineage-audit.mjs` 仍校验旧版环境快照 schema；生产跨包出口未暴露机会关联/关闭函数；`.pd/state.db` 并不包含 `Ledger` 表；旧版 `lab:eval`/`lab:summary` 不兼容 `jp-pd-lab@1` 协议裁判链。
5. **非 OpenClaw 宿主暂无自然信号**：Codex 与 WorkBuddy 当前自然 `Pain` 均为 0，且受 `CONTRACT §2.4 r8` 约束在 `PIPELINE_REPLAY` 路径为 `BLOCKED`。

### 1.2 复现基线截面

截面采集于本机 PD 2.14.8（`788c4b5631`），时间 `2026-12-28 08:12:34 +08:00`。源码事实对照远端 `main` `48532d4b7f` 核实（注：同日撰写的前置 Console SPEC v0.2 基线为 `12ae426b24`，本文所有脚本与接口路径以 `48532d4b7f` 为准）。下表数字仅用于复现现状，禁止写成代码常量。

| 宿主 | 工具调用 | 观察机会 / 精确关联 | Pain | 已知损失 |
| --- | ---: | ---: | ---: | --- |
| OpenClaw | 17,554 | 3,848 / 0 | 61 | 历史 Pre 身份不可证；旧试点于 12 月 19 日到期 |
| Codex | 256 | 237 / 233 | 0 | 近期 191 条缺宿主版本；适配器将 `0.180.0-alpha.5.1` 判为未验证 |
| WorkBuddy | 2,398 | 245 / 245 | 0 | 仅一个前向会话，缺工作区摘要，旧试点已到期 |

- **机会两维状态说明**：4,330 个机会的**评估态**（`behavior_classification`）全部为 `UNEVALUATED`，其中 414 个的**关闭态**（`close_state`）为 `INDETERMINATE`。观察到 `Stop` 不证明 `Pain` 已结算；零 `Pain` 既不能证明漏采，也不能证明行为合规。
- **OpenClaw 历史线索**：61 条 `Pain` 来自 13 个会话（前两个会话占 44 条）；59 条具备 `user_turns`、`assistant_turns`、`tool_calls` 三类前置记录，完整性与独立来源组数待 `S2` 核实。关联诊断任务 53 成功、8 失败（4 个 `evidence_ref_unbound`、3 个限流、1 个执行错误）。
- **CORE-10 现状**：100 个计划槽位（每个槽位对应一次独立冻结目录与 `receipt.json` 回执），24 个目录中 17 个无回执、6 个缺字段、1 个仅工程验收，确认合格研究样本为 0。目录数、回执数、可研究事件必须分列统计。
- **效果表基线**：OpenClaw 有 12,406 条 `delivery`、55 条 `application`、4 条 `behavior_episode`、4 条 `effect`（`intervention_evidence_records.record_kind` 枚举值为 `'effect'`）。因缺乏独立暴露分母、未对齐激活基线与未排除同任务重复触发，不得据此计算有效率。

### 1.3 源码核验确认的既有断点（`48532d4b7f`）

以下 5 处断点已在 `48532d4b7f` 源码中直接核实，为本规格必须修复的真实技术债：

1. **Principle Tree Ledger 不在 `.pd/state.db`**：`packages/principles-core/src/runtime/store/sqlite-connection.ts`（schema `004`）无 `Ledger` 表，审批与激活存储在 `approvals`、`activations`、`activation_decisions`、`activation_control_states`、`activation_evidence_snapshots` 等表；原则账本实际为独立 JSON 文件 `.state/principle_training_state.json`（`storage-paths.ts` `PD_FILES.PRINCIPLE_TRAINING_STATE`）。仅拍双库会遗漏 `t0` 原则账本。
2. **机会关联与关闭函数未跨包暴露且校验漏检**：`packages/principles-core/src/runtime/forward-evidence-public.ts` 未导出 `linkPainToOpportunity` 与 `closeObservationOpportunity`；`forward-evidence.ts:524-537` 的 `linkPainToOpportunity` 仅在 `painReference` 匹配 `/^pain_events:(\d+)$/` 时查库，传入 `canonical_pain_id` 会直接跳过存在性与归属校验；`pain_events` 表无 `turn_id`/`tool_use_id` 列；`observeForwardTurnClose`（`forward-observation.ts:287`）未支持 `openclaw`。
3. **审计脚本环境快照版本漂移**：`packages/host-runtime/src/forward-observation.ts:176` 已写入 `captureSchemaVersion: 'pd-environment-snapshot.v2'`，但 `scripts/dev/pd-lab/historical-lineage-audit.mjs:23` 仍硬编码 `ENVIRONMENT_CAPTURE_SCHEMA = 'pd-environment-snapshot.v1'`。
4. **旧版评分器与 `jp-pd-lab@1` 断裂**：`lab:eval`（`experiment/prompt-v2/scripts/ab/ab-eval.mjs`）与 `lab:summary`（`ab-blind-summary.mjs`）属于旧版百分制评分链，无法产出 `pd-lab-judge-protocol-bundle.v1`，不可接入 `lab:judge-validate` 与 `lab:card`；仓库仅有纯函数模块 `scripts/dev/pd-lab/judge-protocol.mjs`，尚无协议裁判 bundle 组装 CLI。
5. **`TrajectoryTurnReader` 无界读取风险**：`CONTRACT §2.4 r7`（PRI-350）指出生产 `TrajectoryTurnReader` 读取会话全部轮次，在延迟装配窗口下存在 `t2` 之后用户消息混入诊断上下文的未来泄漏风险。

---

## 2. 目标、非目标与前置消费边界

### 2.1 v0.2 核心目标

以最小变更在单 Owner 本机上打通 **OpenClaw 先行**的「生产轻量留证 → 事件级逻辑切片 → `PD-Lab` CLI 真实消费 → 历史 4 条 `evidence_ref_unbound` 确定性复算」闭环：

1. **先让已有 61 条历史线索可用**：升级 `lab:lineage-audit` 兼容 `v2` 环境快照，完成 61 条历史线索逐条对账、8 条失败分类与首份 `用途 A` 冻结切片构建。
2. **补齐不可事后重建的最小生产留证**：在现有 `.pd/state.db` `runs` 表就地补齐诊断尝试缺失字段并固化 `triggerBoundaryAnchor` 截断未来轮次；开放并修复 `linkPainToOpportunity` / `closeObservationOpportunity` 跨包契约。
3. **用事件级逻辑切片解耦原表保留期**：在显式 `D6` 授权与独立硬有效期（默认 30 天、上限 90 天）下导出事件级最小切片（含 `.state/principle_training_state.json` 时点副本），不复制整库、不延长原轨迹表保留期。
4. **解除 `用途 A` 准入死锁并复用既有离网消费层**：在 `t6-qualification.mjs` 实现路径作用域切分（`PIPELINE_ONLY_EXPLORATORY` vs `FULL_THREE_PATH_T6`），复用 `PiAiRuntimeAdapter` 禁网传输层完成真实加载消费与四类摘要验证。
5. **剥离并规范 E01 实验协议**：本规格收口于零标注确定性结构复算；E01 语义 A/B 假设检验交付为独立预注册协议，并补齐基于 `judge-protocol.mjs` 的协议裁判 bundle 组装脚本。

### 2.2 非目标与演进预留（v0.2 明确不做）

- **不将 `PD-Lab` 打包进产品包、安装器或 Console**：不抽离上万行 `scripts/dev/pd-lab/` 到产品包，不在安装器打包本地 Lab 组件，不在 Console 新增「本机积累实验数据」批量配置、实验健康页、周报告警或「一键比较版本」。待 CLI 闭环跑通 1–2 轮真实实验后再评估 UI 必要性。
- **不做 Hook 热路径同步整库复制与自研脏工作区还原**：不执行 Pre-gate 500ms 双库全量拷贝、不自研 dirty 工作区差分重建器、不建在线 3 桶日配额调度器、不做 5 分钟准实时刷新与每日自动发版；v0.2 明确拒绝引入 SQLite 页级 CAS、环形暂存晋升、IPC WAL 读事务锚定与运行期版本自动解封等重型基建。dirty 工作区在 v0.2 仅开放 `用途 A`（`PIPELINE_REPLAY`），`BEHAVIOR_BRANCH` 留待 v0.3 评估独立 `GIT_INDEX_FILE` + `git write-tree`。
- **不重复实现前置宿主修复**：Codex 版本校验与顺序收敛、WorkBuddy 双身份空间与转录合流、多宿主纠正受理补证，均归前置 Console SPEC（`M1–M3`），本文只定义消费准入清单。
- **不在 v0.2 提前修订 `CONTRACT §2.4 r8` 放行零样本宿主**：待前置 `M1–M2` 使 Codex/WorkBuddy 产出真实自然 `Pain` 后，在 v0.3 单开变更单联动修订 `CONTRACT §2.4 r8`、`pain-record.ts`、`ab-lib.mjs` 与 `admission-probe.mjs`。
- **不在 v0.2 实施 E02、E03 与自动化回归平台（原 T8）**：E02（行为边界负控）与 E03（原则效果 `B0/I/C/A1/A2/N`）待 v0.2 闭环验证及前置 `G3` 达成后在后续独立规格推进；不建云端平台、通用标注系统、第二套实验执行器或新常驻进程。

### 2.3 前置依赖与消费准入清单

前置契约见 [一个控制台管理 OpenClaw、Codex 与 WorkBuddy](SPEC-PD-MULTI-HOST-GOVERNANCE-CONSOLE-001-v0.2.md) §8（门禁 `G1–G4`）与 §9（切片 `M0–M8`，其中 `M4–M5` 为单入口与统一管理）。本规格作为**只读消费者**按宿主独立推进，不重复建设前置能力：

| 前置里程碑（前置 SPEC §8） | 本规格消费准入要求（缺项即拒收该宿主新样本） | 解锁的本规格工作 |
| --- | --- | --- |
| 尚未完成 | 仅依赖既有 OpenClaw 历史库与仓库隔离夹具 | 立即开展 `S0` 基线、`S2` 历史 61 条盘点与离线开发 |
| `G1` 采集就绪（逐宿主） | 宿主真实绑定、原生身份（`sessionId`/`turnId`/`toolCallId`）、基础轨迹与缺口对账可核验 | 启用该宿主 `S1` 轻量留证与 `S3` 事件切片候选积累 |
| `G2` Pipeline 就绪（逐宿主） | `G1` + 纠正受理、`canonical Pain`、真实诊断输入与阶段来源可恢复 | 对应宿主进入 `S4` `用途 A`（`PIPELINE_ONLY_EXPLORATORY`）与 `S5` E01 复算 |
| `G3` 效果就绪（逐宿主） | `G2` + 激活、送达与独立后续机会可追踪 | 留作 v0.3 `用途 C`（E03）前置，不阻塞 v0.2 任何交付 |
| `G4` 完整交付 | 三宿主整体签收 | 多宿主整体签收必要条件，不代替实验资格与统计结论 |

---

## 3. 双层架构、数据流与代码复用边界

### 3.1 双层职责切分与端到端数据流

```mermaid
flowchart LR
    subgraph Prod["已安装产品层（只写生产事实，不打包 Lab）"]
        H["OpenClaw 运行时 / Hook<br/>(Pre/gate/Post/Stop)"] --> TDB[(".state/trajectory.db<br/>原始轨迹 / 机会 / Pain")]
        P["Pipeline 诊断与受理<br/>(triggerBoundaryAnchor)"] --> SDB[(".pd/state.db<br/>tasks / runs / pi_artifacts")]
        P --> LEDGER[(".state/principle_training_state.json<br/>Principle Tree Ledger")]
    end

    subgraph Slice["受控派生层（显式 D6 授权 + 独立硬 TTL）"]
        EXP["事件级逻辑切片导出器<br/>(CLI 按需 / 清理前)"] --> VER["versions/&lt;datasetVersion&gt;/<br/>event-ledger + source-groups + 最小切片 + ledger 副本"]
        VER --> PTR["current.json<br/>(Windows 原子指针替换)"]
    end

    subgraph Lab["仓库 PD-Lab CLI 层（严格只读，零生产回写）"]
        AUDIT["lab:lineage-audit (v2)"]
        PROBE["lab:probe (--d6-decision)"]
        QUAL["lab:qualify (路径作用域)"]
        CONSUME["PiAiRuntimeAdapter 离网消费<br/>+ 四类规范化摘要"]
        JUDGE["judge-protocol.mjs 组包<br/>→ lab:judge-validate → lab:card"]
    end

    TDB -.只读.-> EXP
    SDB -.只读.-> EXP
    LEDGER -.只读.-> EXP
    PTR -.只读.-> AUDIT
    PTR -.只读.-> PROBE
    PROBE --> QUAL
    QUAL --> CONSUME
    CONSUME --> JUDGE
```

**边界不变量**：
1. 已安装产品包**禁止** `import` `scripts/dev/pd-lab/` 或 `experiment/prompt-v2/scripts/` 下任何文件；
2. `PD-Lab` CLI 对 `.state/trajectory.db`、`.pd/state.db` 与 `.state/principle_training_state.json` **严格只读**，所有实验运行均在隔离工作目录执行，禁止任何任务、审批、激活或学习状态回流生产库。

### 3.2 唯一事实来源与精确路径映射

下表严格区分**仓库源码相对路径**与**运行时数据路径**，所有源码路径均对照 `48532d4b7f` 核实。

| 类别 | 精确路径（相对仓库根或工作区根） | 既有职责 | v0.2 改动范围 |
| --- | --- | --- | --- |
| 运行时数据 | `<workspace>/.state/trajectory.db` | 原始轮次（`user_turns`、`assistant_turns`）、`tool_calls`、`pain_events`、`observation_opportunities`、`environment_snapshots`、`governance_observations` | 只读消费；修复机会关联/关闭写入 |
| 运行时数据 | `<workspace>/.pd/state.db` | `tasks`、`runs`、`pi_artifacts`、`principle_candidates`、`approvals`、`activations`、`activation_decisions`、`policy_decisions`、`intervention_evidence_records` | 只读消费；按 `S0` 审计最小扩展 `runs` 缺失字段 |
| 运行时数据 | `<workspace>/.state/principle_training_state.json` | Principle Tree Ledger（原则树与训练状态） | 只读消费；纳入事件切片时点副本 |
| 仓库源码 | `packages/principles-core/src/runtime/forward-evidence.ts`、`packages/principles-core/src/runtime/forward-evidence-public.ts` | 机会身份、幂等、`linkPainToOpportunity`、`closeObservationOpportunity` | 补齐跨包导出；`linkPainToOpportunity` 强制 fail-closed 校验 `canonical_pain_id` |
| 仓库源码 | `packages/principles-core/src/runtime/forward-observation-scope.ts` | 前向授权 `v4` 校验（`bounded_forward_observation_pilot`）与 `generationDigest` | 保持 `v4` 闭集校验，按 `purpose` 区分日常积累与旧 E1 |
| 仓库源码 | `packages/host-runtime/src/forward-observation.ts`、`packages/host-runtime/src/index.ts`、`packages/host-runtime/src/production-pain-evidence.ts` | Pre-gate 捕获（`pd-environment-snapshot.v2`）、`pd.forward.pre-gate.committed` 通道、关闭与证据采集 | 补齐 OpenClaw 关闭证据枚举；诊断输入装配固化 `triggerBoundaryAnchor` |
| 仓库源码 | `packages/openclaw-plugin/src/host-runtime/openclaw-host-runtime.ts` | OpenClaw 宿主适配与 `openClawPre`（`{ sessionId, runId, toolCallId }` + `turnId`）透传 | 在 `S0` 核验已安装运行态真实透传与关闭信号 |
| 仓库源码 | `packages/host-runtime/src/adaptive-behavior-linkage.ts`、`packages/host-runtime/src/intervention-evidence-ingress.ts` | 干预与行为关联 | v0.2 不改，仅作只读基线核对 |
| 仓库源码 | `scripts/dev/pd-lab/historical-lineage-audit.mjs`（`npm run lab:lineage-audit`） | 历史谱系与内容完整性只读审计 | 升级兼容 `pd-environment-snapshot.v2` |
| 仓库源码 | `scripts/dev/pd-lab/admission-probe.mjs`（`npm run lab:probe`） | 三路准入探测、`pathReadiness`、`pathBlockers`、`executableForDeclaredPath` | 按路径键消费；入口强校验真快照须附 `--d6-decision` |
| 仓库源码 | `scripts/dev/pd-lab/t6-qualification.mjs`、`scripts/dev/pd-lab/t6-qualify.mjs`（`npm run lab:qualify`） | 三态资格判定机 | 扩展路径作用域 `requiredPaths[]`（`PIPELINE_ONLY_EXPLORATORY` vs `FULL_THREE_PATH_T6`） |
| 仓库源码 | `scripts/dev/pd-lab/judge-protocol.mjs`、`scripts/dev/pd-lab/judge-protocol-validate.mjs`（`npm run lab:judge-validate`）、`scripts/dev/pd-lab/build-decision-input.mjs`（`npm run lab:card`） | `jp-pd-lab@1` 协议纯函数、bundle 校验与决策卡聚合 | `S5` 新增最小 bundle 组装脚本；禁止接入 `lab:eval`/`lab:summary` |
| 仓库源码 | `scripts/dev/pd-lab/forward-authorization.mjs`（`npm run lab:forward-auth`）、`scripts/dev/pd-lab/decision-revocations.mjs`、`scripts/dev/pd-lab/core10-frozen-index.mjs`、`scripts/dev/pd-lab/time-point-projection.mjs` | 本地前向授权生成、撤销校验、冻结索引与时点投影 | 复用现有格式与校验器对接事件切片 |
| 仓库源码 | `experiment/prompt-v2/scripts/snapshot-and-discover.mjs`、`experiment/prompt-v2/scripts/freeze-dataset.mjs`、`experiment/prompt-v2/scripts/ab/ab-lib.mjs`、`experiment/prompt-v2/scripts/ab/ab-grid.mjs`（`npm run lab:run`） | 一致快照、数据集冻结与双臂隔离执行 | 复用 `PiAiRuntimeAdapter` 离网传输层做无模型真实消费验证 |

---

## 4. 轻量留证、事件级逻辑切片与数据集增量契约

### 4.1 生产期轻量留证（用途 A 优先）

1. **全量轻量基础轨迹与 Pre 元数据**：
   - 沿用 `capturePreGateOpportunity` 在单次 SQLite 事务中写入轻量机会元数据（`pd-environment-snapshot.v2`），**禁止**在 Pre hook 同步复制整库、启动重型子进程或运行在线 3 桶配额。
   - 授权范围内全部明确纠正、已登记 `Pain` 与诊断失败 **100% 轻量留证**（单人本机日均事件量级低，无需在线抽样截断）。
2. **`runs` 表诊断输入最小扩展与未来泄漏封堵**：
   - `S0` 必须先核查 `.pd/state.db` `runs` 表（已有 `input_payload`、`output_payload`、`execution_status`、`error_category`、`attempt_number`）在历史 4 条 `evidence_ref_unbound` 中实际缺失的最小字段；仅就实测缺口在 `runs` 表原地追加列（或在 `input_payload` JSON 增加版本化字段），**禁止**新建平行诊断输入表。
   - 每次诊断尝试必须记录：`task_id`、`run_id`、`attempt_number`、模型与模板版本、实际入上下文的有序证据 ID 清单、排除/截断原因、请求摘要、原始响应与校验结果。重试必须保留前 3 次与末次完整正文，单次正文硬上限 **256 KiB**；超限或异常重试风暴时降级为仅存摘要与错误码，**禁止**阻断正常生产诊断。
   - **封堵 `TrajectoryTurnReader`（PRI-350）延迟装配未来泄漏**：`t2` 受理时必须固化触发边界锚点 `triggerBoundaryAnchor`（含 `sessionId`、触发时刻与原生轮次序号上界），并改造生产诊断上下文装配器强制按该上界截断读取，禁止将触发后新出现的用户消息或后续解释混入 `t2` 输入。
3. **跨包机会关联与关闭契约修复**：
   - 在 `packages/principles-core/src/runtime/forward-evidence-public.ts` 显式导出 `linkPainToOpportunity`、`closeObservationOpportunity`，在 `forward-observation-scope-public.ts` 导出 `forwardObservationCloseRuleApproved`。
   - 修复 `linkPainToOpportunity`：同时支持 `pain_events:<rowid>` 与 `canonical_pain_id`，**强制 fail-closed** 校验 `pain_events` 存在性及同 `host_kind` / 同 `session_id`；回合与工具调用一致由上游可信原生关联键校验（不得假定 `pain_events` 含 `turn_id`/`tool_use_id` 列）。若 `Pain` 指向整段回复或多个动作，在事件映射保留一对多关系，禁止强分给最后一次工具调用。
   - 扩展 `observeForwardTurnClose` 的 `hostKind` 与 `closeEvidenceKind`，补齐 OpenClaw 原生关闭证据类型；无可靠关闭证据保持 `INDETERMINATE`，绝不凭超时或 `Stop` 候选生成 `NON_PAIN_CONFIRMED`。

### 4.2 事件级逻辑切片与 Windows 安全发布

为解决原表保留期短（<4 天）与整库重复复制空间爆炸的矛盾，v0.2 用**事件级最小逻辑切片**替代高频整库复制：

1. **切片组成（单事件体积约数十 KiB）**：
   - 每个目标事件（`Pain` / 纠正 / 诊断失败 / 离线抽中负控）按截止时点 `t2`（负控按预定观察边界）提取最小自包含 JSON/SQLite 逻辑切片：关联 `sessions`、`user_turns`、`assistant_turns`、`tool_calls`（仅 `≤ triggerBoundaryAnchor`）、`pain_events`、`observation_opportunities`、`environment_snapshots`、`tasks`、`runs`、`pi_artifacts`、被引用 blob（按 SHA-256 去重硬链接或复制）以及当时的 `.state/principle_training_state.json` 裁剪副本。
   - 同步输出兼容 `pd-lab-snapshot.v1` 契约的 `slice-manifest.json`（含 `schemaVersion: "pd-lab-event-slice.v1"`、源库路径摘要、各对象 SHA-256、截止锚点、`d6DecisionId` 与 `expiresAt`）。
2. **独立 D6 保留期与撤销联删**：
   - 原始轨迹表与治理库严格维持原有保留策略，**禁止**为实验目的延长原表保留期。
   - 经显式 `D6` 授权导出的事件级逻辑切片按 `D6` 声明的独立硬有效期留存（默认 **30 天**，硬上限 **90 天**）。原表清理前由 CLI 执行导出；一旦 `D6` 到期或写入 `decision-revocations.json` 撤销记录，下次 CLI 运行或清理任务必须立即物理删除对应派生切片与索引，旧报告标记为不可再执行。
3. **Windows 安全的不可变目录与原子发布**：
   - 严禁直接 `rename` 覆盖可能正被只读进程打开的目标目录（Windows 会触发 `EPERM`/`EBUSY`）。
   - 统一采用不可变目录布局：`<labRoot>/versions/<datasetVersion>/`（写入私有临时目录校验闭合与哈希后单次移入全新不可变版本目录），再通过写临时文件后原子替换 `<labRoot>/current.json`（记录 `activeVersion`、`manifestSha256`、`publishedAt`）。GC 仅清理超过保留版本数且无活跃锁文件的旧版本。

### 4.3 数据集增量契约与离线负控抽样

沿用 [CONTRACT-PD-LAB-DATA-AND-SCORING-001-v0.3.md](CONTRACT-PD-LAB-DATA-AND-SCORING-001-v0.3.md) 与 [CORE-10 研究定义](SPEC-PD-LAB-CORE-10-v0.2.md) 产物契约，本规格仅声明以下增量规则：

| 产物文件 | 增量契约与不变量 |
| --- | --- |
| `event-ledger.json` | 含不透明 `caseId`、宿主与原生来源引用、`triggerBoundaryAnchor`、`t0–t4` 时点证明、实际行动、缺口码、去重依据、首拒与全量原因。必须可从受控原始切片确定性重建 |
| `source-groups.json` | `caseId → sourceGroupId`、归组依据、分集（`dev` / `holdout`）、主事件与关联事件。**自动构建仅允许依据机械外键（同 `session_id`、原生父子会话键）归组**，禁止凭文本相似合并；跨会话合并严格作为实验前人工步骤生成 `cross-session-review.json`（对齐 `CONTRACT §3`） |
| `case-paths.json` | 直接消费 `lab:probe` 结构化输出：`pathReadiness`、`pathBlockers` 与按路径键读取的 `executableForDeclaredPath[path]`，禁止借退出码猜测 `READY` |
| `reference-cards.json` | **实验冻结前按需产出物**。日常切片构建允许为 `UNRESOLVED`（不阻塞版本发布与 `用途 A` 确定性结构复算）。正式行为评估时须先封存 `t0` 约束再开放 `t1/t2`，禁止送入被测输入 |
| `dataset-manifest.json` | 含 `datasetVersion`、`parentVersion`、`schemaVersion`、采集窗口、代码提交号、纳入规则、分集计数、内容语义摘要（排除运行耗时等易变字段，保证同输入同摘要）、`d6DecisionId` 与 `expiresAt` |

- **离线确定性负控抽样**：负控对照（无 `Pain` 会话/机会）不在实时 Hook 中抽样；在 CLI 构建数据集版本时，对候选无 `Pain` 机会按 `sha256(seedVersion + ":" + opportunityKey)` 取模（默认 10%）确定性入选，记录 `seedVersion`、阈值、桶总量与拒绝原因，严禁看完结果挑选案例。

---

## 5. PD-Lab 真实消费、路径作用域准入与裁判链契约

### 5.1 路径作用域资格切分（解除 `用途 A` 死锁）

扩展 `scripts/dev/pd-lab/t6-qualification.mjs`（与 CLI 入口 `t6-qualify.mjs`），在不放宽任何 CORE-10 三路全 `READY` 门禁的前提下，按协议实际消费路径做作用域切分：

1. `qualification-input.json` 新增必填字段 `requiredPaths`（默认 `["PIPELINE_REPLAY", "EXPECTATION_LABELING", "BEHAVIOR_BRANCH"]`）。
2. 当 `requiredPaths` 为全三路时，行为与现有 `PD-Lab T6` 完全一致，输出 `qualificationScope: "FULL_THREE_PATH_T6"`。
3. 当 `requiredPaths` 为 `["PIPELINE_REPLAY"]`（如 `用途 A` 诊断引用实验）时：
   - 仅要求入选独立来源组所有主事件在 `PIPELINE_REPLAY` 路径 `READY` 且满足 `t2` 诊断输入完整、无跨组污染、具备本轮授权；
   - 未声明路径显式标为 `NOT_REQUIRED_FOR_PROTOCOL`，**绝不伪造为 `READY`**；
   - 输出 `qualificationScope: "PIPELINE_ONLY_EXPLORATORY"`（保留既有三态判定 `EXPLORATORY_ONLY` / `BLOCKED`，禁止越权升级为 `FULL_THREE_PATH_T6` 或 `CONFIRMATORY_READY` 完整行为结论）。
4. 下游 `lab:run` 与 `lab:card` 必须校验 `qualificationScope` 与实验计划声明的 `requiredPaths` 一致，跨作用域混用立即硬阻断退出。

### 5.2 离线消费验证与四类规范化摘要

1. **复用既有禁网传输层**：不新建第二套“无模型截断模式”；直接复用 `CORE-10 v0.3` 已定义的 `PiAiRuntimeAdapter` / `requireOfflineTransport` 离线传输层，沿用 `ab-lib.mjs` 单臂上下文加载与诊断装配逻辑，验证真实事件切片被实际消费者读取、引用可解析、读写严格隔离且零网络外发。
2. **四类规范化摘要**：在生产上下文装配之后、送模之前，必须计算并持久化以下四项 SHA-256 摘要：
   - `rawSourceDigest`（原始切片来源摘要）；
   - `timePointProjectionDigest`（截止 `t2` 投影摘要）；
   - `sharedEvidenceDigest`（基线臂 A 与候选臂 B 的共同证据集合摘要，两臂必须完全一致）；
   - `finalRequestDigest`（各臂最终请求摘要，处理变量按计划差异记录，不强求两臂字节相同）。
3. 检测到旧 `datasetVersion`、错绑工作区、额外历史检索、凭据字样或指向生产库的写入目标时，必须在首次调用前硬阻断并输出原因码。

### 5.3 权威协议裁判链与 E01 两层边界

- **修正裁判工具链（硬禁止旧评分器混入协议链）**：
  - `lab:eval`（`ab-eval.mjs`）与 `lab:summary`（`ab-blind-summary.mjs`）属于旧版百分制评分器，**禁止**作为 `jp-pd-lab@1` 协议证据或接入 `lab:judge-validate` / `lab:card`。
  - 正式盲评与裁判链必须严格执行：`lab:run` → `lab:metrics` → `lab:blindpack` → 基于 `scripts/dev/pd-lab/judge-protocol.mjs`（`buildJudgePackage` / `swapJudgePackage` / `parseJudgeResponse` / `buildProtocolRecord`）组装 `pd-lab-judge-protocol-bundle.v1` → `lab:judge-validate` → `lab:card`。`S5` 交付最小协议 bundle 组装 CLI（不新建第二套执行器或评分器）。
- **E01 严格分层（将基础设施与单次假设检验解耦）**：
  - **第一层（本规格 `S4` 收口）：零标注确定性结构复算**。自动从切片编译封闭的可绑定证据 ID 全集与禁入未来 ID 清单，离线重跑既有校验器与禁网消费者，100% 确定性复现历史 4 条 `evidence_ref_unbound` 并定位具体失败归因（模型虚构 / 截断遗漏 / 格式漂移 / 映射错误 / 输入恢复不全）。本层零模型外发、零裁判、零参考卡，无需 `D2`/`D5`。
  - **第二层（独立预注册文档 `S5`）：语义 A/B 假设检验（诊断证据引用）**。独立文档必须遵守 4 条硬规则：① 主判定严格对齐 `CONTRACT §6.5`（配对胜/平/负/UNKNOWN）；若并行报单臂二元通过率差 `B − A`，必须给出双侧最坏区间 `[B_low − A_high, B_high − A_low]`，禁止只报单侧上界；② 将“正常成功”与“负控”划入独立护栏 `guardrailBreaches[]`，不稀释 `CHANGE_VS_BASELINE` 差异检验分母；③ 明确标注 `n = 6` 仅作探索性演练（`EXPLORATORY_ONLY`），确认性检验必须按含平局率重新估算独立来源组数（双侧 `α = 0.05` 下通常 `n ≥ 10–14`）；④ 仅按预注册规则开展，无改善同样作为有效结果记录。

### 5.4 多宿主分阶段节奏（OpenClaw 先行）

- **v0.2 阶段**：聚焦 OpenClaw 单宿主消费闭环（消化已有 61 条历史 `Pain` 与自然新事件），**零改动 `CONTRACT §2.4 r8`**，避免在 Codex/WorkBuddy 尚无自然 `Pain` 时提前修改上游契约与回归测试。
- **v0.3 多宿主放行条件与四处联动契约**：待前置 Console SPEC `M1/M2` 使 Codex 或 WorkBuddy 产出首条真实自然 `Pain` 后，单开变更单同步执行四处联动修改：① 修订 `CONTRACT §2.4 r8` 为支持经原生入口验证的宿主集合；② `packages/pd-cli/src/commands/pain-record.ts` 放行 `--host workbuddy`；③ `freeze-dataset.mjs` 与 `ab-lib.mjs` 透传 Codex/WorkBuddy 原生关联键（`--rollout-id`、`--host-turn-id`、`--logical-key`）；④ `admission-probe.mjs` 按宿主读取 `governance_observations` / `governance_rollouts`，避免因 `user_turns`/`assistant_turns` 为空误判 `SOURCE_GAP`。

---

## 6. 备选方案与设计权衡（Alternatives Considered）

本节记录 v0.2 对五项关键架构决策评估并拒绝的备选方案及其具体技术权衡。

| 决策维度 | 采纳方案（v0.2） | 被拒绝的备选方案 | 拒绝理由（复杂度 / 成本 / 性能 / 可扩展性） | 未来演进接口 |
| --- | --- | --- | --- | --- |
| **1. 时点快照与保留期** | 生产期轻量元数据 + 按需/清理前导出**事件级逻辑切片**（单事件几十 KiB，含 Ledger 副本） | A. Hook 内 500ms 同步双库整库复制<br>B. SQLite 4 KiB 页级 CAS + 引用计数 GC<br>C. 环形暂存 + `service-host` IPC WAL 读事务锚定 | A 在 5 GiB 上限与三宿主 12 次/日下均值仅 4.7 MiB/次，必爆空间且 Windows 下高频超时；B/C 需自研存储引擎、GC 与看门狗锁，针对日均个位数事件的单人工具属于严重过度设计 | 事件切片输出遵循 `pd-lab-snapshot.v1` 兼容 manifest；若未来单日事件量级增至数百条，可在导出层平滑替换底层存储，下游消费者零改动 |
| **2. Dirty 工作区处理** | v0.2 dirty 工作区仅支持 `用途 A`（`PIPELINE_REPLAY`），不还原代码树 | A. 自研受限 diff/删除/未跟踪文件重建器<br>B. 独立 `GIT_INDEX_FILE` + `git write-tree` + 沙箱读拦截 | A 存在 `.env`/私钥泄漏、Windows Junction 绕过、TOCTOU 并发竞争及 `t0` 读集逻辑不可证缺陷；B 虽优于 A，但 v0.2 首个实验 E01 不消费源码树，提前实现属于 YAGNI | `BEHAVIOR_BRANCH` 显式保留 `ENVIRONMENT_UNAVAILABLE` 阻塞码；v0.3 需要脏工作区行为分叉时直接引入方案 B |
| **3. PD-Lab 分发与操作入口** | 产品运行时只做留证；`PD-Lab` 保留在仓库 CLI 只读消费 | 将 `scripts/dev/pd-lab/` 抽入产品包由安装器分发，并在 Console 增加配置/健康页/一键比较 | 现有 Lab 脚本超万行且 `lab:run` 强依赖双源码 worktree 与精确 git SHA；Console 自动复用配置会削弱 `D2–D6` 逐轮人工核验；在 CLI 尚未跑通 1 次真实实验前建 UI 与安装分发维护成本过高 | CLI 查询与切片 manifest 均为纯 JSON 契约，未来任意 Console 只读健康页可直接消费同一 JSON，无需重写采集底座 |
| **4. 采样与数据集发版** | `t2` 事件 100% 轻量全量记录 + 离线确定性负控抽样 + 按需 CLI 冻结版本 | Pre 阶段在线 3 桶日配额（6/4/2）+ 5 分钟 SLA + 每日自动发版 | 先到先得日配额制造早间偏置，且 `t0` 时尚无 `sourceGroupId`；单人低频数据维持跨进程配额锁与每日自动发版纯属维护负担 | 离线抽样器采用确定性哈希函数，未来若需按分层权重扩展仅改 CLI 参数 |
| **5. 多宿主放行节奏** | v0.2 先打通 OpenClaw 单宿主消费闭环 | v0.2 立即修订 `CONTRACT §2.4 r8` 并联动改造三宿主回放链路 | Codex 与 WorkBuddy 基线自然 `Pain` 为 0，提前修改上游契约与四处回放代码收益为零且扩大测试回归面 | OpenClaw 闭环验证后，按 §5.4 四处清单在 v0.3 一次放行 Codex/WorkBuddy |

---

## 7. 权限、硬上限与风险边界

### 7.1 授权契约与 `forward-observation-authorization` 裁决

1. **本地前向采集授权（v4 契约裁决）**：沿用现有 `FORWARD_AUTHORIZATION_SCHEMA = 'pd-forward-observation-authorization.v4'` 与 `scope: 'bounded_forward_observation_pilot'`，**通过显式 `purpose: 'continuous_dataset_v02'` 区分日常积累与旧 E1 试点**，不破坏既有顶层键白名单校验，不静默续期，禁止把旧 E1 或工程测试授权文件转作新用途。授权文件仅由 Owner 通过 `npm run lab:forward-auth` 生成与续签，生产宿主运行时不得自动签发。
2. **正式实验授权（D2–D6）**：严格服从 [PD-Lab 使用指南 §4–§5](../process/PD-LAB-USAGE.md)。`lab:qualify` 只复算 D2/D5/D6 绑定，通过后仍须人工核对 D3/D4；禁止自动生成 `qualification-input.json` 绕过逐项核验。
3. **真实快照只读访问门禁**：补齐 `admission-probe.mjs` 入口的 fail-closed 校验——读取非合成真实快照或真实事件切片时，必须显式传入有效 `--d6-decision` 并核对 `scripts/dev/pd-lab/decision-revocations.json`，缺失或已撤销直接退出非零；严禁以 `--fixture` 绕过真实数据校验。
4. **隐私与受控存储**：私有原文、可逆映射、事件切片、真实请求与模型输出仅存放在本机受控私有目录（受 `.gitignore` 排除），禁止写入仓库、普通日志或遥测；禁止为提高完整率而额外采集身份或隐私敏感字段。

### 7.2 四个必要硬上限（首版默认值，`S0` 实测校准）

| 约束维度 | 首版默认硬上限 | 超限动作与验证方式 |
| --- | --- | --- |
| 诊断尝试正文体积 | 单任务最多保留前 3 次 + 末次完整正文，单次上限 **256 KiB** | 超限降级为仅存摘要与错误码，不阻断生产诊断 |
| 受控事件切片目录配额 | 总上限 **2 GiB**，且宿主磁盘剩余空间保持 **≥ 2 GiB**（已有更严限制优先） | 超限拒绝新建切片并输出原因码，不自动删除未到期受保护切片 |
| D6 派生切片有效期 | 默认 **30 天**，硬上限 **90 天** | 到期或撤销后 CLI/清理任务物理删除切片与索引，标记旧报告不可再执行 |
| Hook 热路径延迟 | 未受影响路径新增 **`p95 ≤ 20ms`**，不改变原 `gate` 决策、次数与工具结果 | 每宿主至少 100 次配对压测，报 `p50 / p95 / max`（100 次不报单点噪声 `p99`） |

### 7.3 风险、失效模式与缓解矩阵

| 风险类别 | 具体失效模式 | 缓解措施与回滚策略 |
| --- | --- | --- |
| **未来信息泄漏** | `TrajectoryTurnReader` 延迟装配读入 `t2` 之后轮次；`t3` 诊断答案或未来 Ledger 污染 `t0/t2` | 强制 `triggerBoundaryAnchor` 截断；事件切片封存时点 Ledger 副本；四类摘要与诱饵负测强制门禁 |
| **保留期与撤销不同步** | 原表清理前未导出导致样本永久丢失；撤回授权后派生切片残留 | CLI 导出独立于原表（受 D6 TTL 管控）；`lab:probe` 与导出器入口均校验 `decision-revocations.json`，撤回即拒绝并触发物理清删 |
| **Windows 并发发布失败** | 只读进程打开旧目录导致 `rename` 报 `EPERM`/`EBUSY`；重复运行产生脏版本 | 不可变版本目录 `versions/<ver>/` + 单文件 `current.json` 原子替换；失败直接保留上一有效版本 |
| **生产污染与回滚** | 实验误写生产库、坏版本破坏消费链路 | Lab 进程对生产三件套严格只读并在隔离夹具做前后哈希对比；回滚仅需撤销本地授权或切回上一有效 `current.json`，原 PD 采集与治理链独立运行不受影响 |

---

## 8. 实施切片（`S0–S5`）、文件白名单与验收测试矩阵

切片依赖 DAG：`S0` → (`S1` ∥ `S2`) → `S3` → `S4` → `S5`。每个切片结束时代码库必须保持可构建、可类型检查且全部单测/集成测试通过。

### 8.1 切片交付计划与精确文件白名单

| 切片 | 依赖与前置 | 精确文件边界（`Create / Modify / Delete`） | 核心动作与退出检查点命令 | 工程退出证据（CI / 夹具） | 安装与自然验收证据 |
| --- | --- | --- | --- | --- | --- |
| **`S0` 基线与错误路由** | 无（可立即开展） | `Create`: `docs/reports/PD_LAB_DATASET_V02_BASELINE_MATRIX.md` | 对照当期主线运行两轮错误经验路由（`npm run error:context -- --paths packages/principles-core/src/runtime packages/host-runtime/src scripts/dev/pd-lab`）；核实 `runs` 表对 4 条历史失败的字段缺口、OpenClaw `openClawPre` 透传现状与本地三宿主路径。<br>**检查点**：基线矩阵生成且所有检查为只读 | 只读基线矩阵（含 4 条失败缺失字段清单与错误路由摘要） | 本机已安装环境只读核对记录 |
| **`S1` 生产轻量留证与跨包修复** | `S0`；自然验收需 OpenClaw `G1/G2` | `Modify`:<br>- `packages/principles-core/src/runtime/forward-evidence-public.ts`<br>- `packages/principles-core/src/runtime/forward-observation-scope-public.ts`<br>- `packages/principles-core/src/runtime/forward-evidence.ts`<br>- `packages/host-runtime/src/forward-observation.ts`<br>- `packages/principles-core/src/runtime/store/sqlite-connection.ts`（仅当 `S0` 证实需加列）<br>- 诊断上下文装配器（`S0` 定位具体文件，增加 `triggerBoundaryAnchor` 截断与 256 KiB 正文上限）<br>`Create/Modify`: 对应单测与集成测试文件 | 1. 导出 `linkPainToOpportunity`、`closeObservationOpportunity`、`forwardObservationCloseRuleApproved`；<br>2. `linkPainToOpportunity` 强制 fail-closed 校验 `canonical_pain_id` 与同宿主/同会话；<br>3. 补齐 OpenClaw 关闭证据枚举；<br>4. 固化 `triggerBoundaryAnchor` 截断未来轮次及 `runs` 正文上限。<br>**检查点**：`npm run build && npm test` | 跨包导出单测、`canonical_pain_id` 拒收负测、`TrajectoryTurnReader` 未来轮次截断测试、100 次 Hook 延迟压测（`p95 ≤ 20ms`） | 已安装 OpenClaw 环境产生真实自然 `Pain` 且读回 `triggerBoundaryAnchor` 与完整 `runs` 记录 |
| **`S2` 历史 61 条盘点与审计升级** | `S0`（与 `S1` 并行） | `Modify`:<br>- `scripts/dev/pd-lab/historical-lineage-audit.mjs`<br>- 对应测试文件（`scripts/dev/pd-lab/__tests__/`）<br>`Create`: 历史 61 条对账与失败分类报告（受控私有输出目录，不提交原文） | 1. 升级 `historical-lineage-audit.mjs` 同时兼容 `pd-environment-snapshot.v1` 与 `v2`；<br>2. 在显式 `D6` 下运行 `npm run lab:lineage-audit` 对账 61 条历史线索；<br>3. 按固定枚举（`MODEL_FABRICATED` / `TRUNCATION_OMISSION` / `FORMAT_DRIFT` / `MAPPING_ERROR` / `INPUT_UNRECOVERABLE` / `RATE_LIMITED` / `EXECUTION_ERROR`）归类 8 条失败任务。<br>**检查点**：`npm test` + `lab:lineage-audit` 夹具测试通过 | `v1/v2` 双版本审计单测通过；脱敏 61 条计数对账汇总（输入 = 可恢复 + 失败/不可恢复，零漏计） | 在真实历史快照上完成 61 条对账并输出 4 条 `evidence_ref_unbound` 清单 |
| **`S3` 事件级逻辑切片与安全发布** | `S1`、`S2` | `Create`:<br>- `scripts/dev/pd-lab/event-slice-export.mjs`（含离线确定性负控抽样、`.state/principle_training_state.json` 时点副本、Windows 不可变版本目录 + `current.json` 原子发布、2 GiB 配额与 D6 TTL/撤销联删）<br>- 对应集成测试文件<br>`Modify`:<br>- `package.json`（注册 `lab:slice-export`）<br>- `scripts/dev/pd-lab/admission-probe.mjs`（入口对非合成真实输入强校验 `--d6-decision` 与 `decision-revocations.json`） | 实现事件级逻辑切片导出、机械外键分组（`source-groups.json`）、离线确定性负控抽样与撤销联删。<br>**检查点**：`npm test` + 隔离夹具导出与撤销联删验证 | 重复导出同摘要测试、Windows 读锁并发布原子性测试、20 次同事故重复不增独立组测试、D6 撤销即删测试、脱敏零原文泄露测试 | 产出首份含历史 + 自然 OpenClaw 事件的受控冻结切片版本并经 `lab:probe`（带 D6）读回验证 |
| **`S4` 路径作用域准入与离线消费闭环** | `S3` | `Modify`:<br>- `scripts/dev/pd-lab/t6-qualification.mjs`<br>- `scripts/dev/pd-lab/t6-qualify.mjs`<br>- `experiment/prompt-v2/scripts/ab/ab-lib.mjs`（接入四类规范化摘要与 `qualificationScope` 强校验）<br>- 对应测试文件 | 1. 实现 `requiredPaths[]` 与 `PIPELINE_ONLY_EXPLORATORY` vs `FULL_THREE_PATH_T6` 作用域切分；<br>2. 复用 `PiAiRuntimeAdapter` / `requireOfflineTransport` 验证真实切片加载、四类摘要与零网络外发；<br>3. 离线确定性复算 4 条历史 `evidence_ref_unbound`。<br>**检查点**：`npm test` + `lab:qualify` 跨作用域拒收测试 | `PIPELINE_ONLY_EXPLORATORY` 跨作用域硬阻断测试、离网禁网负测、`t3` 诱饵摘要不变测试、4 条历史失败确定性复算报告 | 至少 1 条 OpenClaw 自然新事件经 `S3 → lab:probe → lab:qualify → PiAiRuntimeAdapter` 完整消费并可复算 |
| **`S5` 独立 E01 协议与 `jp-pd-lab@1` 组包 CLI** | `S4` | `Create`:<br>- `docs/experiments/PREREG-PD-LAB-E01-EVIDENCE-CITATION.md`（独立 E01 预注册协议，按 §5.3 四条硬规则）<br>- `scripts/dev/pd-lab/judge-protocol-bundle.mjs`（基于 `judge-protocol.mjs` 组装 `pd-lab-judge-protocol-bundle.v1`）<br>- 对应测试文件<br>`Modify`:<br>- `package.json`（注册 `lab:judge-bundle`）<br>- `docs/process/PD-LAB-USAGE.md`（补齐 `lab:lineage-audit`、`lab:forward-auth`、`lab:slice-export`、`lab:judge-bundle` 命令文档） | 交付独立 E01 预注册协议与最小协议裁判 bundle 组装脚本，彻底打通 `judge-protocol.mjs → lab:judge-validate → lab:card` 链。<br>**检查点**：`npm test` + 合成盲包通过 `lab:judge-bundle → lab:judge-validate → lab:card` | 合成端到端协议裁判链校验通过（含篡改负控）；E01 预注册符合 `CONTRACT §6.5` 与护栏分母隔离 | 获批 D2–D6 后可直接驱动真实 E01 探索性对比（未获批则保持 `NOT_RUN`） |

### 8.2 可执行测试矩阵

明确区分 **CI 自动化门禁（合入前必过）** 与 **安装后/自然观察窗（上线后签收）**：

| 用例 ID | 归属切片 | 执行层 | 测试条件与故障注入 | 精确预期断言 / 错误码 |
| --- | --- | --- | --- | --- |
| `TC-01` | `S1` | CI 自动化 | `t2` 受理后向同一会话追加新用户消息，再执行诊断上下文装配 | 装配输入不包含 `> triggerBoundaryAnchor` 的轮次；`timePointProjectionDigest` 保持不变 |
| `TC-02` | `S1` | CI 自动化 | 向 `linkPainToOpportunity` 传入不存在或跨会话的 `canonical_pain_id` | 返回 `not_linkable`（fail-closed），不更新 `observation_opportunities` |
| `TC-03` | `S1` | CI 自动化 | 同名工具并发调用逆序返回、重复 `Post`、缺 `Pre`、进程强杀重启、单次诊断正文 >256 KiB | 每种情形落入唯一显式状态/原因码，零静默丢失、无重复主事件、原 `gate` 决策与次数不变；正文超限降级仅留摘要 |
| `TC-04` | `S1` | 性能基准 | 每宿主 100 次配对基线与启用测量 | 报告 `p50 / p95 / max`，未受影响 Hook 新增 `p95 ≤ 20ms` |
| `TC-05` | `S2` | CI 自动化 | 向 `lab:lineage-audit` 喂入 `pd-environment-snapshot.v1` 与 `v2` 夹具 | 两个版本均解析成功，不误报 schema 失配 |
| `TC-06` | `S3` | CI 自动化 | 同一事故在同会话重复纠正 20 次；分别注入缺 `blob`、缺 `t0` 约束、`t3` 诱饵修改副本、跨组泄漏、旧版本指针 | 20 次纠正归入 1 组 1 主事件；**硬阻断类**（错宿主、错工作区、变更源摘要、过期/撤销 D6、旧实验配置、跨组泄漏、`t3` 诱饵）在发布或首次调用前零外发/零发布硬阻断并报原因码；**缺证降级类**（缺 `blob`）仅在对应路径标 `pathBlockers`，不伪造 `READY` |
| `TC-07` | `S3` | CI 自动化 | 模拟 Windows 下旧版本文件被只读句柄打开时发布新版本；随后向 `decision-revocations.json` 写入撤销 | `current.json` 原子切换不报 `EPERM`/`EBUSY`；撤销后 `lab:probe` 拒收且清理任务物理删除派生切片；导出报告/日志零原文、零私有路径、零可逆 ID |
| `TC-08` | `S4` | CI 自动化 | 将 `PIPELINE_ONLY_EXPLORATORY` 资格传入要求 `BEHAVIOR_BRANCH` 的计划；向离网消费注入错误工作区/真实网络调用企图 | 跨作用域调用立即退出非零；禁网传输层拦截外发；隔离夹具源库前后哈希零变化 |
| `TC-09` | `S5` | CI 自动化 | 合成盲包经 `lab:judge-bundle → lab:judge-validate → lab:card`；篡改 `comparisonInputDigest` | 正常路径输出合法 `decision-input.json`；篡改负控被 `lab:judge-validate` 退出非零拒绝 |
| `TC-10` | `S1–S4` | 7 日自然观察窗 | 已安装 OpenClaw 连续至少 7 个自然日日常工作（含重启，无手工导出脚本） | 至少 2 个不同活跃日产出可核验自然新事件切片，且至少 1 条自然事件完成 `S4` 实际消费与复算；无任务日不计为采集成功；未达标保持 `OBSERVING` |

### 8.3 完成口径与机器状态枚举

所有机器可读报告统一采用 [PD-Lab 使用指南 §5.4](../process/PD-LAB-USAGE.md) 权威枚举：`PASS`、`PASS_WITH_LIMITATIONS`、`BLOCKED`、`NOT_RUN`，并显式补充 `OBSERVING`（仅表示自然观察窗尚未凑满，不得冒充 `PASS`）。`PD-Lab T6` 资格结论仅使用 `lab:qualify` 机械输出的三态：`CONFIRMATORY_READY`、`EXPLORATORY_ONLY`、`BLOCKED`（附加 `qualificationScope` 披露作用域）。

| 可宣布口径 | 最低可核验证据 |
| --- | --- |
| 工程链路通过（`PASS`） | `S0–S5` 全部 CI 自动化测试（`TC-01`–`TC-09`）与回滚检查通过 |
| OpenClaw 已开始自然积累（`PASS`） | 满足 `TC-10`（至少 7 自然日内至少 2 个不同活跃日产生自然新事件切片），来源与缺口可核验 |
| 数据可被 PD-Lab 实际消费（`PASS`） | 同一真实版本经带 D6 的 `lab:probe`、`lab:qualify`（`PIPELINE_ONLY_EXPLORATORY`）与 `PiAiRuntimeAdapter` 实际读取，四类摘要一致，且 4 条历史 `evidence_ref_unbound` 确定性复算可重现 |
| E01 探索性实验已完成（`PASS_WITH_LIMITATIONS`） | 在独立 E01 预注册协议与完整 D2–D6 授权下完成双臂执行与 `jp-pd-lab@1` 盲评，差值/双侧 UNKNOWN 区间与护栏可复算；明确限定为探索性发现，不升级为确认性结论 |
| 迭代改进获得确认性支持（`PASS`） | 未见独立来源组达到预注册统计资格与样本门槛，主指标达到预注册改善阈值，且护栏（负控误伤、成本上限、零未来泄漏与零生产污染）全部通过 |

> 注：无数据、未运行（`NOT_RUN`）、结果不确定（`INCONCLUSIVE`）与明确无改善必须分开报告；涉及原则对真实行为改变的评估（E03）留待 v0.3，且自然前后观察仅支持关联结论，因果主张必须具备独立对照设计。

---

## 9. 参考契约与变更成本

- [一个控制台管理 OpenClaw、Codex 与 WorkBuddy](SPEC-PD-MULTI-HOST-GOVERNANCE-CONSOLE-001-v0.2.md) — 定义多宿主前置门禁 `G1–G4`（§8）、实施切片 `M0–M8`（§9）与只读交接合同
- [PD-Lab 使用指南](../process/PD-LAB-USAGE.md) — 唯一权威使用纪律，定义 `D2–D6` 授权边界、结果词汇、`jp-pd-lab@1` 协议路径与根 `package.json` 命令
- [PD Lab 数据与评分契约](CONTRACT-PD-LAB-DATA-AND-SCORING-001-v0.3.md) — 定义 `t0–t4`、`PIPELINE_REPLAY`/`EXPECTATION_LABELING`/`BEHAVIOR_BRANCH`、`CONTRACT §2.4 r7/r8`、`§3` 来源分组与 `§6.1–§6.5` 计分模型
- [行为偏差事件与相对评价](../concepts/PD_BEHAVIOR_DEVIATION_EVENT_AND_RELATIVE_EVALUATION.md) — 定义行为偏差事件概念与相对评价框架
- [CORE-10 研究定义](SPEC-PD-LAB-CORE-10-v0.2.md) 与 [真实探索准入（远端 `48532d4b7f`）](https://github.com/csuzngjh/principles/blob/48532d4b7fbc7fc646b2774f2146108bf04ff965/docs/specs/SPEC-PD-LAB-CORE-10-v0.3.md) — 定义 CORE-10 实验设计、`PiAiRuntimeAdapter` 离线禁网层与真实探索准入
- [多宿主事件身份（远端 `48532d4b7f`）](https://github.com/csuzngjh/principles/blob/48532d4b7fbc7fc646b2774f2146108bf04ff965/docs/specs/SPEC-PD-MULTI-HOST-BEHAVIOR-EVENT-IDENTITY-001-v0.1.md) 与 [Pipeline 行为效果](SPEC-PD-PIPELINE-BEHAVIOR-OUTCOMES-001-v0.1.md) — 定义多宿主事件身份归因与 `B0/I/C/A1/A2/N` 原则效果模型（v0.3 参考）
- [CORE-10 前向采集验收补充（owner-card，远端 `48532d4b7f`）](https://github.com/csuzngjh/principles/blob/48532d4b7fbc7fc646b2774f2146108bf04ff965/docs/reports/PD_LAB_CORE10_V03_20261219/owner-card.md) — 记录前向采集既有工程验收与撤销登记边界

> 上述三条指向 `48532d4b7f` 的 GitHub 链接仅因撰写工作树 `6b16e2d1fd` 尚未包含对应文件；本规格合并至主线后必须统一替换为仓库相对路径。参考文档仅用于核对设计意图，实施前必须在 `S0` 对照当期主线源码核实，并在设计定稿前与提交前各运行一轮错误经验路由（`npm run error:context -- --paths <改动路径>`），重点检查生产接线、可见降级、来源一致与隔离边界。

### 预期复杂度增量（Complexity Delta）

- **不新增**：治理事实源、对外网络服务、常驻后台进程、产品包对 Lab 脚本的依赖、安装器打包项或 Console 新页面。
- **最小新增**：
  1. 产品运行时仅补齐跨包导出、fail-closed 校验、`triggerBoundaryAnchor` 截断与 `runs` 实测缺失字段；
  2. 仓库 `scripts/dev/pd-lab/` 新增 2 个独立 CLI 脚本（`event-slice-export.mjs`、`judge-protocol-bundle.mjs`）及对 `historical-lineage-audit.mjs` / `admission-probe.mjs` / `t6-qualification.mjs` 的最小增量改造；
  3. 持久化仅限于可随时重建或按 D6 撤销物理删除的事件级派生切片目录（受 §7.2 2 GiB 硬配额与 30–90 天 TTL 约束）。
- **移除与回滚方式**：删除或撤销本地 `forward-observation-authorization.json` 与受控派生切片目录，即完全停用并清理全部派生数据；原 PD 基础采集与治理链独立运行，无须迁移或回写生产库。
