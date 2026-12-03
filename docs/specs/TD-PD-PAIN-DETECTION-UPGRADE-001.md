# TD-PD-PAIN-DETECTION-UPGRADE-001：痛苦信号感知升级与控制台 UX 改造技术方案

**Status:** v0.5 — Rebased on `origin/main@515338e`, Final Review-Closed & Owner-Approved  
**Date:** 2026-12-02  
**Companion SPEC:** `docs/specs/SPEC-PD-PAIN-DETECTION-UPGRADE-001.md`  
**Research Boundary:** `docs/reports/PD_FORWARD_DATA_COLLECTION_MVP_PLAN.md`（PRI-1333）  
**UX Constitution:** `docs/brand/PD_UX_PRINCIPLES.md`（Governance Workspace — 核心是“做判断”，不是“看大屏”）  
**Code Baseline:** `origin/main@515338e`（已合入 PR #2876、#2877、#2879）

## 1. 总体架构与核心不变量

1. **零新增特性开关、现役 4 开关默认全面打开（Owner 2026-12-02 拍板覆盖历史限制）**；严格分离 Feature Flag 与 Consent Ledger，首次默认授权走单锁原子 `grantConsentIfAbsent()`，绝不覆盖 `revoked`。
2. **三宿主 Inbox 真正统一**：定义统一的 `PainInboxSourceAdapter`（OpenClaw `signal_confirmations` 与 Codex/WorkBuddy/P2 `governance_signal_admissions` 双源合并读取 + 各自独立 CAS），批准后全部汇聚到单一 Canonical Pain Admission 主干与跨库恢复。
3. **保留真实 Origin 与现役证据字段**：Inbox 批准保留 `{ kind: 'automatic_hook', source: '<host>_pain_inbox' }`，Owner 批准记作独立审核字段；原始证据复用 `identity: { kind: 'host_observation', observationId }` 与 `evidence.entries[].sourceRef`。
4. **严格数据契约与证据可靠性**：上下文水合经 `logical_observation_key` 取真实 `sourceOrder`/`observedAt` 并按 `rollout_row_id` 隔离；R4 建立宿主级 Outcome Evidence Matrix；R5 使用现役 `runtime_v2_prompt_activations_injected` 证明原则可见性，并在 `trajectory.db` 内通过 1 张轻量计数表 `idle_audit_daily_budgets` 实现原子日预算。

## 2. 后端与核心运行时技术方案（R1 → R5）

### 2.1 R1-1：零新开关默认全开 + 原子 Consent 保护与暂停/撤销分离

1. **默认值放开（零新开关）**：
   * `packages/principles-core/src/runtime/feature-flags/feature-flag-contract.ts`：`automatic_pain_submission`、`codex_conversation_ingestion`、`workbuddy_conversation_ingestion` 默认值统一改为 **`true`**。
   * `packages/workbuddy-adapter/src/pd-hook.ts`（L352）：`workbuddy_live_keyword_pain` 默认开启（仅显式配置 `false` 时关闭）。
2. **原子首次授权 `grantConsentIfAbsent()`（修复 `consent.ts:542` 非原子读改写）**：
   * 在 `packages/host-runtime/src/conversation-ingestion/consent.ts` 新增 `grantConsentIfAbsent(workspaceDir, hostKind, record)`：
     * 在同一把文件锁内读取当前 Ledger，校验 `hosts[hostKind]` 严格为 `undefined`（`not_present`）；
     * 若已为 `revoked`，返回 `{ ok: true, outcome: 'preserved_revoked' }` 拒绝写入；
     * 若已为 `granted`，保持幂等不覆盖；
     * 仅在 `not_present` 时写入 `hosts[hostKind] = record`（`source: 'owner_directive'`、`evidenceRef: 'owner-decision:2026-12-02:OD-P1'`、`disclosureVersion`），完整保留其他宿主槽位并原子 rename。
   * **统一接入点（对齐 PR #2879 模块化安装器）**：在 `packages/create-principles-disciple/src/installers/workbuddy/governance-config.ts` 与 `packages/pd-cli/src/commands/workbuddy-setup.ts` 均调用 `grantConsentIfAbsent()`。
