# SPEC-PD-EVOLUTIONARY-PRINCIPLE-DELIVERY-001 v0.4

**Title**: 零嵌入本地相关性原则投递系统（复用 `sessionSelection` 分层管线 + 存量同义词回填 + 控制台常驻钉选）架构与实施规格
**Status**: Ready for Implementation（v0.4 定稿 — 经 5 阶段 EGM 评审收口，对齐主干 `sessionSelection` 既有管线并完成最小可行拆分）
**Date**: 2026-12-30
**Owner**: Principles Disciple
**Supersedes**: `SPEC-PD-EVOLUTIONARY-PRINCIPLE-DELIVERY-001-v0.3.md`
**Related**:
- [SPEC-PD-IDLE-AUDIT-THREE-STATE-001-v0.4.md](./SPEC-PD-IDLE-AUDIT-THREE-STATE-001-v0.4.md)（已合入 `main`：PR #3362）— 离线检查者三态判卷表 `idle_audit_principle_verdicts`（位于 `trajectory.db`）
- [0027-principle-intervention-evidence-and-delivery-contract.md](../adr/0027-principle-intervention-evidence-and-delivery-contract.md)（`ADR-0027`）— 原则干预取证、可观测回执与投递契约
- `SPEC-PD-SYMBOLIC-DECISION-LAYER-001`（43% 工具连败相变验证与后续连败刹车归口文档）
- 前置 PR（均已合入 `main`）：`#3359`（`idle-turn-audit` 修复）、`#3360`（诊断 Stage C `triggerPattern` 标签生成）、`#3362`（R5 三态判卷 v0.4）

---

## 1. Problem Statement（问题陈述与实测基线）

### 1.1 现网痛点与现状链路
当前原则投递链路为：`state.db`（`activations` + `pi_artifacts` + `approvals`）→ `packages/host-runtime/src/active-principle-prompt.ts`（`buildActivePrinciplePromptContext`）→ `packages/principles-core/src/runtime/activation/prompt-tiered-selection.ts`（`selectPromptDirectivesByTier`）→ 宿主注入钩子（如 `packages/openclaw-plugin/src/hooks/prompt.ts` 写入 `prependSystemContext` 并经 `truncateInjectionToBudget` 预算裁剪与 PRI-1150 在线送达核查）。

主干虽已落地 `sessionSelection`（`SessionPrincipleSelectionCoordinator` + `selectPromptDirectivesByTier`），但当前仅支持依赖外部/本地 LLM 的 `'decisions'` 与 `'local_llm'` 两种打分后端（[pd-config-types.ts](../../packages/principles-core/src/runtime/config/pd-config-types.ts)、[session-selection-config.ts](../../packages/host-runtime/src/session-selection-config.ts)）。当用户未配置额外的打分模型（或 LLM 异步缓存尚未命中）时，系统退回普通 Native 打包：
1. 每轮对话按字符预算上限打包全量或近全量生效原则（本地 33 条生效原则基线下，受预算截断后每轮实际注入约 **25–26 条**）；
2. 在纯闲聊轮次（无任务意图、无工具调用）仍注入 25–26 条行为原则，造成持续的上下文开销与注意力稀释；
3. 存量已生效原则（如当前 33 条）大多在 PR #3360 之前入库，缺少口语化中英文同义触发词，纯词法匹配存在词面鸿沟。

### 1.2 本地 928 轮真实基线（12-fold GroupCV 实测）
基于本地 `trajectory.db` 全部 928 轮用户对话（常规工作 `838` 轮、短续接 `31` 轮、真闲聊 `6` 轮、Owner 纠正 `53` 轮——其中 `50` 条可匹配到对应生效原则代理，分布于 `12` 个独立会话，各会话纠正轮数分布为 `[27, 11, 2, 2, 1×8]`）与 `state.db` 已回填 `trigger_pattern` 的 33 条生效原则实测：

| 策略 | Proxy #1 召回（`n=50`） | Proxy Top-2 召回（`n=50`） | 平均每轮条数（`n=928`） | 真闲聊静默率（`n=6`） | 短续接误杀率（`n=31`） | 单条最高重复注入率（`n=928`） |
| --- | --- | --- | --- | --- | --- | --- |
| 原混合门控（允许 `gap+prio` 独立越阈值） | 30.0% | 46.0% | 5.01 条 | 0.0% | 0.0% | 54.5% |
| 纯相关性门控 Gen-0（无续接保护） | 30.0% | 50.0% | 4.06 条 | 100.0% | 3.2% | 54.2% |
| **纯相关性门控 Gen-0（含续接保护）** | **30.0%** | **50.0%** | **4.07 条** | **100.0%** | **0.0%** | **54.2%** |
| 12-fold GroupCV 离线权重寻优（样本外） | 32.0% | 48.0% | 3.76 条 | 100.0% | 0.0% | 未记录（跨折权重近似恒定） |

指标口径定义：
- **Proxy #1 / Proxy Top-2 召回**：在 50 条可匹配的历史纠正轮次（严格使用纠正前用户上下文）中，目标原则排在动态注入结果第 1 名 / 前 2 名的比例。
- **短续接误杀率**：在 31 条短续接样本中，动态注入原则条数为 `0` 的轮次占比。
- **单条最高重复注入率**：全部 928 轮中，被动态注入次数最多的单条原则所占轮次比例。

客观实测结论：
1. 固定参数 **Gen-0（含续接保护）** 相对未过滤基线（约 25–26 条/轮）将每轮平均注入量降至 **4.07 条**（减少约 **84%**），并在本地小样本上取得真闲聊 6/6（100.0%）静默与短续接 0/31（0.0%）误杀；
2. 12 折交叉验证中 **10/12 折**收敛到同一组权重（`wTool = 0.20, wKw = 0.30, wLex = 0.50, relevanceThreshold = 0.14`），相对 Gen-0 的样本外 Proxy #1 增益为 `+2.0%`，Paired Bootstrap 95% 置信区间为 `[-6.0%, +12.0%]`（区间跨零，统计不显著），且 Proxy Top-2 召回从 `50.0%` 降至 `48.0%`。当前 12 个纠正会话（前 2 个占 76%）不足以支撑全局权重自动进化，因此本规格冻结固定可审计的 Gen-0 参数，不建设离线权重寻优引擎。

