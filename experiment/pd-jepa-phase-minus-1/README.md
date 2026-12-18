# PD-JEPA Phase -1：零训练证伪实验（v0.3 — 已转向 & 修复泄题/裁决器漏洞）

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
