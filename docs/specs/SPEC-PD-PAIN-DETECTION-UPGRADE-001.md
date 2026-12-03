# SPEC-PD-PAIN-DETECTION-UPGRADE-001：痛苦信号感知升级与三宿主能力对齐规范

**Status:** v0.5 — Rebased on `origin/main@515338e`, Final Review-Closed & Owner-Approved

**Date:** 2026-12-02

**Code Baseline:** `origin/main@515338e`（已对齐 PR #2876 `PD_FORWARD_DATA_COLLECTION_MVP_PLAN.md`、PR #2877 退役 V1 empathy 空壳与 PR #2879 WorkBuddy 安装器模块化）

**Upstream Verification Sources:**
* OpenClaw：`github.com/openclaw/openclaw`（`docs/plugins/hooks/reference.md`）
* Codex CLI：`github.com/openai/codex`（`codex-rs/hooks/src/events/`）
* WorkBuddy / CodeBuddy：明确区分 **WorkBuddy Desktop 5.7.6**（闭源桌面端）与 **CodeBuddy Code CLI v1.16+**（`@tencent-ai/codebuddy-code` 官方文档 `workbuddy.ai/docs/zh/cli/hooks`）

**Companion Technical Design:** `docs/specs/TD-PD-PAIN-DETECTION-UPGRADE-001.md`

**Related Specs & ADRs:**
* `docs/specs/SPEC-PD-PAIN-SEMANTICS-AND-DETECTION-ARCHITECTURE-001-v0.3.1.md`
* `docs/specs/SPEC-PD-AGENT-PAIN-INGRESS-001.md`（§6.6 `PainIngressOriginV1`、§9.6 `automatic_pain_submission`）
* `docs/specs/SPEC-PD-CROSS-HOST-KEYWORD-PAIN-001-v0.2.md`
* `docs/reports/PD_FORWARD_DATA_COLLECTION_MVP_PLAN.md`（PRI-1333 研究层前瞻采集边界）
* `docs/concepts/PD_BEHAVIOR_DEVIATION_EVENT_AND_RELATIVE_EVALUATION.md`
* `docs/brand/PD_UX_PRINCIPLES.md`

## 0. 背景、目标与研究层边界

当前 PD 在实际使用中存在两个核心体验痛点：

1. **“手动挡”体感严重**：绝大多数痛苦信号仍需 Owner 手动创建，后台自动产出的痛苦信号数量极少。
2. **无法感知“用户未察觉/未开口”的偏差**：现役自动检测只扫描用户后续消息中的显式纠偏措辞；当宿主静默偏离目标或反复在同一问题上撞墙时，系统缺乏候选提示。

### 产品层与研究层（PRI-1333）的明确边界

本规范属于 **产品层 Pain 感知与人机协同确认（Pain Inbox）升级**，与 `docs/reports/PD_FORWARD_DATA_COLLECTION_MVP_PLAN.md`（PRI-1333）定义的研究层前瞻数据采集**概念严格分离、底层共享主干**：

* **概念不混用**：PRI-1333 以送达 PD 的 `Tool-action opportunity`（PreToolUse 决策机会）为研究观测单位，严格区分 `Tool-action opportunity`、`Pain row` 与完整 `Behavior Deviation Event`；本规范不改变 PRI-1333 研究口径，也不代替 PRI-1333 的 E1 研究 Pilot 授权。
* **底层单主干**：绝不新建第二套 Pain Writer、平行实验数据库、替代 Admission Probe 或独立后台服务；Pain Inbox 确认入库复用现役 canonical admission 主干与跨库恢复机制。

## 1. 三宿主能力矩阵（明确区分上游能力、PD 注册子集与实机验证状态）

