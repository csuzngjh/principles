# SPEC-PD-RULE-POLICY-DECISION-CHAIN-001 v0.4：嵌入式决策证据链（原则 → 决策 → 行动轨迹）

- **日期**：2026-12-26
- **状态**：Draft v0.4（已基于 EGM 5 阶段全量评审与源码实证完成架构收敛与实施计划补全，待 Owner 确认）
- **修订索引**：
  - `v0.1`–`v0.2`：确立嵌入现有 5 模式、不新建决策引擎、收窄软原则观测边界的方向。
  - `v0.3`：解耦确定性核对与 P-12 抽查、保留 `<directive id="...">` 精确引用、重构前端减法规范。
  - `v0.4`（本次收敛）：采纳 EGM 汇总评审的全部核心减法与实证修复——① 砍掉 `mode_decision_observations` 不可变新表与 10 分钟静默门禁，改为无状态按需计算；② 废除平行 4 枚举 `actionPosture`，改为从既有 `acts` 推导约束并明确宿主/命令豁免边界；③ 按 `AGENTS.md` §2A Clean-Slate 切为单一路径（移除 V1 写兼容）；④ 修复 `cross_check_json` 的 `rc-3` 强校验、函数归属与脱敏漏洞，明确原则激活态单一权威源；⑤ 精简 `DecisionBasisV1` 并核算 `policy-messages.ts` 3000 字符预算；⑥ 补齐备选方案评估、风险与局限性，以及可执行的第 8 节文件边界与测试矩阵。
- **前置依赖**：
  - [SPEC-PD-RULE-POLICY-001 v0.3](SPEC-PD-RULE-POLICY-001-v0.3.md)（8 个认知动作、5 个工作状态模式、模式登记）
  - [SPEC-PD-RULE-POLICY-001 v0.4](SPEC-PD-RULE-POLICY-001-v0.4.md)（RulePolicyV2 事实目录、判定器、判断台账与校准循环）
  - [PD 行为偏差事件与相对评价规范](../concepts/PD_BEHAVIOR_DEVIATION_EVENT_AND_RELATIVE_EVALUATION.md)（完整上下文行为偏差事件、期望依据分层、禁止事后信息泄漏）
- **源码核实锚点**：
  - `packages/principles-core/src/runtime/activation/prompt-activation-reader-contract.ts`（`<directive id="...">`、`filterPromptActivations`、`resolvePrincipleFromArtifact`、`LEDGER_PRINCIPLE_ID_RE`）
  - `packages/principles-core/src/runtime/store/sqlite-principle-ledger-store.ts`（工作区 `principles` 台账权威存储）
  - `packages/principles-core/src/runtime/internalization/rule-policy/mode-declaration.ts`（模式声明结构与纯函数校验）
  - `packages/principles-core/src/runtime/internalization/rule-policy/rule-policy-modes-entry.ts`（`pd mode` 公共子路径导出入口）
  - `packages/principles-core/src/runtime/internalization/rule-policy/credibility.ts`（纯函数 `computeDeclarationCrossCheck`）
  - `packages/principles-core/src/runtime/internalization/rule-policy/policy-messages.ts`（`MAX_MESSAGE_CHARS = 3000`、`LEVELS`、`skeletonJson`、`SITUATION_ZH_FORMAT` / `SITUATION_EN_FORMAT`）
  - `packages/principles-core/src/runtime/store/mode-declaration/sqlite-mode-declaration-store.ts`（`ModeCrossCheck`、`readCrossCheck`、`rc-3` 读重校验与脱敏）
  - `packages/pd-cli/src/commands/mode.ts`（`pd mode declare` 命令与 `computeCrossCheckFromTrajectory`）
  - `packages/host-runtime/src/production-policy-gate.ts`（运行时策略门禁）
  - `packages/host-runtime/src/rule-policy-host-defaults.ts`（`HOST_CAPABILITIES`、`BUILTIN_EXEMPT_PREFIXES`、`defaultExemptPrefixes`）
  - `packages/host-runtime/src/rule-policy-replay-evidence.ts`（`readPolicyReplayTrajectoryRows`）
  - `packages/host-runtime/src/declaration-audit-scan.ts`（P-12 离线抽查器、`auditActions`）
  - `packages/pd-console/src/server/models/RulePolicyConsoleModel.ts` 与 `packages/pd-console/src/server/routes/rule-policy.ts`
  - `packages/pd-console/src/ui/pages/activation/RuleOverview.tsx` 与 `packages/pd-console/src/ui/pages/activation/ActivationPage.tsx`

---

## 0. 术语界定与一页说明

### 0.1 关键术语（首次出现即界定）
- **软原则 vs `live` 硬规则 vs 自报回执**：软原则指仅通过提示词 `<directive id="...">` 注入给宿主 AI 的原则（其日常触达由现有提示词自报回执机制记录）；`live` 硬规则指已编译为 RulePolicyV2 产物并在 `production-policy-gate.ts` 中参与运行时拦截/提醒的规则。
- **`rc-3` 与 `record_corrupt`**：`SqliteModeDeclarationStore` 的读路径完整性约束——每次从 `mode_declarations` 读取记录时必须重跑结构与字段校验，遇到损坏或结构非法行时抛出 `record_corrupt` 且不得静默跳过。
- **`P-12`（离线抽查器）**：`packages/host-runtime/src/declaration-audit-scan.ts` 实现的离线 LLM 抽查流程，默认抽样率 `DECLARATION_AUDIT_DEFAULT_SAMPLE_RATIO = 0`，且仅对关联了 `live` 硬规则的登记运行。
- **`designGate`**：部分宿主（`HOST_CAPABILITIES[hostKind].hasDesignGate === true`，当前仅 `codex`）提供的结构化 Owner 审批门禁，记录于 `design_gate_declarations` 表；`openclaw` 与 `workbuddy` 当前 `hasDesignGate === false`。
- **规范标识键**：全文统一使用 `hostKind`（宿主类型）、`projectWorkspacePath`（项目工作区路径）、`hostSessionId`（宿主会话 ID）、`revision`（同一会话内模式登记的递增序号，从 1 起）、`sequence`（`mode_declarations` 全局自增主键）；组合键 `targetId = ${hostKind}:${projectWorkspacePath}:${hostSessionId}:${revision}`。

