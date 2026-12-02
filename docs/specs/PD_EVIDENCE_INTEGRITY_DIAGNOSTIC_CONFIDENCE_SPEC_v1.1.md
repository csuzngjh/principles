# PD Evidence Integrity & Diagnostic Confidence Hardening

**文档类型：** Product / Architecture Specification  
**版本：** v1.1  
**日期：** 2026-11-29  
**状态：** Owner Review Baseline；实施前必须完成最新源码与接口核验  
**依据：** `PD_DIAGNOSTIC_INPUT_QUALITY_AUDIT.md`，RUN
`20261129-e2e-loop-recovery`

------------------------------------------------------------------------

## 0. 本版本的核心调整

v1.1 保留 v1.0 的方向，但修正了四个会影响实施正确性的缺口：

1.  将“证据充分性”从计数要求改为**按所支持的主张类型评估证据**，不设置无依据的固定
    evidence 数量门槛。
2.  明确区分 Owner 的主观体验报告、Owner
    对客观行为的陈述、可核验的原始行为证据和提交授权。
3.  保留现有 `confidence` 与 `0.5`
    门槛，不在未核验所有消费者前将其直接映射为新的置信度字段。
4.  明确 OpenClaw Session Identity 必须来自可信宿主/服务端上下文；不假定
    CLI 能直接访问插件数据库；不要求访问生产环境来证明“生产零触碰”。

本 SPEC 不要求重建 PD 的 Pain、Trajectory、Evidence、Task、Worker 或
Admission 子系统。

## 1. 执行摘要

本 SPEC 解决 PD 在 Pain 接入、上下文组装、证据评价、诊断置信度和
Candidate Admission 中的可信度问题。

### 1.1 审计基线（审计报告实际确认的事实）

审计对象：

- Pain：`mcp_1795925183646_9a3aebb6`
- Parent Task：`diagnosis_mcp_1795925183646_9a3aebb6`
- 审计性质：只读隔离 workspace
  快照；未修改生产代码、数据库、配置或候选状态。
- 审计源码 worktree HEAD：`afce03d35`。这只是审计时源码版本，不代表当前
  main。
- 原始 Pain：明确标记为 `SYNTHETIC ACCEPTANCE FIXTURE`。
- Pain `evidence=[]`。
- `correlation.status=unbound`；插件当时已解析
  `verifiedHostSession.status=verified`，但 MCP 提交回执显示
  `host_session_claim_empty`。
- Owner 夹具消息已存在插件 trajectory DB，但 CLI/Worker
  诊断路径的治理读取器只允许 `codex`、`workbuddy`，没有读到 OpenClaw
  turns。
- Stage A RootCause confidence：`0.20`。
- Stage B Distiller confidence：`0.45`，其依据是机制论证；Stage B
  保留了证据不足和替代解释。
- Stage C Router confidence：`0.45`，按 EP-07 契约继承 Stage B。
- Admission
  输入：`inputEvidenceCount=0`、`evidenceCount=2`、`ownerStatementPresent=false`、provenance=`agent_reported_owner_approved`。
- Admission 因 `0.45 < 0.5` 拒绝；`evidence_array_empty` 因短路未评估。
- Stage A/B 的原始模型输入未逐字持久化；其输入只能依据组装源码、Pain
  持久化数据和模型输出说明复原。Stage C 输入有持久化记录。
- 两个 Candidate 仍 pending；没有批准或激活。

### 1.2 审计结论

本次 0.45 的直接形成过程：

1.  Stage A 在原始 `evidence=[]` 的条件下，按当时 prompt 契约输出 `0.20`
    和 `Insufficient evidence`。
2.  Stage B 在没有新增行为证据的情况下，基于机制论证将自身 confidence
    评为 `0.45`。
3.  Stage C 按契约继承 `0.45`。
4.  Admission 按现有 `0.5` 门槛拒绝。

主决定因素是输入缺乏可验证的行为工件；OpenClaw session binding 和
trajectory reader
是真实的数据可达性缺口，但审计反事实证明，单独修复这两项不会使本次
synthetic Pain 变成有行为证据的真实事件。

## 2. 产品目标

### 2.1 必须达到

1.  PD
    能区分真实用户体验报告、客观行为陈述、可核验行为工件、提交授权、模型推断和合成测试数据。
2.  PD 能说明每项证据支持的是哪一个具体主张，而不是只统计数组长度。
3.  Task ID、Run ID、Candidate ID 等 lineage
    元数据不能单独满足行为证据要求。
