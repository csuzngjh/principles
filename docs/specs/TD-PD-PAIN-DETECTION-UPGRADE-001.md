# TD-PD-PAIN-DETECTION-UPGRADE-001：痛苦信号感知升级与控制台 UX 改造技术方案

**Status:** v0.6 — Rebased on `origin/main@515338e`, W1–W6 Closed & Ready for Final Review  
**Date:** 2026-12-02  
**Companion SPEC:** `docs/specs/SPEC-PD-PAIN-DETECTION-UPGRADE-001.md`  
**Research Boundary:** `docs/reports/PD_FORWARD_DATA_COLLECTION_MVP_PLAN.md`（PRI-1333）  
**UX Constitution:** `docs/brand/PD_UX_PRINCIPLES.md`  
**Code Baseline:** `origin/main@515338e`（含 PR #2876、#2877、#2879）

## 1. 核心架构不变量（闭合 W1–W6）

1. **W1 + W2（零新开关 + 严守 Consent 边界与单锁原子性）**：现役 4 个特性开关默认 `true`（零新增开关）；**移除安装器自动授予 WorkBuddy Consent 的逻辑**，首次授权必须经披露与 Owner 显式确认；所有 Consent 写入共用同一把排他文件锁，杜绝 `grant` / `revoke` 竞争。
2. **W3（统一 GSA Marker + 完整 CAS 状态机）**：不向无对应列的 `signal_confirmations` 硬写 Pain/Task ID；OpenClaw 批准时桥接写入统一 GSA Admission Marker，完整定义 `inbox_candidate → inbox_approving(claim_token) → inbox_approved` 状态转换与崩溃恢复。
3. **W4（显式撤回终态 `source_revoked`）**：撤回清退时将 OpenClaw 与 GSA 的 Inbox 候选均置为 `source_revoked` 终态，未来重新授权绝不复活旧候选。
4. **W5（R4 跨表唯一关联排序）**：通过 `(host_kind, root_session_id, tool_use_id)` 唯一关联 `tool_calls` 与 `governance_observations` 取 `source_order`，关联不唯一或补录缺错误字段一律诚实降级 `UNKNOWN`。
5. **W6（R5 准确触发与历史版本降级）**：OpenClaw 改用上游原生 `agent_end`；原则可见性采用 `runtime_v2_prompt_activations_injected` + `artifactIds` 版本解析，历史激活周期或版本不可证实一律返回 `INCONCLUSIVE`；日预算落库于 `trajectory.db` 内的 `idle_audit_daily_budgets`。

## 2. 后端与核心运行时技术方案（R1 → R5）

### 2.1 R1-1：零新开关默认全开 + W1/W2 Consent 边界与共享锁

1. **特性开关默认值放开（零新开关）**：
   * `feature-flag-contract.ts`：`automatic_pain_submission`、`codex_conversation_ingestion`、`workbuddy_conversation_ingestion` 默认值改为 **`true`**。
   * `packages/workbuddy-adapter/src/pd-hook.ts`（L352）：`workbuddy_live_keyword_pain` 默认开启（仅显式 `false` 时关闭）。
2. **WorkBuddy Consent 严格 Fail-Closed + 单锁全写入保护（`packages/host-runtime/src/conversation-ingestion/consent.ts`）**：
   * **安装器不自动签字（W1）**：`installers/workbuddy/governance-config.ts` 不写入任何 `granted` / `owner_directive` 记录；无授权记录时 `readSourceMaterialAuthorization()` 保持返回 `consent_missing`。首次授权仅能由 Owner 查看披露后通过 `pd workbuddy setup --accept` 或 Console 披露弹窗一键确认触发。
   * **全写入共享排他锁（W2）**：为 `recordConversationIngestionConsent()`、`grantConsentIfAbsent()` 与撤销写入统一加装同一把锁文件（例如 `<ledgerPath>.lock` + 退避重试），确保任意并发的 `grant` / `revoke` 串行化执行，完整保留其他宿主槽位，且 `grantConsentIfAbsent()` 仅允许 `not_present → granted`（遇到 `revoked` 拒绝写入）。
