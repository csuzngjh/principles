# TD-PD-PIPELINE-CONVERGENCE-3STAGE-001：前半段原则形成优化与三臂对照实验技术方案（v3 · 评审收敛版）

| 字段 | 内容 | 
| ----- | ----- | 
| 文档编号 | TD-PD-PIPELINE-CONVERGENCE-3STAGE-001（v3） | 
| 对应规范 | `SPEC-PD-PIPELINE-CONVERGENCE-3STAGE-001.md`（v4） | 
| 适用范围 | **仅限 Exp-1（Bridge 关联消费）与 Exp-2（合规一手证据直达）**；严禁删除旧 Runner、严禁改动 `Evaluator` / `RolloutReviewer` / `revision-reopen` / `principle-tree-ledger` | 
| 编写原则 | 最小改动半径、零自由发挥、严格契约校验、面向本地 AI（Zcode）直接施工与提 PR | 

## 1. Exp-1：Bridge 消费现有 `rule → principle` 关联（按机制共享原则形成）

### 1.1 问题根因与精确改法

* **现状**：`diag-router-runner.ts` 产出的 12/12 条 rule 推荐已携带关联声明（指向同机制的 principle 推荐），但 `packages/principles-core/src/runtime/internalization/intake-to-internalization-bridge.ts` 仍机械按“每候选开 1 条 Dreamer 链”，导致同一机制被独立探索、评议、定稿两次。

* **目标行为**：

  1. **保留多机制独立性**：同一个 Pain 若产出 2 个无关联的独立 principle 候选（例如“配置修改授权”与“交付前核验”），必须分别开启各自独立的形成链，**严禁合并为单条**。

  2. **合并同机制双载体**：当某条 `code_tool_hook` 候选声明关联到同一次诊断中的某条 `principle` 候选（`implements → <principleCandidateRef>`）时：

     * 仅开启 **1 条** Dreamer → Philosopher → Scribe 原则形成链；

     * 在 Scribe 定稿并通过 `RolloutReviewer` 原则语义审查后，再基于该已定稿的唯一原则工件触发下游 Artificer → Evaluator → RolloutReviewer（RuleCode 路径）与独立 Owner 审批；

     * 若 rule 候选指向的是**既有已激活原则 ID**（而非本次新原则），直接关联该既有原则，不再重跑 Dreamer 链。

### 1.2 Exp-1 文件变更清单（极小半径）

| 动作 | 文件路径 | 精确改动 | 
| ----- | ----- | ----- | 
| **MOD** | `packages/principles-core/src/runtime/internalization/intake-to-internalization-bridge.ts` | 解析 Router 候选中的 `implements` / `linkedPrincipleRef` 关联：同机制 principle + rule 共享单条 Dreamer 种子任务，记录 `attachedRuleCandidateMeta` 供 Scribe 定稿后挂接；独立无关联候选保持各自开链 | 
| **MOD** | `packages/principles-core/src/runtime/internalization/internalization-orchestrator.ts` | 当共享原则链的 Scribe（及原则终审）成功后，若元数据携带 `attachedRuleCandidateMeta`，按现有合法边推进 RuleCode 后续阶段（仍走现有 Artificer → Evaluator → RolloutReviewer，不跳过任何校验） | 
| **NEW** | `packages/principles-core/src/runtime/internalization/__tests__/bridge-mechanism-sharing.test.ts` | 覆盖 4 类必测用例：1) 同机制 principle+rule 只开 1 条 Dreamer 链；2) 单 Pain 含 2 个独立机制仍开 2 条独立链；3) rule 指向既有原则不重跑 Dreamer；4) 关联字段缺失/非法时安全降级并记录诊断 | 

## 2. Exp-2：一手证据引用总线（消费时重验授权 + 决策时点分离）

### 2.1 修正后的核心数据契约（解决授权撤销与事后泄漏）

新建 `packages/principles-core/src/runtime/internalization/evidence-reference-bundle.ts`（≤ 250 行）：

