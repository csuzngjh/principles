# SPEC-PD-SYMBOLIC-DECISION-LAYER-001 v0.2

**Title**: 43% 工具连败相变高风险刹车（基于 `Fact_Catalog` 与 `RulePolicy` 非拦截提醒通道的符号决策层）架构与实施规格  
**Status**: Ready for Review（v0.2 — 对齐主干 `Fact_Catalog` / `Fact_Assembler` / `production-policy-gate` 既有管线，承接 `SPEC-PD-EVOLUTIONARY-PRINCIPLE-DELIVERY-001 v0.4 §8.1` 拆出项并完成最小可行收口）  
**Date**: 2026-12-30  
**Owner**: Principles Disciple  
**Supersedes**: `SPEC-PD-SYMBOLIC-DECISION-LAYER-001-v0.1.md`  
**Related**:
- [SPEC-PD-EVOLUTIONARY-PRINCIPLE-DELIVERY-001-v0.4.md](./SPEC-PD-EVOLUTIONARY-PRINCIPLE-DELIVERY-001-v0.4.md)（已合入 `main`：PR #3371）— 零嵌入词法原则投递（已覆盖原 v0.1 Phase 3 原则路由目标，并将 43% 连败刹车正式归口本文档）
- [SPEC-PD-RULE-POLICY-001-v0.5.md](./SPEC-PD-RULE-POLICY-001-v0.5.md) — `Fact_Catalog`、`Fact_Assembler`、`RuleExpression` 与 `shadow / challenger / live` 门控契约
- [SPEC-PD-IDLE-AUDIT-THREE-STATE-001-v0.4.md](./SPEC-PD-IDLE-AUDIT-THREE-STATE-001-v0.4.md)（已合入 `main`：PR #3362）— 离线 R5 三态判卷表

---

## 1. Problem Statement（问题陈述与实测基线）

### 1.1 现网痛点与既有基础设施
当前 PD 在工具调用前（`before_tool_call`）已具备完整的策略门控骨架：`trajectory` 会话活动记录 → `packages/host-runtime/src/fact-assembler.ts`（`assembleFacts`）→ `packages/principles-core/src/runtime/internalization/rule-policy/rule-expression.ts` & `policy-evaluator.ts` → `packages/host-runtime/src/production-policy-gate.ts`（支持 `shadow` / `challenger` / `live` 与非拦截 `remind` 提醒通道）。

但当前 `Fact_Catalog`（`FACT_CATALOG_VERSION = 3`）在工具失败感知维度仅有单工具连续失败次数 `session.toolFailureStreak`：
1. **单工具阈值召回极低**：真实轨迹盲测中，`streak >= 3` 对“未来 3 步陷入连环失败（≥ 2/3 失败）”的召回率仅 **6.5%**（ROC-AUC `0.5712`），`streak >= 2` 也仅 **12.4%**；当智能体在 `exec` / `edit` / `web_fetch` 等多个工具之间交替碰壁时，单工具连败计数会被不断重置，导致系统无法提前察觉“会话已进入系统性死循环”。
2. **缺少平滑的跨工具失败率与深度相变感知**：在长会话里，偶发 1~2 次工具失败属于正常探索，不该打扰；而当近 15 次工具调用失败率 `failRate15` 跨过 **43.4%** 相变点时，会话越深反而意味着智能体在深水区反复原地打转。

### 1.2 本地 17,754 次工具调用真实盲测基线（2026-12-27）
在本地生产工作区 `trajectory.db`（279 个真实会话，17,754 条工具调用，严格按会话开始时间前 70% = 12,110 条训练、后 30% = 5,190 条从未见过的未来会话盲测，仅使用调用前零成本因果特征）上，预测“未来 3 步内陷入连环失败（≥ 2/3 失败）”的对比结果如下：