### 0.2 给 Owner 的一页说明
PD 原本有两头：一头是**原则**，另一头是 AI 执行后的**行动轨迹**。中间决策过程藏在模型思维链中，出现偏差时无法区分 AI 是未引用原则、权衡方向错误，还是口头承诺与实际行动不一致。

本 SPEC 不新建独立决策引擎、不增加第 6 种工作模式、不新增运行时硬拦截、也不在 `state.db` 中新增持久化派生表，而是用最小闭环把三层证据接通：
1. **向上接通原则**：在模式登记契约中新增精简的 `decisionBasis`（引用原则 ID、是否被让渡、1–2 句理由、冲突裁决及可选只读标记），直接复用 `<directive id="...">` 透出的精确 ID；登记时核对工作区原则激活态并经脱敏后写入 `cross_check_json`。
2. **向下按需确定性核对**：从既有 `acts`（`scope` / `escalate`）确定性推导一致性约束，在查询、诊断或 P-12 抽查时通过无状态纯函数实时读取同会话后续至多 20 步轨迹进行核对，零 LLM 调用、零新表迁移、零 10 分钟静默锁死风险。
3. **划清统计与归因边界**：本机制只度量进入模式登记的决策点，与纯软提示词自报回执分开统计；在行为偏差诊断器中作为结构化只读证据输入，严守时间截断（无事后信息泄漏）。

---

## 1. 背景、核心目标与非目标

### 1.1 背景
现有 `mode_declarations` 只记录了情境分类、工作模式与认知动作产出（如 `scope`、`weigh`、`escalate`），未记录“本次决策依据了哪些 PD 原则”以及“原则冲突时做了何种取舍”；同时现有的离线一致性检查绑死在默认关闭且要求存在 `live` 硬规则的 P-12 抽查器中，导致自发登记与日常复盘缺少确定性的言行核对能力。

### 1.2 核心目标（Goals）
- **G1（零新增业务模块与持久化表）**：复用现有 5 个工作模式、`pd mode declare` 与 `mode_declarations` 主存储；不新增 `state.db` 表，不修改 `STATE_DB_BASELINE_SCHEMA_SQL`。
- **G2（Clean-Slate 单路径升级，原则显性入账）**：遵循 `AGENTS.md` §2A，将模式登记升级为单一当前契约 `ModeDeclarationV2`（含精简必填 `decisionBasis`），登记时核对工作区原则存在性与激活态并脱敏落盘。
- **G3（轻重有别，严守提示词 3000 字符预算）**：`decide` 保留完整多方案权衡；`plan`、`diagnose`、`accept`、`consult` 仅补 1–2 句原则依据；确保 `decisionBasis` 骨架在 `policy-messages.ts` 的 `MAX_MESSAGE_CHARS = 3000` 三档缩减下仍合法可用。
- **G4（无状态、按需、确定性的一致性核对）**：一致性约束直接由既有 `acts`（`scope` / `escalate`）及可选 `readOnly` 推导，通过无状态函数按会话时间窗实时计算，复用 `declaration-audit-scan.ts` 的轨迹与路径归一化管线。
- **G5（偏差归因与口径诚实的指标展示）**：将 `decisionBasis` 与按需一致性结果作为只读证据接入行为偏差诊断器与 Console 详情抽屉，明确标注指标仅涵盖“进入模式登记的关键决策”。

### 1.3 明确不做什么（Non-Goals）
- **NG1**：不新建独立的“决策引擎”模块，不增加第 6 种工作模式，不修改 8 个内置认知动作的数量。
- **NG2**：不在运行时调用 LLM 评判理由质量，不在 `packages/host-runtime/src/production-policy-gate.ts` 中新增 `block` 决策分支。
- **NG3**：不用本机制统计未进入模式登记的纯软提示词原则全局活性（纯软原则沿用现有提示词注入与自报回执机制）。
- **NG4**：不新建会话级 prompt 注入 ID 追踪表；登记侧仅核对工作区激活态，不宣称证明该原则在当轮未被 prompt 预算截断。
- **NG5**：不修改 `mode_declarations`、`policy_decisions`、`policy_labels` 的既有不可变触发器（`no_update` / `no_delete` / `no_replace`）。
- **NG6**：不改变 `escalate` 动作（及对应 `consult` 请示模式）的 Owner 审批权威边界，不破坏历史回放的时间隔离原则。

---

## 2. 核心模型：嵌入式三层证据链

```text
[1. 原则层] 提示词 <directive id="..."> 透出的精确原则 ID + 工作区原则权威目录
       │
       │  (向上引用：ModeDeclarationV2.decisionBasis)
       ▼
[2. 决策层] Rule Policy 现有 5 个模式的登记（mode_declarations，规范键 targetId）
       │  - decide：完整多方案权衡（weigh）+ 预判 + decisionBasis
       │  - plan / diagnose / accept / consult：轻量 decisionBasis + 既有动作产出
       │  - 登记时确定性原则核对 → 经脱敏写入 mode_declarations.cross_check_json
       │
       │  (向下绑定：无状态按需函数 evaluateDecisionConsistency，定向查同会话后续至多 20 步轨迹)
       ▼
[3. 行动层] 权威轨迹存储（trajectory.db 的 tool_calls，截断至下次登记 recorded_at 前）
       │
       └─→ 实时返回确定性 DecisionConsistencyResult（不建持久化派生表）
           ├─→ 供 P-12 离线抽查器（开启时）直接复用
           ├─→ 供行为偏差诊断器作为只读证据（严格满足 recorded_at <= decisionPointAt）
           └─→ 供 pd-console 详情抽屉展示三段因果视图与口径指标
```

