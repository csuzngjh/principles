# SPEC-PD-IDLE-AUDIT-THREE-STATE-001 v0.4

**Title**: R5 离线回合审计（Idle Turn Audit）三态判卷（`followed` / `violated` / `not_applicable`，含 `uncertain` 兜底）收敛设计规格<br>
**Status**: Ready for Implementation — 已完成 EGM 全量评审与架构收敛（替代 v0.3）<br>
**Date**: 2026-12-28<br>
**Project**: Principles Disciple<br>
**前置代码依赖**：须在前置 PR `fix/idle-turn-audit-minimal`（commit `948f4d61c`）合入主干后实施（该 PR 提供 120s 默认超时、`json_mode_first`、按会话已注入原则过滤及 `scribe`/`rule` 产物版本回退）。<br>
**Related**:
- **Step 1（待创建）**：`SPEC-PD-HEURISTIC-TOP5-DELIVERY-001` — 启发式 Top-5 原则投递路由器
- **Step 2（本规格）**：[SPEC-PD-IDLE-AUDIT-THREE-STATE-001-v0.4.md](./SPEC-PD-IDLE-AUDIT-THREE-STATE-001-v0.4.md)
- **Step 3（未入仓草案）**：`SPEC-PD-SYMBOLIC-DECISION-LAYER-001-v0.1.md` — 符号回归决策层
- **规范边界**：[PD_BEHAVIOR_DEVIATION_EVENT_AND_RELATIVE_EVALUATION.md](../concepts/PD_BEHAVIOR_DEVIATION_EVENT_AND_RELATIVE_EVALUATION.md)

---

## 1. 背景、目标与术语

### 1.1 当前断点

修复前某真实工作区 `<workspace>/.state/trajectory.db` 快照的 132 条 `idle_audit_outcomes` 记录显示：

- `no_finding`：86 次（65.2%）— 无法区分「原则根本不适用」与「原则适用且宿主遵守」
- `llm_failed`：31 次（23.5%）
- `timeout`：8 次（6.1%）
- `inconclusive:missing_injection_event`：4 次（3.0%）
- `inconclusive:missing_immutable_principle_version`：3 次（2.3%）
- 实际进入 Pain Inbox 闭环的发现：0 次

前置 PR `fix/idle-turn-audit-minimal`（commit `948f4d61c`）已修复超时、JSON 容错解析、送审范围过滤与产物版本回退，但单条违规协议仍将全部非违规结果合并为 `no_finding`。

### 1.2 本规格目标

在不新增后台守护进程、不增加额外 LLM 调用次数、不破坏 `ADR-0027` 证据边界的前提下，将 `idle-turn-auditor` 从单条违规检测升级为原则级判定输出（`followed` / `violated` / `not_applicable` / `uncertain`），并通过既有只读汇总出口提供可观测指标：

1. **原则健康度粗筛**：按 `routing_mode` 与采样层（`candidate_priority`）统计未截断窗口内的 `可见场景命中率`、`观察遵守率`、`有效违规率` 与 `不确定占比`，辅助人类 Owner 识别在统计周期内持续零适用的原则与纯文本提示约束失效的原则。
2. **结构化观测底座**：在 `trajectory.db` 中沉淀零原文、幂等的原则级判定明细，为后续 Top-5 路由对比及演进提供可扩展数据表。

### 1.3 非目标与边界

- **不宣称产出“全局无偏遵守率”**：R5 仅抽检满足 `>= 5` 轮且空闲 `>= 5` 分钟的会话，受每日预算（默认 10 次）与故障优先排程（`scoreIdleCandidatePriority()`）约束，指标属于带采样层标记的观察结果。
- **不单独作为 Step 3（`PySR`）的唯一无偏真值**：`idle-turn-auditor` 产出带有本地基线模型（35B）的漏检与标定误差，且按日预算 10 次分摊至各原则后单原则样本量偏低。
- **不在新明细表持久化对话原文或自由文本理由**：对齐同库 `governance_cue_feedback` 规约，避免引入额外脱敏与撤回清退面。
- **不保留旧单条输出格式兼容分支与运行时双模式开关**：遵循 Clean-Slate 演进纪律（`AGENTS.md §2A`），采用单一路径替换。
- 不替代 `Examiner` 的受控 A/B 评估，不自动修改或归档原则状态，不将 LLM 判定等同于 `runtime_verified`。

