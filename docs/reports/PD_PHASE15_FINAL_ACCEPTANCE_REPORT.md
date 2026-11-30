# PD Phase 1.5 — Final Acceptance Report（IMPLEMENTATION_COMPLETE / DATA_VALIDATION_BLOCKED）

**日期：** 2026-11-29
**分支：** `ai/phase1.5-evidence-infra`（基于 origin/main `1b50814cec`）
**最终状态：`IMPLEMENTATION_COMPLETE / DATA_VALIDATION_BLOCKED`** — 所有不依赖真实授权的 Gate 的代码与测试部分完成并验证；依赖 D6-b/D3-b/B-1/E-1 的真实数据工作保持 BLOCKED_WITH_EVIDENCE，无一是为显示完成而改写的状态。

## Gate 对账（指令 §八）

| Gate | 状态 | 说明 |
|---|---|---|
| Gate 0 变更安全 | ✅ | 基线快照存 `.tmp/phase1.5/phase1.5-implementation-baseline.json`（主检出 HEAD 9634e478c，69 项未提交修改原样保留）；实施全程在独立 worktree；主检出与用户工作区零触碰；生产 DB 零写入 |
| Gate 1 Probe Trust | ✅（代码+测试） | 六项逐一审计（3 修复 / 2 设计内补披露 / 1 上游收口）+ S-1..S-3；25 个新负向/正向用例；审计矩阵见 PROBE_FALSE_PASS_AUDIT |
| Gate 2 Snapshot Contract | ✅ | pd-lab-snapshot.v1 正/负向 11 例；生产者捕获时产出 manifest；DB_ONLY 语义落地 |
| Gate 3 Governance | ✅（机制）/ ⏸（生效） | D6 结构化决策 + 撤回注册表 + per-case 绑定 + 入口 fail-closed 全部可验证；D6-b/D3-b 本身待 Owner |
| Gate 4 Blob-aware T1 | ⏸ `BLOCKED_WITH_EVIDENCE` | 采集生产者就绪；执行待 D3-b/D6-b/B-1（见 T1_CAPTURE 文档 §3 执行序列） |
| Gate 5 Real Probe | ⏸（真实）+ ✅（合成验证） | SYNTHETIC_TEST 全绿；真实 Probe 待 Gate 4 |
| Gate 6 Expectation Review | ⏸ | 首批 8 条候选卡已备（OWNER_REVIEW_PENDING）；Owner 复核待 E-1 |
| Gate 7 turn_id | ✅ | 前向精确关联 + 零回填 + 测试矩阵全绿 |
| Gate 8 环境证据 | ✅（通道）| 采集机制 + 白名单 + sha 绑定落地；宿主适配器逐个供数列为后续接入项 |
| Gate 9 派生产物同 digest | ✅（机制+静态核验） | probe 产物绑定 inputDatasetSha256（report.evidenceRefs）；Phase 1 静态产物核验：REMEDIATION_QUEUE 与 SOURCE_GROUPS 绑定提交副本 digest `eca67957…` ✅，INVENTORY 多数据集各异 digest（by-design），QUALITY_SUMMARY 为运行级汇总无 datasetSha256 字段（静态生成器语义）——真实 Probe 后将以 PROBE_EXECUTION provenance 同 digest 重生成 |
| Gate 10 核心回归 | ✅ | Test Group F 全绿（probe 186 / t6 / snapshot×3 / core 全量含冻结面 / host-runtime 全量 / openclaw-plugin 全量 / codex+workbuddy 适配器） |
| Gate 11 文档+Owner Review Card | ✅ | 本文件 + 5 份配套报告 |

## PD Phase 1.5 — Owner Final Review Card

**Implementation Status:** IMPLEMENTATION_COMPLETE / DATA_VALIDATION_BLOCKED
**Current HEAD:** `ai/phase1.5-evidence-infra`（4 个实现提交，基于 origin/main 1b50814cec；以 PR 描述为准）
**Initial Worktree Changes Preserved:** YES — 主检出 69 项未提交修改（含 Phase 1 审计产物与三份 SPEC 文档）分毫未动

### 1. Probe Trust
- 已审计风险数量：6（指令指称六面全数核验）+ 补充发现 3（S-1..S-3）
- 已修复风险：R1 ok 恒真、R2 授权自证（三层收口）、R3 脱敏 4 字段（递归扫描）、R4 blob guard（fidelity 契约）、R5 sessions 静默跳过（SOURCE_GAP）、R6 replay READY 披露缺口
- NOT_REPRODUCED：0（六项均 CONFIRMED；R6 定性为契约内设计 + 披露修复，非缺陷删除）
- 新增负向测试：25（probe 套件 161→186）
- 测试结果：全绿

### 2. Snapshot Contract
- FULL_FIDELITY：manifest 声明 + 全组件 digest + payload 全验 + 一致性硬门 + D3/D6 引用必填
- DB_ONLY：显式 NOT_CAPTURED + 结构审计照跑 + blob 依赖 NOT_EVALUATED
- Hash 验证：组件级 fail-closed；payload 级诚实降级（integrityStatus=FAIL 全路径阻断）
- 一致性检查：CONSISTENT_WITHIN_WINDOW 撑 FULL_FIDELITY；打开字节二次绑定
- 测试结果：11 新例 + 既有 snapshot×3 套件全绿