| 方案 | 形态 / 复杂度 | 未来盲测 ROC-AUC | Precision | Recall | F1 |
| :--- | :--- | :---: | :---: | :---: | :---: |
| 现网硬规则基线（`streak >= 3`） | 单工具连败阈值 | 0.5712 | 38.0% | 6.5% | 11.1% |
| 现网硬规则基线（`streak >= 2`） | 单工具连败阈值 | 0.5712 | 22.0% | 12.4% | 15.8% |
| Sklearn 逻辑回归（10 特征） | 线性模型 | 0.7512 | 19.3% | 64.6% | 29.7% |
| Sklearn 梯度提升树（150 棵树） | 非线性集成 | 0.7609 | 22.8% | 47.1% | 30.8% |
| **PySR 极简相变版（复杂度 7）** | `depth * (failRate15 - 0.434) - safe` | **0.7697** | 20.5% | 57.4% | 30.2% |
| PySR 均衡对照版（复杂度 14） | `(3 * failRate15 + accel - 1.433) * (safe + log(depth))` | **0.7856** | 21.3% | 54.0% | 30.5% |

关键产品边界结论：
1. **1 行符号公式泛化反超 150 棵树**：极简相变公式以 0 毫秒、0 token、零外部依赖（线上完全不需要 PySR / Julia）在未来盲测上反超 `HistGradientBoosting`（`0.7697` / `0.7856` vs `0.7609`），且机制完全可审计。
2. **严禁绑定硬拦截（Block）**：由于连环失败在日常操作中占比仅 5.6%，最佳 F1 阈值下精确率约 **20.5%~22%**。因此该信号**只能用于影子观测（`shadow`）与中风险非拦截刹车提醒（`remind`）**，严禁直接触发硬拦截（`block`）。

---

## 2. Goals & Non-Goals（目标与明确不做项）

### 2.1 Goals（本期目标）
1. **在权威 `Fact_Catalog` 新增 2 个零成本只读派生数值特征**：
   - `session.failRate15`：本会话最近 15 次非拦截工具调用的失败率（`[0, 1]`），术语与 `SPEC-PD-EVOLUTIONARY-PRINCIPLE-DELIVERY-001 v0.4 §8.1` 统一。
   - `session.spiralRiskScore`：基于 PySR 43.4% 相变公式计算的连续风险分，复用既有 `ToolSemanticRegistry` 判定只读工具（跨 OpenClaw / Codex / WorkBuddy 宿主一致）。
2. **零新增 I/O、零平行引擎**：直接复用 `fact-assembler.ts` 中 `deriveActivity(q)` 已有的一次性 `readActivity` 权威 `trajectory` 查询，绝不引入 `events_*.jsonl` 逆向扫描水合，不新建平行风险路由器。
3. **提供可观测的内置 43% 连败刹车策略（默认 `shadow`，上线仅限 `remind`）**：
   - 默认以 `shadow` 模式运行并写入既有 `SqliteDecisionLedgerStore`，支持通过配置切换至 `remind`（非拦截刹车提醒）；
   - 具备**自然退出衰减**（连续成功调用自动把旧失败挤出 15 步滑窗）、**跨天静默兜底**（12 小时无活动重置窗口）、**冷启动保护**（有效调用 `< 3` 次时返回 `unknown` 不误报）与**防刷屏冷却**（同一宿主、项目和会话已确认送达提醒后，默认再完成 5 次工具调用才会建议下一次提醒）。
4. **保持既有原则投递链零改动**：不修改 `sessionSelection`、`scorePrinciplesLexically`、OpenClaw 三槽位注入、`SIZE GUARD` 与 PRI-1150 核查链。

### 2.2 Non-Goals（明确不做项与归口去向）
1. **不绑定硬拦截（Block）或自动升级（Escalate to Block）**：本特征触发的任何内置刹车规则严禁产出 `block` 裁决，避免 ~78% 误报率伤害日常体验。
2. **不实施 v0.1 Phase 3（替换 `adaptiveActivation` 原则路由）**：已由 `SPEC-PD-EVOLUTIONARY-PRINCIPLE-DELIVERY-001 v0.4`（PR #3371）的零嵌入本地词法打分器承接落地。
3. **不实施 v0.1 Phase 2（`PolicyRefinerRunner` 多候选帕累托进化与隐式标签自动标注）**：待本规格在真实工作区跑满 7 天 `shadow` 并积累有效决策账本数据后，作为独立后续 SPEC 推进。
4. **不在运行时安装或调用 PySR / Julia / Python**：符号公式在离线研究阶段已冻结为确定性 TypeScript 闭式纯函数。
5. **不耦合原则排序**：严禁将与原则无关的会话级常量 `spiralRiskScore` 直接叠加到所有原则的词法打分上（避免无差别抬分）；若未来需要风险感知原则排序，须绑定原则自身的风险属性标签另立提案。

