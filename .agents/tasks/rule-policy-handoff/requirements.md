# Requirements Document

## Introduction

本功能让 PD 成为在 Owner 原则指导下逐步变好的行为治理层。PD 内置一组认知动作；规则由 LLM 用 PD 的规则表达式写成，读取 PD 提供的事实，决定何时要求宿主先完成哪些认知动作。规则有三档执行力度（观察、提醒、拦截），会话内可从提醒升级为拦截，并允许有额度的申辩。每次判断都进入判断记录；Owner 的标注变成规则的永久测试用例；LLM 依据记录提出改进版，与当前版本并行试跑，由 Owner 批准替换。规则由 PD 判定器在进程内求值，不执行任何 LLM 写的代码。

权威来源：`.agents/tasks/rulecode-behavior-pattern-feasibility-2026-12-05/SPEC-PD-RULE-POLICY-001-v0.4.md`（下称"总 SPEC"）。两者冲突时以总 SPEC 为准，并回写修正本文件。

Requirement 1 与 Requirement 16 属于阶段 1，已实施（PR #2929），内容不变。

## Glossary

- **PD**：Principles Disciple，本仓库实现的 Owner 治理系统。
- **Host**：宿主智能体运行时，包括 Codex、OpenClaw、WorkBuddy。
- **Host_Agent**：在 Host 内执行任务的 AI 智能体。
- **Owner**：PD 的治理决策者。
- **RuleHost_Gate**：`packages/host-runtime/src/production-rulehost-gate.ts` 中的共享生产拦截路径。
- **Context_Provider**：为 RuleHost_Gate 提供 RuleContextV2 的宿主组件。
- **History_Builder**：`packages/host-runtime/src/behavior-history.ts` 中的历史窗口组装逻辑。
- **sessionWriteTargets**：本会话此前 write 类工具涉及的不同目标数下限加上当前目标。下限只计入"能证明所在目录"的历史目标。
- **可证明目录的目标**：历史 trajectory 行中以项目相对路径形态存储的写入目标。`<path:basename>` 形态与被截断的文件头目标属于"无法证明目录"，不计入下限，也不当作豁免或非豁免。
- **Cognitive_Act**：PD 内置的认知动作：`clarify`、`investigate`、`weigh`、`anticipate`、`diagnose`、`scope`、`verify`、`escalate`。
- **Act_Registry**：core 中的认知动作注册表：提示词文字、产出字段、结构校验、可信等级、状态预设。
- **Custom_Check**：规则挂在某个 Cognitive_Act 上的原则相关追问，Host_Agent 登记时必须回答。
- **Mode_Declaration**：Host_Agent 登记的一次工作状态记录（ModeDeclarationV1）。
- **Waiver**：Host_Agent 对一次规则触发的申辩记录，带理由。
- **Modes_Dir**：`<项目目录>/.principles/modes/`。
- **Mode_CLI**：`pd mode declare`、`pd mode waive`、`pd mode show` 命令。
- **Mode_Store**：`mode_declarations` 表及其 core store，保存登记与申辩。
- **Recovery_Control_Registry**：`RECOVERY_CONTROL_SURFACES` 注册表及宿主侧识别逻辑。
- **Recovery_Marker**：RuleHostInput 上的 `action.recoveryControl` 标记。
- **Fact_Catalog**：PD 维护的、带版本的事实目录；每个事实有 id、类型、人话标签与可用性。
- **Fact_Assembler**：host-runtime 中按需计算 Fact_Catalog 事实的组件。
- **Command_Classifier**：基于现有 `bash-risk` 切分器的命令分类函数，输出 `vcs_commit`、`vcs_publish`、`vcs_rewrite`。
- **Rule_Expression**：PD 的规则表达式，JSON 语法树形式，只能读取 Fact_Catalog 事实。
- **Expression_Checker**：Rule_Expression 的类型与上限检查函数。
- **Expression_Interpreter**：按三值逻辑求值 Rule_Expression 的纯函数。
- **RulePolicyV2**：规则：适用动作、触发表达式、义务、执行力度、测试用例、原因说明。
- **Obligation**：规则的义务部分：要求的 Cognitive_Act、Custom_Check、新鲜度基准、范围检查。
- **Enforcement_Level**：执行力度：`observe`、`remind`、`block`。
- **Policy_Validator**：RulePolicyV2 的运行时校验函数。
- **Policy_Evaluator**：对一条 RulePolicyV2 与一次 RuleHostInput 给出判定的纯函数。
- **Message_Renderer**：把判定渲染成提醒文字、拦截文字与情况自评提示的纯函数。
- **Decision_Ledger**：`policy_decisions` 判断记录及会话级计数。
- **Policy_Label**：对一次判断、一个会话或一次登记的标注，actor 为 Owner 或离线审查。
- **Test_Runner**：对规则运行测试用例的纯函数。
- **Replay_Engine**：用历史 trajectory 重建事实并逐次判定的纯函数。
- **Strictness_Budget**：工作区级严格度（宽松、适中、严格）及其打扰上限。
- **Artificer**：现有的规则生成阶段。
- **Rule_Evaluator_Stage**：现有的语义评审阶段。
- **Refiner**：依据 Decision_Ledger 提出规则改进版的 LLM 阶段。
- **Challenger**：与当前版本并行在 shadow 中试跑的改进版规则。
- **Approval_Path**：code_tool_hook artifact 的 Owner 审批与激活流程。
- **Card_Renderer**：把 RulePolicyV2 渲染为人话卡片的纯函数。
- **Prompt_Injector**：各宿主现有的提示词注入入口。
- **Advisory_Channel**：宿主侧把提醒交给模型而不阻止调用的通道。
- **OpenClaw_Gate**：`packages/openclaw-plugin` 中的 before_tool_call 拦截与文案生成。
- **Console**：`packages/pd-console` 的 Owner 界面。
- **Fact_Request**：Artificer 或 Refiner 提出的、Fact_Catalog 尚不支持的事实需求记录。
- **Legacy_Code_Path**：执行 LLM 生成代码的旧链路。
- **Exempt_Prefix**：相对项目根的路径前缀；匹配的目标不参与写入计数与范围检查。
- **Builtin_Exempt_Prefix**：`.principles/modes/`，对所有 Host 生效且不可移除。
- **Target_Paths**：当前动作涉及的全部目标路径，经 RuleHost_Gate 规范化。