---

## 2. Goals & Non-Goals（目标与明确不做项）

### 2.1 Goals（本期目标）
1. **零嵌入、零额外模型的本地纯代码相关性打分**：新增无状态纯函数本地打分器，不依赖 Embedding API、本地 ONNX 或 native addon，在主干已有的 `sessionSelection` → `selectPromptDirectivesByTier` 管线中作为 `'local_lexical'` 后端（及 LLM 后端缓存未命中时的可选本地补位）运行，保持单一权威路由路径。
2. **保护现网预算裁剪与送达取证链零回归**：保持现有 `ActivePrinciplePromptResult.additionalContext` 单合并视图与 OpenClaw 三槽位（`prependSystemContext` / `prependContext` / `appendSystemContext`）不变，确保 `truncateInjectionToBudget`、`finalizeAdaptiveDelivery`、PRI-1150 在线送达核查（`injectedExpectations` / `injectedExpectationsOverflow`）与 `TieredSelectionReceipt`（`ADR-0027`）零破坏。
3. **补齐存量原则同义触发词**：提供独立、幂等、带防泛化词校验的离线脚本，为存量生效原则（`keywords < 4`）补齐 8–12 个口语化中英文同义词，不改动原则正文、版本与 `pi_artifacts.content_json`。
4. **提供控制台常驻钉选能力**：在 `pd-console` 原则列表与详情页提供“每次都提醒 / 看情况提醒”开关，直接读写 `.pd/config.yaml` 中已有的 `sessionSelection.alwaysOnPrincipleIds`，并增加软上限提示防止过度钉选。

### 2.2 Non-Goals（明确不做项与归口去向）
1. **不新建平行路由器或第二套配置/精排状态机**：不新建 `delivery-policy-router.ts`、`deliveryRouter.mode`、`deliveryPin` 独立表列或 PR 3 新精排器；异步语义精排沿用既有 `SessionPrincipleSelectionCoordinator`（`'decisions'` / `'local_llm'`）。
2. **不实施 OpenClaw `appendContext` 双槽位 KV Cache 改造**：**后续另立独立 SPEC 跟进**（需先验证 OpenClaw `appendContext` 是否持久化进多轮 `historyMessages`，并同步设计四槽位 `truncateInjectionToBudget`、`finalizeAdaptiveDelivery` 与 PRI-1150 跨槽位核查方案）。
3. **不实施 43% 工具连败高风险刹车状态机及 `events_*.jsonl` 启动异步水合**：**归口到 `SPEC-PD-SYMBOLIC-DECISION-LAYER-001` 后续跟进**（与原则相关性过滤解耦；后续直接消费权威 `trajectory` 数据源，以连续无失败推进轮次衰减为主、墙钟超时仅作跨天兜底，术语统一为 `failRate15`）。
4. **不实施离线 GroupCV 权重进化引擎、控制台 Shadow 对比结算卡片与 `Examiner` 受控 A/B 联动**：当前 12 会话样本不足以支撑全局标量权重寻优，且 Shadow 模式无法观测反事实违背；列为后续演进项（见 §8）。
5. **不实施 Tier 2 / Tier 3（80 / 500 / 3,300 条）BM25 倒排与多标签软分桶**：当前线上约 33 条生效原则，全量线性打分耗时 `< 1 ms`；保留可插拔打分器函数边界，未来单工作区生效原则数超过 500 且 P99 超标时，基于既有 [hierarchical-principle-routing.ts](../../packages/host-runtime/src/hierarchical-principle-routing.ts) 演进。

---

## 3. Proposed Architecture（架构总览、数据流与本地打分契约）

### 3.1 端到端组件拓扑与数据流
本方案严格复用主干已落地的分层投递管线，仅增加热路径 `trigger_pattern` 批量读取与无状态纯函数本地打分器：

```mermaid
flowchart LR
    DB["state.db<br/>activations / pi_artifacts / principles"] --> Reader["readPromptActivationCandidates<br/>(host-runtime/active-principle-prompt.ts)"]
    Cfg[".pd/config.yaml<br/>sessionSelection (principles-core/config)"] --> Resolver["resolveSessionSelectionFromConfig<br/>(host-runtime/session-selection-config.ts)"]
    Host["Host Hook<br/>userPrompt + recentToolNames<br/>(OpenClaw / Codex / WorkBuddy)"] --> Scorer["scorePrinciplesLexically<br/>(host-runtime/local-lexical-principle-scorer.ts)"]
    Reader --> Scorer
    Resolver --> Scorer
    Scorer -- "Map&lt;activationId, score&gt;" --> Tier["selectPromptDirectivesByTier<br/>(principles-core/prompt-tiered-selection.ts)"]
    Reader --> Tier
    Resolver -- "alwaysOnPrincipleIds / threshold" --> Tier
    Tier --> Render["renderPrinciplesToDirectives<br/>additionalContext + TieredSelectionReceipt"]
    Render --> Guard["现网三槽位输出 / SIZE GUARD / PRI-1150<br/>(零改动)"]
```

组件职责边界：
- **`packages/principles-core/src/runtime/config/`**：配置权威层，负责 `sessionSelection` 类型、闭集校验（`validatePdConfig`）与默认值解析。
- **`packages/principles-core/src/runtime/activation/`**：契约与分层选择权威层，承载 `ActivatedPrinciple`（新增可选 `triggerPattern?: string`）与既有 `selectPromptDirectivesByTier`。
- **`packages/host-runtime/`**：热路径读取 `principles.trigger_pattern`、执行纯函数本地打分 `scorePrinciplesLexically`、复用 `isShortContinuation` 处理短续接继承并输出 `TieredSelectionReceipt`。
- **`packages/openclaw-plugin/`（及 Codex / WorkBuddy 宿主接入层）**：沿用既有 `wctx.trajectory?.listRecentToolCallSummariesForSession` 将最近 5 次工具调用名传入 `sessionSelection.recentToolNames`；不改三槽位注入逻辑与 PRI-1150 核查边界。
- **`packages/pd-console/`**：通过既有配置读写链路管理 `.pd/config.yaml` 的 `sessionSelection.alwaysOnPrincipleIds`，为原则列表与详情页提供常驻钉选开关与软上限提示。

