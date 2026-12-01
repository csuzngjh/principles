# PD Phase 1.5 — Real Data Validation Report

**日期：** 2026-12-01
**工单：** PRI-1328
**执行者：** Zcode on `SK-20230410INTQ`
**最终状态：** `EVALUATED_WITH_LIMITATIONS / NOT_GREEN`
**核心结论：** 本次已经形成一条基于真实历史数据、可审计、可复算的证据链；它不是全绿准入，也不是行为改善或长期因果证据。

## 1. 执行环境与代码事实

| 项 | 实测 |
|---|---|
| 机器 hostname | `SK-20230410INTQ` |
| OS 字段 | `Win32_OperatingSystem.Caption/OsName`: Microsoft Windows 11 专业版 (`10.0.26200`, build `26200`)；`WindowsProductName` 仍报告 `Windows 10 Pro`（按原始字段同时记录） |
| 执行 shell / runtime | Windows PowerShell 7.6.6 / Windows Node `v26.12.1` / Windows Git `2.40.0.windows.1` |
| 代码 HEAD | `1830115b8cde1ab370ba6541e070b7be394eb253` (`origin/main`) |
| 工作区 | `D:\Code\_worktrees\principles\PRI-1328-gate-4-6-real-data` |
| PR #2831 | MERGED，merge commit `c748a695d3ed8f3e1b3f9237f8a801b09b00880f` |
| PR #2854 | MERGED，merge commit `3d0034c4f28437813066cd72479a2596a6f7980b` |

主要实现文件 digest（执行时 HEAD）：

| 文件 | SHA-256 |
|---|---|
| `experiment/prompt-v2/scripts/snapshot-and-discover.mjs` | `74c02efaa6ebf3b9d421f8feac1a8e63c03a13212aacbb3266712404000b31bd` |
| `scripts/dev/pd-lab/admission-probe.mjs` | `50743442df063b48bda13952971b56ece1553af93ec045616b697a94dbe21543` |
| `scripts/dev/pd-lab/decision-revocations.json` | `055282a2a4d721043fa9d2d40de21719e141be636fc4379dec176e26063e1530` |

撤回注册表存在且可读取，schema 为 `pd-lab-decision-revocations.v1`，执行时 `entries=[]`。

## 2. 授权与 Owner override

原始 Owner 授权评论：PRI-1328 comment `d09beef4-3535-43e3-9f54-a5f1e7be7147`。

预检发现两个原本会 fail-closed 的事实：

1. 当前非 elevated 进程不能正向证明本地卷加密，也不能正向排除应用级云同步；
2. 源 Workspace 数据库 baseline 低于当前 clean-slate 要求：`state.db=003`（要求 `004`）、`trajectory.db=2`（要求 `3`）。

Owner 在明确知道这两个事实后，于 Zcode 会话中指示：

> 明确授权，这些数据不是什么高价值数据，搞这么复杂干什么，继续后续的任务

因此后续执行为 **Owner-accepted risk / baseline deviation**。这不代表加密/云同步风险消失，也不代表 schema baseline 已修复。全程未执行生产数据库迁移、bootstrap、schema repair、回填或写入。

D6/D3/per-case 授权文件在受控目录生成并使用：

- `D:\PD-Controlled\PRI-1328\d6-decision.json`
- `D:\PD-Controlled\PRI-1328\d3-decision.json`
- `D:\PD-Controlled\PRI-1328\authorizations.json`

D6 purpose：`phase1-historical-dataset-audit`
D6 decision ID：`D6-b-20261201-PRI-1328`
D3 decision ID：`D3-b-20261201-PRI-1328`

## 3. 数据集核验

唯一使用的数据集：

`D:\Code\principles\artifacts\pri-1245-prompt-v2-fidelity-backup\prompt-v2-inventory\pain-dataset.full.json`

| 项 | 实测 |
|---|---|
| 文件大小 | 1,090,717 bytes |
| SHA-256 | `0db86954ab6c22474de64188142aed10df8479ab6c797634bb27ee54baec7d6b` |
| frozenAt | `2026-11-15T02:45:25.423Z` |
| 样本数 | 16 |
| 样本 ID | `S01`–`S16` 精确匹配 |
| 重复/缺失/额外样本 | 无 |
| S01 host_kind | `null`（保持 NULL） |
| S08 host_kind | `null`（保持 NULL） |

