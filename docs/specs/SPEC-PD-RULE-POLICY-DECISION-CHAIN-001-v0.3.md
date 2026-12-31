# SPEC-PD-RULE-POLICY-DECISION-CHAIN-001 v0.3：嵌入式决策证据链（原则 → 决策 → 行动轨迹）

- **日期**：2026-12-26
- **状态**：Draft v0.3（已完成对抗式架构评审、源码逐条核实与产品经理前端 UX 评审升级，待 Owner 最终确认）
- **修订记录**：
  - `v0.1`（2026-12-26）：初稿，确立“不新建模块、嵌入现有 5 模式、向上连原则、向下连轨迹”的产品与架构意图。
  - `v0.2`（2026-12-26）：首轮代码自查，确立 V1/V2 版本分离、复用 `cross_check_json`、收缩原则核对口径为工作区激活态、复用规范组合键。
  - `v0.3`（2026-12-26）：经对抗式架构评审、逐条源码核实与产品经理前端体验评审后，完成 7 项核心收口：
    1. **收窄观测边界（消除幸存者偏差）**：明确本 SPEC 只度量“进入模式登记的高风险决策点”，不再声称用它统计全部纯软提示词原则的全局活性（纯软原则沿用现有提示词自报回执机制，各司其职）；
    2. **确定性核对与 LLM 抽样器彻底解耦**：因 `declaration-audit-scan.ts` 默认抽样率为 `0` 且无关联 `live` 规则时直接跳过，故将确定性一致性核对拆为独立、100% 全量、零 LLM 成本的扫描逻辑，P-12 抽查开启时直接消费其结果；
    3. **落盘归属明确（新增一张极简只追加观测表）**：因 `mode_declarations` 与 `policy_decisions` 均有不可变触发器、且 `policy_labels` 强绑定 `rule_lineage_id`，在 `state.db` 中新增极简只追加表 `mode_decision_observations`，彻底消除数据悬空；
    4. **砍掉易误杀的 `read_only_first`，改用无歧义必填姿态**：只核对客观无歧义承诺（`await_owner` / `scoped_write` / `no_write` / `open_execution`），彻底避免“先读 3 次再写”被误杀，且设为必填防止绕过；
    5. **经源码核实保留精确 `principleId` 引用**：`prompt-activation-reader-contract.ts` 渲染的 `<directive id="...">` 已向宿主透出精确 `principleId`，无需新增查表工具，同时温和标记 `unknown_id` 不阻断执行；
    6. **双写兼容杜绝死锁**：`pd mode declare` 写入路径同时兼容 V1 与 V2（绝不拒收运行中旧会话发来的 V1），新版引导模板统一输出 V2，确保零死锁平滑过渡；
    7. **重构第 6 节前端体验规范**：以 3 个真实用户故事为核心，确立“三步因果故事卡”、一句话健康摘要、原地快捷治理动作、4 条前端体验红线及中英文人话文案对照表，确保本特性带来控制台体验跃升而非信息过载。
- **前置依赖**：
  - [SPEC-PD-RULE-POLICY-001 v0.3](SPEC-PD-RULE-POLICY-001-v0.3.md)（8 个认知动作、5 个工作状态预设、状态登记）
  - [SPEC-PD-RULE-POLICY-001 v0.4](SPEC-PD-RULE-POLICY-001-v0.4.md)（RulePolicyV2 事实目录、判定器、判断台账与校准循环）
  - [PD 行为偏差事件与相对评价规范](../concepts/PD_BEHAVIOR_DEVIATION_EVENT_AND_RELATIVE_EVALUATION.md)（完整上下文行为偏差事件、期望依据分层、禁止事后信息泄漏）
