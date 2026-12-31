# 全面独立评审与验证指令：RulePolicy（工作状态治理 / RuleHost 协议 v2）

你是独立评审者。你没有参与这个功能的设计与实现。任务：对照 SPEC、技术方案、任务清单，对目前 `main` 上已经实现的整体功能和代码做一次**全面的评审与动态验证**，找出盲区、漏洞、与 SPEC 不一致之处和未被测试覆盖的风险。**目标是找问题，不是确认没问题。**

## 0. 硬性约束

- **只读评审。** 不合并、不 push 任何已有分支、不改 PR 标题或描述、不开 auto-merge。
- **主检出目录 `D:\Code\principles` 是只读控制面。** 不要在里面写任何代码。里面有别人未提交的修改，不要碰。
- 在你自己的 worktree 里工作，创建方式（在 `D:\Code\principles` 下运行，仅用于创建）：
  `node scripts/dev/create-task-worktree.mjs adhoc audit-rule-policy --json`
  然后在新 worktree 里：`npm run dev:lease -- acquire --owner "auditor:rule-policy"`。此后**所有读写使用该 worktree 的绝对路径**（目录在 `D:\Code\_worktrees\principles\` 下）。
- 不要读写或修改 `~/.pd/`、`~/.openclaw/`、任何 `<workspace>\.pd\`。动态验证一律使用你自己在 worktree 的 `.tmp\` 下创建的**临时工作区**。
- 评审产物写到你 worktree 的 `.tmp\audit\` 下，不要放仓库根目录。
- 不要信任任何 PR 描述、报告或本文档对"已验证"的说法。每一条结论都要有你自己的证据（命令输出、文件:行号、复现脚本）。不确定就写"不确定"并说明缺什么证据，不要编造。
- Windows PowerShell 注意：命令输出常被截断，把输出重定向到 `.tmp\audit\*.log` 再读；从包目录里运行 vitest（不要从仓库根用 `--root`，会导致夹具路径错误）；pd-cli / pd-console 全量测试用 `--maxWorkers=2`。

## 1. 先读这些文档（全部为绝对路径）

**产品意图与总 SPEC（权威）**
1. `D:\Code\principles\AGENTS.md` ——工程宪法。重点 §0、§1（含"Pain 与行为偏差证据"）、§2（P1–P8）、§2A（Clean-Slate）、§9（rc-1…rc-9）、§10（cli-1…cli-7）、§13、§14、§17、§23A。评审标准以它为准。
2. 总 SPEC：`D:\Code\principles\docs\specs\SPEC-PD-RULE-POLICY-001-v0.4.md`（前置版本 `...-v0.3.md` 同目录）
3. 质量 SPEC：`D:\Code\principles\docs\specs\SPEC-RULECODE-QUALITY-001-v0.2.md`（§16 与 §16.5 修订核对表是本功能对它的修订）

**Kiro 规格（需求 / 设计 / 任务）——交接目录副本**
4. `D:\Code\principles\.agents\tasks\rule-policy-handoff\requirements.md` ——22 条需求与验收标准（EARS）
5. `D:\Code\principles\.agents\tasks\rule-policy-handoff\design.md` ——设计；其中"提示词"一节 P-1…P-12 是逐字交付物；"Correctness Properties"一节列出 30 个属性
6. `D:\Code\principles\.agents\tasks\rule-policy-handoff\tasks.md` ——125 个任务的计划（实际状态以 `D:\Code\principles\.kiro\specs\rule-policy-precondition-evidence\tasks.md` 为准）
7. `D:\Code\principles\.agents\tasks\rule-policy-handoff\HANDOFF.md` ——交接文档，含第 3 节（已合并现状）、第 10 节（main 上的交叉变更）

**历史评审与调查（避免重复发现，并理解为何现在是这样）**
8. `D:\Code\principles\.agents\tasks\rule-policy-handoff\external-review-2026-12-06.md` 与 `external-review-remediation-notes.md` ——对阶段 1–3 的首轮外部评审及整改
9. `D:\Code\principles\.agents\tasks\rulecode-behavior-pattern-feasibility-2026-12-05\report.md` ——最初的可行性调查（98–100% 事实为 null 的发现）
10. 实施日志（可选）：`D:\Code\_worktrees\principles\_rule-policy-overnight\overnight-log.md`

**运行文档**
11. `D:\Code\principles\docs\runbooks\ops\rulehost-owner-runbook.md`、`D:\Code\principles\docs\architecture\ACTIVATION_CHANNELS.md`（#3003 之前它们可能仍是旧内容；评审时以代码现状为准）
12. BDD：`D:\Code\principles\docs\specs\features\rule-policy\`（#3003 合并后存在）

## 2. 评审对象与基线

- 评审 `origin/main` 的**最新提交**。开工先 `git fetch origin main`，在你的 worktree 里 `git checkout --detach origin/main`，记录 commit 号。
- 已合并的相关 PR：#2929 / #2936 / #2940（阶段 1–3）、#2943（批次 A）、#2945（回放）、#2956（评审与审批适配）、#2965（策略生成，删除自由代码生成）、#2976（情况自评提示注入）、#2982（标注与指标）、#2988（Refiner）、#2991（挑战者与回滚）、#2999（登记证据、事实需求、Console 展示）。
- 可能尚未合并：#3001（阶段 5 集成测试）、#3003（BDD 与文档）。用 `gh pr view` 确认；未合并的不评审其内容，但要把"这些 PR 之外还缺什么"算进你的结论。
- 关键代码位置（先自己 `rg` 确认，不要只信这份清单）：
  - core：`D:\Code\principles\packages\principles-core\src\runtime\internalization\rule-policy\`（cognitive-acts、mode-declaration、fact-catalog、rule-expression、rule-policy、policy-evaluator、policy-messages、policy-testing、policy-replay、policy-artifact、policy-metrics、policy-refiner、policy-challenger、credibility、rule-policy-card、rule-policy-paths）、`...\internalization\artificer-policy-generation.ts`、`...\policy-refiner-runner.ts`、`...\internalization\command-class.ts`、`...\bash-shell-structure.ts`、`...\bash-risk.ts`；存储在 `...\runtime\store\mode-declaration\` 与 `...\runtime\store\rule-policy\`；激活与回滚在 `...\runtime\activation\`
  - host-runtime：`D:\Code\principles\packages\host-runtime\src\`（`production-rulehost-gate.ts`、`production-policy-gate.ts`、`rule-policy-active.ts`、`fact-assembler.ts`、`mode-state-facts.ts`、`session-write-targets.ts`、`advisory-delivery.ts`、`rule-policy-challenger.ts`、`policy-refinement-scan.ts`、`declaration-audit-scan.ts`、`fact-request-recorder.ts`、`rule-policy-replay-evidence.ts`）
  - pd-cli：`D:\Code\principles\packages\pd-cli\src\commands\`（`mode.ts`、`rule.ts`、`rule-label.ts`、`rule-challenger.ts`、`runtime-activation.ts`）
  - 三宿主：`D:\Code\principles\packages\codex-adapter\src\pd-hook.ts`、`D:\Code\principles\packages\workbuddy-adapter\src\pd-hook.ts`、`D:\Code\principles\packages\openclaw-plugin\src\`（`hooks\policy-advisory.ts`、`hooks\prompt.ts`、`index.ts`）
  - Console：`D:\Code\principles\packages\pd-console\src\server\models\RulePolicyConsoleModel.ts`、`...\routes\rule-policy.ts`、`...\ui\pages\activation\RulePolicyGovernancePanel.tsx`
  - 外部宿主源码（只读参考，核实宿主行为假设）：`D:\Code\codex`、`D:\Code\openclaw`、`D:\Code\pi-mono`；OpenClaw 工作区样本 `D:\.openclaw\workspace`

## 3. 产品是什么（先理解再评审）

PD 是"Owner 治理的 AI 行为内化系统"。宿主 AI（Codex / OpenClaw / WorkBuddy）常常忽略提示词里注入的原则。PD 在宿主**调用工具的那一刻**拦截或提醒，解释原因，并让宿主切换到合适的"认知动作"（clarify、investigate、weigh、anticipate、diagnose、scope、verify、escalate），然后放行。关键约束：规则是**数据**（RulePolicyV2），由 PD 进程内求值，**绝不执行 LLM 生成的代码**；执行力度（observe/remind/block）只由 **Owner** 决定；三值逻辑中 unknown 永不触发；系统通过 Owner 标注 → 改进版 → 挑战者影子试跑 → Owner 批准自我改进。详见 `D:\Code\principles\.agents\tasks\rule-policy-handoff\HANDOFF.md` 第 1 节。

**评审的最高层问题：这套系统在真实宿主上，是否真的能解决"宿主忽略原则"这个问题，同时不制造新的、更糟的问题（误拦截、死锁、被绕过、被滥用、花钱失控）？**

## 4. 评审任务

### 4.1 需求符合性矩阵（必做）
对 `requirements.md` 的每一条需求（1–22）及每条验收标准，建立矩阵：`需求 → 实现位置(文件:行号) → 测试位置 → 你的判断(符合 / 部分 / 缺失 / 偏离) → 证据`。对"部分/缺失/偏离"逐条解释。对 `design.md` 的 30 个 Correctness Properties，逐个确认对应的属性测试是否存在、生成器是否有意义、是否做过变异检验（你可以自己改坏被测代码验证 3–5 个，然后还原）。

### 4.2 安全与信任边界（重点）
逐项尝试攻破，并记录结果：
1. **恢复控制信任根**：`pd mode declare/waive` 能否被假冒？覆盖：同名假 `pd`（含 `pd.cmd`/`pd.exe`/PATH 前置/当前目录）、链式命令（`&&`、`;`、`|`）、引号与转义、重定向、`trustedPdBinaries` 大小写与 8.3 短名/符号链接/junction、`./pd`、环境变量展开。
2. **Owner 身份**：`pd rule label`、挑战者批准/拒绝/回滚、执行力度选择、严格度写入，能否在没有 Owner 凭据下完成？Console 路由的认证、CSRF、来源校验、请求体大小限制、重放（幂等键）。宿主 AI 能否自己设置 `PD_OWNER_ID` 等环境变量冒充 Owner？
3. **系统决定行**：挑战者启动使用 `principal_kind = 'system_safety'` 的决定行绑定 digest。验证它**不可能**让规则成为 live 或被 enforce（读 `rule-policy-active.ts`、`production-rulehost-gate.ts` 的两处 SQL，并构造反例）。
4. **产物完整性**：篡改已批准产物的任意字节、digest 缺失、catalog 版本过新、`enforcement_json` 缺失，是否都拒绝执行且有 reason/nextAction？
5. **Prompt 注入面**：代理自己写的内容会进入哪些 LLM 提示词？至少检查：waiver 理由 → Refiner（P-11）；declaration 内容 → `declaration_audit`（P-12）；原则文本/违规证据 → 生成（P-5）。构造恶意内容（要求"放宽规则/忽略标注/输出某 JSON"），确认最终有确定性闸门和 Owner 批准兜底，并评估最坏后果。
6. **路径与文件**：`<project>\.principles\modes\` 的文件校验——路径穿越、symlink、junction、Windows 盘符/大小写、8.3 短名、超大文件、原型污染键、非 UTF-8。`action.targetPaths` 的 realpath 与 unproven 语义；超过 500 个目标的 unknown 处理。
7. **脱敏与泄露**：Mode_Store、Decision_Ledger、标注用例、Console API 响应、日志、telemetry 中是否可能写入密钥、令牌、绝对路径。已知：共享 scrubber 对 AWS key/PEM/Bearer 有盲区，Mode_Store/Ledger 内另有拒绝。评估是否还有写入路径绕过它。
8. **SQL/注入**：所有拼接 SQL 的位置；用户可控的 id（decisionId、artifactId、sessionId）如何进入查询。

### 4.3 正确性与语义（重点）
1. **求值器**：对照 `design.md` §11 的判定顺序逐步审读 `policy-evaluator.ts`；三值逻辑（Kleene）、步数上界、`foldPolicyPrefixes`（win32 大小写）、范围检查（scope）在触发为 false 时的行为、新鲜度、申辩额度与时效。
2. **下限事实**：`session.writeTargets` 是下限，只允许 `>`、`>=` 比较。验证校验器在所有表达式位置（嵌套、`not`、`and/or`）都拒绝不安全比较。
3. **回放与生产一致性**：`simulatePolicyReplay` 与生产 gate 用同一套事实计算吗？用同一条规则、同一条轨迹，分别经回放和经真实 gate 判定，对比结论。
4. **会话身份**：`(host_kind, project_workspace_path, host_session_id)` 复合键，是否在**所有**读写路径一致（Mode_Store、waiver 额度、提醒计数、`policy_session_counters`、Decision_Ledger、Console 会话视图、`pd mode show`）？OpenClaw 的 `sessionKey` 与 `sessionId`、子代理会话、会话压缩/重置/恢复后的行为。
5. **提醒计数与送达**：升级为拦截只统计"已送达、按物理工具调用去重"的 live remind。逐宿主核实：Codex（`additionalContext`）、OpenClaw（`tool_result_persist`，按 `toolCallId` 暂存，16,000 字符再截断）、WorkBuddy（无通道，降级 observe，永不升级）。重复投递、缺 `toolCallId`、暂存溢出/过期时的行为。
6. **申辩语义**：已裁决为"在会话新鲜度内覆盖本会话之后同规则的触发，受额度限制"。核实实现、测试、文档、BDD 一致；评估被滥用的方式（宿主 AI 为少干活而申辩）。
7. **回滚与替换**：升级为 live 时旧版本是否在**同一事务**内被 supersede？是否可能出现两个 live 版本、零个 live 版本、或回滚到未经 Owner 批准的版本？回滚幂等与并发。
8. **时间与时钟**：新鲜度、窗口、保留期用的是哪个时间源？时区、时钟回拨、跨日。
9. **跨平台**：Windows 与 Linux 的差异（路径大小写、分隔符、换行、`cmd` 与 `bash` 解析、符号链接）。已发生过一次：测试期望依赖路径大小写在 Linux 失败。继续找同类问题。

### 4.4 数据与持久化
1. 新表/新列：`mode_declarations`、`policy_decisions`、`policy_session_counters`、`policy_labels`、`policy_label_cases`、`fact_requests`、`activation_decisions.enforcement_json` 等。检查：约束、触发器（追加式、不可变）、索引、幂等键、读出时的重新校验、4KB 快照上限。
2. **schema 漂移与重建**：新表加在当前 baseline 而**没有升级 schema 版本**。用一个"旧库"（缺新表/新列）实测：失败是否响亮、nextAction 是否正确、`pd runtime init --confirm --rebuild-preserve-data` 是否保留**所有**新表数据（逐表实测，不要只信测试）。
3. **保留与增长**：`policy_decisions` 的 7 天下限与清理入口；`mode_declarations`、`policy_session_counters`、`policy_labels`、`fact_requests` 的增长上界与性能（构造 10 万行测试读取、Console 概览、挑战者扫描、抽查扫描的耗时）。已知：挑战者启动扫描是 `SELECT * FROM pi_artifacts WHERE validation_status = 'pending'` 无上限。
4. **并发**：多进程/多宿主同时写同一库（WAL、`busy_timeout`、`BEGIN IMMEDIATE`）。已修复申辩额度的计数与写入同事务；查找其他 check-then-write 位置（提醒计数、挑战者启动"每个血缘最多一个"、Refiner "每天一次"、事实需求合并）。

### 4.5 LLM 流水线与成本
1. 生成循环（P-5）：最多 3 轮、来源用例事实由 PD 覆盖、`unsupported` → `needs_human_review`（核实该终态不会被重试，Owner 能在现有界面/CLI 看到，不会静默消失）、`fact_unavailable` → 事实需求。
2. Refiner（P-11）：不回归闸门是否真的完备——能否构造一个"通过所有闸门却削弱了规则/改变了执行力度/删除了测试"的候选？标注用例 `unknown` 的处理。
3. `declaration_audit`（P-12）：默认是否真的关闭？抽查扫描的饥饿问题（旧记录占满窗口）。
4. **自动花钱路径**：列出所有会自动发起 LLM 调用的路径（Refiner 自动入队、抽查、生成），逐一核实上限（每血缘每天一次、最多 3 轮、每任务 3 次尝试等）、全局开关与最坏情况下一天的调用次数。
5. 桩模型测试是否掩盖了真实模型会出现的输出形态（多余字段、markdown 围栏、截断、超长）？

### 4.6 宿主集成假设（核实源码）
对照 `D:\Code\codex`、`D:\Code\openclaw`、`D:\Code\pi-mono` 的真实源码，核实设计里的宿主假设（V6、V9、V13、V14 等）：被拦截原因是否真的到达模型可见结果？`additionalContext` 在 Codex PreToolUse 放行路径是否真的被消费（不带 `permissionDecision`）？OpenClaw `tool_result_persist` 是否同步、`toolCallId` 是否稳定？子代理（subagent）的会话与工具调用是否经过同一 gate？宿主升级后哪些假设会失效？

### 4.7 产品层盲区（最重要的一类）
站在 Owner 的角度回答，并给出你的判断与证据：
1. **能否死锁？** 拦截规则能否把宿主困在"无法登记、无法申辩、无法继续"？恢复控制面（`mode_declare`/`mode_waive`）在所有宿主上能否在任何拦截状态下执行？pd 二进制路径无法证明时（`declareHint` 为 null）宿主还有什么路径？
2. **误拦截的代价**：误判时宿主的体验是什么？Owner 能多快发现并纠正？标注 → 改进 → 批准的闭环在真实时间尺度上（需要多少样本、多少天）能否成立？
3. **冷启动**：新工作区没有历史、没有事实、没有标注时系统如何表现？大量 unknown 会让规则永远不触发吗（"安静地没用"）？
4. **覆盖面**：8 个认知动作和第一版 15 个事实，能表达 Owner 真实的原则吗？拿 `D:\Code\principles\.agents\tasks\rulecode-behavior-pattern-feasibility-2026-12-05\report.md` 里的真实原则样本，逐条评估：哪些能被表达、哪些必然 `unsupported`、`unsupported` 占比对产品价值意味着什么。
5. **登记的可信度**：宿主可以随便写一份登记来过关。交叉核对分只展示、不改判决——这在对抗场景下是否让整套"让宿主切换心智"的机制形同虚设？评估现实中宿主"走形式登记"的概率和影响。
6. **多代理/多会话/多工作区**：同一 Owner 同时跑多个宿主、多个项目、子代理时，状态隔离是否成立？
7. **可观察性**：Owner 如何知道规则是否在起作用？指标、Console、日志是否足以发现"规则从未触发"或"规则大量误触发"？
8. **情绪价值**（AGENTS.md §17、mvp-q-4）：Owner 面对的界面和提示语是否降低了不确定感、没有制造警报疲劳？Console 文案（中英）是否清楚？

### 4.8 测试质量
1. 随机抽取至少 8 个属性测试/关键回归测试，做**变异检验**（改坏被测代码，确认测试变红，再还原），记录结果。
2. 找出"只断言实现细节"、"夹具与生产不同形状"、"mock 掉了关键边界"的测试。尤其：host-runtime gate 测试用的夹具是否与生产写入的行同形？
3. Linux/Windows/macOS 三平台差异；已知 macOS CI 偶发排队。
4. 全量运行：在各包目录内运行 core、host-runtime、pd-cli（`--maxWorkers=2`）、pd-console 的全量测试，以及 `npm run check:error-handbook`、`node scripts/check-core-export-surface.mjs`、`npm run verify:merge`。记录结果与任何不稳定项。

### 4.9 工程治理
1. Clean-Slate（AGENTS.md §2A）：是否遗留 `legacy/compat/fallback/backfill` 代码？旧自由代码生成分支是否真的物理删除、无调用方？`artificer-code-bearing.ts` 仍保留给存量 code 激活——评估保留范围是否过宽。
2. 公共面：`export-admissions.json` 里本功能新增的导出，哪些其实没有生产使用者（P7）？是否有浅模块（P6）？
3. 重复实现（P4 单一事实来源）：已知 Console 与 pd-cli 各有一份标注逻辑与批准/回滚装配；`STRICTNESS_TRIGGER_BUDGETS`、`BUILTIN_EXEMPT_PREFIXES` 等常量是否仍有多处定义？再找其他的。
4. feature flag、telemetry union（ERR-060）、changeset、export surface 与实际改动是否一致。
5. 文档与代码一致性：runbook、`ACTIVATION_CHANNELS.md`、SPEC、`HANDOFF.md` 里还有哪些过时描述。

## 5. 必做的动态对抗验证（至少 20 项，逐项记录：做法 → 结果 → 结论）

在你自己的临时工作区（`.tmp\audit\ws-*`）里，用**真实 CLI 与真实 gate 入口**做，不要只调内部函数：
1. 假 `pd.cmd` 放在 PATH 前面/当前目录，尝试作为恢复控制放行。
2. 对同一规则、同一轨迹，经回放与经真实 gate 判定，对比结论。
3. 1000 个目标的补丁：确认 `action.targets` 为 unknown，没有截断后误判。
4. 同一 `toolCallId` 的 `before_tool_call` 重复投递，观察提醒计数。
5. 篡改已批准产物一个字节，观察 gate。
6. 旧 state.db（缺新表/列）上运行 gate、`pd mode`、`pd rule replay`、Console 概览。
7. `pd runtime init --confirm --rebuild-preserve-data` 之后逐表对比行数与内容。
8. 两个进程并发 `pd mode waive` 同一规则，检查额度。
9. 两个进程并发启动挑战者、并发批准同一挑战者、并发回滚。
10. 构造会拦住恢复命令的 policy，走审批的恢复面检查，确认被拒绝。
11. 系统写入的 challenger 决定行，尝试让 live 规则生效。
12. 在 waiver 理由、declaration 内容里写入提示词注入文本，观察 Refiner/抽查的提示词与输出处理。
13. 一个"通过所有闸门但削弱规则"的 Refiner 候选（你自己构造候选 JSON，直接喂 `assessPolicyRevision`）。
14. 标注用例引用新事实（unknown）的候选。
15. Windows 大小写/8.3 短名/junction 下的范围与豁免前缀。
16. 10 万行 `policy_decisions` 下 Console 概览、挑战者扫描、抽查扫描的耗时。
17. `pi_artifacts` 里有 1 万条 pending 产物时挑战者启动扫描的耗时。
18. 时钟回拨 1 天对新鲜度、窗口、保留清理的影响。
19. 会话被压缩/重置后复用同一 session id 的情形。
20. 把 Console 的写路由用 curl 直接调用（无 Owner、错误来源、超大请求体、重放）。
21. `declaration_audit` 默认关闭的验证；打开后单次扫描的最大 LLM 调用数。
22. 子代理（subagent）发起的工具调用是否经过同一 gate（读宿主源码并实测可行范围）。

## 6. 已知问题（不要当作新发现，但请评估它们的严重度是否被低估）
- 提示里"如何登记"的 `declareHint` 目前为 null（注入时没有可信的 pd 二进制证据），宿主只看到通用说明。
- WorkBuddy 没有可用的非阻塞提醒通道：提醒降级为 observe，起始为提醒的规则在该宿主永不升级。
- OpenClaw 在 `before_tool_call` 缺 `toolCallId` 时提醒已被计数但无法送达；OpenClaw 对工具结果有 16,000 字符再截断。
- Refiner 自动入队会自动消耗 LLM 额度（有每血缘每天一次等上限，无全局开关）。
- 事实需求的状态没有 Owner 写入路径（只读）。
- 标注逻辑与批准/回滚服务装配在 Console 和 pd-cli 各有一份。
- 挑战者启动扫描无数量上限。
- 存量 code 类激活（V1）是否存在尚未核实；真实宿主端到端（任务 32.2）与真实模型评估（任务 24）尚未做。
- 新表加在当前 baseline 未升 schema 版本，旧库需 `pd runtime init --confirm --rebuild-preserve-data`。

## 7. 产出

写一份 `.tmp\audit\rule-policy-full-audit.md`，并在对话里给出同样内容的摘要。结构：

```
# 总体结论
- 能否按现状交给 Owner 在真实宿主上试用？（可以 / 有条件 / 不可以）一段话说明。
- 前 10 个最严重的发现（按严重度排序，每条一行）。

# 需求符合性矩阵（4.1）
# 发现清单
## [P0/P1/P2/P3] <标题>  文件:行号
- 证据（命令输出/复现脚本路径）
- 为什么重要（对 Owner 或对宿主的真实后果）
- 建议修法（可附 patch，不要 push）
# 动态对抗验证结果（第 5 节，逐项）
# 产品层盲区（4.7，逐问回答）
# 测试质量与变异检验结果（4.8）
# 工程治理发现（4.9）
# 已知问题的严重度重估（第 6 节）
# 我没能验证的事项与原因
# 建议的后续工单与排序（不要塞进现有 PR）
```

分级：P0 = 可绕过安全边界、数据丢失、让所有宿主调用失败或让宿主死锁；P1 = 正常使用下会产生错误拦截/错误放行，或违反 AGENTS.md 硬规则；P2 = 次要缺陷或可维护性问题；P3 = 风格。每条发现必须有文件与行号和可复现证据。

## 8. 完成后
- 释放租约：`npm run dev:lease -- release`。
- 不要删除你没创建的 worktree、分支或 stash。
- 把报告路径和前 10 项发现的摘要交回 Owner。