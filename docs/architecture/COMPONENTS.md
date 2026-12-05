# PD 组件目录（Components Catalog）

> **状态**: Active
> **最后更新**: 2026-05-15
> **定位**: PD 系统**所有架构组件**的扁平索引。每个组件有清晰的 owner、契约、不变量。
> **关联**: `PD_ARCHITECTURE_OVERVIEW.md`（层级视图）, `GLOSSARY.md`（术语）

本文档以**表格形式**列出 PD 的所有组件。每个组件至少要回答：
- 它在哪一层、哪个包
- 输入和输出是什么
- 谁是 owner、状态如何
- 不变量与禁止行为
- 当前实现状态

新增/修改组件必须**先更新本目录**，再写代码。

---

## 1. 组件分类

PD 系统有 5 类组件：

| 类型 | 标识 | 定义 |
|-----|------|------|
| Service | 🔵 Service | 长期存在的业务逻辑封装，有内部状态 |
| Runner | 🟢 Runner | Internalization Pipeline 中的 Peer Runner |
| Store | 🟡 Store | 持久化存储抽象（CRUD） |
| ReadModel | 🟣 ReadModel | 只读视图聚合 |
| Adapter | 🔴 Adapter | 外部系统/平台桥接 |
| Bridge | 🟠 Bridge | 跨阶段衔接（事件 → 任务 / 工件 → 激活） |
| Hook | ⚫ Hook | 平台事件回调 |
| Writer | 🟤 Writer | 通道激活写入器 |
| Schema | 📋 Schema | 数据契约（TypeBox） |
| Util | 🔧 Util | 纯工具函数（无状态） |

---

## 2. Layer 1: Foundation（基础层）

### 2.1 Schema 与契约

| 组件 | 类型 | 包 | 定义位置 | 输入 | 输出 | Owner | 状态 |
|------|-----|----|----|----|----|-------|------|
| `PainSignalSchema` | 📋 Schema | core | `pain-signal.ts` | n/a（schema） | TypeBox schema | core | ✅ |
| `TelemetryEventSchema` | 📋 Schema | core | `telemetry-event.ts` | n/a | TypeBox schema | core | ✅ |
| `AgentSpecSchema` | 📋 Schema | core | `runtime/agent-spec.ts` | n/a | TypeBox schema | core | ✅ |
| `RuntimeProtocolSchemas` | 📋 Schema | core | `runtime/runtime-protocol.ts` | n/a | RunHandle/Status/Input | core | ✅ |
| `TaskRecord` schema | 📋 Schema | core | `runtime/task-status.ts` | n/a | TaskRecord type | core | ✅ |
| `PITaskRecord` schema | 📋 Schema | core | `runtime/internalization/peer-runner-contracts.ts` | n/a | PITaskRecord type | core | ✅ |
| `PIArtifact` schema | 📋 Schema | core | `runtime/internalization/pi-artifact.ts` | n/a | PIArtifact type | core | ✅ |
| `DiagnosticianOutputV1Schema` | 📋 Schema | core | `runtime/diagnostician-output.ts` | n/a | TypeBox schema | core | ✅ |
| `*RunnerOutputV1Schema`（7 个） | 📋 Schema | core | —（无现役文件） | n/a | TypeBox schemas | core | ✅ |
| `PDErrorCategory` | 📋 Schema | core | `runtime/error-categories.ts` | n/a | enum + map | core | ✅ |
| `LedgerPrincipleEntry` schema | 📋 Schema | core | `runtime/candidate-intake.ts` | n/a | type | core | ✅ |
| `CorrectionProposal` schema | 📋 Schema | core | `runtime/internalization/correction-proposal.ts` | n/a | TypeBox schema | core | ✅ |
| `GoldenTrace` schema | 📋 Schema | core | —（无现役文件） | n/a | TypeBox schema | core | ✅ |
| `ApprovalRecord` type | 📋 Schema | core | `runtime/activation/activation-types.ts` | n/a | TS contract（TypeBox schema 待补） | core | ⚠️ 部分 |

### 2.2 Stores