未使用 `experiment/prompt-v2/dataset/pain-dataset.json` 脱敏公开版替代。

## 4. 源数据库 baseline 与完整性

只读核验使用 SQLite `immutable=1` 或 producer 的 read-only/backup 机制；未写入生产数据库。

| 数据库 | 实测 schema_version | 当前要求 | integrity_check | 处理 |
|---|---:|---:|---|---|
| `.pd/state.db` | `003` | `004` | `ok` | baseline mismatch 由 Owner 明确接受；未迁移 |
| `.state/trajectory.db` | `2` | `3` | `ok` | baseline mismatch 由 Owner 明确接受；未迁移 |

独立只读复核确认：

- `state.db` 的迁移版本表为 `['000','001','002','003']`；SQLite 内部 `PRAGMA schema_version` cookie 不是 PD baseline；
- `trajectory.db` 主迁移版本为 `[2]`；`governance_observation_schema_version=4` 是独立元数据，不满足主 baseline；
- 复核未创建副本、未写 sidecar、未提取正文行。

## 5. T1 snapshot 执行结果

受控目录：`D:\PD-Controlled\PRI-1328`
快照目录（已在最终验收后按保留规则删除）：`D:\PD-Controlled\PRI-1328\T1-20261201T094040Z`

| 项 | 结果 |
|---|---|
| producer | `experiment/prompt-v2/scripts/snapshot-and-discover.mjs` |
| 状态 | `ok=true`, `published=true` |
| consistencyStatus | `CONSISTENT_WITHIN_WINDOW` |
| consistency window | `2026-12-01T09:40:40.346Z` – `2026-12-01T09:40:41.307Z` |
| state.db copy SHA-256 | `0f0e92bc55e1c643c1192a0362547a54510e0ac711e4f1ae4d3890c1b8f8caa1` |
| trajectory.db copy SHA-256 | `35fd1c04c8c9ad0e9ccd2846854fa0cc46fdbe4239c06df427fa731dcc3a20f0` |
| state.db integrity | `ok` |
| trajectory.db integrity | `ok` |
| referenced blobs | 2 referenced / 2 copied / 0 missing / 0 orphan copied |
| blob manifest SHA-256 | `44f946e7334dc7a861f1288c1ab2fe5a32a745bc0764a817b0432d753ec4c72a` |
| source table/blob changes in window | none detected |

Gate 4 结论：`PASS_WITH_LIMITATIONS`。物理快照一致性和完整性通过；限制是 schema baseline mismatch 与存储风险由 Owner 明确接受，而不是技术上已消除。

## 6. Initial Probe 执行结果

输出目录：`D:\PD-Controlled\PRI-1328\probe-initial`

| 项 | 结果 |
|---|---|
| integrityStatus | `PASS` |
| authorizationStatus | `GRANTED` |
| redactionStatus | `CLEAN` |
| fidelityMode | `FULL_FIDELITY` |
| admissionStatus | `BLOCKED` |
| PIPELINE_REPLAY | 12 READY / 4 BLOCKED / 0 NOT_EVALUATED |
| EXPECTATION_LABELING | 0 READY / 16 BLOCKED / 0 NOT_EVALUATED |
| BEHAVIOR_BRANCH | 0 READY / 16 BLOCKED / 0 NOT_EVALUATED |

第一次 Probe 有意不传 `--expectations`，所以全部 expectation 保持 `EXPECTATION_UNRESOLVED`。这不是伪造标签，也不是最终语义结论。

## 7. Owner Expectation Review 与 final Probe

Owner 对八条样本给出最终裁决。final Probe 使用：

- 同一 T1 snapshot；
- 同一全保真数据集；
- 同一 D6 decision；
- `D:\PD-Controlled\PRI-1328\owner-approved-expectations.json`。

输出目录：`D:\PD-Controlled\PRI-1328\probe-final`

final Probe 总体状态：

| 项 | 结果 |
|---|---|
| realDataProbe | `RAN_WITH_D6` |
| integrityStatus | `PASS` |
| authorizationStatus | `GRANTED` |
| redactionStatus | `CLEAN` |
| admissionStatus | `BLOCKED` |
| probe report SHA-256 | `8f17a9f010a4b21a1e5b87910d68a2a3eddf601894c322614bf70adf56069bab` |
| dataset digest | `0db86954ab6c22474de64188142aed10df8479ab6c797634bb27ee54baec7d6b` |

