# 交接文档：RulePolicy（工作状态治理 / RuleHost 协议 v2）后续实施

读者：接手实施的 AI。你对这个项目的 SPEC 和已合并的 PR 一无所知，下面的内容就是你的全部起点。
监督者：Kiro（原实施者）。你每完成一个"交付批次"（见第 7 节）就停下来向监督者提交报告，等待放行后再继续。Owner（用户）不懂技术细节，所有技术决策由监督者和你做，但**范围、产品方向、合并**由 Owner 决定。

---

## 0. 先读这几条（违反任何一条都视为跑偏）

1. 你的任务**只有**第 6 节列出的批次。不要自行扩大范围、不要"顺手重构"、不要补做你觉得缺的功能。发现相邻机会，写进报告的"后续候选"，不要实现（AGENTS.md P3、§1 末尾）。
2. 不要改动已合并代码的**行为**，除非任务明确要求，或者是修复你自己引入的缺陷。已合并的部分已经过独立外部评审与整改，见第 3 节。
3. 规则是**数据**，由 PD 进程内求值。任何情况下都不允许执行 LLM 生成的代码，不允许在求值器里引入 `eval`/`Function`/`vm`/子进程。
4. 不要在没有真实证据的情况下声称"已验证"。每条"通过"都要附命令和输出摘要。不知道就写"不确定"。
5. 不要合并 PR，不要开 auto-merge，不要向 `main` 直接 push。PR 创建后停下，由 Owner 合并。
6. 不要碰这些目录：`~/.pd/`、`~/.openclaw/`、任何 `<workspace>/.pd/`、主检出目录 `d:\Code\principles` 里除 `.agents/tasks/` 以外的任何东西。
7. 不要加 `legacy`/`compat`/`fallback`/`backfill`/历史迁移代码（Clean-Slate，AGENTS.md §2A）。需要改格式就改成唯一的新格式，同一变更里删旧的。
8. 不要用 `--no-verify`，不要 `git push --force`（只能 `--force-with-lease`），不要 `git reset --hard`/`git clean -fdx`/`git stash`（AGENTS.md §23A）。
9. 不确定产品语义时**停下来问监督者**，不要自己编。

## 1. 这个项目是什么（给不了解背景的你）

仓库：`d:\Code\principles`（Principles Disciple，简称 PD）。PD 是"Owner 治理的 AI 行为内化系统"：把 Owner 的原则变成 AI 宿主（Codex / OpenClaw / WorkBuddy）真正遵守的行为。

要解决的问题：原则被注入到宿主提示词里，宿主经常忽略。PD 需要在宿主调用工具的那一刻拦截或提醒，解释原因，并让宿主切换到合适的"工作心智"（例如先调查再动手、先规划再大改动、改动前先验证），然后放行。

关键设计取向（Owner 明确要求）：
- 不是把"计划模式"硬编码成一个开关。计划只是众多心智状态之一。系统必须**泛化**，并且随 Owner 的原则演化。
- LLM 不能随便写代码，也不能被约束得死死的：LLM 只产出**受限的、可校验的数据**（规则策略），由 PD 自己的求值器执行。
- 拦截准确度和泛化之间要有可调的平衡（严格度预算）。

核心概念（术语表，后面都用这些词）：
- **认知动作（cognitive act）**，共 8 个，PD 内置：clarify（澄清）、investigate（调查）、weigh（权衡）、anticipate（预想）、diagnose（诊断）、scope（划定范围）、verify（验证）、escalate（上交 Owner）。每个动作有固定的提示词和产出骨架。5 个预设状态（plan、decide、diagnose、accept、consult）是动作的组合。
- **RulePolicyV2**：一条规则 = 触发表达式（基于事实目录的 JSON 语法树）+ 义务（要求宿主做哪些认知动作）+ 建议执行力度 + 内置测试用例。
- **事实目录（Fact Catalog）**：表达式只能引用的事实集合（例如会话已写入多少文件、最近命令类型、登记状态）。三值逻辑：true / false / unknown，**unknown 永远不触发拦截**。
- **执行力度**：observe（只记录）/ remind（放行并给宿主提醒）/ block（拦截）。由 **Owner** 在批准激活时决定，LLM 只能建议。会话内提醒 N 次后可升级为拦截。可有限次申辩（waiver）。
- **登记（declare）/ 申辩（waive）**：宿主通过 `pd mode declare|waive` 命令声明"我正在做 X 动作"或"这次豁免"，文件写在 `<project>/.principles/modes/`。登记命令本身永不被拦截（恢复控制面）。
- **Decision_Ledger**：每次判定的记录表（`policy_decisions`），用于指标、回放和学习。
- **学习闭环**：Owner 给判定打标签（拦对了/拦错了/该拦没拦）→ 标签变成永久测试用例 → Refiner 生成改进版 → 挑战者（challenger）影子试跑 → Owner 批准替换。
- **live / shadow / challenger**：规则的运行模式。只有 live 影响宿主；shadow 和 challenger 只记录。

