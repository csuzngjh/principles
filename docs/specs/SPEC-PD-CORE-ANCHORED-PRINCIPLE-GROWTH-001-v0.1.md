# SPEC-PD-CORE-ANCHORED-PRINCIPLE-GROWTH-001 — 核心公理锚定的原则生长与谱系组织设计方案

| 字段 | 值 |
| --- | --- |
| 状态 | **Draft — Proposed（设计提案；未获 Owner 批准、未完成 Ontology / ADR 评审、未授权实施）** |
| 日期 | 2026-12-25 |
| 范围 | 后台业务模型、原则归属关系、持久化权威、准入/复用正文对齐、只读谱系投影、CLI 治理接口、非干扰契约与验证门禁 |
| 明确不在本版范围 | 前端树形渲染方案、自动语义合并、自动修订版本切换、树拓扑驱动的运行时审批/激活继承、历史账本自动回填改写 |
| 调查基线 | 原调查基线 `6b16e2d1f`（2026-12-12）；提交 PR 前已在 `origin/main` `e45acc7df0`（2026-12-25）复核代码语义与全部 `#L` / 文件行号引用（行号已按 origin/main 重锚定）
| 治理前置 | Owner 决策冻结（OD-1～OD-8）→ `DOMAIN_MODEL.md` / `GLOSSARY.md` 先行修订与 Ontology 评审 → 新 ADR（初始状态只能为 Proposed）→ 分阶段实施 |
| 追踪号 | 待分配真实 Linear `PRI-<number>`（实施涉及 core 公共导出准入时强制 `addedIn` 匹配 `^PRI-\d+$`；本文不编造单号） |
| 修订记录 | v0.1 初稿后经一轮独立对抗式源码挑刺评审，修正了归属解析故障域隔离、mutator 拒绝不落盘、父子拓扑可达性、归属不改资产 `scope`、Owner 认证方法闭集、导出准入与单快照读取等缺陷（见 R-16/R-17 与各修订章节）。 |

> **阅读纪律**：本文严格区分三类陈述：
> - **【代码事实】**：已在当前工作树的生产代码、schema、store 或真实装配点核实，并附路径与行号；
> - **【历史实验/Owner 决策记录】**：来自已入库报告、归档 SPEC 或 ADR，只代表当时样本与当时的治理决定；
> - **【设计提案/假设】**：本 SPEC 建议未来采用的契约、指标阈值或行为假设。未经 Owner 评审不得表述为已实现或已批准。

---

## 0. 给 Owner 的一页摘要

### 0.1 推荐结论

**不要把 PD 改成“从单一根原则自上而下裂变、子原则继承父原则审批和激活权限的严格单父树”。推荐改成：**

> **自下而上从真实痛苦中生成原则（保持现状），向上用可验证的锚点挂到 10 个内置核心公理（`CorePrinciple`）上；模型提议的归属只作“未确认建议”实时派生展示，Owner 确认或修改后的归属作为不可变追加记录写入现有 JSON Ledger；允许 Owner 显式指定一个 UUID 父原则表达“范围收窄”，但不允许沿树自动继承审批、激活、通道或文本。**

这个名字叫 **Core-Anchored Placement（核心公理锚定归属）**。它实现的是一棵**从核心向外生长的业务谱系树/森林**（外加多公理交叉引用），但它有三个不可妥协的边界：

1. **核心公理不进工作区账本当普通原则行。** 逻辑总根只存在于只读投影 DTO；`T-01..T-10` 继续来自冻结的 `CORE_PRINCIPLES` 注册表。绝不把 `'T-01'` 写进 `_tree.principles` 的 key、`parentPrincipleId`、`source_principle_id` 或 `activations.target_ref`。
2. **机器建议与 Owner 决定绝不混账。** 模型建议从既有 Stage B artifact 经 Stage C 回执精确回溯派生（只读，不写副本，标 `authority: 'model_suggestion'`）；Owner 的归属决定追加到 `_tree.principlePlacements`（标 `authority: 'owner'`）。`owner_cleared` 是显式墓碑状态，**不会因为清除了归属而重新弹出模型建议**。
3. **归属操作绝不改变运行时权限，也不反向污染资产账本读取。** `place / clear / 换父` 只写 `_tree.principlePlacements`，**完全不修改 `_tree.principles` 里的任何字段**（包括 `status`、`scope`、`text`），不改 `approvals`、`activations`、`activation_decisions`、`ruleCandidateBindings`、`pi_artifacts`。严格归属解析放在归属专用 reader/mutator 中而非公共 `parseTree`：即使 `principlePlacements` 子文档损坏，也只是归属投影返回 `unavailable`、归属 mutator 拒写，`readTrustedPrinciples`、身份解析、Reuse 和规则绑定照常读取。因此 Phase 2 在 Phase 1A/1B 已验收的前提下**不需要新的运行时 feature flag**，也不会阻塞候选入库。

### 0.2 本次深查中改变方案选型的 6 个关键事实

在提出方案前，对“生成 → 落候选 → 复用 → 写账本 → 审批 → 激活 → 运行时读取”全链路做了只读核查，发现以下事实（详细证据见 §2）：

