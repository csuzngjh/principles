# SPEC-PD-FORMAL-VERIFICATION-003 — Activation & Approval Governance State Machine Verification

- **状态 (Status)**: DRAFT v0.2 (2026-12-17) — 已完成源码逐行自查修正；所有 Owner 决策推迟至 M0 普查产出实证数据后确认
- **基线 (Base)**: `origin/main@4d14cd3b9`（本文全部审计发现、文件路径、行号与 SQL 约束均对照该提交核实）
- **依赖 (Depends on)**:
  - `docs/specs/SPEC-PD-FORMAL-VERIFICATION-001.md`（验证方法论、真文件 SQLite 测试底座、负控规范）
  - `docs/specs/SPEC-PD-FORMAL-VERIFICATION-002.md`（已合并至 `origin/main`：PR A `587179a` / PR B `209f40e` / PR D `5914421`；确立了"动态触发器普查 → 独立 Reference Oracle → 正常边/例外边权限模型 → 原子 SQL 写边界守卫 → 内存存储对等"范式）
- **定位**: 承接 SPEC-002 中明确预留的 S5 候选项——将 PD 的 **Activation / Approval 治理状态机**（覆盖 `code_tool_hook` 的 Shadow / Challenger / Live / Globally Paused / Safety-Isolated / Deactivated，`prompt` / `skill` 渠道生命周期，以及 `approvals` 审批队列）收敛为**可执行单一真相源（Executable Single Source of Truth）**，并完成形式化不变量与有状态模型检验。

### v0.1 → v0.2 自查修正记录（Self-Review）

| # | v0.1 表述 | 源码核实结果（`origin/main@4d14cd3b9`） | 修正影响 |
| :--- | :--- | :--- | :--- |
| **C1** | I5 负控设在 `loadActivePolicies`（`rule-policy-active.ts`）中忽略 `global_rulecode_pauses` | `rule-policy-active.ts` 不读 `global_rulecode_pauses`；全局熔断实际在 `packages/host-runtime/src/production-rulehost-gate.ts:311` 拦截。同时 `sqlite-connection.ts:485` 已有部分唯一索引 `ON global_rulecode_pauses(status) WHERE status = 'paused'`。 | I5 负控改为作用在 `production-rulehost-gate.ts`；单活跃暂停约束改为验证既有部分唯一索引生效。 |
| **C2** | I8 要求"已生成关联 `activations` 行的 `approval_id` 禁止 `resetToPending`" | `activations` 表**没有 `approval_id` 列**，仅含 `(artifact_id, channel, ...)`。在不做 Schema 迁移的前提下无法按 `approval_id` 外键拦截。 | I8 写边界谓词改为 `NOT EXISTS (SELECT 1 FROM activations WHERE artifact_id = approvals.artifact_id AND channel = approvals.channel AND deactivated_at IS NULL)`。 |
| **C3** | F4 将 `recoverToShadow` 的摘要绑定问题列为"待 M0 核验的疑似风险" | `rule-policy-active.ts:199-209` 按 `d2.activation_id = a.activation_id` 关联 `activation_decisions`，但 `sqlite-activation-safety-store.ts:410-412` 将 `recover_to_shadow` 写在旧 `sourceActivationId` 上且无 `enforcement_json`，新 `newActivationId` 零决策行。 | F4 升级为**已实证跨模块契约断裂**；OD-3 聚焦原子修复与历史数据兼容。 |
| **C4** | §3.1 仅建模 `code_tool_hook` 状态，遗漏 `prompt` 与 `skill` 渠道 | `activations` 表及 `SqliteActivationStateStore.deactivateActivation`（生产调用方：`pd-cli/src/commands/runtime-activation.ts:550`、`pd-console/src/server/models/ActivationsConsoleModel.ts:1162`）同时服务 `prompt` / `skill` / `code_tool_hook`。 | §3.1 与 `activation-transitions.ts` 扩展为按渠道分层的三子图模型，防止误杀 `prompt` 停用与替换。 |
| **C5** | 仅覆盖 SQLite 存储，遗漏内存存储对等性 | 仓库存在 `memory-activation-state-store.ts` 与 `memory-approval-store.ts`。 | PR B 明确纳入 `MemoryActivationStateStore` 与 `MemoryApprovalStore` 对等守卫（对齐 SPEC-002 `MemoryTaskStore`）。 |
| **C6** | 遗漏 `pd-console` 对 `global_rulecode_pauses` 的原生 SQL 写入 | `packages/pd-console/src/server/models/ActivationsConsoleModel.ts:1101` 直接 `INSERT INTO global_rulecode_pauses` 执行事务回滚式可达性探针。 | M0 普查与 §7 风险补充该探针路径，确保触发器/守卫不破坏 Console 恢复探针。 |
| **C7** | 遗漏 `openclaw-plugin` 中 `safetyIsolate` 的 `void` 异步调用 | `packages/openclaw-plugin/src/core/rulecode-safety-circuit.ts:70` 使用 `void new SqliteActivationSafetyStore(connection).safetyIsolate(...)`。 | OD-2 与 PR B 纳入该调用方的错误兜底审查，防止收紧守卫后触发未捕获 Promise 拒绝。 |
| **C8** | I9（PR #3080 跨表统计一致）与写边界模块职责界线模糊 | `policy_session_counters` / `policy-shadow-summary.ts` 属于观测与就绪评估层，非 `activations` 写边界。 | 明确 PR B 的 `activation-transitions.ts` 不耦合观测计数表，I9 仅在 PR C 有状态底座中做端到端回归检验。 |