3. **Console 配置路由（扩展 `packages/pd-console/src/server/routes/config.ts`，复用 `pd-config-store.ts` 的 `updateFeatureFlag`）**：
   * `GET /api/config/pain-perception?workspace=<dir>`：返回工作区名、三宿主 6 维健康态及 `llmConfigured`。
   * `PATCH /api/config/pain-perception`（暂停 / 恢复）：仅操作现役 Feature Flag，不销毁历史数据、不自动覆盖 `revoked`。
   * `POST /api/config/pain-perception/revoke-consent` / `grant-consent`：显式撤销（触发 Source Revocation Sweep）与显式重新授权。

### 2.2 R1-2：`Stage2ContextHydrator`（对齐真实时间字段、宿主隔离与保留状态）

#### 新建模块：`packages/host-runtime/src/stage2-context-hydrator.ts`
1. **步骤一：关联 `governance_observations` 补齐候选真实时间与排序（闭合 P2-4）**：
   * `governance_signal_admissions` 本身不含 `source_order` 与 `observed_at`；水合器必须先以 `(host_kind, rollout_identity, logical_key = candidate.logicalObservationKey)` 查询 `governance_observations` 获取候选真实的 `rollout_row_id`、`source_order`、`observed_at`（**严禁用 GSA 的 `created_at` 代替原始行为发生时间**）。
   * 若来源授权已被撤销（`readSourceMaterialAuthorization` 拒绝）或找不到对应 `rollout_row_id`，立即返回 `null`。
2. **步骤二：按 `rollout_row_id` 查询合法前置记录（命中 `idx_governance_observations_source_order`）**：
   * 仅查询 `kind IN ('assistant_turn', 'tool_call')` 且 `retention_class IN ('operational', 'promoted')`（严格排除 `expired`、`rolled_back`、`quarantined`）。
   * **混合排序规则**：若候选有 `source_order` 且同 `rollout_row_id` 不存在混杂的 `source_order IS NULL` 行 → 按 `source_order < ?` 精确计算 `priorAssistantTurnCount`（真实为 0 才返回 `0`）；若存在混合/无序记录 → 按 `observed_at < candidate.observedAt` 尽力提取最近摘要，标记 `incomplete: true` 且 **`priorAssistantTurnCount` 必须返回 `null`（绝不伪造 `0`）**。
3. **步骤三：归一化为 `Stage2ConversationContext`（`llm-stage.ts:26–40`）**：
   * 按 `host_turn_id` 聚合 `assistant_turn.visible_text` 与关联 `tool_call.sanitized_tool_facts_json` 为结构化 `Stage2AssistantTurnSummary`（旧→新排序，最多 3 轮，单条 ≤ 400 字符）；`snapshotCapturedAt = candidate.observedAt`。
4. **接线**：`signal-stage2-cycle.ts:203–218` 接入水合器，并将 `priorAssistantTurnCount` 透传给 `recordPendingCorrectionReview` → `evaluateStage2ConfidenceGate`。

### 2.3 R2：三宿主统一 `Pain Inbox` 状态机、双源适配器与 Canonical Admission

#### 1. `confidence-gate.ts` 精确扩展（保留现役门禁全部语义）
* 新增 `STAGE2_INBOX_THRESHOLD = 0.45`，扩展 `Stage2GateVerdict` 增加 `'inbox_candidate'`：仅正向 `correction && is_feedback` 且 `confidence ∈ [0.45, required)`（有前置行为 `0.70` / 确认无前置行为 `0.90`）返回 `'inbox_candidate'`；其余低置信度保持 `'pending_low_confidence'`，不改变 `none` 语义。