### 3.2 热路径 `trigger_pattern` 读取与解析契约
1. **批量读取（1 次只读 SQL，失败 fail-open）**：
   - 在 `packages/host-runtime/src/active-principle-prompt.ts` 的 `readPromptActivationCandidates` 中，沿用当前只读 `SqliteConnection`（同一连接，零新建连接、零热路径额外写入），在解析出 `activations` 后按去重的 `sourcePrincipleId` 集合执行 1 次分块 `SELECT id, trigger_pattern FROM principles WHERE id IN (...)`。
   - 将非空字符串写入 `ActivatedPrinciple.triggerPattern`。若该查询失败（例如列缺失或异常），记录单条 warning 并保持 `triggerPattern = undefined`，打分器自动回退至 `ActivatedPrinciple.applicability`，绝不阻断原则投递。
2. **`triggerPattern` 确定性解析规则**：
   - 输入格式约定为 PR #3360 产出的 `"tool:t1,t2 | kw:k1,k2"`（两部分均可缺省或顺序互换）。
   - 按 `|` 切分段落并 trim；对每段不区分大小写检查前缀 `tool:` 与 `kw:`；按中英文逗号 `,` / `，` 与分号 `;` / `；` 切分，去除首尾空白、去空、转小写并去重。
   - 若字符串不含 `tool:`/`kw:` 前缀但非空，则整体按分隔符切分并作为 `keywords` 兜底。
   - 若解析后 `keywords` 为空，自动回退读取 `principle.applicability` 作为关键词候选。

### 3.3 零嵌入本地纯相关性打分契约（`scorePrinciplesLexically`）
新增纯函数模块 `packages/host-runtime/src/local-lexical-principle-scorer.ts`（无 I/O、无全局可变状态、严格满足 `@typescript-eslint/max-params <= 3`）：

```ts
export interface LexicalScoringInput {
  /** 本轮当前用户输入文本（去除宿主包装噪声后的用户指令） */
  readonly currentInstruction: string;
  /** 本轮候选生效原则列表（与 selectPromptDirectivesByTier 输入一致） */
  readonly candidates: readonly ActivatedPrinciple[];
  /** 最近最多 5 次工具调用名（来自宿主已有工具摘要，缺省为空数组） */
  readonly recentToolNames?: readonly string[];
  /** 上一轮有效动态注入的 activationId 列表（按分数降序，供短续接保护使用） */
  readonly previousDynamicActivationIds?: readonly string[];
  /** 当前已连续执行短续接继承的轮数（0 表示上一轮为正常命中或无继承） */
  readonly consecutiveContinuationDepth?: number;
}

export interface LexicalScoringConfig {
  /** L1 归一化纯相关性权重：wTool + wKw + wLex === 1.0 */
  readonly wTool: number;
  readonly wKw: number;
  readonly wLex: number;
  /** 纯相关性准入阈值（用于判断是否触发短续接继承，与 sessionSelection.relevanceThreshold 对齐） */
  readonly relevanceThreshold: number;
  /** 跨宿主低区分度泛用工具排除集合（小写匹配） */
  readonly excludedGenericTools: ReadonlySet<string>;
  /** lex(p) 绝对归一化固定常数分母上限（严禁使用轮内 min-max） */
  readonly lexNormCap: number;
  /** 短续接单次最多继承条数 */
  readonly continuationInheritMax: number;
  /** 短续接最大连续继承轮数（超过后强制停止继承，防跨话题粘滞） */
  readonly maxContinuationDepth: number;
  /** 短续接继承条目的保底分值（略高于 relevanceThreshold，仅对被继承条目生效） */
  readonly continuationInheritScore: number;
}

export interface LexicalScoringOutput {
  /** 传给 selectPromptDirectivesByTier 的 relevanceScores（key = activationId, value ∈ [0, 1]） */
  readonly scores: ReadonlyMap<string, number>;
  /** 是否触发了短续接继承 */
  readonly inheritedContinuation: boolean;
  /** 本轮之后更新的连续短续接深度（正常命中归 0，触发继承 +1，达上限归 0） */
  readonly nextContinuationDepth: number;
}

export function scorePrinciplesLexically(
  input: LexicalScoringInput,
  config: LexicalScoringConfig = DEFAULT_LEXICAL_SCORING_CONFIG,
): LexicalScoringOutput;
```

#### 固定可审计 Gen-0 默认参数表（`DEFAULT_LEXICAL_SCORING_CONFIG`）
| 参数名 | 默认值 | 说明 |
| --- | --- | --- |
| `wTool` | `0.20` | 工具信号权重（10/12 折收敛值） |
| `wKw` | `0.30` | 关键词 / 适用场景信号权重 |
| `wLex` | `0.50` | 词法 IDF 相似度权重 |
| `relevanceThreshold` | `0.14` | 纯相关性准入门槛（`'local_lexical'` 后端默认阈值，覆盖 LLM 后端的 `0.70`） |
| `excludedGenericTools` | `read`, `write`, `edit`, `exec`, `bash`, `sh`, `grep`, `glob`, `ls`, `find`, `search`, `run_command` | 跨宿主高频泛用工具排除表（可由配置注入，不硬编码于核心公式） |
| `lexNormCap` | `3.5` | `lex(p)` 绝对归一化常数上限（确保偶然命中 1 个常见词远低于 `0.14`） |
| `continuationInheritMax` | `3` | 短续接单轮最多继承的动态原则数 |
| `maxContinuationDepth` | `3` | 最大连续短续接继承轮数 |
| `continuationInheritScore` | `0.15` | 被继承条目分值（`>= relevanceThreshold`，且在已有排序中按原序递减 `0.001` 保持相对顺序） |