## Requirements

### Requirement 1: Session Write Target Count（会话写入目标计数）

**User Story:** 作为 Owner，我希望规则能可靠知道宿主在本会话已改动多少个文件，从而只在复杂任务上触发。

#### Acceptance Criteria

1. WHEN RuleHost_Gate 为一次工具调用请求上下文, THE Context_Provider SHALL 计算 sessionWriteTargets，计算范围为本会话当前调用之前的全部 trajectory 行，不受历史窗口长度限制，且只计入可证明目录的历史目标；无法证明目录的历史目标不计入。
2. THE Context_Provider SHALL 在 sessionWriteTargets 中把一个多文件补丁的每个可确认且可证明目录的目标分别计数；补丁文本中含 `___TRUNCATED___` 的文件头行所对应的目标 SHALL 被丢弃。
3. THE Context_Provider SHALL 在计算 sessionWriteTargets 时排除 outcome 为 `blocked` 的行。
4. THE Context_Provider SHALL 在计算 sessionWriteTargets 时排除匹配 Exempt_Prefix 的可证明目录的目标，并且 SHALL 不把无法证明目录的历史目标计入，使 lowerBound 始终不高于会话内非豁免写入目标的真实数量。
5. WHILE 历史窗口状态为 `unavailable`, THE Context_Provider SHALL 仍然提供 status 为 `available` 的 sessionWriteTargets 下限值。
6. IF 会话级查询失败, THEN THE Context_Provider SHALL 返回 status 为 `unavailable` 的 sessionWriteTargets，并附带结构化 reason。
7. WHILE 历史窗口状态为 `unavailable`, THE validateRuleContextV2 SHALL 接受合法的 sessionWriteTargets，并继续拒绝非 null 的精确计数字段。

### Requirement 2: Cognitive Act Registry（认知动作注册表）

**User Story:** 作为 Owner，我希望 PD 有一组定义清楚、提示词写好的认知动作，并能按原则附加追问，从而规则既通用又贴合我遇到的具体问题。

#### Acceptance Criteria

1. THE Act_Registry SHALL 定义八个 Cognitive_Act，每个包含中文与英文的名称、标题、一句话说明、要做的事、不要做的事与产出字段骨架。
2. THE Act_Registry SHALL 为每个 Cognitive_Act 提供产出校验函数，校验字段齐全、类型正确、字符串非空且不超过长度上限、数组元素合法、无未知字段与原型污染键。
3. THE Act_Registry SHALL 把 `escalate` 标记为只能由 Owner 决定满足，其余七个标记为 Host_Agent 登记即可满足。
4. THE Act_Registry SHALL 带版本号；THE 提醒文字、拦截文字、卡片与情况自评提示 SHALL 只从 Act_Registry 取得动作文字。
5. THE Act_Registry SHALL 提供状态预设：`plan` = investigate + scope；`decide` = clarify + investigate + weigh + anticipate；`diagnose` = diagnose；`accept` = verify；`consult` = escalate。
6. WHEN 规则为某个 Cognitive_Act 附加 Custom_Check, THE 该动作的产出校验 SHALL 要求产出中 `customAnswers` 对每个 Custom_Check id 给出 1 到 1000 字符的回答。

### Requirement 3: Mode Declaration Document（状态登记格式）

**User Story:** 作为 Host_Agent，我希望用一份结构清楚的文件登记我进入的状态和每一步的产出，从而让 PD 判断我已完成该做的思考。

#### Acceptance Criteria