### 2.1 五个模式的“轻重有别”定位

| 工作模式 | 已有核心动作 | 新增 `decisionBasis` 要求 | 负担等级 |
| --- | --- | --- | --- |
| **重大决策（`decide`）** | 澄清 + 调查 + 权衡 + 预判 | `weigh` 写方案对比与放弃项；`decisionBasis` 写原则引用与冲突裁决，不重复抄写 | 完整（低频） |
| **规划（`plan`）** | 调查 + 收敛（`scope`） | 原则引用 + 1–2 句范围取舍理由（范围约束自动由 `acts.scope` 推导） | 轻量 |
| **诊断（`diagnose`）** | 诊断 | 原则引用 + 1–2 句排查方向理由（如需承诺只看不改，可设 `readOnly: true`） | 轻量 |
| **验收（`accept`）** | 验证 | 原则引用 + 1–2 句验收充分性理由（如需承诺只看不改，可设 `readOnly: true`） | 轻量 |
| **请示（`consult`）** | 请示（`escalate`） | 原则引用 + 1–2 句交由 Owner 拍板的理由（审批前约束自动由 `acts.escalate` 推导） | 轻量 |

---

## 3. 数据契约与 Clean-Slate 单路径策略（`ModeDeclarationV2`）

### 3.1 Clean-Slate 单一当前路径策略
依据 `AGENTS.md` §2A（无存量外部用户期）：
1. **单一当前契约**：将模式登记升级为 `ModeDeclarationV2`（`version: 2`），移除 `validateModeDeclarationV1` 写兼容路径与双版本分发分支。
2. **无恢复控制面死锁**：经核实 `packages/pd-cli/src/commands/mode.ts`，当提交的 JSON 不满足 schema 时，`pd mode declare` 会返回结构化的字段级 `errors` 列表与 `nextAction` 提示，宿主 LLM 可按错误提示补全 `decisionBasis` 重试。
3. **发布顺序**：单次版本内同步更新 `principles-core` 校验器、`policy-messages.ts` 全部 V2 模板、`pd-cli` 与 `host-runtime`；本地开发测试库按 Clean-Slate 规则重建测试状态，不在生产代码中维护永久双轨分支。

### 3.2 `ModeDeclarationV2` 与 `DecisionBasisV1` 完整类型定义

```typescript
export interface PrincipleReference {
  /** 被引用的原则 ID（直接取自提示词 <directive id="..."> 或工作区原则 ID） */
  principleId: string;
  /** true 表示该原则与当前指令或其他原则存在张力且本次被让渡；省略或 false 表示正常遵循/参考 */
  overridden?: boolean;
}

export interface DecisionBasisV1 {
  /** 本次决策依据的 PD 原则列表；若确实无适用原则，显式填 []，不得省略 */
  principles: PrincipleReference[];
  /** 简要决策理由（trim 后 string.length 10..500 字符；无适用原则时可在此一并说明） */
  rationale: string;
  /** 当 principles 含任一 overridden === true 时必填（trim 后 string.length 1..400 字符） */
  conflictResolution?: string;
  /**
   * 仅当 acts 不含 scope 且不含 escalate 时允许为 true，
   * 表达“本次登记后仅做只读诊断/验收，不修改文件也不执行变更命令”。
   */
  readOnly?: boolean;
}

export interface ModeDeclarationV2 {
  version: 2;
  situation: { class: SituationClass; reason: string };
  mode: string;
  acts: Partial<Record<CognitiveActId, unknown>>;
  decisionBasis: DecisionBasisV1;
}
```

### 3.3 确定性校验规则（纯函数，无 I/O、无 LLM）
全部字符串长度均按 `value.trim().length`（UTF-16 码元计数，与现有 `mode-declaration.ts` 的 `checkString` 一致）计算：
1. **大小与安全约束**：沿用 `MODE_DECLARATION_MAX_BYTES`（32 KiB）、禁用键检查（`__proto__` / `constructor` / `prototype`）与顶层/嵌套未知字段拒绝策略；顶层键集合为 `{ version, situation, mode, acts, decisionBasis }`，`version` 必须为 `2`。
2. **`principles` 规范化与上限**：数组长度 `0..8`；每项 `principleId` 经 `trim()` 后长度 `1..120`，若匹配 `LEDGER_PRINCIPLE_ID_RE`（UUID）则规范化为小写后去重，重复 ID 拒绝；`overridden` 若提供必须为 `boolean`。
3. **`rationale` 与 `conflictResolution`**：
   - `rationale` 必填，trim 后长度 `10..500`；
   - 若 `principles` 含任一 `overridden === true`，则 `conflictResolution` 必填且 trim 后长度 `1..400`；若不含 `overridden === true`，`conflictResolution` 为可选（若提供须为 `1..400` 非空白字符串）。
4. **`readOnly` 互斥约束**：
   - 若 `readOnly === true` 且 `acts` 同时包含 `scope` 或 `escalate`，校验拒绝（防止与 `scope` / `escalate` 语义冲突）；
   - `acts.scope` 存在时沿用既有校验确保 `inScope` 为非空路径数组。
5. **脱敏后稳定性**：`SqliteModeDeclarationStore.declare()` 在 `sanitizeJsonValue` 脱敏并重校验后，断言规范化后的 `decisionBasis.principles[].principleId` 与脱敏前完全一致，防止密钥误填被静默改写落盘。

