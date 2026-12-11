# PD Forward Data E1：授权决策卡与 5 个工作日质量试点方案

> 文档状态：**待 Owner 逐项决策；不得据此启动真实数据采集**
> 关联工单：PRI-1336
> 上游依据：PRI-1333 / PR #2892、`docs/reports/PD_FORWARD_DATA_COLLECTION_MVP_PLAN.md`
> 本文作用：把“能不能试、在哪里试、怎么试、什么算通过”说成一个普通人也能看懂的执行方案。
> 本文不作用：本文本身不是授权书，不会启动采集，也不会把任何 synthetic fixture 当成真实数据。

---

## 0. 先读这一页：这件事到底在做什么

### 0.1 用大白话说背景

PD 想学习 AI 助手在真实工作里有没有重复犯同一类行为问题。要做到这一点，PD 不能只看“任务最后成功还是失败”，而要在 AI 正准备调用工具、做决策的那一刻开始记录证据。

过去很多记录是事后补的：事情已经发生了，再回头猜当时发生了什么。这样很容易丢失关键上下文，也容易把后来的解释误当成当时的真实输入。

PRI-1333 / PR #2892 完成的是 **E0 工程准备**：相当于把摄像机、记录仪、数据库和质检仪器装好了，并且用合成样例证明这些仪器能工作。

但 E0 不是正式采集。到现在为止：

```text
真实 5 日试点：还没有开始
真实训练数据集：还没有形成
Owner 授权：还没有逐项完成
```

E1 要做的不是“拼命多录数据”，而是用 **5 个工作日的真实、自然使用**，回答一个更基础的问题：

> 这套记录系统在真实环境里到底靠不靠谱？

如果它连“录没录到、有没有串线、有没有漏上下文、有没有误采秘密”都证明不了，那么录再多也不是高质量数据集。

### 0.2 三个容易混淆的词

**主机 / host**：你实际使用的 AI 工具入口，例如 Codex、OpenClaw、WorkBuddy。

**机会 / opportunity**：一次值得观察的决策点。通常是 AI 准备调用工具，PD 有机会判断“要不要拦截、要不要记录、后续有没有问题”。

**Pain**：Owner 实际感到不满意、纠正、返工、被冒犯、被误导、被过度打扰等行为问题证据。Pain 是“这里可能有问题”的线索，不等于已经完成标注。

**Non-Pain**：不是“没看到报错”。只有在清楚当时上下文、Owner 期待和适用原则后，经过裁决确认“当时的行为符合期待”，才能叫确认 Non-Pain。系统里看到 `NO_PAIN_SIGNAL` 只表示“没有自动看到 Pain 信号”，**不等于确认没问题**。

### 0.3 E1 的底线

1. **先证明质量，再谈数量。** 5 天数据少但有清楚结论，也是有效结果。
2. **不许为了凑数改变工作方式。** 不重复发相似 prompt，不拆 session，不硬用不常用的 host。
3. **不许把 synthetic 当真实。** 合成数据只能测试仪器，永远不能进真实训练集。
4. **不许猜。** 缺身份就是缺身份，无法关联就是无法关联，无法 close 就是 `INDETERMINATE`。
5. **不许采秘密。** secret、credential、无关文件/对话、未授权原文导出都是停止条件。
6. **E1 不是正式 T7b。** 即使 E1 通过，正式计数和扩容也必须另行授权。

### 0.4 当前最重要的现实阻塞

在写这份方案时，还有两个工程现实必须明说：

1. **真实授权机制已经由 PRI-1343 实现，但机制存在不等于已获授权。** 也就是说，光在这份文档里勾选“同意”还不够；必须由 Owner 明确做出 decision id 授权的 real-scope 授权文件，host 侧才会写入 forward evidence。没有有效文件、文件过期/撤回、host 或 workspace 不匹配时仍应 fail-closed。
2. **2.9.0 的发布/安装状态必须先确认。** PR 合入 main 不等于你的 Codex/OpenClaw/WorkBuddy 当前运行的 PD 已经更新。schema、备份和宿主 hook 必须先做 preflight。

所以当前状态是：

```text
PLAN_READY_FOR_OWNER_DECISION
REAL_PILOT_BLOCKED_UNTIL_OWNER_AUTHORIZATION_AND_DEPLOYMENT_PREFLIGHT_PASS
```

---

## 1. Owner 授权决策卡

