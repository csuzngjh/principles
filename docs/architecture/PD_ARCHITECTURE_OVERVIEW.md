# PD 架构总览（PD Architecture Overview）

## PD v2 决策入口（2026-10-07，目标对齐待评审）

阅读路径：[ADR-0027：证据与投递](../adr/0027-principle-intervention-evidence-and-delivery-contract.md) → [ADR-0028：资产与演进](../adr/0028-owner-principle-assets-and-evolution.md) → [Phase 1 实施 SPEC §13](../archive/superpowers/specs/2026-08-principle-receipt-design.md#13-pd-v2-phase-1--evidence-foundation-spec)。ADR 状态以原文为准；目录位置不表示已接受或已实现。

Current Implementation 保留 workspace ledger 与既有管线；Phase 1 Added Concepts 增量连接事实记录；Future Target Model 才涉及 Owner Asset、版本/Binding 迁移和学习 Evaluation。原总览不因此变成已迁移的实现说明。数据与术语分别见 DATA_ARCHITECTURE、DOMAIN_MODEL、GLOSSARY 的分层增补。

新旧关系：ADR-0013 的自动归因/治理设计由 ADR-0027 接受后替代；ADR-0014 的 MVP-first 继续有效；ADR-0017 的单一实现和 ADR-0020 的宿主信任/关闭边界保留。安装 ADR-0023/0024 不变。私库旧同名文档是历史材料，不是第二份本轮 ADR。

> **状态**: Active / SSoT-ENTRY-POINT
> **最后更新**: 2026-11-19（补充当前后台生命周期事实与 Service Host 提案；实现状态以源码和 ADR 为准）
> **定位**: 整个 PD 项目的**唯一架构入口文档**。任何架构相关的疑问，先来这里。
> **一致性约束**: 本文档是 SSoT（Single Source of Truth）。其他架构文档必须与本文一致；冲突时以本文为准，并通过 PR 同步修订。

> **Runtime V2-only 修订（ADR-0012）**: Runtime V2 是唯一 forward execution path。旧 idle/night scheduler 与 Nocturnal business pipeline 已退役；文中仍出现的 `IdleTrigger`、sleep/nocturnal 调度描述属于历史设计，不是待实现能力。**当前源码事实**：OpenClaw Plugin 仍注册 `InternalizationAutoConsumerService`（Workspace timer chain）；Codex / WorkBuddy Worker 由 Companion 监督。它们不是旧 Nocturnal scheduler，但说明后台生命周期尚未统一。目标边界见 [PD Service Host Architecture SPEC](../specs/SPEC-PD-SERVICE-HOST-001.md)：调度与生命周期归 PD-owned Service Host，Host Adapter 只提供宿主事实和能力；架构已获 ADR-0020 §11.6 批准，实现未开始。
>
> **MVP-First 修订（ADR-0014）**: 首次种子客户验证只依赖 `prompt`、`code_tool_hook` / RuleHost、`defer_archive` 三个已实现通道。`SkillFileWriter`、Attribution、BALM、LRAS、GAP、MissionScheduler 均不得从本文件派工；重启只看 MVP 路线和 post-MVP 条件。
>
> **产品定义锚点**: 产品边界以 [`docs/product/PRODUCT_IDENTITY.md`](../product/PRODUCT_IDENTITY.md) 为准。本文只解释组件和数据流，不得将 PD 扩展为任务执行引擎、通用记忆层或通用工具修复框架。

## 当前后台服务生命周期事实与目标（2026-11-19）

### 当前实现（不是目标架构）

- Pain 提交经 Core 异步写入当前 Workspace 的 `.pd/state.db`，创建 pending Diagnostician task；提交入口不负责启动消费者。
- Codex / WorkBuddy：Companion 从安装清单读取 Workspace，监督 `pd codex worker` / `pd workbuddy worker` 子进程；Companion 真正退出时停止这些 Worker。
- OpenClaw：Plugin 在 Gateway 内注册 `InternalizationAutoConsumerService`，timer chain 随 Gateway 生命周期启停。
- `@principles/host-runtime` 已共享部分消费周期；Codex / WorkBuddy Worker Cycle 与 OpenClaw host-specific ports 仍各自存在。
- Web Console 有 backlog 与手动诊断 API，但手动路由启动子进程不等于通用后台调度。

### 目标架构（Architecture Approved，未实现）

[PD Service Host Architecture SPEC](../specs/SPEC-PD-SERVICE-HOST-001.md) 定义 PD-owned 的独立后台触发与恢复边界。V1 建议用户级 OS scheduler 触发有界 `pd service run-once`；Companion / Console 只观察和操作，宿主只提供 Hook、MCP、轨迹与授权能力。V1 不新增常驻通用 Daemon、数据库或任务队列。

**状态边界**：Service Host 架构已获 ADR-0020 §11.6 批准（Architecture Approved），但实现未开始；Companion 与 OpenClaw Gateway 仍是现有 Worker 生命周期所有者。迁移须按 SPEC §8.4 逐 Workspace 原子切换单一所有者，并完成无 UI / 无 Gateway 的真实安装验收（Production Cutover Gate）。

本文档回答四个问题：
1. PD 是什么？
2. PD 由哪些子系统构成？
3. 数据如何在子系统之间流转？
4. 想了解某个细节，应该读哪份文档？

---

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

PD 是一个 monorepo，由 Core、Host Adapter、CLI、Console、Companion、Installer 等多个交付包组成。下表列出主要边界；Service Host 架构已获 ADR-0020 §11.6 批准，尚未实现。包之间只允许**单向依赖**。

### 2.1 包依赖关系（强约束）

```
                    ┌──────────────────────┐
                    │   @principles/core   │
                    │  （Domain & Runtime） │
                    └──────────┬───────────┘
                               │ 单向依赖
            ┌──────────────────┼──────────────────┐
            │                  │                  │
   ┌────────▼─────────┐ ┌──────▼──────┐ ┌────────▼──────────┐
   │  openclaw-plugin │ │ @principles │ │  @principles/     │
   │   （Host Adapter）│ │   /pd-cli   │ │    pd-console     │
   │                  │ │  （for AI）  │ │     （for Human）  │
   └──────────────────┘ └─────────────┘ └───────────────────┘
```

**强约束（CI 守护，违反即拒）**：
- `@principles/core` 不得反向依赖任何包
- `openclaw-plugin` / `pd-cli` / `pd-console` 之间不得相互依赖
- 任何 host-specific 代码（OpenClaw API、Codex CLI 等）只能存在于 `openclaw-plugin` 或将来其他 adapter 包

### 2.2 主要交付物职责矩阵

| 包 / 组件 | 角色 | 主要受众 | 进程模型 | 当前拥有 | 目标边界 / 不拥有 |
|----|------|---------|---------|---------|---------|
| `@principles/core` | Domain & Runtime SDK | 其他包 | Library | 业务领域、状态机、Runner、Store、Read Model、Schema、BALM、LRAS、GAP、MissionScheduler | 宿主 API、UI、CLI、OS scheduler；不拥有进程生命周期 |
| `@principles/host-runtime` | Shared execution runtime | Worker Adapters | Library | host-neutral consumer cycle、恢复与共享执行编排 | UI、宿主 Gateway 生命周期、OS scheduler |
| `openclaw-plugin` | OpenClaw Host Adapter | OpenClaw Gateway | Plugin in-proc | Hook 桥接、PainSignal 捕获、Runtime Adapter；**当前仍注册 InternalizationAutoConsumerService** | Service Host 迁移后只保留宿主接入；不再拥有自动消费 timer |
| `@principles/pd-cli` | Agent / Operator CLI | AI 代理与 Owner | CLI process | 结构化 JSON 接口、读侧查询、低风险写操作、现有 Worker --once；目标增加 Service 命令入口 | 后台触发的长期所有权（由 Service Host 承担） |
| `@principles/pd-console` | Human Operator | Owner / 运维 / 研究员 | Local Web Server | 可视化 UI、审批、查询、显式手动操作 | 通用后台调度、Worker 监督、任务生命周期 |
| `pd-companion` | Desktop Operator | Owner | Electron app | 窗口、托盘、通知、Console 进程监督；**当前还监督 Codex / WorkBuddy Workers** | 目标架构中只观察 Service Host，不拥有 Worker 生命周期 |
| `@principles/service-host`（架构已批准，未实现） | PD-owned Service Host | Installer / CLI / Companion / Console | 用户级 OS scheduler + bounded run-once | 目标：Workspace 发现、后台触发、Worker 调度、恢复和健康状态 | **尚未实现**；不拥有领域规则、Task Store、宿主私有 API 或 Owner 审批 |

### 2.3 三个独立 deliverable 共用同一个 core

- **同一份 SQLite 数据库**（`{workspace}/.pd/state.db`）
- **同一份 Ledger 文件**（`{workspace}/.state/principle_training_state.json`）
- **同一份 PIArtifact Store**

但读写规则不同：

```
                  ┌──────────────┐
                  │  state.db    │
                  │  ledger.json │
                  │  artifacts/  │
                  └──┬─────┬──┬──┘
                     │     │  │
        ┌────────────┘     │  └────────────┐
        │ 读+写            │ 读+部分写       │ 读+部分写（含审批）
   ┌────▼────┐       ┌────▼─────┐     ┌────▼──────┐
   │ Plugin  │       │  pd-cli  │     │ pd-console│
   └─────────┘       └──────────┘     └───────────┘
```

写操作的并发安全由 `@principles/core` 内部的 `LeaseManager` + 原子写入保证（详见 `DATA_ARCHITECTURE.md`）。

---

## 3. 四层架构

PD 采用**四层架构**。从上到下：

```
┌────────────────────────────────────────────────────────────────────┐
│  Layer 4: Surface（表面层）                                         │
│  ┌────────────────────┐  ┌────────────────────┐                    │
│  │ pd-cli（for Agent）│  │ pd-console（for 人） │  ← 用户/代理交互   │
│  └────────────────────┘  └────────────────────┘                    │
└────────────────────────────────────────────────────────────────────┘
                              ▲
┌────────────────────────────────────────────────────────────────────┐
│  Layer 3: Host Integration（宿主集成层）                            │
│  ┌────────────────────────────────────────────────┐                │
│  │ openclaw-plugin                                 │                │
│  │  - Hooks (pain/gate/prompt/llm/lifecycle)      │ ← 平台桥接     │
│  │  - OpenClaw event / runtime adapter（不拥有调度）         │
│  │  - RuntimeAdapter (OpenClaw / Claude Code /    │                │
│  │    Codex / Gemini / opencode / Hermes 等)      │                │
│  └────────────────────────────────────────────────┘                │
└────────────────────────────────────────────────────────────────────┘
                              ▲
┌────────────────────────────────────────────────────────────────────┐
│  Layer 2: Domain Services & Runners（领域服务层）                   │
│  ┌──────────────────┬──────────────────┬───────────────────┐       │
│  │ Pain Pipeline    │ Internalization  │ Activation        │       │
│  │ (PainBridge,     │ Pipeline         │ Pipeline          │       │
│  │  Diagnostician,  │ (Dreamer→Trainer │ (5 Channel        │       │
│  │  Intake)         │  + Orchestrator) │  Dispatcher)      │       │
│  ├──────────────────┼──────────────────┼───────────────────┤       │
│  │ BALM             │ LRAS             │ GAP + Goals       │       │
│  │ (代理生命周期)    │ (长程会话)        │ (目标驱动信号)     │       │
│  └──────────────────┴──────────────────┴───────────────────┘       │
└────────────────────────────────────────────────────────────────────┘
                              ▲
┌────────────────────────────────────────────────────────────────────┐
│  Layer 1: Foundation（基础层）                                      │
│  ┌─────────────────────────────────────────────────────────────┐   │
│  │ Schema & Contracts │ Stores │ Read Models │ Error Categories │   │
│  │ (TypeBox)          │ (SQLite│ (immutable  │ (PDErrorCategory)│   │
│  │                    │  + JSON)│  views)    │                  │   │
│  └─────────────────────────────────────────────────────────────┘   │
└────────────────────────────────────────────────────────────────────┘
```

**层级约束（强约束，CI 守护）**：
- 高层依赖低层，禁止反向
- 同层之间依赖必须显式声明在 `COMPONENTS.md`
- Layer 1 和 2 全部位于 `@principles/core`，Layer 3 位于 `openclaw-plugin`，Layer 4 位于 `pd-cli` / `pd-console`

---

## 4. 五条核心数据流

PD 的所有运行时行为可以归为五条数据流。每条流有：明确的触发器、端到端步骤、产物、Owner、不变量。

### 4.1 Pain Pipeline（痛苦流水线）

**目的**：把代理的失败转化为结构化原则候选。

**信号源三层架构（GAP — Goal-Aligned Pain）**：

```
Layer 1: GAP 主信号（目标驱动）          ← 独立触发 Diagnostician
  mission_failed / mission_stalled
  okr_drift / decision_skipped / rework_loop

Layer 2: 用户反馈信号（强信号）           ← 独立触发 Diagnostician
  explicit_user_complaint / user_correction

Layer 3: 工具/系统失败（辅助信号）        ← 仅作为 Layer 1/2 的证据补充
  tool_failure / empathy_inferred          不独立触发 Diagnostician
```

**数据流**：

```
[GAP Signal / User Feedback / Tool Failure]
      │ Plugin Hook / GAP Generator / 用户显式反馈
      ▼
[PainSignal] ─────► emitPainDetectedEvent ─────► PainSignalBridge（trajectory.db: pain_events）
      │
      ▼
DiagnosticianRunner.run()  ◄──── PDRuntimeAdapter（LLM 调用，LRAS 长程会话）
      │
      ▼
DiagnosticianOutputV1
      │
      ▼
CandidateIntakeService.intake()
      │
      ▼
[LedgerPrinciple status=probation] ◄──── ledger.json
```

| 阶段 | 组件 | 包 | 详见 |
|------|------|-----|------|
| 信号捕获 | Hook + `pain-recorder` | plugin + core | `INTERNALIZATION_PIPELINE.md` §2 |
| 诊断 | `DiagnosticianRunner` | core | ADR-0001 |
| 摄入 | `CandidateIntakeService` | core | `DATA_ARCHITECTURE.md` |

**关键不变量**：
- `painId` 是唯一来源标识，可追溯
- 同一个 `painId` 重复进入是幂等的（`createDiagnosticianTaskId(painId)` 确定性映射）
- Diagnostician 失败必须留下 `PDRuntimeError`，不得静默吞没
- Ledger 写入是原子的（`atomicWriteFileSync`）

### 4.2 Internalization Pipeline（内化流水线）

**目的**：把 probation 候选**蒸馏**为可激活的实现工件（PIArtifact）。

```
[Ledger: probation principle]
      │
      ▼
IntakeToInternalizationBridge   ★ 关键桥接器（自动入队）
      │
      ▼
InternalizationOrchestrator.wakeOnce()
      │
      ▼
PIArtifactStore + TaskStore（同一个 state.db）
      │
      ▼  按 Job Graph 顺序执行
┌───────────────────────────────────────────────────────────┐
│ Dreamer ──► Philosopher ──► Scribe ──► Artificer          │
│            ──► Evaluator ──► RolloutReviewer ──► Trainer  │
└───────────────────────────────────────────────────────────┘
      │ 每个 Runner 都产出一个 PIArtifact
      ▼
[PIArtifact: validation_status=validated]
      │ RolloutReviewer 通过 → 可激活
      ▼
RolloutDecision: { autoActivate | requireApproval }
```

| 阶段 | 组件 | 包 | 详见 |
|------|------|-----|------|
| 入队 | `IntakeToInternalizationBridge`（已落地） | core | `INTERNALIZATION_PIPELINE.md` §3 |
| 编排 | `InternalizationOrchestrator` | core | ADR-0003 |
| Runner 执行 | 7 个 PeerRunner | core | ADR-0003 |
| 评估 | `Evaluator` + `RolloutReviewer` | core | `INTERNALIZATION_PIPELINE.md` §4 |

**关键不变量**：
- 每个 Runner 必须遵循 `lease → invoke → poll → validate → succeed/fail`
- 所有 Runner 必须通过 `PDRuntimeAdapter` 调用 LLM，禁止直连 SDK
- Runner 之间禁止直接调用，必须通过 TaskStore 入队
- PIArtifact 的 `validationStatus` 在 `pending → validated` 之前不得激活
- **当前实现**：触发生命周期分散在 OpenClaw Plugin 的 AutoConsumer Service 与 Companion 监督的 Codex / WorkBuddy Workers；Core / Host Runtime 提供执行周期和 `wakeOnce` 能力，但不拥有跨宿主进程生命周期。
- **目标架构（Architecture Approved，未实现）**：由 PD Service Host 统一触发和恢复；Host Adapter 不拥有后台调度。详见 `SPEC-PD-SERVICE-HOST-001.md`；ADR-0020 §11.6 已批准窄范围架构，实现按正常开发评审流程推进。

### 4.3 Activation Pipeline（激活流水线）★ 新增

**目的**：把 validated 的 PIArtifact 通过 5 个通道**实际作用于代理行为**。

```
[PIArtifact: validated, channel=X]
      │
      ▼
ActivationDispatcher（按 channel 路由）
      │
      ├──── channel=prompt          ──► [自动] LedgerWriter.activate()
      ├──── channel=defer_archive   ──► [自动] LedgerWriter.archive()
      ├──── channel=skill           ──► [可配置] SkillWriter.write()
      ├──── channel=code_tool_hook  ──► [必须人工审批] ApprovalQueue
      └──── channel=model_training  ──► [必须人工审批 + 二次确认]
                                        ApprovalQueue
                                              │
                                              ▼
                              [pd-console 人工审批]
                                              │
                                  approve     ▼     reject
                                     ┌────────┼────────┐
                                     ▼                 ▼
                            LedgerWriter.activate  RejectionFeedback
                                                       │
                                                       ▼
                                                  [回到内化流水线优化]
```

| 阶段 | 组件 | 包 | 详见 |
|------|------|-----|------|
| 调度 | `ActivationDispatcher`（基础版已落地） | core | `ACTIVATION_CHANNELS.md` |
| 通道实现 | `PromptWriter` / `DeferArchiveWriter` / `RuleHostWriter` 已落地；`SkillFileWriter` 为 stretch；`TrainingExporter` 不在 MVP | core | `ACTIVATION_CHANNELS.md` |
| 审批队列 | `ApprovalQueue` + `pd-console` Approvals 基础 UI/API | core + console | ADR-0006 |
| 拒绝反馈 | `RejectionFeedbackLoop` | core | ADR-0006 |

**关键不变量**：
- 默认安全策略：未明确为 `auto` 的通道必须经过人工审批
- 拒绝必须产生 `RejectionFeedback` 记录，不得静默丢弃
- 激活操作是原子的（`Ledger.principle.status = active` 与对应资源写入必须一致）
- 撤销激活（rollback）必须可追溯到批准人和批准时间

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

- **Schema 版本号**：`RUNTIME_V2_SCHEMA_VERSION`（语义化版本）
- **Schema 演化**：仅允许添加可选字段；删除/重命名字段需经 ADR 决议
- **数据迁移**：所有 schema 变更必须提供 forward migration（旧数据可读）
- **Deprecation 流程**：`@deprecated` JSDoc → 一个 minor 版本警告 → 下个 major 删除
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

## 9. 当前状态快照（实施进度）

> **注**：本节按月更新一次，反映架构落地进度。最后更新：2026-05-18

| 子系统 | 状态 | 主要 gap |
|-------|------|---------|
| Pain Pipeline | ✅ 完整 | 无 |
| Internalization Pipeline | ⚠️ 90% | Runtime V2 已通过 baseline/live/chaos 验证；仍需生产反馈闭环与 legacy/nocturnal/idle 执行退役 |
| Activation Pipeline | ⚠️ MVP proven-channel 已具备 | `ActivationDispatcher`、`PromptWriter`、`DeferArchiveWriter`、`RuleHostWriter`、`ApprovalQueue` 已落地；skill/training 不阻塞 MVP |
| Operations Pipeline | ⚠️ 80% | pd-console approvals 基础 UI/API 已落地；仍需 RejectionFeedback、二次确认、审批历史与更强审计 |
| Pruning Pipeline | ⚠️ 50% | PruningAction 未实现 |
| 横切约束 | ⚠️ 70% | 核心横切文档已建立；仍需文档-代码漂移守护与 invariant 编号覆盖 |
| 守护测试 | ⚠️ 70% | architecture-regression.test 已覆盖多条 Runtime V2/Activation 边界；仍需 AC-* / BALM-* / GAP-* / SCHED-* 编号化覆盖 |
| **BALM（代理生命周期）** | Deferred | ADR-0014 post-MVP conditional；不派工 |
| **LRAS（长程代理会话）** | Deferred | ADR-0014 post-MVP conditional；不派工 |
| **GAP（目标驱动信号）** | Partial / Deferred | 已有 pain capture 继续；Mission/Objective/GAP expansion 不派工 |
| **MissionScheduler（三层任务）** | Deferred | 仅 PD-owned explicit scheduling boundary 可继续 |

---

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