---

## 3. Proposed Architecture（架构总览与精确闭式契约）

### 3.1 端到端数据流（复用既有 RulePolicy 门控主干）

```mermaid
flowchart LR
    Traj["trajectory.db<br/>session_activity (权威数据源)"] --> Read["q.readActivity<br/>(fact-assembler.ts 既有单次查询)"]
    Read --> Pure["computeSessionSpiralRisk<br/>(principles-core 纯函数)"]
    Sem["ToolSemanticRegistry<br/>action.kind === 'read' | 'search'"] --> Pure
    Pure --> Facts["AssembledFacts<br/>session.failRate15 / session.spiralRiskScore"]
    Facts --> Eval["evaluatePolicy<br/>(rule-expression.ts 既有数值比较)"]
    Eval --> Gate["production-policy-gate.ts<br/>shadow 写账本 / remind 轻提醒 (严禁 block)"]
    Gate --> Ledger["SqliteDecisionLedgerStore<br/>观测触发率 / 恢复率 / 冷却计数"]
```

### 3.2 `Fact_Catalog` 扩展与向后兼容（`FACT_CATALOG_VERSION: 3 → 4`）
在 `packages/principles-core/src/runtime/internalization/rule-policy/fact-catalog.ts` 新增 2 个 `FactId`：

| `FactId` | `FactType` | 中/英文通俗标签 | `numericBound` | 说明 |
| :--- | :--- | :--- | :--- | :--- |
| `'session.failRate15'` | `'number'` | `最近 15 次工具调用的失败率` / `failure rate over the last 15 tool calls` | 无（精确值） | `rows` 按时间倒序返回，截断时需已见满 15 次有效调用，或已找到活跃区间起点；否则返回 unknown |
| `'session.spiralRiskScore'` | `'number'` | `当前会话的连环失败风险分` / `session tool-failure spiral risk score` | 无（精确值） | 深度不完整时返回 unknown；失败率低于阈值时，深度下界不能作为风险分下界 |

向后兼容保证：
- `packages/host-runtime/src/rule-policy-active.ts:190` 的校验条件为 `factCatalogVersion > FACT_CATALOG_VERSION`，因此版本从 `3` 升至 `4` 后，存量所有 `v1 / v2 / v3` 规则工件 **100% 无需迁移、直接兼容**。
- `packages/principles-core/src/runtime/internalization/rule-policy/rule-expression.ts:879` 已原生支持任意有限浮点数（含负数与小数，`typeof raw === 'number' && Number.isFinite(raw)`），无需改造表达式求值引擎。

### 3.3 精确闭式计算契约（`computeSessionSpiralRisk`）
在 `packages/principles-core/src/runtime/internalization/rule-policy/spiral-risk.ts` 新增零依赖、无 I/O 纯函数模块（严格满足 `@typescript-eslint/max-params <= 3`）：