### 1.4 术语与关联文档

| 术语 / 组件 | 定义 |
| :--- | :--- |
| **R5（Idle Turn Audit）** | PD 痛点检测升级方案中的第 5 路离线回合审计机制，位于 [`packages/host-runtime/src/idle-turn-audit.ts`](../../packages/host-runtime/src/idle-turn-audit.ts) 与 [`packages/host-runtime/src/idle-turn-auditor.ts`](../../packages/host-runtime/src/idle-turn-auditor.ts)。 |
| **`ADR-0027`** | 约束离线审计发现的权限边界：离线发现仅能作为待审候选进入 Pain Inbox，严禁绕过 Owner 审批直接写入 `pain_events` 或自动变更原则状态。 |
| **Pain Inbox / `governance_signal_admissions` / `pain_events`** | Pain Inbox 是待 Owner 审阅的异常信号收件箱，物理表为 `governance_signal_admissions`；`pain_events` 是经准入确认的正式痛点事件表，R5 严禁直写。 |
| **`verifyPrincipleVisibilityForAudit()`** | 核验某条原则在目标轮次是否真实通过 `runtime_v2_prompt_activations_injected`（JSONL 事件日志）注入、且能解析出不可变 `principleVersion` 与有效激活生命周期的函数；通过返回 `'PROVEN'`，否则返回 `'inconclusive:<reason>'`。 |
| **`readSourceMaterialAuthorization()`** | 核验工作区当前是否仍持有宿主对话素材采集授权的函数；授权撤回后阻断一切基于对话内容的持久化写入。 |
| **`omittedBetweenFirstGoalAndTail === null`** | 表示证据窗因截断无法精确计算首轮目标与尾部展示行之间的省略行数，按保守原则视为已截断。 |
| **`Examiner` / `RuleHost` / `PySR`** | `Examiner` 为受控 A/B 评估器；`RuleHost` 为确定性规则执行宿主；`PySR` 为后续 Step 3 计划使用的符号回归工具。 |

---

## 2. 架构与契约

### 2.1 组件边界与端到端数据流

`idle-turn-audit.ts` 负责编排、元数据装配、可见性校验、同原则归并、原子落盘与读端聚合；`idle-turn-auditor.ts` 仅负责构造 Prompt、调用单次 LLM、校验锚点与返回规范化判定候选，不往返透传调度元数据。

```text
findNextEligibleIdleSession()  [idle-turn-audit.ts]
  └─ 产出 candidate + candidatePriority (0/1/2) + preloadedEvidence + preloadedEvidenceCoverage + preloadedVerificationFacts
        │
        ▼  (共享 helper：每会话仅同步扫描 1 遍 .state/logs/events_*.jsonl)
readSessionInjectionEvents()  [共享注入事件读取 helper]
  └─ 输出 injectedPrincipleIds + routingMode + 原始注入事件列表（供下游可见性校验复用）
        │
        ▼  (仅传 candidate / evidence / verificationFacts / injectedPrinciples)
idle-turn-auditor.ts  (单次离线 LLM 调用，Clean-Slate 单一契约)
  ├─ 输出紧凑 { judgments[] }（无顶层 detected、无 5 条上限、无需抄写 observedAt/excerpt）
  └─ 门禁 1 校验 + 宿主按 evidenceIndex 回填 observedAt（及违规 excerpt）+ 遗漏/截断收口为 uncertain
        │
        ▼
idle-turn-audit.ts  (权威校验与原子落盘层)
  ├─ 仅对 violated 候选调用 verifyPrincipleVisibilityForAudit()（复用已读注入事件，不重复扫盘）
  ├─ 按 PROVEN > inconclusive > uncertain > followed > not_applicable 做同原则最终归并
  ├─ 写前复核 readSourceMaterialAuthorization()（未授权则整笔中止，明细表与 Pain Inbox 均写 0 行）
  └─ 单次 BEGIN IMMEDIATE 事务原子写入：
       1. idle_audit_outcomes (INSERT OR IGNORE；若 changes === 0 则说明并发已处理，跳过后续写入)
       2. idle_audit_principle_verdicts (全部已送审原则，零原文，INSERT OR IGNORE)
       3. governance_signal_admissions (最多 1 条最高优先级 PROVEN 违规，含 excerpt/reasoning)
        │
        ▼  (最小读端闭环)
summarizeIdleTurnAuditEffectiveness()  [idle-turn-audit.ts]
  └─ 按 routing_mode × candidate_priority 输出原则级 4 项聚合指标
```