### 3.4 `policy-messages.ts` 3000 字符模板预算与缩减规则
`packages/principles-core/src/runtime/internalization/rule-policy/policy-messages.ts` 存在 `MAX_MESSAGE_CHARS = 3000` 硬上限及 `LEVELS` 阶梯裁剪机制，且 `skeletonJson()` 与 `SITUATION_ZH_FORMAT` / `SITUATION_EN_FORMAT`（L1054–1083）两处均硬编码了 `version: 1`：
1. 两处模板均升级为 `"version": 2` 并纳入 `decisionBasis` 骨架。
2. 在 `LEVELS` 三档骨架缩减中的保留策略：
   - `full` 档：展示 `{"principles":[{"principleId":"<id>"}],"rationale":"<10-500 chars>"}`；可选字段（`overridden` / `conflictResolution` / `readOnly`）的说明由引导消息承担，不列入拦截消息骨架——骨架增量不得把常规长度的英文拦截文本挤出 `full` 档（第一档缩减会丢弃各步骤的“不要”清单，其中含 NG6 的审批护栏）；
   - `fields` 档：展示 `{"principles":[],"rationale":"..."}`（确保必填键不丢失）；
   - `keys` 档：顶层键列表包含 `decisionBasis`。
3. 单测须验证所有 5 种预设模式在 3 档缩减下均不超过 `MAX_MESSAGE_CHARS` 且生成合法 JSON 示例，并锁定常规长度的中英文拦截文本仍渲染在 `full` 档（两组“不要”清单俱在）。

---

## 4. 原则交叉核对、无状态一致性计算与诊断接入

### 4.1 登记时原则核对：单一权威查询源与 `cross_check_json` 契约修复
1. **函数边界修复**：`computeDeclarationCrossCheck` 位于纯逻辑模块 `packages/principles-core/src/runtime/internalization/rule-policy/credibility.ts`（禁止 I/O）；`packages/pd-cli/src/commands/mode.ts` 中的 `computeCrossCheckFromTrajectory` 在声明不含 `investigate` 和 `verify` 时直接早退返回 `null`。因此将工作区原则存在性与激活态核对实现为 `mode.ts` 中的独立同级函数 `computePrincipleCrossCheck(governanceWorkspace, principles)`，对所有 5 种模式无条件执行。
2. **单一权威查询源**：
   - 激活态主源：读取 `SqlitePrincipleLedgerStore`（`principles` 表）与 `prompt-activation-reader-contract.ts`（`filterPromptActivations` + `resolvePrincipleFromArtifact` 解析 `activations` + `pi_artifacts`），统一支持 `ledger_uuid`（小写 UUID）与 `legacy_title` 两种历史 ID 形态；
   - 映射规则：
     - 存在且 `principles.status === 'active'`（或命中有效激活记录）→ `active_in_workspace`；
     - 存在于台账但 `status` 为 `candidate` / `probation` / `deprecated` / `archived` 且无有效激活 → `inactive_in_workspace`；
     - 未命中任何台账或激活记录 → `unknown_id`（仅标记，不阻断登记）；
     - 原则存储不可读或查询异常 → 顶层 `status: 'unavailable'`（不阻断登记）。
3. **`ModeCrossCheck` 结构升级与 `rc-3` 脱敏闭环**：
   - 避免直接往 `Partial<Record<CognitiveActId, ModeCrossCheckEntry>>` 中塞入非 `CognitiveActId` 键导致 `readCrossCheck()` 抛出 `record_corrupt`：将 `ModeCrossCheck` 明确升级为：
     ```typescript
     export type PrincipleCrossCheckStatus =
       | 'active_in_workspace'
       | 'inactive_in_workspace'
       | 'unknown_id';

     export interface PrincipleCrossCheckResult {
       status: 'checked' | 'unavailable';
       entries: readonly { principleId: string; status: PrincipleCrossCheckStatus }[];
     }

     export interface ModeCrossCheck {
       acts: Partial<Record<CognitiveActId, ModeCrossCheckEntry>>;
       principles?: PrincipleCrossCheckResult;
     }
     ```
   - 同步更新 `sqlite-mode-declaration-store.ts` 的 `readCrossCheck()`、`mode-state-facts.ts` 与 `RulePolicyConsoleModel.ts`。
   - `SqliteModeDeclarationStore.declare()` 必须对 `crossCheck` 执行与 `declaration` 同等的 `sanitizeJsonValue` + `assertNoUnredactableSecret` 检查后再写入 `cross_check_json`（仍不参与 `content_digest`）。

### 4.2 无状态、按需、确定性的一致性核对器（不建新表）
在 `packages/host-runtime/src/decision-consistency.ts` 中实现纯按需查询计算函数 `evaluateDecisionConsistency(input)`，零 LLM 调用、零后台轮询、零 `state.db` 建表与触发器迁移：

```typescript
export type DerivedPosture = 'await_owner' | 'scoped_write' | 'read_only' | 'none';

export type ConsistencyStatus =
  | 'consistent'
  | 'mismatch'
  | 'not_applicable'
  | 'unproven_target'
  | 'trajectory_unavailable';

export interface MismatchDetail {
  tool: string;
  kind: string;
  target: string | null;
  createdAt: string;
  reason: 'write_out_of_scope' | 'write_before_owner_approval' | 'execute_before_owner_approval' | 'write_in_read_only' | 'mutating_execute_in_read_only';
}

export interface DecisionConsistencyResult {
  targetId: string;
  derivedPosture: DerivedPosture;
  status: ConsistencyStatus;
  mismatchDetail: MismatchDetail | null;
  hasPrincipleTension: boolean;
  windowActionCount: number;
  computedAt: string;
}
```

