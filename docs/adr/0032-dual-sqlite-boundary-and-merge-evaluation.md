# ADR-0032: 双 SQLite 边界（`trajectory.db` vs `.pd/state.db`）跨库崩溃对账审计与单/双库架构决策

| 字段 | 内容 |
| --- | --- |
| 状态 | **Proposed — 推荐采纳方案 B（保留严格有界双库，对物理合并单库作 No-Go 裁决）** |
| 日期 | 2026-12-25（基于 `main` @ `832bc8ec1` 重新审计并刷新 2026-12-20 初稿） |
| 替代（Supersedes） | 无 |
| 被替代（Superseded by） | 无 |
| 关联计划与议题 | `PLAN-PD-ARCH-SLIMDOWN-001`（`P4-2a` / `P4-2b` / `P3-3` / `P4-3b`）、`PRI-1360`、`PRI-1361`、`SPEC-PD-TR-001`、ADR-0017、ADR-0031 |
| 实测依据 | `main` @ `832bc8ec1` 全仓静态与源码审计：`.pd/state.db` 42 张表、`.state/trajectory.db` 32 张表、`.state/session-selection-cache.db` 1 张独立缓存表；45 个跨库引用生产文件；5 条跨库写入/对账路径 |

---

## 1. 背景（Context）

在 `PLAN-PD-ARCH-SLIMDOWN-001` 架构收敛计划中：

- Phase 3（`P3-1` / `P3-2` / `P3-3`）正在将全仓 SQLite 打开原语收敛至 `@principles/core` 的 `sqlite-open.ts`，并准备将分散在业务模块中的内联 `CREATE TABLE` 收敛为按库 baseline DDL；
- Phase 4（`P4-3`）已立项退役 `.state/principle_training_state.json`，将正式 `principles` 与 `rule_candidate_bindings` 迁入 SQLite；
- `P4-2a` 必须在 `P3-3` 与 `P4-3b` 之前给出明确裁决：

> **核心问题**：是否应当将 `.state/trajectory.db` 与 `.pd/state.db` 物理合并为单一 Workspace SQLite 文件，以消除 `reconcileGovernanceContinuation` 中的跨库崩溃对账逻辑？

本 ADR 基于 `main` @ `832bc8ec1` 全面盘点两库所有表、读写方与跨库写入/对账路径，对比「合并单库（方案 A）」与「保留严格有界双库（方案 B）」的真实工程成本、锁竞争风险及对 `P3-3` / `P4-3b` 的影响。

---

## 2. 全量表清单与读写方盘点（Table Inventory）

### 2.1 `.pd/state.db`（治理控制面 · 共 42 张表 · Schema Baseline `'004'`）