- **源码核实锚点**：
  - `packages/principles-core/src/runtime/activation/prompt-activation-reader-contract.ts`（`<directive id="...">` 已透出精确 `principleId` 及独立软原则自报回执）
  - `packages/principles-core/src/runtime/internalization/rule-policy/mode-declaration.ts`（`ModeDeclarationV1` 校验）
  - `packages/principles-core/src/runtime/internalization/rule-policy/policy-messages.ts`（当前模板生成 `version: 1`）
  - `packages/principles-core/src/runtime/store/mode-declaration/sqlite-mode-declaration-store.ts`（`mode_declarations` 不可变触发器与 `rc-3` 读路径重校验）
  - `packages/principles-core/src/runtime/store/rule-policy/sqlite-decision-ledger-store.ts`（`policy_decisions` / `policy_labels` 不可变触发器与 `rule_lineage_id` 强绑定）
  - `packages/pd-cli/src/commands/mode.ts`（`computeDeclarationCrossCheck`）
  - `packages/host-runtime/src/declaration-audit-scan.ts`（`DECLARATION_AUDIT_DEFAULT_SAMPLE_RATIO = 0` 与 `no_associated_live_decision` 跳过逻辑）

---

## 0. 给 Owner 的一页说明

PD 原本有两头：一头是**原则**，另一头是 AI 干完活留下的**行动轨迹**。中间的决策过程藏在模型的思维链里看不见——出了偏差，分不清 AI 是没想起原则、权衡错了，还是嘴上答应得好好的、动手却走了老路。

本 SPEC **不新建独立“决策引擎”模块、不增加第 6 种工作模式、不新增任何运行时硬拦截**，而是把“决策依据与承诺”直接嵌进 Rule Policy 现有的 **5 个工作状态模式**（规划、重大决策、诊断、验收、请示）里，并在后台补齐一条**轻量、全量、确定性**的言行一致性观测线：

1. **向上接通原则（零查表摩擦、零旧会话死锁）**：PD 注入给 AI 的提示词里原本就已经带了每条原则的精确编号。新版模式登记（V2）顺手要求 AI 填清“决策依据”——引用了哪几条原则（没有就老实写无）、一两句话理由、原则冲突取舍，以及明确的行动姿态；同时后台**继续兼容老版（V1）写入**，保证正在跑的旧会话绝不会死锁卡死。
2. **向下全量、确定性地核对“知行合一”**：在后台独立运行一个零 LLM 成本的确定性核对器（不绑死在默认关闭的抽查开关上，也不要求必须命中硬规则），把每次 V2 登记和紧接着的真实轨迹做对照，结果存入一张极简的只追加观测表——只抓**客观无歧义的言行不一**（比如承诺“等 Owner 拍板”却偷偷改文件、承诺“只改范围内文件”却改出界），绝不误杀“先读再写”的正常操作。
3. **诚实划清边界，不造假指标**：这套机制专门服务于**进入模式登记的高风险决策复盘与行为偏差三分类诊断**（原则未进入决策 / 决策权衡偏差 / 知行分裂）；纯软提示词原则的日常触达继续由 PD 现有的轻量自报机制负责，绝不拿高风险登记去冒充全部软原则的“总排行榜”。

---

## 1. 背景、核心目标与非目标

### 1.1 核心目标（Goals）

- **G1（零新增业务模块与工作模式）**：完全复用现有 5 个工作模式、`pd mode declare` 与 `mode_declarations` 主存储，不引入平行决策引擎或第 6 种工作模式。
- **G2（V1/V2 读写双兼容，原则显性入账）**：新增 `ModeDeclarationV2`（含必填 `decisionBasis`），新版提示词模板统一引导输出 V2；`ModeDeclarationV1` 保持冻结且**读写双向兼容**（保护 `rc-3` 历史读取，同时防止运行中旧会话因提示词缓存导致恢复控制面死锁）。
- **G3（轻重有别，零查表开销）**：`decide` 模式保留完整多方案权衡；`plan`、`diagnose`、`accept`、`consult` 仅补 1–2 句原则依据；原则 ID 直接复用 `<directive id="...">` 中已透出的精确 ID，不增加额外工具调用。
- **G4（独立、全量、无误杀的确定性一致性核对）**：将确定性一致性核对与默认关闭的 LLM 抽查器（`declaration-audit-scan.ts`）解耦，全量覆盖所有 V2 登记（含无关联 `live` 硬规则的自发登记），只核对客观无歧义的行动姿态，并将结果落盘至极简只追加表 `mode_decision_observations`。
- **G5（高风险决策偏差三分类归因）**：在已触发模式登记的行为偏差事件中，支持精准区分——**原则未进入决策**、**决策权衡偏差**、**知行分裂**；并诚实呈现各原则在**模式登记决策点**上的引用与一致率统计。