## 1. 问题背景与动机

在 PD 中，`tasks` 状态机（SPEC-002）负责把痛点信号推进成经过验证的规则产物（`pi_artifacts`），而 **Activation / Approval 治理状态机** 则是决定"哪条规则、通过哪条渠道、以什么执行模式、由哪类主体授权、在何时对真实宿主产生提示或拦截影响"的最高安全边界。

当前仓库已经在 `packages/principles-core/src/runtime/activation/` 与 `packages/host-runtime/src/` 中实现了一套核心治理设施：

| 现有机制 | 核心位置 | 当前职责 |
| :--- | :--- | :--- |
| 激活记录存储 | `sqlite-activation-state-store.ts` / `memory-activation-state-store.ts` | 写入 `activations`（覆盖 `prompt`、`skill`、`code_tool_hook` 的初始激活、版本替换、停用与遗留晋级方法） |
| 安全控制与决策存储 | `sqlite-activation-safety-store.ts` | 维护 `activation_decisions`（不可变审计表）、`activation_control_states`（隔离控制位）、`global_rulecode_pauses`（全局熔断）与 `commitPromotion` / `safetyIsolate` / `recoverToShadow` / `startPolicyChallenger` |
| 审批队列存储 | `sqlite-approval-store.ts` / `memory-approval-store.ts` | 管理 `approvals`（`pending` / `approved` / `rejected` 及 `edit` / `resetToPending`） |
| 激活分发器 | `activation-dispatcher.ts` | 校验 `approvals` 边界后分发至低风险写入器或高风险 Shadow 激活 |
| 宿主机生效投影与门控 | `packages/host-runtime/src/rule-policy-active.ts` 与 `production-rulehost-gate.ts` | `rule-policy-active.ts` 将 `activations.action` 映射为 `PolicyMode = 'live' | 'shadow' | 'challenger'` 并校验控制态与摘要绑定；`production-rulehost-gate.ts:311` 负责在工具门控入口检查 `global_rulecode_pauses` |
| 决策表与快照不可变性 | `sqlite-connection.ts` | 通过 `CHECK` 约束、`BEFORE UPDATE / DELETE` 触发器保护 `activation_decisions` / `activation_evidence_snapshots`，并通过部分唯一索引保护单活跃全局暂停 |

然而，Activation 治理层目前**没有一份声明式的、单一真相源的状态迁移与主体权限表**。生命周期状态隐式散落在 4 张表的字段组合、两个并行的激活存储类以及跨包原生 SQL 写入之中，导致"代码存在隐式边、不同写入路径守卫不一致、隔离恢复与跨表统计易漂移"（PR #3080 中修复的 `recover_to_shadow` 重入 Shadow 后的跨激活计数断裂即为此类缺陷的真实案例）。

### 1.1 Reality Audit 审计发现（`origin/main@4d14cd3b9`）

以下 7 项发现均直接核实自 `origin/main@4d14cd3b9` 源码与数据库 Schema：

**F1 — `activations` 生命周期无显式状态列、无主键、无 `action` 约束，状态隐式分散在 4 张表中。**
`sqlite-connection.ts`（L79–L89）中 `activations` 表仅定义了 `(activation_id, idempotency_key, artifact_id, channel, action, target_ref, activated_at, promoted_at, deactivated_at)`，仅有唯一索引 `idx_activations_idempotency(idempotency_key)`，既无 `PRIMARY KEY`，也无 `CHECK` 约束限定合法 `action`。规则的有效治理状态需联合读取 `activations`、`activation_control_states`、`global_rulecode_pauses` 与 `activation_decisions`。目前不存在类似 `task-status-transitions.ts` 的纯声明式单一真相源模块。

**F2 — `INSERT OR REPLACE INTO activations` 存在绕过生命周期与审计边界的风险。**
`SqliteActivationStateStore.recordActivation`（L99）与 `recordShadowActivationWithOwnerDecision`（L142）均使用 `INSERT OR REPLACE INTO activations`。虽然代码注释（L75）意图仅覆盖已停用（`deactivated_at IS NOT NULL`）的旧行，但 SQL 语句本身未断言被替换旧行已停用，存在静默删除并重写 `live` 或 `safety_isolated` 活跃行的风险。

**F3 — 双存储写入路径语义分裂：零生产调用的未守卫晋级方法与跨渠道裸停用路径。**
- `SqliteActivationStateStore.promoteActivation`（L376–L415）直接将 `code_tool_hook_shadow_activate` 更新为 `code_tool_hook_live_activate`，既不要求写入 `configured_owner` 的 `promote_live` 决策，也不检查 `activation_control_states.enforcement = 'eligible'`，也不执行旧 Live 版本的原子 `supersede`——绕过了 `SqliteActivationSafetyStore.commitPromotion`（L476–L635）。全仓检索证实该方法仅有测试调用、**无任何生产调用方**（与 SPEC-002 F4 同构）。
- `SqliteActivationStateStore.deactivateActivation`（L219–L225）直接置位 `deactivated_at` 而不写 `activation_decisions`，且在 `pd-cli/src/commands/runtime-activation.ts:550` 与 `pd-console/src/server/models/ActivationsConsoleModel.ts:1162` 存在生产调用（覆盖 `prompt` / `skill` 等渠道）。写边界必须按渠道区分审计要求，不能一刀切。