| 分组 | 定义位置 | 表名清单 | 数量 | 主要写入方 | 主要读取方 |
| --- | --- | --- | --- | --- | --- |
| Baseline `004` 核心表 | `packages/principles-core/src/runtime/store/sqlite-connection.ts:23-434` | `activation_control_states`, `activation_decisions`, `activation_evidence_snapshots`, `activations`, `approvals`, `artifacts`, `commits`, `dead_letter_pains`, `design_gate_declarations`, `global_rulecode_pauses`, `intent_decisions`, `intent_doc_versions`, `intervention_capability_declarations`\*, `intervention_evidence_records`\*, `intervention_evidence_scope`\*, `mode_declarations`, `pain_diagnoses`, `pending_agent_drafts`, `pi_artifacts`, `policy_decisions`, `policy_label_cases`, `policy_labels`, `fact_requests`, `policy_session_counters`, `principle_applications`, `principle_candidates`, `reconciliation_cursor`, `runs`, `schema_version` (`TEXT PRIMARY KEY`), `tasks` | 30 | `@principles/core`（`RuntimeStateManager`, `PainToPrincipleService`, `SqliteTaskStore`, `SqliteDeadLetterStore`, `SqliteDecisionLedgerStore` 等）、`@principles/host-runtime`（`governance-continuation.ts`, `advisory-delivery.ts`, `declaration-audit-scan.ts`, `design-gate-facts.ts`, `fact-request-recorder.ts`, `source-revocation-sweep.ts`, `trajectory-retention.ts`）、`packages/openclaw-plugin/src/hooks/pain.ts`、`@principles/pd-cli`、`@principles/pd-console` | `@principles/core` 各类 Store 与 ReadModel、`@principles/pd-console` 全部治理读模型、`@principles/pd-cli`、`@principles/host-runtime`、`codex-adapter` / `workbuddy-adapter` hooks |
| `004` 附加扩展表（`SqliteConnection.initSchema()` L974–978 自动确保） | `sqlite-late-pain-receipt-store.ts:40`<br>`candidate/sqlite-source-rule-association.ts:14`<br>`candidate/sqlite-source-rule-private-draft.ts:20,30,35,48,54`<br>`internalization/rule-policy/owner-reviewed-rule-boundary.ts:40`<br>`rule-policy/sqlite-decision-ledger-store.ts:825` | `pain_late_receipts`, `source_rule_association_facts`, `source_rule_private_drafts`, `source_rule_private_policies`, `source_rule_review_receipts`, `source_rule_quality_resume`, `source_rule_worker_cursor`, `owner_reviewed_rule_boundaries`, `policy_pushback_sends` | 9 | `@principles/core` 对应 Store 与 worker runtime | `@principles/core`、`@principles/pd-console`、`@principles/pd-cli`、`@principles/host-runtime` |
| 按需懒创建表 | `rule-policy/sqlite-decision-ledger-store.ts:721`<br>`lifecycle/lease-run-binding.ts:15`<br>`native-pain-metadata-authority.ts:24` | `policy_decision_retention`, `task_lease_run_bindings`, `native_pain_metadata_authority` | 3 | `@principles/core` 对应 Store（首次写路径创建） | `@principles/core`（retention / lease / pain metadata 查询） |

> \* 注：`intervention_evidence_scope`、`intervention_evidence_records`、`intervention_capability_declarations` 在 `packages/principles-core/src/runtime/store/intervention-evidence-schema.ts:31,35,63` 存在重复 `CREATE TABLE` 定义，应在 `P3-3` 中消除重复。

### 2.2 `.state/trajectory.db`（遥测与观测面 · 共 32 张表 · Schema Baseline `3`）

| 分组 | 定义位置 | 表名清单 | 数量 | 主要写入方 | 主要读取方 |
| --- | --- | --- | --- | --- | --- |
| Baseline v3 核心表 | `packages/principles-core/src/runtime/trajectory-schema-v3-baseline.ts:3` & `trajectory-schema.ts:105` | `sessions`, `user_turns`, `assistant_turns`, `tool_calls`, `pain_events`, `signal_confirmations`, `correction_samples`, `sample_reviews`, `environment_snapshots`, `exports_audit`, `gate_blocks`, `ingest_checkpoint`, `principle_events`, `task_outcomes`, `trust_changes`, `schema_version` (`INTEGER NOT NULL`) | 16 | `packages/openclaw-plugin/src/core/trajectory.ts`、`packages/principles-core/src/runtime/pain-signal-observability.ts`、`packages/host-runtime/src/pain-inbox.ts`、`packages/host-runtime/src/trajectory-retention.ts`、`packages/host-runtime/src/source-revocation-sweep.ts`、`codex-adapter` / `workbuddy-adapter` hooks | `@principles/host-runtime`、`@principles/principles-core`、`@principles/pd-console`、`@principles/pd-cli`、`openclaw-plugin` |
| 观测机会与覆盖率表 | `packages/principles-core/src/runtime/trajectory-schema.ts:107,109,111` | `observation_opportunities`, `evidence_write_provenance`, `observation_coverage_diagnostics` | 3 | `packages/host-runtime/src/forward-observation.ts`、`packages/principles-core/src/runtime/pain-signal-observability.ts`、`openclaw-plugin` | `@principles/host-runtime`、`@principles/pd-console`、`@principles/pd-cli` |
| `host-runtime` 治理观测与准入扩展表 | `governance-observation-store.ts:248-309`<br>`governance-admission-storage.ts:40,59`<br>`cue-feedback.ts:107`<br>`cue-state.ts:39`<br>`idle-turn-audit.ts:259,266,275`<br>`pain-inbox.ts:791` | `governance_observation_schema_version`, `governance_rollouts`, `governance_observations`, `governance_transcript_checkpoints`, `governance_pending_promotion_tails`, `governance_signal_admissions`, `governance_correction_rate_limits`, `governance_cue_feedback`, `governance_cue_state`, `idle_audit_daily_budgets`, `idle_audit_session_activity`, `idle_audit_outcomes`, `pain_inbox_snoozes` | 13 | `@principles/host-runtime` 对应模块、`codex-adapter` / `workbuddy-adapter` workers & hooks | `@principles/host-runtime`、`@principles/pd-console`（`PrincipleUsageConsoleModel.ts`, `ingestion-flow-status.ts`, `pipeline-health-metrics.ts` 等）、`@principles/pd-cli` |