## 2. 权威文件（先读，再动手）

必读顺序：
1. 仓库根 `AGENTS.md`：整份工程宪法。重点 §0、§2（P1–P8）、§2A、§9（rc-1…rc-9）、§10（cli-1…cli-7）、§13（Complexity Delta）、§14（Error Context）、§23A（多 AI Git 规则）。
2. `docs/specs/SPEC-PD-RULE-POLICY-001-v0.4.md`（已在 main；v0.3 同目录，是前置版本）。这是总 SPEC，权威。
3. 本目录下的规格副本（只读参考，实施中不要改动）：
   - `requirements.md`：需求与验收标准（EARS）。
   - `design.md`：设计。其中"提示词"一节的 P-1…P-12 是**逐字交付物**，禁止改写措辞；其余章节含接口、数据模型、错误处理。
   - `tasks.md`：125 个任务的计划。任务 1–19 已完成并合并；你做 20 以后（见第 6 节）。
4. `external-review-2026-12-06.md` 与 `external-review-remediation-notes.md`：对已合并三个 PR 的独立评审及整改记录。**这是你理解"为什么现在的代码是这样"的最好材料**，也是你要避免重犯的错误清单。

## 3. 已合并的现状（main = cafca158a 及之后）

三个 PR 已合并：#2929（事实层）、#2936（认知动作、登记存储、`pd mode`、恢复控制面）、#2940（事实目录、表达式、RulePolicyV2、判定器、gate 接入、三宿主提醒送达）。外部评审发现的 P0/P1 已在合并前整改并并入。监督者已在最新 main 上复核：全量 build 通过；host-runtime 1654 通过；core 相关目录 3846 通过；`pd mode`/activation 相关 178 通过；三宿主提醒测试通过；`check-core-export-surface` 与 `check:error-handbook` 通过；export-admissions 里已无 `PRI-0`。

评审后的**重要事实（以代码为准，和 tasks.md 原文可能不同）**：
- **`pd` 命令的信任根**：裸 `pd` **不再**被信任为恢复控制命令。只信任 installer 可证明的绝对路径 shim（`trustedPdBinaries`）。证明不了 shim 时，不识别恢复控制，也不给宿主生成恢复命令提示。设计文档里"裸 `pd` 或绝对路径"的旧表述已过时。
- **会话身份是复合键 `(host_kind, project_workspace_path, host_session_id)`**：Mode_Store、waiver 额度、提醒计数都按它分区。`pd mode` 在无法确定宿主时**拒绝**，不再默认 `openclaw`。
- **申辩额度**在单个 IMMEDIATE 事务内 count+insert（`waiveWithQuota`）。
- **提醒计数**只数"已送达"且按物理工具调用（`tool_call_id`）去重的 live remind。`policy_decisions` 带 `tool_call_id`，有自然键幂等；gate 先写 `advisory_delivered=0`，宿主适配器在确认交付后调用 `markAdvisoryDelivered`（0→1）。WorkBuddy 没有可用通道，提醒降级为 observe，永不升级。
- **下限事实**：`session.writeTargets` 是"下限"，在事实目录里标记 `numericBound: 'lower'`，表达式校验器只允许 `>`、`>=` 与它比较。
- **目标路径回退**：求值器的目标 = `action.targetPaths ?? 由 normalizedPath 推出的可证明项目内 key`；合成标签/不透明命令/项目外路径仍为 unproven。
- **执行力度的生产写入路径已存在**：`RuleHostWriter.canActivate` 校验并执行内置触发测试；Owner 决定经 `RuleCodeOwnerDecisionService` 校验后，由 `SqliteActivationSafetyStore.commitPromotion` 原子写入 `activation_decisions.enforcement_json`；CLI `pd activation promote` 有 `--enforcement-start`、`--escalate-after-reminders <n|never>`、`--waiver-quota`；Console 后端 API/model 已接受 `enforcement`。**Console 的 ActivationPage 界面还没有执行力度选择控件**（见第 6 节）。
- **schema**：新表与新列（`mode_declarations`、`policy_decisions`、`policy_session_counters`、`activation_decisions.enforcement_json` 等）加在当前 baseline，**没有升 schema 版本**。已有的 004 工作区会因 baseline 漂移 fail loud，需归档重建。这是 Owner 已知的取舍；不要擅自改版本策略。
- 在宿主侧：生产里 `session.*` 活动类事实需要各宿主传入会话活动读取器，已接入三宿主；真实宿主端到端尚未实测。
- 旧 RuleCode（code 类）激活的执行路径**保持不变**，存量 code 激活继续运行。是否存在存量激活（V1）**未核实**；退役旧链路（任务 34–35）要等 Owner 确认。

