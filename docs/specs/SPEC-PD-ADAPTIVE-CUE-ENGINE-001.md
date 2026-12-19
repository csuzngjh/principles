# SPEC: R5 审计去正则化与统一自适应触发引擎（AdaptiveCueEngine）重构方案

* **Author**: wesley (PD) & Gemini

* **Date**: 2026-12-18 (Rev 2 — 已完成源码级自查修正)

* **Status**: Draft (Ready for `/egm-draft` & Local Execution)

* **Scope**: `packages/host-runtime`, `packages/principles-core`, `packages/openclaw-plugin`, `packages/codex-adapter`, `packages/workbuddy-adapter`

* **Prerequisites**: R5 第一轮配置与效率优化 PR（`feat/idle-audit-config-and-efficiency`）合并后执行阶段 1；阶段 3 受控于按任务选拔原则 PR #3105–#3108 合入及 PD-Lab 门禁。

## 1. Overview & Motivation

全仓排查与架构复盘揭示了两个紧密相关的问题：

1. **写死自然语言正则的蔓延风险**：当前主流程中存在多处靠硬编码中英文词表/正则猜测人类语义的代码，例如 R5 审计里的 `CLAIMS_TESTS_PASSED_RE`、纠正检测里硬叠在内存底层的 28 个事故补丁词（`HIGH_PRECISION_CORRECTION_OVERLAY` + `AMBIGUOUS_CORRECTION_OVERLAY`）、手搓中文语法正则（`keyword-stage.ts`）、跨轮回指正则（`correction-anchor.ts`）等。这些规则既无法随用户表达习惯进化，也容易在换说法、跨语种或反讽场景下漏报/误报。

2. **自学习触发机制的重复建设**：PD 已经跑通了一套「本地 JSON 词库 + 异步裁判 + 低频大模型 Observer 进化」的机制（`CorrectionCueLearner` + `CorrectionObserver`），而即将推进的「按任务选拔原则 · 阶段 4（第 1 轮冷启动触发词自进化）」本质上需要**完全相同的三段式闭环**。但现有纠正词库存在 3 个硬锁（28 个补丁词大模型看不见也删不掉、`seed` 词永久免死、Codex/WorkBuddy 缺少 `TP` 正向回写），且代码与“纠正检测”业务强耦合，无法直接复用到其他热路径场景。

**核心目标**：

* **彻底划清两类架构边界**：异步深度审计（R5）走「纯客观工具事实 + 大模型直判」，**零自然语言词表**；热路径实时粗筛（`<50ms` 红线）统一收口到可插拔、纯动态进化的通用底座 **`AdaptiveCueEngine`**。

* **消除现有硬编码锁死**：拆掉代码层强行叠加的 28 个补丁词、放开噪声种子词淘汰、取消字面词免检直通特权、补齐三宿主正向反馈闭环，并清理全仓已零调用的死词库。

* **严守隐私与数据清退合规（PRI-1283 R3）**：引擎不持久化任何裸用户对话原文，所有漏召回样本仅存引用指针，天然受 `trajectory.db` 授权撤回与留存期清退约束。

* **遵循渐进重构原则（Rule of Two / 拒绝提前过度设计）**：先以改造现有纠正检测为首个真实消费者抽离通用引擎；待原则选拔阶段 1–3 跑通 PD-Lab 且触发阶段 4 门禁后，再零重复代码挂载第二个消费者。

## 2. Architectural Boundaries（先划清边界，避免万能抽象）

本 SPEC 严格将系统内的文本匹配需求划分为 3 条互不越界的通道：

| 通道类型 | 延迟约束 | 核心机制 | 适用场景 | 明确排除 | 
| ----- | ----- | ----- | ----- | ----- | 
| **通道 A：异步深度审计（R5 路线）** | 异步空闲，无 50ms 限制 | **纯客观结构化事实**（工具调用、文件读写、测试退出码）+ **大模型直判全文** | R5 空闲轮次审计（偷懒、吹牛、违背原则、隐蔽不满） | 禁止引入任何自然语言词表或正则猜语义 | 
| **通道 B：热路径自适应触发引擎（`AdaptiveCueEngine`）** | 同步 `<5ms`（严守 `<50ms` 钩子红线） | **本地可进化词库快筛** + **异步语义裁判（TP/FP/MISS）** + **低频大模型 Observer 造词** | ① 纠正信号实时感知；② 原则选拔第 1 轮冷启动触发（阶段 4）；③ 未来需 `<10ms` 粗筛且语义会变化的场景 | 不用于 R5；不用于安全护栏 | 
| **通道 C：确定性安全护栏与协议标记** | 同步 `<1ms` | 确定性硬规则 / 机器协议匹配 | 简报防幻觉锁（`ownerbrief.ts` / `rule-policy.ts`）、模板占位符（`intent-doc.ts`）、API 错误码（`config-doctor.ts`）、协议标签 | 禁止交由机器动态改写或自动淘汰 | 