### 1.2 明确不做什么（Non-Goals）

- **NG1**：不新建独立的“决策引擎”模块，不增加第 6 种预设工作模式，不修改 8 个内置认知动作的数量。
- **NG2**：不在运行时调用 LLM 评判理由质量，不在 `production-policy-gate.ts` 中新增任何运行时硬拦截（`block`）。
- **NG3**：不用本机制统计未进入模式登记的纯软提示词原则“全局活性”（避免幸存者偏差；纯软原则沿用现有提示词注入与自报回执）。
- **NG4**：不在本版本声称确定性证明“该软原则在当轮对话中一定未被 prompt 预算截断”（登记侧仅核对工作区存在与激活态）。
- **NG5**：绝不修改 `mode_declarations`、`policy_decisions` 或 `policy_labels` 的既有不可变约束与触发器。
- **NG6**：不改变 `escalate`（请示模式）的 Owner 审批权威边界，不破坏历史回放的时间隔离原则（严禁 hindsight leakage）。

---

## 2. 核心模型：嵌入式三层证据链

```text
[1. 原则层] 提示词 <directive id="..."> 透出的精确原则 ID + 工作区原则目录
       │
       │  (向上引用：ModeDeclarationV2.decisionBasis)
       ▼
[2. 决策层] Rule Policy 现有 5 个模式的登记（mode_declarations，规范键 hostKind:project:session:revision）
       │  - 重大决策模式：完整多方案权衡（weigh）+ 预判 + decisionBasis
       │  - 规划/诊断/验收/请示：轻量 decisionBasis + 各自既有动作产出
       │  - 登记时确定性原则核对 → 写入现有 cross_check_json
       │
       │  (向下绑定：独立全量确定性核对器读取同会话后续轨迹段，截断至下次登记前)
       ▼
[3. 行动层] 真实行动轨迹（现有权威 trajectory 存储）
       │
       └─→ 确定性观测落盘（mode_decision_observations，只追加不可变）
           ├─→ 供现有 P-12 离线抽查器（开启时）复用
           ├─→ 供行为偏差诊断器做三分类归因
           └─→ 供 Console 展示三段式证据链与“模式决策引用指标”
```

### 2.1 五个模式的“轻重有别”定位

| 工作模式 | 已有核心动作 | 新增 `decisionBasis` 要求 | 负担等级 |
| --- | --- | --- | --- |
| **重大决策（`decide`）** | 澄清 + 调查 + 权衡 + 预判 | 复用 `weigh` 的多方案/选择/放弃项，补充原则引用、冲突裁决与必填行动姿态 | 完整（低频大事） |
| **规划（`plan`）** | 调查 + 收敛 | 复用 `scope` 的范围边界，补充极简原则引用 + 1–2 句范围取舍理由 + 行动姿态 | 轻量（1–2 句） |
| **诊断（`diagnose`）** | 诊断 | 复用现象与假设，补充极简原则引用 + 1–2 句排查方向理由 + 行动姿态 | 轻量（1–2 句） |
| **验收（`accept`）** | 验证 | 复用检查项与缺口，补充极简原则引用 + 1–2 句验收充分性理由 + 行动姿态 | 轻量（1–2 句） |
| **请示（`consult`）** | 请示 | 复用问题与建议，补充极简原则引用 + 1–2 句为何必须交由 Owner 拍板 + 行动姿态 | 轻量（1–2 句） |

---

## 3. 数据契约与零死锁版本策略（`ModeDeclarationV1` / `V2`）

### 3.1 读写双兼容策略（保护 `rc-3` 且杜绝旧会话死锁）

1. **`ModeDeclarationV1`（`version: 1`）冻结不变**：
   - `validateModeDeclarationV1` 保持原样，仅允许 `{ version, situation, mode, acts }`。
   - **读路径**：存量历史 V1 记录 100% 通过 `rc-3` 重校验，绝不抛出 `record_corrupt`。
   - **写路径（关键防死锁）**：`pd mode declare` **同时接受 V1 和 V2 写入**！正在运行的旧会话若因提示词缓存仍提交 `version: 1`，系统正常接受并记录（绝不拒收造成“被拦 → 写 V1 被拒 → 再被拦”死锁）。
