# SPEC-PD-EVOLUTIONARY-PRINCIPLE-DELIVERY-001 v0.2

**Title**: 零嵌入模型的可进化原则投递系统（纯代码分桶/BM25 + 复用决策模型异步精排 + 离线 GroupCV 进化 + 控制台 Shadow 赛马）架构与实现规格  
**Status**: Ready for Implementation — 已合并 6 位专家评审全部 7 条硬修订 + 零嵌入模型约束 + 本地 928 轮实测基线（替代 v0.1）  
**Date**: 2026-12-28  
**Owner**: Principles Disciple  
**Supersedes**: `SPEC-PD-EVOLUTIONARY-PRINCIPLE-DELIVERY-001-v0.1.md`  
**Related**:
- `SPEC-PD-IDLE-AUDIT-THREE-STATE-001-v0.2.md` — 离线检查者三态判卷（提供后续硬事实 + 观察标签源）
- `SPEC-PD-SYMBOLIC-DECISION-LAYER-001-v0.1.md` — PySR 43% 连续失败率相变验证（`Test AUC 0.7873`）
- 前置 PR：`fix/idle-turn-audit-minimal`、`feat/principle-trigger-pattern`

## v0.1 → v0.2 关键修订摘要（逐项响应 6 专家评审）

1. **彻底砍掉嵌入模型（零新增配置与打包负担）**：不再引入任何 Embedding API、本地 ONNX/native addon 或额外模型下载；用户只配 1 个主 LLM 即可纯代码开箱运行，若已配决策模型（`adaptiveActivation`）则自动复用现有 `sessionSelection` 做异步会话级语义精排。
2. **修复 Gen-0 数学 Bug 与短续接误杀**：将注入门控拆为两阶段——仅用 $L_1$ 归一化**纯相关性分**过门控，`gap` 与 `prio` 严禁独立击穿阈值；新增短指令续接（“继续 / 按这个改 / 下一步”）与活跃任务继承保护，严禁误判闲聊投 0 条。
3. **保护主模型 KV Cache（Prompt Caching）**：稳定核心原则固化在只读稳定前缀，动态召回原则与 43% 刹车提醒采用 **Append-only 尾部轻量块**注入，避免每轮抖动击穿前缀缓存。
4. **砍掉自定义 AST 解析器与离散词表自由变异**：改为强类型声明式纯数据策略 JSON（满足 `@typescript-eslint/max-params <= 3`），冻结 `triggerOverrides` 自由搜索，彻底防过拟合与维护黑洞。
5. **用 12-fold GroupCV 替代 70/30 切分 + 分层消除伪负样本**：正样本 `< 200` 前强制按会话留一交叉验证 + Paired Bootstrap 置信下界；将非纠正轮显式拆分为“真闲聊 / 短续接 / 常规工作轮”。
6. **补齐工程与规模边界**：合并双开关为单一枚举 `deliveryRouter.mode`；`before_prompt_build` 按 `(sessionId, turnOrdinal)` 幂等去重；进程启动异步水合 `failRate15`（热路径仍零同步 DB 读）；Tier 2/3 采用**多标签软分桶 + 全局 P0 直通池**；Shadow 赛马改为事件驱动门禁（≥25–30 次纠正/高风险事件且 ≥5 会话）。
7. **普通人无摩擦体验闭环**：隐藏 CLI 与 YAML 字段，在 `pd-console` 提供白话试运行结算卡片 + 一键试运行 / 一键启用 / 一键回退。

## 1. 本地 928 轮真实基线（12-fold GroupCV 实测）

基于本地 `trajectory.db` 全部 928 轮用户对话（常规工作 `838` 轮、短续接 `31` 轮、真闲聊 `6` 轮、纠正 `53` 轮/50 条可匹配代理，分布于 12 个会话：`[27, 11, 2, 2, 1×8]`）与 `state.db` 已回填 `trigger_pattern` 的 33 条生效原则实测：

| 策略 | Proxy #1 召回 | Proxy Top-2 召回 | 平均每轮条数 | 真闲聊静默率 | 短续接误杀(0条) | 单条最高霸屏率 |
| --- | --- | --- | --- | --- | --- | --- |
| v0.1 原方案（Buggy 门控：`gap+prio>0.45`） | 30.0% | 46.0% | 5.01 条 | **0.0%** | 0.0% | 54.5% |
| 纯相关性门控 Gen-0（无续接保护） | 30.0% | 50.0% | 4.06 条 | **100.0%** | 3.2% | 54.2% |
| **纯相关性门控 Gen-0（含续接保护）** | **30.0%** | **50.0%** | **4.07 条** | **100.0%** | **0.0%** | 54.2% |
| **12-fold GroupCV 离线进化（样本外）** | **32.0%** | **48.0%** | **3.76 条** | **100.0%** | **0.0%** | — |