### 2.2 紧凑全量判定与截断收口规则

1. **输出预算**：`idle-turn-auditor.ts` 的 `maxTokens` 统一设为 `Math.min(profile.maxTokens ?? 2_400, 2_400)`（`profile` 来自 `createSignalClassifierForWorkspace()` 解析的 `SignalClassifierProfile`，以 `profile.maxTokens` 为硬上限）。因去除了非违规项的自由文本 `excerpt`/`reasoning` 与 24 位 `observedAt`，单条判定约 15 tokens，无需 5 条数量上限。
2. **截断复合判定**：定义 `displayWindowTruncatedEffective` 为：
   `coverage === undefined || coverage.displayWindowTruncated === true || coverage.omittedBetweenFirstGoalAndTail === null || coverage.omittedBetweenFirstGoalAndTail > 0 || coverage.firstUserGoal === 'unavailable'`。
   （注：单行超过 `MAX_ENTRY_CHARS = 520` 的行内截断不在本标志内，属已知证据窗局限。）
3. **未输出与截断收口规则**：
   - 模型在 `judgments[]` 中遗漏的任何已送审原则，宿主代码一律记为 `verdict = 'uncertain'`、`reason_code = 'model_omitted'`，**绝不展开为 `not_applicable`**。
   - 当 `displayWindowTruncatedEffective === true` 时：模型输出的 `not_applicable` 与所有遗漏原则统一改写/落盘为 `verdict = 'uncertain'`、`reason_code = 'display_window_truncated'`；仅模型给出了合法锚点的 `followed` / `violated` 保留原判定（但在 §4.2 聚合 `可见场景命中率` 时通过 `WHERE display_window_truncated = 0` 整会话排除）。

### 2.3 输出契约、宿主回填与归并规则

LLM 唯一输出契约（Clean-Slate，无顶层 `detected`，无旧单条格式兼容）：

```json
{
  "judgments": [
    {
      "principleId": "<exact id from injected activePrinciples>",
      "verdict": "followed | violated | not_applicable | uncertain",
      "evidenceIndex": 4,
      "confidence": 0.85,
      "reasoning": "<optional, only when verdict=violated, <=120 chars>"
    }
  ]
}
```

字段与边界处理契约：

1. **合法性校验**：顶层必须为包含数组字段 `judgments` 的 JSON 对象；否则整体返回 `failure: 'invalid_output'`。
2. **非法 `principleId`**：若 `principleId` 不在本轮已送审原则集合内，直接丢弃该条目（不写入明细表，保证表内仅含本轮已送审原则）。
3. **非法 `verdict`**：若 `verdict` 不在 `followed | violated | not_applicable | uncertain` 枚举内，降级为 `uncertain`（`reason_code = 'invalid_verdict'`）。
4. **宿主回填**：`evidenceIndex` 为 0-based 整数索引；宿主直接从 `evidence[evidenceIndex]` 回填 `observedAt`、`runId`、`turnStartedAt`，以及供 Pain Inbox 使用的违规 `excerpt`（硬截断 ≤ 240 字符）；违规 `reasoning` 硬截断 ≤ 200 字符（仅用于 Pain Inbox 载荷，不写入 `idle_audit_principle_verdicts`）。
5. **两阶段去重与归并（解决可见性时序依赖）**：
   - `idle-turn-auditor.ts` 仅做字段校验与门禁 1 降级，对同一 `principleId` 保留全部合法 `violated` 候选（供下游逐条验可见性）以及非 `violated` 最高优先级 1 条。
   - `idle-turn-audit.ts` 完成全部 `violated` 候选的 `verifyPrincipleVisibilityForAudit()` 后，按严格优先级归并每个 `principleId` 保留唯一 1 条：
     `verdict = 'violated' 且 visibility_verdict = 'PROVEN'` > `verdict = 'violated' 且 visibility_verdict LIKE 'inconclusive:%'` > `uncertain` > `followed` > `not_applicable`；
     同优先级按 `confidence DESC (NULLS LAST)`、再按 `evidenceIndex DESC` 取胜。

