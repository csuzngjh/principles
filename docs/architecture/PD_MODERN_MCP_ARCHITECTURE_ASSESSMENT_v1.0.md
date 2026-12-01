# PD Modern MCP Architecture Assessment v1.0

- 审计日期：2026-11-29
- 仓库：`D:\Code\principles`
- 基线分支：`main`
- 基线 HEAD：`e30202366f53df60ccaf7589f7988cf445a52fba`
- 审计性质：只读架构审计；除本报告外不修改源码、配置、依赖、SPEC、Git 引用或生产/实验 Workspace。
- 结论状态：**FINAL — LIMITED_POC**

---

## 1. Executive Summary

PD 当前 MCP 架构在业务边界上是健康的：只有一个生产 MCP Server 实现，Core 不依赖 MCP SDK，宿主差异主要被限制在 launcher、binding、hook envelope 和少量 receipt fallback 中。这个结构符合 “PD Core Stability First”。

但当前实现并不是“已经支持 2026 新 MCP”。准确事实是：

1. `packages/pd-mcp-server` 精确使用 `@modelcontextprotocol/server@2.4.0`，包版本为 `0.5.2`。
2. 生产入口仍使用 legacy `new StdioServerTransport()` + `server.connect(...)` 模式，因此按 TypeScript SDK v2 迁移文档，它当前只服务 2025-era legacy clients。
3. SDK 2.4.0 已包含 Skills extension server/client 支持，但 PD 没有实现 `skills/list`、`skills/get`、`resources/read` skill 资源或 digest manifest。
4. 三个宿主都没有被验证为能在运行时消费 Skills over MCP。尤其不能把“宿主支持普通 MCP”或“OpenAI plugin portal 可扫描导入 skill”推断为“Codex runtime 支持 MCP-served skills”。
5. PD 已经有成熟、受测试约束的本地 skill 分发机制：`packages/pd-skills` 单一源、host/language renderer、`skill-catalog.json`、跨宿主 parity test、installer payload copy。Skills over MCP 若引入，应该连接这套现有机制，而不是创建新 Provider/Registry/service。

最终判断：**不建议现在生产性 ADOPT；建议 LIMITED_POC。** POC 应严格限制为两个技术验证：

- POC A：dual-era stdio serving readiness（验证 `serveStdio` 是否可同时服务 legacy 与 2026-07-28 modern clients，不改变业务行为）。
- POC B：单 skill wire-level Skills extension spike（用现有 rendered `pd-pain-signal` artifact 验证 SDK wire surface、manifest、SHA-256、resources/read）。

这不是下一阶段开发授权，只是架构建议。

---

## 2. Current Architecture Overview

### 2.1 实际架构图（当前 HEAD，非计划架构）

```text
OpenClaw plugin manifest
  skills: templates/langs/zh/skills
  mcpServers.pd-recall: node ./mcp/launcher.cjs (stdio)
  in-process hooks -> createOpenClawHostRuntime -> createProductionHostRuntime

Codex plugin payload plugins/principles-disciple
  .codex-plugin/plugin.json -> ./skills/ + .mcp.json
  hooks/hooks.json -> hooks/pd-hook.cjs -> packages/codex-adapter runtime
  .mcp.json -> node ./mcp/launcher.cjs (stdio)

WorkBuddy plugin payload packages/workbuddy-adapter/plugin
  .codebuddy-plugin/plugin.json
  hooks/hooks.json -> scripts/wrapper.cjs -> workbuddy adapter
  .mcp.json -> node ${CODEBUDDY_PLUGIN_ROOT}/mcp/launcher.cjs (stdio)

launcher.cjs (three byte-identical payload copies)
  validates host marker + pd.mcp-binding.v1 + canonical runtime/server entry
  refuses foreign workspace, version mismatch, experiment escape
  injects PD_MCP_WORKSPACE_DIR and PD_MCP_HOST
  imports canonical pd-mcp-server in-process

@principles/pd-mcp-server 0.5.2
  stdio only, no daemon, one host-owned process per host integration
  pd_recall_principle_pains (always when server starts)
  pd_submit_pain (production opt-in for known host marker)
  -> @principles/core/runtime/pain-recall-capability
  -> submit assembly -> @principles/core/runtime/pain-submit-capability
  -> PainToPrincipleService / durable pending diagnostician task

PD Core
  MCP-SDK-free by architecture guard
  owns pain/principle/evidence/internalization truth
  does not own MCP transport details

Shared host-runtime
  owns common prompt activation, before/after tool orchestration,
  pain evidence, governance observation, adaptive selection, telemetry seams

RuleCode / Examiner / Owner Approval
  not directly invoked by MCP tool execution
  downstream pipeline remains governed by existing runtime/Owner surfaces
```

### 2.2 关键模块职责