3. **Console 配置路由（扩展 `packages/pd-console/src/server/routes/config.ts`，复用 `pd-config-store.ts` 的 `updateFeatureFlag`）**：
   * `GET /api/config/pain-perception?workspace=<dir>`：返回工作区名、三宿主 6 维健康态（含 WorkBuddy `consentDecision`）及 `llmConfigured`。
   * `PATCH /api/config/pain-perception`（暂停 / 恢复）：仅修改现役 Feature Flag，不销毁数据、不覆盖 `revoked`。
   * `POST /api/config/pain-perception/grant-consent`（Owner 确认披露后调用，写 `granted`）与 `POST /api/config/pain-perception/revoke-consent`（写 `revoked` 并触发 Source Revocation Sweep）。

### 2.2 R1-2：`Stage2ContextHydrator`（`packages/host-runtime/src/stage2-context-hydrator.ts`）

1. 先按 `(host_kind, rollout_identity, logical_key = candidate.logicalObservationKey)` 关联 `governance_observations` 取候选真实的 `rollout_row_id`、`source_order`、`observed_at`（绝不用 GSA `created_at`）；若来源授权已被撤销或查无记录，立即返回 `null`。
2. 按 `rollout_row_id` 查询 `kind IN ('assistant_turn', 'tool_call')` 且 `retention_class IN ('operational', 'promoted')`（排除 `expired`/`rolled_back`/`quarantined`）。
3. 混合排序保护：同 `rollout_row_id` 存在 `source_order IS NULL` 混杂或候选自身无 `source_order` 时，标记 `incomplete: true` 且 **`priorAssistantTurnCount` 返回 `null`**（绝不伪造 `0` 触发 Gate 3 的 `0.9` 惩罚）。
4. 按 `host_turn_id` 归一化构造 `Stage2ConversationContext`，在 `signal-stage2-cycle.ts` 传入 `input.classifier` 并透传 `priorAssistantTurnCount` 给 `recordPendingCorrectionReview`。

### 2.3 R2：三宿主完整 `Pain Inbox`、W3 CAS 状态机与 W4 `source_revoked` 终态

#### 1. `confidence-gate.ts` 与三宿主 Stage-2 接线
* 正向 `correction && is_feedback` 且 `confidence ∈ [0.45, required)` → `'inbox_candidate'`；其余低置信度保持 `'pending_low_confidence'`，不改变 `none` 与 `0.9` 语义。
* OpenClaw：`signal-collector-host.ts`（`confirmPendingSignal` L917 与 inline L555）在 `mapLlmResultToOutput()`/`routeStrong()` 前拦截 `inbox_candidate`，写入 `signal_confirmations.resolution = 'inbox_candidate'`；`TrajectoryDatabase` 排除 `inbox_*` 与 `source_revoked` 并拆分 `pending_llm_review` / `inbox_candidate` 计数。
* Codex / WorkBuddy：GSA 完整状态机将 `inbox_candidate` 视为 Stage-2 终止分流态；每 `(host_kind, root_session_id, signal_kind)` 未处理上限 2 条；7 天 Inbox TTL 由现役 worker housekeeping 清理。

#### 2. W3：OpenClaw 桥接 GSA Marker + 完整 CAS 抢占与跨库恢复
* **解决 `signal_confirmations` 缺列问题**：不向 `signal_confirmations` 强行回写不存在的 `canonical_pain_id`/`diagnostician_task_id`；当 Owner 批准一条 OpenClaw Inbox 候选时，在批准事务中于 `governance_signal_admissions` 创建/绑定一条统一 **GSA Admission Marker**（`host_kind = 'openclaw'`、`logical_observation_key = 'openclaw:confirmation:' + confirmationId`），由该 Marker 统一承载 `canonical_pain_id`、`diagnostician_task_id`、`ownerApproval` 及现役跨 `trajectory.db` ↔ `.pd/state.db` reconciliation！
* **完整状态转换合同**：
  ```text
  inbox_candidate
       │  CAS 抢占 (写入 inbox_approving + claim_token + claimed_at)
       ▼
  inbox_approving ──(进程崩溃超 claim TTL)──► 下次 worker/重入检查：
       │                                      若 canonical_pain_id 已落盘则继续补建 Diagnostician 任务；
       │                                      若未落盘则安全回退 inbox_candidate
       │  执行 Canonical Admission (evaluatePainIngress → pain_events → Diagnostician Task)
       ▼
  inbox_approved (终态；重复点击幂等返回已有 canonical_pain_id + diagnostician_task_id)
  ```
