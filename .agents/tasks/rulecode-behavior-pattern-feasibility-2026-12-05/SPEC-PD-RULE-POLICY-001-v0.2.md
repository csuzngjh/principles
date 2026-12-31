# SPEC-PD-RULE-POLICY-001 v0.2：从「LLM 写规则代码」到「LLM 选规则模式」

- **日期**：2026-12-05
- **状态**：Draft，等待 Owner 批准。Owner 批准本稿，即同时批准 §7 列出的三处治理修订。
- **v0.2 自查修订**（相对 v0.1）：
  - 修复四个会让功能失效的问题：
    - 写计划文件本身会被拦，形成死锁（D11）；
    - `pd plan declare` 可能被其他规则拦截（D12）；
    - 多文件补丁只检查第一个文件，可以绕过（R2）；
    - Windows 路径大小写不一致导致范围判断出错（R2）。
  - 补充：
    - 被拦截的写入不计入改动文件数；
    - 范围不能登记为整个项目；
    - 计划内容存储前先脱敏；
    - 编译器专属元数据；
    - shadow 统计口径改为按会话；
    - 主动提示宿主先登记计划（O4）；
    - 会话 id 一致性校验；
    - 子代理会话的处理。
  - 收窄：豁免路径改用前缀匹配，不用 glob；阶段 1 只保留功能必需项，另外两项改为独立修复。
- **适用仓库**：`d:\Code\principles`（main，`f0ff30fca`）
- **证据来源**：
  - 调查报告 `.agents/tasks/rulecode-behavior-pattern-feasibility-2026-12-05/report.md`（下称"调查报告"）。数据来自 2026-12-04 备份，包含 Codex 24103 次、OpenClaw 21778 次、WorkBuddy 244 次工具调用。
  - 宿主源码核实：`D:\Code\codex`（`a1604a8c05`）、`D:\Code\openclaw`（`63fbea0c0fc`）、OpenClaw 工作区 `D:\.openclaw\workspace`。
- **规模**：重任务。跨 core、host-runtime、pd-cli、openclaw-plugin、pd-console 五个包，新增一张表和一个 CLI 命令。按 §9 分四个阶段交付，每阶段独立可验收。

---

## 0. 给 Owner 的一页说明

**你要的效果**：装上 PD 后，即使没切到计划模式，宿主在做复杂开发任务时，如果没有先调查、没有写计划，也会被拦下。拦截时宿主会被告知原因和该做什么；做完后自动放行，不需要你介入。

**现在为什么做不到**：
1. 规则判断依赖的事实在 98%～100% 的写入时刻是"未知"，规则只能放行。
2. 宿主没有地方登记"我已经调查完、计划是这样"。
3. 每条规则是 LLM 写的一段代码，你读不懂，也不知道它是否有效。

**本 SPEC 做四件事**：
1. **修事实**：修复让历史记录整段失效的问题，并新增一个可靠的"本会话改了几个文件"计数。
2. **给宿主一个登记计划的入口**：被拦下后，宿主按提示把计划写成一个 JSON 文件，放在项目的 `.principles/plans/` 目录下（写这个目录不会被拦）。然后运行一条 `pd plan declare` 命令登记，之后的写入放行。规则生效期间，PD 也会在提示词里提醒宿主：复杂任务先登记计划。这样多数情况下宿主会主动登记，不需要先被拦一次。改动超出计划声明的范围时，会再次被拦，要求更新计划。
3. **规则不再由 LLM 写代码**：LLM 只负责判断"这条原则属于哪种行为模式"、填几个参数、写拦截理由。代码由 PD 用固定模板生成。第一版只做一种模式：**前置证据**，即"某类动作之前必须有某种证据"。计划模式就是这个模式的一个实例。
4. **让你看得懂、看得到效果**：每条规则在审批页显示成一句人话。上线前能看到"按你过去的会话，这条规则会在多少个会话里拦一次"。上线后能看到拦了几次，以及宿主被拦后有多少次登记了计划。

**你批准后意味着**（§7）：
- 宿主自己登记的计划，可以作为"已调查、已计划"的证据，用来解锁"前置证据"类规则。
- 它**不能**代替你对设计 SPEC 的批准。需要你批准设计的规则仍然只认你在 Console 里的声明。
- 新规则不再由 LLM 自由写代码。不属于已支持模式的原则，留在提示词通道，并明确标记为"暂不支持硬规则"。

**会带来什么摩擦**：按历史数据，阈值设为"本会话改动 ≥3 个文件"时，Codex 约 72% 的开发会话、OpenClaw 约 32% 的会话会被拦一次，然后宿主补计划。阈值在上线前可以按你的回放结果调整。

**怎么关掉**：在 Console 或用 `pd activation` 停用这条规则即可，立刻生效。规则默认先进入 shadow 模式（只记录不拦截），由你手动升到 live。

---

## 1. 背景与证据

| 事实 | 来源 |
|---|---|
| 写入时刻 readCount、writeCount、uniqueWritePathCount 为 null 的比例：Codex 100%，OpenClaw 98.9%，WorkBuddy 100% | 调查报告 §3.2 |
| Codex 66% 的调用 outcome 是 `unknown`。`behavior-history.ts:51-54` 遇到它会让整个历史窗口失效 | 调查报告 §3.2；源码 |
| 1257 个 Codex 写入时刻因为存在 `project_dir IS NULL` 的行，触发 `trajectory_project_scope_incomplete` | 调查报告 §3.2 |
| 历史路径被 `evidence-sanitizer.ts:221-230` 脱敏为 basename，"之前读过这个文件"永远无法判定 | 调查报告 §3.2 |
| 已生成的 6 个 RuleCode 中，5 个可归约为「前置证据 + 3～4 个参数」，1 个是死规则 | 调查报告 §2.3 |
| RuleCode 全部历史只真实拦截过 1 次，发生在实验夹具里 | 调查报告 §3.4、§6 |
| 唯一的受信"计划"事实 designGate 只能由 Owner 写入，没有声明时为 `unknown`，规则放行 | 调查报告 §5 |
| Codex 的 PreToolUse 拦截理由会原样交给模型：`registry.rs:930` 转为 `FunctionCallError::RespondToModel`，`hook_runtime.rs:255` 加上前缀 `Command blocked by PreToolUse hook: <reason>` | Codex 源码 |
| OpenClaw 插件返回 `block` 后，`blockReason` 经 `buildBlockedToolResult` 作为工具结果交给模型（`agent-tool-definition-adapter.ts:405-412`） | OpenClaw 源码 |
| PD 的 OpenClaw 插件会把理由包进固定文案，要求 agent "向 Owner 解释并请求确认"（`gate-block-helper.ts:292-311`） | 调查报告 §5 |
| Codex 原生 `update_plan` 默认关闭（`config/mod.rs` 中的 `resolve_update_plan_enabled`）；它只是 TODO 清单（`handlers/plan.rs`），不含调查发现和范围 | Codex 源码 |
| OpenClaw agent 每次会话都要写 `memory/YYYY-MM-DD.md`、`MEMORY.md`，工作区和项目目录常常是同一个 | `D:\.openclaw\workspace\AGENTS.md` |
| `bash-risk.ts` 是现有的、有边界的 shell 风险分类器（safe/normal/dangerous/unknown），已在生产 gate 中使用 | 源码 |
| Codex 16682 次 Bash 调用中，约 650 次确定在写文件（Set-Content/Out-File/WriteAllText/Move/Remove-Item）。同期 apply_patch 2062 次 | `.tmp/rulecode-pattern-investigation/spec-shellwrite2.cjs` |