| 模块 | 实际路径 | 核心职责 | 上游 | 下游 | 宿主专有 | 重复实现判断 |
|---|---|---|---|---|---|---|
| MCP server | `packages/pd-mcp-server/src/server.ts`, `index.ts` | tool registration, validation, deadline/admission/budget, stdio startup | launcher env/binding | Core capabilities | 否 | 唯一生产实现 |
| workspace binding | `packages/pd-mcp-server/src/workspace.ts` | fail-closed workspace/host env validation | `PD_MCP_WORKSPACE_DIR`, `PD_MCP_HOST` | server startup | 否 | 无 |
| launcher | three `mcp/launcher.cjs` copies | binding validation, canonical entry, experiment containment | host manifest | server entry in-process | payload copies | 字节相同，受 guard 约束，受控复制 |
| Core recall/submit capabilities | `packages/principles-core/src/runtime/pain-recall-capability.ts`, `pain-submit-capability.ts` | business truth and governance semantics | MCP adapter | state/evidence stores | 否 | 无第二套 MCP 查询 |
| shared host runtime | `packages/host-runtime/src/index.ts` 等 | host-neutral orchestration | host adapters | Core/runtime services | 否 | 已显著减少三宿主重复 |
| OpenClaw adapter | `packages/openclaw-plugin/src/index.ts`, `host-runtime/openclaw-host-runtime.ts` | in-process hook adaptation, service registration, slash commands | OpenClaw API | shared runtime | 是 | 必要 host boundary |
| Codex adapter | `packages/codex-adapter/src/pd-hook.ts` | stdin/stdout hook process adaptation | Codex hook JSON | shared runtime | 是 | 必要 host boundary，存在部分脚手架重复 |
| WorkBuddy adapter | `packages/workbuddy-adapter` + plugin scripts | CodeBuddy-format hook subprocess adaptation | WorkBuddy hooks | shared runtime | 是 | 必要 host boundary，存在部分脚手架重复 |
| Skills source/rendering | `packages/pd-skills` | single source + renderer + drift check | canonical markdown | host payload skill trees | 否 | 跨宿主重复已由 renderer 管控 |
| CLI/operator surface | `packages/pd-cli` | operator control/probe/health/service host | operator/scripts | runtime stores/workers | 否 | 不是 MCP 客户端重复 |

---

## 3. Current MCP Implementation Inventory

### 3.1 Server/client inventory

| 项 | 状态 | 证据与说明 |
|---|---|---|
| Production MCP server | 已实现 | `packages/pd-mcp-server` 是唯一生产 server。`server.ts` 中唯一 production `new McpServer`。 |
| Transport | 已实现但 legacy-only | 生产为 stdio-only；无 HTTP/SSE production wiring。`index.ts` 使用 `StdioServerTransport` + `connect`。 |
| MCP client in Console/governance pipeline | 尚未实现 | 未发现 production Console 或 pipeline MCP client。 |
| Test/CI clients | 已实现 | SDK `Client`/`InMemoryTransport`/`StdioClientTransport` 用于 contract/process/CI tests；`scripts/ci/verify-installed-mcp-server.mjs` 验证 installed runtime。 |
| `pd mcp probe` | 已实现 | `packages/pd-cli/src/commands/mcp-probe.ts` 手写 newline-delimited JSON-RPC legacy initialize→initialized→tools/list probe。 |
| MCP prompts/resources | 尚未实现 | production source 无 `registerPrompt`/`registerResource`。 |
| Skills over MCP methods | 尚未实现 | 无 `skills/list`、`skills/get`、`resources/directory/read`、skill manifest。 |
| Parallel legacy production MCP server | 未发现 | 三份 launcher 是 byte-identical payload shim，不是三套 server。 |

### 3.2 Tools

| Tool | 状态 | 边界 |
|---|---|---|
| `pd_recall_principle_pains` | 已实现 | strict input schema：`principleId` required length 1–200；`limit` integer 1–10 default 3；`additionalProperties:false`；`readOnlyHint:true`。 |
| `pd_submit_pain` | 已实现，生产入口对三个已知 host opt-in | strict schema；required `reason`/`anchorType`/`anchorRef`；optional `painType`/`targetTurnId`/strict `hostSession`。无环境变量开关；`enableSubmitTool` 只能由代码显式开启且必须注入真实 capability。 |

### 3.3 Startup/shutdown and safety behavior

已实现：

- startup workspace binding fail-closed，无 `cwd`/`HOME` fallback；
- stdout 仅承载 MCP protocol，诊断走 sanitized stderr/JSONL；
- 10s deadline、admission/orphan limiter、32 KiB response budget；
- shutdown 时停止接受新调用，已接受调用 bounded drain；
- submit timeout 不轻易声明“未写入”，而是 receipt + bounded reconciliation；
- server package/version exact pin：`@modelcontextprotocol/server@2.4.0`，`SERVER_VERSION=0.5.2`。

### 3.4 Version negotiation reality

本地 installed SDK evidence（`node_modules/@modelcontextprotocol/...`，当前 checkout 中存在）显示：

- `LATEST_PROTOCOL_VERSION = 2025-11-25`；
- legacy supported list includes `2025-11-25`, `2025-06-18`, `2025-03-26`, `2024-11-05`, `2024-10-07`；
- initialize handler在 legacy family 内 echo supported requested version，否则 counter-offer first supported legacy entry（当前通常为 `2025-11-25`）。

重要限制：这**不等于**当前 PD 已服务 `2026-07-28` stateless core protocol。SDK v2 官方迁移文档要求 modern serving 使用 `serveStdio(...)` 或 `createMcpHandler(...)`；PD 当前 direct-connect 模式仍是 legacy serving。

---

## 4. Three Host Compatibility Matrix

标记语义：`VERIFIED` = 当前仓库源码/测试确认；`DOCUMENTED` = 官方文档确认；`PARTIAL` = 部分实现；`NOT VERIFIED` = 证据不足；`NOT SUPPORTED` = 当前已确认不支持。实时宿主二进制行为未在本次审计中启动验证。