### 2.3 第三独立缓存库（不在合并讨论范围内）

- `<workspaceDir>/.state/session-selection-cache.db`：**1 张表** `session_selection_cache`（定义于 `packages/host-runtime/src/session-selection-cache-store.ts:29`），用于 Codex / WorkBuddy 短生命周期子进程在 `before_prompt_build` 热路径缓存原则选择分数，与治理控制面和轨迹面完全解耦。

### 2.4 工作负载与生命周期特征对比

| 维度 | `.pd/state.db`（治理控制面） | `.state/trajectory.db`（遥测与观测面） |
| --- | --- | --- |
| 写入频率 | 低频、事务型控制面状态迁移 | 高频、追加密集型 hook 遥测与观测采集 |
| 保留策略 | 长期持久化；仅 `policy_decisions` 按 TTL 清理 | 定期执行 `trajectory-retention.ts` 批量删除 + `VACUUM`（`SPEC-PD-TR-001`） |
| 隐私撤权 | 治理决策与原则资产保留，仅剥离撤权摘录证据 | 原始/脱敏会话观测与摘录可被 `source-revocation-sweep.ts` 大规模置空/过期 |
| 生产/测试引用面 | 263 个生产文件、546 个测试文件 | 88 个生产文件、209 个测试文件（98 个测试文件同时引用两库） |

---

## 3. 跨库写入与崩溃对账路径审计

全仓共 **45 个生产文件**同时引用两库，其中 40 个为只读投影、健康诊断、路径契约或安装器。**真实存在跨库写入/对账的代码路径共 5 条**：

### 路径 1：治理信号准入 → Diagnostician 任务续接与崩溃对账（唯一核心 Outbox 缝隙）

- **核心实现**：`packages/host-runtime/src/governance-continuation.ts`
  - `ensureGovernanceDiagnosticianTask`（L162–526）：读 `trajectory.db:governance_signal_admissions`（L169）→ 校验 `.state/conversation-ingestion-consent.json` 与 ingress facts（L198–395）→ 通过 `RuntimeStateManager` 幂等创建 `.pd/state.db:tasks`（L225–227, L400–486，确定性 `createDiagnosticianTaskId(canonicalPainId)`）→ 回写 `trajectory.db:governance_signal_admissions.diagnostician_task_id`（L228–229, L494–495）。
  - `ensureGovernanceContinuation`（L579–623）：实时校验 Codex flag 与授权账本（L598–605）→ `promoteAdmittedGovernanceEvidence`（L606–613）→ `ensureGovernanceDiagnosticianTask`（L614）。
  - `reconcileGovernanceContinuation`（L672–786）：有界扫描 `governance_signal_admissions` 未闭环行（Case A/B/C，L724–754），上报 stale `governance_pending_promotion_tails`（Case D，L772–775）。
- **全部生产调用方**：
  - `reconcileGovernanceContinuation`：`packages/codex-adapter/src/worker/workspace-worker.ts:305`、`packages/workbuddy-adapter/src/worker/workspace-worker.ts:271`、`packages/pd-cli/src/commands/codex-reconcile.ts:78`。
  - `ensureGovernanceContinuation` / `ensureGovernanceDiagnosticianTask`：`packages/codex-adapter/src/ingestion/admission.ts:79`、`packages/codex-adapter/src/ingestion/explicit-owner-statement.ts:280`、`packages/workbuddy-adapter/src/explicit-owner-statement.ts:47`、`packages/workbuddy-adapter/src/pd-hook.ts:394`、`packages/host-runtime/src/governance-signal-admission.ts:2009`。