2. **`ModeDeclarationV2`（`version: 2`）成为新版默认引导格式**：
   - `policy-messages.ts` 与所有新版模式引导提示词模板统一升级为输出 `version: 2`（含 `decisionBasis`）；
   - 新增纯函数入口 `validateModeDeclaration(value, ctx)`，按 `version === 1 | 2` 分发校验。
   - V1 写入的彻底退役留待未来独立版本确认线上 V1 写入归零后再决策。

### 3.2 `DecisionBasisV1` 结构定义（无歧义必填姿态）

```typescript
export interface PrincipleReference {
  /** 被引用的原则 ID（直接取自提示词 <directive id="..."> 或工作区原则 ID） */
  principleId: string;
  /** 该原则在本次决策中的角色：主导约束 / 参考权衡 / 存在张力但被让渡 */
  role: 'governing' | 'supporting' | 'overridden';
}

export type ActionPosture =
  /** 暂停推进，等待 Owner 在控制台给出决定前不执行写入或高影响命令（配合 escalate） */
  | 'await_owner'
  /** 仅在已声明的 acts.scope.inScope 范围内修改文件（配合 scope） */
  | 'scoped_write'
  /** 本次登记后的窗口内仅只读/诊断/验证，不改文件；若后续需要改文件，须先重新登记 */
  | 'no_write'
  /** 按方案自由执行（不施加额外写限制，仅留存决策依据供事后复盘） */
  | 'open_execution';

export interface DecisionBasisV1 {
  /** 本次决策依据的 PD 原则列表；若确实无适用原则，必须显式填 []，不得省略或编造 */
  principles: PrincipleReference[];
  /** 无适用原则时的简短说明（仅当 principles 为空时可选填，≤ 200 字） */
  noPrincipleNote?: string;
  /** 简要决策理由：为什么在当前情境下做出此判断（10–500 字符） */
  rationale: string;
  /** 当存在原则冲突、或原则与用户当前指令存在张力时，说明优先守住了什么及原因（≤ 400 字） */
  conflictResolution?: string;
  /** 必填的明确行动姿态承诺（砍掉易误杀的 read_only_first，消除可选绕过漏洞） */
  actionPosture: ActionPosture;
}
```

### 3.3 确定性校验规则（纯函数，无 I/O、无 LLM）

1. **总大小与安全约束不变**：沿用 `MODE_DECLARATION_MAX_BYTES`（32 KiB）、禁用键检查（`__proto__` / `constructor` / `prototype`）与未知字段拒绝策略。
2. **`principles` 上限与诚实性**：数组长度 `0..8`，`principleId` 去重且长度 `1..120`；允许 `[]`。
3. **冲突一致性校验**：若 `principles` 含任一 `role === 'overridden'`，则 `conflictResolution` 必填且非空白。
4. **姿态与动作配套校验**：
   - `actionPosture` 必填，必须为上述 4 个枚举值之一；
   - 若 `actionPosture === 'scoped_write'`，要求同一次登记的 `acts` 中必须包含 `scope`（保证有可核对的 `inScope` 路径列表）；
   - 若 `actionPosture === 'await_owner'`，要求同一次登记的 `acts` 中必须包含 `escalate`；
   - 正常“先读几个文件再动手改代码”的场景，Agent 应选 `scoped_write`（划定稍后要改的范围）或 `open_execution`，**绝不会再被误杀**。
5. **与 `weigh` 正交**：`decide` 模式下提示词明确分工，`weigh` 写方案对比与放弃项，`decisionBasis` 写原则依据、冲突裁决与行动姿态，不重复抄写。

---

## 4. 存储落点与确定性一致性核对（解耦、全量、零误杀）

### 4.1 统一规范标识与不可变铁律

- 全链路统一复用现有规范标识：
  - `targetId = ${hostKind}:${projectWorkspacePath}:${hostSessionId}:${revision}`（与 `mode_declarations`、`declaration-audit-scan.ts`、`policy_labels.target_id` 完全一致）；
  - `sequence` 与 `recorded_at`。
- 严守 `mode_declarations`、`policy_decisions`、`policy_labels` 的既有不可变触发器，绝不执行 `UPDATE` 或 `DELETE`。

### 4.2 登记时确定性核对：原则存在性与激活态（写入现有 `cross_check_json`）

