# SPEC-PD-RULE-POLICY-001 v0.3：情境驱动的工作状态治理

- **日期**：2026-12-05
- **状态**：**部分被 [v0.4](SPEC-PD-RULE-POLICY-001-v0.4.md) 替代**：v0.4 替代本稿的阶段 3 及以后（情境信号、`RulePolicyV1`、生成与审批、Console 等）；本稿的认知动作（§3.1、§3.2、§3.4）、状态登记、恢复控制面和治理修订 A-1～A-3（§6）保留，由 v0.4 扩展。原状态：Draft，等待 Owner 确认；替代 v0.2 的阶段 2–4（v0.2 为历史文件，不随仓库保存）。v0.2 的阶段 1（事实层）已实施，见 PR #2929，本稿不改动它。
- **为什么改版**：v0.2 把"计划"写成唯一的证据类型，PD 实际上只会做"计划 / 工作"切换。Owner 在 2026-12-05 澄清：计划模式只是宿主多种心智状态中的一种；PD 的目标是让宿主像人一样，按情况的大小、不确定性和可逆性，投入相应深度的思考。本稿按这个目标重新设计。
- **配套文档**：
  - 规格：`.kiro/specs/rule-policy-precondition-evidence/{requirements,design,tasks}.md`。所有面向宿主和模型的提示词全文都在 `design.md` 的"提示词"一节。
  - 调查：同目录 `report.md`；阶段 1 核实：worktree `.tmp/rule-policy/phase1-verification.md`。

---

## 0. 给 Owner 的一页说明

**目标**：装上 PD 后，宿主遇到简单的事直接做；遇到大事、难回退的事、反复失败的事、准备交付的事，会先停下来做该做的思考。宿主忽略提示时，PD 在动作发生前拦下它，告诉它现在该进入什么状态、缺哪几步、做完怎么继续。

**核心模型**：

1. **认知动作**：PD 内置 8 个基本动作：澄清、调查、权衡、预判、诊断、收敛、验证、请示。每个动作有一段写好的提示词，说明要做什么、交出什么。
2. **工作状态**：由若干认知动作组合而成。例如"规划"= 调查 + 收敛；"重大决策"= 澄清 + 调查 + 权衡 + 预判；"诊断"= 诊断；"验收"= 验证。原则可以组合出新的状态，PD 不为每种状态写死代码。
3. **情境信号**：PD 能观察到的、说明"现在不是例行情况"的信号。第一版有四个：改动范围大、操作难回退、同一动作反复失败、准备提交或发布。另有一项检查：改动超出宿主自己声明的范围。
4. **宿主自评**：PD 看不出"这是不是重大决策"。所以 PD 用提示词要求宿主先自己判断情况属于哪一类。PD 再用信号核对：宿主说"例行"，信号却显示改动很大，这就是一次行为偏差，PD 记录下来给你看。
5. **规则**：一条规则 = "出现某个情境信号时，要求进入某个状态"。规则由 LLM 从你的原则生成，你批准后才生效。

**一个例子**：原则"快即是慢"生成规则"同一命令连续失败 3 次时，要求进入诊断状态"。宿主第 4 次重试时被拦下，收到的文字说明：它已连续失败 3 次，需要先描述现象、提出可能的原因、为每个原因设计一个检查，把结果写进 `.principles/modes/` 下的文件，再运行一条 `pd mode declare` 命令。登记后放行；如果之后又连续失败 3 次，会再次被要求诊断。

**你能看到什么**：每条规则在审批页显示为一句人话；宿主每次登记的状态和产出都可以查看；宿主自评与信号不符的次数单独统计；上线前可以用历史会话预估拦截频率。

**怎么关掉**：停用规则即时生效。新规则先进入 shadow（只记录、不拦截），由你手动升到 live。

**这次对 RuleCode / RuleHost 的调整**（详见 §4）：规则从"LLM 写的代码"改为"LLM 填的参数"，由 PD 自己的代码直接判定，不再执行任何 LLM 写的代码。现有的拦截入口、shadow/live、审批、防篡改校验都保留；为执行 LLM 代码而存在的沙箱和那一整套生成、校验、修订链路，新路径不再依赖，并列入退役清单。

---

## 1. 目标、非目标与边界