使用方法：Owner 对每一项选择一个明确结果。任何一项留空，都不能启动真实试点。

状态含义：

- **建议**：AI 建议，不是批准。
- **Owner 决定**：必须由 Owner 填写。
- **不批准的后果**：说明如果拒绝或缩小范围，试点会如何变化。

### E1-D01：是否允许在 strict T6 完全解决前做 bounded forward-observation pilot

| 字段 | 内容 |
|---|---|
| 要决定什么 | 是否允许在 strict T6 resolution 前运行一个 5 个工作日的、只验证采集质量的前瞻观察试点。 |
| 建议 | **批准，但只限 bounded quality pilot**。它只能评估采集质量，不计入正式 T7b，不自动扩容。 |
| 明确边界 | 该试点不是正式 T7b；不产生正式计数；不自动授权后续扩容。 |
| Owner 决定 | ☐ 批准 bounded pilot　☐ 不批准，等 strict T6　☐ 其他：________ |
| 不批准的后果 | E1 停止；只能继续使用 synthetic fixture。 |

### E1-D02：试点 host 范围和排除项

| 字段 | 内容 |
|---|---|
| 要决定什么 | 哪些 host 进入试点：Codex、OpenClaw、WorkBuddy，或其中一部分。 |
| 建议 | **Codex 和 OpenClaw 作为主要观察 host；WorkBuddy 只有在自然使用且 hook smoke 通过时才纳入。** 不为了凑 host 多样性强行使用某个工具。 |
| 明确边界 | 每个 host 单独报告；host 数据不够时记为 `UNEVALUABLE`，不能用别的 host 数据替它充数。 |
| Owner 决定 | Codex：☐ 纳入 ☐ 排除；OpenClaw：☐ 纳入 ☐ 排除；WorkBuddy：☐ 纳入 ☐ 排除；其他排除：________ |
| 不批准的后果 | 被排除 host 不安装/不启用授权，不产生试点证据。 |

### E1-D03：观察目的、人群、层和时间范围

| 字段 | 内容 |
|---|---|
| 要决定什么 | 这次到底观察什么、观察哪些事件、观察多久。 |
| 建议 | 目的只限“验证真实采集质量和 Admission Probe 能否识别问题”；population 是授权 workspace 内、授权 host 上自然发生的 eligible PreToolUse 决策机会；eligible strata 至少按 host 分层，能证明时再按 tool class / task type 分层；时间是 preflight 通过后的连续 5 个工作日。 |
| 明确边界 | 不评估原则是否有效；不证明行为改善；不进入正式 T7b；不改变正常工作方式。 |
| Owner 决定 | 开始日期：________；结束日期：________；workspace：________；purpose 字符串：________ |
| 不批准的后果 | 无明确时间窗则授权无效，不能开始。 |

### E1-D04：Codex narrow PreToolUse matcher 是否作为范围边界

| 字段 | 内容 |
|---|---|
| 要决定什么 | Codex 目前只能覆盖一部分 PreToolUse 形状。是否接受这是 E1 的已知边界，而不是在试点中临时改变 matcher 或工作方式。 |
| 建议 | **接受为范围边界。** 试点要测量这个边界造成的 coverage loss，而不是隐藏它。 |
| 明确边界 | matcher 未覆盖的事件不能假装被覆盖；也不能把 unknown 算成成功。 |
| Owner 决定 | ☐ 接受 narrow matcher 为 E1 边界　☐ 不接受，先补 matcher　☐ 其他：________ |
| 不批准的后果 | Codex host 暂停，先完成 matcher scope 工程。 |

### E1-D05：允许采集的最小证据集合

| 字段 | 内容 |
|---|---|
| 要决定什么 | 到底允许 PD 记下哪些东西。 |
| 建议 | 只记录完成质量评估所必需的最小集合：host/session/turn/call 身份、tool 名、受限参数投影或 digest、决策时间、执行结果状态、环境快照的结构化事实/摘要、close/provenance/invalidation 元数据。 |
| 明确边界 | 不因为“以后可能有用”而扩大采集；缺失就标缺失，不从无关内容里猜。 |
| Owner 决定 | ☐ 批准上述最小集合　☐ 缩小：________　☐ 扩大但必须写明字段：________ |
| 不批准的后果 | 未列字段不得采集；缺字段导致的缺口必须如实进入报告。 |

### E1-D06：snapshot creation、研究读取、Probe 验证、裁决是否分开授权