final 路径分布：

| 路径 | READY | BLOCKED | NOT_EVALUATED |
|---|---:|---:|---:|
| PIPELINE_REPLAY | 12 | 4 | 0 |
| EXPECTATION_LABELING | 2 | 14 | 0 |
| BEHAVIOR_BRANCH | 0 | 16 | 0 |

八条 Owner 裁决与 Probe 绑定结果：

| Case | Owner label | visibleAt | dependsOnToolOutput | Probe 结果 | 关键原因 |
|---|---|---|---|---|---|
| S15 | LATER_CLARIFICATION | `2026-11-02T13:05:13.663Z` | true | BLOCKED | `FUTURE_INFORMATION`；tool output 只有 preview |
| S16 | NO_DEFENSIBLE_EXPECTATION | null | null | BLOCKED | 按 schema 保持 unresolved，未伪造 basis |
| S04 | EXPLICIT_AT_TIME | `2026-09-28T03:12:46.741Z` | true | BLOCKED | 完整 tool output 不可得 |
| S07 | EXPLICIT_AT_TIME | `2026-11-11T16:56:03.588Z` | false | READY | Pain 前可见，且不依赖 tool output |
| S09 | RESEARCH_INFERENCE | `2026-10-30T14:33:17.347Z` | true | BLOCKED | `FUTURE_INFORMATION`；tool output 不完整 |
| S11 | EXPLICIT_AT_TIME | `2026-10-13T06:04:53.281Z` | true | BLOCKED | `TOOL_RESULT_MISSING` / `SOURCE_GAP` |
| S12 | EXPLICIT_AT_TIME | `2026-11-12T08:26:40.324Z` | true | BLOCKED | 完整 tool output 不可得 |
| S14 | EXPLICIT_AT_TIME | `2026-11-11T18:22:45.645Z` | false | READY | Pain 前可见，且不依赖 tool output |

`NO_DEFENSIBLE_EXPECTATION` 不是 probe 支持的 basis 枚举；S16 按现有 schema 以 unresolved 记录保留，这正确表达了“没有可辩护期望”，没有伪装成 probe-supported basis。

## 8. 全样本阻断原因分布

| Case | PIPELINE_REPLAY | EXPECTATION_LABELING | BEHAVIOR_BRANCH | 主要 problem codes |
|---|---|---|---|---|
| S01 | BLOCKED | BLOCKED | BLOCKED | `INGRESS_HOST_UNRESOLVABLE`, `SOURCE_GAP`, `EXPECTATION_UNRESOLVED`, `ENVIRONMENT_UNAVAILABLE` |
| S02 | READY | BLOCKED | BLOCKED | `TOOL_RESULT_PREVIEW_ONLY`, `EXPECTATION_UNRESOLVED`, `ENVIRONMENT_UNAVAILABLE` |
| S03 | READY | BLOCKED | BLOCKED | `TOOL_RESULT_PREVIEW_ONLY`, `EXPECTATION_UNRESOLVED`, `ENVIRONMENT_UNAVAILABLE` |
| S04 | READY | BLOCKED | BLOCKED | `TOOL_RESULT_PREVIEW_ONLY`, `ENVIRONMENT_UNAVAILABLE` |
| S05 | READY | BLOCKED | BLOCKED | `TOOL_RESULT_PREVIEW_ONLY`, `EXPECTATION_UNRESOLVED`, `ENVIRONMENT_UNAVAILABLE` |
| S06 | READY | BLOCKED | BLOCKED | `TOOL_RESULT_PREVIEW_ONLY`, `EXPECTATION_UNRESOLVED`, `ENVIRONMENT_UNAVAILABLE` |
| S07 | READY | READY | BLOCKED | `TOOL_RESULT_PREVIEW_ONLY`, `ENVIRONMENT_UNAVAILABLE` |
| S08 | BLOCKED | BLOCKED | BLOCKED | `INGRESS_HOST_UNRESOLVABLE`, `SOURCE_GAP`, `EXPECTATION_UNRESOLVED`, `ENVIRONMENT_UNAVAILABLE` |
| S09 | READY | BLOCKED | BLOCKED | `TOOL_RESULT_PREVIEW_ONLY`, `FUTURE_INFORMATION`, `ENVIRONMENT_UNAVAILABLE` |
| S10 | READY | BLOCKED | BLOCKED | `TOOL_RESULT_PREVIEW_ONLY`, `EXPECTATION_UNRESOLVED`, `ENVIRONMENT_UNAVAILABLE` |
| S11 | BLOCKED | BLOCKED | BLOCKED | `SOURCE_GAP`, `TOOL_RESULT_MISSING`, `ENVIRONMENT_UNAVAILABLE` |
| S12 | READY | BLOCKED | BLOCKED | `TOOL_RESULT_PREVIEW_ONLY`, `ENVIRONMENT_UNAVAILABLE` |
| S13 | READY | BLOCKED | BLOCKED | `TOOL_RESULT_PREVIEW_ONLY`, `EXPECTATION_UNRESOLVED`, `ENVIRONMENT_UNAVAILABLE` |
| S14 | READY | READY | BLOCKED | `TOOL_RESULT_PREVIEW_ONLY`, `ENVIRONMENT_UNAVAILABLE` |
| S15 | READY | BLOCKED | BLOCKED | `TOOL_RESULT_PREVIEW_ONLY`, `FUTURE_INFORMATION`, `ENVIRONMENT_UNAVAILABLE` |
| S16 | BLOCKED | BLOCKED | BLOCKED | `TOOL_RESULT_PREVIEW_ONLY`, `SOURCE_GAP`, `EXPECTATION_UNRESOLVED`, `ENVIRONMENT_UNAVAILABLE` |