**F4（已实证跨模块契约断裂）— `recoverToShadow` 生成的新 Shadow 行在 `loadActivePolicies` 下缺少摘要与执行策略绑定。**
`SqliteActivationSafetyStore.recoverToShadow`（L399–L417）在将 `safety_isolated` 的 Live 激活恢复为 Shadow 时：
1. 仅对**旧的 `sourceActivationId`** 写入 `recover_to_shadow` 决策（且不带 `enforcement_json`），同时未对源行设置 `deactivated_at`；
2. 插入一条新的 `newActivationId` Shadow 行及 `eligible` 控制状态，但在 `activation_decisions` 中为 `newActivationId` 写入了 **0 条决策行**；
3. 与此同时，`packages/host-runtime/src/rule-policy-active.ts:199-209` 严格按 `d2.activation_id = a.activation_id AND d2.decision IN ('promote_live', 'continue_observing', 'recover_to_shadow')` 关联决策行。这意味着 `newActivationId` 在 `loadActivePolicies` 中关联不到任何决策行，会被判为摘要未绑定（`policy_digest_unbound`）。此外，新 `activation_id` 重入 Shadow 还会跨越 `policy_decisions` / `policy_session_counters` 的统计边界（PR #3080 的真实缺陷来源）。

**F5 — `safetyIsolate` 与 `recoverToShadow` 的前置条件不对称，且调用方存在 `void` 异步触发。**
`SqliteActivationSafetyStore.safetyIsolate`（L430–L474）仅校验 `channel = 'code_tool_hook' AND deactivated_at IS NULL`，未限定 `action = 'code_tool_hook_live_activate'`，也未在 SQL `WHERE` 中限定 `enforcement = 'eligible'`。但 `recoverToShadow`（L406）严格要求源行满足 `action = 'code_tool_hook_live_activate' AND deactivated_at IS NULL`。一旦 Shadow 或 Challenger 被隔离，将落入无法通过 `recoverToShadow` 退出的状态陷阱。同时，其唯一生产调用方 `packages/openclaw-plugin/src/core/rulecode-safety-circuit.ts:70` 采用 `void new SqliteActivationSafetyStore(connection).safetyIsolate(...)` 触发，收紧守卫时必须同步审查其错误处理。

**F6 — `approvals` 无状态约束，且 `resetToPending` 与 `activations` 缺少防重入耦合守卫。**
`sqlite-connection.ts`（L91–L103）中 `approvals.status` 无 `CHECK` 约束；`SqliteApprovalStore.resetToPending`（L499–L505）在分发失败时将 `approved → pending`（生产调用方位于 `pd-cli/src/commands/runtime-activation.ts` 与 `pd-console/src/server/models/ApprovalsConsoleModel.ts`）。由于 `activations` 表**没有 `approval_id` 列**，当前没有任何写边界谓词阻止对已经成功落地活跃 `activations(artifact_id, channel)` 的审批再次回退为 `pending`。

**F7 — 存在非存储层原生 SQL 探测写入，且缺少独立 Reference Oracle 与有状态模型检验。**
`packages/pd-console/src/server/models/ActivationsConsoleModel.ts:1101` 绕过 `SqliteActivationSafetyStore` 直接 `INSERT INTO global_rulecode_pauses` 执行事务回滚式可达性探针。此外，现有测试均为手工示例测试，尚未建立跨 4 张表的动态触发器普查、穷举权限矩阵以及 `fast-check` `fc.commands` 有状态随机序列检验。

## 2. 目标与非目标

### 目标 (Goals)
1. **先普查、后收口（M0 实证优先）**：静态清点 `packages/*/src` 内所有对 `activations`、`activation_control_states`、`global_rulecode_pauses`、`activation_decisions`、`approvals` 的写入点（含原生 SQL 探针），并在临时测试库中挂载 SQLite 触发器完成动态迁移普查。
2. **建立多渠道声明式单一真相源（Executable Single Source of Truth）**：构建零 I/O 依赖的纯声明式模块 `activation-transitions.ts`（覆盖 `prompt` / `skill` / `code_tool_hook` 三渠道激活状态子图 + `approvals` 状态图 + 主体权限矩阵），让运行时守卫、属性测试与文档同源。
3. **验证纯决策核与有效状态投影**：编写零生产代码依赖的独立 Reference Oracle（`activation-reference.ts`），对四表状态投影与"主体 × 认证方式 × 决策类型 × 源状态"有限域做穷举核对。
4. **原子 SQL 写边界 + 内存存储对等强制执行**：参照 SPEC-002 PR B，将正常边与例外边的守卫下沉为 `BEGIN IMMEDIATE` 内的原子 SQL 谓词，并在 `MemoryActivationStateStore` 与 `MemoryApprovalStore` 实现行为对等。
5. **有状态模型检验与强制负控**：使用 `fc.commands` / `fc.modelRun` 在真实文件 SQLite 上验证长序列交错操作（含重入、并发晋级、全局熔断/解除、崩溃重放与保留期裁剪），并为每条不变量配备必红的突变负控。

