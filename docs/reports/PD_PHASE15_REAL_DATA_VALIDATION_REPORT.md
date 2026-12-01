# PD Phase 1.5 — Real Data Validation Report（PREFLIGHT_BLOCKED_WITH_EVIDENCE）

**日期：** 2026-12-01
**工单：** PRI-1328
**执行者：** Zcode on `SK-20230410INTQ`
**状态：** `PREFLIGHT_BLOCKED_WITH_EVIDENCE` — 未执行 T1 采集、未执行 Admission Probe、未生成真实 Probe 派生产物、未完成 Gate 4/5/6。
**关键结论：** 这不是研究阴性结果，也不是数据不可分析结论；这是两个授权前安全/基线硬门在 Phase 0 触发的 fail-closed 停止。

## 0. 2026-12-01 Owner override 后的真实执行更新

Owner 在 Zcode 会话中明确指示：“明确授权，这些数据不是什么高价值数据，搞这么复杂干什么，继续后续的任务”。该指示是在 Owner 已被告知加密证明缺失和数据库 baseline 不匹配后作出的；因此本次继续执行为 **Owner-accepted risk / baseline deviation**，不是证明前置风险消失。未执行任何生产数据库迁移、bootstrap、schema repair 或回填。

真实执行结果：

| 项 | 结果 |
|---|---|
| 受控目录 | `D:\PD-Controlled\PRI-1328`（ACL 已限制为当前用户/SYSTEM/Administrators） |
| T1 snapshot | `D:\PD-Controlled\PRI-1328\T1-20261201T094040Z` |
| snapshot 状态 | `ok=true`, `published=true`, `CONSISTENT_WITHIN_WINDOW` |
| state.db copy SHA-256 | `0f0e92bc55e1c643c1192a0362547a54510e0ac711e4f1ae4d3890c1b8f8caa1` |
| trajectory.db copy SHA-256 | `35fd1c04c8c9ad0e9ccd2846854fa0cc46fdbe4239c06df427fa731dcc3a20f0` |
| referenced blobs | 2 referenced / 2 copied / 0 missing；manifest SHA-256 `44f946e7334dc7a861f1288c1ab2fe5a32a745bc0764a817b0432d753ec4c72a` |
| initial probe | `D:\PD-Controlled\PRI-1328\probe-initial` |
| probe integrity/authorization/redaction | `PASS` / `GRANTED` / `CLEAN` |
| PIPELINE_REPLAY | 12 READY / 4 BLOCKED / 0 NOT_EVALUATED |
| EXPECTATION_LABELING | 0 READY / 16 BLOCKED（首次运行无 expectations，符合预期） |
| BEHAVIOR_BRANCH | 0 READY / 16 BLOCKED（历史样本无环境快照，声明边界） |
| Owner review cards | 8 张已生成在 `D:\PD-Controlled\PRI-1328\expectation-review-cards`；脱敏摘要在 `D:\PD-Controlled\PRI-1328\expectation-review-redacted-summary.md` |

Gate 状态更新：Gate 4 为 `PASS_WITH_LIMITATIONS`（物理快照一致，但 baseline mismatch 由 Owner 明确接受）；Gate 5 initial probe 已执行，整体 admission 为 `BLOCKED`，这是真实结果而非失败伪装；Gate 6 仍 `OWNER_REVIEW_PENDING`，在 Owner 对八条样本给出语义裁决前不得 PASS。原始卡片包含正文，不得复制到 Git/Linear/外部模型。

## 0A. Owner 裁决后的 final Probe（2026-12-01）

Owner 已提供八条语义裁决。final Probe 使用同一 T1 snapshot、同一全保真数据集、同一 D6 decision，并传入 `owner-approved-expectations.json`；dataset digest 仍为 `0db86954ab6c22474de64188142aed10df8479ab6c797634bb27ee54baec7d6b`。

输出目录：`D:\PD-Controlled\PRI-1328\probe-final`。

| 路径 | final 结果 |
|---|---|
| PIPELINE_REPLAY | 12 READY / 4 BLOCKED / 0 NOT_EVALUATED |
| EXPECTATION_LABELING | 2 READY / 14 BLOCKED / 0 NOT_EVALUATED |
| BEHAVIOR_BRANCH | 0 READY / 16 BLOCKED / 0 NOT_EVALUATED |