1. THE ModeDeclarationV1 校验函数 SHALL 只接受包含 `version: 1`、`situation`（class 为 `routine`、`substantial`、`high_stakes`、`blocked`、`closing` 之一，reason 为非空字符串）、`mode`（1 到 40 字符）与 `acts`（至少一个 Cognitive_Act 产出）的对象。
2. THE ModeDeclarationV1 校验函数 SHALL 用 Act_Registry 的产出校验函数逐个校验 `acts` 中的产出，并拒绝 Act_Registry 中不存在的动作 id。
3. IF 登记内容含未知字段、原型污染键或整体超过 32KB, THEN THE ModeDeclarationV1 校验函数 SHALL 拒绝并给出字段级错误。
4. IF `acts.scope.inScope` 中任一项规范化后等于项目根或位于项目根之外, THEN THE ModeDeclarationV1 校验 SHALL 拒绝该登记。

### Requirement 4: Mode Commands（状态登记与申辩命令）

**User Story:** 作为 Host_Agent，我希望用一条命令登记或申辩，从而被提醒或被拦后能继续工作。

#### Acceptance Criteria

1. WHEN Host_Agent 运行 `pd mode declare` 且全部校验通过, THE Mode_CLI SHALL 在 Mode_Store 写入一条新 revision，并输出 revision、digest、已登记的动作 id 列表与范围。
2. IF 登记文件 realpath 后不在 Modes_Dir 内或扩展名不是 `.json`, THEN THE Mode_CLI SHALL 拒绝登记且不写入 Mode_Store。
3. IF 登记内容未通过 ModeDeclarationV1 校验或未回答当前生效规则要求的 Custom_Check, THEN THE Mode_CLI SHALL 拒绝登记且不写入 Mode_Store，并在 reason 中列出缺少的回答。
4. IF 治理工作区的 trajectory 中不存在给定会话 id, THEN THE Mode_CLI SHALL 拒绝且不写入 Mode_Store。
5. WHEN Host_Agent 运行 `pd mode waive --rule <ruleId> --reason <text>`, 且该规则允许申辩、本会话申辩次数未达额度、理由为 20 到 1000 字符, THE Mode_CLI SHALL 写入一条 Waiver；否则 SHALL 拒绝且不写入。
6. WHEN Mode_CLI 拒绝, THE Mode_CLI SHALL 输出结构化 reason 与 nextAction。
7. WHERE 指定 `--json`, THE Mode_CLI SHALL 在 stdout 只输出一个可解析的 JSON 对象。
8. WHEN Owner 运行 `pd mode show`, THE Mode_CLI SHALL 只读展示指定会话的全部登记与申辩。

### Requirement 5: Mode Store（登记存储）

**User Story:** 作为 Owner，我希望宿主的每次登记与申辩都被可追溯地保存，从而能事后审查。

#### Acceptance Criteria

1. THE Mode_Store SHALL 只追加写入，每个项目目录与会话 id 组合的 revision 从 1 起严格递增，登记与申辩共用同一序列。
2. THE Mode_Store SHALL 把每条记录的 actor_kind 固定为 `host_agent`。
3. WHEN Mode_Store 写入记录, THE Mode_Store SHALL 先用现有证据脱敏器处理内容，再以脱敏后内容计算 digest。
4. THE Mode_Store SHALL 以与 trajectory 记录及 RuleHostInput 相同来源的会话 id 作为 host_session_id。
5. IF 会话 id 缺失、为 `unknown` 或为 `openclaw:session-unavailable`, THEN THE Mode_Store 与 Mode_CLI SHALL 拒绝该会话 id；THE OpenClaw_Gate SHALL 直接使用 `context.sessionId`，不得使用 `sessionKey`，也不得复用 `sessionKey ?? sessionId` 形式的身份 helper。

### Requirement 6: Declarations Are Never Blocked（登记与申辩不会被拦截）

**User Story:** 作为 Host_Agent，我希望写登记文件、登记和申辩的操作永远不会被规则拦下，从而不会陷入无法继续的状态。

#### Acceptance Criteria

1. THE Recovery_Control_Registry SHALL 包含 capability 为 `mode_declare`（`pd mode declare`）与 `mode_waive`（`pd mode waive`）的 CLI 恢复控制面。
2. WHEN 一次 shell 调用的完整命令是上述命令及其合法参数变体, THE RuleHost_Gate SHALL 设置对应的 Recovery_Marker。
3. IF 上述命令后拼接了其他命令, THEN THE RuleHost_Gate SHALL 不设置 Recovery_Marker。
4. WHILE 设计门禁事实为 `not_approved`, THE RuleHost_Gate SHALL 对带上述 Recovery_Marker 的调用放行。
5. THE Policy_Evaluator SHALL 对目标全部位于 Builtin_Exempt_Prefix 内的写入给出不触发，且 Builtin_Exempt_Prefix 不可被任何规则移除。

### Requirement 7: Fact Catalog（事实目录）

**User Story:** 作为 Owner，我希望规则能读到一组定义清楚、来源可靠的事实，从而规则既能写得准，又不会凭空猜测。

#### Acceptance Criteria