4.  Owner 提交授权不等于 Owner 事实陈述。
5.  Owner
    的第一人称体验陈述可以作为真实体验报告的有效来源，但不能自动证明外部客观行为或技术根因。
6.  OpenClaw MCP Pain 提交能够安全关联可信宿主会话；不能验证时明确保持
    unbound。
7.  CLI/Service Host 能通过受控现有接口读取授权的 OpenClaw
    trajectory；不假定可直接跨进程访问插件数据库。
8.  Consent、Workspace、Host 和 Session 边界 fail-closed。
9.  Stage A/B/C 的输入来源、组装状态、prompt/model
    版本、输出和哈希可审计；不得声称未持久化的输入可逐字重放。
10. 区分事实/根因证据把握、原则质量把握和迁移能力判断。
11. 保留现有 `0.5` 门槛和旧 `confidence`
    行为，直到完成源码消费者盘点与兼容方案验证。
12. 证据不足时可以正确地保留 Pain、提出假设、defer 或拒绝 Candidate
    准入；不以强制产出 Principle 为目标。
13. Synthetic fixture 只能验证测试机制，不得被改标为真实 Pain
    或进入生产激活流程。

### 2.2 非目标

本 SPEC 不要求：

- 建立第二套 Evidence Registry、Trajectory DB、Pain API 或 Admission
  Gate；
- 为所有证据类型新建数据库表或字段；
- 设定“至少 2 条/3 条 evidence”这样的全局固定数量规则；
- 将 Owner 的主观报告一律降级为无效材料；
- 将 Owner 陈述自动等同于独立验证的客观事实；
- 强制 Stage B confidence 不得高于 Stage A confidence；
- 将模型 confidence 宣称为统计校准概率；
- 自动批准 Candidate 或激活生产 RuleCode；
- 重新生成或篡改本次两个 Candidate；
- 访问生产数据库、生产配置或生产调度器来证明本轮没有触碰生产；
- 为本地宿主/CLI
  改动强行增加公网验收；只有被修改链路本身依赖远程公网服务时才需要相应网络验收。

## 3. 核心概念：主张与证据必须对应

### 3.1 证据分类（逻辑分类，不预设数据库枚举）

优先映射到现有类型；下列名称是产品语义，不代表当前源码中已经存在同名
enum。

| 逻辑类别       | 含义                                           | 可以支持什么                                            |
|----------------|------------------------------------------------|---------------------------------------------------------|
| 原始行为工件   | 实际输出、文件、工具结果、日志、可验证执行产物 | 在来源和关联可信时支持具体行为事件                      |
| 宿主上下文     | 经授权采集的用户/助手轮次、工具调用与回执      | 还原交互过程；若直接包含相关输入/输出，可支持该交互事件 |
| Owner 陈述     | Owner 对自身体验或所观察事件的明确陈述         | 证明 Owner 作出了该体验/观察报告；不能自动等同独立验证  |
| 授权与治理记录 | 提交授权、Consent、审批、撤回、Review 决定     | 证明授权或治理行为，不证明被描述的业务事实              |
| 模型推断       | RootCause、Distiller、Router 的解释和建议      | 形成假设、分析和候选，不得自证原始事实                  |
| 合成数据       | 明确用于测试的夹具、模拟轮次、合成工件         | 只支持测试环境中的机制验证                              |

Task ID、Run ID、Candidate ID、Artifact ID、模型调用 ID
等属于**来源标识/血缘元数据**，不是独立证据类别。外部来源按其实际内容归入原始工件、宿主上下文或
Owner 陈述等类别。

### 3.2 Owner 陈述的准确语义

必须区分三种不同记录：

1.  **Owner 体验报告**：例如“我在使用 Agent 时反复需要纠正它”。它是
    Owner 主观体验的有效记录。
2.  **Owner 对客观行为的报告**：例如“Agent
    在某次运行中覆盖了文件”。它证明 Owner
    作出了这一报告；在没有原始工件时，应标记为
    reported/unverified，而不能称为 independently verified。
3.  **Owner 提交授权**：例如“允许代理把这个问题提交给
    PD”。它只授权提交/处理，不证明体验或行为事实。

`agent_reported_owner_approved` 不得自动映射为 Owner
statement，也不得单独豁免客观行为证据要求。

Owner
明确提供的第一人称陈述，可以满足“存在真实体验报告”的来源要求；它不能单独证明底层技术根因，也不能被包装成原始执行工件。

