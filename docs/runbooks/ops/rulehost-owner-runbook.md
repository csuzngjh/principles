# RuleHost Owner Runbook

> **状态**: Active
> **最后更新**: 2026-12-08（RulePolicy 时代重写）
> **关联代码**: `packages/host-runtime/src/production-policy-gate.ts`、`packages/principles-core/src/runtime/internalization/rule-policy/`
> **关联文档**: `docs/architecture/ACTIVATION_CHANNELS.md`、`docs/specs/SPEC-PD-RULE-POLICY-001-v0.4.md`、`.kiro/specs/rule-policy-precondition-evidence/design.md`（实现权威设计）
> **适用角色**: RuleHost owner / oncall

---

## 1. 概述与适用范围

RuleHost 是 PD `code_tool_hook` 激活通道的运行时执行器。它在宿主 `before_tool_call` 钩子中被调用，对**新生成的规则**做进程内判定并产出执行结论。

**RulePolicy 时代的根本事实**（与 2026-12 之前的旧世界不同）：

- 新生成的规则产物是 **RulePolicyV2 数据**（触发表达式 + 认知动作义务 + 测试用例），**不是可执行代码**。PD 判定器在进程内求值规则表达式；**不执行任何 LLM 写的代码**，没有 vm、没有沙箱、没有子进程。
- 规则的执行力度（`observe` / `remind` / `block`）、会话内升级阈值、申辩额度**由 Owner 在批准时决定**，存于 `activation_decisions`，不在 artifact 里；LLM 只能给建议值。
- 每次判定写入 Decision_Ledger（`policy_decisions`，只追加、不可变）；Owner 标注（`pd rule label`）把判断或漏拦转成规则的**永久回归用例**。
- 改进由 Refiner（LLM）提案，经确定性验收门（全部测试 + 标注用例 + 固定矩阵 + 回放）后成为**挑战者**并行试跑，**只有 Owner 批准才替换 live**；未经批准的挑战者在任何情况下都不会成为 live。

本 runbook 覆盖 Owner 日常运维的排障场景：

- **登记**（`pd mode declare`）：会话找不到、声明文件被拒、动作不被认可
- **申辩**（`pd mode waive`）：额度、不允许申辩、理由长度
- **标注**（`pd rule label`）：decision 与 session 两类目标、用例生成
- **改进**（Refiner）：何时触发、候选为何被拒绝、Fact_Request
- **回放**（`pd rule replay`）：只读回放的读法
- **挑战者与版本治理**：status / approve / reject / rollback / versions
- **运行环境**：裸 `pd` 不被信任、会话身份复合键、数据库重建、登记抽查默认关闭

**不在本 runbook 范围**：`prompt` / `defer_archive` 低风险通道（不经过 RuleHost）、`skill` / `model_training` 通道（未落地）、存量 code 类激活的退役（SPEC-PD-RULE-POLICY-001 v0.4 §8，由专门任务处理）。

---

## 2. 架构速览

### 判定调用链

```
Agent 发起 tool_call
    │
    ▼
宿主适配层 before_tool_call
    │
    ▼
production-policy-gate.ts（进程内）
    │  1. 加载激活的 RulePolicyV2 规则（按 digest 校验 artifact 未被篡改）
    │  2. 装配事实（事实目录版本化；缺失 → 三值逻辑的 unknown）
    │  3. 读取本会话 Mode_State（登记 / 申辩 / 已送达提醒次数）
    │  4. 逐规则 evaluatePolicy（纯函数）
    ▼
结论 → 写 policy_decisions（live / shadow / challenger 各一行，互不混淆）
    │
    ├─ block → decision: 'deny'，拦截文字含缺失动作、登记指引、申辩入口
    ├─ remind → decision: 'allow' + metadata.advisory（提醒文字，经宿主 Advisory_Channel 送达模型）
    └─ 其余 → decision: 'allow'
```

### 关键不变量

