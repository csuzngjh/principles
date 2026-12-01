# PD POC C — Real-host Modern MCP / Skills Compatibility SPEC v0.1

> 版本：v0.1  
> 日期：2026-12-01  
> 状态：Owner 决策草案；**未授权执行真实宿主验证**  
> Linear：PRI-1327；总控：PRI-1315  
> 前置证据：POC A `21/21 PASS`；POC B `17/17 PASS`

---

## 1. 执行摘要

POC C 要回答的问题不是“SDK 能不能做”——POC A/B 已经证明 SDK 2.4.0 与 PD harness 在隔离 STDIO wire 上可行。POC C 要回答的是：

> **Codex / OpenClaw / WorkBuddy 的真实宿主运行时，能否作为 MCP client 与 PD 提供的 legacy / dual-era / Skills-enabled STDIO server 完成可观测、可复现、无污染的兼容性验证？**

本文件只定义验证方案、证据标准、授权边界和 Owner 决策点。**本任务不执行真实宿主验证，不修改生产源码、宿主配置、installer、插件载荷或用户级目录。**

关键设计结论：

1. **POC C 的成功不等于证明宿主支持。** 即使三个宿主都不支持 Modern 或 Skills over MCP，只要矩阵证据完整、判定口径可信，POC C 仍可作为 `EVIDENCE_COMPLETE` 收尾。
2. 必须把三类能力分开判定：
   - 当前 legacy MCP 工具兼容性；
   - Modern `2026-07-28` 协议兼容性；
   - Skills over MCP wire / runtime 兼容性。
3. `pd mcp probe` 和 `scripts/ci/verify-installed-mcp-server.mjs` 是 direct server probe，不是 real-host evidence。
4. 生产 `main()` 已使用内部 `ObservingStdioTransport`，但它只观察 `initialize` / `tools/list`，且 Modern 没有 legacy initialize 握手，Skills 方法也不在其观察集合内；因此它不足以作为 POC C 的主要 wire evidence。
5. 最小合规观测方案是 **test-only transparent STDIO observation shim**：宿主启动 shim，shim 字节级转发并记录帧，再启动真实 candidate server。它是证据探针，不是第二个 MCP server 或协议实现。
6. 真实宿主验证必须先取得 Owner 对宿主范围、隔离方式、宿主配置变更、模型/人工交互和证据接受标准的明确授权。

---

## 2. 事实基线

### 2.1 已验证事实（Facts）

| 事实 | 当前证据 |
|---|---|
| POC A 已证明 isolated harness 中 dual-era STDIO tools wire 可行 | `docs/architecture/poc/POC_A_DUAL_ERA_STDIO_READINESS_REPORT_v1.1.md` |
| POC B 已证明单 canonical Skill 可通过 SDK Skills Extension 完成 discovery/get/read 与 digest/size/frontmatter 验证 | `docs/reviews/PD_POC_B_SKILLS_OVER_MCP_EXECUTION_REPORT_v1.0.md` |
| 生产 MCP server 当前入口仍通过 `connect()` 使用 stdio direct-connect 形态，不是 `serveStdio()` dual-era serving | `packages/pd-mcp-server/src/index.ts`；POC A 报告 §5 |
| 生产入口内部存在并使用 `ObservingStdioTransport` | `packages/pd-mcp-server/src/index.ts` |
| 该 observer 只观察 `initialize` / `tools/list`；Modern 无 initialize 握手，Skills 方法不在观察集合内 | 同上 |
| 三宿主当前都通过 `pd-recall` stdio launcher 接入 MCP | `plugins/principles-disciple/.mcp.json`、`packages/openclaw-plugin/openclaw.plugin.json`、`packages/workbuddy-adapter/plugin/.mcp.json` |
| 三份 launcher 是 byte-identical payload shim，负责 binding 校验、canonical entry、env 注入和实验 containment | `plugins/principles-disciple/mcp/launcher.cjs` 等 |
| `pd health` 是 read-only 静态诊断，不启动 server | `packages/pd-cli/src/commands/health-mcp.ts` |
| `pd mcp probe` 是 operator direct active probe：它直接 spawn installed server，手写 legacy initialize/tools/list，不代表真实宿主启动或消费 | `packages/pd-cli/src/commands/mcp-probe.ts` |
| installed-runtime CI 验证也是 direct client probe，不代表真实宿主 | `scripts/ci/verify-installed-mcp-server.mjs` |
| 宿主真实 Modern / Skills runtime support 仍未验证 | POC A/B 报告与 Modern MCP architecture assessment |