```
import { Type, type Static } from '@sinclair/typebox';

/**
 * 证据条目只存“不可变引用 + 摘要 + 决策时点可见性”，绝不持久化原始正文跨阶段透传！
 * 每次下游消费前必须实时调用 SourceMaterialAuthorizationPort 校验授权并按 ref 现场读取正文。
 */
export const EvidenceTemporalVisibilitySchema = Type.Union([
  Type.Literal('visible_at_decision_time'),    // 宿主在原决策时刻已可见的约束/上下文
  Type.Literal('post_hoc_owner_clarification'),// 事后 Owner 补充的澄清/纠正（严禁反推为宿主当时明知故犯）
  Type.Literal('model_inference'),             // 模型/诊断层推断（非一手事实）
]);

export const EvidenceRefItemSchema = Type.Object({
  sourceRef: Type.String({ minLength: 1 }),
  kind: Type.Union([
    Type.Literal('pain_text'),
    Type.Literal('trajectory_excerpt'),
    Type.Literal('owner_correction'),
    Type.Literal('tool_failure'),
  ]),
  visibility: EvidenceTemporalVisibilitySchema,
  contentDigest: Type.String({ pattern: '^sha256:[0-9a-f]{64}$' }),
  capturedAt: Type.String({ minLength: 1 }),
}, { additionalProperties: false });

export const EvidenceReferenceBundleV1Schema = Type.Object({
  schemaVersion: Type.Literal('evidence-ref-bundle.v1'),
  painId: Type.String({ minLength: 1 }),
  decisionBoundaryAt: Type.String({ minLength: 1 }), // 原决策时间点边界
  allowedSourceRefs: Type.Array(Type.String({ minLength: 1 }), { minItems: 1 }),
  intentSnapshotDigest: Type.Optional(Type.String({ pattern: '^sha256:[0-9a-f]{64}$' })),
  items: Type.Array(EvidenceRefItemSchema, { minItems: 1, maxItems: 32 }),
  // 整体摘要覆盖 painId + decisionBoundaryAt + allowedSourceRefs + intentSnapshotDigest + items 全部字段
  bundleDigest: Type.String({ pattern: '^sha256:[0-9a-f]{64}$' }),
}, { additionalProperties: false });

export type EvidenceReferenceBundleV1 = Static<typeof EvidenceReferenceBundleV1Schema>;

```

### 2.2 消费时强制重验授权协议（防撤权失效）

每次 Dreamer、Philosopher 或 Scribe 读取一手证据前，必须调用统一解析器 `resolveAuthorizedEvidenceForConsumer(bundle, authPort, loader)`：

1. **校验整包摘要**：重算 `bundle` 完整规范化 JSON 的 `sha256`，与 `bundle.bundleDigest` 不一致直接 fail-closed。

2. **逐条实时重验授权**：对每个 `item.sourceRef` 调用当前 `SourceMaterialAuthorizationPort`；**若 Owner 在阶段间撤销了授权，该条内容立即被阻断（标注 `revoked_since_capture`，绝不回退读旧缓存正文）**。

3. **分离双视图输出**：

   * **决策回放视图（Decision-Time View）**：仅包含 `visible_at_decision_time` 条目，用于还原宿主当时的信息边界；

   * **诊断与澄清视图（Post-Hoc View）**：显式分组展示 `post_hoc_owner_clarification`，并在系统提示词中硬约束“事后澄清只能定义未来期望，禁止归因为宿主当时明知故犯”。

### 2.3 Reuse 契约保护与最终稿复核

* 调用现有 `ReuseEvaluationRunner.recommend()` 时，**严格遵守既有契约**：候选 shortlist 由调用方保证 `≤ 3` 项，完整保留 `reuse / create / uncertain` 三态出口（`reuse` 允许仅追加证据而不强制改写原则正文）。

* **保留 Scribe 定稿后的语义复核**：不绕过现有 `RolloutReviewerRunner` 对 Scribe 最终落库工件的校验，防止最终措辞悄悄扩大触发范围。

## 3. 三臂对照实验设计（Arm A vs Arm A' vs Arm B）