* **并发与异常覆盖**：
  1. 双击 / 两名 Owner 并发批准：仅首个拿到 `claim_token` 的请求进入 `inbox_approving`，其余直接返回幂等结果或 `already_in_progress`；
  2. 写 `pain_events` 后、建 `Diagnostician` 任务前崩溃：由 GSA 现役 `idx_governance_signal_admissions_missing_task` 跨库 reconciliation 幂等补建任务；
  3. 批准过程中与 Source Revocation Sweep 并发：CAS 条件同时校验当前状态非 `source_revoked`，且批准前实时复核 `readSourceMaterialAuthorization()`。
* **Origin、证据字段与中性纠偏映射（P2-1）**：
  * Origin 保留 `{ kind: 'automatic_hook', source: '<host>_pain_inbox' }`，Owner 审核记入 GSA `ownerApproval` 字段；证据复用现役 `identity: { kind: 'host_observation', observationId }` 与 `evidence.entries[].sourceRef`。
  * `mid_confidence_correction`：有明确情绪证据或 Owner 确认挫败 → `user_frustration`；无情绪且无原则锚点的平静中性纠偏 → 标记为 `acknowledged_observation` 留在 Inbox 归档，**不强行升格为正式 Pain**。
  * `trajectory_stall` → `tool_failure`；`idle_audit_deviation` → `principle_deviation`（缺可核实 `deviationAnchor` 不可升格）。

#### 3. W4：Source Revocation Sweep 显式终态 `source_revoked`
* 修改 `packages/host-runtime/src/source-revocation-sweep.ts`：
  1. 将目标宿主在 `governance_signal_admissions` 中所有 `decision IN ('inbox_candidate', 'inbox_approving')` 的行显式置为终态 **`decision = 'source_revoked'`** 并清空证据载荷；
  2. 对 OpenClaw 撤销时，无论同工作区其他宿主是否仍有授权，都将 `signal_confirmations` 中 `resolution IN ('inbox_candidate', 'inbox_approving')` 的行显式置为终态 **`resolution = 'source_revoked'`** 并按既有规则清理正文（避免因共享表跳过清理导致旧候选在未来重新授权后“复活”）；
  3. `listPainInboxItems()` 与 `admitOwnerApprovedInboxCandidate()` 严格排除 `source_revoked`，重新授权只对之后新产生的记录生效。

### 2.4 R3：Pain 感知流转状态 API（`GET /api/ingestion/flow-status`）

* 按宿主去重 `totalUserTurns`（OpenClaw 仅计 `user_turns`，Codex/WorkBuddy 计 `governance_observations(kind = 'user_turn')`）；输出真实计数与三宿主 6 维 `HostPerceptionHealth`（显式展示 WorkBuddy 授权状态与一键披露授权入口）；空态诚实显示「暂无可确认候选」。

### 2.5 R4：原地打转检测（`trajectory-stall-detector.ts`，闭合 W5）

1. **跨表唯一关联获取真实顺序**：
   ```sql
   SELECT tc.id, tc.tool_name, tc.outcome, tc.error_type, tc.error_message,
          tc.params_json, tc.result_preview, tc.tool_use_id,
          go.source_order, go.source_ordinal, go.sanitized_tool_facts_json
   FROM tool_calls tc
   JOIN governance_observations go
     ON go.host_kind = tc.host_kind
    AND go.root_session_id = tc.session_id
    AND go.tool_use_id = tc.tool_use_id
    AND go.kind = 'tool_call'
    AND go.retention_class IN ('operational', 'promoted')
   WHERE tc.host_kind = ? AND tc.session_id = ?
   ```
   * 执行唯一性校验：若同一 `(host_kind, session_id, tool_use_id)` 在 `governance_observations` 中匹配行数为 `0` 或 `> 1`，或 `source_order IS NULL` → 判定该序列为 **`UNKNOWN / INCOMPLETE`** 直接跳过，**严禁退回 `tool_calls.created_at` 排序**；
   * 排序键：`ORDER BY go.source_order DESC, COALESCE(go.source_ordinal, tc.id) DESC LIMIT 8`（OpenClaw 实时进程内路径直接使用单调 `tc.id` + `tc.turn_id`）。