| 组件 | 类型 | 包 | 文件 | 持久化 | 操作 | 不变量 | 状态 |
|------|-----|----|----|----|----|------|------|
| `TaskStore` (Sqlite/Memory) | 🟡 Store | core | `runtime/store/task/` | state.db | CRUD + listByStatus | 状态机转移须经 IdempotentTransitions | ✅ |
| `RunStore` (Sqlite/Memory) | 🟡 Store | core | `runtime/store/run/` | state.db | CRUD + listByTask | 1 Task : N Runs | ✅ |
| `CommitStore` (Sqlite/Memory) | 🟡 Store | core | `runtime/store/commit/` | state.db | CRUD | append-only | ✅ |
| `CandidateStore` (Sqlite/Memory) | 🟡 Store | core | `runtime/store/candidate/` | state.db | CRUD + listByTask | candidate.status 状态机 | ✅ |
| `ArtifactStore` (Sqlite/Memory) | 🟡 Store | core | `runtime/store/artifact/` | state.db | CRUD | artifact 不可变 | ✅ |
| `PIArtifactStore` | 🟡 Store | core | `runtime/internalization/pi-artifact-store.ts` | state.db | upsert + listBySourceTaskId | (sourceTaskId, artifactKind) 幂等 | ✅ |
| `TrajectoryLocator` | 🟡 Store | core | `runtime/store/trajectory/` | state.db | locate by 多种维度 | read-only 后 hydrate | ✅ |
| `HistoryQuery` | 🟡 Store | core | `runtime/store/history/` | state.db | bounded query + 分页 | 不允许无 bound 的 scan | ✅ |
| `ContextAssembler` | 🟡 Store | core | `runtime/store/context/` | state.db | assemble(taskId) | output 可序列化 | ✅ |
| `LedgerStore`（基于 JSON） | 🟡 Store | core | `principle-tree-ledger.ts` | `principle_training_state.json` | mutateLedger 包装 | atomic write only | ✅ |
| `ApprovalStore` | 🟡 Store | core | `runtime/activation/sqlite-approval-store.ts` / `memory-approval-store.ts` | state.db / memory | CRUD | (artifactId, channel) 确定性 approvalId | ✅ |
| `RejectionFeedbackStore` | 🟡 Store | core | —（无现役文件） | state.db | append-only | 不可修改 | ❌ 待建 |
| `RuntimeStateManager` | 🟡 Store（聚合） | core | `runtime/store/runtime-state-manager.ts` | state.db | task / run / candidate / artifact 统一入口 | LeaseManager 包装 | ✅ |
| `LeaseManager` | 🟡 Store（辅助） | core | `runtime/store/lifecycle/lease-manager.ts` | state.db | acquireLease / releaseLease | TTL 强制 | ✅ |
| `RecoverySweep` | 🟡 Store（辅助） | core | `runtime/store/lifecycle/recovery-sweep.ts` | state.db | sweep expired leases | 幂等 | ✅ |
| `RetryPolicy` | 🟡 Store（辅助） | core | `runtime/store/lifecycle/retry-policy.ts` | n/a | shouldRetry(task) | 永久错误集合固定 | ✅ |
| `StoreEventEmitter` | 🟡 Store（辅助） | core | `runtime/store/event-emitter.ts` | state.db: events | emitTelemetry | 异步可丢失允许 | ✅ |

### 2.3 Read Models

| 组件 | 类型 | 包 | 文件 | 输入 | 输出 | 副作用 | 状态 |
|------|-----|----|----|----|----|------|------|
| `PainChainReadModel` | 🟣 ReadModel | core | `runtime/pain-chain-read-model.ts` | painId | 完整链 trace | 无 | ✅ |
| `InternalizationQueueReadModel` | 🟣 ReadModel | core | `runtime/internalization-queue-read-model.ts` | n/a | 队列健康快照 | 无 | ✅ |
| `PruningReadModel` | 🟣 ReadModel | core | `runtime/pruning-read-model.ts` | n/a | PruningSignal[] | 无 | ✅ |
| `OperatorHealthReadModel` | 🟣 ReadModel | core | `runtime/operator-health-read-model.ts` | n/a | 整体健康 | 无 | ✅ |
| `LifecycleReadModel` | 🟣 ReadModel | core | `runtime/internalization/lifecycle-read-model.ts` | principleId | 生命周期 evidence | 无 | ✅ |
| `SchemaConformanceReadModel` | 🟣 ReadModel | core | `runtime/schema-conformance-read-model.ts` | n/a | schema 一致性报告 | 无 | ✅ |
| `InternalizationChainIntegrityReadModel` | 🟣 ReadModel | core | `runtime/internalization-chain-integrity-read-model.ts` | n/a | 断链检测 | 无 | ✅ |
| `ApprovalQueueReadModel` | 🟣 ReadModel | core | `runtime/activation/approval-queue.ts` + store list APIs | filter | ApprovalRecord[] | 无 | ⚠️ 基础版 |
| `ActivationStatusReadModel` | 🟣 ReadModel | core | —（无现役文件） | idempotencyKey | 激活状态 | 无 | ✅ |
| ~~`GfiWorkspaceReadModel`~~ | — | — | 已删除（GFI-COMPLETE-REMOVAL-001，SPEC §2） | — | — | — | ❌ 已退役 |

### 2.4 Util / Pure Functions

