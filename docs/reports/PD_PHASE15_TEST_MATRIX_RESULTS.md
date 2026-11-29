# PD Phase 1.5 — 测试矩阵结果（TEST_MATRIX_RESULTS）

**版本：** v1.0
**日期：** 2026-11-29
**执行环境：** 本机 worktree `D:\Code\_worktrees\principles\phase1.5-evidence-infra`（分支 `ai/phase1.5-evidence-infra`）
**性质声明：** 全部为**合成 Fixture 验证（SYNTHETIC_TEST）**——真实全保真数据零读取（无 D6-b），真实 T1 采集零执行（无 D3-b）。下表不存在任何"真实数据验证"结果，Gate 4/Gate 5 的真实数据部分见 `PD_PHASE15_T1_CAPTURE_BLOCKED_WITH_EVIDENCE.md`。

## Test Group A — Probe（含 Phase 1.5 新增负向）

| 场景 | 结果 | 证据 |
|---|---|---|
| 正常完整输入（全授权世界） | ✅ PASS（ok=false 属诚实聚合：BEHAVIOR_BRANCH 被 ENVIRONMENT_UNAVAILABLE 阻断） | describe「report state model」 |
| 入口：非脱敏 + 无 D6 + 无 --fixture | ✅ 拒绝 `real_data_requires_d6_or_fixture_declaration` | Phase 1.5 entry gate ×3 |
| 自声明授权（手写 per-case grant，无 D6） | ✅ AUTHORIZATION_UNVERIFIED 维持 | Phase 1.5 selfauth |
| 错误 Purpose（借用 intent-engineering-onoff） | ✅ D6 加载即拒 | Phase 1.5 d6-purpose |
| 缺 decisionId / 缺 approvalEvidence / 未生效 / 过期 / 自带撤回 | ✅ 全部 `d6_decision_invalid` | Phase 1.5 ×5 |
| 授权撤回（注册表命中） | ✅ `d6_decision_revoked` | Phase 1.5 d6-revoked |
| per-case decisionId 与 D6 不匹配 | ✅ 降级 unverified | Phase 1.5 wrongbind |
| 敏感数据 Canary（脱敏标记埋未列入字段 + 深层嵌套） | ✅ 递归检出 | Phase 1.5 recursive-redaction |
| 报告生成成功但路径全阻断 | ✅ ok=false（恒 true 回归已死） | stdout summary 测试 |
| 路径 NOT_EVALUATED（脱敏副本 / DB_ONLY blob 样本） | ✅ | 既有 + Phase 1.5 DB_ONLY ×2 |
| 路径 BLOCKED（ENVIRONMENT_UNAVAILABLE / INGRESS_HOST / SOURCE_GAP） | ✅ | 既有矩阵 + Phase 1.5 sessions 缺失 |
| 未知状态 fail-closed | ✅ 闭集探针 + T6 对未知 realDataProbe.status 拒收（既有） | problem-code closed set describe |
| 内部异常 | ✅ 无 catch-吞异常后 READY 的路径（审计 §9）；query 失败一律结构化退出（既有） | 审计文档 |
| Snapshot 不完整（缺 manifest/组件/payload） | ✅ 见 Group B | Phase 1.5 snapshot describe |

## Test Group B — Snapshot

| 场景 | 结果 |
|---|---|
| FULL_FIDELITY 正常（三组件 digest + payload 全验） | ✅（所有既有 world 经 buildWorld 产出合规 manifest 全绿） |
| DB_ONLY 正常（结构审计照跑、blob 样本 NOT_EVALUATED、无 blob 样本完整评估） | ✅ Phase 1.5 ×2 |
| 缺 snapshot manifest | ✅ `snapshot_manifest_missing` |
| 缺 state.db / 缺 blob-manifest（CAPTURED 声明下） | ✅ `snapshot_component_missing` / `snapshot_blob_manifest_missing` |
| SHA 不匹配（组件级 / payload 级） | ✅ 组件级硬拒；payload 级诚实降级 FAIL |
| Manifest 与实际文件不一致（非法 mode / FF↔DB_ONLY 互跨） | ✅ ×3 |
| Snapshot 时间/一致性（PARTIAL/UNPROVEN 撑 FULL_FIDELITY） | ✅ `snapshot_consistency_unverified` |
| DB_ONLY 缺少显式 Blob 声明 | ✅ reason 必填校验 |
| DB_ONLY 请求 Blob 依赖路径 | ✅ NOT_EVALUATED（不 READY） |