#### 2. OpenClaw 完整接线 + Codex/WorkBuddy GSA 状态机
* **OpenClaw**：
  * `packages/openclaw-plugin/src/core/signal-collector-host.ts`（`confirmPendingSignal` L917 及 inline Stage-2 L555）：在 `mapLlmResultToOutput()` / `routeStrong()` 之前显式拦截 `gate.verdict === 'inbox_candidate'`，CAS 写入 `signal_confirmations.resolution = 'inbox_candidate'` 并立即返回终止分流结果，绝不漏进 `routeStrong()`。
  * `CorrectionObserverService` 与 `TrajectoryDatabase`：`listPendingSignalConfirmations()` 排除 `resolution IN ('inbox_candidate', 'inbox_approved', 'inbox_dismissed')`；`countPendingSignalConfirmations()` 与 Doctor 健康检查拆分 `pending_llm_review`、`inbox_candidate`、`inbox_approved`、`inbox_dismissed`、`expired`；72h pending TTL 与 7 天 Inbox TTL 严格分离。
* **Codex / WorkBuddy**：`recordPendingCorrectionReview`、`parsePendingReviewMeta`、`settlePendingCorrection`、`claimPendingCorrectionCandidates` 全链路将 `inbox_candidate` 视为 Stage-2 终止分流态；7 天 Inbox TTL 由现役 worker housekeeping 周期清理。
* 防刷屏频控：同一 `(host_kind, root_session_id, signal_kind)` 未处理 `inbox_candidate` 上限 2 条。

#### 3. 三宿主双存储统一适配与 Canonical Admission 闭合（闭合 P1-3、P1-4、P2-1）
* **统一候选定位与读模型（`packages/host-runtime/src/pain-inbox-service.ts`）**：
  ```ts
  export type PainInboxSourceRef =
    | { storage: 'openclaw_signal_confirmations'; confirmationId: string; userTurnRowid: number }
    | { storage: 'governance_signal_admissions'; logicalObservationKey: string };

  export interface PainInboxItem {
    id: string;                      // 稳定编码，例如 "oc:<confirmationId>" | "gsa:<logicalObservationKey>"
    sourceRef: PainInboxSourceRef;
    hostKind: 'openclaw' | 'codex' | 'workbuddy';
    signalKind: GovernanceSignalKind;
    sessionId: string;
    observedAt: string;
    summary: string;
    evidenceExcerpt: string;
    confidence: number | null;
    canPromoteToPrincipleDeviation: boolean; // R5 是否具备可核实 deviationAnchor
  }
  ```
  `listPainInboxItems(workspaceDir)` 同时查询 `signal_confirmations`（`resolution = 'inbox_candidate'`）与 `governance_signal_admissions`（`decision = 'inbox_candidate'`），统一过滤已被 Source Revocation Sweep 清退或所属宿主 consent 已撤销的记录，按 `observedAt DESC` 合并排序输出。
* **升级领域类型（`governance-signal-admission.ts`）**：
  * `GovernanceSignalKind = 'user_correction' | 'tool_failure' | 'mid_confidence_correction' | 'trajectory_stall' | 'idle_audit_deviation'`；
  * `GovernanceHostKind = 'openclaw' | 'codex' | 'workbuddy'`，配套结构化持久化 Payload 与严格解析器。