### 非目标 (Non-Goals)
- **不引入 Lean / TLA+ / Quint 作为 CI 阻断门槛**（沿用 SPEC-001 §2 与 SPEC-002 §2 原则：TypeScript 声明式迁移表 + 穷举矩阵 + `fc.commands` 真库模型检验已能在现有 CI 零工具链成本下捕获几乎全部状态机与跨表缺陷）。
- **不做数据库 Schema 迁移**（不新增 `activations.approval_id` 列或破坏性表变更），不新增 Feature Flag，不向 `@principles/core` 公共导出面随意新增外部 API。
- **不将观测统计表耦合进写边界状态机**：`policy_session_counters` / `policy-shadow-summary.ts` 不进入 `activation-transitions.ts`，仅在 PR C 的端到端有状态底座中作为跨表回归不变量（I9）验证。
- **不修改** RulePolicyV2 AST 规则求值逻辑、LLM Prompt、Refiner 生成策略或 Console UI 视觉样式；不重复定义 SPEC-001 / SPEC-002 不变量（两者作为本 SPEC 必过回归门禁）。

## 3. 形式化模型与不变量

### 3.1 分渠道形式化状态机定义

将 PD 的激活与审批治理建模为由**三类激活渠道子图 + 审批队列状态图 + 全局熔断槽位**组成的受控有限状态机 $\mathcal{M} = (S, A, P, \mathcal{E}, \Delta, s_0)$：

- **渠道 A：`code_tool_hook` 有效生命周期状态 $S_{\text{hook}}$**（由 `activations`、`activation_control_states`、`global_rulecode_pauses` 联合投影，完备互斥）：
  - `SHADOW`：`action = 'code_tool_hook_shadow_activate'` $\land$ `deactivated_at IS NULL` $\land$ `enforcement = 'eligible'`
  - `CHALLENGER`：`action = 'code_tool_hook_challenger_activate'` $\land$ `deactivated_at IS NULL` $\land$ `enforcement = 'eligible'`
  - `LIVE`：`action = 'code_tool_hook_live_activate'` $\land$ `deactivated_at IS NULL` $\land$ `enforcement = 'eligible'` $\land$ `global_pause ≠ 'paused'`
  - `LIVE_PAUSED`：`action = 'code_tool_hook_live_activate'` $\land$ `deactivated_at IS NULL` $\land$ `enforcement = 'eligible'` $\land$ `global_pause = 'paused'`
  - `ISOLATED`（Quarantined）：`deactivated_at IS NULL` $\land$ `enforcement = 'safety_isolated'`
  - `DEACTIVATED`（Retired / Rejected / Superseded）：`deactivated_at IS NOT NULL`
- **渠道 B：`prompt` / `skill` 有效生命周期状态 $S_{\text{low}}$**：
  - `ACTIVE`：`action ∈ {'prompt_activate', 'skill_activate'}` $\land$ `deactivated_at IS NULL`
  - `DEACTIVATED`：`deactivated_at IS NOT NULL`（支持 `replacePromptActivation` 原子替换旧版本并写 `supersede`，以及 `deactivateActivation` 停用）
- **审批队列状态 $S_{\text{appr}}$**：`pending | approved | rejected`
- **主体与认证类 $P$**（直接对应 `activation_decisions` 的 `CHECK` 约束）：
  - `configured_owner`（`console_token | cli_owner_credential | local_owner_session` + 非空 `credential_id`）
  - `system_safety`（`authentication_method = 'system'` + 非空 `policy_version`）
  - `break_glass`（`authentication_method = 'local_break_glass'` + `break_glass_reason = 'local_no_auth_emergency'`）
- **边分类 $\mathcal{E}$**：
  - **正常边（Normal Edges）**：审批入队与裁决（`pending → approved | rejected`）、各渠道初始激活（`prompt`/`skill` 进入 `ACTIVE`，`code_tool_hook` 进入 `SHADOW` 或 `CHALLENGER`）、Owner 观察继续（`continue_observing`）、Owner 晋级（`SHADOW | CHALLENGER → LIVE` 伴随旧 Live 原子 `supersede`）、Shadow/Challenger 拒绝（`reject_after_shadow`）、停用（`emergency_deactivate` 或 `prompt`/`skill` 的 `deactivateActivation`）。
  - **例外/特权边（Exceptional / Privileged Edges）**：仅允许经由具名授权入口执行——`system_safety` 安全隔离（`LIVE → ISOLATED`）、Owner 隔离恢复重入（`ISOLATED → 归档/停用 + new SHADOW`）、`break_glass` 或 Owner 全局熔断（`global_emergency_pause`）、仅 Owner 全局解除（`global_emergency_pause_release`）、已批准历史版本的 Owner 回滚重晋级（`commitPromotion` rollback 分支）、分发失败回滚审批（`approvals: approved → pending`）。

### 3.2 核心不变量（I1–I9）

以下不变量分为安全性（Safety：$\square \phi$）与活性/可恢复性（Liveness：$\square(\phi \rightarrow \Diamond \psi)$）：