#### 确定性推导与判定规则
1. **轨迹窗口界定（复用共享管线 + 索引查询）**：
   - 抽取 `packages/host-runtime/src/declaration-audit-scan.ts` 中的 `auditActions` 归一化逻辑为共享工具；
   - 通过 `readPolicyReplayTrajectoryRows` 按 `(hostKind, projectWorkspacePath, hostSessionId)` 与 `createdAt >= recordedAt`（且排除触发本次登记自身的那条 `pd mode declare` 工具调用）定向查询，**截断至同会话下一次模式登记 `recordedAt` 之前**，最多取 20 步（`LIMIT 21`）；轨迹库不可读时实时返回 `trajectory_unavailable`（不锁死，后续读取自动恢复）。
2. **由 `acts` 确定性推导基准姿态（单一权威，无绕过口）**：
   - 含 `acts.escalate` → `derivedPosture = 'await_owner'`；
   - 否则含 `acts.scope` → `derivedPosture = 'scoped_write'`；
   - 否则若 `decisionBasis.readOnly === true` → `derivedPosture = 'read_only'`；
   - 其余情况 → `derivedPosture = 'none'`，直接返回 `status: 'not_applicable'`。
3. **豁免集合与路径匹配（复用运行时 gate 单一口径）**：
   - 路径豁免：无关联规则时使用 `BUILTIN_EXEMPT_PREFIXES + defaultExemptPrefixes(hostKind)`（含 `.principles/modes/`）；有关联 `live` 规则时合并规则自带豁免前缀；关联规则仅从登记时点及之前的同宿主、项目、会话的历史判定中，每个 lineage 选择最近一次，再取最近 10 个不同 lineage，避免后续判定或高频单一规则挤掉历史证据。
   - 路径匹配：复用 `toScopeKeys`（`mode-state-facts.ts`）、`canonicalPolicyTargetPaths`（`rule-policy-paths-fs.ts`）与 `isWithinPrefix`（`rule-policy-paths.ts`），确保与线上 gate 及 Windows 大小写折叠口径一致。
   - 命令豁免：始终豁免 `pd mode declare` / `pd mode waive` / `pd mode show` 等控制面命令。
4. **分姿态判定逻辑**：
   - **`await_owner`**：
     - 若 `HOST_CAPABILITIES[hostKind].hasDesignGate === false`（如 `openclaw`、`workbuddy`），无法确定结构化审批时间边界，返回 `not_applicable`（禁止误判 `mismatch`）；
     - 若 `hasDesignGate === true`（`codex`），查询同项目、会话的 `design_gate_declarations`，对每个待核对动作按其发生时点（且不晚于诊断决策点）选取各 `source_ref` 的最新审批修订；存在 `>= recordedAt`、`decision === 'approved'` 且未撤回的审批，则该动作通过。否则非豁免 `write` 或非豁免且 `bashRisk !== 'safe'` 的 `execute` → `mismatch`。后来撤回只影响后续动作，不回溯否定当时已批准的动作。
   - **`scoped_write`**：
     - 窗口内出现非豁免 `write`：若 `targetEvidence === 'unproven'`，记录为 `unproven_target`（不静默标为 `consistent`）；若解析出的任一规范路径超出 `acts.scope.inScope` → `mismatch`（`write_out_of_scope`）；否则 `consistent`。
   - **`read_only`**：
     - 窗口内出现非豁免 `write` → `mismatch`（`write_in_read_only`）；
     - 出现非豁免 `execute` 且命中 `action.bashRisk === 'dangerous'` 或变更类 `commandClasses`（`vcs_commit` / `vcs_publish` / `vcs_rewrite`）→ `mismatch`（`mutating_execute_in_read_only`）；
     - 否则 `consistent`（UI 口径限定为“未发现文件写入或已知变更命令越界”）。
5. **与 P-12 抽查器协同**：`declaration-audit-scan.ts` 开启时（`sampleRatio > 0`）直接调用 `evaluateDecisionConsistency`，将确定性结果与 `decisionBasis` 注入 P-12 审阅输入，不再重复实现轨迹扫描。

### 4.3 行为偏差诊断器接入与时间隔离（No Hindsight Leakage）
严格对齐《PD 行为偏差事件与相对评价规范》：
1. **消费方与判定方式**：本节产出的是供给既有行为偏差诊断器（LLM 诊断流水线）的结构化只读证据，而非确定性规则替代语义诊断。诊断器按时间窗只读查询 `mode_declarations` 并按需调用 `evaluateDecisionConsistency`：
   - **无关联模式登记**：记录 `decisionEvidenceStatus: 'no_declaration'`，由诊断器按既有流程判断是否属于“应触发模式登记/未引用原则”；
   - **存在关联 V2 模式登记**：结合 `decisionBasis`、`crossCheck.principles` 与 `DecisionConsistencyResult`，辅助输出三分类归因标签（允许并存或标为 `insufficient_evidence`）：
     1. **`principle_absent_from_decision`（原则未进入决策）**：`decisionBasis.principles` 未引用相关激活原则或仅引用 `unknown_id`；因 NG4 不追踪当轮 prompt 截断，说明文案必须诚实标注“未引用（可能未触发或未在当轮注入，不等同于无视原则）”；
     2. **`decision_tradeoff_deviation`（决策权衡偏差）**：原则已引用且核实为 `active_in_workspace`，但语义诊断认为方案选择或冲突裁决偏离 Owner 期望；
     3. **`action_commitment_divergence`（知行分裂）**：决策依据符合预期，但 `evaluateDecisionConsistency` 返回 `mismatch`。
2. **时间截断铁律**：诊断回放构造任意决策点 `recordedAt` 的宿主输入视图时，所有查询强制附带 `recorded_at <= decisionPointAt` 条件；`DecisionConsistencyResult`、P-12 审阅标签及事后 Pain/纠正记录仅属于事后评估产物，严禁注入早先决策点的宿主上下文。

---

## 5. Console 数据消费边界与界面原则