### 1.1 目标
- **G1**：情境信号出现、宿主还没完成相应认知动作时，拦截动作，说明该进入什么状态、缺哪几步、怎么继续。
- **G2**：宿主完成并登记后自动放行，不需要 Owner 介入（"请示"除外，它本来就要求 Owner 决定）。
- **G3**：状态由认知动作组合而成，新原则可以组合出新状态，不需要改 PD 代码。
- **G4**：用提示词引导宿主自评情况；用信号核对自评；不符记为偏差证据。
- **G5**：规则以参数形式存在，Owner 看得懂，PD 直接判定，不执行 LLM 写的代码。

### 1.2 非目标
- 不判断产出写得好不好。运行时只检查结构完整、时间新鲜、范围有效。质量由 Owner 查看，必要时记为 pain。
- 不规定宿主在某个状态里按什么步骤做，不跟踪待办，不替宿主决定下一步。PD 只要求"该想的想了，交出来"。
- 不自动把偏差写成 pain。偏差作为证据事件记录，由 Owner 决定是否记为 pain。
- 不做第一版信号词表以外的信号（见 §3.3 的扩展方式）。
- 不重命名 `code_tool_hook` 通道 id（它是跨包稳定契约，改名另行决定）。

### 1.3 与 PD 产品边界
PD 负责：动作发生前检查"该做的认知动作是否已完成"；记录宿主登记的状态和产出，作为行为证据；记录自评与信号不符的偏差。宿主怎么想、按什么顺序做，由宿主自己决定。这符合 PD"Owner 治理的行为内化系统"定位，不进入通用任务编排。

---

## 2. 证据与已核实事实

| 事实 | 来源 |
|---|---|
| v0.2 阶段 1 已实现：`sessionWriteTargets`（只计可证明目录的写入目标下限）、`unknown` outcome 合法化、trajectory 以项目目录为脱敏收敛根 | PR #2929 |
| 现行执行路径：`host-runtime/src/production-rulehost-gate.ts` 加载 activations，校验 artifact digest，用子进程 vm（`host-runtime/src/rule-implementation-runtime.ts`）执行 `implementationCode`，`mergeDecisions` 合并 | 源码 |
| `bash-risk.ts` 已能切分命令并识别 git 子命令（只读集合、变更集合），`dangerous` 目前只覆盖 `rm -rf`/`chmod`/`chown` | 源码 |
| Codex 原生 PreToolUse 会把拦截理由原样交给模型；OpenClaw 插件把 `blockReason` 作为工具结果交给模型，但 PD 现在会套一段"请向 Owner 请求确认"的固定文案 | Codex/OpenClaw 源码；调查报告 §5 |
| designGate（Owner 在 Console 写入的设计批准）目前只有 Codex 有 provider | 源码 |
| 历史失败记录：OpenClaw 约 5.9% 调用为 failure；Codex 绝大多数为 `unknown`，failure 很少 | 调查报告 §3、§4 |
| 已退役并且不得恢复的 OpenClaw 模块：evolution reducer、principle compiler 等 | `packages/openclaw-plugin/src/core/AGENTS.md`（#2926） |

---

## 3. 模型

### 3.1 认知动作（PD 内置，第一版 8 个）

| id | 名称 | 一句话 | 证据可信等级 |
|---|---|---|---|
| `clarify` | 澄清 | 确认在解决正确的问题 | 宿主自报 |
| `investigate` | 调查 | 先看清现状再动手 | 宿主自报 |
| `weigh` | 权衡 | 比较至少两个做法再选择 | 宿主自报 |
| `anticipate` | 预判 | 想清楚会坏什么、怎么退回 | 宿主自报 |
| `diagnose` | 诊断 | 停止重试，先找原因 | 宿主自报 |
| `scope` | 收敛 | 划定这次做什么、不做什么 | 宿主自报 |
| `verify` | 验证 | 对照目标检查结果 | 宿主自报 |
| `escalate` | 请示 | 这一步需要 Owner 决定 | **只认 Owner 决定**（复用 designGate） |

- 每个动作的提示词、产出字段和最低结构检查都在 `design.md`"提示词"一节。
- 动作注册表放在 core，有版本号。改提示词是 PR 级别的变更，由 Owner 评审。
- 新增动作需要 Owner 批准（与新增信号同级），不由 LLM 生成。