| 维度 | **OpenClaw** (`openclaw/openclaw` / `packages/openclaw-plugin`) | **Codex CLI** (`openai/codex` / `packages/codex-adapter`) | **WorkBuddy / CodeBuddy** (`packages/workbuddy-adapter`) |
| :--- | :--- | :--- | :--- |
| **运行形态** | Gateway 进程内插件 + PD Service Host worker | 子进程 `pd-hook` + PD Service Host worker | 子进程 `wrapper.cjs <Event>` + PD Service Host worker |
| **上游原生能力** | `before_prompt_build`、`before_tool_call`、`after_tool_call`、`llm_output`、`agent_end`、`session_end`、`run_stopped`、`before_reset` | `SessionStart`、`UserPromptSubmit`、`PreToolUse`、`PostToolUse`、`Stop`、`SessionEnd`、`Interrupt`、`Compact`、`PermissionRequest` | **CodeBuddy Code CLI v1.16+**：文档宣称 27+ 事件（含 `SessionEnd`、`StopFailure`、`FileChanged`）；<br>**WorkBuddy Desktop 5.7.6**：闭源桌面端，存在 `~/.workbuddy-ai/` 配置目录与格式差异，**CLI 能力不等同于桌面端能力**，未实测事件一律标为**待实机验证** |
| **PD 现役已注册 Hooks** | `before_prompt_build`、`before_tool_call`、`after_tool_call`、`llm_output`（4 个，均已实机验证） | `SessionStart`、`UserPromptSubmit`、`PreToolUse`、`PostToolUse`、`Stop`、`SessionEnd`（6 个；`Stop` 等已实机验证） | `PreToolUse`、`PostToolUse`、`PostToolUseFailure`、`UserPromptSubmit`、`SessionStart`、`Stop`（6 个，均已实机验证；`SessionEnd` 等未注册且待桌面端实机验证） |
| **轨迹与候选存储 (`trajectory.db`)** | `user_turns`、`assistant_turns`、`tool_calls`、`signal_confirmations`（`openclaw-target-turn-capture.ts` 同步写 `governance_observations`） | `tool_calls` + `governance_rollouts` + `governance_observations`（`user_turn`/`assistant_turn`/`tool_call`/`reasoning`）+ `governance_signal_admissions` | 同 Codex（复用统一 `governance_*` 表） |
| **Stage-2 前置上下文现状** | 已持久化于 `signal_confirmations` | **缺失（Bug）**：`signal-stage2-cycle.ts:203` 未传 `context` | **缺失（Bug）**：共用 `signal-stage2-cycle.ts:203` 未传 `context` |

## 2. 核心设计原则（不可违背的不变量）

1. **零新增特性开关，优化能力默认全面打开（Owner 2026-12-02 正式拍板，显式覆盖 2026-11-24 历史默认关闭限制）**：
   * 本次升级 **严禁新增任何特性开关**，将现役 4 个阻碍自动感知的开关（`automatic_pain_submission`、`codex_conversation_ingestion`、`workbuddy_conversation_ingestion`、`workbuddy_live_keyword_pain`）默认值统一调整为 **`true`**。
2. **Feature Flag 与 Consent Ledger 语义严格分离 + 原子保护**：
   * WorkBuddy 首次初始化（统一收口于模块化安装器 `installers/workbuddy/governance-config.ts` 与 `pd-cli/src/commands/workbuddy-setup.ts`）通过单锁原子操作 **`grantConsentIfAbsent()`** 以合规 `owner_directive`（携带 `evidenceRef` 与 `disclosureVersion`）授予授权：**仅允许 `not_present → granted`，遇到 `revoked` 必须拒绝写入且保留其他宿主槽位**，杜绝并发读改写覆写撤销状态。
   * 控制台明确区分 **「暂停感知」**（仅停用采集、保留历史数据、可一键恢复）与 **「撤销授权并清退数据」**（写入 `revoked` 并触发 Source Revocation Sweep，恢复必须由 Owner 显式重新授权）。