### 3. Authorization
- D6：结构化记录（decisionId/purpose/validity/approvalEvidence/撤回字段）+ git 保护撤回注册表 + AUTHORITY_PROVENANCE_UNVERIFIED 诚实披露
- D3：manifest decisionRefs 记录 + 生产者 --d3-ref；采集治理生效待 Owner
- Purpose：与 --study-purpose 逐字相等；intent-engineering-onoff 借用测试性拒绝
- Scope：datasetSha256 + 可选 trajectoryDbSha256 pin + sampleRange
- 自我授权防护：手写 per-case JSON 失效（必须绑定数据集级 D6）；非脱敏数据无 D6/无 fixture 声明入口直接拒绝
- 未完成事项：真实 D6-b 记录签发与登记（Owner）

### 4. Historical Dataset
- 历史 Pain：106 / Session：32 / Source Groups：32（106 层）/ 冻结样本 16（14 组）——**静态口径，与 Phase 1 一致，未变**
- 真实 Probe：**NOT_PROBED**（无 D6；本报告不含任何真实 Probe verdict）
- PIPELINE_REPLAY / EXPECTATION_LABELING / BEHAVIOR_BRANCH：**全部 NOT_PROBED（真实）**；静态上界与阻塞方向保持 Phase 1 记录（14 / 16 / 0），未升级为执行结果

### 5. Expectation Review
- 候选样本：8（S15, S16, S04, S07, S09, S11, S12, S14 — 实施者按证据结构排序，Owner 可改）
- Owner 审核卡：8 张已备（材料文档）
- 已确认：0 ｜ 待 Owner 复核：8（E-1）

### 6. Forward Evidence Capture
- turn_id：`tool_calls.turn_id` 加性列 + 索引；值 = 宿主轮标识（= assistant_turns.run_id 同源）
- ToolCall 关联：精确等值连接；无 turnId → NULL 不合成；历史零回填（测试钉死）
- 环境证据：environment_snapshots 表 + 白名单写入器 + 每会话一行 + payload sha 绑定
- Host 兼容：共享处理器三宿主同路；WorkBuddy/Codex 无轮权威 → NULL（能力如实）
- 数据库迁移：加性 ALTER/CREATE（既有三连先例模式）；四条裸开路径全部收敛；向后兼容测试绿
- 数据库迁移（对外发布）：changeset 已附（core/host-runtime minor，plugin/pd-cli/disciple patch）

### 7. Tests
- 新增测试：probe +25、handler +6、schema +5、plugin +1（共 ~37）
- 回归测试：Test Group F 全绿（清单见 TEST_MATRIX_RESULTS）
- 负向测试：入口拒绝/D6 七类拒绝/注册表撤回/绑定失败/snapshot 8 类失败/DB_ONLY 两态/payload 降级/sessions 缺失/递归脱敏/preview 披露
- 未执行测试及原因：真实数据测试（无 D6-b）；verify:merge 全门（CI merge gate 执行）

### 8. Security
- 生产数据库是否被修改：**NO**（零 SQL 打开、零写入；probe 入口新增的 fail-closed 恰是防止未授权打开的机制）
- 是否存在未经授权的原始数据读取：NO（仅脱敏公开副本 + Phase 1 公开产物 + digest）
- 是否存在敏感数据外传：NO（无网络；环境证据白名单拒绝秘密；合成 Canary 测试不用真实凭据）
- 用户未提交修改是否完整保留：YES（69 项原样；实施全部发生在 worktree）

### 9. Remaining Blockers（真正需要 Owner 决策的事项）
1. **D6-b** — 签发 `phase1-historical-dataset-audit` 授权（Decision Register §1 字段）
2. **D3-b** — 批准一次性 Blob-aware T1 采集（§2 字段；含新旧快照口径决策）
3. **B-1** — 确认 S01–S16 关联 Turn Blob 范围
4. **E-1** — 复核首批 8 条 Expectation（材料已备）
5. S-1（S01/S08 保持 NULL）与 F-1（关闭 Hash 核验子项）按 Register 建议可独立确认

### 10. Next Actions（下一阶段可直接执行）
- Owner 批准 D6-b/D3-b/B-1 后按 `PD_PHASE15_T1_CAPTURE_BLOCKED_WITH_EVIDENCE.md` §3 六步序列执行真实采集与真实 Probe
- 宿主适配器（openclaw/codex/workbuddy）各自接通 `afterToolCallEnvironment` 供数（机制已通）
- probe 对含环境快照的未来形态快照接入 BEHAVIOR_BRANCH 判定（现保持 NOT_EVALUATED 边界，已如实记录）
- state→trajectory 行级交叉核对工单（契约文档明记盲区）
- CI 全绿后 Owner merge；本 PR 不含任何 AI 合并动作

## 复杂度增量（Complexity Delta）

- 新持久化状态：`tool_calls.turn_id` 列、`environment_snapshots` 表（均为加性、随既有 schema 单一权威）
- 新公共抽象：`pd-lab-snapshot.v1` manifest 契约（复用既有 blob-manifest 生态，非第二套）、`recordEnvironmentSnapshot`（写入器）、`decision-revocations.json`（沿用 challenge-studies 注册表模式）
- 新 subsystem/service/后台进程/feature flag/外部能力：**无**
- 回滚：全部改动按提交粒度 revert；加性 schema 列在旧代码下被忽略（向前兼容）