### 2.2 需要修正的前置表述

总控中“`ObservingStdioTransport` 未导出，PD 侧 initialize/tools_list 观测仍有证据缺口”需要细化：

- 该 transport 类型确实未作为公共 API 导出；
- 但生产 `main()` 当前已经实例化并使用它；
- 真正的 POC C 缺口不是“完全没有 initialize/tools_list 观测”，而是：
  1. Modern 没有 legacy `initialize` 开场；
  2. `tools/list` 观察不记录 Modern per-request `_meta` 中的 protocol/clientCapabilities；
  3. `skills/list`、`skills/get`、`resources/read` 完全不在观察集合内；
  4. 生产 server 日志不能证明是**真实宿主**发出的请求，除非同时有 host-side 与 process/binding 证据。

### 2.3 假设（Assumptions，不得当成事实）

- 任一宿主支持 disposable host home / profile / config root，足以隔离 POC C。
- 任一宿主会自动调用 `server/discover` 或 Skills extension 方法。
- 任一宿主能把 MCP-served skill 展示给模型或用户。
- 不修改宿主配置也能完成 candidate-server compatibility validation。
- 宿主 GUI/CLI 环境中的 `node` resolution 与 terminal 环境一致。

这些都必须通过 Gate 0 或真实执行验证；不可预设。

### 2.4 推断（Inferences）

- OpenClaw 可能是首个候选宿主，因为仓库已有最完整的 `PD_EXPERIMENT_ROOT` / OpenClaw workspace isolation 证据链；这只是执行顺序建议，不是兼容性结论。
- 如果宿主仅支持 legacy tools，不支持 Modern 或 Skills extension，这并不自动构成 PD 产品缺陷，因为本地 rendered skills 仍是当前主分发路径。
- 若宿主支持 legacy 但不支持 Modern，生产迁移可以用 dual-era 降低风险；若宿主连 Skills extension 方法都不发起，则 Skills over MCP 只能保持 optional projection，不能替代本地分发。

---

## 3. 术语与证据等级

### 3.1 Real-host evidence

只有同时满足以下条件，才可称为 real-host evidence：

1. MCP client 行为由真实 Codex / OpenClaw / WorkBuddy 宿主二进制、CLI 或桌面运行时发起；
2. server 进程由该宿主按宿主 MCP 配置启动，而不是测试脚本直接 spawn server；
3. server-side 或 shim-side wire evidence 能关联到本次 host run；
4. host-side evidence（CLI 输出、宿主日志、UI 截图/导出、退出码或宿主诊断）与 server-side evidence 可互相印证；
5. 环境、进程、配置和污染审计证明证据来自隔离实验，不来自生产缓存或手工 direct probe。

### 3.2 证据等级

| 等级 | 名称 | 能证明什么 | 不能证明什么 |
|---|---|---|---|
| L0 | static/config evidence | repo payload、manifest、installer、binding 应该如何连接 | 宿主真实运行时会连接 |
| L1 | direct server probe | installed server bytes 能完成 MCP handshake/tools | 宿主作为 client 能连接 |
| L2 | host-spawned legacy evidence | 真实宿主可启动并使用当前 legacy MCP server | Modern 或 Skills 支持 |
| L3 | host-spawned modern evidence | 真实宿主可按 Modern `2026-07-28` 与 candidate dual-era server 交互 | Skills extension 支持 |
| L4 | host Skills wire evidence | 真实宿主发出并完成 `skills/list/get`/`resources/read` | 宿主产品层一定把 Skill 展示/注入给模型 |
| L5 | host Skills runtime evidence | 宿主 UI/上下文/模型可见或使用 MCP-served Skill | 可替代本地分发或适合生产 rollout |

### 3.3 Compatibility verdict

每个 Host × Capability cell 必须独立给出 verdict：

| Verdict | 含义 |
|---|---|
| `PASS_HOST_WIRE` | real-host wire evidence 达到 L2/L3/L4 对应要求 |
| `PASS_HOST_RUNTIME` | 达到 L5，并有宿主 UI/上下文/行为证据 |
| `NOT_SUPPORTED` | 宿主明确报错、拒绝、官方文档明确不支持，或宿主确认忽略该能力 |
| `INCONCLUSIVE` | 宿主连接但从不发起目标方法、证据不可归因、文档/行为不足以判断 |
| `BLOCKED` | 授权、隔离、拓扑、宿主启动或观测前置条件不足，未执行 |
| `FAIL` | 已执行且违反 MUST，例如协议错误、污染、错误 server、错误 workspace、stdout 非协议帧 |