3. **保留来源真实性与现役门禁语义**：
   * Pain Inbox 候选本质为“机器检测 + Owner 审核确认”，批准后 **Origin 保留自动检测身份（`{ kind: 'automatic_hook', source: '<host>_pain_inbox' }`）**，绝不冒充 `owner_manual`；Owner 批准作为独立审核决策字段记录在 Admission 中，防止污染来源统计与研究数据。
   * 完整保留 `confidence-gate.ts` 现役不变量：**低置信度绝不伪装成确定性 `none`**；**确认无前置 Assistant 行为时 `0.9` 门槛不变**。
4. **单一 Pain Admission 主干**：
   * 绝不新建第二套 Pain Writer、平行数据库或独立后台服务；三宿主 Inbox 经统一适配器完成各自来源 CAS 后，汇聚进入同一条 Canonical Pain Admission 写入与跨库恢复主干。

## 3. 分阶段实施方案（R1 → R5 稳健顺序）

### R1：默认全面开启 + 原子 Consent 保护 + `Stage2ContextHydrator`

* **R1-1（零新开关默认全开 + 原子首次授权 + 工作区控制 API）**：
  * 4 个现役默认关闭开关统一改为 `true`；在 `packages/host-runtime/src/conversation-ingestion/consent.ts` 新增单锁原子操作 `grantConsentIfAbsent()`，并在 `installers/workbuddy/governance-config.ts` 与 `pd workbuddy setup` 统一接入。
  * 扩展 `packages/pd-console/src/server/routes/config.ts`（复用 `pd-config-store.ts` 的 `updateFeatureFlag`），区分「暂停/恢复感知」与「撤销授权并清退」。
* **R1-2（`Stage2ContextHydrator`）**：
  * `PendingCorrectionCandidate` 的 `sourceOrder` 与 `observedAt` 必须通过 `logical_observation_key` 关联 `governance_observations`（同时校验 `host_kind` 与 `rollout_identity`）获取，**严禁用 GSA 的 `created_at` 冒充原始行为发生时间**。
  * 通过 `(host_kind, rollout_identity)` 在 `governance_rollouts` 定位唯一 `rollout_row_id`，后续查询严格限定 `WHERE rollout_row_id = ?`、`kind IN ('assistant_turn', 'tool_call')`、`retention_class IN ('operational', 'promoted')`。
  * 混合排序（同 rollout 同时存在有序与 `source_order IS NULL` 行）或无法可靠证明先后时，标记上下文不完整并返回 `priorAssistantTurnCount: null`（绝不伪造 `0`）。

### R2：三宿主统一 `Pain Inbox` 状态机 + Canonical Admission 闭环 + Console 10 秒收件箱

* **R2-1（Core 置信度门 + 三宿主全链路接线）**：
  * 仅正向 `correction && is_feedback` 且 `confidence ∈ [0.45, required)` 输出 `'inbox_candidate'`；其余低置信度保持 `'pending_low_confidence'`。
  * **Codex / WorkBuddy**：GSA 状态机（`recordPendingCorrectionReview`、`parsePendingReviewMeta`、`settlePendingCorrection`、`claimPendingCorrectionCandidates`）将 `inbox_candidate` 视为 Stage-2 终止分流态。
  * **OpenClaw**：同步改造 `signal-collector-host.ts`（`confirmPendingSignal` 与 inline Stage-2 路径在 `mapLlmResultToOutput()`/`routeStrong()` 前拦截 `inbox_candidate`）、`CorrectionObserverService` 与 `TrajectoryDatabase`（`listPendingSignalConfirmations`、72h vs 7d TTL、以及 `countPendingSignalConfirmations` 拆分 `pending_llm_review` 与 `inbox_candidate`）。
  * 防刷屏频控：同一 `(host_kind, root_session_id, signal_kind)` 未处理 `inbox_candidate` 上限 2 条。