新建隔离对照脚本 `experiment/prompt-v2/scripts/ab/run-mechanism-sharing-eval.mjs`（不写入生产运行时）：

1. **输入校验**：通过现有实验加载器加载**授权全保真数据集**并校验摘要；若仅存在仓库公开脱敏副本（16 条），脚本必须 fail-closed 报错并提示提供授权全保真路径，绝不静默跑脱敏集。

2. **三臂同条件运行**（固定同一模型、原则库快照、预算与配置）：

   * **Arm A**：当前 `origin/main` 基线；

   * **Arm A'**：仅开启 Exp-1（Bridge 关联消费）；

   * **Arm B**：开启 Exp-1 + Exp-2（Bridge 关联消费 + 合规一手证据直达）。

3. **输出报告必填指标（全部保留失败/拒绝在分母中）**：

   * 同 Pain 跨载体重复原则稿数、跨 Pain 重复数；

   * 独立机制遗漏数、误合并数、应复用却新建数；

   * Owner 匿名盲评表：**分别列出 Win / Tie / Loss 计数**；

   * 另留未参与调优的留出事件（Holdout）复核，仅在留出集和 PD-Lab / 原生宿主决策机会中证实“降低宿主偏差且未增加合规动作误阻断”后，才允许立项删除旧代码或调整后半段管道。

## 4. 严格防跑偏红线（致 Zcode）

1. **禁止删除任何现有 Runner 或修改后半段治理**：本期绝对不碰 `evaluator-runner.ts`、`rollout-reviewer-runner.ts`、`revision-reopen.ts`、`principle-tree-ledger.ts`、`sqlite-connection.ts`。

2. **先做 PR 1（仅 Exp-1 + SPEC/TD 文档入库）**：先在一个小而干净的 PR 中提交本 SPEC/TD 文档与 Exp-1（Bridge 关联消费 + 4 类单测），跑通 `npm run build`、`node scripts/check-core-export-surface.mjs --check`、`node scripts/check-pipeline-contract.mjs` 与 `npm run verify:merge`，确认绿灯后再另开 PR 2 做 Exp-2。

3. **禁止擅自修改 `DEFAULT_FEATURE_FLAGS` 或 `--write` 覆写 export baseline**；遇未预期的跨包依赖或门禁报错立即停止汇报。

## 5. 给 Zcode 的 PR 1 启动指令（复制即用）

> 请按 `AGENTS.md §23A` 基于最新 `origin/main` 创建独立任务 worktree 与 `ai/<task>-<slug>` 分支，完成 **PR 1（文档入库 + Exp-1：Bridge 消费现有 `rule → principle` 关联）** 并创建 PR：
>
> 1. 将新版 `SPEC-PD-PIPELINE-CONVERGENCE-3STAGE-001.md`（v4）与 `TD-PD-PIPELINE-CONVERGENCE-3STAGE-001.md`（v3）放入 `docs/specs/`；
>
> 2. 严格按 `TD §1` 实施 Exp-1：修改 `intake-to-internalization-bridge.ts`（消费已有 `rule → principle` 关联，使同机制双载体共享 1 条原则形成链，但保留单 Pain 多独立机制各自开链）与 `internalization-orchestrator.ts`（Scribe 原则定稿后再挂接 RuleCode 后续阶段，保留完整 `Artificer → Evaluator → RolloutReviewer` 校验）；
>
> 3. 新增 `bridge-mechanism-sharing.test.ts` 覆盖 `TD §1.2` 的全部 4 类用例；
>
> 4. **严格遵守红线**：严禁删除任何旧 Runner，严禁修改 `evaluator-runner.ts`、`rollout-reviewer-runner.ts`、`revision-reopen.ts` 或 `principle-tree-ledger.ts`；
>
> 5. 跑通 `npm run build`、`node scripts/check-core-export-surface.mjs --check`、`node scripts/check-pipeline-contract.mjs` 与 `npm run verify:merge`，确认通过后推送分支并创建 PR，向我汇报 PR 链接、改动文件清单与门禁真实退出码。