| 能力 | OpenClaw | Codex | WorkBuddy Desktop |
|---|---|---|---|
| 传统 MCP | VERIFIED（repo manifest/launcher/test wiring；真实 host runtime NOT VERIFIED） | VERIFIED（repo payload `.mcp.json`/launcher/test wiring；真实 host runtime NOT VERIFIED） | VERIFIED（repo payload `.mcp.json`/launcher/test wiring；真实 host runtime NOT VERIFIED） |
| Stateless MCP / 2026-07-28 | NOT SUPPORTED in PD today；host support NOT VERIFIED | NOT SUPPORTED in PD today；Codex modern mode documented upstream as disabled/under development, NOT VERIFIED | NOT SUPPORTED in PD today；host support NOT VERIFIED |
| MRTR | NOT SUPPORTED in PD；host NOT VERIFIED | NOT SUPPORTED in PD；host NOT VERIFIED | NOT SUPPORTED in PD；host NOT VERIFIED |
| MCP Tasks | NOT SUPPORTED in PD；host NOT VERIFIED | NOT SUPPORTED in PD；upstream support NOT VERIFIED/open request evidence | NOT SUPPORTED in PD；host NOT VERIFIED |
| MCP Events | PARTIAL/DOCUMENTED upstream opt-in experimental webhook profile only；not full general Events support | NOT VERIFIED | NOT VERIFIED |
| Skills over MCP | NOT VERIFIED / no documented runtime support found | NOT VERIFIED；OpenAI plugin-portal scan/import is not live runtime loading | NOT VERIFIED / no documented runtime support found |
| MCP Apps | DOCUMENTED upstream support | NOT VERIFIED for exact Codex surfaces | DOCUMENTED upstream support |
| 原生 Skills | VERIFIED（manifest points to `templates/langs/zh/skills`；installer language rewrite） | VERIFIED（`.codex-plugin/plugin.json` declares `./skills/`） | PARTIAL/VERIFIED payload contains `plugin/skills`; exact host discovery NOT VERIFIED |
| 原生 Hooks | VERIFIED in-process plugin hooks | VERIFIED declarative subprocess hooks | VERIFIED declarative subprocess hooks, including `PostToolUseFailure` |
| 工具权限控制 | PARTIAL：host/plugin controls + PD strict schema；MCP client auth absent | PARTIAL：host hook matcher + PD strict schema；MCP client auth absent | PARTIAL：host plugin controls + PD strict schema；MCP client auth absent |

### Host integration observations

1. 三个宿主均已接入 shared `createProductionHostRuntime`，核心 prompt/before-tool/after-tool 编排不是三套完全独立实现。
2. OpenClaw 是 in-process plugin，Codex/WorkBuddy 是 subprocess hook envelope；这造成不可避免但不 identical 的 adapter 差异。
3. Codex/WorkBuddy/OpenClaw 均有 host-specific submit receipt fallback，解析 host-generated namespaced MCP tool names。该逻辑分散且依赖宿主命名/规范化细节，属于 P2 风险。
4. Subagent B 还发现若干 host boundary 风险：OpenClaw shared boundary 丢弃 `toolCallId`/`runId` 的隐患、Codex PreToolUse matcher 比 shared governance model 窄、permission mode 未跨 PD 边界传播。这些点未由主代理逐项重验，列为 **NOT VERIFIED follow-up findings**，不作为本次 P0/P1 主结论。

---

## 5. Skills / Prompts / Tools / Hooks Boundary

### 5.1 现有 Skill 分发机制：已实现，不只是静态文件

`packages/pd-skills` 已是单一源与宿主渲染器：

- canonical source：`packages/pd-skills/skills/<skill>/<lang>.md`；
- active skills：`pd-cli-operator`, `pd-control`, `pd-pain-signal`, `pd-review`，均有 zh/en；
- host config：`packages/pd-skills/hosts/{codex,openclaw,workbuddy}.json`；
- renderer只允许 `{{capability ...}}` 与 `{{host.optional.*}}` 两类 token；
- host config 不能声明不同 skill set；未知顶层字段 fail-closed；
- unsupported capability 必须渲染为显式“不支持/替代路径”声明，不能静默省略；
- generated header 明确 artifact 由 `@principles/pd-skills` 生成；
- `--check` 验证 committed artifacts byte-identical 并检测 stale skill dirs；
- `skill-catalog.json` + `cross-host-skill-parity.test.ts` 约束四宿主/语言交付 parity；
- installer 复制 payload，并对 OpenClaw 执行语言选择 rewrite。

已渲染 committed artifacts 共 16 个 `SKILL.md`：OpenClaw zh/en 各4、Codex en 4、WorkBuddy zh 4。

### 5.2 Prompt/Workflow 边界

| 内容 | 当前所有者 | 是否适合远程 Skill |
|---|---|---|
| host-facing stable operating instructions | `pd-skills` rendered artifacts | 条件适合，可作为附加 transport/projection |
| pain registration guidance | `pd-pain-signal` + MCP submit tool description | 可镜像，但本地副本必须保留；两条文本当前存在手工重复风险 |
| `pd-setup` bootstrap | installer/agent-skill payload | 不适合以 MCP 为主通道；它必须先于 PD/MCP 可用 |
| install/repair/control instructions | installer/CLI/local docs | 不适合依赖 MCP；MCP 不可用时仍必须使用 |
| hook behavior/enforcement | host adapters + shared runtime | 不适合成为 Skill；这是 executable boundary |
| activation prompt packing | `host-runtime` dynamic packer | 不适合 Skill；它依赖 per-workspace/per-turn state |
| internalization role prompts | Core runtime prompt builders | 不适合作为 host Skill；包含 schema/provenance/digest 要求 |
| workspace templates | `principles-core/templates` | 不是 SKILL.md artifact，保持本地 workspace authority |

### 5.3 Tools/CLI/slash/hooks 的角色区分

- MCP tools：模型可调用的 governed operations。
- CLI：operator/control plane。
- slash commands：OpenClaw host-native interactive operator commands。
- hooks：宿主生命周期拦截、证据采集和执行 enforcement。
- Skills：告诉模型何时/如何使用上述 surfaces。

