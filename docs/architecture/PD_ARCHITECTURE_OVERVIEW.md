# PD 架构总览（PD Architecture Overview）

## PD v2 决策入口（2026-10-07，目标对齐待评审）

阅读路径：[ADR-0027：证据与投递](../adr/0027-principle-intervention-evidence-and-delivery-contract.md) → [ADR-0028：资产与演进](../adr/0028-owner-principle-assets-and-evolution.md) → Phase 1 实施 SPEC §13（历史草案，不在当前公开树）。ADR 状态以原文为准；目录位置不表示已接受或已实现。

Current Implementation 保留 workspace ledger 与既有管线；Phase 1 Added Concepts 增量连接事实记录；Future Target Model 才涉及 Owner Asset、版本/Binding 迁移和学习 Evaluation。原总览不因此变成已迁移的实现说明。数据与术语分别见 DATA_ARCHITECTURE、DOMAIN_MODEL、GLOSSARY 的分层增补。

新旧关系：ADR-0013 的自动归因/治理设计由 ADR-0027 接受后替代；ADR-0014 的 MVP-first 继续有效；ADR-0017 的单一实现和 ADR-0020 的宿主信任/关闭边界保留。安装 ADR-0023/0024 不变。私库旧同名文档是历史材料，不是第二份本轮 ADR。

> **状态**: Active / SSoT-ENTRY-POINT
> **最后更新**: 2026-12-05（三宿主、Service Host、共享纠偏与 Pain Inbox 校准）
> **定位**: 整个 PD 项目的**唯一架构入口文档**。任何架构相关的疑问，先来这里。
> **一致性约束**: 本文档是 SSoT（Single Source of Truth）。其他架构文档必须与本文一致；与实现冲突时以当前源码、manifest、schema 与有效 ADR 核实事实，并通过 PR 同步修订。

## 当前后台服务生命周期

Runtime V2 是现役持久化执行路径，不是 `src/runtime-v2/` 目录名。内置 agent 使用 pi-ai；OpenClaw、Codex 和 WorkBuddy 是宿主集成，不是三个模型后端。

- PD-owned **Service Host 已实施**：`pd service run-once` 按已绑定/授权工作区触发有界 Worker，调度和安装归 CLI、Installer 与 OS scheduler；Core 不拥有进程生命周期。部署是否生效以该工作区的 scheduler、ownership 和健康回执为准，不能从架构图推断真实安装已启用。
- OpenClaw Gateway 继续桥接 Hook 和轨迹，并保留纠偏 Observer/批量确认等宿主服务；不再注册内部化后台消费者。Companion 管理桌面和 Console，不是现役后台 Worker 的调度权威。
- [Service Host SPEC](../specs/SPEC-PD-SERVICE-HOST-001.md) 是设计契约；现役入口见 [pd-cli commands](../../packages/pd-cli/src/commands/) 和 [Service Host 实现](../../packages/pd-cli/src/services/service-host/)。旧 idle/night、Nocturnal 与 Cron 对账不是替代入口。

## 1. PD 是什么

**Principles Disciple（PD）** 是面向 AI agent 的**由拥有者治理的行为原则内化系统**。它捕获拥有者认为值得改变的重复行为证据（当前代码中称为 Pain），将其提炼为可审查的原则提案，再由拥有者批准并通过可回滚的行为通道影响后续任务。

PD 的核心循环：

```
行为证据  ──→  诊断  ──→  原则候选  ──→  拥有者审批  ──→  激活生效
   ▲                                                               │
   └──────────────  后续场景中的可观察行为变化  ←───────────────────┘
```

PD 的设计哲学：

- **行动品格优先于单次成功率** —— PD 不追求局部任务最优，追求拥有者认可的长期行为。
- **拥有者是价值判断与风险责任人** —— 不是等待自动化成熟后可以移除的过渡角色。
- **可观察、可回滚优先于自主扩张** —— MVP 只依赖 `prompt`、RuleHost 与 `defer_archive` 三条 proven channel。
- **宿主能力不重复建设** —— PD 不接管通用 Agent 任务执行、通用记忆、工具修复或宿主自身的任务调度；Service Host 只触发 PD 自己的持久化治理工作。
- **长期量化服从真实证据** —— Attribution / PRRR 仅在 post-MVP 重启条件满足后实施。

---

## 2. 系统边界与主要交付物

