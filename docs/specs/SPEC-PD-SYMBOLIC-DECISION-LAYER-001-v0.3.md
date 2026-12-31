# SPEC-PD-SYMBOLIC-DECISION-LAYER-001 v0.3 (Phase 2 & Phase 3 Implementation)

**Title**: Symbolic Decision Layer — Phase 2 (Pareto + Occam's Razor Policy Refinement & Implicit Labeling) + Phase 3 (Zero-Network Local Symbolic Principle Scorer)
**Status**: Implemented
**Date**: 2026-12-30
**Parent**: `SPEC-PD-SYMBOLIC-DECISION-LAYER-001-v0.1.md` (§4 Phase 2 & Phase 3)

## 1. Phase 2 — 多候选 + 奥卡姆剃刀帕累托前沿 + 隐式正负样本标注

1. **表达式复杂度计数与三目标帕累托选择器**（`packages/principles-core/src/runtime/internalization/rule-policy/policy-pareto.ts`，core 内部模块，不扩大核心导出面）：
   - `countExpressionNodes(expr)`：线性统计 `Rule_Expression` AST 节点数。
   - `selectParetoChampion(candidates)`：在 `(triggerShare ↓, unknownShare ↓, nodeCount ↓)` 三目标上剔除被严格支配的候选，再以奥卡姆剃刀标量分（`0.50 * triggerShare + 0.30 * unknownShare + 0.20 * (nodeCount / 200)`）确定性选出最简冠军。
2. **`PolicyRefinerRunner` 多候选进化闭环**（`packages/principles-core/src/runtime/internalization/policy-refiner-runner.ts`）：
   - 新增可选 `candidateCount?: number`（1–3，默认 1 保持既有调用方完全兼容）。
   - `candidateCount > 1` 时在多样性提示下评估多个通过全部回归与回放门禁的候选策略，由 `selectParetoChampion` 选出冠军进入 Challenger，并将 `paretoSelection` 溯源摘要写入产物 `inputContract`。
3. **隐式正负样本自动标注**（`packages/host-runtime/src/rule-policy-implicit-labels.ts` + `rule-policy-refiner-evidence.ts`）：
   - 严格标注 `confidence: 'weak_implicit'`，绝不冒充 Owner 显式标签：
     - `implicit_positive`：规则触发后未申辩，且同会话后续验证/测试工具成功。
     - `implicit_negative`：规则触发后申辩放行，且同会话后续工具调用零失败。
   - 在 `buildRefinerSamples` 中优先保留 Owner 显式标签与申辩记录，再用隐式样本填补剩余提示词预算槽位（最多 8 条），解决 `policy_labels = 0` 冷启动问题。

## 2. Phase 3 — 本地零外网符号原则打分器（替代外网 `adaptiveActivation`）

1. **新增 `sessionSelection.backend: 'local_symbolic'`**（`packages/principles-core/src/runtime/config/*`、`packages/host-runtime/src/session-selection-config.ts`）：
   - 零外网请求、0 ms、0 token，无需配置外部模型或 API Key。
2. **确定性本地符号打分引擎**（`packages/host-runtime/src/symbolic-principle-scorer.ts`）：
   - Stage 1 复用纯词法/工具相关性与短续接继承（保证真闲聊静默与短续接不误杀）。
   - Stage 2 读取 `trajectory.db` 中 PR #3362 落盘的 `idle_audit_principle_verdicts`（冷启动自动 fail-open 为中性值），基于历史遵守率（`adoptionRate`）、不适用/忽略率（`ignoreRate`）与会话风险信号（`spiralRisk`）做确定性重排。
   - 支持从 `.pd/symbolic-scorer.json` 加载离线 PySR 进化出的纯 JSON 系数（严格数值边界校验，零 `eval` / 零任意代码执行，异常自动回退默认公式）。
3. **接入全宿主热路径**（`packages/host-runtime/src/active-principle-prompt.ts`、`packages/host-runtime/src/index.ts`）：
   - 启用 `local_symbolic` 时自动跳过外网 `adaptivePriorityProvider`，并在 `tieredSelection.scorerBackend` 记录 `'local_symbolic'`。