这些 surface 在工作流主题上重叠，但信任主体、执行时机和证据语义不同；不应为了减少“看起来重复”而强行合并。

---

## 6. Duplication & Coupling Analysis

### 6.1 已受控的复制

1. 三份 `launcher.cjs` byte-identical，由 `packages/pd-mcp-server/src/__tests__/architecture-guards.test.ts` 明确 guard。原因：每个 host payload 必须自包含。维护成本低，不应抽象成 daemon/shared service。
2. 渲染后的 skill artifacts 多处存在，但都由 `pd-skills` 单一源生成并校验，不是多套独立 truth。
3. host-specific binding writers 存在差异，是因为宿主安装/解析生命周期不同；它们共享 `pd.mcp-binding.v1` 和 launcher validation contract。

### 6.2 真实重复/漂移风险

| 问题 | 位置 | 原因 | 成本 | 是否值得合并 |
|---|---|---|---|---|
| OpenClaw skill-language transform 手工重复 | `packages/create-principles-disciple/src/skill-language.ts` 与 `packages/pd-console/src/server/routes/update.ts` | installer 与 console update 都需要 rewrite | 中；容易漂移 | 值得把纯 transform 收敛到现有共享边界；不需要新 service |
| pain-submit 行为说明跨 channel 手工重复 | `pd-pain-signal` skill source vs `SUBMIT_TOOL_DESCRIPTION` | 面向 agent 的长文指导与 tool description 格式不同 | 中高；涉及 Owner consent/evidence integrity | 先用 invariant/contract tests；不要强行合并全部 prose |
| Codex/WorkBuddy hook subprocess scaffolding 部分平行 | adapters/plugin wrappers | host envelope/trust substrate 不同 | 中 | 仅提取已被测试证明相同的纯机械部分 |
| receipt fallback 分散 | three host-specific modules | host tool naming/envelope 不同 | 中 | 不合并 host envelope parsing；可 centralize constants/contract tests |
| `_meta` host context 生产/验证差异 | submit assembly + host tests | host capability 差异 | 中高 | 应建立 host-version capability matrix/health evidence |

### 6.3 MCP 层与 Host Adapter 层职责重叠

目前没有发现 MCP 层直接接管 hook/enforcement 或 Core truth 的严重职责越界。更大风险是反向误解：把 Skills over MCP 当成替代 hooks、installer、host-native invocation 或 activation pipeline 的手段。那是错误边界。

---

## 7. Security & Isolation Assessment

### 7.1 P0 recheck

**未发现当前 HEAD 已证实 P0 隔离回归。**

已有强控制：

- experiment launcher pins `PD_EXPERIMENT_ROOT`, `PD_WORKSPACE_DIR`, OpenClaw workspace/state/config/cache pointers，并验证 child env；
- `experiment-workspace-guard.ts` 在 experiment mode 下要求 workspace inside root、exists、且等于 declared `PD_WORKSPACE_DIR`；
- hook/command/PathResolver 与当前三个 OpenClaw registered services 均有 guard；
- MCP launcher 验证 canonical entry、host marker、foreign workspace、experiment containment、OpenClaw declared workspace equality；
- Service Host identity strips `PD_EXPERIMENT_ROOT`、用 OS/trusted home，不从 `HOME`/`USERPROFILE` 派生 install identity；
- worker child env 是 allowlist-build，不继承 pointer env，并 pin trusted identity roots。

但这并不意味着隔离是全局 invariant：Core storage 和 manual worker paths 仍未在 storage layer 实施 experiment containment。

### 7.2 P0 / P1 / P2 findings

#### P0

无已证实 P0。

#### P1

1. **P1-SEC-1：`pd_submit_pain` 没有 server-side Owner authorization proof。** Tool description 要求先解释锚点并取得 Owner 明确同意，但 schema 中没有可验证 approval artifact；provenance 本质上是 agent-reported。下游 Owner approval 仍是硬门，因此不能直接激活 principle，但可污染 Pain/diagnostic queue/governance evidence。
2. **P1-SEC-2：trusted `_meta` provenance 依赖外部宿主保证。** OpenClaw `pd.host-context.v1` 在至少一类 tested installed runtime 上 producer 不完整；若宿主不能防止模型控制 `_meta`，session/turn binding 可伪造。
3. **P1-SEC-3：experiment/workspace isolation 不是 storage-layer invariant。** `RuntimeStateManager`/`SqliteConnection` 接受 caller-supplied workspace；worker ownership 检查不是 workspace-location proof。官方 experiment path 已防护，但 manual/malformed manifest path 仍缺少 defense-in-depth。
4. **P1-SEC-4：RuleCode enforcement 多处 fail-open。** non-evaluable tool kind、pathless/no-target、deadline、missing state DB、adapter exception 等路径倾向 allow/no opinion。若被理解为 security gate，则语义不符。
5. **P1-ARCH-1：当前 PD production wiring 是 legacy MCP serving，而不是 modern stateless serving。** 这不是安全漏洞，但会造成未来兼容性误判。
6. **P1-ARCH-2：Skills over MCP 所需 integrity metadata 尚不存在。** 当前 artifact 无 per-file SHA-256/size/URI manifest；本地 trusted install 不需要它，但 remote transport 需要。

#### P2

1. protocol negotiation probe 只 hardcode `2025-03-26`，不能证明所有 supported versions 或 unsupported/future counter-offer。
2. submit durability 与 observability writes 跨 state.db/event JSONL/evolution JSONL/trajectory.db，非原子。
3. host tool-name namespace parsing 分散，依赖宿主命名细节。
4. strict version equality 会在升级中间态造成 fail-closed MCP unavailability；这是有意完整性控制，但需 operator-visible rollback/repair story。
5. `node` resolution 依赖 host PATH；GUI host environment 未验证。
6. installed skill/payload content 缺少 continuous runtime digest verification；same-user post-install modification 不会仅因 version pin 被检测。
7. WorkBuddy `PostToolUseFailure` comment drift：manifest 已注册，但 adapter comment 仍有旧表述。

