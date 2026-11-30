# PD Phase 1.5 — Forward Evidence Capture 设计与测试报告（WS-7）

**版本：** v1.0
**日期：** 2026-11-29
**范围：** `tool_calls.turn_id` 前向精确关联（SPEC §R9）+ 环境证据前向采集（SPEC §R10）
**原则：** 只修前向写入；历史数据零回填；复用现有 canonical 身份与写入路径；不新建数据管理体系。

## 1. turn_id — 精确 Turn→ToolCall 关联

### 1.1 Canonical 身份的选择

trajectory.db 的"turn"没有单一表：用户轮 = `user_turns` 行、助手轮 = `assistant_turns` 行（AUTOINCREMENT rowid）。Tool call 发生在助手轮内部，写入时助手轮行**可能尚不存在**（OpenClaw 轮生命周期：工具事件先于 llm 钩子落行），因此 rowid 关联在写入时点不可靠。

真正稳定且已存在的 canonical 身份是 **宿主指派的轮标识**：

- OpenClaw：`event.runId`（写入 `assistant_turns.run_id NOT NULL`——每个助手轮都有）
- Codex：`HostEventContext.turnId`（codex pd-hook 已有 turnId→runId 映射，:455）
- WorkBuddy：`HostEventContext.turnId`（可能缺失 → NULL，不合成）

因此 `tool_calls.turn_id` = 宿主轮标识，与 `assistant_turns.run_id` **同源同值**，`tool_calls ⋈ assistant_turns ON run_id = turn_id` 成为精确等值连接（测试含此 join 断言）。

**已知限制（评审轮 1 澄清，如实披露）**：`runId` 是宿主的 agent-run 标识——同一次 run 内发生多次模型调用（model-loop attempt）时，这些轮次共享同一 `runId`，因此 `turn_id` 关联的精确度是**宿主轮标识级**（远强于时间窗近似），不是 `assistant_turns` 单行级。精确到单条助手轮需要宿主在工具事件时刻提供 per-call turn identity（当前 OpenClaw/Codex 事件契约均不携带；工具调用发生在轮行落库前，rowid 不可得）。收窄此项属宿主适配器演进，列为 follow-up。

### 1.2 Schema 变更（全部加性、向后兼容）

| 变更 | 位置 | 兼容性 |
|---|---|---|
| `ALTER TABLE tool_calls ADD COLUMN turn_id TEXT` + `idx_tool_calls_session_turn_id` | core `trajectory-schema.ts`（applyTrajectorySchemaBase，随既有 tool_use_id/project_dir/host_kind 三连先例） | 幂等；duplicate-column 容错 |
| 同一 ensure 的三处镜像：host-runtime 原生开链（`ensureToolCallsTurnIdColumn`）、governance admission 开链（`ensureForwardEvidenceSchema`）、plugin 写入器（`ensureTurnIdColumn` 私有 guard） | `production-pain-evidence.ts` / `governance-signal-admission.ts` / openclaw `trajectory.ts` | 老插件建库 + 新插件写入不炸 |
| `TrajectoryToolCallInput.turnId?: string \| null` | core `trajectory-types.ts` | 旧调用者零改动 |

### 1.3 写入语义

- **写入时精确关联**：共享生产处理器（三宿主同路）INSERT 列表加入 `turn_id`，值 = `event.context.turnId ?? null`；OpenClaw 插件路径两个调用点传 `hostIdString(event.runId)`。
- **不合成**：宿主未给轮标识 → NULL（宿主适配器解码器本就禁止合成 turnId，写入端同样不猜）。
- **不回填**：历史行保持 NULL；专项测试证明 pre-Phase-1.5 行在加列后仍 NULL，同时新行携带精确 id。
- **不静默丢失**：共享处理器经 `hasProductionPainSchema` 对 INSERT 语句做 prepared-statement 探针——列缺失直接拒绝（schema_invalid），绝不退回无 turn_id 的旧写入形态。
- **事务一致性**：turn_id 与既有 13 列同一 INSERT 语句、同一事务、同一 dedup 门（先 probe 后插），不存在"先插行后补 id"的中间态。
- **语义澄清（测试钉死）**：同一会话中两个不同 turnId 的事件 = 两个不同事件（eventId 派生含 turnId）→ 两行各自携带自己的精确 turn_id——这不是去重失效，是精确归属。

