# SPEC-PD-PIPELINE-CONVERGENCE-3STAGE-001：原则形成连接型优化与合规演进规范（v5 · 评审止损修订版）

| 字段 | 内容 |
| --- | --- |
| 文档编号 | SPEC-PD-PIPELINE-CONVERGENCE-3STAGE-001（v5 — 修订 PR #2862） |
| 配套技术方案 | `TD-PD-PIPELINE-CONVERGENCE-3STAGE-001.md`（v4） |
| 状态 | **Draft / Needs Revision（未获生产切流批准；Step 4 依赖 Owner OD-01/02/03 决策与拓扑 ADR）** |
| 适用基线 | 远端 `origin/main`（实施前固定最新 SHA） |
| 修订背景 | 吸纳对 PR #2862（`9dc4df73c`）的源码级评审结论：撤回违反 `PD-Console-SPEC v0.6 §6.2` 与 `owner_rule_binding` 身份链的旧 Exp-1 方案，撤下旧 `TD §5` 施工指令，改为**零越权、复用现有能力的连接型修复路线** |

## 1. 现行治理边界与前置依赖声明（防止设计漂移）

在阅读或实施本规范任何部分前，必须遵守以下三条现行架构与治理红线：

1. **OD-01/02/03 前置约束（`PD-Console-SPEC v0.6 §6.2`）**：在 OD-01/02/03 获 Owner 正式批准前，诊断产物中模型声明的规则→原则关联（`source_declared_relation`）**仅允许只读解析**——严禁自动写入 `ruleCandidateBindings`、严禁自动启动 Scribe、严禁绕过 Owner 绑定改变生产拓扑。
2. **规则候选身份链红线**：规则候选的原则身份只能来自 Owner 绑定（`owner_rule_binding`，见 `principle-tree-ledger-adapter.ts:164-171`），Artificer 与 Evaluator 会从 Scribe 工件回溯并重验候选身份（`candidate-identity.ts:21-46`）。**禁止让 Artificer 直接消费原则链产出的 Scribe 工件**（否则身份会被错解为 `derived_candidate`，破坏绑定、审批与激活兼容性）。
3. **先连接、后创建（P2.1）**：禁止为已存在的能力造第二套真相：
   * 规则→原则只读关联解析已由 `diagnostician-association-shadow.ts`（显式 `authorizesGeneration: false`）完整实现；
   * 模型边界授权重验已由 `assertArtifactEvidenceAuthorized`（`source-authorization-boundary.ts:74-90`）实现；
   * 形成证据有界投影与摘要映射已由 `formation-context.ts` 与 `router-context-evidence.ts` 实现；
   * 对照实验框架已由 `experiment/prompt-v2/scripts/ab/`（`ab-run`、`arm-runtime`、`ab-blindpack`、`ab-preflight`）实现。

## 2. 源码复核后的真实根因

对照 `main` 最新源码，当前内化前半段的真实浪费与缺口如下：

1. **Dreamer 缺少候选聚焦（主要浪费源）**：`dreamer-runner.ts:150-215` 将整份诊断工件传入 `dreamer-prompt-builder.ts`，未将种子候选自身的 `sourceRecommendation` 作为聚焦目标注入 Prompt；导致同一诊断的 N 个候选（无论是否关联）都在对着几乎相同的输入各自重复探索。
2. **规则链在 Scribe 预检处停等 Owner 绑定**：规则链并非往账本里写出重复原则，而是在 `scribe-runner.ts:231-275` 以 `awaiting_owner_binding` 停下（0 次模型调用）；真实浪费是停等之前白跑的 Dreamer/Philosopher 调用，以及 Owner 手工绑定的摩擦。
3. **模型边界授权重验缺口**：`assertArtifactEvidenceAuthorized` 目前只在诊断三段调用，Dreamer、Philosopher、Scribe 在调用模型前尚未重验授权。
4. **决策时点可见性缺口**：形成阶段尚未按 `AGENTS.md §1` 要求确定性区分“原决策当时已可见的期望”与“事后 Owner 澄清”。