* **合法 Origin、现役证据字段与 `PainType` 映射**：
  * **Origin 保留自动检测身份**：使用现役 `{ kind: 'automatic_hook', source: '<host>_pain_inbox' }`（**绝不伪装成 `owner_manual`**），Owner 批准决策单独记录在 Admission 元数据（`ownerApproval: { approvedAt, channel: 'console_pain_inbox', ownerNote?, frustrationConfirmed? }`），保持来源统计与研究数据纯净。
  * **证据身份复用现役字段**：使用 `PainIngressReport` 现役 `identity: { kind: 'host_observation', observationId }`（OpenClaw 填 `user_turn:<rowid>` / `occurrence_id`，Codex/WorkBuddy 填原始 `logical_observation_key`）与 `evidence.entries[].sourceRef`，**绝不发明 `correlation.evidenceRef`**。
  * **`PainType` 映射（闭合 P2-1）**：
    * `mid_confidence_correction`：仅当存在明确负面情绪证据或 Owner 确认界面显式勾选「属于挫败体验」时映射为 `user_frustration`；平静纠偏默认归为中性行为纠偏（不强行贴情绪标签）；
    * `trajectory_stall` → `tool_failure`；
    * `idle_audit_deviation` → `principle_deviation`（强制要求可核实 `deviationAnchor: { principleId, principleVersion }`；缺失则拒绝升格为原则偏离 Pain）。
* **统一批准入口 `admitOwnerApprovedInboxCandidate(workspaceDir, itemId, options)`**：
  1. 解析 `PainInboxSourceRef`，实时复核 `readSourceMaterialAuthorization()`（撤回态一律拒绝）；
  2. **按来源执行独立 CAS 抢占**：OpenClaw 对 `signal_confirmations` 执行 `WHERE id = ? AND resolution = 'inbox_candidate'`；Codex/WorkBuddy/P2 对 `governance_signal_admissions` 执行 `WHERE logical_observation_key = ? AND decision = 'inbox_candidate'`；
  3. **汇聚进入同一条 Canonical Pain Admission 写入主干**：复用 `evaluatePainIngress`、`canonicalPainId`、频控记账、`pain_events` 持久化与 `trajectory.db` ↔ `.pd/state.db` 跨库 reconciliation（崩溃后可幂等补建 Diagnostician 任务）；
  4. 写入成功后回写原来源表终态（`inbox_approved` + `canonical_pain_id` + `diagnostician_task_id`）。

### 2.4 R3：Pain 感知流转状态 API（`GET /api/ingestion/flow-status`）

* **按宿主去重计算 `totalUserTurns`**：OpenClaw 仅计 `user_turns`（避免 `openclaw-target-turn-capture.ts` 双写重复计数）；Codex/WorkBuddy 计 `governance_observations WHERE host_kind IN ('codex','workbuddy') AND kind = 'user_turn' AND retention_class IN ('operational','promoted')`。
* 输出真实可观测计数（`stage1Matched`、`resolvedNone`、`pendingLowConfidence`、`routedToInbox`、`admittedPains: { manual, auto, inboxApproved }`）与三宿主 6 维 `HostPerceptionHealth`，不编造暂停拦截数，不伪造 Recall 推断。

### 2.5 R4：原地打转检测（`trajectory-stall-detector.ts` — 宿主级 Outcome Evidence Matrix）

#### 宿主级 Outcome Evidence Matrix（对齐 `production-pain-evidence.ts`）

| 宿主 | 失败事实来源 | `unknown` 语义处理 | 真实执行顺序依据 |
| :--- | :--- | :--- | :--- |
| **OpenClaw** | `after_tool_call` 结构化错误/非零退出码 | 无明确失败字段时视作 `unknown`（不推算为失败） | 实时进程内单调 `id` + `turn_id` |
| **Codex CLI** | 结构化 error/exit code 或经授权 Transcript 补齐后的结果 | Shell 纯文本响应在补齐前为 `unknown`，**`unknown` 视作中断连续失败** | 优先按 `turn_id` / transcript `source_order` 排序，**绝不按补录写入时间 `created_at` 排先后** |
| **WorkBuddy** | `PostToolUseFailure` / 结构化错误或 Transcript 补齐结果 | 同 Codex：`unknown` 中断序列 | 优先按 `turn_id` / transcript `source_order` 排序 |