实测结论：
- 12 折中 **10/12 折**稳定收敛到同一组归一化参数（`wTool=0.20, wKw=0.30, wLex=0.50, tauRel=0.14, wGap=0.15`），相比现网 25–26 条减少 **84%** 注入量，真闲聊 100% 静默、短续接 0% 误杀。
- 样本外召回增益 `+2.0%`（Paired Bootstrap 95% CI `[-6.0%, +12.0%]`），验证了在当前仅 12 个纠正会话（前 2 个占 76%）阶段必须使用低自由度参数与严格统计门禁；要突破纯词法 32%–50% 天花板，依赖入库同义词扩充 + 复用现有决策模型的异步会话精排。

## 2. 零嵌入模型三档演进架构（兼容 33 → 330 → 3,300 条）

对外暴露统一纯函数接口 `routePrinciples(input, policy, deps)`（严格满足 `@typescript-eslint/max-params <= 3`），按生效原则数 `N` 自动切换召回层级，**全程零嵌入模型、零 native addon**：

| 规模档位 | 生效原则数 `N` | 阶段 1：纯代码粗排召回（0 ms） | 阶段 2：精排与异步语义增强 | 缓存与治理策略 |
| --- | --- | --- | --- | --- |
| **Tier 1（冷启动/个人）** | `N <= 80` | 全量进入候选池（含 Always-On / P0） | 纯代码相关性门控 + 归一化排序；若已配决策模型则叠加 `sessionSelection` 异步缓存分 | 核心原则放稳定只读前缀；动态/高风险提醒 Append-only 放尾部 |
| **Tier 2（成长/多任务）** | `80 < N <= 500` | 纯代码 BM25 倒排 + `trigger_pattern`/工具硬命中 ∪ **全局 P0/高风险直通池（Top-10）** → Top-30 短标题（<600 字） | 已配决策模型：异步将 Top-30 短标题送现有决策模型精排并缓存整个会话；未配：纯代码精排 | 跳过热路径同步 LLM；不阻塞首轮响应 |
| **Tier 3（组织级/大库）** | `N > 500`（至 3,300+） | **多标签软分桶（`workspace / domain / tool` 倒排，允许单条原则归属多桶）** ∪ **全局 P0/高风险直通池** → 桶内 BM25 Top-30 短标题 | 同 Tier 2（复用现有决策模型异步精排或纯代码精排） | 控制台触发“重复原则合并 / 下沉为硬规则”代谢提醒 |

同义词召回增强（零新增模型）：
- 在原则入库阶段（复用现有诊断 Stage C 一次调用），引导模型为 `trigger_pattern` 产出 `domain` 标签与 **8–12 个口语化中英同义触发词**（空时自动回退读取 `ActivatedPrinciple.applicability`），从源头补齐“抓数据 → 封号风控”类词面鸿沟。

## 3. 线上热路径设计（KV Cache 友好 + 数学修复 + 工程稳健）

### 3.1 KV Cache 友好分层注入契约
- **稳定前缀区（只读，字节级不变）**：`Always-On` 与核心 P0 原则固定放在 System Prompt 稳定前缀，每轮绝不重排、不增删，保住 200K–1M 主模型的 KV Cache 命中率。
- **动态尾部区（Append-only）**：本轮精排命中的情景原则（最多 5 条）及 43% 高风险刹车提醒（最多扩至 7 条）统一作为轻量上下文块追加在最新用户消息附近，不污染前文对话历史缓存。
- **性能门禁**：上线验收同步观测 KV Cache 命中率与 TTFT，劣化超阈值即阻断晋级。

### 3.2 两阶段纯相关性门控与平滑风险公式
彻底修复 v0.1 中 `gap + prio > 0.45` 导致门控失效的 Bug，并取消自定义 AST 解析器，改用强类型纯数据策略 JSON：

```ts
export interface DeliveryPolicyData {
  readonly policyId: string;
  readonly schemaVersion: 2;
  readonly policySha256: string;
  /** L1 归一化纯相关性权重：wTool + wKw + wLex + wDec === 1.0 */
  readonly relevanceWeights: {
    readonly wTool: number;
    readonly wKw: number;
    readonly wLex: number;
    /** 复用现有 sessionSelection 异步决策模型缓存分（未配置时自动重归一其余三项） */
    readonly wDec: number;
  };
  /** 纯相关性准入门槛（仅校验 S_rel，与 gap/prio 解耦） */
  readonly tauRel: number;
  /** 过门槛后的重排加权（仅影响排序，严禁独立触发注入） */
  readonly rankBonuses: {
    readonly wRisk: number;
    readonly wGap: number;
    readonly wPrio: number;
  };
  readonly gates: {
    readonly normalMaxItems: number;       // 默认 5
    readonly highRiskMaxItems: number;     // 默认 7
    readonly highRiskEnterRate: number;    // 默认 0.43（PySR 实测相变）
    readonly highRiskExitRate: number;     // 默认 0.30（迟滞退出，防边界抖动）
    readonly minToolSamplesForRisk: number; // 默认 5（冷启动最小样本保护）
    readonly continuationInheritMax: number; // 默认 3（短续接继承上限）
  };
}
```

