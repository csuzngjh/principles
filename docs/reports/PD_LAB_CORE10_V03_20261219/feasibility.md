# CORE-10 v0.3 · D3/D6 本机可行性调查

**2026-12-20 本地调查结论为 BLOCKED。** 三个已登记的宿主工作区共有 27 条 Pain。按现有必需条件，能同时满足三路准入的独立来源组上限为 **0**。距离建议的 6 组探索还缺至少 6 组。现有数据不能支持本批因果对照。不能据此判断十条原则是否有效。

## 范围与保留

本次 Owner 明确批准了本机限定调查。只做库内血缘、时间和环境事实的脱敏统计，禁止模型、外传原始材料、写入源库及正式研究。授权不含新增长期采集、真实 INTENT 注入、模型校准、人工盲评或正式运行。无 D2/D4/D5。无本批签发的研究用途审批文件，不用当前聊天伪造签发物或代填逐例判断。

以当前安装清单登记的三个工作区为界。只读打开两库，经 SQLite backup API 在当前用户独占的临时目录逐库取得一致副本。六次备份各自前后 data_version 未变。未冻结跨库共同事务或构建正式 blob 快照。分析完成后核实临时目录中仅有本次产生的数据库及 sidecar，已全部移除，保留汇总。未触碰真实工作区配置、已安装 runtime 或生产规则。

## 当前可复核的统计口径

| 宿主 | Pain 行 | 涉及会话 | 环境记录 | 环境七项事实可齐全的记录上限 |
|---|---:|---:|---:|---:|
| OpenClaw | 27 | 10 | 3848 | 0 |
| Codex | 0 | 0 | 0 | 0 |
| WorkBuddy | 0 | 0 | 245 | 0 |

- 对 pain_events 计数。27 个独立 canonical_pain_id、27 个不同 runtime_task_id，27 条可按任务键关联到 state.tasks。20 条来源为 user_correction，涉及 8 个会话。其余 7 条来源不作语义推断。任务键、会话、文本或 Pain 行均不能当作独立事件组。
- 按同一 session_id 且记录时间不晚于 Pain 创建时间的 EXISTS 口径，26 条有用户轮、26 条有助手轮、25 条有工具记录、19 条有环境记录。四者同时存在 19 条。各项交叠，不能累加。这里只证明有记录，不能证明轨迹完整、关联无歧义或符合当时期望。
- 直接对 27 条使用基线 7ff4b0174 的 admission-probe.mjs 内 analyzeEnvironmentEvidence 判定函数。仅在本机内存暴露原函数，使用原始 sessionId、hostKind、createdAt。6 条 legacy_unavailable，21 条 not_evaluated。两项互斥。19 条统计用截止前存在性，21 条用会话内存在性，二者分母定义不同。
- OpenClaw 的 3848 条环境行中 host_version、model_config_digest、repo_commit、workspace_state_digest 四列各有 0 个非空值。runtime_version、agent_config_digest、feature_flags_digest 各有 3848 个非空值。WorkBuddy 的 245 条也缺 repo_commit 和 workspace_state_digest。没有 Pain 的环境行不能跨宿主补证。
- 对有 Pain 的两库用 buildTablePolicy 做未知消费者保守检查，60 张表中 58 REJECT、2 EXCLUDE_AS_NON_CAUSAL。consumerMap 为空，结果是缺少消费者证明时的拒绝基线，不能解释为 58 张表在任何条件下都不可用。另以每条 Pain 的会话和创建时间作 t2 代理，使用 buildTimePointDatabase 逐库重建，state 27/27 和 trajectory 27/27 均 TIME_POINT_ISOLATION_IMPOSSIBLE。发现非空表无出生时间和截止后改写。未通过的副本没有进入学习链。

## 研究漏斗

| 层级 | 可报告结果 |
|---|---|
| 信号及任务 | 27 条信号，27 条任务匹配 |
| 轨迹线索 | 19 条同时具备四类记录，完整轨迹数未判 |
| 事件去重、期待标定、来源组 | 未完成盲审及跨会话语义分组，数量未知 |
| 环境可用 | 0/27，必要条件不成立 |
| 当前时点重建 | 两库共同通过 0/27 |
| 三路同时 READY、合格组、可入选组 | 上限均为 0。无正式资格报告，无入选，无研究结果 |

这是必要条件排除调查。未伪造 expectations、authorizations、source-groups 或 admission-report 来运行正式 lab:probe、九级 funnel、lab:qualify。PIPELINE_REPLAY 和 EXPECTATION_LABELING 的独立通过数仍未知。即使其余条件全部通过，BEHAVIOR_BRANCH 仍无法通过。历史 106 行、21 个保守候选与旧授权不纳入本次统计。

## 解除路径

1. 先核对环境采集生产者和宿主可得性。用合成事件验证七字段、原生 turn/tool 身份与同一事务、时点版本、可见性及完整 blob 可恢复。无仓库的任务不可虚构提交或用当前 HEAD 代替历史事实。
2. 仅在有合法不可变同期证据时申请历史补证。逐表形成消费者和不可达性证明，验证版本化父子关系、改写与删除，不能为通过率丢弃影响决策的状态。
3. 若需前向采集，先另批来源、窗口、留存、撤回、接收方、停止条件及去重规则。先验收首个自然事件是否可恢复，再持续纳入。累计达到冻结的独立来源组下限后重做 probe、funnel、资格与无发送复核。当前调查没有开启前向采集。