1. THE Fact_Catalog SHALL 定义总 SPEC §3.2 列出的事实，每个事实有 id、类型（布尔、数字、文本、文本列表、路径列表、时间、窗口）、中英文人话标签，并带版本号。
2. THE Command_Classifier SHALL 用现有 `bash-risk` 切分器对命令链逐段识别：`git commit` 为 `vcs_commit`；`git push`（非强推）、`gh pr create`、`gh pr merge` 为 `vcs_publish`；`git push --force` 类、`git reset --hard`、`git clean` 带 `-f` 为 `vcs_rewrite`；无法可靠解析时返回无法解析。
3. THE Fact_Assembler SHALL 只计算当前生效规则的表达式引用到的事实，且每次调用对会话事实与历史窗口各只读取一次。
4. THE Fact_Assembler SHALL 计算 `session.toolFailureStreak` 为当前工具从最近一次成功之后起算的连续 failure 次数，outcome 为 `unknown` 或 `blocked` 的行既不计数也不中断。
5. THE Fact_Assembler SHALL 计算 `session.previousHighImpactAt` 为本会话上一次 bashRisk 为 `dangerous` 或含 `vcs_rewrite` 的已执行命令的时间，`session.lastWriteAt` 为最近一次写入的时间。
6. IF 某个事实所需的数据读取失败、超过扫描上限或在当前宿主不可得, THEN THE Fact_Assembler SHALL 把该事实标记为不可得并附 reason，不得给出默认值。
7. THE RuleHost_Gate SHALL 为 execute 动作提供宿主派生的 `action.commandClasses`。

### Requirement 8: Mode State Fact（登记状态事实）

**User Story:** 作为 Owner，我希望判定时准确知道宿主在本会话完成了哪些动作、申辩了几次、被提醒了几次，从而执行力度按规则准确升级。

#### Acceptance Criteria

1. WHEN 至少一条已加载规则为 RulePolicyV2, THE RuleHost_Gate SHALL 读取 Mode_Store 与 Decision_Ledger 并填充 modeState。
2. WHEN Mode_Store 可读且本会话存在登记, THE RuleHost_Gate SHALL 把 modeState 设为 `declared`，给出每个动作最近一次登记的时间与 revision、最近一次登记的范围与自评类别、每条规则的申辩时间列表。
3. WHEN Mode_Store 可读且本会话不存在登记或申辩, THE RuleHost_Gate SHALL 把 modeState 设为 `absent`。
4. IF Mode_Store 或 Decision_Ledger 读取失败, THEN THE RuleHost_Gate SHALL 把 modeState 设为 `unavailable`，在本次调用中不对依赖它的规则作出提醒或拦截，并记录降级标记与 evaluationFault。
5. IF 会话 id 缺失、为 `unknown` 或为 `openclaw:session-unavailable`, THEN THE RuleHost_Gate SHALL 把 modeState 设为 `unavailable`、declareHint 设为 null。
6. THE RuleHost_Gate SHALL 在 modeState 中提供 declareHint 与 waiveHint：由宿主事件中的会话 id、治理工作区、项目目录与 `pd` 可执行路径拼成的完整命令，不得取自工具参数。
7. THE RuleHost_Gate SHALL 在 modeState 中为每条规则给出本会话内的提醒时间列表，供执行力度升级计算。

### Requirement 9: Rule Expression Language（规则表达式）

**User Story:** 作为 Owner，我希望 LLM 能用一种安全的表达式精确描述触发条件，从而规则不再受限于几个固定模板，也不会变成任意代码。

#### Acceptance Criteria

1. THE Expression_Checker SHALL 只接受由总 SPEC §3.3 列出的积木组成、读取 Fact_Catalog 中存在的事实、且类型匹配的 Rule_Expression。
2. IF Rule_Expression 超过 200 个节点、深度 12、字符串 200 字符、列表 50 项或历史计数窗口 100, THEN THE Expression_Checker SHALL 拒绝并指出超限位置。
3. THE Expression_Interpreter SHALL 按三值逻辑（真、假、未知）求值：不可得的事实为未知；`假 并且 未知` 为假；`真 或者 未知` 为真；`不是 未知` 为未知；任一操作数为未知的比较为未知。
4. THE Expression_Interpreter SHALL 是不做 I/O 的纯函数，求值步数有上界，对相同输入返回相同结果。
5. THE Expression_Interpreter SHALL 返回求值轨迹：结果为真时，列出使其为真的最小条件集合及其事实取值，供人话解释使用。
6. THE Card_Renderer 与 Message_Renderer SHALL 能把任意通过检查的 Rule_Expression 与求值轨迹渲染成中文与英文的人话说明。

### Requirement 10: Policy Evaluation（规则判定）

**User Story:** 作为 Owner，我希望规则由 PD 自己的代码按规则内容判定，从而行为完全由我看得懂的规则决定，并且不执行任何 LLM 写的代码。

#### Acceptance Criteria