打分与选拔规则（确定性纯函数）：
1. **Stage 1（纯相关性准入）**：
   $$S_{\text{rel}}(p) = w_{\text{tool}}\cdot\text{tool}(p) + w_{\text{kw}}\cdot\text{kw}(p) + w_{\text{lex}}\cdot\text{lex}(p) + w_{\text{dec}}\cdot\text{dec}(p)$$
   - `tool`：最近 5 次工具调用命中 `trigger_pattern.tools`（强制排除 `read/exec/write`）。
   - `kw`：`trigger_pattern.keywords`（空时回退 `applicability`）命中。
   - `lex`：$\sqrt{|T_p|}$ 长度归一化中文 2-gram / 英文词元 IDF（归一化至 `[0, 1]`）。
   - `dec`：若现有 `sessionSelection` 缓存命中则返回 `[0, 1]`，否则不参与并将其权重按比例重归一至前 3 项。
   - 仅当 `S_rel(p) >= tauRel`（或当前处于高风险迟滞激活态且 `p` 为 `P0`/双语风险原则）时进入候选池。
2. **Stage 2（重排与平滑风险）**：
   - `risk(p)` 使用平滑 Sigmoid $\sigma(12\cdot(\text{failRate15} - 0.43))$（工具样本数 `< 5` 时恒为 `0`），高风险态采用迟滞锁存（`>= 0.43` 进入、`< 0.30` 退出）。
   - 对通过 Stage 1 的候选按 $S_{\text{rank}}(p) = S_{\text{rel}}(p) + w_{\text{risk}}\cdot\text{risk}(p) + w_{\text{gap}}\cdot\text{gap}(p) + w_{\text{prio}}\cdot\text{prio}(p)$ 降序取前 `effectiveMaxItems`。
3. **短续接保护（防误杀）**：
   - 若 Stage 1 结果为空，且当前输入命中短续接模式（如“继续 / 按这个改 / 下一步 / ok / proceed”）或上一轮处于工具执行任务链中，**禁止投 0 条**，自动继承上一轮有效原则的前 `continuationInheritMax`（默认 3）条；仅在无进行中任务的真闲聊轮静默（0 条）。

### 3.3 单一开关、重入幂等、重启水合与审计透明
- **单一事实源开关**：废除 `features` + `deliveryRouter.mode` 双开关，仅保留单一枚举配置：
  ```yaml
  deliveryRouter:
    mode: off                     # off | shadow | active（默认 off）
    activePolicyId: delivery-gen0-v2
    shadowPolicyId: null
    tier1MaxPrinciples: 80
    tier2MaxPrinciples: 500
  ```
- **重入幂等**：`before_prompt_build` 按 `(sessionId, turnOrdinal)` 去重状态更新与 Shadow 日志，同一轮重复回调绝不重复计数、绝不写重复赛马日志。
- **进程重启异步水合**：插件启动时异步非阻塞从最近一段 `events_*.jsonl` 回填各活跃会话的最近 15 次工具成败计数与最近 5 次工具名（失败则标记 `unknown` 安全降级，绝不静默误判为“零失败安全态”）；热路径仍保持纯内存读取，零新增同步 DB 读。
- **审计与控制面透明**：保持 `PromptSelectionPolicy` 枚举兼容的同时，将 `deliveryEvolutionReceipt`（含 `policyId`、`policySha256`、`mode`、`fallbackReason`、`inheritedContinuation`）强制透出至事件日志与 `pd-console` 只读展示，消除“枚举报旧策略、实际跑新策略”的审计分裂，严格符合 `ADR-0027`。

## 4. 离线进化沙盒（12-fold GroupCV + 低自由度防过拟合）

