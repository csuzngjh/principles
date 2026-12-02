# PD Evidence Integrity & Diagnostic Confidence Hardening — Technical Plan

**文档类型：** Technical Implementation Plan  
**版本：** v1.1  
**日期：** 2026-11-29  
**对应 SPEC：**
`PD_EVIDENCE_INTEGRITY_DIAGNOSTIC_CONFIDENCE_SPEC_v1.1.md`  
**状态：** 实施计划；不得把审计时源码路径当作当前接口契约

------------------------------------------------------------------------

## 0. 技术计划约束

本计划以 `PD_DIAGNOSTIC_INPUT_QUALITY_AUDIT.md`
为事实基线，不声称已重新检查当前 main。

审计使用的源码 worktree HEAD 为
`afce03d35`。报告中的路径和行号是该审计版本的核查锚点，不保证当前 main
仍相同。实施前必须重新定位入口、消费者和接口。

**不允许在未完成 Phase 0 前直接按文件名改代码。**

## 1. 审计事实与实施前核验项

### 1.1 审计已确认

| 项目               | 已确认事实                                                         |
|--------------------|--------------------------------------------------------------------|
| Pain               | `mcp_1795925183646_9a3aebb6`                                       |
| Parent Task        | `diagnosis_mcp_1795925183646_9a3aebb6`                             |
| 来源               | 明确的 Synthetic Acceptance Fixture                                |
| 原始 evidence      | 空数组                                                             |
| correlation        | `unbound`                                                          |
| 插件 session       | 当时 `verifiedHostSession.status=verified`，MCP claim 为空         |
| OpenClaw turns     | 存在插件 trajectory DB                                             |
| CLI reader         | 当时 host allowlist 仅 codex/workbuddy                             |
| conversationWindow | 两条空 run stub                                                    |
| Stage A            | 0.20                                                               |
| Stage B            | 0.45；机制论证驱动的模型重评                                       |
| Stage C            | 0.45；按 EP-07 继承                                                |
| Admission          | inputEvidenceCount 0、evidenceCount 2、ownerStatementPresent false |
| 拒绝               | confidence 0.45 小于 0.5；短路后 evidence_array_empty 未评估       |
| Stage A/B 输入     | 未逐字持久化；可依源码和其他证据复原，不能声称精确重放             |
| 候选状态           | 两个 Candidate pending，未批准、未激活                             |

### 1.2 实施前必须重新核验

- 当前仓库身份、Git remote、main HEAD、工作区状态；
- PR 和 Linear 当前状态，不得沿用旧编号假设；
- 最新源码中的 Pain/MCP/Trajectory/Evidence/Admission/Run/Artifact
  schema；
- MCP 调用上下文是否支持可信宿主元数据；
- OpenClaw trajectory DB 的实际 owner、路径、权限和跨进程访问边界；
- 当前 CLI/Worker context assembler 的 fallback 行为；
- 所有 `confidence`、`evidenceCount`、`inputEvidenceCount` 的
  producer/consumer；
- Stage A/B/C prompt、schema、runner 和 persistence；
- Consent 的读取、写入、撤回、重试和清理生命周期；
- 现有 Artifact/Run snapshot 存储、加密和 retention；
- 旧版本读取和迁移兼容性。

## 2. 架构策略：复用，不另建体系

优先复用：

- 现有 MCP Pain 提交链；
- OpenClaw 插件已有可信 session resolver；
- 插件已有 trajectory store 和 adapter；
- 现有 CLI/Worker context assembler；
- 现有治理 trajectory reader；
- 现有 Pain/Evidence/Artifact/Task/Run lineage；
- 现有 Consent 与撤回清理机制；
- 现有 Admission Gate；
- 现有诊断 prompt builders、runners 和 Run/Artifact persistence；
- 现有 Owner Review projection。

除非源码证明现有机制无法满足要求，否则不新增：

- Evidence Registry；
- 第二套 trajectory DB；
- 第二套 Pain API；
- 第二个 Admission Gate；
- 独立 Consent 子系统；
- 独立 Snapshot Store；
- 新的跨包公共抽象。

任何新字段、枚举、表或服务必须先证明现有模型无法表达，且必须列出所有消费者、迁移和回滚方案。

## 3. Phase 0 — 仓库、工单与调用链发现

### 3.1 仓库安全

1.  从当前项目工作目录定位仓库，不预设绝对路径。
2.  检查 Git remote，确认 repository identity。
3.  获取当前 main 和相关分支的最新状态。
4.  通过当前 GitHub 状态发现相关 PR；不预设 PR \#2827 或任何旧 PR
    当前仍相关。