1. THE Policy_Evaluator SHALL 是不做 I/O 的纯函数，结论为 `not_triggered`、`unknown`、`satisfied`、`waived`、`observe`、`remind`、`block` 之一。
2. WHEN 动作带有 Recovery_Marker 或动作类别不在规则的适用动作中, THE Policy_Evaluator SHALL 给出 `not_triggered`。
3. IF 写入动作的 Target_Paths 中任一目标未经证明或不在项目根内, THEN THE Policy_Evaluator SHALL 给出 `unknown`，reason 为 `target_unproven`。
4. WHEN 触发表达式结果为假, THE Policy_Evaluator SHALL 给出 `not_triggered`；WHEN 结果为未知, THE Policy_Evaluator SHALL 给出 `unknown`，且 `unknown` 永远不导致提醒或拦截。
5. WHEN 触发表达式结果为真且 Obligation 全部满足, THE Policy_Evaluator SHALL 给出 `satisfied`：Host_Agent 可满足的动作要求其最近一次登记晚于新鲜度基准时间（基准为"本会话"时只要已登记），且含全部 Custom_Check 回答；`escalate` 要求 designGate 为 `approved`。
6. WHEN 触发表达式结果为真、Obligation 未全部满足、且本会话存在晚于新鲜度基准时间的该规则 Waiver, THE Policy_Evaluator SHALL 给出 `waived`。
7. WHEN 触发表达式结果为真、Obligation 未全部满足且没有有效 Waiver, THE Policy_Evaluator SHALL 按 Requirement 12 的执行力度给出 `observe`、`remind` 或 `block`，并列出全部未满足的动作与 Custom_Check。
8. WHEN 规则开启范围检查、modeState 已登记范围，且写入动作去除豁免后的任一目标不在范围内, THE Policy_Evaluator SHALL 按执行力度给出 `remind` 或 `block`，reason 列出越界目标与更新指引。
9. THE Policy_Evaluator SHALL 把结论映射为 RuleHostResult：`block` 为 `decision: 'block'`；`remind` 为 `decision: 'allow'` 并带 `advisory` 文字；其余为 `decision: 'allow'` 且 matched 为 false。
10. THE RuleHost_Gate SHALL 在把 Target_Paths 与范围交给 Policy_Evaluator 前完成规范化：realpath、统一分隔符，在 win32 上统一大小写。
11. THE Policy_Evaluator SHALL 按路径段前缀判断范围与目录包含关系，使 `src/a` 不包含 `src/ab`。
12. THE RuleHost_Gate SHALL 为 RuleHostInput.action 提供宿主派生的 Target_Paths，多文件补丁包含全部目标。
13. WHILE 规则处于 shadow 模式, THE RuleHost_Gate SHALL 只记录 Policy_Evaluator 的结论而不影响 live 判决，也不送达提醒。
14. WHEN RuleHost_Gate 加载一条 RulePolicyV2 规则, THE RuleHost_Gate SHALL 先校验 artifact digest 与批准时一致、再用 Policy_Validator 与 Expression_Checker 校验，任一失败时跳过该规则并记录 evaluationFault；THE RuleHost_Gate SHALL 不为 RulePolicyV2 规则启动子进程或 vm。
15. THE Message_Renderer SHALL 生成的拦截文字包含：状态名称、原因说明、本次触发的人话解释、每个未满足动作的名称与要做的事、未回答的 Custom_Check、产出骨架、建议的登记文件路径与 declareHint，允许申辩时包含 waiveHint 与剩余额度；总长不超过 3000 字符，截断时优先保留状态名称、原因、触发解释、缺少的动作名称与登记命令。

### Requirement 11: Rule Policy Validation（规则校验）

**User Story:** 作为 Owner，我希望 LLM 产出的规则被严格校验，从而不会出现越界、夹带内容或无法测试的规则。

#### Acceptance Criteria

1. THE Policy_Validator SHALL 只接受 `version: 2`、适用动作为非空且无重复的动作类别列表、触发表达式通过 Expression_Checker 的 RulePolicyV2。
2. THE Policy_Validator SHALL 要求 Obligation 的 acts 为非空无重复的 Act_Registry 动作 id；Custom_Check 至多 3 个，每个挂在 acts 中的动作上，问题为 1 到 200 字符；新鲜度基准为"本会话"或 Fact_Catalog 中的时间类事实；`scope.enforce` 为 true 时 acts 必须含 `scope`。
3. THE Policy_Validator SHALL 要求执行力度的起始档位为 `observe`、`remind` 或 `block`；升级阈值为空或 1 到 5 的整数且只在起始档位为 `remind` 时允许；申辩额度为 0 到 3 的整数。
4. THE Policy_Validator SHALL 要求测试用例中至少有一个来源用例、两个正例与两个反例，每个用例的事实取值通过 Fact_Catalog 类型校验。
5. IF RulePolicyV2 含未知字段或原型污染键, THEN THE Policy_Validator SHALL 拒绝并给出字段级错误。
6. IF 原因说明为空、超过 300 字符，或包含反引号、换行、命令、绝对路径、批准声明样式内容, THEN THE Policy_Validator SHALL 拒绝。
7. IF 追加豁免前缀中任一项为绝对路径、含 `..` 段、含通配符或为空, THEN THE Policy_Validator SHALL 拒绝。