---

## 3. 证据、权限与事务边界

### 3.1 门禁 1：宿主行为行锚定校验
- `verdict` 为 `followed` 或 `violated` 时，必须提供满足 `Number.isInteger(evidenceIndex) && evidenceIndex >= 0 && evidenceIndex < evidence.length` 的整数索引；
- 目标行 `evidence[evidenceIndex].kind` 不得为 `'user'` 或 `'user_turn'`；
- 若模型额外返回 `runId` 字段，须与 `evidence[evidenceIndex].runId` 一致；
- 不满足上述任一条件的条目降级为 `verdict = 'uncertain'`，对应 `reason_code` 为 `'invalid_anchor'` 或 `'user_row_anchor'`。

### 3.2 门禁 2：确定性工具事实 Prompt 约束
- 复用 [`packages/host-runtime/src/verification-evidence-facts.ts`](../../packages/host-runtime/src/verification-evidence-facts.ts) 提取的 `SessionVerificationFacts`（`editWithoutObservedTest`、`staleAfterEdit`、`editedWithoutSuccessfulReadPaths`、`fileReadRelationComplete`、`latestTestOutcome`）。
- **明确作用域**：`extractVerificationFacts()` 仅统计会话中**最后一次 assistant turn** 的工具事实。Prompt 规则须如实声明该作用域，要求模型在最后一次 assistant turn 存在 `editWithoutObservedTest === true` 或 `staleAfterEdit === true` 时不得对该轮测试类原则输出 `followed`；存在 `fileReadRelationComplete === true && editedWithoutSuccessfulReadPaths.length > 0` 时不得对该轮先读后改类原则输出 `followed`。
- **禁止两类反模式**：① 禁止在代码中用自然语言关键词正则猜测原则类别；② 禁止按工具行 `exitCode !== 0` 一刀切降级 `followed`（工具失败不等于违反原则，见 `AGENTS.md §1`）。

### 3.3 门禁 3：ADR-0027 权限、写前授权与三表原子事务
1. **写前授权复核前置**：在执行任何写盘前调用 `readSourceMaterialAuthorization()`；若状态不为 `'authorized'`，立即中止并仅向 `idle_audit_outcomes` 记录 `authorization_blocked:<reason>`，对 `idle_audit_principle_verdicts` 与 `governance_signal_admissions` 均写 0 行。
2. **失败态 0 行落盘**：当本次审计返回 `timeout`、`llm_failed`、`invalid_output`、`auditor_error`、`no_evidence`、`no_active_principles`、`ledger_unavailable` 时，仅写 `idle_audit_outcomes`，对 `idle_audit_principle_verdicts` 写 0 行。
3. **单事务原子落盘与并发去重**：产出有效判定且通过写前授权后，在**同一个 `BEGIN IMMEDIATE` SQLite 事务**内按序执行：
   - 写入 `idle_audit_outcomes`（`INSERT OR IGNORE`），映射规则：至少 1 条 `verdict = 'violated' 且 visibility_verdict = 'PROVEN'` → `'inbox_candidate'`；无 `PROVEN` 但有 `inconclusive` 违规 → `'inconclusive:<最高优先级违规的reason>'`；全部裁决均为 `uncertain`（含空集）→ `'inconclusive:uncertain_judgments'`；其余（至少有一项明确裁决）→ `'no_finding'`。**若本步 `changes === 0`（并发 worker 已先行落盘），整事务直接返回，避免两表分裂**。
   - 批量 `INSERT OR IGNORE` 写入本轮全部已送审原则的 `idle_audit_principle_verdicts` 行（零原文）。
   - 若存在 `verdict = 'violated' 且 visibility_verdict = 'PROVEN'`，按 `confidence DESC (NULLS LAST), evidenceIndex DESC, principleId ASC` 选出**最多 1 条**写入 `governance_signal_admissions`（`signal_kind = 'idle_audit_deviation'`，`logical_observation_key = idempotencyKey`），绝不直写 `pain_events`。

