# 方案：OpenClaw 延迟工具通道（dispatch_action）痛觉提交的身份绑定

- 状态：Owner 已批准（2026-12-28 23:20）；进入搭建阶段。三个运行时细节已于 2026-12-28 源码 trace 钉死（见"已核实的技术事实"），搭建阶段用真实探针复核。
- 来源：2026-12-28 事故复盘——painId `mcp_1798438974537_7dad66e4` 经延迟通道提交 → 未绑定（`host_session_claim_empty`）→ 无轨迹证据 → 诊断产出的两条候选置信度均为 0.25（模型因无证据自压封顶）→ 准入拦截（门槛 0.5）
- 关联：PRI-1274 / PRI-1275 / PRI-1276、审计 `docs/reports/PRI1276_OPENCLAW_HOST_IDENTITY_AUDIT_20261125.md`
- 约束（Owner 2026-12-28 指令）：**不修改 OpenClaw、不依赖任何 OpenClaw 侧改动、不向上游提 PR**。本方案全部落在 PD 仓库内。

## 现状与根因

### 主路径为何不通（已核实，源码与安装版 2026.12.21 一致）

设计主路径：宿主在每次 MCP `tools/call` 注入受信任 `_meta`（prebind）→ 服务端据此绑定会话 → 读轨迹证据。

OpenClaw 侧现状（直接核实 `D:\Code\openclaw` 源码 + 安装包 dist）：

1. 运行层**支持** `options._meta` 透传（`src/agents/agent-bundle-mcp-runtime.ts` L818），但 agent 侧 MCP 工具的入口——物化器（`agent-bundle-mcp-materialize.ts` L525）调用 `runtime.callTool(serverName, toolName, input)` **不带 options** → 请求从不携带 `_meta`。Code Mode 的原生运行时路径（`native-mcp-runtime*.ts`）同样查无任何 `_meta` 附着逻辑，故 agent 的两条 MCP 调用路径（物化器直调/延迟、原生运行时）都产不出受信任身份标签。
2. 插件钩子无法补救：`before_tool_call` 钩子返回值只有 `params / block / blockReason / requireApproval`（`src/plugins/hook-before-tool-call-result.ts`），只能改工具输入参数，改不了 MCP 请求信封；钩子清单中不存在 MCP 请求级钩子。
3. 延迟通道同理：dispatch_action 的内层执行最终落到目录条目的 `tool.execute`（即物化器产出的 MCP 工具），同样不带 `_meta`。关键——**只有外层 `dispatch_action` 触发 `after_tool_call` 事件**（内层 MCP 执行不是独立的 agent 工具调用，不单独发事件），所以事件 `toolName` 是外层名 `dispatch_action`。

结论：OpenClaw 环境下主路径不可达是**已确认现状**（PRI1276 审计 §2.2/§10，安装版复核仍成立）。本方案不试图改变这一点。

### 应急通道为何没救回本次提交（根因）

PRI-1276 B2 的 receipt fallback（`packages/openclaw-plugin/src/hooks/pain-receipt-fallback.ts`）机制（已通读核实）：

- **门禁**：`toolName` 精确等于 `pd-recall__pd_submit_pain`（`isPainSubmitOpenclawToolName`，全等比较，注释明示不接受子串/正则/第二拼写）。
- **身份**：`sessionId`（hook ctx，宿主权威）+ `toolCallId`（事件，真实执行记录）；**永不**取自 params（模型可见、不可信）。
- **回执**：`extractOpenclawReceipt` 从工具结果 content 文本块解析 `pd.pain-submit-receipt.v1`（单编码为真实形态，双编码为 legacy 变体）；`details.mcpServer` 在场时交叉核验，不一致 = 拒绝。
- **目标轮关联**：`before_prompt_build` 在同进程内存按宿主 runId 记录 user-turn 身份，`after_tool_call` 以 (workspace, session, runId) join；缺失/歧义 = fail-closed，任务保持未绑定。
- **授权**：`host_identity_minimal_metadata` quiet flag（每事件重读配置，撤销即时生效）。
- **恢复**：Core `recoverTaskIdentityFromReceipt` CAS 恢复**同一个**原始任务，不产生第二条 Pain/Task。

本次提交经 `dispatch_action` 延迟通道发起 → 事件 `toolName` 是外层名 `dispatch_action` → 精确名门禁返回 `not_applicable` → 应急通道未启动 → 提交保持未绑定 → 诊断无轨迹证据 → 模型如实自压置信度 <0.3（实测 0.25）→ 准入拦截。

