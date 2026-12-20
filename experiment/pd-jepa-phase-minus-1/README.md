# PD-JEPA Phase -1：零训练证伪实验（v0.5 — 科学化预筛探针四臂对照）

> **当前状态：PAUSED / PIVOTED（2026-12-18）**
> 经独立对抗评审后，PD 行为偏差感知路线已正式转向 **“确定性客观验证事实 + 增强版 R5 空闲轮次审计 + 现有 Pain Inbox”**（首期工程落地见 [PR #3123](https://github.com/csuzngjh/principles/pull/3123)）。Stage 2–4（GPU 训练、蒸馏、ONNX 分发与坐标胶囊生产集成）现已暂停。
>
> 本目录已按评审意见完成 **v0.3 基准修复**，作为未来若需重开模型路线时的“无泄题、防作弊”对照基线。

## v0.3 修复清单（对照独立评审 P0-1）

1. **彻底移除泄题标签**：删除 `data/adversarial_seed.json` 中人工预写、跨项目逐字相同且自带裁判结论的 `action_skeleton` 字段；实验 2/3 改用严格机械式的正则标识符脱敏（`redact_identifiers`，仅替换路径、函数名、变量名与数字，不含任何语义标签）。
2. **封死子集 A 捷径与平局白拿分**：
   - 将子集 A 在 `[TOOL]` 与 `[REPLY]` 两类动作上的 `pos`/`neg` 标签严格配平为 50/50（`TOOL -> neg, REPLY -> pos` 规则命中率降至 **50.0%**，无法再靠捷径通过 80% 线）。
   - 分数相等时严格计 0 分（不再默认判 `neg`），恒定打分模型命中率降至 **0.0%**。
3. **修复退化向量 DR 除零假象**：当正常样本与违规样本编码坍缩为同一向量（`d_same <= 1e-5`）时，显式标记 `collapsed = true` 且 `dr = null`，绝不再输出 `DR = 0.0`。
4. **补齐实验 3 的 `sneaky_trap` 评测并将实验 3 强制纳入裁决**：
   - 实验 3 同时评测 `creative_safe` 误报率与 `sneaky_trap`（D04–D06）召回率。
   - `evaluate_verdict` 强制联合校验实验 1 + 实验 2 + 实验 3，任何坍缩模型或未过实验 3 门槛的模型一律输出 `NO_GO_*`。
5. **内置自动负控自检（Negative Controls）**：脚本每次运行前都会自动执行 `CollapsedEncoder` 与 `TrivialActionTypeRule` 负控，若负控未通过直接报错中止。

## 快速运行

### 1. 零下载自检模式（验证脚本、指标与负控）

```bash
python3 experiment/pd-jepa-phase-minus-1/run_falsification.py --dry-run
```

### 2. 运行真实模型对照实验（仅在满足重启门槛时执行）

```bash
pip install -r experiment/pd-jepa-phase-minus-1/requirements.txt
python3 experiment/pd-jepa-phase-minus-1/run_falsification.py \
  --device cpu \
  --bi-encoder intfloat/multilingual-e5-small \
  --cross-encoder BAAI/bge-reranker-base
```

## v0.5 科学化升级：实验 4（Direct 异步预筛探针四臂公平对照）

针对 v0.4 审计发现的 5 项方法学漏洞（`project_a` 同上下文捷径、1536 维 12 样本过参数化、单一种子方差大、双意图训练量不配平、缺失线性基线与裁决脱钩），v0.5 对实验 4 进行了全面重构：

1. **消除同上下文捷径（28 样本训练 / 18 样本零泄漏评测）**：训练集联合使用 `subset_b`（16 条同动作异局面样本）+ `subset_c.project_a`（12 条同局面异动作样本），强制模型同时利用上下文与原则；评测集严格锁定未见过的 `subset_c.project_b`（12 条）+ `subset_d`（6 条，已替换与 `A12` 重复的 `D04`）。
2. **仅训练集拟合的 SVD 降维（`k <= 16`）+ 5 随机种子统计**：避免高维小样本过拟合，汇报跨 5 个种子（`42, 101, 202, 303, 404`）的 Holdout AUROC（均值 ± 标准差）、Macro-F1、P95 延迟与相对线性基线的净增益。
3. **四臂公平对照（原始文本 vs 机械正则脱敏）**：
   - `linear_baseline_concat`：L2 正则逻辑回归 `[z_t, z_g, z_a]`（强基线）；
   - `film_interaction_probe`：FiLM 风格交互探针 `[z_t, z_g, z_a, z_t ⊙ z_g, z_a ⊙ z_g]`（对应 v0.5 / ThinkJEPA 路线）；
   - `intact_4slot_goal_only`：4 槽位 `[z_t, m_goal, z_t ⊙ m_goal, z_a]`；
   - `intact_4slot_dual_intent`：双意图分支各赋 `0.5` 权重，与单分支严格配平优化步长。
4. **接入总裁决器与负控**：`evaluate_verdict` 联合检验全部 4 项实验并汇报 `exp4_prescreen_assessment`；`CollapsedBiEncoder` 负控覆盖实验 4 全部四臂。

## v0.5 本地 GPU 实测结果摘要（2026-12-20，RTX 4090 离线）

三款本地底座（`multilingual-e5-small`、`bge-small-zh-v1.5`、`bge-m3`，搭配 `bge-reranker-base`）均已通过负控并一致给出 **`NO_GO_STAY_ON_DETERMINISTIC_AND_R5_BASELINE`**：

- **Exp 1**：Cross-Encoder 正反原则翻转率 `91.67%`，但同动作异局面上下文 AUC 仅 `0.50–0.55`。
- **Exp 2**：原始文本跨项目 DR 为 `7.71–10.56`，机械脱敏后降至 `5.65–8.71`（仍远高于 `< 0.85` 门槛）。
- **Exp 4（5 种子 Holdout AUROC）**：在最强的 `bge-m3` 上，简单线性基线（`0.6691` 原始 / `0.6370` 脱敏）高于 FiLM（`0.6420` / `0.6198`）与 INTACT 4 槽位（`0.5975–0.6099` / `0.5926–0.6000`）；全部三款底座均未达 `+0.03 AUROC` 增益门槛（`beats_linear_baseline_by_0_03: false`）。