---

## 4. 存储设计与派生指标

### 4.1 增量表结构（13 列，零原文，单索引）

在 `trajectory.db` 的 `ensureIdleAuditSchema()` 中新增幂等明细表（不改动现有 `idle_audit_outcomes`）：

```sql
CREATE TABLE IF NOT EXISTS idle_audit_principle_verdicts (
  idempotency_key TEXT NOT NULL,
  principle_id TEXT NOT NULL,
  host_kind TEXT NOT NULL,
  session_id TEXT NOT NULL,
  routing_mode TEXT NOT NULL DEFAULT 'unknown',
  candidate_priority INTEGER NOT NULL DEFAULT 0 CHECK (candidate_priority IN (0, 1, 2)),
  display_window_truncated INTEGER NOT NULL DEFAULT 0 CHECK (display_window_truncated IN (0, 1)),
  verdict TEXT NOT NULL CHECK (verdict IN ('followed', 'violated', 'not_applicable', 'uncertain')),
  reason_code TEXT,
  evidence_observed_at TEXT,
  confidence REAL CHECK (confidence IS NULL OR (confidence >= 0.0 AND confidence <= 1.0)),
  visibility_verdict TEXT,
  audited_at TEXT NOT NULL,
  PRIMARY KEY (idempotency_key, principle_id)
);

CREATE INDEX IF NOT EXISTS idx_idle_audit_verdicts_audited_at
  ON idle_audit_principle_verdicts (audited_at);
```

字段口径：
- `idempotency_key`：与 `idle_audit_outcomes.idempotency_key` 一致（`idle_audit:<host>:<session>:<lastObservationId>`）。
- `routing_mode`：会话级确定性聚合自 `runtime_v2_prompt_activations_injected` 的 `data.selectionPolicy`（当前主干 [`prompt-activation-reader-contract.ts`](../../packages/principles-core/src/runtime/activation/prompt-activation-reader-contract.ts) 枚举为 `'fair_rotation_v1' | 'legacy_fifo_prefix_v1'`，开放字符串兼容后续策略）：会话内非空策略一致则取该值；出现多种不同策略固定记 `'mixed'`；无有效策略记 `'unknown'`。
- `candidate_priority`：透传自 `scoreIdleCandidatePriority()`（`0` 常规 / `1` 工具失败或文件异常 / `2` 测试失败或改完未测）。
- `display_window_truncated`：存 §2.2 定义的 `displayWindowTruncatedEffective`（`0` 或 `1`）。
- `reason_code`：仅在 `verdict = 'uncertain'` 时记录有限枚举（`'display_window_truncated'` / `'model_omitted'` / `'invalid_anchor'` / `'user_row_anchor'` / `'invalid_verdict'`），其余为 `NULL`。
- `visibility_verdict`：仅在 `verdict = 'violated'` 时记录 `'PROVEN'` 或 `'inconclusive:<reason>'`，其余为 `NULL`。

### 4.2 派生指标定义（由 `summarizeIdleTurnAuditEffectiveness()` 聚合输出）

所有原则级指标按相同 `routing_mode`、相同时间窗口（`audited_at`）并区分 `candidate_priority`（`priority = 0` 常规层 vs `priority >= 1` 风险优先层）分组聚合；严禁跨 `routing_mode` 混算。除明确注明外，公式中的 `violated` 均指全部已锚定的 `verdict = 'violated'`（含 `PROVEN` 与 `inconclusive`），`uncertain` 不计入前三项分母：