### Requirement 12: Enforcement Levels and Waivers（执行力度与申辩）

**User Story:** 作为 Owner，我希望规则可以先提醒、不听再拦，并允许 AI 有理由地申辩，从而在准确率不完美时也不会把 AI 卡死。

#### Acceptance Criteria

1. WHILE 规则起始档位为 `observe`, THE Policy_Evaluator SHALL 对未满足的触发给出 `observe`。
2. WHILE 规则起始档位为 `remind` 且升级阈值为空, THE Policy_Evaluator SHALL 对未满足的触发给出 `remind`。
3. WHILE 规则起始档位为 `remind` 且升级阈值为 N, THE Policy_Evaluator SHALL 在本会话内晚于新鲜度基准时间的该规则 live 提醒次数小于 N 时给出 `remind`，达到 N 时给出 `block`。
4. WHILE 规则起始档位为 `block`, THE Policy_Evaluator SHALL 对未满足的触发给出 `block`。
5. WHEN Policy_Evaluator 给出 `remind`, THE 宿主适配层 SHALL 经 Advisory_Channel 把提醒文字交给模型且不阻止调用；IF 该宿主没有可用的 Advisory_Channel, THEN THE 宿主适配层 SHALL 按 `observe` 处理并记录降级。
6. THE Mode_CLI SHALL 拒绝超过规则申辩额度的 Waiver。
7. THE 执行力度、升级阈值与申辩额度 SHALL 只由 Owner 在审批或修改规则时设定；Artificer 与 Refiner 只能给出建议值。

### Requirement 13: Decision Ledger and Owner Labels（判断记录与 Owner 标注）

**User Story:** 作为 Owner，我希望 PD 记下每条规则的每次判断和后续结果，并能让我标注对错，从而规则能从错误里学习。

#### Acceptance Criteria

1. WHEN Policy_Evaluator 给出 `unknown`、`satisfied`、`waived`、`observe`、`remind` 或 `block`, THE RuleHost_Gate SHALL 在 Decision_Ledger 写入一条记录：规则 id、artifact id、activation id、模式、宿主、会话、时间、表达式结果、结论、未满足项、求值轨迹与只含表达式引用事实的快照（不超过 4KB）。
2. THE RuleHost_Gate SHALL 为每条规则按会话累计适用动作的判定次数，作为触发率的分母，不为 `not_triggered` 逐条写记录。
3. THE Decision_Ledger SHALL 不保存工具参数原文；快照中的字符串经现有证据脱敏器处理。
4. WHEN Owner 标注一条判断为"拦对了"或"拦错了"，或标注一个会话为"该拦没拦", THE Decision_Ledger SHALL 写入一条 Policy_Label，actor 为 Owner，可附 1 到 500 字符的说明。
5. WHEN Owner 写入 Policy_Label, THE PD SHALL 用该判断或会话的事实快照生成一个测试用例并加入该规则的标注用例集，期望结果由标注决定。
6. IF Decision_Ledger 写入失败, THEN THE RuleHost_Gate SHALL 记录 warn 且不改变判决。
7. THE Decision_Ledger SHALL 只追加写入，并按可配置的保留期（默认 90 天）清理判断记录；Policy_Label 与标注用例不随保留期清理。

### Requirement 14: Test Runner and Replay（测试与回放）

**User Story:** 作为 Owner，我希望每条规则在批准前和每次改进时都被真实地测试，并能看到它在我过去的会话上会怎样表现，从而准确率是测出来的而不是猜出来的。

#### Acceptance Criteria

1. THE Test_Runner SHALL 对规则的每个测试用例调用 Policy_Evaluator，报告每个用例的期望与实际结果，任一不符时整体失败。
2. THE Replay_Engine SHALL 对治理工作区 trajectory 中的每个会话按时间顺序重建每次调用时的 Fact_Catalog 事实，调用 Policy_Evaluator，modeState 视为 `absent`，并报告来源用例是否触发、有适用动作的会话数、首次触发的会话数、触发会话占比与至多 5 个带人话解释的样例。
3. THE Replay_Engine SHALL 以只读方式打开数据库，不写入任何数据库或文件。
4. WHEN Owner 运行 `pd rule replay --artifact-id <id>`, THE Replay_CLI SHALL 输出 Replay_Engine 的结果；WHERE 指定 `--json`, THE Replay_CLI SHALL 在 stdout 只输出一个可解析的 JSON 对象。
5. WHEN 痛点原始轨迹可用, THE PD SHALL 从其决策点重建来源用例的事实；缺失的事实为未知，并在审批页注明。

### Requirement 15: Rule Generation Loop（规则生成循环）

**User Story:** 作为 Owner，我希望 LLM 像程序员一样写规则：写条件、写测试、看结果、修改，直到测试通过且打扰在预算内，从而我拿到的规则一开始就足够准。

#### Acceptance Criteria

