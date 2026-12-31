# SPEC：本轮结束推回核对（OpenClaw turn-end pushback）

版本：v1（2026-12-13，Kiro 编写；Owner 已授权 Kiro 做技术决策）
执行者：Devin
审阅者：Kiro（每个 PR 先由 Kiro 审，再由 Owner 合并）

---

## 1. 要解决的问题

Owner 反复出现的痛点：agent 写完交付物后说「完成了」，但没有对照 Owner 的验收口径核对，未测范围也没有说明。

- 提示词注入（软约束）已经生效，但 agent 可以忽略它。
- 这个偏差发生在 agent 的最终回复里，不在工具调用里，所以现有的工具调用前拦截管不到。
- 2026-12-13 的三轮只读调查和沙箱实验得到下面这些事实（Devin 汇报，Kiro 已审）。

## 2. 已核实的事实（直接使用，不要重新推断）

F1. OpenClaw 网页聊天界面（Owner 实际使用的界面）是流式显示。`message_sending` / `reply_payload_sending` 不改变它显示的内容。
F2. `before_message_write` 只能同步执行；改写保存的消息后，Owner 能看到，但 agent 不会因此改变行为。这条路已放弃。
F3. `agent_end` 只能观察，返回值被忽略。
F4. `before_agent_finalize` 支持 `revise`，但本轮已有写入等潜在副作用时，运行时会拒绝 revision（`before_agent_finalize requested revision after potential side effects; finalizing`）。正是本场景，所以不可用。
F5. 普通插件调用 `api.runtime.gateway.request(...)` 会被拒绝（只对内置或受信任的官方插件开放）。
F6. 通过 Gateway 客户端调用 `chat.send`，能在 `agent_end` 之后向同一会话注入一条消息并触发新的一轮。实验里，agent 接着运行，重新读取了文件，并列出已覆盖、未覆盖和前提条件。它没有认出这条消息来自 PD。
F7. 注入的消息在记录里保存为 `role: user`、`provenance.kind: external_user`，界面上显示为用户侧消息，并带有「通过 RPC (gateway:chat.send)」标注。
F8. 噪声估算：在 Owner 的真实数据里，「上一条最终回复之后又有新的交付性写入」的最终回复共 11 条，全部在一个持续两天的大会话里。其他会话为 0。

## 3. 设计决定（Kiro 已定，不要改）

D1. **评估点**：新增策略评估点 `turn_end`。只在 OpenClaw 上、`agent_end` 时评估，并且只在下列条件全部满足时评估：
- `success === true`；
- 本轮最后一条 assistant 消息不含 toolCall；
- 本轮不是由 PD 推回消息触发的（见 D6）。

D2. **新事实** `turn.hasWrites`（布尔）：本轮（本次 run）内是否有执行成功的写入类工具调用。
- 用 `agent_end` 事件自带的本轮 `messages` 计算，不读数据库。
- 写入类的判定用现有的工具语义表（`registry.resolve(toolName) === 'write'`）。**Code Mode 的写入必须用「宽松提取」识别（2026-12-14 补充，真实载荷实测：写入是 `exec` 的 `arguments.code` 里的 `write({ path, content })` 调用）**：对 `code` 做完整语法树遍历，凡是直接标识符调用 `write(...)` 或 `edit(...)`，无论程序有多复杂（多个调用、变量、循环）都算一次写入；路径是字面量就取出，否则目标未证实，按保守规则算交付性写入。不要复用 #3032 的严格单次调用白名单，它只用于豁免判断，用在这里会漏判。程序里解析失败或超过大小上限时，视为「本轮写入证据不完整」，事实为 unknown。已知限制：通过 shell 命令（如 `Set-Content`）做的写入不计入，在 PR 里写明。
- 目标路径应用规则的豁免前缀，以及默认豁免（`.principles/`）。规则会额外豁免 `memory/`。
- 本轮全部写入都被豁免时为 `false`；无法判断目标时，这次写入算作交付性写入（保守）。
- 加入 `FACT_CATALOG`，`FACT_CATALOG_VERSION` 加 1，只适用于 `turn_end`。

D3. **策略**：`RulePolicyV2.appliesTo` 允许 `turn_end`。对 `turn_end`：
- 允许的执行力度只有 `observe` 和 `pushback`；`remind` 和 `block` 不适用，校验时拒绝。
- `pushback` 只在宿主具备推回能力时可用。宿主能力表新增 `hasTurnEndPushback`，仅 OpenClaw 为 true。
- 义务沿用现有机制：如果 agent 在最后一次写入之后已经做过满足要求的 `verify` 登记（`freshAfter: session.lastWriteAt`），视为已满足，不推回。
- 回放（`simulatePolicyReplay`）和测试矩阵必须支持 `turn_end`。回放用轨迹里的 assistant turn 和 tool call 重建「本轮」。