```ts
export const SPIRAL_RISK_DEFAULTS = {
  /** 滑动窗口大小（非拦截已执行工具调用条数） */
  windowSize: 15,
  /** 短期加速度窗口大小（供离线/影子对比诊断使用） */
  shortWindowSize: 5,
  /** 冷启动最小有效调用样本数（避免第 1~2 步偶发失败 1/1=100% 误触发） */
  minExecutedCalls: 3,
  /** PySR 复杂度 7 相变拐点 */
  phaseTransitionRate: 0.434,
  /** 跨天静默重置阈值（毫秒，默认 12 小时） */
  staleSessionGapMs: 12 * 60 * 60 * 1000,
  /** 默认中风险刹车触发阈值（对应相变点上方清晰正风险区） */
  defaultRemindThreshold: 0.0,
  /** 同一会话内非拦截刹车提醒的最小间隔（非拦截工具调用次数） */
  remindCooldownCalls: 5,
} as const;

export interface SpiralRiskActivitySample {
  readonly outcome: string;
  readonly createdAt: string | number;
}

export interface SpiralRiskInput {
  /** 按时间倒序（最新在前）的本会话历史工具调用行（来自 q.readActivity） */
  readonly rowsNewestFirst: readonly SpiralRiskActivitySample[];
  /** 当前即将执行动作的规范类别（来自 ToolSemanticRegistry） */
  readonly currentActionKind: ActionKind;
  /** 当前调用时间戳（用于 12 小时跨天静默窗口切割；无法解析时跳过跨天切割） */
  readonly nowMs?: number;
}

export interface SpiralRiskResult {
  readonly failRate15: number | { readonly unknown: true; readonly reason: string };
  readonly spiralRiskScore: number | { readonly unknown: true; readonly reason: string };
  /** 诊断与影子对照字段（不进入 Fact_Catalog，仅供账本/离线回放分析） */
  readonly diagnostics: {
    readonly executedCountInSegment: number;
    readonly windowCount: number;
    readonly windowFailures: number;
    readonly failRate5: number | null;
    readonly accel: number | null;
    readonly safeExempt: boolean;
    /** PySR 复杂度 14 均衡对照分，供 7 天 shadow 阶段离线对比，不参与现网裁决 */
    readonly spiralRiskScoreV2: number | null;
  };
}

export function computeSessionSpiralRisk(
  input: SpiralRiskInput,
  config?: Partial<typeof SPIRAL_RISK_DEFAULTS>,
): SpiralRiskResult;
```

#### 精确边界与退出衰减规则
1. **有效样本过滤**（与 `fact-assembler.ts:263` 保持完全一致）：
   - 仅计入 `outcome === 'success'` 或 `outcome === 'failure'` 的已执行记录；`blocked` 与 `unknown` 既不计入分子也不计入分母。
2. **跨天静默兜底（Wall-Clock Gap Cut）**：
   - 从最新记录向过去扫描；若最新记录距离 `nowMs` 超过 `staleSessionGapMs`（默认 12 小时），或相邻两条有效记录间隔超过 `staleSessionGapMs`，则在该断点处截断，仅保留断点之后的新活跃段（防止昨天的连续失败带入今天的新任务）。
   - 若某条记录的 `createdAt` 无法解析为有效时间戳，则跳过该条的时间差检查（不阻断计数，不抛错）。
3. **冷启动保护（Unknown is Never a Default）**：
   - 若活跃段内有效调用数 $N_{\text{exec}} === 0$：`failRate15` 与 `spiralRiskScore` 均返回 `{ unknown: true, reason: 'no_tool_calls_in_session' }`。
   - 若 $0 < N_{\text{exec}} < 3$：`failRate15` 返回精确比值（供观测），但 `spiralRiskScore` 返回 `{ unknown: true, reason: 'insufficient_tool_history' }`，防止开局第 1 次失败即算出 `100%` 触发误报刹车。
4. **相变公式与跨宿主只读豁免**：
   - 记活跃段内最近 $W = \min(15, N_{\text{exec}})$ 条有效调用中的失败次数为 $F_{15}$，则：
     $$\text{failRate15} = \frac{F_{15}}{W} \in [0, 1]$$
   - 记只读豁免指示量 $\text{safe} = \mathbb{I}(\text{currentActionKind} \in \{\text{'read'},\ \text{'search'}\})$（直接复用 `ToolSemanticRegistry`，自动覆盖 OpenClaw 的 `read` / `sessions_search` 与 Codex / WorkBuddy 的等价只读工具，无需硬编码工具名）。
   - 会话深度 $\text{depth} = \ln(1 + N_{\text{exec}})$，主相变风险分：
     $$\text{spiralRiskScore} = \text{depth} \cdot (\text{failRate15} - 0.434) - \text{safe}$$
   - 影子对照分（复杂度 14 均衡版，仅当 $N_{\text{exec}} \ge 5$ 时记录于 `diagnostics.spiralRiskScoreV2`）：
     $$\text{accel} = \text{failRate5} - \text{failRate15}, \quad \text{scoreV2} = (3 \cdot \text{failRate15} + \text{accel} - 1.433) \cdot (\text{safe} + \ln(\max(1, \text{depth})))$$
