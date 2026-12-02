# PD Phase 1.5 — Evidence Infrastructure & Probe Trust Remediation

**文档类型：** 正式阶段 SPEC（Owner Review Draft）  
**版本：** v1.0  
**日期：** 2026-11-29  
**状态：** 待 Owner 批准；本文件本身不构成 D6 / D3 授权  
**适用范围：** Principles Disciple（PD）历史 Pain 数据审计、Lab Admission Probe、历史研究准入与前向证据采集

---

## 0. 执行摘要

Phase 1 已完成历史数据盘点，但最终状态为 `INCOMPLETE / BLOCKED_WITH_EVIDENCE`。当前已确认 106 条历史 Pain、32 个 Session 来源组；冻结的 16 条 Prompt V2 样本中，当前没有任何一条获得三条研究路径的真实 `READY` Probe 结论。

这不是简单的数据清洗问题。当前阻断来自四个层面：

1. **快照契约不完整**：冻结 T1 快照只有 `state.db` 与 `trajectory.db`，没有 `blob-manifest.json` 和 `blobs/`；Probe 在打开数据库之前以 `snapshot_blob_manifest_missing` 退出。
2. **授权与期望记录缺失**：本次审计 Purpose 没有对应 D6；16 条样本没有可用的 Owner authorization 和 expectation 记录。
3. **历史环境证据不存在**：`BEHAVIOR_BRANCH` 对当前历史快照的准入上界为 0；补 Blob 或授权不能重建当时的运行环境。
4. **Probe 可信度仍需整改**：报告指出多处潜在 false-PASS 面；在修复和负向测试完成前，不得把 Probe 的 `PASS` 或 READY 作为可信研究证据。

Phase 1.5 的目标不是提高 READY 数量，而是修复证据基础设施，使每个结论都能追溯到真实证据，并明确区分 `PASS`、`BLOCKED`、`NOT_EVALUATED`、`NOT_PROBED` 和 `INCOMPLETE`。

**核心原则：不伪造历史事实，不放宽实质准入门禁，不为提高 READY 率而修改证据。**

## 1. 背景与基线事实

### 1.1 已确认的历史数据基线

| 指标 | 当前结果 | 解释 |
|---|---:|---|
| 历史 Pain 记录 | 106 | 冻结于 2026-11-15T02:45Z |
| 独立 Session / 来源组 | 32 | 按同一 `session_id` 机械归组 |
| 多 Pain Session | 14 | 同一 Session 内的多个 Pain 不得作为独立来源重复计数 |
| 最大单 Session Pain 数 | 26 | 说明 Pain 数量明显高于来源多样性 |
| OpenClaw 来源 | 100 / 106（94.3%） | 其余 6 条 `host_kind` 为 NULL |
| 其他已识别宿主 | 0 | 当前样本不能证明跨宿主泛化 |
| 冻结研究样本 | 16 | S01–S16 |
| S01–S16 来源组 | 14 | S01/S08 共用 Session；S02/S04 共用 Session |
| S01–S16 当前真实 Probe READY | 0 | Probe 未成功覆盖真实数据，不是实际 Probe verdict |
| `PIPELINE_REPLAY` 静态上界 | 14 | S01/S08 因宿主归属无法解析而被挡住 |
| `EXPECTATION_LABELING` 静态上界 | 16 | 仅在授权及 Owner expectation 可建立的前提下 |
| `BEHAVIOR_BRANCH` 历史上界 | 0 | 历史环境快照缺失，路径注入 `ENVIRONMENT_UNAVAILABLE` |
| 完整性判定 `PROVEN_COMPLETE` | 0 | 当前 first-writer provenance 条件使该判定结构上不可达 |

| 无任何轨迹的 Pain | 30 / 106 | 6 条 host NULL + 25 条无诊断任务，交叠 1 条 |
| 文本长度为 0 的 Pain | 21 / 106 | llm_paralysis 19、tool_failure 1、user_empathy 1 |
| Stage-A-only Pain | 25 / 106 | 没有创建过 diagnosis task |
| 失败的诊断或阶段任务 | 10 / 106 | 当前报告归类为环境 / 超时类，不应直接解释为 Prompt 内容失败 |