| 组件 | 类型 | 包 | 文件 | 用途 | 状态 |
|------|-----|----|----|----|------|
| `atomicWriteFileSync` | 🔧 Util | core | `io.ts` | 原子文件写入 | ✅ |
| `resolvePainFlagPath` | 🔧 Util | core | —（无现役文件） | 路径解析 | ✅ |
| `validateRuleImplementationCandidate` | 🔧 Util | core | `runtime/internalization/rule-code-validator.ts` | 代码安全校验 | ✅ |
| `checkForbiddenPatterns` | 🔧 Util | core | `runtime/internalization/rule-code-validator.ts` | 禁用模式检测 | ✅ |
| `mergeDecisions` | 🔧 Util | core | `runtime/internalization/rule-host-evaluator.ts` | RuleHost 决策合并 | ✅ |
| `createRuleHostHelpers` | 🔧 Util | core | `runtime/internalization/rule-host-helpers.ts` | RuleHost 沙箱辅助 | ✅ |
| `recommendLifecycleRoute` | 🔧 Util | core | `runtime/internalization/routing-policy.ts` | 路由决策 | ✅ |
| `decideInternalizationRoute` | 🔧 Util | core | `runtime/internalization/internalization-route.ts` | recommendation kind → route | ✅ |
| `assessDeprecatedReadiness` | 🔧 Util | core | `runtime/internalization/deprecated-readiness.ts` | 评估归档准备度 | ✅ |
| `computeRuleMetrics` | 🔧 Util | core | `runtime/internalization/lifecycle-metrics.ts` | 规则覆盖率计算 | ✅ |
| `replayGoldenTrace` | 🔧 Util | core | `runtime/golden-trace-replay-validator.ts` | GoldenTrace 回放 | ✅ |
| `validateProposedParams` | 🔧 Util | core | `runtime/internalization/correction-proposal.ts` | 校正参数校验 | ✅ |

---

## 3. Layer 2: Domain Services & Runners（领域服务层）

### 3.1 Pain Pipeline 组件

| 层 | 代码入口 | 当前职责 |
| --- | --- | --- |
| Shared ingress | [host-runtime](../../packages/host-runtime/src/index.ts) | 汇聚宿主候选、遵守工作区授权；Owner 可通过 Inbox 决策。 |
| Pain Inbox | [pain-inbox.ts](../../packages/host-runtime/src/pain-inbox.ts) | 三宿主候选、批准/忽略、Snooze 与恢复，不伪造诊断。 |
| Core Pain | [pain-to-principle-service.ts](../../packages/principles-core/src/runtime/pain-to-principle-service.ts)、[pain-signal-bridge.ts](../../packages/principles-core/src/runtime/pain-signal-bridge.ts) | 规范入站与任务交接。 |
| Core diagnosis | [split-diagnostician-runner.ts](../../packages/principles-core/src/runtime/internalization/split-diagnostician-runner.ts) | 分阶段诊断（`diag_rootcause`、`diag_distiller`、`diag_router`），独立于后续 Peer Runner。 |

### 3.2 Internalization Pipeline 组件

#### 3.2.1 编排与桥接

| 组件 | 类型 | 包 | 文件 | 输入 | 输出 | 状态 |
|------|-----|----|----|----|----|------|
| `InternalizationOrchestrator` | 🔵 Service | core | `runtime/internalization/internalization-orchestrator.ts` | taskKind? | WakeOnceResult | ✅ |
| `IntakeToInternalizationBridge` | 🟠 Bridge | core | `runtime/internalization/intake-to-internalization-bridge.ts` | ProbationCreatedInput | BridgeResult | ✅ 已落地 |
| `InternalizationStateMachine` | 🔧 Util | core | `runtime/internalization/internalization-state-machine.ts` | task / dependencies | gate decision | ✅ |
| `InternalizationJobGraph` | 🔧 Util | core | `runtime/internalization/internalization-job-graph.ts` | n/a | ALLOWED_EDGES | ✅ |
| `InternalizationIntegrityRemediation` | 🔵 Service | core | `runtime/internalization-integrity-remediation.ts` | broken link | remediation | ✅ |

#### 3.2.2 现役 Peer Runner

| Runner | 类型 | 包 | 文件 | 输入工件 | 输出工件 | 状态 |
|--------|-----|----|----|---------|---------|------|
| `DreamerRunner` | 🟢 Runner | core | `runtime/internalization/dreamer-runner.ts` | LedgerPrincipleEntry | PIArtifact(principle) | ✅ MVP-Core |
| `PhilosopherRunner` | 🟡 Runner | core | `runtime/internalization/philosopher-runner.ts` | DreamerOutput | PIArtifact(principle) | ✅ 完整链路径 |
| `ScribeRunner` | 🟢 Runner | core | `runtime/internalization/scribe-runner.ts` | PhilosopherOutput | PIArtifact(principle) | ✅ MVP-Core |
| `ArtificerRunner` | 🟢 Runner | core | `runtime/internalization/artificer-runner.ts` | ScribeOutput | PIArtifact(rule) | ✅ MVP-Core |
| `EvaluatorRunner` | 🟡 Runner | core | `runtime/internalization/evaluator-runner.ts` | ArtificerOutput | PIArtifact(rule) | ✅ RuleCode 评估路径 |
| `RolloutReviewerRunner` | 🟡 Runner | core | `runtime/internalization/rollout-reviewer-runner.ts` | EvaluatorOutput | PIArtifact(rule) + 建议；不能代替 Owner 批准 | ✅ 完整链路径 |