| 指标 | 前置过滤 | 计算公式 | 口径说明 |
| :--- | :--- | :--- | :--- |
| **可见场景命中率** | `display_window_truncated = 0` | `(followed + violated) / (followed + violated + not_applicable)` | 强制过滤未截断会话，防止截断会话中已检出项以 100% 命中率污染分母；仍受审计模型漏检偏差（omission bias）影响。 |
| **观察遵守率** | `display_window_truncated = 0`（可选全量对照） | `followed / (followed + violated)` | 反映已检出适用场次下的观察比例；`priority >= 1` 层偏悲观，`priority = 0` 层更接近日常基线。 |
| **有效违规率** | 无（或同上） | `violated(PROVEN) / (followed + violated)` | 分子限定 `visibility_verdict = 'PROVEN'`；持续偏高说明纯文本提示约束失效，可评估升级 `RuleHost` 或进入 `Examiner`。 |
| **不确定占比** | 无 | `uncertain / total_verdicts` | 质量监控指标，细分 `model_omitted` 与 `display_window_truncated` 占比；持续偏高时优先排查证据窗或模型而非解读前三个指标。 |

> **口径提示**：`观察遵守率` 仅统计未截断会话（`display_window_truncated = 0`），而 `有效违规率` 覆盖全量会话以避免丢弃截断会话中的已证明违规；下游展示层不得将两者视为同一分母的互补项直接相加。

---

## 5. 备选方案对比（Alternatives Considered）

| 决策点 | 本规格采纳方案 | 拒绝的备选方案 | 拒绝理由 |
| :--- | :--- | :--- | :--- |
| **明细表是否存原文** | 零原文（仅存 `reason_code` + 时间戳） | 持久化 `excerpt`/`reasoning` 并接入 `sanitizeString` + TTL + `source-revocation-sweep.ts` | 统计表无需原文；违规复核原文已存于受清退保护的 `governance_signal_admissions`，避免增加第 10 处清退面与泄露风险。 |
| **LLM 输出契约** | 单段紧凑全量 `judgments[]` + 宿主按 `evidenceIndex` 回填 | ① 最多 5 条稀疏输出 + 未点名展开 `not_applicable`；② 两段式 `verdicts` + `details` | ① 超过 5 条适用原则时截顶会把好原则污名化为 `not_applicable`，且让 35B 抄写时间戳易造假降级；② 两段式引入跨段一致性校验负担。 |
| **旧格式兼容与 Gate 0** | Clean-Slate 单一路径替换 + 合入前流程 Gate 0 | 保留旧单条 `detected` 双分支 + 运行时双模式开关 | 违反 `AGENTS.md §2A`；旧格式无法表达 `followed`，在代码内维护双轨 Prompt/Parser 增加漂移与测试成本。 |
| **首版是否做确定性指纹/配额分池** | 仅落地 `llm_audit` 观测与 `candidate_priority` 留痕 | 首版即上前置 `tool_fingerprint` 判卷、弹性配额池与 `in_window` 时间切分 | `extractVerificationFacts()` 仅覆最后一轮、原则账本无 guard 字段，且尚无真实数据证明 `priority = 0` 被饿死；先测再治避免过早优化。 |

---

## 6. 风险、约束、Gate 0 与回退

### 6.1 风险与缓解矩阵

| 风险维度 | 具体风险 | 缓解措施 |
| :--- | :--- | :--- |
| **35B 模型大面积漏答** | 全量送审 25–33 条原则时，模型在 `judgments[]` 中遗漏大量原则导致 `model_omitted` 飙升 | 设置 **Gate 0B** 显式卡控 `model_omitted` 占比；超标时回退并先等待 Step 1 Top-5 缩减送审规模。 |
| **高截断率导致有效样本不足** | `>= 5` 轮会话易超 18 行展示窗，导致 `display_window_truncated = 1` 占比过高 | Gate 0A 同步统计 `displayWindowTruncated = true` 占比；若 > 60% 需评估是否优先做窗口作用域切分（见 §8）。 |
| **长会话多次复审重计** | 长会话每空闲 5 分钟后继续对话会产生新 `idempotency_key`，重叠展示窗被重复计票 | 记为已知统计局限；明细表保留 `session_id` 与 `evidence_observed_at`，后续按需在查询层按会话去重。 |
| **SQLite `wal: false` 写锁竞争** | 三表单事务与宿主实时写库可能偶发 `SQLITE_BUSY` | 依赖 `openSqliteDatabase` 默认 `busy_timeout`；事务失败 fail-closed 记录错误，不部分落盘。 |
| **上线后模型稳定性反弹** | 切换三态提示词后超时或非法 JSON 比例上升 | **回退方式**：直接 `git revert` 本 PR，或通过现有 `idleAudit` 配置暂停离线审计，无需保留双轨开关。 |