### 3.3 证据来源与血缘分离

- Task/Run ID 可用于确认某项诊断任务或运行存在。
- Task/Run ID 不证明被描述的 Agent 行为发生。
- 模型输出 evidence item
  只有在引用能解析到可信来源、来源类别与待支持主张相匹配时，才可作为该主张的支持材料。
- 数组非空不等于证据充分。
- 同一事件的多个引用、同一文件的多个片段、同一轨迹的重复导出，不得被误认为多个独立事件。
- 不可解析、跨 Workspace、已撤回、hash 不匹配或 Consent
  不允许的来源，不得作为当前有效证据。

## 4. 证据充分性：按主张类型评估，不按数量一刀切

### 4.1 五种主张层级

| 主张层级 | 要回答的问题                       | 可接受的支持方式                                                                         | 不足时的正确表达                                          |
|----------|------------------------------------|------------------------------------------------------------------------------------------|-----------------------------------------------------------|
| 体验报告 | Owner/用户是否真实报告了某种体验？ | 可归属的第一人称 Owner 陈述或经授权的宿主原始轮次                                        | 无法确认报告来源                                          |
| 行为事件 | 某次具体行为是否发生？             | 直接包含该行为的宿主记录、工具回执、原始输出/工件，或明确标记为 Owner 报告但尚未独立验证 | “有人报告发生”，而非“已验证发生”                          |
| 根因解释 | 为什么发生？                       | 与事件直接相关的材料，并能比较主要解释和替代解释                                         | 根因假设、多个未决解释                                    |
| 重复模式 | 是否反复发生？                     | 可区分且相互独立的事件；排除同一事件的重复记录                                           | 单次事件/待验证模式                                       |
| 通用原则 | 能否跨场景泛化？                   | 机制论证与证据覆盖范围相符；若声称经验泛化，需有独立场景支持                             | provisional principle / hypothesis / narrow scope / defer |

### 4.2 最小充分性规则

不设全局固定 evidence 数量。按主张层级采用以下规则：

**A. 体验报告**

- 必须有可归属的用户/Owner 第一人称陈述，或可信宿主上下文中的直接陈述。
- 可将其记录为真实体验报告。
- 不得仅凭体验报告推断技术根因已被证实。

**B. 单次行为事件**

- 若声称“已验证发生”，至少需要一个可解析且与该事件直接相关的原始来源，例如实际输出、工具结果、文件工件或直接记录该交互的可信宿主轮次。
- 若只有 Owner 对事件的陈述，可以保留为“Owner
  报告的事件”，但必须标记为尚未独立验证。
- 单个高质量原始工件可以支持单次事件，不要求机械地凑两条证据。

**C. 根因判断**

- 必须说明证据支持了因果链的哪一部分。
- 必须列出重要替代解释；如果现有材料不能区分，保留
  ambiguity，不得将一种解释写成已证实根因。
- “机制上合理”不能替代“本次事件中确实如此”。

**D. 重复模式**

- 必须能识别多个不同事件，并检查其独立性。
- 同一事件的多个引用、重试、run 或派生摘要不能计为多个独立事件。
- 不设全局固定事件数；是否足以支持模式取决于事件独立性、来源质量和主张范围。
- 样本不足时标记为初步模式或待验证。

**E. 通用 Principle**

- 单次事件可以启发机制性原则假设，但不能单独证明其跨场景经验有效性。
- Principle 的机制质量与经验泛化必须分开陈述。
- 只有机制论证时，应明确标记为“机制假设/尚未经验验证”，并收窄 scope。
- Rule 可以作为特定场景的待验证操作建议，但不能因为 Rule 与 Principle
  配对就自动证明 Principle 已得到经验支持。
- Router 必须保留 `defer` 出口；不得为满足候选数量而强制生成 Principle。

### 4.3 Evidence Assessment 的输出语义

系统必须能表达以下逻辑状态；这些是语义要求，实施时优先复用现有状态，不得未经消费者核查就新增持久化
enum：

- `supported`：当前来源足以支持所声明的主张范围；
- `reported_only`：有可归属报告，但缺乏独立行为验证；
- `insufficient`：现有材料不足以支持该主张；
- `conflicted`：来源之间存在未解决冲突；
- `unavailable`：来源存在性/访问状态无法确认；
- `synthetic_only`：只有合成材料，限测试用途。

每个评估还必须记录：被评估的主张、引用来源、来源类别、来源与主张的关联理由、独立性/重复关系、缺失项和不确定性。