## 3. 修订后的分步演进路线（按杠杆排序）

| 步骤 | 名称 | 性质 | 核心动作与边界 | 前置条件 |
| --- | --- | --- | --- | --- |
| **Step 0** | 基线只读测量 | 零业务代码改动 | 只读查询现行 `state.db`，统计：每诊断“原则+关联规则”对数、规则链在 `awaiting_owner_binding` 停下前消耗的 Dreamer/Philosopher 调用数、以及从停下到 Owner 绑定的时长 | 无（可立即执行） |
| **Step 1** | Dreamer 聚焦种子候选 | 连接型修复（不动拓扑、不碰治理） | 将已持久化的种子候选 `sourceRecommendation` 注入 Dreamer 作为聚焦目标，诊断其余部分作为背景；同时解决“单 Pain 多机制各自独立”与“跨候选重复探索” | Step 0 基线产出 |
| **Step 2** | 影子解析接入 Console 绑定审查 | 连接型修复（符合 PRI-1146，零越权） | 将现有 `diagnostician-association-shadow.ts` 的只读解析结果接入 Console 绑定审查界面作为“预填建议目标”，仍必须由 Owner 显式确认绑定（保持 `authorizesGeneration: false`） | Step 0 基线产出 |
| **Step 3** | 最小化 Exp-2（授权重验 + 确定性时间可见性） | 连接型修复（复用现有模块） | 在 Dreamer / Philosopher / Scribe 调用模型前接入现有 `assertArtifactEvidenceAuthorized`；在证据采集层按时间戳与 `decisionBoundaryAt` **确定性计算**时间可见性，并扩展进现有 `formation-context.ts`（不新建 `EvidenceReferenceBundleV1`） | 独立 PR，可与 Step 1/2 解耦 |
| **Step 4** | 规则链绑前免跑 Dreamer/Philosopher（合规版共享形成） | 拓扑与治理变更（**当前暂缓**） | 规则链在获得 Owner 绑定前不跑 Dreamer/Philosopher；绑定后 Scribe 直接锚定已绑定原则的规范文本，保全 `owner_rule_binding` 身份链 | **必须先获 Owner 正式批准 OD-01/02/03 决策与独立拓扑 ADR** |

## 4. 实验评估与验收契约（复用现有 AB 基础设施）

1. **复用现有脚本**：直接复用 `experiment/prompt-v2/scripts/ab/` 下的 `ab-run`、`arm-runtime`、`ab-blindpack`、`ab-preflight` 与 `gate0-failclosed`，禁止新建平行实验脚本。
2. **金标准与统计纪律**：
   * “机制遗漏 / 误合并”的金标准必须在实验运行前由 **Owner 预先标注并冻结**，禁止由评估模型事后推断；
   * 在小样本（14–16 条历史回归 + 留出集）上**预先登记最小样本量 `n` 与判定阈值**；未达统计效力前仅作方向性结论；
   * 所有指标必须保留失败/拒绝/证据不足在分母中；Owner 匿名盲评必须**分开报告 Win / Tie / Loss**；
   * 最终切流必须由 PD-Lab / 原生宿主在新的可比决策机会中的行为结果验证（降低宿主偏差且不增加合规动作误阻断）。

## 5. 明确暂缓与非目标

* 本期**不删除**任何现有 Runner（`diag_*`、`dreamer`、`philosopher`、`scribe`、`artificer`、`evaluator`、`rollout_reviewer`）或 `revision-reopen.ts`。
* 本期**不修改** `Evaluator` 的独立语义裁判职责、`RolloutReviewer` 的最终稿审查职责、`principle-tree-ledger.ts` 存储后端、以及 M4（SQLite 收口）/ M5（行为失效判定）。