- **不执行生成的代码**：规则的触发条件是 PD 规则表达式——只读事实目录、类型检查、有节点数/深度/长度上限、无循环/递归/正则/I/O。
- **会话身份是复合键**：`(host_kind, project_workspace_path, host_session_id)`。同一个宿主会话 id 在不同项目目录下是**不同的治理会话**；登记、申辩、提醒计数、申辩额度都按复合键隔离。`pd mode` 命令的 `--project` 必须与宿主报告的项目根一致（realpath 规范化后比较）。
- **提醒只有送达才计数**：gate 只产出提醒文字；宿主适配层送达模型后调用 `confirmPolicyAdvisoryDelivered` 回执，只有 `advisory_delivered = 1` 的提醒计入升级。未送达的提醒永远不升级。同一物理 `tool_call_id` 去重，重放不重复计数。
- **未知不拦**：事实缺失、mode state 读取失败、时间不可解析都产出 `unknown`，只记录观测，从不导致提醒或拦截。
- **shadow / challenger 不影响 live**：shadow 与挑战者规则只写各自模式的判断行，不改变 live 的判决与提醒文字。
- **登记与申辩永远不会被拦截**：写 `.principles/modes/` 的调用与 `pd mode` 命令本身是豁免目标。

---

## 3. 核心机制速查

### 3.1 执行力度与会话内升级

| 档位 | 触发且义务未满足时 |
|---|---|
| `observe` | 只记录，不提醒不拦截（也不计提醒次数） |
| `remind` | 放行并送达提醒；若升级阈值为 N，本会话**已送达**提醒达 N 次后升级为 `block` |
| `block` | 拦下，说明缺什么、怎么登记、能否申辩 |

- 升级只在本会话有效，是确定性计算（`policy-evaluator.ts`），不由模型决定。
- 宿主没有可用的 Advisory_Channel 时，规则按 `observe` 处理并记录降级——**不会因为送不出提醒而升级**。

### 3.2 登记（declare）与新鲜度

- 义务动作（如 `verify`）的满足条件：本会话存在晚于新鲜度基准 `t0` 的登记，且回答了规则附带的全部追问（custom check）。
- 新鲜度基准由规则的 `obligation.freshAfter` 决定：`'session'` 表示本会话内登记即有效；其他取值以指定时间事实为基准。
- `escalate`（请示）动作**不由登记满足**，只认 Owner 在 designGate 的批准。

### 3.3 申辩（waiver）的语义（Requirement 10.6 / Property 25）

- 判定器给出 `waived` 当且仅当：义务未满足，且本会话存在晚于新鲜度基准的该规则申辩。
- **新鲜度为会话时，一次有效申辩覆盖本会话后续触发**；额度（每会话 0–3 次）限制的是申辩**次数**，不是覆盖时长。
- 申辩理由不在运行时评判；进入判断记录，由校准循环和 Owner 审阅。申辩率过高（>30% 且 ≥5 次）是改进触发条件之一。

### 3.4 标注与永久回归用例

| 标注 | 目标 | 生成的用例 |
|---|---|---|
| `correct_block`（拦对了） | 一条 decision | 期望**触发**（事实快照来自原判断） |
| `false_positive`（拦错了） | 一条 decision | 期望**不触发** |
| `missed`（该拦没拦） | 会话内一次未被判断的调用 | 期望**触发**（事实由轨迹重建） |
| `substantive` / `perfunctory` / `unclear` | 登记质量标注 | 不生成触发用例，用于校准 |

用例一旦生成就是**永久**的：规则的任何改进版都必须通过全部标注用例，否则验收门拒绝。

---

## 4. 登记（declare）排障

命令形态：

```bash
pd mode declare --workspace <gov> --project <proj> --session <id> --file .principles/modes/<name>.json
```

声明文件必须是 `<project>/.principles/modes/` 内的 `.json` 普通文件（realpath 含于该目录），不超过 32 KiB。

| 拒绝原因 | 含义 | 处置 |
|---|---|---|
| `session_not_present_in_trajectory` | 治理工作区的 trajectory.db 里没有这个会话 | 确认 `--session` 是宿主报告的会话 id（不是自己编的）；确认 `--workspace` 指向该宿主动用的治理工作区；会话在第一次记录工具调用时才 upsert，宿主还没写入任何轨迹前登记会被拒 |
| `host_unattributed` / `host_ambiguous` | 轨迹里的工具调用没有唯一宿主归属 | 显式传 `--host openclaw\|codex\|workbuddy`；不要猜宿主 |
| `declaration_file_outside_modes_dir` | 文件不在 `<project>/.principles/modes/` 内 | 把声明文件放进该项目目录；`--file` 相对路径相对于 `--project` 解析 |
| `declaration_schema_invalid` | 结构校验失败（带逐字段错误） | 按 errors 修改；注意义务动作上的**追问必须全部回答**（`customAnswerIds` 覆盖规则要求的 custom check） |
| `declaration_too_large` | 超过 32 KiB | 缩短声明 |
| `declaration_json_invalid` | JSON 语法错误 | 修正 JSON（BOM 容忍） |