### 7.3 特别 P0 复核结论表

| 历史问题 | 当前结论 |
|---|---|
| `PD_WORKSPACE_DIR` env inheritance | 主 OpenClaw experiment path 已修复；全局仍 partial |
| 插件环境变量优先级 | experiment 下已由 guard 转为 fail-closed；production explicit-source priority 是有意设计 |
| OpenClaw Profile workspace bypass | partial：launcher/guard覆盖主要路径，但 launch-time/schema-specific，运行时未知 profile form 未完全证明 |
| `assertExperimentWorkspaceIsolation()` coverage | partial：OpenClaw resolvers/services覆盖良好；Core storage、manual worker、Codex/WorkBuddy worker不覆盖 |
| 服务 `start()` isolation checks | 当前三个 OpenClaw registered services 已覆盖 |
| experiment lease进入 production DB | partial：Service Host自动路径强防护；manual worker + malformed/copied manifest 仍缺独立 containment check |
| AutoConsumer 在错误 Workspace 启动 | 旧 in-process AutoConsumer 已删除；replacement Service Host worker 模型为 partial 防护 |

---

## 8. Modern MCP Capability Assessment

| 能力 | 官方状态 | PD现状 | 复用价值 | 主要风险 | 建议 |
|---|---|---|---|---|---|
| Stateless MCP / 2026-07-28 | stable core revision | SDK v2.4.0 已具备基础，但 PD direct-connect wiring legacy-only | 高；业务 handler 已基本 stateless | host migration uncertain；observability/probe需适配 | 做 POC A |
| MRTR | stable in `2026-07-28` | 未实现；host support未验证 | 中等；未来可结构化 input_required | 不能证明 Owner consent；requestState需完整性保护 | watchlist，不实现 |
| MCP Tasks | SEP Final, extension Beta | 未实现；SDK server-side support不完整/预发布 | 低到中；可投影既有 task state | 第二任务真相、轮询/取消/retention状态 | defer |
| MCP Events | SEP Final, extension Beta | 未实现；TS实现仍 draft；OpenClaw仅 partial webhook profile | 低 | subscription/cursor/replay/signing/webhook运维 | defer |
| Skills over MCP | SEP Final, extension Beta；SDK server/client 2.4.0 支持 | 未实现；PD已有本地 skill renderer | 高，长期最有潜力 | 三宿主 runtime support未验证；digest不是信任锚；prompt injection | 做 POC B，生产采用等待宿主证据 |
| MCP Apps | stable extension | 未实现；OpenClaw/WorkBuddy documented support | 中；仅 UX projection | HTML/CSP/postMessage/tool visibility/Console重叠 | 独立产品SPEC再评估 |
| Agent Identity | draft/roadmap，不稳定 | 未实现 | 低，当前本地stdio MVP不适用 | speculative abstraction | reject for now |
| Delegated/Enterprise Authorization | EMA stable extension；agent-to-agent delegation未标准化 | 未实现 | 低，当前非remote multi-user服务 | enterprise IdP/OAuth复杂性、治理错位 | reject for now |

关键澄清：

- **Digest ≠ trust anchor。** Skills spec 中 SHA-256 只证明 listing 与 bytes一致；server同时提供两者，不能证明内容来源可信，也不能消除 prompt injection。
- **Skill identity = host-assigned server identity + skill URI。** 不能只凭 URI 或 server self-reported name。
- **Approval must be content-bound。** 文件集合或 digest 改变必须撤销旧 approval。
- **MCP-served `allowed-tools` 不得自动生效。** 它需要显式 user approval。

---

## 9. Skills over MCP Integration Options

### 方案 A：不引入 Skills over MCP

- 代码改动量：0
- 新增依赖：0
- 运行时复杂度：0
- 安全风险：不新增
- 三宿主兼容性：保持现状
- 后续维护成本：继续依赖本地 renderer/installer；已有 parity 控制，成本可控
- 回滚难度：无
- 损失：无法利用未来 runtime skill distribution；但当前无功能损失，因为宿主支持未验证且本地 skills 已工作

### 方案 B：在现有 MCP Server 上增加独立、可选的 Skills Provider

- 代码改动量：中；集中于 `pd-mcp-server`、build-time manifest generation、launcher/binding or packaging trusted skill root、tests
- 新增依赖：基本无；SDK 2.4.0 已含 server/client Skills extension
- 运行时复杂度：低到中；仍是同一 host-owned stdio process，无 daemon
- 安全风险：中；新增 remote instruction content、digest/approval/cache语义、prompt injection surface
- 三宿主兼容性：当前差；host runtime support未验证，必须保留本地 skills fallback
- 后续维护成本：若宿主不支持，反而增加第二通道维护；若未来宿主支持，可降低重复分发
- 回滚难度：低到中； additive capability可关闭/不声明，但 installed hosts cache/approval语义需考虑
- 架构匹配：**最好**，前提是作为 optional projection，而非新 authority

### 方案 C：独立建立 PD Skills Server

- 代码改动量：高
- 新增依赖：中到高
- 运行时复杂度：高；第二 server lifecycle/binding/version/health/rollback
- 安全风险：高；新进程、新身份、新故障域
- 三宿主兼容性：更差；宿主需要注册第二 server
- 后续维护成本：高
- 回滚难度：中到高
- 架构匹配：差，违反最小变化与 P7；不推荐