不得把这些逻辑状态误认为当前数据库已经存在的字段或枚举。

## 5. Admission Gate 需求

### 5.1 保留旧门槛与旧字段语义

1.  保留现有 `0.5` 门槛。
2.  在完成源码和全部消费者盘点前，保留旧 `confidence` 字段、当前 Stage C
    继承行为和现有阈值语义。
3.  不得直接宣称旧 `confidence` 等于
    `principleQualityConfidence`，除非通过
    prompt、schema、runner、所有消费者和历史兼容审查证明映射成立。
4.  不得批量重新解释历史 confidence。
5.  不得以降低门槛或删除检查来提高 Candidate 通过率。

### 5.2 增加独立证据判断

Admission 至少独立判断：

1.  来源/lineage 是否可解析；
2.  Workspace、Host、Session 和 Consent 是否允许；
3.  证据是否支持当前 Candidate 所声称的主张类型和范围；
4.  Owner 陈述是否被准确标注；
5.  提交授权是否被错误当作事实证据；
6.  是否为 synthetic-only；
7.  旧 confidence 门槛是否满足；
8.  Candidate 类型与 scope 是否合理；
9.  是否应 defer 或要求补证。

`evidenceCount` 不得单独代表真实行为证据充分性。

### 5.3 豁免与 Owner 陈述

- `agent_reported_owner_approved` 只能证明授权提交。
- 若 Owner 亲自陈述体验，应有可追溯的 Owner statement 来源。
- Owner 体验报告可支持体验层级
  Pain；不能因此豁免客观行为验证、根因证明或 Principle 泛化要求。
- 对 synthetic fixture，必须保留 test-only 属性，不能进入真实 Candidate
  准入或生产激活路径。

### 5.4 检查结果必须完整可解释

- 保留旧调用方需要的 primary reason（若现有契约要求）。
- 同时提供完整检查轨迹，区分
  `pass`、`fail`、`exempt`、`not_applicable`、`not_evaluated`
  等逻辑结果。
- 短路后未执行的检查必须标记 `not_evaluated`，不能显示为通过。
- 条件成立但被豁免，必须显示 `exempt` 和豁免依据，不能显示 `pass`。
- 兼容现有 Owner Review 与 CLI 展示，避免状态语义漂移。

## 6. 置信度语义

### 6.1 目标维度

| 维度                          | 负责阶段 | 含义                                                 |
|-------------------------------|----------|------------------------------------------------------|
| Diagnosis Evidence Confidence | Stage A  | 对所述行为/事实及根因判断的证据支持程度              |
| Principle Quality Confidence  | Stage B  | 原则在逻辑一致性、机制合理性和可操作性方面的模型评估 |
| Transferability Confidence    | Stage B  | 原则在声明的其他场景中适用的支持程度                 |

这些分数是模型评估值，不是未经校准的统计概率。不得解释为“0.8 就有 80%
正确率”。

每个维度必须给出理由、支持来源、主要不确定性和 scope
限制。模型不得用机制合理性提高事实证据置信度。

### 6.2 与旧 `confidence` 的兼容

- 审计已确认本次 Stage B `confidence=0.45`，Stage C 按 EP-07
  继承该值，Admission 使用该值检查 0.5 门槛。
- v1.1 不擅自重定义这一旧字段。
- 第一阶段新增置信度维度时，旧字段保持原行为；新字段只作为并行、版本化的明确语义输出。
- 只有在源码确认旧字段与某个新维度完全等价、并完成所有消费者盘点后，才可定义兼容映射。
- 若映射无法证明，旧字段继续独立存在；不得静默映射或回填历史数据。
- 不使用 `Stage B <= Stage A` 的简单数值上限。关键约束是语义隔离：Stage
  B 可以认为原则机制合理，但不能覆盖 Stage A
  的事实证据状态，也不能让原则质量分数绕过独立 Evidence Gate。

### 6.3 评分校准

- 记录分数的定义、prompt/schema 版本和理由。
- 未完成与人工标注样本的校准研究前，统一称为“模型评估分数”或“启发式评分”。
- 不宣称概率校准、统计置信区间或客观正确率。
- 后续如需校准，作为独立研究任务，不阻塞本轮来源与证据修复。

## 7. OpenClaw Session Binding 与 Trajectory 可达性

### 7.1 Session Binding

审计确认插件进程当时已解析 `verifiedHostSession`，但 MCP 提交链出现
`host_session_claim_empty`。修复必须：