---

## 2. 目标、非目标与边界

### 2.1 目标
- **G1**：宿主在复杂写入前没有登记计划时，会被确定性地拦下。拦截理由说明原因，并给出可直接执行的登记命令。登记后放行。
- **G2**：写入超出已登记的计划范围时，同样被拦下，并提示更新计划。
- **G3**：规则由 PD 模板生成，Owner 看到的是由参数确定性渲染的一句人话。
- **G4**：Owner 在上线前能看到预估拦截频率，上线后能看到拦截次数和宿主补计划的转化情况。

### 2.2 非目标
- 不判断计划写得好不好。运行时只检查计划存在、结构完整、范围覆盖当前目标。质量问题由 Owner 在 Console 查看，必要时记为 pain。
- 不安排、不推进宿主的任务步骤，不跟踪待办，不替宿主决定下一步。PD 只在动作发生前检查证据，这是"代理治理"与"任务编排"的边界。
- 第一版不拦截 shell 写文件，只观测（见 D6）。
- 不做"重复止损""完成前验证""范围漂移"以外的其他模式。范围漂移在本 SPEC 中作为「前置证据」的范围参数实现，不单独成为模式。
- 不使用宿主原生的计划工具作为证据（见 D2）。
- 不改 RuleHost 的执行沙箱、digest 校验、shadow/live 机制。

### 2.3 与 PD 产品边界的关系
PD 只负责两件事：工具调用前检查证据是否齐全；记录宿主登记的计划，作为行为证据。计划的写法、步骤、执行顺序都由宿主自己决定。

---

## 3. 设计决策

| 编号 | 决策 | 选择 | 放弃的方案及原因 |
|---|---|---|---|
| D1 | 宿主计划的权威等级 | 计划是"调查与计划证据"，权威来源是宿主经 `pd plan declare` 登记的记录（actor=host_agent）。它只能解锁声明了 `evidence.kind = 'work_plan'` 的规则 | 把计划当作"设计批准"：会让 agent 自我批准，违反 SPEC-RULECODE-QUALITY-001 §3 的核心意图 |
| D2 | 计划由谁登记、怎么登记 | 宿主 agent 通过 shell 运行 `pd plan declare`，计划内容是一个固定 schema 的 JSON 文件。三个宿主都有 shell 工具，一条路径覆盖所有宿主 | 宿主原生计划工具：Codex 的默认关闭且只是 TODO；各宿主不一致。MCP 工具：要求每个宿主额外配置 MCP，安装面更大。Owner 登记：违背"不需要人手切换"的目标 |
| D3 | 计划登记缺失时怎么处理 | 计划存储可读、本会话没有登记记录时，事实状态为 `absent`，这是已知事实，规则据此拦截。存储读失败时为 `unavailable`，规则不执行，并记录降级 | 继续把"没有记录"当 unknown 放行：这正是现在规则无效的原因 |
| D4 | 复杂度触发信号 | 新增事实 `sessionWriteTargets`：本会话中此前 write 类工具涉及的不同目标数的**下限**，加上当前目标。由不受窗口限制的会话级查询得出，不受 execute 调用、窗口截断、outcome unknown 影响 | 继续用 `uniqueWritePathCount`：在保守降级下几乎总是 null。下限值天然成立，即使路径被脱敏成 basename（只会少数，不会多数） |
| D5 | 规则的生成方式 | Artificer 输出结构化的 `RulePolicyV1`，PD 用确定性编译器把它编译成现有 RuleCode 方言的代码。之后的沙箱执行、digest、shadow/live 全部不变 | 继续让 LLM 写自由代码：调查显示它带来的是过拟合和自填依据，没有带来表达力。另起一条不走沙箱的原生执行路径：会产生两套执行路径和两套 digest 语义 |
| D6 | shell 写文件 | 第一版不拦截。对 `bashRisk ∈ {normal, dangerous}` 且本会话无计划、已越过阈值的 shell 调用，只记录观测事件 `policy_shell_mutation_unguarded`，用于决定第二版是否拦截 | 用 `bashRisk` 直接拦截：`normal` 也包含运行测试和内联脚本，会拦掉调查行为本身，误伤代价高。引入更广的 shell 解析：违反 SPEC-RULECODE-QUALITY-001 §6 |
| D7 | 不拦截的路径 | 豁免分两层，都用**相对项目根的路径前缀**匹配，不用 glob（沙箱代码里没有可靠的 glob 实现，前缀匹配可以穷举测试）。第一层是内置豁免：`.principles/plans/`，所有宿主都有，不可去除（D11）。第二层是宿主默认豁免，由宿主适配层声明：OpenClaw 为 `memory/`、`MEMORY.md`、`.state/`、`.principles/`；Codex 和 WorkBuddy 无。LLM 可以在策略里追加豁免，但不能删除内置豁免。豁免路径不计入阈值，也不做范围检查，并且全部显示在规则卡片上。`.pd/` 是 PD 的运行时目录，agent 本不该写入，所以不放进豁免 | 不设豁免：OpenClaw agent 每个会话写记忆文件，几乎每次都会触发阈值 |
| D8 | 旧的自由代码 RuleCode | 遵循 Clean-Slate 纪律，新任务不再生成自由代码。审批时缺少 `RulePolicyV1` 的 code_tool_hook 产物会被拒绝，理由为 `policy_missing`，nextAction 指向重新生成。实施前须核实当前没有 active 的 code_tool_hook 激活（§11 V1） | 保留自由代码作为高级出口：没有真实需求证据，属于为假想需求保留的接缝 |
| D9 | OpenClaw 拦截文案 | 对策略编译出的规则，拦截文本直接使用规则的 reason，不再套"向 Owner 请求确认"的固定文案。非策略来源的拦截文案不变 | 全局改文案：会影响其他与本 SPEC 无关的拦截类型 |
| D10 | 只读命令识别 | 本 SPEC 不需要。解锁依据是计划登记，不是"读过几次" | 扩展只读白名单：需要修订 SPEC §6；调查显示"读过几次"本来就分不出是否真的调查过 |
| D11 | 计划文件放在哪里 | 固定放在 `<项目>/.principles/plans/` 下。这个前缀对所有宿主都是内置豁免，不能通过参数去掉，所以写计划文件本身永远不会被拦。CLI 只接受这个目录下的 `.json` 文件。PD 不修改项目的 `.gitignore`，是否提交这些计划由 Owner 自己决定 | 放在项目任意位置：写计划这一步会被同一条规则拦下，形成死锁。走 stdin：PowerShell 和 bash 的引号规则不同，长 JSON 容易出错。放在系统临时目录：Codex 的沙箱可能不允许写入，路径也不稳定 |
| D12 | `pd plan declare` 不能被任何规则拦截 | 把 `pd plan declare` 注册为新的恢复控制面，capability 为 `work_plan_declare`，加入 `RECOVERY_CONTROL_SURFACES`。宿主识别后在 input 上标记 `action.recoveryControl`。所有编译出的策略对带这个标记的动作一律放行，现有的 verification obligations 探针也会覆盖这一点 | 只依赖"execute 不在触发动作里"：其他规则（例如设计门禁规则会拦截非只读 execute）仍可能拦下它，导致宿主补不了计划 |

