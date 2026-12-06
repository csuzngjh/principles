# SPEC-PD-PAIN-DETECTION-UPGRADE-001：痛苦信号感知升级与三宿主能力对齐规范

**Status:** v0.6 — Rebased on `origin/main@515338e`, W1–W6 Closed & Ready for Final Review

**Date:** 2026-12-02

**Code Baseline:** `origin/main@515338e`（已对齐 PR #2876 `PD_FORWARD_DATA_COLLECTION_MVP_PLAN.md`、PR #2877 退役 V1 empathy 空壳、PR #2879 WorkBuddy 安装器模块化）

**Upstream Verification Sources:**
* OpenClaw：`github.com/openclaw/openclaw`（`docs/plugins/hooks/reference.md`）
* Codex CLI：`github.com/openai/codex`（`codex-rs/hooks/src/events/`）
* WorkBuddy / CodeBuddy：严格区分 **CodeBuddy Code CLI v1.16.0+（Beta 文档）** 与 **WorkBuddy Desktop 实测版本证据**（历史复验报告 Desktop 5.8.2 / engine 2.161.0；社区报告 Desktop 5.7.6 目录差异），未实测的 Desktop UI 能力一律标为 **`UNKNOWN`**

**Companion Technical Design:** `docs/specs/TD-PD-PAIN-DETECTION-UPGRADE-001.md`

**Related Specs & ADRs:**
* `docs/specs/SPEC-PD-PAIN-SEMANTICS-AND-DETECTION-ARCHITECTURE-001-v0.3.1.md`
* `docs/specs/SPEC-PD-AGENT-PAIN-INGRESS-001.md`
* `docs/specs/SPEC-PD-CROSS-HOST-KEYWORD-PAIN-001-v0.2.md`
* `docs/reports/PD_FORWARD_DATA_COLLECTION_MVP_PLAN.md`（PRI-1333）
* `docs/brand/PD_UX_PRINCIPLES.md`

## 0. 背景、目标与研究层边界

本规范属于 **产品层 Pain 感知与人机协同确认（Pain Inbox）升级**，解决“手动挡体感严重”和“仅靠用户开口纠偏导致漏报”两个痛点。

### 与研究层（PRI-1333）的边界
* **口径分离**：PRI-1333 以送达 PD 的 `Tool-action opportunity` 为研究观测单位，严格区分 `Tool-action opportunity`、`Pain row` 与完整 `Behavior Deviation Event`；本规范不改变 PRI-1333 口径，也不代替 PRI-1333 的 E1 研究 Pilot 授权。
* **底层单主干**：不新建第二套 Pain Writer、平行数据库或独立后台服务；三宿主 Pain Inbox 最终统一收敛到现役 Canonical Pain Admission 主干与跨库恢复机制。

## 1. 三宿主能力矩阵（绑定实测版本，未实测项显式标 `UNKNOWN`）

| 维度 | **OpenClaw** (`openclaw/openclaw` / `packages/openclaw-plugin`) | **Codex CLI** (`openai/codex` / `packages/codex-adapter`) | **WorkBuddy / CodeBuddy** (`packages/workbuddy-adapter`) |
| :--- | :--- | :--- | :--- |
| **运行形态** | Gateway 进程内插件 + PD Service Host worker | 子进程 `pd-hook` + PD Service Host worker | 子进程 `wrapper.cjs <Event>` + PD Service Host worker |
| **上游原生能力** | `before_prompt_build`、`before_tool_call`、`after_tool_call`、`llm_output`、**`agent_end`**、`session_end`、`run_stopped`、`before_reset` | `SessionStart`、`UserPromptSubmit`、`PreToolUse`、`PostToolUse`、`Stop`、`SessionEnd`、`Interrupt`、`Compact`、`PermissionRequest` | **CodeBuddy Code CLI v1.16.0+（Beta）**：官方文档列出 27+ 事件；<br>**WorkBuddy Desktop**（历史复验 5.8.2 / engine 2.161.0；5.7.6 存在配置目录差异）：headless CLI 测试不能证明 Desktop UI 行为，除下栏已实机验证子集外其余桌面端能力标为 **`UNKNOWN`** |
| **PD 现役已注册与实测子集** | `before_prompt_build`、`before_tool_call`、`after_tool_call`、`llm_output`（4 个已接；R5 接入上游 `agent_end`） | `SessionStart`、`UserPromptSubmit`、`PreToolUse`、`PostToolUse`、`Stop`、`SessionEnd`（6 个已接） | `PreToolUse`、`PostToolUse`、`PostToolUseFailure`、`UserPromptSubmit`、`SessionStart`、`Stop`（6 个已注册；其他事件 **`UNKNOWN`**） |
| **轨迹与候选存储 (`trajectory.db`)** | `user_turns`、`assistant_turns`、`tool_calls`、`signal_confirmations`（`openclaw-target-turn-capture.ts` 同步写 `governance_observations`） | `tool_calls` + `governance_rollouts` + `governance_observations` + `governance_signal_admissions` | 同 Codex |