1. **账本正文不是 Stage B 的 `abstractedPrinciple`。** 当前 intake 写入 Ledger 的 `Principle.text` 是 Router 的 `matched.description`（[candidate-intake-service.ts:1755-1760](../../packages/principles-core/src/runtime/candidate-intake-service.ts#L1755-L1760)），而 `abstractedPrinciple` 只写进了 SQLite `principle_candidates.abstracted_principle` 列（[diagnostician-committer.ts:243-253](../../packages/principles-core/src/runtime/store/commit/diagnostician-committer.ts#L243-L253)）。因此**不能把 Stage B 的 `groundedOnCorePrincipleIds` 直接贴到当前 Ledger `text` 上——那是给 A 文本挂的归属，却会被解释成 B 文本的归属。**
2. **不需要扩展 Stage C 的 V2 schema 透传归属。** Stage B 已经把 `groundedOnCorePrincipleIds` 和 `scope` 白名单写入 `pi_artifacts.content_json`（[diag-distiller-runner.ts:81-95](../../packages/principles-core/src/runtime/internalization/diag-distiller-runner.ts#L80-L94)）；Stage C 的 `trustedContextReceipt.predecessorDigests` 又明确记录了 `{ artifactId, contentDigest }`（[diag-router-runner.ts:467-470](../../packages/principles-core/src/runtime/internalization/diag-router-runner.ts#L467-L470)，schema 见 [router-context-evidence.ts:103-115](../../packages/principles-core/src/runtime/internalization/router-context-evidence.ts#L103-L115)）。直接凭回执精确读回 Stage B 原件并验 digest，比跨 4 个 schema 复制数组更小、更稳、更符合 P4。
3. **`RuntimeStateManager` 已经暴露 `piArtifactStore` getter**（[runtime-state-manager.ts:211-214](../../packages/principles-core/src/runtime/store/runtime-state-manager.ts#L211-L214)）。因此 `CandidateIntakeService` 无需新增构造参数就能读取 `pi_artifacts` 原件。
4. **旧的 `coreAxiomId` 路由加权现在是生产死代码。** `routing-policy.ts` 的 `recommendLifecycleRoute` 会按 `coreAxiomId` 加 `codeBoost/skillBoost`（T-08 还被按旧语义当成 governance enforcement，而当前 registry 里 T-08 是 `Pain As Signal`），但该函数在生产链路**零调用方**。新设计若重新写入 `Principle.coreAxiomId` 等于唤醒一颗未审查的旧雷。方案决定**不写该标量字段**。
5. **历史账本如果已有 `T-01..T-10` 行，会与复用/关联体系直接打架。** Console 会隐藏并拒绝对它们做治理，但 `readTrustedPrinciples()`、reuse 池和 exact-dedup 仍把它们当普通原则；一旦复用或精确去重落到 `T-01`，后续 `resolveCandidatePrincipleIdentity` 因非 UUID 返回 `target_ineligible`，导致 `reuseEvidence` 已写、候选却卡死在 `awaiting_owner`。
6. **2026-06 的实验只证明了“抽象度提升、0 公理 ID 编造”，没有证明“归属摆放准确率”。** 强模型（DeepSeek V4 Flash）抽象度提升 `+2.35`、完成率 `93%`、编造公理 ID `0`；弱模型（SenseNova 6.7 Flash-Lite）提升 `+0.64` 未过 `+0.7` 门槛，严格统一判定曾是 `NO-GO`，后由 Owner override 为强模型 `GO`，并随后决定删除 monolith、只保留 split（`$PD_PRIVATE_DOCS_DIR/plans/2026-06-diagnostician-split/05-comparison-report.md`（私有归档，公开仓库已于 PR #3187 清理））。且该报告自承样本偏向 Design（64.3%）、抽象分是关键词启发式而非人工判断。**所以本方案默认允许模型建议出现在树上供参考，但绝不把它包装成 Owner 已确认的归属。**

### 0.3 Owner 审阅卡（设计提案版 — 非实施完成报告）

```text
Owner Review Card（设计阶段）

1. Problem
   当前工作区生成的原则是 JSON 账本里按 UUID 平铺的资产行。Stage B 产出的公理归属与 scope
   没有进入资产组织；账本正文写的是 description，scope 被硬编码为 general。Owner 无法从后台
   看到“新原则从哪条核心公理长出来”，也无法在不触碰运行时权限的前提下做归属治理。

2. Before
   _tree.principles 是按 UUID 索引的平铺字典；Ledger.text = Router description；
   Ledger.scope = 'general'；intake 不写 coreAxiomId/domain/supersedesPrincipleId；
   归属提示只留在 Stage B pi_artifacts.contentJson 中；历史账本若混入 T-NN 行，会与
   复用/exact-dedup/UUID 身份解析发生契约冲突。

3. After（预期，非已实现）
   新 split V2（diag_router）principle 候选的 Ledger.text 与 scope 对齐到经过 digest 核验的 Stage B 原件（历史裸 diagnostician V2 保持原路径）；
   只读投影按“逻辑根 → CorePrinciple（10 个内置公理）→ UUID Principle”组织树/森林；
   模型建议标 authority='model_suggestion'；Owner 可 place / clear 并显式设置至多一个
   UUID parentPrincipleId；投影实时派生、可随时过滤只看 Owner 确认结果；运行时读取完全不变。

4. Existing mechanism reused
   CORE_PRINCIPLES / isCorePrincipleId、Stage B DiagDistillerOutputV1 及 pi_artifacts、
   RouterContextReceiptSchema.predecessorDigests、RuntimeStateManager.piArtifactStore、
   ADR-0017 的 serializeLedger / 单一 mutator 文件归属与 O_EXCL 文件锁（withLock）、
   mutateRuleCandidateBinding 的“拒绝/幂等回放先返回、真实追加才落盘”模式、
   append-only versions + CAS + digest 审阅模式、computeRuleCandidateReviewDigest、
   resolveCandidatePrincipleIdentity（传 preloadedState 单快照）、
   resolveOwnerIdentity / configured_owner 登记主体、既有 pd principles 命令根。

5. Complexity Delta
   New source of truth: YES（仅限“Owner 归属决定”这一新增治理事实；存于既有 Ledger _tree 内，
     不新建文件/DB；模型建议与来源谱系不复制、不建第二 SSOT）
   New persisted state: YES（_tree.principlePlacements 可选键；Principle 不加归属数组字段；
     无 SQLite DDL / baseline 变更）
   New subsystem: NO
   New public abstraction: YES（1 个 Owner mutator + 纯投影/装配只读接口，挂既有包导出）
   New feature flag: NO（Phase 1–2 不改运行时投递，无独立运行时风险开关需求）
   New cross-package dependency: NO（沿用 pd-cli / pd-console 既有对 core 的依赖）
   New host-specific behavior: NO
   New external/network capability: NO（Phase 1–2 不新增任何模型调用或网络设施）

6. Design reason
   用回执精确回溯代替跨 schema 复制字段；用“归属关系”代替“多父身份指针”，从而不碰
   source_principle_id 单值契约和 activations；所有锁内校验集中在 core 一个 mutator 中，
   CLI 和未来的 HTTP wrapper 都不能绕过 CAS/无环/UUID/Owner 校验。

7. Verification（计划，未执行）
   真实 V2 runner/committer/intake 链路集成测试（故意让 description != abstractedPrinciple）；
   T-NN 旧行混入负控；digest 篡改/错位负控；CAS/并发锁/saveLedger 防覆盖测试；
   有环与深度边界属性测试；placement 写前后 approvals/activations/decisions 快照逐字节相等测试；
   真实 Commander 注册与 cli-1/cli-2/cli-4/cli-5/cli-7 测试；rebuild dist 后跨包测试。

8. Risk
   模型建议的公理归属准确率尚未被人工盲评测量；Owner 对建议过度信任可能把建议当结论；
   父原则细化被误用为版本修订或造成跨分支重复。缓解：强制 authority 字段与过滤视图、
   归属 Freshness 校验、不在 Phase 1–2 开放自动 LLM parent 提议、运行时完全隔离。

9. Rollback / recovery
   Phase 2 归属写入不改资产字段与运行时投递：单条可用 Owner `clear` 撤销（有子引用保护，仍有子节点指向它时须先重挂子原则），
   整体停用只需停止读取 placement 投影或 revert 消费方 PR，已落盘归属历史不删除；
   不回滚到旧文件备份覆盖新治理记录。Phase 1B 正文/scope 对齐无现成配置开关可还原，
   已写入 Ledger 的历史行也不被代码 revert 自动改写——因此 Phase 1B 必须在上线前通过
   PD-Lab（或 Owner 明确书面风险接受）并走可逆停用已批准原则，而非事后自动改回文本。

10. Follow-ups（本 SPEC 不做）
    UI 树渲染、LLM 自动提议 parentPrincipleId、跨原则 merge/split、历史账本批量回填/正文重写、
    清理 status probation/candidate 漂移与 derivedFromPainIds 字段命名漂移、退役 routing-policy
    死代码本体、placement 影响 Native prompt 检索或激活优先级。
```

---

## 1. 问题定义、目标与非目标

### 1.1 TOSCA 问题陈述

- **T（困境）**：PD 不断产生候选与原则，但工作区资产层是平铺 UUID 集合；核心公理 grounding 只留在中间产物里，Owner 在后台看不到结构性的来源和归属，模型建议与人工治理结论也没有分开的承载位置。
- **O（决策者）**：PD Owner（通过当前 ADR-0022 身份与认证体系识别）；Agent / LLM 只能提出建议。
- **S（成功标准，可观测）**：
  1. 对任意一条工作区原则，后台可输出它的归属状态（Owner 已放置 / 模型建议 / Owner 已清除 / 未分类），并给出可核验的来源（Stage B artifactId + contentDigest + candidateId，或 Owner placement decisionId）。
  2. 新生成的 V2 principle 在账本中的正文与其 Stage B 归属所绑定的文本是**同一段文本**，`scope` 不被静默改写成 `'general'`，`'scenario'` 不在跨包读取时被降级。
  3. Owner 可以确认、修改、清除归属，并能在确认不同归属时设置一个 UUID 父原则；陈旧审阅（digest 不匹配）、并发冲突、无环/深度越界均在**写入前**被拒绝且不产生部分修改。
  4. 归属写入前后，运行时的 `approvals / activations / activation_decisions / activation_control_states / pi_artifacts / ruleCandidateBindings` 零变化。
- **C（约束）**：
  - MVP-first（ADR-0014）与工程宪法 P1–P8（证据先行、Connection Before Creation、最小面、P4 单一真相、P7 不投机抽象）。
  - Clean-Slate §2A：单一当前契约；未经 Owner 书面授权不加 `legacy/compat/backfill` 代码。
  - ADR-0017：账本 codec / mutator / 锁权威唯一，plugin 侧只 re-export。
  - `LOCKED-ONTOLOGY`：新术语或改变术语含义必须先改 `DOMAIN_MODEL.md` 与 `GLOSSARY.md` 走评审。
  - 运行时治理权威：批准、激活、激活决策、绑定均有现有专用权威，不能被树架空。
- **A（受影响方）**：Owner（治理者）、Diagnostician 链（输入生产者）、CandidateIntakeService / 复用门禁、Ledger 读写方、pd-cli 操作者、pd-console server 模型、未来 HTTP/UI 消费方。

**核心决策问题**：在不把分类关系变成权限继承、不新建第二套身份/存储权威的前提下，如何使原则从核心公理“生长”出可追溯、可纠正、可持续汇聚的树状结构？

### 1.2 设计目标

- **G1 根有真实语义**：每条进入核心分支的原则都能指向合法的 `CorePrinciple.id`（`T-01..T-10`），且能精确回溯产生该归属的 Stage B 产物或 Owner 决定。
- **G2 文本与归属同源**：归属关系绑定的文本与账本/比较时使用的原则文本一致，不允许把 `abstractedPrinciple` 的归属贴到 `description` 上。
- **G3 权威分层不撒谎**：模型建议明确标为建议；Owner 明确裁决或明确清除后，机器建议不得覆盖或“复活”。
- **G4 多源事实不被强塞成单父**：同一原则可同时受多个核心公理启发；允许 Owner 显式设置一个 `refines`（细化）父原则，同时保留多公理交叉引用。
- **G5 运行时零耦合副作用**：组织平面的变更不改变任何审批、激活、绑定、规则执行或 Native prompt 装配结果。
- **G6 故障域隔离、不阻塞学习**：`principlePlacements` 子文档损坏、归属建议解析失败或投影计算失败，绝不污染公共 `parseTree`、绝不使 `readLedgerFileState` 把整本账本判为 `unreadable`（否则会连带打断 Stage C `trustedContext`、候选身份解析与规则绑定）。归属投影只返回带结构化 `reasonCode + nextAction` 的 `unavailable`，归属 mutator 拒绝写，而候选 intake、资产身份解析和运行时治理照常。

### 1.3 非目标（明确不做）

1. 不做前端树组件、视觉布局或交互稿（本 SPEC 只交付后端模型、数据权威与 API/CLI 可消费的投影契约）。
2. 不把 `CORE_PRINCIPLES`（`T-01..T-10`）写进 `_tree.principles`，不恢复 `ensureCorePrinciples` 生产接线，不恢复任何已退役 reducer/compiler/bootstrap（AGENTS.md §8.3）。
3. 不做自上而下由 LLM 围绕公理自由裂变新原则（无痛苦证据生成子原则）。
4. 不做子原则对父原则的 `status / approvals / activations / ruleCandidateBindings / channel` 自动继承，不做归档或换父时的运行时级联停用/迁移。
5. 不做自动 `merge / split / EXTEND / REWRITE`，不自动修改已有原则的 `text` 或内容 `Revision`。
6. 不做历史账本自动 backfill、不批量把历史 `Principle.text` 改写为 `abstractedPrinciple`（如需回填，依 Clean-Slate §2A 必须另获 Owner 书面授权，并另立 SPEC）。
7. 不引入 embedding、向量库、图数据库、知识图谱服务、新 SQLite 表或新 JSON 状态文件（延续 PRI-917 与 Purification 的非目标边界）。
8. 不修改 Stage C `DiagnosticianOutputV2Schema` 的 closed shape，不新增 LLM 输出任务。
9. 不改变 Native prompt 的 FIFO / `fair_rotation_v1` / `resolvePromptBudget` / adaptive 选择规则。
10. 不在本 SPEC 中顺手修复所有历史漂移（`status` 的 `'probation'` 注释与 `'candidate'` 落盘差异、`derivedFromPainIds` 存 `candidateId` 的命名漂移等只记录、不扩大面）。

---

## 2. 调查基线与核实证据

### 2.1 调查方法与只读声明

本次调查采用三路并行只读审计（生成与归属字段链、审批/激活/规则身份链、历史方案与实验证据）+ 主上下文对关键代码逐行复核：

- 工作树在调查开始前已有其他任务的未提交改动（如 `packages/pd-console/...`、`packages/create-principles-disciple/...`、`docs/case-studies/...` 等）。本次调查未修改、未清理、未暂存其中任何文件；本交付只新增这一份设计文档。
- 核查了 `AGENTS.md`、有效 ADR、`DOMAIN_MODEL.md`、`GLOSSARY.md`、公开及归档 SPEC、2026-06 实验报告与 spike 结果文件、生产代码与测试引用。
- 执行了计划态错误经验路由（Pass 1，只读）：

  ```bash
  npm run error:context -- --paths packages/principles-core/src/runtime/diagnostician-output.ts,packages/principles-core/src/runtime/internalization/diag-router-runner.ts,packages/principles-core/src/runtime/candidate-intake-service.ts,packages/principles-core/src/runtime/adapter/principle-tree-ledger-adapter.ts,packages/principles-core/src/runtime/types/principle-schema.ts,packages/principles-core/src/runtime/principle-tree/ledger-codec.ts,packages/principles-core/src/principle-tree-ledger.ts,packages/principles-core/src/runtime/store/commit/diagnostician-committer.ts --signals "coreAxiomId groundedOnCorePrincipleIds principle lineage hierarchy scope reuseEvidence ledger schema"
  ```

  实际输出：**EP-03 HIGH（score 14）**，**EP-01 MEDIUM（score 2）**，**EP-05 MEDIUM（score 2）**。结合语义判断补充 **EP-02 / EP-06 / EP-07 / EP-08 / EP-09**，对应验证条款见 §8。

### 2.2 治理与 ADR 状态基线

| 规范 / ADR | 当前状态 | 对本方案的硬约束 |
| --- | --- | --- |
| `AGENTS.md` §1 | 宪法 | PD 拥有 Owner 相关证据、可审阅原则提案、Owner 批准/拒绝/归档、可逆激活；**不拥有脱离 Owner 的自主价值决策**。Pain 是定位/触发器，不等于完整数据单元。 |
| `AGENTS.md` P2.1 | 宪法 | **Connection Before Creation**：已有能力只缺信息流连接时，先接连接，不新建子系统。 |
| `AGENTS.md` P4 / P7 | 宪法 | 不为 lifecycle、approvals、activation、Owner decisions、lineage 等建第二真相；read model 不得变成写权威；不投机建 registry/factory/flag。 |
| Clean-Slate（`AGENTS.md` §2A） | 现行纪律 | 变更契约使新契约成为单一当前路径，同改动移除旧路径；未经明确书面 Owner 批准不加 `legacy/compat/fallback/backfill` 或历史迁移代码（批准须写明变化轴、owner consumer、退役条件）。不授权物理删除活跃治理证据。 |
| ADR-0014（MVP-first） | Accepted | `prompt / defer_archive / code_tool_hook` 为 MVP-Core；`skill` 为 MVP-Quiet/Stretch；`model_training` 为 MVP-Gone。真实代码中 `skill` writer 未接入审批，`model_training` 已不在 `InternalizationChannel` 联合类型内（[peer-runner-contracts.ts:67-75](../../packages/principles-core/src/runtime/internalization/peer-runner-contracts.ts#L67-L75)）。 |
| ADR-0017（Ledger 单一实现） | Accepted | parse/serialize、mutation、类型各有唯一 owner；plugin 仅薄 re-export；所有 sync/async mutation 持有 `<ledger>.lock`。当前实际 codec 路径是 `src/runtime/principle-tree/ledger-codec.ts`、类型是 `src/runtime/types/ledger-store.ts`（ADR 表格里写的 `runtime-v2/...` 是旧路径，[ledger-schema-diff.test.ts:28-29](../../packages/principles-core/tests/ledger-schema-diff.test.ts) 按实际路径守卫）。 |
| ADR-0022（Owner 身份） | Accepted（含 2026-11-13 Accepted Amendment） | 复用单一 Owner 身份解析；Owner 是安装级人的身份，不用目录/机器名代替。涉及 Owner 决策的 ADR，Agent 只能起草 Proposed，标 Accepted 必须引用真实 Owner decision evidence。 |
| ADR-0027（干预证据契约） | **Proposed**（部分 Phase 1 表已在代码中存在） | Approval permits use ≠ Activation ≠ Delivery ≠ Applied ≠ Effective；digest 不授予批准；标识不替代内容快照；不自动 Revision / merge / split。不能因局部表已存在就宣称 ADR 已 Accepted。 |
| ADR-0028（Owner 资产与演化） | **Proposed**（未迁移，不取代 ADR-0017） | 目标形态 `Owner → Principle → immutable Revision` + `Binding → exact Revision`；同一行为目的改内容 → 同 Principle 新 Revision；不同行为目的 → 新 Principle；禁止隐式替换 Activation；`merge/split` deferred。 |
| ADR-0031（任务/修复生命周期统一） | Accepted — OWNER_APPROVED；Phase 1 authorized（Phase 2–7 各自另行门禁） | **不得把 `dependencyTaskIds` 当作一般因果父子证明**（§5 约束 6 / §6 解释）；不新建第二任务状态机；权威从可验证持久证据链推导。 |
| `DOMAIN_MODEL.md` / `GLOSSARY.md` | `LOCKED-ONTOLOGY` | 新增/改义术语**先更新两文档并通过既有 ontology 评审**，再落 schema/代码；PR 同步受影响契约；禁用 `Law / Doctrine / Guideline / Wisdom / PolicyRule / Internalization Route` 等核心命名。 |

### 2.3 当前生产链精确事实

#### 2.3.1 诊断链与字段断点

**【代码事实】** 生产只有 split 诊断链（`SplitDiagnosticianRunner`），`diagnostician_split_pipeline` flag 已退役，配置里残留会被当 unknown key 告警（[pd-config-sparse-bootstrap.test.ts:150-157](../../packages/principles-core/src/runtime/config/__tests__/pd-config-sparse-bootstrap.test.ts#L142-L149)）。

| 阶段 | Runner / taskKind | `pi_artifacts` 内容 | 关键归属字段状态 |
| --- | --- | --- | --- |
| A Root Cause | `DiagRootCauseRunner` / `diag_rootcause` | `DiagRootCauseOutputV1` + 服务端 `evidenceVisibility` 等投影；`pi_artifacts.artifact_kind='principle'` | prompt 有 core grounding，但输出 schema **无** `groundedOnCorePrincipleIds` |
| B Distiller | `DiagDistillerRunner` / `diag_distiller` | `composeDistillerArtifactContent` **白名单投影**：含 `abstractedPrinciple`、`rationale`、`groundedOnCorePrincipleIds`、`scope`、confidence 等 | `groundedOnCorePrincipleIds` 元素经 `isCorePrincipleId` 校验（拒 `T-99`），**允许空数组**；prompt 注入全部 10 个 T-id（不区分 foundational / operating） |
| C Router | `DiagRouterRunner` / `diag_router` | V2 裸输出（`DiagnosticianOutputV2`）+ envelope（`trustedContextReceipt`、`associationValidation`、`intentSnapshot`、`evidenceVisibility`） | `postFetchTransform` 只对 `kind:'principle'` 确定性注入 `abstractedPrinciple`（[diag-router-runner.ts:872-912](../../packages/principles-core/src/runtime/internalization/diag-router-runner.ts#L872-L912)）；**不注入** `scope` 或 `groundedOnCorePrincipleIds`；V2 schema 根与各 variant 均 `additionalProperties: false` |

**【代码事实】** 从 Stage C 到 Ledger 的进一步事实：

1. `SqliteDiagnosticianCommitter.commitSync` 在单个 SQLite 事务中写 `artifacts`（kind `'diagnostician_output'`）、`commits`，并为每条 recommendation（含所有 5 种 kind）写 `principle_candidates`：`title = rec.description.slice(0,200)`、`description = rec.description`、`abstracted_principle = rec.abstractedPrinciple ?? null`、`source_recommendation_json = JSON.stringify(rec)`（[diagnostician-committer.ts:225-254](../../packages/principles-core/src/runtime/store/commit/diagnostician-committer.ts#L225-L254)）。
2. `CandidateIntakeService` 只让 `recommendation_kind === 'principle'` 进入原则账本；其余 kind 返回 `refused/non_principle_kind`（[candidate-intake-service.ts:838-849](../../packages/principles-core/src/runtime/candidate-intake-service.ts#L838-L849)）。
3. 严格 V2 来源（`STRICT_V2_PROVENANCE_TASK_KINDS = {'diagnostician','diag_router'}`）会走 `#verifyDiagnosticianV2Provenance`，但它返回的是 `text: matched.description`（第 1756 行）。非严格路径的 `extractIntakeRecommendation` 先调宽松的 `validateRecommendation`（[candidate-intake.ts:225-242](../../packages/principles-core/src/runtime/candidate-intake.ts#L225-L242)），由于 `abstractedPrinciple` 在识别字段列表里，`kind:'principle'` 的 V2 JSON **会在第 375 行提前 return**，根本走不到后面的 `normalizeDiagnosticianRecommendation`（第 298–303 行本来会把 `description` 映射为 `text`）——结果返回对象没有 `.text`，随后 `recommendation.text || candidate.description` 同样落到 `description`。
4. 构造 `LedgerPrincipleEntry` 时写 `status:'probation'`，但适配器 `expandToLedgerPrincipleStatic` 落盘时写死：
   `status:'candidate'`、`scope:'general'`、`priority:'P1'`、`derivedFromPainIds:[candidateId]`、`ruleIds:[]`、`conflictsWithPrincipleIds:[]`，**不写** `coreAxiomId / domain / supersedesPrincipleId`（[principle-tree-ledger-adapter.ts:70-96](../../packages/principles-core/src/runtime/adapter/principle-tree-ledger-adapter.ts#L70-L96)）。`entry.title`、`sourceRef`、`artifactRef`、`taskRef` 都不作为独立字段落盘。
5. Console `PrinciplesConsoleModel.ts` 本地声明了 `PrincipleScope = 'general' | 'domain'` 和 `VALID_SCOPES = ['general','domain']`（第 45、187 行），即使磁盘写入了 `'scenario'`，也会被读成 `'general'`。core 的 `PrincipleScopeSchema` 本身已含 `'scenario'`（[principle-enums.ts:32-38](../../packages/principles-core/src/runtime/types/principle-enums.ts#L32-L38)）。

#### 2.3.2 账本物理结构、锁与并发边界

- 路径：`<workspace>/.state/principle_training_state.json`（不是 `.pd/state.db`；SQLite 在 `<workspace>/.pd/state.db`）。
- JSON 混合形状：顶层平铺 legacy `trainingStore`（`updateTrainingStore` 当前生产零调用，仅存留保留）+ `_tree`：
  `{ principles, rules, implementations, metrics, lastUpdated, ruleCandidateBindings? }`。
- `parsePrinciples` 用 `{...value}` 保留额外键并规范化数组，`parseTree` 对 `ruleCandidateBindings` 做严格 parse 并保留 `_tree` 其他顶层键（[ledger-codec.ts:84-154](../../packages/principles-core/src/runtime/principle-tree/ledger-codec.ts#L84-L154)）。
- `mutateLedger` 在跨进程锁内 read-modify-write，原子写（临时文件 + rename），损坏/不可读文件抛 `LedgerIntegrityError` 拒绝覆盖。
- **已存在的并发保护陷阱（直接适用于本设计）**：`saveLedger` 采用 caller 的 `load→modify→save` 树快照合并，但它专门通过 `treeWithoutBindingAuthority` 剥离 caller 快照里的 `ruleCandidateBindings`，强制保留锁内当前值（[principle-tree-ledger.ts:267-287](../../packages/principles-core/src/principle-tree-ledger.ts#L267-L287)，对应 ERR-168）。若新增 `_tree.principlePlacements` 而不更新这一剥离逻辑，`pruning-read-model.ts` 的 `removeOrphanReferencesFromLedger`（调用 `saveLedger`）会用旧快照**静默抹掉并发写入的 Owner 归属决定**。

#### 2.3.3 复用（Reuse）的真实规则

- 默认 `reuseEvaluation.enabled = true`（[pd-config-defaults.ts:121-123](../../packages/principles-core/src/runtime/config/pd-config-defaults.ts#L121-L123)）；生产路径注入的是 `reuseRecommendation`（`createReuseRecommendationHook`），**不是** `reuseDecision`（生产注入 0 处）。代码中“`not_configured` 是 current production shape”等注释已过时。
- 候选池只取 `status ∈ {candidate, probation, active}` 的 Ledger 原则，用词法 bigram/词元重叠做 Top-3 shortlist（`minScore = 0.15`），再调 `ReuseEvaluationRunner`（`PiAiRuntimeAdapter`）。比较用 claim 是 `recommendation.text || candidate.description`（即当前为 `description`）。
- 语义 LLM **从不自动执行 reuse**：`reuse` 且命中 shortlist 时写 `admission_json.processing = { state:'awaiting_owner', blockedReason:'reuse_pending_owner' }`（park，不写账本）；`create / uncertain / unavailable / 幻觉 ID` 一律继续 CREATE（Owner OD-PRI917-05 规则 4：评估失败不得阻塞学习）。
- Owner 裁决生产入口只有 CLI `pd candidate review --decide reuse|create`（带 `--reason` 和 `--principle-id`）；`pd-console/src` **没有**执行 reuse 决策的路由。`reuse` 成功把 `reuseEvidence` 追加到已有原则，不新建原则；`create` 跳过 LLM 语义门禁，但仍会被 exact-dedup 重定向。
- **生产唯一不经 Owner 自动落 reuse 的路径是 exact-dedup**：normalized text 相同且状态符合时，`addPrincipleToLedger` 锁内返回旧条目，`CandidateIntakeService` 在锁外追加 `actor: { kind:'ai_owner', id:'exact-dedupe-guard' }` 的 `reuseEvidence`。
- **T-NN 混账冲突链（【代码事实】推演）**：
  - `readTrustedPrinciples()` 只看 `status`（[principle-tree-ledger-adapter.ts:534-550](../../packages/principles-core/src/runtime/adapter/principle-tree-ledger-adapter.ts#L532-L548)），不排除 `T-01`；但关联校验要求 `canonical_principle` 目标过 `isCanonicalBindingPrincipleId`（UUID v1–v5 正则，[rule-candidate-binding.ts:124](../../packages/principles-core/src/runtime/principle-tree/rule-candidate-binding.ts#L109)）。
  - `readReusablePrinciples` 和 `findExactDuplicatePrinciple` 也不排除 `T-NN` 行。若复用或 exact-dedup 落到 `T-01`，`appendReuseEvidence('T-01', ...)` 本身只查 key 存在、允许写入；随后 `resolveCandidatePrincipleIdentity` 在第 195 行因 `T-01` 非 UUID 返回 `unresolved(target_ineligible)`，bridge 会把候选置为 `awaiting_owner` 且 `blockedReason='candidate_identity_target_ineligible'`。这是本方案必须在入口处设防的实证理由。

#### 2.3.4 审批、激活、规则与运行时读取的不变量

1. **四轨权威分开**：
   - `Ledger.Principle.status`：JSON 资产标签（intake 实际为 `candidate`；Console 批准后 `upgradeLedgerPrinciple` 可能在 SQLite 之后非致命地改成 `'active'`，CLI approve 不做这步）。它不代表正在运行，也没有 `deactivated` 值。
   - `approvals`：`(artifact_id, channel)` 审批工作流（可变，可 `resetToPending`），审批对象不是 `principle_id`。
   - `activations`：当前物化通道激活行（`deactivated_at`、`action`、`target_ref`）；Prompt reader 直接按 `channel='prompt' AND action='prompt_activate' AND deactivated_at IS NULL` 读取，**不查 Ledger `status`，也不逐轮核对 `approvals.artifact_digest`**；`approvals` 在 reader 里只用来标 `authority='owner'` 或 `'system_policy'`。
   - `activation_decisions` + `activation_control_states` + `global_rulecode_pauses`：RulePolicy 执行权威的 digest 绑定、enforcement、安全隔离与全局暂停。RulePolicy gate 按 `verifyPiArtifactRowDigest` 核对不可变 decision 中的 digest，篡改即跳过。
2. **撤销没有通用级联**：普通 `deactivateActivation` 只停指定 `activation_id`；Ledger `archivePrinciple` 只改 JSON `status`，不停激活；`ruleCandidateBindings` 撤销（`revoke`）明确返回 `runtimeDeactivated: false, inFlightOperationsMayComplete: true`。
3. **正式 Principle 身份是 UUID 且需与当前候选解析一致**：`pi_artifacts.source_principle_id` 是单个标量列（DDL 不限制 UUID，但激活边界的 `resolveLedgerActivationId` / `canonicalLedgerPrincipleId` 强制 UUID、Ledger 成员存在、与候选身份/receipt 一致）。`lineage_artifact_ids` 只是上游 artifact ID 数组，不能用来声明多父权限身份。
4. **规则—原则关系的三层权威不可混用**：
   - `ruleCandidateBindings`：Owner 显式 `bind / revoke` append-only 权威（只能 `bind→revoke→bind` 交替，且必须有 CAS 与 digest）。
   - `source_principle_id` + `identityResolution`：工件产出时盖章的身份快照；激活边界会重读当前绑定，过期回执 fail closed。
   - 模型 `principleAssociation` → `source_declared_relation` shadow：只读建议（`authorizesGeneration: false`），仅供预填，不写绑定、不触发 Scribe/激活。
5. **RulePolicy 身份字段不能当树节点外键**：`ruleId = policy_<hash(principleId:versionSequence)>` 随版本变；`ruleLineageId` 初始生成按同 `source_principle_id` 扫所有规则工件复用（可能跨多个规则候选共享序列）；`Ledger.tree.rules` 当前生产无 `createRule` 调用方，也不是 RuleHost gate 的数据源。
6. **Native Prompt 读取与预算**：
   - 三宿主统一走 `shared_render`；Native 按 `activated_at ASC, activation_id ASC` 基础序，OpenClaw 有有效 roundKey 时用 `fair_rotation_v1`，Codex/WorkBuddy 无 roundKey 用 `legacy_fifo_prefix_v1`。
   - 预算按完整渲染 directive 的精确边际 UTF-16 字符数计费；`resolvePromptBudget` 优先 operator_declared，其次可信 host 窗口 / Pi catalog，fallback 为 `PROMPT_BUDGET_FALLBACK_CHARS`（等于 `RUNTIME_PRINCIPLE_BUDGET` = 10000 字符；2026-12 v3 校准后基准 `PROMPT_BUDGET_BASE_CHARS = 10_000`、参考窗口 `PROMPT_BUDGET_REFERENCE_CONTEXT_WINDOW_TOKENS = 200_000`，动态公式 `clamp(floor(10000*W/200000), 1250, 16000)`，下限 1250、上限 16000，见 `packages/principles-core/src/runtime/activation/prompt-budget-policy.ts:77-101` 与 `prompt-budget-policy.ts:215-223`）。**Native 完全不按 `domain / scope / coreAxiomId` 过滤或排序**。
   - Adaptive native-gap 默认 flag OFF，只在已激活但 Native 未装入的候选中挑目标，且受 authority/mandatory 白名单、二次核验与基线回退保护；它从不从未激活的 Ledger 原则里捞新原则。
7. **修改树归属不会修改运行时提示词内容**：Prompt 注入正文来自被激活 `pi_artifacts.content_json` 的 `text` 或 `principleDraft.statement`（`resolvePrincipleFromArtifact`），不是读 Ledger `Principle.text`。因此改 Ledger 归属或 Ledger `text` 都不会让已激活工件“自动跟着变”。

### 2.4 历史方案、实验与非目标证据

1. **2026-04-06 原始“原则树”**（git `10516f6b6:docs/architecture-governance/PRINCIPLE-TREE-ARCHITECTURE.md`）：定义的是 `Principle（树根）→ Rule（树干）→ Implementation（树叶）`，并写明 `conflictsWith / supersedes` 横向边；当时路线图中 Rule CRUD 关联还是未完成项。它从未定义“父原则 → 子原则”的分类树。
2. **`DOMAIN_MODEL.md`（LOCKED-ONTOLOGY）**：同时写了 `Principle → Rule → Implementation` 主干和 `Core Principle / Domain Principle / Scenario Principle` 类型表，但 schema 只有 `scope: general|domain|scenario`（Console 还少 `scenario`）和单值 `coreAxiomId?`，无 `parentPrincipleId`。
3. **2026-06 Q6 与 ADR-0014 Amendment**：明确指出 `DiagnosticianContextPayload` 没有核心公理字段，原则在“真空中”生成，并批准只为诊断 grounding 引入 Core Registry（不是恢复全局 Thinking-OS 注入宿主 prompt）。
4. **2026-06 3-arm 对比实验**（`$PD_PRIVATE_DOCS_DIR/plans/2026-06-diagnostician-split/05-comparison-report.md`（私有归档，公开仓库已于 PR #3187 清理））：
   - SenseNova 6.7 Flash-Lite（14 样本）：Arm 1 monolith 抽象度 `4.07`、Arm 2 grounded monolith `4.14`、Arm 3 split `4.71`（Δ `+0.64`，未达 `+0.7`），完成率 `100%`，编造公理 `0`；严格统一判定 `NO-GO`。
   - DeepSeek V4 Flash：抽象度提升 `+2.35`、编造公理 `0`、完成率 `93%`。
   - **限制**（报告 §Evaluation Limitations 自承）：14 样本中 Design 占 9（64.3%），R14/R15 为配置验证元测试；`abstractionQuality` 是基于惩罚 `.ts`/`always` 等词项的启发式分数，**不等于人工质量判断**。
   - **Owner 后续决定**：override 为强模型 `GO`，并于 2026-06-12 明确拒绝保留 monolith + split 两套并行实现，删除 monolith，只保留 split。报告没有给出“把原则挂到某个公理下是否符合 Owner 判断”的准确率数据。
5. **Purification SPEC**（[principle-purification.md](principle-purification.md#L381-L397)）：Non Goals 明确不做 Resolver/Selector、不做语义去重/存量合并/embedding、不做生命周期 cap/LRU、不执行 migration、不删数据、不新建 Rule/Prompt/Implementation registry；G4 要求**零新 SSOT**。（注：该 SPEC 早期“无条件写 ledger”的现状描述已被后续 `kind` 门禁取代；Non Goals 中“不另建权威、不做自动合并”的方向仍与后续契约一致。）
6. **PRI-917 Reuse SPEC（已归档，git `83704a2ba^` 可读）与 Owner 决策**：
   - v0.1 Non-Goals：明确 `No embedding, vector store, knowledge graph, new retrieval service, background indexing, semantic merge, Principle text modification, Principle versioning, historical cleanup/migration, second Principle identity source, parallel ledger, parallel approval system, new SSOT`；明确 **No `EXTEND` / `MERGE` / `REWRITE` / auto archive / auto delete**。
   - v0.3.3 §13 Non Goals：Embedding Retrieval、Vector Database、Automatic AI Owner Approval 等均列为不做。
   - `OD-PRI917-05`（2026-09-30，Owner）：自动路径只让语义 evaluation 产生 recommendation；推荐 `reuse` 时挂起等 Owner；`create/uncertain/失败` 降级创建；`reuseEvaluation.enabled=false` 完全恢复旧行为。**“机器不能 reuse、不能 create decision”**。

### 2.5 已核实的文档/注释漂移（实现时不得照抄旧注释）

| 来源 | 声称 | 代码事实 |
| --- | --- | --- |
| `candidate-intake.ts:28, 108` 注释 | intake `status` 固定 `probation` | entry 类型是 `probation`，但 adapter 落盘写 `'candidate'`；`existsForCandidate` 回放又返回 `'probation'` |
| `candidate-intake.ts:341` 注释 | `existsForCandidate` 按 `sourceRef` 匹配 | `sourceRef` 不落盘；实际按 `derivedFromPainIds.includes(candidateId)` 匹配 |
| `diag-router-runner.ts:855` 注释 | Stage C selects recommendation KIND and scope | V2 recommendation schema 不允许 `scope` |
| `candidate-intake-service.ts:974` 注释 | 默认 production `not_configured` 不接 hook | 生产多数路径默认注入 `reuseRecommendation`，`reuseEvaluation.enabled` 默认 true |
| `routing-policy.ts` 相关 2026-06 评审辩解 | `coreAxiomId` boost 当时 live | 今天 `bootstrap-rules`/`evolution-reducer` 已删，`ensureCorePrinciples` 与 `recommendLifecycleRoute` 均无生产调用方 |
| `PrinciplesConsoleModel` `VALID_SCOPES` | 覆盖 PrincipleScope | 漏了 `'scenario'`，会把 `'scenario'` 读成 `'general'` |
| `GLOSSARY.md:59` / `DOMAIN_MODEL.md` | `P_001` 主键示例、旧 5 通道默认自动激活 | Ledger 正式 ID 是 UUID；PRI-811 Phase B 后所有新激活均须 Owner approval |

### 2.6 调查未能证明的事项（诚实边界）

- 本机常规默认路径（仓库根、`~/.openclaw/workspace`、`~/.pd`）下未发现可直接抽样的真实 `principle_training_state.json` / `state.db`，因此**没有编造当前线上账本条数、归属非空率或重复率**。Owner 若在自定义 workspace 有真实账本，实施前 Phase 0 可用只读脚本统计，无需先授权写库。
- 没有人工盲评证据证明 Stage B 的 `groundedOnCorePrincipleIds` 作为“归类标签”有多准（0 编造 ID 只证明 ID 在 `T-01..T-10` 内，不证明语义选得对）。
- Prompt reader 当前存在“不核对 `approvals.artifact_digest` 即读已激活 artifact”的实现现状，`runtimeDeactivated` 查询也只覆盖部分 `target_ref` 形式——本方案**不依赖它们做任何归属正确性保证**，也不在本 SPEC 顺手修改这些既有边界。

---

## 3. 术语消歧与本体边界（Ontology 前置）

`DOMAIN_MODEL.md` 与 `GLOSSARY.md` 为 `LOCKED-ONTOLOGY`。Phase 0 必须先提交并评审以下术语修订，再动 schema：

| 术语 | 本方案唯一定义 | 必须区分的既有概念 |
| --- | --- | --- |
| `CorePrinciple`（内置核心公理） | 代码常量注册表 `CORE_PRINCIPLES` 的条目，`id` 为 `'T-01'..'T-10'`，自带 `layer: 'foundational' \| 'operating'`。是只读全局语义锚点，不是工作区治理对象。 | 不是 DOMAIN_MODEL 散文里“Core Principle（宪法级原则类型）”的实例化账本行，也不进入 `_tree.principles`。 |
| 核心公理锚点（`coreAxiomIds`） | 归属记录中的一个字段：合法 `CorePrinciple.id` 的数组（长度 0～10，按注册表顺序规范化、无重复）。**不是独立实体类型，不建 Anchor 表。** | 不等于 Ledger `Principle.coreAxiomId`（历史单值字段，本方案不写），不等于 `violatedPrinciples[].principleId`（“被违反的原则”，语义方向相反）。 |
| `PrinciplePlacement`（原则归属关系） | 针对某个工作区 UUID `Principle.id` 的组织归属决定：包含 `coreAxiomIds` 与可选 `parentPrincipleId`。表达“它在概念结构上放在哪里”，不表达身份来源，也不表达运行权限。 | 不是 provenance/lineage（来源证据链仍在 artifact / reuseEvidence），不是 `ruleCandidateBindings`（规则候选绑定），不是 ADR-0028 的 `Binding`（工作区/Agent/通道使用授权）。 |
| 归属记录版本（`versions[]` 元素） | 某条 `PrinciplePlacement` 历史中的一个不可变版本快照（`version` 从 1 递增）。 | **不是** ADR-0028 或 `revision_epoch` 的“内容 Revision / ArtifactVersion”。因此字段名特意用 `versions` 而不是容易混淆的 `revisions`，文档中一律称“归属版本”。 |
| `parentPrincipleId`（细化父原则） | 可选的**另一个工作区 UUID 原则**，语义仅为 `refines`（该原则的行为目的明确收窄于父原则）。v1 **只能由 Owner 显式设置**，每个原则至多一个。 | 不是内容修订（同一行为目的的修订仍属同一 Principle 的新工件/未来 Revision），不是 provenance（一条原则可有多个痛苦/候选来源），不是 `supersedesPrincipleId`（替代关系）。 |
| 逻辑根（Logical Root） | 只读投影 DTO 中的虚拟根节点（`kind: 'logical_root'`），其直接分支为 `CORE_PRINCIPLES`。 | 不是 `Principle` 行，不进数据库/JSON 账本，不接受作为 `parentPrincipleId` 或激活目标。 |

---

## 4. 被否决方案与否决理由

本节不仅列结论，还给出具体证据，并区分**“任何阶段都不应做”**与**“当前证据不足，推迟而非永久禁止”**。

### 4.1 五个顶层候选架构对比

| 方案族 | 核心形态 | 组织质量 | 运行时安全 | 单一真相/最小面 | 结论 |
| --- | --- | --- | --- | --- | --- |
| F1 纯平铺 + 过滤标签 | 不改存储结构，只加筛选 | 看不到根到叶的生长，跨候选关联仍弱 | 高 | 高 | **否决作为完整答案**（底层资产集合保留，但不能只停在这） |
| F2 严格单根单父分类树 | 每原则强制唯一父，Core→Domain→Scenario 固定层级 | 形式上最像树，但强行切开多父原则、制造中间层 | 若不与运行挂钩则尚可 | 低（强迫误分类） | **否决** |
| F3 自上而下裂变 + 运行时继承树 | 模型从根裂变子原则，子原则自动继承激活/通道/权限 | 视觉生长最快，但空洞且错误放大 | **极低（破坏治理核心）** | 低 | **永久否决** |
| F4 独立图谱/向量/新表服务 | 新 placement DB、图数据库或 embedding 索引管关系 | 灵活 | 取决于实现 | **极低（新 SSOT / 跨库一致性 / 违反 PRI-917 与 Purification 非目标）** | **否决** |
| **F5 核心锚定 + 双权威归属投影（推荐）** | 逻辑根外置；Stage B 派生模型建议；Owner 归属 append-only 入既有账本；可选单 UUID 细化父；运行时隔离 | 能自然生长，又保留多父与未分类的真实状态 | **高（不碰激活/审批）** | **高（无新文件/表，回溯既有 artifact 不复制数组）** | **推荐** |

### 4.2 逐项否决清单（R-01～R-17）

| 编号 | 被否决方案 | 为什么不这样做（代码 / 实验 / ADR 证据） | 处置级别与重议条件 |
| --- | --- | --- | --- |
| **R-01** | 只维持平铺账本，靠时间/状态过滤解决“原则散”的问题 | 账本已用 `addPrincipleToLedger` 做 exact 去重和语义 Reuse Gate，但落库原则仍以 UUID 平级增长；Stage B 的 `groundedOnCorePrincipleIds` 与 `scope` 完全不进入资产组织。过滤只能回答“什么状态”，回答不了“这条经验在补哪条核心能力的哪块边界”。 | **否决作为完整方案**；平铺字典仍保留作为资产存储容器。 |
| **R-02** | 严格单根单父树：强制 `parentPrincipleId` 必填，固定 `Core → Domain → Scenario` 三层深度 | (1) `DiagDistillerOutputV1` 的 `groundedOnCorePrincipleIds` 是数组且允许空数组（契约明确无适用公理时必须 `[]`）；强制单父必迫使模型硬贴标签。(2) `CorePrinciple.layer` 是 `foundational/operating`，与 `scope` 的 `general/domain/scenario`、DOMAIN_MODEL 的 Core/Domain/Scenario 散文表是三套不同维度；固定三层会为了凑深度造空洞中间节点。(3) 很多场景同时属于证据、可逆安全两个公理。 | **否决**；改为 `coreAxiomIds` 多锚点 + 可选单 `parentPrincipleId` 细化。 |
| **R-03** | 把 T-01～T-10 作为 10 行播种进 `_tree.principles`，让真实原则直接 parent 到这些行 | 会正面撞上 `isCanonicalBindingPrincipleId` 的 UUID 门禁、`Console` 的 `isCorePrincipleId` 隐藏/拒绝治理规则、reuse/exact-dedup 非 UUID survivor 导致的 `target_ineligible` 卡死（见 §2.3.3）。同时 `core-principle-registry.ts:18-25` 明确写“预发布语义重置不原地迁移旧 workspace”，历史播种行可能还是旧文本语义。AGENTS §8.3 禁止恢复退役 bootstrap。 | **永久否决**。逻辑根与 Core 节点只在只读 DTO 中，归属用 `coreAxiomIds` 引用注册表。 |
| **R-04** | 给 `Principle` 加 `parentPrincipleIds: string[]`（多父 UUID 数组）统一表达公理、领域和细化关系 | 把三种不同语义混成一个数组：(a) 指向 Core 的 `T-NN` 与指向工作区原则的 UUID 类型混杂；(b) `pi_artifacts.source_principle_id` 和 `resolveCandidatePrincipleIdentity` 只承认单一 canonical UUID 身份，多父 UUID 极易被下游误读为多归属身份并触发 `ambiguous`；(c) 多父细化图的环检测和遍历没有唯一规范路径。 | **否决**；拆成 `coreAxiomIds`（0..N 外部 T-id 引用）与单个可选 `parentPrincipleId`（0..1 内部 UUID 细化）。 |
| **R-05** | 自上而下生成：让 LLM 读取 T-01～T-10 后自动为每个公理裂变子原则、子原则再裂变孙原则 | 违反 AGENTS §1“基于痛苦/行为偏差证据学习”和“不拥有脱离证据的自主价值扩张”。Distiller 现行 prompt 专门拒绝 `"always be careful" / "follow best practices"` 这类空洞原则。2026-06 实验里强模型的提升来自“真实痛苦根因 → 抽象蒸馏 → 载体路由”的输入分解，不是凭空写公理目录。自上而下裂变会制造大量无新证据支撑的“看上去很像原则”的条目。 | **永久否决**作为生成机制；公理只做自下而上蒸馏的锚点。 |
| **R-06** | 树继承权限：子原则自动继承父原则的激活、审批、通道或绑定；父归档则子树全部停用 | 直接违反现有运行时权威：激活资格由 `activations`（以及 RulePolicy 的 `activation_decisions` digest/enforcement、`activation_control_states`）决定，审批是 `(artifact_id, channel)` 级；当前普通撤销、归档、解绑本来就**不通用级联**。ADR-0028（即便是目标提案）也要求 Binding 钉住 exact Revision、禁止隐式 cutover、生命周期分开。若树自动下放权限，会出现“子原则文本从未经过 Owner 审阅却在强制拦截工具调用”的严重事故。 | **永久否决**。任何未来运行时变更都必须编译为针对具体 artifact 的显式 Approval / Binding / Activation 原子操作。 |
| **R-07** | 把 `groundedOnCorePrincipleIds` 和 `scope` 加进 Stage C V2 schema，经 `postFetchTransform` 复制到 recommendation，再落 `principle_candidates` 列、再落 Ledger 字段 | 这些值已经在 Stage B `pi_artifacts.contentJson` 持久化，且 Stage C `trustedContextReceipt.predecessorDigests` 已保存精确 `{artifactId, contentDigest}`。跨 4 层 schema 复制同一个数组只会增加同步/漂移面和 transform 复杂度，制造“第二份当前真相”（P4）。`postFetchTransform` 现有的 `abstractedPrinciple` 注入是输出契约必须且 Stage C 禁改文本所需，不构成把每个元数据都复制一遍的理由。 | **否决字段复制路线**；采用 receipt + `piArtifactStore.getArtifactById` 精确回溯单一原件。 |
| **R-08** | 从 V2 `violatedPrinciples[].principleId` 提取核心公理 ID 作为新原则的归属 | 极性相反且不可信：`violatedPrinciples` 表示“本次失败违反了哪条既有原则”，不是“新提炼原则受哪条公理启发”；schema 对 `principleId` 只要求非空字符串，`DefaultDiagnosticianValidator` 不校验 `isCorePrincipleId` 也不校验 UUID，模型可以把任意 `T-01` 写进去。 | **否决**。归属只来自 Stage B `groundedOnCorePrincipleIds` 或 Owner placement。 |
| **R-09** | 复用现有 `Principle.coreAxiomId` 字符串存归属（取第一个 T-id 或只支持单公理） | 基数不匹配（丢多公理信息）；该字段是未约束字符串（无 registry 校验），历史上写它的 bootstrap 已退役；`routing-policy.ts` 仍保留按 `coreAxiomId` 给 code/skill 加 boost 的硬编码（且把当前语义为 `Pain As Signal` 的 `T-08` 绑到旧 governance code boost）。今天虽是死代码，但把新数据写进它等于重新激活未经评审的旧耦合。 | **否决写入 `coreAxiomId`**；在独立的 `PrinciplePlacement` 类型里使用经过 `isCorePrincipleId` 校验的 `coreAxiomIds`。 |
| **R-10** | 在 Ledger 归属树中冗余物化一份模型建议副本（与 Owner 决定存进同一记录集合、靠字段区分），或者让模型自动 reuse/自动确认归属 | 违反 PRI-917 `OD-PRI917-05`“机器不能 reuse、不能 create decision”和 AGENTS“不拥有脱离 Owner 的自主价值决策”。冗余落盘后，建议就成为第二份会过期的模型事实副本；与 Owner 决定同表同形还容易让后续读取方忽略标签误当已确认治理结论。注意：模型建议的**原件**本来就已持久化在 Stage B `pi_artifacts` 中，我们否决的是**再抄一份进归属账本**，不是否定原件。 | **否决冗余物化模型建议**。模型建议原件留在既有 Stage B `pi_artifacts`（SSOT），归属视图只读实时派生；`_tree.principlePlacements` 只收经过身份登记的 Owner 请求。 |
| **R-11** | 新建 SQLite `principle_placements` 表、独立 `placement.json` 文件、图数据库或向量/embedding 索引 | 违反 P4 零新 SSOT、ADR-0017 账本权威和 Purification G4；另建存储面后若还要同步任何资产字段，会引入跨文件/跨库部分成功窗口。Clean-Slate `state.db` baseline 为 `004` 且不做临时迁移分支。PRI-917 与 Purification 明确把 vector DB / embedding / knowledge graph / new SSOT 列为 Non Goals，并记录当时实证结论是“缺的是连接不是召回/能力”。（同时说明：把存储留在 `_tree` 不等于必须让公共 `parseTree` 对归属畸形抛错，失败域隔离见 R-16。） | **否决**。Owner 归属决定作为类型化子命名空间放入既有 `_tree`，复用同一 `<ledger>.lock` 文件锁，并按 `mutateRuleCandidateBinding` 模式只在真实追加时写文件；模型建议从 `pi_artifacts` 原件只读派生。 |
| **R-12** | 自动 `merge / EXTEND / REWRITE` 文本，或在自动 `reuse` 时顺便把旧原则文本改掉并迁移所有子节点/激活 | PRI-917 v0.1 明文禁止 `EXTEND/MERGE/REWRITE`；`OD-PRI917-05` 规定语义 reuse 须 Owner 裁决、评估失败降级 create。自动改文本会使已激活工件（prompt 读 artifact content、规则核对 artifact digest）与新文本脱节，或触发规则 digest mismatch 而静默停执行。ADR-0028 把 `merge/split` 明确 deferred，版本替换要求显式旧绑定处置。 | **否决**。归属 mutator 永不修改 `Principle.text`、`version`、`status` 或任何 artifact。 |
| **R-13** | 上线时自动回填历史账本：把所有历史 `Principle.text` 批量改成对应 Stage B `abstractedPrinciple`，把 `coreAxiomId/scope` 补齐 | 违反 Clean-Slate §2A（未经 Owner 书面批准不得 backfill/migration）和 §18 数据默认保留原则。更糟的是改 Ledger `text` 并不会改变已激活 `pi_artifacts` 的文本，Owner 会误以为改了运行中的原则；而把历史归属硬贴到不匹配的 `text` 上则是制造错误事实。 | **否决默认回填**。历史条目只有在可验证原文严格相等时才获得模型建议；否则诚实标 `unclassified(origin_text_mismatch)`，由 Owner 按当前账本正文显式放置。 |
| **R-14** | 保留“旧组织模式 / 新树模式”长期并行开关或双写兼容层 | 违反 Clean-Slate §2A 单一当前契约与 AGENTS §16 对 flag 治理成本的约束；2026-06-12 Owner 已明确否决保留 monolith + split 双实现的先例。本方案 Phase 1–2 本来就不改变运行时行为，没有需要独立 kill switch 的运行时风险。 | **否决长期双模式开关**。按阶段 PR 授权推进；组织归属可用 `clear` 撤销。 |
| **R-15** | 把树直接接入 Native Prompt 检索/排序（例如按当前分支检索并置顶父公理链，或让挂到核心下的原则免审批注入）；或现在就让 LLM 提议任意 `parentPrincipleId` | 前半部分会改变三宿主共享的 FIFO/`fair_rotation_v1` 与精确 directive 预算计费、Console deliverability 预检一致性（ERR-152），还会把重复的高层公理塞满预算挤掉具体指令；目前 `groundedOn` 摆放准确率没有盲评数据。后半部分在连基础公理标签准确率都未量化前先加 LLM 父指针推断，只会放大误挂与环治理成本。 | **推迟（非永久禁止）**。Phase 1–3 只做组织与证据度量；`parentPrincipleId` 仅 Owner 设置。未来若验证归属质量可靠且 Owner 要试树引导检索，另立 SPEC + PD-Lab 预注册 + 仅作用于已激活候选的策略 + 有独立风险收益的默认关闭 quiet flag。 |

**以下两条是独立挑刺评审发现的候选中间路线，也被明确否决：**

| 编号 | 被否决方案 | 为什么不这样做（代码 / 治理证据） | 处置级别与替代 |
| --- | --- | --- | --- |
| **R-16** | 为了“归属损坏不静默 fallback”，把 `principlePlacements` 严格校验直接塞进公共 `parseTree`，畸形时抛 `PrinciplePlacementCorruptionError`（照抄 `ruleCandidateBindings` 的严格 parse 做法） | `readLedgerFileState`（[principle-tree-ledger.ts:170-182](../../packages/principles-core/src/principle-tree-ledger.ts#L170-L182)）catch 到任何 parse 异常都会返回 `tree: createEmptyTree()` + `availability: { status:'unreadable', problem:... }`（且 `corrupt:true` 只特判了 `RuleCandidateBindingCorruptionError`）。后果是**非运行时的归属元数据损坏**会连带使：(a) `readTrustedPrinciples` 返回 `unavailable` → Stage C 模型输入 `trustedContext` 与 receipt `canonicalPrinciples` 变为 unavailable，改变诊断 Agent 输入和 canonical 白名单；(b) `resolveCandidatePrincipleIdentity` 全部 unresolved，规则绑定与激活身份门禁失败；(c) `readReusablePrinciples` 的 `assertLedgerReadable` 只做原始 `JSON.parse`（语法合法的语义畸形照样通过），`loadLedger` 却吞错返回空树 → reuse 看到“假的空复用池”而 `mutateLedger` 最后才拒绝；Console 本地手写 parser 又照常读出，造成多读者矛盾。这与 G6 和“Phase 2 零运行时影响”正面冲突。 | **否决**。公共 `parseTree` 只通过既有 `{ ...raw }` 原样透传保留 `principlePlacements`（revert 代码也不丢数据），`saveLedger`/`saveLedgerAsync` 快照合并时剥离该键保证只有 `mutatePrinciplePlacement` 写它；**严格 TypeBox + 语义校验只放在归属专用 reader 与 mutator 锁内**。归属子文档损坏时只有归属读/写拒绝，资产读取、Stage C `trustedContext`、身份解析和 Reuse 全部不受影响（§5.8、§8.2 有对照测试）。 |
| **R-17** | 让 Owner `place` 顺带改写资产字段 `Principle.scope`（在归属版本里存 `scopeChange` 审计并在同一事务里改 `Principle.scope`） | 把纯组织归属动作耦合到资产行的可变字段上，产生三个已验证代码机制下的问题：(1) 若 freshness digest 含 `scope`，`place` 改完 `scope` 后条目“出生即 `review_digest_stale`”；(2) `saveLedger`/`saveLedgerAsync` 防快照覆盖只剥离顶层治理键，`store.tree.principles` 仍被整体回写——`removeOrphanReferencesFromLedger`（[pruning-read-model.ts:361-382](../../packages/principles-core/src/runtime/pruning-read-model.ts#L361-L382)）在锁外 load、锁内 save，会用旧 `principles` 把刚改的 `scope` 覆盖回去，而归属版本因被保护仍显示新 `scope`；(3) `clear` 按语义不回滚 scope，代码回退也留下资产字段残留。 | **否决**。归属 mutator **只写 `_tree.principlePlacements`，绝不修改 `_tree.principles` 任何字段**。`scope` 只在新 V2 条目 intake 初始化一次（取自 Stage B 原件），当前读取永远只读 `Principle.scope`；历史条目的 `scope` 不被归属功能触碰。未来若需 Owner 修改资产 `scope`，另做独立的显式资产操作（锁内基于当前行更新，不走整树快照 `saveLedger`）。 |

补充一个更细粒度的不采用项：**不按 `Stage C pi_artifacts.lineage_artifact_ids[1]` 的数组下标取 Stage B**。因为数组顺序不是回执契约保证的业务语义，且 ADR-0031 明确反对用依赖/位置推断因果父子。本方案用 `RouterContextReceiptSchema.predecessorDigests` 中精确的 `artifactId` + 实际内容 schema + 所属 taskKind + `contentDigest` 四项交叉验证。另一个不采用项是**在 projection 中调用 `listForCandidate` 再数一遍 `derivedFromPainIds`**：该方法内部重新 `loadLedger`（不接受 preloadedState、读失败返回空数组）且只查 `derivedFromPainIds` 不查 `reuseEvidence`，而 `resolveCandidatePrincipleIdentity(candidateId, 'principle', preloadedState)` 已经在同一快照内对 `derived ∪ reuseEvidence` 做了完整歧义/冲突并集检查——多调一次反而引入第二快照读取点（EP-07）。

---

## 5. 推荐设计：Core-Anchored Placement

### 5.1 三平面架构

```text
┌──────────────────────────────────────────────────────────────────────────────┐
│ 平面 1：生成与证据平面（保持现有业务骨架，仅对齐 V2 正文与 scope）            │
│                                                                              │
│ Pain / Deviation → Stage A 根因 → Stage B 蒸馏（abstractedPrinciple,          │
│                    groundedOnCorePrincipleIds, scope）                        │
│                         │                          ▲                         │
│                         ▼                          │ piArtifactStore 按 ID 读 │
│                 Stage C Router V2 ── receipt.predecessorDigests ──────────────┘
│                         │
│                         ▼ commit（既有 SQLite 事务）
│              principle_candidates（含 source_recommendation_json）            │
│                         │ kind == 'principle'，过 admission + Reuse Gate      │
│                         ▼（Reuse park 仍等 Owner；exact-dedup 规则不变）       │
│         ┌───────────────────────────────┐                                    │
│         │ 新建 Ledger Principle          │  或 Owner reuse 追加 reuseEvidence │
│         │ id = UUID                      │  到已有 UUID Principle（无新节点） │
│         │ text = Stage B abstracted*     │                                    │
│         │ scope = Stage B scope          │                                    │
│         └───────────────────────────────┘                                    │
└──────────────────────────────────────────────────────────────────────────────┘
                                     │ 只读派生（不写副本到归属表）
                                     ▼
┌──────────────────────────────────────────────────────────────────────────────┐
│ 平面 2：归属组织平面（本 SPEC 新增的核心能力；不写任何运行时状态）            │
│                                                                              │
│  来源 A（模型建议）：精确 Stage B 解析器 → { coreAxiomIds, sourceScope,        │
│                      artifactId, contentDigest }，条件：Ledger.text ===        │
│                      abstracted*（scope 只是附带信息，不参与锚点归属）         │
│                      且 mint 来源候选唯一可解析 → kind: 'model_suggested'     │
│                                                                              │
│  来源 B（Owner 决定，唯一写者 mutatePrinciplePlacement）：                    │
│      _tree.principlePlacements[principleId].versions[]（append-only，文件锁） │
│                      → kind: 'owner_placed' 或 'owner_cleared'                │
│                                                                              │
│  纯投影 buildPrinciplePlacementProjection：                                  │
│    虚拟逻辑根 → CorePrinciple(T-01..T-10，带原生 layer 属性)                  │
│       ├── 直接锚定的工作区 UUID 原则（多公理则交叉引用，同一 UUID 只存一份节点）│
│       └── owner_placed.parentPrincipleId 细分子树（无环、深度 ≤ 8）            │
│    + 显式分组：unanchored（建议或 Owner 决定 coreAxiomIds 为空且无细化父）     │
│    + owner_cleared 组（Owner 已清除，模型建议被抑制）                         │
│    + unclassified 组（带具体 reasonCode + nextAction）                        │
└──────────────────────────────────────────────────────────────────────────────┘
                                     ✕ 零连线（不传递权限、不修改激活）
┌──────────────────────────────────────────────────────────────────────────────┐
│ 平面 3：生效与规则执行平面（现有权威，完全不动）                              │
│                                                                              │
│  Ledger.status ｜ pi_artifacts.validation_status ｜ approvals(artifact×channel)│
│  activations(deactivated_at/action/target_ref) ｜ activation_decisions(digest)│
│  activation_control_states / global_rulecode_pauses ｜ ruleCandidateBindings   │
│                                                                              │
│  Native Prompt = prompt activations + 已验证 artifact 内容 + 预算/FIFO/轮换   │
│  RuleHost Gate = code_tool_hook activations + digest/enforcement + 隔离/暂停  │
└──────────────────────────────────────────────────────────────────────────────┘
```

> 注：上图“`text = Stage B abstracted*`、`scope = Stage B scope`”分支只对应 `taskKind === 'diag_router'`（split V2）候选。历史裸 `'diagnostician'` V2 候选保持原 `description` 与默认 `scope` 写入逻辑（不回归、不卡死），归属投影中标 `stage_b_provenance_not_split_router` 供 Owner 决定（§5.5）。

### 5.2 业务拓扑规则

1. **逻辑根与第一层分支**
   - 逻辑根是只读投影节点 `{ kind: 'logical_root', id: 'pd-core', children: [...] }`。`'pd-core'` 不是合法 UUID，无法通过 `parentPrincipleId` 校验。
   - 第一层分支严格来自 `CORE_PRINCIPLES`，保留每个公理自身的 `id`（`T-01..T-10`）、`layer`（`foundational` / `operating`）、名称与陈述文本。公理的 `layer` 是公理属性，不被当成额外的强制树深。
2. **公理 → 原则的锚定边**
   - 语义：`grounded_on`（该原则受这条核心公理启发、在该价值方向下展开），**不是** `is-a` 类继承，也不意味着继承文本或权限。
   - `coreAxiomIds` 为 `0..N` 个合法 `CorePrinciple.id`。输出顺序统一按 `CORE_PRINCIPLE_IDS` 注册表顺序排序；**源 digest 在规范化排序前对原始解析 JSON 计算/核验**，避免数组重排导致与回执 digest 不符。
   - 同一 UUID 原则在 `nodesById` 里只存在一份；当它被多个公理引用时，非规范路径上的链接标 `crossReference: true`（见第 5 条）。
3. **原则 → 原则的细化边（`parentPrincipleId`）与可达性不变量**
   - v1 只允许出现在 `owner_placed` 分类中；`model_suggested` 一律 `parentPrincipleId: null`。
   - 语义：被指向的原则在**行为目的**上是本原则更一般的边界，本原则明确收窄适用条件；不是同一原则的措辞修改或内容修订。若只是同一行为目的改进表述，应走现有的同 `source_principle_id` 新 PIArtifact / prompt replacement（或未来 ADR-0028 的 Revision 流程），**不新建子原则**。
   - **父资格硬约束（保证可达性）**：`parentPrincipleId` 必须是 canonical UUID（`isCanonicalBindingPrincipleId`）、存在于 `_tree.principles`、不等于自身，且**父原则当前的最新归属版本也必须是 `action === 'place'`（即父本身已是 `owner_placed`）**。父不能是 `model_suggested`、`unclassified` 或 `owner_cleared`——否则一旦建议源离线或父被 clear，挂在它下面的 `owner_placed` 子树就会断链。违反时拒绝 `placement_parent_not_owner_placed`。
   - **禁止 clear 掉仍被引用的父（不做隐式级联）**：若某原则 P 正被至少一个其他原则的活跃 `place` 记录通过 `parentPrincipleId` 引用为父，则对 P 执行 `clear` 一律拒绝 `placement_parent_in_use`（返回有界的子原则 ID 列表和 `omittedChildCount`，`nextAction` 指引先重挂子原则）。允许对 P 执行新的 `place`（修改 P 自己的 `coreAxiomIds` 或父指针），子树整体跟随 P 移动且父仍是 `owner_placed`。
   - **无环与深度定义（口径唯一）**：活跃 `parentPrincipleId` 图无环。`depth` 严格定义为**从一个 UUID 原则出发向上追溯 `parentPrincipleId` 边直到某个 `parentPrincipleId === null` 的祖先所经过的 UUID 父指针边数**（不计 `logical_root`、`CorePrinciple` 或桶节点；无 `parentPrincipleId` 的根级 UUID 原则 `depth = 0`）。要求所有活跃链 `depth <= MAX_PLACEMENT_DEPTH`（常量 `8`）。例：**9 个 UUID 节点、8 条父边**时最深节点 `depth = 8` → 接受；**10 个 UUID 节点、9 条父边**时最深节点 `depth = 9` → 拒绝 `placement_depth_exceeded`。
4. **`scope` 与 `domain` 的地位**
   - `scope` 是原则资产的泛化程度属性（`general / domain / scenario`），当前值的唯一读取位置是 `Principle.scope`；**归属 mutator 永不修改 `Principle.scope`**（理由见 R-17）。`scope` 不决定树的层级深度。
   - `domain` 字段当前无生产写者且是自由字符串。v1 **不引入自由文本 `domain` 分组**，避免同义词标签爆炸；领域聚类先由 `coreAxiomIds` 与 `parentPrincipleId` 表达。
5. **单树消费视图与多公理完整索引并存**
   - `anchorIndex: Record<coreAxiomId, AnchorMembership[]>`：完整多公理索引视图。仅对分类为 `owner_placed` 或 `model_suggested`（在 `--authority owner` 过滤模式下仅 `owner_placed`）且 `effectiveCoreAxiomIds` 非空的节点，在它自己的每个 `effectiveCoreAxiomIds` 公理下各列一项。**绝不在此索引中塞入该节点 `effectiveCoreAxiomIds` 之外的公理**。每项 `isCanonicalLocation` 定义为：`parentPrincipleId === null && axiomId === effectiveCoreAxiomIds[0]`（第一个公理已按 `CORE_PRINCIPLE_IDS` 顺序规范化）。因此：
     - 直接挂公理的多公理节点：第一个公理下 `isCanonicalLocation: true`，其余公理下为 `false`（交叉引用）；
     - 有 `parentPrincipleId` 的节点：规范位置在父原则节点下，它在 `anchorIndex` 中的所有条目都标 `isCanonicalLocation: false`（其规范位置由 `canonicalForest` 表达，不由某个公理表达）；
     - `parentPrincipleId === null` 且 `coreAxiomIds = []` 的节点：`anchorIndex` 中条目数为 0（挂在 `canonicalForest` 的 `direct_unanchored` 桶）。所以有父节点或空公理节点的条目数少于 1 是正常契约。
   - `canonicalForest`：严格单出现的树，保证**节点集合恒等于被纳入分类的集合（默认 `owner_placed ∪ model_suggested`）且每个恰好出现一次、全部可从逻辑根到达**。规范父容器规则：
     1. 若节点是 `owner_placed` 且 `parentPrincipleId !== null` 且该父在当前投影中也是 `owner_placed`（且在活跃无环链上）→ 挂在该 UUID 父原则节点下；
     2. 否则（`model_suggested`、无父、或父指针异常）→ 若 `effectiveCoreAxiomIds.length > 0` 挂 `effectiveCoreAxiomIds[0]` 公理节点，否则挂逻辑根下的 `direct_unanchored` 桶（若当前过滤为 `--authority owner`，`model_suggested` 整组不进入森林）。
   - **投影纯函数兜底不变量（防手改文件导致断链或纯环漏节点）**：写入期规则保证 `owner_placed` 的父必为 `owner_placed` 且无环；但若磁盘被外部手工改成了“schema 合法但父不是 `owner_placed` / 引用不存在 / 纯互指环 / 超深链”的状态，不能靠“从逻辑根向下 DFS + visited”检测（两个互指为父的 `owner_placed` 节点根本不会被根向下 DFS 访问到，会静默漏节点）。改用**逐节点独立上溯解析（与遍历顺序无关的确定性算法）**：
     - 对每个 `owner_placed` 节点 `X`，从 `X` 出发沿原始 `parentPrincipleId` 边**独立向上追溯**（可用局部 `seen` 集检测路径中重复出现的 UUID）；
     - 当追溯到某个 `parentPrincipleId === null` 的 `owner_placed` 祖先、且整条链父边数 `<= 8` 时，判定 `X` 的链合法：`X` 挂在其直接父（解析后的父）下；
     - 一旦在途中遇到父缺失、父的当前分类不是 `owner_placed`、在 `seen` 中重复出现（环）或链边数超过 8：判定 `X` 的链异常，`X` 直接挂到它自身的规范直接容器（`effectiveCoreAxiomIds[0]` 公理，无则 `direct_unanchored` 桶），该链接标 `parentLinkUnresolved: true`（可用 memo 复用已判定结果，但每个节点都必须有自己的判定，绝不因别的节点先访问而略过）。
     - **完备性与确定性证明（2 行归纳）**：若 `X` 的上溯链合法，则链上每个祖先的上溯后缀也必然合法且边数更小，因此这些祖先都会按各自的父边链最终连到某个无父根 `owner_placed` 节点，而根节点直接挂在公理/桶下；若 `X` 的链异常（含环上节点、环下游节点、超长链下游），`X` 直接挂到公理/桶下（逻辑根的直接孩子）。故**任何** `owner_placed` 节点都恰好出现在 `canonicalForest` 中一次且可从逻辑根到达，`parentLinkUnresolved` 计数精确，且结果不随 Map 插入顺序变化。`owner_placed` 可达性完全不依赖 SQLite 建议源是否在线。

### 5.3 事实权威矩阵（P4 审计表）

| 事实 | 唯一权威（SSOT） | 是否新持久化 | 唯一写者 / 来源 | 读取与失败规则 |
| --- | --- | --- | --- | --- |
| 模型蒸馏出的原始 `groundedOnCorePrincipleIds` 与 `proposedScope` | Stage B `pi_artifacts.content_json`（具体 `artifactId`） | 已存在 | `DiagDistillerRunner`（白名单投影后落库） | 只能经 Stage C `receipt.predecessorDigests` 指定 ID 读回并验 `contentDigest`；原件找不到/digest 不符 → 不给建议，绝不改读“该任务最新 artifact”。 |
| Owner 对某 UUID 原则的归属决定历史 | `_tree.principlePlacements[principleId].versions[]` | **是（本次新增的唯一持久状态）** | 仅 `mutatePrinciplePlacement`（在 `principle-tree-ledger.ts` 中用 `withLock` 单文件锁写，仅真实追加时落盘） | 公共 `parseTree` 透传保留但不严格校验它（R-16）；归属专用 reader/mutator 严格校验。缺失 map 且无 record = 尚无 Owner 决定；**map 存在但结构/语义损坏 → 仅归属投影返回 `unavailable`（`placement_store_invalid`）、归属 mutator 拒写，绝不回退模型建议，也不影响账本资产读取**。 |
| 原则当前 `scope` | `LedgerPrinciple.scope`（`Principle.scope`） | 已存在字段（仅 intake 初始化来源改正） | 仅 intake（新 V2 条目按核验的 Stage B `scope` 初始化） | `mutatePrinciplePlacement` **从不写它**；归属投影的 `node.scope` 只读 `Principle.scope`。模型建议里另附 `sourceScope`（Stage B 原件的 scope）供对照参考，历史条目两者不同时不隐藏差异。 |
| 原则正文 `text` | `LedgerPrinciple.text` | 已存在字段（新 V2 来源对齐） | intake 新建时写入；既有 mutator 语义不变 | 模型建议额外校验 `principle.text === stageB.abstractedPrinciple`；不等则不展示模型归属。 |
| 候选/复用谱系 | `principle_candidates`、`reuseEvidence[]`、`derivedFromPainIds`（既有语义） | 已存在 | 现有 intake / reuse 流程 | 只通过现有 `resolveCandidatePrincipleIdentity(candidateId, kind, preloadedState)`（同一文件快照）判断 mint 归属；`rawRecommendationKind` 过 `isPrincipleLedgerEligibleKind`，绝不使用 fail-open 的 `recommendationKind` 或猜测字段名含义。 |
| 规则候选 → 原则绑定 | `_tree.ruleCandidateBindings` | 已存在，不动 | `mutateRuleCandidateBinding` | 本方案不读它决定 `parentPrincipleId`，也不改它。 |
| 生效授权与运行状态 | `approvals` / `activations` / `activation_decisions` / control / pause 表 | 已存在，不动 | 现有 Dispatcher / ApprovalCompletion / SafetyStore | 归属写路径**完全不连接**这些表。 |
| 树投影与缓存 | 无持久真相（纯函数输出；若加内存缓存只能是 `Map<resolvedWorkspaceDir, ...>` 派生缓存） | 否 | `buildPrinciplePlacementProjection` | 必须可丢弃重建；缓存键必须含 workspace 路径与源快照标识（EP-07 ERR-092 防跨工作区串数据）。Phase 1 建议**不做缓存**，直接每次只读计算，最简单。 |

**为什么归属记录里完全不存 `scope`？**
因为把 `scope` 同时放进归属请求和 `Principle.scope` 会人为制造两份值需要同步（并撞上 `saveLedger` 对 `principles` map 的整表快照覆盖，见 R-17）。本方案让 `PrinciplePlacement` 只管结构归属（`coreAxiomIds` + `parentPrincipleId`），`scope` 作为资产属性只由 `Principle.scope` 单独承载：新 V2 条目在 intake 时已从核验的 Stage B 原件初始化正确的 `scope`，归属功能读它但绝不写它。

### 5.4 Stage B 精确谱系解析器（纯核验 + 注入式读取）

新增深模块核验能力 `resolveStageBProvenance`，采用**纯核验函数 + 一个 core 内部预取 helper**，intake 与只读归属投影共用同一套核验代码。

两个已核实的存储事实决定了写法（[`runtime-state-manager.ts:900`](../../packages/principles-core/src/runtime/store/runtime-state-manager.ts) / [diag-router-runner.ts:648-715](../../packages/principles-core/src/runtime/internalization/diag-router-runner.ts#L648-L715)）：

- `candidate.artifactId` 是 `artifacts` 表的 UUID，其 `content_json` 是经 `stateManager.getArtifact(candidate.artifactId)` 读取的 **router envelope**（含 `trustedContextReceipt`）。
- `receipt.predecessorDigests[].artifactId` 是 **`pi_artifacts`** 的主键（形如 `pi-art-${taskId}-${runId}`），必须用 `stateManager.piArtifactStore.getArtifactById(id)` 读；拿 `candidate.artifactId` 去 `piArtifactStore` 查会得 `null`。
- `stateManager.getCandidate` 返回的 `CandidateRecord`（[candidate-store.ts:14-45](../../packages/principles-core/src/runtime/store/candidate/candidate-store.ts#L14-L45)）**没有 `abstractedPrinciple` 字段**；`.recommendationKind` 是 fail-open 归一化视图，边界判断只能用 `isPrincipleLedgerEligibleKind(candidate.rawRecommendationKind)`。`sourceRecommendationJson` 才是 `CandidateRecord` 上真实的推荐 JSON 字段。

#### 5.4.1 纯函数与内部预取分工（不做可选双路径 seam）

1. **纯函数 `parseStageCRouterReceipt(routerEnvelope: unknown)`**：
   - 确认 plain object、`Object.hasOwn(routerEnvelope, 'trustedContextReceipt')`，`Value.Check(RouterContextReceiptSchema, routerEnvelope.trustedContextReceipt)`；
   - 失败返回 `{ ok: false, reasonCode: 'router_receipt_invalid', nextAction }`；成功返回 `{ ok: true, receipt }`。
2. **core 内部预取 helper `fetchStageBPredecessorData(receipt, stateManager)`**（放在 `principle-placement-read-model.ts` 中，供 `candidate-intake-service.ts` 用**包内普通相对路径值导入**复用：`import { fetchStageBPredecessorData } from './principle-tree/principle-placement-read-model.js'`；**不进公共 barrel**，不触发公共导出准入。它是执行 `await` 的运行时值函数，不能用 `import type` 导入。无环依据：read-model 对 `RuntimeStateManager` / `PrincipleTreeLedgerAdapter` 只用 `import type`（编译期擦除），运行期只值导入底层 `readLedgerFileState`（来自 `principle-tree-ledger.js`，不反向依赖 `candidate-intake-service.js`）与纯模块 `principle-placement.js`）：
   - 对 `receipt.predecessorDigests` 中的 2 个 `artifactId` 逐个 `await stateManager.piArtifactStore.getArtifactById(id)`，把非 null 结果按 `artifactId` 收进普通对象 map `piArtifactsById`（用 `Object.create(null)` 或安全自有键构建）；
   - 对实际返回行的 `sourceTaskId` 去重后逐个 `await stateManager.getTask(sourceTaskId)`，收集 `taskKind` 字符串到 `taskKindByTaskId`（task 不存在则不写该键）；
   - 返回 `{ piArtifactsById, taskKindByTaskId }`。
3. **纯函数 `resolveStageBProvenance(input)`**（同步、零 I/O）：

```ts
interface StageBProvenancePureInput {
  candidate: {
    candidateId: string;
    taskId: string;
    sourceRunId: string;
    sourceRecommendationJson: string; // 来自 CandidateRecord.sourceRecommendationJson（DB string 列）
    owningTaskKind: string;           // 来自已验证 owningTask.taskKind（'diag_router' 或 'diagnostician'）
  };
  routerEnvelope: unknown; // 已从 artifacts.contentJson parse 或传入的 envelope 对象
  piArtifactsById: Readonly<Record<string, unknown>>;
  taskKindByTaskId: Readonly<Record<string, string>>;
}
```

在 `CandidateIntakeService` 中：先跑现有 `#verifyDiagnosticianV2Provenance` 的 run/task/artifact/`Value.Equal`/recommendationRef 唯一匹配核验（已保证 `run.outputPayload` 与 `artifact.contentJson` 一致），再调用同一个纯核验函数（`routerEnvelope` 直接复用已 parse 并校验过的 `artifactPayload`，预取数据来自 `this.#stateManager.piArtifactStore` / `getTask`；`#stateManager.piArtifactStore` 是已存在 getter，**无需给 `CandidateIntakeService` 加构造参数**）。

#### 5.4.2 确定性步骤与单一失败码闭集

失败码使用**同一个类型别名 `PlacementUnclassifiedReasonCode`**（定义在纯 `principle-placement.ts` 中，`unclassified.reasonCode` 直接引用它，编译器强制闭集一致，不靠 `as`）：

```ts
type PlacementUnclassifiedReasonCode =
  | 'origin_candidate_unavailable_or_ambiguous' // 含 mint 候选缺失、0/多派生、resolution 非 derived_candidate 或 unresolved（含 ambiguous / conflicting_authorities / ledger_corrupt 等既有闭集原因）
  | 'suggestion_source_unavailable'
  | 'stage_b_provenance_not_split_router'
  | 'router_artifact_missing_or_unparseable'
  | 'router_receipt_invalid'
  | 'receipt_task_or_run_mismatch'
  | 'source_recommendation_invalid'
  | 'stage_b_source_missing_or_digest_mismatch'
  | 'stage_b_source_ambiguous'
  | 'stage_b_principle_text_mismatch'
  | 'origin_text_mismatch';
```

`resolveStageBProvenance` 的判定顺序（每个拒绝都带固定模板 `nextAction`，不拼外部 error message）：

1. `candidate.owningTaskKind !== 'diag_router'` → `'stage_b_provenance_not_split_router'`（裸 V2 `'diagnostician'` 任务没有 `router-context-v2` 回执或 `diag_distiller` 前驱，不能走回执链，也不强行走；见 §5.5 step 3）。
2. `parseStageCRouterReceipt(input.routerEnvelope)` 不过 → `'router_receipt_invalid'`。
3. `receipt.taskId !== candidate.taskId || receipt.runId !== candidate.sourceRunId` → `'receipt_task_or_run_mismatch'`（`rc-6`）。另用 `readDiagnosticianOutputFromEnvelope(routerEnvelope)` 解析 V2 输出，为空 → `'router_receipt_invalid'`。
4. 解析 `candidate.sourceRecommendationJson`：JSON 失败、或 `Value.Check(DiagnosticianRecommendationV2Schema, parsed)` 失败、或 `parsed.kind !== 'principle'`、或 `typeof parsed.abstractedPrinciple !== 'string' || parsed.abstractedPrinciple.trim() === ''` → `'source_recommendation_invalid'`。随后在 V2 输出的 `recommendations` 中找到 `recommendationRef === parsed.recommendationRef` 的项，要求恰好 1 项且 `Value.Equal(item, parsed)` → 否则 `'source_recommendation_invalid'`。把 `parsed.abstractedPrinciple` 记为 `expectedAbstractedPrinciple`。
5. `receipt.predecessorDigests` 恰 2 项（schema 强制 `minItems:2,maxItems:2`）；若两个 `artifactId` 相同 → `'stage_b_source_missing_or_digest_mismatch'`。
6. **筛选而非逐行硬判（Stage A 行不参与 Distiller schema 校验）**：对 `predecessorDigests` 中每一条 `pred`，独立构造候选条件链，任一条件不满足只把**这一条 `pred`** 排除出 Stage B 候选集，不影响另一条继续检查：
   - `Object.hasOwn(piArtifactsById, pred.artifactId)` 为真，且对应行是 record、有字符串 `sourceTaskId` 与 `contentJson`；
   - `Object.hasOwn(taskKindByTaskId, row.sourceTaskId)` 且 `taskKindByTaskId[row.sourceTaskId] === 'diag_distiller'`（Stage A 行在这里自然被排除）；
   - `JSON.parse(row.contentJson)` 成功且 `Value.Check(DiagDistillerOutputV1Schema, parsed)` 通过，并且 `parsed.groundedOnCorePrincipleIds.every((x) => isCorePrincipleId(x))` 为 `true`；
   - `parsed.taskId === row.sourceTaskId`；
   - `parsed.sourceRootCauseArtifactId` **严格等于 `predecessorDigests` 中另一个 `pred.otherArtifactId`**（`predecessorDigests.find(p => p.artifactId !== pred.artifactId).artifactId`）；不要求 Stage A 原件行必须在库中（只核对 ID 引用）；
   - **Digest 精确核对（防 ERR-193）**：`createHash('sha256').update(JSON.stringify(parsed)).digest('hex') === pred.contentDigest`。注意回执 `contentDigest` 是**裸 64 位小写 hex**（`'^[a-f0-9]{64}$'`），生产是对 parse 后的对象 `JSON.stringify` 求哈希（`diag-router-runner.ts:469`）；本步必须在数组规范化排序**之前**计算，不加 `'sha256:'` 前缀，也不哈希原始文件字符串。
7. 通过全部筛选的 Stage B 候选数必须**恰好 1 个**：0 个 → `'stage_b_source_missing_or_digest_mismatch'`；>1 个 → `'stage_b_source_ambiguous'`。任何失败都**禁止**退而用 `listBySourceTaskId` 查最新 artifact 顶替（EP-07 ERR-219）。
8. 若选中 Stage B 的 `abstractedPrinciple !== expectedAbstractedPrinciple` → `'stage_b_principle_text_mismatch'`。
9. 成功后才把 `groundedOnCorePrincipleIds` **复制一份新数组**并按 `CORE_PRINCIPLE_IDS` 顺序排序（不改原输入对象），返回：

```ts
interface VerifiedStageBProvenance {
  stageBArtifactId: string;
  candidateId: string;
  abstractedPrinciple: string;
  groundedOnCorePrincipleIds: string[]; // 新副本，已全量过 isCorePrincipleId，按注册表顺序排序
  sourceScope: PrincipleScope;          // Stage B 原件的 scope；仅供 intake 初始化或参考展示
  contentDigest: string;                // 裸 64 hex，与回执一致
}
```

#### 5.4.3 从 Ledger Principle 找到唯一 mint 来源候选（单快照预取）

投影 loader 先一次性拿到 `const state = readLedgerFileState(stateDir)`，预取所有需要的数据后放入纯投影输入，纯函数内不做任何 adapter I/O：

1. 收集所有 canonical UUID 原则的 `derivedFromPainIds` 去重引用集，在 loader 中逐个 `await stateManager.getCandidate(refId)`，建立 `candidateById` map；查不到（`null`）的 ref 计为 `nonCandidateOriginRefCount`（per-principle 字段，显式声明在 `PlacementNode` 上）。
2. 对存在的候选，先用 `isPrincipleLedgerEligibleKind(candidate.rawRecommendationKind)` 过滤（**不用** `.recommendationKind`），并在 loader 中调用 `ledgerAdapter.resolveCandidatePrincipleIdentity(candidate.candidateId, 'principle', state)`——**第 3 个参数必须传这份 `state`（完整 `ReturnType<typeof readLedgerFileState>`）**，禁止不传导致循环内每次重读文件。
3. 把预取到的 resolution 传给纯投影。纯函数判定“mint 候选”的条件仅为：`resolution.status === 'resolved' && resolution.basis === 'derived_candidate' && resolution.principleId === p.id`。
   - `resolveCandidatePrincipleIdentity` 内部已经对 `derived ∪ reuseEvidence` 并集做了大小检查（并集 >1 返回 `unresolved('ambiguous' | 'conflicting_authorities')`，既派生又复用返回 `conflicting_authorities`，非 UUID 返回 `target_ineligible`），因此**不再调用 `listForCandidate`**（它返回 `{id}[]`、内部重读账本、只查 `derivedFromPainIds`，不仅类型不符还会多开快照窗口）。
4. 对每个原则，满足条件的 mint 候选必须**恰好 1 个**：否则 `unclassified(reasonCode: 'origin_candidate_unavailable_or_ambiguous')`（若 `stateManager` / SQLite 整体打不开导致候选查询失败，则由 loader 统一传标记，给 `'suggestion_source_unavailable'`）。
5. 对该唯一 mint 候选，先查 owning task 的 `taskKind`：**若不是 `'diag_router'`**（例如历史 `'diagnostician'` 裸 V2 任务），直接 `unclassified(reasonCode: 'stage_b_provenance_not_split_router')`（不读 envelope、不强行推 Stage B；这类条目仍可由 Owner 显式 `place`）。若是 `'diag_router'`，loader 用 `await stateManager.getArtifact(candidate.artifactId)` 读 `artifacts` 表的 envelope（缺失或 JSON 失败 → `'router_artifact_missing_or_unparseable'`），预取后调用 §5.4.2 纯核验（传入 `owningTaskKind: owningTask.taskKind`）。若 SQLite 打开/查询抛错（捕获后按 `suggestion_source_unavailable` 归类，日志只记闭集 code 不记原始 `error.message`），只影响无 Owner 决定条目的建议字段，不影响 Owner 归属。
6. **文本同一性门禁**：纯函数仅当 `p.text === stageB.abstractedPrinciple`（逐字符相等）时生成 `model_suggested`，否则 `unclassified(reasonCode: 'origin_text_mismatch')`。

### 5.5 新候选的正文与 `scope` 对齐（消除 A 归属贴 B 文本）

这是让新生成原则“自然长进树里”的必要前置，采用**单点归一化**而不是在四处分别写 `if`：

**重要边界（防把存量裸 V2 `'diagnostician'` 候选永久挡在门外）**：`STRICT_V2_PROVENANCE_TASK_KINDS` 包含 `'diagnostician'` 和 `'diag_router'` 两个值（[candidate-intake-service.ts:280](../../packages/principles-core/src/runtime/candidate-intake-service.ts#L280)），而 `readDiagnosticianOutputFromEnvelope` 第一行对裸 `DiagnosticianOutputV2Schema` 直接放行（[diagnostician-output.ts:227](../../packages/principles-core/src/runtime/diagnostician-output.ts#L227)）——即历史/存量 `'diagnostician'` 候选的 artifact 是**裸 V2**，没有 `trustedContextReceipt`，也没有 `diag_distiller` 前驱。若对所有严格 V2 候选强制 Stage B 回执核验，会让它们每次 intake 都抛错重试、**永久无法写入账本**（行为回归）。因此本 SPEC **保留 `'diagnostician'` 既有路径原样不变（不新增 compat 分支）**，新的 Stage B 正文/scope 对齐只作用于 **`taskKind === 'diag_router'`（split V2）候选**；两类候选内部都通过 `taskKind` 参数保证 preview 与实际写入用同一套正文规则。

1. 在 `candidate-intake-service.ts` 内部建立唯一顶层私有纯函数 `toIntakeRecommendation(raw: unknown, taskKind: string | null | undefined): Recommendation | null`（不新增公共导出）：
   - **先用 `Value.Check(DiagnosticianRecommendationV2Schema, raw)` 判断 V2 recommendation**，不再先走宽松的 `validateRecommendation`。
   - 若是 V2 且 `kind === 'principle'` 且 `taskKind === 'diag_router'`：要求 `abstractedPrinciple` 为非空白字符串（缺失/空白返回 `null`，不降级到 `description`），返回 `{ text: raw.abstractedPrinciple, ...(triggerPattern), ...(action) }`。
   - 若是 V2 且 `kind === 'principle'` 但 `taskKind !== 'diag_router'`（如 `'diagnostician'` 或 `taskKind` 未传）：**保持原有规则**，返回 `{ text: raw.description, ...(triggerPattern), ...(action) }`。
   - 若是非 principle 的 V2 recommendation：映射 `{ text: raw.description, ...(triggerPattern), ...(action), abstractedPrinciple }`（非 principle kind 在写账本门禁前仍会被拒）。
   - 若不是 V2 recommendation：才调用底层 `validateRecommendation(raw)` 与叶子 helper `normalizeDiagnosticianRecommendation(raw)`（非 V2 来源仍按既有契约支持）。
   - **单向调用图（禁止互调递归）**：`toIntakeRecommendation` → 调用底层 `normalizeDiagnosticianRecommendation`；**`normalizeDiagnosticianRecommendation` 保持纯叶子，绝不调用 `toIntakeRecommendation`**。`extractIntakeRecommendation` 与 `extractRecommendationFromContentJson` 携带同一个 `taskKind` 调用 `toIntakeRecommendation`（不再直接先调 `validateRecommendation` 抢跑）。
2. `extractIntakeRecommendation` 参数类型扩为 `{ candidateId: string; sourceRecommendationJson?: string | null; taskKind?: string | null }`（**只有 3 个调用方，全部显式传 `taskKind`**：`candidate-intake-service.ts:961` 传已查到的 `owningTask?.taskKind`；`packages/pd-cli/src/commands/candidate.ts:146` 与 `:640` 两处 CLI review/proposal 通过现有 task 查询把 `candidate.taskId` 对应任务的 `taskKind` 传入；`taskKind` 缺省/为 `null` 时按非 `diag_router` 处理，与严格写入默认分支一致）：
   - 若 `sourceRecommendationJson` 非空白：`JSON.parse` 失败或 `toIntakeRecommendation(parsed, taskKind)` 返回 `null` → 直接返回 `{ ok: false, error: <现有 INPUT_INVALID 的 CandidateIntakeError> }`，**不再落入 4c**。
   - 仅当 `sourceRecommendationJson` 缺失/空白时才读 4c `artifact.contentJson`（该函数保持同步纯预检并透传 `taskKind`）。在 `extractRecommendationFromContentJson` 的 `recommendations` 数组分支中，候选类型已知是 principle（所有调用方都已过 kind 门禁），改为筛选所有满足 `isRecord(el) && el.kind === 'principle' && toIntakeRecommendation(el, taskKind) !== null` 的项，**恰好 1 个才采用**，0 个或多个一律返回 `null`（由上层返回输入无效错误）——绝不取 `arr[0]` 把同诊断里的某条 rule 文案拿来当原则。Shape 1 `{ recommendation }` 与 Shape 3 bare object 也先走 `toIntakeRecommendation`。
3. `#verifyDiagnosticianV2Provenance` 在现有公共核验（run/artifact/`Value.Equal`/`recommendationRef` 唯一匹配）后按 `owningTask.taskKind` 明确二选一（代码内已验证过的真实 `owningTask.taskKind`）：
   - **`owningTask.taskKind === 'diag_router'`（split V2）**：调用 `resolveStageBProvenance`（`candidate` 含 `owningTaskKind: owningTask.taskKind` 与 `sourceRecommendationJson`）。成功则返回 `{ recommendation: { text: stageB.abstractedPrinciple, ...(trigger/action) }, scope: stageB.sourceScope }`；返回 `ok:false`（含 `'stage_b_principle_text_mismatch'`）→ 抛现有的 `new CandidateIntakeError(INTAKE_ERROR_CODES.INPUT_INVALID, ...)`（`INTAKE_ERROR_CODES` 已在同文件第 48 行导入、第 394/412/424 行按此用法调用；message 用固定说明加内部闭集 `reasonCode`，不拼外部原始异常文本），候选保持 pending 不写入（`rc-6`）。
   - **`owningTask.taskKind === 'diagnostician'`（既有裸 V2 路径）**：**不调用 `resolveStageBProvenance`**，原样返回现有第 1755–1760 行结果（`text: matched.description`），内部 `scope` 返回 `undefined`——intake 完全按原逻辑继续写入，不发生任何拒绝/重试行为变化。若未来要清理 `STRICT_V2_PROVENANCE_TASK_KINDS` 中的 `'diagnostician'`，另开独立 PR 评估存量数据并测试，不在本 SPEC 顺手做。
4. **预检与严格写入的一致性契约**：因为 `toIntakeRecommendation` 以同一个 `taskKind` 决定用 `abstractedPrinciple`（`diag_router`）还是 `description`（其他），所以对两类候选，preview、自动 Reuse Gate claim、Owner 决策前 `proposal` / 执行前 `proposalNow` 的 `.text` 与最终落盘 `Principle.text` 在正常未篡改候选上**全部一致**。此外 `diag_router` 的严格 `intake` 与 Owner decision Phase B 还会用 `resolveStageBProvenance` 复核 Stage B 原件——若有人篡改 SQLite `sourceRecommendationJson` 使其偏离 Stage B 原件，严格写入 fail closed，绝不让被篡改的 preview 文本进账本。测试同时覆盖两类任务“正常全等”与 `diag_router`“篡改必拒”。
5. `LedgerPrincipleEntrySchema` 增加可选字段 `scope: Type.Optional(PrincipleScopeSchema)`（类型同步更新）。`CandidateIntakeService` 仅在 `owningTask.taskKind === 'diag_router'` 分支传 `scope: stageB.sourceScope`；`'diagnostician'` 与非 V2 来源均不传。`expandToLedgerPrincipleStatic` 改为 `scope: entry.scope ?? 'general'`，**不写 `coreAxiomId`**，`status` 仍按既有行为写 `'candidate'`。
   - **回放视图同步 `scope`**（防 exact-dedup 返回值与 survivor 不符）：`PrincipleTreeLedgerAdapter.writeProbationEntry` 构造 `dedupView`（`principle-tree-ledger-adapter.ts:402-412`）时与 `text: survivor.text` 同理增加 `scope: survivor.scope`；`existsForCandidate` 磁盘回退分支（:432-444）补上经 `Value.Check(PrincipleScopeSchema, found.scope)` 验证后的 `found.scope`（非法时回退 `'general'` 属既有 fail-safe 显示值，不写库）。不改动既有 `status` 回放差异。
6. Console 跨包契约对齐（不改 UI 渲染，不新增 core 导出符号）：
   - `PrinciplesConsoleModel.ts` 删除本地 `export type PrincipleScope = 'general' | 'domain'`，改为从 `@principles/core/runtime` 导入**已经公开导出**的 `PrincipleScope`（`runtime/index.ts:906` 已有导出）；
   - `VALID_SCOPES` 改为 `['general', 'domain', 'scenario']` 并补一条单测：将其排序后与已公开导出的 `PrincipleScopeSchema`（`runtime/index.ts:129` 已导出）的 union options 排序深度相等（若未来枚举再扩展测试立即变红），**不新增 `PRINCIPLE_SCOPES` 导出**以免无谓增加 Export Surface Gate 准入项，`principle-enums.ts` 不改；
   - 前端 validator 已只要求 `scope: string`，无需改 UI 代码。

### 5.6 持久化 Schema 与归属记录模型

位置：`_tree.principlePlacements`（可选顶层键，仅在存在 Owner 归属决定后出现于磁盘；不存在时不写空 `{}`，保持最小文件差异）。

**持久化/类型模型的声明放在** `packages/principles-core/src/runtime/types/principle-placement.ts`。`runtime/types/ledger-store.ts` 的传输容器 `LedgerTreeStore` 只声明不透明原始槽位 `principlePlacements?: unknown`（不改成 `Record<string, PrinciplePlacementRecord>`，也**不从 `LedgerTreeStore` re-export 领域 schema**）——这样现有 `parseTree` 的 `{ ...raw }` 展开在 TypeScript 类型上天然通过、codec 代码零改动，同时类型层面强制下游必须先调归属专用 `parsePrinciplePlacements(raw)` 收窄为 `Record<string, PrinciplePlacementRecord>` 后才能使用，杜绝把未验证的 `unknown` 当已验证结构用（EP-01）。

```ts
import { Type, type Static } from '@sinclair/typebox';

// ADR-0022 2026-11-13 Accepted Amendment：console_token 仅限读取历史行，新写禁用。
// v1 只交付 CLI（§5.11），故核心 schema 只收 CLI 固定方法，不为未实现的 HTTP wrapper 预留枚举（P7）。
// 未来若实现 Console HTTP 薄 wrapper，再把 'local_owner_session' 加宽进本 union 即可向后兼容既有合法字面量。
export const PlacementAuthenticationMethodSchema = Type.Literal('cli_owner_credential');

export const PrinciplePlacementRelationSchema = Type.Object({
  coreAxiomIds: Type.Array(Type.String({ minLength: 1 }), {
    maxItems: 10,
    uniqueItems: true,
  }), // 具体合法 T-id 由 isCorePrincipleId 在 runtime guard 中逐个校验，避免正则接受 T-99
  parentPrincipleId: Type.Union([Type.String({ minLength: 36, maxLength: 36 }), Type.Null()]),
}, { additionalProperties: false });

export const PrinciplePlacementVersionSchema = Type.Object({
  version: Type.Integer({ minimum: 1 }),
  action: Type.Union([Type.Literal('place'), Type.Literal('clear')]),
  placement: Type.Union([PrinciplePlacementRelationSchema, Type.Null()]), // place 非空，clear 为 null
  decisionId: Type.String({ minLength: 36, maxLength: 36 }),      // 由 core writer 生成 UUID
  requestId: Type.String({ minLength: 1, maxLength: 200 }),      // 调用方幂等键
  requestDigest: Type.String({ pattern: '^sha256:[0-9a-f]{64}$' }), // 服务端按规范化 canonical intent 计算
  reason: Type.String({ minLength: 1, maxLength: 2000 }),
  reviewedPrincipleDigest: Type.String({ pattern: '^sha256:[0-9a-f]{64}$' }), // 审阅时 {id,text,version} 的 digest
  owner: Type.Object({
    actorId: Type.String({ minLength: 1, maxLength: 200 }),       // = resolveOwnerIdentity().ownerId
    credentialId: Type.String({ minLength: 1, maxLength: 200 }),  // 登记凭据标识（不是密钥）
    principalKind: Type.Literal('configured_owner'),              // 排除 system_safety / break_glass
    authenticationMethod: PlacementAuthenticationMethodSchema,
  }, { additionalProperties: false }),
  decidedAt: Type.String({ minLength: 20 }),                      // core writer 生成 ISO 时间；guard 复核精确 ISO
}, { additionalProperties: false });

export const PrinciplePlacementRecordSchema = Type.Object({
  principleId: Type.String({ minLength: 36, maxLength: 36 }),
  versions: Type.Array(PrinciplePlacementVersionSchema, { minItems: 1 }),
}, { additionalProperties: false });

export type PrinciplePlacementRelation = Static<typeof PrinciplePlacementRelationSchema>;
export type PrinciplePlacementVersion = Static<typeof PrinciplePlacementVersionSchema>;
export type PrinciplePlacementRecord = Static<typeof PrinciplePlacementRecordSchema>;
```

#### 5.6.1 必须同时满足的跨字段不变量（TypeBox 只查形状，guard 查语义）

**严格校验器 `parsePrinciplePlacements(raw: unknown): Record<string, PrinciplePlacementRecord>`（抛内部专用错误，由归属专用 reader 捕获映射，不在公共 `parseTree` 调用）**：
先 `Value.Check(Type.Record(Type.String(), PrinciplePlacementRecordSchema), raw)`（且对键和元素做类型收窄 guard），再执行以下语义不变量检查：

1. 顶层 `principlePlacements` 的每个 key `=== record.principleId`，且 `isCanonicalBindingPrincipleId(key)` 为 `true`，且 key 不在 `['__proto__', 'constructor', 'prototype']` 中（返回 map 用 `Object.fromEntries` 构建，读取键成员前用 `Object.hasOwn`）。
2. 每个 `record.versions` 的 `version` 严格等于下标 `1..N`（连续递增，不重排、不跳号）。
3. `action` 与空值交叉约束：
   - `action === 'place'` → `placement` 非 `null`；
   - `action === 'clear'` → `placement` 为 `null`；且**第一条 version 不能是 `clear`**；前一条 version 若已是 `clear`，不允许再连续 `clear`（只允许用新的 `place` 重新放置）。
4. `place.placement.coreAxiomIds` 每个元素过 `isCorePrincipleId` 且数组无重复，并且**已按 `CORE_PRINCIPLE_IDS` 注册表顺序排列**（保证落盘规范化唯一）。
5. 若 `placement.parentPrincipleId !== null`，必须 `isCanonicalBindingPrincipleId(parentPrincipleId)`（UUID）且不能等于该条记录的 `principleId`。
6. `decidedAt` 满足 `new Date(decidedAt).toISOString() === decidedAt`（与 `rule-candidate-binding.ts` 相同严格 ISO 口径）。
7. 全局唯一性：所有 `decisionId` 在整个 `principlePlacements` 中不重复；每个 `(owner.actorId, requestId)` 组合不重复。
8. 对**历史** version 不强制要求 `parentPrincipleId` 指向的原则今天仍存在或为 `owner_placed`（历史快照原样保留，投影按 §5.2 第 5 条的兜底规则处理异常指针）；只对**即将追加的新 `place` / `clear` 请求**在锁内做当前父资格、子引用、无环/深度检查。

### 5.7 Owner 写入事务：`mutatePrinciplePlacement`

位置：唯一导出入口在 `packages/principles-core/src/principle-tree-ledger.ts`（遵守 ADR-0017 mutator 唯一权威；plugin 侧如需只能薄 re-export）。纯校验、digest、Stage B 纯核验与纯投影算法放 `packages/principles-core/src/runtime/principle-tree/principle-placement.ts`，**被 `principle-tree-ledger.ts` 与归属只读模块调用，但不被 `ledger-codec.ts` 的公共 `parseTree` 调用**；纯函数模块本身**零 fs / SQLite 导入**。

**不经过私有 `mutateLedger` 包装器**：代码核实 `mutateLedger` / `mutateLedgerAsync` 是文件私有函数，且回调一正常返回就无条件调用 `atomicWriteFileSync(serializeLedger(...))`（[principle-tree-ledger.ts:225-256](../../packages/principles-core/src/principle-tree-ledger.ts#L225-L256)），`serializeLedger` 又会刷新 `lastUpdated`——若用 `mutateLedger` 返回幂等回放或领域拒绝对象，也会重写文件、改变字节 hash。因此本 mutator 严格照抄同文件已有的 `mutateRuleCandidateBinding` 模式（[principle-tree-ledger.ts:887-968](../../packages/principles-core/src/principle-tree-ledger.ts#L887-L968)）：**固定同步签名，内部用 `withLock` + 条件 `atomicWriteFileSync`，只有真实追加新版本的分支才执行落盘**。

#### 5.7.1 请求契约与返回闭集

```ts
interface PlacementOwnerPrincipal {
  actorId: string;
  credentialId: string;
  principalKind: 'configured_owner';
  authenticationMethod: 'cli_owner_credential';
}

type MutatePrinciplePlacementRequest =
  | {
      action: 'place';
      principleId: string;               // 必须是 canonical UUID
      coreAxiomIds: string[];            // 完整目标集合；0 条也合法（Owner 明确无公理归属）
      parentPrincipleId: string | null;  // 完整目标值，不做隐式保留
      reason: string;                    // 1..2000，非空白
      expectedVersion: number;           // 当前 versions.length；无记录时必须为 0
      reviewedPrincipleDigest: string;   // 审阅时 {id,text,version} 的 sha256:<hex> digest
      requestId: string;                 // 1..200；传输重试必须原样复用首次参数
      owner: PlacementOwnerPrincipal;
    }
  | {
      action: 'clear';
      principleId: string;
      reason: string;
      expectedVersion: number;
      reviewedPrincipleDigest: string;
      requestId: string;
      owner: PlacementOwnerPrincipal;
    };

type MutatePrinciplePlacementResult =
  | { ok: true; applied: true; idempotentReplay: false; principleId: string; version: number; record: PrinciplePlacementRecord }
  | { ok: true; applied: false; idempotentReplay: true; principleId: string; version: number; record: PrinciplePlacementRecord }
  | { ok: false; reasonCode: PlacementMutationFailureCode; nextAction: string; details?: Record<string, string | number | string[]> };
```

请求中携带的 `owner` 是**入口通过 `resolveOwnerIdentity` 解析并核对后填入的登记主体记录**，不是密码学认证证明（与 ADR-0022 Amendment“`credentialId` 不是密钥，CLI 判据为身份已登记”一致，见 §5.11 精确流程）。core writer 对请求做**严格键白名单**（与 `mutateRuleCandidateBinding` 第 903–911 行同思路）：`place` 只允许上述 9 个顶层字段（含 `owner`）+ `owner` 内的 4 个字段，`clear` 只允许对应 7 个顶层字段（含 `owner`）；出现任何额外键（包括调用方偷塞 `decidedAt / version / decisionId / nextScope / scopeChange`）→ 直接返回 `{ ok:false, reasonCode:'invalid_request', nextAction }`，不忽略也不落盘。

`PlacementMutationFailureCode` 闭集包含：`invalid_request / ledger_unavailable / ledger_corrupt / placement_store_invalid / target_missing / target_id_invalid / placement_review_digest_stale / placement_request_id_conflict / placement_version_conflict / placement_parent_not_owner_placed / placement_parent_in_use / placement_cycle / placement_depth_exceeded / placement_transition_invalid / placement_lock_unavailable / placement_write_failed`。每个 code 都有固定的非空 `nextAction`（`details` 只放闭集计数、UUID、版本号等有界数据，不放原始异常 message）。`placement_lock_unavailable` 与 `placement_write_failed` 的 `nextAction` 都必须统一写：“结果可能未确认（锁超时或落盘中断）；请退避后**用同一 `requestId` 和完全相同的参数重试**（步骤 4 幂等检查会防重复追加），不要换 `requestId` 盲重”。

#### 5.7.2 锁内执行顺序（严格在第一次变更前完成全部检查）

锁：**只获取 `<ledger>.lock`（`withLock(filePath, () => { ... })`，同步）**。锁内**不做任何 SQLite 读取或 LLM/网络调用**（纯内存 Ledger 校验 + 最后一次原子写，无跨库死锁）。

**严格执行顺序（注意：输入清洗与规范化在 hash 之前，所有返回拒绝/回放都在写盘之前）**：

1. **原始请求 guard（算 hash 之前）**：
   - `isRecord(request)`、严格键白名单（不多不少）、`request.action ∈ {'place','clear'}`；
   - `reason` 为字符串且 `reason.trim().length > 0 && reason.length <= 2000`；`expectedVersion` 为整数且 `>= 0`；`requestId` 为字符串且 trim 非空、长度 ≤ 200；`reviewedPrincipleDigest` 匹配 `'^sha256:[0-9a-f]{64}$'`；
   - `isCanonicalBindingPrincipleId(request.principleId)` 且 `!isCorePrincipleId(request.principleId)`（拒绝 `'T-01'`、`'pd-core'` 等）；
   - `owner` 为 record 且严格 4 键：`actorId` 与 `credentialId` 均满足 `typeof x === 'string' && x.trim().length > 0 && x.length <= 200`（**在 guard 阶段就与落盘 schema 的 `maxLength: 200` 对齐**，防止超长 Owner 标识放过到第 8 步 schema 才报错）、`principalKind === 'configured_owner'`、`authenticationMethod === 'cli_owner_credential'`；
   - `place` 时：`coreAxiomIds` 为数组、长度 ≤ 10、每个元素过 `isCorePrincipleId`、**无重复**（重复直接 `invalid_request`），然后**复制新数组按 `CORE_PRINCIPLE_IDS` 顺序排序**得到 `canonicalCoreAxiomIds`；`parentPrincipleId` 为 `null` 或满足 `isCanonicalBindingPrincipleId`。
   - 任何一项不满足 → 立即 `return { ok:false, reasonCode:'invalid_request', nextAction }`（不 hash 脏输入，避免 `computeRuleCandidateReviewDigest` 遇到非 JSON 值抛裸 Error）。
2. 进入 `withLock(filePath, ...)` 并读当前状态：`const state = readLedgerFileState(stateDir)`。
   - 若 `state.availability.status === 'unreadable'` → `return { ok:false, reasonCode: state.availability.corrupt ? 'ledger_corrupt' : 'ledger_unavailable', nextAction }`（在写盘前返回，零文件变更）。
   - 对 `state.ledger.tree.principlePlacements` 调用**归属专用严格 parser**（区分 `undefined` → `{}` 与“存在但畸形”）：畸形 → `return { ok:false, reasonCode:'placement_store_invalid', nextAction }`（不回退当 `{}`）。
3. **计算规范化后的 canonical intent 与 `requestDigest`**（此时输入已验证、数组已排序）：
   - `place`：`canonicalIntent = { action:'place', principleId, coreAxiomIds: canonicalCoreAxiomIds, parentPrincipleId, reason, expectedVersion, reviewedPrincipleDigest, owner: { actorId, credentialId, principalKind, authenticationMethod } }`；
   - `clear`：`canonicalIntent = { action:'clear', principleId, reason, expectedVersion, reviewedPrincipleDigest, owner: {...} }`；
   - `intentDigest = computeRuleCandidateReviewDigest(canonicalIntent)`（复用 [rule-candidate-binding.ts:48-75](../../packages/principles-core/src/runtime/principle-tree/rule-candidate-binding.ts#L47-L74) 的稳定 key 排序 canonical JSON + `sha256:<hex>`，不新写哈希工具，ERR-126）。
4. **幂等检查（在 CAS 与目标存在性检查之前，符合 `mutateRuleCandidateBinding` 第 918–924 行先例）**：
   - 遍历全表 versions，找相同 `(version.owner.actorId, version.requestId)`：
     - 找到且 `version.requestDigest === intentDigest` → **在写盘前直接返回** `{ ok:true, applied:false, idempotentReplay:true, principleId: record.principleId, version: version.version, record }`（不追加、不改任何文件字节，即使此刻 `versions.length` 已大于首次请求时也已提交过）；
     - 找到但 `requestDigest` 不等 → **在写盘前直接返回** `{ ok:false, reasonCode:'placement_request_id_conflict', nextAction: '传输重试请原样重发首次全部参数（含原 expectedVersion 与 reviewedPrincipleDigest）；若是重新审阅后的新决定，请换用新的 requestId' }`。
5. **CAS 版本检查**：`record = placements[principleId]`，`currentVersions = record?.versions ?? []`；`currentVersions.length !== expectedVersion` → `return { ok:false, reasonCode:'placement_version_conflict', nextAction }`（写盘前返回）。
6. **目标原则与审阅 digest 检查**：
   - `Object.hasOwn(state.ledger.tree.principles, principleId)` 且值为 record → 否则 `target_missing`（写盘前返回）。
   - 复用纯 helper（模块内部函数，同时供只读投影计算 `PlacementNode.reviewedPrincipleDigest` 用）：`computeReviewDigest(principle) = computeRuleCandidateReviewDigest({ id: principle.id, text: principle.text, version: principle.version })`（**只含 `id/text/version`，不含 `scope`**，归属 mutator 不改这些字段）。若 `reviewedPrincipleDigest !== computeReviewDigest(currentPrinciple)` → `return { ok:false, reasonCode:'placement_review_digest_stale', nextAction: '重新读取该原则当前正文后再提交归属' }`。
7. **按 `action` 分支做状态转换与图/引用检查（两个分支平级，绝不错位缩进）**：
   - **`action === 'place'` 分支**：
     - `parentPrincipleId !== null` 时：在 `state.ledger.tree.principles` 中存在该 UUID、不等于自身，**且 `placements[parentPrincipleId]?.versions.at(-1)` 存在、`action === 'place'`**（父本身已是 `owner_placed`）→ 否则 `return placement_parent_not_owner_placed`（写盘前返回，不检查父的运行时激活状态）。
     - 构造预计生效后的完整活跃 `parentByChild`（遍历所有 record 最新 version 中 `action === 'place'` 的 `parentPrincipleId`，再替换本次 `principleId` 的边）→ 跑 `assertPlacementGraphValid` 检查自环/多节点环与 `depth <= 8`（深度口径见 §5.2 第 3 条）→ 违规则写盘前返回 `placement_cycle` 或 `placement_depth_exceeded`。
   - **`action === 'clear'` 分支（独立步骤，不在 `place` 分支内）**：
     - 必须有 `current`（`currentVersions.at(-1)`）且 `current.action === 'place'` → 否则写盘前返回 `placement_transition_invalid`（首条 clear 或连续 clear 均拒绝）。
     - **子引用保护**：扫描所有 record 最新 version，收集所有 `action === 'place'` 且 `placement.parentPrincipleId === principleId` 的其他子 `principleId`；若非空 → 写盘前返回 `{ ok:false, reasonCode:'placement_parent_in_use', nextAction: '先用 place 将这些子原则的父改为其他 owner_placed 父原则或 direct-under-core，再执行 clear（系统不做隐式级联）', details: { childPrincipleIds: 前16个, omittedChildCount, totalChildCount } }`。
8. **构造候选新版本并做写前自校验（只在内存中构建副本，尚未写盘）**：
   - 生成 `nextVersion`：`version = currentVersions.length + 1`、服务端 `decisionId = randomUUID()`、`requestDigest = intentDigest`、`decidedAt = new Date().toISOString()`、`placement` 为 `canonicalPlacement`（place）或 `null`（clear）；
   - `nextRecord = { principleId, versions: [...currentVersions, nextVersion] }`；用 `Object.fromEntries` 生成 `nextPlacements`；
   - **写前自校验**：对 `nextVersion` 跑 `Value.Check(PrinciplePlacementVersionSchema, nextVersion)`，并对**整个** `nextPlacements` 跑 §5.6.1 的严格 parser/语义 guard → 若失败（理论上是实现 bug，fail closed）→ `try/catch` 兜住返回 `{ ok:false, reasonCode:'placement_write_failed', nextAction }`，**不写盘**。
9. **唯一落盘点**：把 `state.ledger.tree.principlePlacements = nextPlacements`（不触碰 `state.ledger.tree.principles` 或任何其他字段），确保目录存在后调 `atomicWriteFileSync(filePath, serializeLedger(state.ledger))`，返回 `{ ok:true, applied:true, idempotentReplay:false, principleId, version: nextVersion.version, record: nextRecord }`。外层 `try { return withLock(...) } catch (err)` 区分两类异常（需在 `principle-tree-ledger.ts:196` 现有 `import { withLock, withLockAsync }` 中加入 `LockAcquisitionError`，该符号在 `ledger-file-lock.ts:37` 定义、本文件第 195 行已 re-export）：`err instanceof LockAcquisitionError` → 返回 `{ ok:false, reasonCode:'placement_lock_unavailable', nextAction }`（锁未获取，文件未动）；其余异常 → 返回 `{ ok:false, reasonCode:'placement_write_failed', nextAction }`（不裸抛给调用方当崩溃，且两者 `nextAction` 都要求原样参数+同 `requestId` 幂等重试）。

### 5.8 失败域隔离、`saveLedger` 并发保护与 codec 往返

1. **公共 `parseTree`（`ledger-codec.ts:143-154`）不做 `principlePlacements` 严格校验（R-16）**：
   - 现有 `parseTree` 的 `{ ...raw }` 会自动把 `raw.principlePlacements` 原样保留在返回树对象上，`serializeLedger` 也会原样序列化它——因此 codec 文件只需确认 round-trip 保留行为，**无需在 `parseTree` 增加对该键的抛错调用**（若给 `LedgerTreeStore` 声明了可选类型，`parseTree` 返回值类型自然兼容）。
   - 这样：归属子文档语法/语义畸形**不会**导致 `readLedgerFileState` 进入 catch 返回空 `principles` 树，`availability.status` 仍为 `'ok'`，`readTrustedPrinciples`、`resolveCandidatePrincipleIdentity`、Reuse、规则绑定与运行时激活读取全部照常。`availability.corrupt` 的现有判定逻辑完全不动。
   - **严格 `parsePrinciplePlacements` 只在两处被调用**：(a) `mutatePrinciplePlacement` 锁内；(b) 归属只读装配器拿到 `readLedgerFileState` 快照后。任何畸形、跳号、重复 `decisionId`、同 `(actorId, requestId)`、非法 T-id、非法 UUID、错误 action/空值组合都被它判为 `placement_store_invalid`，绝不静默当 `{}`（否则已 `clear` 的归属会复活成模型建议）。
2. **`saveLedger` 与 `saveLedgerAsync` 双双加防旧快照覆盖**：
   - 修改 `principle-tree-ledger.ts:277-281` 的私有 `treeWithoutBindingAuthority` 为 `treeWithoutGovernanceAuthorities`：
     ```ts
     function treeWithoutGovernanceAuthorities(store: HybridLedgerStore): LedgerTreeStore {
       const { ruleCandidateBindings: _rb, principlePlacements: _pp, ...rest } = store.tree;
       return rest;
     }
     ```
     因为返回的 `rest` 一定不含这两个键，`saveLedger` 中 `{ ...current.tree, ...rest }` 会保留锁内 `current` 的这两个键（即使 caller 快照里它们恰好缺失也不会误删）。
   - **同步更新 `saveLedger`（第 286 行）和 `saveLedgerAsync`（第 832 行）两处调用点**以及注释（两个 append-only 治理子树的唯一写者分别是 `mutateRuleCandidateBinding` 和 `mutatePrinciplePlacement`），并补 `save→load` 保字段 round-trip 测试（ADR-0017 §4）。
   - 归属 mutator 不写 `state.ledger.tree.principles`，所以 pruning 等 `load→save` 流程即便回写旧 `principles` map 也**不会覆盖任何归属字段**（既有的 `principles` 快照覆盖其他资产编辑问题是账本既有边界，本 SPEC 不把归属状态放进 `principles` 从而完全避开它，另记 follow-up）。

### 5.9 归属只读投影契约与消费接口

#### 5.9.1 分类判别联合（每个原则恰好落入一个分支）

```ts
type PrincipleClassification =
  | {
      kind: 'owner_placed';
      authority: 'owner';
      coreAxiomIds: string[];              // 可为空：Owner 明确判定不挂特定核心公理
      parentPrincipleId: string | null;
      version: number;
      decisionId: string;
      placementFreshness: 'current' | 'review_digest_stale';
    }
  | {
      kind: 'model_suggested';
      authority: 'model_suggestion';       // 不是 Owner！
      coreAxiomIds: string[];              // 可为空：Stage B 明确判定无适用公理
      parentPrincipleId: null;
      sourceStageBArtifactId: string;
      sourceCandidateId: string;
      sourceContentDigest: string;         // 裸 64 hex
      sourceScope: PrincipleScope;         // Stage B 原件的 scope（参考值；当前 node.scope 仍读 Principle.scope）
    }
  | {
      kind: 'owner_cleared';
      authority: 'owner';
      version: number;                     // 最新 clear 的 version
      decisionId: string;
      reason: string;                      // Owner 自己填写的理由
      modelSuggestionSuppressed: true;
    }
  | {
      kind: 'unclassified';
      authority: 'none';
      reasonCode: PlacementUnclassifiedReasonCode; // 直接引用 §5.4.2 的 11 码闭集联合类型，禁止手写子集或 as 强转
      nextAction: string;
    };
```

其中 `owner_placed.placementFreshness` 的计算公式明确为：`computeReviewDigest(currentPrinciple) === latestVersion.reviewedPrincipleDigest ? 'current' : 'review_digest_stale'`。由于 `place` 不修改 `text` / `version`，`reviewedPrincipleDigest` 在写入后依然与当前原则相等（不会“出生即 stale”）；只有外部之后改了 `Principle.text` 或 `Principle.version` 才会变成 `review_digest_stale`（外部单独改 `scope` 不会使结构归属过期，因为归属绑定的是原则文本内容）。

**顶层投影结果也不是“永远成功返回一棵树”**：

```ts
type PrinciplePlacementProjectionResult =
  | { status: 'ok'; projection: PrinciplePlacementProjection }
  | {
      status: 'unavailable';
      reasonCode: 'ledger_unavailable' | 'ledger_corrupt' | 'placement_store_invalid';
      nextAction: string;
    };
```

映射规则精确到来源（不猜文本、无需改 `readLedgerFileState`）：
- `readLedgerFileState` 返回 `availability.status === 'unreadable'` → 返回 `reasonCode: availability.corrupt ? 'ledger_corrupt' : 'ledger_unavailable'`（`corrupt` 只来自现有 `RuleCandidateBindingCorruptionError` 或现有文件可用性实现，归属 parser 不参与这里）。
- 账本本身 `availability.status` 为 `'ok'`（`'empty'` 时 `principlePlacements` 必为 `undefined`，parser 恒返回 `{}` 不会触发此分支），但对 `state.ledger.tree.principlePlacements` 调归属专用 `parsePrinciplePlacements` 抛错 → 返回 `{ status:'unavailable', reasonCode:'placement_store_invalid', nextAction }`，**不返回任何 fallback 模型建议树**；同时，因为公共 `parseTree` 没抛错，账本里的 `principles`、Stage C `trustedContext`、身份解析和 Reuse 全部照常可读（对照测试验证）。
- 若账本可读且归属 parser 通过，只是 SQLite `state.db` 打不开导致模型建议算不出来：投影仍返回 `status: 'ok'`，所有 `owner_placed` / `owner_cleared` 完整保留在森林中（子树不断链），受影响的无 Owner 决定条目标 `unclassified(reasonCode: 'suggestion_source_unavailable')`，且 `summary.suggestionSourceAvailable = false`。

#### 5.9.2 投影节点与集合结构

- `nodesById: Record<principleId, PlacementNode>`：每个 canonical UUID 原则恰好一个节点。`PlacementNode` 含：
  - `principleId, text, status, scope, version`（`status` 与 `scope` 原样取自 `Principle`，核心投影不偷过滤 `archived/deprecated`）；
  - `reviewedPrincipleDigest: string`（纯函数按 `{id,text,version}` 算好的当前审阅 digest，CLI `show` / `place --dry-run` 直接返回给 Owner 供下一步 `--confirm` 使用，因此**无需为 digest helper 单独扩大公共导出**）；
  - `nonCandidateOriginRefCount: number`（`derivedFromPainIds` 中在 `principle_candidates` 查不到记录的引用计数，显式字段）；
  - `classification: PrincipleClassification`；
  - `effectiveCoreAxiomIds: string[]`（`owner_placed` 取 Owner 数组，`model_suggested` 取模型数组，其余为 `[]`）；
  - `advisoryEvidence`（可选提示，不影响归属）：
    - `suggestedAdditionalCoreAxiomIds`：来自该原则 `reuseEvidence` 对应候选各自精确解析出的 Stage B `coreAxiomIds` 并集，去掉 `effectiveCoreAxiomIds` 后的部分（含义：“新复用候选曾提出过这些额外公理，供 Owner 参考是否扩充归属”——**只作提示，不自动把原则加进额外分支**）；
    - `consideredReuseEvidenceCount`、`unresolvedEvidenceCount`、`omittedDetailCount`：明细数组最多返回 16 条，超出如实计入 `omittedDetailCount`（EP-03 ERR-187）。
- `anchorIndex: Record<string, AnchorMembership[]>`：key 为 10 个合法 `CorePrinciple.id`，每项 `{ principleId, linkKind: 'core_anchor', isCanonicalLocation: boolean, authority: 'owner' | 'model_suggestion' }`，成员与 `isCanonicalLocation` 严格按 §5.2 第 5 条定义。按 `(authority === 'owner' ? 0 : 1, principleId)` 确定性排序。
- `canonicalForest`：严格单出现的树（规范位置与异常父指针兜底规则见 §5.2 第 5 条），含 `logical_root`、`CorePrinciple` 分支、`direct_unanchored` 桶和 UUID 原则引用节点（链接上带 `parentLinkUnresolved: boolean` 标记）。
- `ownerClearedPrincipleIds: string[]` 与 `unclassifiedPrincipleIds: string[]`：显式平铺列出（这两个桶不进 `canonicalForest` 分支）。
- `summary`（命名精确，避免把“全部 UUID 原则数”与“树中节点数”混淆）：
  - `ownerPlaced`、`modelSuggested`、`ownerCleared`、`unclassified`（**在 `'all'` 和 `'owner'` 两种模式下都始终表示未过滤的全量分类计数**；`--authority owner` 只过滤 `canonicalForest` 与 `anchorIndex` 的成员，不改动这四个分类计数，并额外给出 `filteredOutModelSuggested = modelSuggested`）；
  - `totalUuidPrinciples`：**所有 canonical UUID 原则总数**，恒等式为 `ownerPlaced + modelSuggested + ownerCleared + unclassified`（在四种桶数量各不相等的非对称样本上验证，防 ERR-182）；
  - `forestPrincipleCount`：实际出现在 `canonicalForest` 中的 UUID 原则引用节点总数（默认 `all` 模式下恒等于 `ownerPlaced + modelSuggested`；`owner` 模式下恒等于 `ownerPlaced`），并断言每个 `nodeRef` 恰好出现一次、从逻辑根全部可达；
  - `excludedNonCanonicalPrincipleCount`（历史 `T-01` 等非 UUID 行，不进 UUID 节点图；附前 16 个 ID 与 `omittedExcludedIdCount`）；
  - `crossAnchorReferenceCount`：定义为 `anchorIndex` 中所有 `isCanonicalLocation === false` 的条目总数（交叉引用与有父节点索引链接之和的确定公式；不声称它解释与 `totalUuidPrinciples` 的差，因为 `ownerCleared`/`unclassified`/空公理节点本来就不进 `anchorIndex`）；
  - `unresolvedParentLinkCount`：因外部手改导致父指针无效而触发兜底回退的链接数（正常写入路径恒为 0）；
  - `suggestionSourceAvailable: boolean`。

**纯计算与 I/O 分离**：

- `buildPrinciplePlacementProjection(input: PureProjectionInput): PrinciplePlacementProjection`：core **内部**纯函数（不必进公共 barrel）。输入 loader 已预取好的 `principles`、已验证的 `placements`、以及按 ID 预取的 `candidateById / identityResolutions / stageBSuggestions / availability` 映射；不碰 fs、不碰 SQLite、不调 adapter I/O 方法、不调用 `Date.now()`，同样输入必得深度相等输出。
- `loadPrinciplePlacementProjection(opts: { stateDir: string; stateManager: RuntimeStateManager; ledgerAdapter: PrincipleTreeLedgerAdapter; authority?: 'all' | 'owner' }): Promise<PrinciplePlacementProjectionResult>`：薄 I/O 装配（公开导出给 CLI）。
  1. 先一次性读 `const state = readLedgerFileState(opts.stateDir)`；`unreadable` 按上面映射直接返回 `unavailable`。
  2. 对该**同一 `state` 快照**中的 `tree.principlePlacements` 跑归属专用 `parsePrinciplePlacements`；失败立即返回 `unavailable('placement_store_invalid')`（不 fallback）。
  3. 按 §5.4.3 用这份 `state` 预取候选与 `identityResolutions`（所有 `resolveCandidatePrincipleIdentity` 调用都传第 3 参 `state`；SQLite 打不开时设置 `suggestionSourceAvailable = false`，有 Owner 决定的条目不受影响），再预取各唯一 mint 候选的 Stage B 核验结果，最后调用纯 `buildPrinciplePlacementProjection`。
  - 不新建后台进程、不做 TTL 缓存；`placement` 写入者清单与公共导出最小集合见 §6。

### 5.10 Canonical UUID 前置加固（防止 `T-NN` 污染）

这是与新归属功能同一发布批次落地的 P0 契约对齐（可拆为独立先行 commit/PR，便于单独回归验证，见 §8 单变量实验纪律）：

1. 统一资格判据：任何作为“canonical Principle 关联/复用/去重目标”的条目，除了满足各自生命周期状态条件外，必须 `isCanonicalBindingPrincipleId(principle.id)` 且 `!isCorePrincipleId(principle.id)`。复用 `rule-candidate-binding.ts:109` 已导出的 `isCanonicalBindingPrincipleId`（其 `UUID` 正则为 v1–v5；若想抽成更通用的 `isCanonicalPrincipleId` 名字并 re-export 别名，应在一个地方定义正则而不复制）。
2. 修改三个目标选择点（**只过滤目标候选，不删除账本里的旧行**）：
   - `principle-tree-ledger-adapter.ts` `readTrustedPrinciples()`（第 538 行）：filter 中追加 canonical UUID 检查，避免 Stage C 的 `trustedContext.principles` 暴露一个下游必拒的 `T-01`。
   - `principle-reuse/reuse-retrieval.ts` `readReusablePrinciples()`（第 95–101 行）：跳过非 canonical UUID 的 ledger 行；`buildReuseShortlist` 因此不会再把 `T-01` 交给 LLM 或 Owner `--principle-id` 选择（`reuseEvidence` 不会再写到 `T-01` 上）。
   - `principle-tree-ledger.ts` `findExactDuplicatePrinciple()`（第 316–330 行）：扫描候选 survivor 时跳过非 canonical UUID 行，避免新原则被 exact-dedup 合并到 `T-01` 行导致后续身份解析失败。
3. `reuse-evaluation-output.ts:19-23` 那条“live ledger 里有 bootstrap `T-xx` 所以 selectedPrincipleId 不校验 UUID”的过时注释同步修正为真实不变量（shortlist 现在只含 canonical UUID 目标；`selectedPrincipleId` 最终仍须通过 `proposal.candidates.some(...)` 白名单成员校验）。
4. 更新文档中声称“ledger T-xx 行是 reuse target”的相关测试 fixture：把测试里的 canonical 原则 ID 改为 UUID；保留至少一条**显式构造带 `T-01` 遗留行的负控测试**，断言它被排除且新候选正常解析为 UUID 原则（而不是删除该场景来让测试变绿，遵守 AGENTS §15 与 EP-09）。

### 5.11 CLI 与治理接口契约（本版不做 HTTP / UI 写入）

为了不改 `program.ts` 根命令注册并复用现有入口，扩展已注册的 `pd principles` 命令（[principles-stats.ts:667-689](../../packages/pd-cli/src/commands/principles-stats.ts#L667-L689)），新增子命令组 `placement`。处理逻辑放在新文件 `packages/pd-cli/src/commands/principles-placement.ts`，由 `registerPrinciplesCommand` 挂到 `principlesCmd` 下（因此 `program.ts` 现有 `registerPrinciplesCommand(program)` 一行无需改动，测试仍用真实 `program` 解析验证）。

| 命令 | 行为 | 关键参数与规则 |
| --- | --- | --- |
| `pd principles placement tree` | 只读输出归属投影（默认 `canonicalForest` + 必要 index 摘要，完整 `anchorIndex` 可用 `--view full` 输出） | `--authority owner\|all`（默认 `all`；`owner` 时只把 `owner_placed` 放入分支，`model_suggested` 不进分支但仍计入 `summary.filteredOutModelSuggested`）、`--workspace <dir>`、`--json`。纯只读，绝不写 placement。 |
| `pd principles placement show` | 只读输出单条原则的 classification、来源 artifactId/digest、归属版本历史摘要与 freshness | `--principle-id <uuid>`（必填）、`--include-history`（默认只返回当前版本与 version 数，防止超大 stdout）、`--json`。 |
| `pd principles placement place` | Owner 写入完整目标归属（**只**追加 `place` version，不改 `principles` 任何字段） | 见下方参数规则。 |
| `pd principles placement clear` | Owner 清除当前归属并抑制模型建议（追加 `clear` version；有子引用时拒绝） | `--principle-id <uuid>`、`--reason <text>`（必填非空白）、`--expected-version <int>`（必填）、`--request-id <id>`（可选）、`--reviewed-principle-digest <d>`（可选，同 place）、`--dry-run` / `--confirm`、`--json`。 |

**`place` 参数规则（全部在真实 Commander parser 或 handler 首行校验，任何失败先于账本加锁写入，`cli-5`）**：

- 必填：`--principle-id <uuid>`、`--reason <text>`、`--expected-version <int>`（parse 为整数并校验 `>=0`）。**没有 `--scope` 参数**：`place` 不修改资产 `scope`，少一个与归属无关的参数就少一处误解（R-17）。
- **完整目标状态必须显式给出，不用省略参数表达隐式保留**：
  - 公理锚点：要么给至少一个 `--core-axiom <T-id>`（可重复，`collect` 收集，parse 后逐个用 `isCorePrincipleId` 校验），要么显式给 `--unanchored`（表示 Owner 明确选择 0 个公理）；两者互斥，一个都没给 → 拒绝 `placement_input_incomplete` 并提示补参数。这样避免用户只想改父原则却忘了带 `--core-axiom` 而把公理清空。
  - 细化父：要么给 `--parent-principle-id <uuid>`（该父当前必须已是 `owner_placed`），要么显式给 `--direct-under-core`（正布尔参数，表示不设细化父、直接挂公理下）；两者互斥，一个都没给 → 同样拒绝。**不使用 `--no-parent` 这类 Commander `--no-*` 标志**，避免 Commander 把 `opts.parent` 默认置为 `true` 的坑（`cli-3-negated-flags-parser-tests`）。
- **幂等链与 `requestId`（传输重试 vs 新决定严格区分）**：
  - `place` 与 `clear` 都接受可选 `--request-id <id>`。
  - 同一 `requestId` 的**传输层重试**（例如网络/进程超时后客户端没收到响应）**必须原样复用首次请求的全部字段，包括原 `expectedVersion` 和原 `reviewedPrincipleDigest`**。因为 `intentDigest` 包含这两个前置条件字段，若客户端“重读最新状态后带着同一 `requestId` 换新 `expectedVersion` 重试”，会被判为 `placement_request_id_conflict`（与 `mutateRuleCandidateBinding:918-923` 把 `expectedRevision` 纳入同 key 比对的行为完全一致），**不会**幂等成功。
  - **重新审阅后的新决定或刷新过前置条件的重试，必须换用新的 `requestId`**（此时走正常 CAS；版本已推进则得到 `placement_version_conflict`）。`placement_request_id_conflict` 的固定 `nextAction` 明确写出这两句话。
- 审阅 digest 与两步确认流程（保证超时重试幂等不断链）：
  - 调用 `place --dry-run`（或 `clear --dry-run`，不带 `--confirm`）时：只读生成并返回一个建议的 `requestId`（UUID）、当前节点的 `reviewedPrincipleDigest`、`currentVersion`、`nextVersionIfApplied`、规范化后的 placement 预览，以及**拼好全部参数（含该 `--request-id`、原 `--expected-version`、原 `--reviewed-principle-digest`）的可复制 `--confirm` 命令字符串**，**账本文件 hash 与 mtime 完全不变**。
  - 真正执行（带 `--confirm` 且不带 `--dry-run`）：
    - `--reviewed-principle-digest`：传了则传给 mutator（推荐两步流，防审阅后文本变化）；未传时 CLI 读当前原则快照计算 digest 传给 mutator，仍由 mutator 锁内复核（保留 TOCTOU 最后防线）。
    - `--request-id`：传了则原样传给 mutator（超时重试靠它幂等）；未传则由 CLI 在调用前生成一个 UUID 并全程使用。**所有响应（成功、领域拒绝或写入异常 envelope）都必须回显实际使用的 `requestId`**，确保操作者拿到它即可原样重试。
- `--dry-run` 与 `--confirm` 互斥（`cli-4-dry-run-confirm-mutex`）：同时给出 → 拒绝 `confirmation_flag_conflict` 并退出非零；两个都不给（写命令未确认）→ 返回 `{ status:'refused', reasonCode:'explicit_owner_confirmation_required', nextAction }` 及可复制建议命令，`cli-6`，零账本写入。
- **Owner 身份解析的精确代码流程（ADR-0022 2026-11-13 Accepted Amendment 口径）**：
  - **不提供 `--owner-id` 参数**。代码里没有名为 `OwnerIdentityResolver` 的导出类，真实函数是 `resolveOwnerIdentity(process.env, defaultOwnerIdentityHomeDir())`（[owner-identity.ts:206-233](../../packages/principles-core/src/runtime/owner-identity.ts#L206-L233)；ADR 散文中的 `OwnerIdentityResolver` 是它的概念名）。
  - `resolveOwnerIdentity` 返回 `{ ownerId, credentialId, source: 'env' | 'file' | 'none' | 'invalid_env', error? }`，**不返回 `authenticationMethod`，也不校验密钥**。CLI 显式要求：`identity.source === 'env' || identity.source === 'file'`、`identity.ownerId` 为非空字符串、`identity.credentialId` 为非空字符串（拒绝 `'none'` / `'invalid_env'` / 任何 `error` 非空）。
  - CLI **固定**填 `owner = { actorId: identity.ownerId, credentialId: identity.credentialId, principalKind: 'configured_owner', authenticationMethod: 'cli_owner_credential' }`（与 `runtime-activation.ts` CLI 固定 `'cli_owner_credential'` 的惯例一致，与 `pd activation promote`“身份已登记”判据一致）。`credentialId` 是标识符不是密钥，绝不打印到日志秘密位或读取任何 token。拒绝 `system`、`break_glass` 与已退役新写的 `console_token`（ADR-0022:117 明文“仅用于读取既有行”）。
- **输出与退出契约**：
  - `--json` 时 stdout **只有**一个合法 JSON 对象（`cli-1`）；不出现日志 banner 或人类提示混入 stdout。
  - 任何拒绝/失败返回对象都含 `reasonCode` 和 `nextAction`（`cli-6`），并遵守 `cli-2`：失败路径 `return`/`throw` 后不再执行任何写代码（用 stub `process.exit` 测试验证 `process.exit` 调用后无后续变更）。
  - 成功写响应包含：`{ status: 'ok', applied, idempotentReplay, principleId, version, decisionId, requestId, runtimeImpact: 'none', placement }`。`runtimeImpact: 'none'` 是硬契约——本操作不改变任何运行时激活，也不改变 `principles` 资产行字段。

**未来 HTTP / Console 接入原则（本 SPEC 不实现）**：未来若加 Console 路由，必须先单独扩展 `PlacementAuthenticationMethodSchema` 加 `'local_owner_session'`（**不得**复活 `console_token`），按 ADR-0022 Amendment §7 落实 loopback/Host/Origin/Content-Type 边界，路由层解析 `local_owner_session` 主体后把带 `credentialId` 的 principal 传给**同一个** `mutatePrinciplePlacement`，绝不在 `pd-console` server model 里自己 `JSON.parse` + `writeFileSync` 改 `_tree.principlePlacements`（投影读取统一走 core loader）。

### 5.12 运行时零干扰契约（硬红线）

以下任何一条被违反，实现都不得合入：

1. `mutatePrinciplePlacement` 不读取也不写入 SQLite；不调用 `ActivationDispatcher`、`ApprovalCompletionService`、`SqliteActivationStateStore`、`SqliteActivationSafetyStore`。
2. `place` 和 `clear` **完全不写 `state.ledger.tree.principles`**：不仅不改 `status`、`text`、`version`，连 `scope`、`updatedAt` 等任何资产字段都不改，也不调用 `activatePrinciple` / `archivePrinciple` / `updatePrinciple`。它们只在 `state.ledger.tree` 上替换 `principlePlacements` 键。
3. 归属字段（`coreAxiomIds` 或投影树拓扑）**不被以下消费者读取**：
   - `ActivationDispatcher` / `resolveLedgerActivationId` / `prompt-activation-reader-contract.ts`；
   - `active-principle-prompt.ts`（Native 或 adaptive 选择）；
   - `production-rulehost-gate.ts` / `rule-policy` 求值器；
   - `ruleCandidateBindings` 的校验与解析、`resolveCandidatePrincipleIdentity`；
   - `routing-policy.ts`（本 SPEC 不写 `coreAxiomId`，旧 boost 保持原状不被唤醒）。
4. 多公理原则仍然只有**一个** `Principle.id`（UUID）。它后续产生的 PIArtifact 仍只有一个 `source_principle_id`（该 UUID），绝不把 `coreAxiomIds` 写进 `source_principle_id`。
5. 一条原则被放入多个公理分支、被 `clear` 或重新指定 `parentPrincipleId` 后，已存在的 `activations` 不会自动启停——这是**刻意设计的安全属性**，CLI 输出与文档必须如实写 `runtimeImpact: 'none'`，绝不向 Owner 暗示“换父等于切换了行为生效范围”。
6. **失败域隔离硬红线**：公共 `parseTree` / `parseHybridLedger` / `readLedgerFileState` 绝不调用归属严格 parser；`principlePlacements` 子文档损坏时，`readTrustedPrinciples`、`resolveCandidatePrincipleIdentity`、reuse 目标读取与规则绑定 mutator 对合法 `principles` / `ruleCandidateBindings` 的结果与未损坏时一致（对照测试钉死）。

---

## 6. 实施影响面清单（供实施阶段执行；本次交付不改这些文件）

### 6.1 新增文件（生产代码）

| 文件 | 内容 | 为什么放这里 |
| --- | --- | --- |
| `packages/principles-core/src/runtime/types/principle-placement.ts` | §5.6 的 TypeBox schema 与类型，以及 `MutatePrinciplePlacementRequest` / `MutatePrinciplePlacementResult` / `PlacementOwnerPrincipal` 请求响应类型（纯类型，无 I/O） | 类型独立 SSOT，供纯 placement 模块、`principle-tree-ledger.ts` 与归属 loader 引用；**`ledger-store.ts` 不 import 它**（`LedgerTreeStore` 只持 `unknown`），也不在 `types/index.ts` 汇总导出。Request/Result/OwnerPrincipal 由 `principle-tree-ledger.ts` 按名 `export type { ... } from './runtime/types/principle-placement.js'` 供子路径消费。 |
| `packages/principles-core/src/runtime/principle-tree/principle-placement.ts` | 纯语义 guard/parser、图无环/深度/子引用校验、内部 digest helper、Stage B 纯核验 `resolveStageBProvenance`、内部纯 `buildPrinciplePlacementProjection`、`PlacementUnclassifiedReasonCode` 等纯类型 | 深模块核心；纯函数无 fs/DB 导入，可单测与属性测试充分覆盖。纯投影函数本身**不进公共 barrel**。 |
| `packages/principles-core/src/runtime/principle-tree/principle-placement-read-model.ts` | 薄 I/O 装配 `loadPrinciplePlacementProjection` 与 core 包内预取 helper `fetchStageBPredecessorData`（只被包内相对 import，不进 barrel） | 把 I/O 编排与纯计算分开，调用方（CLI / 未来 Console）共用同一装配逻辑，不复制查询顺序。 |
| `packages/pd-cli/src/commands/principles-placement.ts` | `registerPrinciplesPlacementCommands(principlesCmd: Command)` 及 handler | 避免继续膨胀 `principles-stats.ts`（已 690+ 行），但仍挂在既有 `principles` 根下。 |

### 6.2 修改的生产文件

| 文件 | 最小修改内容 |
| --- | --- |
| `packages/principles-core/src/runtime/types/ledger-store.ts` | `LedgerTreeStore` 仅增加可选不透明槽位 `principlePlacements?: unknown`（不 import 或 re-export 领域 schema 类型，保证 `parseTree` 无需改代码即可原样透传）。 |
| `packages/principles-core/src/principle-tree-ledger.ts` | 新增并导出 `mutatePrinciplePlacement`（固定同步签名，内部 `withLock` + 条件 `atomicWriteFileSync`，不经 `mutateLedger`；第 196 行本地 import 补 `LockAcquisitionError`）；按名 `export type` re-export Request/Result 两个类型；`findExactDuplicatePrinciple` 跳过非 canonical UUID ID；`treeWithoutBindingAuthority` 改名为 `treeWithoutGovernanceAuthorities` 并**同步用于 `saveLedger`（第 286 行）与 `saveLedgerAsync`（第 832 行）**。 |
| `packages/principles-core/src/runtime/candidate-intake.ts` | `LedgerPrincipleEntrySchema` 增加 `scope: Type.Optional(PrincipleScopeSchema)` 与类型字段（修正注释而不顺手改 `status` 落盘行为）。 |
| `packages/principles-core/src/runtime/candidate-intake-service.ts` | 私有 `toIntakeRecommendation(raw, taskKind)` 仅在 `taskKind === 'diag_router'` 且 `kind==='principle'` 时用 `abstractedPrinciple`（其他 V2 仍用 `description`）；`extractIntakeRecommendation` 扩 `taskKind` 入参、非空 source JSON 失败不再 fall through 4c、4c 数组取唯一 `kind:'principle'` 合法项不取 `arr[0]`；`#verifyDiagnosticianV2Provenance` **仅对 `owningTask.taskKind === 'diag_router'`** 调 `resolveStageBProvenance` 返回 `scope` 并传 `entry.scope`；**`taskKind === 'diagnostician'` 裸 V2 完全保留原有 `description` 写入、不传 `scope`**。保持 `status` 落盘与 Reuse Gate 决策边界不变。 |
| `packages/pd-cli/src/commands/candidate.ts` | `extractIntakeRecommendation` 仅有的两个调用点（`:146`、`:640`）显式补传候选所属任务的 `taskKind`（用现有 task 查询），保证 CLI review preview 与 `--decide` proposal 和 `intake` 的 `taskKind` 分支一致。 |
| `packages/principles-core/src/runtime/adapter/principle-tree-ledger-adapter.ts` | `expandToLedgerPrincipleStatic` 用 `entry.scope ?? 'general'`；`writeProbationEntry` 的 `dedupView` 补 `scope: survivor.scope`、`existsForCandidate` 磁盘分支补验证后的 `found.scope`；`readTrustedPrinciples()` 过滤非 canonical UUID / `isCorePrincipleId` 行。 |
| `packages/principles-core/src/runtime/principle-reuse/reuse-retrieval.ts` | `readReusablePrinciples()` 过滤非 canonical UUID / `isCorePrincipleId` 行。 |
| `packages/principles-core/src/runtime/principle-reuse/reuse-evaluation-output.ts` | 仅更新第 19–23 行关于 live ledger T-xx 的过时注释为新的 UUID 目标不变量（不改 schema 验证行为）。 |
| `packages/principles-core/src/runtime/index.ts` | 只用显式命名导出（严禁 `export *`，脚本第 43 行对 `export *` 直接 fail loud）增加 `loadPrinciplePlacementProjection`（value）与 `PrinciplePlacementProjectionResult`（type，来自 `./principle-tree/principle-placement.js` 或 loader 模块）。`packages/principles-core/package.json` `exports` **不改**（不新增 subpath）。 |
| `packages/principles-core/src/runtime/__tests__/fixtures/export-admissions.json` 与 `export-surface-baseline.json` | 按 §6.4 顺序：先与代码同 PR 加 5 条 admission → 本地运行 `--write` 重录基线 → 再运行默认 `--check` 确认 exit 0 → 两文件一起提交。 |
| `packages/openclaw-plugin/src/core/principle-tree-ledger.ts` | 若未来 plugin 真实消费方需要调用 `mutatePrinciplePlacement` 才加同名薄 re-export（届时 plugin 内也必须真实 import 使用，否则不进导出准入）；本阶段无 plugin 消费方则**不动**。 |
| `packages/pd-console/src/server/models/PrinciplesConsoleModel.ts` | 删除本地 `PrincipleScope` 联合；改从 `@principles/core/runtime` 导入**已公开导出**的 `PrincipleScope`；本地 `VALID_SCOPES` 改为 `['general','domain','scenario']` 并加与 `PrincipleScopeSchema` 同步的测试（不新增 core 导出）。 |
| `packages/pd-cli/src/commands/principles-stats.ts` | 在 `registerPrinciplesCommand` 内调用 `registerPrinciplesPlacementCommands(principlesCmd)`（约 2–3 行接线）。 |

### 6.3 明确不改的文件/目录

- `packages/principles-core/src/runtime/principle-tree/ledger-codec.ts` **生产代码逻辑不改**（`parseTree` 现有 `{ ...raw }` 与 `serializeLedger` 已透传 `principlePlacements?: unknown` 并经严格模式类型检查 0 diagnostics）；只在其测试文件/测试中新增 `principlePlacements` 正常及畸形载荷的 `parse→serialize→parse` 保留 round-trip 断言。
- `diagnostician-output.ts`、`diag-router-runner.ts` 的 `postFetchTransform` 逻辑、`diag-distiller-runner.ts` 的 prompt 与 schema（Stage B 现有产物已够用）。
- `routing-policy.ts`（不顺手重构死代码，另记 follow-up 退役单；但加回归断言证明新流程不写入 `coreAxiomId`）。
- `activation-dispatcher.ts`、所有 activation / safety / rule-policy store 和 gate、`active-principle-prompt.ts`、`prompt-budget-policy.ts`。
- `packages/create-principles-disciple/**` 下由构建生成的产物（若实施跨包发布契约，走正常源码 + 构建生成流程，绝不手改生成物，ERR-040/EP-06）。

### 6.4 Export Surface Gate、跨包构建与测试顺序

**先满足无条件运行的 Core Export Surface Gate（CI 必过）**：核实 `scripts/check-core-export-surface.mjs` 与 `packages/principles-core/src/runtime/__tests__/export-surface-admission.test.ts` 后，新增公共导出必须同时满足：

1. **最小 5 个新导出符号清单（不多导）**：

| `entry` | `symbol` | `kind` | 真实生产 `consumers` |
| --- | --- | --- | --- |
| `"./principle-tree-ledger"` | `mutatePrinciplePlacement` | `"value"` | `["packages/pd-cli/src/commands/principles-placement.ts"]` |
| `"./principle-tree-ledger"` | `MutatePrinciplePlacementRequest` | `"type"` | `["packages/pd-cli/src/commands/principles-placement.ts"]` |
| `"./principle-tree-ledger"` | `MutatePrinciplePlacementResult` | `"type"` | `["packages/pd-cli/src/commands/principles-placement.ts"]` |
| `"./runtime"` | `loadPrinciplePlacementProjection` | `"value"` | `["packages/pd-cli/src/commands/principles-placement.ts"]` |
| `"./runtime"` | `PrinciplePlacementProjectionResult` | `"type"` | `["packages/pd-cli/src/commands/principles-placement.ts"]` |

   `packages/pd-cli/src/commands/principles-placement.ts` 必须用**静态命名 import**（不能动态 `import()` 或 `require()`，脚本不认）分别从上述精确子路径导入这 5 个符号，并在文件内真实使用（value 调用；type 在类型位置引用即可，脚本 `consumerProof` 明确计算类型位置）。除此之外不导出任何纯内部 helper 或 schema 常量。
2. **每条 admission 的必填字段**（对齐现有 `export-admissions.json` schemaVersion 2 与脚本 `admissionProblems`）：
   - `entry / symbol / kind` 与上表一致；
   - `addedIn` 必须匹配 `/^PRI-\d+$/`：实施前按 AGENTS §21 Linear 工作流取得**真实 Linear 单号**填入，**严禁编造**（所以本文 header 标“待分配”）；
   - `expiresAt`：未来有效 `YYYY-MM-DD`（过期会被 CI 拒绝）；
   - `consumers`：上面的非测试源文件路径（必须真实存在、真实 import 并使用该 symbol）；
   - `whyNotInternal`：非空且 `trim().length >= 40`（说明 CLI 治理命令与 core 写边界必须共享同一 mutator/loader 契约，内联到 CLI 会绕过 core 单写者与校验）；
   - `alternativeConsidered`：`trim().length >= 20`（说明复制 mutator/loader 到 `pd-cli` 会产生第二写者、被 P4/ADR-0017 拒绝，深链私有内部文件会绕过包导出契约）。
3. **正确执行顺序（脚本规定参考面是 `git merge-base origin/main HEAD`，不是工作区 baseline，改 baseline 不能自我证明）**：
   - 在同一个 PR 里同时写好生产代码、`runtime/index.ts` 显式导出与 `export-admissions.json` 的 5 条记录；
   - **先在本地运行 `node scripts/check-core-export-surface.mjs --write`** 重录 `export-surface-baseline.json`（注意核实脚本第 1023–1030 行：`--write` 分支只执行 `buildBaseline(surface)` 写文件并 `return 0`，**本身不做 admission 或 merge-base 校验**；且未先更新 baseline 就跑 `--check` 会因 `baselineDrift` 必然退出 1，见第 687–697 行）；
   - **随后运行 `node scripts/check-core-export-surface.mjs`（默认 `--check`）并确认 exit 0**：这一步才同时验证 admission 字段与真实消费者、`git merge-base origin/main HEAD` 增量覆盖和 baseline 一致性（脚本第 687–697 行把 `baselineDrift` 计入 `errors`）；
   - 通过后把 `export-admissions.json` 与更新后的 `export-surface-baseline.json` 一起提交（CI 环境禁止 `--write`，必须在本地完成重录后提交；参考面是 `git merge-base origin/main HEAD`，改 baseline 本身不能给未准入符号开绿灯）。

**跨包构建与测试顺序（防 ERR-161 假绿）**：

`pd-console` 与 `pd-cli` 通过包解析引用 `@principles/core` 的构建产物。实施时必须：

1. 先构建 `packages/principles-core`（`npm run build`），再运行 `pd-cli` 与 `pd-console` 测试；测试前确认 `node_modules/@principles/core` 的 realpath 落在本工作树内，且消费的是刚重建的 dist（不能消费陈旧 dist 冒充绿）。
2. 跑 `ledger-schema-diff.test.ts` 守卫（ADR-0017），确认 plugin 账本文件仍是薄 re-export（该测试实际位于 `packages/principles-core/tests/` 或对应测试目录，以仓库现有 `ledger-schema-diff.test.ts` 路径为准）。

---

## 7. Clean-Slate、历史数据行为与回滚

### 7.1 历史账本条目的确定性表现（零迁移、零删除）

| 历史条目情况 | 新代码上线后的表现 | 是否写盘 |
| --- | --- | --- |
| 普通 UUID 原则，无 Owner placement，且其唯一可证 mint 候选的 Stage B `abstractedPrinciple` **严格等于**当前 `Principle.text` | 出现在 `model_suggested`（`authority: 'model_suggestion'`），可用 `--authority owner` 一键过滤只看 Owner 确认 | 不写任何归属数据 |
| 普通 UUID 原则，历史 `text` 是 Router `description` 且与 `abstractedPrinciple` 不同 | 出现在 `unclassified`，`reasonCode: 'origin_text_mismatch'`，带 `nextAction`（可由 Owner 查看当前正文后显式 `place`） | 不改写 `text`，不硬贴归属 |
| 非 Diagnostician 来源、来源候选缺失或多派生歧义的 UUID 原则 | `unclassified`（对应具体 `reasonCode`） | 不写盘 |
| 遗留 `T-01..T-10` 或其他非 UUID 行 | 保留在原文件中不动；不进 `nodesById` / `anchorIndex`；被计入 `excludedNonCanonicalPrincipleCount`；不再作为 trusted/reuse/exact-dedup 目标 | 不删除、不归档（清理另走 §18 与单独授权） |
| 新代码上线后**新建**的 V2 `kind:'principle'` 候选 | `Ledger.text = abstractedPrinciple`、`scope = Stage B scope`，无 Owner placement 时自然成为 `model_suggested`（若 `coreAxiomIds` 非空则出现在公理分支；为空则出现在 `direct_unanchored` 桶） | 正常 Ledger 写入一次，归属建议不重复写盘 |
| Owner 对任意历史 UUID 原则执行 `place` | 只要锁内 `reviewedPrincipleDigest` 与当前 `Principle` 的 `{id,text,version}` 匹配（且指定的 `parentPrincipleId` 当前已是 `owner_placed`），即可放置（哪怕它曾是 `origin_text_mismatch`，因为 Owner 审的是当前 `Principle.text` 本身） | **只追加一个归属 version；完全不修改 `principles` 中任何字段** |

### 7.2 回滚与恢复（MVP-q-3 的具体展开）

- **单条归属撤回（Phase 2）**：`pd principles placement clear ... --confirm`（前提是没有子原则正以它为 `parentPrincipleId`；若有先重挂子原则）。这是 append-only 的新 Owner 决定，保留历史 `place` 审计，`clear` 后模型建议保持抑制（`owner_cleared`）。它**不改 `Principle` 资产行任何字段**，也不影响任何运行时激活；若 Owner 想停运行中的原则，走既有的 Activation 停用/规则停用/归档流程。
- **归属整体误操作恢复**：不允许 `git checkout` 或拷贝旧 JSON 覆盖整个账本（会丢并发产生的其他原则、`ruleCandidateBindings` 和已发生决定）。对要恢复的某一条原则，由 Owner 换用**新的 `requestId`** 再发一次新的 `place` 指向先前确认过的目标值（新 `decisionId`、新 `version`），历史完整保留。
- **归属功能停用 / 代码回退**：Phase 2 归属写入对资产字段与运行时零副作用，停止调用 `pd principles placement` 或 revert 投影/CLI 消费方即可。文件里已写入的 `_tree.principlePlacements` 会被公共 `parseTree` 透传保留（revert 归属 reader 代码也不会丢这份原始数据），且它对任何运行时消费者不可见。
- **`placement_store_invalid` 数据完整性恢复（防止 ERR-192 不可关闭阻断）**：
  - 它是**文件数据损坏拒写**，不是候选队列里的业务阻塞桶——候选 intake、身份解析和运行时根本不读它、照常流动，因此不存在“候选被永久卡住、让 Owner 对反复重试麻木”的机制。
  - 它的 `nextAction` **绝不**写“请重试 place”（那会在坏历史上永远失败），而是明确写：“已暂停归属写入；**不要反复重试**；先备份原 JSON 账本文件，按 AGENTS §18 与数据恢复手册由 Owner 授权的审计修复流程核对并修复 `_tree.principlePlacements` 后，归属读写自动恢复。”
  - 在提供受控修复工具前，归属 `show/tree` 继续返回 `unavailable` 并保留诊断计数，绝不自动清空或隔离丢弃历史决定。若未来提供修复 CLI，必须是独立的显式 Owner 确认动作（先备份原文件字节再改，带 `--reason`），不在本 v1 自动修复范围。
- **Phase 1A / 1B 的回滚真相（必须让 Owner 在批准前看清）**：
  - `reuseEvaluation.enabled = false` **关不掉**正文/scope 归一化：它只控制 reuse LLM hook 的装配与跳过，而 `.text` / `scope` 的映射在 `CandidateIntakeService` 构造 entry 与 adapter 写盘代码里，与 hook 无关。
  - 代码 `revert` **也不会把已落盘的历史 Ledger 行改回 `description` / `'general'`**（而且禁止自动改写历史行）。此外已写入的 `abstractedPrinciple` 行若处于 active/candidate 状态，`readTrustedPrinciples` 会把其 `text` 暴露给后续 Stage C `trustedContext`。
  - 因此 Phase 1A / 1B 的回滚手段按 Clean-Slate §2A #4 是：revert 代码停止后续新写 + 对**本次变更后新产生且已获批准激活的原则**执行现有的可逆停用/回滚（数据行保留作审计，不做自动清洗）。正因为回滚有这一滞后性，Phase 1A / 1B **默认必须在上线前拿到 PD-Lab 允许晋级结果**（或 Owner 针对 `BLOCKED` 结果作出明确的书面风险接受决策，且该决策绝不把实验结果改写为 `PASS`）。
- **Phase 2 无新 feature flag 的理由**：Phase 2 归属写入既不写 `principles`、也不写 SQLite，归属损坏又被严格 reader 隔离在归属投影内部，独立运行时关闭开关没有保护运行时的增量价值；单条撤销用 `clear` 即可逆。若未来 Phase 4 要把归属用于 Native/Adaptive prompt 策略，则**那时**独立运行时关闭有明确风险收益，须按 §16 注册 quiet flag（默认 `enabled: false`、lifecycle 元数据齐全、真实 loader 消费测试）。

---

## 8. 验证计划、BDD、PD-Lab 与证伪标准

### 8.1 错误经验模式 → 必测证据映射

| 模式 | 本次路由/语义相关性 | 本 SPEC 中转化为的可执行验证 |
| --- | --- | --- |
| **EP-03**（HIGH, router） | 失败/降级变成成功；分类器混淆“无法分类”与“分类为空”；条件分歧样本只测全同不测 disagreements；不可关闭阻断（ERR-192） | `principlePlacements` 子文档损坏时归属投影返回 `unavailable('placement_store_invalid')` 且不 fallback 模型建议，同时账本 `principles` / `readTrustedPrinciples` / 候选 intake 仍正常；`placement_store_invalid` 的 `nextAction` 明确禁止盲目重试并指向备份修复，不误伤候选队列；`unclassified` 11 个 `reasonCode` 每个独立用例；summary 各桶数量不同的非对称样本校验恒等式；所有 refusal 带 `reasonCode + nextAction` 且在落盘前返回（文件字节 hash 实测不变）。 |
| **EP-01**（MEDIUM, router） | `as` 绕过、数组元素不校验、服务端字段被调用方伪造 | 全程 `unknown` + TypeBox + `isCorePrincipleId` / `isCanonicalBindingPrincipleId` 元素级校验；传 `T-99`、重复 T-id、`parentPrincipleId: 'T-01'`、畸形 `versions` 必拒；调用方偷塞额外键（`decidedAt / version / decisionId / nextScope / scopeChange` 等）在 hash 前被严格键白名单以 `invalid_request` 拒绝；合法 `coreAxiomIds` 先去重校验+按注册表排序规范化再算 `requestDigest`（等价不同顺序的重试幂等一致）。 |
| **EP-05**（MEDIUM, router） | 重试/循环使用旧状态 | placement mutator 每次锁内重读最新 `store` 重算 `expectedVersion` / `reviewedPrincipleDigest`；两次不同版本冲突请求序列测试断言第二次基于最新状态或明确失败，不沿用第一次结果。 |
| **EP-02**（语义补充） | 真实入口未接线；构造点/消费方漏改；`saveLedger` 旧快照覆盖 append-only 治理子树；receipt 身份矩阵 | 从 `program.ts` 真实命令树跑 CLI 写后断言 JSON 文件出现新 version；跑真实 `removeOrphanReferencesFromLedger`（`saveLedger` 调用方）与并发 `mutatePrinciplePlacement` 交错测试（ERR-168 模式）；身份矩阵覆盖 direct derived principle、reuse-resolved candidate、Owner-bound rule 互不串权（ERR-225）。 |
| **EP-06**（语义补充） | 因果断言无直接证据；SPEC 内旧事实行残留 | 本 SPEC 对所有未测准确率均标“未知/假设”；若实施中调整阈值/分支数/默认行为，直接修改正文对应行而不是只在文末写 superseded 注记（ERR-199）。 |
| **EP-07**（MEDIUM 语义相关） | 混用两次读取的快照；用展示前缀/位置推断相等或 lineage | 投影只用一次 `readLedgerFileState` 快照，所有 `resolveCandidatePrincipleIdentity(candidateId, 'principle', state)` 均显式传同一 `state`（第 3 参），不调 `listForCandidate`；Stage B 原件缺失/新 epoch 替换时不按 taskId 重取最新冒充原件。 |
| **EP-08**（语义补充） | digest 与正文字节不一致；外部 error message 直接进 telemetry | 区分 `contentDigest`（裸 64 hex，哈希 parse 后的 JSON 对象序列化）与 review digest（`sha256:` 前缀 canonical digest）的测试；日志/telemetry 只记录闭集 `reasonCode` 与计数，不把外部异常 message 原样写入。 |
| **EP-09**（语义补充） | 负控缺失、正断言间接、手写校验弱于权威规则 | 每个核心修复测试都带**对未修复行为会失败**的负控说明/临时 mutation 验证；`T-id` 测试必须包含 `T-99` 这种满足正则但非注册表成员的输入（ERR-146）；测试从真实公开入口（intake、mutator、CLI 注册）进入，不用 `readFileSync` 源码匹配冒充行为测试（AGENTS §25）；不在测试中手工插入 `activation_decisions` 来证明审批路径。 |

### 8.2 必做测试矩阵（单元 / 属性 / 集成 / 跨包）

1. **Codec 透传保留、失败域隔离与 Ledger 单写者**
   - 公共 `parseTree` 在 `principlePlacements` 缺失、合法、甚至含畸形结构（跳号、连续 clear、首条 clear、action/空值矛盾、重复 decisionId、重复 `(actorId, requestId)`、非 UUID key）时均**正常返回并保留原始 `principlePlacements` 字段**，`readLedgerFileState` 的 `availability.status` 为 `'ok'`（不进入 unreadable catch）。
   - 在上述 `principlePlacements` 畸形但 `principles` 合法的同一本账本上：
     - 归属投影返回 `{ status:'unavailable', reasonCode:'placement_store_invalid' }`（不返回任何模型建议 fallback 树），`mutatePrinciplePlacement` 返回 `{ ok:false, reasonCode:'placement_store_invalid' }`；
     - 文件字节 hash 完全不变；
     - **对照断言**：`readTrustedPrinciples`、`ledgerAdapter.resolveCandidatePrincipleIdentity(...)`、`readReusablePrinciples` 与 `CandidateIntakeService` 对该账本其他合法原则的处理结果，与把 `principlePlacements` 键删掉后的基线完全一致（证明归属损坏没有污染主账本）。
   - 跑现有 `ledger-schema-diff.test.ts`、ledger lock / exact-dedup / reuse-evidence 测试全绿。

2. **V2 正文与 scope 同源（关键回归）**
   - Fixture 构造真实 Stage A → Stage B → Stage C runner harness（使用测试 runtime adapter），其中 Stage B `abstractedPrinciple = "在变更前先确认可回退边界"`，Stage C 模型故意写 `description = "执行 rm 前先跑 git status 并检查目录"`（两者显著不同），并且 `recommendations` 里同时包含一条 `rule` recommendation（排在 principle 前或后都测）。
   - 走真实 `DiagRouterRunner` commit → `principle_candidates` → `CandidateIntakeService.intake`：
     - 断言落盘 `Principle.text` **严格等于** Stage B `abstractedPrinciple`，不等于 `description`、也不等于某条 rule 的文案（4c 唯一 principle 筛选不取 `arr[0]`）；
     - Stage B `scope = 'scenario'` 时，落盘 `Principle.scope === 'scenario'`，且经 `PrinciplesConsoleModel.listPrinciples` 读取后仍为 `'scenario'`（不为 `'general'`）；另断言 `PrinciplesConsoleModel` 本地 `VALID_SCOPES` 与 core `PrincipleScopeSchema` options 集合相等；
     - 同一未篡改候选分别跑 `extractIntakeRecommendation`（preview，含清空 `sourceRecommendationJson` 只给 artifact 的路径）、自动 intake shortlist 捕获、Owner `--decide create` 复核输入，三者比较的文本完全相同；非空 `sourceRecommendationJson` 损坏时 preview 直接返回 `input_invalid` 而不 fall through 抓别的推荐。
   - **负控**：上述断言在未修复代码上必须失败（旧代码写 `text = description`、preview 拿 description、4c 取 `arr[0]` 拿到 rule 文本、scope 写 `'general'` 且 Console 丢 `'scenario'`）。
   - Stage B `abstractedPrinciple` 为空或缺失（构造非法输入）→ V2 principle 归一化拒绝，不回落到 `description` 偷偷入库；人为篡改 SQLite `source_recommendation_json` 使其偏离 Stage B 原件 → 严格 intake 拒绝且不写账本（证明 preview 越不过最终 provenance）。
   - Adapter 回放一致性：exact-dedup 命中已有 survivor 时 `dedupView.scope === survivor.scope`；`existsForCandidate` 磁盘分支返回的 `scope` 与磁盘 survivor 一致。
   - **裸 V2 `'diagnostician'` 存量候选零回归测试（防 Major-1 回归）**：构造 `taskKind='diagnostician'`、artifact 为**裸 `DiagnosticianOutputV2`（无 `trustedContextReceipt`、无 `diag_distiller` 前驱）** 的合法 `kind:'principle'` 候选，Phase 1B 后走真实 `intake`：
     - **成功写入账本，不因缺 receipt 抛 `CandidateIntakeError` 或卡在 pending 重试**；
     - 落盘 `Principle.text === matched.description`（保持原行为）、`Principle.scope === 'general'`（未传 `entry.scope`）；
     - `preview`（`extractIntakeRecommendation` 带 `taskKind:'diagnostician'`）与自动 Reuse claim 的文本同样是 `description`，与实际写入严格一致（`cli` 两个调用点传了 `taskKind`）；
     - 归属投影中该原则为 `unclassified(reasonCode: 'stage_b_provenance_not_split_router')`，不伪造模型建议；但 Owner 仍可用当前 `reviewedPrincipleDigest` 显式 `place` 它。
   - 对照 `taskKind='diag_router'` 的候选：`preview`（含 `candidate.ts` 两个真实 CLI 入口传参路径）、自动 claim、Owner `proposalNow` 和落盘 `text` 都等于 Stage B `abstractedPrinciple`。

3. **Stage B 精确溯源与防替换（11 个 `PlacementUnclassifiedReasonCode` 全覆盖）**
   - 把 receipt `predecessorDigests` 指向的 Stage B 行替换为内容不同但同 task 的新行（或篡改 `contentJson` 一字节）→ `resolveStageBProvenance` 返回 `ok:false`（`stage_b_source_missing_or_digest_mismatch`），不产生 `model_suggested`。
   - 删除指定 `artifactId` 行但同 `taskId` 保留另一条合法 artifact → 返回 `stage_b_source_missing_or_digest_mismatch`，**不按 task 查最新顶替**；把 `contentDigest` 算成带 `'sha256:'` 前缀或哈希未 parse 的原始字符串的测试断言两者不相等（证明确实用的是裸 hex + `JSON.stringify(parsed)`）。
   - 交换/篡改 `receipt.taskId` 或 `runId` → `receipt_task_or_run_mismatch`；`predecessorDigests` 含两个同 ID → 返回指定闭集码（不强加两个校验都过造成误判）。
   - 候选与证据覆盖：把 Stage A 和 Stage B 顺序对调放在 `predecessorDigests` 里（不依赖顺序）仍能筛出唯一 Stage B；两个都伪造成 `taskKind='diag_distiller'` 且通过所有条件的双匹配 → `stage_b_source_ambiguous`；`sourceRecommendationJson` 非 V2/不匹配 → `source_recommendation_invalid`；Stage B 文本与 V2 `abstractedPrinciple` 不同 → `stage_b_principle_text_mismatch`。断言所有失败码都在 `PlacementUnclassifiedReasonCode` 闭集内且可映射进 `unclassified.reasonCode`（TS 类型级测试 + 运行时枚举覆盖）。

4. **T-NN 遗留行隔离（P0 / Phase 1A）**
   - 在真实 JSON Ledger 预置 `id='T-01'`, `status='active'`，`text` 与新候选正文归一化后相同的遗留行：
     - `findExactDuplicatePrinciple` 不选它；
     - `readReusablePrinciples` 不含 `T-01`；
     - `readTrustedPrinciples` 不含 `T-01`；
     - 走完真实 intake + exact-dedup / reuse 后，任何新 `reuseEvidence` 都不落在 `T-01` 上，`resolveCandidatePrincipleIdentity` 结果为 UUID 原则且不再卡 `candidate_identity_target_ineligible`。
   - 同时断言遗留 `T-01` 行本身**未被删除或改写**（符合 §18 默认保留）。
   - 同时验证：当账本**不含** `T-NN` 行（全为合法 UUID 原则）时，Phase 1A 对 `readTrustedPrinciples`、`readReusablePrinciples`、`findExactDuplicatePrinciple` 的输出与未改代码逐字节相等（差分证明无 `T-NN` 场景下确定性 no-op；有 `T-NN` 场景的行为面由 §8.4 的 REQUIRED 实验覆盖）。

5. **父资格 / 可达性 / 深度 / CAS / 幂等 / 并发（单元 + fast-check 属性测试）**
   - **父资格**：`parentPrincipleId` 指向 `model_suggested`（例如挂在 `T-04` 下的未确认模型建议节点）、`unclassified`、`owner_cleared` 或不存在的 UUID，全部拒绝 `placement_parent_not_owner_placed`；只有指向当前已是 `owner_placed` 的父才接受。
   - **clear 子引用保护**：父 P 下有 1 个或多个活跃子节点时，`clear` 拒绝 `placement_parent_in_use`（文件字节不变），`details.childPrincipleIds` 最多 16 个且 `omittedChildCount + childPrincipleIds.length === totalChildCount`；把所有子节点 `place` 改到别的父或 `--direct-under-core` 后，再 `clear` P 成功。允许对 P 发新的 `place`（P 仍 `owner_placed`），子树整体跟随 P 移动。
   - **可达性恒等式（含建议源离线）**：任意生成一组 `owner_placed`（含父子链与多公理）+ `model_suggested` 原则，纯投影 `summary.forestPrincipleCount === summary.ownerPlaced + summary.modelSuggested`，且每个 UUID 原则在 `canonicalForest` 恰好出现 1 次、从逻辑根可达。接着模拟 `state.db` 不可读（`suggestion_source_unavailable`）重新投影：**所有 `owner_placed` 节点及其子树仍完整在森林中**，`forestPrincipleCount === ownerPlaced`（只有 `model_suggested` 变成 `unclassified`）。
   - **外部手改文件兜底（含纯互指环与顺序无关性属性测试）**：构造 schema 合法但绕过 mutator 的记录：(a) `owner_placed` 子节点指向 `owner_cleared` 父；(b) 两个 `owner_placed` 节点 A↔B 互指为父（**不依附任何公理/父根，根向下 DFS 永远到不了**）；(c) 外部节点 C 指向该环中的 A（环下游）。对三种情况分别把节点 Map 以**多种随机插入顺序**构造，断言：投影不死循环、不丢任何节点（`forestPrincipleCount` 恒等于纳入分类的节点数、全部可从逻辑根到达），所有受影响节点按 §5.2 独立上溯算法回退挂到自身公理/`direct_unanchored` 并标 `parentLinkUnresolved: true`，且**不同插入顺序下输出的 `canonicalForest` 深度相等（确定性）**。
   - **Owner 长度 guard 与锁异常分类**：构造 `owner.actorId` 或 `credentialId` 为 201 字符（非空白）→ 在第 1 步 guard 返回 `invalid_request`（而非放到第 8 步报 `placement_write_failed`），文件字节不变；恰好 200 字符合法通过 guard。模拟 `withLock` 抛 `LockAcquisitionError` → 返回 `placement_lock_unavailable` 且 `nextAction` 明确要求“退避后用同一 `requestId` 与完全相同参数重试”；模拟 `atomicWriteFileSync` 抛错 → 返回 `placement_write_failed` 与同样的同 key 幂等重试指引。
   - **深度精确边界（口径见 §5.2）**：构造 9 个 `owner_placed` 节点、8 条父边的链 → 接受（最深 `depth = 8`）；再加 1 个节点形成 10 个节点、9 条父边 → 拒绝 `placement_depth_exceeded`（ERR-134 推满边界）。自父、2-环、3-环全部写盘前拒绝且文件字节未变。
   - `parentPrincipleId = 'T-01' / 'pd-core' / 自身 UUID`、重复 `coreAxiomIds = ['T-01','T-01']`、非注册表 `'T-99'` 全部拒绝；`coreAxiomIds = []` 在 API 层合法（`--unanchored` 显式对应），CLI 层不带 `--unanchored` 拒绝。调用方额外塞入 `decidedAt / version / decisionId / nextScope / scopeChange` 等任何白名单外字段 → `invalid_request` 且文件字节不变。
   - 两个并发 `place`（相同 `expectedVersion`、不同 `requestId`）真实并发打同一文件锁：恰好一个 `applied:true`，另一个 `placement_version_conflict`；最终 `versions` 只多 1 条。
   - **幂等与重试参数矩阵**（同步 mutator 在写盘前返回，实测拒绝/幂等回放前后文件字节 hash 不变）：
     - 首次 `place`（含把其他锚点写入）后，用**同 `requestId` + 完全相同原始字段**（含原 `expectedVersion`、原 `reviewedPrincipleDigest`）重放 → 返回 `applied:false, idempotentReplay:true`，`versions.length` 不变，文件字节 hash 与 mtime 不变；同理幂等重放 `place` 时携带的 `coreAxiomIds` 顺序打乱（如 `['T-04','T-01']` vs `['T-01','T-04']`，两者均无重复且合法）→ 规范化后 `intentDigest` 相同，仍判幂等成功；
     - 同 `requestId` 但改了 `expectedVersion`（模拟“重读状态用同 key 重试”）或改了 `reason` 或换成 `action:'clear'` → `placement_request_id_conflict`（在 CAS 之前触发）且 `nextAction` 指明重试须原样参数、新决定换新 key；
     - 换新 `requestId` 且带已过期 `expectedVersion` → `placement_version_conflict`。
   - `clear` 状态转换：首条 `clear`（`expectedVersion=0`）与对已是 `clear` 的记录连续 `clear` 均返回 `placement_transition_invalid` 且文件字节不变（不会写入下次 parse 必坏的记录）。
   - **写前自校验兜底**：即使构造出 `currentPrinciple.text` 含特殊字符等情况，落盘前 `nextVersion` schema 与整棵 `nextPlacements` 语义 guard 均通过；人为注入非法当前 `versions` 历史时在第 2 步 `placement_store_invalid` 即被拒。
   - `saveLedger` **与 `saveLedgerAsync` 两条路径**均测试：与 `mutatePrinciplePlacement` 交错后，`principlePlacements` 新版本与 `ruleCandidateBindings` 均不丢失；真实 `removeOrphanReferencesFromLedger` 并发跑也不覆盖归属记录。

6. **模型建议 vs Owner 状态机与 Freshness 公式**
   - 无 Owner record + 有效文本匹配 → `model_suggested`（其 `sourceScope` 等于 Stage B scope；若历史 `Principle.scope` 恰好不同，`node.scope` 仍等于 `Principle.scope` 且 `sourceScope` 如实显示差异，不隐藏）。归属版本模型中没有 `scope` 字段，当前资产属性 `node.scope` 与建议来源属性 `sourceScope` 是两个显式分开的字段。
   - Owner `place` 后，即便之后 Stage B 原件读取失败或新跑诊断产生不同归属 → 仍是 `owner_placed`。
   - `place` 后立即检查：`placementFreshness === 'current'`（**正控**，证明归属 mutator 没有改 `text/version` 导致出生即 stale）；此后外部修改 `Principle.text` 或 `version` → `placementFreshness === 'review_digest_stale'`，用旧 digest `place` 被拒；外部只改 `Principle.scope` 时 `node.scope` 同步反映 `Principle.scope` 且结构归属 freshness 仍 `'current'`。
   - Owner `clear` 后 → `owner_cleared` 且 `modelSuggestionSuppressed: true`，模型建议不复活。

7. **运行时零干扰与资产字段零改动（最关键的安全集成测试）**
   - 准备一个同时有：
     - 活跃 prompt activation（`channel='prompt', action='prompt_activate'`），
     - shadow 与 live 的 `code_tool_hook` activation（通过**真实审批/activation 流程**写入，带真实 `activation_decisions`、`activation_control_states`；测试不得手工 SQL 直插 `activation_decisions` 冒充审批路径，遵守 ERR-228）；
     - `ruleCandidateBindings`（经 `mutateRuleCandidateBinding` 真实绑定）；
     - 不同 `parentPrincipleId` 父子原则及多公理 `coreAxiomIds` 的工作区。
   - 执行 `place`（含换父、加多公理）与对无子引用原则执行 `clear` 前后：
     - SQLite 中 `approvals / activations / activation_decisions / activation_control_states / global_rulecode_pauses / pi_artifacts / policy_decisions` 全表行数与行内容 digest **逐字节相等**；
     - JSON Ledger 中**整个 `tree.principles` 对象的序列化内容（含 `scope`、`text`、`status`、`version`、`updatedAt`、`ruleIds`、`reuseEvidence` 等全部字段）与 `ruleCandidateBindings` 完全未变**（除并发真实 intake/pruning 在测试外不发生的干净受控环境）；
     - 调真实 `readPromptActivationCandidates` 与真实 RuleHost 候选读取，返回的候选集合和 ID/文本/digest 与操作前完全一致。

8. **CLI 真实解析器、Owner 主体与 Export Surface Gate（`pd-cli` / `principles-core`）**
   - 通过真实 `program` / `registerPrinciplesCommand` 解析执行（不直接调 handler 作为唯一证据，`cli-7`）。
   - `tree --json` / `place --dry-run --json` / `place --confirm --json` / `clear --json` 的 stdout 用 `JSON.parse` 解析为恰好 1 个对象，无 banner（`cli-1`）。
   - `--dry-run --confirm` 同给 → 非零退出，文件字节 hash 不变（`cli-4`）；不带 `--confirm` 直接 `place` → `explicit_owner_confirmation_required` 且文件不变；`--dry-run` 后文件 mtime/hash 不变，且返回了 `requestId` 与拼好 `--request-id`、`--expected-version`、`--reviewed-principle-digest` 的 `--confirm` 建议命令。
   - **端到端幂等断链测试**：先跑 `place --dry-run` 取得 `requestId` → 用该 `requestId` 执行 `--confirm` 成功 → 模拟第一次响应丢失，用**同一个 `--request-id` 和完全相同的 dry-run 参数**（原 `expected-version`、原 digest）再执行一次 `--confirm` → 返回 `idempotentReplay: true`，`versions.length` 不变；若第二次改成最新 `--expected-version` 则明确返回 `placement_request_id_conflict` 且输出中包含 `requestId` 和指引 `nextAction`。
   - `place` 缺公理选择、缺父选择、`--unanchored` 同给 `--core-axiom`、给 `place` 传 `--scope`（本版已移除该参数，Commander 应报未知参数）、传 `--owner-id spoof`（未知参数）→ 全部在写入前失败（`cli-5`）。
   - Owner 身份测试：`resolveOwnerIdentity` 在 `source='none'`、`source='invalid_env'`、缺 `credentialId`、带 `error` 时均在调用 mutator 前拒绝 `owner_principal_unavailable`；`source='env'` 或 `'file'` 且 `ownerId + credentialId` 齐全时，传给 mutator 的 `owner` 恰为 `{ actorId: ownerId, credentialId, principalKind: 'configured_owner', authenticationMethod: 'cli_owner_credential' }`（不接受 `console_token`）。
   - stub `process.exit` 触发拒绝路径，断言 stub 之后没有任何写入调用（`cli-2`）。
   - 在本地跑 `node scripts/check-core-export-surface.mjs` 与 `export-surface-admission.test.ts` 全绿：5 个新导出各有有效 admission（真实 `PRI-\d+`、未过期 `expiresAt`、长度达标的说明、真实 import 并使用的消费者文件），且无未声明的额外导出。

### 8.3 BDD 规格（Owner / CLI 可观察场景）

实施时新增 `docs/specs/features/cli/principles-placement.feature`（与现有 `docs/specs/features/cli/principles-stats.feature` 同目录并复用其 step runner 约定），场景与上述测试对齐。核心 Gherkin 契约如下：

```gherkin
Feature: 原则归属的锚定组织与 Owner 治理
  背景:
    Given 一个包含内置核心公理注册表的可写测试 workspace
    And 运行时不存在因归属操作而自动创建的审批或激活

  Scenario: 新 V2 原则的正文与归属绑定同一 Stage B 产物
    Given 一次诊断的 Stage B 产出 abstractedPrinciple 为 "变更前先确认可逆路径"
    And 该 Stage B 的 groundedOnCorePrincipleIds 为 ["T-04"] 且 scope 为 "scenario"
    And Stage C 为该原则建议写了不同的 description 文案
    When 该 principle 候选通过准入与复用门禁并 intake 写入账本
    Then 账本中该 UUID 原则的 text 严格等于 "变更前先确认可逆路径"
    And 账本中该 UUID 原则的 scope 为 "scenario"
    And 归属投影中该原则的 classification.kind 为 "model_suggested"
    And 归属投影中该原则的 authority 为 "model_suggestion"

  Scenario: 历史裸 V2 diagnostician 候选不被新增回执要求挡住入库
    Given 一条 taskKind 为 "diagnostician" 的裸 V2 原则候选且 artifact 不含 trustedContextReceipt
    When 该候选通过准入与复用门禁并执行 intake
    Then 该候选成功写入账本而不因缺少回执抛错重试
    And 账本中该原则的 text 等于其 V2 description 且 scope 为 "general"
    And 归属投影中该原则的 reasonCode 为 "stage_b_provenance_not_split_router"

  Scenario: 历史描述与抽象正文不一致时不把抽象归属硬贴上去
    Given 一条历史账本原则的 text 与其唯一 mint 来源的 Stage B abstractedPrinciple 不同
    And 该原则没有 Owner 归属版本
    When 读取归属投影
    Then 该原则出现在 unclassified 组且 reasonCode 为 "origin_text_mismatch"
    And 它不挂在任何 T-01..T-10 公理分支下

  Scenario: Owner 确认归属后模型建议不能覆盖它
    Given 一条原本 classification 为 model_suggested 的原则
    When Owner 以合法的 expectedVersion 与 reviewedPrincipleDigest 提交 place 并 --confirm
    Then 该原则的 classification.kind 变为 "owner_placed"
    And 该原则的 authority 为 "owner"
    And 账本中新增的归属版本包含 decisionId、reason 和递增的 version

  Scenario: 父原则只能选 Owner 已确认的父
    Given 原则 A 的归属为 model_suggested
    And 原则 B 没有 Owner 归属决定
    When Owner 尝试把原则 B 的 parentPrincipleId 设为原则 A 并 --confirm
    Then 返回 reasonCode 为 "placement_parent_not_owner_placed"
    And 归属账本 versions 没有新增

  Scenario: Owner 清除归属后模型建议保持抑制但不能留下断链子树
    Given 一条无子原则引用它的已 place 原则 P
    When Owner 对当前 expectedVersion 执行 clear --confirm
    Then 该原则的 classification.kind 为 "owner_cleared"
    And 它不出现在任何公理分支的 model_suggested 列表中
    And 已有归属历史仍保留在 versions 中

  Scenario: 仍被引用的父原则拒绝 clear 而不级联修改子原则
    Given 子原则 C 的 parentPrincipleId 已指向 owner_placed 父原则 P
    When Owner 对 P 执行 clear --confirm
    Then 返回 reasonCode 为 "placement_parent_in_use"
    And 返回 nextAction 指引先重挂子原则
    And P 与 C 的归属版本和 canonicalForest 连接保持不变

  Scenario: 建议源离线时 Owner 已确认的子树仍可完整到达
    Given 父原则 P 是 owner_placed 且子原则 C 的 parentPrincipleId 指向 P
    And 本地 state.db 不可读取导致模型建议源不可用
    When 读取归属投影
    Then P 与 C 仍挂在 canonicalForest 下且可从逻辑根到达
    And 没有 Owner 决定的条目标为 unclassified 且 reasonCode 为 "suggestion_source_unavailable"

  Scenario: 归属变更绝不改变运行时生效权限与资产行字段
    Given 某原则存在活跃的 prompt activation 和已绑定的规则
    When Owner 对该原则执行 place 更换 parentPrincipleId 或对无子引用的原则执行 clear
    Then approvals、activations、activation_decisions 与 activation_control_states 内容完全不变
    And Ledger 中 principles 资产行的所有字段完全不变
    And 返回结果中的 runtimeImpact 等于 "none"

  Scenario: 归属子文档损坏被隔离而不拖垮资产读取
    Given 账本中的 principlePlacements 含有非法跳号版本或畸形记录
    And 账本 principles 资产行本身合法完整
    When 读取归属投影、尝试再次 place、并读取 Stage C trustedContext 与候选身份
    Then 归属投影返回 status 为 "unavailable" 且 reasonCode 为 "placement_store_invalid"
    And 归属 mutator 拒写且账本文件字节完全未变
    And 公共 parseTree 与 readTrustedPrinciples 仍正常返回原有原则
    And 归属 mutator 返回的 nextAction 明确禁止盲目重试 place

  Scenario: 遗留 T-NN 行不被当作复用或精确去重的归宿
    Given 账本 _tree.principles 中存在一条 id 为 "T-01" 且 status 为 "active" 的历史行
    And 一条新 principle 候选的正文与该行 text 相同
    When 该候选完成 intake
    Then 没有任何 reuseEvidence 被追加到 "T-01" 行
    And 该候选的身份解析不会得到 target_ineligible
```

### 8.4 PD-Lab Impact 判定与单变量实验设计

按 `docs/process/PD-LAB-USAGE.md` §2–§5 判定（**必须评估 ≠ 一律跑完整实验**）：

| 切片 | PD-Lab 判定 | 理由与验证方式 |
| --- | --- | --- |
| Phase 0（文档、Ontology、ADR 草案） | `NOT_REQUIRED` | 纯文档提案，不改 Agent 行为。 |
| Phase 1A canonical UUID 目标过滤（`readTrustedPrinciples` / reuse 池 / exact-dedup） | **`REQUIRED`** | `readTrustedPrinciples` 直接构成 Stage C `trustedContext.principles` 成员集，reuse 池过滤直接改变 Reuse 评估 LLM 的候选输入。在**含 `T-NN` 行**的工作区里删去这些成员会直接改变模型输入 payload 与 allowlist（比改正文影响更大）。不能因“在无 T-NN 的工作区它是 no-op”就预先判 NOT_REQUIRED（那是没有实验对象的子集）。只有 Phase 0 只读盘点用持久证据证明**所有目标部署工作区都不含非 UUID 原则行**、且输出在该范围逐字节不变时才可重新申请判 NOT_REQUIRED；面向未知工作区默认 `REQUIRED`。 |
| **Phase 1B 正文对齐（Ledger.text 与 reuse claim 从 `description` 改为 `abstractedPrinciple`）** | **`REQUIRED`** | 它改变 Reuse 评估 LLM 的 claim 输入，也会改变 Stage C `trustedContext.principles` 暴露文本（`candidate` 状态即被包含），影响 reuse park 决策与后续诊断 Agent 输入。确定性单测不能代替 PD-Lab 评估。 |
| Phase 2 `principlePlacements` 存储、纯投影、`pd principles placement` CLI | `NOT_REQUIRED`（**以 Phase 1A/1B 已完成验收为前置**） | 经 R-16 失败域隔离修正后，Phase 2 归属 mutator 只写 `_tree.principlePlacements`、严格 parser 不进公共 `parseTree`，归属损坏也不改变 `readTrustedPrinciples`、身份解析或 Reuse 输入（§8.2 第 1 项对照测试强制证明）。故它确实不改变任何 Agent prompt 或运行时策略。若未来提供自动推荐文案给诊断 prompt 注入则须重新判定为 REQUIRED。 |

**Phase 1A 与 Phase 1B 的两个独立单变量实验（顺序执行、各自单变量，不合并混杂）**：

两个实验分开预注册、分开跑；后一个实验的 baseline 是**前一个实验已验收并合入后的代码基线**（保证每一对 A/B 之间只有一个差异，PD-Lab §4）：

| 实验 | Arm A（baseline） | Arm B（candidate，唯一差异） | 主要观测 |
| --- | --- | --- | --- |
| **Exp-A1（Phase 1A，在含 T-NN 的受控工作区样本上）** | 未做 UUID 目标过滤的基线代码（仍含 `readTrustedPrinciples` / reuse / exact-dedup 旧行为） | 仅加入 §5.10 的三处 UUID 目标过滤（其他逻辑不动） | Stage C canonical 关联合法性（不再给模型暴露必被拒的 `T-NN` 白名单项）、`associationValidation` unresolved 率、Reuse 候选身份解析 `target_ineligible` 卡死率降为 0，以及对正常 UUID 候选的 Stage C 完成率/reuse 决策的非劣护栏 |
| **Exp-A2（Phase 1B，在 Exp-A1 已合入后的基线上）** | Exp-A1 合入后的当前基线（principle 比较与落账本仍用 `description`） | 仅把 **`taskKind === 'diag_router'`（split V2）** principle 的归一化正文与初始 scope 对齐到核验的 Stage B `abstractedPrinciple` / `sourceScope`（含 preview/shortlist 同源与 4c 不取 `arr[0]`；裸 `'diagnostician'` 路径保持原样） | Reuse 语义比较质量（盲评判同 precision / 误合并率）与非劣护栏（准入后原则供给、完成率、intake 卡 pending 率） |

**共同执行与授权纪律**：

1. **使用现有资产**：先检索 `docs/plans/2026-06-diagnostician-split/`、`experiment/prompt-v2/` 与 `docs/experiments/` 已有 fixtures/运行资产；执行器、Runner、Metrics、Blindpack、Summary 一律用仓库现有 PD-Lab CLI（`lab:run` 等），**不得自建实验 Runner**。合成 fixture 若自建只能作为离线冒烟，必须诚实标为合成证据、不能冒充真实分布结论。
2. **授权门（硬门禁）**：
   - 发起真实模型调用需要 **D2**；读取真实快照需要 **D3 / D6**（按数据分级）；要求 Owner 盲评需要 **D5**。
   - 没有有效当轮 Owner 决策记录时，实验结果词汇必须如实报 **`BLOCKED`** 或 **`NOT_RUN`**（不写成 `PASS`）；允许做的只有离线合成 fixture、合成双臂工作区与确定性 replay。绝不绕过工具不足把真实快照直接传给 probe（指南 §5.2 明确提示 `lab:probe` 本身对真实快照缺 D6 机器阻断，操作者必须自律）。
   - **BLOCKED 下的合入默认规则**：PR 的 PD-Lab Impact 字段如实标 `REQUIRED`（若实验本身未获准运行则保留实验状态 `BLOCKED` 证据并如实按指南填写 PR Impact 状态）。由于 §7.2 已证明 Phase 1A/1B 无现成运行时配置开关可即时撤回文本变化，**默认在拿到 `PASS`（或明确的 `PASS_WITH_LIMITATIONS` 且限制已接受）前不合入**。若 Owner 因现实约束决定在未跑成实验时先合入，必须由 Owner 作出**明确的书面风险接受决定**（写明未跑实验项、接受的风险、回滚只能靠代码 revert + 可逆停用已激活原则、后续补实验条件）——该书面决定属于 Owner 治理裁决，**不得**把 PD-Lab 实验结果改写成 `PASS`，也不得由 Agent 自行代签。
3. **预注册指标（数值阈值在冻结预注册时由 Owner 批准，本 SPEC 不编造已测基线）**：
   - 护栏指标（失败即不晋级）：Schema/链路完成率不低于 Arm A 超过预注册非劣 margin；Reuse LLM 幻觉目标 ID 进入 shortlist 外拒绝的比例不升高；intake 抛错/卡 pending 不恢复率不升高。
   - 主指标：Exp-A1 看 canonical 关联失败率与 `target_ineligible` 卡死率（正常 UUID 行为非劣）；Exp-A2 看语义等价候选的人工盲评判同质量与误合并率（`abstractionQuality` 类关键词启发式分数只作辅助，不单独当主结论，引用 2026-06 报告的局限）。
   - 结果词汇只用 `PASS / PASS_WITH_LIMITATIONS / BLOCKED / NOT_RUN`；未执行样本留在分母记 `UNKNOWN`，不剔除分母。

### 8.5 归属建议质量的离线审计与证伪门槛（决定是否值得保留/深化模型建议）

由于 Phase 2 不新增模型调用、只读取历史 Stage B `pi_artifacts`，可以先做**零模型成本的只读审计**（对历史账本）：

- 统计指标（按 workspace 输出 JSON 报告，不写入账本）：
  1. `origin_resolvable` / `text_match` / `model_suggested` 的覆盖率；
  2. `groundedOnCorePrincipleIds` 长度分布（`0 / 1 / 2 / 3+`），衡量“多公理”到底是常态还是少数——这是检验“必须单父树”假设的直接证据；
  3. 显式未锚定（Stage B `[]`）的比例；
  4. 若未来在受控样本中请 Owner 标注“这组 `coreAxiomIds` 作为该原则的归属是否合适”（若构成正式 Owner 盲评走 D5），计算 Owner 认可率与主要改判类型。

**建议的晋级 / 证伪条件（假设性判据，数值门槛待 Phase 0 由 Owner 冻结，不是已测事实）**：

- **若多公理比例高、单公理互斥假设被证伪** → 进一步确认本方案的多锚点 `coreAxiomIds` 优于单父 `coreAxiomId`，严格单父方案继续否决。
- **若 Owner 对 `model_suggested` 的改判率高到接近随机（或系统性偏向把大量原则塞进少数默认公理）** → 默认投影视图改为只展示 `owner_placed`（`--authority owner` 变为默认行为）或暂停 `model_suggested` 在默认树中的位置，把它降为详情页里的“诊断阶段原始标注”参考。此时**不需要改存储或迁移数据**，因为模型建议本来就是派生投影。
- **若 `parentPrincipleId` 在实践中极少被使用或大量是变相文本重复** → 收紧细化父入口（要求显式说明与父原则差异的边界），甚至在未来移除该可选指针，仅保留 Core 锚定森林；因为拓扑服务语义，不为保树而保树。

---

## 9. 风险登记册与对抗式自审

### 9.1 主要风险与缓解

| 风险 | 触发机制 | 影响面 | 内置缓解 | 残余风险 / 需要 Owner 知情的点 |
| --- | --- | --- | --- | --- |
| 模型归属“看似合法但贴错公理” | `isCorePrincipleId` 只能保证 `T-01..T-10`，不能保证语义适合 | `model_suggested` 分支误导阅读 | 每个节点强制携带 `authority: 'model_suggestion'`；CLI `tree` 支持 `--authority owner` 只看已确认；§8.5 证伪后可把默认投影改为仅 Owner | 残余存在：建议字段视觉上仍比未分类更显眼。禁止在任何输出里把 `model_suggested` 统计进 `ownerPlaced` 计数。 |
| 把细化父子误当内容修订 | Owner 为同一原则改一句话时新建一个子原则 | 概念重复、子树膨胀、Reuse 池分裂 | `parentPrincipleId` 只允许 Owner 显式给完整目标并写 `reason`；文档与 CLI help 明确“同一行为目的改文本走新工件/未来 Revision”；v1 不让 LLM 提议父指针 | 需要 Ontology 评审把“行为目的不同才新建子 Principle”写清。 |
| 文本后续被外部改写导致归属陈旧 | `updatePrinciple` 或外部工具改了 `Principle.text` | 旧归属语境不再完全贴合新文本 | `reviewedPrincipleDigest` 绑定 `{id,text,version}`（不含 scope，归属写路径不改这三个字段故出生即 fresh）；投影输出 `placementFreshness: 'review_digest_stale'`，不自动删历史 | 现有 Ledger 允许 `updatePrinciple` 泛型改 text（与 ADR-0028 不可变 Revision 目标有差距），本 SPEC 只检测提示不强行重构 text 版本模型。 |
| `saveLedger` / `saveLedgerAsync` 旧快照覆盖新归属 | pruning 的 load→modify→save 与 placement 并发 | 丢 Owner 归属决定或 `clear` 墓碑 | `treeWithoutGovernanceAuthorities` 同时剥离两种治理键并同步用于 sync/async 两个 save 函数，锁内 current 恒胜；归属 mutator 不写 `principles` map 所以也不受整表覆盖影响；两条 save 路径的集成并发回归测试 | 绕过 `saveLedger`/`mutatePrinciplePlacement` 直接手改文件的脚本仍会破坏（归属专用 parser 会以 `placement_store_invalid` 失败关闭）。 |
| 损坏归属后错误回退模型建议 | 归属读取或 parser 容错把畸形 map 当 `{}` | Owner 的 `clear` / 改判被悄悄推翻 | 归属专用 `parsePrinciplePlacements` 严格拒绝，投影返回 `unavailable('placement_store_invalid')` 且 mutator 拒写（落盘前返回、文件字节不变），绝不 fallback | 归属投影在人工审计修复前持续不可用；因不进公共 `parseTree`（R-16），资产读取与运行时不失明；候选队列不被阻塞。 |
| 父子树断链或孤儿 | `parentPrincipleId` 指向未确认模型建议父；或 `clear` 掉带子节点的父；或手改文件 | 子树从 `canonicalForest` 不可达 | 锁内强制父本身已是 `owner_placed`、`clear` 子引用保护（拒绝级联）、无环深度检查；纯投影 visited 兜底回退并标 `parentLinkUnresolved` | 父原则被改锚点时其子树随父整体移动（仍是同一父 UUID 结构，符合预期）。 |
| 幂等链在 CLI 超时重试时断裂 | 客户端重试时自动生成新 `requestId` 或复用旧 key 却改 `expectedVersion` | 重复追加归属版本或误报冲突 | `place --dry-run` 直接产出 `requestId` + 可复制 confirm 命令；所有写结果回显 `requestId`；文档与错误 `nextAction` 明确“原样参数重试用旧 key、新决定换新 key” | 操作者若无视 `nextAction` 手工改参不换 key 会被明确拒绝（fail closed 不破坏数据）。 |
| 跨工作区/跨 Owner 身份混用 | 缓存按单值变量存、或用路径/OS 用户替代 Owner | 泄露或串改另一 workspace 归属 | Phase 1 不做缓存；若后续加缓存必须 `Map<path.resolve(workspaceDir), ...>`；Owner 身份走现有 resolver，不用路径 | Console 多 workspace 并发访问时需补多 workspace Map 缓存测试（本 SPEC 的 CLI 单 workspace 每次新读无此问题）。 |
| 未来有人把树直接接进运行时而不走新 ADR | `placement` 数据可读后被顺手用于跳过审批或改路由 | 破坏治理不变量 | 架构守卫测试断言运行时 reader/dispatcher/gate 不导入 `principle-placement` 模块；SPEC 硬红线写明 | 需要 PR review 持续把关；未来合法接入必须先有单独 Accepted ADR/SPEC 再调整守卫范围。 |

### 9.2 对抗式自审（按 AGENTS §24 逐项回答）

- **是否把假设当成仓库现实？** 没有。`text=description`、`status='candidate'` 落盘、`scope='general'`、T-NN 冲突、`mutateLedger` 无条件写盘、`readLedgerFileState` 的 `availability` 闭集（无 `corrupt` status 值）、`CandidateRecord` 字段、`resolveOwnerIdentity` 返回形状、导出准入门禁均逐行核实；初稿中不准确的推断已在独立评审后修正。本机无真实账本文件这一点已明示，未编造现状统计。
- **是否创建了第二真相？** 模型建议不冗余落盘到 Ledger，直接派生自已持久化的 Stage B `pi_artifacts` 原件；Owner 归属决定本身是此前不存在的一类治理事实，存于既有账本 `_tree.principlePlacements`；当前 `scope` 仍只读 `Principle.scope`（归属不写它）。派生投影无持久副本。
- **失败域是否污染主账本？** 不会。公共 `parseTree` 透传不严格校验归属键，`readLedgerFileState` 仍对 `principles` 返回 `ok`；归属专用 reader/mutator 单独拒坏数据。这是本方案相对“照抄 `ruleCandidateBindings` 严格 parse”最关键的工程差异（R-16）。
- **是否创造了投机 seam 或浅 wrapper？** 没有新建 Provider/Factory/Registry/后台服务。`toIntakeRecommendation` 是私有纯归一化函数；纯投影与薄 I/O 装配分离是为了纯函数可测和 CLI/未来 HTTP 共用同一读取语义，不是为了抽象而抽象。
- **能否被现有模块藏住复杂度？** 可以且已经这样做：锁内 CAS/无环/digest 全藏在 `mutatePrinciplePlacement` 一个方法里，CLI 不需要理解中间步骤顺序，也无法绕过不变量。
- **是否扩大了范围？** 刻意排除了 UI、自动 LLM 父指针、自动合并、历史回填、Native prompt 策略、无关生命周期命名重构。唯一看似相邻的 V2 `text/scope` 对齐是**防止 A 归属贴 B 文本的必要条件**，不是顺手美化。
- **生产真的会调用吗？** 新生成路径复用所有 `CandidateIntakeService.intake` 必经的 V2 验证与 adapter 写入口；CLI 接线挂现有 `registerPrinciplesCommand` 并在 `program.ts` 真实树上测试；归属读模型不会被运行时误当权威。
- **降级路径正确吗？** 区分了三类降级：Owner 状态可读但建议源离线（保留 Owner 结果，受影响项标 `suggestion_source_unavailable`）、归属权威损坏（整体 `unavailable` 不 fallback）、模型建议与当前文本不符（诚实 `unclassified`）。
- **是否复活退役架构？** 没有。`ensureCorePrinciples`、monolith diagnostician、`evolution-reducer`、compiler 都不恢复；T-NN 只在只读排除计数里出现。
- **复杂度是否超过能力？** 无新文件存储面、无新 DB 表、无新后台进程、无新 flag、无新网络能力；唯一新持久键只承担 Owner 归属版本历史。

---

## 10. 分阶段实施计划与退出门禁（无工期估算）

每个 Phase 的合入由它自己的验收证据与 Owner 授权控制；未满足退出门禁不得提前推进后续 Phase。

### Phase 0 — 治理冻结、Ontology 与 ADR（纯文档）

**动作**：
1. Owner 对 §12 的 OD-1～OD-8 逐项给出决定（接受、修改或否决）。
2. 若 OD-1～OD-8 获批：先提交 `docs/architecture/DOMAIN_MODEL.md` 与 `docs/architecture/GLOSSARY.md` 的术语增补/消歧 PR，走既有 ontology 评审（同步 §3 表格中的全部区分，明确 `PrinciplePlacement` 不是 Binding、不是内容 Revision、不是 provenance）。
3. 起草新 ADR（如 `docs/adr/0032-core-anchored-principle-placement.md`），初始状态写 **`Proposed`**；只有取得真实 Owner decision evidence 后才按 ADR-0022 规则更新状态。本 SPEC 可随 PR 关联该 ADR，但不互相冒充批准。
4. 只读基线盘点（对真实部署工作区）：若 Owner 提供真实 workspace 路径，对账本与 `state.db` 以**只读模式**统计 UUID 原则数、`T-NN` 遗留行数（直接决定 Phase 1A 在目标工作区是否纯 no-op，进而决定能否满足 Phase 1A 申请 `NOT_REQUIRED` 的严格条件，见 §8.4）、可精确匹配 Stage B 正文的比例、`groundedOnCorePrincipleIds` 长度分布，形成真实基线后冻结 §8.4/§8.5 的数值门槛。
5. 按 AGENTS §21 Linear 工作流确认或创建真实实施 issue，取得真实的 `PRI-<number>` 供 Phase 1–2 PR 与 `export-admissions.json` 使用（本 SPEC 不编造单号）。

**退出门禁**：Ontology PR 合并；Owner 对 OD 的书面/决策记录；ADR 进入评审状态；真实 Linear `PRI` 单号可用。此阶段不改任何生产文件。

### Phase 1A — Canonical UUID 目标加固（独立小 PR，便于隔离验证与单变量实验）

**动作**：§5.10 的三处目标过滤 + `reuse-evaluation-output.ts` 过时注释修正 + T-NN 混入负控集成测试。PD-Lab Impact 默认判 **`REQUIRED`**（除非 Phase 0 持久证据证明目标部署工作区均无 `T-NN` 且满足 §8.4 申请例外条件）。

**退出门禁**：
- 无 `T-NN` 的正常账本 `readTrustedPrinciples` / reuse / exact-dedup 输出逐字节不变（差分测试证明）；含 `T-NN` 遗留行的负控在未改代码上失败、改后通过；无 `T-NN` 行被删除；
- core 全量目标测试绿；
- **PD-Lab**：若满足严格无 T-NN 证据例外则附差分证明；否则在授权的含 T-NN 样本上跑预注册 **Exp-A1** 并拿到 `PASS`（或 Owner 按 §8.4 规则作出明确书面风险接受决定，绝不把 `BLOCKED` 改写为 `PASS`）。

### Phase 1B — V2 正文与 `scope` 对齐（含 PD-Lab 授权与回滚滞后披露）

**动作**：§5.5（私有单向 `toIntakeRecommendation`、4b 不静默 fall through、4c 取唯一 principle 不取 `arr[0]`、`#verifyDiagnosticianV2Provenance` 用 `piArtifactStore` 核验 Stage B、`LedgerPrincipleEntry.scope`、adapter 写 scope 及 `dedupView`/`existsForCandidate` scope 一致、Console 导入共享 `PrincipleScope` 并修 `VALID_SCOPES`）。

**退出门禁**：
- 故意令 `description != abstractedPrinciple` 且同诊断含 rule recommendation 的 **`diag_router` 真实链路**集成测试全绿，带 pre-fix 负控证据（含 4c 误拿 `arr[0]` rule 文案的旧行为负控）；同时**裸 V2 `taskKind='diagnostician'`（无 receipt）候选 intakes 成功不卡 pending、文本仍用 `description`、preview 同源**的防回归测试全绿；
- Console `'scenario'` 读取不降级；
- PD-Lab Impact 正式填 `REQUIRED`；在 Phase 1A 已合入的基线上预注册并跑单变量 **Exp-A2**，拿到 `PASS`（或 `PASS_WITH_LIMITATIONS` 且限制获接受）。若实验因未授权/预算未获批而 `BLOCKED` / `NOT_RUN`，**默认不合入**；除非 Owner 针对 §7.2 明示的“无配置开关可还原、代码 revert 不改写已落盘历史行”做出明确书面风险接受决定。Agent 不得自行放行或代签。

### Phase 2 — Owner 归属存储、纯投影与 `pd principles placement` CLI

**动作**：§5.6～§5.9 与 §5.11、§5.12；最小 5 个公共导出的 admission 与 baseline 重录（§6.4）；新增 `.feature` 与真实 Commander 测试；运行时与资产字段双零干扰测试；`saveLedger` / `saveLedgerAsync` 双路径并发保护测试；公共 `parseTree` 不接入归属严格 parser 的失败域隔离测试；不引入新 feature flag，不做 HTTP 写路由和 UI。

**退出门禁**：
- ADR-0017 `ledger-schema-diff.test.ts` 与账本全套测试通过；公共 `parseTree` 透传与 `save→load` round-trip 测试通过；
- 所有 §8.2 测试（含父资格/`clear` 子引用保护、建议源离线时 `owner_placed` 子树可达性、手改文件兜底、深度 9 节点接受 / 10 节点拒绝、同步 mutator 拒绝/幂等回放文件字节不变、幂等参数矩阵、`saveLedger` 与 `saveLedgerAsync` 交错、归属损坏与 `readTrustedPrinciples`/intake 隔离对照、运行时全表与 `principles` 全字段不变）在重建 core dist 后的 core / pd-cli / pd-console 真实包测试中通过；
- BDD `principles-placement.feature` 全部场景通过；
- **Export Surface Gate**：`node scripts/check-core-export-surface.mjs` 与 `export-surface-admission.test.ts` 通过，`export-admissions.json` 使用真实 `PRI-\d+` 与真实消费者文件，`export-surface-baseline.json` 已本地 `--write` 并提交；`pd-cli` 用真实包导出 import 验证可用；
- `npm run error:context`（diff mode）对实际改动重跑，所有 HIGH 命中的 Must check 在 PR 风险契约中有对应证据。

### Phase 3 — 影子归属审计与归属质量评估（只读，不改运行时）

**动作**：在真实 Owner 授权的只读 workspace 样本上运行 `pd principles placement tree --authority all --json` 与离线归属审计，收集 §8.5 指标；Owner 抽审模型建议与实际业务直觉的吻合度。

**退出门禁（由 Owner 决定）**：
- 若模型建议质量被认可 → 保留双视图（默认显示全部但清楚区分 `authority`）；
- 若模型建议误挂多 → 仅改 CLI/投影的**默认展示开关**为 `--authority owner` 默认（代码默认值修改，不是加运行时 feature flag），模型建议仍可在 `show` 中查看；无需迁移已存数据。

### Phase 4 — 可选后续（默认不启动）

以下任何一项都必须另立独立 SPEC/ADR 并重新做 MVP 三问与 PD-Lab 评估，本 SPEC 不构成授权：

- LLM 自动提议 `parentPrincipleId`（细化父子关系）；
- 历史账本正文改写/回填（另需 Clean-Slate §2A 明确书面授权）；
- 将归属用于“已激活候选”内的检索/优先级实验（必须保审批、保 digest、保预算计费，配默认关闭 quiet flag 与 A/B 证据）；
- 与 ADR-0028 Owner 资产层 / immutable Revision / Binding 正式合并（只有在 ADR-0028 完成 Accepted 与迁移授权后讨论）。

---

## 11. MVP 四问与情绪价值总结

### `mvp-q-1-what-if-skip`（不做会怎样）

不做的具体代价不是“界面不够好看”，而是后台知识资产层的结构性断裂：

- Stage B 每次都在算核心公理归属与证据支持的范围，但落到工作区原则资产时全部被丢弃或写死为 `'general'`；
- 新候选只有通过 exact text 相同或 Owner 经 lexical+LLM 的 Reuse Gate 才会收敛到旧 UUID，否则继续产生平级 UUID 条目，Owner 在数据层看不到这些条目分别长在哪个核心能力的分支上；
- 想人工整理归属没有合法的专用存储权威，只能借用 `coreAxiomId`（单值且语义耦合旧路由）或直接改账本文件（绕过锁/审计），两者都有实证风险。

### `mvp-q-2-how-observed`（如何观察它生效）

无需 UI 就能观察：

1. `pd principles placement tree --json` 输出确定的树/森林、`authority` 标签、`summary` 与排除计数；
2. JSON 账本 `_tree.principlePlacements` 中出现带 `decisionId / reason / reviewedPrincipleDigest / owner / decidedAt` 的不可变追加版本；
3. 故意制造 digest 过期、版本并发冲突、环、T-99、T-NN survivor、归属 store 损坏时，返回结构化 `reasonCode + nextAction` 且账本文件不被部分改写；
4. 归属操作前后运行时 activation / decision 全表 digest 不变。

### `mvp-q-3-how-disabled`（如何关闭/恢复）

见 §7.2：**Phase 2 归属功能**单条用 `clear`（含模型建议抑制与无子引用前提）；整体可停止消费方并 revert PR，无运行时投递开关需求、不改 `principles` 资产字段、不删除历史归属记录、不用旧备份覆盖账本。**Phase 1A/1B** 没有现成配置开关能关掉 UUID 过滤或正文/scope 映射（`reuseEvaluation.enabled` 关不掉文本映射），代码 revert 也不会改写已落盘行——因此回滚手段是代码 revert + 对本次变更后新批准激活的原则走现有可逆停用，并因此把 PD-Lab 前置通过（或 Owner 明确书面风险接受）设为合入前门禁，不做长期新旧双写分支。

### `mvp-q-4-emotional-value`（情绪价值）

参照私有 `$PD_PRIVATE_DOCS_DIR/product/emotional-value.md`：

- **减轻的负面情绪**：面对一长串平级原则时的“信息淹没”和“纠了一遍又一遍却散着放”的失控感；不知道新经验是在强化哪条根本原则的“不清晰感”。
- **创造的正向感受**：
  - **沉淀感**：看到新教训挂在自己认可的核心价值下，之前的纠正汇成了体系而不是清单；
  - **掌控感**：模型摆的位置明确标为建议，Owner 一句话可改、可清除，且改归属不会意外改变线上拦截权限；
  - **清醒感**：`owner_cleared` 与 `unclassified` 如实显示，不用机器猜测冒充已确认事实。
- **不增加负担的保证**：归属建议自动派生，**不为归属新增任何阻塞式 inbox、强制审批 park 或弹窗**；Owner 只在想改的时候才操作。实现上若为了归类把正常候选 intake 也挂起，会直接违背这一条并破坏 OD-PRI917-05 的失败降级原则，因此明确禁止。

---

## 12. 待 Owner 拍板的决策清单（OD-1～OD-8，当前均未批准）

| 编号 | 待决问题 | 本 SPEC 推荐选项 | 备选/不采纳的代价 |
| --- | --- | --- | --- |
| **OD-1 根与公理的位置** | 核心公理是否作为行进入 `_tree.principles`？是否只有一个逻辑根？ | 公理留在外部 `CORE_PRINCIPLES`；逻辑总根只在只读投影 DTO 中，下挂 T-01..T-10（保留各自 layer） | 播种进账本会导致非 UUID 身份与治理/复用冲突（§2.3.3、R-03）。 |
| **OD-2 拓扑基数** | 每原则只允许一个公理父，还是允许多公理 + 可选一个 UUID 细化父？ | `coreAxiomIds`（0..N）+ `parentPrincipleId`（0..1，仅 Owner 设置）的归属 DAG；同时提供单出现的 `canonicalForest` | 强制单父违背 Stage B 数组契约并强迫误标（R-02）；多 UUID 父破坏身份清晰性（R-04）。 |
| **OD-3 模型建议与 Owner 决定的权威边界** | 模型建议是否在 Ledger 归属表里再存一份？默认视图是否包含建议？ | 模型建议原件已持久化在 Stage B `pi_artifacts`，**不在 Ledger 冗余物化**，归属树实时派生并标 `authority:'model_suggestion'`；`_tree.principlePlacements` 只存 Owner 决定；默认 `all` 显示但显著分权，`--authority owner` 只看 Owner（Phase 3 后可按实证调默认值） | 冗余持久化模型建议会制造第二份模型副本并混淆 Owner 权威（R-10）；默认只显示 Owner 会让初期树在 Owner 介入前显得空。需 Owner 选初期默认。 |
| **OD-4 新 V2 正文与 scope 对齐（含 Phase 1A/1B 门禁）** | 新生成 **`diag_router`（split V2）** principle 是否把 Ledger `text` 统一为 `abstractedPrinciple`、`scope` 取 Stage B 值？（历史裸 `'diagnostician'` V2 保持原 `description` 路径不变） | 是（仅 `diag_router`），且 preview/Reuse/写入通过同一 `taskKind` 参数共用同一 `.text`；Phase 1A（UUID 目标过滤）与 Phase 1B（正文/scope 对齐）各自单独预注册单变量 PD-Lab（默认均 `REQUIRED`），默认在拿到允许晋级结果前不合入 | 不改正文则无法安全把 Stage B 归属贴到账本条目（A 归属贴 B 文本）。需 Owner 知悉：这两项无现成配置开关可还原、代码 revert 不改写已落盘行；若 Owner 想在实验 `BLOCKED` 时先合入，必须签明确书面风险接受决定（OD-4 是否接受这一风险需单独表态）。 |
| **OD-5 `PrinciplePlacement` 存放、写盘方式与故障域** | Owner 归属历史存哪里、怎么写、损坏影响面多大？`place` 改不改 `Principle.scope`？ | 存于既有 JSON Ledger `_tree.principlePlacements`，`LedgerTreeStore` 持 `unknown` 槽位；**公共 `parseTree` 透传不严格校验**（归属损坏不影响资产读取/Stage C/身份解析，R-16），归属专用 parser 只在归属 reader/mutator 调用；mutator 同步签名、走 `withLock` 且**仅真实追加才写文件**（照 `mutateRuleCandidateBinding`）；`place/clear` **只写归属键、绝不改 `Principle` 行任何字段（含 `scope`）**；`saveLedger` 与 `saveLedgerAsync` 同步剥离防旧快照覆盖 | 新建独立文件/表违反单 SSOT（R-11）；接入公共 `parseTree` 抛错会拖垮 `trustedContext` 与身份解析（R-16）；让 `place` 顺带改 `Principle.scope` 会引出 digest 自 stale、`saveLedger` 回写覆盖与 clear 后残留（R-17）。`parentPrincipleId` 只能指向 `owner_placed` 父，且被引用父不可 `clear`（不自动级联）。 |
| **OD-6 历史账本处置** | 是否对历史条目做自动回填、改写 `text` 或删除遗留 T-NN 行？ | 全部不做自动改写/回填/删除；文本严格相等的历史条目自动获得建议，其余诚实 `unclassified`；T-NN 行保留但从目标池排除 | 自动回填违反 Clean-Slate §2A（R-13）；把 T-NN 留在目标池会导致复用/去重卡死。若 Owner 要求清理或回填须另给 §2A/§18 书面授权。 |
| **OD-7 运行时关系** | 是否允许树归属影响 `Ledger.status`、审批、激活、绑定、规则 enforcement 或 Native prompt 选择？ | **不允许（永久禁止自动继承）**。`runtimeImpact: 'none'` 作为硬契约；旧 `coreAxiomId` 字段保持不写入 | 一旦允许继承，将破坏现有 activation/digest/Owner 审批权威（R-06、R-15）。 |
| **OD-8 CLI 与认证入口** | v1 治理入口用 CLI 还是同步加 Console HTTP 写接口？Owner 身份如何传？ | v1 扩展 `pd principles placement ...`（`--dry-run` / `--confirm` 互斥、`place` 完整目标显式参数、`--request-id` 幂等链在 dry-run 到 confirm 间传递、`--json`）；不加 `--owner-id` 伪造入口，用 `resolveOwnerIdentity` 核 `ownerId + credentialId` 非空且 `source ∈ {env,file}`，固定 `authenticationMethod:'cli_owner_credential'`（禁新写 `console_token`）；HTTP 薄 wrapper 留作后续 UI 切片（届时加 `'local_owner_session'` 而非 `console_token`） | 同步加 HTTP 会扩大 CSRF/session/认证面与 Console model 手写 codec 漂移风险；但 Owner 若要求本阶段必须经 Console 操作，则需要追加 HTTP 安全契约切片。另注意 v1 公共导出需通过 Export Surface Gate（真实 Linear `PRI-\d+` 单号 + 5 条 admission + 真实消费者）。 |

---

## 附录 A：关键代码证据速查索引

| 主题 | 文件与行号（当前工作树） |
| --- | --- |
| Principle / Rule / Implementation rich schema | `packages/principles-core/src/runtime/types/principle-schema.ts:59-176` |
| Scope 枚举（含 `scenario`） | `packages/principles-core/src/runtime/types/principle-enums.ts:32-38` |
| Ledger 磁盘窄/富类型与 `_tree` namespace | `packages/principles-core/src/runtime/types/ledger-store.ts:43-67, 103-125, 150-155` |
| Codec parse / `_tree` 序列化 | `packages/principles-core/src/runtime/principle-tree/ledger-codec.ts:84-175` |
| `saveLedger` 剥离 `ruleCandidateBindings` 防旧快照覆盖 | `packages/principles-core/src/principle-tree-ledger.ts:267-287`（`saveLedgerAsync` 同样调用见 `829-835`） |
| `mutateLedger` 回调正常返回即写文件（故不用它做幂等拒绝 mutator） | `packages/principles-core/src/principle-tree-ledger.ts:225-256` |
| `mutateRuleCandidateBinding` 写前拒绝/回放返回、真实追加才写盘的模式 | `packages/principles-core/src/principle-tree-ledger.ts:887-968`（含 `:918-923` 同 key 含 expectedRevision 冲突判例） |
| `readLedgerFileState` catch 返回 `availability.status:'unreadable'` 与 `corrupt` 条件 | `packages/principles-core/src/principle-tree-ledger.ts:157-182` |
| exact-dedup 与 `addPrincipleToLedger` | `packages/principles-core/src/principle-tree-ledger.ts:300-364` |
| `appendReuseEvidence`（不改 `updatedAt` / 不改 text） | `packages/principles-core/src/principle-tree-ledger.ts:460-534` |
| rule binding 严格 revision / UUID 正则 / digest | `packages/principles-core/src/runtime/principle-tree/rule-candidate-binding.ts:7, 14-45, 47-74, 109` |
| 适配器 intake 展开（`status:'candidate'`, `scope:'general'`, `derivedFromPainIds:[candidateId]`） | `packages/principles-core/src/runtime/adapter/principle-tree-ledger-adapter.ts:70-96` |
| 候选身份解析（reuseEvidence + derived 并集、UUID 检查） | `packages/principles-core/src/runtime/adapter/principle-tree-ledger-adapter.ts:148-197` |
| `readTrustedPrinciples`（未过滤非 UUID） | `packages/principles-core/src/runtime/adapter/principle-tree-ledger-adapter.ts:532-548` |
| `resolveCandidatePrincipleIdentity` 支持 `preloadedState` 单快照（第 3 参） | `packages/principles-core/src/runtime/adapter/principle-tree-ledger-adapter.ts:148-197`（对比 `listForCandidate` 不接受预取快照、内部 `loadLedger` 见 :454-459，故不用于投影） |
| `CandidateRecord` 真实字段（`rawRecommendationKind` 等，无 `abstractedPrinciple`） | `packages/principles-core/src/runtime/store/candidate/candidate-store.ts:14-45` |
| `resolveOwnerIdentity` 返回形状与判据 | `packages/principles-core/src/runtime/owner-identity.ts:206-233` |
| ADR-0022 Amendment（`console_token` 仅读旧行、新写禁用） | `docs/adr/0022-owner-identity-registration.md:110-123` |
| Core Export Surface Gate 规则与 fixtures | `scripts/check-core-export-surface.mjs:38-47, 65-72, 83-94, 344-411, 688-698, 1023-1031`；`packages/principles-core/src/runtime/__tests__/fixtures/export-admissions.json` |
| `RuntimeStateManager.piArtifactStore` getter | `packages/principles-core/src/runtime/store/runtime-state-manager.ts:211-214` |
| Distiller 白名单投影字段 | `packages/principles-core/src/runtime/internalization/diag-distiller-runner.ts:80-94` |
| Distiller scope / grounding 契约与 `isCorePrincipleId` 校验 | `packages/principles-core/src/runtime/diagnostician/diag-distiller-output.ts:38-59, 164-172` |
| Distiller 允许空公理与 scope 校准 prompt | `packages/principles-core/src/runtime/diagnostician/distiller-prompt-builder.ts:157-181, 214` |
| `CORE_PRINCIPLES` 两层与预发布不原地迁移政策 | `packages/principles-core/src/runtime/core-principles/core-principle-registry.ts:10-25, 64-173` |
| Router `predecessorDigests` 写入与 `postFetchTransform` | `packages/principles-core/src/runtime/internalization/diag-router-runner.ts:467-470, 872-912` |
| `RouterContextReceiptSchema` 与裸 hex `DigestSchema` | `packages/principles-core/src/runtime/internalization/router-context-evidence.ts:21, 103-141` |
| V2 recommendation closed schema（无 scope / groundedOn） | `packages/principles-core/src/runtime/diagnostician-output.ts:122-157` |
| Committer 写 `principle_candidates` 字段映射 | `packages/principles-core/src/runtime/store/commit/diagnostician-committer.ts:225-254` |
| `LedgerPrincipleEntrySchema` | `packages/principles-core/src/runtime/candidate-intake.ts:135-172, 200-242` |
| V2 宽松 `validateRecommendation` 抢跑与 `description` 归一化 | `packages/principles-core/src/runtime/candidate-intake-service.ts:298-303, 363-382` |
| Intake kind 门禁、entry 构造、`proposalNow` 复核 | `packages/principles-core/src/runtime/candidate-intake-service.ts:838-849, 1341-1441` |
| `#verifyDiagnosticianV2Provenance` 返回 `description` | `packages/principles-core/src/runtime/candidate-intake-service.ts:1748-1760` |
| Reuse 短名单、LLM 语义评估边界 | `packages/principles-core/src/runtime/principle-reuse/reuse-retrieval.ts:35-47, 89-127`；`reuse-shortlist.ts:25-44`；`reuse-evaluation-runner.ts:146-192` |
| `recommendLifecycleRoute` 的 `coreAxiomId` boost（生产死代码） | `packages/principles-core/src/runtime/internalization/routing-policy.ts:134-178` |
| `activations` / `approvals` / `pi_artifacts` / `principle_candidates` DDL | `packages/principles-core/src/runtime/store/sqlite-connection.ts:83-107, 287-298, 380-402` |
| `activation_decisions` DDL（digest / principal / auth method 闭集） | `packages/principles-core/src/runtime/store/sqlite-connection.ts:31-68` |
| Prompt activation filter 与 UUID 规则 | `packages/principles-core/src/runtime/activation/prompt-activation-reader-contract.ts:71-77, 79, 103-254` |
| Shared prompt 读取候选与预算打包入口 | `packages/host-runtime/src/active-principle-prompt.ts:188-318, 520-623` |
| Console `PrinciplesConsoleModel` 本地 scope / status / 投影 | `packages/pd-console/src/server/models/PrinciplesConsoleModel.ts:45, 118-126, 187, 332-419, 435-481` |
| `pd principles` 现有命令注册 | `packages/pd-cli/src/commands/principles-stats.ts:667-689`；`packages/pd-cli/src/program.ts:1375` |
| 2026-06 3-arm 实验与 Owner 删除 monolith 决定 | `$PD_PRIVATE_DOCS_DIR/plans/2026-06-diagnostician-split/05-comparison-report.md:8-28, 247-280`（私有归档） |