5.  检查 `git status`、未提交和未跟踪文件。
6.  不覆盖用户工作；在独立 worktree/分支实施。
7.  记录审计基线 `afce03d35` 与当前 HEAD 的差异。
8.  读取审计证据包索引和哈希；保留原件不覆盖。

### 3.2 Linear 工单

搜索现有工单，按主题匹配：

- OpenClaw MCP session binding；
- OpenClaw trajectory read path；
- evidence provenance / Admission；
- confidence semantics；
- Stage A/B input auditability。

优先更新已有工单。只有确认没有对应工单才创建新工单。所有
ID、状态和负责人必须来自当前工具结果，不得猜测。

### 3.3 调用链追踪

重建并记录实际调用链：

``` text
OpenClaw trusted session resolver
  → MCP Pain submission context
  → MCP handler
  → Pain persistence / correlation
  → CLI or Service Host diagnosis entry
  → context assembler
  → authorized OpenClaw trajectory access
  → Stage A RootCause
  → Stage B Distiller
  → Stage C Router
  → Candidate persistence
  → Admission Gate
  → Owner Review projection
```

审计报告中的以下路径是核查起点，不是当前路径保证：

- `packages/principles-core/src/runtime/admission-gate.ts`
- `evidence-guards.ts`
- `rootcause-prompt-builder.ts`
- `distiller-prompt-builder.ts`
- `router-prompt-builder.ts`
- `diag-router-runner.ts`
- `governance-trajectory-turn-reader.ts`
- `trajectory.ts`
- `sqlite-context-assembler.ts`
- `pain-signal-bridge.ts`

交付 `IMPLEMENTATION_DISCOVERY.md`：

- 实际路径与调用入口；
- schema/source of truth；
- 所有 producer/consumer；
- 信任边界；
- 进程/数据库访问边界；
- Consent 检查位置；
- 测试入口；
- 兼容风险；
- 尚未确认的事项。

## 4. Phase 1 — Evidence Assessment 与 Admission

### 4.1 先实现来源解析，不先建新数据模型

检查现有 Evidence/Artifact/Trajectory 类型能否表达：

- 原始行为工件；
- 宿主上下文；
- Owner 陈述；
- 授权/治理记录；
- 模型推断；
- synthetic fixture。

Task/Run/Candidate/Model Artifact IDs 作为 lineage
metadata，不计为行为证据。

优先通过现有字段和 resolver
组合完成分类；只有不能表达时才增加最小兼容字段。

### 4.2 每个来源的验证维度

对引用来源至少核验：

- source 是否存在；
- source 是否属于当前 Workspace；
- source 是否属于当前 Pain/诊断 lineage；
- source type/category；
- content hash/integrity（若该来源已有 hash 契约）；
- Consent/撤回状态；
- host/session/turn 关联（适用时）；
- 是否为重复来源或同一事件的派生副本；
- 该来源实际支持的 claim type；
- 该来源是否仅为模型推断或诊断元数据。

不要要求每一种现有来源都必须拥有新字段。以现有数据模型能证明的内容为准。

### 4.3 Claim-aware Evidence Assessment

实现或复用一个可测试的评估逻辑，至少区分：

1.  体验报告；
2.  单次行为事件；
3.  根因解释；
4.  重复模式；
5.  通用 Principle。

规则：

- Owner 第一人称陈述可以支持体验报告。
- Owner 对客观行为的陈述可支持“Owner
  报告该事件”，但不能自动标记为独立验证。
- 直接记录相关行为的原始工件/宿主交互，在来源、完整性、事件关联可验证时，可支持单次事件。
- 根因判断必须明确证据支持链和替代解释；证据不足时保留
  hypothesis/ambiguity。
- 重复模式需要不同事件的独立性，不得把同一事件的多个引用、重试或派生摘要计为多事件。
- 单一事件可以启发机制性 Principle 假设，但不能单独证明跨场景经验泛化。
- synthetic fixture 仅支持测试。
- 不设置全局固定 evidence 数量阈值；评估依据是 claim、source
  quality、event linkage、independence 和 scope。

输出可沿用现有 Admission/diagnostic contracts。逻辑状态建议可表达
supported、reported-only、insufficient、conflicted、unavailable、synthetic-only；实际状态名须适配现有
enum/消费者，不得照抄为假定接口。

### 4.4 修复授权语义

审计确认 `agent_reported_owner_approved` 在本次 Admission 中触发了
`input_evidence_empty` 豁免，但 `ownerStatementPresent=false`。

修复要求：