* **R2-2（三宿主统一 Inbox 适配与真实 Origin / PainType 映射）**：
  * 明确双存储统一合并契约：`listPainInboxItems()` 统一读取 OpenClaw `signal_confirmations` 与 Codex/WorkBuddy/P2 `governance_signal_admissions`，输出带显式来源定位符（`openclaw_confirmation` / `gsa_admission`）的统一 `PainInboxItem`。
  * 批准入口 `admitOwnerApprovedInboxCandidate()` 按来源执行各自独立 CAS（OpenClaw 对 `signal_confirmations` 做 CAS；Codex/WorkBuddy/P2 对 `governance_signal_admissions` 做 CAS），再统一进入单一 Canonical Pain Admission 写入与 `trajectory.db` ↔ `.pd/state.db` 跨库 reconciliation。
  * **Origin 与证据身份**：Origin 使用 `{ kind: 'automatic_hook', source: '<host>_pain_inbox' }`，Owner 审核信息记入独立审核字段；原始证据严格复用 `PainIngressReport` 现役 `identity: { kind: 'host_observation', observationId }` 与 `evidence.entries[].sourceRef`（绝不自造 `correlation.evidenceRef`）。
  * **精确 `Inbox → PainType` 映射**：
    * `mid_confidence_correction`：仅当存在明确负面情绪证据或 Owner 审核时勾选挫败体验才映射为 `user_frustration`，平静纠偏不强行贴情绪标签（保留中性纠偏/偏差归类）；
    * `trajectory_stall` → `tool_failure`；
    * `idle_audit_deviation` → `principle_deviation`（强制要求可核实 `deviationAnchor`（`principleId` + `principleVersion`），否则保留为候选不强行建原则偏离 Pain）。
  * Consent 撤销兜底：查询与批准均主动过滤已撤回/已清退记录并在批准前实时复核 `readSourceMaterialAuthorization()`。
* **R2-3（Console `PainPage` 收件箱 Tab）**：零新增侧边栏，`/pain` 新增默认前置 Tab「待确认疑似偏差」，标注当前工作区名，支持来源筛选、批量忽略、快捷键、5 秒 Undo 与确认后 `[查看诊断进度 →]` 跳转。

### R3：Pain 感知流转状态与诚实状态页（`/ingestion-status`、`/settings`、`/welcome`）

* `/focus` 绝不放 KPI 看板；`/ingestion-status` 展示三宿主 6 维诚实健康态与近 7 天「Pain 感知流转状态」（OpenClaw 仅计 `user_turns`，Codex/WorkBuddy 计 `governance_observations(kind='user_turn')`，避免 `openclaw-target-turn-capture.ts` 双写重复统计；拆分 `resolvedNone`、`pendingLowConfidence`、`routedToInbox` 及 `manual / auto / inboxApproved` Pain 数）。
* 空态一律诚实显示「暂无可确认候选」并透出采集/Worker 健康维度，绝不宣称“宿主运行平稳”。

### R4：原地打转 / 反复试错检测（Trajectory Stall — 建立宿主级证据矩阵，仅入 Inbox）

* **宿主级 Outcome Evidence Matrix**：正视 `production-pain-evidence.ts` 中 `ToolOutcomeClassification = 'success' | 'failure' | 'unknown'` 的三宿主差异：
  * 仅在具备**可信执行顺序**（优先按 `turn_id` / transcript `source_order` 排序，绝不盲信补录写入时间 `created_at`）且三要素齐全（`normalizedToolName`、非空 `normalizedTargetPath`、`normalizedErrorSkeleton`）的记录上计算连续失败；
  * `outcome = 'success'` 与未补齐的 `outcome = 'unknown'` 均打断/阻断连续失败认定（宁可漏报也不误报）；
  * 通过统一结构化错误分类辅助函数排除基础设施/网络/限流故障（不假设原始 `error_type` 为封闭枚举）。
* 按 `(host_kind, session_id)` 隔离，连续 `≥ 3` 次同指纹失败写入 `governance_signal_admissions`（`signal_kind = 'trajectory_stall'`，`decision = 'inbox_candidate'`）。