#### 3.2.3 Runner 输出 Validator（每 Runner 一个）

| Validator | 类型 | 包 | 文件 | 输入 | 输出 | 状态 |
|-----------|-----|----|----|----|----|------|
| `DefaultDiagnosticianValidator` | 🔵 Service | core | `runtime/runner/default-validator.ts` | DiagnosticianOutputV1 | ValidationResult | ✅ |
| `DefaultDreamerValidator` | 🔵 Service | core | `runtime/internalization/dreamer-output.ts` | DreamerOutput | ValidationResult | ✅ |
| `DefaultPhilosopherValidator` | 🔵 Service | core | `runtime/internalization/philosopher-output.ts` | PhilosopherOutput | ValidationResult | ✅ |
| `DefaultScribeValidator` | 🔵 Service | core | `runtime/internalization/scribe-output.ts` | ScribeOutput | ValidationResult | ✅ |
| `DefaultArtificerValidator` | 🔵 Service | core | `runtime/internalization/artificer-output.ts` | ArtificerOutput | ValidationResult | ✅ |
| `DefaultEvaluatorValidator` | 🔵 Service | core | `runtime/internalization/evaluator-output.ts` | EvaluatorOutput | ValidationResult | ✅ |
| `DefaultRolloutReviewerValidator` | 🔵 Service | core | `runtime/internalization/rollout-reviewer-output.ts` | RolloutReviewerOutput | ValidationResult | ✅ |

#### 3.2.4 Prompt Builders

| 组件 | 包 | 文件 | 状态 |
|------|----|----|------|
| `DiagnosticianPromptBuilder` | core | `runtime/diagnostician-prompt-builder.ts` | ✅ |
| `DreamerPromptBuilder` | core | `runtime/internalization/dreamer-prompt-builder.ts` | ✅ |
| `PhilosopherPromptBuilder` | core | `runtime/internalization/philosopher-prompt-builder.ts` | ✅ |
| `ScribePromptBuilder` | core | `runtime/internalization/scribe-prompt-builder.ts` | ✅ |
| `ArtificerPromptBuilder` | core | `runtime/internalization/artificer-prompt-builder.ts` | ✅ |
| `EvaluatorPromptBuilder` | core | `runtime/internalization/evaluator-prompt-builder.ts` | ✅ |
| `RolloutReviewerPromptBuilder` | core | `runtime/internalization/rollout-reviewer-prompt-builder.ts` | ✅ |

### 3.3 Activation Pipeline 组件

| 组件 | 类型 | 包 | 文件 | 输入 | 输出 | 状态 |
|------|-----|----|----|----|----|------|
| `ActivationDispatcher` | 🔵 Service | core | `runtime/activation/activation-dispatcher.ts` | DispatchInput | DispatchResult | ✅ 基础版 |
| `ApprovalQueue` | 🔵 Service | core | `runtime/activation/approval-queue.ts` | enqueue/approve/reject | ApprovalRecord | ✅ 基础版（4 状态） |
| `PromptWriter` | 🟤 Writer | core | `runtime/activation/low-risk-writers.ts` | PIArtifact | ActivationOutcome | ✅ 基础版 |
| `DeferArchiveWriter` | 🟤 Writer | core | `runtime/activation/low-risk-writers.ts` | PIArtifact | ActivationOutcome | ✅ 基础版 |
| `RuleHostWriter` | 🟤 Writer | core | `runtime/activation/writers/rule-host-writer.ts` | PIArtifact | ActivationOutcome | ✅ 基础版（PRI-146 / 174 / 185） |

### 3.4 Pruning Pipeline 组件

| 组件 | 类型 | 包 | 文件 | 输入 | 输出 | 状态 |
|------|-----|----|----|----|----|------|
| `PruningReadModel` | 🟣 ReadModel | core | `runtime/pruning-read-model.ts` | n/a | PruningSignal[] | ✅ |
| `PruningReviewLog` | 🟡 Store | core | — | review record | append-only | ⚠️ 已退役（2026-10-28，随 legacy 注入块删除）|
| `PruningMask` | 🔧 Util | core | — | ledger + reviews | maskedSet | ⚠️ 已退役（2026-10-28，掩码唯一消费者是 legacy 注入块）|
| `PruningAction`（未来） | 🔵 Service | core | TBD | review approved | ledger mutation | ❌ 未规划 |

