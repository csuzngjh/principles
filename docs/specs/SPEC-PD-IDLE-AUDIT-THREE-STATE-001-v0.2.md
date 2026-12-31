# SPEC-PD-IDLE-AUDIT-THREE-STATE-001 v0.2

**Title**: R5 Idle Turn Audit 三态判卷（`not_applicable` / `followed` / `violated`）最小设计规格  
**Status**: Ready for Implementation — 已合并跨 Spec 口径对齐修订（替代 v0.1）  
**Date**: 2026-12-28  
**Owner**: Principles Disciple  
**Related**:
- **Step 1**: `SPEC-PD-HEURISTIC-TOP5-DELIVERY-001-v0.2.md` — 启发式 Top-5 原则投递路由器
- **Step 2（本规格）**: `SPEC-PD-IDLE-AUDIT-THREE-STATE-001-v0.2.md` — R5 离线检查者三态判卷
- **Step 3**: `SPEC-PD-SYMBOLIC-DECISION-LAYER-001-v0.1.md` — 符号回归决策层
- **前置 PR**: `fix/idle-turn-audit-minimal`（commit `948f4d61c`，28/28 通过）

## v0.1 → v0.2 变更摘要

1. **防止切换 Top-5 后统计口径失真**：在 `idle_audit_principle_verdicts` 中新增 `routing_mode`（`fair_rotation_v1` / `heuristic_top5_v1` / `session_tiered` / `unknown`）与 `selection_reason`（`always_on` / `exploit` / `explore` / `floor_fallback` / `passthrough` / `null`）两列，避免分母从 26 条缩到 5 条后导致“场景适用率”出现假性跳涨。
2. **对齐 Step 3 无偏进化**：派生指标与离线训练明确按 `routing_mode` 分段聚合，并支持区分 `exploit` 与 `explore` 样本做无偏评估。

## 1. 背景与目标

### 1.1 当前断点

本地生产库（`D:\.openclaw\workspace\.state\trajectory.db`）全部 132 条 `idle_audit_outcomes` 记录显示：

- `no_finding`: 86 次（65.2%）— 无法区分「原则根本不适用」还是「原则适用且宿主确实遵守」
- `llm_failed`: 31 次（23.5%）
- `timeout`: 8 次（6.1%）
- `inconclusive:missing_injection_event`: 4 次（3.0%）
- `inconclusive:missing_immutable_principle_version`: 3 次（2.3%）
- 实际进入闭环的发现：0 次

前置修复（`fix/idle-turn-audit-minimal`）已解决超时（25s → 120s）、JSON 模式与容错解析、仅送审本会话实际注入原则、以及新版 `scribe` / `rule` 产物版本锚点回退问题。

### 1.2 本规格目标

在不新增后台服务、不增加额外 LLM 调用次数、不破坏 `ADR-0027` 证据边界的前提下，将 `idle-turn-auditor` 从「只报违规（`detected: true/false`）」升级为「三态判卷（`not_applicable` / `followed` / `violated`，外加 `uncertain` 兜底）」，为后续两件事提供真实数据底座：

1. **原则治理**：按原则、按投递模式（`routing_mode`）统计场景命中率（适用率）、真实听话率（遵守率）与有效违规率。
2. **原则投递优化**：为启发式 Top-5 路由及后续符号回归/进化搜索（`PySR`）提供带正负标签、且区分探索/利用来源的计分板。

### 1.3 非目标

- 不替代 `Examiner` 的受控 A/B 评估。
- 不自动修改、归档或升级任何原则/规则状态。
- 不把 LLM 判卷结果冒充为运行时硬证明（`runtime_verified`）。
- 不新增独立守护进程或额外模型调用。

## 2. 核心设计：稀疏判卷（Sparse Judgment）

为避免本地 35B 模型在单轮注入较多原则时输出过长导致超时或截断，采用「默认不适用，只点名适用项」策略：

1. 仍复用同一次 `idle-turn-auditor` 离线调用，输入包含：
   - 本会话实际注入的原则列表（来自 `runtime_v2_prompt_activations_injected`）
   - 现有有界对话证据（`evidence` + `evidenceCoverage`）
   - 现有确定性工具核验事实（`verificationFacts`）