#### 精确闭式打分规则（对每条非 `alwaysOn` 候选原则 $p$）
1. **常驻分流**：`alwaysOnPrincipleIds.has(p.principleId)` 的原则直接由 `selectPromptDirectivesByTier` 在 Always-On 层优先打包，不受 `relevanceScores` 门槛驱逐，也不占用动态候选配额。
2. **三项子特征计算（均严格落在 `[0, 1]`）**：
   - **`tool(p)`**：将 `p.triggerPattern` 解析出的 `tools` 过滤掉 `excludedGenericTools` 得到有效集合 $U_p$；将 `input.recentToolNames`（最多取最近 5 条）过滤掉 `excludedGenericTools` 得到 $R$。
     - 若 $|U_p| > 0$：$tool(p) = 1$ 当 $U_p \cap R \neq \emptyset$，否则为 $0$。
     - 若 $|U_p| = 0$（例如沟通风格、汇报格式等无工具标签原则）：标记工具特征**不适用**，不对其进行扣分惩罚，将该条原则的 `wTool` 按比例重归一到 `wKw` 与 `wLex`：
       $$w_{\text{kw}}' = \frac{w_{\text{kw}}}{w_{\text{kw}} + w_{\text{lex}}} = 0.375, \quad w_{\text{lex}}' = \frac{w_{\text{lex}}}{w_{\text{kw}} + w_{\text{lex}}} = 0.625$$
   - **`kw(p)`**：记原则声明的关键词集合（优先 `triggerPattern.keywords`，空时回退 `applicability`）为 $K_p$，统计在 `currentInstruction`（小写化）中子串命中的去重数量 $m_p$：
     $$\text{kw}(p) = \begin{cases} 0 & |K_p| = 0 \\ \min\!\left(1,\ \frac{m_p}{\min(3,\ |K_p|)}\right) & |K_p| > 0 \end{cases}$$
   - **`lex(p)`**：对 `currentInstruction` 与原则检索文本（`p.text + ' ' + K_p.join(' ')`）执行统一分词——连续中文字符切为 2-gram，英文/数字按非字母数字切分、转小写、过滤长度 `< 2` 与内置中英文停用词表，得到去重词元集合 $T_q$ 与 $T_p$。基于当前轮全部候选原则库计算平滑逆文档频率 $\text{idf}(t) = \ln\!\left(\frac{N + 1}{\text{df}(t) + 1}\right) + 1$，做**绝对归一化**（严禁轮内 min-max）：
     $$\text{lex}(p) = \begin{cases} 0 & |T_p| = 0 \lor T_q \cap T_p = \emptyset \\ \min\!\left(1,\ \frac{\sum_{t \in T_q \cap T_p} \text{idf}(t)}{\sqrt{|T_p|} \cdot \text{lexNormCap}}\right) & \text{otherwise} \end{cases}$$
3. **纯相关性合成**：
   - 有有效工具标签的原则：$S_{\text{rel}}(p) = w_{\text{tool}}\cdot\text{tool}(p) + w_{\text{kw}}\cdot\text{kw}(p) + w_{\text{lex}}\cdot\text{lex}(p)$；
   - 无工具标签的原则：$S_{\text{rel}}(p) = w_{\text{kw}}'\cdot\text{kw}(p) + w_{\text{lex}}'\cdot\text{lex}(p)$。
   - 保证当 `currentInstruction` 为纯闲聊（$m_p = 0$ 且 $T_q \cap T_p = \emptyset$）且无工具命中时，$S_{\text{rel}}(p) = 0 < 0.14$，动态原则输出恒为 `0` 条。
4. **短续接保护（直接复用既有 `isShortContinuation`）**：
   - 直接复用 [session-async-principle-selection.ts](../../packages/host-runtime/src/session-async-principle-selection.ts) 中已实现的 `isShortContinuation(currentInstruction)`（含 `CONTINUATION_PHRASES` 与 CJK 2x 长度加权），不再另建第二份短续接词表。
   - 触发条件：本轮所有非 `alwaysOn` 原则的 $S_{\text{rel}}(p) < \text{relevanceThreshold}$，且 `isShortContinuation(currentInstruction) === true`，且 `(input.previousDynamicActivationIds?.length ?? 0) > 0`，且 `(input.consecutiveContinuationDepth ?? 0) < maxContinuationDepth`。
   - 触发动作：取 `previousDynamicActivationIds` 中仍在当前 `candidates` 内的前 `continuationInheritMax`（默认 3）条，依次赋分 `continuationInheritScore - 0.001 * rank`，置 `inheritedContinuation = true`、`nextContinuationDepth = (consecutiveContinuationDepth ?? 0) + 1`。
   - 非触发情况：若有任意原则自然越过 `relevanceThreshold`，置 `nextContinuationDepth = 0`；若达到 `maxContinuationDepth` 或无上一轮动态原则，不继承并返回 `0` 条动态原则、`nextContinuationDepth = 0`。
5. **动态条数上限控制**：
   - 为在 `selectPromptDirectivesByTier` 中将动态原则控制在合理条数（默认最多 5 条，防止宽泛任务注入过多），`scorePrinciplesLexically` 仅保留过阈值的 Top-`maxDynamicItems`（默认 `5`，按分数降序、同分按 `candidates` 原序稳定打破平局）的原始分数，其余过阈值但排在 Top-5 之后的条目分数置为 `0`（由 `selectPromptDirectivesByTier` 以 `'below_relevance_threshold'` 显式记录在 `withheld` 中，保持 `TieredSelectionReceipt` 审计透明）。