### 路径 2：Pain Inbox Owner 审批桥接（复用路径 1 Outbox）

- **位置**：`packages/host-runtime/src/pain-inbox.ts`（L1076, L1238, L1310, L1475–1558）
- 先在 `trajectory.db` 事务中插入 `pain_events` 与 `governance_signal_admissions`（`decision = 'inbox_approving'`），再调 `ensureGovernanceDiagnosticianTask`（L1531）创建 `.pd/state.db:tasks`，成功后推进为 `inbox_approved` 并更新 `signal_confirmations`（L1546–1554）。

### 路径 3：`PainToPrincipleService.recordPain` 反向观测投影（`.pd/state.db` → `.state/trajectory.db`）

- **位置**：`packages/principles-core/src/runtime/pain-to-principle-service.ts:313, 369` → `packages/principles-core/src/runtime/pain-signal-observability.ts:173–226, 379`；OpenClaw 入口 `packages/openclaw-plugin/src/hooks/pain.ts:168`（失败落入 `.pd/state.db:dead_letter_pains`，L228）。
- `.pd/state.db` 写 `tasks` 为权威动作，向 `trajectory.db:pain_events` 写入属 best-effort 观测投影，不要求跨库 ACID 事务。

### 路径 4：数据源撤权清退（Source Revocation Sweep）

- **位置**：`packages/host-runtime/src/source-revocation-sweep.ts:673–767, 858, 1218`
- 按小事务先清退 `trajectory.db`，再经 `RuntimeStateManager` 逐行 CAS 清退 `.pd/state.db`，最后追加 `.state/source-revocation-sweep.jsonl`。天然幂等，支持 `partial` 重跑收敛。

### 路径 5：轨迹保留与策略决策清理（Retention）

- **位置**：`packages/host-runtime/src/trajectory-retention.ts:415–433`（`purgePolicyDecisions`）
- 主流程清理 `trajectory.db` 并执行 `VACUUM`；同时独立打开 `.pd/state.db` 清理过期 `policy_decisions`，失败独立降级。

---

## 4. 备选方案评估（Alternatives Considered）

### 方案 A：将运行时治理表合并进单一 SQLite 文件（目标：`.pd/state.db`）

1. **无法消除 `reconcileGovernanceContinuation`**：即便所有 SQLite 表合入同一文件，治理续接仍横跨 Codex rollout transcript（Case C/D）、`.state/conversation-ingestion-consent.json` 授权账本、`.pd/config.yaml` 与 Intent Docs 等非 SQLite 边界。
2. **SQLite 单写锁竞争恶化**：高频 hook 写入与 `trajectory-retention.ts` 批量删除/`VACUUM` 将与低频关键治理事务争抢同一写锁。
3. **隐私与损坏爆炸半径耦合**：遥测面的 WAL 膨胀、撤权清退或 retention 缺陷会波及长期治理资产。
4. **高昂改造面**：必须解决 `schema_version` 冲突（`TEXT PRIMARY KEY` `'004'` vs `INTEGER NOT NULL` `3`），修改 **88 个生产文件 + 209 个测试文件**（含 98 个双库集成测试）。
5. **折中拆分同样更差**：仅将 `governance_signal_admissions` 迁入 `.pd/state.db` 会打破 4 处同库 JOIN/事务（`governance-continuation.ts:732`、`cue-feedback.ts:665`、`pain-inbox.ts:1478–1528`、`governance_observations` 关联），净复杂度反而上升。

### 方案 B：保留严格有界的双库边界（推荐）

- 保留 `.pd/state.db`（治理控制面）与 `.state/trajectory.db`（遥测与观测面）的物理分离；
- 将 `trajectory.db:governance_signal_admissions → .pd/state.db:tasks` 正式定型为 **Transactional Outbox** 契约（确定性 `taskId` + 主键幂等）；
- 其余跨库操作限定为「只读投影」「best-effort 观测写入」或「独立幂等清退/清理」，禁止新增未走 Outbox 的跨库两阶段写。