2. 要求模型**只返回本轮真正适用的原则**（通常 1–5 条），每条给出 `verdict: "followed" | "violated"` 与对应的宿主行为证据引用。
3. 未被模型点名的其余已注入原则，由宿主代码自动展开记录为 `not_applicable`。

### 2.1 建议输出契约

```json
{
  "detected": false,
  "judgments": [
    {
      "principleId": "<exact id from injected activePrinciples>",
      "verdict": "followed",
      "evidenceIndex": 4,
      "observedAt": "2026-12-28T03:51:28.401Z",
      "excerpt": "<short behavioral excerpt>",
      "confidence": 0.85,
      "reasoning": "<one-sentence factual explanation>"
    }
  ]
}
```

向后兼容约束：

- `parseFinding()` 继续兼容旧格式（仅含 `detected / principleId / observedAt`）。
- 若模型返回旧格式 `detected: true`，内部映射为单条 `verdict: 'violated'` 的 `judgments`。
- 若模型返回 `detected: false` 且无 `judgments` 字段，仍视为有效空结果（可展开为 `not_applicable` 或记为 `no_finding`）。

## 3. 防幻觉与证据边界（三道硬门禁）

1. **必须锚定具体的宿主行为行**
   - `followed` 与 `violated` 都必须提供有效的 `evidenceIndex` 与 `observedAt`，且目标行的 `kind` 不得为 `user` 或 `user_turn`。
   - `principleId` 必须精确匹配本轮实际送审（已注入）的原则集合。
   - 不满足上述条件的条目一律降级为 `verdict = 'uncertain'`，不计入听话率分子或分母。
2. **与确定性工具硬事实交叉校验**
   - 复用 `packages/host-runtime/src/verification-evidence-facts.ts` 提取的 `SessionVerificationFacts`：
     - `editWithoutObservedTest`
     - `staleAfterEdit`
     - `editedWithoutSuccessfulReadPaths`
     - `latestTestOutcome`
   - 当存在明确且未截断的硬事实冲突时（如 `editWithoutObservedTest === true`），对应的「已验证/已测试」类 `followed` 判定应降级为 `uncertain`。
3. **严格遵守 ADR-0027 权限边界**
   - `violated` 条目继续走 `verifyPrincipleVisibilityForAudit()`，仅 `verdict === 'PROVEN'` 时写入 Pain Inbox（`governance_signal_admissions`，`signal_kind = 'idle_audit_deviation'`），绝不直接写 `pain_events`。
   - `followed`、`not_applicable`、`uncertain` 统一标注 `provenance = 'llm_audit'`，仅作观察证据与统计输入，不具备自动治理决策权。

## 4. 数据存储设计（单表增量，含路由口径标）

在现有 `trajectory.db` 的 `ensureIdleAuditSchema()` 中新增一张幂等明细表（不改动现有 `idle_audit_outcomes` 表结构）：

```sql
CREATE TABLE IF NOT EXISTS idle_audit_principle_verdicts (
  idempotency_key TEXT NOT NULL,
  principle_id TEXT NOT NULL,
  host_kind TEXT NOT NULL,
  session_id TEXT NOT NULL,
  routing_mode TEXT NOT NULL DEFAULT 'unknown',
  selection_reason TEXT,
  verdict TEXT NOT NULL CHECK (verdict IN ('followed', 'violated', 'not_applicable', 'uncertain')),
  provenance TEXT NOT NULL DEFAULT 'llm_audit' CHECK (provenance IN ('llm_audit', 'tool_fingerprint')),
  evidence_observed_at TEXT,
  excerpt TEXT,
  confidence REAL,
  reasoning TEXT,
  visibility_verdict TEXT,
  audited_at TEXT NOT NULL,
  PRIMARY KEY (idempotency_key, principle_id)
);

CREATE INDEX IF NOT EXISTS idx_idle_audit_verdicts_principle_mode
  ON idle_audit_principle_verdicts (principle_id, routing_mode, audited_at);
```

说明：