## 2. 核心设计原则（不可违背的不变量）

1. **零新增特性开关，现役 4 开关默认全面打开**：
   * 严禁新增任何特性开关；将现役 4 个默认关闭的感知开关（`automatic_pain_submission`、`codex_conversation_ingestion`、`workbuddy_conversation_ingestion`、`workbuddy_live_keyword_pain`）默认值统一改为 **`true`**。
2. **Feature Flag 与 Consent Ledger 严格分离，绝不由安装器替 Owner 自动签字（W1 + W2）**：
   * **不通过安装器自动写入 WorkBuddy Consent**：移除任何在安装阶段自动授予 `owner_directive` 的逻辑。WorkBuddy 首次对话读取授权**必须经过明确披露并由 Owner 显式确认**（通过 `pd workbuddy setup --accept` 或 Console 首次披露弹窗一键确认）；未获授权前继续严格遵守 `consent_missing` 的 fail-closed 行为。
   * **全写入共用一把锁（W2）**：Consent Ledger 的所有写入操作（首次授予、显式重授、撤销）共用同一把排他文件锁，防止并发 `grant` / `revoke` 互相覆写；已有 `revoked` 状态绝不被普通恢复或安装流程覆盖，且保留其他宿主槽位。
   * **明确区分「暂停感知」与「撤销授权并清退」**：暂停仅停用采集、保留历史数据；撤销写入 `revoked` 并触发 Source Revocation Sweep，恢复必须经 Owner 显式重新授权。
3. **保留来源真实性、现役门禁与中性纠偏边界**：
   * Inbox 批准后 Origin 保留 `{ kind: 'automatic_hook', source: '<host>_pain_inbox' }`，Owner 批准记为独立审核决策，原始证据复用 `identity: { kind: 'host_observation', observationId }` 与 `evidence.entries[].sourceRef`。
   * **中性纠偏不强行扭曲 PainType**：现役 `PainIngressReport.painType` 支持 `tool_failure` / `subagent_error` / `user_frustration` / `principle_deviation` / `unclassified`。无负面情绪证据且无原则偏离锚点的平静中性纠偏，在 Inbox 中仍可标记为「已确认观察记录（`acknowledged_observation`）」留存，**不强行升格为 `user_frustration` 或 `principle_deviation`**。
   * 完整保留 `confidence-gate.ts` 的 `none` / `pending_low_confidence` 区分及 Gate 3（无前置行为 `0.9` 门槛）。
4. **单一 Canonical Pain Admission 主干**：
   * 不新建第二套 Pain Writer 或平行数据库；OpenClaw 批准时桥接写入统一 GSA Admission Marker，三宿主共享同一条 Canonical Admission 与跨库恢复链路。

## 3. 分阶段实施方案（R1 → R5，闭合 W1–W6）

### R1：默认全面开启 + Consent 原子锁 + `Stage2ContextHydrator`

* **R1-1（零新开关 + W1/W2 授权边界与原子锁）**：
  * 4 个现役默认关闭开关默认改为 `true`；安装器不自动授予 WorkBuddy Consent，由 `pd workbuddy setup --accept` 或 Console 披露确认写入；`consent.ts` 所有写入统一加排他锁（含 `grantConsentIfAbsent()` 保护 `revoked` 与其他宿主槽位）。
  * Console 配置 API（复用 `pd-config-store.ts` 的 `updateFeatureFlag`）清晰分离「暂停/恢复感知」「显式授权」与「撤销授权并清退」。