### 3.4 配置契约、幂等键与状态边界
1. **单一配置落盘位置（`.pd/config.yaml` → `sessionSelection`）**：
   - 在 `packages/principles-core/src/runtime/config/pd-config-types.ts` 扩展现有 `sessionSelection` 配置节：
     - `backend?: 'decisions' | 'local_llm' | 'local_lexical'`；
     - 当 `backend === 'local_lexical'` 时**无需配置 `model` / `endpoint` / `apiKeyEnv`**，`resolveSessionSelectionFromConfig` 直接返回本地词法打分解析结果，默认 `relevanceThreshold = 0.14`、`passthroughMaxItems = 0`（使 33 条规模下即使未超字符预算也走阈值过滤，而非 passthrough 全量放行）；
     - 新增可选字段 `maxDynamicItems?: number`（正整数，范围 `1..20`，默认 `5`）；
     - 显式选择本地词法后，以该后端的阈值/配额作为本轮最终准入，不让另一个自适应优先级提供者再加入被排除项；调用方明确的必选原则与用户常驻原则优先保留。
     - 保留现有 `enabled`、`alwaysOnPrincipleIds`、`relevanceThreshold`、`passthroughMaxItems`。
   - 同步更新 `pd-config-validate.ts`、`pd-config-effective.ts` 与 `pd-config-redaction.ts`：任何非法 `backend`、不在 `[0, 1]` 的 `relevanceThreshold`、非法 `maxDynamicItems` 均由 `validatePdConfig` 拒绝加载（fail-closed），热路径安全回退为普通 Native 打包并在 `warnings` 中记录原因。
2. **多宿主重入幂等与短续接缓存**：
   - 本地打分函数 `scorePrinciplesLexically` 为无状态纯函数，本身支持同一轮多次安全重入。
   - OpenClaw 沿用现网 `(sessionIdentity, runId)` 去重（允许同一用户轮内多步工具调用根据最新 `recentToolNames` 重新打分）；Codex / WorkBuddy 沿用既有 `turnId`。
   - 有原生轮次标识时，复用可丢弃的 `.state/session-selection-cache.db`，只缓存宿主、会话、轮次及当前/上一轮激活 ID 和深度，最多 128 个会话。重复轮次读取前一快照，不累加。读取锁冲突或缓存缺失按冷启动处理；写入锁冲突不阻塞投递，但可能在可丢弃缓存中留下更早的快照，因宿主未统一提供上一轮可靠标识，当前不能保证下一轮一定识别该旧快照。不逆向扫描事件，不保存原始指令。拿到真实当前指令但无消息 ID 时只允许本轮本地评分，不读取或写入续接缓存。
3. **可观测与审计透明（`ADR-0027`）**：
   - 复用 `ActivePrinciplePromptResult.tieredSelection`（`TieredSelectionReceipt`），新增只读观测字段 `scorerBackend?: 'decisions' | 'local_llm' | 'local_lexical'` 与 `inheritedContinuation?: boolean`，透出至既有事件日志，保持 `PromptSelectionPolicy` 枚举不变。

---

## 4. Alternatives Considered（备选方案对比与否决依据）

| 维度 | 方案 A（采纳）：复用 `sessionSelection` + 零嵌入本地词法打分 | 方案 B（否决，原 v0.3）：新建平行路由器 + 离线权重进化 + 双槽位改造 | 方案 C（否决）：轻量本地/API Embedding 向量召回 |
| --- | --- | --- | --- |
| **热路径延迟与依赖** | 本地纯 TS 计算，P99 `< 5 ms`（`N <= 500`），零额外依赖、零网络 I/O | 同为本地纯 TS，但新增 3 套索引、日志水合与四槽位裁剪，维护面大 4 倍以上 | 本地 ONNX/native addon 破坏跨平台打包与安装体积；API Embedding 增加 100–400 ms 热路径延迟与外部故障点 |
| **架构一致性** | 单一权威路径，直接复用 `selectPromptDirectivesByTier`、`alwaysOnPrincipleIds`、`isShortContinuation` 与 PRI-1150 | 在主干之外再造第三套原则选择管线与第二套配置开关，违反 Clean-Slate 纪律 | 需新增向量索引存储与原则变更同步机制，与现有 `trigger_pattern` 脱节 |
| **统计与因果收益** | 直接锁定已验证的 84% 注入减量与真闲聊静默；通过存量同义词补齐与既有 `decisions`/`local_llm` 后端补齐语义上限 | 实测 12 会话离线寻优 95% CI 跨零、Top-2 反降 2%；Shadow 存在反事实盲区无法判断翻车增减 | 在 33 条原则规模下引入重型基础设施，投入产出比低，且现有 `local_llm`/`decisions` 异步精排已覆盖语义需求 |
| **回归风险** | 零改动三槽位注入、`SIZE GUARD` 与 PRI-1150 核查链，回滚只需设 `enabled: false` | 同步改造四槽位预算裁剪与 PRI-1150 取证边界，极易触发 `checked_missing` 破坏 R5 数据源 | 跨平台 native 编译失败与模型下载阻塞安装（违背零配置安装目标） |

---

## 5. Risks & Mitigations（风险、边界限制与缓解措施）