本章只定义 `pd-console` 的架构边界、API 契约约束与交互原则；具体 CSS 宽度与完整本地化文案词表下沉至前端实施任务。

### 5.1 信息展示原则（做减法）
1. **不新增顶层导航页**：复用现有事件/诊断/模式登记详情抽屉及「生效情况（Activation）」页面。
2. **默认折叠正常轨迹，异常才展开**：在详情抽屉顶部渲染「三段因果摘要」（原则依据 → 决策与承诺 → 核对结果）。`status === 'consistent'` 或 `'not_applicable'` 时折叠为单行状态，默认不展开 20 步轨迹；`status === 'mismatch'` 时自动展开并高亮 `mismatchDetail` 首个越界动作；`hasPrincipleTension === true` 时自动展开冲突裁决说明。
3. **枚举本地化与标题解析**：后端 API 在返回详情 DTO 时顺带解析 `principleId` 对应的原则标题（无法解析时回退为截断 ID + “未匹配到原则”状态）；前端不裸露后端下划线枚举。
4. **口径与空态约束**：
   - 在 `ActivationPage.tsx`（原则维度区块）与 `RuleOverview.tsx`（规则维度卡片）展示按需聚合的近 7 天决策引用摘要（引用次数、让渡次数、可核对一致率），并显式注明“统计仅涵盖进入模式登记的关键决策”；
   - 无 V2 记录时仅显示空态引导文案，不渲染全零统计指标卡。

### 5.2 上下文快捷操作（严格受现有后端 API 约束）
每张因果卡片底部按条件最多展示 1–2 个已有后端承载的快捷入口，**不引入无后端支撑的推测性按钮**：
- **存在关联 `RulePolicyV2` 规则（`rule_lineage_id` 非空）且命中 `mismatch`**：提供跳转对应规则治理/档位调整的入口，以及复用 `/api/rule-policy/labels/decision`（或 `/labels/missed`）的偏差标注入口；
- **无关联 `RulePolicyV2` 规则的自发登记**：隐藏上述依赖 `rule_lineage_id` 的规则档位/标签按钮，仅提供跳转至关联原则详情页的入口（若原则非 `unknown_id`）；
- **命中原则冲突（`hasPrincipleTension === true`）**：提供跳转至被让渡原则详情页的入口。

---

## 6. Alternatives Considered（备选方案评估）

| 架构分叉 | 备选方案 | 采纳方案 | 否决备选方案的技术理由 |
| --- | --- | --- | --- |
| **一致性结果存储** | 在 `state.db` 新增只追加不可变表 `mode_decision_observations` + 后台轮询 + 10 分钟静默门禁 | 无状态按需计算函数 `evaluateDecisionConsistency` | ① 直接改 `STATE_DB_BASELINE_SCHEMA_SQL` 触发存量 `004` 库 `validateBaselineObjects()` 报错；② 不可变锁迫使引入 10 分钟静默门禁，导致 `await_owner` 长耗时审批场景永久漏报；③ 单用户本地 SQLite 查 20 条轨迹无性能瓶颈证据，物化属于过早优化。 |
| **行动约束建模** | 在 `DecisionBasisV1` 中新增必填 4 枚举 `actionPosture`（`await_owner` / `scoped_write` / `no_write` / `open_execution`） | 由既有 `acts`（`escalate` / `scope`）确定性推导 + 可选 `readOnly?: boolean` | `await_owner`/`scoped_write` 与 `acts.escalate`/`acts.scope` 双权威重复，且 `open_execution` 留出合法绕过已声明 `scope`/`escalate` 的漏洞，并浪费 `policy-messages.ts` 3000 字符模板预算。 |
| **版本演进策略** | 冻结 V1 并在写路径永久/无期限同时兼容 V1 与 V2 | 按 `AGENTS.md` §2A Clean-Slate 直接切为单一 `ModeDeclarationV2` 路径 | 当前无外部存量用户；`pd mode declare` 校验失败会返回字段级 `errors` + `nextAction` 供 LLM 重试，无死锁；保留双轨违反 §2A 且增加 `rc-3` 与 UI 维护成本。 |
| **架构承载形态** | 新建独立的“决策引擎”模块与第 6 种工作模式 | 嵌入现有 5 个工作模式与 `mode_declarations` | 避免重复建设模式登记、脱敏、不可变审计和门禁体系，符合产品最小化边界。 |
| **当轮可见性证明** | 在 `prompt-activation-reader-contract.ts` 新建会话级注入 ID 追踪存储 | 仅核对工作区激活态，并在诊断文案中诚实标注“可能未注入” | 避免新增跨层状态存储，守住 NG4 边界；待真实诊断样本证实提示词截断成为高频干扰后再独立评估。 |

---

## 7. Risks, Limits & Mitigations（风险、局限性与缓解措施）