- 授权提交只能证明授权；
- 不得自动变成 Owner statement；
- 不得单独豁免客观行为证据；
- Owner 亲自提供的体验陈述必须有独立可追溯来源；
- Owner 体验报告可支持体验层 Pain，但不能自动证明技术行为或根因；
- synthetic fixture 不得借助授权进入真实候选准入或生产激活。

### 4.5 Admission 执行顺序与解释

保留现有 `0.5` 门槛和旧 `confidence` 行为。

增加/强化独立的 Evidence Assessment，不让 confidence 替代证据：

- provenance/lineage；
- Consent/Workspace/Host；
- synthetic-only restriction；
- claim-aware evidence sufficiency；
- legacy confidence threshold；
- candidate kind/scope/defer。

完整记录每个检查为 pass/fail/exempt/not-applicable/not-evaluated
等逻辑结果。短路后未执行的检查不能显示为通过。条件成立但被豁免必须标记
exempt 并记录依据。

如旧 API 只返回一个 primary
reason，保持兼容并增加完整评估轨迹；不要一次性改变 Owner Review 和 CLI
消费者。

### 4.6 必须测试

- 空 evidence；
- 仅 Task ID；
- 仅 Run ID；
- Task + Run 自引；
- 仅 `agent_reported_owner_approved`；
- Owner 第一人称体验报告；
- Owner 对客观行为的报告但无原始工件；
- 直接记录行为的原始工件；
- 宿主轮次直接包含相关行为；
- 来源不存在/跨 Workspace/hash 不匹配/撤回/Consent blocked；
- 同一事件多引用；
- 不同独立事件；
- synthetic fixture；
- evidence 数组非空但只有 metadata；
- evidence 充分但 legacy confidence \<0.5；
- evidence 不足但 legacy confidence \>=0.5；
- 机制性 Principle 合理但经验泛化不足。

## 5. Phase 2 — OpenClaw MCP Session Binding

### 5.1 信任模型

审计事实：插件当时已解析 `verifiedHostSession.status=verified`，但 Pain
记录仍为 unbound，MCP 回执有 `host_session_claim_empty`。

修复必须从可信上下文传递身份：

- 优先使用宿主/插件进程已验证的 session context；
- 若 MCP transport 支持可信 server-side metadata，使用该通道；
- 不得把普通模型可控 Tool 参数作为权威身份；
- 若只能通过参数传递，必须由服务端与可信调用上下文交叉验证；无法验证则不绑定；
- 服务端核验 host/workspace/session 关联；
- 缺失或不匹配时 fail-closed，保持 unbound；
- session binding 仅用于关联上下文，不增加 evidence sufficiency。

### 5.2 测试

- verified session 正确绑定；
- session absent 保持 unbound；
- malformed/untrusted claim 不被接受；
- 用户正文伪造 session ID 不覆盖可信值；
- 并发 session 不串线；
- Workspace mismatch 拒绝；
- 重复提交幂等；
- Consent false/revoked 不读取或持久化正文；
- session binding 不改变行为证据评估结果。

## 6. Phase 3 — OpenClaw Trajectory Reader

### 6.1 先确认进程边界

审计只证明 turns 在插件 trajectory DB 中，未证明 CLI 可以直接访问该 DB。

按以下顺序决策：

1.  检查是否已有共享只读 Reader/Adapter。
2.  若只有插件进程能访问，检查现有 IPC/服务/MCP read boundary。
3.  优先通过已有受控接口读取 canonical store。
4.  若无现成接口，提出最小只读接口方案，仍然读取同一 canonical store。
5.  不得让 CLI 绕过 Consent/Workspace/Host 边界。
6.  不得复制数据到第二个长期存储或新建第二个 trajectory DB。

### 6.2 查询语义

查询必须限定：

- workspace；
- host kind；
- verified session；
- 时间窗口；
- Consent；
- 允许的内容字段。

必须区分：

- 查询成功且有匹配 turns；
- 查询成功但没有匹配 turns；
- source 不存在；
- source 不可访问；
- Consent 阻断；
- 查询失败。

状态名适配现有 contracts，不把示例词直接当作已有 enum。

读取失败不得伪装成成功空数组。宿主轮次不能自动变成原始行为工件；只有其内容直接记录目标行为、且身份/来源/完整性可验证时，才可支持该行为主张。

### 6.3 测试

- OpenClaw session 精确读取；
- 其他 session 不可见；
- 其他 workspace 不可见；
- Host filter 正确；
- Consent false/revoked 时不读取正文；
- no matching turns 与 source unavailable 区分；
- reader exception 明确返回失败；
- Codex/WorkBuddy 原有路径不回归；
- 不新增第二 DB。