关键模块位置（先 `rg` 自己确认，不要凭这份清单直接信）：
- core：`packages/principles-core/src/runtime/internalization/rule-policy/`（cognitive-acts、mode-declaration、fact-catalog、rule-expression、rule-policy、policy-evaluator、policy-messages、rule-policy-paths）、`.../command-class.ts`、`.../bash-shell-structure.ts`；存储在 `.../runtime/store/mode-declaration/`、`.../store/rule-policy/`。
- host-runtime：`packages/host-runtime/src/{production-rulehost-gate.ts, production-policy-gate.ts, rule-policy-active.ts, fact-assembler.ts, mode-state-facts.ts, session-write-targets.ts, advisory-delivery.ts}`。
- pd-cli：`packages/pd-cli/src/commands/mode.ts`、`mode-rule-policy-seam.ts`、`runtime-activation.ts`。
- 三宿主适配：`packages/codex-adapter/src/pd-hook.ts`、`packages/workbuddy-adapter/src/pd-hook.ts`、`packages/openclaw-plugin/src/`（`hooks/policy-advisory.ts`、`index.ts`）。

## 4. 开工前流程（每个批次都做）

1. 读 `AGENTS.md` §0 与第 2 节列出的文件。
2. 创建独立 worktree 并取得写租约：
   ```
   node scripts/dev/create-task-worktree.mjs adhoc <slug> --json     # 基于最新 origin/main
   npm run dev:lease -- acquire --owner "<你的名字>:rule-policy"
   ```
   此后**所有读写使用该 worktree 的绝对路径**。曾有 AI 因用相对路径把文件写进了主检出目录，所以：结束时必须确认 `git -C D:\Code\principles status --short` 只剩 `?? .agents/tasks/`。
3. 跑 `npm run error:context -- --paths <预计修改文件> --signals <概念>`，读 HIGH 命中，把 Must check 变成具体验证步骤。交付前再跑一次 diff 模式并逐个处理新增 HIGH。**纯文字的"已考虑"不算证据**，只有可执行守卫或证明修复前会红的回归测试才算。
4. 动手前先"调查，再设计"（AGENTS.md P2/P2.1）：先找现有能力和断开的连接，优先"连接已有的"，不要先造新抽象。

## 5. 编码与验证纪律（这些是上一阶段踩过的坑）