* **检测规则**：按 `(host_kind, session_id)` 隔离；取最近 8 条具备可信顺序的 `tool_calls`，通过结构化分类辅助函数 `isInfrastructureToolError(errorType, errorMessage)` 排除网络/限流/Provider 故障；任何 `outcome = 'success'` 或 `outcome = 'unknown'` 均重置连续失败计数；仅当 `normalizedToolName`、非空 `normalizedTargetPath`、`normalizedErrorSkeleton` 三要素齐全且连续 `≥ 3` 次同指纹失败时，写入 `governance_signal_admissions`（`signal_kind = 'trajectory_stall'`，`decision = 'inbox_candidate'`）。

### 2.6 R5：空闲回合轻量复盘（`idle-turn-audit.ts` — 真实注入事件与原子日预算）

1. **明确触发时机（闭合 P2-2，零新后台服务）**：
   * 回合结束事件（Codex/WorkBuddy `Stop`、OpenClaw `llm_output`）更新会话最新活跃时间；
   * 现役 Worker 周期巡检同时满足 ① 总轮次 `≥ 5`、② 距最新活跃空闲 `≥ 5` 分钟、③ 尚未命中幂等键 `idle_audit:<host_kind>:<root_session_id>:<last_observation_id>` 的会话（每周期最多 1 个会话）。
2. **真实原则可见性三方联合证明（闭合 P1-2）**：
   * ① 查询 **`runtime_v2_prompt_activations_injected`** 事件（`event-types.ts:624–831`，自带 `principleIds`、`activationIds`、`artifactIds`、`runId`、`hostKind`、`eventId`）确认目标回合实际注入；
   * ② 绑定被审计行为所属宿主回合时间边界（`observed_at`）；
   * ③ 核验原则激活生命周期在 `observed_at` 时刻仍处于激活状态（`environment_snapshots` 仅作辅助环境上下文，不承担注入账本职责）；
   * 仅联合证明成立时才生成可核实的 `deviationAnchor: { principleId, principleVersion }`；任一条件缺失或 LLM 不可用一律返回 `verdict: 'INCONCLUSIVE'`。
3. **可执行原子日预算持久化（闭合 P1-6）**：
   * 在现有 `trajectory.db` 内增设 1 张轻量预算计数表（非平行库）：
     ```sql
     CREATE TABLE IF NOT EXISTS idle_audit_daily_budgets (
       workspace_key TEXT NOT NULL,
       utc_day TEXT NOT NULL,
       used_count INTEGER NOT NULL DEFAULT 0,
       updated_at TEXT NOT NULL,
       PRIMARY KEY (workspace_key, utc_day)
     );
     ```
   * 调用 LLM 前在 `BEGIN IMMEDIATE` 事务内执行原子预留（`INSERT ... ON CONFLICT DO UPDATE SET used_count = used_count + 1 WHERE used_count < 10`），仅影响行数为 1 时放行 LLM 调用；单次超时 ≤ 25s，**超时照常消耗已预留的 1 次预算（不回退、不重复扣减）**。

### 2.7 Deferred（暂缓）：Silent Rework

* 需 `PreToolUse` + `PostToolUse` 双 Hash 采样与格式化过滤，本轮暂缓。

## 3. PD 控制台（`pd-console`）UI 改造与体验规约

* **零新增侧边栏**，精准融入 4 个现有页面（严守 `PD_UX_PRINCIPLES.md`）：
  * `WelcomePage`（`/welcome`）：说明自动痛苦感知已默认开启；
  * `FocusPage`（`/focus`）：绝不放 KPI 看板，仅在有待确认项或工作区暂停/撤回时显示 1 条克制提示；
  * `PainPage`（`/pain`）：默认前置 Tab「待确认疑似偏差」，10 秒卡片 + 来源筛选 + 批量忽略 + 快捷键 + 5 秒 Undo + 确认后 `[查看诊断进度 →]` 跳转 + 诚实空态（「暂无可确认候选」）；
  * `IngestionStatusPage`（`/ingestion-status`）+ `SettingsPage`（`/settings`）：三宿主 6 维诚实健康卡 + 显式区分「暂停采集」与「撤销授权并清退」+ 可折叠「近 7 天 Pain 感知流转状态」。