## 7. Phase 4 — Stage A/B/C Auditability

### 7.1 审计 Envelope

复用现有 Run/Artifact 存储。每阶段记录：

- Pain/Task/Run lineage；
- stage；
- source refs/categories；
- context assembly result；
- missing/unavailable/blocked/truncated sources；
- prompt version/hash；
- schema version；
- model/provider/version；
- non-secret request config；
- input/output hash；
- redaction/truncation status；
- Consent decision reference；
- start/end/duration/retry/timeout；
- exact payload persistence status。

这些是审计信息要求，不代表必须新建同名字段。先查现有 Run metadata 和
Artifact 能力。

### 7.2 Stage A/B 输入可审计

本次 Stage A/B
`runs.input_payload=null`，其输入只能复原，不能声称逐字还原。

修复后：

- Consent 允许时，使用现有受控 Run/Artifact 存储保存完整输入快照；
- Consent 不允许或状态不确定时，只保留策略允许的元数据/hash；
- 明确标记未持久化原因；
- 不在普通日志中复制正文；
- 不建立第二 Snapshot Store。

### 7.3 Consent 生命周期

- 读取前检查当前 Consent；
- 写入快照前再次检查；
- retry/resume 时重新检查；
- 运行期间收到撤回时，停止后续正文读取/持久化，并按现有清理策略处理；
- 如现有机制不能原子化处理长任务撤回竞态，记录真实边界，不宣称零竞态，不新建
  Consent 系统。

### 7.4 测试

- Stage A/B/C 审计 envelope 完整；
- 同一规范化输入 hash 稳定；
- 输入变化 hash 变化；
- missing source 明确；
- Consent false/revoked 不保存正文；
- truncation/redaction 明确；
- retry 幂等；
- revoke cleanup 幂等；
- payload 未保存时不得声称 exact replay。

## 8. Phase 5 — Confidence Vector 与兼容

### 8.1 新语义

- Stage A：`diagnosisEvidenceConfidence`，表示事实/根因证据支持程度。
- Stage
  B：`principleQualityConfidence`，表示机制、逻辑和可操作性方面的模型评估。
- Stage B：`transferabilityConfidence`，表示对声明 scope
  的迁移支持程度。
- Stage C：保留并传递完整向量，不混合、不重新推断。

字段名仅为目标语义名称；是否采用这些精确字段名，必须经 schema/consumer
盘点后决定。

### 8.2 旧 `confidence` 兼容策略

1.  全量搜索旧字段的 producer/consumer。
2.  记录 Stage A、Stage B、Stage C、Admission、Owner Review、API/CLI
    的真实使用。
3.  第一阶段保留旧字段计算方式和 0.5 门槛。
4.  新维度作为版本化、并行的输出。
5.  只有源码和所有消费者证明旧字段与新维度等价，才定义 alias。
6.  若无法证明等价，旧字段继续独立存在；不静默映射。
7.  不批量回填历史值。
8.  不把分数称为统计概率。
9.  Stage B 的高 Principle Quality 分数不能改变 Stage A
    的证据不足状态，也不能绕过 Evidence Gate。
10. 不强制 `Stage B <= Stage A`；语义隔离比数值 cap 更重要。

### 8.3 测试

- Stage A 低 evidence confidence、Stage B 高 principle quality
  confidence；
- Stage B 高 transferability 但 evidence scope 不支持；
- Stage C 完整传递；
- legacy consumers 仍读到兼容字段；
- 0.5 threshold 不变；
- historical values 不被重解释；
- no probability calibration claim。

## 9. Phase 6 — 集成测试矩阵

| ID  | 场景                                            | 预期                             |
|-----|-------------------------------------------------|----------------------------------|
| E01 | Synthetic fixture、无行为来源                   | test-only，不进入真实准入        |
| E02 | Task/Run IDs only                               | lineage 可用，行为证据不足       |
| E03 | Owner authorization only                        | 仅授权，不是事实陈述             |
| E04 | Owner first-person experience statement         | 支持体验报告，不自动证明根因     |
| E05 | Owner reports external behavior, no artifact    | reported/unverified              |
| E06 | Verified original behavior artifact             | 可支持关联的单次事件             |
| E07 | Same event duplicated across refs               | 不计为独立事件                   |
| E08 | Independent events                              | 可评估模式，需检查独立性         |
| E09 | Source revoked/cross-workspace/hash mismatch    | 不可用于当前准入                 |
| O01 | Trusted OpenClaw session                        | 精确绑定                         |
| O02 | Forged session in text/tool arg                 | 不覆盖可信身份                   |
| O03 | OpenClaw authorized trajectory read             | 读取正确 turns                   |
| O04 | Consent false/revoked                           | 零正文读取/持久化                |
| O05 | Reader unavailable                              | 明确 unavailable，不是成功空结果 |
| C01 | Stage A evidence low / Stage B quality high     | 分数分离，证据状态不变           |
| C02 | Stage C                                         | 保留 confidence vector           |
| C03 | Stage A/B payload not persisted                 | 明确标记，不声称可重放           |
| G01 | Evidence array only metadata refs               | 行为证据门禁失败                 |
| G02 | Evidence sufficient, legacy confidence \<0.5    | 仍按旧阈值拒绝                   |
| G03 | Evidence insufficient, legacy confidence \>=0.5 | 仍因证据不足拒绝                 |
| R01 | Existing Codex reader                           | 无回归                           |
| R02 | Existing WorkBuddy reader                       | 无回归                           |