---

## 4. 用户可见行为：完整场景

以原则"复杂开发任务动手前先调查、先出方案"为例。规则已经过 Owner 批准，并升到 live。

1. **小改动不受影响**。宿主只改一两个文件时，规则不触发。
2. **第一次被拦**。宿主准备修改本会话第 3 个不同的文件（非豁免路径），且没有登记计划。工具调用被拦下，宿主收到的文本如下（中英文按宿主语言配置）：

   ```
   [PD 规则] 复杂开发任务需要先调查并登记计划。
   原因：<来自原则的一句话，例如"上次在没有调查的情况下改动共享配置，漏改了配对的等待逻辑">
   当前：本会话已修改 3 个文件，还没有登记计划。
   请先：
   1. 阅读和搜索与本任务相关的代码，确认现状；
   2. 在 .principles/plans/ 下按这个格式写一个计划文件（JSON，写这个目录不会被拦）：
      {"goal": "...", "findings": ["..."], "approach": "...", "scope": ["相对路径或目录"], "verification": "..."}
   3. 运行：pd plan declare --workspace "<治理工作区>" --project "<项目目录>" --session "<会话 id>" --plan-file ".principles/plans/<文件名>.json"
   登记成功后重新执行这次修改。
   ```

   命令中的会话 id、工作区和项目目录，由 PD 从宿主事件里取值填入，宿主照抄即可。

3. **宿主补计划**。宿主调查、写计划、运行命令。CLI 返回登记成功、版本号和已登记的范围。
4. **放行**。宿主重试同一个修改，修改目标在 `scope` 之内，规则放行。
5. **范围外再次被拦**。宿主后来改到 `scope` 之外的文件时被拦下，提示"超出已登记计划的范围"，并给出更新命令。更新命令与登记命令相同，会生成新版本。
6. **Owner 视角**：
   - 审批页显示规则卡片；
   - 激活页显示拦截次数和"被拦后登记计划"的次数；
   - 每个会话可以查看宿主登记的计划内容；
   - 发现敷衍的计划时，可以一键记为 pain。

规则处于 shadow 模式时，第 2 步不拦截，只记录"本应拦截"。

---

## 5. 技术设计

### 5.1 阶段 1：事实层修复

本功能只依赖 F3。F1 和 F2 修复的是调查中发现的历史可用性缺陷，不是本功能的前置条件，作为独立 PR 交付，不阻塞后续阶段。之所以放在本 SPEC 里，是因为它们和 F3 改的是同一批文件，一起排期可以避免冲突。

**F1（独立修复）让 `unknown` outcome 成为合法值。**
- `RuleToolOutcome` 增加 `'unknown'`（`rule-context-v2.ts:30`）。`behavior-history.ts` 不再因为 outcome 为 unknown 而让整个窗口失效。
- `computeBehaviorFacts` 和 `computeConservativeBehaviorFacts` 中，凡是依赖 outcome 的计数（如 blocked），遇到 `unknown` 都不计入。
- 这是跨包契约变更，须列出所有 `RuleToolOutcome` 的消费者并逐一核验（EP-02）。

**F2（独立修复）`project_dir` 为空的行。**
- 在新装环境里实测：Codex 新写入的 trajectory 行是否总带 `project_dir`。
- 如果仍有为空的行，修复写入方，使其总是写入 `project_dir`。
- 不做历史数据回填（Clean-Slate）。

**F3 新事实 `sessionWriteTargets`。**
- 加入 `RuleBehaviorFacts`：

  ```ts
  sessionWriteTargets?:
    | { status: 'available'; lowerBound: number; includesCurrent: boolean }
    | { status: 'unavailable'; reason: string };
  ```

- 由各宿主的上下文 provider 计算：Codex 和 WorkBuddy 的 provider，OpenClaw 的 `rule-context-assembler`。
- 计算方式是对 trajectory 存储做一次**会话级、不受窗口限制**的查询：统计本会话中当前调用之前 write 类工具的不同目标键数，再与当前调用的**全部**目标合并（多文件补丁按每个文件分别计）。具体规则：
  - 目标键使用存储里现有的路径，可能已被脱敏；
  - 豁免路径不计入；
  - `outcome = 'blocked'` 的行不计入，因为被拦下的写入并没有真正修改文件。如果计入，宿主每被拦一次计数就会虚增，补完计划后再算范围时也会多出实际没改过的文件；
  - 一个补丁里涉及多个文件时，历史行需要能解析出全部目标。如果某行只能拿到其中一个目标，就按实际能确认的数目计，这与"下限"语义一致。
- 不变量：
  - 这个字段不受 `history.status` 影响。它是下限值，所以在 unavailable 时同样成立。
  - `validateRuleContextV2` 的 unavailable 不变量需要放开这个字段，并加测试锁定。
- 查询失败时为 `unavailable`，并带结构化原因（rc-9）。

### 5.2 阶段 2：工作计划证据