D4. **推回消息**：使用固定模板，作为逐字交付物写进 design 的提示词一节，编号 P-13。只按规则的 `customChecks` 列出检查项，不允许插入其他内容：
```
【PD 审计 · 来自 Principles Disciple，不是 Owner 本人】你本轮写入了交付性文件，但还没有对照 Owner 的验收口径逐项核对。请现在逐项核对后再给出结论：
- {每条 customCheck.question 一行}
如果本会话里没有明确的验收口径，请写明这一点，并以 Owner 的原始要求为准。这条消息不代表 Owner 的任何批准或新要求。
```
- 不得包含任何「已批准」「Owner 同意」一类的授权含义。
- 语言跟随现有 locale 配置，英文版同样写进 P-13。

D5. **投递方式（2026-12-14 修订，以 OpenClaw 2026.12.10 实测和文档为准）**：
- F9：OpenClaw 没有任何配置能把第三方插件标为受信任，`api.runtime.gateway.request` 对本插件不可用；`plugins.allow` 只控制加载，不授予信任。
- F10：文档 `docs/plugins/sdk-runtime/state-and-system.md` 记载 `api.runtime.system.enqueueSessionEvent(...)`：通过普通会话控制器接纳立即执行的工作，返回回执（接纳与完成结算分开）；来源由运行时固定为该插件，调用方不能冒充内部自动化或操作员；`captureSessionEventTarget(agentId, sessionKey)` 返回绑定会话代次的不透明句柄，作为 `expectedTarget` 传入可防止会话重置后误投。
- **首选投递路径**：`enqueueSessionEvent`。不需要读取任何凭据。事件文本用 P-13，`agentId` 和 `sessionKey` 取自 `agent_end` 的上下文，在评估前先 `captureSessionEventTarget` 并作为 `expectedTarget`。幂等和限流沿用 D6，并检查回执的接纳结果与完成结算，写入 D7 记录。
- **备选路径（仅当首选在沙箱实验中不可用时）**：插件作为本机 Gateway 客户端连接 127.0.0.1 调用 `chat.send`，凭据读取优先级为 `gateway.auth.token` → `OPENCLAW_GATEWAY_TOKEN` → `gateway.remote.token`（密码同理）；SecretRef 在运行时解析，不复制、不写入 PD 文件、不进日志（rc-8）。选用备选路径必须先汇报 Kiro。
- 无论哪条路径：只在 `turn_end` 评估且规则为 live `pushback` 时才投递；shadow 只记录。
D6. **防循环与限流**（全部必须有测试）：
- 每次推回带唯一的幂等键 `pd-pushback:<sessionKey>:<runId>`，同一个键只发一次。
- 由推回触发的那一轮（通过幂等键和消息里的固定标签识别），在 `turn_end` 不再评估。
- 同一会话每天最多推回 5 次，超过后改为 `observe` 并记录 `pushback_cap_reached`。
- Owner 在 agent 结束后 3 秒内已有新的输入时，不推回，记为 `pushback_skipped_owner_active`。如果做不到可靠检测，就去掉这一条，并在 PR 里说明。

D7. **记录**：每次 `turn_end` 评估都写 `policy_decisions` 和 `policy_session_counters`，复用现有写入路径，并加上 `mode`（shadow/live）。
- 结论使用现有允许的取值。如果现有 CHECK 约束不允许表达「已推回」，**不要改表结构**，用现有取值加 `trace_json` 里的 `notes`（例如 `pushback_sent`、`pushback_failed:<reason>`、`pushback_cap_reached`），并在 PR 里列出。
- 宿主记录里推回消息被标为 `external_user`，这是已知限制。PD 自己的决策记录必须标明这条消息由 PD 发出，Console 展示时按 PD 展示。

D8. **Owner 控制**：沿用现有流程：
- Console 批准后进入 shadow：只评估、只记录「本来会推回」，不发消息。
- 晋升为 live 后才真正推回。
- 停用后立即不再推回。
- 不新增功能开关。

D9. **不做的事**：
- 不改 `before_message_write`、`message_sending`。
- 不用 `before_agent_finalize`。
- 不支持其他宿主。
- 不改表结构。
- 不放宽现有拦截入口的任何检查。
- 不做文本里「是否声称完成」的语义识别（不用模型，不用关键词）。

## 4. Complexity Delta（预期，PR 里如实填写）

| 项 | 预期 | 理由 |
|---|---|---|
| 新的持久化 schema | NO | 复用 policy_decisions / counters |
| 新的公共抽象 | YES | 新评估点 `turn_end`、新事实 `turn.hasWrites`、新执行力度 `pushback`。这是本宿主上该偏差唯一可观察、可干预的时刻（F1–F6） |
| 新的宿主特定行为 | YES | 只有 OpenClaw 具备推回通道 |
| 新的外部或网络能力 | YES | 本机回环连接 Gateway 的 `chat.send`；只用于本机，只用一个方法，用 Owner 已有的凭据 |
| 新的功能开关 | NO | 用激活与停用控制 |

## 5. PR 切分（按顺序，每个 PR 不合并，等 Kiro 审）

