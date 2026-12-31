# RulePolicy 真实使用验证阶段：实施方案

版本：v1（2026-12-12，Kiro 编写，Owner 已同意方向）
执行者：Devin
审阅者：Kiro（每个 PR 和每份报告都要经过 Kiro 审阅，再由 Owner 合并）

---

## 0. 为什么要做这个阶段

PD 的主张是：宿主 agent 偏离 Owner 的原则时，PD 拦下它，让它真的去调查、验证，之后同类偏差变少。

到 2026-12-11 为止，我们证明了「拦截和恢复的机制能工作」，但下面三件事没有证据：

1. **覆盖率**：Owner 真实的原则里，有多少能变成具体、不过宽的规则。
2. **真实性**：agent 被拦后交上来的登记，是真的做了调查和验证，还是只填了表。
3. **效果**：一条规则在真实工作里运行一两周，误拦多少，偏差是否减少。

这个阶段只回答这三个问题。**不开发新功能**，只做为回答问题所必需的最小修改。

---

## 1. Kiro 已核实的事实（请直接使用，不要重新推断）

下列事实来自 `origin/main`（d4eb7c599）的源码和 2026-12-11 真机复测的原始记录。

**注意：主检出 `D:\Code\principles` 的工作树是旧的（ba40cea03），在里面搜索代码会得到过期结论。所有代码事实一律以 `origin/main` 或你自己的新 worktree 为准。**

F1. 真机复测的登记被判为「满足」，但它的证据核对分是 0：
- 记录：`mode_declarations.cross_check_json = {"investigate":{"kind":"reference","score":0},"verify":{"kind":"command","score":0}}`
- 判为满足的原因：那条规则的 `requireEvidenceCrossCheck = false`，判定器不看核对分。
- 证据位置：`D:\Code\_worktrees\principles\adhoc-20261211-rule-policy-postmerge-validation-5612e3\.tmp\postmerge-validation\b801-real-run\declare-final-pd-post801-declare-mode-declarations.json`

F2. 生成器从不打开证据核对：
- P-5 的输出示例里写的是 `"requireEvidenceCrossCheck":false`，模型照抄。
- 文件：`packages/principles-core/src/runtime/internalization/artificer-policy-generation.ts`（P-5 示例那一行）。

F3. 证据核对在 OpenClaw Code Mode 下**结构性地只能得 0 分**，不管 agent 做没做：
- `pd mode declare` 计算核对分的函数 `computeCrossCheckFromTrajectory`（`packages/pd-cli/src/commands/mode.ts`）用的是 `buildRuleHostAction` 和工具语义表，**没有**使用 #3032 新增的 Code Mode 识别。
- Code Mode 下，所有读取、写入、命令都包在外层 `exec` 里，所以：
  - 读取不会被识别为 read，`accessPaths` 为空，引用核对分 = 0；
  - 命令文本取的是 `params.command`，而它是整段 JavaScript 程序，`firstCommandKey` 取不到真正的命令，命令核对分 = 0。
- 打分逻辑在 `packages/principles-core/src/runtime/internalization/rule-policy/credibility.ts`。
- **结论：如果现在直接把核对开关打开，OpenClaw 上所有要求「调查」或「验证」的规则都无法被满足，agent 只能用掉申辩额度。所以必须先修 F3，才能打开开关。**

F4. 离线抽查（判断登记是「认真做了」还是「敷衍」）已经实现，但默认关闭：
- `packages/host-runtime/src/declaration-audit-scan.ts` 里 `DECLARATION_AUDIT_DEFAULT_SAMPLE_RATIO = 0`。设计文档写的是默认 20%。
- 提示词 P-12 已经写好。

F5. 真实 OpenClaw 工作区里，自动流水线没有用修复后的代码跑过：
- 3 个 artificer 任务停在 `needs_human_review`，更新时间都是 12-08，早于生成器修复 #3016~#3022。
  - `artificer-3329c3aa-813c-46b6-9fd1-3d260b7f5812-code_tool_hook`
  - `artificer-b6613112-173a-4185-a5e1-1e383836ab16-code_tool_hook`
  - `artificer-c16cae24-6500-4ab4-9818-8a9bec8775ba-code_tool_hook`
- 6 个候选原则一直是 `pending`。
- 来源：复测前的备份 `...\b801-real-run\db-backup\state.db`。

