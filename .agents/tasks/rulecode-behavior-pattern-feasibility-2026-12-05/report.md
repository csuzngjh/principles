# 调查报告：RuleCode「行为模式中间层」方向的可行性

日期：2026-12-05。仓库：`d:\Code\principles`，main，HEAD `f0ff30fca`。本次只读：没有改代码、没有提交、没有建分支。
标注约定：**[事实]** 指已读代码或已查数据核实；**[推断]** 指由事实推出、未单独验证；**[未知]** 指本次无法核实。

---

## 0. 结论摘要

**方向在"规则怎么写、怎么给人看"这一层成立；在"规则凭什么事实判断"这一层，按当前代码不成立。** 中间层能解决 Owner 说的体验问题（规则读不懂、不知道有没有用），但它本身不能让"先调查后动手"真正生效。阻塞点在事实供给。

1. **覆盖率（Q1）基本够用，但集中在一个模式上。** 3 个工作区账本里有 67 条原则。按形状人工归类：约 22 条能被四个候选模式之一完整表达，约 23 条只能部分表达，约 22 条完全不能表达（多数约束的是回复文字的写法，不是工具调用）。能表达的原则里，「前置证据」约占一半。已生成且通过验证的 6 个 RuleCode 产物中，5 个本可以写成「前置证据 + 3–4 个参数」，剩下 1 个是死规则。
2. **事实供给（Q2）是硬阻塞。** 用 `computeConservativeBehaviorFacts` 的现有逻辑回放真实历史：Codex 写入时刻 2069/2069（100%）、OpenClaw 1987/2009（98.9%）、WorkBuddy 11/11（100%）的 readCount、writeCount、uniqueWritePathCount 是 null，priorReadOfTarget 是 unknown。把只读 shell 命令改归为 read 后，这一比例几乎不变（99.9% / 98.3% / 100%）。原因有几层：窗口里几乎总有一个非只读的 execute 调用；窗口经常被截断；Codex 历史行的 outcome 是 `unknown`，会让整个历史窗口失效；存储时路径被脱敏成文件名，同一目标无法比对。
3. **摩擦（Q3）在没有解锁通道时不可接受。** 如果「前置证据」只认"登记过的计划"，而宿主无法登记，那么阈值设为本会话改动 ≥3 个文件时，Codex 在 39 个有写入的会话里会拦下 28 个（72%），每次写入被拦 1986/2069 次（96%）。OpenClaw 会拦下 275 个中的 89 个（32%）。"之前读过 ≥3 次"几乎每个写入时刻都满足（Codex 99%，OpenClaw 77%），所以这个计数分不出"调查过"和"没调查"。
4. **现有资产（Q4）能承接一部分，缺三块。** 宿主侧没有"登记计划或声明范围"的入口：designGate 的声明只能由 Owner 在 Console 里写入。`sameActionBlockCount` 在所有宿主里恒为 null。Codex 只有 PreToolUse 拦截，没有"宣称完成"的拦截时点。拦截原因在 Codex 和 WorkBuddy 里原样送出；OpenClaw 会把原因包进一段固定文案，要求 agent "向 Owner 解释并请求确认"，这和"补齐证据后自动放行"相矛盾。
5. **反证（Q5）。** 方向和 SPEC-RULECODE-QUALITY-001 v0.2 有两处直接冲突："宿主自产的计划可以解锁"与 §3 的权威表冲突；任何覆盖面更广的只读命令分类器都会违反 §6"不引入通用 Shell 解析器"。两处都要 Owner 正式修订。真实数据还显示，RuleCode 上线以来全部历史里只真实拦截过 1 次，发生在实验夹具中。现有的设计门禁规则在默认状态下（没有声明时 `unknown`）一律放行，这和 Owner 想要的"没做调查就拦"正好相反。

**把握程度：中高。** 统计基于 2026-12-04 的备份，覆盖 Codex 24103 次、OpenClaw 21778 次、WorkBuddy 244 次工具调用。主要不确定点有两个：只读命令分类器是本调查自写的，偏保守，所以只读比例是下限；原则归类是人工判断。

---

## 1. 数据来源与方法