### 3.5 Runtime Adapters

| 组件 | 类型 | 包 | 文件 | 状态 |
|------|-----|----|----|------|
| `PDRuntimeAdapter` interface | 📋 Schema | core | `runtime/runtime-protocol.ts` | ✅ |
| `PiAiRuntimeAdapter` | 🔴 Adapter | core | `runtime/adapter/pi-ai-runtime-adapter.ts` | ✅ |
| `TestDoubleRuntimeAdapter` | 🔴 Adapter | core | `runtime/adapter/test-double-runtime-adapter.ts` | ✅ |
| `PrincipleTreeLedgerAdapter` | 🔴 Adapter | core | `runtime/adapter/principle-tree-ledger-adapter.ts` | ✅ |

模型后端与宿主 adapter 不同；现行内置 agent 后端是 pi-ai。下列 post-MVP 条目只用于追溯设计，不是派工或代码位置。

### 3.8 BALM — Built-in Agent Lifecycle Manager（ADR-0008）

> 统一管理 PD 内置代理的身份、提示词、工具、工作流、后端路由和版本。

| 组件 | 类型 | 包 | 文件 | 输入 | 输出 | 状态 |
|------|-----|----|----|----|----|------|
| `BuiltInAgentRegistry` | 🔵 Service | core | —（无现役文件） | agentId | AgentManifest | ❌ 待建 |
| `AgentManifest` schema | 📋 Schema | core | —（无现役文件） | n/a | TypeBox schema | ❌ 待建 |
| `AgentRuntimeResolver` | 🔵 Service | core | —（无现役文件） | agentId + caps | PDRuntimeAdapter | ❌ 待建 |
| `AgentLoader` | 🔵 Service | core | —（无现役文件） | agentId + runtimeKind | AgentBundle | ❌ 待建 |
| `AgentVersioning` | 🔵 Service | core | —（无现役文件） | agentId + samples | EvalResult | ❌ 待建 |
| `diagnostician.agent.yaml` | 📋 Schema | core | `runtime/agents/definitions/diagnostician.agent.yaml` | n/a | AgentManifest | ❌ 待建 |
| `dreamer.agent.yaml` | 📋 Schema | core | `runtime/agents/definitions/dreamer.agent.yaml` | n/a | AgentManifest | ❌ 待建 |
| `philosopher.agent.yaml` | 📋 Schema | core | `runtime/agents/definitions/philosopher.agent.yaml` | n/a | AgentManifest | ❌ 待建 |
| `scribe.agent.yaml` | 📋 Schema | core | `runtime/agents/definitions/scribe.agent.yaml` | n/a | AgentManifest | ❌ 待建 |
| `artificer.agent.yaml` | 📋 Schema | core | `runtime/agents/definitions/artificer.agent.yaml` | n/a | AgentManifest | ❌ 待建 |
| `evaluator.agent.yaml` | 📋 Schema | core | `runtime/agents/definitions/evaluator.agent.yaml` | n/a | AgentManifest | ❌ 待建 |
| `rollout-reviewer.agent.yaml` | 📋 Schema | core | `runtime/agents/definitions/rollout-reviewer.agent.yaml` | n/a | AgentManifest | ❌ 待建 |
| `trainer.agent.yaml` | 📋 Schema | core | `runtime/agents/definitions/trainer.agent.yaml` | n/a | AgentManifest | ❌ 待建 |

**不变量**：
- `BALM-1`：所有内置代理必须有 manifest，禁止匿名 Peer Runner
- `BALM-2`：Peer Runner 不得直接 import Adapter 实现，必须通过 BALM 解析
- `BALM-3`：Agent prompt 必须从 manifest 加载，不得硬编码

### 3.9 LRAS — Long-Running Agent Session（ADR-0009）

> 代理持续工作直到完成的会话模型。10 分钟起步，有检查点、自校验工具、错误日志回灌。

| 组件 | 类型 | 包 | 文件 | 输入 | 输出 | 状态 |
|------|-----|----|----|----|----|------|
| `AgentSession` | 🔵 Service | core | —（无现役文件） | taskId + agentBundle | SessionResult | ❌ 待建 |
| `SessionCheckpoint` | 🟡 Store | core | —（无现役文件） | sessionId + scratchpad | checkpointId | ❌ 待建 |
| `SessionStateMachine` | 🔧 Util | core | —（无现役文件） | state + event | nextState | ❌ 待建 |
| `SelfValidationTools` | 🔵 Service | core | —（无现役文件） | output + schema | ValidationResult | ❌ 待建 |
| `LogBackflow` | 🔵 Service | core | —（无现役文件） | workspaceDir + lookback | logLines[] | ❌ 待建 |