### 1.4 测试证据（全绿）

`packages/host-runtime/tests/production-pain-evidence.test.ts` Phase 1.5 describe：
1. 有 turnId → 行内精确值；
2. 无 turnId → NULL（不合成）;
3. legacy 行零回填 + 新行精确值并存；
4. 不同 turnId → 两行各携其 id（无窗口归属）。

`packages/openclaw-plugin/tests/core/trajectory.test.ts`：插件写入器精确持久化 + `⋈ assistant_turns.run_id` join = 1 的断言。

## 2. environment_snapshots — 前向环境证据

### 2.1 形态决策

不建独立环境采集系统（指令红线）。加性表挂进 trajectory.db（研究路径已读的同一库），由既有共享证据写入路径顺带落一行：

```sql
CREATE TABLE IF NOT EXISTS environment_snapshots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT, capture_kind TEXT NOT NULL,
  host_kind TEXT, host_version TEXT, runtime_version TEXT,
  agent_config_digest TEXT, model_config_digest TEXT,
  repo_commit TEXT, workspace_state_digest TEXT, feature_flags_digest TEXT,
  capture_schema_version TEXT NOT NULL, captured_at TEXT NOT NULL,
  payload_json TEXT NOT NULL, payload_sha256 TEXT NOT NULL)
```

### 2.2 采集纪律（SPEC §R10 逐条对齐）

- **最小化 + 白名单**：`recordEnvironmentSnapshot`（core 导出）只序列化固定 8 个字段；payload 出现非白名单/非字符串值 → 拒绝（`payload.repoCommit must be a string or null`）。秘密**排除于构造**，不是采集后再脱敏。
- **未知 ≠ 猜测**：适配器不知道的事实保持 NULL（`afterToolCallEnvironment` 选项按字段可选）。
- **不可变 + 可校验**：行含 `capture_schema_version: "pd-environment-snapshot.v1"` 与 `payload_sha256`（行内容绑定）。
- **频率控制**：每 handler 进程每会话一行（closure Set），不是每个工具调用一行。
- **失败降级可观测**：采集异常 → `environment_snapshot_failed:*` warning，工具证据写入不受影响（rc-9）。
- **不入秘密**：无环境变量转储、无凭据字段；测试断言 payload 键集合 = 白名单且不含 apiKey。

### 2.3 接线面

- `createProductionPainEvidenceHandler`：新增 `environmentProvider` 选项；首次工具证据写入时在同一事务后采集。
- `createProductionHostRuntime`：新增 `afterToolCallEnvironment` 选项透传（三宿主适配器可逐步供数——本轮接通通道 + 机制，宿主适配器各自供数列为接入后续项，如实记录未完成）。
- governance admission 开链经 `ensureForwardEvidenceSchema` 同步建表。

### 2.4 测试证据

`production-pain-evidence.test.ts`：一次采集 + 每会话恰一行 + 适配器供数落列 + payload sha 绑定断言 + 白名单键集合断言；`trajectory-schema.test.ts`：新库含表/列、存量库加性收敛且 legacy NULL、写入器白名单拒绝/字段校验/rc-3 fail-loud 三例。

### 2.5 与 BEHAVIOR_BRANCH 门的关系

Probe 的 `ENVIRONMENT_UNAVAILABLE` 门**未删未弱化**（SPEC §11 明确禁止删除）。历史样本继续被阻断；本机制为**未来**样本提供环境证据来源——后续工单（登记于验收报告 §Remaining）：probe 对含环境快照的新形态快照的 BEHAVIOR_BRANCH 判定逻辑接入（当前 probe 不读 environment_snapshots，属显式 NOT_EVALUATED 边界，不冒充已支持）。

## 3. 多宿主兼容边界

- 复用现有 `GovernanceHostKind` 枚举（openclaw/codex/workbuddy）；未知宿主保持 NULL host_kind（既有规则不变，不静默归类）。
- WorkBuddy/Codex 无轮权威时 turnId 缺失 → NULL + 能力边界如实（Codex 的 turnId→runId 映射已存在；WorkBuddy 若宿主不提供则为 NULL——符合"旧宿主不支持新字段时必须有明确能力标记"）。