**登记后仍被拦？** 按顺序检查：

1. 登记的会话复合键是否与触发调用一致——`--project` 必须 realpath 后等于宿主报告的项目根；写错项目目录等于在另一个会话里登记。
2. 义务动作是否全部覆盖：规则要求哪些动作（拦截文字里列出），声明的 `acts` 是否都有；追问是否全部回答。
3. 新鲜度：`freshAfter` 非 `'session'` 时，登记必须晚于基准时间（例如上一次高影响命令之后）。
4. 规则开启 `requireEvidenceCrossCheck` 时，`investigate` / `verify` 还需要交叉核对分 > 0——分数来自登记内容与会话轨迹的确定性比对，空白轨迹得 0 分但不阻塞登记写入。
5. 用 `pd mode show --workspace <gov> --session <id>` 确认记录真的写入了。

---

## 5. 申辩（waive）排障

命令形态（两种来源二选一；拦截/提醒文字给出的申辩命令一律用 `--reason-file`）：

```bash
pd mode waive --workspace <gov> --project <proj> --session <id> --rule <ruleId> --reason-file .principles/modes/waive-<name>.txt
pd mode waive --workspace <gov> --project <proj> --session <id> --rule <ruleId> --reason "<20-1000 字符>"
```

`--reason-file` 指向 `<project>/.principles/modes/` 下的一个 `.txt` 文件（realpath 之后仍须在该目录内，上限 32 KiB，换行折成空格）：理由全文取自文件，命令行上只有路径。理由里有括号、引号、`$`、`%` 这类字符时用这一种。

内联 `--reason` 在 Windows shim 上只被 gate 认作恢复命令的条件是**纯文本与惰性标点**：字母、数字、空格、`,` `;` `'` `[` `]` `{` `}` `~` `*` `?` `#` `=`，以及中文等非 ASCII 文字（含全角 `，。、（）`）。ASCII 的反引号、`$` `%` `"` `&` `|` `<` `>` `^` `(` `)` `@` `!` 和弯引号 `“ ” ‘ ’` 一律拦下：PowerShell、`.cmd` shim 与 cmd.exe 会重新解读它们。这时 pd 并没有被运行——是规则 gate 没有把这条命令认成恢复命令。POSIX shim 上双引号内除反引号、`$`、`"` 外都是字面量。

| 拒绝原因 | 含义 | 处置 |
|---|---|---|
| `waiver_quota_exhausted` | 本会话该规则的申辩次数已用完 | 完成义务动作并登记（输出里带 declareHint）；额度按会话复合键计，新会话重新计 |
| `waiver_not_allowed` | 该规则额度为 0 或不是 active RulePolicyV2 | 确认 `--rule` 是准确的规则 id；额度由 Owner 在批准时设定，想放开须 Owner 改批准 |
| `waiver_reason_invalid` | 理由长度不在 20–1000 字符 | 写清为什么这一步本次不适用 |
| `waiver_reason_source_conflict` | `--reason` 与 `--reason-file` 同时给出 | 只给其中一个；没有记录任何内容 |
| `waiver_reason_file_outside_modes_dir` | `--reason-file` 不是 `<project>/.principles/modes/` 内的 `.txt`（按 realpath 判断） | 把理由写进该目录下的 `.txt` 再申辩 |
| `waiver_reason_file_unreadable` | 理由文件不存在，或不是普通文件 | 先把理由写进文件再申辩 |
| `waiver_reason_file_too_large` | 理由文件超过 32 KiB | 缩短文件后重试 |
| `session_not_present_in_trajectory` / 宿主归属失败 | 同 §4 | 同 §4 |