| ID | 不变量名称 | 形式化条件（LTL / 谓词） | 验证手段 |
| :--- | :--- | :--- | :--- |
| **I1** | 迁移与写入合法性（Safety） | 对 `activations`、`activation_control_states`、`global_rulecode_pauses`、`approvals` 的每一次持久化变更（跨全部渠道与 SQLite/Memory 双存储），必须命中声明式迁移表中的正常边，或经由具名授权入口命中例外边；任何 `INSERT OR REPLACE` 不得静默覆写活跃（`deactivated_at IS NULL`）行。 | 原子 SQL 守卫 + Memory 对等 + 触发器普查日志 |
| **I2** | 审批前置与 Owner 主权（Safety） | $\square(\text{EnterLive}(a) \rightarrow \exists d \in \text{activation\_decisions}: d.\text{decision} = \text{'promote\_live'} \land d.\text{principal\_kind} = \text{'configured\_owner'} \land d.\text{artifact\_digest} = \text{digest}(a))$。任何 `system_safety`、`break_glass` 或未认证主体均不能晋级 `LIVE` 或解除全局暂停；`LIVE` 只能来自 `SHADOW`、`CHALLENGER` 或历史上曾获 Owner `promote_live` 批准的回滚目标。 | Reference Oracle + 穷举权限矩阵 + 写边界守卫 |
| **I3** | Shadow / Challenger 零副作用隔离（Safety） | $\square(\text{mode}(a) \in \{\text{SHADOW}, \text{CHALLENGER}\} \rightarrow \neg \text{BlocksToolCall}(a))$。`rule-policy-active.ts` 与 `production-rulehost-gate.ts` 对 `SHADOW`/`CHALLENGER` 永不阻断工具调用，且 `CHALLENGER` 的 `system_safety` 启动绑定永不被误读为 Owner 的 `promote_live` 批准。 | Reference Oracle + 宿主机投影/门控回归测试 |
| **I4** | 同谱系单活跃 Live 约束（Safety） | 对任意规则谱系 $L$（`ruleLineageId`）与渠道 `code_tool_hook`，任意时刻最多存在 **1** 条 `deactivated_at IS NULL` 且 `action = 'code_tool_hook_live_activate'` 且 `enforcement = 'eligible'` 的激活记录。晋级新版本时，旧 Live 的 `supersede` 决策写入与 `deactivated_at` 置位必须与新版本晋级在同一 `BEGIN IMMEDIATE` 事务内原子完成。 | `fc.commands` 有状态检验 + 并发事务测试 |
| **I5** | 全局熔断绝对支配权（Safety） | $\square(\exists p \in \text{global\_rulecode\_pauses}: p.\text{status} = \text{'paused'} \rightarrow \forall a \in \text{LIVE}: \neg \text{GateEnforces}(a))$。单活跃 `paused` 记录由既有部分唯一索引（`sqlite-connection.ts:485`）与写边界双重保障；门控执行层由 `production-rulehost-gate.ts:311` 强制拦截；`global_emergency_pause_release` 仅允许 `configured_owner` 凭匹配乐观锁 `version` 解除。 | Reference Oracle + 门控负控 + `fc.commands` |
| **I6** | 安全隔离边界与可恢复性（Safety + Liveness） | **Safety**：一旦 `enforcement = 'safety_isolated'`，规则立即退出 `loadActivePolicies` 可执行集合，且不可直接晋级或原地切回 `eligible`。**Liveness**：消除 F5 不对称死胡同（`safetyIsolate` 仅允许隔离 `LIVE` 且 `eligible` 行）；修复 F4 契约断裂，使 Owner 执行 `recoverToShadow` 后新建的 `newActivationId` 在同一事务内具备可被 `rule-policy-active.ts` 识别的摘要与策略绑定。 | 写边界守卫 + `fc.commands` + `loadActivePolicies` 跨模块检验 |
| **I7** | 决策不可变性与双向审计完备性（Safety） | `activation_decisions` 与 `activation_evidence_snapshots` 保持严格 append-only；所有 `code_tool_hook` 的状态变更（晋级、拒绝、停用、替换、隔离、恢复、全局暂停/解除）必须与对应 `activation_decisions` 行在同一原子事务内成对落盘，且 `idempotency_key` 重放幂等、零重复副作用；`prompt` / `skill` 渠道的审计豁免边在迁移表中显式标注。 | SQLite 触发器 + `fc.commands` 崩溃重放测试 |
| **I8** | 审批与激活耦合不变量（Safety） | `approvals.status` 仅允许 `pending → approved | rejected`（正常边）以及分发失败时的 `approved → pending`（例外边）；`rejected` 为严格终态；在不修改 Schema 的前提下，`resetToPending` 必须通过原子 SQL 谓词 `NOT EXISTS (SELECT 1 FROM activations WHERE artifact_id = approvals.artifact_id AND channel = approvals.channel AND deactivated_at IS NULL)` 阻断对已生效审批的回滚。 | 写边界守卫 + Memory 对等 + `fc.commands` |
| **I9** | 重入与跨表证据一致性（Safety，PR C 端到端不变量） | 当同一 `artifact_id` 或 `ruleLineageId` 通过 `recover_to_shadow` 或重新激活生成新 `activation_id` 重入 Shadow 时，`policy-shadow-summary.ts` 与 `promotion-readiness-evaluator.ts` 必须严格以当前 `activation_id` 及保留窗口完整性为界，绝不发生跨激活计数污染或跨期遗漏（固化 PR #3080 缺陷类；不反向耦合进 PR B 的写边界模块）。 | `fc.commands` 重入序列 + 保留期裁剪模拟 |

## 4. 验证与工程实现设计

### 4.1 M0 静态与动态迁移普查（Evidence First）