### 最小接入方案（若 POC 成功且未来宿主支持得到验证）

推荐方案 B 的受限形态：

1. `pd-skills` 继续是唯一内容 authority。
2. build/render time从 rendered artifacts 生成 catalog manifest：URI、byte size、SHA-256、normalized frontmatter、lifecycle/version metadata。
3. 不新建 Provider/Registry/service/daemon/database表。
4. 现有 `pd-mcp-server` 增加 additive Skills extension surface。
5. skill bytes要么随 MCP server runtime component 原子打包，要么由 launcher/binding 指向 canonical validated plugin skill root；禁止 cwd/model input/HOME fallback。
6. local installed skills 保持 primary；MCP 只是 additional read/verification channel。
7. `pd-setup`、install/repair、hooks/enforcement、dynamic activation prompts 永不迁移到 Skills over MCP。
8. 宿主不支持时优雅降级：不声明 extension或声明但 host忽略；本地 plugin skills照常可用，MCP recall/submit tools不受影响。

### 十问回答

A. 适合成为 Skill 的内容：稳定、host-facing、渲染后的操作说明，优先 `pd-pain-signal`；谨慎评估 `pd-control`/`pd-cli-operator`/`pd-review`。  
B. 不应成为 Skill：hooks/enforcement、install/repair bootstrap、dynamic activation prompts、internalization role prompts、Owner approval authority、RuleCode。  
C. 可复用现有文档/Prompt/Workflow：可复用 rendered artifact与catalog，不可直接复用 raw template。  
D. 是否需要新的 MCP Server：不需要。  
E. 是否需要独立 Skill Registry：不需要；已有 `skill-catalog.json`。  
F. 是否可复用现有 MCP Server：可以，作为 optional additive extension。  
G. 是否需要修改 PD Core：静态 skill serving 不需要。  
H. 是否需要修改三个 Host Adapter：POC 不需要；生产 rollout 可能需要 host capability detection/health surfacing，但不应重写 adapters。  
I. 旧版 MCP 兼容：保持现有 initialize/tools paths；POC A验证 dual-era `serveStdio`。  
J. 宿主不支持时降级：本地 plugin skills 保持 primary，MCP tools不受影响，不改变 install/repair路径。

---

## 10. Cost & Benefit Analysis

### 现在生产性引入的收益

- 理论收益：统一远程 skill distribution、减少 payload copies、版本/完整性元数据标准化。
- 实际收益：**低且未证实**。当前三宿主 runtime support均未验证；PD本地分发已经解决“多套 skill truth”问题。

### 现在生产性引入的成本

- 新 wire surface、manifest、digest、cache/approval/revocation语义；
- 宿主不支持时仍需维护本地分发，形成第二通道；
- prompt injection/permission isolation/approval boundary；
- packaging/trusted root/launcher/binding变更；
- compatibility testing与health/probe升级。

### 不引入一年的实际损失

1. 无当前功能损失：legacy MCP仍被当前宿主使用，普通 tools 不受 extensions absence影响。
2. 有未来兼容性风险：若宿主默认切换到 2026-07-28 modern MCP，PD legacy-only serving会变成 blocker。此风险可通过 POC A低成本降低。
3. 有 opportunity cost：若 Skills runtime support普及，PD可能晚于生态采用；但这不是现有能力退化。
4. Tasks/Events/Agent Identity/EMA 对当前本地 Owner-governed MVP没有实质损失。

---

## 11. Recommended Target Architecture

目标不是“现代化重写”，而是保持现有边界并做两处窄准备：

```text
packages/pd-skills (content authority)
  -> rendered host artifacts (primary local invocation path)
  -> optional build-time skill catalog manifest (future)

packages/pd-mcp-server
  -> current tools remain unchanged
  -> optional dual-era stdio transport serving (after POC A)
  -> optional additive Skills extension projection (after POC B + host evidence)

PD Core
  -> unchanged; remains MCP-SDK-free

Host adapters/hooks
  -> unchanged for POC
  -> future only add capability detection/health reporting, not duplicate skill logic
```

必须保持不变：

- Core MCP-SDK-free architecture guard；
- capability-based business data flow；
- fail-closed workspace binding；
- stdio stdout protocol discipline；
- Owner approval as hard governance gate；
- local bootstrap/install/repair路径；
- `pd-skills` single-source authority；
- no parallel task/event/approval authority。

---

## 12. Migration & Rollback Considerations

1. 不强制升级整个 PD MCP依赖；当前 exact pin `2.4.0` 已足够做 POC。
2. POC A必须验证 legacy initialize + tools/list/call 与 modern server/discover + tools/list/call 双路径。
3. `pd mcp probe` 当前 legacy-only；服务器POC成功前不要先改 probe，避免把诊断工具与服务器变更耦合失败。
4. Skills POC不得触碰 installer production behavior；先 wire-level harness only。
5. 若未来生产启用 Skills extension，回滚应只是停止声明/关闭 optional provider；本地 skill artifacts仍然可用。
6. strict server version equality造成升级中间态 MCP fail-closed是有意行为；需要继续使用 health/repair 清晰呈现，而不是放松完整性检查。
7. 不应为回滚新增 feature flag，除非 POC证明独立 runtime disablement 有真实风险控制价值。

---

## 13. Risks and Open Questions

### NOT VERIFIED