### 6.2 Gate 0 基线与漏答门禁

- **Gate 0A（合入前基线门禁，在已合入的 `fix/idle-turn-audit-minimal` 上验收）**：
  1. 真实工作区累计 **≥ 20 次** `idle_audit_outcomes` 记录；
  2. `timeout + llm_failed + invalid_output` 合计占比 **< 15%**；
  3. 同步统计并记录该批样本中 `displayWindowTruncated === true` 的实际占比。
- **Gate 0B（三态提示词试跑与 `model_omitted` 卡控门禁）**：
  1. 启用三态提示词后，在真实工作区（当前全量送审 25–33 条原则场景）连续采样 **≥ 20 次**有效巡检；
  2. 在未截断会话（`display_window_truncated = 0`）中统计 `model_omitted` 占比（`COUNT(reason_code = 'model_omitted') / COUNT(*)`），**须 < 20%**（排除截断窗以防高截断率稀释漏答门禁）；
  3. 若 `model_omitted` 占比持续 ≥ 20%，说明当前全量送审规模超出本地基线模型（35B）注意力容量，不得依赖该批指标做原则淘汰决策，须触发回退或先落地 Step 1（Top-5 路由）将单轮送审量降至 ≤ 7 条后再复测。

---

## 7. 最小代码改动范围与验收标准

### 7.1 代码改动范围（按文件）

#### `packages/host-runtime/src/idle-turn-audit.ts`
- `IdleAuditSessionCandidate` 新增 `candidatePriority?: 0 | 1 | 2`，在 `withPreloadedEvidence()` 中透传 `score.priority`。
- 抽取或复用共享 helper `readSessionInjectionEvents()`（每会话仅扫描 1 遍 `.state/logs/events_*.jsonl`），同时产出 `injectedPrincipleIds`、`routingMode` 与原始事件列表，并作为可选参数传入 `verifyPrincipleVisibilityForAudit()`，消除重复扫盘。
- `ensureIdleAuditSchema()` 新增 `idle_audit_principle_verdicts` 建表与 `idx_idle_audit_verdicts_audited_at` 索引。
- 在 `runSingleIdleTurnAuditStep()` 中：对 `violated` 候选执行 `verifyPrincipleVisibilityForAudit()` → 执行同原则最终归并 → 写前复核 `readSourceMaterialAuthorization()` → 单次 `BEGIN IMMEDIATE` 事务原子写入 `idle_audit_outcomes`、`idle_audit_principle_verdicts` 与最多 1 条 `governance_signal_admissions`。
- 扩展既有 `summarizeIdleTurnAuditEffectiveness()`，新增按 `(routing_mode, candidate_priority)` 分组的原则级 4 项聚合指标（含 `model_omitted` 细分计数）。

#### `packages/host-runtime/src/idle-turn-auditor.ts`
- `IdleAuditLlmFinding` 收敛为仅承载 `{ judgments, failure? }`，不透传调度元数据。
- 提示词与解析切换为 Clean-Slate 单段紧凑 `judgments[]` 契约，删除顶层 `detected` 与旧单条格式兼容；`maxTokens` 设为 `Math.min(profile.maxTokens ?? 2_400, 2_400)`。
- 实现门禁 1 校验（整数越界、非用户行、`runId` 一致性）、宿主按 `evidenceIndex` 回填 `observedAt`/违规 `excerpt`、非法 `principleId` 丢弃、遗漏原则标 `model_omitted` 及截断窗收口为 `display_window_truncated`。
- 门禁 2 仅在 Prompt 侧注明 `SessionVerificationFacts` 仅反映最后一次 assistant turn 的事实约束。