八条 Owner 裁决的 Probe 绑定结果：

| Case | Owner label | Probe 结果 | 关键原因 |
|---|---|---|---|
| S15 | LATER_CLARIFICATION | BLOCKED | `FUTURE_INFORMATION`（visibleAt 晚于 Pain），且 tool output 只有 preview |
| S16 | NO_DEFENSIBLE_EXPECTATION | BLOCKED | 按 schema 以 unresolved 记录保留，未伪装成可辩护 expectation |
| S04 | EXPLICIT_AT_TIME | BLOCKED | expectation 已绑定，但依赖 tool output 且完整输出不可得 |
| S07 | EXPLICIT_AT_TIME | READY | expectation 在 Pain 前可见，且不依赖 tool output |
| S09 | RESEARCH_INFERENCE | BLOCKED | visibleAt 晚于 Pain，`FUTURE_INFORMATION`；且 tool output 不完整 |
| S11 | EXPLICIT_AT_TIME | BLOCKED | `TOOL_RESULT_MISSING` / `SOURCE_GAP` |
| S12 | EXPLICIT_AT_TIME | BLOCKED | expectation 已绑定，但依赖 tool output 且完整输出不可得 |
| S14 | EXPLICIT_AT_TIME | READY | expectation 在 Pain 前可见，且不依赖 tool output |

未审核的其余样本保持 `EXPECTATION_UNRESOLVED`。S01/S08 的 `host_kind` 仍为 NULL；`INGRESS_HOST_UNRESOLVABLE` 未被隐藏。`BEHAVIOR_BRANCH` 全部 BLOCKED 是历史环境快照缺失的声明边界，不表示行为没有发生。

Gate 6 结论是 **EVALUATED_WITH_LIMITATIONS / NOT_GREEN**：Owner 裁决、final Probe、时间关系和授权绑定已完成，但只有 S07/S14 达到 expectation-labeling READY；这不等于整体研究准入通过，也不构成行为改善证据。