16 条样本的结构链路另有分层：14 条有诊断、12 条到达 Router、8 条有 Scribe 产物；S01/S08 因 `owner_reported_no_host_trace` 在装配阶段短路，没有执行宿主轨迹查询。这里的“结构链路存在”不等于样本已经具备研究准入条件。

> 注意：上述“静态上界”不是 Probe 执行结果。Quality Summary 明确说明，Probe 未完成真实数据执行；这些 READY 数字仅用于描述阻塞方向和理论上界。

### 1.2 16 条冻结样本的分层

| 分类 | 数量 | 当前解释 |
|---|---:|---|
| A：可直接用于 Stage-A-only | 2 | S15/S16；不代表完整链路可用 |
| C：需要 Owner 决策 | 12 | 行存在于冻结快照，但完整使用受授权、期望记录等条件限制 |
| D：当前判定不可恢复 | 2 | S01/S08；装配器在 `owner_reported_no_host_trace` 时短路，当前没有宿主轨迹证据 |
| 合计 | 16 | 分类口径仅针对冻结的 16 条样本 |

另有 106 条全量 Inventory 层级的 1 条 SPEC 指名记录，经查询确认在生产 `trajectory.db` 中不存在。它与 16 条样本层级的 S01/S08 分类不是同一个统计口径，不得混为一谈。

### 1.3 当前 Probe 执行事实

已记录的执行尝试：

- 未传 `--dataset` 的调用以 usage failure 退出。
- 传入真实 T1 Snapshot 的调用返回 `snapshot_blob_manifest_missing`。
- 对应 Guard 在 `openTrajectoryReadonly` 之前触发；该次尝试没有读取数据库字节。
- 没有生成真实 Probe 报告。
- 当前提交数据集是脱敏副本；Quality Summary 将相关路径标记为 `NOT_EVALUATED`。

Remediation Queue 是由静态分析生成，不是 Probe 发出的真实报告。未来真实 Probe 成功运行后，应以真实报告重新生成队列，不得把当前静态队列冒充为 Probe 输出。

### 1.4 Source Groups Digest 限制

当前 `SOURCE_GROUPS` 文件中的 `datasetSha256` 对应提交仓库中的脱敏副本；文件明确说明该 digest 不验证全保真数据集。全保真数据集有不同 digest。

因此，授权后的全保真数据进入 Probe 前，必须基于**实际 Probe 输入数据**重新生成 Source Groups、Inventory 和 Remediation Queue，并核对 digest。不得直接复用脱敏副本的分组文件来证明全保真数据的来源分组正确。

## 2. 目标

Phase 1.5 必须实现以下结果：

1. Probe 的执行状态、证据完整性和研究准入结论可区分、可追溯。
2. 修复已识别的 false-PASS 风险，并完成代码审查与负向回归测试。
3. 快照契约明确区分 `FULL_FIDELITY` 和 `DB_ONLY`，缺少模式声明时 fail-closed。
4. D6 授权与 D3 快照治理分离，且每个授权均绑定明确 Purpose、Scope、期限和撤回机制。
5. 三条研究路径分别计算准入结果，不允许互相借用条件。
6. Expectation 记录有原始证据、时间关系、Owner 复核与可审计的来源类型。
7. S01/S08 的 `host_kind` 保持 NULL，除非同期证据能够证明真实归属。
8. 新写入路径增加精确 `turn_id` 关联；不对历史数据进行猜测性回填。
9. 未来采集支持跨宿主、跨 Workspace、跨 Owner 的纵向研究，但不虚构当前样本的代表性。

## 3. 非目标

Phase 1.5 **不负责**：

