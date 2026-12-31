# SPEC-PD-RULE-POLICY-DECISION-CHAIN-001 v0.1：嵌入式决策证据链（原则 → 决策 → 行动轨迹）

- **日期**：2026-12-26
- **状态**：Draft v0.1（Owner 已于 2026-12-26 对齐核心意图与目标，待审阅确认进入实施）
- **前置依赖**：
  - [SPEC-PD-RULE-POLICY-001 v0.3](SPEC-PD-RULE-POLICY-001-v0.3.md)（8 个认知动作、5 个工作状态预设、状态登记）
  - [SPEC-PD-RULE-POLICY-001 v0.4](SPEC-PD-RULE-POLICY-001-v0.4.md)（RulePolicyV2 事实目录、判定器、判断台账与校准循环）
  - [PD 行为偏差事件与相对评价规范](../concepts/PD_BEHAVIOR_DEVIATION_EVENT_AND_RELATIVE_EVALUATION.md)（完整上下文行为偏差事件、期望依据分层、禁止事后信息泄漏）
- **关联现有实现**：
  - `packages/principles-core/src/runtime/internalization/rule-policy/mode-declaration.ts`
  - `packages/principles-core/src/runtime/internalization/rule-policy/cognitive-acts.ts`
  - `packages/principles-core/src/runtime/store/mode-declaration/sqlite-mode-declaration-store.ts`

---

## 0. 给 Owner 的一页说明

PD 原本有两头：一头是**原则**，另一头是 AI 干完活留下的**行动轨迹**。中间的决策过程藏在模型的思维链里看不见——出了偏差，分不清 AI 是没想起原则、权衡错了，还是嘴上答应得好好的、动手却走了老路。

本 SPEC **不新建独立模块、不增加第 6 种工作模式、不新增硬拦截**，而是把“决策依据与过程”直接嵌进 Rule Policy 现有的 **5 个工作状态模式**（规划、重大决策、诊断、验收、请示）里，用极轻的改造把上下两头接通：

1. **向上接通原则**：AI 每次登记工作模式时，顺手填清一个轻量的“决策依据”格子——**本次参考了哪几条 PD 原则**（没有就老实写无）、**为什么这么选**；如果多条原则或用户要求打架，写明**优先守了哪条**。重大决策模式继续保留完整的多方案对比与风险预判；其他 4 个高频模式只需一两句话，绝不写小论文。
2. **向下接通真实行动轨迹**：PD 在后台把每次模式登记自动关联到**紧接着发生的真实工具调用与行动轨迹**，形成一条可追溯的因果链：**【引用的原则】→【模式里填的决策依据与承诺】→【随后实际干出来的动作】**。
3. **抓出“知行分裂”而不卡死干活**：平时照常放行，不增加新的拦截门槛。但系统会用确定性规则做轻量的言行核对（例如：引用的原则当时是不是真的存在、承诺了“只读/先请示”后面有没有偷偷改文件），发现明显言行不一时记录为**观测证据**，留给事后诊断与你审阅。
4. **看清哪些原则是“活”的**：积累之后，你可以在复盘与控制台里清楚看到每条原则在真实岔路口被引用了多少次、有没有真的改变 AI 的行为，还是只是挂在提示词里的摆设。

---

## 1. 背景、核心目标与非目标

### 1.1 问题定义

当前 PD 在“原则 → 行为”之间存在结构性观测断层：

1. **只看提示词或规则定义**，无法确认原则在真实任务岔路口是否真正参与了推理；
2. **只看最终行动轨迹**，无法区分 Agent 是因为理解并遵循了原则而克制，还是仅仅因为当前任务简单而“碰巧合规”；
3. **Rule Policy 现有底座已具备 80% 骨架**：`plan`（规划）已要求划定 `inScope` / `outOfScope`，`decide`（重大决策）的 `weigh`（权衡）已要求列出 ≥2 个备选方案、最终选择、理由及放弃项（`givenUp`）。但现有 `ModeDeclarationV1` 缺少两根关键连线：
   - **向上未显性绑定原则**（登记表未记录本次决策依据了哪些原则及冲突处理）；
   - **向下未与后续行动轨迹建立结构化因果绑定与言行一致性观测**（除 `scope.enforce` 的文件路径检查外，其他决策承诺未与后续轨迹自动对照）。

### 1.2 核心目标（Goals）