**PD 元工具（pd-cli 暴露给代理）**：

| 工具 | pd-cli 命令 | 作用 | 状态 |
|-----|-----------|------|------|
| `pd_validate_output` | `pd validate-output` | 在线校验输出是否符合 schema | ❌ 待建 |
| `pd_fetch_recent_logs` | `pd logs recent` | 拉取最近 N 条 error/warn 日志 | ❌ 待建 |
| `pd_fetch_pain_history` | `pd pain history` | 拉取 painId 的历史诊断 | ❌ 待建 |
| `pd_fetch_principle_ledger` | `pd ledger read` | 只读访问账本 | ❌ 待建 |
| `pd_check_schema_drift` | `pd schema check` | 验证当前 schema 版本 | ❌ 待建 |

**不变量**：
- `LRAS-1`：每个 LRAS session 至少有 1 个 checkpoint
- `LRAS-2`：self-validation tools 不得有副作用（只读）
- `LRAS-3`：Log backflow 必须脱敏（应用 log-sanitizer）

### 3.10 GAP — Goal-Aligned Pain + Goals（ADR-0010）

> 目标驱动的痛苦信号源。Mission/Objective 数据模型 + GAP 信号生成器 + 决策卫生门控。

| 组件 | 类型 | 包 | 文件 | 输入 | 输出 | 状态 |
|------|-----|----|----|----|----|------|
| `ObjectiveStore` | 🟡 Store | core | —（无现役文件） | Objective | CRUD | ❌ 待建 |
| `KeyResultStore` | 🟡 Store | core | —（无现役文件） | KeyResult | CRUD | ❌ 待建 |
| `MissionStore` | 🟡 Store | core | —（无现役文件） | Mission | CRUD | ❌ 待建 |
| `GAPSignalGenerator` | 🔵 Service | core | —（无现役文件） | workspaceDir | GAPSignal[] | ❌ 待建 |
| `AlignmentEvaluator` | 🔧 Util | core | —（无现役文件） | mission + objective | alignmentScore | ❌ 待建 |
| `DecisionHygieneGate` | 🔵 Service | core | —（无现役文件） | DecisionContext | HygieneRequirement | ❌ 待建 |
| `ThinkingModels` | 🔧 Util | core | —（无现役文件） | n/a | framework list | ❌ 待建 |

**GAP 信号三层架构**：

| 层 | 信号类型 | 触发 Diagnostician | 说明 |
|----|---------|------------------|------|
| Layer 1（主信号）| `mission_failed` / `mission_stalled` / `okr_drift` / `decision_skipped` / `rework_loop` | ✅ 独立触发 | 目标层事件 |
| Layer 2（强信号）| `explicit_user_complaint` / `user_correction` | ✅ 独立触发 | 用户反馈 |
| Layer 3（辅助）| `tool_failure` / `empathy_inferred` | ❌ 仅作为证据 | 不独立触发 |

**DecisionHygieneGate 触发规则**：

| 条件 | 触发类型 |
|------|---------|
| 估计影响 = high / critical | 强制（hard gate）|
| 涉及不可逆变更（删数据、改 schema、生产部署）| 强制 |
| 同一 mission 已 rework 过 3 次 | 强制 |
| 偏离当前 OKR > 20% | 强制 |
| 其他情况 | 提醒（soft reminder）|

**不变量**：
- `GAP-1`：Layer 3 信号不得独立触发 Diagnostician（GAP Generator 强制）
- `HYGIENE-1`：high/critical 影响的决策必须经过 DecisionHygieneGate

### 3.11 MissionScheduler — 三层任务调度（ADR-0011）

> 替代 polling 模型，按 Objective → Mission → Run 三层优先级调度代理工作。

| 组件 | 类型 | 包 | 文件 | 输入 | 输出 | 状态 |
|------|-----|----|----|----|----|------|
| `MissionScheduler` | 🔵 Service | core | —（无现役文件） | n/a | ScheduleDecision[] | ❌ 待建 |
| `PriorityCalculator` | 🔧 Util | core | —（无现役文件） | mission + objective | priority score | ❌ 待建 |
| `DependencyResolver` | 🔧 Util | core | —（无现役文件） | taskId | resolved deps | ❌ 待建 |

**三层任务模型**：

| 层 | 实体 | 生命周期 | 关联 |
|----|------|---------|------|
| L1 | `Objective` | 数月（季度目标）| 由人类设置 |
| L2 | `Mission` | 数小时到数天 | 可选关联 Objective |
| L3 | `Run`（现有 TaskRecord）| 数分钟到数十分钟 | 关联 Mission |

**不变量**：
- `SCHED-1`：MissionScheduler 调度决策必须可解释（reason 字段非空）
- `SCHED-2`：调度入口必须由 PD 自有 config/SDK/operator 或 host-agnostic scheduler 驱动；不得依赖 OpenClaw idle/night 事件