- 训练或微调模型。
- 将历史 Pain 批量改写为“完整样本”。
- 修改生产历史数据或覆盖原始快照。
- 将 `ENVIRONMENT_UNAVAILABLE` 改成可通过状态以提高历史准入率。
- 将 S01/S08 的 NULL 宿主归属推断为 OpenClaw。
- 将事后澄清伪装成触发时已经存在的 Owner 期望。
- 将 106 条 Pain 宣称为 106 个独立统计样本。
- 宣称 PD 已具备跨宿主、跨用户或跨任务的泛化能力。
- 将 D6 审计授权扩大解释为模型训练、外部共享或生产写入授权。

## 4. 规范性原则

本文中的关键字含义：

- **MUST / 必须**：验收硬要求。
- **MUST NOT / 禁止**：不得实施。
- **SHOULD / 应当**：除非有书面理由，否则必须遵守。
- **MAY / 可以**：可选能力。

### 4.1 证据优先

任何结论必须带有来源、时间、数据集 digest 和判定方法。静态推断、人工判断和真实运行结果必须分别标注。

### 4.2 未知不等于否定，也不等于可推断

`NULL`、`UNKNOWN`、`NOT_CAPTURED` 和 `NOT_FOUND` 必须保持不同语义。不得为了通过准入而补写未知值。

### 4.3 路径独立

`PIPELINE_REPLAY`、`EXPECTATION_LABELING`、`BEHAVIOR_BRANCH` 分别计算证据要求和准入状态。某路径 READY 不代表其他路径 READY。

### 4.4 生产只读

所有历史数据读取必须在明确授权范围内进行。Probe、审计、重采、重放和测试均不得修改生产数据库。任何需要写入的研究操作必须写入隔离副本。

## 5. 功能与架构要求

### R1 — Probe 结果可信度

1. `report.ok` 不得是恒定值或仅表示“报告文件已生成”。
2. 报告必须分别表达：
   - Probe 是否成功执行；
   - 报告是否成功生成；
   - 数据完整性检查结果；
   - 授权检查结果；
   - 脱敏检查结果；
   - 每条研究路径的准入结果；
   - 限制与未评估原因。
3. 建议保留兼容字段 `report.ok`，但其语义必须严格定义为：**本次请求的全部必需检查通过，且所有请求的研究路径均达到 READY**。只要存在 BLOCKED、NOT_EVALUATED、NOT_PROBED、FAIL 或必需证据缺失，`report.ok=false`。
4. “报告已生成”不得等价于“研究准入通过”。
5. Authorization 必须来自独立、受控的 Owner 决策记录；Probe 输入中的 `approved: true`、自声明 Owner 身份或调用者自填字段不能构成授权证明。
6. 脱敏检测必须覆盖实际输出 Schema 中所有可能携带敏感信息的字段，采用递归扫描与字段级规则；不得只检查固定的四个字段。
7. 必须在代码审查中枚举报告所称的全部 6 处 false-PASS 面。当前材料明确指出的至少包括：
   - `report.ok` 恒 true；
   - authorization 自证即可通过；
   - 脱敏检测只覆盖 4 个字段。

   其余未在当前证据材料中逐项列明的风险，必须由实施者对当前代码逐一定位、记录文件/行号、说明触发条件并增加测试；不得凭空补写为已确认事实。
8. 所有负向场景必须证明 Probe 会拒绝或明确降级，而不是输出 READY。

### R2 — 快照保真度契约

快照必须显式声明以下模式之一：

- `FULL_FIDELITY`
- `DB_ONLY`

缺少模式、模式值非法或声明与实际文件不一致时，必须 fail-closed。

#### 5.2.1 FULL_FIDELITY

必须具备：

- `state.db`
- `trajectory.db`
- `blob-manifest.json`
- `blobs/` 及其声明范围内的 Blob Payload
- 文件级与 Blob 级 SHA-256
- 快照生成时间与一致性窗口
- 来源、采集器版本、采集范围和保留策略
- `blob-manifest.json` 符合 `pd-lab-blob-manifest.v1`
- Manifest 的 `consistencyStatus` 为 `CONSISTENT_WITHIN_WINDOW`