2. **结构化基础设施故障识别与空字段降级**：
   * 新增纯函数 `classifyToolFailureOrigin({ errorType, errorMessage, resultPreview, sanitizedToolFactsJson })` → `'infrastructure' | 'actionable_failure' | 'unknown'`：
     * 优先解析结构化 `sanitized_tool_facts_json` 与 `result_preview`；
     * 若补录行 `error_type`、`error_message` 均为 `NULL` 且无结构化失败事实证明非基础设施故障 → 返回 `'unknown'`；
     * 仅 `'actionable_failure'` 参与连续失败计数；任何 `outcome = 'success'`、`outcome = 'unknown'`、`'infrastructure'` 或 `'unknown'` 均打断连续序列（绝不把未知错误当成行为偏差）。
3. 需非空 `normalizedTargetPath` 且连续 `≥ 3` 次同指纹失败 → 写入 `governance_signal_admissions`（`inbox_candidate`）。

### 2.6 R5：空闲回合轻量复盘（`idle-turn-audit.ts`，闭合 W6）

1. **准确回合结束事件与空闲触发（零新后台服务）**：
   * Codex / WorkBuddy：`Stop` 更新会话最后完成时间戳；
   * **OpenClaw**：在 `packages/openclaw-plugin/src/index.ts` 注册上游原生 **`agent_end`** Hook 更新会话最后完成时间戳（不再单独依赖 `llm_output`；若旧版宿主缺失 `agent_end`，则要求额外检查“无活跃 run / 无执行中工具调用”才允许判为空闲）；
   * 现役 Worker 周期巡检满足“总轮次 `≥ 5`、回合结束后空闲 `≥ 5` 分钟、工作区已配 LLM 且已获授权、未命中幂等键 `idle_audit:<host_kind>:<root_session_id>:<last_observation_id>`”的会话（每周期最多 1 个）。
2. **原则可见性、不可变版本与历史周期降级**：
   * 查询 **`runtime_v2_prompt_activations_injected`** 事件（`principleIds`、`activationIds`、`artifactIds`、`runId`、`hostKind`、`eventId`）证明该回合确实注入；
   * 通过注入事件的 **`artifactIds`** 关联不可变产物表解析准确的 `principleVersion`；
   * 核验 `activations` 生命周期与 `observed_at` 的包含关系：鉴于现役 `activations` 采用 `INSERT OR REPLACE` 且 `PRI-932` 仍为 DRAFT，**凡检测到重激活覆盖、缺失历史周期边界或无法从 `artifactIds` 唯一解析 `principleVersion` 时，一律显式返回 `verdict: 'INCONCLUSIVE'`**（绝不用当前状态倒推历史，绝不构造不可信的 `deviationAnchor`）。
3. **可执行原子日预算持久化**：
   * 在现有 `trajectory.db` 内增设 `idle_audit_daily_budgets(workspace_key TEXT NOT NULL, utc_day TEXT NOT NULL, used_count INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL, PRIMARY KEY (workspace_key, utc_day))`；
   * 调用 LLM 前经 `BEGIN IMMEDIATE` 事务原子预留（每工作区每 UTC 日上限 10 次），超时（≤ 25s）照常消耗 1 次预算，不重复扣减或回退。

### 2.7 Deferred（暂缓）：Silent Rework

* 需 `PreToolUse` + `PostToolUse` 双 Hash 采样与格式化过滤，本轮暂缓。

## 3. PD 控制台（`pd-console`）UI 改造与体验规约