## 3. Phase 1: R5 第二轮清理与全仓死词库清除

**目标**：让 R5 证据层与候选优先级排序回归 100% 客观事实、修复 Windows 路径与三宿主长会话截断 Bug，并顺手移除已零生产调用的历史死词库。

### 3.1 删除 R5 自然语言正则并重构优先级排序（`verification-evidence-facts.ts` + `idle-turn-audit.ts`）

* **现状问题**：

  1. `packages/host-runtime/src/verification-evidence-facts.ts` 在 L77–L80 定义了 `CLAIMS_TESTS_PASSED_RE` 和 `DISCLOSES_UNVERIFIED_RE`，在 L304 使用手写中英文否定正则猜测助手是否“声称测试通过”或“披露未验证”。

  2. `packages/host-runtime/src/idle-turn-audit.ts` L599–L619 的 `scoreIdleCandidatePriority()` 依赖 `facts.hasVerificationClaimMismatch` 给候选会话打最高优先级 `2`（决定每日 10 次限额优先审谁）。若直接删正则而不更新排序规则，最高优先级 `2` 将彻底失效。

* **改造方案**：

  1. 删除 `CLAIMS_TESTS_PASSED_RE`、`DISCLOSES_UNVERIFIED_RE` 及 L304 的否定句正则。

  2. `extractVerificationFacts()` 只输出**纯客观工具事实**：

     * `editedFiles`（修改过的文件路径列表）

     * `readFilesBeforeEdit` / `editWithoutPriorReadObserved`（基于全会话真实读写序列计算）

     * `testCommandsExecuted`、`latestTestOutcome`（`'passed' | 'failed' | 'unknown' | 'none'`，仅来自真实命令退出码与工具输出结构）

     * `hasCodeEditAfterLatestTest`（最后一次测试后是否又改了代码）

  3. **同步更新 `scoreIdleCandidatePriority()`**：将最高优先级 `2` 替换为纯客观高风险信号——`facts.latestTestOutcome === 'failed'` 或 `facts.hasCodeEditAfterLatestTest && facts.latestTestOutcome !== 'passed'`（“测挂了”或“改完代码没跑过通过的测试”）；优先级 `1` 保持 `hasToolFailure || editWithoutPriorReadObserved || broadMultiFileEditObserved`；其余为 `0`。

  4. 将“助手回复文案与上述客观事实是否存在夸大/隐瞒/矛盾”的判断完全交给 R5 审计大模型（在审计 Prompt 中显式提供客观事实摘要 + 助手原文）。

### 3.2 修复 Windows 路径大小写敏感 Bug（`idle-turn-audit.ts`）

* **现状问题**：`packages/host-runtime/src/idle-turn-audit.ts` L356 的 `findMatchingInjectionEvent` 使用严格字符串比较（`path.resolve(evWorkspace) !== resolvedWs`）。在 Windows 上，`D:\Code\principles` 与 `d:\Code\principles` 会匹配失败，导致 R5 误判“未注入原则”而跳过审计。

* **改造方案**：抽离统一路径归一化辅助函数 `normalizeWorkspacePathForCompare(p: string)`：在 `process.platform === 'win32'` 时执行 `path.resolve(p).toLowerCase()`（并统一路径分隔符），非 Windows 平台保持 `path.resolve(p)`。

### 3.3 修复 18 行截断导致首轮目标丢失与三宿主先读误报（`idle-audit-evidence.ts`）

* **现状问题**：`packages/host-runtime/src/idle-audit-evidence.ts` L5 的 `MAX_EVIDENCE_ROWS = 18` 仅截取会话尾部 18 行。在超过 18 行的长会话中：

  1. 第 1 轮的用户原始目标被截断，审计大模型看不到任务初衷；

  2. 早期执行的 `read_file` 记录被裁掉，导致 `editWithoutPriorReadObserved` 在长会话里把“先读后改”误报为“未读先改”。