**注意**：申辩成功只影响**当前会话复合键**。换项目目录或换会话后，同一规则重新计算。

---

## 6. 标注（label）排障

命令形态：

```bash
# 对一条已发生的判断（correct_block / false_positive / 登记质量标注）
pd rule label --decision <decisionId> --label correct_block --note "..." --workspace <gov>

# 对一次"该拦没拦"的调用（从未被判断，无 decision 行）
pd rule label --session <id> --tool-call <n> --artifact-id <id> --label missed --note "..." --workspace <gov>
```

| 拒绝/异常 | 含义 | 处置 |
|---|---|---|
| `missed_needs_session_target` | `missed` 标注必须给 session + tool-call + artifact-id | decision 行不存在正是 missed 的含义；从 trajectory.db 取工具调用行号 |
| decision id 不存在 | id 抄错或查错工作区 | decision id 在 `policy_decisions` 表；Console 激活页与 `pd rule challenger status` 都能查到最近判断 |
| 用例未生成 | 标注写入但 `policy_label_cases` 无行 | 用例生成与标注写入是同一事务；极少见——检查 stderr 与 `pd rule label --json` 输出 |

**标注的事实快照**：correct_block / false_positive 的用例事实来自**原判断落库时的快照**，不是事后重建——标注忠实于当时的判定现场。

---

## 7. 改进（Refiner）排障

### 7.1 何时触发

满足任一条件（`shouldRefine`，`policy-metrics.ts`）：

- 申辩率 > 30% 且申辩 ≥ 5 次
- Owner 标注误判（false_positive）≥ 2
- 漏拦（missed）≥ 1
- 触发率超出严格度预算
- Owner 主动要求

同一规则在一个挑战者试跑期间不再创建新的 Refiner 任务。扫描与执行走现有内化任务队列（`runInternalizationConsumerCycle`），不是实时触发。

### 7.2 候选为何被拒绝（验收门）

Refiner 提案经**确定性**验收门（`assessPolicyRevision`，最多 3 轮修订）。常见拒绝类别：

| 类别 | 含义 | 典型根因 |
|---|---|---|
| `test_removed_or_weakened` | 候选丢失或改写了现有规则的任一测试用例 | 模型试图删除用例而不是修触发条件——用例是永久约束 |
| `test`（rule/labeled case failed） | 候选上跑全部规则用例 + **全部标注用例**，任一失败 | 标"拦错了"的用例在新版仍然触发；或**现有用例与修改方向冲突**（例如正例用了将被排除的工具——改进方向与该用例矛盾时规则需要 Owner 先处理用例） |
| `label_case_not_evaluable` | 标注用例在候选上求值为 unknown | 用例事实快照缺候选需要的事实；改进不能靠让用例变 unknown 过关 |
| `matrix` | 固定行为矩阵失败（与规则无关的判定器行为） | Recovery_Marker / modes 目录豁免 / unknown 不拦 等不变量被破坏 |
| `source_case` | 来源用例未触发 | 规则必须仍然覆盖最初痛点 |
| `trigger_budget` | 回放触发占比超过严格度预算 | 触发条件太宽 |
| `enforcement_changed` / `principle_mismatch` | 候选改了执行力度或原则 id | 执行力度只能由 Owner 改；Refiner 只能建议 |

拒绝原因持久化在任务的 `diagnostic_json` 与 `generationReport`，并作为下一轮 Refiner 的输入。

### 7.3 Fact_Request（事实需求）

当 Refiner / Artificer 判断**现有事实目录下无法改进**时，输出 `no_change` 并可附一条 Fact_Request（想观察什么、为什么、可能来源）。Fact_Request 持久化在治理工作区 `fact_requests` 表，**状态由 Owner 维护**；Console 激活页（task 30 数据接口）是 Owner 审阅入口。CLI 暂无查看命令，可直接查表确认记录。

### 7.4 登记抽查（declaration audit，默认关闭）

离线抽查任务 `declaration_audit` 抽样比对登记内容与会话轨迹证据，给登记打质量标签。**默认关闭**：`workspace.declarationAuditSampleRatio` 默认 `0`（不消耗任何 LLM 额度）。开启方式：`.pd/config.yaml` 设 `workspace.declarationAuditSampleRatio: 0.2`（或 0–1 间其他值）。扫描按"存在未审计关联 lineage 优先、同组最近优先"取候选，不会因历史行积压而永远看不到新登记。

