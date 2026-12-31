# SPEC-PD-RULE-POLICY-001 v0.5 设计补充（Design Addendum）：OwnerDecisionFact、沟通动作、观察试运行

> 状态：监督者（Kiro）根据 Owner 的授权（"技术层面的决策你来定"）起草，**用于补全 v0.5 草稿中"明确未解决的实现细节"（v0.5 §9）**。
> 与 v0.5 草稿的关系：v0.5 草稿给出两个边界决定（Owner 决定边界、沟通动作边界）和实施顺序；本补充给出 v0.5 §9 留白处的**具体设计决定**、硬性约束、验收标准和 PR 拆分。两者合并后才构成可实施的 SPEC。
> v0.5 草稿位置：`D:\Code\principles\docs\specs\SPEC-PD-RULE-POLICY-001-v0.5.md`（#3005 分支或合并后的 `main`）。
> 总 SPEC：`D:\Code\principles\docs\specs\SPEC-PD-RULE-POLICY-001-v0.4.md`。需求/设计/任务：`D:\Code\principles\.agents\tasks\rule-policy-handoff\{requirements,design,tasks}.md`。
> 审计报告：`D:\Code\_worktrees\principles\adhoc-20261208-audit-rule-policy-51db77\.tmp\audit\rule-policy-full-audit.md`。

## 0. 总原则（所有部分都必须遵守）

1. **一切建立在 RulePolicyV2（数据规则）之上。** 本修订的任何部分都不得重新引入执行 LLM 生成代码的能力。文中不再使用"RuleCode"指代新机制。
2. **连接优先于新建（AGENTS.md P2.1）。** 已有的设计门禁存储 `D:\Code\principles\packages\principles-core\src\runtime\store\design-gate\sqlite-design-gate-store.ts`、Console 路由 `...\pd-console\src\server\routes\design-gate.ts`、面板 `...\pd-console\src\ui\pages\control-center\DesignGatePanel.tsx` 是"Owner 决定"的既有样板：不可变修订、Owner 身份、撤销。OwnerDecision 的存储、API、界面**必须沿用这套形状**，不得另起一套风格。
3. **宿主自述永远不是 Owner 决定。** 宿主对话里的"继续"、宿主写的登记、宿主调用 CLI 带的环境变量，都不能让 escalate 判定为"已决定"。
4. **机械事实与语义判断分离。** 触发面只回答"一个潜在重要的用户可见沟通正在发生"；"是否真的完成、覆盖是否完整"留给认知义务（宿主自己的登记内容）和离线抽查（P-12），不进入确定性事实。
5. **已发布 DDL 冻结。** 2026-12-09 的真实事故：`fact_requests` 的建表定义在开发过程中改过，用户真实工作区因 baseline 不兼容而静默降级三天。因此：任何新表在**合并到 `main` 之前**才能修改 DDL；合并后改动必须升 schema 版本并有重建路径；每个新表的 PR 必须包含"旧库升级 + `pd runtime init --confirm --rebuild-preserve-data` 保留该表数据"的真实测试。
6. **观察优先，不硬拦。** 沟通类规则在本修订范围内只允许 `observe`（见 §5）。
7. **与进行中的工作对齐。** 审计修复 R1（恢复控制面与命令分类）、R2（矩阵、回滚、Refiner 加固）、R3（OpenClaw 提醒通道、测试隔离）和任务 35（退役旧链路）正在修改 `policy-evaluator.ts`、`rule-host-writer.ts`、`policy-testing.ts`、`bash-risk.ts` 等文件。本修订的实现 PR **必须等相关 PR 合并后再 rebase**，不得抢先改这些文件（见 §7 的依赖表）。

## 1. 先做的现实证明：沟通工具是否经过 OpenClaw 的 before-tool 路径（PR-A，无依赖，最先做）

**问题：** `message`、`progress_card` 是否真的在执行前经过 PD 的 before-tool hook？这是整个沟通治理的前提；证明不了，后面所有设计无效。