任何缺失、Hash 不匹配、Manifest 与 Payload 不一致或一致性无法证明，都不得标记为 FULL_FIDELITY。

#### 5.2.2 DB_ONLY

必须具备：

- `state.db`
- `trajectory.db`
- 显式的 Blob 状态声明，例如 `NOT_CAPTURED`、原因和影响范围
- 快照时间、一致性说明和数据库 Hash

DB_ONLY 允许执行不依赖 Blob 的结构性审计。依赖 Turn Blob 的路径必须返回 `BLOCKED` 或 `NOT_EVALUATED`，并给出具体原因。不得把 DB_ONLY 自动升级成 FULL_FIDELITY。

#### 5.2.3 一致性要求

三个数据源必须来自同一受控快照边界。若当前实现不能证明同一时点或允许的一致性窗口，必须标记 `CONSISTENCY_UNPROVEN`，不得以“文件都存在”替代一致性证明。

### R3 — D6 与 D3 治理分离

- D6：决定谁可以在何种 Purpose、Scope、期限与限制下访问/使用全保真数据。
- D3：决定快照的采集频率、执行者、采集范围、存储位置和保留方式。

D6 不自动批准 D3；D3 不自动授予全保真数据使用权限。

本次 D6 Purpose 必须使用独立名称：

`phase1-historical-dataset-audit`

不得借用 `intent-engineering-onoff` 的 Purpose。

授权至少应包含：

- 决策 ID；
- Owner / 审批主体；
- Purpose；
- 样本范围；
- 允许的数据字段与关联 Blob；
- 允许操作（只读审计、Probe、必要的隔离副本分析）；
- 禁止操作（生产写入、训练、外传、无关数据浏览等）；
- 存储位置；
- 保留期限；
- 撤回方式与撤回后的处置；
- 生效和失效时间；
- 可验证的审批来源或受控审计记录。

若授权记录无法从独立可信来源验证，状态必须为 `AUTHORIZATION_UNVERIFIED`。

### R4 — 三条研究路径独立准入

#### PIPELINE_REPLAY

必须分别验证：

- 有效 D6 authorization；
- 样本与 Session 绑定；
- 宿主归属可由同期证据解析；
- Replay 所需的 Turn / Tool / Pipeline 证据齐备；
- 快照模式满足该样本实际依赖；
- 所有重放写入发生在隔离副本；
- 输入数据与执行产物 digest 可追溯。

S01/S08 在没有同期宿主证据前不得 READY。

#### EXPECTATION_LABELING

必须分别验证：

- 有效 D6 authorization；
- 原始 Turn 或等价同期证据可读取；
- Owner expectation 有明确文本或明确的“无法形成可辩护期望”结论；
- `basis`、`visibleAt`、`pain.created_at` 的时间关系可审计；
- Owner 已复核；
- 事后信息不会被当作触发时已知信息。

#### BEHAVIOR_BRANCH

历史样本必须具备决策时点的环境证据，包括但不限于仓库版本、配置、宿主/运行时版本及与行为分支相关的环境状态。具体字段以当前 Branch 实现的真实依赖为准。

当前历史样本没有环境快照，故历史 `BEHAVIOR_BRANCH` 上界为 0。Phase 1.5 不得通过删除或忽略 `ENVIRONMENT_UNAVAILABLE` 使历史样本 READY。

前向采集应为未来样本建立环境快照。

### R5 — Expectation Labeling 规则

第一批由 Owner 复核证据最强的 8 条样本。具体 Case ID 必须由实施者根据原始证据完整性排序后提交 Owner，不得预先臆造名单。

允许的 `basis`：

- `EXPLICIT_AT_TIME`：只有当原始证据证明该期望在 `pain.created_at` 之前已经可见时才能使用。
- `LATER_CLARIFICATION`：期望来自触发之后的澄清；必须保留其事后性质，不能作为触发时的已知期望。
- `RESEARCH_INFERENCE`：研究者根据证据作出的推断，必须明确标记为推断。