* **R1-2（`Stage2ContextHydrator`）**：
  * `PendingCorrectionCandidate` 通过 `logical_observation_key` 关联 `governance_observations`（校验 `host_kind`、`rollout_identity`）获取真实 `rollout_row_id`、`sourceOrder`、`observedAt`（绝不用 GSA `created_at`）。
  * 按 `rollout_row_id` 查询 `kind IN ('assistant_turn', 'tool_call')` 且 `retention_class IN ('operational', 'promoted')`；混合排序或无法证明先后时返回 `priorAssistantTurnCount: null`（绝不伪造 `0`）。

### R2：三宿主完整 `Pain Inbox` 状态机、GSA Marker 桥接与 `source_revoked` 终态（W3 + W4）

* **R2-1（Core 置信度门 + 三宿主全链路接线）**：
  * 正向 `correction && is_feedback` 且 `confidence ∈ [0.45, required)` → `'inbox_candidate'`；其余低置信度保持 `'pending_low_confidence'`。
  * OpenClaw `signal-collector-host.ts`（`confirmPendingSignal` 与 inline Stage-2 路径）在 `mapLlmResultToOutput()` / `routeStrong()` 前拦截 `inbox_candidate`；`TrajectoryDatabase` 排除 `inbox_*` 且拆分 `pending_llm_review` 与 `inbox_candidate` 统计。
  * Codex / WorkBuddy GSA 状态机（`recordPendingCorrectionReview`、`parsePendingReviewMeta`、`settlePendingCorrection`、`claimPendingCorrectionCandidates`）将 `inbox_candidate` 作为 Stage-2 终止分流态；每 `(host_kind, root_session_id, signal_kind)` 上限 2 条。
* **R2-2（W3 完整 CAS 状态机 + OpenClaw 桥接 GSA Marker）**：
  * 不向无对应字段的 `signal_confirmations` 硬写 `canonical_pain_id` / `diagnostician_task_id`；OpenClaw 候选在批准事务中转换为统一的 **GSA Admission Marker**（`host_kind = 'openclaw'`），由该 Marker 统一承载 `canonical_pain_id`、`diagnostician_task_id`、`ownerApproval` 及跨 `trajectory.db` ↔ `.pd/state.db` 恢复。
  * 完整 CAS 转换：`inbox_candidate` → `inbox_approving`（带 `claim_token` + `claimed_at`，支持崩溃后超时恢复与防并发双击）→ Canonical Admission → `inbox_approved`。
  * 精确映射：`mid_confidence_correction`（仅含负面情绪或 Owner 确认挫败时 → `user_frustration`，平静中性纠偏留作 `acknowledged_observation`）、`trajectory_stall` → `tool_failure`、`idle_audit_deviation` → `principle_deviation`（缺可核实 `deviationAnchor` 则不可升格）。
* **R2-3（W4 撤回终态 `source_revoked`）**：
  * 扩展 `source-revocation-sweep.ts`，对 GSA 的 `inbox_candidate` 与 OpenClaw `signal_confirmations` 中对应宿主的 `inbox_candidate` 均置为显式终态 **`source_revoked`**（立即不可见、不可批准，同时清退正文）。
  * 未来重新授权仅对新采集生效，**绝不复活已置为 `source_revoked` 的历史候选**。
* **R2-4（Console `PainPage` 收件箱 Tab）**：零新增侧边栏，`/pain` 新增默认前置 Tab「待确认疑似偏差」（标注当前工作区、来源筛选、批量忽略、快捷键、5 秒 Undo、确认后 `[查看诊断进度 →]` 跳转；中性纠偏提供「标记已阅观察」而非强制贴情绪标签）。

### R3：Pain 感知流转状态与诚实状态页（`/ingestion-status`、`/settings`、`/welcome`）

* `/focus` 绝不放 KPI 看板；`/ingestion-status` 展示三宿主 6 维诚实健康态（含 WorkBuddy 首次披露一键授权入口）与按宿主去重的近 7 天「Pain 感知流转状态」（OpenClaw 仅计 `user_turns`，Codex/WorkBuddy 计 `governance_observations(kind='user_turn')`）。
* 空态诚实显示「暂无可确认候选」，绝不宣称“宿主运行平稳”。

### R4：原地打转 / 反复试错检测（W5 跨表关联排序与空错误降级，仅入 Inbox）