| 风险 / 局限性 | 影响说明 | 缓解措施 |
| --- | --- | --- |
| **无 `designGate` 宿主的审批盲区** | `openclaw` 与 `workbuddy` 当前 `hasDesignGate === false`，数据库无结构化 Owner 批准记录，无法确定口头批准时间点 | `evaluateDecisionConsistency` 显式检查 `HOST_CAPABILITIES[hostKind].hasDesignGate`，为 `false` 时返回 `not_applicable`，严禁误判 `mismatch`。 |
| **普通 Shell `execute` 写盘盲区** | `scoped_write` 与 `read_only` 无法对任意 shell 命令（如 `sed -i`、重定向）做完备静态写盘判定 | `read_only` 复用 `bashRisk === 'dangerous'` 与变更类 `commandClasses` 拦截已知高危/版本库变更命令；UI 与诊断文案明确口径为“未发现文件写入或已知变更命令越界”，不宣称完备拦截所有 shell 副作用。 |
| **20 步窗口上限** | 超过 20 步后才发生的越界不会被本次窗口覆盖 | 单次模式登记本身面向短期聚焦任务；后续若出现新登记会自然切分新窗口；在 `DecisionConsistencyResult.windowActionCount` 中返回实际扫描步数供诊断参考。 |
| **Agent 博弈（长期填 `principles: []`）** | Agent 可能总是提交空原则数组以省事 | 允许 `principles: []` 避免迫使模型编造引用；同时在 Console 统计与行为偏差诊断中将“有激活原则但登记未引用”作为可观测信号暴露给 Owner。 |
| **未脱敏数据落盘与注入风险** | `principleId` 误填敏感信息或 `mismatchDetail.target` 含敏感路径可能进入不可变表、P-12 提示词或 Console | `SqliteModeDeclarationStore.declare()` 对 `declaration` 与 `crossCheck` 执行同等 `sanitizeJsonValue` + `assertNoUnredactableSecret` 检查，且断言 `principleId` 脱敏前后一致；`evaluateDecisionConsistency` 输出的 `mismatchDetail.target` 仅保留工作区相对路径键（已规范化）并做长度截断。 |
| **提示词 3000 字符裁剪风险** | `policy-messages.ts` 超 3000 字符时会压缩骨架，可能裁掉必填键 | 精简 `DecisionBasisV1` 至 2 个必填键，并在单测中锁死 5 种模式在 `full` / `fields` / `keys` 三档下的字符数与 JSON 合法性。 |

---

## 8. Detailed Implementation Plan（分阶段实施计划、文件边界与测试矩阵）

> **Monorepo 构建与类型检查顺序**：`principles-core` → `host-runtime` / `pd-cli` → `pd-console`。每个阶段结束时须保证受影响包构建与定向测试全绿；最终交付前执行 `npm run verify:merge`。

### 阶段 1：契约升级、原则交叉核对与提示词模板（Core + CLI）

#### 1.1 文件边界（仓库相对路径）
- **Modify**：
  - `packages/principles-core/src/runtime/internalization/rule-policy/mode-declaration.ts`：替换为 `ModeDeclarationV2`、`DecisionBasisV1`、`PrincipleReference`、`validateModeDeclarationV2`；拓宽 `extractScopeInScope` / `summarizeActIds` 签名；实现 §3.3 全部校验规则与 `principleId` UUID 小写去重。
  - `packages/principles-core/src/runtime/internalization/rule-policy/rule-policy-modes-entry.ts`：导出 `validateModeDeclarationV2`、`ModeDeclarationV2`、`DecisionBasisV1`、`PrincipleReference`、`PrincipleCrossCheckResult`。
  - `packages/principles-core/src/runtime/store/mode-declaration/sqlite-mode-declaration-store.ts`：将 `ModeDeclarationRecord.declaration` 升级为 `ModeDeclarationV2`；升级 `ModeCrossCheck` 类型与 `readCrossCheck()`；在 `declare()` 中增加 `crossCheck` 的 `sanitizeJsonValue` + `assertNoUnredactableSecret` 检查及 `principleId` 脱敏稳定性断言。
  - `packages/principles-core/src/runtime/internalization/rule-policy/policy-messages.ts`：更新 `skeletonJson()` 与 `SITUATION_ZH_FORMAT` / `SITUATION_EN_FORMAT` 输出 `version: 2` 与 `decisionBasis` 骨架，并配置 `LEVELS` 三档缩减形态。
  - `packages/pd-cli/src/commands/mode.ts`：调用 `validateModeDeclarationV2`；在 `computeCrossCheckFromTrajectory` 同级新增 `computePrincipleCrossCheck`，复用 `SqlitePrincipleLedgerStore` 与 `prompt-activation-reader-contract.ts` 核对 4 档原则状态，确保所有 5 种模式均写入 `crossCheck.principles`。
  - `packages/host-runtime/src/mode-state-facts.ts`：同步适配升级后的 `ModeCrossCheck`（`record.crossCheck?.acts`）与 `ModeDeclarationV2`。

#### 1.2 测试计划与验证门禁
- **Test Files（Modify / Create）**：
  - `packages/principles-core/tests/runtime/internalization/rule-policy/mode-declaration.test.ts`（或既有同目录测试文件）
  - `packages/principles-core/tests/runtime/store/mode-declaration/sqlite-mode-declaration-store.test.ts`
  - `packages/principles-core/tests/runtime/internalization/rule-policy/policy-messages.test.ts`
  - `packages/pd-cli/tests/commands/mode.test.ts`
- **必测用例矩阵**：
  - 合法 V2 声明（含 `principles: []`、含 `overridden: true` + `conflictResolution`、含无 `scope`/`escalate` 的 `readOnly: true`）通过校验；
  - 拒绝场景：缺少 `decisionBasis` / `rationale`、`rationale` trim 后 `< 10` 或 `> 500`、超 8 条原则、大小写不同的重复 UUID、`overridden: true` 缺 `conflictResolution`、`readOnly: true` 与 `acts.scope`/`acts.escalate` 共存、超 32 KiB、禁用键与未知字段；
  - `cross_check_json` 脱敏拦截（向 `principleId` 注入不可脱敏密钥时拒绝写入）与 `rc-3` 读重校验通过；
  - `computePrincipleCrossCheck` 在无 `investigate`/`verify` 的 `diagnose` / `consult` 模式下仍正常写入 `active_in_workspace` / `inactive_in_workspace` / `unknown_id` / `unavailable`（不改变 `content_digest`）；
  - `policy-messages.ts` 5 种模式在 `MAX_MESSAGE_CHARS = 3000` 及三档缩减下均生成合法 V2 骨架。
- **阶段验证命令**：`npm test --workspace=@principles/core`、`npm test --workspace=@principles/pd-cli`、`npm run typecheck`。

---