**P1 存储。**
- 在治理工作区的 state.db 新建 `work_plan_declarations` 表，由 core 的新 store 管理。写法参照 `SqliteDesignGateStore`，并在 `io-seam-registry.json` 登记。
- 字段：

  ```
  sequence INTEGER PK, host_kind TEXT, project_workspace_path TEXT, host_session_id TEXT,
  revision INTEGER (>=1, 每会话递增), plan_json TEXT, plan_digest TEXT (sha256),
  scope_json TEXT (realpath 后的绝对路径数组), actor_kind TEXT CHECK = 'host_agent',
  declared_at TEXT, UNIQUE(project_workspace_path, host_session_id, revision)
  ```

- 每个会话以最新 revision 为准。只追加，不删除。
- 本 SPEC 不做撤销功能（见 §12 后续候选）。
- `plan_json` 入库前先经过现有的证据脱敏器（`evidence-sanitizer.ts`）去掉密钥类内容。`plan_digest` 按入库后的内容计算，保证 Console 展示的内容和摘要对得上。
- `host_session_id` 必须与 trajectory 记录、RuleHost input 使用的会话 id 来自同一来源（rc-6）。三个宿主各自是哪个字段（例如 OpenClaw 的 sessionId 与 sessionKey），实施时逐一核实并写测试锁定（§11 V7）。

**P2 计划 schema `WorkPlanV1`。**

```json
{
  "goal": "string, 1..2000",
  "findings": ["string, 1..2000"],
  "approach": "string, 1..4000",
  "scope": ["path, 1..50 项"],
  "verification": "string, 1..2000"
}
```

- 整个文件不超过 32KB。
- 不允许出现未知字段，防止在计划里夹带伪造的批准信息。
- `scope` 中任何一项解析后等于项目根目录，或落在项目根之外，都拒绝登记。否则宿主可以登记"整个项目"，让范围检查失去意义。这是能低成本挡住的最明显的敷衍方式；更细的范围质量问题留给 Owner 查看（§6）。
- 计划文件路径必须位于 `<项目>/.principles/plans/` 下，扩展名为 `.json`（D11）。
- 校验遵循 rc-1 到 rc-5：按 unknown 处理、逐字段校验、用 `Object.hasOwn`。

**P3 CLI `pd plan declare` / `pd plan show`。**
- 参数：
  - `declare --workspace --project --session --plan-file [--host <kind>] [--json]`
  - `show --workspace [--session] [--json]`
- `declare` 的校验：
  - 计划文件 realpath 后必须位于 `<项目>/.principles/plans/` 内，防止通过符号链接读取其他文件。
  - scope 中每个路径解析 realpath 后必须在项目目录内。目标不存在时，按最近一级存在的父目录做 realpath，复用 `realPathForTarget` 的逻辑。
  - 会话 id 非空，并且治理工作区的 trajectory 里存在该会话的记录，防止为不存在的会话登记。
- 校验失败时：不写库，返回结构化的 reason 和 nextAction（cli-5、cli-6）。
- `--json` 模式下 stdout 只输出一个 JSON 对象（cli-1）。
- 必须测试真实的 Commander 注册（cli-7）。
- 实施前须核实 `pd` 是否在三个宿主的 shell PATH 中（§11 V3）。如果不在，拦截文本里给出 `pd` 的绝对路径，由生产 gate 根据已安装的 runtime 位置解析。
- 注册为恢复控制面 `work_plan_declare`（D12）。宿主识别命令时，允许的变体与现有恢复控制面保持一致：参数顺序任意、路径带引号、加 `--json`。识别规则须同时满足两点：
  - `pd plan declare` 后面拼接其他命令（如 `; rm -rf x`）时，**不得**被识别为恢复控制面；
  - 现有的 verification obligations 探针对新增的控制面自动生效，确保任何规则都不会拦截它。

**P4 新事实 `workPlan`。**
- 加入 `RuleBehaviorFacts`：

  ```ts
  workPlan?: {
    version: 1;
    status: 'declared' | 'absent' | 'unavailable';
    revision: number | null;
    planDigest: string | null;
    scopePaths: readonly string[];   // realpath 后的绝对路径
    unavailableReason?: string;
  };
  ```

- 由 `production-rulehost-gate.ts` 读取 state.db 填充。三个宿主共用这一份逻辑，不放进各宿主的 provider。理由是存储在 PD 自己的库里，与宿主无关。
- 只对 `requiredFactKinds` 包含 `'work_plan'` 的规则读取。
- 规则需要 `work_plan` 时，即使 history 不可用也照常执行，与现有的 `design_approval` 例外同一机制（`production-rulehost-gate.ts:745-793`）。
- 这个例外会绕过 SPEC-RULECODE-QUALITY-001 §7.1 的"上下文依赖规则暂停"，因此只给编译器产出的规则：
  - artifact 中必须带有 `RulePolicyV1`；
  - 用同一个编译器重新编译 policy，得到的代码必须与存储的代码逐字节相同；
  - `requiredFactKinds` 由编译器写入，不来自 LLM 输出。

  这三点都满足时 gate 才会放行这个例外。这样能保证享受例外的代码确实不读取 history，不会把"不可用的历史"当作事实来用。
- `workPlan.status === 'unavailable'` 时，或 `sessionWriteTargets.status === 'unavailable'` 时，该规则在本次调用中不执行（evaluationFault: skipped），并调用 `recordDegradedEnforcement`。

### 5.3 阶段 3：规则策略层

**R1 `RulePolicyV1`（core，纯类型和校验）。**

```ts
interface RulePolicyV1 {
  version: 1;
  pattern: 'precondition_evidence';
  principleId: string;
  trigger: {
    actionKinds: readonly ['write'];       // 第一版固定
    minSessionWriteTargets: number;        // 1..20，默认 3
  };
  evidence: { kind: 'work_plan' };
  scope: { enforce: boolean };             // 默认 true
  extraExemptPrefixes: readonly string[];  // 相对项目根的路径前缀，只能追加；内置和宿主默认豁免由编译器合并（D7）
  messages: { why: string };               // 1..300，必须能追溯到 intentContract
}
```

- 校验规则：
  - 拒绝未知字段；
  - 参数越界时 fail-loud；
  - `messages.why` 不得包含命令、路径或批准声明，这些由 PD 生成。
- 拦截文本中"请先……"那部分，包括登记命令、会话 id、路径，**全部由 PD 编译器生成**，LLM 不参与。这样命令一定正确。