1. 三个宿主真实二进制在当前安装版本下的 MCP protocol version、`_meta`注入保护、stderr/process restart、tool namespacing行为。
2. OpenClaw/Codex/WorkBuddy是否或何时支持 runtime Skills over MCP。
3. Codex各surface对 MCP Apps 的实际渲染能力。
4. OpenClaw Events experimental webhook profile与最终SEP-3415完整一致性。
5. v1-family host interop matrix “4/4” claim的实际测试实现/结果未定位。
6. `@modelcontextprotocol/server@2.4.0` tarball export packaging issue是否影响 PD bundled artifact。
7. Codex installer完整 transaction/rollback choreography未在本次审计中完全重审。
8. host adapter风险（OpenClaw `toolCallId`/`runId`、Codex matcher覆盖、permission mode传播）需要后续独立验证。
9. installed skill/payload continuous runtime integrity未验证。
10. 实时 concurrent MCP + worker + console SQLite contention未测试。

### Over-design checks

本报告不建议新增：独立 Skills Server、Provider/Registry service、daemon、数据库表、MCP Tasks/Events子系统、agent identity provider、enterprise OAuth层、Apps UI rewrite或对三个 adapters的大重构。

### 子代理交叉检查修正

1. 子代理 C 的叙述中偶尔使用 `pd_recall` 作为简称；主代理按当前源码统一修正为 exact tool name `pd_recall_principle_pains`。
2. 子代理 E 报告称 checkout 中无法检查 `node_modules`；主代理随后直接读取了 `node_modules/@modelcontextprotocol/*` 与 `package-lock.json`，确认 SDK `2.4.0` 存在于当前工作区。涉及本地 SDK evidence 的结论以主代理直验为准。
3. 子代理 B 报告在传输中被截断；其可验证主结论（三宿主共享 runtime、宿主 envelope 差异、receipt/fallback 分散、真实宿主行为未验证）已吸收。`toolCallId`/`runId`、Codex matcher 宽度、permission-mode 传播这三项未由主代理逐项复核，保持 NOT VERIFIED，不作为本次 P0/P1 主结论。

---

## 14. Final Architecture Decision

### 十个最终问题

1. **PD 当前 MCP 架构是否已经足够稳定？** 对传统 stdio MCP业务边界而言基本稳定；但不能称为 modern MCP ready。
2. **当前最大架构复杂度来自哪里？** 三宿主 envelope/capability差异、host-specific receipt/binding/fallback，以及 shared runtime边界的证据/身份语义；不是 MCP server数量。
3. **三个宿主是否存在重复实现？** 存在局部重复，但大量host-neutral逻辑已在 shared runtime；skill内容重复已由 renderer治理。剩余重复不应通过新协议盲目消除。
4. **Skills over MCP 能否降低这些重复？** 现在不能证实。它可能减少未来的分发 copies，但不能消除 host hooks/adapters/local bootstrap，也不能替代 renderer。
5. **引入它是否会增加新的架构耦合？** 会。会增加 packaging/manifest/host capability/cache/approval/revocation耦合；若宿主不支持还会形成第二分发通道。
6. **是否值得现在引入？** 不值得生产性引入；值得小规模POC。
7. **最小可行接入点在哪里？** 现有 `pd-mcp-server` 的 additive optional Skills extension + build-time manifest from `pd-skills` rendered artifacts；先行 `serveStdio` dual-era POC。
8. **哪些现有模块必须保持不变？** Core、capability boundary、workspace binding、Owner approval、hooks/enforcement、installer/bootstrap、`pd-skills` authority、shared host-runtime主路径。
9. **哪些问题应该先于 MCP 升级解决？** host capability evidence、`_meta`/Owner-consent trust boundary、worker/storage experiment containment defense-in-depth、protocol negotiation matrix、host fallback parsing contract tests。
10. **如果未来一年不引入新版 MCP，会有什么实际损失？** 当前功能无损失；主要风险是未来宿主默认切换modern protocol时的兼容性滞后，以及潜在的生态分发机会成本。

## FINAL DECISION: **LIMITED_POC**

理由：

- **不 ADOPT**：宿主 runtime Skills support未验证；本地分发机制已经工作；生产采用会增加第二通道而无不重复收益。
- **不 DEFER 到完全不做**：stateless serving是低成本、高价值的兼容性准备；Skills extension与 `pd-skills`/`pd-mcp-server`有真实架构契合。
- **不 REJECT**：Skills over MCP是最有潜力降低长期跨宿主分发成本的新 MCP能力，且SDK 2.4.0已提供基础支持。

POC边界：

1. POC A only：dual-era `serveStdio` readiness，不改业务语义。
2. POC B only：wire-level single-skill catalog/manifest/digest验证，不接 installer，不改 host defaults。
3. POC不得创建生产 server、不得改变宿主配置、不得把本地 skill delivery替换为 MCP。
4. 只有在至少一个目标宿主被真实验证支持 runtime Skills over MCP，并且 Owner明确要求进一步产品化后，才应进入正式 SPEC。

---

## 15. Appendix：源码证据索引

### MCP/server/launcher

- `packages/pd-mcp-server/src/server.ts` — tool schemas/registration, submit gate, deadline/admission/budget。
- `packages/pd-mcp-server/src/index.ts` — stdio startup, fail-closed binding, production submit opt-in, stdout discipline。
- `packages/pd-mcp-server/src/workspace.ts` — `PD_MCP_WORKSPACE_DIR`/`PD_MCP_HOST` validation, no cwd/HOME fallback。
- `packages/pd-mcp-server/src/version.ts` — `SERVER_VERSION=0.5.2`, `MCP_SDK_PIN=@modelcontextprotocol/server@2.4.0`。
- `packages/pd-mcp-server/package.json` — exact server/client SDK `2.4.0`, zod `4.6.7`。
- `packages/pd-mcp-server/src/__tests__/architecture-guards.test.ts` — Core SDK-free, launcher byte parity, registration guards。
- `plugins/principles-disciple/mcp/launcher.cjs`; `packages/openclaw-plugin/mcp/launcher.cjs`; `packages/workbuddy-adapter/plugin/mcp/launcher.cjs` — byte-identical launcher copies。
- `packages/install-layout/src/mcp-binding-contract.ts` — shared binding contract/canon path authority。
- `scripts/ci/verify-installed-mcp-server.mjs` — installed-runtime real stdio verification。
- `packages/pd-cli/src/commands/mcp-probe.ts` — legacy operator probe。
- `packages/pd-cli/src/commands/health-mcp.ts` — read-only health surface。