1. WHEN Artificer 处理 code_tool_hook 任务, THE Artificer SHALL 输出 RulePolicyV2 草案（含测试用例与理由），或带结构化原因的 `unsupported`，原因为 `not_tool_observable`、`fact_unavailable` 或 `intent_unverified` 之一；原因为 `fact_unavailable` 时 SHALL 附一条 Fact_Request。
2. WHEN Artificer 输出草案, THE PD SHALL 运行 Policy_Validator、Test_Runner 与 Replay_Engine；IF 校验失败、任一用例失败、来源用例未触发或触发会话占比超过 Strictness_Budget, THEN THE PD SHALL 把结构化结果交给 Artificer 修改，至多 3 轮。
3. WHEN Artificer 输出 `unsupported`, THE Artificer SHALL 不生成 artifact，并把任务状态与原因写入现有任务记录，原则保留在 prompt 通道。
4. THE Artificer SHALL 不生成 implementationCode，并在同一变更中删除自由代码生成分支。
5. THE Rule_Evaluator_Stage SHALL 以规则、意图契约、卡片文字、测试与回放结果为评审输入，检查触发条件是否忠于原则、义务是否为必需的最少集合、Custom_Check 是否来自痛点、建议的执行力度是否与打扰程度相称、原因说明是否有原文依据。
6. IF 一个待审批的 code_tool_hook artifact 缺少合法 RulePolicyV2 或测试未通过, THEN THE Approval_Path SHALL 拒绝审批，reason 为 `policy_missing` 或 `policy_tests_failed`。本条只适用于新的审批；已处于 active 或 shadow 的存量 code 类激活继续按现有路径运行。
7. WHEN Owner 审批规则, THE Approval_Path SHALL 展示规则卡片、测试结果、回放结果与建议的执行力度，并由 Owner 确定起始档位、升级阈值与申辩额度。

### Requirement 16: History Availability Fixes（历史可用性修复（独立交付））

**User Story:** 作为 Owner，我希望历史记录不再因为个别字段整段失效，从而依赖历史的规则能正常工作。

#### Acceptance Criteria

1. THE History_Builder SHALL 把 outcome 为 `unknown` 的行作为合法记录纳入历史窗口。
2. THE computeBehaviorFacts SHALL 在依赖 outcome 的计数中不计入 outcome 为 `unknown` 的行。
3. WHEN Codex Host 写入新的 trajectory 行, THE Codex Host SHALL 写入非空的 project_dir。
4. WHEN Host 写入新的 write 类 trajectory 行, THE 写入方 SHALL 以项目目录为路径收敛根脱敏 params_json，使位于项目目录内的目标以项目相对路径形式存储；位于项目目录之外的目标仍以 `<path:basename>` 形式存储。不改表结构，不回填历史行。

### Requirement 17: Calibration and Challenger（校准与挑战者）

**User Story:** 作为 Owner，我希望规则在积累足够证据后，由 LLM 提出改进版并与现行版本并行试跑，由我决定是否替换，从而规则越用越准。

#### Acceptance Criteria

1. THE PD SHALL 为每条 live 规则按滚动窗口计算触发率、遵从率、申辩率、Owner 标注的误判数与漏拦数。
2. WHEN 申辩率超过 30% 且申辩至少 5 次、误判至少 2 次、漏拦至少 1 次、触发率超过 Strictness_Budget，或 Owner 主动要求, THE PD SHALL 通过现有内化任务队列创建一个 Refiner 任务。
3. THE Refiner SHALL 读取当前规则、全部测试用例、误判与申辩样例（含理由与事实快照）、漏拦样例与指标，输出改进版与理由，或说明无法在现有事实下改进并附 Fact_Request。
4. WHEN Refiner 输出改进版, THE PD SHALL 运行 Policy_Validator、Test_Runner（含全部标注用例）与 Replay_Engine，并与当前版本对比；IF 任一标注用例或来源用例失败, THEN THE PD SHALL 拒绝该改进版并把结果交给 Refiner 修改，至多 3 轮。
5. WHEN 改进版通过检查, THE PD SHALL 以 Challenger 身份把它与当前版本并行在 shadow 中运行，持续 7 天或 50 次适用判定，以先到者为准。
6. WHEN Challenger 试跑结束, THE Console SHALL 向 Owner 展示对比：触发增减、标注用例结果、来源用例结果、Challenger 的触发样例；WHEN Owner 批准, THE PD SHALL 以 Challenger 替换当前版本并保留版本链；WHEN Owner 拒绝, THE PD SHALL 保留当前版本并把拒绝理由记为下一轮 Refiner 的输入。
7. THE PD SHALL 允许 Owner 把规则回滚到版本链中任一已批准版本。
8. THE Refiner SHALL 不改变执行力度、升级阈值与申辩额度，只能在提案中给出建议。

### Requirement 18: Declaration Credibility（产出可信度）

**User Story:** 作为 Owner，我希望 PD 能发现 AI 的登记是不是走过场，从而登记不会变成填表游戏。

#### Acceptance Criteria

