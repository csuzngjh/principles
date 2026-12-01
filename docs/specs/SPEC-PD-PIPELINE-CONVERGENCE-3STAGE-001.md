# SPEC-PD-PIPELINE-CONVERGENCE-3STAGE-001：原则形成前半段优化与对照实验规范（v4 · 评审收敛版）

| 字段 | 内容 |
| --- | --- |
| 文档编号 | SPEC-PD-PIPELINE-CONVERGENCE-3STAGE-001（v4 — 吸纳外部源码评审收敛版） |
| 配套技术方案 | `TD-PD-PIPELINE-CONVERGENCE-3STAGE-001.md`（v3） |
| 状态 | Revised Experiment Spec — Ready for PR & Controlled Evaluation |
| 适用基线 | 远端 `origin/main`（实施前固定最新 SHA；评审参考点 `1830115b8`） |
| 核心战略调整 | **收敛为“前半段优化（原则形成）+ 三臂对照实验”，暂缓生产全链切流与删除旧 Runner**；保留现有 RuleCode 独立语义验证（`Evaluator`）、最终稿发布审查（`RolloutReviewer`）、审批与激活链路 |

## 1. 评审结论吸收与范围边界重定

基于对 `v3.1 / TD v2` 的源码级评审，本版明确做出 **5 项核心收敛**：

1. **去重单位改为“独立决策机制”，废除“每 Pain 最多 1 份提案”**：同一个 Pain 可能同时暴露两个独立偏差（如“擅自改配置”与“未验证即宣称已修复”），强行合并会稀释成空泛口号。本版允许 1 个 Pain 产出多个独立机制，同时让**同一机制**的 Prompt 原则与 RuleCode 共享一次原则形成过程。
2. **先验最小对照（Bridge 消费已有 `rule → principle` 关联）**：历史审计证实 12/12 条规则建议已声明实现哪条原则，重复来自 Bridge 机械开双链。先验证消费现有关联能收回多少收益，再决定是否需要合并上游阶段。
3. **一手证据直达升级为“引用+摘要+决策时点分级+每次消费重验授权”**：禁止在 Stage 1 把原文持久化透传给后续阶段（防止 Owner 中途撤销授权失效）；明确区分“决策当时已可见的期望”与“事后澄清”，防止事后信息泄漏造成错误归因。
4. **完整保留后半段现行治理职责**：暂缓替换 `Artificer / Evaluator / RolloutReviewer` 及 `revision-reopen`（仍被 Owner 裁决服务调用）；保留 Scribe 最终稿的语义复核，确保最终措辞不会绕过裁判扩大触发范围。
5. **暂缓 M4（SQLite 收口）与 M5（失效判定）**：M4 独立排期，不与原则质量优化混做；M5 降级为只读“值得 Owner 抽查的 run 提示”，不声称能直接判定原则有效或失效。

## 2. 本期目标与明确非目标

### 本期目标（仅做两项高杠杆前半段优化 + 严格对照实验）
1. **优化 1（Exp-1，最小修复对照）**：在 `intake-to-internalization-bridge.ts` 消费 Router 已产出的 `rule → principle` 关联声明，使**同一独立机制**的 Prompt 原则与 RuleCode 共享一次 Dreamer → Philosopher → Scribe 原则形成过程；RuleCode 仍独立走完整的 Artificer → Evaluator → RolloutReviewer → Owner 审批。
2. **优化 2（Exp-2，合规一手证据直达与前置复用）**：为 Dreamer 与 Philosopher 提供经**消费时实时重验 `SourceMaterialAuthorizationPort`** 的一手证据视图，显式标注决策时点可见性（`visible_at_decision_time` / `post_hoc_owner_clarification` / `model_inference`），保留 `ReuseEvaluationRunner.recommend()` 的 `uncertain` 出口与既有 `≤ 3` 候选列表契约，并在 Scribe 定稿后继续由现有 `RolloutReviewer` 做最终稿语义复核。
3. **三臂对照与留出集验收**：在相同模型、授权全保真数据、原则库快照和预算下，对比 **Arm A（现行主干） vs Arm A'（仅 Exp-1 最小修复） vs Arm B（Exp-1 + Exp-2）**；仅当新方案在未参与调优的留出事件和宿主行为机会中证实收益，才立项生产切流与删旧 Runner。

### 明确非目标（本期严禁触碰）
* 不删除任何现有 Runner（`diag_*`、`dreamer`、`philosopher`、`scribe`、`artificer`、`evaluator`、`rollout_reviewer`）或 `revision-reopen.ts`。
* 不修改 `Evaluator` 的“样本回放通过但语义仍需修订”独立裁判契约。
* 不修改 `principle-tree-ledger.ts` 存储后端或 `.pd/state.db` 基线版本。
* 不在 M5 中宣称“注入 5 次出现纠正即原则失效”或自动禁用任何原则。

## 3. 修订后的实验与验收门禁（消除口径错位与放水漏洞）

1. **数据集与加载器合规**：
   * 严禁把仓库里 16 条公开脱敏副本 `experiment/prompt-v2/dataset/pain-dataset.json` 喂给生产盲测加载器；必须使用既有实验加载器校验**授权全保真数据集**与文件摘要。
   * 14 条历史样本仅作回归对照；**切流判定必须另留未参与调优的留出事件（Holdout Set）**。
2. **分维度独立报告指标（严禁合并胜平、严禁剔除失败分母）**：
   * **失败/拒绝/证据不足全部保留在分母中**。
   * **重复与漏报双指标**：同时报告跨载体重复原则稿数量、跨 Pain 重复率、以及**独立机制遗漏率 / 误合并率**（防止靠少提机制换低重复）。
   * **Owner 匿名盲评**：**分别报告 Win / Tie / Loss 数量**（禁止使用“更好或打平 ≥ 80%”这种全打平即可满分的门槛）。
   * **RuleCode 独立留出验证**：若涉及 RuleCode 产出，必须用未交给生成器或自修循环的真实正反例测试漏拦率与合规动作误拦率。
   * **宿主行为最终验收**：用 PD-Lab / 原生宿主在新的可比决策机会中对比偏差率与合规动作误阻断率，如实披露 `unknown` 与样本不足。

## 4. 后续演进路径（先证再切）

| 阶段 | 内容 | 进入下一阶段前提 |
| --- | --- | --- |
| **Phase E1（本期 PR 1）** | 落地 Exp-1（Bridge 消费 `rule → principle` 关联）+ 三臂对照实验脚本框架 | 隔离对照证实重复稿显著下降且独立机制零遗漏，`verify:merge` 全绿 |
| **Phase E2（本期 PR 2）** | 落地 Exp-2（消费时重验授权 + 决策时点分级的一手证据视图 + 保留 Scribe 终审） | 留出集盲评 Win 显著高于 Loss，且未引入事后归因幻觉 |
| **Phase E3（待定）** | 在 PD-Lab / 原生宿主验证新产物真实降低宿主偏差且不增误拦后，再评估后半段拓扑简化与删旧 Runner | 宿主行为实证通过 |
| **独立专项（暂缓）** | SQLite 替代 JSON Ledger（需保全并发撤销与活跃 Owner 证据）；行为反馈只读抽查提示（M5） | 各自独立立项与设计 |