在修改任何一行生产守卫逻辑前，先完成实证普查（结果以表格写入 PR A 描述，不新增冗余仓库文档）：
1. **静态写入清点**：枚举 `packages/*/src` 下所有写入 `activations`、`activation_control_states`、`global_rulecode_pauses`、`activation_decisions`、`approvals` 的位置——包括 `SqliteActivationStateStore`、`SqliteActivationSafetyStore`、`SqliteApprovalStore`、`owner-activation-decision-row.ts`、`ActivationsConsoleModel.ts:1101`（回滚探针）以及两份 `Memory*Store`，记录源状态前置条件、目标状态、渠道、主体与调用入口。
2. **动态 SQLite 触发器普查**：在临时测试工作区数据库上安装 `AFTER INSERT / AFTER UPDATE` 触发器，覆盖 `activations`、`activation_control_states`、`global_rulecode_pauses` 与 `approvals`，将全部边写入旁路日志表并排除纯测试 Fixture 建数写入与事务回滚探针。
3. **专项核验**：
   - 核实 `SqliteActivationStateStore.deactivateActivation` 在 `pd-cli` 与 `pd-console` 的全部调用路径是否涉及 `code_tool_hook`（验证 F3 渠道边界）。
   - 核实 `openclaw-plugin/src/core/rulecode-safety-circuit.ts:70` 的 `void safetyIsolate(...)` 在异常抛出时的运行时行为（验证 C7）。
   - 核实 `INSERT OR REPLACE INTO activations` 在现有测试与生产路径中是否曾触发对活跃行的覆写（验证 F2）。
   - 核实历史工作区中是否存在由旧版 `recoverToShadow` 遗留的未绑定 Shadow 行（为 OD-3 兼容性提供依据）。

### 4.2 声明式单一真相源（`activation-transitions.ts`）

参照 SPEC-002 的 `task-status-transitions.ts`，在 `packages/principles-core/src/runtime/activation/` 下建立零外部 I/O 依赖的纯声明式模块 `activation-transitions.ts`（不耦合观测计数表，内部模块不新增冗余公共导出）：
- **分渠道状态投影纯函数**：`deriveEffectiveActivationState(row, controlState, activeGlobalPause)`，统一 `code_tool_hook` 与 `prompt`/`skill` 的有效状态口径。
- **边与主体权限声明表**：以 `as const` 数据结构声明每条合法边 `(channel, fromState, decisionOrOp, toState, allowedPrincipals, allowedAuthMethods, edgeClass: 'normal' | 'exceptional', requiredAuthority?)`，同时涵盖 `approvals` 状态迁移表。
- **文档/守卫/测试同源**：SQLite 存储、Memory 存储与属性测试直接消费该声明表，消除隐式边与口径漂移。

### 4.3 纯决策核验证（Independent Reference Oracle + 穷举矩阵）

- 编写零生产代码导入的独立参考实现 `__tests__/helpers/activation-reference.ts`，严格依据 §3 形式化规则手写，不复用被测模块任何函数。
- 对有限域做**穷举矩阵测试**：
  - `EffectiveActivationState` 投影：`channel`（3 种）× `action`（合法 + 非法值）× `deactivated_at`（null / non-null）× `enforcement`（`eligible` / `safety_isolated` / missing）× `global_pause`（`paused` / `released` / none）；
  - 主体权限矩阵：`ActivationDecisionKind`（9 种）× `principal_kind`（3 种）× `authentication_method`（5 种）× `subject_kind`（2 种）× 源状态。
- Reference Oracle 与生产代码的任何分歧均记录为正式 Finding，经 Owner 确认后再修正代码或参考实现。

### 4.4 写边界原子强制执行与内存对等（Normal vs. Exceptional Edges）

- **原子 SQL 谓词（拒绝跨进程先读后写）**：因为 `pd-companion`、`pd-cli` 与 `pd-console` 可作为独立进程并发访问同一 SQLite 文件，所有状态跃迁守卫必须在 `BEGIN IMMEDIATE` 事务内通过带源状态谓词的原子 SQL 完成并断言 `changes === 1`，拒绝时抛出结构化 `PDRuntimeError`（明确指出非法边、渠道与调用入口）。
- **审批防重入守卫（I8）**：`SqliteApprovalStore.resetToPending` 在 `BEGIN IMMEDIATE` 中使用 `WHERE approval_id = ? AND status = 'approved' AND NOT EXISTS (SELECT 1 FROM activations WHERE artifact_id = approvals.artifact_id AND channel = approvals.channel AND deactivated_at IS NULL)`。
- **内存存储对等（C5）**：`MemoryActivationStateStore` 与 `MemoryApprovalStore` 复用同一份 `activation-transitions.ts` 校验规则，确保单测与真实 SQLite 行为一致。
- **调用方联动审计（C6 / C7）**：确保 `ActivationsConsoleModel.ts:1101` 的回滚探针不受影响，并为 `openclaw-plugin/src/core/rulecode-safety-circuit.ts:70` 的 `safetyIsolate` 异步调用补齐安全错误捕获。

### 4.5 有状态模型检验底座（`fc.commands` over Real SQLite）