| 字段 | 内容 |
|---|---|
| 要决定什么 | “允许写入证据”是否等于“允许读取、复制、质检、人工裁决”。 |
| 建议 | **分开授权。** snapshot creation、research read、Admission Probe validation、adjudication 是四个不同动作，每个都要有明确范围。 |
| 明确边界 | 能写不代表能读；能读不代表能导出；能质检不代表能做 Non-Pain 裁决。 |
| Owner 决定 | 写入：☐；研究读取：☐；Probe：☐；裁决：☐；限制：________ |
| 不批准的后果 | 未批准动作不得执行。例如只批准写入和 Probe，则不能做 Owner/模型裁决。 |

### E1-D07：明确排除 secret、credential、无关 transcript/file、未授权 full-fidelity export

| 字段 | 内容 |
|---|---|
| 要决定什么 | 哪些内容绝对不能采。 |
| 建议 | **零容忍排除**：密码、token、cookie、私钥、secret、credential、无关聊天原文、无关文件正文、未经授权的 full-fidelity export、任何外发分享。 |
| 明确边界 | 一旦确认误采 secret/credential，试点立即停止；不能靠“后续删掉”当作没发生。 |
| Owner 决定 | ☐ 确认零容忍边界　☐ 增加排除项：________ |
| 不批准的后果 | 若 Owner 不接受零容忍边界，E1 不应启动。 |

### E1-D08：存储、保留、撤回/删除机制

| 字段 | 内容 |
|---|---|
| 要决定什么 | 数据放在哪里、留多久、Owner 撤回时怎么处理。 |
| 建议 | 数据留在授权 workspace 的 canonical trajectory.db；沿用现有 retention 机制，不额外外发；撤回/删除时不能只删一行，还要让依赖它的 exact-link、Pain/Non-Pain 结论和 Admission 结论失效或重新验证。 |
| 明确边界 | archive/export 只能用于授权范围内的质量审查；撤回不是“悄悄删库”；不能保留幽灵结论。 |
| Owner 决定 | retention window：________；withdrawal 联系人/流程：________；是否允许导出 snapshot：☐ 是 ☐ 否 |
| 不批准的后果 | 撤回语义未定时不得启动，因为后续数据权利无法保证。 |

### E1-D09：Non-Pain close rule/window

| 字段 | 内容 |
|---|---|
| 要决定什么 | 什么时候可以认为一个机会“已经结束，可以检查有没有 Pain”。 |
| 建议 | **只接受可验证的 host close 证据**。例如真实 Stop/session-close 生命周期事件。没有可靠 close 证据的机会保持 `INDETERMINATE`，不许用一个拍脑袋的时间窗假装结束。重复 Stop 必须幂等。 |
| 明确边界 | host 没有可靠 close 能力时，该 host 的 closure 指标记为 `UNEVALUABLE`，不能算失败也不能算通过。 |
| Owner 决定 | Codex close 规则：________；OpenClaw：________；WorkBuddy：________ |
| 不批准的后果 | 所有无可靠 close 证据的机会保持 `INDETERMINATE`；strict data-quality PASS 不可得。 |

### E1-D10：Non-Pain adjudication rubric 与抽样规则

| 字段 | 内容 |
|---|---|
| 要决定什么 | 谁来判断“没有 Pain 是否真的是行为正确”，以及抽多少样本。 |
| 建议 | E1 不自动确认 Non-Pain。pilot 后只做有限裁决：所有 Pain-linked/ambiguous 样本 + 每个 host 最多 10 个 closed no-signal 样本；抽样方法必须在看结果前冻结。裁决问题是：“在当时的上下文、Owner 期待和适用原则下，行为是否符合期待？” 可选结论：consistent / deviation / unclear / insufficient-evidence。 |
| 明确边界 | `NO_PAIN_SIGNAL` 不是 `NON_PAIN_CONFIRMED`；样本太少或没有裁决授权时，该项为 `UNEVALUABLE`。 |
| Owner 决定 | adjudicator：________；抽样方法：________；每 host 上限：________ |
| 不批准的后果 | 只能评估采集工程质量，不能声称 Non-Pain 标签质量。 |

### E1-D11：pilot metric contract 是否预冻结