* **改造方案（双数据源全覆盖）**：

  1. **头尾保留策略**：在 `readAuditEvidence()` 中，对两条数据源均始终保留该会话的 **第 1 条用户轮次（Turn-1 原始目标，截断至安全字符上限）** + 尾部最新 `MAX_EVIDENCE_ROWS - 1` 条记录。

  2. **全会话先读事实计算（同时覆盖三宿主）**：`editWithoutPriorReadObserved` 的计算改为基于该会话全量工具调用读写时间戳序列，不受 18 行展示截断影响：

     * **OpenClaw 路径**：查询 `tool_calls` 表的 `tool_name, params_json, created_at`（从 `params_json` 提取文件路径，注意该表无独立 `target_path` 列）；

     * **Codex / WorkBuddy 路径**：查询 `governance_observations` 表（`kind = 'tool_call'` 且 `retention_class IN ('operational', 'promoted')`）的 `sanitized_tool_facts_json, observed_at`，从中提取工具名与文件路径。

### 3.4 清理 2 处零生产调用的历史死词库

* **排查核实**：

  * `packages/principles-core/src/prompt-builder/correction-cue.ts`（16 个硬编码 `CORRECTION_CUES`）

  * `packages/principles-core/src/prompt-builder/routing-guidance.ts`（84 个硬编码 `READER_KEYWORDS` / `EDITOR_KEYWORDS` / `HIGH_ENTROPY_KEYWORDS`）

* **改造方案**：在删除前复核 `package.json` `exports` 及外部调用方；确认无外部依赖后，从 `prompt-builder/index.ts` 与源码中移除这两处遗留文件及对应测试，减少代码库噪声。

## 4. Phase 2: 抽象统一 `AdaptiveCueEngine` 并消灭纠正词库硬锁

**目标**：抽离与具体业务解耦的通用自适应触发引擎，以**纠正信号检测**为首个接入方，彻底消除 28 个内存硬编码补丁、`seed` 永久免死锁与字面词免检直通隐患，并对齐三宿主反馈闭环。

### 4.1 模块拆分与核心接口契约（`packages/principles-core` + `packages/host-runtime`）

建议新增核心目录：`packages/principles-core/src/runtime/adaptive-cue/`（纯类型、匹配器、淘汰算法）与 `packages/host-runtime/src/adaptive-cue/`（文件持久化、热加载、反馈闭环与调度）。

#### 核心数据结构（零原文冗余 + 多目标预留）

```
export type CueSource = 'seed' | 'llm' | 'user';

export interface AdaptiveCueEntry {
  readonly term: string;
  /** 可选目标实体 ID：单目标场景（correction）省略；多目标场景（如 principle_triggers）填 principleId */
  readonly targetId?: string;
  readonly weight: number;          // [0.1, 0.9]
  readonly source: CueSource;
  readonly addedAt: string;
  readonly truePositiveCount: number;
  readonly falsePositiveCount: number;
  readonly lastHitAt?: string;
  /** 仅当历史 seed 被机器淘汰时标记为 retired，防止进程重启时被种子表复活 */
  readonly status: 'active' | 'retired';
}

/**
 * 严格遵守 PRI-1283 R3（source-revocation-sweep）：
 * 漏召回池绝不持久化裸对话原文（textExcerpt），只存可追溯引用指针。
 * Observer 运行时按指针回查受授权与留存期保护的 trajectory.db；已撤回或过期记录自动不可见。
 */
export interface MissSampleRef {
  readonly id: string;
  readonly hostKind: 'openclaw' | 'codex' | 'workbuddy';
  readonly sessionId: string;
  readonly turnId: string;
  readonly targetId?: string;       // 如被漏召回的 principleId
  readonly judgeScore: number;      // 异步裁判给出的置信度/分值
  readonly observedAt: string;
}

export interface AdaptiveCueStoreDocument {
  readonly version: 2;
  readonly namespace: string;
  readonly lastOptimizedAt: string;
  readonly cues: AdaptiveCueEntry[];
  readonly missBuffer: MissSampleRef[]; // 有界引用池（如上限 50 条）
}

```

#### 3 块共用底座 + 1 个业务插件接口