**禁止**把“宿主没有调用 Skills 方法”写成 `PASS`，也禁止在没有反证时写成 `NOT_SUPPORTED`；默认应为 `INCONCLUSIVE`。

---

## 4. 目标与非目标

### 4.1 目标

POC C 若获授权执行，目标是形成一张 decision-grade matrix：

| Host | Current legacy MCP | Modern protocol | Skills wire | Skills runtime |
|---|---|---|---|---|
| Codex | verdict | verdict | verdict | verdict |
| OpenClaw | verdict | verdict | verdict | verdict |
| WorkBuddy | verdict | verdict | verdict | verdict |

并回答：

1. 哪些宿主可以真实启动并使用当前 legacy PD MCP server；
2. 哪些宿主可以与 candidate dual-era server 完成 Modern `server/discover` / `tools/list`；
3. 哪些宿主会发起并完成 Skills extension wire 方法；
4. 哪些宿主能把 MCP-served Skill 暴露到宿主运行时/用户/模型上下文；
5. 哪些结论仍因宿主行为不可见或授权边界保持 `INCONCLUSIVE` / `BLOCKED`。

### 4.2 非目标

POC C 不做：

- 不修改生产 `packages/pd-mcp-server`、生产 `main()`、Core、Renderer、Skill source、installer、manifest 或插件载荷；
- 不启用生产 modern serving 或生产 Skills Extension；
- 不把本地 rendered skills 替换为 MCP Skills；
- 不测试 `pd_submit_pain` 成功路径，不扩大 Owner consent 或写权限；
- 不调用真实 recall store 或生产 workspace 数据；
- 不进行付费模型调用；默认也不进行任何模型调用；
- 不证明 Host 已经支持生产 rollout；
- 不因为某一个宿主 PASS 就推断其他宿主 PASS。

---

## 5. 宿主基线与已知差异

### 5.1 Codex

当前 repo payload：

- `.codex-plugin/plugin.json` 声明 `skills: "./skills/"` 与 `mcpServers: "./.mcp.json"`；
- `.mcp.json` 中 `pd-recall` 为 `command: "node"`, `args: ["./mcp/launcher.cjs"]`, `cwd: "."`；
- architecture assessment 记录：Codex modern mode upstream 处于 disabled/under development 状态，但必须在执行时重新核实最新官方证据。

POC C Gate 0 必须回答：

1. 是否可用 `CODEX_HOME`、CLI 参数或其他官方机制构造 disposable Codex home/profile；
2. 是否能让该隔离实例读取 POC C candidate MCP config；
3. 是否有 host-side CLI/logs/UI 可证明 MCP server 启动、工具列表或 skill 可见；
4. 不启动模型调用时能否完成足够验证；若不能，哪些单元保持 `INCONCLUSIVE`。

### 5.2 OpenClaw

当前 repo payload：

- `openclaw.plugin.json` 声明 `skills: ["templates/langs/zh/skills"]`；
- `mcpServers.pd-recall` 为 stdio `node ./mcp/launcher.cjs`；
- OpenClaw 是 in-process plugin；已有较多 experiment containment、workspace equality、service guard 证据。

POC C Gate 0 必须回答：

1. `PD_EXPERIMENT_ROOT`、`OPENCLAW_STATE_DIR`、`OPENCLAW_HOME` 或当前官方机制是否足以构造完整隔离实例；
2. OpenClaw CLI/Desktop 是否允许只启动插件/MCP 层而不触发模型调用；
3. 宿主日志或导出的 event 能否归因到本次 run；
4. OpenClaw 是否会自动发起 Modern discovery 或 Skills extension 方法；若不会，是否存在官方用户/开发者 invocation 路径。

### 5.3 WorkBuddy

当前 repo payload：

- `.mcp.json` 中 `pd-recall` 为 stdio，使用 `${CODEBUDDY_PLUGIN_ROOT}/mcp/launcher.cjs`；
- payload 含 `plugin/skills`，但 architecture assessment 记录 exact host discovery 仍未验证；
- GUI host 的 `node` resolution、desktop 环境变量与重启语义未验证。

POC C Gate 0 必须回答：

1. `WORKBUDDY_CONFIG_DIR` 或官方 profile/config root 是否足以隔离实验；
2. `${CODEBUDDY_PLUGIN_ROOT}` 在实验实例中如何展开；
3. Desktop/CLI 是否有可重复启动、停止、日志导出方式；
4. 宿主是否有任何可见的 MCP skills surface；若没有，runtime verdict 只能是 `INCONCLUSIVE` 或 `NOT_SUPPORTED`。