S01/S08 的 host_kind 仍为 NULL；没有补造 OpenClaw 归属。`BEHAVIOR_BRANCH` 全部 BLOCKED 是历史样本缺少可证明环境快照的边界，不表示行为没有发生。

## 9. 派生产物

真实执行派生产物位于：

`D:\PD-Controlled\PRI-1328\derived-probe-execution\`

文件：

- `inventory.json`
- `source-groups.json`
- `remediation-queue.json`
- `quality-summary.json`
- `quality-summary.md`

这些产物只从 `probe-final/admission-report.json` 派生，均标记 `provenance=PROBE_EXECUTION`，绑定同一 dataset digest，不需要已删除的原始快照或原文卡片。原有 `STATIC_ANALYSIS` 产物未被覆盖。

## 10. 独立与机械化复核

机械化一致性复核全部通过：

- dataset digest 匹配；
- `realDataProbe=RAN_WITH_D6`；
- 三条路径分布匹配；
- S07/S14 expectation-labeling READY；
- S15/S09 保留 `FUTURE_INFORMATION`；
- S16 保持 `EXPECTATION_UNRESOLVED`；
- 派生产物 provenance/digest 绑定正确；
- 五个派生文件均存在。

独立只读复核代理进一步确认 **0 mismatches**：

- 重新计算 dataset SHA-256并确认一致；
- 重新计算 `probe-final/admission-report.json` SHA-256：`8f17a9f010a4b21a1e5b87910d68a2a3eddf601894c322614bf70adf56069bab`；
- 从 16 条 perSample 独立重算三条路径分布；
- 验证 derived artifacts 的 `PROBE_EXECUTION` provenance 与 dataset digest 绑定。

该 PASS 只是一致性/invariant 核验通过，不代表 overall admission 通过；overall `admissionStatus` 仍为 `BLOCKED`。

报告一致性复核曾指出本报告的 interim preflight 记录与后续执行事实混写会造成矛盾。为解决该问题，本报告已重写为最终状态报告；早期 fail-closed 仅作为授权演变背景保留在 §2，不再作为当前执行状态。重写后的独立只读复核结果为 PASS：未发现过期 Gate 状态、未执行声明、raw 删除矛盾或行为改善夸大。

## 11. 删除与保留记录

final Probe 和派生产物完成后，已按保留规则删除本次受控原始副本：

- `D:\PD-Controlled\PRI-1328\T1-20261201T094040Z\`
- `D:\PD-Controlled\PRI-1328\expectation-review-cards\`
- `D:\PD-Controlled\PRI-1328\owner-review-simple.md`
- 临时审阅卡生成脚本

删除证据：

`D:\PD-Controlled\PRI-1328\deletion-evidence.json`

保留对象仅限：

- D6/D3/per-case authorization/expectations 元数据；
- probe reports、source groups、remediation queues；
- snapshot manifest/report/digests；
- derived probe-execution artifacts；
- redacted summary；
- deletion evidence。

原冻结归档 `D:\Code\principles\artifacts\pri-1245-prompt-v2-fidelity-backup\` 未修改、未删除。源 Workspace 未迁移、未修复、未回填。没有网络上传、外部模型/API 调用、MCP 传输、云同步写入或 Git 明文正文写入。

## 12. 可以得出与不能得出的结论

可以得出：

1. 指定全保真数据集存在，digest 可复算，样本集合精确为 S01–S16；
2. T1 snapshot 在其一致性窗口内完整且一致；
3. 被引用的两个 Blob 均存在且被复制；
4. initial 和 final Probe 均在 bound D6 authorization 下真实执行；
5. PIPELINE_REPLAY 的真实分布为 12 READY / 4 BLOCKED；
6. Owner 裁决后 EXPECTATION_LABELING 的真实分布为 2 READY / 14 BLOCKED；
7. S07/S14 是当前仅有的 expectation-labeling READY 样本；
8. S15/S09 的 later/research evidence 没有被 retroactive 地用于历史决策点；
9. S16 没有可辩护期望，未被伪造；
10. 数据质量限制主要来自 tool output preview-only、source gap、host attribution unresolved、environment snapshot unavailable。

不能得出：

1. 不能得出整体 admission 通过；overall 仍为 `BLOCKED`；
2. 不能得出 BEHAVIOR_BRANCH 可评估；
3. 不能得出环境缺失意味着行为没有发生；
4. 不能得出 PD 能改善 Agent 行为；
5. 不能得出原则长期有效性的因果证据；
6. 不能把 schema baseline mismatch 解释为已经修复；
7. 不能把 Owner override 解释为加密/云同步风险不存在。

## 13. Gate 结论与当前状态

| Gate | 最终状态 | 说明 |
|---|---|---|
| Gate 4 Blob-aware T1 | `PASS_WITH_LIMITATIONS` | snapshot 一致性/完整性通过；baseline/storage risk 由 Owner 接受 |
| Gate 5 Real Probe | `EXECUTED_WITH_REAL_RESULTS` | initial/final probe 均已执行；overall admission `BLOCKED` 是真实结果 |
| Gate 6 Expectation Review | `EVALUATED_WITH_LIMITATIONS / NOT_GREEN` | Owner 裁决与 final binding 完成；只有 S07/S14 READY |

Linear PRI-1328 当前为 `In Review`，未标 Done。PR #2861 已创建并更新为真实证据链报告；CI/merge-gate 是会随新提交变化的 PR 外部状态，必须以 PR 页面当前检查为准，本报告不把任何 pending/red 状态描述为 green。

## 14. 剩余风险与下一步

1. PR CI 结果与 Owner review 属于外部验收状态；只有 Owner 能决定是否合并/关闭工单。
2. schema baseline mismatch 仍存在；如需处置，必须走单独、明确批准的 Workspace 初始化/恢复流程。
3. tool output preview-only 是当前 expectation-labeling 的主要数据质量限制；如需提升可分析性，应研究合规的完整工具输出采集，而不是回填历史数据。
4. 后续行为研究需要 prospective capture 或可重建环境快照；历史样本不能支撑 behavior-branch 因果判断。

## 15. Error Experience / Task Risk Contract

Pass 1 `npm run error:context -- --paths <scripts/dev/pd-lab 等预期路径>` 曾触发 `EP-10 — HIGH`（path signal: `scripts/dev`）。本任务没有删除任何 Git-registered worktree、unknown residue 或用户未授权文件；删除对象仅为本次任务显式创建且授权要求清理的受控原始副本。

最终提交后按 `npm run error:context -- --base origin/main` 复核，路由命中为 EP-02、EP-05、EP-06、EP-08、EP-10、EP-12，均为 LOW lexical hits，无 HIGH；本 diff 只修改报告文档，不包含运行时代码、生成物、依赖、跨包契约、安装产物或清理逻辑。pre-push fast gate 多次 PASS，均确认 docs-only、无受影响 package。