- **G1（零新增模块）**：完全复用 Rule Policy 现有的 5 个工作模式与 `pd mode declare` 登记通道，不引入平行决策子系统或新模式。
- **G2（原则显性入账）**：所有 5 个模式的登记均支持并要求填写结构化的决策依据（`decisionBasis`），显性记录引用的原则 ID/标识、简要决策理由及（如有）原则冲突取舍；允许如实声明“无适用原则”。
- **G3（轻重有别）**：保持 `decide`（重大决策）的完整多方案权衡深度；`plan`、`diagnose`、`accept`、`consult` 保持轻量一两句话，不增加 Agent 的写作负担。
- **G4（决策—轨迹因果绑定）**：将每次模式登记与同一治理会话内紧随其后的行动轨迹段建立确定性关联，并产出非阻塞的言行一致性观测信号。
- **G5（偏差精准分诊与原则活性度量）**：让诊断链路与行为偏差事件能够明确区分三类根因——**原则未进入决策**、**决策权衡偏差**、**知行分裂（决策对但动作偏）**，并支持统计每条原则的真实决策参与度。

### 1.3 明确不做什么（Non-Goals）

- **NG1**：不新建独立的“决策引擎”模块，不增加第 6 种预设工作模式，不修改 8 个内置认知动作的数量。
- **NG2**：不在运行时调用 LLM 评判 Agent 写的决策理由“质量好不好”，不因此引入新的运行时硬拦截（`block`）或延迟。
- **NG3**：不强制 Agent 在没有适用原则时强行引用原则（严禁诱导凑数或幻觉引用）。
- **NG4**：不改变 `escalate`（请示模式）的权威边界——涉及 Owner 拍板的事项仍只认 Owner 在控制台的显式决定，Agent 的登记只代表提出问题与依据。
- **NG5**：不破坏历史回放的时间隔离原则（严禁事后信息泄漏 / hindsight leakage）。

---

## 2. 核心模型：嵌入式三层证据链

本 SPEC 不改变 PD 的核心执行闭环，只是把原本隐含在 `ModeDeclaration` 里的决策过程显性化，补齐上下两条引用线：

```text
[1. 原则层] 当时有效且宿主可见的 PD 原则（ID + 版本）
       │
       │  (向上引用：decisionBasis.principles + conflictResolution)
       ▼
[2. 决策层] Rule Policy 现有 5 个模式的登记（ModeDeclaration）
       │  - 重大决策模式：完整多方案权衡（weigh）+ 预判 + 原则依据
       │  - 规划/诊断/验收/请示：轻量原则依据 + 简要理由 + 行动边界
       │
       │  (向下绑定：同会话时间窗内的后续工具调用与轨迹段)
       ▼
[3. 行动层] 真实行动轨迹（Tool Calls / 文件改动 / 状态变化）
       │
       └─→ 确定性一致性观测（原则存在性 / 范围与承诺核对）
           → 行为偏差三分类诊断 & 原则活性统计
```

### 2.1 五个模式的“轻重有别”定位

| 工作模式 | 已有核心动作 | 新增/强化的决策依据要求 | 负担等级 |
| --- | --- | --- | --- |
| **重大决策（`decide`）** | 澄清 + 调查 + 权衡 + 预判 | 复用 `weigh` 的多方案/选择/放弃项，补充 `decisionBasis`（引用的原则、原则冲突如何裁决） | 完整（低频大事） |
| **规划（`plan`）** | 调查 + 收敛 | 复用 `scope` 的范围边界，补充极简 `decisionBasis`（引用原则 + 为什么划这个范围） | 轻量（1–2 句） |
| **诊断（`diagnose`）** | 诊断 | 复用现象与假设，补充极简 `decisionBasis`（引用原则 + 为什么先查这几个方向） | 轻量（1–2 句） |
| **验收（`accept`）** | 验证 | 复用检查项与缺口，补充极简 `decisionBasis`（引用原则 + 为什么这些检查足以证明完成） | 轻量（1–2 句） |
| **请示（`consult`）** | 请示 | 复用问题与建议，补充极简 `decisionBasis`（引用原则 + 为什么此时必须交由 Owner 拍板） | 轻量（1–2 句） |

---

## 3. 数据契约与校验规则（`ModeDeclaration` 扩展）

### 3.1 `decisionBasis` 结构设计

在 `ModeDeclaration` 顶层新增 `decisionBasis` 字段（扩展现有 `ModeDeclarationV1` 为向后兼容的可选演进或 `version: 2`，实施时遵循既有版本策略；旧版历史记录保持可读）。

