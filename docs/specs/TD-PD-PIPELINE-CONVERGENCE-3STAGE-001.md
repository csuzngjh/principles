# TD-PD-PIPELINE-CONVERGENCE-3STAGE-001：原则形成连接型优化技术方案（v4 · 评审止损修订版）

| 字段 | 内容 |
| --- | --- |
| 文档编号 | TD-PD-PIPELINE-CONVERGENCE-3STAGE-001（v4 — 修订 PR #2862） |
| 对应规范 | `SPEC-PD-PIPELINE-CONVERGENCE-3STAGE-001.md`（v5） |
| 状态 | **Draft / Needs Revision（已撤回旧 v3 §5 施工指令；禁止直接照旧 Exp-1 施工）** |
| 适用原则 | **先连接后创建（P2.1）、严守 OD-01/02/03 与 `owner_rule_binding` 身份红线、最小改动半径** |

> **重要止损声明**：旧版 TD v3 中的 Exp-1（在 `intake-to-internalization-bridge.ts` 合并形成链、新增 `attachedRuleCandidateMeta`、让 Artificer 消费原则链 Scribe 工件）与 `PD-Console-SPEC v0.6 §6.2` 及 `owner_rule_binding` 身份校验冲突，**已在本版彻底废止**；旧版 `TD §5` 的施工指令已撤下，任何 Agent 不得按旧版执行。

## 1. Step 0：零代码基线测量（只读查询 `state.db`）

在修改任何业务代码前，先对现有本地工作区 `.pd/state.db` 执行一次性只读统计，拿到真实基线数据后再评估各步骤投入产出比：

| 测量指标 | 查询对象（只读） | 决策用途 |
| --- | --- | --- |
| 同诊断“原则 + 关联规则”对数 | 诊断产物中的 `principleAssociation` 与对应 `principle_candidates` | 量化规则-原则关联的实际发生频率 |
| 规则链在 `awaiting_owner_binding` 停下前消耗的 LLM 调用 | `tasks` / `runs` 表中停留在 `awaiting_owner_binding` 的规则链前置 `dreamer` + `philosopher` 成功 run 数 | 量化规则链等待绑定前的真实算力浪费 |
| 从规则链停下到 Owner 完成绑定的等待时长 | 规则链 Scribe 暂停时间戳与 `owner_rule_binding` 完成时间戳之差 | 量化人工绑定摩擦，评估 Step 2（Console 预填建议）的收益 |

## 2. Step 1：Dreamer 聚焦种子候选（连接型修复，零越权）

### 2.1 问题定位与连接方案
* **现状**：`dreamer-runner.ts:150-215` 传入整份 `predecessorOutput`，`dreamer-prompt-builder.ts:179` 指示模型面向整个诊断输出 1–5 个候选，种子里的 `candidateId` 与对应 `sourceRecommendation` 从未注入 Prompt。
* **改动方案（不改拓扑、不改表结构、不改治理边界）**：
  1. 在 `packages/principles-core/src/runtime/internalization/dreamer-runner.ts` 中，从已持久化的种子候选记录中读取其对应的 `sourceRecommendation`（若历史记录缺失则显式降级并记录观测事件，不凭空捏造）。
  2. 在 `packages/principles-core/src/runtime/internalization/dreamer-prompt-builder.ts` 中新增 `focusedRecommendation` 区块：明确指令 Dreamer **围绕该聚焦推荐**展开构想，将 `predecessorOutput` 的其余诊断内容仅作为背景上下文参考，禁止抢答同一诊断中其他独立候选的机制。
  3. **预期收益**：同时解决“单 Pain 包含多个独立机制时彼此串味”与“同诊断多候选各自重复产出近义方案”两个问题。

### 2.2 Step 1 最小测试范围
* 单元测试：验证 `dreamer-prompt-builder.ts` 正确渲染 `focusedRecommendation` 与背景隔离指令；验证无聚焦字段时的安全降级。
* 集成测试：模拟单诊断包含 2 个独立推荐（如“配置修改授权”与“交付前核验”），验证两条 Dreamer 链拿到的聚焦目标彼此隔离且不丢背景证据。

## 3. Step 2：将 `diagnostician-association-shadow.ts` 接入 Console 绑定审查（PRI-1146 延续）