- 从可信宿主/插件/服务端上下文取得 session identity；
- 通过可信调用上下文传递，不接受模型可自由填写的普通 Tool
  参数作为权威身份；
- 服务端验证 host、workspace、session 关系；
- 若当前 MCP
  通道不能安全传递可信身份，先设计最小可信关联机制，不降低信任标准；
- 无法验证时明确保持 unbound；
- session binding 只建立相关性，不增加行为证据充分性。

### 7.2 Trajectory Reader

审计确认 OpenClaw turns 存在于插件 trajectory DB，而 CLI/Worker
没有读到。实施前必须先确定真实进程边界：

1.  若已有共享只读 Adapter/Reader，复用；
2.  若只有插件进程能访问，优先复用已有 IPC/受控服务接口；
3.  若无可复用接口，提出最小只读接口方案，继续使用同一 canonical store；
4.  不得假定 CLI 可以直接打开插件 DB；
5.  不得建立第二套 trajectory DB 或复制式 ingestion pipeline。

查询必须受 Workspace、Host、Session、时间范围和 Consent 限制。

必须区分“查询成功但无匹配轮次”与“来源不可访问/查询失败/Consent
阻断”。逻辑状态名称由实施前接口核验决定，不要求照搬本 SPEC 中的示例词。

Host turns
是上下文来源；只有当其内容直接记录相关行为且来源、身份、完整性可验证时，才可支持相应行为主张。session
关联本身不是行为证据。

## 8. 诊断输入审计与 Consent 生命周期

### 8.1 每阶段审计信息

Stage A/B/C 至少可审计：

- Pain/Task/Run lineage；
- stage 名称；
- source refs 与来源分类；
- context assembly 结果；
- 缺失、不可访问、被拒绝或被截断的来源；
- prompt template/version/hash；
- output schema/version；
- model/provider/version；
- 非秘密 request 配置；
- input/output hash；
- redaction/truncation 状态；
- Consent 决策引用；
- 时间、耗时、重试和超时；
- payload 是否逐字持久化及其原因。

### 8.2 正文快照规则

- 优先复用现有 Run/Artifact 存储和访问控制。
- 只有现有 Consent 与保留策略允许时，才能保存正文快照。
- Consent
  不允许或状态不确定时，不保存正文；可在策略允许范围内保存非敏感元数据和
  hash。
- 明确区分
  `payload_persisted`、`payload_not_persisted_by_policy`、`payload_not_persisted_unknown`
  等逻辑原因；名称只是语义示例。
- 不得声称未保存的 payload 可以逐字重放。
- 不得为审计而复制完整对话到普通日志。
- 不得新建第二套快照存储。

### 8.3 撤回与长任务

- 在正文读取前检查 Consent。
- 在快照写入前再次确认当前策略允许。
- 重试/恢复时重新检查 Consent，不得仅依赖旧任务创建时的授权状态。
- 若执行中收到撤回信号，按现有策略停止后续正文读取/持久化，并触发现有清理机制。
- 如果当前 Consent
  机制无法原子化覆盖长任务窗口，必须如实记录剩余竞态和现有边界；不得宣称绝对无竞态，也不得自行创建新的
  Consent 子系统。

## 9. 兼容、迁移与回滚

1.  实施前盘点所有 schema、MCP contracts、prompt schemas、Run/Artifact
    consumers、Admission consumers 和 Owner Review projections。
2.  优先复用现有数据结构；新增字段必须证明必要性。
3.  不新增持久化字段只为保存可由现有 lineage 派生的值。
4.  若必须迁移，优先 additive、幂等、可回滚；先验证旧版本读写行为。
5.  不批量重新解释历史 `confidence`。
6.  不把历史模型 evidence 自动升级为 verified behavior evidence。
7.  不把历史 `agent_reported_owner_approved` 回填为 Owner statement。
8.  历史 synthetic fixture 保留 test-only 标记。
9.  不删除旧字段，直到所有消费者完成迁移并有兼容测试。
10. 回滚必须恢复代码/schema 兼容，不得删除原始审计证据。

## 10. 验收标准

### AC-01：本次合成夹具负向准入

输入为本次 Pain、`evidence=[]`、`correlation=unbound`、synthetic
fixture、仅 Task/Run lineage：

- 仍识别为 synthetic-only；
- Stage A 保留 evidence insufficient；
- Stage B 可以输出机制假设，但不得升级事实证据状态；
- Stage C 保留 synthetic lineage；
- Admission 不得让其进入真实 Candidate/生产激活路径；
- Owner 提交授权不得豁免这一限制。