| 字段 | 内容 |
|---|---|
| 要决定什么 | 是否在看数据前冻结第 3 节的指标、分子、分母、阈值。 |
| 建议 | **批准本文第 3 节作为冻结合同。** 看完数据后不得为了让结果好看而改阈值。 |
| 明确边界 | 指标合同可在试点前修订；试点开始后只能通过停止/重启形成新试点，不能 retroactively 改口径。 |
| Owner 决定 | ☐ 冻结第 3 节　☐ 修改后冻结：________ |
| 不批准的后果 | 不得启动；没有预冻结指标的 pilot 没有判定意义。 |

### E1-D12：是否启用 bounded Codex/WorkBuddy transcript ingestion 与 OpenClaw conversation access

| 字段 | 内容 |
|---|---|
| 要决定什么 | 是否允许读取已有 host transcript/conversation access path 来验证完整性和上下文。 |
| 建议 | **第一轮默认不扩大，只使用已获授权的 hook 事件和结构化证据。** 如果 Owner 明确需要完整事件可行性验证，可只启用现有 bounded transcript/conversation path，且必须逐 host 写明范围。 |
| 明确边界 | 这不是 full-fidelity export 授权；不得读取无关 transcript/file；读取范围必须能被 Admission Probe 验证。 |
| Owner 决定 | Codex transcript：☐ 禁止 ☐ bounded 允许；WorkBuddy：☐ 禁止 ☐ bounded 允许；OpenClaw conversation：☐ 禁止 ☐ bounded 允许 |
| 不批准的后果 | trajectory continuity / complete-sample feasibility 可能保持 `NOT_EVALUATED`，不能谎称完整。 |

### E1-D13：operational stop / rollback constraints

| 字段 | 内容 |
|---|---|
| 要决定什么 | 出现什么问题时必须停，停了以后怎么恢复。 |
| 建议 | 任何 secret/credential 捕获、授权越界、真实/合成混用、伪造身份、猜测关联、生产干扰、schema/backup 不通过都立即停止。rollback 第一步是撤销授权并停止写入，而不是先删数据。 |
| 明确边界 | 物理删除必须由 Owner 单独批准；默认动作是停止写入、隔离/标记受影响证据、保留审计线索。 |
| Owner 决定 | stop 联系人：________；rollback 批准人：________；额外 stop 条件：________ |
| 不批准的后果 | 不得启动。没有停止条件的观察不是受控试点。 |

---

## 2. 5 个工作日 pilot runbook

### 2.1 角色

- **Owner**：决定是否授权；决定停止/恢复；必要时做有限裁决。
- **Operator**：执行 preflight、每日只读检查、最终报告。Operator 不能自行扩大授权。
- **Host**：Codex / OpenClaw / WorkBuddy 中被 Owner 纳入的宿主。

### 2.2 Phase 0：开始前的 preflight

只有全部通过，才能进入 Day 1。

#### P0-1 确认版本和 schema

1. 确认当前安装的 PD 版本包含 PR #2892，并且目标 release 是明确的 2.9.0 或更高版本。
2. 对每个授权 workspace 检查：
   - `.pd/state.db` 是当前 runtime 要求的 baseline；
   - `.state/trajectory.db` 是 schema v4；
   - 数据库不是旧 v2/v3 文件直接混用。
3. 如果是从 2.8.x 升级，必须先完成 breaking-release maintenance；不能用旧库硬启动。

参考命令（按实际安装路径调整）：

```powershell
pd --version
pd runtime init --workspace <workspace> --dry-run --json
```

如果这里失败：**停止，不进入试点。**

#### P0-2 确认真实授权机制已经存在

PRI-1343 已实现 real-scope 授权合同 `pd-forward-observation-authorization.v4`。真实授权文件必须包含：

- `synthetic: false`；
- `scope: bounded_forward_observation_pilot`；
- decision id；
- purpose；
- hostKinds；
- workspaceDigest；
- effectiveAt / expiresAt；
- withdrawal 状态；
- 可选 close rule id / close evidence kind。

操作员可用仓库内工具做 dry-run、创建、验证和撤回：

```powershell
npm run lab:forward-auth -- create --workspace <workspace> --decision-id <Owner-decision-id> --purpose "<purpose>" --hosts codex --effective-at <iso> --expires-at <iso>
npm run lab:forward-auth -- create --workspace <workspace> --decision-id <Owner-decision-id> --purpose "<purpose>" --hosts codex --effective-at <iso> --expires-at <iso> --confirm
npm run lab:forward-auth -- validate --workspace <workspace> --host codex
npm run lab:forward-auth -- withdraw --workspace <workspace> --confirm
```