### Core/submit/runtime

- `packages/principles-core/src/runtime/pain-recall-capability.ts` — recall capability boundary。
- `packages/principles-core/src/runtime/pain-submit-capability.ts` — submit capability/receipt/task identity/reconciliation。
- `packages/principles-core/src/runtime/host-submission-context.ts` — host session/meta normalization。
- `packages/host-runtime/src/index.ts` — shared runtime orchestration。
- `packages/host-runtime/src/internalization-consumer-cycle.ts` — durable task/lease consumer evidence。
- `packages/host-runtime/src/production-rulehost-gate.ts` — RuleCode fail-open behavior。
- `packages/host-runtime/src/rule-implementation-runtime.ts` — child/vm execution bounds。
- `packages/principles-core/src/runtime/store/runtime-state-manager.ts`, `sqlite-connection.ts` — workspace-directed storage opens。

### Hosts

- `packages/openclaw-plugin/openclaw.plugin.json` — native skills + `pd-recall` stdio registration。
- `packages/openclaw-plugin/src/index.ts` — hook registrations, services, slash commands, shared runtime dispatch。
- `packages/openclaw-plugin/src/host-runtime/openclaw-host-runtime.ts` — production runtime creation/event mapping。
- `packages/openclaw-plugin/src/core/mcp-binding.ts` — OpenClaw binding writer/invalidate/atomic write/experiment checks。
- `plugins/principles-disciple/.codex-plugin/plugin.json`, `.mcp.json`, `hooks/hooks.json`, `runtime-version.json` — Codex payload wiring/pins。
- `packages/codex-adapter/src/pd-hook.ts` — Codex stdin/stdout hook adapter。
- `packages/workbuddy-adapter/plugin/.mcp.json`, `.codebuddy-plugin/plugin.json`, `hooks/hooks.json` — WorkBuddy payload wiring。
- `packages/workbuddy-adapter/src/host-adapter.ts` — WorkBuddy adapter/prose drift evidence。
- `packages/create-principles-disciple/src/installers/openclaw-host-installer.ts`, `workbuddy-host-installer.ts` — installer host writes/bindings。

### Skills/prompts/workflows

- `packages/pd-skills/src/index.ts` — single-source renderer, fail-closed capability substitution, drift check。
- `packages/pd-skills/skills/*/{zh,en}.md` — four canonical skills in two languages。
- `packages/pd-skills/hosts/{codex,openclaw,workbuddy}.json` — destinations/frontmatter/capability substitutions。
- `packages/create-principles-disciple/skill-catalog.json` — lifecycle/parity authority。
- `packages/create-principles-disciple/tests/cross-host-skill-parity.test.ts` — catalog-derived cross-host parity。
- `packages/create-principles-disciple/src/skill-language.ts` and `packages/pd-console/src/server/routes/update.ts` — duplicated OpenClaw language transform。
- `packages/create-principles-disciple/agent-skill/pd-setup/SKILL.md` — bootstrap skill outside catalog。
- `packages/principles-core/src/runtime/**/*prompt-builder.ts` — internalization/diagnosis prompt ownership。

### Security/isolation

- `packages/openclaw-plugin/src/core/experiment-workspace-guard.ts` — experiment containment/declared workspace equality。
- `packages/openclaw-plugin/src/utils/workspace-resolver.ts` — explicit source priority + resolver guard integration。
- `packages/openclaw-plugin/src/core/path-resolver.ts` — PathResolver guard integration。
- `packages/openclaw-plugin/src/service/trajectory-service.ts`, `correction-observer-service.ts`, `core/pd-task-service.ts` — service start guards。
- `scripts/dev/console-experiment.mjs`, `scripts/dev/experiment-workspace-isolation.mjs` — experiment launcher env/profile validation。
- `packages/pd-cli/src/services/service-host/install-identity.ts` — production-only trusted identity resolution。
- `packages/pd-cli/src/services/service-host/worker-env.ts` — worker env allowlist/pointer stripping/trusted pinning。
- `packages/openclaw-plugin/src/openclaw-worker.ts` — replacement worker path and missing direct experiment containment evidence。

### Official modern MCP sources

- MCP spec `2026-07-28` basic/statelessness, MRTR, subscriptions, streamable HTTP, changelog：`https://modelcontextprotocol.io/specification/2026-07-28/...`
- SEP-2640 Skills Extension：`https://modelcontextprotocol.io/seps/2640-skills-extension`
- Skills beta extension spec：`https://skills.extensions.modelcontextprotocol.io/specification/beta/skills`
- TypeScript SDK server `2.4.0` release notes：`https://github.com/modelcontextprotocol/typescript-sdk/releases/tag/%40modelcontextprotocol%2Fserver%402.4.0`
- TypeScript SDK v2 migration/stdio serving docs：`https://ts.sdk.modelcontextprotocol.io/v2/...`
- SEP-2663 Tasks：`https://modelcontextprotocol.io/seps/2663-tasks-extension`
- SEP-3415 Events：`https://modelcontextprotocol.io/seps/3415-events-extension`
- MCP extension lifecycle/client matrix：`https://modelcontextprotocol.io/extensions/overview`, `https://modelcontextprotocol.io/extensions/client-matrix`