**PR-1 核心（principles-core）**
- `turn_end` 评估点、`turn.hasWrites` 事实、`pushback` 执行力度、策略校验、宿主能力位、回放和测试矩阵对 `turn_end` 的支持、P-13 模板渲染。
- 测试：校验（`turn_end` 只接受 observe/pushback）、事实计算（豁免前缀、Code Mode 写入、目标无法判断的情况）、回放在 Owner 真实数据副本上的结果应与 F8 一致（11 次，允许 ±2，偏差要解释）。

**PR-2 OpenClaw 接线（openclaw-plugin + host-runtime）**
- `agent_end` 评估、D5 投递、D6 防循环与限流、D7 记录。
- 测试：用假的 Gateway 做集成测试（推回一次、不循环、限流、失败可观察、shadow 不发消息）；用真实的沙箱 OpenClaw 做端到端测试（复用 2026-12-13 实验的方法：独立状态目录、不同端口）。

**PR-3 Console 展示**
- 在会话视图里，把 PD 推回消息按「PD 审计」标注展示，列出每次推回的结论和 agent 之后的反应。
- 改动最小，复用现有决策列表。

每个 PR：
- 先写测试并证明会失败；
- 跑 `error:context`（计划模式和 diff 模式）；
- 跑 `verify:merge`；
- changeset 包含 `create-principles-disciple: patch`，不声明私有包；
- 公共导出走准入流程；
- 登记错误经验，但只在出现可复用的根因时登记。

## 6. 上线顺序（全部 PR 合并并发版之后）

1. 用 `--host openclaw` 方式更新安装。
2. 人工编写一条规则：
   - 挂到原则 `8352bbaa-e19d-4cb7-b0ce-ca036b792a0c`；
   - `appliesTo: ["turn_end"]`，触发 `{"fact":"turn.hasWrites"}`；
   - 义务 `verify`，三条检查：逐项对照验收口径、盘点缺失的前提条件、写明未测范围；
   - `freshAfter: session.lastWriteAt`；豁免前缀 `memory/`；
   - 标注「人工编写，近似原则」。
3. Devin 经 Owner 授权代批进入 shadow，运行 3 天，每天只读导出「本来会推回」的次数和样例。
4. 次数不超过每天 5 次，并且 Kiro 审过样例之后，由 Kiro 通知 Owner 晋升为 live（推回）。
5. live 后每天导出：推回次数、agent 推回后是否真的核对（有没有读取、运行、列出未覆盖项）、Owner 是否觉得被打扰。

## 7. 停止条件（遇到立即停下汇报 Kiro）

- 需要改表结构；
- 投递只能通过保存或复制 Owner 的 Gateway 凭据实现；
- 出现循环推回；
- 推回影响了 agent 正常结束，或 Owner 的输入被打断；
- 任何真实工作区出现非预期写入或降级标记。

---

## 8. 修订记录（2026-12-14，沙箱实测后）

实测事实（OpenClaw 2026.12.10，沙箱，zai glm-5.3-flash）：

- F11：`api.runtime.system.enqueueSessionEvent(text, options)` 对**非受信任的本地插件可用**，没有权限错误。回执含 `accepted`、`settled`、`cancel`；`settled` 含 `status`、`executionStarted`、`terminalOutcome`、`delivered`。
- F12：事件在网页界面显示为「系统」通知块（`chat-notice`），不是用户气泡，没有「通过 RPC」标注；刷新后仍显示。保存的记录里 `role: user`，`provenance: { kind: "internal_system", sourceTool: "plugin" }`，`senderIsOwner: false`。
- F13：agent 接着运行，真的回读了文件并列出已覆盖、前提条件、未测范围；思考过程里识别出消息来自 Principles Disciple 而不是 Owner。
- F14：第二轮 `agent_end` 的上下文里 `trigger` 为 `"event"`，初始轮不是。
- F15：`enqueueSessionEvent` 的选项里**没有**显式幂等键字段；运行时自己生成 UUID。因此 D6 里「幂等键」这一条改为 PD 自己的去重（见下）。
- F16：真实 `agent_end.messages` 里，写入和读取都是 `exec` 工具，工作内容在 `arguments.code` 的 JavaScript 里（`write({...})`、`read({...})`）。

对设计的修订：

- D5 定稿：投递用 `enqueueSessionEvent`，备选的网关方式**不做**。如果运行时没有这个函数（旧版本 OpenClaw），记录 `pushback_unavailable` 并按 `observe` 处理，不报错、不影响 agent 正常结束。
- D6 修订：循环防护用三层，全部要测试：①`agent_end` 上下文 `trigger === "event"` 时不评估；②本轮用户侧最后一条消息含 P-13 固定开头标签 `【PD 审计 · 来自 Principles Disciple` 时不评估；③PD 自己在 `policy_decisions` 里按「会话 + 本轮 run」去重，同一个 run 只推回一次。每个会话每天最多 5 次的上限保留。
- D2 修订：PR-1 的 `CodeModeWriteRecognizer`（只能返回单个路径）不够用，PR-2 第一个提交先把它改成可表达多个写入、字面量与非字面量路径、解析失败或超限的结构化结果，再接宿主实现。