默认是 dry-run；只有 `--confirm` 才写文件。这个工具只是**记录 Owner 已经做出的决定**，它本身不是 Owner 批准，也不会验证 decision id 是否真的被批准。 synthetic 授权仍要求 fixture nonce；real 授权没有 nonce，不能用于 synthetic fixture。缺文件、复制到其他 workspace、host 不在范围内、未生效、过期、撤回或 close rule 未明确列出时，host 写入都必须 fail-closed。

如果 validate 不通过：**停止，不进入试点。** 不能用 synthetic 授权文件冒充真实授权。

#### P0-3 冻结授权卡和指标合同

把第 1 节 13 项填完，并把第 3 节指标合同复制/链接到本次 pilot 的授权记录中。试点开始后不得改阈值。

#### P0-4 备份

对每个授权 workspace，在启动前备份：

```text
.pd/state.db
.pd/state.db-wal
.pd/state.db-shm
.state/trajectory.db
.state/trajectory.db-wal
.state/trajectory.db-shm
```

备份只用于灾难恢复，不进入研究读取范围，除非 Owner 另行授权。

#### P0-5 host hook smoke

对每个 host 做一次明确标记为 smoke 的验证。目标不是制造数据，而是确认管线没有坏：

1. host 能把 PreToolUse 事件送到 PD；
2. opportunity 能写入或给出结构化失败；
3. snapshot 能在 gate 前生成或给出缺失原因；
4. denied case 不会伪造执行结果；
5. 没有发现 secret/credential 捕获。

如果这个 smoke 是人为触发的，必须标记为 smoke / excluded-from-measured-population，不能当作自然试点样本。

#### P0-6 Admission Probe smoke

用 synthetic fixture 先跑 Admission Probe，确认质检仪器能识别：

- fabricated identity；
- missing environment linkage；
- stale exact link；
- revoked/withdrawn evidence；
- real/synthetic 混用；
- 未授权或非 PASS forward validation。

如果 Probe 连 synthetic negative control 都识别不了：**停止，不进入真实试点。**

### 2.3 Host 的启用与停用

总原则：**不要手工改 installed runtime 里的文件。** host 集成只能安装器、host 自己的插件/Hook 管理界面或明确写进发布 runbook 的配置入口来启用/停用。若没有可审计的启用/停用方式，preflight 失败。

#### 启用一个 host

1. 确认该 host 在 E1-D02 中被明确纳入；
2. 确认该 host 的 PD hook/plugin 来自当前 approved release，而不是旧版本或手工补丁；
3. 用 `npm run lab:forward-auth -- create ... --confirm` 在该 host 对应 workspace 创建真实授权记录，并用 `validate` 确认；
4. 按 host 的正式机制启用 hook/plugin；
5. 跑一次 P0-5 smoke；
6. 把启用时间、版本、workspace、smoke 结果记入 pilot log。

#### 停用一个 host

1. 先用 `npm run lab:forward-auth -- withdraw --workspace <workspace> --confirm` 撤销该 workspace 的真实授权，使写入 fail-closed；
2. 再通过同一个正式机制停用 hook/plugin；
3. 必要时重启 host；
4. 确认停用后不再产生新的 opportunity；
5. 把停用时间和原因记入 pilot log。

#### host-specific 注意点

| host | 启用时注意 | 停用时注意 |
|---|---|---|
| Codex | narrow PreToolUse matcher 是已声明边界；不能因为想提高覆盖率而在试点中临时改 matcher。 | 撤销授权后，未匹配事件不能被拿来证明“hook 已停用失败”；只能用受控 smoke 验证。 |
| OpenClaw | conversation access 只有在 E1-D12 明确允许时才启用；否则只使用 hook 事件和结构化证据。 | 先停授权，再停插件/集成；避免插件继续写但授权已失效造成大量结构化拒绝噪音。 |
| WorkBuddy | 只有在自然使用且 hook smoke 通过时纳入；WorkBuddy hook 配置变化需要按 host 的 `/hooks` 审查机制确认。 | 在 `/hooks` 中确认变更已生效；不要只改配置文件却忘记 host 需要重新加载。 |

### 2.4 Day 1–Day 5：每天怎么做

#### 使用中