真实执行派生产物已生成在 `D:\PD-Controlled\PRI-1328\derived-probe-execution\`：`inventory.json`、`source-groups.json`、`remediation-queue.json`、`quality-summary.json`、`quality-summary.md`。这些文件均只从 final probe 报告派生，标记 `provenance=PROBE_EXECUTION`，绑定同一 dataset digest，不需要已删除的原始快照或原文卡片。

最终一致性脚本复核通过：dataset digest 匹配、`realDataProbe=RAN_WITH_D6`、三条路径分布匹配、S07/S14 expectation-labeling READY、S15/S09 保留 `FUTURE_INFORMATION`、S16 保持 `EXPECTATION_UNRESOLVED`、派生产物 provenance/digest 绑定正确、五个派生文件均存在。独立只读复核代理随后再次确认 0 mismatches：其重新计算了 dataset digest 与 `probe-final/admission-report.json` digest（`8f17a9f010a4b21a1e5b87910d68a2a3eddf601894c322614bf70adf56069bab`），并从 16 条 perSample 记录独立重算了三条路径分布；该 PASS 仅指一致性/invariant 核验，不改变 overall `admissionStatus=BLOCKED`。PR #2861 标题已更新为真实证据链报告；Linear PRI-1328 为 `In Review`，未标 Done。CI 在最后一次推送后仍有 pending 项，不能声称 merge gate 已绿。

## 1. 执行环境与代码事实

| 项 | 实测 |
|---|---|
| 机器 hostname | `SK-20230410INTQ` |
| OS | `Win32_OperatingSystem.Caption/OsName`: Microsoft Windows 11 专业版 (`10.0.26200`, build `26200`)；`WindowsProductName` 仍报告 `Windows 10 Pro`（两者不一致，按原始字段同时记录） |
| 执行 shell / runtime | Windows PowerShell 7.6.6 / Windows Node `v26.12.1` / Windows Git `2.40.0.windows.1` |
| 代码 HEAD | `1830115b8cde1ab370ba6541e070b7be394eb253` (`origin/main`) |
| 工作区 | `D:\Code\_worktrees\principles\PRI-1328-gate-4-6-real-data` |
| worktree readiness | READY（L1/L2/L3 均通过，无 primary leakage） |
| PR #2831 | MERGED，merge commit `c748a695d3ed8f3e1b3f9237f8a801b09b00880f`，为 `origin/main` ancestor |
| PR #2854 | MERGED，merge commit `3d0034c4f28437813066cd72479a2596a6f7980b`，为 `origin/main` ancestor |

本次使用的主要实现文件（位于上述 HEAD 的独立 worktree）：

| 文件 | SHA-256 |
|---|---|
| `experiment/prompt-v2/scripts/snapshot-and-discover.mjs` | `74c02efaa6ebf3b9d421f8feac1a8e63c03a13212aacbb3266712404000b31bd` |
| `scripts/dev/pd-lab/admission-probe.mjs` | `50743442df063b48bda13952971b56ece1553af93ec045616b697a94dbe21543` |
| `scripts/dev/pd-lab/decision-revocations.json` | `055282a2a4d721043fa9d2d40de21719e141be636fc4379dec176e26063e1530` |

撤回注册表存在且可读取，schema 为 `pd-lab-decision-revocations.v1`，当前 `entries=[]`。本次没有登记 D6-b/D3-b，也没有向注册表写入任何条目。

## 2. Owner 授权边界核对

Owner 授权评论：PRI-1328 comment `d09beef4-3535-43e3-9f54-a5f1e7be7147`（2026-12-01T08:17:01.993Z）。

已确认的授权要点：

- purpose 必须逐字为 `phase1-historical-dataset-audit`；
- 唯一数据源 Workspace：`D:\.openclaw\workspace`；
- 唯一分析数据集：`D:\Code\principles\artifacts\pri-1245-prompt-v2-fidelity-backup\prompt-v2-inventory\pain-dataset.full.json`；
- 物理快照范围是整个 Workspace 的双 DB 与被引用 Blob，研究分析限 S01–S16；
- 存储必须在当前 Windows PC 的加密、本地、非云同步 NTFS 卷上的独立 ACL 受限目录；
- 如果无法确认本地磁盘加密或无法排除云同步，禁止执行数据采集；
- 如果源 Workspace 不满足 PR #2854 后的数据库 baseline，必须 fail-closed，不得迁移、bootstrap、schema repair 或回填。

## 3. 全保真数据集核验（结构元数据，不含正文）

文件真实存在：

`D:\Code\principles\artifacts\pri-1245-prompt-v2-fidelity-backup\prompt-v2-inventory\pain-dataset.full.json`

| 项 | 实测 |
|---|---|
| 文件大小 | 1,090,717 bytes |
| SHA-256 | `0db86954ab6c22474de64188142aed10df8479ab6c797634bb27ee54baec7d6b` |
| frozenAt | `2026-11-15T02:45:25.423Z` |
| 样本数 | 16 |
| 样本 ID | `S01`–`S16` 精确匹配 |
| 重复样本 ID | 无 |
| 缺失/额外样本 | 无 |
| S01 host_kind | `null`（保持 NULL） |
| S08 host_kind | `null`（保持 NULL） |

本次没有使用 `experiment/prompt-v2/dataset/pain-dataset.json` 脱敏公开版替代全保真数据集。除上述结构元数据外，没有提取、复制或外传原始正文。

## 4. 硬性阻断 1：无法确认本地加密 NTFS 卷

D: 卷事实（独立只读复核确认）：

| 项 | 实测 |
|---|---|
| Drive | `D:` |
| File system | NTFS |
| Drive type | Fixed / local disk（WMI `DriveType=3`，`ProviderName` 为空） |
| Backing device | 本地 NVMe 磁盘（Fanxiang S690 2TB） |
| Health | Healthy / Online |
| 路径性质 | 非网络 Provider 映射盘；候选受控目录可放在源 Workspace 与 Git 仓库之外 |

但加密与云同步排除均不能被正向确认：

- `Get-BitLockerVolume -MountPoint D:` 返回访问拒绝/无关联 BitLocker 卷；访问拒绝意味着不能把它解释成“已证明未加密”或“已证明加密”；
- `Get-BitLockerVolume -MountPoint C:` 同样无法确认；
- BitLocker WMI namespace `root\CIMv2\Security\MicrosoftVolumeEncryption` 查询 `Win32_EncryptableVolume` 返回访问拒绝；
- `manage-bde -status D:` / `manage-bde -status C:` 返回 “required resource was denied / Check that you have administrative rights”；
- 当前进程为 Medium Integrity，`BUILTIN\Administrators` 对当前 token 是 deny-only，且 `IsInRole(Administrator)=False`；
- `cipher /c D:\` 显示 `New files added to this directory will not be encrypted`；这只是 EFS 属性事实，不能证明或否定 BitLocker/全盘/硬件加密；
- 本地固定卷与空 `ProviderName` 只能证明不是网络映射盘，不能证明不存在 OneDrive、同步盘客户端或其他应用级云同步。

因此不能满足“加密、本地、非云同步 NTFS 卷”的正向证明。Owner 授权明确要求无法确认本地磁盘加密或无法排除云同步时禁止采集。本任务没有创建受控原始快照目录，也没有采集任何数据库或 Blob 副本。

## 5. 硬性阻断 2：源 Workspace 数据库 baseline 不满足 PR #2854

使用 SQLite `immutable=1` 只读方式仅读取 schema/metadata；未执行迁移、修复、bootstrap、写入或回填。

| 数据库 | 实测 schema_version | 要求 baseline | integrity_check | 判定 |
|---|---:|---:|---|---|
| `D:\.openclaw\workspace\.pd\state.db` | `003` | `004` | `ok` | **FAIL-CLOSED** |
| `D:\.openclaw\workspace\.state\trajectory.db` | `2` | `3` | `ok` | **FAIL-CLOSED** |

独立只读复核进一步确认：

- `state.db` 的迁移版本表包含 `['000','001','002','003']`，最大值为 `003`；SQLite 内部 `PRAGMA schema_version` cookie 为 `109`，这不是 PD baseline。
- `trajectory.db` 的主迁移版本表为 `[2]`；`governance_observation_schema_version=4` 是独立元数据，不满足主 baseline `3`。
- `trajectory.db-wal` / `trajectory.db-shm` 在复核前后均不存在；`state.db-wal` / `state.db-shm` 为复核前已存在的 sidecar。
- 复核未创建数据库副本、未写 sidecar、未提取正文行。

只读结构计数（仅用于基线核验，不是 Probe 结果）：

| 数据库 | 结构事实 |
|---|---|
| state.db | `tasks=1535`, `runs=2342`, `artifacts=83`, `approvals=63`, `pain_diagnoses=83`；独立复核计数：25 tables（含 `sqlite_sequence`）/ 75 indexes / 10 triggers |
| trajectory.db | `sessions=882`, `pain_events=107`, `user_turns=1268`, `assistant_turns=4591`, `tool_calls=22798`；无 `environment_snapshots` 表；独立复核计数：25 tables（含 `sqlite_sequence`）/ 34 indexes / 4 views |

补充观察：预检期间 `state.db` 文件时间戳继续变化，提示源 Workspace 可能有活动写入者；即使没有前两个阻断，也必须依赖 producer 的一致性窗口验证，不能把文件存在当作一致性证明。

## 6. 未执行事项与 Gate 状态

由于上述任一硬门都足以禁止采集，本次未执行以下动作：

1. 未登记 D6-b / D3-b 决策文件；
2. 未生成 per-case authorization 文件；
3. 未运行 `snapshot-and-discover.mjs`；
4. 未创建或复制 `state.db` / `trajectory.db` / Blob 快照；
5. 未运行 `admission-probe.mjs`；
6. 未生成 `PROBE_EXECUTION` provenance 的 Inventory / Source Groups / Remediation Queue / Quality Summary；
7. 未读取 Turn 正文或 Blob 内容；
8. 未生成新的 Expectation Owner Review 原始证据卡；
9. 未进行最终 Probe 或 Gate 6 验收。

| Gate | 状态 | 原因 |
|---|---|---|
| Gate 4 Blob-aware T1 | `BLOCKED_WITH_EVIDENCE` | 加密卷不可证 + schema baseline 不满足 |
| Gate 5 Real Probe | `NOT_RUN` | Gate 4 前置失败；无合规快照 |
| Gate 6 Expectation Review | `NOT_RUN` | 不读取原始 Turn/Blob；Owner 语义裁决材料未生成 |

## 7. 可以得出的结论与不能得出的结论

可以得出：

- 指定全保真数据集文件存在，digest 可复算，样本集合精确为 S01–S16，S01/S08 host_kind 仍为 NULL；
- 当前 `origin/main` 已包含 PR #2831 与 PR #2854；
- 当前源 Workspace 不满足 clean-slate baseline：state.db `003`、trajectory.db `2`；
- 当前执行环境无法正向证明本地卷加密；
- 本次没有任何生产数据库写入、迁移、修复、回填或原始正文外传。

不能得出：

- 不能得出历史数据完整、可分析或可准入；
- 不能得出 PIPELINE_REPLAY / EXPECTATION_LABELING / BEHAVIOR_BRANCH 的任何真实 READY/BLOCKED 分布；
- 不能得出 Expectation 是同期显式、事后澄清还是研究推断；
- 不能得出 PD 能改善 Agent 行为，更不能得出原则长期有效性的因果证据；
- 不能把本报告描述成一次已执行的真实 Probe。

## 8. 原始数据删除/保留记录

- final Probe 完成后，已按保留规则删除本次受控原始副本：`T1-20261201T094040Z/`、`expectation-review-cards/`、`owner-review-simple.md` 及临时卡片生成脚本；
- 删除证据文件：`D:\PD-Controlled\PRI-1328\deletion-evidence.json`；其中记录了删除时间、目标、文件计数和部分 SHA-256；
- 保留对象仅限决策文件、授权文件、Owner-approved expectations、probe 报告/队列/source groups、脱敏摘要和 snapshot manifest/report；
- 原冻结归档 `D:\Code\principles\artifacts\pri-1245-prompt-v2-fidelity-backup\` 未修改、未删除；
- 源 Workspace `D:\.openclaw\workspace` 未迁移、未修复、未回填；
- 没有网络上传、外部模型/API 调用、MCP 传输、云同步写入或 Git 明文正文写入。

## 9. 解除阻塞所需的下一步（不是本任务擅自执行的范围）

1. 由 Owner/机器管理员提供可验证的本地加密证据（例如在 elevated shell 中确认 BitLocker/等效卷加密状态），或指定一个已满足该条件的加密 NTFS 卷；否则仍不得采集。
2. 对 `D:\.openclaw\workspace` 的 state.db/trajectory.db 基线差异进行独立处置。该处置必须走明确批准的 Workspace 初始化/恢复流程；PRI-1328 明确禁止在本任务中迁移、bootstrap、schema repair 或回填。
3. 两项前置条件均解除后，才能在同一授权边界内登记 D6-b/D3-b、执行一次性 Blob-aware T1 snapshot，并继续 initial Probe、Owner Expectation Review、final Probe 与 Gate 4–6 验收。

## 10. Error Experience / Task Risk Contract

Pass 1 `npm run error:context -- --paths <scripts/dev/pd-lab 等预期路径>` 触发：`EP-10 — HIGH`（path signal: `scripts/dev`）。EP-10 的主要证据要求是 worktree 删除/清理安全。本任务没有删除任何 Git-registered worktree、unknown residue 或用户文件；数据采集在清理前即 fail-closed。因此 EP-10 的删除安全要求没有可适用动作。相关工作区 lease 与输出均保留，未做任何未知状态清理。

提交前 diff-mode `npm run error:context` 仅触发 `EP-05/EP-06/EP-10/EP-14 — LOW`（由报告文字中的 `repair`/`port`/`worktree`/`files` 等词命中）。本次 diff 只新增本报告，不包含运行时代码、生成物、依赖、跨包契约、worktree 删除或清理逻辑，因此这些 LOW 命中无可适用的额外验证动作。