**R2 确定性编译器 `compileRulePolicy(policy) → { implementationCode, meta, requiredFactKinds }`。**
- 生成的代码使用现有方言：裸写 `function evaluate(input, helpers)`。所有参数经 `JSON.stringify` 内嵌，并必须通过 `checkForbiddenPatterns` 和返回结构检查。
- 判定逻辑按顺序执行：
  1. 动作带有 `recoveryControl` 标记：`allow`，`matched=false`（D12）。
  2. 动作不是 write 类：`allow`，`matched=false`。
  3. 当前动作的**全部**目标路径中，有任何一个的 `targetEvidence` 未经证明：`allow`，`matched=false`，reason 为 `target_unproven`，同时记录观测事件，方便发现这条漏网路径有多常见。
  4. 去掉豁免路径后没有剩下目标：`allow`。
  5. `workPlan.status === 'absent'` 且 `sessionWriteTargets.lowerBound ≥ min`：`block`，reason 为"需要计划"。
  6. `workPlan.status === 'declared'`、`scope.enforce` 为真，且剩下的目标中**任何一个**不在 `scopePaths` 内：`block`，reason 为"超出范围"，并列出越界的文件。
  7. 其他情况：`allow`。
- 当前动作的目标列表：
  - 多文件补丁使用全部目标，复用 `codex-rule-context-provider.ts:110` 的 `patchTargets` 与 `design-gate-facts.ts` 的 `everyTargetIsInDeclaredScope` 逻辑。
  - `RuleHostInput.action` 目前只有一个 `normalizedPath`。需要新增由宿主派生的 `targetPaths` 字段。三个宿主都要提供这个字段，或者明确声明无法提供。无法提供的宿主，只按单个目标判定，并在规则卡片上注明。
- 路径比较规则：
  - 在宿主侧（gate）统一转成 realpath 后的绝对路径；
  - 在 win32 上不区分大小写；
  - 统一分隔符；
  - 按"路径段前缀"判断包含关系，`src/a` 不包含 `src/ab`。

  编译出的代码只做已经规范化的字符串比较，不在沙箱里做路径解析。
- 拦截 reason 中的动态部分（会话 id、工作区路径、当前计数）在运行时取自 input，编译时不写死。
- 实施前须核实 input 中是否已有 sessionId 和治理工作区路径（`RuleHostInput.session.sessionId` 已存在）。工作区路径如果缺失，由 gate 作为宿主派生事实补入 input，不能来自工具参数。
- 编译结果连同 policy 一起写入 artifact 的 `content_json`。policy 是规则的唯一权威，代码是派生产物。现有的 artifact digest 同时覆盖两者。

**R3 Artificer 和 Evaluator 的调整。**
- Artificer 对 code_tool_hook 通道只输出两种结果：
  - `RulePolicyV1`；
  - `unsupported`，附结构化原因。原则不属于任何已支持的模式时选这个，原则继续留在 prompt 通道。
- 删除 prompt 中所有指导编写自由代码的内容（Clean-Slate）。
- Evaluator 的语义评审对象从代码换成 policy，检查三点：
  - 触发动作和证据类型是否忠于 intentContract；
  - `why` 是否有原文依据；
  - 阈值是否合理。
- 回放验证分两部分：
  - **PD 固定用例矩阵**：每个判定分支各一例，shadow 和 live 各一套，作为每条策略的必过集；
  - **Owner 和 pain 提供的真实样例**：沿用 BehaviorExamplePack。
- 现有的 adversarialResult 剥离、真实回放、缺少 gateDeps 时 fail-closed 等机制全部保留。

**R4 规则卡片渲染 `renderRulePolicyCard(policy, lang)`。**
- 纯函数，不调用 LLM，由参数直接生成中文或英文。例如：

  > 当本会话修改的文件达到 **3** 个（不计 memory/、MEMORY.md 等豁免路径）时，如果宿主还没有登记工作计划，就拦下这次修改，要求它先调查并登记计划。登记后，修改计划范围外的文件也会被拦下，要求更新计划。原因：……
  > 不拦截：读取、搜索、shell 命令。

- Console 的审批页和激活页都显示这张卡片。

### 5.4 阶段 4：宿主文案与 Owner 观察

**O1 OpenClaw 文案**（D9）：策略来源的拦截直接使用规则 reason，不再套固定文案。须测试两种情况：策略来源、非策略来源。

**O2 Console。**
- 激活页每条策略规则显示：
  - shadow 期间"本应拦截"的**会话数**，以及每个会话首次本应拦截的位置。不按写入次数统计：shadow 下宿主不会被拦，也就不会补计划，越过阈值后的每次写入都会算作"本应拦截"，数字会被严重夸大；
  - live 期间的拦截次数；
  - "被拦后同一会话登记了计划"的次数；
  - 观测事件 `policy_shell_mutation_unguarded` 的次数。
- 会话视图可以查看宿主登记的计划（只读），并提供"记为 pain"入口，复用现有的手动 pain 路径。

**O3 离线回放 `pd rule replay --artifact-id <id> [--since <dur>] [--json]`。**
- 用治理工作区的 trajectory 历史，对一条策略做模拟：每个会话第一次越过阈值的位置，以及会被拦的会话数和写入数。
- 历史会话里没有计划登记，因此输出的是"首次拦截"的估计。
- 结果同时在审批页展示，帮助 Owner 在批准前调阈值。
- 只读，不写库。

**O4 主动提示（减少被拦次数）。**
- 有 live 的策略规则时，把规则卡片的一句话版本连同登记方法，加入 PD 现有的原则提示词注入：例如"本工作区的规则要求：改动 3 个以上文件前，先调查并用 `pd plan declare` 登记计划"。这样宿主多数时候会主动登记，拦截只作为兜底。
- 提示词由卡片渲染器生成，不调用 LLM。
- 实施前须核实三个宿主现有的原则注入入口（§11 V8）。Codex 的 PreToolUse 还支持在不拦截的情况下返回 `additional_contexts`（`hook_runtime.rs:240`），可以在越过阈值的前一次写入时注入提醒。这条作为可选项，实测效果后再决定是否启用。
- 规则处于 shadow 时不注入提示，否则 shadow 期间的观测数据会被提示本身干扰。

### 5.5 治理与激活流程（不变部分）
审批、shadow 优先、Owner 升级 live、停用回滚、digest 防篡改、`MAX_ACTIVE_RULES` 都沿用现有机制。

---

## 6. 已知限制（如实声明）