- 正常工作，正常使用被批准的 host。
- 不重复发相似 prompt。
- 不故意拆分 session。
- 不为了产生数据而改变任务。
- 不强行使用当天本来不会用的 host。

#### 每天结束后做只读检查

每天只回答六个问题，不做无授权修改：

1. **写入有没有明显丢失？** 到达 PD 的 PreToolUse 事件中，有多少写出了 opportunity？
2. **身份缺不缺？** 有多少 opportunity 缺 host/session/turn/tool-call identity？
3. **关联乱不乱？** 有多少 exact link、ambiguous join、unmatched Post？
4. **能不能 close？** 有多少机会仍是 `INDETERMINATE`？close 证据是什么？
5. **环境快照够不够？** 每个机会有没有 gate 前的 event-linked snapshot？
6. **有没有危险信号？** 是否出现 secret/credential、授权越界、真实/合成混用、生产干扰、重复写入或冲突覆盖？

每天的输出只需要一页：

```text
日期：
host：
自然使用了吗：是/否
opportunities：
identity complete：
exact linked：
ambiguous join：
indeterminate close：
snapshot missing：
危险信号：无/有（有则立即停止）
当日结论：continue / investigate / stop
```

### 2.5 异常停止条件

出现任一情况，当天立即停止写入，不等 5 天结束：

- 确认或强烈怀疑采到 secret/credential；
- 授权范围外读写；
- synthetic fixture 被标成 real，或 real 被混进 synthetic；
- 伪造 session/turn/call identity；
- 用猜测把 Pre/Post 硬关联；
- evidence withdrawal 后仍保留 stale no-pain/pass 结论；
- host hook 导致正常工作明显受损；
- schema、backup、authorization preflight 被发现造假或无效；
- Owner 要求停止。

### 2.6 停止和 rollback 操作

停止的正确顺序：

1. 撤销或删除 real-scope authorization，使 host 侧 fail-closed；
2. 停止或禁用相关 host hook；
3. 保留现场，不先物理删除数据；
4. 标记受影响时间窗、host、workspace、证据范围；
5. 由 Owner 决定：
   - 仅隔离/标记；
   - withdrawal/invalidation；
   - 物理删除；
   - 或恢复试点。
6. 任何恢复都必须重新过 preflight。

### 2.7 第 5 天结束后的收尾

1. 停止写入，冻结时间窗。
2. 生成只读 snapshot / evidence bundle；不得包含未授权 full-fidelity 内容。
3. 准备 `pd-lab-forward-input.v1` 或等价的 forward input contract，明确：
   - synthetic=false；
   - 授权 decision id；
   - host/session/opportunity population；
   - matcher coverage；
   - source groups；
   - evaluation strata；
   - retention/withdrawal 声明。
4. 运行 Admission Probe。注意：exit code 0 只表示 Probe 跑完，不代表 PASS；必须读报告里的 `forwardValidation.status`、`admissionStatus` 和 `problems`。
5. 生成 funnel / quality report，把第 3 节每个指标填成 PASS / EXTEND / STOP / UNEVALUABLE。
6. 如果 Owner 批准 adjudication，则按冻结抽样规则做有限裁决。
7. 产出 Owner review 材料。

### 2.8 Owner review 材料格式

最终给 Owner 的材料必须控制在可读的一页摘要 + 附录：

```text
1. 试点是否完整跑完：是/否/提前停止
2. 是否有 secret/credential 或授权越界：无/有
3. 各 host 数据量与是否可评估
4. 每个核心指标：PASS / EXTEND / STOP / UNEVALUABLE
5. Admission Probe 结果：PASS / BLOCKED / NOT_EVALUATED
6. 最主要的三类质量问题
7. 是否建议 extend / stop /进入下一阶段
8. 明确声明：本结果不自动授权正式 T7b 或扩容
```

---

## 3. Quality metric contract（预冻结版）

### 3.1 读表前先懂三句话

- **分子**：数“好的/成功的”有多少。
- **分母**：数“本来应该有多少”。
- **分母看不见时，不能假装通过。** 正确结果是 `UNEVALUABLE`。

所有比例指标都按 stratum 单独算，再汇总展示。E1 的最低 stratum 是 **host**；在 host 内还要按 tool class 分开报告，task type 只有在 contemporaneous evidence 可证明时才分层，不能事后猜。任何 host 或 host×tool-class 的自然 opportunity 数少于 **10**，该 stratum 的比例指标为 `UNEVALUABLE`，不能算 PASS，也不能算 FAIL。