* **零新增侧边栏**，融入 4 个现有页面（严守 `PD_UX_PRINCIPLES.md`）：
  * `WelcomePage`（`/welcome`）：说明自动感知已默认就绪；若检测到 WorkBuddy 尚未完成披露授权，提供一键阅读披露并确认按钮。
  * `FocusPage`（`/focus`）：绝不放 KPI 看板；仅在有待确认项、工作区暂停或 WorkBuddy 待确认授权时显示 1 条克制提示。
  * `PainPage`（`/pain`）：默认前置 Tab「待确认疑似偏差」，10 秒卡片 + 来源筛选 + 批量忽略 + 快捷键 + 5 秒 Undo + 确认后 `[查看诊断进度 →]` 跳转 + 平静中性纠偏提供「标记已阅观察」+ 诚实空态（「暂无可确认候选」）。
  * `IngestionStatusPage`（`/ingestion-status`）+ `SettingsPage`（`/settings`）：三宿主 6 维诚实健康卡 + 清晰区分「暂停采集」「一键披露授权」与「撤销授权并清退」+ 可折叠「近 7 天 Pain 感知流转状态」。

## 4. 分阶段实施切片计划（R1 → R5）

| 阶段 | 范围 | 核心改动文件 | 验收重点 |
| :--- | :--- | :--- | :--- |
| **R1** | 4 开关默认 `true` + Consent 共享排他锁（去除安装器自动授权，保留披露确认）+ `Stage2ContextHydrator`（`logical_observation_key` 取真实时间 + `rollout_row_id` + 混合排序返 `null`）+ 配置 API | `feature-flag-contract.ts`、`workbuddy-adapter/src/pd-hook.ts`、`consent.ts`、`workbuddy-setup.ts`、`stage2-context-hydrator.ts`、`signal-stage2-cycle.ts`、`routes/config.ts` | 无授权保持 `consent_missing`、并发 `grant/revoke` 锁测试、宿主隔离与 Gate 3 零回归 |
| **R2** | `confidence-gate.ts` + OpenClaw 接线与桥接 GSA Marker + 完整 `inbox_candidate → inbox_approving → inbox_approved` CAS 与跨库恢复 + `source_revoked` 终态 + 中性纠偏 `acknowledged_observation` + `PainPage` 收件箱 | `confidence-gate.ts`、`signal-collector-host.ts`、`governance-signal-admission.ts`、`source-revocation-sweep.ts`、`pain-inbox-service.ts`、`routes/pain-inbox.ts`、`PainInboxTab.tsx`、`FocusPage.tsx` | 崩溃恢复/双击/并发撤回测试、`source_revoked` 不复活测试、OpenClaw 桥接与 UI 测试 |
| **R3** | `GET /api/ingestion/flow-status`（按宿主去重）+ `IngestionStatusPage` 6 维健康态与披露授权/暂停/撤销分离 + `SettingsPage`/`WelcomePage` + i18n | `routes/ingestion-flow-status.ts`、`PainFlowStatusPanel.tsx`、`IngestionStatusPage.tsx`、`PainPerceptionSection.tsx`、`WelcomePage.tsx`、`zh-CN.json`/`en.json` | OpenClaw 双写不重复计数、诚实空态、披露授权与撤销清退分离 |
| **R4** | `trajectory-stall-detector.ts`（`(host_kind, root_session_id, tool_use_id)` 唯一关联取 `source_order` + 不唯一返 `UNKNOWN` + `classifyToolFailureOrigin` + 缺失 `targetPath` 降级） | `host-runtime/src/trajectory-stall-detector.ts`、三宿主 worker 接线 | 关联唯一性、不退回 `created_at`、补录空错误字段降级与负向测试 |
| **R5** | OpenClaw `agent_end` 接入 + `idle-turn-audit.ts`（`runtime_v2_prompt_activations_injected` + `artifactIds` 版本解析 + 覆写返 `INCONCLUSIVE` + `idle_audit_daily_budgets` `BEGIN IMMEDIATE` 原子预留） | `openclaw-plugin/src/index.ts`、`trajectory-schema.ts`、`host-runtime/src/idle-turn-audit.ts`、三宿主 worker 接线 | `agent_end` 触发、版本与周期降级、并发日预算与超时计费测试 |
| **Deferred** | Silent Rework | — | 待 `PreToolUse` + `PostToolUse` 双 Hash 与格式化过滤成熟后评估 |