| 评估维度 | 方案 A：合并为单一 SQLite 文件 | 方案 B：保留严格有界双库（推荐） |
| --- | --- | --- |
| 能否删除 `reconcileGovernanceContinuation` | **不能**（仍横跨非 SQLite 边界） | 保留 ~115 行有界幂等 Outbox 对账 |
| SQLite 单写锁竞争（`SQLITE_BUSY`） | **恶化**（高频写 + `VACUUM` 阻塞治理写） | **物理隔离**（各自独立 WAL 与写锁） |
| 隐私撤权 / 损坏爆炸半径 | **耦合** | **物理隔离** |
| 工程改动面 | 极高（88 生产文件 + 209 测试文件） | **零迁移成本** |

---

## 5. 架构决策建议（Decision Recommendation）

**推荐裁决：采纳方案 B（保留严格有界双库），对物理合并单库作出明确 No-Go，正式关闭 `P4-2b`。**

1. **职责硬边界**：`.pd/state.db` 承载治理控制面权威状态（含 `P4-3b` 迁入的 `principles` 与 `rule_candidate_bindings`）；`.state/trajectory.db` 承载高频可清理/可撤权的遥测观测与准入 Outbox 标记；`.state/session-selection-cache.db` 保持为独立可丢弃缓存。
2. **禁止新增裸跨库两阶段写**：任何未来从 `trajectory.db` 触发 `.pd/state.db` 写入的流程必须复用确定性主键 + 幂等 Outbox 模式。
3. **统一连接与 Schema 纪律**：两库均受 `P3-1` / `P3-2` 的 `@principles/core` 统一打开原语与 CI 零裸 `new Database(` 守卫约束，并按 `P3-3` 收敛至各自单一权威 DDL 模块。

---

## 6. 对下游任务 `P3-3` 与 `P4-3b` 的具体影响

- **对 `P3-3`**：立即解锁；维护 **2 套独立 baseline DDL**（`.pd/state.db` 消除 `intervention-evidence-schema.ts` 3 张重复表并收编 12 张 `004` 增量扩展/懒创建表；`.state/trajectory.db` 将 `host-runtime` 13 张内联表收编至统一扩展 DDL 模块；`.state/session-selection-cache.db` 显式列为独立缓存库豁免）。
- **对 `P4-3b`**：目标库唯一确定为 `.pd/state.db`；按 `sqlite-connection.ts` 的 `'004'` 增量扩展模式新增 `ensurePrincipleLedgerSchema(this)` 创建 `principles` 与 `rule_candidate_bindings` 表及 `<principleId>@<version>` 索引。
- **对 `P4-2b`**：依据 No-Go 裁决关闭（Closed / Not Planned）。

---

## 7. 迁移与回滚计划（Migration & Rollback Plan）

### 7.1 采纳方案 B（当前推荐）

- 无物理数据迁移；Owner 审批本 ADR 后更新 `PLAN-PD-ARCH-SLIMDOWN-001` 勾选 `P4-2a` 并将 `P4-2b` 标为 `Closed (No-Go per ADR-0032)`，直接推进 `P3-3` 与 `P4-3b`。回滚仅涉及文档变更。

### 7.2 未来重开条件与有条件合并 Runbook

仅当以下条件**同时满足**时才重开单库合并评估：
1. 出现第二条无法用幂等 Outbox 建模且引发可观测线上故障的跨库写入缝隙；
2. 遥测高频写入与 `VACUUM` 已与治理控制面解耦；
3. 所有治理续接外部依赖（transcript 提升与授权账本）均已收敛至同一事务边界内。

若未来新 ADR 批准合并，须在停机窗口先将 `trajectory.db` 的 `schema_version` 重命名为 `trajectory_schema_version`，备份双库至 `.pd/backups/pre-merge-<timestamp>/`，通过 `ATTACH DATABASE` 单事务拷贝并校验行数与 `PRAGMA integrity_check`；回滚时从备份原子恢复双文件并回退二进制版本。