| 限制 | 影响 | 处理方式 |
|---|---|---|
| shell 写文件不拦截 | Codex 里约 650 次 shell 写文件，相对 2062 次 apply_patch，会成为漏洞 | 记录观测事件；第二版依据数据决定（§12） |
| 计划质量不在运行时检查 | 宿主可能写出敷衍的计划来解锁 | Owner 可在 Console 查看并记为 pain；第二版考虑离线质量评估 |
| 写入目标数只是下限 | 路径脱敏后同名文件会被合并，阈值实际越过得比真实情况晚 | 下限值不会造成误拦；回放结果会反映实际触发点 |
| 只有一个模式 | 约 1/3 的原则仍无法变成硬规则 | 这些原则留在 prompt 通道，状态明确标为 `unsupported` |
| 计划按会话绑定 | 宿主重开会话需要重新登记 | 符合"每个任务先计划"的原意 |
| 宿主可以先登记一个很大的范围 | 整个项目已被拒绝，但宿主仍可以登记 `src/` 这样的大目录 | 规则卡片和 Console 会显示登记的范围；第二版可以加范围上限参数 |
| 子代理会话 | Codex 等宿主派出的子代理如果使用独立会话 id，就需要各自登记计划，会增加摩擦 | 第一版按会话 id 绑定，不做父子会话继承。AC4-3 实测时记录子代理被拦的频率，据此决定第二版是否支持继承（§11 V9） |
| 宿主会话 id 可能重复使用 | 宿主恢复旧会话时会沿用旧计划 | 计划带登记时间；Console 显示计划的时间；第二版可以加有效期参数 |

---

## 7. 治理修订（Owner 批准本稿即批准以下修订）

修订对象是 `docs/specs/SPEC-RULECODE-QUALITY-001-v0.2.md`：

- **A-1（§3 权威表）**：新增一行。
  - 事实：工作计划（调查与计划证据）。
  - 权威：宿主 agent 经 `pd plan declare` 登记的记录，带 actor、会话、项目、摘要绑定。
  - 不能替代：开发 SPEC 批准、代码批准、Owner 决定。
  - 只能解锁声明了 `evidence.kind='work_plan'` 的规则。
- **A-2（§6 生成）**：code_tool_hook 通道的生成产物由"实现代码"改为 `RulePolicyV1`，代码由 PD 确定性编译。"不引入通用 Shell 解析器"保持不变。
- **A-3（§7.2）**：四态审批表只适用于批准类事实，如 designGate。证据存在类事实（`workPlan`）的语义按本 SPEC §5.2 P4 执行：`absent` 是已知事实，`unavailable` 时隔离规则。

同时须更新 `docs/architecture/ACTIVATION_CHANNELS.md` 中 code_tool_hook 的描述，以及 `docs/runbooks/ops/rulehost-owner-runbook.md`。

---

## 8. 验收标准

每条都要有测试，并在 PR 里证明这些测试在修复前的代码上会失败（AGENTS.md §14 准入规则）。

**阶段 1**
- AC1-1：outcome 为 `unknown` 的行不再让 history 变成 unavailable。回归测试使用 Codex 真实形状的脱敏夹具。
- AC1-2：`sessionWriteTargets` 在以下情况都给出正确的下限：窗口截断、含 execute 调用、outcome unknown、history unavailable、全部为豁免路径。
- AC1-3：`validateRuleContextV2` 接受 unavailable 状态下的 `sessionWriteTargets`，并且仍拒绝 unavailable 状态下伪造的精确计数。
- AC1-4：新装环境下，Codex 新写入的行都带 `project_dir`（实测记录附在 PR 中）。

**阶段 2**
- AC2-1：`pd plan declare` 的真实 Commander 测试覆盖以下情况：
  - 成功；
  - 计划文件不在 `.principles/plans/` 下，包括通过符号链接指向外部的情况；
  - scope 越界；
  - scope 等于项目根；
  - 未知字段；
  - 超限；
  - 会话不存在；
  - 计划里含密钥样式的内容（入库后已脱敏）；
  - `--json` 输出严格。

  每种失败都确认库里没有新增行。
- AC2-4：`pd plan declare` 被识别为恢复控制面。后面拼接其他命令时不再识别为恢复控制面。在设计门禁规则处于 `not_approved` 的状态下，`pd plan declare` 仍然放行。
- AC2-2：gate 在三种状态下分别给出正确的事实：存在登记、不存在登记、存储读失败。存储读失败时，规则被隔离并有降级标记。
- AC2-3：规则需要 `work_plan` 时，history 不可用也照常执行。

**阶段 3**
- AC3-1：`compileRulePolicy` 的输出通过现有的 forbidden-pattern 检查和返回结构检查；同一 policy 每次编译出字节相同的代码。
- AC3-2：每个判定分支在 shadow 和 live 下都有测试；shadow 从不影响 live 的判决。
- AC3-3：Artificer 对"先调查后动手"类原则产出合法 policy。对输出风格类原则（例如"结论前置"）产出 `unsupported`，不生成 artifact，原则保留在 prompt 通道，task 状态和原因可在 Console 查到。
- AC3-6：判定分支测试覆盖以下情况：
  - 带 `recoveryControl` 的 `pd plan declare` 在任何状态下都放行；
  - 写 `.principles/plans/` 永远放行，包括没有计划且已越过阈值的情况；
  - 多文件补丁中只要有一个文件越界就拦截；
  - win32 下大小写不同的同一路径判为在范围内；
  - `src/a` 不包含 `src/ab`；
  - 被拦截的写入不计入阈值。
- AC3-7：gate 只对"policy 重新编译后与存储代码逐字节相同"的规则开放 history 不可用例外。篡改代码或缺少 policy 时，例外不生效。
- AC3-4：缺少 policy 的 code_tool_hook 产物在审批时被拒，理由为 `policy_missing`。
- AC3-5：卡片渲染是纯函数，有快照测试，中英文各一份。

**阶段 4**
- AC4-1：OpenClaw 的策略来源拦截，文本里不包含"ask … for explicit confirmation"；非策略来源的拦截文案不变。
- AC4-2：`pd rule replay` 在调查备份副本上的结果，与调查报告 §4 的数字一致（≥3 个文件时，Codex 28/39 个会话，OpenClaw 89/275 个会话；豁免路径会让数字略有不同，PR 中须解释差异）。
- AC4-3：**端到端实测（必须）**。在真实的 Codex 和 OpenClaw 会话里：
  1. 让宿主执行一个需要修改 ≥3 个文件的任务，宿主被拦；
  2. 宿主读到拦截理由后自行登记计划；
  3. 宿主继续完成任务；
  4. 宿主改到范围外的文件时再次被拦。

  过程日志脱敏后附在 PR 中，并须包含以下证据：
  - 宿主写 `.principles/plans/` 时没有被拦；
  - `pd plan declare` 没有被拦；
  - 拦截文本完整出现在模型可见的工具结果中。Codex 侧还须确认，被附加在后面的补丁原文没有把拦截理由淹没（V6）。
  - 如果出现子代理，记录它是否被拦。

  WorkBuddy 至少完成第 1 步。