## Test Group C — Data Lineage（turn_id）

| 场景 | 结果 |
|---|---|
| Pain → Session（anchor 三重校验） | ✅ 既有 validatePainAnchor 矩阵 |
| Session → Turn → ToolCall 精确关联 | ✅ turn_id 精确值 + `⋈ assistant_turns.run_id` join |
| 无 turnId → NULL 不合成 | ✅ |
| 历史 ToolCall NULL 保留（零回填） | ✅ legacy 并存测试 |
| 不同 turnId → 不同事件各携其 id（重试/并发语义） | ✅ |
| 事务一致性（同语句同事务同 dedup 门） | ✅ 代码路径 + prepared-statement 探针 |

## Test Group D — Research Admission（三路径独立）

| 场景 | 结果 |
|---|---|
| 三路径独立判定（replay READY 不泄漏 labeling） | ✅ 既有 per-path 矩阵 |
| BEHAVIOR_BRANCH 环境缺失阻断 | ✅ ENVIRONMENT_UNAVAILABLE 门未动（历史样本恒阻断） |
| Owner Expectation 缺失 → labeling BLOCKED | ✅ 既有 EXPECTATION_UNRESOLVED / FUTURE_INFORMATION / VISIBILITY_UNPROVEN 矩阵 |
| 来源归属未知（host_kind NULL session-bound） | ✅ INGRESS_HOST_UNRESOLVABLE（S01/S08 语义保持） |
| 授权缺失 | ✅ BASE 阻断 |
| 证据链断裂（blob/digest/evidenceRefs） | ✅ 既有矩阵 |

## Test Group E — AB Isolation

| 场景 | 结果 |
|---|---|
| 两臂相同初始状态（双 DB 同快照 HISTORICAL_REPLAY） | ✅ materializeWorkspace 复制 state.db 经同一 provenance 原子放置 |
| 原始快照不被修改 | ✅ copy 语义（读源写副本）+ 既有隔离栅栏测试绿 |
| 快照缺 state.db 拒绝（无静默 CLEAN_START） | ✅ materialize:state-db 硬失败 |
| CLEAN_START 与 HISTORICAL_REPLAY 区分 | ✅ 本轮仅实现 HISTORICAL_REPLAY；CLEAN_START 未实现且被显式拒绝路径点名（报告披露） |
| 两臂写入互不影响 / 历史 Runs 保留 | ✅ 既有 arm 隔离 + runtime 单臂加载测试绿（state.db 现在真的带历史 Runs） |

## Test Group F — 回归（现有链路未破坏）

| 套件（正确 cwd） | 结果 |
|---|---|
| scripts/__tests__/pd-lab-admission-probe.test.ts（186 用例含 25 新增） | ✅ 全绿 |
| scripts/__tests__/pd-lab-t6-qualification.test.ts | ✅ 全绿 |
| scripts/__tests__/pd-lab-snapshot{,-hardening,-fence}.test.ts | ✅ 全绿 |
| scripts/__tests__/pd-lab-t3b-harness-wiring.test.mjs + pdspec001-childenv-pointer-isolation | ✅ 全绿 |
| packages/principles-core（全量，含架构回归 + 冻结 barrel 面） | ✅ 全绿 |
| packages/host-runtime（全量） | ✅ 全绿 |
| packages/openclaw-plugin（全量 221 文件） | ✅ 全绿 |
| packages/codex-adapter + workbuddy-adapter | ✅ 全绿（见验收报告记录） |
| lefthook pre-commit（repo-hygiene + lint，含 scripts/dev 与新 JSON） | ✅ 每次提交均绿 |

**未执行/由 CI 执行的部分**：`verify:merge` 全门（AGENTS §25：不逐推送跑，PR 由 CI merge gate 覆盖）；pd-console/website（本次零改动面）；真实数据测试（见 BLOCKED_WITH_EVIDENCE）。

**本机注意事项（非本次回归）**：`product-telemetry-control-state-concurrency` 与 golden-trace 套件**从仓库根运行会因 cwd 相对子进程路径失败**（已知坑：fork 字面路径按 cwd）——从包目录运行即绿，已在报告中归因，不属本次改动回归。