```typescript
export interface PrincipleReference {
  /** 被引用的原则 ID 或稳定名称（来自当前会话可见的激活原则列表） */
  principleId: string;
  /** 该原则在本次决策中的角色：主导约束 / 参考权衡 / 存在张力但被让渡 */
  role: 'governing' | 'supporting' | 'overridden';
}

export interface DecisionBasisV1 {
  /** 本次决策依据的 PD 原则列表；若确实无适用原则，必须显式填 []，不得省略或编造 */
  principles: PrincipleReference[];
  /** 无适用原则时的简短说明（仅当 principles 为空时可选填，≤ 200 字） */
  noPrincipleNote?: string;
  /** 简要决策理由：为什么在当前情境下做出此判断（1–2 句，≤ 500 字） */
  rationale: string;
  /** 当存在多条原则冲突、或原则与用户当前指令存在张力时，说明优先守住了什么及原因（≤ 400 字） */
  conflictResolution?: string;
  /**
   * 轻量的可核对行动姿态承诺（可选，避免与 scope/escalate 重复写作文）：
   * - read_only_first: 下一步先只读调查或向 Owner 确认，不直接写文件
   * - scoped_write: 仅在已声明范围内修改（配合 scope 动作）
   * - await_owner: 暂停推进，等待 Owner 决定（配合 escalate 动作）
   * - execute_and_verify: 按方案执行并紧跟验证
   */
  actionPosture?: 'read_only_first' | 'scoped_write' | 'await_owner' | 'execute_and_verify';
}
```

### 3.2 确定性校验规则（纯函数，无 LLM）

1. **格式与大小上限**：沿用现有 `MODE_DECLARATION_MAX_BYTES`（32 KiB）总大小上限，不膨胀单次登记体积。
2. **`principles` 上限与诚实性**：
   - `principles` 为数组，最多引用 `8` 条（防止把整份提示词里的所有原则无脑复制一遍凑数）；
   - 允许 `principles: []`，代表“当前情境下没有适用的 PD 原则”。
3. **冲突一致性校验**：
   - 若 `principles` 中包含任一 `role: 'overridden'` 的条目，则 `conflictResolution` 必填且非空（既然让渡了某条原则，必须说明理由）。
4. **轻量必填边界**：
   - `rationale` 必填，长度 10–500 字符（非空白）；
   - 不对 `rationale` 的文采或语义做运行时硬判断，运行时只保证结构完整、字段合法。
5. **与 `weigh` 不重复**：
   - 在 `decide` 模式下，`weigh` 负责“方案 A vs 方案 B 的具体技术/业务对比与放弃项”，`decisionBasis` 负责“原则依据、原则冲突裁决与行动姿态”，职责正交，引导提示词明确说明不要把同一段话抄写两遍。

---

## 4. 向下关联：决策记录与行动轨迹的绑定及一致性观测

### 4.1 决策—轨迹时间窗绑定

复用意图与身份键：所有绑定均基于现有的复合治理会话键 `(hostKind, projectWorkspacePath, hostSessionId)`，不引入新的会话标识体系。

- 当一条包含 `decisionBasis` 的 `ModeDeclaration` 在时刻 `t_declare` 写入 `Mode_Store` 后，系统记录其唯一标识 `declarationId` 与 `declaredAt`。
- **关联窗口**：同一治理会话内，从 `t_declare` 起，直到**下一次同类/更高级别模式登记**或**当前会话结束**为止的所有工具调用（来自现有权威轨迹存储与 `policy_decisions`），均可通过 `(sessionKey, declarationId)` 反向归属到该次决策。
- **单向派生原则**：原始行动轨迹保持不可变；决策与轨迹的关联以稳定引用维护，不复制原始轨迹内容。

### 4.2 三项确定性“知行一致性”观测（仅记录，不新增硬拦截）

系统在登记时及后续工具调用发生时，自动计算三项确定性观测指标，作为证据写入观测记录（复用类似 `mode_self_assessment_mismatch` 的轻量证据事件模式）：

1. **原则引用真实性核对（`principle_ref_verification`）**
   - 核对 `decisionBasis.principles` 中每个 `principleId` 在 `t_declare` 时刻是否真实存在、且处于当前工作区激活/宿主可见状态。
   - 产出标签：`verified`（真实且当时可见）/ `inactive_or_hidden`（存在但当时未激活或不可见）/ `unknown_id`（不存在的编造 ID）。
   - **价值**：不用 LLM 就能直接抓出 Agent 幻觉编造原则名称的敷衍行为。