- 语言与工具：TypeScript，测试 vitest + fast-check（属性测试 `numRuns >= 100`）。属性测试要做一次变异检验（改坏被测代码→变红→还原）。
- 新增回归测试须证明在修复前的代码上失败。
- 所有失败/降级路径都带 `reason` 和 `nextAction`，不写空 catch；不可信数据（JSON、数据库行、LLM 输出、宿主输入）按 `unknown` 处理，不能用 `as` 绕过校验（rc-1…rc-9）。
- CLI：`--json` 只输出一个 JSON 对象；每个 `process.exit` 后立即 `return`；失败不改状态；用真实 Commander 解析测试（cli-1…cli-7）。
- 新增文件用 **LF** 换行。**不要暂存** `packages/principles-core/src/runtime/adapter/__tests__/__snapshots__/schema-prompt-adapter.test.ts.snap`（只有换行噪声）。`git add` 只加明确路径。
- 提交前 lint 会跑所有暂存的 `.ts`（含测试与 helper）：`max-params ≤ 3`、`no-shadow`、`no-use-before-define`、`prefer-destructuring`。测试目录在默认 eslint ignore 里，要自己跑 `npx eslint --no-ignore <文件>`。
- 改了 core 后，其他包的测试读的是 core 的 `dist`：**先 `npm run build`（core）再跑下游测试**，否则会出现假失败。core 构建失败会清空 dist。
- Windows PowerShell 下 `git commit` 输出常被截断：把输出重定向到 `.tmp\*.log`，再用 `git log -n 1` / `git status` 确认提交确实落地。git rebase 时编辑器路径可能坏，用 `git -c core.editor=true rebase --continue`。
- 重基线时不要对堆叠分支做普通 rebase（会重放已改写的提交），用 `git rebase --onto <新基> <旧基> <分支>`。
- 在 Windows 上跑过 core 测试后，`__snapshots__/*.snap` 常变成"只有换行差异"的已修改文件（`git diff --ignore-space-at-eol` 为空），并会让 worktree 清理被拒绝。确认只是换行噪声后，对这些文件 `git checkout -- <路径>` 还原，**不要提交**。
- 临时产物写到 worktree 的 `.tmp/<主题>/`，不要写仓库根或盘根（AGENTS.md git-15）。
- 已知基线：pd-cli 全量测试偶发 5 秒超时（用 `--testTimeout=60000 --maxWorkers=2` 复跑）。host-runtime 的 golden-trajectory 失败已被 main 上的 #2939 修复，**现在应为全绿**，出现失败就是你引入的。

## 6. 你要做的工作

按批次顺序做。批次内可按任务编号顺序。任务原文、需求编号、属性编号见本目录 `tasks.md` 与 `design.md`。

### 批次 A：收尾已合并阶段的两个缺口（小，先做）
- A1. Console `ActivationPage` 增加执行力度选择控件（初始显示 artifact 的 `rulePolicy.suggestedEnforcement`，但必须由 Owner 显式选择；缺省不提交）。对应 tasks 22.2/30.1 的一部分。要求：后端 API/model 已支持 `enforcement`，只补 UI、i18n（中英）、测试。不要改 service 语义。
- A2. 保留期清理：`policy_decisions` 的 7 天删除下限接口目前没有生产调用方，要接到现有的清理机制（先找入口）；`mode_declarations`、`policy_session_counters` 写明保留策略（若决定"不清理"，必须把理由与上界写入文档并向监督者确认）。
- A3. 明确 `policyObservations` 里 shadow/challenger 的 ruleId/reason 是**运营遥测**，不得被宿主适配器转发给模型：补一个守卫或测试证明三宿主都不转发。

### 批次 B：阶段 4（任务 20–24）：从原则自动生成规则
- 20 测试运行器与回放（`policy-testing.ts`、`policy-replay.ts`、`pd rule replay`，含属性 30）。
- 21 改造 Artificer（生成循环，提示词 P-5 逐字），并删除自由代码生成分支（只删仅服务生成侧的部分；仍被存量使用的保留到 35）。
- 22 语义评审（提示词 P-6）、审批路径（审批时重跑测试与矩阵）、适配 policy 产物的消费者。执行力度的写入路径**已存在**，不要重复实现，只接入审批流程。
- 23 规则卡片（P-8）、情况自评提示注入（P-1，核实 V8）、OpenClaw 文案分流。
- 24 Checkpoint：用 3 条真实原则做一次真实模型生成评估（先把备份复制到 `.tmp/` 再只读打开），结果附 PR，不进 CI。

### 批次 C：阶段 5（任务 25–31）：自我改进
Owner 标注与标注用例、指标与改进触发、Refiner 与挑战者、登记可信度、事实需求、Console。注意：真正的"学习"闭环会改变拦截行为，每个环节都必须能被 Owner 查看、否决和回滚。

### 批次 D：阶段 6（任务 32–33）：BDD、真实宿主端到端、文档
真实宿主端到端需要 Owner 提供环境。**你没有环境时必须停下来报告，不要伪造或以单测代替**。