1. WHEN Mode_Store 写入一条含 `investigate` 产出的登记, THE PD SHALL 计算引用核对分：findings 中引用的文件路径，在本会话登记之前的历史中被读取或搜索过的比例。
2. WHEN Mode_Store 写入一条含 `verify` 产出的登记, THE PD SHALL 计算命令核对分：checks 中声称运行的命令，在本会话最后一次写入之后出现在历史中的比例。
3. WHERE 规则开启 `requireEvidenceCrossCheck`, THE Policy_Evaluator SHALL 只在相应核对分大于 0 时认为该动作满足。
4. THE PD SHALL 按可配置比例（默认 20%）通过现有内化任务队列对登记做离线抽查，输出 `substantive`、`perfunctory` 或 `unclear` 的质量标签与理由，作为 actor 为离线审查的 Policy_Label 写入，不改变任何已作出的判决。
5. THE Console SHALL 在登记视图中展示核对分与质量标签。

### Requirement 19: Explanations, Guidance and Host Messages（解释、提示与宿主文字）

**User Story:** 作为 Owner 与 Host_Agent，我们希望看到的每段文字都清楚说明为什么、缺什么、怎么继续，从而规则可理解、可遵从。

#### Acceptance Criteria

1. THE Card_Renderer SHALL 不调用 LLM，仅由 RulePolicyV2、Fact_Catalog、Act_Registry 与宿主信息确定性生成中文与英文卡片：一句话总结、触发条件的人话解释、义务、执行力度、申辩额度、豁免路径、原因与已知宿主限制。
2. WHILE 至少一条 RulePolicyV2 规则处于 live, THE Prompt_Injector SHALL 注入情况自评提示与每条 live 规则的一句话摘要；WHILE 只有 shadow 规则或没有规则, THE Prompt_Injector SHALL 不注入。
3. THE 情况自评提示 SHALL 由 core 的纯函数生成，各宿主不重复定义文字。
4. WHEN 拦截来自 RulePolicyV2 规则, THE OpenClaw_Gate SHALL 直接使用规则 reason 作为 blockReason；WHEN 拦截不来自 RulePolicyV2 规则, THE OpenClaw_Gate SHALL 保持现有文案。
5. WHEN 拦截或提醒来自 RulePolicyV2 规则, THE Codex 与 WorkBuddy 适配层 SHALL 原样传递文字。

### Requirement 20: Owner Console（Owner 界面）

**User Story:** 作为 Owner，我希望在一个地方看懂规则、标注对错、比较改进版、调整严格度，从而治理成本低、掌控感强。

#### Acceptance Criteria

1. THE Console SHALL 在审批页展示规则卡片、测试结果、回放结果与执行力度选项。
2. THE Console SHALL 在激活页为每条规则展示指标、最近的判断（含人话解释）与"拦对了 / 拦错了"标注入口，并在会话视图提供"该拦没拦"标注入口。
3. THE Console SHALL 以只读方式展示会话的全部登记、申辩、核对分与质量标签，并提供复用现有手动 pain 路径的"记为 pain"入口。
4. THE Console SHALL 展示 Challenger 对比卡片与批准、拒绝、回滚操作。
5. THE Console SHALL 提供工作区 Strictness_Budget 的设置，默认"适中"。
6. THE Console SHALL 展示 Fact_Request 列表，供 Owner 转为开发工单。

### Requirement 21: Fact Requests（能力缺口）

**User Story:** 作为 Owner，我希望在规则需要 PD 还观察不到的事实时得到明确说明，从而知道要补什么能力，而不是让规则去猜。

#### Acceptance Criteria

1. WHEN Artificer 或 Refiner 判定需要的事实不在 Fact_Catalog 中, THE PD SHALL 写入一条 Fact_Request：需要观察的内容、关联原则、理由与建议来源。
2. THE PD SHALL 对相同内容的 Fact_Request 合并计数，不重复创建。
3. WHEN Fact_Catalog 版本升级加入新事实, THE Artificer 与 Refiner SHALL 在之后的任务中可以使用该事实，且已有规则不受影响。

### Requirement 22: Legacy Code Path Retirement（旧代码链路退役）

**User Story:** 作为 Owner，我希望在确认没有存量依赖后移除执行 LLM 代码的旧链路，从而 PD 只保留一条规则判定路径。

#### Acceptance Criteria

1. THE 新增代码 SHALL 不导入 Legacy_Code_Path 中的模块：`rule-implementation-runtime`（host-runtime 与 openclaw-plugin 两处）、`refiner-rulehost-gate`、`refiner-sandbox-wrapper`、`rule-code-validator`、`evidence-semantics-scanner`、`rulecode-verification-obligations`、`template-generator`、`rule-host-adapter`、`artificer-code-bearing`、`artificer-l2-tool-contract`。
2. WHEN Owner 确认三个工作区没有 active 或 shadow 的 code 类 code_tool_hook 激活, THE 退役变更 SHALL 删除 Legacy_Code_Path 模块及其测试，并删除 RuleHost_Gate 中执行 implementationCode 的分支。
3. IF 某个 Legacy_Code_Path 模块已被 Owner 的清理工作删除, THEN THE 退役变更 SHALL 跳过该模块且不重新引入它。