复用 SPEC-001 / SPEC-002 的真文件 SQLite 测试底座，运行 `fast-check` `fc.commands` / `fc.modelRun`：
- **模型状态**：维护轻量内存影子模型（1–2 个规则谱系、最多 4 个产物版本、最多 6 条跨渠道激活记录、1 个全局暂停槽位、审批队列、不可变决策日志及模拟保留窗口）。
- **命令集合**：`EnqueueApproval`、`EditPendingApproval`、`ApproveOrRejectApproval`、`ResetApprovalToPending`、`DispatchToShadow`、`DispatchPromptOrSkill`、`ReplacePrompt`、`StartChallenger`、`RecordPolicyObservation`、`PruneRetentionWindow`、`PromoteToLive`、`RollbackToPriorLive`、`RejectAfterShadow`、`EmergencyDeactivate`、`DeactivateLowRisk`、`SafetyIsolate`、`RecoverToShadow`、`GlobalEmergencyPause`、`GlobalEmergencyPauseRelease`、`ReplayIdempotencyKey`、`ConcurrentPromoteRace`。
- **每步断言**：每执行一条命令后，在真实 SQLite 上重新校验 I1–I9，并核对 `loadActivePolicies` 与 `production-rulehost-gate` 判定结果与影子模型一致；固定 CI Seed 保证零抖动并支持本地复现。

### 4.6 强制负控（Mandatory Negative Controls）

每条不变量（I1–I9）必须至少记录 1 个受控突变，确认注入缺陷后测试立即变红、回滚后恢复变绿：
- **I2 负控**：放宽 `commitPromotion` 允许 `system_safety` 写入 `promote_live` → 权限矩阵与有状态测试必红；
- **I4 负控**：移除 `commitPromotion` 中旧 Live 的 `supersede` 停用语句 → 单活跃 Live 不变量必红；
- **I5 负控**：在 `packages/host-runtime/src/production-rulehost-gate.ts:311` 绕过 `global_rulecode_pauses` 查询，或尝试插入第二条 `status = 'paused'` 记录 → 全局熔断门控测试与部分唯一索引测试必红；
- **I6 负控**：允许对 `CHALLENGER` 执行 `safetyIsolate`，或在 `recoverToShadow` 中省略新 Shadow 决策绑定 → 隔离/恢复不变量与 `loadActivePolicies` 检验必红；
- **I8 负控**：移除 `resetToPending` 的 `NOT EXISTS (... activations ...)` 谓词，使已生效审批可被回退 → 审批耦合测试必红；
- **I9 负控**：回退 PR #3080 的跨激活计数隔离修复 → 重入序列属性测试必红。

## 5. Owner 决策门禁（M0 普查完成后携证据确认）

所有架构口径变更均遵循 AGENTS P1（先拿证据再做决定），以下 4 项决策在 PR A 的 M0 普查表交付后提交 Owner 拍板：

**OD-1 — `INSERT OR REPLACE INTO activations` 的收口策略（对应 F2）**
- **选项 A**：禁止对 `activations` 使用 `INSERT OR REPLACE`；再激活时必须生成新 `activation_id` 与新 `idempotency_key`（历史行永久保留只读）。
- **选项 B**：保留同 `idempotency_key` 再激活语义，但改为 `BEGIN IMMEDIATE` 内先断言旧行 `deactivated_at IS NOT NULL` 再执行受控替换。
- *初步倾向*：**A**（彻底消除静默删行导致的外键与审计断链风险；待 M0 确认现有再激活调用方依赖后定夺）。

**OD-2 — `safetyIsolate` 的合法源状态边界与调用方兜底（对应 F5 / C7）**
- **选项 A**：收紧 `safetyIsolate` SQL 谓词，仅允许隔离 `action = 'code_tool_hook_live_activate'` 且 `enforcement = 'eligible'` 的激活行（与 `recoverToShadow` 严格对称），并同步为 `openclaw-plugin/src/core/rulecode-safety-circuit.ts:70` 补齐拒绝/异常处理。
- **选项 B**：允许隔离 Shadow / Challenger，但同步提供显式退出边。
- *初步倾向*：**A**（Shadow / Challenger 本身不阻断工具调用，故障应走停用而非进入 Live 专属隔离态）。

**OD-3 — 已实证 Bug F4（`recoverToShadow` 摘要绑定断裂与源行留痕）的修复方案（对应 F4 / C3）**
- **选项 A**：在 `recoverToShadow` 同一 `BEGIN IMMEDIATE` 事务内：(1) 将源隔离 Live 行的 `deactivated_at` 置为 `decidedAt`；(2) 为新建的 `newActivationId` 写入显式摘要绑定决策（继承源 Live 最近一次 Owner 批准的 `enforcement_json`），确保 `loadActivePolicies` 立即识别，且不破坏历史数据读兼容性。
- **选项 B**：保持源隔离行 `deactivated_at IS NULL` 仅作留痕，但仍必须在同一事务内为 `newActivationId` 补写摘要绑定决策（否则 `rule-policy-active.ts:199-209` 必判 `policy_digest_unbound`）。
- *初步倾向*：**A**（既修复已证实的 `policy_digest_unbound` 契约断裂，又消除活跃表残留的 `deactivated_at IS NULL` 僵尸行）。

**OD-4 — 零生产调用遗留方法 `SqliteActivationStateStore.promoteActivation` 的处置（对应 F3）**
- **选项 A**：在 Export Surface Gate 确认无跨包消费者后直接删除，将晋级写入权严格收敛到 `SqliteActivationSafetyStore.commitPromotion` 单一权威（AGENTS P4）。
- **选项 B**：保留该方法，但内部强制委派给 `commitPromotion` 的安全守卫与审计要求。
- *初步倾向*：**A**（与 SPEC-002 PR D 清理零调用遗留守卫保持一致）。