---

## 6. 验证拓扑

### 6.1 Topology A — read-only capability audit（无需宿主启动）

用途：

- 固化 host config、官方文档、版本、启动模型和 isolation seam；
- 决定后续单元是否可执行；
- 产出 `BLOCKED` / `INCONCLUSIVE` 的证据基础。

限制：

- 不得把 Topology A 结果写成 real-host compatibility PASS。

### 6.2 Topology B — host-spawned current legacy server

用途：

- 验证真实宿主能按当前安装/隔离 payload 启动 launcher 与 production-shape legacy server；
- 建立 real-host baseline。

约束：

- 默认只在 disposable host root 中执行；
- 若使用当前生产安装或生产配置，必须单独 Owner 授权并做生产污染审计；
- 若 server 由测试脚本直接 spawn，而不是宿主启动，降级为 L1，不算 Topology B。

### 6.3 Topology C — host-spawned candidate dual-era + Skills server

用途：

- 验证宿主是否能与 candidate dual-era server 进行 Modern wire；
- 验证宿主是否发起/完成 Skills extension wire；
- 评估 MCP-served skill 是否进入 host runtime surface。

Candidate server 必须：

1. 复用 POC A/B harness 思路：`serveStdio()` + `createPdMcpServer()` + SDK `SkillsExtension`；
2. 使用 synthetic workspace、`host:null`、deterministic fake recall；这里 `host:null` 只表示不启用任何 host-specific submit/write capability，不表示否认真实宿主 client 身份；
3. 保持 `pd_submit_pain` 未注册；
4. 使用 `memorySkillFiles()` 与 Renderer 输出，不写生产 workspace；
5. 设置 `PD_MCP_LOG=0`，使用 run 内 env allowlist；
6. 在 HOST-assigned server identity 上使用 run 专属名称（默认建议 `pd-poc-c`，如宿主验证需要复用 `pd-recall`，必须仍在 isolated host config 内并记录原因）。

Candidate server 不是生产 server，不得把其 PASS 写成生产已启用。

### 6.4 Topology D — production-host validation（默认禁止）

只有在 Owner 明确授权、Topology B/C 已有隔离证据、且有完整备份/回滚/污染审计后，才可考虑对生产宿主配置做最终验证。当前默认答案应为 **不授权**；POC C 不要求该拓扑完成。

---

## 7. Test-only STDIO observation shim

### 7.1 为什么需要 shim

生产 server 日志不足以证明 real-host Modern/Skills wire：

- legacy `initialize` 不适用于 Modern；
- 现有 observer 不解析 per-request `_meta`；
- Skills 方法未被观察；
- host 与 server 的关联需要 run-level wire evidence。

### 7.2 Shim 职责

Shim 只允许做四件事：

1. 作为宿主配置中的 command 启动；
2. 按配置启动 candidate server child process；
3. 在 host stdin/stdout 与 server stdin/stdout 之间字节级转发；
4. 对每个 newline-delimited JSON-RPC frame 记录方向、timestamp、byte count、SHA-256、method/id/resultType/error code 等最小 metadata。

Shim 不得：

- 修改、重排、注入或丢弃协议帧；
- 自研 protocol negotiation；
- 代替 SDK client/server 判断 PASS；
- 读取或写入生产 workspace；
- 成为长期服务或第二个生产 MCP server。

### 7.3 证据最小化与脱敏

- 原始 frame 可保存在 run-private artifact 中；
- 持久化报告只保留 method、id、resultType、error code、byte count、digest 和必要 metadata；
- 任何 workspace 路径、用户目录、宿主安装路径、token 形状必须在 durable evidence 中 redact；
- Skill 正文不需要重复入库；用 SHA-256 与 byte length 证明内容。

### 7.4 Shim self-test

在启动任何真实宿主前，必须先用 SDK client 对 shim + candidate server 做 self-test：

- legacy initialize/tools/list；
- modern server/discover/tools/list；
- skills/list/get/resources/read；
- 验证 shim 不改变 frame bytes、不污染 stdout、能正确关闭 child process。

Self-test 只是 harness readiness，不是 real-host evidence。

---

## 8. 最小验证矩阵

### 8.1 Stage C0 — read-only host capability audit