### 2.1 包依赖关系（强约束）

业务依赖方向：**宿主接入与操作面 → `@principles/host-runtime` → `@principles/core`**。操作面和宿主也能通过 Core 公开契约直接访问领域能力。Core 不反向依赖宿主、UI 或 CLI；宿主细节留在各 adapter。构建、安装及发布依赖不等同于业务权威，见[包结构](PD_SYSTEM_ARCHITECTURE.md#2-包结构package-topology)和各包 manifest。

### 2.2 主要交付物职责矩阵

| 包 / 边界 | 当前职责 |
| --- | --- |
| `@principles/core` | 领域、校验、诊断与内化流水线、任务/工件、原则 Ledger、Activation 和 RuleHost 契约。 |
| `@principles/host-runtime` | 共享 Pain 入站/Inbox（含 Snooze）、消费者周期、纠偏词库/优化/健康度、受 Consent 门控的自动学习和生产 RuleHost 门禁。 |
| `principles-disciple` / `@principles/codex-adapter` / `@principles/workbuddy-adapter` | 提供各宿主实际可用的 Hook、轨迹、能力与 Worker 接线。OpenClaw 学习代码只保留委托、日志适配及宿主定时外壳。 |
| `@principles/pd-cli` | 结构化命令、诊断与运维入口、PD-owned Service Host 和各宿主 Worker。 |
| `@principles/pd-console` / `@principles/pd-companion` | Owner 的本地 UI/API、审批、Pain Inbox 与证据；Companion 提供桌面入口和 Console 生命周期。 |
| `create-principles-disciple` / `@principles/install-layout` | 安装、工作区绑定、运行时分发及 Service Host 布置；不拥有领域状态。 |
| `@principles/pd-mcp-server` / `@principles/pd-skills` | MCP 能力与共用 Skills 内容，不是第二条治理流水线。 |

### 2.3 同一工作区共享领域状态

复用 Core 管理的 `.pd/state.db`、`.state/principle_training_state.json` 与 PIArtifact 存储；宿主轨迹和 Pain Inbox 来源表位于 `.state/trajectory.db`。Snooze 只修改受约束的附加元数据，不是批准或 Payload 改写。不同工作区不得交叉读写；API/写入路径遵循[数据架构](DATA_ARCHITECTURE.md)。

## 3. 四层架构

| 层 | 当前所属 |
| --- | --- |
| 4 · Surface | CLI、Console、MCP、Companion 和安装入口。 |
| 3 · Host Integration | OpenClaw / Codex / WorkBuddy adapter；host-runtime 负责三宿主共用的 I/O 和编排边界。 |
| 2 · Domain Services & Runners | Core 的诊断、内化、激活服务与 Runner。 |
| 1 · Foundation | Core 的 schema、存储、read models、错误契约；安装布局有独立公共包。 |

具体源码路径看[系统架构](PD_SYSTEM_ARCHITECTURE.md)和[组件目录](COMPONENTS.md)。已退役概念见 [AGENTS.md §8.3](../../AGENTS.md#83-legacy-architecture)，历史设计和审计只从[索引](README.md)追溯，不是实现入口。

## 4. 五条核心数据流

PD 的所有运行时行为可以归为五条数据流。每条流有：明确的触发器、端到端步骤、产物、Owner、不变量。

### 4.1 Pain Pipeline（痛苦流水线）

宿主提供轨迹、工具结果或纠偏信号，遵守工作区授权。共享入站区分待审候选和已正式提交的 Pain；Inbox 的批准可以进入诊断，忽略或 Snooze 不会排入诊断。Core 处理分阶段诊断与候选交接。详见[内化流水线](INTERNALIZATION_PIPELINE.md)。

### 4.2 Internalization Pipeline（内化流水线）

在持久化任务和租约下，Core 按 [job graph](../../packages/principles-core/src/runtime/internalization/internalization-job-graph.ts) 执行。标准 prompt / defer_archive 走 Dreamer → Philosopher → Scribe → Rollout Reviewer；code_tool_hook 加入 Artificer / Evaluator。模型经受控的 pi-ai Runtime Adapter；Runner 通过任务/工件交接，不直连彼此或宿主 SDK。Service Host 负责后台触发，不拥有领域决策。

### 4.3 Activation Pipeline（激活流水线）

模型输出推荐，不批准或执行激活。Core 校验工件并通过 Owner 审查边界；prompt、code_tool_hook、defer_archive 是现役 MVP 路径。RuleCode 还受生产 RuleHost 门禁、适用范围与独立安全约束。历史 training 通道不属于当前执行拓扑。详见 [Activation Channels](ACTIVATION_CHANNELS.md) 与 [Core dispatcher](../../packages/principles-core/src/runtime/activation/activation-dispatcher.ts)。

### 4.4 Operations Pipeline（运维流水线）

**目的**：人和代理对 PD 状态的查询、审批、修剪、回滚。

```
                  ┌────────────────────────────┐
                  │   Read Models（不可变视图） │
                  ├────────────────────────────┤
                  │ PainChainReadModel         │
                  │ InternalizationQueueRM     │
                  │ PruningReadModel           │
                  │ OperatorHealthReadModel    │
                  │ LifecycleReadModel         │
                  └─────────┬──────────────────┘
                            │
              ┌─────────────┼─────────────┐
              ▼                           ▼
         ┌────────┐                  ┌──────────┐
         │ pd-cli │                  │pd-console│
         │ (json) │                  │ (visual) │
         └────────┘                  └──────────┘
              │                           │
              │ 低风险写                  │ 高风险审批
              ▼                           ▼
         ┌──────────────────────────────────────┐
         │   Write APIs（少量授权写入）          │
         ├──────────────────────────────────────┤
         │ PromoteImpl / DisableImpl            │
         │ PrincipleRollback                    │
         │ PruningReview (append-only audit)    │
         │ ApprovalDecision (pd-console only)   │
         └──────────────────────────────────────┘
```

| 阶段 | 组件 | 包 | 详见 |
|------|------|-----|------|
| 读模型 | 各 ReadModel 类 | core | `COMPONENTS.md` |
| pd-cli | 全部命令 | pd-cli | `COMPONENTS.md` |
| pd-console | 审批 UI | pd-console | `COMPONENTS.md` |

**关键不变量**：
- 读模型是**只读**的，禁止从读模型路径触发写
- 写 API 必须记录 `actor`（agent / human / system）
- 审批操作只能从 `pd-console` 入口进入，`pd-cli` 不得绕过

### 4.5 Pruning Pipeline（修剪流水线）

**目的**：清理已被更低层吸收或已无价值的原则，控制 Prompt 上下文压力。

```
[Ledger.active principles]
      │
      ▼
PruningReadModel.scan()  （只读，定期）
      │
      ▼
PruningSignal: 候选修剪集
      │
      ▼  （pd-cli / pd-console 展示）
[人工审查]
      │
      ▼
PruningReviewLog（已退役 2026-10-28）◄── 曾仅记录审计意图，不改 Ledger
      │
      ▼  （独立 issue 触发）
PruningAction（高风险，必须人工 approve + dry-run）
      │
      ▼
LedgerWriter.deprecate() / archive()
```

**关键不变量**（现状已落地）：
- `PruningReadModel` 不得修改 Ledger
- ~~`PruningReviewLog` 是 append-only 审计日志~~（2026-10-28 退役：写入方与唯一读取方随 legacy 注入块一起删除，遗留 `pruning_reviews.jsonl` 已无读者）
- `PruningAction` 至今**未实现**，等待独立 issue 推进
- 任何对 active 原则的状态变更必须可回滚

详见 `PRUNING_PIPELINE.md` 和 `DOMAIN_MODEL.md` §4。

---

## 5. 文档导航：想了解 X，应该读哪份

### 5.1 决策路径速查表

| 你的问题 | 入口文档 |
|---------|---------|
| 一个新概念该叫什么名字 | `GLOSSARY.md` → 标准术语词典 |
| 一段代码该放哪个包 | 本文 §2.2 + `COMPONENTS.md` |
| 一个新组件应该归到哪一层 | 本文 §3 + `COMPONENTS.md` |
| 怎么处理一个新错误 | `ERROR_ARCHITECTURE.md` |
| 数据存哪里 | `DATA_ARCHITECTURE.md` |
| 怎么观测某个流水线 | `OBSERVABILITY_ARCHITECTURE.md` |
| 一个新通道怎么接入激活 | `ACTIVATION_CHANNELS.md` |
| 性能怎么做约束 | `PERFORMANCE_BUDGETS.md` |
| 安全和工作区隔离 | `SECURITY_ARCHITECTURE.md` |
| Schema 升级怎么做 | `VERSIONING_AND_COMPATIBILITY.md` |
| 配置文件层级 | `CONFIGURATION_ARCHITECTURE.md` |

### 5.2 五条数据流的详细文档

| 数据流 | 主文档 | 相关 ADR |
|-------|-------|---------|
| Pain Pipeline | `INTERNALIZATION_PIPELINE.md` §2 | ADR-0001 |
| Internalization Pipeline | `INTERNALIZATION_PIPELINE.md` §3-4 | ADR-0003, ADR-0005 |
| Activation Pipeline | `ACTIVATION_CHANNELS.md` | ADR-0006 |
| Operations Pipeline | `COMPONENTS.md` + 各 ReadModel | ADR-0007 |
| Pruning Pipeline | `PRUNING_PIPELINE.md` | — |

### 5.3 战略层 vs 执行层

| 文档类型 | 关注点 | 代表文档 |
|---------|-------|---------|
| 战略蓝图（不易变） | "为什么" + "应该是什么" | `PD_System_Dynamics_Model.md`, ADR |
| 架构蓝图（中等稳定） | "由哪些部分构成" + "如何分层" | 本文 + `PD_SYSTEM_ARCHITECTURE.md` + `COMPONENTS.md` |
| 实现指南（频繁更新） | "代码怎么写" | `docs/maps/` + 各模块 README |

---

## 6. 横切约束（Cross-Cutting Constraints）

以下约束适用于所有四层、所有交付物、所有数据流。每一项都有专门文档详述（部分待建）。

### 6.1 安全（Security）

- **工作区隔离**：每个 PD 实例只操作 `workspaceDir` 范围内的文件，不得跨工作区
- **沙箱执行**：所有用户/LLM 提供的可执行代码（RuleHost implementations）必须在 `node:vm` 受限上下文中执行
- **PII 保护**：trajectory 数据中的用户消息必须经过 `pain-context-extractor` 脱敏处理
- **密钥管理**：API Key 通过环境变量传入，禁止落盘
- 详见：`SECURITY_ARCHITECTURE.md`

### 6.2 性能（Performance Budgets）

- **Hook 延迟预算**：`before_prompt_build` < 50ms, `before_tool_call` < 20ms
- **Runner 超时**：默认 5 分钟，可配置
- **SQLite 大小**：单工作区 state.db 上限 500MB（超限触发归档）
- **Ledger 文件**：单 ledger.json 上限 10MB
- 详见：`PERFORMANCE_BUDGETS.md`

### 6.3 幂等性（Idempotency）

- 所有跨进程触发的操作必须可幂等重试
- 幂等键（`idempotencyKey`）由调用方提供（`taskId:runId:painId` 等组合）
- Pain → Diagnostician 任务幂等：同一 `painId` 第二次触发返回缓存结果
- Candidate → Ledger 幂等：`existsForCandidate` 优先查询
- PIArtifact 写入幂等：`sourceTaskId + artifactKind` 为唯一键

### 6.4 可观测性（Observability）

- **三位一体**：Logs（结构化）+ Metrics（计数器）+ Traces（traceId 贯穿）
- **TelemetryEvent**：所有跨流水线事件统一格式（`packages/principles-core/src/telemetry-event.ts`，内部模块）
- **强制事件**：每个 Runner 必须发出 `*_task_leased` / `*_task_succeeded` / `*_task_failed`
- 详见：`OBSERVABILITY_ARCHITECTURE.md`

### 6.5 版本与兼容（Versioning）

- **Schema 版本号**：`RUNTIME_CONTRACT_SCHEMA_VERSION`（`'current'`，`packages/principles-core/src/runtime/schema-version.ts`）
- **Clean-Slate 期规则（当前生效，`AGENTS.md` §2A）**：无外部存量用户期，schema、CLI、配置或安装布局变更直接替换为单一当前路径并在同一变更中删除旧路径；未经 Owner 书面批准，禁止新增 `legacy` / `compat` / `fallback` / `backfill` 或历史数据迁移分支。
- **GA 后演进规则（Clean-Slate 期暂停生效）**：多版本共存、forward migration 与 `@deprecated` 周期见 `VERSIONING_AND_COMPATIBILITY.md`，仅在进入外部存量用户阶段后启用。
- 详见：`VERSIONING_AND_COMPATIBILITY.md`

### 6.6 可测试性（Testability）

- **架构守护测试**：`architecture-regression.test.ts` 检查层级依赖、命名禁区、duplicate writers
- **测试比例约定**：unit (70%) + integration (20%) + e2e (10%)
- **Property-based**：状态机转换必须有 property-based 测试
- **测试隔离**：每个测试必须使用独立的 tmp workspaceDir

---

## 7. 设计原则汇总

PD 在做架构决策时，按以下优先级判断：

1. **正确性 > 性能** —— 慢但正确，强于快但偶尔出错
2. **可观测性 > 自动化** —— 静默成功不如显式失败
3. **简单 > 通用** —— 不为不存在的需求做抽象
4. **本地 > 远程** —— 默认 SQLite + 文件，不引入网络依赖
5. **声明式 > 命令式** —— 状态用 schema 表达，不用 ad-hoc 字段
6. **代理优先 > 人优先** —— pd-cli 是日常路径，pd-console 是审计路径
7. **可组合 > 绑定** —— core 不绑定任何宿主框架
8. **守恒 > 增量** —— 删除冗余优于添加新代码

---

## 8. 关于变更

### 8.1 修改本文档的流程

- 本文是 SSoT，修改必须通过 PR
- PR 标题必须包含 `[OVERVIEW]` 标签
- PR 描述必须列出所有受影响的下游文档
- 至少需要一个架构维护者批准

### 8.2 与现有文档不一致时怎么办

| 场景 | 处理方式 |
|------|---------|
| 本文 vs ADR | ADR 是单点决策，本文是综合视图。冲突时通常本文滞后；要么修订本文，要么修订 ADR |
| 本文 vs 代码 | 代码是事实，本文是意图。冲突时检查：是代码偏离了意图？还是意图过时了？通过 PR 修订一方 |
| 本文 vs 其他架构文档 | 本文优先。其他文档需在 PR 同步修订 |

### 8.3 索引与归档

- 本目录的所有文档在 `README.md` 索引中维护
- 标记为 `Deprecated` 的文档保留 2 个 minor 版本后归档到 `archive/`
- 归档不删除，永久可追溯

---

## 9. 当前状态快照

- **已接通**：三宿主共享 Pain 入站与 Inbox（含 Snooze）；Consent 门控的纠偏关键词学习；Core 诊断/内化；Owner 审查与已验证通道；Service Host/Worker。
- **不能由代码状态推出**：某个真实安装的授权、scheduler readiness、模型凭证、宿主能力或长期效果。以该工作区证据与预注册验收为准。
- **未作为当前范围**：BALM、LRAS、完整 GAP/Goals、MissionScheduler 等 post-MVP 设计，以及退役的修剪写链路。最新事实以运行时契约和正式决定为准。

## 10. 关联 ADR 与设计文档

| ADR | 主题 | 状态 |
|-----|------|------|
| ADR-0001（Runtime V2 服务边界；该 ADR 文件已退役，不在本仓库） | Runtime V2 服务边界 | Accepted |
| ADR-0002（硬内化核心边界；该 ADR 文件已退役，不在本仓库） | 硬内化核心边界 | Accepted |
| ADR-0003（Peer Agent 状态机编排；该 ADR 文件已退役，不在本仓库） | Peer Agent 状态机编排 | Accepted |
| ADR-0004（L2 自动校正与回放；该 ADR 文件已退役，不在本仓库） | L2 自动校正与回放 | Accepted |
| [ADR-0005](../adr/0005-nocturnal-internalization-merger.md) | Nocturnal 与 Internalization Engine 合并 | Accepted |
| ADR-0006（5 通道混合激活机制；该 ADR 文件已退役，不在本仓库） | 5 通道混合激活机制 | Accepted |
| ADR-0007（pd-cli 与 pd-console 受众分离；该 ADR 文件已退役，不在本仓库） | pd-cli 与 pd-console 受众分离 | Accepted |
| ADR-0008 | Built-in Agent Lifecycle Manager（BALM）| Accepted |
| ADR-0009 | Long-Running Agent Session（LRAS）| Accepted |
| ADR-0010 | Goal-Aligned Pain Signal（GAP）| Accepted |
| ADR-0011 | Three-Tier Task Model and MissionScheduler | Accepted |