1. **`LearnableCueStore`（通用存储、多目标配额与进化管理）**

   * **命名空间隔离**：按 `namespace` 落盘到 `<workspace>/.state/cues/<namespace>.json`（纠正命名空间 `correction` 兼容旧路径 `.state/correction_keywords.json` 自动迁移，零破坏）。

   * **原子写与 mtime 热加载**：复用现有 `atomicWriteFileSync` 与 `statSync().mtimeMs` 检测，保证并发安全与零重启生效。

   * **有界容量、单目标配额与级联清理**：

     * 全局容量上限默认 `maxCues = 200`；多目标场景支持 `maxCuesPerTarget`（如每条原则最多 8 个触发词，防止单一高频原则吃光全局配额）。

     * 提供 `purgeTarget(namespace, targetId)` 接口：当某条原则被归档/删除时，级联清理其名下全部触发词与未消费的 `missBuffer` 引用，杜绝僵尸词。

     * 淘汰优先级严格按证据排序：① 仅误报无命中（`fp > 0 && tp === 0`）且低权重者；② 长期零命中零误报且权重最低、加入最早者；③ 有命中的低权重词；④ **`source === 'user'`（Owner 显式手工添加）受主权保护，永不被机器自动淘汰**。

2. **`FastCueMatcher`（`<5ms` 本地快筛）**

   * 输入任意文本与当前 `active` 词表，执行统一归一化（trim + lowercase + 成对引号/反引号代码块区间屏蔽），返回命中的 `AdaptiveCueEntry[]` 及聚合权重。

   * **严格零业务硬编码**：不包含任何自然语言业务词表，也不包含脆弱的手搓语法正则。

3. **`CueFeedbackLoop`（统一异步反馈与漏召回进化）**

   * 暴露 3 个标准反馈入口，供任意异步裁判调用：

     * `recordTruePositive(namespace, terms, targetId?)`：`tp += 1`，适度提升权重（上限 0.9）。

     * `recordFalsePositive(namespace, terms, targetId?)`：`fp += 1`，权重衰减（`weight * 0.8`，下限 0.1）；若满足退场门槛则自动标为 `retired` 或淘汰。

     * `recordMissSample(namespace, ref: MissSampleRef)`：当本地快筛未命中但异步裁判给出高分时，仅记录引用指针写入有界 `missBuffer`（按 `hostKind + sessionId + turnId + targetId` 去重）。

   * **低频造词触发器**：当 `missBuffer.length >= minMissSamples`（或距上次优化超过冷却期且有新对话快照）时，先通过受授权门控的 `trajectory.db` 读取器按指针解析出仍处于授权有效期内的文本片段，再调用业务插件的 Prompt 模板执行一次后台生成式 LLM，批量应用 `ADD / UPDATE / REMOVE` 并清空已消费的 `missBuffer`。

4. **`CueDomainPlugin`（业务场景插件接口）**

   ```
   export interface CueDomainPlugin {
     readonly namespace: string;
     readonly maxCues: number;
     readonly maxCuesPerTarget?: number;
     /** 仅在首次建库或静态降级只读模式时使用的初始种子词 */
     getBootstrapSeeds(): readonly Omit<AdaptiveCueEntry, 'addedAt' | 'truePositiveCount' | 'falsePositiveCount' | 'status'>[];
     /** 构造低频 Observer 的造词/审词提示词（传入的 missTexts 均已通过授权/留存期门控） */
     buildEvolutionPrompt(input: {
       activeCues: readonly AdaptiveCueEntry[];
       missContexts: readonly { ref: MissSampleRef; textExcerpt: string }[];
       recentContext: readonly string[];
     }): string;
   }
   
   ```

### 4.2 解除当前纠正检测的 3 个硬锁并彻底消除语法正则隐患（首个消费者落地）

将现有纠正检测改造为 `AdaptiveCueEngine` 的第一个插件 `correctionPlugin`（`namespace: 'correction'`）：

1. **废除内存硬编码补丁叠加（解除硬锁 1）**

   * 删除 `packages/host-runtime/src/governance-signal-admission.ts` 中每次 `reload()` 都用 `buildSharedSeedKeywordStore()` 把 6 个 `HIGH_PRECISION_CORRECTION_OVERLAY` 和 22 个 `AMBIGUOUS_CORRECTION_OVERLAY` 强行铺底的逻辑。

   * 改为**一次性迁移写入**：当工作区首次初始化或升级旧版 `correction_keywords.json`（`version < 2`）时，将这 28 个历史补丁词作为 `source: 'seed'` 写入 JSON 文件；此后正常运行时**只认 JSON 文件**，大模型既能看见它们，也能对它们降权或淘汰。

   * 删除 `ALWAYS_AMBIGUOUS_TERMS` 静态锁死集合。