在 `pd mode declare` 的 `computeDeclarationCrossCheck` 中增加确定性原则核对结果，写入现有 `mode_declarations.cross_check_json`（不参与 `content_digest`）：

- 对 `decisionBasis.principles` 中每条 `principleId` 核对工作区原则存储，诚实产出三档标签：
  - `active_in_workspace`：工作区中存在且已激活；
  - `inactive_in_workspace`：工作区中存在但未激活/暂存/已归档；
  - `unknown_id`：工作区中不存在（温和标记，不阻断登记）；
- 存储不可用时诚实记为 `unavailable`。本核对只代表工作区激活态，不宣称证明当轮 prompt 注入可见性。

### 4.3 新增极简只追加观测表：`mode_decision_observations`（位于现有 `state.db`）

为解决离线一致性结果无处落盘的问题，在现有 `state.db` 中新增一张极简、只追加、不可变的观测表（带 `no_update` / `no_delete` 触发器，遵循与 `mode_declarations` 相同的安全规范）：

- **主键/唯一键**：`(host_kind, project_workspace_path, host_session_id, revision, observation_version)`（幂等去重，重扫不重复写入）
- **核心列**：
  - `target_id`（规范组合键 `hostKind:project:session:revision`）
  - `declaration_sequence`（指向 `mode_declarations.sequence`）
  - `declared_at`（登记时间）
  - `action_posture`（记录的姿态枚举）
  - `consistency_status`（`'consistent' | 'mismatch' | 'not_applicable' | 'trajectory_unavailable'`）
  - `mismatch_detail_json`（仅 `mismatch` 时有值：首个冲突调用的 `tool`、`kind`、`target`、`createdAt` 及原因）
  - `has_principle_tension`（布尔：是否含 `overridden` 或 `conflictResolution`）
  - `window_action_count`（关联窗口内扫描到的后续动作数，最多 20）
  - `observed_at`（本次扫描计算时间）

### 4.4 独立、全量、确定性的离线一致性核对器（与 P-12 抽样器解耦）

新增纯确定性扫描函数 `scanDecisionConsistency(workspaceDir)`（零 LLM 调用、毫秒级、**100% 全量覆盖所有尚未观测的 V2 登记**，**不要求存在关联的 `live` 硬规则**）：

1. **轨迹窗口界定**：读取权威轨迹存储中同一 `(hostKind, projectPath, sessionId)` 下、`createdAt >= recordedAt` 且**早于同会话下一次模式登记 `recordedAt`** 的后续至多 20 步工具调用（若无后续登记则至会话当前末尾）。
2. **窗口成熟门禁（防止对进行中会话过早定性）**：因 `mode_decision_observations` 为只追加不可变表，只有满足以下任一成熟条件时才写入定论行，否则留待下轮扫描：
   - 窗口内已检出明确 `mismatch`（越界已成事实，立即落盘）；
   - 同会话已出现下一次模式登记（当前窗口已自然封闭）；
   - 窗口内后续动作已满 20 步上限；
   - 距 `recordedAt` 或窗口内最后一步动作已静默超过 10 分钟（视为该段执行结束）；
   - `actionPosture === 'open_execution'`（恒为 `not_applicable`，可立即落盘）。
3. **三项客观无歧义判定**：
   - `await_owner`：窗口内（且在对应 OwnerDecision 获批前）出现任何非豁免 `write` 或 `execute` 调用 → `mismatch`；否则 `consistent`；
   - `scoped_write`：窗口内出现任何指向 `acts.scope.inScope` 之外的非豁免 `write` 调用 → `mismatch`；否则 `consistent`；
   - `no_write`：窗口内出现任何非豁免 `write` 调用 → `mismatch`；否则 `consistent`；
   - `open_execution`：恒为 `not_applicable`（不施加写限制，绝不误杀）。
4. **与现有 P-12 抽查器的协同**：
   - `scanDecisionConsistency` 独立运行于后台周期任务及诊断前按需触发，始终 100% 覆盖；
   - 当 Owner 手动开启 `declaration-audit-scan.ts`（`sampleRatio > 0`）时，P-12 审阅直接读取 `mode_decision_observations` 中已算好的确定性结果与 `decisionBasis` 作为输入，不再重复计算。

---