5. **自然退出衰减机制**：
   - 随着智能体连续执行成功工具调用，旧的 `failure` 记录被自然挤出最近 15 步滑窗；一旦 `failRate15` 回落至 `< 0.434`（例如连续 9 次成功后 `failRate15 <= 6/15 = 0.40`），`spiralRiskScore` 自动由正翻负，立即退出高风险区，无需人工复位或独立状态机。

### 3.4 非拦截刹车配置契约与硬防线（`.pd/config.yaml`）
在 `packages/principles-core/src/runtime/config/pd-config-types.ts` 新增可选配置节 `spiralBrake`（默认 `mode: 'shadow'`，零侵入、可一键关闭）：

```ts
export type SpiralBrakeMode = 'off' | 'shadow' | 'remind';

export interface PdSpiralBrakeConfig {
  /** 'off' 彻底关闭；'shadow' 仅写决策账本与诊断日志（默认）；'remind' 通过非拦截提醒通道注入 1 句刹车提示。严禁 'block'。 */
  readonly mode?: SpiralBrakeMode;
  /** 触发门槛（默认 0.0，即 failRate15 > 43.4% 且非只读工具时触发） */
  readonly riskThreshold?: number;
  /** 同一会话内两次刹车提醒的最小工具调用间隔（整数 1..50，默认 5） */
  readonly cooldownCalls?: number;
}
```

硬防线约束：
1. **闭集校验拒绝 `'block'`**：`validatePdConfig` 严格校验 `spiralBrake.mode ∈ {'off', 'shadow', 'remind'}`、`riskThreshold ∈ [-1, 5]`、`cooldownCalls ∈ [1, 50]`，非法配置 fail-closed 回退 `'off'` 并记录 warning。
2. **非拦截提醒文案极简且去术语**：当 `mode === 'remind'` 且宿主 `advisoryChannelAvailable === true` 且未处于冷却期时，通过现有非拦截提醒通道注入 1 句短提醒（中/英文按 `locale` 切换）：
   - `zh-CN`：`[刹车提醒] 最近 {windowCount} 次工具调用失败率已达 {failRatePct}%（{windowFailures}/{windowCount}）。请先停下重复试错，检查报错根因或换用诊断/只读手段确认状态后再继续修改或执行。`
   - `en`: `[Spiral Brake] Recent tool failure rate reached {failRatePct}% ({windowFailures}/{windowCount}). Pause repeated retries, inspect the root cause or verify state with read-only checks before executing again.`
3. **无提醒通道时自动降级为观测**：当宿主 `advisoryChannelAvailable === false` 时，自动降级为 `shadow` 并记录 `policy_degraded` 观测事件，绝不退化为硬拦截。
4. **跨进程冷却持久化**：为兼容 Codex / WorkBuddy 每轮独立进程模型，冷却计数直接从 `SqliteDecisionLedgerStore`（只统计同一宿主、项目和会话内，最近一条宿主已确认送达的内置提醒之后完成的工具调用数）推导，无需新建状态文件。回执尚未写入时，不同并发调用仍可能各得到一条候选提醒；这不保证宿主恰好展示一次。同一物理调用的重放不会重复出提示。

---

## 4. Alternatives Considered（备选方案对比）

| 维度 | 方案 A（采纳）：接入 `Fact_Catalog` + `production-policy-gate` 非拦截 `remind` | 方案 B（否决，原 `v0.3` 设想）：在 `active-principle-prompt` 挂状态机 + `events_*.jsonl` 水合 | 方案 C（否决）：直接接入 `block` 硬拦截或把 `spiralRiskScore` 加到所有原则分数上 |
| :--- | :--- | :--- | :--- |
| **数据源与延迟** | 直接复用 `fact-assembler.ts` 既有权威 `trajectory` 查询，热路径新增计算 `< 0.1 ms` | 需在启动/热路径逆向扫描 JSONL 日志，存在延迟、丢行与跨进程不一致风险 | 同方案 A，但动作边界错误 |
| **误报体验影响** | 默认 `shadow` 观测；开启 `remind` 仅 1 句不阻断提醒 + 5 步冷却，误报代价极低 | 状态机退出依赖墙钟超时，容易在用户已切题后仍残留高风险态 | 21%~22% 精确率直接 `block` 会导致近 8 成误拦截；加到原则分上相当于常数平移，无法区分哪条原则相关 |
| **架构一致性** | 零平行路由器；100% 复用 `FACT_CATALOG`、`DecisionLedger` 与 `advisoryChannelAvailable` 降级链 | 破坏单一权威门控架构，违反 Clean-Slate 纪律 | 违背 v0.1 §3 “严禁绑定硬拦截”核心护栏 |