### 3.1 复用现有资产（严禁新建 `attachedRuleCandidateMeta`）
* `packages/principles-core/src/runtime/internalization/diagnostician-association-shadow.ts` 已完整实现规则推荐到“同 artifact 原则候选 / canonical 原则”的只读解析，并已处理歧义、悬空、过期、账本不可用等边界条件，且硬编码 `authorizesGeneration: false`。
* **改动方案**：
  1. 在 Console 绑定审查读模型/路由层调用现有 `diagnostician-association-shadow.ts` 解析结果，将其作为“建议绑定目标（Suggested Target）”透传到前端绑定表单作为**预填选项**（显式标注来源为模型声明的只读建议，附带解析状态与歧义告警）。
  2. **坚守 `PD-Console-SPEC v0.6 §6.2` 红线**：绝不自动写入 `ruleCandidateBindings`，绝不自动推进 Scribe，必须由 Owner 审阅后显式点击确认（或改选其他原则）才写入绑定。

## 4. Step 3：最小化 Exp-2（复接授权重验 + 确定性时间可见性）

### 4.1 复用 `assertArtifactEvidenceAuthorized`（补齐模型边界授权重验）
* **现状**：`packages/principles-core/src/runtime/source-authorization-boundary.ts:74-90` 已实现 `assertArtifactEvidenceAuthorized`，目前只在诊断三段调用，Dreamer / Philosopher / Scribe 调用模型前未重验。
* **改动方案**：在 `dreamer-runner.ts`、`philosopher-runner.ts`、`scribe-runner.ts` 组装 Prompt 并发起 LLM 调用前，统一调用现有 `assertArtifactEvidenceAuthorized` 重验最新授权；若 Owner 在阶段间撤销了授权，立即阻断模型调用并返回结构化拒绝原因。

### 4.2 确定性计算时间可见性，扩展现有 `formation-context.ts`（不新建 `EvidenceReferenceBundleV1`）
* **红线**：时间可见性标签（`visible_at_decision_time` / `post_hoc_owner_clarification`）**严禁由 LLM 事后推断赋值**。
* **改动方案**：
  1. **确定性来源**：在证据采集层明确定义并持久化 `decisionBoundaryAt`（对应被审查工具调用或宿主响应的真实时间戳）；所有证据条目在采集落盘时根据 `capturedAt <= decisionBoundaryAt` 及事件来源类型（原会话上下文 vs 事后 Owner 纠正消息）**确定性计算**可见性标签。
  2. **扩展现有投影**：将该字段扩展进现有 `packages/principles-core/src/runtime/internalization/formation-context.ts`（以及必要时补充进 `router-context-evidence.ts` 的 `trustedContextReceipt`），不另建平行的 `EvidenceReferenceBundleV1`。
  3. **Prompt 约束**：在 Dreamer / Philosopher / Scribe 提示词中明确分栏展示“决策当时可见材料”与“事后 Owner 澄清”，强制要求事后澄清仅用于定义未来行为期望，不得归因为宿主当时违反已知要求。

## 5. Step 4（暂缓，待 Owner OD 决策与独立拓扑 ADR）

在完成 Step 0–3 并由 Owner 正式批准 **OD-01/02/03 决策**与**独立拓扑 ADR**后，再单独设计实施：
* 规则链在获得 `owner_rule_binding` 之前不启动 Dreamer / Philosopher；
* Owner 完成绑定后，规则链 Scribe 直接锚定已绑定原则的规范文本，完整保留 `owner_rule_binding` 身份校验、Artificer、Evaluator 独立语义裁判与 RolloutReviewer 终审。

## 6. 实验与流程合规要求（立项施工前必补）

任何进入实际代码实施的子步骤（Step 1 / Step 2 / Step 3）均须满足：
1. 关联对应 Linear 工单，在 PR 描述中补齐 `mvp-q-1..4` 与 Error Experience / Task Risk Contract；
2. 对照实验复用 `experiment/prompt-v2/scripts/ab/` 现有脚本（`ab-run`、`arm-runtime`、`ab-blindpack`、`ab-preflight`），不另建平行脚本；
3. “机制遗漏 / 误合并”金标准须由 Owner 在运行前预先标注固定，并预先登记最小样本量与阈值；
4. 全程保留 `Evaluator`、`RolloutReviewer`、`revision-reopen` 与 `principle-tree-ledger` 现行职责不变。