* **跨表确定性关联合同**：`source_order` 位于 `governance_observations` 而不在 `tool_calls`；R4 必须通过 **`(host_kind, root_session_id = session_id, tool_use_id)`** 将 `tool_calls` 与 `governance_observations` 关联并验证**唯一匹配**，以关联到的 `source_order`（同回合多调用辅以回合内序号）作为真实执行顺序。
* **无法唯一关联或缺少错误信息时诚实降级**：关联不唯一或无 `source_order` 时直接返回 `UNKNOWN / INCOMPLETE`（**严禁退回补录写入时间 `created_at` 排序**）；当补录行 `error_type` 与 `error_message` 为 `NULL` 且 `result_preview` / `sanitized_tool_facts_json` 无法明确证明非基础设施故障时，归为 `UNKNOWN` 跳过，绝不将未知错误默认认定为行为偏差。
* 按 `(host_kind, session_id)` 隔离，`success` 与 `unknown` 均打断连续失败序列，缺失可靠 `targetPath` 时跳过，连续 `≥ 3` 次同指纹失败写入 `governance_signal_admissions`（`inbox_candidate`）。

### R5：空闲回合轻量复盘（W6 准确回合结束事件与历史版本诚实降级，仅入 Inbox）

* **真实回合结束与空闲触发（零新后台服务）**：
  * **Codex / WorkBuddy**：以 `Stop` 更新会话最后完成时间；
  * **OpenClaw**：优先接入上游原生 **`agent_end`** 事件（绝不单独拿 `llm_output` 当回合结束；若旧版宿主缺失 `agent_end`，必须叠加“无运行中工具调用 / 无活跃 run”检查）；
  * 现役 Worker 周期巡检“总轮次 `≥ 5` 且回合完成后空闲 `≥ 5` 分钟”的会话，受幂等键 `idle_audit:<host_kind>:<root_session_id>:<last_observation_id>` 保护，并遵守每工作区已授权与已配置 LLM 前置条件。
* **真实注入事件与历史版本/生命周期降级**：
  * 仅以现役 **`runtime_v2_prompt_activations_injected`**（`principleIds`、`activationIds`、`artifactIds`、`runId`、`hostKind`、`eventId`）证明当轮可见性；
  * `principleVersion` 必须经注入事件中的 **`artifactIds`** 追溯不可变产物版本元数据；
  * 鉴于现役 `activations` 表采用 `INSERT OR REPLACE` 且 `PRI-932`（`activation_lifecycle_events`）仍为 DRAFT，若 `activation_id` 存在覆盖重激活或无法可靠证明行为时刻（`observed_at`）处于对应激活周期/版本，**必须显式返回 `verdict: 'INCONCLUSIVE'`**（绝不根据当前状态倒推历史）。
* **可执行日预算表**：在现有 `trajectory.db` 内增设轻量表 `idle_audit_daily_budgets(workspace_key, utc_day, used_count, updated_at)`，调用 LLM 前经 `BEGIN IMMEDIATE` 原子预留（UTC 自然日每工作区上限 10 次，超时照常计费）。

### Deferred（暂缓）：静默返工检测（Silent Rework）

* 需 `PreToolUse` + `PostToolUse` 双 Hash 采样与格式化过滤，本轮暂缓。

## 4. 验收标准（Exit Criteria）

* **R1**：4 开关默认 `true`；安装器不自动写 WorkBuddy Consent（无授权时保持 `consent_missing`）；Consent 共享锁并发 `grant` vs `revoke` 单测全绿；`Stage2ContextHydrator` 真实时间、宿主隔离、保留状态、混合排序返 `null` 与 Gate 3 零回归测试全绿。
* **R2**：OpenClaw 桥接 GSA Marker 批准、完整 `inbox_candidate → inbox_approving → inbox_approved` CAS 与崩溃恢复/双击/并发撤回注入测试全绿；`source_revoked` 终态及重授不复活测试全绿；中性纠偏不强行升格测试与 Console UI 测试全绿。
* **R3**：按宿主去重交互计数与诚实空态测试全绿。
* **R4**：`(host_kind, root_session_id, tool_use_id)` 唯一关联排序、不唯一返回 `UNKNOWN` 不退回 `created_at`、补录空错误字段降级、`(host_kind, session_id)` 隔离与负向测试全绿。
* **R5**：OpenClaw `agent_end` 触发、`runtime_v2_prompt_activations_injected` + `artifactIds` 版本解析、`activations` 覆盖写返回 `INCONCLUSIVE`、`idle_audit_daily_budgets` `BEGIN IMMEDIATE` 并发预留与超时计费测试全绿。