| 单元 | 每个宿主必须记录 | 通过标准 |
|---|---|---|
| C0-01 host installation/version | 宿主可执行文件、版本、CLI/Desktop 形态、官方来源 | 可复算，不猜测 |
| C0-02 config isolation seam | disposable home/profile/config root 是否存在及官方依据 | 不存在则后续 host cell `BLOCKED` |
| C0-03 MCP config override seam | 能否让隔离宿主读取 candidate server config | 不存在则 Topology C `BLOCKED` |
| C0-04 host observability surface | host logs/CLI output/UI export/开发者诊断位置 | 无 surface 时 runtime verdict 预设上限为 `INCONCLUSIVE` |
| C0-05 upstream capability documentation | Modern/Skills/Apps/Events 最新官方支持状态 | 只能作为先验，不代替 runtime verdict |

### 8.2 Stage C1 — current legacy real-host baseline

每个获授权宿主最多执行一次最小 smoke：

1. 在 isolated host root 中准备当前 production-shape payload；
2. 由真实宿主启动 MCP server；
3. 记录 host-side evidence；
4. 记录 server/shim-side initialize/tools/list evidence；
5. 不调用 `pd_submit_pain`；
6. 不调用真实 recall store；recall 如需调用，只能走 synthetic workspace/fake seam。

Cell verdict：

- `PASS_HOST_WIRE`：宿主启动 + legacy initialize/tools/list 双向证据齐全；
- `INCONCLUSIVE`：宿主启动但无足够双向证据；
- `FAIL`：错误 workspace、错误 server、协议污染或生产污染。

### 8.3 Stage C2 — Modern protocol real-host compatibility

前提：

- Topology C candidate server readiness PASS；
- 宿主 config isolation seam 已确认；
- observation shim self-test PASS。

验证：

1. 真实宿主启动 candidate server；
2. 宿主若执行 Modern discovery，shim 必须记录 `server/discover` 或符合规范的 Modern envelope；
3. wire 中必须出现 `2026-07-28` 与 required `_meta`；
4. `tools/list` 必须完成且包含预期 recall tool；
5. 若宿主 fallback 到 legacy initialize，则 Modern cell 不得 PASS，记录为 legacy fallback；
6. 若宿主从不发起 Modern discovery/envelope，则 `INCONCLUSIVE`，除非官方/宿主错误明确证明 `NOT_SUPPORTED`。

### 8.4 Stage C3 — Skills wire real-host compatibility

验证：

1. 真实宿主连接到 Skills-enabled candidate server；
2. 宿主自身发起 `skills/list`；
3. 宿主自身发起 `skills/get`；
4. 宿主自身发起 `resources/read`；
5. shim 记录方法序列、结果 digest/size、错误或无响应；
6. server content 与 POC B 使用的 Renderer artifact digest 一致；
7. 若宿主只连接但从不调用这些方法，cell = `INCONCLUSIVE`；
8. 若宿主明确报错/拒绝/过滤 extension，cell = `NOT_SUPPORTED`；
9. 若测试脚本代替宿主调用这些方法，不得计入 real-host cell，只能作为 harness control。

### 8.5 Stage C4 — Skills runtime surface compatibility

这是更强、也更难的一层。可接受证据包括：

- 宿主 UI/开发者面板明确列出 MCP-served Skill；
- 宿主日志/上下文导出证明 Skill 被注入模型上下文；
- 在一次经授权的最小交互中，宿主行为明确使用了只能通过 MCP-served Skill 获得的 marker/content；
- 宿主官方诊断输出证明 extension negotiation 与 runtime loading 成功。

限制：

- 模型输出只能作为 supporting evidence，不能单独证明 runtime loading；
- 本地 `./skills/` 已存在的同名 Skill 会造成归因歧义；若无法隔离本地产物与 MCP-served 产物，runtime cell 必须是 `INCONCLUSIVE`；
- 默认可用 host-assigned server identity、run-specific config、first-seen ordering 和 wire method 序列做归因。

### 8.6 Stage C5 — negative / isolation / cleanup

| 单元 | 预期 |
|---|---|
| host 启动失败 | 记录宿主错误和 shim/server 未启动事实；不得写成兼容性 FAIL，除非违反 MUST |
| candidate server 启动失败 | fail-closed，宿主侧与 shim 侧均有结构化证据 |
| shim stdout 污染 | 该 run `FAIL` |
| host fallback legacy | Modern cell 不 PASS；记录 fallback evidence |
| host 不发起目标方法 | `INCONCLUSIVE`，不得重试到“看起来成功” |
| 超时 / 宿主崩溃 | 有界终止，回收 child/server 进程树 |
| 生产配置或生产 workspace hash 变化且含 run marker | 停止后续 run，整体不得 PASS/COMPLETE |
| 宿主本地产物与 MCP-served 产物无法区分 | runtime cell `INCONCLUSIVE` |