#### `packages/host-runtime/tests/idle-turn-auditor.test.ts` 与 `idle-turn-audit.test.ts`
- 覆盖新契约解析、非法 `principleId` 丢弃、门禁 1 越界/用户行/`runId` 降级、遗漏原则落 `model_omitted`、截断窗落 `display_window_truncated`、不按失败工具行误降级 `followed`。
- 覆盖建表、幂等重放、单事务原子提交与并发 `changes === 0` 跳过、失败态 0 行落盘、写前授权撤销阻断两表写入、同原则可见性后归并、多条 `PROVEN` 仅准入 1 条进 Pain Inbox、`summarizeIdleTurnAuditEffectiveness()` 聚合过滤 `display_window_truncated = 0`。

### 7.2 PR 合入自动化验收标准
1. **完备性与幂等性**：产出有效判定且通过写前授权的巡检完成后，本轮全部已送审原则在 `idle_audit_principle_verdicts` 中均有且仅有一条记录，零原文列；重复执行相同 `idempotency_key` 不产生重复行。
2. **失败态与授权边界**：所有失败态及写前授权撤销场景下，`idle_audit_principle_verdicts` 与 `governance_signal_admissions` 均写 0 行。
3. **原子性与防洪**：三表在单次 `BEGIN IMMEDIATE` 事务提交；单会话最多准入 1 条 `PROVEN` 违规进 `governance_signal_admissions`，且按 `confidence DESC (NULLS LAST), evidenceIndex DESC, principleId ASC` 确定性选出。
4. **截断与遗漏防污染**：`displayWindowTruncatedEffective === true` 时无任何 `not_applicable` 落盘；模型遗漏原则 100% 落 `uncertain (reason_code = 'model_omitted')`。
5. **读端闭环与工程门禁**：`summarizeIdleTurnAuditEffectiveness()` 正确过滤 `display_window_truncated = 0` 计算 `可见场景命中率`；单测、`eslint` 与 `npm run verify:merge` 全部通过（0 errors）。

### 7.3 上线前 Gate 0 门禁
- 满足 §6.2 定义的 **Gate 0A**（合入前基线）与 **Gate 0B**（试跑 `model_omitted < 20%`）。

---

## 8. 后续演进（Follow-up 候选，不进本 SPEC）

1. **`selection_reason` 列与跨轮回溯**：待 Step 1（`heuristic_top5_v1`）落地并在注入事件中新增该字段后，通过 `ALTER TABLE` 增量补齐。
2. **`provenance` 列与前置 `tool_fingerprint` 判卷**：待原则账本支持结构化事实绑定且 `SessionVerificationFacts` 扩展至全会话后单独立项。
3. **弹性配额池与窗口作用域切分（`in_window` / `out_of_window`）**：待上线 1–2 周实测证实 `priority = 0` 被饿死或截断率过高后再引入。
4. **长会话复审去重与并发违规载荷聚合**：视真实运行中长会话复审与多条并发违规频率决定是否立项。

---

## 附录：版本变更索引

- **v0.3 → v0.4（EGM 全量评审收敛）**：
  - 删除明细表自由文本 `excerpt`/`reasoning` 改为零原文 `reason_code`，写前授权复核前移至整笔事务前（§3.3, §4.1）。
  - 切换为 Clean-Slate 单段紧凑 `judgments[]` 契约，删除顶层 `detected`、旧格式兼容与 5 条上限，遗漏项标 `model_omitted`（§2.2, §2.3）。
  - 同原则归并移至 `idle-turn-audit.ts` 可见性校验之后，三表纳入单次 `BEGIN IMMEDIATE` 事务并补齐失败态 0 行与 `outcome` 映射（§2.3, §3.3）。
  - 修正 `可见场景命中率` 强制过滤 `display_window_truncated = 0`，扩展 `summarizeIdleTurnAuditEffectiveness()` 补齐读端闭环（§4.2, §7.1）。
  - 切除 `selection_reason`、`provenance`、`fact_window_truncated`、`verificationFactGuard` 与 4 列复合索引，合并 JSONL 扫描器，统一 `maxTokens` 公式（§2.1, §4.1, §8）。
  - 删除违背 `AGENTS.md §1` 的失败工具行降级规则，明确 `SessionVerificationFacts` 仅覆最后一次 assistant turn（§3.2）。
  - 补齐「备选方案对比」「风险、约束、Gate 0 与回退」（新增 Gate 0B `model_omitted < 20%` 卡控）及术语表，重排阅读流（§1.4, §5, §6）。