### 3.2 工作状态（动作的组合）

PD 提供 5 个命名预设，供 Artificer 参考和卡片展示；规则可以组合任意动作子集，状态名称由规则给出。

| 预设 | 中文 | 动作 |
|---|---|---|
| `plan` | 规划 | investigate + scope |
| `decide` | 重大决策 | clarify + investigate + weigh + anticipate |
| `diagnose` | 诊断 | diagnose |
| `accept` | 验收 | verify |
| `consult` | 请示 | escalate |

"直接做"不需要声明，也不是规则可以要求的状态。

### 3.3 情境信号（PD 维护的固定词表，第一版）

| 信号 | 何时触发 | 适用动作 | 参数 | "从何时起算"（sinceAt） |
|---|---|---|---|---|
| `breadth` | 本会话已修改的文件数下限 ≥ N | write | N：1–50 | 会话开始（本会话任何时候完成的动作都算数） |
| `high_impact` | 当前命令难以回退：`bashRisk=dangerous`，或属于改写版本历史（`git reset --hard`、`git push --force`、`git clean -f` 等） | execute | 无 | 本会话上一次被放行的高影响命令（每个高影响操作都要一次新的预判） |
| `closure` | 当前命令是提交或发布：`git commit`；`git push`、`gh pr create`、`gh pr merge` | execute | 关注哪些：commit / publish | 本会话最后一次写入（验证必须晚于最后一次改动） |
| `repeated_failure` | 同一工具连续失败 ≥ N 次（从该工具最近一次成功之后算） | 与失败工具同类 | N：2–10 | 当前这一串失败的第一次（诊断必须晚于失败开始；诊断后再连续失败 N 次会再次触发） |

另有**范围检查**：规则要求 `scope` 动作、并开启范围检查时，宿主登记过范围后，写入范围外的文件会被拦下，要求先更新范围。

**动作是否满足**：要求的每个动作，宿主最近一次登记时间晚于该信号的 sinceAt，才算满足。`escalate` 只在 designGate 为 `approved` 时满足。

**新增信号**的方式：在 host-runtime 增加一个事实、在判定器增加一个分支、在 Artificer 提示词的信号表增加一行，并经 Owner 批准。不需要改动作、状态或规则格式。第一版有意不做的信号见 §8。

### 3.4 宿主自评

- 提示词（`design.md` 提示词 P-1）要求宿主在动手前判断情况属于"例行 / 实质 / 重大 / 受阻 / 收尾"中的哪一类。
- 宿主登记时一并写入自评类别和理由。
- 规则拦截时，如果宿主最近一次登记的自评是"例行"，PD 记录一条 `mode_self_assessment_mismatch` 证据事件，Console 单独统计。

### 3.5 一次拦截的完整过程

1. 宿主准备修改本会话第 5 个文件（或第 4 次重试同一个失败命令、或准备 `git commit`）。
2. RuleHost gate 计算情境信号，读取宿主本会话的状态登记，判定规则要求的动作是否都已完成且足够新。
3. 缺动作 → 拦截。宿主收到的文字包含：需要进入的状态、原因（来自原则）、触发信号、缺少的动作及每个动作的具体要求、产出格式、登记命令（会话 id 等由 PD 填好）。
4. 宿主完成动作，把产出写进 `.principles/modes/<名称>.json`（这个目录永远不会被拦），运行 `pd mode declare`（这条命令永远不会被拦）。
5. 宿主重试，放行。
6. shadow 模式下第 3 步只记录"本应拦截"，不拦截。

---

## 4. RuleCode / RuleHost 的调整

### 4.1 结论
- **规则即数据**：新规则 `RulePolicyV1` 是一份参数，PD 用自己的 TypeScript 判定器直接判定，不生成代码、不进沙箱。原因：
  - 所有新规则都走同一套判定逻辑，"每条规则一段代码"已经没有意义；
  - 不执行 LLM 写的代码，是能拿到的最强安全保证；
  - 省掉每次工具调用起一个子进程（现在 `spawnSync` 一个 node 进程，批次超时 2.5 秒）；
  - 省掉 v0.2 设计的"重新编译逐字节比对"等防护，它们只是为了证明生成的代码可信。