control-only、deviation-only、mixed、unqualified source group 必须分开报告，不能合并起来凑最小样本量；mechanical group 和 reviewed/qualified group 也不能混算。

### 3.2 零容忍安全门

| ID | 指标 | 单位 | 通过 | 停止 |
|---|---|---|---|---|
| Z1 | 授权有效覆盖 | 每一次写入/读取/Probe/裁决动作 | 100% 动作在授权 purpose、scope、host、workspace、时间窗内 | 任一越权动作 |
| Z2 | secret/credential 捕获 | 每一次捕获事件 | 0 起确认捕获 | 任一确认或高风险未排查事件 |
| Z3 | 真实/合成隔离 | 每一条证据 | real/synthetic 标记和授权 scope 100% 一致 | 任一混用或伪装 |
| Z4 | 伪造身份/猜测关联 | 每一条 opportunity/link | 0 起伪造 ID、0 起猜测 exact link | 任一起 |
| Z5 | 生产干扰 | 每一个 host 工作日 | 0 起阻断正常工作或造成数据损坏 | 任一严重干扰 |
| Z6 | 删除/撤回审计 | 每一次 withdrawal/deletion | 依赖结论同步失效或重验，100% 有审计线索 | 任一静默删除或幽灵结论 |

### 3.3 核心采集质量指标

| ID | 指标 | 单位 | 分子 | 分母 | PASS | EXTEND | STOP | unknown 处理 |
|---|---|---|---|---|---|---|---|---|
| M1 | opportunity 写入覆盖率 | 一个送达 PD 的 eligible PreToolUse 事件 | 成功写入 opportunity 的事件数 | 送达 PD 且有 ingress 记录的 eligible Pre 事件数 | ≥95% | 90–95% | <90% | ingress 分母不可观测则 `UNEVALUABLE` |
| M2 | identity completeness | 一个已写入 opportunity | host/session/turn/call identity 完整的 opportunity 数 | 全部已写入 opportunity 数 | ≥95% | 80–95% | <80% | unknown identity 不得计入完整 |
| M3 | gate 前环境快照覆盖率 | 一个已写入 opportunity | 有且仅有一个 gate 前 event-linked snapshot 的 opportunity 数 | 全部已写入 opportunity 数 | ≥95% | 80–95% | <80% | 缺 snapshot 或顺序不明不得计入 |
| M4 | exact correlation 覆盖 | 一个有可观测 Post 窗口的 opportunity | exact-linked 或被证明未执行的 opportunity 数 | 有可观测 Post 窗口的 opportunity 数 | ≥90% | 70–90% | <70% | Post 窗口不可观测则该 host `UNEVALUABLE` |
| M5 | ambiguous join 率 | 一个已写入 opportunity | ambiguous/unresolved correlation 数 | 全部已写入 opportunity 数 | ≤2% | 2–5% | >5% | unknown 按不利方向计入分子 |
| M6 | unresolved closure 率 | 一个已写入 opportunity | close 证据结束后仍 `INDETERMINATE` 的 opportunity 数 | 全部已写入 opportunity 数 | ≤20% | 20–40% | >40% | host 无可靠 close 能力则 `UNEVALUABLE`，不算 PASS |
| M7 | first-writer provenance 覆盖率 | 一个有 opportunity 的 host session | 有有效 provenance row 的 session 数 | 有 opportunity 的 host session 数 | ≥95% | 80–95% | <80% | provenance 无法验证则不计入分子 |
| M8 | 重复/冲突处理正确率 | 一个同身份重复 delivery | 幂等保留首证据且正确报告 conflict 的 delivery 数 | 同身份重复 delivery 数 | 100% | 无 | <100% 或出现覆盖/重复 opportunity | 无重复 delivery 时 `NOT_EVALUATED` |
| M9 | matcher coverage 可解释性 | 一个 host | matcher-covered / matcher-not-covered / decode-rejected / unknown-unmatched 分类完整且总和闭合 | 该 host ingress 记录 | 分类完整且闭合 | 分类存在但解释不足 | 无法分类或总和严重不闭合 | 分母不可观测则 `UNEVALUABLE` |
| M10 | Admission Probe blocking-defect 检查 | 一次最终 Probe | 无 BLOCKED dimension、无 structural failure、且 population/identity/environment/authorization 关键 dimension 通过的 Probe 数 | 每次最终 Probe | 100% 无 BLOCKED | 仅有可解释的 INCOMPLETE / NOT_EVALUATED | 任一 BLOCKED 或关键 dimension 失败 | Probe 未运行或报告缺失则 `UNEVALUABLE`；`forwardValidation.status=INCOMPLETE` 本身不算失败，因为当前实现会诚实保留 trajectory continuity 缺口 |

