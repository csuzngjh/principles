# PD 系统架构（System Architecture）

> **状态**：Active · 2026-12-05 校准。系统总览以 [PD Architecture Overview](PD_ARCHITECTURE_OVERVIEW.md) 为唯一入口；本文只负责物理路径与进程映射。旧调度历史见 [ADR-0012](../adr/0012-runtime-v2-standalone-scheduling-and-legacy-retirement.md)。

## 1. 文档定位

`PD_ARCHITECTURE_OVERVIEW.md` 回答**"PD 是什么、由什么构成、数据怎么流"**。

本文档回答更具体的问题：

- 包之间的物理依赖是什么样的？
- 各个层级具体有哪些代码目录？
- 进程模型是什么？
- 部署形态是什么？
- 我新增一个文件应该放哪里？

---

## 2. 包结构（Package Topology）

### 2.1 monorepo 结构

npm workspaces 由根 `package.json` 定义。以下是职责映射，不把 Docker/执行环境做成新架构层。

| 目录（均在 `packages/`） | 边界 |
| --- | --- |
| `principles-core`、`host-runtime` | Core 领域与持久化权威；三宿主共用的 host-neutral execution / I/O。 |
| `openclaw-plugin`、`codex-adapter`、`workbuddy-adapter` | 三个真实宿主的 Hook、证据与能力适配。 |
| `pd-cli`、`pd-console`、`pd-companion` | Agent/运维 CLI、Owner Console、桌面入口。 |
| `create-principles-disciple`、`install-layout` | 安装脚手架、部署和安装布局契约。 |
| `pd-mcp-server`、`pd-skills`、`website` | MCP、Skills 内容、项目网站。 |

### 2.2 公开入口

看各包的 `package.json` `exports` 与导出门禁；Core 的源码主目录是 `src/runtime/`，公开 Runtime 入口为 `@principles/core/runtime`。不要把名称 Runtime V2 翻译为已经不存在的源码目录或包子路径。

### 2.3 依赖方向

Host adapters 和操作面依赖共享 Runtime / Core，而不是反过来。同层允许 manifest 明确声明的安装、分发或操作面依赖；不能由此绕过公共契约去写另一个包的私有业务状态。Core 不依赖宿主 SDK，也不拥有调度。

## 3. 四层架构（详细映射）

### 3.1 Layer 1: Foundation（基础层）

- [Core Ledger](../../packages/principles-core/src/principle-tree-ledger.ts) 和 [Runtime Store](../../packages/principles-core/src/runtime/store/)：JSON 原子写入、SQLite、任务/运行状态和引证。
- [轨迹 schema](../../packages/principles-core/src/runtime/trajectory-schema.ts)：现行基线与显式迁移；旧版本禁止静默迁移。

### 3.2 Layer 2: Domain Services & Runners（领域服务层）

- [Core Runtime](../../packages/principles-core/src/runtime/)：Pain bridge、Candidate intake、角色输出校验与 pi-ai 适配。
- [Internalization](../../packages/principles-core/src/runtime/internalization/) 与 [Activation](../../packages/principles-core/src/runtime/activation/)：编排、两个阶段的任务、PIArtifact、Owner 审查和通道执行，见[流水线](INTERNALIZATION_PIPELINE.md)。无通用任务调度器。

### 3.3 Layer 3: Host Integration（宿主集成层）

| 现行源码入口 | 责任 |
| --- | --- |
| [OpenClaw 插件入口](../../packages/openclaw-plugin/src/index.ts)、[实际 Hooks](../../packages/openclaw-plugin/src/hooks/) | 注册 Prompt、Gate、Pain、轨迹等宿主回调；不注册聊天斜杠命令和旧夜间调度。 |
| [OpenClaw workspace core](../../packages/openclaw-plugin/src/core/AGENTS.md)、[Observer 定时外壳](../../packages/openclaw-plugin/src/service/correction-observer-service.ts) | Workspace、轨迹、日志、确认消费与纠偏优化适配。 |
| [Codex Worker](../../packages/codex-adapter/src/worker/workspace-worker.ts)、[WorkBuddy Worker](../../packages/workbuddy-adapter/src/worker/workspace-worker.ts) | 接入各宿主的轨迹和单工作区执行周期。 |
| [Host Runtime](../../packages/host-runtime/src/index.ts) | Pain 入站与 Inbox、共享学习/健康、受授权的周期、生产 RuleHost。宿主 adapter 不另建一套。 |

### 3.4 Layer 4: Surface（表面层）

#### 3.4.1 pd-cli