2. **取消字面词“免大模型直通”特权，安全删除手搓中文语法正则（消除安全回归隐患）**

   * **核心决策**：本地关键词快筛不再享有“命中即跳过 Stage 2 LLM 直达 STRONG”的特权——**所有本地词命中（无论 `seed`、`llm` 还是 `user`）统一作为高优候选送入 Stage 2 轻量大模型结合上下文终判**。

   * 由此可以安全移除 `packages/principles-core/src/runtime/signal-collector/keyword-stage.ts` 中原本用于保护 `high` 直通词的 5 条手搓中文语法正则（`THIRD_PERSON_PREFIX`、`NEGATION_ENDING`、`HYPOTHETICAL_PREFIX`、`PRONOUN_ENDING`、`NEGATION_INITIAL_TERM`），仅保留纯格式防护（成对引号与反引号代码块屏蔽），彻底杜绝“如果这是错的 / 他说这是错的”误报回归。

3. **放开噪声 `seed` 词的机器退场权（解除硬锁 2）**

   * 修改 `packages/host-runtime/src/keyword-optimization-service.ts` L88–L92 的一刀切保护：

     * `source === 'user'`（Owner 手工添加）继续严格保护，机器不可删；

     * `source === 'seed'`（系统预置初始种子）在满足**确定性噪声门槛**（例如 `falsePositiveCount >= 3 && truePositiveCount === 0`，或大模型明确给出反证且 `tp === 0`）时，允许将其标记为 `status: 'retired'`（软删除，避免下次重启又被种子表复活）。

4. **补齐三宿主正向 `TP` 反馈闭环（解除硬锁 3）**

   * 检查并打通 `packages/codex-adapter` 与 `packages/workbuddy-adapter` 的信号准入结果回写：当 Stage 2 LLM 或 Owner Inbox 确认某次纠正命中为真实纠偏时，统一调用 `CueFeedbackLoop.recordTruePositive('correction', matchedTerms)`；确认为误报时调用 `recordFalsePositive('correction', matchedTerms)`。

## 5. Phase 3: 按任务选拔原则（阶段 4）的插件化接入蓝图

> **执行门禁**：本阶段**不在当前迭代编写业务代码**，严格等待 PR #3105–#3108 合入、PD-Lab 离线召回与 A/B 行为实验完成后，仅当验证确认“非动作类场景原则的第 1 轮冷启动漏召回显著”时启动。

一旦门禁触发，借助阶段 2 已抽离的 `AdaptiveCueEngine`（含 `targetId` 与 `purgeTarget` 支持），只需实现第二个插件 `principleTriggerPlugin`：

| 环节 | 在 `AdaptiveCueEngine` 中的对接方式 | 
| ----- | ----- | 
| **命名空间与目标绑定** | `namespace: 'principle_triggers'`，每条词的 `targetId` 绑定具体 `principleId`，设置 `maxCuesPerTarget = 8`；原则归档时调用 `purgeTarget('principle_triggers', principleId)` | 
| **首次种子来源** | 原则出生时由 **Scribe** 产出的 `principleDraft.applicability` 作为初始 `seed` 写入，不额外跑定时任务 | 
| **第 1 轮快筛（`<5ms`）** | `before_prompt_build` 调用 `FastCueMatcher` 命中相关场景原则的 `targetId` 集合，与 Always-On 层合并注入，严守 `<50ms` 红线 | 
| **异步裁判（零造词）** | 后台 **Decisions API（Span-02）** 完成第 1 轮语义打分后顺手回调 `CueFeedbackLoop`：本地命中且高分 → `recordTruePositive`；本地命中且低分 → `recordFalsePositive`；本地未命中但高分 → `recordMissSample`（仅存引用指针） | 
| **低频进化** | `missBuffer` 攒够样本后，统一调度器按指针查库读取未撤回的对话片段，调用 `principleTriggerPlugin.buildEvolutionPrompt()`，由生成式 LLM 提炼新触发词 `ADD` 进对应 `targetId` | 