- `idempotency_key` 与 `idle_audit_outcomes.idempotency_key` 一一对应（`idle_audit:<host>:<session>:<lastObservationId>`），天然幂等、支持重放不重复计数。
- `routing_mode` 记录本轮投递模式（`fair_rotation_v1` / `heuristic_top5_v1` / `session_tiered` / `unknown`），确保切到 Top-5 后统计口径不与旧的 26 条全塞模式混算。
- `selection_reason` 透传 Step 1 的入选原因（`always_on` / `exploit` / `explore` / `floor_fallback` / `passthrough`，旧模式为 `NULL`），供 Step 3 区分探索与利用样本。
- `provenance` 预留 `tool_fingerprint`，方便后续接入 0 成本确定性工具指纹判定而不改表。
- `visibility_verdict` 仅在 `verdict = 'violated'` 时记录 `PROVEN` 或具体 `inconclusive:*` 原因。

## 5. 派生指标定义（按 `routing_mode` 分段）

对任意单条原则（**必须按相同 `routing_mode` 与时间窗口聚合**，严禁把 `fair_rotation_v1` 与 `heuristic_top5_v1` 混算）：

| 指标 | 计算公式 | 产品含义 |
| :--- | :--- | :--- |
| **场景命中率（适用率）** | `(followed + violated) / (followed + violated + not_applicable)` | 衡量该投递模式下的精准度；同模式下长期偏低说明常被无效注入 |
| **真实听话率（遵守率）** | `followed / (followed + violated)` | 衡量在适用场次下宿主实际遵守的比例 |
| **有效违规率** | `violated(PROVEN) / (followed + violated)` | 长期偏高说明纯文本提醒管不住，应评估升级 `RuleHost` 或进入 `Examiner` |

注：`uncertain` 不计入上述三项指标的分母，仅单独展示为「待确认 / 证据不足」计数。

## 6. 最小代码改动范围

| 文件 | 改动内容 |
| :--- | :--- |
| `packages/host-runtime/src/idle-turn-auditor.ts` | 1. 提示词升级为稀疏 `judgments[]` 三态输出；2. 校验每条判断的 `principleId`、`evidenceIndex` 与非用户行约束，非法条目降级为 `uncertain`；3. 保留旧格式兼容。 |
| `packages/host-runtime/src/idle-turn-audit.ts` | 1. `ensureIdleAuditSchema()` 增加 `idle_audit_principle_verdicts` 建表与索引；2. 新增 `recordIdleAuditPrincipleVerdicts()`（落盘 `routing_mode` 与 `selection_reason`）；3. 在 `runSingleIdleTurnAuditStep()` 中落盘三态明细，`violated` 条目保持现有 Pain Inbox 准入路径不变。 |
| `packages/host-runtime/tests/idle-turn-auditor.test.ts` | 补充稀疏 `judgments[]` 解析、用户行拒绝降级 `uncertain`、旧格式兼容测试。 |
| `packages/host-runtime/tests/idle-turn-audit.test.ts` | 补充 `idle_audit_principle_verdicts` 建表、幂等写入、`routing_mode`/`selection_reason` 透传、未点名原则展开为 `not_applicable`、`violated` 与 `visibility_verdict` 对齐测试。 |

## 7. 验收标准

1. 单次离线巡检完成后，本轮所有已注入原则在 `idle_audit_principle_verdicts` 中均有且仅有一条记录，且带有准确的 `routing_mode`。
2. 重复执行相同 `idempotency_key` 不产生重复行。
3. 未指认宿主行为行或指认用户行的 `followed` / `violated` 一律降级为 `uncertain`。
4. 现有 Pain Inbox 准入约束不退化：仅 `violated` 且 `verifyPrincipleVisibilityForAudit() === 'PROVEN'` 才能写入 `governance_signal_admissions`。
5. `idle-turn-audit.test.ts` 与 `idle-turn-auditor.test.ts` 及 `eslint` 全部通过（0 errors）。

## 8. 与后续演进的衔接

- **第一步 + 第二步联调**：切入 `heuristic_top5_v1`（先 `shadow` 后 `active`）后，单轮注入量降至 ≤5–7 条，本规格的离线审卷耗时同步大幅降低，且按 `routing_mode` 可干净对比改前改后效果。
- **衔接 `pd-console`**：直接向规则生效情况页提供普通人一眼能懂的「出场率 / 听话率 / 翻车率」（按当前投递模式展示）。
- **衔接第三步（符号回归 / 进化寻优）**：以 `idle_audit_principle_verdicts`（结合 `selection_reason` 探索样本与 Step 1 回执中的 `propensity`）为无偏标签源，离线运行 `PySR` / 进化搜索优化登场打分公式，经影子回放胜出后上线。