| 风险项 | 触发场景与影响 | 缓解措施 |
| --- | --- | --- |
| **1. 纯词法词面鸿沟导致偶发漏召回** | 用户口语表达与原则文本及关键词无重合（纯词法基线 Top-2 约 50%） | ① 独立离线脚本为存量 33 条原则补齐 8–12 个口语化同义词；② 增量原则由 PR #3360 诊断 Stage C 产出 `triggerPattern`；③ 高频核心原则可通过控制台钉选进 `alwaysOnPrincipleIds`；④ 对高语义需求用户保留既有 `local_llm`/`decisions` 异步精排后端。 |
| **2. 同义词回填引入高频泛化词导致霸屏** | LLM 产出“代码 / 修改 / 文件 / 检查”等高频词，使单条原则在大多数轮次越阈值 | 回填脚本落库前强制过滤中英文停用词表、过滤原则库内文档频率 `DF > 20%` 或命中历史真闲聊样本的词，并限制单条最多 12 词；写前导出回滚快照 JSON。 |
| **3. 用户过度钉选导致退化回全量注入** | 用户将大量原则设为“每次都提醒”，`alwaysOnPrincipleIds` 膨胀吃满预算 | ① `selectPromptDirectivesByTier` 已有预算上限保护，超限显式上报 `alwaysOnOverflowIds`；② `pd-console` 超过软上限（默认 8 条）时展示固定上下文占用占比提醒；③ 后续可结合 R5 连续 `not_applicable` 提示降级。 |
| **4. 多轮短指令导致旧话题原则粘滞** | 用户切题后连续输入“继续 / 下一步 / ok” | 强制 `maxContinuationDepth = 3` 上限，第 4 轮起清空继承；一旦出现正常命中轮立即重置深度为 `0`。 |
| **5. `principles` 表读取失败或 `trigger_pattern` 格式脏数据** | 老库/异常行导致查询或解析抛错 | `readPromptActivationCandidates` 对 `principles.trigger_pattern` 批量查询 fail-open（记录 warning 并回退 `applicability`）；解析函数对任意字符串无异常返回空集合。 |
| **6. 单槽位前缀宿主缓存命中率权衡** | 动态原则集合逐轮变化可能使无尾部槽位的宿主前缀缓存局部失效 | 本规格优先保证预算守卫与 PRI-1150 零回归；OpenClaw 双槽位 KV Cache 优化拆为独立 SPEC 专项攻关并做实测验证。 |
| **7. 原则库增长超过 500 条后的延迟上升** | 线性遍历词法打分随 `N` 线性增长 | 单条原则极短（<200 字），`N = 500` 时仍可稳定在 `< 5 ms`；在 `TieredSelectionReceipt` 持续观测候选数与耗时，超阈后演进既有 `hierarchical-principle-routing.ts`。 |

---

## 6. Detailed Implementation Plan（分阶段实施计划与文件白名单）

拆分为 **3 个彼此解耦的小型交付**（Core PR 优先落地，离线脚本与控制台 PR 互不阻塞、均可独立回滚）：

### 6.1 PR 1（Core PR）：零嵌入本地词法打分器接入 `sessionSelection` 管线
- **文件白名单（显式操作类型）**：
  - `[Modify]` `packages/principles-core/src/runtime/config/pd-config-types.ts` — 扩展 `sessionSelection.backend` 支持 `'local_lexical'`，新增可选 `maxDynamicItems?: number`。
  - `[Modify]` `packages/principles-core/src/runtime/config/pd-config-validate.ts` — 闭集校验 `'local_lexical'` 与 `maxDynamicItems`（整数 `1..20`），非法值 fail-closed。
  - `[Modify]` `packages/principles-core/src/runtime/config/pd-config-effective.ts` — 解析 `'local_lexical'` 默认值（`relevanceThreshold = 0.14`、`passthroughMaxItems = 0`、`maxDynamicItems = 5`）。
  - `[Modify]` `packages/principles-core/src/runtime/config/pd-config-redaction.ts` — 确保新字段在脱敏视图中透明透出（无密钥字段）。
  - `[Modify]` `packages/principles-core/src/runtime/activation/prompt-activation-reader-contract.ts` — `ActivatedPrinciple` 新增可选 `triggerPattern?: string`；`TieredSelectionReceipt` 新增可选 `scorerBackend?: 'decisions' | 'local_llm' | 'local_lexical'` 与 `inheritedContinuation?: boolean`。
  - `[Create]` `packages/host-runtime/src/local-lexical-principle-scorer.ts` — 实现 `parseTriggerPattern`、`scorePrinciplesLexically`、`DEFAULT_LEXICAL_SCORING_CONFIG`、有界短续接缓存（上限 128 会话，按宿主、会话与原生轮次幂等）及中英文 2-gram / IDF 绝对归一化打分。
  - `[Modify]` `packages/host-runtime/src/session-selection-config.ts` — `resolveSessionSelectionFromConfig` 支持 `backend === 'local_lexical'`（免 `model`/`endpoint`/`apiKeyEnv` 校验），返回 `backend: 'local_lexical'` 与 `maxDynamicItems`。
  - `[Modify]` `packages/host-runtime/src/active-principle-prompt.ts` — ① `readPromptActivationCandidates` 批量读取 `principles.trigger_pattern` 并 fail-open 挂到 `ActivatedPrinciple`；② `sessionSelection` 分支在 `backend === 'local_lexical'` 时调用 `scorePrinciplesLexically` 并喂入 `selectPromptDirectivesByTier`；保持 `additionalContext` 与 `injectedExpectations`/`injectedExpectationsOverflow` 逻辑零变更。
  - `[Modify]` `packages/host-runtime/src/index.ts` — 导出 `scorePrinciplesLexically`、`parseTriggerPattern`，并将宿主传入的 `recentToolNames` 透传至 `buildActivePrinciplePromptContext`。
  - `[Modify]` `packages/openclaw-plugin/src/hooks/prompt.ts` — 将已读取的最近 5 次工具调用名（来自既有 `listRecentToolCallSummariesForSession`）与 `runId` 传入 `sessionSelection` 输入；不改动三槽位拼接、`truncateInjectionToBudget`、`finalizeAdaptiveDelivery` 与 PRI-1150 核查。
  - `[Create]` `packages/host-runtime/tests/local-lexical-principle-scorer.test.ts` — 单元测试与 500 条性能基准测试。
  - `[Modify]` `packages/host-runtime/tests/session-selection-production-wiring.test.ts` — 覆盖 `local_lexical` 端到端集成、`principles` 查表失败 fail-open、关闭态 golden snapshot 字节一致与 `injectedExpectations` 完整性。
  - `[Modify]` `packages/principles-core/src/runtime/config/__tests__/pd-config-validation-edge-cases.test.ts` — 覆盖 `local_lexical` 合法与非法配置闭集校验。
- **Checkpoint 命令**：
  ```powershell
  npx vitest run packages/principles-core/src/runtime/config/__tests__/pd-config-validation-edge-cases.test.ts packages/host-runtime/tests/local-lexical-principle-scorer.test.ts packages/host-runtime/tests/session-selection-production-wiring.test.ts
  npx eslint packages/principles-core/src/runtime/config packages/host-runtime/src/local-lexical-principle-scorer.ts packages/host-runtime/src/session-selection-config.ts packages/host-runtime/src/active-principle-prompt.ts packages/openclaw-plugin/src/hooks/prompt.ts
  npm run verify:merge
  ```