---

## 5. Risks & Mitigations（风险与缓解措施）

| 风险项 | 触发场景与影响 | 缓解措施 |
| :--- | :--- | :--- |
| **1. 开局 1~2 次偶发失败导致误报** | 会话第 1 次命令写错参数即产生 `failRate15 = 1.0` | 强制 `minExecutedCalls = 3` 冷启动保护，前 2 次调用返回 `unknown` 不触发。 |
| **2. 连续失败期间每步重复提醒刷屏** | 模型处于高风险区连续 6 步调试时每步都收到刹车文案 | 强制 `cooldownCalls = 5`（基于 `DecisionLedger` 跨进程推导），恢复期间最多每 5 步提醒 1 次。 |
| **3. 跨天/隔夜老失败残留误触发** | 昨天失败收尾的会话第二天继续执行 | `staleSessionGapMs = 12h` 自动切割活跃段，昨日失败不计入今日滑窗。 |
| **4. 跨工作区 43.4% 拐点漂移** | 不同项目类型（如重测试仓库 vs 文档仓库）基础失败率不同 | 默认 `mode: 'shadow'` 写入 `SqliteDecisionLedgerStore` 并记录 `spiralRiskScoreV2`，支持工作区通过 `spiralBrake.riskThreshold` 微调，后续用真实账本复验跨工作区稳定性。 |
| **5. `readActivity` 失败或被截断** | DB 锁或超 2000 步极长会话 | `readActivity` 异常时 fail-open 返回 `unknown` 不阻断调用；扫描截断且活跃区间起点未知时，风险分返回 unknown，失败率仅在窗口内已见满 15 次有效调用时保持精确。 |

---

## 6. Detailed Implementation Plan（实施计划与文件白名单）

拆分为 **1 个紧凑、可独立验证回滚的核心 PR**（控制在 ~10 个文件内）：

### 文件白名单
- `[Create]` `packages/principles-core/src/runtime/internalization/rule-policy/spiral-risk.ts` — 实现 `SPIRAL_RISK_DEFAULTS` 与纯函数 `computeSessionSpiralRisk`（含 15 步滑窗、12 小时跨天切割、冷启动保护、PySR 复杂度 7 主分与复杂度 14 诊断分）。
- `[Modify]` `packages/principles-core/src/runtime/internalization/rule-policy/fact-catalog.ts` — `FACT_CATALOG_VERSION` 升至 `4`，注册 `'session.failRate15'` 与 `'session.spiralRiskScore'` 及中英文标签。
- `[Modify]` `packages/principles-core/src/runtime/internalization/rule-policy/rule-policy-facts-entry.ts` — 导出 `computeSessionSpiralRisk`、`SPIRAL_RISK_DEFAULTS` 及相关类型。
- `[Modify]` `packages/principles-core/src/runtime/config/pd-config-types.ts`、`pd-config-validate.ts`、`pd-config-effective.ts`、`pd-config-redaction.ts` — 新增并校验 `spiralBrake` 配置节（闭集拒绝 `'block'`）。
- `[Modify]` `packages/host-runtime/src/fact-assembler.ts` — 在 `ACTIVITY_FACT_IDS` 与 `deriveActivity` 中接入 `'session.failRate15'` 与 `'session.spiralRiskScore'`（复用单次 `readActivity`，不增加额外查询）。
- `[Modify]` `packages/host-runtime/src/production-policy-gate.ts` — 当 `spiralBrake.mode` 为 `'shadow'` 或 `'remind'` 时，评估内置 `builtin:spiral_risk_brake` 决策，写入 `SqliteDecisionLedgerStore`；仅在 `'remind'` + `advisoryChannelAvailable` + 满足 `cooldownCalls` 时追加 1 句非拦截刹车提醒（绝不产出 `block`）。
- `[Create]` `packages/principles-core/src/runtime/internalization/rule-policy/__tests__/spiral-risk.test.ts` — 覆盖相变拐点、只读豁免、冷启动 `< 3` 返回 `unknown`、12 小时跨天切割、连续成功自然退出衰减与复杂度 14 诊断分。
- `[Modify]` `packages/host-runtime/tests/fact-assembler.test.ts`（或新增 `spiral-brake-gate.test.ts`）— 覆盖 `Fact_Assembler` 集成、`shadow` 只写账本不干扰、`remind` 冷却防刷屏、`advisoryChannelAvailable: false` 降级与 `off` 零开销。
- `[Modify]` `packages/principles-core/src/runtime/config/__tests__/pd-config-validation-edge-cases.test.ts` — 覆盖 `spiralBrake` 合法配置与非法 `'block'` / 越界阈值 fail-closed 校验。