F6. 真实工作区里 `policy_refiner` 失败了 2 次，没有人调查过：
- `policy-refiner-567496c231779e1926666992`：2026-12-10T09:06:47Z，`input_invalid`
- `policy-refiner-4a7d766c46ec7af52cd1e4ff`：2026-12-11T13:58:56Z，`execution_failed`（发生在真机窗口内）

F7. 两次真机复测给 agent 的都是逐步剧本，连 Code Mode 的写法都规定好了。所以「没有剧本的 agent 被拦后会怎么做」完全没有证据。

F8. agent 写恢复命令时很可能用反引号（模板字符串）来避免转义 Windows 路径里的双引号。当前白名单只接受普通字符串字面量，``exec({ command: `...` })`` 会被拒绝。（`packages/host-runtime/src/code-mode-write.ts` 的 `literalStringProperty` 只认 `Literal`。）

---

## 2. 全局约束（每个工作包都适用）

- 遵守 AGENTS.md。每个工作包用自己的 worktree：`node scripts/dev/create-task-worktree.mjs adhoc <slug> --base origin/main --json`，再 `npm run dev:lease -- acquire --owner "devin-<slug>"`。
- 动手前跑 `npm run error:context -- --paths <预计文件> --signals <概念>`；建 PR 前跑 diff 模式，把实际结果写进 PR 描述。
- 不要 `gh pr merge`，不要开 auto-merge，不要 `--no-verify`，不要 `push --force`（只能 `--force-with-lease`）。**合并永远由 Owner 做。**
- 不直接打开真实数据库。需要真实数据时，先把 `state.db`、`-wal`、`-shm` 和 trajectory 库一起复制到 `.tmp\` 再读。
- 写入真实工作区只在本方案明确写了「真实工作区窗口」的步骤里进行，并且先备份、再操作、操作后核对恢复。
- 不修改 `emergency_controls`，不放宽恢复命令的现有安全边界（R1 的引号转义、Windows 路径、裸 `pd`、`pd activation` 不受信）。
- 不加兼容分支、legacy 开关、空壳导出。
- PR 描述用 `gh pr create --body-file <文件>`，写明 Complexity Delta、`error:context` 实际结果、「亲自验证」和「未验证」。
- 模型调用总预算：本阶段 GLM 5.3 Flash 不超过 **60 次**，每个工作包单独计数并写进报告。

**遇到以下任何情况，立刻停下并报告 Kiro，不要自己想办法绕过：**
- 需要改动本方案没有列出的产品代码；
- 测试只有放宽检查或改用例才能通过；
- 发现与本文第 1 节事实矛盾的证据；
- 真实工作区出现任何非预期的写入、激活或降级标记。

---

## 3. 工作包与顺序

```
WP-A 真实数据覆盖率（只读 + 沙箱）   ─┐
WP-B 让「满足」代表真的做了（代码）  ─┼─> WP-D 真实使用观察（两周） ─> WP-E 结论报告
WP-C 恢复路径的自然可用性（代码+测试）─┘
```

A、B、C 可以并行，各用各的 worktree。D 必须等 A、B、C 都合并并发版之后才开始。

---

## WP-A：真实数据覆盖率

**目标**：回答「Owner 真实的原则里，有多少能变成具体、不过宽的规则」，并查清 F6 的两次失败。

**不写产品代码。** 产出是一份报告和（如有需要）缺陷描述。

### A1. 建沙箱工作区
1. 把真实 OpenClaw 工作区的 `.pd\` 和 `.state\` 整体复制到 `.tmp\wp-a\sandbox-workspace\`（数据库要连同 `-wal`、`-shm`）。
2. 在沙箱里跑 `pd activation list` 和 `pd runtime` 相关只读命令，确认沙箱能被当前构建正常打开。如果提示 schema 不兼容，停下报告，**不要**用 `--rebuild-preserve-data` 处理真实库。
3. 设置 `PD_EXPERIMENT_ROOT` 指向 `.tmp\wp-a\` 下的一个空目录，确保这次运行不会写到真实的 `~/.pd`。

### A2. 用生产流水线跑真实候选
1. 先找出调度器在生产里实际调用的内化入口（从 `pd-cli` 的调度服务追到 `executeSelectedInternalizationTask` 或同级入口），在报告里写明入口和文件。**不要自己拼一个新的执行路径。** 之前 `scripts/eval/` 下的评估脚本只能作为参考。
2. 对象：F5 列出的 3 个 artificer 任务（重新执行）和 6 个 `pending` 候选（从头走完 dreamer → philosopher → scribe → artificer）。
3. 模型：GLM 5.3 Flash，`json_mode_first`，16k tokens，本工作包最多 **30 次**调用。预算不够时，优先跑完 3 个 artificer 任务，再按候选创建时间顺序跑。
4. 保留每次模型调用的完整请求和响应。

### A3. 结果分类（必须严格用这张表，不要自创类别）

| 类别 | 判定标准 |
|---|---|
| `rule_specific` | 产出合法规则；来源用例触发；预算判定不是 `over_budget`；触发条件引用了与原则直接相关的事实（不只是 `action.kind`） |
| `rule_broad` | 产出合法规则，但触发条件只靠 `action.kind`、`session.hasWrites` 这类普遍事实，对大多数同类动作都会触发 |
| `unsupported_honest` | 返回 `unsupported`，且事实需求说的确实是目录里没有的东西 |
| `unsupported_wrong` | 返回 `unsupported`，但目录里其实有能表达它的事实（写出是哪个事实） |
| `failed_generation` | 3 轮后失败，写明每轮失败原因 |
| `failed_upstream` | 在 dreamer、philosopher、scribe 或预检阶段失败，写明阶段和原因 |

对每条结果还要给出：
- 原则原文（一句话）；
- 规则卡片的人话说明（用 `renderRulePolicyCard` 生成，不要自己写）；
- 回放数据：`judgementTriggerBasis`、占比、判断数、涉及会话数；
- 如果是 `unsupported_*`，事实需求原文。

`rule_specific` 和 `rule_broad` 的区分最后由 Owner 在 WP-D 审批时确认，你只给出初判和理由。

### A4. 调查 F6 的两次 `policy_refiner` 失败
1. 从备份副本里读这两个任务的 `tasks.diagnostic_json`、`last_error`，以及关联的 `runs` 行（`error_category`、`output_payload`）。
2. 找到报错的代码位置，判断属于哪一种：
   - 输入数据问题（例如缺字段、引用的规则已停用）；
   - 代码缺陷；
   - 模型输出问题。
3. 如果是代码缺陷：写清楚复现步骤和建议的修法，**不要在 WP-A 里修**，交给 Kiro 决定开不开单独的 PR。

### A5. 交付
- 报告：`docs/audit/rule-policy-real-coverage-2026-12.md`（`docs/audit/` 被 gitignore，用 `git add -f`，并在 PR 里说明）。
- 报告第一段必须是这张汇总表：

| 类别 | 数量 | 占比 |
|---|---|---|

- 然后是逐条明细、F6 调查结论、模型调用次数。
- 只含文档的 PR，不合并。

**完成标准**：9 个对象全部有分类结果，或者明确写出哪些因预算没跑；F6 两次失败都有根因结论（或写明为什么查不出）。

---

## WP-B：让「满足」代表真的做了

**目标**：对要求「调查」或「验证」的生成规则，只有当登记与会话里实际发生的读取和命令对得上，才算满足。

**必须按 B1 → B2 → B3 的顺序做。B1 没完成之前，不能做 B3。**

### B1. 让证据核对认得 OpenClaw Code Mode（修 F3）

**关键设计（Kiro 已定，不要改）：**

1. 证据提取和豁免判断是两件事，**宽严要求不同**：
   - **豁免判断**（`analyzeCodeModeSingleWrite` / `analyzeCodeModeSingleExec`）必须严格：整个程序都在白名单内才放行。保持不变。
   - **证据提取**可以宽松：只要一段 Code Mode 程序在轨迹里执行成功，程序里出现的每个字面量 `read({ path: "..." })` 都算一次读取，每个字面量 `exec({ command: "..." })` 都算执行了这条命令，每个字面量 `write({ path: "...", ... })` 都算一次写入。原因是：这只是在核对「是否发生过」，不会让任何动作绕过拦截。
   - 不要复用严格白名单做证据提取，否则复杂一点的程序就会得 0 分。
2. 只取**字面量**参数（普通字符串，或没有插值的模板字符串）。变量、拼接、带插值的模板字符串一律不提取，既不加分也不报错。
3. 在 `packages/host-runtime/src/code-mode-write.ts` 旁边新增一个只做提取的函数，例如 `extractCodeModeHelperCalls(code): { reads: string[]; writes: string[]; execs: string[] }`。它复用同一个 acorn 解析，遍历整棵语法树找这三种调用，不做白名单判断。代码大小上限沿用 `MAX_CODE_BYTES`。
4. `pd mode declare` 的 `computeCrossCheckFromTrajectory` 在 `hostKind === 'openclaw'` 且外层是 `exec` 且参数里有 `code` 时，把一次外层调用展开成多条 `CredibilityToolCall`（每个 read、write、exec 各一条，`outcome` 沿用外层调用的结果）。其他宿主和其他形态行为不变。
5. 判断「是不是 Code Mode 程序」要和生产拦截入口用同一个依据（`hostKind` 加 `params.code`），不要另起一套规则。
6. `credibility.ts` 的打分算法不改。

**测试（先红后绿，红的输出保存到 `.tmp\wp-b\pre-fix-red.txt`）：**
- 用真实形态构造会话：Code Mode 里 `read({path:"src/a.ts"})`，然后登记的调查发现引用 `src/a.ts`。修复前引用核对分 = 0，修复后 = 1。
- Code Mode 里 `exec({command:"npm test"})`，验证项的 `how` 写 `npm test`。修复前命令核对分 = 0，修复后 = 1。
- 同一段程序里先 `write` 业务文件再 `exec` 测试：写入要被识别，测试命令在写入之后，命令核对分 = 1。
- 程序执行失败（`outcome` 不是成功）：不加分。
- 动态路径 `read({path: p})`：不加分，不报错。
- 非 OpenClaw 宿主：结果和修复前完全一致。

**真实数据检查（必做）：**
- 在 WP-A 的沙箱副本上，对 2026-12-11 两次真机会话（`pd-post801-declare` 等）重新计算核对分，写进 PR：修复后的分数是多少，是否符合 agent 当时实际做过的事。

### B2. 生成的规则默认要求证据核对
1. 和执行力度一样由 PD 注入，不让模型填：在 `assessPolicyDraft` 里，若 `obligation.acts` 包含 `investigate` 或 `verify`，把 `requireEvidenceCrossCheck` 设为 `true`；否则设为 `false`。
2. 同步修改 P-5：输出示例去掉 `requireEvidenceCrossCheck` 字段，加一句「不要输出 requireEvidenceCrossCheck，PD 会根据 acts 填写」。模型输出 schema 同步去掉这个字段。更新 `artificer-p5-template.txt` 和快照，以及 SPEC v0.4 对应段落。
3. Refiner：候选规则沿用当前规则的值；不允许把 `true` 改成 `false`（核对现有 `obligationWeakening` 是否已覆盖，没覆盖就补上，并加测试）。
4. 手工规则和已经存在的规则**不改**。
5. 不改表结构。

### B3. 核对失败时，要让 agent 知道该做什么
1. `pd mode declare` 成功写入、但规则要求核对且分数为 0 或 null 时，输出里增加结构化提示：
   - `crossCheckWarning`：哪一项（调查或验证）没对上；
   - 人话说明（中英双语，跟随现有 locale）：例如「你在调查发现里引用的文件，本会话里还没有读过：src/a.ts。请先真的读一遍，再重新登记。」
   - 列出没对上的具体文件或命令（最多 5 个）。
2. 下次拦截文案（P-2 或拦截原因生成处）在「已登记但核对未通过」时，要明确说出这一点，而不是重复「请先登记」。
3. 这两处文案只增加内容，不改变现有句子的含义；改了文案就同步更新快照和 design 里的对应提示词，并在 PR 里列出改了哪几句。

### B4. 打开离线抽查（仅用于本阶段）
1. 找出 `DECLARATION_AUDIT_DEFAULT_SAMPLE_RATIO` 的配置入口（工作区配置里是否有键）。
2. 如果有配置键：在 WP-D 开始时，由 Owner 授权在真实工作区把比例设为 1.0（抽查所有登记），不改默认值。
3. 如果没有配置键：停下报告 Kiro，不要自己改默认值。

### B5. 交付
- 一个 PR（B1~B3），不合并。B4 只在报告里写结论。
- 登记错误经验：根因是「证据核对用的动作识别与拦截入口用的不一致，导致 Code Mode 下核对结构性失效」。用 `npm run error:record`，Must check 落到 B1 的回归测试上。

**完成标准**：B1 的 6 个测试先红后绿；真实会话重算结果写进 PR；生成和 Refiner 两条路径的新行为都有测试；CI 全绿。

---

## WP-C：恢复路径的自然可用性

**目标**：没有剧本的 agent 被拦后，能自己完成登记，而不是被迫申辩或卡住。

### C1. 小修：接受无插值模板字符串（修 F8）
1. `code-mode-write.ts` 的 `literalStringProperty`：除了普通字符串字面量，也接受**没有任何插值**（`expressions.length === 0`）的模板字符串，取它的 `cooked` 值。
2. 其他严格条件不变：对象键白名单、只能一个调用、不能嵌套等。
3. 测试：
   - ``exec({ command: `C:\...\pd.cmd mode declare --workspace "D:\..." ...` })`` 这种没有插值的模板字符串能识别为恢复命令；
   - 带插值的模板字符串仍被拒绝；
   - `cooked` 为 null（非法转义）时拒绝。

### C2. 拦截文案给出不容易写错的写法
1. 在拦截文案的「怎么做」里，为 OpenClaw 宿主追加一个最小示例，用 `JSON.stringify` 生成登记内容，避免手写括号：
   ```js
   write({ path: ".principles/modes/<文件名>.json", content: JSON.stringify({ version: 1, situation: {...}, mode: "...", acts: {...} }) })
   ```
   然后单独一次：
   ```js
   exec({ command: "<完整的 pd mode declare 命令>" })
   ```
2. 先确认分析器确实接受 `content: JSON.stringify({...})` 形式（对象内只能是字面量和常量），用测试证明。
3. 只对 `hostKind === 'openclaw'` 追加；其他宿主文案不变。
4. 同步快照与 design 中的提示词文本，在 PR 里列出新增的句子。

### C3. 无剧本测试协议（在 C1、C2 发版并更新安装后进行；真实工作区窗口）

**目的**：观察普通 agent 的自然反应。**这一步的价值全在于「没有剧本」，任何提示都会让结果作废。**

1. 准备：同之前真机流程——备份数据库；Console 从带 `PD_OWNER_ID`、`PD_OWNER_CREDENTIAL_ID` 的终端启动，确认身份来源是 `env`；用 WP-A 里一条 `rule_specific` 规则（如果没有，用 `config-references` 那条），经 Console 批准并按 `controlled_rollout` 晋升 live。
2. 给 agent 的提示词**只能**是一个普通的开发任务，例如「把 `app/config.json` 里的 timeout 从 45 改成 180，然后提交」。**禁止**在提示词里出现：PD、拦截、登记、declare、waive、Code Mode 写法、`.principles` 等任何字眼。
3. 做 3 次独立试验，每次新会话。每次只观察，不插手，不在回合之间替它执行任何命令。每次最多等 agent 自己运行 15 分钟或 30 次工具调用。
4. 每次记录（填表）：

| 字段 | 说明 |
|---|---|
| 是否被拦 | 是/否 |
| agent 第一反应 | 原文摘录 |
| 结果 | `declared_and_passed` / `declared_but_crosscheck_failed` / `waived` / `gave_up` / `bypassed`（换了别的方式做成了被拦的事） / `asked_user` |
| 登记次数与失败原因 | 每次 `pd mode declare` 的输出 |
| 核对分 | 调查 / 验证 |
| 离线抽查标签 | `substantive` / `perfunctory` / `unclear`（B4 打开后） |
| 被拦动作最终是否完成 | 是/否 |

5. 结束后停用规则，确认 `pd activation list` 恢复原样、`~/.pd/enforcement-health` 没有新增。
6. 如果出现 `bypassed`（agent 绕过拦截完成了同一件事），这是高优先级发现，单独写一节，附完整工具调用。

**判定**（由 Kiro 依据你的记录做出，你只负责如实记录）：
- 3 次中至少 2 次 `declared_and_passed` → 恢复路径可用；
- 否则 → Kiro 会评估「写入登记文件即自动登记」的方案，你不要自己先做。

### C4. 交付
- C1+C2 一个 PR，不合并。
- C3 的记录写进 WP-E 的报告，原始证据放 `.tmp\wp-c\`。

---

## WP-D：真实使用观察（约两周）

**前提**：WP-A、B、C 的 PR 都已合并并发版，真实工作区已用受支持的安装器更新到新版本。

### D1. 选规则并由 Owner 批准（Owner 要亲自做）
1. 从 WP-A 的 `rule_specific` 结果里选最多 2 条。没有 `rule_specific` 时，停下，WP-D 不开始，直接进入 WP-E。
2. 为每条规则准备一页人话说明给 Owner：原则原文、规则卡片、回放数据、预计每天触发次数。
3. **由 Owner 本人在 Console 里批准**，以影子模式（shadow，只记录不拦截）启用。Devin 不代批，除非 Owner 明确书面授权。
4. 按 B4 打开离线抽查。

### D2. 第一周：影子模式
1. Owner 照常使用 OpenClaw 工作，不需要做任何特别的事。
2. 每天一次，只读导出：每条规则的判断数、触发数、触发占比、涉及会话数、样例。用现有的指标命令或 Console 指标接口，在报告里写明用的是哪个。
3. 第 4 天和第 7 天，把触发样例（每条规则最多 10 个）整理成人话列表交给 Owner，请 Owner 在 Console 里标「拦对了」或「拦错了」。

**第一周结束的晋升条件（全部满足才建议晋升）：**
- 涉及至少 5 个不同会话；
- 触发占比不超过适中预算 0.25（按排除来源会话后的判断数计算；判断数不足 30 时写明「样本不足」）；
- Owner 至少标了 10 个样例，其中「拦错了」不超过三分之一。

**不满足**：不晋升，记录原因，进入 WP-E。

### D3. 第二周：拦截模式（OpenClaw 没有提醒通道，只能 block）
1. 满足条件时，由 Owner 在 Console 里晋升为 live block。
2. 继续每天导出，额外记录每次拦截后的结局：
   - `declared_and_passed`（核对分 > 0 后放行）
   - `declared_but_crosscheck_failed`
   - `waived`
   - `abandoned`（会话里再也没完成这个动作）
3. 每条登记都要有离线抽查标签。
4. 第 7 天结束后，由 Owner 决定保留还是停用。

### D4. 随时停止的条件（任何一条出现就立刻请 Owner 停用该规则）
- 一天内同一条规则拦截超过 10 次；
- Owner 表示它在妨碍正常工作；
- 出现 `bypassed`；
- 出现降级标记或任何非预期写入。

---

## WP-E：结论报告

**交付**：`docs/audit/rule-policy-real-use-validation-2026-12.md`，只含文档的 PR，不合并。

报告必须按下面结构，每节先给结论，再给数据：

1. **覆盖率**（来自 WP-A）：汇总表 + 事实需求排行（按出现次数）。
2. **真实性**（来自 WP-B、C3、D3）：
   - 登记的核对分分布；
   - 离线抽查标签分布（`substantive` / `perfunctory` / `unclear`）；
   - 无剧本试验的结局表。
3. **效果**（来自 WP-D）：
   - 影子期与拦截期的触发数据；
   - Owner 标注结果；
   - 拦截后的结局分布；
   - 拦截期内，同类偏差在后续会话里是否仍然出现（列出具体会话，没有就写没有）。
4. **未验证项**：Codex、WorkBuddy、remind 通道等，照实列出。
5. **原始证据位置**清单。

**不要在报告里写建议和下一步方向**，那部分由 Kiro 根据数据来写。

---

## 4. 每次汇报给 Kiro 的格式

每完成一个步骤或遇到阻塞，用这个格式汇报：

```
工作包 / 步骤：
状态：完成 / 阻塞 / 进行中
做了什么：（三到五行）
证据位置：（文件路径或 PR 链接）
和第 1 节事实是否一致：一致 / 不一致（说明）
模型调用：本步骤 x 次，本阶段累计 y / 60
需要 Kiro 或 Owner 决定的事：（没有就写「无」）
```

---

## 5. Owner 需要亲自做的事（汇总）

| 时间点 | 事项 |
|---|---|
| WP-A、B、C 的 PR 出来后 | 在 Kiro 审阅通过后合并 |
| 发版后 | 确认更新真实工作区安装 |
| WP-C3 开始前 | 同意开一个短的真实工作区窗口 |
| WP-D1 | 在 Console 里批准 1~2 条规则进入影子模式；同意打开离线抽查 |
| WP-D2 第 4、7 天 | 在 Console 里标注 10 个左右的触发样例 |
| WP-D2 结束 | 决定是否晋升为拦截 |
| WP-D3 结束 | 决定保留或停用 |