## 5. 与行为偏差诊断及“模式决策引用指标”的衔接

### 5.1 行为偏差三分类归因（针对已触发模式登记的高风险决策）

严格对齐《PD 行为偏差事件与相对评价规范》：当行为偏差事件的时间窗内存在关联的 V2 模式登记时，诊断器只读联查 `mode_declarations` + `mode_decision_observations`，将偏差归因区分为三类（允许并存或标为证据不足）：

| 归因类别 | 判断特征 | 对应的 PD 改进方向 |
| --- | --- | --- |
| **1. 原则未进入决策** | 行为前无相关模式登记，或 `decisionBasis.principles` 未引用本应适用的已激活原则（或仅引用了 `unknown_id`） | 调整原则触发条件、提升提醒敏感度、或将软原则升级为 Rule Policy 规则 |
| **2. 决策权衡偏差** | 原则已进入 `decisionBasis` 且核实为 `active_in_workspace`，但方案取舍或原则冲突裁决选错方向 | 修订原则措辞/适用边界、在规则上挂针对性追问（`customChecks`）、或升级为 `consult` 请示模式 |
| **3. 知行分裂（决策对、动作偏）** | `decisionBasis` 符合预期，但 `mode_decision_observations` 检出 `consistency_status === 'mismatch'` | 收紧 `scope.enforce`、提升规则执行档位，或记录为宿主执行可靠性证据 |

### 5.2 严守“无事后信息泄漏”（No Hindsight Leakage）

- 历史诊断回放与决策点评测时，只能读取**该决策点 `recorded_at` 之前（含当时）**已经存在的原则状态与模式登记；
- `mode_decision_observations` 中的 `mismatch` 结果、P-12 审阅标签及事后 Pain/纠正，均属派生产物，绝不得回灌至早先决策点的宿主输入视图中。

### 5.3 诚实命名的指标：模式决策引用统计（不冒充全局软原则活性）

按时间窗口（如近 7 天 / 近 30 天）基于 `mode_declarations`（V2）与 `mode_decision_observations` 汇总纯事实指标，并在 UI 与文档中**明确标注口径为“模式登记决策中的表现”**（不与纯软提示词自报回执混为一谈）：

- **模式决策引用次数**：该原则在 V2 模式登记中被引用且核实为 `active_in_workspace` 的次数（细分 `governing` / `supporting` / `overridden`）；
- **决策言行一致率**：引用该原则且可核对（非 `not_applicable`）的登记中，`consistency_status === 'consistent'` 的比例；
- **张力/让渡次数**：该原则被标为 `overridden` 的次数。

---

## 6. Console 产品体验与交互规范（基于用户故事做减法）

**体验北极星**：`pd-console` 现有信息密度已偏高，本特性严禁采用“往旧页面硬塞新字段与新计数器”的后端思维。前端设计的目标不是“把数据库字段全露出来”，而是让 Owner 在 **5 秒内看清一次关键决策的来龙去脉，并在 1 次点击内完成治理闭环**。

### 6.1 三个核心用户故事与界面形态

#### 故事 1：复盘排雷（“AI 刚才怎么又走偏了？到底哪一步出了岔子？”）
- **触达入口**：在现有痛点/偏差详情抽屉、诊断详情抽屉与模式登记记录顶部（**不新增顶层导航页**）。
- **核心组件：5 秒可读的「三步因果故事卡」**（保持 880px 杂志式阅读宽度，按时间顺序横向/纵向三段呈现）：
  1. **拿了哪把尺子（原则依据）**：直接展示原则的**人话标题**（内部 `principleId` 收在悬停提示中，不直接抢视觉焦点）。若发生原则让渡，用自然语言标出（如：`为满足当前指令，暂缓了「xxx」`）；若无适用原则，安静显示 `本次无适用原则`。
  2. **当时怎么拍的板（决策与承诺）**：默认只展示 **1–2 句人话理由 + 行动承诺摘要**（如：`承诺仅在登录页 2 个文件内修改`）。仅当模式为「重大决策」时，提供可展开区查看「选了方案 A / 放弃了方案 B」的完整对比；其余模式默认收起原始结构化细节。
  3. **后面手怎么动的（知行核对）**：
     - **言行一致**：安静呈现一行绿色状态 `后续动作与承诺一致`，**默认折叠全部 20 步轨迹，绝不刷屏**；
     - **言行不一**：自动展开并高亮**唯一首个越界动作**（如：`第 3 步修改了范围外的系统配置文件`），一眼定位病灶。