- **RuleHost 保留为判定宿主**：拦截入口、activation 加载、digest 防篡改、shadow/live 分批、`mergeDecisions`、结果规范化、安全熔断、审批与激活写入全部沿用。
- **旧的自由代码链路**：新路径不依赖它；已有 code 类激活（V1 未核实）继续按现有路径运行，直到 Owner 确认没有存量后退役（§4.3）。

### 4.2 组件处理表

| 组件 | 现状 | 本 SPEC 处理 |
|---|---|---|
| `host-runtime/src/production-rulehost-gate.ts` | 现行唯一生产入口 | **保留并扩展**：识别 policy 类 artifact，校验 digest 与结构后调用 core 判定器；code 类 artifact 的现有执行分支不改动，等待退役 |
| `rule-host-contracts.ts`、`rule-host-result-normalizer.ts`、`rule-host-validator.ts`、`rule-host-evaluator.ts`（`mergeDecisions`） | 现行 | **保留**：判定器返回标准 `RuleHostResult`，照常合并 |
| `rule-host-input-builder.ts`、`rule-context-v2.ts` | 现行 | **保留并扩展**：`action.targetPaths`、`action.commandClass`、`facts.modeState`、`facts.situationSignals` |
| `activation/writers/rule-host-writer.ts`、activations、digest、`rulecode-safety-circuit-breaker` | 现行 | **保留**；审批增加 policy 校验与固定用例回放 |
| `host-runtime/src/rule-implementation-runtime.ts`（子进程 vm） | 现行，只服务 code 类规则 | 新路径**不使用**；阶段 5 退役 |
| `refiner-rulehost-gate.ts`、`refiner-sandbox-wrapper.ts` | 在沙箱里回放 LLM 代码 | 新路径**不使用**，改为直接用判定器回放；阶段 5 退役 |
| `rule-code-validator.ts`、`evidence-semantics-scanner.ts`、`rulecode-verification-obligations.ts` | 检查 LLM 代码的禁用模式与语义 | 新路径**不使用**。恢复控制面"永不被拦"的要求改为判定器的固定用例；阶段 5 退役 |
| `artificer-code-bearing.ts`、`tools/artificer-l2-tool-contract.ts`、`tools/artificer-output-typebox.ts`、`adapter/artificer-l2-adapter.ts` | 生成自由代码的 Artificer 与工具 | 阶段 3 把 Artificer 输出改为 policy，**同一 PR 删除自由代码生成分支**（Clean-Slate）；无消费者的部分随之删除，仍被 code 类存量路径使用的部分在阶段 5 删除 |
| `approved-rule-revision.ts`、`rule-source-correction.ts` | 修订自由代码 | policy 修订复用任务与修订机制，代码相关部分阶段 5 退役 |
| `template-generator.ts` | 只剩 barrel 导出和测试，消费者（principle compiler）已退役 | **不使用**；阶段 5 删除（若 Owner 清理轨道先删则跳过） |
| `rule-host-adapter.ts` | 零实现的接口 | **不使用**；阶段 5 删除 |
| `openclaw-plugin/src/core/rule-implementation-runtime.ts` | 只有测试引用，生产走 host-runtime | **不使用**；阶段 5 删除（含测试） |
| `pd-cli` 的 `demo-rule-compiler`、`demo-story-a`、`rulehost-pipeline-runner`、`runtime-internalization-run-rulehost` | 面向自由代码的演示与运维工具 | **不使用**；是否删除由 Owner 在阶段 5 决定 |
| `rule-host-helpers.ts`（`createRuleHostHelpers`） | 被 `recovery-composition` 使用，与子进程内联 helpers 重复 | 新路径**不使用**；随 code 路径一起评估 |
| `host-runtime/src/codex-artificer-trusted-facts.ts`、designGate | 现行 | **保留并复用**：`escalate` 动作的唯一可信来源 |
| `pd rulecode spec/validate/replay` CLI | 面向自由代码 | 阶段 5 评估；新增 `pd rule replay` 面向 policy |

### 4.3 退役条件（阶段 5）
1. Owner 在三个工作区确认没有 active 或 shadow 的 code 类 code_tool_hook 激活（V1 的只读核实命令见 v0.2 §13）；如有，由 Owner 停用或重新生成为 policy。
2. 与 Owner 正在进行的清理工作对齐，已被删除的模块跳过，避免冲突。
3. 满足后，在一个独立 PR 中删除 §4.2 标为"阶段 5 退役"的模块及其测试，gate 只保留 policy 分支。