---

## 8. 回放（replay）排障

```bash
pd rule replay --artifact-id <id> [--since 7d|30d] [--workspace <gov>] [--json]
```

- **只读**：在保留的轨迹会话上重放某条规则 artifact 的判定器结果，不写任何判断记录。
- 用途：评估"如果这条规则当时生效，会拦/提醒多少次"，辅助审批与改进评审。
- 失败 `replay_failed`：artifact 不是合法 RulePolicyV2，或 trajectory.db 不存在/不可读。什么都不写。
- 回放与生产使用同一真实宿主词表、同一 projectDir 规范化与同一判定器——回放结果对生产行为有代表性；但回放**不模拟**会话内升级与申辩覆盖（那取决于运行时登记/送达序列）。

---

## 9. 挑战者试跑与版本治理

### 9.1 生命周期

```
Refiner 候选通过验收门（artifact validation_status = pending）
    │  syncPolicyChallengerCandidates（宿主启动/周期同步）
    ▼
挑战者激活（不成为 live；trial 预算 7 天或 50 次适用判定，先到为准）
    │
    ▼
pd rule challenger status   → 对比：触发增减、标注用例结果、来源用例、挑战者触发样例
    │
    ├─ pd rule challenger approve --activation-id <id> --confirm \
    │      --enforcement-start remind --escalate-after-reminders never --waiver-quota 1
    │      → 原子替换 live，旧版退役，版本链保留
    ├─ pd rule challenger reject --activation-id <id> --confirm
    │      → live 不变；拒绝理由成为下一轮 Refiner 输入
    └─ pd rule rollback --target-artifact-id <id> --current-artifact-id <id> --confirm
           → 回滚到版本链中任一已批准版本
```

### 9.2 硬性保证

- **未经 Owner 批准，挑战者在任何情况下都不会成为 live**——试跑完成、指标再好也不行；批准必须带 `--confirm` 与 Owner 凭证。
- 挑战者与 shadow 规则**不改变 live 的判决与提醒文字**；它们的判断只写各自模式的 `policy_decisions` 行。
- `pd rule versions --lineage-id <id>` 列出保留的版本链（含退役版本），供回滚评审。

### 9.3 排障

| 症状 | 检查 |
|---|---|
| 候选通过验收但试跑没开始 | 宿主同步是否运行；`activations` 表是否有该 artifact 的挑战者行 |
| `challenger approve` 被拒 | 试跑必须完成（预算达标）；activation-id 必须是挑战者激活行；需要 `--confirm` 与 Owner 凭证 |
| 批准后旧版仍在拦 | 检查 `activations`：旧版 `deactivated_at` 应已置位；gate 进程缓存会在下次加载时刷新 |

---

## 10. 运行环境排障

### 10.1 裸 `pd` 不被信任

拦截/提醒文字里的登记与申辩指引（declareHint / waiveHint）使用**安装器拥有的绝对路径 shim**（`~/.pd/runtime/bin/pd`）。裸 `pd` 命令字可能被 agent 自己的 PATH/文件系统重定向，因此：

- `identifyRecoveryControl` 只认绝对 shim 路径；shim 无法证明存在时 `trusted` 为空，恢复控制识别**失败关闭**。`pd mode declare|waive` 与 `pd activation list|deactivate` 是同一条规则：裸 `pd` 开头的写法两种都不认。
- 指引文字与识别器出自同一处（core `recovery-command.ts`）：渲染器只打印识别器接受的写法。shim 路径带空格时指引写成 `& "<shim>" …`；按 shim 路径形态选引号规则（`C:\…\pd.cmd`、`D:/…/pd.cmd` 按 PowerShell/cmd.exe 读，不以 `"` 里的反斜杠当转义），带空格与不带空格两种形态 gate 都认。
- 排障时如果你看到指引里仍是裸 `pd`，说明安装 shim 未被证明——检查 `~/.pd/runtime/bin/pd`（Windows 为 `pd.cmd`）是否存在，不要把裸 `pd` 当作可信恢复入口。

### 10.2 数据库重建