### 6.2 PR 2（独立离线脚本）：存量原则 `trigger_pattern` 同义词一次性幂等回填
- **文件白名单**：
  - `[Create]` `scripts/backfill-principle-trigger-patterns.ts` — 独立 CLI 脚本：
    - 入口参数：`--workspace <dir>`、`--dry-run`（默认开启预览，需显式 `--apply` 写库）、`--rollback <snapshot.json>`、`--max-concurrency <n>`（默认 `2`）、`--df-threshold <ratio>`（默认 `0.20`）。
    - 读取 `state.db` 中当前已激活原则对应的 `principles` 记录，仅筛选 `trigger_pattern` 为空或解析后 `keywords.length < 4` 的条目；
    - 复用工作区既有 LLM 凭证配置生成 8–12 个口语化中英文同义触发词，落库前执行停用词表过滤、语料 `DF > 20%` 过滤与单条最多 12 词截断；
    - 写前将受影响行 `(id, old_trigger_pattern)` 导出至 `.tmp/trigger-pattern-backfill-snapshot-<timestamp>.json`，仅执行 `UPDATE principles SET trigger_pattern = ? WHERE id = ?`（严禁改动原则正文、版本与 `pi_artifacts.content_json`）；单条 LLM 失败记录跳过并打印汇总，重跑幂等。
  - `[Create]` `scripts/__tests__/backfill-principle-trigger-patterns.test.ts` — 使用 mock LLM 验证幂等性、DF/停用词拦截、`pi_artifacts` 零改动及 `--rollback` 还原。
- **Checkpoint 命令**：
  ```powershell
  npx vitest run scripts/__tests__/backfill-principle-trigger-patterns.test.ts
  npx eslint scripts/backfill-principle-trigger-patterns.ts
  npm run verify:merge
  ```

### 6.3 PR 3（轻量控制台 PR）：`pd-console` 原则级常驻钉选开关（复用 `alwaysOnPrincipleIds`）
- **控制面 HTTP API 契约**：
  - 复用 `packages/pd-console/src/server/routes/config.ts` 现有配置路由，新增：
    - `GET /api/config/session-selection/always-on` → `200 { ok: true, data: { alwaysOnPrincipleIds: string[], softLimit: 8 } }`
    - `PUT /api/config/session-selection/always-on/:principleId`（Body: `{ pinned: boolean }`）→ 原子读改写当前工作区 `.pd/config.yaml` 的 `sessionSelection.alwaysOnPrincipleIds`（去重排序，经 `validatePdConfig` 校验后原子落盘），返回 `200 { ok: true, data: { principleId: string, pinned: boolean, alwaysOnPrincipleIds: string[], softLimitExceeded: boolean } }`；参数非法返回 `400`，配置校验失败返回 `422`。
- **文件白名单**：
  - `[Modify]` `packages/pd-console/src/server/config/pd-config-store.ts` — 增加 `setPrincipleAlwaysOnPin(workspaceDir, principleId, pinned)` 原子读写方法（串行化防并发写丢）。
  - `[Modify]` `packages/pd-console/src/server/routes/config.ts` — 注册上述 `GET` / `PUT` 路由。
  - `[Modify]` `packages/pd-console/src/ui/utils/validators/workspace-config.ts` — 新增钉选读写响应校验器。
  - `[Modify]` `packages/pd-console/src/ui/api.ts` — 暴露 `fetchAlwaysOnPins` 与 `setPrincipleAlwaysOnPin`。
  - `[Modify]` `packages/pd-console/src/ui/pages/principles/PrinciplesPage.tsx` — 在原则列表行增加“每次都提醒 / 看情况提醒”开关，顶部在钉选数 `> 8` 时展示固定上下文占用提示。
  - `[Modify]` `packages/pd-console/src/ui/pages/principles/PrincipleDetailPage.tsx` — 在原则详情页同步展示与切换该开关。
  - `[Create]` `packages/pd-console/tests/always-on-pin-route.test.ts` — 验证读写、`validatePdConfig` 校验、并发写串行化与软上限标志。
- **Checkpoint 命令**：
  ```powershell
  npx vitest run packages/pd-console/tests/always-on-pin-route.test.ts
  npx eslint packages/pd-console/src/server/config/pd-config-store.ts packages/pd-console/src/server/routes/config.ts packages/pd-console/src/ui/api.ts packages/pd-console/src/ui/pages/principles/PrinciplesPage.tsx packages/pd-console/src/ui/pages/principles/PrincipleDetailPage.tsx
  npm run verify:merge
  ```

---

## 7. Acceptance Criteria & Verification（验收标准、边界测试与回滚）

### 7.1 PR 1（Core PR）验收标准
1. **数学与边界正确性**：
   - 真闲聊样本集（6 条基线样本 + 合成零命中样本）在 `backend: 'local_lexical'` 下满足所有非 `alwaysOn` 原则 $S_{\text{rel}}(p) < 0.14$ 且动态注入条数 `=== 0`；
   - 短续接样本集（31 条基线样本）复用 `isShortContinuation` 命中率 100%（动态注入条数 `> 0` 且 `<= 3`），连续第 4 轮短续接强制清空继承（`inheritedContinuation === false`、`nextContinuationDepth === 0`）；
   - 无 `trigger_pattern.tools` 的原则自动重归一 `wKw = 0.375, wLex = 0.625`，满命中分值可达 `1.0`；
   - 非法 `triggerPattern` 字符串与 `principles` 表查表失败均 fail-open 回退 `applicability`，不抛异常。