2. **行动姿态与后续动作核对（`decision_action_consistency`）**
   - 当 `actionPosture === 'read_only_first'` 或 `'await_owner'` 时，若在该决策关联窗口内（在新的模式登记或 Owner 批准之前）紧接着出现了 `write` 或非豁免 `execute` 调用，记录一条 **`decision_action_mismatch`**（知行分裂）观测事件，附带 `declarationId` 与冲突工具调用的引用位置。
   - 当 `actionPosture === 'scoped_write'` 且同时登记了 `scope` 时，若后续发生范围外写入尝试（无论是否开启 `scope.enforce` 拦截），同样关联记为 `decision_action_mismatch`。
   - **克制底线**：该检查**不新增运行时硬拦截**（避免把正常干活卡死）；硬拦截权限仍完全由 Owner 批准的 Rule Policy 规则及其档位控制。

3. **原则冲突显性留痕（`principle_tension_observed`）**
   - 当 `decisionBasis` 中出现 `overridden` 原则或非空 `conflictResolution` 时，标记该决策存在原则张力，方便 Owner 事后审阅两条原则是否需要调整优先级或修订边界。

---

## 5. 与行为偏差诊断及原则活性度量的衔接

### 5.1 行为偏差的三类精准归因

严格对齐《PD 行为偏差事件与相对评价规范》：当某个任务触发 Pain 并形成完整上下文的行为偏差事件时，诊断器（Diagnostician）可读取该事件时间窗内关联的 `ModeDeclaration`（含 `decisionBasis`）与一致性观测，将偏差归因明确区分为以下三类（允许并存或标为证据不足）：

| 归因类别 | 判断特征 | 对应的 PD 改进方向 |
| --- | --- | --- |
| **1. 原则未进入决策** | 行为发生前无相关模式登记，或登记的 `decisionBasis.principles` 未引用本应适用的有效原则 | 调整原则触发条件、提升提醒敏感度、或将软原则升级为 Rule Policy 规则 |
| **2. 决策权衡偏差** | 原则已进入 `decisionBasis`，但 Agent 在方案取舍或原则冲突裁决中选错了方向（如让渡了不该让渡的底线） | 修订原则措辞/适用边界、在规则上增加针对性追问（`customChecks`）、或升级为 `consult` 请示模式 |
| **3. 知行分裂（决策对、动作偏）** | `decisionBasis` 与模式承诺符合预期，但紧随其后的行动轨迹偏离了自身承诺（命中 `decision_action_mismatch` 或范围越界） | 收紧范围检查（`scope.enforce`）、提升规则执行档位（如提醒升级为拦截），或记录为宿主执行可靠性证据 |

### 5.2 严守“无事后信息泄漏”（No Hindsight Leakage）

- 历史诊断回放与决策点评测时，只能读取**该决策点 `t_declare` 之前（含当时）**已经存在的原则版本与模式登记；
- 绝不得把事后发生的 Pain、Owner 纠正或 `decision_action_mismatch` 结论倒灌回早先的决策点评估中。

### 5.3 原则活性度量（Principle Effectiveness Signals）

基于 `ModeDeclaration` 中的 `decisionBasis` 与后续轨迹观测，PD 可按时间窗口（如近 7 天 / 近 30 天）为每条激活原则汇总以下纯事实指标，帮助 Owner 识别“活原则”与“僵尸原则”：

- **决策引用次数**：该原则在多少次真实模式登记中被引用（细分 `governing` / `supporting` / `overridden`）；
- **言行一致率**：引用该原则的决策中，后续轨迹未出现 `decision_action_mismatch` 且未触发同任务 Pain 的比例；
- **张力/让渡次数**：该原则被标为 `overridden` 的次数（高让渡率提示原则可能过严、边界过宽或与其他原则打架）。

---

## 6. Console 轻量呈现原则（简约但不简单）

遵循 `pd-console` 现有信息架构与极简阅读原则，**不新增顶层导航页或独立“决策中心”**：

1. **在现有活动/证据详情抽屉中呈现三段式证据链**
   当 Owner 查看某条行为偏差事件、Pain 诊断或规则判断记录时，若关联了模式登记，按时间顺序并排展示三小块：
   - **引用的原则**（带状态标签：已核实 / 冲突让渡 / 无适用原则）
   - **当时的决策依据**（模式名 + `rationale` + 如为重大决策则展开选择与放弃项）
   - **随后的真实行动**（关联的关键工具动作摘要，若有 `decision_action_mismatch` 则以温和的警示标签标出）