治理工作区 state.db 损坏或 schema 漂移时的权威重建命令：

```bash
pd runtime init --confirm --rebuild-preserve-data
```

`--rebuild-preserve-data` 在重建中逐表保留治理数据（含 `fact_requests` 等派生表）；不带该标志的重建不保留。重建前先用 `pd runtime health snapshot` 确认损坏面。

### 10.3 会话身份复合键

所有运行时事实（登记、申辩、提醒计数、判断）按 `(host_kind, project_workspace_path, host_session_id)` 隔离。排障时三个分量缺一不可：

- `host_kind`：`openclaw` / `codex` / `workbuddy`
- `project_workspace_path`：宿主报告的项目根（realpath 规范化；Windows 大小写不敏感）
- `host_session_id`：宿主会话 id

`pd mode show --workspace <gov> --session <id>` 按会话列出全部登记与申辩。

### 10.4 宿主没有 Advisory_Channel

提醒档位规则在该宿主按 `observe` 处理并记录降级（`policy_decisions` 的观测），**不累计提醒、不升级**。如果这条规则必须在该宿主执行，Owner 应把起始档位改为 `block`。

---

## 11. CLI 命令清单

### 11.1 规则治理（promoted 顶层命令）

| 命令 | 用途 |
|---|---|
| `pd rule replay --artifact-id <id>` | 只读回放（§8） |
| `pd rule label` | Owner 标注（§6） |
| `pd rule challenger status` | 挑战者试跑对比 |
| `pd rule challenger approve` | 批准替换 live（需 `--confirm` + 执行力度参数） |
| `pd rule challenger reject` | 拒绝挑战者，理由回馈 Refiner |
| `pd rule rollback` | 回滚到已批准版本 |
| `pd rule versions` | 版本链列表 |

### 11.2 登记与申辩

| 命令 | 用途 |
|---|---|
| `pd mode declare` | 登记认知动作完成（§4） |
| `pd mode waive` | 申辩（§5） |
| `pd mode show` | 只读列出会话登记与申辩 |

### 11.3 激活与运维

| 命令 | 用途 |
|---|---|
| `pd activation list [--channel code_tool_hook]` | 列出激活（`--include-deactivated` 含退役） |
| `pd activation approve` | 审批 pending approval；RulePolicy 规则在此用 `--enforcement-start` / `--escalate-after-reminders` / `--waiver-quota` 定执行力度 |
| `pd activation deactivate --activation-id <id>` | 停用一条激活（幂等；紧急下线某条规则的首选） |
| `pd runtime init --confirm --rebuild-preserve-data` | 重建 state.db 并保留数据（§10.2） |
| `pd runtime health snapshot` | 健康快照 |
| `pd config doctor` | 配置连通性诊断 |

---

## 12. 关键代码位置速查

| 关注点 | 位置 |
|---|---|
| 生产 gate（进程内判定编排） | `packages/host-runtime/src/production-policy-gate.ts` |
| 判定器（纯函数） | `packages/principles-core/src/runtime/internalization/rule-policy/policy-evaluator.ts` |
| 提醒送达回执 | `packages/host-runtime/src/advisory-delivery.ts` |
| Mode_State 读取（登记/申辩/提醒） | `packages/host-runtime/src/mode-state-facts.ts` |
| Decision_Ledger（policy_decisions） | `packages/principles-core/src/runtime/store/rule-policy/sqlite-decision-ledger-store.ts` |
| Mode_Store（mode_declarations） | `packages/principles-core/src/runtime/store/mode-declaration/sqlite-mode-declaration-store.ts` |
| `pd mode` 命令 | `packages/pd-cli/src/commands/mode.ts` |
| `pd rule` 命令族 | `packages/pd-cli/src/commands/rule.ts`、`rule-label.ts`、`rule-challenger.ts` |
| 验收门（Refiner） | `packages/principles-core/src/runtime/internalization/rule-policy/policy-refiner.ts` |
| 挑战者治理 | `packages/principles-core/src/runtime/internalization/rule-policy/policy-challenger.ts` |
| 可信 pd shim 解析 | `packages/host-runtime/src/trusted-pd-binary.ts` |
| 登记抽查扫描 | `packages/host-runtime/src/policy-refinement-scan.ts` |