遥测佐证（这把根因从推断升级为证明）：receipt fallback 对任何"已尝试"的恢复结局都会打一条 `pain_receipt_*` 诊断行（recovered / rejected / idempotent），只有门禁不命中（`not_applicable`）才静默。日志中一条都没有 ⇒ 门禁从未命中 ⇒ 事件 `toolName` 确实不是 `pd-recall__pd_submit_pain`（而是 `dispatch_action`）。与 OpenClaw 事件机制吻合：内层 MCP 执行不单独发工具事件。

## 已核实的技术事实（可行性依据）

1. **事件字段够用**：`PluginHookAfterToolCallEvent` 携带 `toolName / params / runId / toolCallId / result`（`openclaw-sdk.ts` L288-312；`params` 为宿主字段 since 2026.11.x，执行参数的 structuredClone）。dispatch_action 的入参 schema 就是 `{ id: string, args?: record }`（`tool-search.ts` L255-258 `callParameters`：`id: Type.String`、`args: Type.Optional(Type.Record(...))`），即 `params.id` 是模型传入的工具 id/名（本次事故为 `mcp:pd-recall:pd-recall__pd_submit_pain`）。
2. **回执仍在结果里，归因路径已 trace 钉死**：dispatch_action 的结果经 `formatToolSearchControlResult`（`src/agents/tool-search-runtime.ts` L786）构造。完整链条（源码 trace）：内层 MCP 工具 execute 返回 `projectMcpCallToolResult(result, {mcpServer, mcpTool})`（`agent-bundle-mcp-materialize.ts` L525-530）→ 其 `details` 直接带 `{mcpServer, mcpTool}`；`executeEntry` 返回 `{tool, result: acceptedResult, …}`（`tool-search-runtime.ts` L757-763）；`formatToolSearchControlResult` 置 `details: callResult`、`content: 渲染(callResult.result.content)`。故：
   - **回执**仍在 `result.content[0].text`（与直调一致，`extractOpenclawReceipt` 原样可解析；`networkContent` 仅由 Code Mode 标记，dispatch_action 恒透传）。
   - **服务归因**在 `result.details.result.details.{mcpServer, mcpTool}`（**嵌套两层**；直调路径是 `result.details.{…}` 一层）——这是信封交叉核验适配要读的精确路径。
   - 此路径为源码 trace 结论，与 PRI1276 直调实测（`result.details={mcpServer,mcpTool}`、`content[0].text`=回执本体）交叉一致；搭建阶段真实探针按真实运行时复核（PRI1276 教训：静态读取曾与真实运行不符，§2.5 被实测修正）。
3. **runId 关联与工具名无关（源码已确认）**：关联模块（`openclaw-run-turn-correlation.ts`）严格按 (workspace, session, runId) 键控，注释明示"绝不从会话近期性推断"，无任何工具名依赖 → 延迟通道事件与直调同样 join。唯一运行时变数是 before_prompt_build 是否已为该 run 记录轮次（搭建阶段探针确认）。
4. **已有自动退化保护**：`attemptPainReceiptFallback` 对 `sessionAssociation === 'verified'` 的回执返回 `not_applicable` → 未来若 OpenClaw 官方加了 `_meta` 生产者，扩展门禁自动无害（不会重复恢复、不会刷屏降级行）。

结论：**应急通道的回执解析与恢复流程原样复用，需要改的只有"门禁识别 + 信封交叉核验适配"。**

## 候选方向

### A. 扩展应急通道门禁，识别延迟通道（推荐）

改动面：仅 `packages/openclaw-plugin`（门禁 + 信封适配 + 契约测试）。Core 恢复逻辑、pd-mcp-server、准入门槛均不动。

做法：

1. **选择器（不是证据）**：在 `runAfterToolCallReceiptFallback` 与 `index.ts` 调用点增加分支——`toolName === 'dispatch_action'` 且 `params.id` 命中 PD 服务端物化名集合。两种拼写均已确认真实：物化名 `pd-recall__pd_submit_pain`（`OPENCLAW_PAIN_SUBMIT_TOOL_NAME`）与 catalog id `mcp:pd-recall:pd-recall__pd_submit_pain`（延迟工具目录实际 id；本次事故 params.id 即此）。契约测试钉死两种拼写。
2. **证明仍来自宿主权威**（全部现有 fail-closed 门禁原样保留）：
   - 回执校验 `validatePainSubmitReceipt`（含 workspaceDir 精确比对）；
   - `sessionId`（ctx）+ `toolCallId`（事件执行记录）；
   - 目标轮关联（runId join，`requireTargetTurnIdentity: true` 不变）；
   - consent ledger 先行（denial = `blocked_by_consent`）；
   - `host_identity_minimal_metadata` 授权。
3. **信封交叉核验适配**：dispatch_action 结果的服务归因在 `result.details.result.details.{mcpServer, mcpTool}`（源码 trace 钉死；直调是 `result.details.{…}`）。在场时核验必须为 `pd-recall` / `pd_submit_pain`，不一致 = 拒绝（继承"矛盾证据不是提示"原则）；缺席按现有 `details` 容错规则处理。回执解析路径不变（`result.content[0].text`）。
4. **params 只作选择器**：`params.id` 是模型输入，永不写入身份字段（继承 P2 身份规范化规则：验证并规范化后才可入 Core）。