[CLI 入口](../../packages/pd-cli/src/index.ts)、[命令目录](../../packages/pd-cli/src/commands/) 与 [Service Host](../../packages/pd-cli/src/services/service-host/) 是现行路由。以命令自己的参数与退出码契约为准；高风险写入不得绕过 Owner 门禁。

#### 3.4.2 pd-console

[Server 入口](../../packages/pd-console/src/server/index.ts) 提供本机 UI/API；[Pain Inbox 路由](../../packages/pd-console/src/server/routes/pain-inbox.ts) 委托 host-runtime 执行延后、恢复和批准。默认生产端口为 3100，绑定受 loopback 守卫控制。[UI 源码](../../packages/pd-console/src/ui/)与[路由](../../packages/pd-console/src/server/routes/)不是持久化状态权威。

## 4. 进程模型

PD 系统在运行时分为以下进程：

### 4.1 OpenClaw Gateway 进程（包含 plugin）

Gateway 执行 OpenClaw Hooks、轨迹写入和宿主观察服务。内化任务的后台生命周期由 PD-owned Service Host 管理；纠偏观察 timer 不是内部化 scheduler。CLI 提供 `pd service run-once` 和宿主 Worker；由 Installer/OS scheduler 布置，工作区 ownership 与权限决定能否执行。

### 4.2 pd-cli 进程（短暂进程）

- 启动方式：`pd <command> [args]`
- 类型：单次执行后退出
- 责任：
  - 执行单条命令
  - 读 / 写 state.db / ledger.json
  - 通过 PDRuntimeAdapter 调用 LLM（如果是 `pd diagnose run` / `pd runtime internalization-run-once` 等）
- 并发：多个 pd-cli 进程可同时运行，靠 SQLite 锁 + LeaseManager 协调

### 4.3 pd-console 进程（长生命周期）

- 启动方式：`pd-console serve` 或 `npx pd-console`
- 类型：本地 Web Server
- 责任：
  - 提供 Web UI
  - 读 state.db / ledger.json
  - 通过 ApprovalQueue 写审批决策
- 进程数：通常一个工作区一个 server

### 4.4 进程间协调

同一工作区共享 SQLite 状态库、轨迹库与原子写入的 Ledger，不复制跨进程真值。Service Host 使用独占协调锁及 workspace ownership；Worker 的任务申请和完成使用 Core 的租约与持久化状态转换。Console 的授权操作通过共享写入服务，不直接编辑数据库。详见[数据架构](DATA_ARCHITECTURE.md)。

## 5. 部署形态

### 5.1 本地开发模式（默认）

```
开发者机器
├── ~/.openclaw/extensions/principles-disciple/   ← Plugin 安装位置
├── ~/.openclaw/workspace-main/                   ← 默认工作区
│   ├── .pd/state.db
│   └── .state/
└── PD CLI 通过 npm 全局安装或项目本地安装
```

### 5.2 多工作区

```
开发者机器
├── workspace-A/.pd/state.db        ← 项目 A 的 PD 状态
├── workspace-B/.pd/state.db        ← 项目 B 的 PD 状态
└── 共享：~/.openclaw/extensions/principles-disciple/
```

每个工作区独立维护自己的 state.db / ledger / artifacts。目标边界是由 PD 专属配置/SDK 明确提供 workspace；不得为执行 Runtime V2 继续扩建依赖 OpenClaw 当前上下文的发现逻辑。

### 5.3 CI/CD 模式

```
CI 环境
├── 单独运行 pd-cli 命令做检查
│   - pd runtime-canary  （运行健康度 canary）
│   - pd runtime-uat     （UAT 测试）
│   - pd schema-conformance-check
└── 不运行 plugin / console
```

### 5.4 Pi-AI 集成模式（实验）

```
开发者机器
├── PD 工作区（与本地模式相同）
└── PiAiRuntimeAdapter 直接调用外部 LLM API
```

适用于不依赖 OpenClaw 的脱机场景。

---

## 6. 数据存储分布

### 6.1 状态数据库（state.db）

物理位置：`{workspace}/.pd/state.db`

详见 `DATA_ARCHITECTURE.md` §2.1。包含的表：

```sql
tasks
runs
commits
candidates
artifacts
pi_artifacts
events                            -- TelemetryEvent 流
approvals                         ✅ 基础版已落地（pending/approve/reject/cancel/list）
rejection_feedbacks               ★ 待建
history (各 history 子表)
trajectory
correction_audit_events           ★ ADR-0004
```

### 6.2 Ledger（JSON）

物理位置：`{workspace}/.state/principle_training_state.json`

```json
{
  "trainingStore": { ... legacy ... },
  "_tree": {
    "principles": { "P_001": {...}, ... },
    "rules": { "R_001_a": {...}, ... },
    "implementations": { "IMPL_001_a_hook": {...}, ... },
    "metrics": { ... },
    "lastUpdated": "..."
  }
}
```