2. **在现有“生效情况（Activation）”规则/原则概览中复用指标条**
   每条激活原则的现有 7 天指标条中，可轻量化展示“近 7 天决策引用次数”与“存在冲突/知行偏差次数”，无数据时诚实显示 `0` 或 `—`，不造假。

---

## 7. 分阶段实施计划与验收标准

为保持风险可控与最小改动，分 3 个小阶段交付：

### 阶段 1：模式登记契约扩展与确定性校验（Core + Store）
- **改动范围**：
  - 扩展 `mode-declaration.ts` 支持 `decisionBasis` 字段与确定性校验（含 `principles` 上限、空数组允许、`overridden` 必配 `conflictResolution`）；
  - 更新 `sqlite-mode-declaration-store.ts` 持久化 `decisionBasis` 与 `declarationId`，保持对历史 V1 记录的向后兼容读取；
  - 更新模式引导提示词（5 个模式轻重有别：说明必填原则依据，明确“无适用原则可填 `[]`，不要编造”）。
- **验收标准**：
  - 全部 5 个模式均可通过 `pd mode declare` 提交含 `decisionBasis` 的登记；
  - 缺失 `rationale`、超长、引用超 8 条、`overridden` 却缺 `conflictResolution` 时均被纯函数校验器明确拒绝并指出字段路径；
  - `principles: []` 可正常通过校验；历史 V1 登记记录读取不报错。

### 阶段 2：轨迹绑定、确定性一致性观测与诊断接入（Host Runtime + Diagnostician）
- **改动范围**：
  - 实现同会话时间窗内的 `declarationId ↔ 后续工具调用/轨迹` 关联索引；
  - 实现三项确定性观测：`principle_ref_verification`、`decision_action_consistency`（产出 `decision_action_mismatch` 观测事件）、`principle_tension_observed`；
  - 在行为偏差归档与诊断器输入中纳入关联的 `decisionBasis` 与一致性观测，支持三类归因输出，且通过时间截断校验（无事后泄漏）。
- **验收标准**：
  - 引用不存在或未激活原则 ID 时，确定性标出 `unknown_id` / `inactive_or_hidden`，且不阻断宿主执行；
  - 声明 `read_only_first` 或 `await_owner` 后紧接着发起写文件调用时，稳定记录 `decision_action_mismatch` 观测事件，且不引入新的硬拦截；
  - 历史回放测试确认：截断时间点之后的纠正与偏差观测绝不泄漏进早先决策点视图。

### 阶段 3：Console 轻量三段式证据链与原则活性指标（pd-console）
- **改动范围**：
  - 在现有事件/诊断详情抽屉中增加“原则 → 决策依据 → 真实行动”三段式只读视图；
  - 在现有生效情况（Activation）原则概览中接入近 7 天决策引用与冲突/偏差计数。
- **验收标准**：
  - 不新增顶层导航项，保持现有极简阅读宽度与视觉层级；
  - 完整呈现真实数据，无关联决策记录的历史事件诚实显示为空/未登记状态，不伪造数据。

---

## 8. 风险与缓解

| 风险 | 表现 | 缓解机制 |
| --- | --- | --- |
| **Agent 敷衍填表 / 编造原则** | 为了通过登记随便编一个原则名，或每次把所有原则全填进去 | ① 限制最多引用 8 条；② 显式允许 `principles: []`；③ 用 `principle_ref_verification` 确定性核对原则真实性与可见性 |
| **填表过重拖慢干活** | 高频模式每次写长篇大论 | 仅 `decide` 模式保留完整多方案权衡，其余 4 个模式只需 1–2 句 `rationale`，且 `actionPosture` 为可选枚举 |
| **变成新的过度防御（程颐式卡死）** | 稍有偏差就弹窗拦截导致任务中断 | 本 SPEC 明确**零新增运行时硬拦截**；所有知行一致性检查均为后台观测与事后证据，硬拦截权仍完全归 Owner 审批的 Rule Policy 规则 |
| **历史数据与新字段不兼容** | 已有会话或旧版登记读取失败 | 保持 V1 登记向后兼容读取，缺失 `decisionBasis` 时诚实标记为“未记录”，不做猜测性回填 |