还必须允许 Owner 得出 `NO_DEFENSIBLE_EXPECTATION`（无可辩护期望）这一复核结果。它是合法结果，不得强迫每条 Pain 都生成一个 expectation 文本。

每条记录至少保留：

- `caseId` / 原始 Pain ID；
- expectation 内容（若存在）；
- `basis`（若存在）；
- 来源引用与原始 Turn ID；
- `visibleAt`；
- `painCreatedAt`；
- 时间先后关系；
- Owner 复核者与复核时间；
- 复核结果；
- 不确定性说明。

### R6 — S01/S08 来源归属

1. 当前 `host_kind=NULL` 必须保留。
2. 不得从同 Session 的其他 Pain、总体宿主分布或经验推断补值。
3. 仅允许在授权范围内检查同期、可验证的宿主证据。
4. 若证据不存在或无法证明，保留 `SOURCE_PROVENANCE_UNRESOLVED`；只有完成有记录的检索并确认无法恢复后，才可归档为 `UNRECOVERABLE`。
5. 不得修改冻结原始行；任何研究派生标注必须在独立 sidecar / derived dataset 中保存，并保留原值。

### R7 — Source Groups 与统计口径

- 同一 `session_id` 按现有机械规则归为同一来源组。
- 跨 Session 合并必须有可审计的人工作业依据；没有依据不得合并。
- 每份 Inventory、Source Groups、Remediation Queue 必须绑定同一个实际输入数据集 digest。
- Pain 数、Session 数、来源组数、Owner 数、Workspace 数、宿主数必须分别报告。
- 不得将 Pain 行数直接当作独立样本量。
- 对外结论必须披露当前单 Owner、单 Workspace、宿主高度集中这一限制。

### R8 — AB / 实验臂状态隔离

若研究目的是对历史状态进行 Replay 或对照：

- 实验臂必须从同一受控快照创建隔离副本；
- 必须记录初始 `state.db` digest、`trajectory.db` digest 和实验臂初始化过程；
- 不得使用空 `state.db` 却声称承接了历史 Runs；
- 不得让任何实验臂写入生产库或冻结原始快照。

若实验设计本意是从空状态开始，必须将其明确命名为 `CLEAN_START`，不得与历史状态 Replay 混称。

### R9 — 前向 Turn 关联

新写入路径必须为 Tool Call 持久化精确 `turn_id`，并关联到现有 canonical Turn identity。

- 新数据：写入时建立精确关联，并保证事务一致性或等价的可验证写入协议。
- 历史数据：没有真实关联证据的 `turn_id` 保持 NULL。
- 不得仅凭时间邻近为历史 Tool Call 回填 Turn ID。
- 需要兼容旧记录；历史 NULL 不得导致新写入继续缺失。
- 必须覆盖重试、并发、同一 Turn 多 Tool Call、跨 Turn 连续调用等测试。

### R10 — 前向环境证据

未来新样本应在可控、最小化的范围内采集：

- 宿主与运行时版本；
- Agent / Model / Tool 配置版本或不可逆摘要；
- 仓库 Commit / 工作区状态摘要；
- 关键功能开关；
- 研究路径依赖的运行环境元数据；
- 捕获时间、采集器版本、Hash 与一致性状态。

不得采集与研究目的无关的秘密、凭据或完整环境变量。敏感值应排除或脱敏，而不是先采集后依赖报告脱敏。

## 6. 状态模型与报告语义

以下状态必须区分：