- AC4-4：开启 O4 后，用同样的任务重做一次 AC4-3，记录宿主是否在被拦之前主动登记计划。O4 是否有效以这个记录为准，不能用"提示词已注入"代替。

---

## 9. 交付计划与验证纪律

- 四个阶段各自一个 PR，按顺序合并。阶段 1 不依赖治理修订，可以先做。
- 每个阶段在独立的 worktree 中开发（`npm run dev:worktree`，git-1），并持有写租约（git-9）。
- 开工前运行 Pass 1 `error:context`。本 SPEC 起草时的结果：
  - **EP-03（HIGH）**：失败和降级必须带 reason 和 nextAction，不允许空 catch；
  - **EP-04（HIGH）**：CLI 必须有真实解析器测试；校验失败时不写库；`--json` 输出严格；每个 `process.exit` 之后必须有 return；
  - **EP-02（MEDIUM）**：跨包契约要核验真实消费者；宿主声明的工具名必须经过路由证明，确实会进入规则评估；
  - **EP-12（MEDIUM）**：写入宿主管理的路径必须注明依据；子进程使用 `windowsHide`。

  各阶段须把以上要求转成验证步骤；交付前运行 Pass 2，并在 PR 里填写 Task Risk Contract。
- 每个阶段都要补 BDD 或场景测试。阶段 4 的 AC4-3 是 Owner 可见行为，必须附真实宿主证据。

---

## 10. MVP 四问、复杂度变化与回滚

- **mvp-q-1（不做会怎样）**：
  - "先调查后动手"这类原则继续只停留在提示词里，宿主忽略时 PD 无能为力；
  - RuleCode 继续几乎不产生拦截，全部历史只有 1 次；
  - Owner 继续看不懂规则，也不敢开启。
- **mvp-q-2（怎么观察）**：
  - 宿主收到的拦截文本；
  - `pd plan show` 能看到登记的计划；
  - Console 的规则卡片、回放预估、拦截和转化统计。
- **mvp-q-3（怎么关闭）**：
  - 停用激活即可，立即生效；
  - 新规则默认 shadow；
  - `pd plan` 命令在没有相关规则时只是记录，不影响宿主；
  - 阶段 1 是纠错性修改，用 PR 回退；
  - 不新增 feature flag。
- **mvp-q-4（情绪价值）**：
  - 减少两种负面情绪：一是"AI 又不按规矩来，我得一直盯着"的疲惫；二是"规则看不懂，不敢开"的不安。
  - 带来一种掌控感：能用一句话看懂规则会做什么，用数字看到它是否起作用，并且随时能关掉。

**Complexity Delta**

| 项 | 值 | 说明 |
|---|---|---|
| 新的持久化事实源 | YES | `work_plan_declarations`。现有的 designGate 表语义是"Owner 的批准决定"，与宿主自报的证据混放会让两种权威等级混淆（P4）。只追加；可以整表停用，因为没有规则引用时不影响任何行为 |
| 新的持久化 schema/状态 | YES | 同上 |
| 新的子系统/后台进程 | NO | — |
| 新的公共抽象/接口 | YES | `RulePolicyV1` 及其编译器、卡片渲染器。它替换掉"LLM 自由代码"这条路径（Clean-Slate 同步删除），整体是用一个更窄的接口换掉一个更宽的接口 |
| 新的运行时 feature flag | NO | — |
| 新的跨包依赖 | NO | 沿用 core → host-runtime → 各宿主插件的现有依赖方向 |
| 新的宿主特定行为 | YES | OpenClaw 拦截文案分流（D9）、各宿主的默认豁免路径（D7）、各宿主提供 `targetPaths`（R2）。都放在宿主适配层 |
| 新的恢复控制面 | YES（不在 AGENTS.md 的固定清单里，但值得列出） | `work_plan_declare`（D12）。没有它，宿主可能补不了计划。复用现有的注册表和探针机制，不新增机制 |
| 新的外部/网络能力 | NO | — |

---

## 11. 实施前须核实（未核实项，不得当作事实引用）

- **V1**：当前所有 PD 工作区都没有 active 或 shadow 的 code_tool_hook 激活。重装后的库里只有 schema_version，但实施前须用 `pd activation list --channel code_tool_hook` 在三个工作区复核。如果有，交 Owner 决定是否停用。
- **V2**：OpenClaw 的 `rule-context-assembler` 能否以不受窗口限制的方式查询本会话的写入目标。
- **V3**：三个宿主的 shell 中是否能直接运行 `pd`。
- **V4**：`RuleHostInput` 中能否得到治理工作区路径和项目目录，并且来自宿主派生信息，而非工具参数。
- **V5**：WorkBuddy 的 PreToolUse 拦截理由是否交给了模型。本次没有 WorkBuddy 宿主源码可查，由 AC4-3 实测确认。
- **V6**：Codex 的 PreToolUse 拦截理由会被加上 `Command blocked by PreToolUse hook: … Command: <原命令>` 的前缀和后缀（`hook_runtime.rs:255-261`）。须确认 apply_patch 的超长 `command` 被附在后面时，拦截理由本身仍然醒目、不会被截断。

- **V7**：三个宿主的会话 id 是否在三处来自同一来源：trajectory 的 `session_id`、RuleHost input 的 `session.sessionId`、拦截文本里给出的 id。如果不一致，宿主照抄拦截文本登记后，gate 会查不到这份计划。
- **V8**：三个宿主现有的原则提示词注入入口在哪里，以及能否按"存在 live 策略规则"条件注入（O4）。
- **V9**：Codex 子代理（`collaborationfollowup_task` 等）的 PreToolUse 事件使用的是父会话 id 还是独立 id（Codex 的 `PreToolUseRequest` 带有 `subagent` 字段，见 `hook_runtime.rs:209`）。
- **V10**：历史 trajectory 行能否解析出多文件补丁的全部目标；`RuleHostInput.action` 新增 `targetPaths` 对现有消费者的影响（EP-02 跨包契约）。

---

## 12. 后续候选（不在本 SPEC 范围）