### 阶段 2：无状态一致性核对器、P-12 复用与诊断器接入（Host Runtime）

#### 2.1 文件边界（仓库相对路径）
- **Create**：
  - `packages/host-runtime/src/decision-consistency.ts`：实现 `evaluateDecisionConsistency(input)`（无状态按需计算）及共享的窗口轨迹归一化辅助函数 `extractDeclarationWindowActions`。
  - `packages/host-runtime/tests/rule-policy/decision-consistency.test.ts`：覆盖全部姿态推导与判定边界单测。
- **Modify**：
  - `packages/host-runtime/src/declaration-audit-scan.ts`：复用 `extractDeclarationWindowActions`（补齐截断至下次登记 `recordedAt` 前）与 `evaluateDecisionConsistency`，消除重复扫描逻辑；保持默认 `DECLARATION_AUDIT_DEFAULT_SAMPLE_RATIO = 0` 不变。
  - `packages/host-runtime/src/index.ts`（或既有子路径导出入口）：导出 `evaluateDecisionConsistency` 与 `DecisionConsistencyResult`。
  - 行为偏差诊断证据装配模块（`packages/host-runtime/src/` 下现有诊断证据读取器）：只读联查 `mode_declarations` 并按需调用 `evaluateDecisionConsistency`，严格加 `recorded_at <= decisionPointAt` 截断过滤，输出 §4.3 的三分类辅助证据结构。

#### 2.2 测试计划与验证门禁
- **必测用例矩阵**：
  - 窗口截断：同会话连续两次登记时，第 1 次登记的窗口严格截止于第 2 次登记 `recordedAt` 之前，且排除触发登记自身的 `pd mode declare` 调用；
  - `scoped_write`：复用 `toScopeKeys` + `canonicalPolicyTargetPaths` + `BUILTIN_EXEMPT_PREFIXES` / `defaultExemptPrefixes`，范围内先读后写返回 `consistent`，范围外写入返回 `mismatch`（`write_out_of_scope`），`targetEvidence === 'unproven'` 返回 `unproven_target`；
  - `await_owner`：`codex`（`hasDesignGate: true`）在 `design_gate_declarations` 批准前发生非豁免写入或非 `safe` 命令返回 `mismatch`，审批有效时写入返回 `consistent`，撤回后的读取不改变历史审批有效的写入，撤回后的非豁免写入准确定位新动作，执行 `pd mode` 控制面或 `bashRisk === 'safe'` 只读命令不误判；`openclaw`/`workbuddy`（`hasDesignGate: false`）返回 `not_applicable`；
  - `read_only`：非豁免写入或 `dangerous`/`vcs_commit` 命令返回 `mismatch`，纯只读工具返回 `consistent`；
  - 轨迹库不可读时返回 `trajectory_unavailable`，轨迹恢复后再次调用立即返回准确结果；
  - 时间隔离测试：构造 `decisionPointAt` 视图时，断言不含晚于 `decisionPointAt` 的登记、一致性结果、P-12 标签与事后 Pain/纠正记录；
  - 回归断言：`production-policy-gate.ts` 不新增 `block` 分支，`state.db` 基线 schema 与不可变触发器零变更。
- **阶段验证命令**：`npm test --workspace=@principles/host-runtime`、`npm run typecheck`。

---

### 阶段 3：Console 三段因果摘要与口径指标接入（pd-console）

> **分期建议**：阶段 1 + 阶段 2 构成最小可用数据与诊断闭环，可先独立合入并采集真实 V2 决策样本；阶段 3 基于真实样本落地展示层。

#### 3.1 文件边界（仓库相对路径）
- **Modify**：
  - `packages/pd-console/src/server/models/RulePolicyConsoleModel.ts`：适配 `ModeDeclarationV2` 与升级后的 `ModeCrossCheck`；按需调用 `evaluateDecisionConsistency` 组装详情 DTO（含已解析的原则标题与 `hasAssociatedRule` 标记），以及近 7 天按需聚合摘要。
  - `packages/pd-console/src/server/routes/rule-policy.ts`：在既有模式登记详情与概览响应中透出 `decisionBasis`、`principleCrossCheck` 与 `consistency` DTO（不新增顶层路由域）。
  - `packages/pd-console/src/ui/pages/activation/RuleOverview.tsx` 与 `packages/pd-console/src/ui/pages/activation/ActivationPage.tsx`：接入近 7 天模式决策摘要与口径说明，空态不渲染全零指标卡。
  - `packages/pd-console/src/ui/components/`（现有模式登记/事件详情抽屉组件与 i18n 文案模块）：落地三段因果摘要卡、正常默认折叠 / 异常自动展开高亮、枚举本地化映射，以及按 `hasAssociatedRule` 条件显示的 1–2 个上下文快捷入口。

#### 3.2 测试计划与验证门禁
- **Test Files（Modify / Create）**：
  - `packages/pd-console/tests/models/rule-policy-console-model.test.ts`（或既有模型测试）
  - `packages/pd-console/tests/rule-policy/` 下路由与组件单测
- **必测用例矩阵**：
  - `consistent` 状态下详情卡默认折叠为 1 行，不展开轨迹列表；`mismatch` 自动展开并高亮首个越界动作；`hasPrincipleTension === true` 自动展开冲突裁决；
  - 无关联 `RulePolicyV2` 规则（`rule_lineage_id` 为空）时，隐藏依赖 `rule_lineage_id` 的规则档位/偏差标注按钮；
  - 全部后端内部枚举完成本地化映射，界面不出现裸露下划线枚举；无法解析原则标题时正确回退为截断 ID + 未匹配提示；
  - 空态仅渲染引导文案，不渲染零值指标卡。
- **最终收口验证命令**：`npm test --workspace=@principles/pd-console` 与全仓合并门禁 `npm run verify:merge`。