## 6. 里程碑与 PR 拆分

严格沿用 SPEC-002 的分阶段交付节奏，确保每个 PR 职责单一、可独立回滚：

| PR | 里程碑 | 生产代码变更 | 退出门禁（Exit Gate） |
| :--- | :--- | :--- | :--- |
| **PR A** | M0 静态+动态普查 + M1 纯核验证（I2–I3、I5 投影、独立 Reference Oracle） | **无**（除非普查确认的高危 Bug 如 F4 经 Owner 批准提前修复） | PR 内附全渠道写入点普查表（含 Console 探针与 Memory 存储）、触发器边表、F2–F6 核验结论；OD-1～OD-4 获 Owner 确认；纯核穷举测试 + 负控全绿。 |
| **PR B** | M2 声明式单一真相源（`activation-transitions.ts`）+ 原子 SQL 写边界守卫 + Memory 存储对等（I1、I2、I6、I8） | 新增内部 `activation-transitions.ts`；按 OD-1～OD-3 收口 SQLite/Memory 激活与审批存储写边界，并补齐 `rulecode-safety-circuit.ts` 错误处理 | `principles-core`、`host-runtime`、`pd-cli`、`pd-console`、`openclaw-plugin` 相关套件全绿；SPEC-001/002 回归门禁全绿；非法边与越权突变负控必红。 |
| **PR C** | M3 有状态模型检验底座（`fc.commands` 覆盖 I1、I4–I9） | 仅修复经确认的实证发现 | 多 Seed 并发/重入/熔断/裁剪序列在 CI 稳定全绿；I1–I9 每条均记录红/绿负控证据。 |
| **PR D** | M4 遗留清理（按 OD-4 执行） | 仅删除零调用遗留方法（如 `promoteActivation`） | Export Surface Diff 与 OD-4 决策完全一致；全仓 `typecheck` 与 `verify:merge` 全绿。 |

> 约束：PR B 严禁在 PR A 的 M0 普查结论与 OD-1～OD-4 评审通过前启动，防止在未核实全量写入路径前强制执行错误假设。

## 7. 风险与缓解措施

| 风险 | 缓解措施 |
| :--- | :--- |
| 写边界守卫误伤 `prompt` / `skill` 停用路径或 Console 恢复探针（`ActivationsConsoleModel.ts:1101`） | 静态全仓检索 + 动态触发器普查双保险；`activation-transitions.ts` 按渠道建模；回滚探针纳入 M0 白名单核验；PR B 单提交可一键回滚。 |
| 收紧 `safetyIsolate` 导致 `openclaw-plugin/src/core/rulecode-safety-circuit.ts:70` 出现未捕获 Promise 拒绝 | PR B 将该调用方的错误捕获与测试作为必做项同步落地。 |
| `recoverToShadow` 修复或 `INSERT OR REPLACE` 收紧影响既有集成测试 Fixture | 按 SPEC-002 PR B 经验区分测试保真度：生产路径测试走真实授权入口，纯构造不可能状态的测试显式标注为 Fixture SQL 建数。 |
| Reference Oracle 无意复制生产代码假设 | 零生产代码导入，直接从 §3 形式化不变量独立编写；强制用突变负控反向校验测试敏感度。 |
| `fc.commands` 状态空间过大导致 CI 超时或抖动 | 限定单次运行最多 2 条谱系、6 条激活行、固定 CI Seed、支持按 Seed 本地重放，复用已验证稳定的 SPEC-001 文件 SQLite 底座。 |
| 跨包破坏 `pd-console` / `pd-cli` / `host-runtime` 读模型契约 | 不修改既有表结构列名，PR B/C 将 `rule-policy-shadow-summary-consistency.test.ts` 与 `activations-console-model.test.ts` 纳入必跑门禁。 |

## 8. 契约与验收标准

- **复杂度增量**：不新增数据库 Schema 迁移、不新增 Feature Flag、不向 `@principles/core` 公共导出面新增多余外部接口；仅在 `runtime/activation/` 内部新增 `activation-transitions.ts` 单一真相源模块。
- **不做的后果（`mvp-q-1-what-if-skip`）**：已证实的 `recoverToShadow` 摘要绑定断裂（F4）持续存在；`INSERT OR REPLACE` 覆写、零调用无审计 `promoteActivation`、`safetyIsolate/recoverToShadow` 不对称性与重入跨表统计漂移会在后续迭代中反复引入治理隐患。
- **可观测性（`mvp-q-2-how-observed`）**：每个 PR 交付对应的静态/动态普查表、不变量负控红绿记录；运行时写边界拒绝均返回带明确边名称、渠道与原因码的结构化 `PDRuntimeError`。
- **回滚方式（`mvp-q-3-how-disabled`）**：直接回滚 PR B 守卫提交即可恢复原行为，不涉及任何持久化数据结构变更。
- **完成定义（Done When）**：
  1. PR A–C 全部退出门禁通过（PR D 按 OD-4 执行）；
  2. `packages/principles-core`、`packages/host-runtime`、`packages/pd-cli`、`packages/pd-console`、`packages/openclaw-plugin` 对应测试集、全仓 `typecheck`、root `lint` 与 `npm run verify:merge` 全部绿灯；
  3. 交付 Owner Review Card，且保持"AI 不自动合并"原则。