- shell 写文件拦截：依据 `policy_shell_mutation_unguarded` 的数据决定。候选做法是只对 `bash-risk` 判为"确认写文件"的子集进行拦截，不包括测试和脚本。
- 计划质量离线评估：由 Evaluator 异步评估，结果回流为 pain。
- 第二种模式"重复止损"：前提是 Codex outcome 有可靠来源，`sameActionBlockCount` 有数据源。
- "完成前验证"：前提是宿主提供"宣称完成"的拦截时点，或者 Owner 接受用 `git commit` 等动作作为代理时点。
- Owner 撤销宿主登记的计划（`pd plan revoke`）。
- Codex PreToolUse 的 `additional_contexts` 可以在不拦截的情况下注入提醒，作为比拦截更温和的一档。
- WorkBuddy 的 designGate provider。

---

## 13. 实施期修订（阶段 1 核实后，2026-12-05）

来源：阶段 1 实施前核实（V1、V2、V7、V10），报告在 worktree `adhoc-20261205-1130f6-rule-policy-facts` 的 `.tmp/rule-policy/phase1-verification.md`（被 gitignore）。技术决策已由 Owner 授权。本节与前文冲突时以本节为准；`.kiro/specs/rule-policy-precondition-evidence/` 下的 requirements、design、tasks 已同步。

### 13.1 修订决定

| 编号 | 发现 | 决定 | 影响 |
|---|---|---|---|
| D-1 | F2：历史 `params_json` 的写入目标 99.4%（Codex apply_patch）与 100%（OpenClaw apply_patch）只剩 `<path:basename>`。根因：`production-pain-evidence.ts` 以治理工作区调用 `sanitizeToolParams`，`convergePath` 只收敛位于该目录内的路径，Codex/WorkBuddy 的治理工作区不是项目目录 | 新增 K9：写入 trajectory 时以项目目录为脱敏收敛根。只改新写入行，不改表结构，不回填历史（Clean-Slate）。`sessionWriteTargets.lowerBound` 只计入可证明目录的目标；`<path:basename>` 形态不计入（既非豁免也非非豁免）；含 `___TRUNCATED___` 的文件头目标丢弃 | Requirement 1.1–1.4 补充；新增 16.4；任务 2.4 改为"Codex project_dir 与脱敏收敛根（K9）"；Property 1 改写。K9 之前的会话计数偏低，规则偏晚触发，不会误拦 |
| D-2 | F4：OpenClaw 的 `RuleContextDataSource` 只暴露窗口查询，`TrajectoryDatabase.db` 为 private | `computeSessionWriteTargets` 不持有连接，改为注入行读取器 `readSessionWriteRows(sessionId, beforeKey, toolNames) => rows`。Codex/WorkBuddy 包装现有读函数；OpenClaw 在 `TrajectoryDatabase` 增加只读方法并经 `RuleContextDataSource` 注入。不新增索引（`idx_tool_calls_session_id` 已存在）。`buildProductionRuleContext` 的 catch 分支也带上 `sessionWriteTargets` | design §1；任务 3.6、3.8 |
| D-3 | V7 边界：OpenClaw 缺 sessionId 时，trajectory 写 `unknown`，RuleHostInput 写 `openclaw:session-unavailable`；PD 其他模块有 `sessionKey ?? sessionId` 的 helper | sessionId 缺失或为这两个占位符时 `declareHint=null`、`workPlan.status='unavailable'`；`pd plan declare` 与 Plan_Store 拒绝这两个值。OpenClaw 直接使用 `context.sessionId`，不得使用 `sessionKey`，不得复用上述 helper | Requirement 3.5、5.6；design §3、§5；任务 8.2 |
| D-4 | V1 未核实（复制工作区 `state.db` 被执行环境拦截，未读取任何工作区） | 已有的 code_tool_hook 激活继续按现有路径运行，不被本功能停用；只有新生成与新审批才要求 RulePolicyV1。D8 的"审批时缺 policy 即拒绝"只适用于新审批；已 active 的存量激活不受影响，直到 Owner 复核 | Requirement 9.5；design K8、D8 注、§9；任务 1.2、13.4 |
| D-5 | V10：`RuleHostInput.action` 消费者未发现破坏性影响，但有整对象比较测试 | `targetPaths` 用条件展开加入 `buildRuleHostAction`（与 `recoveryControl` 同款），字段缺省时输出与现状逐字节相同；复用 `extractFileHeaderPatchTargets`，不另写解析器；解析失败或超过 1 MiB 走 `target_unproven`。实施时运行并保持通过 `codex-payload-action-parity.test.ts`、`rule-host-input-builder.test.ts`、`promotion-evidence-snapshot.test.ts` 与 `golden-trajectory-fixture-pack.test.ts:191` 的 `JSON.stringify` 对比 | design §5；任务 11.1 |
| D-6 | 任务 2.4 与 K9 是同一个写入点 | 任务 2.4 描述改为"Codex project_dir 与脱敏收敛根（K9）" | 任务 2.4 |

### 13.2 其他核实结论（不改变设计，记录备查）

- V2：`rulecode_context_v2` 默认 ON；flag 关闭时没有 context，规则走 `facts_unavailable`，测试须覆盖。
- V7：三宿主的 trajectory id、RuleHostInput id、可拼 `--session` 的字段同源；OpenClaw before/after 钩子同值性未在线验证，由集成测试锁定。
- V10：历史补丁常被截断（Codex 37.6%、OpenClaw 98.6%），历史只能给下限，与 `lowerBound` 语义一致。

### 13.3 待 Owner 复核：V1（存量 code_tool_hook 激活）

状态：**未核实**。在 Owner 复核前，PR 描述写明"V1 待 Owner 复核"，不得写成"已确认没有激活"。可选做法：(a) 批准或自己执行下列只读复制与查询；(b) 接受备份快照的旧结论并写明"非当前状态"。如发现激活，只列 activation id / action / mode，是否停用由 Owner 决定。

只读复制命令（在 worktree 中运行；来自核实报告）：

```powershell
$ws = @{codex='C:\Users\Administrator\.codex\pd-workspace'; workbuddy='C:\Users\Administrator\.workbuddy\pd-workspace'; openclaw='D:\.openclaw\workspace'}
foreach($k in $ws.Keys){ $d=".tmp\rule-policy\v1\$k"; New-Item -ItemType Directory -Force $d | Out-Null
  foreach($s in '','-wal','-shm'){ $src=Join-Path $ws[$k] ".pd\state.db$s"; if(Test-Path $src){ Copy-Item $src (Join-Path $d "state.db$s") } } }
```

随后用 `better-sqlite3`（`{ readonly: true, fileMustExist: true }`）打开副本，查 `activations` 中 channel 为 code_tool_hook 且 status 为 active 或 mode 为 shadow 的行（列名以 schema 为准，先 `pragma table_info(activations)`）。