- **[事实] 生产工作区当前是空的。** `C:\Users\Administrator\.codex\pd-workspace`、`C:\Users\Administrator\.workbuddy\pd-workspace` 和 `D:\.openclaw\workspace` 的 state.db 只有 schema_version 表，trajectory.db 里没有 tool_calls 行，因为这三个工作区在 2026-12-04 重装过。真实历史保存在 `C:\Users\Administrator\pd-backup-2.8.14-lean-20261204-154924\{codex,openclaw,workbuddy}`。
- **复制方式。** 所有 db 及其 `-wal`/`-shm` 都先复制到 `d:\Code\principles\.tmp\rulecode-pattern-investigation\`（备份副本在 `backup\` 子目录），再用 better-sqlite3 只读打开。没有打开原库，也没有写入任何 `.pd`、`~/.pd/runtime` 或插件目录。
- **样本量。** Codex：tool_calls 24103 行，136 个会话（39 个有写入），时间 2026-09-30 至 11-21。OpenClaw：21778 行，429 个会话（275 个有写入），时间 09-05 至 11-16。WorkBuddy：244 行，3 个会话（1 个有写入），样本过小，只作参考。
- **原则账本。** 3 个工作区的 `.state/principle_training_state.json` 共 67 条原则（Codex 10、OpenClaw 54、WorkBuddy 3）。三个账本的 `rules` 和 `implementations` 都为空，RuleCode 产物只存在 state.db 的 `pi_artifacts` 和 `activations` 两张表里。
- **脚本。** 都在 `.tmp\rulecode-pattern-investigation\`：
  - `q1*.cjs`：产物、激活、原则；
  - `q2q3.cjs`：事实回放与阈值模拟，结果在 `q2q3-result.json`；
  - `q2f.cjs`：outcome 分布；
  - `q2g.cjs`：路径脱敏；
  - `q3b.cjs`：重复失败；
  - `q4*.cjs`：计划类工具与评估事件。
  RuleCode 源码导出为 `code-*.js`。
- **回放口径。** 在每个写入时刻，取同一会话里此前的调用。窗口长度与生产一致：Codex 和 WorkBuddy 取 100，OpenClaw 取 20（`rule-context-assembler.ts:46`）。工具语义按各宿主的声明表（`codex-adapter/src/tool-semantics.ts`、`openclaw-plugin/src/constants/tool-semantics.ts`、`workbuddy-adapter/src/tool-semantics.ts`），再叠加 core 基线（`tool-semantic-baseline.ts`）。Codex 和 WorkBuddy 还按 `project_dir` 做范围过滤，与 `readWorkspaceRuleContextRowsBefore` 一致。

---

## 2. Q1 覆盖率

### 2.1 账本原则的形状覆盖 [推断：人工归类]

| 归类 | 数量（共 67 条） | 例子 |
|---|---|---|
| 可完整表达 | 约 22 | OpenClaw `96608bec` 有后果修改前先全局排查引用；`8ba3d168` 交付前对照意图验收；`391b20e3` 失败先归因再升级；`d03f6c64` 模糊指令不扩大范围；`946754bf` 高敏感变更须先获许可；Codex `ce2b7885` 设计确认门禁 |
| 只能部分表达 | 约 23 | `5612a49a` 断言根因前先验证（"断言"是文字，不是工具调用）；`2e42ef1b` 先复述确认再执行（需要 Owner 确认这个事实）；`9c977511` 目标达成后停止重复 |
| 不能表达 | 约 22 | `3b11b54d` 结论前置；`6f2e826f` 面向接收者表达；`88eda883` 汇报详尽度与风险成比例；`df6155a1` 持久化约定并召回；`36af7e2d` 否定性断言需要核验全集 |

能表达或部分表达的约 45 条，按模式分布：前置证据约 22 条，完成前验证约 12 条，重复止损约 7 条，范围漂移约 4 条，其余需要新模式。**[推断]** 不能表达的那一类本质上是输出风格或沟通约束，没有工具调用可拦，任何 PreToolUse 机制都覆盖不了。它们应该继续留在 prompt 通道（`prompt_activate`），不算中间层的失败。

### 2.2 真实原则逐条判断（每条都有 pain 或诊断）

| 原则（来源） | 关联 pain 或诊断（脱敏摘要） | 适配模式 | 需要的参数 | 需要的事实 | 现在能拿到吗 |
|---|---|---|---|---|---|
| Codex `ce2b7885` 设计确认门禁 | AI 把方向授权当成设计批准，没交 SPEC 就编码并提交（painReasonSummary） | 前置证据 | 动作类型（write、非只读 execute）；证据类型（设计批准或计划）；未知时的处理 | 本任务的计划或批准，以及它与任务、范围的绑定 | 只有 Owner 在 Console 写的 designGate 声明；宿主无法登记 |
| OpenClaw `96608bec` 先全局排查引用 | 改共享配置时漏改了配对的探活等待（rollout_reviewer 摘要） | 前置证据（加上范围或配对检查） | 改动目标；"搜索过被改符号"的证据 | 写之前针对目标符号的 search 或只读 rg，路径要可比 | 拿不到：rg 被归为 execute；路径脱敏；事实是 null |
| OpenClaw `8ba3d168` 交付前验收 | 成片问题由 Owner 而不是代理发现 | 完成前验证 | 交付动作；验证证据（截图、测量、测试） | "宣称完成"这个时点，以及验证命令的结果 | 拿不到：没有完成时点的 hook；Codex 的 outcome 多为 unknown |
| OpenClaw `391b20e3` 失败先归因 | 把接线错误误判为方法不行，直接升级了方案 | 重复止损 | 同类动作；失败次数 N；窗口长度 | 同类动作的失败计数 | OpenClaw 有失败数据（5.9%）；Codex 只记录了 17 次失败；sameActionBlockCount 恒为 null |
| OpenClaw `d03f6c64` 模糊指令不扩范围 | 按偏好理解"精简"，扩大了改动范围 | 范围漂移 | 已声明范围；超出时的动作 | 宿主自己声明的范围 | 宿主没有声明入口；只有 Owner 的 designGate scope |

### 2.3 已生成 RuleCode 实际在判断什么 [事实：源码导出在 `.tmp\...\code-*.js`]

state.db 里通过验证的 `rule` 产物共 6 个：Codex 1 个，OpenClaw 5 个。

| 产物 | 实际逻辑 | 能用模式加参数表达吗 |
|---|---|---|
| Codex `ce2b7885`，shadow 运行中 | 当前动作是 write 或非 safe 的 execute，且 `facts.designGate.resolution === 'not_approved'` 时拦截。`unknown` 和缺失时**放行** | 能。前置证据，参数为 {动作类型, 证据=designGate, 只在 not_approved 时拦截}。问题是没有声明时永远放行 |
| OpenClaw 基线锚定 ×2（code-openclaw-0、1） | 写入路径含 `assemble` / `mooncake-mv-final` / `final` 等关键词，且历史命令文本里没有 `Get-FileHash` / `baseline` / `对比` 等关键词时拦截 | 能。前置证据，参数为 {目标路径模式, 证据命令模式}。但规则过拟合到一个项目的文件名 |
| OpenClaw 基线锚定 live 版（code-openclaw-2） | 同上，证据只认 execute 调用里的 hash/snapshot/commit 关键词 | 能，同上。这是历史上**唯一一次真实拦截**（gate_blocks 1 行，2026-09-17，实验夹具 `publish-final.txt`） |
| OpenClaw `Dependency completeness`（code-openclaw-3） | 只对 `dreamer_generate_candidates` / `evaluate` / `synthesize` 生效，看 `params.hasPredecessor` 字段 | 不能。宿主不存在这些工具，而且依据是自填参数，属于死规则 |
| OpenClaw `946754bf`（code-openclaw-4） | 与 Codex 设计门禁同构：只在 `not_approved` 时拦截，并不区分是不是配置文件 | 能。前置证据，参数与 Codex 那条相同 |

**[推断]** 5/6 的产物逻辑可以归结为同一模式：「当前动作属于某类目标，并且之前的历史里或一个受信事实中缺少某种证据，就拦截」。不同之处只在 3–4 个参数。由 LLM 自由写代码，在这里换来的是关键词过拟合和自填依据，没有带来表达力。

---

## 3. Q2 事实供给

### 3.1 execute 调用占比与只读命令占比 [事实：来源 tool_calls 表，口径见 §1]

| 宿主 | 总调用数 | execute 调用（占比） | 其中只读（本调查分类器，下限） | 命中 Codex 白名单 `APPROVED_READONLY_COMMANDS`（精确匹配） | 测试/构建命令 |
|---|---|---|---|---|---|
| Codex | 24103 | 16682（69.2%） | 7478（44.8%） | 10（0.06%） | 2053（12.3%） |
| OpenClaw | 21778 | 10799（49.6%） | 871（8.1%） | 0 | 4 |
| WorkBuddy | 244 | 143（58.6%） | 11（7.7%） | 0 | 0 |

- Codex 的 execute 命令按首个词统计，最多的是 `Get-Content` 3952、`rg` 2786、`git` 2511（脚本 `q2d.cjs`）。
- OpenClaw 的命令多是带 `[Console]::OutputEncoding`、`$ErrorActionPreference` 前缀的 PowerShell 脚本块。分类器一律把脚本块当作非只读，所以 8.1% 明显偏低。
- **分类器偏保守。** 抽样看到 `git status; git rev-parse; git ls-remote`、`gh pr view` 被判为非只读，所以表中只读比例是下限。
- **[事实] Codex 声明表里没有任何 read 工具。** `codex-adapter/src/tool-semantics.ts` 只声明了 `Bash→execute` 和 `apply_patch→write`。Codex 里的所有阅读都走 shell。Codex 的白名单只有 4 条精确字符串（`codex-rule-context-provider.ts:15-20`），而且只用来给**当前**动作判定 designGate 的 `toolKind`，不用于给历史行分类。

### 3.2 写入时刻的 null / unknown 比例 [事实：回放 `q2q3.cjs`]

| 宿主 | 写入时刻 | 现逻辑为 null | 只读命令改归 read 之后 | 再忽略 "other" 类工具 |
|---|---|---|---|---|
| Codex | 2069 | 2069（100%） | 2067（99.9%） | 2067（99.9%） |
| OpenClaw | 2009 | 1987（98.9%） | 1974（98.3%） | 1901（94.6%） |
| WorkBuddy | 11 | 11（100%） | 11（100%） | 11（100%） |

null 的成因按 `rule-context-v2.ts:421-442` 和宿主 provider 的逻辑分解（各项可重叠）：

- **Codex**
  - 1257 个写入时刻的同会话历史里有 `project_dir IS NULL` 的行，会触发 `trajectory_project_scope_incomplete`（`codex-rule-context-provider.ts:131`）。
  - 1051 个时刻窗口超过 100 行，被截断。
  - 867 个时刻在范围过滤后没有先前历史。
  - 历史有效的 144 个时刻里，142 个窗口含非只读的 execute。
  - **另有一个独立的失效源：** 2062 个写入时刻中 1365 个的窗口含 `outcome='unknown'` 的行；只看带 `host_kind='codex'` 的新行，471 个里有 469 个。`behavior-history.ts:18,47-50` 只接受 success、failure、blocked 三种 outcome，遇到 `unknown` 会让整个窗口变为 unavailable。Codex 有 15869 行（66%）的 outcome 是 unknown。这些行由 `production-pain-evidence.ts:93-98` 写入，并且之后没有被 PostToolUse 更新。
- **OpenClaw**
  - 1499 个时刻窗口超过 20 行，被截断。
  - 历史有效的 494 个时刻里，386 个窗口含非只读 execute，73 个窗口只含 other 类工具，只有 35 个窗口是干净的。
- **路径无法比对。** 存储前，绝对路径被 `evidence-sanitizer.ts:221-230` 脱敏成 `<path:basename>`。被脱敏的比例：Codex apply_patch 文件头 2614/2630（99.4%）、OpenClaw read/write/edit 路径 3080/5243（58.7%）、WorkBuddy 79/79（100%）。**[推断]** 历史行的 normalizedPath 会解析成 `projectDir/<path:x>`，而当前动作的路径是真实绝对路径，二者永远不相等。所以即使去掉保守降级，priorReadOfTarget 也几乎不可能得到 `yes`，uniqueWritePathCount 还会因为同名文件被合并而偏小。

### 3.3 如果改用"下限事实"

如果不把事实降级成 null，而是给出"至少读过 k 次"这样的下限：

- Codex 有 2061/2069（99.6%）个写入时刻此前至少有 1 次 read 类调用（含只读 shell），2056 个至少有 3 次；
- OpenClaw 分别是 1760（87.6%）和 1551（77.2%）。

**[推断]** 下限事实是拿得到的，但它几乎总是满足，所以"读过几次"不能区分"做了调查"和"没做调查"。「前置证据」需要的是**有针对性**的证据：针对本次目标的读取，或一份覆盖本次目标的计划。前者被路径脱敏卡住，后者没有入口。

### 3.4 线上运行的佐证 [事实：备份里的 `.state/logs/events_*.jsonl`，脚本 `q4b.cjs`]

- **Codex：** 共 20381 条 live `no_rules_armed` 评估。处于 shadow 的设计门禁规则只真正被评估了 30 次：21 次 allow，6+2 次 block。6 次 block 对应 Owner 手工写入 not_approved 声明的时段（design_gate_declarations 共 4 行，都是同一个会话，在 not_approved 和 approved 之间来回切换）。**[推断]** 其余时间这条规则都因为 history 不可用、designGate 又是 unknown 而被 `production-rulehost-gate.ts:756-793` 跳过。
- **WorkBuddy：** 13281 条，全部是 `no_rules_armed`。

---

## 4. Q3 阈值与摩擦（「前置证据」模式模拟）[事实：回放 `q2q3.cjs`、`q3b.cjs`；规则口径是本调查假设]

假设的规则：本会话改动的不同文件数（含本次）≥k，并且"没有计划证据"时拦截。因为现在不存在计划入口，"没有证据"按一直成立计算。"首次命中"指每个会话第一次越过阈值；如果宿主被拦后能登记计划并解锁，摩擦大约就是首次命中的次数。"全部命中"指证据永远补不上时会被拦的写入次数。

| 宿主 | 阈值 | 首次命中会话数 / 有写入的会话数 | 永远补不上证据时被拦的写入数 / 全部写入 | 首次命中时此前 read 类调用 <3 次的会话 |
|---|---|---|---|---|
| Codex | ≥1 个文件 | 39/39 | 2069/2069 | 16 |
| Codex | ≥3 | 28/39（72%） | 1986/2069（96%） | 6 |
| Codex | ≥5 | 24/39（62%） | 1915/2069（93%） | 2 |
| OpenClaw | ≥1 | 275/275 | 2009/2009 | 136 |
| OpenClaw | ≥3 | 89/275（32%） | 1407/2009（70%） | 24 |
| OpenClaw | ≥5 | 41/275（15%） | 1136/2009（57%） | 11 |
| WorkBuddy | ≥3 | 1/1 | 9/11 | 0 |

按累计改动行数设阈值（apply_patch 的 +/- 行、write 的内容行数、edit 的新旧行数）：

| 宿主 | ≥50 行 | ≥200 行 | ≥500 行 |
|---|---|---|---|
| Codex | 29 个会话（2010 次写入） | 23（1852） | 15（1561） |
| OpenClaw | 40（1124） | 8（709） | 3（440） |

首次命中样例（≥3 个文件），会话 id 只保留前 8 位：

- Codex `01a0efce`：第 19 次调用，此前 read 类 3 次；
- Codex `01a10e71`：第 16 次调用，read 类 2 次；
- OpenClaw `01a0e83d`：第 57 次调用，read 类 0 次；
- OpenClaw `05894efb`：第 99 次调用，read 类 0 次；
- OpenClaw `04c5d6bb`：第 9 次调用，read 类 4 次。

重复止损的模拟口径：当前调用之前 10 次调用中，同一工具失败 ≥N 次。

| 宿主 | N≥2 | N≥3 | N≥5 |
|---|---|---|---|
| OpenClaw（429 个会话） | 72 个会话、986 次调用 | 36 个会话、337 次 | 10 个会话、61 次 |
| Codex | 2 个会话 | 2 个会话 | 1 个会话 |

Codex 几乎没有失败数据：24103 次调用里只有 17 次记为 failure。

**[推断] 解读：**

- Codex 是长时间的开发会话，几乎每个会话都会改 ≥3 个文件。如果"登记计划"补不上，规则会拦掉 9 成以上的写入，宿主等于不能工作。只有"被拦一次，登记计划后放行"的形态，摩擦才可控：每个开发会话大约 1 次。
- OpenClaw 以内容和脚本任务为主，阈值 ≥3 个文件时约 1/3 的会话会被拦一次。
- "此前 read <3 次"的会话很少（Codex 6 个、OpenClaw 24 个），所以"有没有读"作为解锁条件几乎不起作用。
- 用行数作阈值，在 OpenClaw 上更有选择性（≥200 行时只有 8 个会话），在 Codex 上没有明显区别。

---

## 5. Q4 现有可复用资产（先连接再创建）

| 资产 | 现状 [事实] | 能承接什么 | 具体缺口 |
|---|---|---|---|
| `intent-contract.ts`（`IntentContractV1`/V2） | 5 个非空字符串字段：ownerIntent、targetBehavior、forbiddenBehavior、evidenceSource、validationExpectation。由 Scribe 产出，随产物传递，6 个产物里 5 个带有它 | 规则卡片里"为什么"的人话来源 | 全是自由文本，没有结构化参数（动作类型、证据类型、阈值），不能确定性渲染成规则 |
| `template-generator.ts` | 由 PainPattern（toolName 加路径/命令/内容正则）拼出规则代码。只被旧的 OpenClaw `PrincipleCompiler`（`evolution-reducer.ts:415`）使用；拦截原因固定为 `[id] Blocked by auto-generated rule` | 证明"参数 → 确定性代码"这条路此前就有 | 只能做正则匹配，不读任何 context.facts；话术不可读。不能直接承接，可以作为反面参照 |
| `behavior-example-pack.ts` | 1 个负例加 ≤3 个正例加 ≤5 个 evidenceRefs，有验证器。产物里另有 `ownerGoldenTraceCases` | 每个模式实例的测试样例、Owner 标注样例的载体 | 样例来自单条 pain 的血缘，不是"历史会话回放"；没有批量回放后让 Owner 标注的入口 |
| shadow 模式与 `recordRuleHostEvaluated` | 三个宿主都会记录 shadow 评估：OpenClaw 在 `gate.ts:600-614`，Codex 在 `pd-hook.ts:343`，WorkBuddy 在 `pd-hook.ts:190`；还有 promotion/readiness 机制 | "上线前先观察"已有完整通道 | 只能观察**新**会话，不能对历史会话离线回放；shadow 规则在事实不可用时被跳过，观察到的次数很少（Codex 30 次评估） |
| designGate（core 的 `design-gate-facts.ts` 与 host-runtime 的 `design-gate-facts.ts`） | 带版本、带绑定的 Owner 声明：任务、SPEC 摘要、范围路径、动作。四态结果；在 Codex 里，read/search 动作判为 `not_required` | 「前置证据」和「范围漂移」最接近的受信事实，也有范围比对（`targetIsInDeclaredScope`） | 写入方只有 Owner（Console 路由 `pd-console/src/server/routes/design-gate.ts` 要求 `ownerIdentity`），并且必须给出一个 SPEC 文件。只有 Codex 有这个 provider，WorkBuddy 明确不提供（`workbuddy-rule-context-provider.ts:55`）。没有声明时一律 `unknown`，规则只能放行 |
| tool-semantic-registry | 只有封闭的 CanonicalKind 映射，按工具名分类，不看命令内容 | 统一工具词表 | 没有命令级别的只读语义。Codex 声明表里没有 read 工具 |
| Codex 只读白名单 | 4 条精确字符串，只用于当前动作的 designGate 判定 | — | 历史行不用它；真实数据里只命中 10 次 |
| `sameActionBlockCount` | 所有生产调用方都传 `null`：`behavior-history.ts` 透传，`rule-context-assembler.ts:84` 注释写明"no reliable per-action source" | 原本可以承接重复止损 | 没有数据源，恒为 null |
| 历史 outcome | OpenClaw、WorkBuddy 是 success/failure；Codex 66% 是 unknown | 重复止损、完成前验证 | Codex 基本拿不到 |

**宿主有没有"登记计划/声明范围"的入口？** [事实] 没有。

- 代码里没有任何供 agent 写计划或范围的工具或 hook。
- 真实数据里与计划相关的工具调用只有：Codex `collaborationfollowup_task` 272 次（子代理协作，不是计划）、WorkBuddy `TaskCreate` 4 次、OpenClaw `suggest_task` 2 次。
- 三个宿主都没有被 PD 路由、可当作"计划"证据的工具。Codex 原生的计划工具没有出现在 tool_calls 里。[未知] 它是否通过 hook 可见。

**拦截原因能不能完整送到 agent？**

- **Codex** [事实]：`production-rulehost-gate.ts:1010-1015` 把 RuleCode 返回的 `reason` 原样放进 deny。`codex-adapter/src/codec/output-encoder.ts:28-31` 把它写入 `permissionDecisionReason`，只做 trim，不截断。
- **WorkBuddy** [事实]：`workbuddy-adapter/src/codec/output-encoder.ts:49-52` 的做法相同。
- **OpenClaw** [事实]：`gate-block-helper.ts:292-311` 会把原因包进固定文案："Security Gate Blocked … If the blocked path is correct and safe, explain the reasoning to the owner and ask for explicit confirmation to proceed"。只有打开 `principle_receipt_block_copy` 开关并解析到元数据时，才换成原则回执文案。
  - 这段固定文案引导 agent 去**找 Owner 确认**，而不是**补齐证据后重试**，和目标体验相反。
  - 2026-09-17 的激活决定备注写着"已完成真实拦截、Agent 反馈……首次写入重试"，说明 OpenClaw 的 agent 至少有一次收到了原因并做了调整。
- **[未知]** Codex 和 WorkBuddy 宿主拿到 `permissionDecisionReason` 后是否原样交给模型。本次没有做宿主侧实测。
- **[事实] 拦截时点。** Codex 编码器只支持 PreToolUse、PostToolUse、UserPromptSubmit、SessionStart，没有 Stop 或"宣称完成"的时点。「完成前验证」只能借代理时点实现，例如拦 `git commit` 或创建 PR 的 shell 命令。只读路由层面，`rule-host-input-builder.ts` 的注释写明 RuleHost 只评估 write、execute、agent 三类，read/search 不进入规则。

---

## 6. Q5 风险与反证

| 反证 | 证据 | 强度 |
|---|---|---|
| 事实拿不到 | §3：写入时刻 null 比例 98–100%；只读命令改归后不变；Codex 66% 的 outcome 是 unknown，会让整个窗口失效；99% 的路径被脱敏 | **强。** 这推翻的是"中间层能让规则生效"，不是"中间层能改善体验" |
| 唯一受信的"计划"事实只能由 Owner 写 | `design-gate.ts` 路由要求 Owner 身份；声明要绑定 SPEC 文件和摘要 | **强。** 和"不依赖用户手动切换"冲突 |
| 与 SPEC-RULECODE-QUALITY-001 v0.2 冲突 | §3 权威表规定"开发 SPEC 批准"只能来自"宿主可信决定"，**普通仓库文件和模型自报都不能替代**，所以宿主自产的计划不能作为批准。§6 规定"不引入通用 Shell 解析器"，会卡住任何覆盖更广的只读命令分类。§7.2 规定 unknown 不等于 not_approved，所以没有声明时不能拦 | **强。** 需要 Owner 正式修订 SPEC。可以把计划降级为"调查证据"而不是"批准"，但这仍属于"模型自报"类来源 |
| 摩擦 | §4：在 Codex 开发会话里，没有解锁通道时会拦掉 96% 的写入 | 中。有解锁通道时降到每会话约 1 次 |
| 覆盖率 | 约 1/3 的原则完全不能表达，约 1/3 只能部分表达 | 中弱。不能表达的多是输出风格，本来就不归 RuleCode 管 |
| 模式数量过多（违反 P7） | 已生成产物 5/6 只用到「前置证据」；重复止损在 Codex 没有失败数据；完成前验证没有时点 | 中。支持先做 1 个模式，而不是 4 个 |
| 现状几乎不产生效果 | 全部历史只有 1 次真实拦截（实验夹具）；当前没有任何 live 的 RuleCode；PRI-780 的修订记录也写着"0 activations; complex principles degraded to action-only rules" | 说明问题真实存在，同时提醒：只换"写法"不会改变结果 |

没有发现与 ADR 2026-06-28 rulecode-context-v2（包括 PRI-780 修订）或 PRODUCT_IDENTITY 的直接冲突。中间层只要只检查证据、不编排流程，就在"代理治理系统"边界内。如果 PD 开始规定"计划必须包含哪些步骤"或替宿主推进步骤，就越界成了任务编排。

---

## 7. 结论与建议

### 7.1 方向是否成立

- **"LLM 只选模式、填参数、写话术和样例；PD 负责确定性执行，并把参数渲染成人话卡片"：成立，把握中高。**
  - 现有产物 5/6 可以归约成同一模式；
  - intent-contract、example-pack 和 shadow 都能复用；
  - 能直接解决"读不懂代码"的问题；
  - 能用确定性的规则卡片加 shadow 命中记录回答"有没有用"。
- **"装上 PD 后就能达到计划模式的效果"：按当前事实层不成立，把握高。** 事实层不先修，任何模式都会因为 null/unknown 而放行或被跳过，结果和今天一样。

### 7.2 若推进，需要 Owner 拍板的决策点

1. **计划证据的权威等级。** 宿主自产的计划算"批准"还是只算"调查证据"？无论哪种，都要正式修订 SPEC-RULECODE-QUALITY-001 v0.2 §3 的权威表，以及 §7.2 里"unknown 时放行"的语义。这是治理变更，按 AGENTS.md 需要 Owner 明确批准。
2. **由谁登记。** 宿主 agent 自己登记（形态是 MCP 工具，或固定路径的计划文件加摘要绑定），还是仍然只由 Owner 登记？前者满足"不切换模式"，代价是信任自报；后者安全，但需要人手操作。
3. **证据缺失时的默认行为。** 对已获批、并声明为"前置证据"的规则，事实是 unknown 时选择拦截（fail-closed，摩擦高、安全），还是保持现在的放行（无效）？这会改变 §7.2 的四态语义。
4. **是否接受命令级只读分类。** 历史里的只读 shell 不能算调查证据，「前置证据」就只能依赖"计划"这一种证据。要接受命令分类，就要修订 SPEC §6 "不引入通用 Shell 解析器"这条禁令，或者限定为一个有边界、有测试的白名单。
5. **路径脱敏与事实精度的取舍。** 历史路径被存成 basename 是隐私决策。要让"读过目标文件"这类事实成立，需要另存一个不可逆的路径指纹（例如 hash）。这是存储契约变更。
6. **起步范围。** 建议只做「前置证据」一个模式。重复止损要等 Codex 的 outcome 和 sameActionBlockCount 有数据源；完成前验证要等有完成时点。这符合 P7。
7. **OpenClaw 拦截文案。** 是否把"向 Owner 请求确认"改成"补齐所列证据后重试"？这是 Owner 可见行为的变更。

### 7.3 修复建议（只列方向，不给实现细节）

建议的先后顺序：先接通事实，再做中间层。

- **(a)** 修好 Codex 历史可用性：`unknown` outcome 会让整个窗口失效；`project_dir` 为 null 的旧行会让范围判定失败。这是最大的单点。
- **(b)** 给"计划/范围"一个受信的证据来源。可以先复用 designGate 的数据结构和 scope 比对，只扩展"由谁写入"。
- **(c)** 重新评估 `computeConservativeBehaviorFacts` 的"任何 execute 都降级"策略，例如对已识别的只读命令网开一面，或者改为提供下限事实。这要配合决策点 4。
- **(d)** 前三项接通后，再引入「前置证据」模式并用参数渲染规则卡片，在 shadow 里对新会话观察命中情况。
- **(e)** "用 Owner 历史会话回放并标注"需要一个离线回放入口。shadow 只能看新会话，这个入口现在不存在。

后续候选（不在本次范围）：

- WorkBuddy 没有 designGate provider；
- Codex 宿主是否把 `permissionDecisionReason` 原样交给模型，需要实测；
- `template-generator.ts` 和旧 `PrincipleCompiler` 是否仍有生产消费者。

---

## 附录：关键代码引用

- 保守降级：`packages/principles-core/src/runtime/internalization/rule-context-v2.ts:421-442`，`computeConservativeBehaviorFacts` 遇到任何 execute 或 other 调用、或窗口被截断时，把所有事实置为 null。
- 历史组装：`packages/host-runtime/src/behavior-history.ts:18,47-50`，outcome 只接受三个枚举值，否则整个窗口 unavailable。
- Codex provider：`packages/host-runtime/src/codex-rule-context-provider.ts:14-20`（4 条精确只读白名单），`:94-145`（历史读取、范围判定、保守事实）。
- 窗口长度：OpenClaw `packages/openclaw-plugin/src/core/rule-context-assembler.ts:46`（20）；Codex 和 WorkBuddy 为 100。
- V2 规则跳过与 designGate 例外：`packages/host-runtime/src/production-rulehost-gate.ts:745-793`。
- deny 原因透传：`production-rulehost-gate.ts:1010-1015`；`packages/codex-adapter/src/codec/output-encoder.ts:28-31`；`packages/workbuddy-adapter/src/codec/output-encoder.ts:49-52`；`packages/openclaw-plugin/src/hooks/gate-block-helper.ts:228-311`。
- designGate：`packages/principles-core/src/runtime/internalization/design-gate-facts.ts`；`packages/host-runtime/src/design-gate-facts.ts:157-247`；写入方 `packages/pd-console/src/server/routes/design-gate.ts`。
- 路径脱敏：`packages/principles-core/src/runtime/evidence-sanitizer.ts:221-230`。
- 工具语义：`packages/codex-adapter/src/tool-semantics.ts:33-41`；`packages/openclaw-plugin/src/constants/tool-semantics.ts:71-76`；`packages/workbuddy-adapter/src/tool-semantics.ts:35-40`。