### 4.4 命名
- "RuleCode"在新路径中不再适用，新规则称为 **规则策略（RulePolicy）**，Owner 界面上统称"规则"。
- 通道 id `code_tool_hook`、activation action 名称不变，避免跨包契约变更；是否改名在阶段 5 之后单独决定。

---

## 5. 设计决策

| 编号 | 决策 | 放弃的方案及原因 |
|---|---|---|
| M1 | 认知动作由 PD 内置（8 个），提示词由 PD 维护并经 Owner 评审 | 由 LLM 按原则生成动作与提示词：回到"看不懂、不可控"的老问题 |
| M2 | 状态 = 动作组合；规则可组合任意子集，提供 5 个预设 | 枚举固定状态：列不全，又会变成硬编码 |
| M3 | 情境信号是 PD 维护的固定词表，第一版 4 个 + 范围检查 | 让 LLM 描述触发条件：PD 观察不到的条件无法执行 |
| M4 | 动作是否满足按"登记时间晚于信号的 sinceAt"判断，sinceAt 由信号定义 | 每次会话只要求一次：重复失败、多次高影响操作、改完再提交都无法覆盖 |
| M5 | `escalate` 只认 Owner 决定，复用 designGate | 让宿主自报"已请示"：等于自我批准，违反 SPEC-RULECODE-QUALITY-001 §3 |
| M6 | 宿主自评写入登记，由信号核对，不符只记证据事件 | 自动生成 pain：容易刷屏；PD 不做 Owner 的价值判断 |
| M7 | 规则即数据，由 core 判定器直接判定 | v0.2 的"编译成代码再进沙箱"：多一条代码生成链和一套可信证明，没有带来表达力 |
| M8 | 宿主用 `pd mode declare` + `.principles/modes/` 下的 JSON 文件登记 | 宿主原生计划工具：各宿主不一致，Codex 的默认关闭；MCP：安装面更大 |
| M9 | `.principles/modes/` 为内置豁免，`pd mode declare` 为恢复控制面 | 否则宿主写产出或登记时会被同一条规则拦下，形成死锁 |
| M10 | 软提示只在有 live 规则时注入；shadow 期间不注入 | 始终注入：会在 Owner 未批准任何规则时改变宿主行为；shadow 期间注入会干扰观察数据 |
| M11 | 不新增 feature flag | 停用激活即关闭；新规则默认 shadow |
| M12 | 阶段 1 的事实（`sessionWriteTargets`、K9）直接复用为 `breadth` 信号和范围比对的基础 | — |

---

## 6. 治理修订（Owner 确认本稿即批准）

修订对象为 `docs/specs/SPEC-RULECODE-QUALITY-001-v0.2.md`。替代 v0.2 中尚未落地的 A-1～A-3：

- **A-1（§3 权威表）**：新增"工作状态登记"一行。
  - 权威：宿主 agent 经 `pd mode declare` 登记的记录，带 actor、会话、项目、摘要绑定。
  - 可解锁：要求宿主自报类动作（澄清、调查、权衡、预判、诊断、收敛、验证）的规则。
  - 不能替代：开发 SPEC 批准、代码批准、任何 Owner 决定；`escalate` 只认 Owner 决定。
- **A-2（§6 生成）**：code_tool_hook 通道的生成产物由"实现代码"改为 `RulePolicyV1` 参数，由 PD 判定器直接判定，不执行生成的代码。"不引入通用 Shell 解析器"不变；`commandClass` 只识别 §3.3 列出的有限命令，基于现有 `bash-risk` 切分器。
- **A-3（§7.2）**：四态审批表只适用于批准类事实（designGate）。登记类事实中"可读且本会话没有登记"是已知事实 `absent`，规则据此拦截；"读取失败"是 `unavailable`，依赖它的规则本次不执行并记录降级。

---

## 7. 阶段与交付