1. **受控进化空间**：冻结 `triggerOverrides` 离散词表自由变异；在正样本 `< 200` 阶段仅在 $L_1$ 归一化权重单纯形与门控阈值（共 ≤ 6 个低自由度连续参数）上做网格 / 贝叶斯 / 帕累托寻优。
2. **三层数据集划分（消除伪负样本）**：
   - **正样本**：历史 Owner 纠正轮次（严格只用纠正前上下文）+ 高风险连败前夕 + Step 2 高置信度硬事实判卷；
   - **真闲聊负样本**：无工具链且短纯闲聊轮（严罚投递 `> 0`）；
   - **常规工作轮（中性层）**：仅约束平均 Token 预算与合理分布，**不把正常预防性投递当错误惩罚**。
3. **严格验证与准入**：
   - 正样本 `< 200` 时强制使用 **按会话分组的留一交叉验证（Leave-One-Session-Out GroupCV）**；
   - 必须通过 **Paired Bootstrap（2,000 次重采样）置信下界**检查，且在全量工作轮上单条原则无意义轮次霸屏率不恶化，方可产出候选策略进入 Shadow 赛马。

## 5. 事件驱动 Shadow 赛马与 `pd-console` 普通人闭环

- **事件驱动终止条件**：废除“$\ge 100$ 轮”固定阈值；改为 **累计 ≥ 25–30 次真实纠正或高风险事件，且覆盖 ≥ 5 个独立会话（最短观察 7 天，最长 30 天）**。未攒够事件数前，卡片仅展示“清爽度（少塞了几条无关规矩）”与“霸屏度”，**禁止宣称召回率胜出**；最终晋级可联动 `Examiner` 受控 A/B。
- **`pd-console` 白话试运行结算卡片（零 CLI / 零 YAML 操作）**：
  - 隐藏 `dry-run`、`shadowPolicyId`、`activePolicyId`、`tauRel` 等工程术语，统一映射为三态人话状态：**“对比试运行中” → “已准备好切换” → “已生效”**。
  - 结算卡片只用白话回答 4 个问题：① 试跑了几天、对比了多少轮对话；② 平均每轮少塞了多少条无关规矩；③ 翻车/纠正情况是变少、持平还是变多（附 2–3 条最典型的真实对话对比案例）；④ 明确建议（“建议启用 / 样本还不够再等等 / 暂不建议”）。
  - 提供 **一键开始试运行 / 一键启用新方案 / 一键退回上一版**，随时可后悔。

## 6. 分阶段 PR 落地计划（2 个精简 PR，彻底砍掉原 PR 2）

| PR | 涉及文件 | 核心交付 |
| --- | --- | --- |
| **PR 1：纯函数路由器 + 缓存分层 + Shadow 日志** | `packages/principles-core/src/runtime/activation/prompt-activation-reader-contract.ts`<br>`packages/host-runtime/src/prompt-activation-authority.ts`<br>`packages/host-runtime/src/pd-config.ts`<br>`packages/host-runtime/src/delivery-policy-router.ts`（**新增**）<br>`packages/host-runtime/src/active-principle-prompt.ts`<br>`packages/openclaw-plugin/src/hooks/prompt.ts` | 1. 强类型 `DeliveryPolicyData` 与 `routePrinciples(input, policy, deps)`（`max-params <= 3`）；<br>2. 两阶段纯相关性门控、平滑 Sigmoid + 迟滞风险、短续接继承、多标签软分桶 + P0 直通池；<br>3. 稳定前缀 + Append-only 尾部注入、重入幂等、启动异步水合；<br>4. 全套 Vitest（含短续接回归、重入幂等、重启水合、330/3300 规模压测）+ ESLint 0 errors。 |
| **PR 2：离线 GroupCV 进化引擎 + `pd-console` 白话试运行卡片** | `packages/host-runtime/src/offline-delivery-evolution.ts`（**新增**）<br>`packages/pd-console/src/ui/pages/...` | 1. 12-fold GroupCV + Paired Bootstrap 离线寻优与分层回放；<br>2. `pd-console` 白话试运行结算卡片与一键试运行/切换/回退交互（与 `fix/console-step0` 去术语规范保持一致）。 |

## 7. 验收标准

1. **正确性与边界**：Gen-0 在全零相关性下 `S_rel = 0 < tauRel`（真闲聊 100% 静默）；“继续 / 按这个改 / 下一步”等短续接用例 0% 误杀；同一 `(sessionId, turnOrdinal)` 重试 100% 幂等；进程重启异步水合后高风险会话不丢刹车。
2. **性能与缓存**：单轮路由 + Shadow 对比 P99 `< 5 ms`；热路径新增同步 DB 读 = `0`；合成 330 / 3,300 条原则库压测 P99 `< 15 ms`；线上开启后主模型 KV Cache 命中率不劣化。
3. **代码与测试门禁**：所有改动包 `eslint` 0 errors（严格遵守 `max-params <= 3`），`vitest` 全量通过，`mode: 'off'` 时与现网 100% 字节一致。