风险与缓解：

| 风险 | 缓解 |
|------|------|
| 模型伪造 `params.id` 诱导恢复路径 | 恢复的证明不依赖 params：回执校验 + 宿主身份三元组（session/toolCallId/runId 关联）缺一不可；CAS 只恢复同一原始任务，不产生新任务；伪造身份无法通过校验 → 结构化拒绝 |
| OpenClaw 版本更新改变事件/params/结果形态 | 契约测试钉死形态（隔离网关 E2E 探针，沿用 PRI1276 审计方法）；形态不符 = 结构化拒绝（fail-closed），绝不静默降级 |
| 延迟通道任务的目标轮关联缺失 | 保持 `requireTargetTurnIdentity: true` 的 fail-closed（宁可保持未绑定走人工复核，也不错误绑定）；探针核实 owner_expectation 锚点任务的现有准入语义是否豁免目标轮，豁免则按既有语义放行 |
| 门禁扩面引入新绕过面 | 分支只新增"识别"，所有核验路径与直调通道共享同一代码（`attemptPainReceiptFallback` 不动核心）；直调通道全量回归保证存量行为不变 |

### B. 服务端自帮（否决）

让 pd-mcp-server 在提交时自行猜测会话（如工作区单会话启发式）。**否决**：违反 fail-closed 与"永不信任模型输入"原则，打开证据洗白大门——未绑定恰恰是防自证的防线，不能为了"救回"而拆掉。

### C. 等 OpenClaw 上游提供 `_meta` 生产者（不采纳，仅记录）

Owner 2026-12-28 指令：不改 OpenClaw、不提上游 PR（官方更新覆盖本地改动、评审不可控）。若未来 OpenClaw 官方在物化器接入 `_meta` 生产者，主路径自动打通，本方案扩展门禁自动退化（事实 4）。

## 验证计划（Owner 批准后执行）

1. **隔离网关 E2E 探针（搭建阶段首步，需重建探针设施）**：PRI1276 的探针设施（`.tmp/pri1276` 工作树 + pd1276-probe 插件）已随旧工作树消失，须重建：隔离三变量环境（`OPENCLAW_STATE_DIR`+`PD_EXPERIMENT_ROOT`+`PD_WORKSPACE_DIR`）+ 探针插件只记 ids/shapes/codes（数据最小化）。经延迟通道真实提交一条测试痛觉信号，捕获完整 `after_tool_call` 事件，**复核源码 trace 的三个形态**（toolName=dispatch_action / params.id 拼写 / `result.details.result.details` 归因嵌套 / runId 关联是否解析），存 `.tmp` 探针记录。若实测与 trace 不符，回到本方案修订而非硬编码。
2. 实现门禁扩展 + 信封适配 + 契约测试（形态钉死、伪造拒绝、归因不一致拒绝、关联缺失 fail-closed、授权撤销生效）。
3. 全量回归：直调通道现有恢复测试（PRI-1274/1275/1276 存量）全过。
4. 端到端验收：延迟通道提交真实痛觉信号 → 遥测出现 `pain_receipt_recovered` → 诊断读到轨迹证据 → 置信度不被封顶 → 准入正常裁决。
5. 回滚：单 commit revert 即回到现状（延迟通道未绑定 + 人工复核），无新增风险面。

## 不在本方案范围

- 不改准入门槛（0.5）、不改 fail-closed 安全模型、不改诊断置信度封顶逻辑。
- 不修改 OpenClaw（Owner 指令）。
- 不处理"诊断模型自压置信度"行为本身——证据绑定后模型自然不封顶；若后续数据显示其他形态再另议。
- 顺带发现项（另案，不在本方案）：`.principles/INTENT.zh-CN.md` 仅含模板占位（`diag_rootcause_intent_doc_template_only`）。

## 设计哲学备注（回应 Owner 提问："没有证据就一刀切好吗？PD 不是有事后补证据的措施吗？"）

- fail-closed 哲学**保留**：防 agent 自证、防证据洗白——PD 的信任基础是可核验性。置信度封顶是"能核验多少"的诚实反映，不是缺陷。
- 真正的问题不是"太严"，而是**事后补救措施只覆盖直调通道**——补救机制存在（PRI-1276 B2）但门禁认不出延迟通道，于是实际退化成"一刀切"。
- 本方案修复后：合法提交经补救通道绑定 → 证据被读 → 置信度不封顶 → 准入正常裁决；不可核验提交仍被拒。**安全模型不变，覆盖面扩大。**