| 状态 | 含义 |
|---|---|
| `PASS` | 所有必需检查和指定路径准入均通过 |
| `PASS_WITH_LIMITATIONS` | 指定范围内可执行，但存在已声明且不破坏该结论的限制；不得等价为完整通过 |
| `BLOCKED` | 已执行准入判定，存在明确阻断条件 |
| `NOT_EVALUATED` | 当前输入或授权边界不允许/不足以执行该项判定 |
| `NOT_PROBED` | 尚未对真实数据执行 Probe |
| `INCOMPLETE` | 证据或链路不完整，不能得出完整性结论 |
| `FAIL` | 实际检查发现违反契约、Hash 不一致、伪造授权或其他硬失败 |

报告必须分别表达：

- `executionStatus`
- `reportGenerated`
- `snapshotFidelity`
- `authorizationStatus`
- `redactionStatus`
- `integrityStatus`
- `pathResults.PIPELINE_REPLAY`
- `pathResults.EXPECTATION_LABELING`
- `pathResults.BEHAVIOR_BRANCH`
- `limitations`
- `evidenceRefs`
- `inputDatasetSha256`

`NOT_PROBED` 不得被改写成 `BLOCKED` 或 `READY`；静态上界不得被改写成 Probe verdict；报告文件成功生成不得被改写成研究准入成功。

## 7. 数据与产物管理

每次运行至少产出：

1. Snapshot Manifest；
2. Dataset Inventory；
3. Source Groups；
4. Probe Report；
5. Remediation Queue；
6. Quality Summary；
7. Hash Manifest；
8. Run Metadata（命令、工具版本、时间、输入 digest、授权记录引用、执行者）。

所有产物必须互相绑定同一个输入 digest。静态生成的产物必须标注 `provenance=STATIC_ANALYSIS`；真实 Probe 输出必须标注 `provenance=PROBE_EXECUTION`。

原始快照只读保存。任何规范化、脱敏、标注或实验写入都必须生成派生副本，并保留来源映射。

## 8. 安全与隐私边界

- 最小权限、最小样本范围、最小字段范围。
- 生产数据库只读。
- 不向外部服务上传原始 Turn Blob 或数据库。
- 不把授权记录、敏感值或秘密写入普通日志。
- 撤回授权后停止新的读取/分析，并按 Owner 决策执行隔离、删除或保留审计痕迹。
- 不得以“已经哈希”作为可任意传播数据的理由；Hash 只证明完整性，不替代访问控制。
- 任何导出必须有独立授权依据。

## 9. 阶段验收与 Gate

### Gate 0 — 变更安全

- 记录开始前 Git 状态与现有未提交变更。
- 不执行破坏性清理、reset、stash、覆盖快照或生产写入。
- 代码改动与数据操作可分别审查。

### Gate 1 — Probe Trust

- 所有已知 false-PASS 风险有定位、修复和负向测试。
- 报告状态由真实检查结果计算。
- 伪造/过期/错误 Purpose/超 Scope 授权全部拒绝。
- 脱敏扫描覆盖完整输出 Schema。
- 未执行、未评估、被阻断的路径不会显示 READY。
- 报告所称 6 处 false-PASS 面全部有逐项审计记录；未发现的项也需记录检索范围与结论。

### Gate 2 — Snapshot Contract

- FULL_FIDELITY 与 DB_ONLY 契约通过正向和负向测试。
- 缺失 Manifest 的 FULL_FIDELITY 必须拒绝。
- DB_ONLY 必须显式标注 Blob 未采集。
- Hash 不一致、Blob 缺失、Manifest 错配、一致性无法证明均不得通过 FULL_FIDELITY。
- DB_ONLY 下依赖 Blob 的路径不得 READY。

### Gate 3 — Governance

- D6 与 D3 记录独立。
- D6 Purpose 精确匹配 `phase1-historical-dataset-audit`。
- 授权范围、期限、存储、撤回和禁止操作明确。
- 未获批准前不读取全保真数据。
- D3 未批准前不启动新的 T1 采集。

### Gate 4 — Real Probe

- 在授权后的真实快照上执行。
- Probe 输入 digest 与所有派生产物一致。
- 真实报告明确给出三条路径的独立结果。
- 真实报告替代静态 Remediation Queue；旧静态产物保留为历史证据，不覆盖。