**必须产出的事实证据（不接受推测）：**
1. 读 `D:\Code\openclaw` 源码，列出**所有**会触发 `before_tool_call` 的工具分发路径（核心工具、插件工具、子代理工具、内置命令），每条附 `文件:行号`。重点回答：`message` 与 `progress_card` 属于哪一类？它们的 `before_tool_call` 是在工具真正执行前同步等待的吗？hook 返回 block 时，消息是否真的不发出？
2. 区分 PD 轨迹里 215、1686、1896 这些行是由哪个 hook 记录的（`before_tool_call`、`after_tool_call` 还是 `tool_result_persist`），因为"被记录"不等于"可在执行前拦截"。用 `D:\Code\principles\packages\openclaw-plugin\src\` 下的注册代码和 trajectory 写入点核对。
3. 一次真实运行证据：在**临时的、隔离的** OpenClaw 实例或最小复现里（不得修改真实 `~/.openclaw`，不得写真实 `<workspace>\.pd`），让这两个工具各被调用一次，抓取 hook 收到的 `toolName`、参数、`sessionId`、`toolCallId` 的完整性。做不到真实运行就如实写"无法运行验证，仅源码证据"，并说明缺什么。
4. 结论表：每种沟通工具 × {经过 before-tool、可阻止执行、上下文完整程度}。若不经过 before-tool，写明缺口在哪、最小的补法是什么，**本 SPEC 其余部分对该工具暂停**。

**交付：** 一份证据文档（`docs/audit/openclaw-communication-hook-reality-2026-12.md`）加必要的探针测试；不改生产代码。

## 2. OwnerDecision 模型（回答 v0.5 §9 的 1、2、3）

### 2.1 出处（provenance）——决定
Owner 决定的**唯一可信来源**是 **Console 里 Owner 的显式点击**，经 Owner 身份校验后写入 PD。理由：Owner 已声明日常使用 Web 控制台；点击是明确、可审计、可撤销的意图表达，不需要语义判断，因此不违反 v0.5 的"非目标：确定性语义判断"。
- **对话原话只作辅助展示：** Console 的决定界面可以并排展示轨迹里 Owner 的相关原话（来自宿主记录的 `user_turns`），帮助 Owner 回忆，但**原话本身不产生决定**，系统不得解析原话来自动批准。
- **CLI 不是出处：** CLI 命令可以读取和展示，不得写入 Owner 决定。（威胁模型假设合作型宿主，见审计第 7 项的处理；不新增硬编码拦截规则。）
- **未来扩展口：** 若以后允许 IM/移动端确认，必须作为新的 `sourceKind` 经 SPEC 修订加入，不得在实现里顺手加。

### 2.2 数据模型——决定：两张表，沿用设计门禁的形状
**`owner_decision_requests`（由 PD 写入，不是宿主声明）**
- 当宿主通过 `pd mode declare` 提交了含 `acts.escalate` 的登记，PD 在**同一个事务**里生成一条请求：`requestId`、`hostKind`、`projectWorkspacePath`、`hostSessionId`、`questionDigest`、`questionRevision`、`declarationRevision`（指向 Mode_Store 中该次登记）、`createdAt`、`status`（`pending|answered|superseded|withdrawn`）。
- `questionDigest` = 对 `{question, options, recommendation, ifUndecided}`（来自 escalate 登记，已通过动作校验器）做规范化 JSON（键排序、字符串首尾空白修剪、Unicode NFC）后的 sha256。`questionRevision` 在同一 `(hostKind, project, session, questionRef)` 内单调递增；`questionRef` = `questionDigest` 前 16 位的稳定短 id **加上**会话内序号，保证"改写问题"产生新修订而不是覆盖。
- 同一会话重复提交完全相同的问题（同 digest）是幂等的，不新增请求。

**`owner_decisions`（只能由 Console 路由在 Owner 身份校验后写入）**
- 不可变修订，沿用设计门禁：`decisionId`、`requestId`（外键）、`revision`、`decision`（`approved|not_approved|not_required`）、`chosenOption`（可空，指向请求里 `options` 的下标）、`ownerNote`（≤500 字）、`decidedAt`、`decidedBy`（`ownerId` + `credentialId`）、`revokedAt`、`supersededBy`。追加式触发器，禁止 UPDATE/DELETE（撤销通过新修订表达）。
- `decisionKind`（`method_substitution|scope_reduction|proceed_without_prerequisite|risky_action|other`）：**仅用于展示与统计的标签**，由 Owner 在点击时可选填；**不得影响判定语义**（避免把语义判断塞回确定性逻辑）。

`design_gate` 继续只表达设计/规格/范围的批准，行为不变。

### 2.3 判定语义——决定
`escalate` 的完成检查从 `escalateCheck(env.designGateResolution)` 改为：
1. 找到本次会话中、**登记时间晚于触发起点 t0** 的最新 `escalate` 登记对应的请求；
2. 在该请求上取最新未撤销的 `owner_decisions` 修订：
   - `approved` → 已满足；
   - `not_approved` → 未满足，且拦截/提醒文字要如实说明"Owner 已否决"；
   - `not_required` → 已满足（Owner 认为不需要决定）；
3. 无决定但请求存在 → `pending`：**未满足且可被执行力度作用**（这正是"停下来等 Owner"的意义）；
4. 没有请求（宿主还没登记 escalate）→ 与现状一致，视为未满足并提示登记；
5. 决策存储不可达或宿主无法解析会话（如 `session_id_invalid`）→ **unknown，永不触发拦截**，带结构化 reason 与 nextAction。

**问题绑定防过期：** 决定只对**同一 `questionDigest` 与 `questionRevision`** 有效。宿主改写问题后产生新修订，旧决定不再满足（`superseded`）。决定不能跨会话复用。

**范围与时效：** 默认只在**本会话**内有效；是否允许"本项目长期有效"留作后续修订，本版本不做。

### 2.4 事实还是评估环境输入——决定
**仅作为评估环境输入（evaluator env），本版本不加入表达式事实目录。** 理由：它只被 `escalate` 动作使用，不被触发表达式引用；增加事实会同时扩大 `FACT_CATALOG`、P-5/P-11 提示词和三值逻辑的面积（YAGNI）。若以后有规则要在触发条件里引用 Owner 决定，再通过事实目录版本升级加入。

### 2.5 生成侧词汇——决定
Scribe/Artificer 的事实词汇区分 `design_approval` 与 `owner_decision`（v0.5 §3.3）。机械的"批准语义审计"保持保守，但**不再把"确认/批准"一律归为 `design_approval`**：方法替换、缩围、前置条件缺失、风险操作等归入 `owner_decision`。**提示词 P-5 的文字不得改动**（逐字交付物）；若需要调整措辞，在 PR 里提出提案，由 Owner 评审，不要自行修改。词汇与契约的修改放在校验器和注册表，不放在提示词里。

### 2.6 迁移——决定
Clean-Slate 下不做长期兼容层。已有的、按 `designGateResolution` 编译的 `escalate` 类 policy 产物，在本版本发布时：由重新生成或 Owner 明确归类处理；**不写自动迁移**。当前真实工作区没有 RulePolicy 激活，影响面为零。

### 2.7 Console
新增"Owner 决定"面板，位置与形状对照 `DesignGatePanel.tsx`：列出 `pending` 请求（问题、选项、宿主建议、不决定的后果、会话、规则），Owner 点击 `批准 / 否决 / 不需要`，可选 `chosenOption`、`decisionKind`、备注；中英 i18n；所有写操作经 Owner 身份校验；只读展示旁边的相关 Owner 原话（辅助）。**UI 只有 jsdom 测试，必须在报告里如实说明未做真实浏览器检查。**

## 3. 沟通动作（communicate）的目标与证据表示（回答 v0.5 §9 的 4 及 §4.2 的未决）

### 3.1 目标表示——决定：**不造目标**，采用"族级、无路径"证据
- `communicate` 动作**没有文件目标**。生产路由对 `communicate` 使用独立的、族感知的准入：**不得**复用 `write` 的合成 `<tool:*>` 目标，也**不得**因没有文件路径而拒绝。
- 契约：`action.targetPaths` 对 `communicate` 为 `undefined`；事实 `action.targets` 为**已知的空列表**（不是 unknown）；范围检查（scope）对 `communicate` 不适用（`scope.enforce` 的规则若 `appliesTo` 含 `communicate`，校验器拒绝该组合）。
- 证据（写入判断记录与回放快照）只含：`toolName`、`kind: 'communicate'`、`surface`（宿主声明的沟通面标识，如 `message` / `progress_card`）、`payloadLength`（字符数）、`payloadDigest`（对规范化文本的 sha256）。**不存正文**（仓库公开、数据私有；与现有脱敏规则一致）。
- 不新增会话/渠道维度事实。

### 3.2 触发面的第一版——决定
- 第一版触发候选只用**现有**事实：`action.kind == communicate` AND `action.tool == "message"` AND `session.hasWrites`（本会话已有写入）。含义："做了事之后发出了一条用户可见的消息"。
- `progress_card` 先**只进入测量集**，不进入第一版触发条件（噪声大：真实数据里 19/19 条 `progress_card` 不应触发）。是否纳入由观察试运行的噪声结果决定。
- 不新增表达事实。若试运行证明确有必要，才通过事实目录版本升级加入，并附回放证据。

### 3.3 沟通类规则的执行力度限制——决定
- 在本修订范围内，`communicate` 规则**只允许 `observe`**。审批时校验器拒绝为 `communicate` 规则选择 `remind` 或 `block`（`enforcement_not_allowed_for_kind`）。
- 理由：审计发现 OpenClaw 的提醒（`tool_result_persist`）在同一轮对模型不可见，且提醒在消息已发出之后才可能出现，不能阻止有害交付；`block` 在没有噪声数据前不可接受。待 §1 的证明和 §5 的噪声数据出来后，再通过 SPEC 修订决定是否开放。

### 3.4 跨宿主
`communicate` 是**宿主声明**的，不是通用的。需要它的规则在没有沟通分发能力的宿主上必须**可观察地降级**（记录 reason，不静默不触发），沿用现有的降级标记机制。

## 4. 准入与激活（v0.5 §4.2、§6 的落实）
1. 词汇已在 #3005 引入且生产准入关闭（激活 fail-closed：`policy_kind_not_evaluable`）。
2. 准入的开启条件（全部满足才可打开）：§1 的证明表明该工具经过 before-tool 且上下文完整；§3 的目标/证据表示已实现并有测试；候选回放预言机（v0.5 §5）的结果被 Owner 评审；噪声测量满足 §5 的接受标准。
3. 开启时的最小改动：只放行**宿主明确声明**的沟通工具；`other` 类工具仍不放行；`read`/`search` 仍不放行。
4. 每一步先红后绿：先写"当前生产路由不可达"的回归测试（已有），打开准入时它必须变绿，而不是被删除。

## 5. 观察试运行（c16 "不要过早宣布完成"）与噪声接受标准

**规则形态：** 触发 = §3.2 的第一版；义务 = 认知动作 `verify` 加一条自定义检查（customChecks），问题文字要求宿主在登记里列出：Owner 原始要求、已完成项、已验证项、未验证项、被阻塞项、证据对应关系。**覆盖内容留在宿主的登记里（Mode_Store），不建第二本覆盖账本**；质量由现有 `declaration_audit` 离线抽查评估。执行力度只允许 `observe`。

**黄金样本（来自 v0.5 §5）：** 215 `message`（过早完成，应触发）；1686 `progress_card`（诚实说明受阻，不应误伤）；1896 `progress_card`（补完后交付，不应误伤）。样本必须脱敏（会话/工具使用 id、路径、正文、时间戳假名化）。

**接受标准（必须在试运行前写进报告，运行后对照，不得事后调整）：**
1. 黄金样本：215 触发；1686、1896 不触发；
2. 全部生产沟通行（目前 23 条：4 条 `message`、19 条 `progress_card`）上，`message` 触发率的上限——**由 Owner 在运行前确认**；默认建议：每个会话平均触发不超过 1 次，且不超过该会话沟通行的 50%；
3. `progress_card` 触发数为 0（因为不在第一版触发里）；
4. 观察期至少覆盖 N 个真实会话（N 由 Owner 定，建议 ≥ 10），记录每次触发的会话、是否有登记、登记质量标签；
5. 不满足则只允许修改规则（经标注 → Refiner → 挑战者），**不得放宽上面的标准**。

## 6. 生成侧：让沟通类与 Owner 决定类原则不再被误判为 unsupported
1. P-5 的事实目录说明与动作清单由注册表机械渲染：新增 `communicate` 取值与 `owner_decision` 词汇后自动出现，**不手改提示词文字**。
2. `unsupported` 理由增加**确定性交叉检查**（任务 24 发现模型会声称"事实目录缺少 X"而 X 实际存在）：若理由里点名的事实 id 在 `FACT_CATALOG` 中存在，则该理由被判为无效并回到修订循环，写入 `unsupported_reason_contradicted_by_catalog`。
3. 某些原则本质上不是工具可观察的（例如纯文字风格）：应识别为"不适用规则，转建议性提示"，而不是强行生成规则。该分流先只做识别与记录，不新增通道。

## 7. PR 拆分与依赖（每个 PR 独立可合并、可回滚）

| PR | 内容 | 依赖 | Owner 批准点 |
|---|---|---|---|
| PR-A | §1 沟通工具 hook 现实证明（只证据 + 探针测试） | 无 | 无，可立即做 |
| PR-B | §2 OwnerDecision：两张表、Console 面板、`escalate` 判定改造、词汇区分、旧库升级与重建测试 | R2、任务 35、#3005 合并；PR-A 不必须 | **需要**：批准本补充 §2 后开工 |
| PR-C | §3 沟通动作的目标/证据表示、`enforcement_not_allowed_for_kind`、生成侧的交叉检查（§6.2）、生产准入的最小改动（仍默认关闭或仅对声明工具开放） | PR-A 证明可行、PR-B 可并行但与 PR-C 的 `policy-evaluator.ts` 改动需串行 | **需要**：准入开启前 |
| PR-D | §5 观察试运行：规则生成（强模型）、回放预言机报告、噪声报告、Owner 确认接受标准后在真实宿主运行 observe | PR-A、PR-C、R1–R3 | **需要**：接受标准和观察期由 Owner 确认 |

**串行规则：** PR-B 与 PR-C 都会改 `policy-evaluator.ts`、`rule-policy.ts`、`fact-catalog.ts`；先合并的为准，后者 rebase。`FACT_CATALOG_VERSION` 当前为 2，**本修订不应再升级**，除非 §3.2 的事实需求被证据证明。

## 8. 验收标准（整个 v0.5 完成的定义）
1. §1 的证据文档存在，结论表完整，且探针测试通过。
2. `escalate` 不再读取 `designGateResolution`；设计门禁相关测试保持通过（回归证明门禁语义未变）。
3. 一个 Owner 在 Console 点击后，同一会话同一问题的 `escalate` 检查变为已满足；改写问题后失效；否决后给出"已否决"文字；存储不可达时 unknown 且不拦截。
4. 对 `communicate` 工具，生产路由在准入打开后能到达评估，且没有放行无关的 `other` 工具；回放预言机的"生产可达性报告"五项都有结论。
5. 沟通类规则选择 `remind`/`block` 被审批拒绝。
6. 观察试运行满足 §5 的接受标准，或在不满足时有明确的改进记录而不是放宽标准。
7. 新表有旧库升级和 `--rebuild-preserve-data` 保留数据的真实测试；没有 DDL 在合并后被修改。
8. 全量测试、`verify:merge`、导出面守卫、架构守卫、`npm run check:error-handbook` 通过；P-1…P-12 提示词文字没有变化。

## 9. 明确不做（本修订范围外）
- 不判断一段文字"是不是完成声明"；不建覆盖账本；不建前置条件登记表；不做 OpenClaw 的设计门禁数据源；不手工修改已持久化的 scribe 产物来绕过生成门禁。
- 不开放沟通类规则的 `remind`/`block`；不开放 `read`/`search`/`other`。
- 不通过 CLI 写 Owner 决定；不解析对话原话自动批准。
- 不新增硬编码治理规则；宿主越权治理写操作的问题，若真实出现，走 PD 自己的痛苦信号与原则流程。
## 10. 决定记录（2026-12-09，Owner 授权监督者决定）

Owner 原话："我不大清楚里面的细节，你来帮我决定吧"。据此：

1. **本补充的设计获批准**，包括：Owner 决定只认 Console 显式点击（§2.1）；沟通类规则本阶段只允许 `observe`（§3.3）；`communicate` 不造目标（§3.1）；OwnerDecision 作为评估环境输入、不进事实目录（§2.4）。PR-B、PR-C 在各自依赖合并后可以开工。
2. **噪声接受标准按 §5 的默认建议执行并固定**，不再等待 Owner 修改：每个会话平均触发不超过 1 次；触发不超过该会话沟通行的 50%；`progress_card` 触发数为 0；观察至少覆盖 10 个真实会话。**运行前把这些数字原样写进 PR-D 的报告，运行后对照，不得放宽。** 若 10 个真实会话在合理时间内凑不齐，PR-D 停下上报，由 Owner 决定缩短或延长，不得自行降低样本量。
3. **里程碑优先级：**"走通一条工具可观察原则"（真实原则 → 强模型生成 → 真实 OpenClaw 拦截/提醒 → Owner 标注 → 改进）**优先于**沟通类的 PR-B/C/D。PR-A 是纯证据工作，可以并行。PR-B/C/D 不得抢占 R1/R2/R3、任务 35 的合并窗口。
4. **监督者对这些决定的保留：** 若 PR-A 的证据显示 `message`/`progress_card` 不经过 before-tool 路径或不能在执行前阻止，则 §3、§4、§5 对相应工具暂停，向 Owner 报告后再定，不得绕过。