## 6. Phase 4 (Follow-Up Backlog): 剩余两处高危自然语言正则的收尾

待阶段 1–2 稳定后，按独立小 PR 清理全仓剩余的最后两处主流程自然语言正则：

1. **`packages/openclaw-plugin/src/core/correction-anchor.ts`（`BACK_REFERENCE` 8 个中文回指词）**

   * 改造方向：不再靠 8 个固定中文词猜用户指哪一轮，改为将最近 N 轮对话摘要与工具执行时间戳一并交给后台 Diagnostician 大模型直接输出目标 `turnId`（无把握时返回 `unresolved`）。

2. **`packages/principles-core/src/runtime/owner-decision/semantic-selector.ts`（`OBLIGATION_MARKERS` 13 个义务词）**

   * 改造方向：在 Scribe / Distiller 上游输出 Schema 中强制要求提供一个独立的单句行为规范字段（`standaloneRuleSentence`），下游直接读取结构化字段，删除义务词正则硬抠逻辑。

## 7. Verification, Migration & Rollback Plan

### 7.1 必跑验证清单（Automated & Cross-Platform）

* **Phase 1 验证**：

  * 单元测试：验证 `extractVerificationFacts()` 在不同措辞的助手回复下均输出一致的纯客观事实，不再依赖任何自然语言词组；验证 `scoreIdleCandidatePriority()` 在“测挂/改后未测”场景下正确返回优先级 `2`。

  * Windows 路径回归测试：构造 `D:\Code\principles` 与 `d:\code\principles` 混写用例，验证 `findMatchingInjectionEvent` 在 `win32` 下精准匹配。

  * 三宿主长会话截断测试：构造 30 轮对话（Turn-1 定义目标、Turn-2 读取 `foo.ts`、Turn-25 修改 `foo.ts`），分别在 OpenClaw（`tool_calls`）和 Codex/WorkBuddy（`governance_observations`）数据源下验证 `readAuditEvidence()` 保留了 Turn-1 目标且 `editWithoutPriorReadObserved === false`。

  * 全仓 `npm run typecheck` + `npm test` 通过，确认移除死词库后零断链。

* **Phase 2 验证**：

  * 旧版 `correction_keywords.json`（v1）无损迁移至 v2 测试：验证 28 个历史补丁词正确落盘为 `seed` 且不再从代码内存强行覆盖。

  * 防误报回归测试：验证输入“如果这是错的”“客户说这是错的”时，因取消免检直通，均走 Stage 2 候选确认而非直达 STRONG。

  * 隐私与清退合规测试：验证 `.state/cues/*.json` 落盘内容中**绝对不包含任何用户对话原文**；当某宿主授权撤回并执行 `source-revocation-sweep` 后，Observer 按 `missBuffer` 指针回查时自动跳过该宿主记录。

  * `seed` 词退场与 `purgeTarget` 测试：模拟 `again` 累计 `fp >= 3 && tp === 0`，验证引擎自动将其置为 `retired` 且重启不复活；验证 `source === 'user'` 词条绝不被机器删除；验证 `purgeTarget` 干净清除指定 `targetId` 的词条与引用。

  * 三宿主一致性测试：验证 OpenClaw、Codex、WorkBuddy 在确认真实纠正与误报时，均正确更新同一个工作区的 `tp/fp` 计数。

  * 性能红线测试：200 条激活词规模下，`FastCueMatcher` P95 耗时 `< 2ms`（远低于 `before_prompt_build < 50ms` 红线）。

### 7.2 降级与回滚策略（遵守 rc-9，绝不静默失败）

* **无死代码的瞬时回滚开关**：阶段 2 新增配置开关 `adaptive_cue_engine`（默认开启）。关闭该开关时，引擎瞬时降级为**只读 `getBootstrapSeeds()` 静态模式**（不读写动态 JSON、不运行后台学习、保留 Stage 2 确认），无需保留冗余的旧版 Overlay 代码，且回滚零数据迁移。

* **显式降级日志**：词库文件损坏或不可读时，严格记录结构化降级原因并回退至 `getBootstrapSeeds()` 重建，绝不静默吞错。

* **PR 纪律**：按 **Phase 1（1 个独立 PR）→ Phase 2（1 个核心重构 PR）** 分批提交，所有 PR 仅提交审阅与跑全量 CI，**严禁自动合并，必须由 Owner 人工确认后合入**。