2. **向后兼容与取证完整**：
   - 当 `sessionSelection.enabled === false`（或未配置 `sessionSelection`）时，输出给宿主的 `additionalContext` 字符串与改动前 golden snapshot **100% 字节一致**；
   - 开启 `backend: 'local_lexical'` 时，`injectedExpectations` 与 `injectedExpectationsOverflow` 与最终渲染进 `additionalContext` 的原则集合 100% 一致，OpenClaw 既有 `truncateInjectionToBudget`、`finalizeAdaptiveDelivery` 与 PRI-1150 核查测试全绿。
3. **性能与代码门禁**：
   - `N = 33` 真实规模与 `N = 500` 合成原则库（单条 150 字 + 10 关键词）下，`scorePrinciplesLexically` 单轮耗时 P99 `< 5 ms`，热路径无新增同步 DB 连接或网络 I/O；
   - 改动文件 `eslint` 0 errors（严格遵守 `@typescript-eslint/max-params <= 3`），目标包 `vitest` 与 `npm run verify:merge` 全部通过。

### 7.2 PR 2（离线同义词回填脚本）验收标准
1. `--dry-run` 模式零写库并输出候选词及被 DF/停用词拦截的明细；
2. `--apply` 连续执行 2 次幂等（第 2 次更新行数为 `0`），`pi_artifacts.content_json` 与 `principles` 正文/版本 0 变更；
3. `--rollback <snapshot.json>` 执行后 `principles.trigger_pattern` 100% 恢复至回填前字节值。

### 7.3 PR 3（控制台钉选开关）验收标准
1. 列表页与详情页切换“每次都提醒 / 看情况提醒”正确持久化至 `.pd/config.yaml` 的 `sessionSelection.alwaysOnPrincipleIds`，刷新后状态一致；
2. 钉选数超过 `8` 条时界面显式展示软上限与上下文占用提醒；超预算时热路径通过既有 `alwaysOnOverflowIds` 显式上报不静默丢弃。

### 7.4 确定性回滚方案
- **关闭本地打分**：在 `.pd/config.yaml` 将 `sessionSelection.enabled` 设为 `false`（或切回 `'local_llm'` / `'decisions'`），立即恢复改动前行为；已配置的 `alwaysOnPrincipleIds` 保留在配置中不丢失。
- **撤销存量同义词回填**：运行 `npx tsx scripts/backfill-principle-trigger-patterns.ts --workspace <dir> --rollback <snapshot.json>` 还原 `principles.trigger_pattern`。

---

## 8. Future Work（后续演进与拆出归口）

1. **43% 工具连败高风险刹车机制 → 归口 `SPEC-PD-SYMBOLIC-DECISION-LAYER-001`**：
   - 作为独立于原则相关性过滤的安全干预规则跟进；
   - 直接消费权威 `trajectory` 工具调用记录（不引入 `events_*.jsonl` 逆向水合）；
   - 退出机制以“连续无失败推进轮次/成功工具调用衰减”为主，墙钟超时仅作跨天长静默兜底；术语统一为“最近 15 次工具调用失败率（`failRate15`）”，且若用于排序必须绑定原则级风险属性（避免与原则无关的会话常量空操作）。
2. **OpenClaw `appendContext` 双槽位 KV Cache 分层改造 → 后续另立独立 SPEC**：
   - 前置核验 OpenClaw 对 `appendContext` 是否持久化进多轮 `historyMessages` 以及用户消息尾部指令的 Prompt Injection 隔离边界；
   - 同步规划四槽位 `truncateInjectionToBudget`、`finalizeAdaptiveDelivery`、PRI-1150 跨槽位（`systemPrompt` + `prompt`）核查，以及可量化的 KV Cache 命中率与 TTFT 验收阈值。
3. **基于 R5 判卷的定向 `trigger_pattern` 补词与受控灰度验证**：
   - 后续接入 R5 三态判卷表时须注意：数据源位于 `trajectory.db` 的 `idle_audit_principle_verdicts` 表（非 `state.db`），需显式过滤 `confidence IS NOT NULL` 与 `display_window_truncated = 0`，并通过 `(session_id, evidence_observed_at)` 对齐用户轮次上下文；
   - 优先将“发生硬违背但当轮未被路由命中”的样本转化为**针对该单条原则的 `trigger_pattern` 同义词补丁建议**（定向修词），而非在低样本量上做全局 6 权重搜索；
   - 若未来确需线上对比翻车率变化，须明确区分 Shadow（仅观测省字数与反事实命中覆盖率，严禁宣称翻车变少/变多）与受控 Canary A/B（会话级 Cluster Bootstrap + 自动熔断，可与 `Examiner` 联动）。
4. **超大原则库分层检索（`N > 500`）**：
   - 待真实工作区原则数突破线性打分延迟边界时，直接基于主干既有 [hierarchical-principle-routing.ts](../../packages/host-runtime/src/hierarchical-principle-routing.ts) 扩展，不另建平行的倒排软分桶索引。

---

## Appendix A: 版本修订历史（v0.1 → v0.4）

- **v0.1 → v0.2**：移除嵌入模型方案；确立纯相关性门控（禁止 `gap`/`prio` 独立越阈值）与短续接保护；取消自定义 AST 解析器。
- **v0.2 → v0.3**：提出双槽位拆分、存量同义词回填、R5 判卷门禁与控制台钉选开关。
- **v0.3 → v0.4（本版，5 阶段 EGM 评审收口）**：
  - 纠正代码库核对偏差，放弃新建第三套平行路由器，收敛接入主干已落地的 `sessionSelection` → `selectPromptDirectivesByTier` 管线并复用 `alwaysOnPrincipleIds` 与 `isShortContinuation`；
  - 移出高风险/低收益范围：43% 连败刹车归口 `SPEC-PD-SYMBOLIC-DECISION-LAYER-001`、OpenClaw 双槽位另立独立 SPEC、离线 GroupCV 权重进化/Shadow 赛马与 Tier 2/3 大库分桶转入 Future Work；
  - 补齐 `Problem Statement`、`Goals & Non-Goals`、`Alternatives Considered`、`Risks & Mitigations`、闭式打分公式、无工具原则重归一、`principles-core/src/runtime/config/*` 与 `principles.trigger_pattern` 精确文件白名单及可量化验收标准。