### 3.6 GFI（Global Friction Index）— 已退役

`runtime/gfi/`（PRI-1136 改名后为 `runtime/gfi/`）下的 `GfiKernel`、`GfiPolicy`、`GfiReadModel` 与 plugin 的 `GfiSessionAdapter`（`core/session-tracker.ts`）已在 **GFI-COMPLETE-REMOVAL-001**（SPEC §2 / §3.2）中删除。**目录已完全不存在**（不再有 `__tests__` 占位）。当前没有任何生产消费方；`gfi` feature flag 仅以 `gone` 墓碑保留（`feature-flag-contract.ts`），不驱动行为。历史 workspace JSON 中可能仍残留 GFI 字段（未迁移，跟踪 PRI-1149）。

### 3.7 Prompt Builder Primitives

| 组件 | 类型 | 包 | 文件 | 状态 |
|------|-----|----|----|------|
| `detectCorrectionCue` | 🔧 Util | core | `prompt-builder/correction-cue.ts` | ✅ |
| `truncateInjectionToBudget` | 🔧 Util | core | `prompt-builder/size-guard.ts` | ✅ |
| `compressFocusContent` | 🔧 Util | core | `prompt-builder/focus-compression.ts` | ✅ |
| `extractMessageContent` | 🔧 Util | core | `prompt-builder/message-extraction.ts` | ✅ |

---

## 4. Layer 3: Host Integration（宿主集成层）

### 4.1 OpenClaw Hooks

注册权威见 [插件入口](../../packages/openclaw-plugin/src/index.ts)。`hooks/prompt.ts` 组装 Prompt，`hooks/gate.ts` 接入生产 RuleHost，`hooks/pain.ts` 接入痛觉证据，不从旧模块表推断 Hook。

### 4.2 Plugin Services

[Trajectory Service](../../packages/openclaw-plugin/src/service/trajectory-service.ts) 处理该宿主轨迹；[Correction Observer Service](../../packages/openclaw-plugin/src/service/correction-observer-service.ts) 保留宿主 timer、批量确认与日志适配，不拥有共享优化算法或内部化 Worker 调度。

### 4.3 三宿主共享组件

以下路径均位于 [host-runtime/src](../../packages/host-runtime/src/)：

| 文件 | 职责 |
| --- | --- |
| `correction-cue-learner.ts` | 工作区共享纠偏词库与原子持久化。 |
| `keyword-optimization-service.ts` | 共享词库优化，不复制到宿主。 |
| `signal-health.ts` | 共享健康统计与状态。 |
| `correction-observer-cycle.ts` | 受 Consent 与模型前置条件约束的单轮学习；三宿主接入，保留显式关闭。 |
| `production-rulehost-gate.ts` | 共享生产 RuleHost 接线；宿主提供事实与工具能力。 |
| `pain-inbox.ts` | 三宿主待审项、延后/恢复与正式 Owner 决策。 |

### 4.4 OpenClaw 用户入口

不再注册聊天斜杠命令和别名。使用现行 Skills、会话绑定的 MCP、PD CLI 或 Console，见[用户手册](../runbooks/USER_GUIDE_ZH.md)。

## 5. Layer 4: Surface（表面层）

### 5.1 pd-cli 命令（for AI Agent）

从 [CLI 注册入口](../../packages/pd-cli/src/index.ts) 和 [命令目录](../../packages/pd-cli/src/commands/) 确认实际命令。后台运维归 [Service Host](../../packages/pd-cli/src/services/service-host/)；`pd service run-once` 是有界调度入口。

### 5.2 pd-console 路由（for Human）

路由真值见 [App.tsx](../../packages/pd-console/src/ui/App.tsx)：`/focus` 今日审查、`/workbench` 工作台、`/pain` 证据与 Inbox、`/review/:id` 决策页、`/ingestion-status` 采集与 Consent；读取与写操作使用 [Backend routes](../../packages/pd-console/src/server/routes/)。

### 5.3 pd-console 模型（read-only）

[Console Models](../../packages/pd-console/src/server/models/) 是读侧模型入口，不另建 Ledger/Inbox 状态权威。写操作通过共享领域 API。

## 6. 跨层组件的依赖矩阵

```
                    Schema  Util   Store  ReadModel  Service  Runner  Adapter  Bridge  Hook  Writer  Surface
Schema                ●
Util                         ●
Store                  ●     ●      ●
ReadModel              ●     ●      ●        ●
Service                ●     ●      ●        ●         ●
Runner                 ●     ●      ●        ●         ●        ●
Adapter                ●     ●      ●                  ●                ●
Bridge                 ●     ●      ●                  ●                         ●
Hook                   ●     ●      ●        ●         ●                                  ●
Writer                 ●     ●      ●                  ●                                          ●
Surface                ●     ●      ●        ●         ●                ●                                ●

● = 可依赖
```