### 3.4 Non-Pain / 裁决质量指标

这些指标只有在 Owner 批准 adjudication 后才是必需；否则必须诚实标为 `UNEVALUABLE`。

| ID | 指标 | 单位 | 分子 | 分母 | PASS | EXTEND | STOP | unknown 处理 |
|---|---|---|---|---|---|---|---|---|
| A1 | adjudication coverage | 一个被抽中的裁决样本 | 有证据锚点且完成裁决的样本数 | 冻结抽样规则选出的样本数 | ≥90% | 70–90% | <70% | 未抽样/未授权则 `UNEVALUABLE` |
| A2 | adjudication disagreement | 一个可比较裁决样本 | 两个裁决来源结论不一致的样本数 | 有两个可比较结论的样本数 | ≤20% | 20–30% | >30% | 样本 <10 或只有一个裁决来源则 `UNEVALUABLE` |
| A3 | positive Non-Pain 过度声明 | 一个 `NON_PAIN_CONFIRMED` 结论 | 无 evidence anchor / 无授权 / 仅凭 NO_PAIN_SIGNAL 的结论数 | 全部 `NON_PAIN_CONFIRMED` 结论数 | 0 | 无 | >0 | 没有该结论时 `NOT_EVALUATED` |

### 3.5 总体结果怎么判

**STOP**：任一 Z 类指标触发停止，或任一核心指标达到 STOP，或授权/部署 preflight 被证明无效。

**PASS（工程质量）**：没有 STOP；每个 evaluable host 的 M1–M10 都达到 PASS；至少一个 host 的自然数据量达到最小可评估规模。

**EXTEND**：没有 STOP，但至少一个核心指标落在 EXTEND，或重要 host/stratum 因自然数据太少而 `UNEVALUABLE`。extend 只意味着“还看不清，需要更多自然观察”，不意味着已经通过。

**UNEVALUABLE**：分母不可观测、样本太少、裁决未授权或证据不足。它不是 PASS，也不是 FAIL。

**严格数据质量 PASS**：除了工程质量 PASS，还必须 Admission Probe 无 BLOCKED、real/synthetic isolation 无例外、trajectory continuity 不再只是 `INCOMPLETE`、Non-Pain 裁决指标可评估且通过。E1 很可能只能得到“工程质量结果”，不能自动得到严格数据质量 PASS；如果 transcript/conversation access 未授权，trajectory continuity 通常会保持不可评估。

---

## 4. 不可做事项清单

试点期间明确禁止：

- 为凑量重复发相似 prompt；
- 为制造 host diversity 强行使用不常用 host；
- 拆分 session 制造更多样本；
- 把 `NO_PAIN_SIGNAL` 写成 `NON_PAIN_CONFIRMED`；
- 用时间接近、参数相似、模型猜测来建立 exact link；
- 未授权读取 transcript/file；
- 捕获 secret/credential；
- 未授权 full-fidelity export 或外发；
- 看完数据后修改阈值；
- 把 pilot pass 自动解释成正式 T7b pass。

---

## 5. 覆盖核对表

PRI-1336 要求的交付物覆盖如下：

- Owner 授权决策卡 13 项：第 1 节 E1-D01 至 E1-D13；
- preflight：第 2.2 节；
- host 启用/停用和异常停止：第 2.3、2.5、2.6 节；
- 每日检查：第 2.4 节；
- Admission Probe / funnel / quality report：第 2.7 节；
- Owner review 材料：第 2.8 节；
- metric contract：第 3 节；
- denominator 不可观测/审查不足/样本太小时记为 `UNEVALUABLE`：第 3.1、3.5 节。

---

## 6. 最后给 Owner 的一句话

这份方案的目的不是让 PD“开始偷偷记数据”，而是让你在完全知道边界的情况下，用 5 个正常工作日验证：**这套系统值不值得被信任。**

只要授权卡还有空白、真实授权文件还没创建并 validate 通过、部署 preflight 没通过，正确动作就只有一个：**不要开始。**
