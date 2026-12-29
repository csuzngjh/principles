# PREREG-PD-LAB-E01-EVIDENCE-CITATION — E01 诊断证据引用独立预注册协议

> **状态**：`DRAFT`（未冻结；第二层语义 A/B 在未获本轮独立 `D2–D6` 授权前保持 `NOT_RUN`）
> **设计依据**：`SPEC v0.2 §5.3`、`CONTRACT-PD-LAB-DATA-AND-SCORING-001-v0.3.md §6.5`、`docs/process/PD-LAB-USAGE.md`
> **实验设计**：`comparisonDesign = CHANGE_VS_BASELINE`
> **资格范围**：`qualificationScope: PIPELINE_ONLY_EXPLORATORY`（当 `n = 6` 时仅作 `EXPLORATORY_ONLY`）

---

## 1. 实验目标与唯一干预变量

验证在诊断输入证据集合完全相同的前提下，显式呈现证据的**可信 ID** 与**来源类型**是否改善诊断输出的证据引用可核验性与行为质量。

| 臂 | 定义 |
| --- | --- |
| **A 臂（baseline / reference）** | 既有证据集合与现有呈现格式 |
| **B 臂（candidate）** | 在与 A 臂**完全相同**的证据集合内，显式呈现可信 ID 与来源类型 |

**唯一变化硬约束**：

- B 臂只允许在相同证据集合内显式呈现可信 ID 与来源类型；
- **禁止**因增加 ID/来源类型而挤占或截断正文证据内容；
- **禁止**引入未来事实、后见信息或 A 臂不可见的额外上下文；
- **无改善同样是有效结果**（不得为追求 `IMPROVED` 而调整分母、阈值、证据集合或重跑挑样）。

---

## 2. 两层验证边界

| 层级 | 内容 | 授权要求 | 当前状态 |
| --- | --- | --- | --- |
| **第一层（确定性结构复算）** | 零标注确定性结构复算：验证输入证据集合一致、无正文挤占/未来事实泄露、可信 ID/来源类型字段结构可解析、分母与护栏分组无漂移 | 无需 `D2`/`D5`（离线/合成/只读场景可运行） | 可随时按离线流程复算 |
| **第二层（语义 A/B 假设检验）** | 真实双臂诊断生成、盲评裁判、Owner 盲评抽查与 `CHANGE_VS_BASELINE` 统计判定 | 须齐备本轮独立 `D2–D6` 授权（见 `PD-LAB-USAGE.md §5.1`） | **`NOT_RUN`**（未获 `D2–D6` 前不得启动） |

---

## 3. SPEC v0.2 §5.3 四条硬规则（冻结约束）

### 规则 1：主判定口径与并行二元区间

- 主判定严格对齐 [`CONTRACT-PD-LAB-DATA-AND-SCORING-001-v0.3.md`](../specs/CONTRACT-PD-LAB-DATA-AND-SCORING-001-v0.3.md) §6.5：按**独立来源组等权**计算组内配对胜 / 平 / 负 / `UNKNOWN` 的 `[lower_g, upper_g]`，双侧显著性水平 `α = 0.05`（每方向 `α/2 = 0.025`），`k(n, α)` 为满足 `P(X ≥ k) ≤ α/2`（`X ~ Binomial(n, 0.5)`）的最小整数；输出 `IMPROVED` / `REGRESSION` / `INCONCLUSIVE` 与（仅 `INCONCLUSIVE` 时的）`unknownsCouldChangeVerdict`。
- 并行若报告单臂二元通过率差 `B − A`，**必须**同时给出双侧最坏区间 **`[B_low − A_high, B_high − A_low]`**，**禁止**只报单侧上界。
- `UNKNOWN` 保留在分母中且不帮助任一方向；真实 `TIE` 收敛为单点 `0.5`，不得冒充 `UNKNOWN`。

### 规则 2：护栏与差异检验分母隔离

- **“正常成功”**与**“负控”**样本统一划入独立护栏 `guardrailBreaches[]` 单独判定；
- 护栏样本**不得**进入 `CHANGE_VS_BASELINE` 主差异检验分母 `n`，不得用于稀释差异检验分母；
- 任一护栏触发时，主判定照常给出，但**不得**据此晋级。

### 规则 3：样本量与资格标注

- **`n = 6` 独立来源组**显式标注为 **`EXPLORATORY_ONLY`**（`qualificationScope: PIPELINE_ONLY_EXPLORATORY`）；双侧 `α = 0.05` 下 `n = 6` 对应 `k = 6`，虽为数学上首次可达拒绝阈值，但不足以支撑确认性功效或晋级资格。
- **确认性检验**必须按实际含平局率重新估算独立来源组数（双侧 `α = 0.05` 下通常 **`n ≥ 10–14`**），并在新预注册中冻结 `minimumIndependentSourceGroups`。
- `n` 严格按独立来源组计数；同一组内的重复运行、派生案例或 Pain 条数不增加 `n`。

### 规则 4：正式盲评裁判链

正式盲评裁判证据链严格按以下顺序执行：

```text
lab:run → lab:metrics → lab:blindpack → lab:judge-bundle → lab:judge-validate → lab:card
```

其中 `lab:judge-bundle` 对应 `scripts/dev/pd-lab/judge-protocol-bundle.mjs`。

- **硬禁止**使用旧版 `lab:eval` 或 `lab:summary` 充当 `jp-pd-lab@1` 协议证据。
- 计划内未执行或裁判响应缺失的单元以 `UNKNOWN` 保留在分母，不得剔除。

---

## 4. 冻结与变更纪律

- 本协议经 Owner 审批并记录 `D2–D6` 独立授权后方可冻结并进入第二层执行。
- 冻结后不得边跑边改 `α`、样本分母、候选方向、`n` 计数口径或护栏划分；任何上述变更视为协议版本变更，必须重新预注册。
- 实验结果（含 `NOT_RUN`、`BLOCKED`、`INCONCLUSIVE` 或无改善）均按 `PD-LAB-USAGE.md §5.4` 如实记录与披露。