**强约束（架构守护测试）**：

1. Schema/Util 不允许依赖任何上层组件
2. Store 不允许依赖 Service / Runner / Bridge / Hook
3. Runner 必须通过 Store 入队，不允许直接调用其他 Runner
4. Hook 不允许包含业务逻辑，只允许调用 Service/Bridge
5. Writer 必须通过 ActivationDispatcher 调用，不允许直接被 Runner 调用
6. Adapter 不允许依赖 Hook / Surface / Bridge

---

## 7. 不变量与责任清单

### 7.1 全局不变量（适用于所有组件）

| ID | 不变量 | 强制方式 |
|----|------|---------|
| INV-1 | 不允许 core 依赖 plugin / cli / console | architecture-regression test |
| INV-2 | 不允许 plugin 依赖 cli / console | architecture-regression test |
| INV-3 | 不允许 cli / console 之间相互依赖 | architecture-regression test |
| INV-4 | 不允许在 core 中使用 setInterval / cron | architecture-regression test |
| INV-5 | 不允许直接调用 LLM API（除 Adapter 外） | architecture-regression test |
| INV-6 | Schema 改动必须 backward compatible | manual review + 集成测试 |
| INV-7 | Store 写入必须原子或事务 | implementation requirement |
| INV-8 | Runner 必须通过 PDRuntimeAdapter | architecture-regression test |
| INV-9 | Activation 必须通过 ActivationDispatcher | architecture-regression test |

### 7.2 组件级 Owner 责任

每个组件的 Owner 负责：

1. **维护契约**：组件接口稳定，破坏性变更走 ADR
2. **维护文档**：本目录中本组件相关行的准确性
3. **维护测试**：单元测试 + 集成测试
4. **响应 issue**：与该组件相关的 bug

Owner 标记规则：
- **core**：默认 Owner 是 core 维护组（具体到模块的 Owner 在 `OWNERSHIP.md` 列出）
- **plugin / cli / console**：相应包的维护者

---

## 8. 索引

### 按字母顺序

`ActivationDispatcher` §3.3 ✅
`ApprovalQueue` §3.3 ✅
`ArtificerRunner` §3.2.2 ✅
`atomicWriteFileSync` §2.4 ✅
`CandidateIntakeService` §3.1 ✅
`ChannelWriter` §3.3
`ContextAssembler` §2.2 ✅
`DiagnosticianRunner` §3.1 ✅
`DiagnosticianValidator` §3.1 ✅
`DreamerRunner` §3.2.2 ✅
`EvaluatorRunner` §3.2.2 ✅
`InternalizationOrchestrator` §3.2.1 ✅
`IntakeToInternalizationBridge` §3.2.1 ✅
`LeaseManager` §2.2 ✅
`LedgerArchiveWriter` §3.3 ✅（`DeferArchiveWriter`）
`LedgerPromptWriter` §3.3 ✅（`PromptWriter`）
`LedgerStore` §2.2 ✅
`PainSignalBridge` §3.1 ✅
`PainToPrincipleService` §3.1 ✅
`PDRuntimeAdapter` §3.5 ✅
`PhilosopherRunner` §3.2.2 ✅
`PIArtifactStore` §2.2 ✅
`PiAiRuntimeAdapter` §3.5 ✅
`PrincipleTreeLedgerAdapter` §3.5 ✅
`PromptBuilder` 各个 §3.2.4
`PruningReadModel` §3.4 ✅
`RecoverySweep` §2.2 ✅
`RolloutReviewerRunner` §3.2.2 ✅
`RuleHostWriter` §3.3 ✅
`RuntimeStateManager` §2.2 ✅
`ScribeRunner` §3.2.2 ✅

### 按状态

| 状态 | 数量 |
|------|----|
| ✅ 完整实现 | ~90 |
| ⚠️ 部分实现/需重构 | ~10 |
| ❌ 待建 | ~10 |

---

## 9. 关联文档

- [`PD_ARCHITECTURE_OVERVIEW.md`](./PD_ARCHITECTURE_OVERVIEW.md) — 层级视图
- [`GLOSSARY.md`](./GLOSSARY.md) — 术语
- [`INTERNALIZATION_PIPELINE.md`](./INTERNALIZATION_PIPELINE.md) — 数据流
- [`ACTIVATION_CHANNELS.md`](./ACTIVATION_CHANNELS.md) — 通道详细
- [`DATA_ARCHITECTURE.md`](./DATA_ARCHITECTURE.md) — 数据存储
- [`ERROR_ARCHITECTURE.md`](./ERROR_ARCHITECTURE.md) — 错误处理