---

## 9. 隔离与授权模型

### 9.1 授权等级

| 等级 | 内容 | 默认状态 |
|---|---|---|
| A0 | 只读 repo/docs/config 审计 | 本 SPEC 已覆盖，不需要执行授权 |
| A1 | 启动真实宿主但使用既有生产配置 | **不授权** |
| A2 | 启动真实宿主的 isolated instance，并在实验 root 内创建/修改 disposable host config | 需要 Owner 明确授权 |
| A3 | 使用 stdio observation shim 截取 run 内 wire evidence | 需要 Owner 明确授权；仅限测试 |
| A4 | 最小人工 UI 操作或不付费模型交互 | 默认禁止；Owner 可按宿主单独授权 |
| A5 | 修改生产宿主配置或生产安装 | 默认禁止；必须另行书面授权，不属于建议路径 |

### 9.2 隔离要求

任何真实宿主执行前必须满足：

1. run root、host home/profile/config root、workspace、logs、tmp 全部位于单次 run 的隔离目录；
2. 若宿主不支持这种隔离，对应宿主 `BLOCKED`，不得改用生产目录“试一下”；
3. `PD_EXPERIMENT_ROOT` 可用时必须使用；不可用时必须有等价的宿主官方隔离机制；
4. 禁止读取或写入 `~/.pd`、生产宿主配置、生产 workspace、生产插件缓存；
5. 运行前后必须做生产污染审计：宿主配置、binding、插件 payload、`~/.pd/logs/mcp`、生产 workspace marker/hash；
6. hash 不变不等于零写入；发现 run marker 才是强归因污染。

### 9.3 进程与环境

- 每个 host run 必须有 timeout、进程树回收和孤儿检查；
- child env 使用最小 allowlist，剥离 token、`PD_WORKSPACE_DIR`、错误宿主指针、生产 HOME/USERPROFILE；
- `PD_MCP_LOG=0`，除非日志路径明确重定向到 run root；
- stdout 只允许协议帧；诊断走 stderr/shim evidence；
- 每次 run 记录 host binary/version、command、args、cwd、env allowlist、config hash、run id、start/end time。

---

## 10. 安全与信任边界

1. **Digest 是完整性证据，不是信任锚。** SHA-256 只能证明内容未被篡改，不能证明 MCP-served Skill 值得被宿主模型信任。
2. MCP-served Skill 一旦进入宿主上下文，本质上是指令性文本；POC C 只能使用 PD canonical Renderer 输出或明确 synthetic fixture，不得注入任意测试指令。
3. Shim/wire evidence 可能包含宿主 metadata、clientInfo、路径或扩展字段；durable evidence 必须最小化并 redaction，不得因为“只是测试”保留完整敏感 frame。
4. Candidate server、shim、host config command 路径必须位于 run root，禁止 shell 拼接未验证输入，禁止把宿主传入 URI 当文件系统路径。
5. 本地 rendered skills 是当前已交付的信任通道；MCP Skills 即使 PASS，也只是增加 optional projection 的证据，不自动取得同等信任级别。
6. 若宿主把 MCP server identity、skill name 或 description 展示给模型/用户，POC C 必须记录宿主如何做归因；无法归因时 runtime verdict 不得 PASS。

## 11. 反过度归因规则

1. `pd mcp probe` PASS ≠ real-host PASS。
2. installed runtime CI PASS ≠ real-host PASS。
3. host 启动 server ≠ host 支持 Modern。
4. host 完成 legacy tools/list ≠ host 支持 Skills extension。
5. host 调用 `skills/list` ≠ host 把 Skill 注入模型或用户可见上下文。
6. 模型说出 Skill 内容 ≠ Skill 一定来自 MCP；必须排除本地产物和 prompt 泄漏。
7. 官方文档支持 ≠ 当前安装版本支持。
8. 当前安装版本不支持 ≠ 官方平台永远不支持。
9. 一个宿主 PASS ≠ 三宿主 PASS。
10. POC C EVIDENCE_COMPLETE ≠ 生产 rollout 授权。

---

## 12. Gate 与完成标准

### Gate 0 — SPEC/拓扑就绪（本任务范围内可完成）

必须完成：

- 本 SPEC 明确矩阵、授权边界、证据等级、negative、停止条件；
- 当前 repo 的 host config、launcher、probe、observer、POC A/B 结论已核实；
- 明确哪些上游文档/宿主能力需要在执行前重新核实；
- Owner 决策问题清楚到可以逐项批准/拒绝。