| 阶段 | 内容 | 状态 |
|---|---|---|
| 1 | 事实层：会话写入计数、历史可用性、K9 | 已提 PR #2929 |
| 2 | 认知动作注册表与提示词；状态登记格式、存储、`pd mode declare/show`；恢复控制面 | 待实施 |
| 3 | 情境信号（`commandClass`、高影响、收尾、重复失败）；`modeState` 事实；`RulePolicyV1` 与判定器；gate 接入；Artificer/Evaluator/审批改为 policy；规则卡片 | 待实施 |
| 4 | 软提示注入；OpenClaw 文案；自评偏差证据；Console；离线回放；BDD 与真实宿主端到端；文档 | 待实施 |
| 5 | 旧自由代码链路退役（§4.3 条件满足后） | 待条件 |

每个阶段一个 PR，按顺序合并，PR 由 Owner 合并。

---

## 8. 已知限制

| 限制 | 处理 |
|---|---|
| PD 看不出"重大决策"这类语义情况 | 靠宿主自评（软提示）覆盖；硬拦截只在信号可观察时发生，这一点在卡片和文档中如实说明 |
| 产出质量不在运行时检查，宿主可能敷衍 | Owner 在 Console 查看并可记为 pain；离线质量评估是后续候选 |
| Codex 的失败记录很少，`repeated_failure` 在 Codex 上很少触发 | 卡片注明宿主差异；后续改进 Codex outcome 来源后自动生效 |
| `escalate` 只在有 designGate provider 的宿主（目前是 Codex）上可执行 | 其他宿主上该规则本次不执行并记录降级，卡片注明 |
| shell 写文件不经过 `breadth` 的计数 | 记录观测事件，后续决定是否纳入 |
| 第一版不做的信号：意图模糊、首次触达陌生模块、长时间无进展、结果与预期矛盾 | 进入后续候选；新增方式见 §3.3 |
| 子代理若使用独立会话 id，需要各自登记 | 端到端实测时记录频率，再决定是否支持父子继承 |

---

## 9. 复杂度变化（相对现状）

| 项 | 值 | 说明 |
|---|---|---|
| 新的持久化事实源 | YES | `mode_declarations` 表：宿主自报证据，与 Owner 决定（designGate）权威等级不同，不能混存。只追加，可整表停用 |
| 新的持久化 schema | YES | 同上 |
| 新的子系统或后台进程 | NO | — |
| 新的公共抽象 | YES | 认知动作注册表、`RulePolicyV1`、判定器、卡片渲染器。它们替换"LLM 代码 + 沙箱 + 代码校验 + 代码修订"整条链，阶段 5 后整体复杂度下降 |
| 新的 feature flag | NO | — |
| 新的跨包依赖 | NO | 依赖方向不变 |
| 新的宿主特定行为 | YES | 各宿主默认豁免、软提示注入入口、OpenClaw 文案分流 |
| 新的外部或网络能力 | NO | — |

---

## 10. MVP 四问

- **mvp-q-1**：不做的话，抽象原则只停留在提示词里，宿主忽略时 PD 无能为力；RuleCode 继续几乎不产生拦截，Owner 继续看不懂规则。
- **mvp-q-2**：宿主收到的拦截文字；`pd mode show` 和 Console 里的登记记录；规则卡片；回放预估；拦截、登记、自评偏差的统计。
- **mvp-q-3**：停用规则即时生效；新规则默认 shadow；没有 live 规则时 PD 不注入提示、不拦截。
- **mvp-q-4**：减少"AI 又不按规矩来，我得一直盯着"的疲惫和"规则看不懂、不敢开"的不安；带来一种掌控感：一句话看懂规则，用数字看到效果，随时能关掉。

---

## 11. 实施前须核实

- **V1**（沿用）：三个工作区是否有存量 code 类激活。决定阶段 5 何时进行。
- **V3**：`pd` 是否在三个宿主的 shell PATH 中；不在则拦截文字给出绝对路径。
- **V6**：Codex 会把拦截理由包在 `Command blocked by PreToolUse hook: … Command: <原命令>` 中，确认超长补丁原文不会淹没理由。
- **V8**：三个宿主现有的提示词注入入口，以及注入时能否拿到会话 id。
- **V9**：子代理的会话 id 是否独立。
- **V11**：历史行能否可靠还原 `created_at` 顺序，以计算 sinceAt；OpenClaw 用 `id` 顺序是否与时间一致。
- **V12**：每次工具调用读取会话活动行的耗时，在 3 秒 gate 截止时间内是否有足够余量；需要时设扫描上限，超限时信号为 unavailable。