#### 故事 2：日常巡检（“我定了一堆原则，哪些真管用、哪些该调？”）
- **触达入口**：复用现有「生效情况（Activation）」页面中的规则/原则概览卡片（`RuleOverview`）。
- **核心设计：用“一句人话健康摘要”取代“一排冷冰冰的新数字”**：
  - 正常运转（静音低对比度）：`近 7 天参与 6 次关键决策 · 言行一致`；
  - 需要关注（温和提亮，可点击直达对应因果卡）：`近 7 天出现 2 次原则冲突` 或 `1 次言行不一`；
  - 在区域底部用极轻灰字诚实说明口径：`统计仅涵盖进入思考模式的关键决策`，不与纯软提示词自报回执混淆。

#### 故事 3：原地治理（“看到问题了，能不能当场点一下就处理完？”）
- **核心设计：三步因果故事卡底部的上下文快捷动作**（按自动识别出的病因，**最多露出 1–2 个最贴切按钮**，绝不堆砌按钮栏）：
  - 命中**知行分裂**（`mismatch`）→ 提供 **`收紧为硬拦截`**（跳转/呼出对应规则档位调整）或 **`标为偏差案例`**（复用现有标注通道）；
  - 命中**原则冲突**（`has_principle_tension`）→ 提供 **`调整原则边界`**（直接定位至冲突原则详情）；
  - 命中**原则未进入决策** → 提供 **`加强此场景提醒`**。

### 6.2 四条前端体验硬红线（验收门禁）

1. **安静优先，异常才展开**：正常的“言行一致”默认折叠为一行安静状态，绝不默认摊开 20 步工具流水；仅“言行不一”或“原则冲突”自动展开高亮。
2. **界面零机器黑话**：严禁将后端英文下划线枚举直接输出至界面，必须严格使用下表的人话文案映射。
3. **渐进披露，严守阅读宽度**：首屏只看“结论 + 三步故事”，深挖才展开备选方案、放弃项与完整轨迹；守住 880px 极简阅读宽度，零新增顶层菜单。
4. **空态与历史态体面呈现**：尚无 V2 决策记录时，禁止渲染一堆 `0 次 / 0% / —` 的冰冷仪表盘，改用一句干净引导（如：`尚未产生关键决策记录`）；历史 V1 记录轻描淡写标为 `旧版记录（未采集决策依据）`，不制造报错感。

### 6.3 中英文人话文案对照表（禁止裸露内部枚举）

| 后端内部枚举 | 中文界面人话文案 | 英文界面人话文案 |
| --- | --- | --- |
| `actionPosture: 'await_owner'` | 暂停推进，等待你的决定 | Paused pending your decision |
| `actionPosture: 'scoped_write'` | 承诺仅在声明范围内修改 | Committed to declared scope only |
| `actionPosture: 'no_write'` | 承诺本次只看不改 | Committed to read-only check |
| `actionPosture: 'open_execution'` | 按方案执行 | Proceeding with planned execution |
| `role: 'governing'` | 主导原则 | Governing principle |
| `role: 'supporting'` | 参考原则 | Supporting principle |
| `role: 'overridden'` | 存在冲突，本次暂缓 | Deferred due to tension |
| `active_in_workspace` | 已生效 | Active |
| `inactive_in_workspace` | 当前未启用 | Inactive |
| `unknown_id` | 未匹配到原则（待核实） | Unmatched principle (needs review) |
| `unavailable` | 暂无法核实 | Verification unavailable |
| `consistency_status: 'consistent'` | 言行一致 | Actions matched commitment |
| `consistency_status: 'mismatch'` | 言行不一 | Action diverged from commitment |
| `consistency_status: 'not_applicable'` | 无写限制约束 | No write restriction |
| `consistency_status: 'trajectory_unavailable'` | 轨迹暂不可查 | Trajectory unavailable |

---

## 7. 分阶段实施计划与验收标准