### Gate 1 — execution readiness（需后续执行任务）

只有在 Owner 授权后才执行：

- candidate server readiness PASS；
- shim self-test PASS；
- host isolation preflight PASS；
- approval manifest 与 run manifest hash 固定；
- production pollution baseline 完整；
- 每个 host 的启动/停止/日志收集命令可复现。

### Gate 2 — POC C evidence completion

POC C 可以标记 `EVIDENCE_COMPLETE` 当且仅当：

1. 每个获授权 host/cell 都有 `PASS_HOST_WIRE` / `PASS_HOST_RUNTIME` / `NOT_SUPPORTED` / `INCONCLUSIVE` / `BLOCKED` / `FAIL` 之一；
2. 所有 PASS verdict 都满足对应 evidence level；
3. 没有任何 `INCONCLUSIVE` 被写成 PASS；
4. 所有 BLOCKED 都有明确缺失授权/拓扑/证据原因；
5. 污染审计完成，且没有 attributed production pollution；
6. 报告明确区分 current legacy、Modern、Skills wire、Skills runtime 四层结论。

### 最终状态定义

- `EVIDENCE_COMPLETE`：矩阵证据齐备；不代表任何宿主支持；
- `EVIDENCE_COMPLETE_WITH_SUPPORT`：至少一个宿主在目标能力上达到 `PASS_HOST_WIRE` 或 `PASS_HOST_RUNTIME`；
- `BLOCKED`：关键授权/隔离/观测条件缺失；
- `FAIL`：执行违反 MUST 或发生 attributed production pollution；
- `INCONCLUSIVE`：执行完成但关键能力无法判定，且无法补证。

---

## 13. Owner 决策点

建议 Owner 逐项裁决，而不是一次性授权所有真实宿主实验。

### D1 — 是否授权 OpenClaw isolated real-host validation？

建议：**优先授权**。理由：现有 experiment containment 证据最强，最有可能低成本取得可信结果。

### D2 — 是否授权 Codex isolated real-host validation？

建议：**先在 Gate 0 核实 disposable home/profile 与 modern 支持现状，再决定**。若无法隔离或无法观测，保持 `BLOCKED`。

### D3 — 是否授权 WorkBuddy isolated real-host validation？

建议：**同上**。特别需要确认 Desktop/CLI 启动方式、config root 与日志 surface。

### D4 — 是否允许 test-only stdio observation shim？

建议：允许，但限定：

- 只在 isolated run 内；
- 只转发和记录，不修改协议；
- 不进入生产 package/runtime；
- durable evidence 必须 redact。

### D5 — 是否允许最小人工 UI 操作或模型交互？

建议默认不允许。只有当一个宿主的其他证据足以证明 wire 支持、但 runtime surface 必须人工触发时，再按宿主单独授权。付费模型调用应继续禁止。

### D6 — 是否允许修改生产宿主配置？

建议：不允许。POC C 的价值可以在 isolated host instance 中获得；生产配置验证应在产品化决策之后另行授权。

### D7 — 可接受的最小完成口径

建议 Owner 明确接受：

> POC C 的目标是产生可信 compatibility matrix，而不是证明宿主一定支持。`INCONCLUSIVE` 和 `NOT_SUPPORTED` 都是有效证据结果。

---

## 14. 推荐执行顺序（授权后）

1. **C0 read-only audit**：三宿主并行完成文档/配置/版本/isolation seam 核实。
2. **Harness readiness**：candidate server + shim self-test，不启动真实宿主。
3. **OpenClaw first**：如果授权，先跑最小 legacy/modern/skills matrix。
4. **复盘 OpenClaw evidence quality**：若证据不可归因或宿主不发起目标方法，先修正观测/invocation 设计，再扩展到其他宿主。
5. **Codex / WorkBuddy**：按 Gate 0 结果分别决定是否执行。
6. **最终报告**：只报告 matrix verdicts、证据链、限制和 Owner 后续选择，不写生产 rollout 结论。

---

## 15. MUST → Implementation → Evidence