* 全量大白话写入 `ui/i18n/zh-CN.json` & `en.json`，技术字段折叠进 `<TechnicalDetails>`，新建前端组件单文件 ≤ 350 行。

## 4. 分阶段实施切片计划（R1 → R5）

| 阶段 | 范围 | 核心改动文件 | 验收重点 |
| :--- | :--- | :--- | :--- |
| **R1** | 4 开关默认 `true` + 原子 `grantConsentIfAbsent()`（接入 `installers/workbuddy/governance-config.ts` & `workbuddy-setup.ts`）+ `Stage2ContextHydrator`（`logical_observation_key` 取真实时间 + `rollout_row_id` 隔离 + `retention_class` + 混合排序返 `null`）+ 配置 API | `feature-flag-contract.ts`、`workbuddy-adapter/src/pd-hook.ts`、`consent.ts`、`installers/workbuddy/governance-config.ts`、`workbuddy-setup.ts`、`stage2-context-hydrator.ts`、`signal-stage2-cycle.ts`、`routes/config.ts` | `revoked` 并发防覆写、真实时间对齐、宿主隔离、混合排序与 Gate 3 零回归 |
| **R2** | `confidence-gate.ts` + OpenClaw `signal-collector-host.ts`/`TrajectoryDatabase` 完整接线 + Codex/WorkBuddy GSA 状态机 + 双存储统一 `PainInboxSourceRef` 与独立 CAS + `automatic_hook` Origin & `identity.observationId` + 统一 `admitOwnerApprovedInboxCandidate` + `PainPage` 收件箱 | `confidence-gate.ts`、`pain-ingress-payload.ts`、`signal-collector-host.ts`、`governance-signal-admission.ts`、`pain-inbox-service.ts`、`routes/pain-inbox.ts`、`PainInboxTab.tsx`、`PainInboxCard.tsx`、`FocusPage.tsx` | OpenClaw 不漏进 `routeStrong`、双源 CAS + 跨库崩溃注入恢复、Origin/PainType 契约、撤回不可批准 |
| **R3** | `GET /api/ingestion/flow-status`（按宿主去重交互计数）+ `IngestionStatusPage` 6 维健康态与流转状态 + 暂停/撤销分离 + `SettingsPage` / `WelcomePage` + i18n | `routes/ingestion-flow-status.ts`、`PainFlowStatusPanel.tsx`、`IngestionStatusPage.tsx`、`PainPerceptionSection.tsx`、`WelcomePage.tsx`、`zh-CN.json`/`en.json` | OpenClaw 双写不重复计数、诚实空态、暂停与撤销清退分离 |
| **R4** | `trajectory-stall-detector.ts`（宿主级 Outcome Evidence Matrix + 真实执行顺序 + `unknown` 阻断 + 结构化故障排除 + 缺失 `targetPath` 降级） | `host-runtime/src/trajectory-stall-detector.ts`、三宿主 worker 接线 | 跨宿主不串台、补录不乱序、`unknown`/成功打断、无路径降级与负向测试 |
| **R5** | `idle-turn-audit.ts`（`runtime_v2_prompt_activations_injected` 联合可见性证明 + `idle_audit_daily_budgets` `BEGIN IMMEDIATE` 原子预算 + 明确空闲触发与幂等键） | `trajectory-schema.ts`、`host-runtime/src/idle-turn-audit.ts`、三宿主 worker 接线 | 真实注入事件验证、不倒推历史、并发预算不超发、超时计费与幂等测试 |
| **Deferred** | Silent Rework | — | 待 `PreToolUse` + `PostToolUse` 双 Hash 与格式化过滤成熟后评估 |