### Checkpoint 命令
```powershell
npx vitest run packages/principles-core/src/runtime/internalization/rule-policy/__tests__/spiral-risk.test.ts packages/principles-core/src/runtime/config/__tests__/pd-config-validation-edge-cases.test.ts packages/host-runtime/tests/spiral-brake-gate.test.ts
npx eslint packages/principles-core/src/runtime/internalization/rule-policy/spiral-risk.ts packages/principles-core/src/runtime/internalization/rule-policy/fact-catalog.ts packages/principles-core/src/runtime/config packages/host-runtime/src/fact-assembler.ts packages/host-runtime/src/production-policy-gate.ts
npm run verify:merge
```

---

## 7. Acceptance Criteria & Rollback（验收标准与回滚）

1. **数学与边界正确性**：
   - `N_exec = 0` 返回 `no_tool_calls_in_session`；`N_exec ∈ {1, 2}` 时 `spiralRiskScore` 返回 `insufficient_tool_history`；
   - `failRate15 = 0.40`（`6/15`）时，非只读工具 `spiralRiskScore < 0`（正常平稳区不触发）；`failRate15 = 0.467`（`7/15`）且 `N_exec = 15` 时，非只读工具 `spiralRiskScore = ln(16) * (7/15 - 0.434) ≈ +0.0906 > 0`（触发相变），同条件下 `read` / `search` 工具因 `- 1` 豁免保持 `< 0`（不触发）；
   - 连续 9 次成功调用后，旧失败滑出 15 步窗口，`spiralRiskScore` 自动转负退出；跨 12 小时静默后的首次调用不受前一天失败影响。
2. **安全护栏与向后兼容**：
   - `spiralBrake.mode = 'block'` 被 `validatePdConfig` 拒绝；任何条件下 `builtin:spiral_risk_brake` 绝不返回 `block` 裁决；
   - `FACT_CATALOG_VERSION = 4` 下，存量 `v1 / v2 / v3` 规则工件加载与评估 100% 回归通过；
   - `spiralBrake.mode = 'shadow'`（默认）下，工具放行决策与提醒文本与改动前 100% 一致，仅在 `SqliteDecisionLedgerStore` 中留下可观测影子记录。
3. **确定性回滚**：
   - 线上只需将 `.pd/config.yaml` 中 `spiralBrake.mode` 设为 `'off'` 即可零成本关闭，不留任何脏状态或表结构依赖。

---

## 8. Future Work（后续演进）

1. **7 天真实 `shadow` 跨工作区复验**：在 `D:\.openclaw\workspace` 之外的 1~2 个高频编码工作区收集 7 天 `SqliteDecisionLedgerStore` 账本数据，对比复杂度 7 主公式与复杂度 14 诊断分（`spiralRiskScoreV2`）的触发率与后续 3 步失败率，决定是否将默认模式从 `shadow` 切至 `remind`。
2. **`PolicyRefinerRunner` 多候选 + 奥卡姆剃刀帕累托进化（原 v0.1 Phase 2）**：待控制台极简双反馈按钮（“拦错了 / 漏拦了”）与隐式反馈标注就绪后，另立独立 SPEC 升级规则精炼器。