### Gate 5 — Expectation Review

- 首批 8 条样本由 Owner 复核。
- 每条有来源、时间关系、basis 或 `NO_DEFENSIBLE_EXPECTATION`。
- 不以 READY 数量作为验收目标。

### Gate 6 — Forward Capture

- 新 Tool Call 有精确 `turn_id`。
- 历史未知关联保持 NULL。
- 前向环境快照有最小化、脱敏、Hash 和一致性测试。
- 新采集不会影响现有生产业务路径。

## 10. 交付物

- `PD_PHASE_1_5_SPEC_v1.0.md`（本文）
- `PD_PHASE_1_5_TECHNICAL_IMPLEMENTATION_PLAN_v1.0.md`
- `PD_PHASE_1_5_OWNER_DECISION_REGISTER_v1.0.md`
- Probe 风险审计与修复报告
- Snapshot Contract Schema / 示例
- 负向测试报告
- 授权后的真实 Probe 报告及其全部派生产物
- Expectation Review 记录
- Forward Capture 设计与测试报告

## 11. 明确禁止的“修复”

以下行为一律视为违反本 SPEC：

- 将 `host_kind=NULL` 回填成 OpenClaw，仅因为 100/106 条记录来自 OpenClaw。
- 将 `LATER_CLARIFICATION` 改成 `EXPLICIT_AT_TIME`。
- 删除 `ENVIRONMENT_UNAVAILABLE` 以使历史 BEHAVIOR_BRANCH 通过。
- 用空 `state.db` 执行历史 Replay 并宣称历史状态已复现。
- 将静态 READY 上界写成真实 Probe 结果。
- 把 DB_ONLY 标记为 FULL_FIDELITY。
- 为了减少 BLOCKED 数量而降低授权、来源、环境或完整性门禁。
- 对冻结生产数据进行原地修复或回填。

## 12. 当前待 Owner 决策

具体决策字段、建议值、审批模板和顺序见配套文档：

`PD_PHASE_1_5_OWNER_DECISION_REGISTER_v1.0.md`

本 SPEC 只有在 Owner 对相应决策明确批准后，相关数据访问与采集工作才可启动。本文档的编写、评审或保存不代表任何授权已生效。

---

## 附录 A — 证据来源与使用边界

本 SPEC 的基线事实来自本轮 Phase 1 Owner Review Card 及以下机器可读产物：

- `QUALITY_SUMMARY`：`pd-phase1-quality-summary.v1`
- `REMEDIATION_QUEUE`：`pd-lab-remediation-queue.v1`
- `SOURCE_GROUPS`：`pd-lab-source-groups.v1`

其中：

- Quality Summary 明确标注本轮状态为 `INCOMPLETE / BLOCKED_WITH_EVIDENCE`，并说明 Probe 未成功运行真实数据。
- Remediation Queue 明确标注为静态生成，不是 Probe 发出的真实队列。
- Source Groups 明确标注当前 digest 对应脱敏副本，不验证全保真数据集。
- 所有静态上界、推断和 Owner 决策项必须继续保留其原始性质，不得升级为已验证事实。

## 附录 B — 关键术语

- **Pain**：PD 记录的用户/Agent 痛苦或行为偏差信号。
- **Session**：宿主侧会话边界；当前来源分组按 `session_id` 机械归组。
- **Source Group**：用于避免同 Session 多条 Pain 被误计为独立来源的分组单位。
- **D6**：全保真数据访问/使用授权。
- **D3**：快照采集治理决策。
- **Expectation**：在 Pain 触发决策点，Owner 对 Agent 行为的期望；必须区分当时已知与事后澄清。
- **Probe**：对数据集、快照、授权和研究路径进行准入判定的工具。
- **FULL_FIDELITY**：包含数据库与 Blob，并通过完整性/一致性验证的快照。
- **DB_ONLY**：明确声明未采集 Blob 的数据库快照。