### 6.3 工件与宿主状态

PIArtifact 是 Core 持久化工件；宿主轨迹和 Pain Inbox 使用 `.state/trajectory.db`。`.state/correction_keywords.json` 和 `.state/signal-health.json` 是共享纠偏状态，并非原则 Ledger 或配置开关。已批准的通道结果通过 Core writer 持久化；历史 Training Export 和旧插件编译器目录不是现役工件布局。

## 7. 配置层级

PD 的用户配置是**单文件** `{workspace}/.pd/config.yaml`（ADR-0016，详见 `CONFIGURATION_ARCHITECTURE.md`——其中"历史设计/未实施"章节保留了早期多层方案的记录）：

```
1. 内置默认值（代码常量，Core 的配置默认值）
       ↓ 覆盖
2. {workspace}/.pd/config.yaml（含 feature flags）
       ↓ 覆盖
3. 命令行参数（pd-cli）
```

环境变量覆盖（PD_* 前缀）与 per-domain yaml（activation/internalization/runtime-scheduling/gfi/runtime）为**未实施的历史设计**，现网不存在对应文件；引用它们的规划段落见 CONFIGURATION_ARCHITECTURE.md §5/§9。

---

## 8. 跨流水线数据流（端到端示例）

以 OpenClaw 为例：工具结果从 [Pain Hook](../../packages/openclaw-plugin/src/hooks/pain.ts) 携带宿主证据进入共享入站。待审项由 [Pain Inbox](../../packages/host-runtime/src/pain-inbox.ts) 显示；Owner 可批准、忽略或延后。正式提交才进入持久化诊断任务。Service Host 驱动工作区 Worker；Core 编排分阶段诊断、候选/原则工件与审批。后续注入或规则执行须在实际宿主留下对应证据，不能仅凭工件存在断定已生效。

Codex / WorkBuddy 走同一领域流程，宿主采集和能力不同。完整语义、路由图及 Owner 门禁见[内化流水线](INTERNALIZATION_PIPELINE.md)。

## 9. 旧文档与本文档的对照

| 旧文档 | 旧设计 | 本文档对应 |
|-------|-------|-----------|
| 旧 `PD_SYSTEM_ARCHITECTURE.md`（2026-05-09）| 3 层 | 4 层（Layer 1-4），更精确 |
| `2026-04-21-pd-runtime-agnostic-architecture-v2.md` | 4 层 | 与本文档大体一致，本文档是其更新版 |
| `pd-task-manager.md` | PDTask 概念 | 已被 TaskRecord + Runtime V2 explicit scheduling 取代 |

---

## 10. 实施进度对照

现役/退役状态以[系统总览](PD_ARCHITECTURE_OVERVIEW.md#9-当前状态快照)及[索引](README.md)为准，不保留旧百分比或将已删除模块列为待迁移。

## 11. 关联文档

| 文档 | 关系 |
|------|------|
| [`PD_ARCHITECTURE_OVERVIEW.md`](./PD_ARCHITECTURE_OVERVIEW.md) | 上层视图与本文档互补 |
| [`COMPONENTS.md`](./COMPONENTS.md) | 组件级目录，本文档是结构级视图 |
| [`INTERNALIZATION_PIPELINE.md`](./INTERNALIZATION_PIPELINE.md) | 流水线设计 |
| [`ACTIVATION_CHANNELS.md`](./ACTIVATION_CHANNELS.md) | 通道详细 |
| [`DATA_ARCHITECTURE.md`](./DATA_ARCHITECTURE.md) | 数据存储 |
| [`ERROR_ARCHITECTURE.md`](./ERROR_ARCHITECTURE.md) | 错误体系 |
| [`GLOSSARY.md`](./GLOSSARY.md) | 术语 |
| ADR-0001/0003/0005/0006 | 决策依据 |

---

## 12. 维护规则

### 12.1 何时需要修改本文档

- 新增 / 删除一个**包**（极少）
- 新增 / 删除一个**层**（极少，需 ADR）
- 调整**包之间的依赖关系**（需 ADR）
- 调整**进程模型**（需 ADR）
- 新增 / 删除 / 重组**主要目录**（修订）

### 12.2 何时不需要改本文档

- 新增 / 修改一个组件 → 改 `COMPONENTS.md`
- 新增 / 修改一条数据流 → 改 `INTERNALIZATION_PIPELINE.md` 或对应文档
- 新增一个新文件 → 不需要除非影响目录结构理解

### 12.3 PR 标签

修改本文档的 PR 必须含 `[ARCHITECTURE]` 标签。