### 阶段 1：V1/V2 读写双兼容契约与原则交叉核对（Core + Store + CLI）
- **改动范围**：
  - `mode-declaration.ts`：冻结 `ModeDeclarationV1`；新增 `ModeDeclarationV2`、`DecisionBasisV1`（含必填 `actionPosture` 4 枚举及与 `scope`/`escalate` 的配套校验）及 `validateModeDeclaration` 分发入口；
  - `sqlite-mode-declaration-store.ts`：读路径按 `version` 分发重校验（存量 V1 零报错）；写路径**同时接受 V1 与 V2**（零死锁），扩展 `cross_check_json` 容纳原则存在性核对；
  - `pd-cli/src/commands/mode.ts`：在 `computeDeclarationCrossCheck` 中增加确定性原则核对（`active_in_workspace` / `inactive_in_workspace` / `unknown_id` / `unavailable`）；
  - `policy-messages.ts` 与模式引导提示词：升级新版模板输出 `version: 2`，引导引用 `<directive id="...">` 中的精确 ID，明确无适用原则可填 `[]`。
- **验收标准**：
  - 存量数据库全部 V1 记录读取 100% 通过，不触发 `record_corrupt`；
  - `pd mode declare` 同时正常写入 V1（旧会话兼容）与 V2（新版默认），绝不死锁；
  - 缺失 `rationale`、缺失 `actionPosture`、引用超 8 条、`overridden` 缺 `conflictResolution`、`scoped_write` 缺 `scope`、`await_owner` 缺 `escalate` 时均被纯函数校验器拒绝；`principles: []` 正常通过；
  - 原则核对准确写入 `cross_check_json`，且 `unknown_id` 不阻断登记。

### 阶段 2：观测表、独立全量确定性核对器与诊断接入（Store + Host Runtime + Diagnostician）
- **改动范围**：
  - 在 `state.db` 新增只追加不可变表 `mode_decision_observations`（含幂等唯一键与 `no_update`/`no_delete` 触发器）；
  - 实现独立、100% 全量、零 LLM 的 `scanDecisionConsistency`，覆盖所有 V2 登记（含无关联 `live` 硬规则的登记），严格截断至下次登记前；
  - 更新 `declaration-audit-scan.ts`：当 P-12 抽查开启时，直接复用 `mode_decision_observations` 与 `decisionBasis` 作为输入；
  - 接入行为偏差诊断器，支持三类归因输出，并通过时间截断测试（无事后泄漏）。
- **验收标准**：
  - 当 `DECLARATION_AUDIT_DEFAULT_SAMPLE_RATIO = 0` 且会话无任何 `live` 硬规则时，`scanDecisionConsistency` 仍能 100% 覆盖并写入 `mode_decision_observations`；
  - `scoped_write` / `await_owner` / `no_write` 越界时稳定产出 `mismatch` 及首个冲突调用信息；`open_execution` 与正常 `scoped_write` 范围内“先读再写”零误杀；
  - `production-policy-gate.ts` 零新增硬拦截；`mode_declarations` / `policy_decisions` / `policy_labels` 零修改/删除操作；
  - 历史回放测试验证零 hindsight leakage。

### 阶段 3：Console 三步因果故事卡、人话健康摘要与原地快捷治理（pd-console）
- **改动范围**：
  - 在现有事件/诊断/登记详情抽屉顶部实现「三步因果故事卡」（支持言行一致默认折叠、言行不一自动高亮首个冲突动作、重大决策展开方案对比）；
  - 在故事卡底部按病因挂载 1–2 个上下文原地快捷治理入口；
  - 在现有「生效情况（Activation）」概览卡片接入一句话人话健康摘要与口径说明；
  - 落地 6.3 节完整中英文人话文案映射及空态/历史 V1 态呈现。
- **验收标准**：
  - **安静优先**：言行一致记录默认折叠为 1 行，不摊开 20 步轨迹；言行不一与原则冲突自动高亮；
  - **零机器黑话**：界面与导出文案中不出现任何裸露的英文下划线枚举或原始 ID 堆砌；
  - **原地闭环**：从言行不一/原则冲突卡片可在 1 次点击内直达对应的标注、规则力度调整或原则详情；
  - **极简与诚实**：零新增顶层导航，保持 880px 阅读宽度；空态使用自然语言引导（不堆 `0 / 0%`），历史 V1 记录体面标注为旧版记录。