| ID | MUST | 预期实现/复用 | 验收证据 |
|---|---|---|---|
| C-M01 | 不修改生产源码/宿主生产配置 | harness-only candidate server + isolated host root | git diff、production pollution audit |
| C-M02 | real-host evidence 必须由真实宿主发起 | host-spawned topology | host-side + shim/server-side 双向证据 |
| C-M03 | direct probe 不得冒充 host evidence | `pd mcp probe` 只作 control | 报告明确 evidence level |
| C-M04 | candidate server 不触碰真实数据 | synthetic workspace、`host:null`、fake recall | env/workspace/process evidence |
| C-M05 | submit 成功路径禁止 | submit tool 未注册 | tools/list + negative call evidence |
| C-M06 | wire observation 不修改协议 | transparent shim self-test | byte-forwarding equality evidence |
| C-M07 | Modern verdict 独立于 legacy verdict | server/discover/per-request `_meta` | shim frame metadata |
| C-M08 | Skills wire verdict 独立于 runtime verdict | skills/list/get/resources/read | shim frame metadata + digest |
| C-M09 | runtime PASS 必须排除本地产物归因歧义 | host-assigned identity + isolation + first-seen evidence | host surface evidence |
| C-M10 | 所有失败带 reason/nextAction | structured run report | negative test matrix |
| C-M11 | 生产污染 attributed 即停止 | pre/post pollution audit | stop evidence |
| C-M12 | 不把 INCONCLUSIVE 写成 PASS | verdict taxonomy | report review |

---

## 16. 本 SPEC 任务本身的验收标准

本 PR / 本任务完成标准不是执行 POC C，而是：

1. POC C SPEC 已写入仓库；
2. 文档明确 Facts / Assumptions / Inferences / Recommendations；
3. 文档明确 real-host evidence levels 与 verdict taxonomy；
4. 文档明确 candidate server、observation shim、隔离/授权模型；
5. 文档明确三宿主差异与 Gate 0 待核实问题；
6. 文档明确 Owner 决策点和推荐默认；
7. 未修改生产源码、宿主配置、依赖、lockfile、数据库或用户级目录。

---

## 17. 后续产出（若 Owner 授权执行）

执行阶段应另行产生：

- `POC-C run card`：宿主、矩阵、预算、停止条件、hash；
- `approval.json`：Owner 对 D1–D7 的逐项决定；
- `run manifest`：host binary/config/server/shim/script hash；
- `evidence/`：sanitized wire metadata、host logs、process lifecycle、pollution audit；
- `PD_POC_C_REAL_HOST_MCP_COMPATIBILITY_REPORT_v0.1.md`：最终 matrix 与 verdicts。

这些不是本 SPEC 任务的交付物。

---

## 18. 参考资料

### PD 内部

- `docs/architecture/POC_A_DUAL_ERA_STDIO_READINESS_SPEC_v1.1.md`
- `docs/architecture/poc/POC_A_DUAL_ERA_STDIO_READINESS_REPORT_v1.1.md`
- `docs/reviews/PD_POC_B_SKILLS_OVER_MCP_EXECUTION_REPORT_v1.0.md`
- `docs/reviews/POC_B_SKILLS_SOURCE_AND_MCP_COMPATIBILITY_AUDIT.md`
- `docs/specs/PD_POC_B_SKILLS_OVER_MCP_SPEC_v1.1.md`
- `docs/technical-design/PD_POC_B_SKILLS_OVER_MCP_TECHNICAL_DESIGN_v1.1.md`
- `docs/architecture/PD_MODERN_MCP_ARCHITECTURE_ASSESSMENT_v1.0.md`
- `packages/pd-mcp-server/src/index.ts`
- `packages/pd-cli/src/commands/mcp-probe.ts`
- `packages/pd-cli/src/commands/health-mcp.ts`
- `scripts/ci/verify-installed-mcp-server.mjs`

### Host payload

- `plugins/principles-disciple/.codex-plugin/plugin.json`
- `plugins/principles-disciple/.mcp.json`
- `packages/openclaw-plugin/openclaw.plugin.json`
- `packages/workbuddy-adapter/plugin/.mcp.json`
- `plugins/principles-disciple/mcp/launcher.cjs`

### 官方协议/SDK（执行前必须重新核实当前文本）

- MCP specification `2026-07-28`
- SEP-2640 Skills Extension
- TypeScript SDK 2.4.0 server/client docs
- MCP extension lifecycle / client matrix

---

## 19. Owner 决策摘要

推荐 Owner 批准的第一步不是生产实现，也不是三宿主同时验证，而是：

> **先授权 OpenClaw isolated real-host validation 的 Gate 1 准备工作，并要求 candidate server + shim self-test 通过后再决定是否启动真实宿主。**

Codex 与 WorkBuddy 应在 C0 read-only audit 确认隔离和观测 seam 后逐项授权。生产宿主配置修改应保持默认禁止。