### R5：空闲回合轻量复盘（Idle Turn Audit — 真实注入事件证明与可落库日预算，仅入 Inbox）

* **明确触发时机**：不新建后台服务；三宿主在回合结束（`Stop` / `llm_output`）记录会话最后活跃时间，由现役 Worker 周期巡检满足“会话总轮次 `≥ 5` 且距最后活跃已空闲 `≥ 5` 分钟”的会话，受幂等键 `idle_audit:<host_kind>:<root_session_id>:<last_observation_id>` 保护，避免同一会话连续回合重复审计。
* **真实原则可见性证明**：改用现役 **`runtime_v2_prompt_activations_injected`** 事件（携带真实 `principleIds`、`activationIds`、`artifactIds`、`runId`、`hostKind`、`eventId`）+ 行为所属宿主回合 + 原则激活生命周期三方联合证明（`environment_snapshots` 仅作辅助环境证据，不承担注入账本职责）；无法证明或 LLM 不可用时一律返回 `verdict: 'INCONCLUSIVE'`。
* **可执行日预算持久化**：在现有 `trajectory.db` 内增设 1 张轻量计数表 `idle_audit_daily_budgets(workspace_key, utc_day, used_count, updated_at)`（非平行库），调用 LLM 前在 `BEGIN IMMEDIATE` 事务内原子预留（每工作区每 UTC 日上限 10 次；超时照常计费，不重复扣减/释放）。

### Deferred（暂缓）：静默返工检测（Silent Rework）

* 需 `PreToolUse` + `PostToolUse` 双 Hash 采样与格式化过滤，本轮暂缓。

## 4. Owner 决策记录（已拍板）

| 编号 | 决策项 | 状态与正式依据 |
| :--- | :--- | :--- |
| **OD-P1** | **零新特性开关 + 现有 4 开关默认全面打开** | **Owner 2026-12-02 正式拍板**（显式覆盖 2026-11-24 Phase 5 默认关闭限制；WorkBuddy 首次默认授权经原子 `grantConsentIfAbsent()` 以 `owner_directive` 写入，绝不覆盖 `revoked`）。 |
| **OD-P2** | **Pain Inbox 置信度分流与 Gate 3 语义** | **已确认**：仅正向 `correction && is_feedback` 的 `[0.45, required)` 入 Inbox；保留 `none` / `pending_low_confidence` 区分及 `0.9` 门槛。 |
| **OD-P3** | **主动巡检权限边界** | **已确认**：R4 与 R5 永远仅入 Pain Inbox 由 Owner 拍板。 |

## 5. 验收标准（Exit Criteria）

* **R1**：4 开关默认 `true`；`grantConsentIfAbsent()` 并发单测证明 `revoked` 不可被覆盖且保留其他宿主槽位；`Stage2ContextHydrator` 单测覆盖 `logical_observation_key` 关联取 `sourceOrder`/`observedAt`、`rollout_row_id` 宿主隔离、`retention_class` 过滤、混合排序返 `null` 与 Gate 3 零回归。
* **R2**：OpenClaw 与 Codex/WorkBuddy 双存储合并读取 + 各自独立 CAS + 统一 Canonical Admission 跨库崩溃注入恢复测试；`automatic_hook` Origin 与 `identity.observationId` 契约测试；Consent 撤回不可见/不可批准测试；Console UI 测试。
* **R3**：按宿主去重交互计数单测（覆盖 `openclaw-target-turn-capture.ts` 双写）；诚实空态与暂停/撤销分离测试。
* **R4**：宿主级 Outcome Evidence Matrix（含 `unknown`、补录顺序、基础设施错误分类、`(host_kind, session_id)` 隔离、缺失 `targetPath` 降级）正负向测试全绿。
* **R5**：`runtime_v2_prompt_activations_injected` 联合可见性证明、`INCONCLUSIVE` 降级、`idle_audit_daily_budgets` 并发 `BEGIN IMMEDIATE` 原子预留与超时计费测试全绿。