### 不要做
- 任务 34–35（旧链路退役）：要等 Owner 明确确认存量 code 激活情况，监督者放行前不得开始。
- 不要升 schema 版本、不要新增 feature flag（除非监督者确认）、不要新增宿主。

## 7. 交付批次与停点（监督协议）

每个批次内再细分为"交付批次"，每批不超过约 6 个任务，完成后**停下**。向监督者提交一份报告（写到 `.tmp/handoff-reports/<批次编号>.md` 并在对话里摘要）：

```
# 批次报告
- 任务编号与一句话结果
- 改动文件清单（git diff --stat）
- 验证证据：每条命令 + 退出码 + 通过/失败数；属性测试的变异检验结果
- error:context：Pass 1 的选择 + Pass 2 对每个 HIGH 的处理（可执行证据或排除理由）
- Complexity Delta（AGENTS.md §13 八项 YES/NO，YES 要解释）
- 偏离：你没按本文档/tasks.md 做的地方与原因
- 没能验证的事项
- 后续候选（不要实现）
- 主检出目录 status 检查结果
```

监督者会：独立复跑关键测试、抽查改动与设计一致性、检查是否越界，然后放行或打回。**未放行前不要开始下一批。** 提交与 PR：你可以在自己的 worktree 提交；创建 PR 前先把批次报告交给监督者。PR 按 `.github/PULL_REQUEST_TEMPLATE.md` 填写；创建后停下，不合并。

## 8. 必须立刻停下并上报的情形

- 发现已合并代码有缺陷或与 SPEC 不一致（不要悄悄修，先报告证据）。
- 需要新增持久化表/列、新子系统、新公共导出、新跨包依赖、新 feature flag、新外部网络能力。
- 任何任务需要执行 LLM 生成的代码，或让 LLM 决定执行力度。
- 测试需要改弱、跳过、删除才能通过。
- 需要触碰第 0 节第 6 条禁止的目录。
- 同一问题修了 3 次仍失败。
- 额度或时间不足以完成当前批次：先提交已完成并验证过的部分，写清楚剩余项，再停。

## 9. 完成的定义

一个批次完成 = 代码 + 测试 + 验证证据 + 批次报告都齐，监督者放行。"代码写完了"不等于完成。


---

## 10. 补充（2026-12-07）：main 上与本工作交叉的变更

Owner 正在并行做 Clean-Slate 精简，main 变化很快。每个批次开工前先 `git fetch` 并读 `git log <上次基线>..origin/main --oneline`，对下面这些交叉点做核对。

- 已完成并合并：任务 20（#2945）、22（#2956）、21.1 与 21.2（#2965）、23.1（随 #2956）。生成链路现在**只产出 policy**，自由代码生成分支已物理删除；`artificer-code-bearing.ts` 仍保留给存量 code 激活。
- #2961：feature flag `rulecode_context_v2` 已退役，不要再引用。
- #2963（Wave 2J-1）：Artificer 输出契约收紧为纯 v2。#2966（Wave 2J-2）：`RuleHostWriter.canActivate` 只接纳 v2 RuleCode，**policy 产物不受影响**（policy 分支在 code 校验之前）。
- #2960（PRI-1339）：schema-004 baseline 漂移库的修复路径：`pd runtime init --confirm --rebuild-preserve-data`。文档里提到"需 `pd runtime init --confirm`"的地方，以此为准。
- #2937 / #2938 等：OpenClaw 旧静态提示注入已退役，运行时激活证据构造已统一。**任务 23.3（情况自评提示注入）开工前必须重新调查现在的注入路径**，不要沿用旧 design 里的路径描述。
- telemetry 严格守卫（ERR-060，`verify:merge` 的一部分）：新增的 telemetry 事件必须登记到 union，且 emit 点必须是静态可见的单行字面量；删除 emit 点时要同步清理 union。
- 新增导出：工单号统一用 **PRI-1338**。
- 测试：pd-cli / pd-console 全量跑在 Windows 上默认并行度会出现 5 秒超时，用 `--maxWorkers=4`；每个 PR 创建前必须亲自跑过 core、host-runtime、pd-cli、pd-console 的**全量**测试，不要只跑受影响文件（#2956 就因此漏过 4 个失败）。