## 10. Phase 7 — 两种真实宿主验收必须分开

### 10.1 真实宿主 + Synthetic Fixture

可验证：

- 真实宿主 MCP 接入；
- trusted session binding；
- trajectory reader；
- Consent；
- Stage A/B/C 执行；
- 输入审计；
- synthetic-only 隔离；
- Admission 负向行为。

不能证明真实 Pain 的诊断质量或真实行为模式。

### 10.2 真实宿主 + 自然发生的真实 Pain

需要自然发生且 Owner 授权使用的真实样本，并具备与主张相匹配的来源。

执行：

1.  在隔离宿主/profile 和 PD workspace 中提交；
2.  验证 session binding；
3.  验证授权 trajectory read；
4.  验证原始行为工件；
5.  运行 Stage A/B/C；
6.  检查 evidence assessment 和 confidence vector；
7.  检查 Admission；
8.  保存审计证据。

若没有自然发生的真实 Pain：

- 不制造案例；
- 不把 synthetic fixture 改标；
- 真实 Pain 正向验收标记 `NOT_RUN`；
- 继续所有工程、synthetic negative 和真实宿主集成测试。

## 11. 生产隔离与公网验收边界

- 所有本轮测试使用隔离 workspace/profile/database。
- 不读取、不写入生产数据库、配置、Scheduler、Consent 或 RuleCode。
- 不要求通过读取生产配置 hash 来证明没有触碰生产。
- 最终报告列出本轮使用的路径、端点和凭据来源类别（不得输出秘密），并说明生产环境未作为测试目标。
- 若无法确认隔离，停止该项操作，不绕过权限。
- 只有被修改链路本身依赖公网远程服务时，才做对应网络验收；纯本地宿主/CLI
  改动不强制公网验收。

## 12. 迁移与回滚

- 优先 additive schema changes。
- 新字段必须有消费者清单、版本策略和回滚方式。
- 不批量回填历史 confidence/evidence 分类。
- 旧版本读取行为必须有测试。
- 迁移在隔离数据库先演练。
- 不清理原始审计快照。
- 回滚恢复代码/schema 兼容，不删除历史证据。
- 若无需持久化迁移，应明确说明并避免为“整齐”而增加表。

## 13. PR 与 Linear

- 从当前仓库状态发现相关工单和 PR，不预设 ID。
- 先更新已有 Linear issue，不重复建单。
- PR 基于最新 main，保留清晰提交边界。
- 每个缺陷必须有对应测试和证据。
- 不自动合并 PR，不推送 main。
- 不跳过 CI 或删除失败测试。
- 若某项 CI 因平台/权限原因不可运行，标记
  BLOCKED/NOT_RUN，继续其他独立工作；不得声称 PASS。

## 14. Definition of Done

- 证据按 claim type 评估，不按数组长度；
- Owner 体验报告、客观行为陈述、授权分离；
- Task/Run 自引不能证明行为；
- OpenClaw session binding 通过可信上下文完成；
- CLI/Worker 通过受控边界读取 OpenClaw turns；
- Consent 与 Workspace 边界通过负向测试；
- Stage A/B/C 可审计；
- confidence vector 与旧字段兼容清楚；
- 0.5 门槛未降低；
- synthetic 与真实 Pain 分开；
- 真实 Pain 无样本时诚实 NOT_RUN；
- 现有宿主路径无回归；
- CI 结果如实报告；
- 生产环境未作为本轮测试目标；
- 当前 Linear/PR 状态已核实并更新；
- Owner 收到通俗中文最终报告。

------------------------------------------------------------------------

**技术原则：先建立可信来源与主张-证据关系，再让模型做根因和原则判断；不以增加字段、计数器或服务数量替代真正的证据完整性。**