### AC-02：Task/Run 自引

仅有 Task/Run/Candidate/模型 artifact refs：

- lineage 可验证；
- verified behavior evidence 不增加；
- 不能满足行为事件证据要求；
- evidence 数组非空不得导致准入。

### AC-03：Owner 报告与授权区分

- Owner 第一人称体验陈述可被记录为体验报告；
- Owner 对客观行为的陈述标记为
  reported/unverified，除非有可核验原始来源；
- `agent_reported_owner_approved` 仅表示提交授权；
- 授权不能代替 Owner statement 或原始行为证据。

### AC-04：OpenClaw Session Binding

- 使用可信宿主上下文中的 session identity；
- 模型/正文自报 session ID 不能覆盖可信身份；
- 无法验证时保持 unbound；
- session binding 本身不增加行为证据等级。

### AC-05：OpenClaw Trajectory Reader

- 真实读取授权的匹配 turns；
- Workspace/Host/Session 过滤有效；
- Consent false/revoked 时不读取正文；
- 查询失败与成功空结果明确区分；
- 不建立第二数据库；
- Codex/WorkBuddy 原有路径不回归。

### AC-06：置信度兼容

- 旧 `confidence` 和 `0.5` 门槛行为保持；
- Stage A/B/C 新维度有明确语义；
- Stage C 保留完整维度，不混合；
- Stage B 的原则质量判断不能改变 Stage A 事实证据状态；
- 未校准分数不宣称为概率；
- 历史值不被静默重解释。

### AC-07：诊断输入可审计

- Stage A/B/C 都有输入来源、版本、hash 和组装状态；
- Consent 允许时按现有机制保存受控快照；
- Consent 不允许时不保存正文；
- 未保存 payload 不声称可逐字复现；
- 重试和撤回符合既有清理机制。

### AC-08：真实宿主与真实 Pain 分开验收

**真实宿主 + synthetic fixture** 可验证宿主集成、session
binding、trajectory 可达性、Consent 和诊断执行机制；不能证明真实 Pain
诊断质量。

**真实宿主 + 自然发生的真实 Pain**
才能验证真实行为证据进入诊断链路及其质量。

若没有自然发生的真实 Pain，真实 Pain 正向验收必须标记
`NOT_RUN`；不得制造或改标数据。其他工程测试继续执行。

### AC-09：生产隔离

- 所有测试仅使用隔离 workspace/profile/database；
- 本轮不得读取或写入生产数据库、配置、Scheduler、Consent 或 RuleCode；
- 不要求访问生产环境来证明未触碰生产；
- 报告列出本轮实际使用的隔离路径和端点，并声明生产环境未作为测试目标；
- 若无法证明隔离，停止相应操作并报告，不得绕过。

## 11. Owner 决策边界

本 SPEC 仅授权隔离环境工程修复、测试、审计和生成待审候选。

以下事项仍需 Owner 明确批准：

- 批准某个具体 Principle Candidate；
- 在隔离环境激活某个具体 RuleCode；
- 批准生产原则/规则激活；
- 修改生产 Consent、保留期限或诊断预算；
- 任何需要读取/写入生产数据或配置的操作。

工程修复不需要 Owner 手动执行命令。Zcode
应自主完成可在现有权限范围内执行的工作；遇到真正的治理或安全授权边界时才停止对应操作。

## 12. Definition of Done

- 证据主张类型与来源分类清楚；
- Owner 体验报告、Owner 客观行为陈述、提交授权三者分离；
- Task/Run 自引不能满足行为证据；
- OpenClaw session binding 可信；
- CLI/Worker 能通过受控接口读取授权 OpenClaw trajectory；
- Consent/Workspace/Host 边界通过负向测试；
- Stage A/B/C 输入输出可审计；
- 置信度维度语义清楚，旧 0.5 门槛兼容；
- synthetic 与真实 Pain 分开统计和验收；
- 现有宿主和诊断链路无回归；
- 所有可运行的 CI/测试通过；不能运行的检查明确标记，不得冒称 PASS；
- 生产环境未被用作本轮测试目标；
- Linear/PR 依据当前真实仓库状态更新；
- Owner 得到通俗中文最终报告。

------------------------------------------------------------------------

**最终原则：PD
可以记录主观体验，可以提出根因假设，也可以提出尚未验证的机制性
Principle；但必须准确说明每个判断由什么来源支持、支持到什么范围，以及还有什么没有被证明。**
