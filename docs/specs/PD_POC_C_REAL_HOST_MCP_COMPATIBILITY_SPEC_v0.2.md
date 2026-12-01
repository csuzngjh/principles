# PD POC C — Real-host Modern MCP / Skills Compatibility SPEC v0.2

> 版本：v0.2  
> 日期：2026-12-01  
> 状态：Owner 决策草案；**未授权真实宿主启动或兼容性执行**  
> Linear：PRI-1327（2026-12-01 状态快照：In Review，未在本次修订中更改）；总控：PRI-1315  
> Repo source audit baseline：`main@1830115b8cde1ab370ba6541e070b7be394eb253`  
> 前置证据：POC A `21/21 PASS`；POC B `17/17 PASS`（均为隔离 Harness 证据，不是真实宿主证据）  
> 本次修订：吸收 v0.1 Adversarial Review；修正官方 Skills Beta 规范解释、隔离审计、双维 Verdict 和授权范围

---

## 1. 执行摘要

POC C 要回答的问题不是“SDK 能不能做”——POC A/B 已经证明当前锁定的 MCP SDK 2.4.0 与 PD Harness 在隔离 STDIO wire 上具备相应实现能力。POC C 要回答的是：

> **Codex / OpenClaw / WorkBuddy 的真实宿主运行时，能否在可证明的隔离条件下，作为 MCP Client 启动 PD 提供的 Server，并真实消费 Legacy MCP、Modern MCP，以及基于 Modern MCP 的 Skills Extension？**

本文件只定义验证方案、证据标准、授权边界、停止条件和 Owner 决策点。**本 SPEC 的修订本身不执行真实宿主验证，不实现 Candidate Server / Observation Shim，不修改生产源码、宿主生产配置、installer、插件载荷、依赖、lockfile、数据库或用户级目录。**

### 1.1 v0.2 的关键决策

1. **协议时代与 Skills Extension 分开判定。**
   - Legacy：验证当前宿主能否启动现有 PD MCP STDIO Server，并完成 Legacy Initialize / tools discovery。
   - Modern：验证真实宿主是否发送符合 MCP `2026-07-28` 的 per-request metadata，并完成 Modern MCP 请求。
   - Skills over MCP：只在 Modern `2026-07-28` 或更新协议范围内判定。当前官方 Skills Beta 规范以该协议修订为基线；不得把 Legacy Harness 行为外推为规范级 Skills 兼容性。

2. **Skills Wire 不要求机械地同时出现 `skills/list` 和 `skills/get`。**
   - Listing path：`skills/list` 返回完整 Skill Entry 后，宿主可直接 `resources/read`，无需再调用 `skills/get`。
   - URI path：宿主已从 Server Instructions、用户输入或其他明确来源获得 URI 时，可通过 `skills/get` 取得 Entry，再读取资源。
   - 两条路径均合法。真实宿主只需完成一条有效加载路径；Candidate Server 的 Harness self-test 则必须分别验证 Server 的 list/get/read 契约。

3. **Capability Negotiation 按官方规范真实语义验收。**
   - Modern Client 每个请求必须携带 `protocolVersion` 和 `clientCapabilities`；`clientInfo` 为可选字段。
   - Modern Server 必须实现 `server/discover`；Client 可以选择调用，也可以直接发送 Modern RPC。
   - Skills Server 必须声明 `resources` 和 `extensions.io.modelcontextprotocol/skills`。
   - 当前 Skills Beta 规范没有定义一个必须由 Client 声明的 Skills 专用 `clientCapabilities.extensions` 字段。本 SPEC 不得自行增加这个要求。

4. **Skills Read ≠ Skills Activation。**
   - `resources/read` 只是资源传输。
   - 只有宿主自己的 Skill Loading Path 完成 Entry 校验、资源校验、必要的用户授权策略和上下文加载，才可以判定 Runtime Activation。
   - UI 列表、`skills/list` 成功或普通 Resource Read 均不能单独证明 Runtime PASS。

5. **Run Integrity 与 Host Compatibility 分成两个维度。**
   - Shim、Candidate Server、隔离或证据链自身失败，不得归因成宿主不兼容。
   - 只有 Harness / Run Integrity 已通过，才能对宿主协议行为给出有效 PASS / NOT_SUPPORTED / FAIL 结论。

6. **不读取生产目录来证明没有生产污染。**
   - 通过默认拒绝的进程级文件访问隔离，限制真实宿主及其全部子进程只能访问 run root 和明确允许的只读系统文件。
   - 不扫描、不 Hash、不读取生产宿主配置、生产 workspace、生产插件缓存或 `~/.pd`。
   - 无法建立并证明隔离边界时，直接 BLOCKED。

7. **Owner 授权分阶段。**
   - 先批准隔离准备与 Harness readiness；
   - 再按宿主单独批准真实宿主进程启动；
   - UI 操作和模型交互另行授权；
   - 生产配置修改不属于本 POC。

8. **完整性覆盖范围必须显式。**
   - 每份报告必须呈现全部 3 × 4 个 Host × Capability 单元。
   - 未获授权的单元标记 `BLOCKED: NOT_AUTHORIZED`，不能从矩阵中消失。
   - `EVIDENCE_COMPLETE_FOR_APPROVED_SCOPE` 不得被误读为三宿主全矩阵已经验证。

---

## 2. 任务范围与权限边界

### 2.1 本次 SPEC 修订范围

本 PR / 本 SPEC 的任务仅为：

- 定义真实宿主验证问题和可证伪判定；
- 核对 POC A/B、PD 当前源码和三宿主仓库内 payload；
- 固定 MCP / Skills 官方规范基线；
- 定义 Host × Capability Matrix；
- 定义 Run Integrity 与 Host Compatibility 双维 Verdict；
- 定义 Candidate Server、Observation Shim 的最小未来拓扑；
- 定义进程级隔离、数据保护、授权和停止条件；
- 定义 Owner D1–D7 决策；
- 形成可独立审查的 v0.2 验证合同。

### 2.2 本次明确禁止

本次修订及本 PR 不得：

- 启动 Codex、OpenClaw、WorkBuddy 的真实宿主进程；
- 实现 Candidate Server、Observation Shim 或真实宿主测试代码；
- 修改 `packages/pd-mcp-server`、PD Core、Renderer、Skill Source；
- 修改三宿主生产 manifest、MCP config、launcher、installer 或发布载荷；
- 修改依赖、package manifest、lockfile、数据库或 CI；
- 读取或写入生产宿主配置、生产 workspace、生产插件缓存、`~/.pd`；
- 使用生产用户 Profile、生产登录凭据或生产模型会话；
- 调用 `pd_submit_pain` 成功路径；
- 调用真实 recall store 或真实业务数据；
- 付费模型调用；
- 将 POC A/B PASS 写成真实宿主兼容；
- 将任何 POC C 结果写成生产 rollout 授权。

### 2.3 后续执行授权不是本 SPEC 的隐含授权

本 SPEC 写明未来如何执行，不代表 Owner 已批准执行。

任何真实宿主启动、disposable profile 创建、shim 使用、UI 操作或模型交互，必须先取得本 SPEC 定义的明确授权。不得以“已经写入 SPEC”“CI 已通过”“POC A/B 已通过”代替授权。

---

## 3. 事实基线、假设与推断

本节严格区分代码事实、历史 Harness 证据、假设、推断和建议。历史报告不能替代当前执行时的版本核验。

### 3.1 已验证事实（Facts）

| 事实 | 证据 | 适用边界 |
|---|---|---|
| POC A isolated dual-era STDIO Harness 为 21/21 PASS | `docs/architecture/poc/POC_A_DUAL_ERA_STDIO_READINESS_REPORT_v1.1.md` | 只证明 Harness / SDK / PD Factory 的 wire readiness |
| POC B 最终报告为 17/17 PASS | `docs/reviews/PD_POC_B_SKILLS_OVER_MCP_EXECUTION_REPORT_v1.0.md` | 4 Profile × 2 Protocol 的 Harness 基础矩阵 8/8，加负向测试和探针；不证明真实宿主支持 |
| PD 生产 MCP Server 的唯一实现位于 `packages/pd-mcp-server` | 当前源码及 `docs/architecture/PD_MODERN_MCP_ARCHITECTURE_ASSESSMENT_v1.0.md` | 执行前仍需核对当前 HEAD |
| `createPdMcpServer()` 是可在 Harness 层复用的 Server Factory | `packages/pd-mcp-server/src/server.ts`；POC A/B 报告 | 不代表生产 `main()` 已切换 Modern serving |
| 生产入口当前通过 `connect()` 与 Legacy STDIO Transport 工作 | `packages/pd-mcp-server/src/index.ts` | 不得把 SDK 2.4.0 自带 Modern 能力写成 PD 生产入口已经支持 Modern |
| 生产入口存在内部 `ObservingStdioTransport` | `packages/pd-mcp-server/src/index.ts` | 现有 observer 只覆盖部分 Legacy 观察面，不足以作为 Modern / Skills real-host 证据 |
| `pd mcp probe` 是直接 spawn installed server 的 Operator Probe | `packages/pd-cli/src/commands/mcp-probe.ts` | 不是由真实宿主发起的 MCP Client 行为 |
| `pd health` 是静态只读诊断，不启动 Server | `packages/pd-cli/src/commands/health-mcp.ts` | 不构成 real-host evidence |
| installed-runtime CI probe 使用直接 MCP Client / 子进程 | `scripts/ci/verify-installed-mcp-server.mjs` | 不构成真实宿主 evidence |
| 三宿主仓库 payload 均声明 stdio MCP Server 接入 | Codex `.mcp.json`、OpenClaw `openclaw.plugin.json`、WorkBuddy `.mcp.json` | 只证明仓库内接入声明，不证明安装态或真实运行时兼容 |
| 三份 PD launcher 是受 guard 约束的 payload 副本 | `plugins/principles-disciple/mcp/launcher.cjs` 及 OpenClaw / WorkBuddy 对应副本 | 不是三个独立 MCP Server |
| 当前 Skills canonical source 与 Renderer 已存在 | `packages/pd-skills` | POC C 必须复用，不建立第二套内容真源 |
| POC B 使用 SDK 官方 Skills Extension | POC B SPEC、技术设计和最终报告 | 不得把 SDK / Harness 行为等同于 Host 行为 |

### 3.2 v0.1 中需要纠正的规范解释

1. **Skills Extension 的协议适用范围**：当前官方 Beta 规范以 MCP `2026-07-28` 或更新版本为基础。POC B 对 Legacy 与 Modern 均有 Harness 实测，但 Legacy 部分只能作为 SDK / Harness 实际行为记录，不构成当前 Skills Beta 规范下的 Skills conformance 结论。
2. **Skills 的 Client Capability**：当前官方 Skills Beta 规范只规定 Server 在 `server/discover` 的 capabilities 中声明 Skills Extension。它没有规定 Client 必须在 `clientCapabilities.extensions` 中额外声明 `io.modelcontextprotocol/skills`。Modern 请求仍必须带基础 `protocolVersion` 和 `clientCapabilities`。
3. **`server/discover`**：Server MUST 实现；Client MAY 调用。不能把 Client 是否调用 `server/discover` 作为 Modern 支持的唯一标准。
4. **`skills/list` 与 `skills/get`**：两者是不同的 Entry 获取路径，不是每次加载都必须连续调用的步骤。完整 list Entry 不要求再 get 一次。
5. **`resources/read`**：读取资源不等于激活 Skill。
6. **生产污染审计**：禁止读取生产目录与通过读取生产目录计算 Hash 互相矛盾。v0.2 采用 OS 访问隔离与进程树审计，不再读取生产目录作为基线。
7. **FAIL 归因**：Shim / Candidate Server / Run Harness 的错误不能直接归因给 Host。
8. **Server Identity**：必须使用 Host-assigned Server Label + Skill URI；不能以 Server 自报的 `serverInfo.name` 或首次出现顺序作为安全身份。
9. **完成状态**：只验证已授权宿主不等于三宿主全矩阵完成。
10. **Runtime PASS**：UI 显示 Skill、list/get/read 成功都不能单独证明 Skill 已通过宿主 Loading Path 进入模型上下文。

### 3.3 假设（Assumptions，不得当成事实）

- 任一宿主支持 disposable home / profile / config root；
- 任一宿主允许通过官方机制覆盖 MCP Server command/config；
- 任一宿主能在不使用生产账号、生产配置和生产缓存的条件下启动；
- 任一宿主能输出可关联本次 run 的 MCP / Skill Loading 诊断；
- 任一宿主会自动调用 `server/discover`、`skills/list` 或 `skills/get`；
- 任一宿主支持 Skills Runtime Loading；
- Windows / macOS / Linux 当前机器能为真实宿主及其全部子进程建立可验证的文件访问隔离。

这些都必须在后续 Gate 中验证。不能用仓库 manifest 的存在替代真实宿主能力证据。

### 3.4 推断（Inferences）

- OpenClaw 可能是第一候选，因为仓库已有较完整的 `PD_EXPERIMENT_ROOT` / OpenClaw experiment containment 证据链。这只是顺序建议，不是兼容性结论。
- 真实宿主即使支持 Legacy MCP，也可能不支持 Modern 或 Skills Extension。
- 即使宿主支持普通 Modern MCP，也不代表它支持 Skills Extension。
- 即使宿主完成 Skills Wire，也不代表它已把 Skill 加载进模型上下文。
- 即使某个宿主达到 Runtime PASS，也不代表另外两个宿主支持。
- MCP Skills 即使得到 Runtime PASS，也只是 optional projection 的证据，不自动替代 PD 当前本地 Skills 分发机制。

### 3.5 建议（Recommendations）

- 先完成 OpenClaw 的隔离准备，再由 Owner 决定是否启动真实宿主；
- Codex / WorkBuddy 先完成官方 isolation seam 与观测能力审计；
- 不因某个宿主不支持 Modern / Skills 而扩建第二套生产体系；
- 对证据不可见的单元保留 `INCONCLUSIVE`，不强行补测或推断。

---

## 4. 官方协议基线与精确解释

本 SPEC 固定以下官方来源，避免执行时混用不同版本的网页、Draft 或社区文章。

### 4.1 MCP Base Specification

| 来源 | 固定版本 / Commit | 本 SPEC 使用范围 |
|---|---|---|
| MCP 2026-07-28 Specification | `modelcontextprotocol/modelcontextprotocol@fc5ae9668276a3acec47edcc16ef80f2e522c0f9` | Modern / Legacy 术语、per-request metadata、Extension Negotiation、STDIO、Discovery |
| Versioning and Compatibility | 同上，`docs/specification/2026-07-28/basic/versioning.mdx` | 版本语义、Extension Negotiation、Dual-era |
| STDIO Transport | 同上，`docs/specification/2026-07-28/basic/transports/stdio.mdx` | newline-delimited JSON-RPC、stdout discipline、Backward Compatibility |
| Server Discovery | 同上，`docs/specification/2026-07-28/server/discover.mdx` | `server/discover` 请求 / 响应和 Client 调用语义 |
| Request Metadata | 同上，`docs/specification/2026-07-28/basic/index.mdx` | Modern 每请求 metadata 必填字段 |
| Resources | 同上，`docs/specification/2026-07-28/server/resources.mdx` | `resources/read` 响应和 CacheableResult contract |

固定链接：

- [MCP Versioning](https://github.com/modelcontextprotocol/modelcontextprotocol/blob/fc5ae9668276a3acec47edcc16ef80f2e522c0f9/docs/specification/2026-07-28/basic/versioning.mdx)
- [MCP STDIO](https://github.com/modelcontextprotocol/modelcontextprotocol/blob/fc5ae9668276a3acec47edcc16ef80f2e522c0f9/docs/specification/2026-07-28/basic/transports/stdio.mdx)
- [MCP Server Discovery](https://github.com/modelcontextprotocol/modelcontextprotocol/blob/fc5ae9668276a3acec47edcc16ef80f2e522c0f9/docs/specification/2026-07-28/server/discover.mdx)
- [MCP Resources](https://github.com/modelcontextprotocol/modelcontextprotocol/blob/fc5ae9668276a3acec47edcc16ef80f2e522c0f9/docs/specification/2026-07-28/server/resources.mdx)
- [MCP Request Metadata](https://github.com/modelcontextprotocol/modelcontextprotocol/blob/fc5ae9668276a3acec47edcc16ef80f2e522c0f9/docs/specification/2026-07-28/basic/index.mdx)

### 4.2 MCP 协议时代

| 术语 | 官方语义 | POC C 用途 |
|---|---|---|
| Modern | `2026-07-28` 及更新版本；每个请求通过 `_meta` 携带协议版本和客户端能力 | Modern Host cell |
| Legacy | `2025-11-25` 及更早版本；使用 `initialize` 握手 | Legacy Host cell |
| Dual-era | 同一 Server 实现可服务 Modern 与 Legacy 两个时代 | Candidate Server readiness |

Modern Client 每个请求必须携带：

- `io.modelcontextprotocol/protocolVersion`；
- `io.modelcontextprotocol/clientCapabilities`。

`io.modelcontextprotocol/clientInfo` 为可选字段。若存在，应记录其声明值，但它不是安全身份锚点。

Modern 请求 metadata 是 per-request contract，不是一次握手后永久继承的状态。

### 4.3 `server/discover` 的精确语义

- Server **MUST** 实现 `server/discover`。
- Client **MAY** 在其他 RPC 前调用 `server/discover`。
- Client 也可以直接发起 Modern RPC，并处理 `UnsupportedProtocolVersionError`。
- 对同时支持 Modern / Legacy 的 STDIO Client，官方规范 **SHOULD** 先探测 `server/discover`，再按结果选择 Modern 或 Legacy。
- 收到可识别的 Modern `UnsupportedProtocolVersionError` 时，Client 应按服务端提供的 supported versions 选择版本或向用户报告；**不得退回 Legacy `initialize`**。
- 收到其他未知错误或合理超时，才按 STDIO backward-compatibility 规则判断 Legacy fallback。

**POC 判定：** Candidate Server self-test 必须验证 `server/discover`。真实 Host 的 Modern PASS 不要求它一定主动调用 `server/discover`；但如果它调用，则必须正确处理。真实 Host 的 Skills Wire PASS 必须有证据证明它已观察到 Skills Server capability；在本 SPEC 的全新 disposable profile 中，通常通过 `server/discover` 取得该证据。

### 4.4 Skills Extension 官方规范基线

| 来源 | 固定版本 / Commit | 本 SPEC 使用范围 |
|---|---|---|
| Skills Extension Beta source of truth | `modelcontextprotocol/ext-skills@c040fe23ec084fbb540390f994a50c8c75e72f7b` | 当前 Skills Beta normative text |
| Skills Beta 文件 | `specification/beta/skills.mdx`，Blob SHA `9c71c420d846efd963c084039f1ff1c5ce66bf11` | Capability、list/get/read、manifest、integrity、security |
| ext-skills README | 同一 Commit | 确认 Beta 是当前 source of truth、规范固定发布快照 |
| SEP-2640 | `modelcontextprotocol/modelcontextprotocol@fc5ae9668276a3acec47edcc16ef80f2e522c0f9` | 设计背景和 Final SEP 状态 |

固定链接：

- [Skills Beta Specification](https://github.com/modelcontextprotocol/ext-skills/blob/c040fe23ec084fbb540390f994a50c8c75e72f7b/specification/beta/skills.mdx)
- [Skills Extension Working Group README](https://github.com/modelcontextprotocol/ext-skills/blob/c040fe23ec084fbb540390f994a50c8c75e72f7b/README.md)
- [SEP-2640](https://github.com/modelcontextprotocol/modelcontextprotocol/blob/fc5ae9668276a3acec47edcc16ef80f2e522c0f9/seps/2640-skills-extension.md)

**状态解释：**

- SEP-2640 的提案状态为 Final；
- Skills Extension 当前生命周期仍为 Beta；
- 当前 Beta 规范是本 SPEC 的 Skills wire 验收真源；
- Beta 后续可能发布新版本。真实执行前必须重新检查官方是否发布新 Revision；如果已发布，先由 Owner 决定是否升级本 SPEC 的规范 Pin，不得悄悄换基线。

### 4.5 Skills Extension 的规范边界

当前 Skills Beta 规范明确以 MCP `2026-07-28` 或更新版本为基础，并要求每个请求携带 Modern `params._meta`。

因此：

1. Skills Wire / Runtime 的规范级兼容性只在 Modern cell 判定；
2. Legacy cell 只验证 Legacy MCP 工具接入；
3. POC B 的 Legacy Skills Harness 结果保留为 SDK / Harness 经验数据，但不计入 POC C 的 Skills conformance；
4. 不得把 Skills over Legacy 写成当前官方规范要求；
5. 若未来 Skills Beta 规范扩展 Legacy 支持，必须先更新规范 Pin 和本 SPEC，再增加对应测试。

### 4.6 Skills Capability Negotiation

Skills Server 必须在 Modern `server/discover` 的 capabilities 中声明：

- `resources`；
- `extensions.io.modelcontextprotocol/skills`。

声明 `io.modelcontextprotocol/skills` 后，Server **MUST** 实现：

- `skills/list`；
- `skills/get`。

只有 Server 额外声明 `directoryRead: true` 时，才必须实现 `resources/directory/read`。Client **MUST NOT** 在 Server 未声明 `directoryRead: true` 时调用该方法。

**重要：当前 Skills Beta 规范没有定义 Skills 专用 Client Capability Declaration。** 本 SPEC 只要求 Modern 基础 `clientCapabilities` 字段存在，不要求出现 `clientCapabilities.extensions.io.modelcontextprotocol/skills`。不得把通用 MCP Apps 等其他 Extension 的 Client Capability 模式错误套用到 Skills。

Client 只有在观察到 Server 声明 Skills Extension 后，才能发起 `skills/list` / `skills/get`。

### 4.7 Skills Entry 与读取路径

一个 Skill Entry 包含：

- `uri`：Skill 的 `SKILL.md` Resource URI；
- `frontmatter`：与 SKILL.md YAML Frontmatter 完全一致的 JSON Object，至少包含 Agent Skills 规范要求的 `name` 和 `description`；
- `resources`：完整文件清单，每个文件具有 `uri`、SHA-256 `digest` 和 raw-byte `size`；或者 `"dynamic"`。

`skills/list`：

- Server 声明 Skills Extension 后必须实现；
- 返回的每个 Entry 必须完整；
- 结果 `resultType` 必须为 `complete`；这里的 complete 表示本次响应结构完整，不代表 Server 的整个 Skill Catalog 已被枚举；
- `ttlMs` 和 `cacheScope` 必须存在；
- `skills` 数组仍然可以为空或只包含部分 Skill；Host 不得把空列表或部分列表当作“Server 没有 Skill”，并且必须支持仅凭 Skill URI 加载 Skill；
- 必须按 `nextCursor` 继续读取分页，不能把第一页当成完整目录；
- 一个完整 list Entry 已足够构建 Registry / Approval / Integrity 信息，**不要求再调用 `skills/get`**；
- `ttlMs` / `cacheScope` 是 freshness / cache-scope hints，不是内容完整性或信任证明。

`skills/get`：

- Server 声明 Skills Extension 后必须实现；
- 按 `SKILL.md` URI 返回单个 Entry；
- 结果 `resultType` 必须为 `complete`；
- `ttlMs` 和 `cacheScope` 必须存在；
- 即使 Skill 未出现在 `skills/list` 中，Server 也必须能按 URI 返回其 Entry。
- `skills/get` 结果的 `ttlMs` / `cacheScope` 同样只是 freshness / cache-scope hints，不是完整性证明。

`resources/read`：

- 用于读取 Skill 文件；
- 读取 SKILL.md 本身不等于激活 Skill；
- 读取内容必须按 Entry 中的 digest / size 验证；
- SKILL.md 的 Frontmatter 必须与 Entry Frontmatter 逐字段一致；
- 资源内容必须通过 Host 自己的 Skill Loading Path 才能成为已加载 Skill；普通 Resource Read 不得被当作 Skill load。
- Host 不得仅因 URI 使用 `skill://` scheme 就推断它一定是 Skill；应通过已观察的 Skills Extension Entry 或 `skills/get` 确认。

### 4.8 两种合法的 Skills Wire 路径
**路径 A：列表发现（Listing Path）**

```text
  server/discover
    -> observe resources + skills extension declaration
    -> skills/list
    -> receive complete Skill Entry
    -> resources/read(SKILL.md)
    -> verify size + digest + frontmatter
```

说明：`skills/list` 返回完整 Entry，**不需要额外调用 `skills/get`**。

**路径 B：URI 直接获取（URI Path）**

```text
  known Skill URI
    -> server/discover / observe Skills declaration
    -> skills/get(uri)
    -> receive complete Skill Entry
    -> resources/read(SKILL.md)
    -> verify size + digest + frontmatter
```

说明：URI 可以来自 Server Instructions、用户输入或其他已明确的上下文；`skills/get` 负责取得该 URI 对应的 Entry。

两条路径都合法。真实 Host 只要完成其中一条并满足对应证据即可 PASS。Candidate Server self-test 则必须单独验证 list、get、read 的 Server 契约。

### 4.9 Digest / Size / Frontmatter 的含义

- Skill Resource Digest 是对**资源原始字节**计算的 SHA-256，格式为 `sha256:<64 lowercase hex>`；
- `resources/read` 响应必须符合固定 Base Spec 的 `ReadResourceResult`，包括 `resultType: complete`、`ttlMs` 和 `cacheScope`；
- Size 是相同原始字节的 byte length；
- Digest 不是 JSON-RPC Frame Digest；
- Digest 与 Size 必须逐个 Resource 验证；
- Entry 的 `resources` 为数组时必须完整列出 Skill 的每个文件，且必须包含与 Skill 顶层 URI 相同的 SKILL.md Resource；每个文件只列一次；
- Skill URI 的最后一个 path segment 必须等于 Entry Frontmatter 的 `name`；Host 不得假设 Skill Name 在不同 URI 或不同 Server 间唯一；URI authority 是 Server 内部 namespace，不得对其进行 DNS / 网络解析；
- `resources: "dynamic"` 无法提供内容完整性，也无法进行 content-bound approval；本 POC 的 Candidate Fixture 必须使用静态 Resource Array；
- 当前规范的 Host 必须支持每个 Skill 最多 512 个 Resource、总大小最多 16 MiB；本 POC Fixture 远低于该上限；
- Digest 匹配只证明 Entry 与读取内容一致，不证明 Server 或内容可信；
- Host 不得使用未通过 digest / size / frontmatter 验证的内容。

### 4.10 Skills Runtime / Security 的规范边界

当前 Skills Beta 规范明确要求：

- MCP-served Skill 内容必须视为不可信输入；
- Skill 内容进入模型上下文时必须标记其来源 Server Identity；向用户展示 Skill 时 SHOULD 显示来源 Server；
- 不得把 MCP Skill 呈现为与本地文件系统 Skill 无法区分；
- MCP Skill 不得静默覆盖、替换或截获其他来源的同名 Skill；
- Skill Name 不是唯一身份；
- Skill 身份是 Host-assigned Server Label + Skill URI；Host 必须在 Registry、Approval、Cache、模型可访问的 Tool / Path 和任何持久化记录中保留这两个身份部分；不得只以 URI 或 Skill Name 为键；
- 任何落盘 Cache / Virtual Mount 路径都必须编码 Server Identity + URI，确保不同 Server 的同 URI Skill 落在不同路径且能恢复来源；
- 不得用 Server 自报的 `serverInfo.name` 作为安全身份；
- 同一 Server 的 listing 中若出现同名 Entry，Host 必须按 URI / path 区分，不得静默丢弃或任选一个；
- MCP Skill 的 `allowed-tools` 不得在没有用户明确批准的情况下扩大宿主权限；
- MCP Skill 引起的宿主代码执行必须经过明确的 per-skill 用户批准；宿主解析的 hooks / frontmatter scripts 等声明式执行字段也必须忽略或经过同等批准门禁；
- Skill A 的资源读取必须绑定来源 Server A，不得因 Skill 内容指示而跨到 Server B；跨来源读取必须明确批准并说明两个 Server；
- 如果 Host 持久化 per-skill approval，必须绑定当时 Entry 的完整 `resources` URI + digest 集合；集合变化时必须撤销旧 Approval 并重新询问；
- Host 不得在需要之前预取 Skill 文件；SKILL.md 在 Skill 被加载时读取，supporting files 在被引用 / 读取时获取；
- 如果 Host 使用磁盘 Cache，缓存位置必须从所有 filesystem-skill discovery paths 中排除；并按规范保护缓存完整性，不能只依赖缓存标签或 mtime 作为完整性验证；可通过 host-only writable / immutable cache，或每次读取时重新计算 SHA-256 验证；缓存路径和持久化记录必须保留 Server Label + URI；从该 Cache 读取的内容即使跨 Host restart 或 Server disconnect，仍必须按 MCP-origin 内容处理；
- 如果 Skill 包含 nested Skill，外层 Skill 的 `resources` manifest 必须包含其 supporting files；同一文件可同时出现在 enclosing / nested Entry 的 manifest 中；外层 Skill 的批准不自动批准 nested Skill，激活 nested Skill 必须有独立、明确的用户同意；
- Host MAY 选择在加载 Skill 时要求 per-skill 或 per-server 用户批准；本 SPEC 不把这种 UI / loading gate 强制为所有 Host 的统一 MUST，但代码执行权限仍必须遵守前述强制审批边界。

本 SPEC 不要求所有 Host 必须提供相同的 UI / Approval 产品形态；只按官方 MUST / SHOULD / MAY 与 POC 证据边界判定。

---

## 5. 术语与证据等级

### 5.1 Real-host evidence 的定义

只有同时满足以下条件，才可称为 real-host evidence：

1. MCP Client 行为由真实 Codex / OpenClaw / WorkBuddy 宿主二进制、CLI 或 Desktop Runtime 发起；
2. Server 进程由宿主根据本次 disposable host config 启动，而不是测试脚本直接 spawn 后再假称宿主连接；
3. Host 启动的是本次 run root 内的 Candidate Server / staged Server；
4. Shim / Server wire evidence 能关联到本次 host run；
5. Host-side evidence 与 Shim / Server-side evidence 能互相印证；
6. Run Manifest、进程树、配置和 OS sandbox 证明证据来自隔离实验；
7. 没有使用生产 Profile、生产账号凭据、生产 workspace、生产缓存或生产插件目录。

缺少任一关键项时，不得写成 real-host PASS。

### 5.2 证据等级

| 等级 | 名称 | 能证明什么 | 不能证明什么 |
|---|---|---|---|
| L0 | Static / Source Evidence | Repo payload、manifest、host docs、版本和配置声明 | 真实宿主运行时会连接 |
| L1 | Direct Server / Harness Evidence | Server bytes、SDK 和 Harness 能完成协议与 Extension 流程 | 宿主作为 Client 能连接 |
| L2 | Host-spawned Legacy Evidence | 真实宿主能启动 staged Legacy Server 并完成 Legacy Initialize / tools discovery | Modern 或 Skills 支持 |
| L3 | Host-spawned Modern Evidence | 真实宿主发出有效 Modern per-request metadata，并完成 Modern MCP 请求 | Skills Extension 支持 |
| L4 | Host Skills Wire Evidence | 真实宿主观察到 Skills capability，并通过合法 Listing Path 或 URI Path 完成 Entry 获取 + `resources/read` 和内容验证 | Skill 已进入模型上下文 |
| L5 | Host Skills Runtime Evidence | 宿主自身 Loading Path 完成验证、来源标记，并把 Skill 加载到模型上下文 | 可替代本地分发或适合生产 rollout |

### 5.3 两个独立判定维度

每次 Run 必须同时报告：

**A. Run / Harness Integrity**

- `RUN_PASS`
- `RUN_FAIL`
- `RUN_BLOCKED`
- `RUN_INCONCLUSIVE`

**B. Host Compatibility**

- `PASS_HOST_WIRE`
- `PASS_HOST_RUNTIME`
- `NOT_SUPPORTED`
- `INCONCLUSIVE`
- `BLOCKED`
- `FAIL`
- `NOT_EVALUATED`
- `N/A_PROTOCOL_SCOPE`

二者不能合并为一个简单 PASS / FAIL。

### 5.4 Run / Harness Integrity 定义

| Verdict | 含义 |
|---|---|
| `RUN_PASS` | Isolation Preflight、对应 Topology 的 Server Readiness（C1 staged Legacy artifact 或 C2–C5 Candidate Server）、Shim Self-test、进程生命周期和证据链均通过 |
| `RUN_FAIL` | Shim 改写帧、staged / Candidate Server 不符合其适用规范、Sandbox 发生越界成功访问、证据归因错误或 Harness 自身违反 MUST |
| `RUN_BLOCKED` | 授权、隔离、宿主 profile seam、artifact 或必要观测条件缺失，未进入有效测试 |
| `RUN_INCONCLUSIVE` | 执行已发生，但关键 Harness / 进程 / 证据事实无法复核 |

若 Run Integrity 不是 `RUN_PASS`，Host Compatibility 不得给出 PASS 或 NOT_SUPPORTED；应标记 `NOT_EVALUATED`，并记录阻断原因。

### 5.5 Host Compatibility Verdict 定义

| Verdict | 含义 |
|---|---|
| `PASS_HOST_WIRE` | Run Integrity PASS，且真实宿主完成该能力对应的规范 wire 行为 |
| `PASS_HOST_RUNTIME` | Run Integrity PASS，且真实宿主完成 L5 Skill Loading / Context / Provenance 证据 |
| `NOT_SUPPORTED` | 当前明确版本的宿主通过官方版本文档或宿主自身明确诊断确认不支持该能力 |
| `INCONCLUSIVE` | 宿主未发起目标方法、没有足够可观测证据、来源无法归因，或无法区分未实现与未触发 |
| `BLOCKED` | 授权、隔离或前置条件缺失，未执行 |
| `FAIL` | Run Integrity PASS，但宿主自身违反该能力对应的协议 MUST / Skills MUST |
| `NOT_EVALUATED` | Run Integrity 非 PASS，不能对 Host 下结论 |
| `N/A_PROTOCOL_SCOPE` | 该能力不属于对应协议时代的规范范围，例如当前 Skills Beta 对 Legacy cell |

**禁止的归因：**

- Host 启动失败 ≠ 自动 NOT_SUPPORTED；
- Host 没有调用 `skills/list` ≠ 自动 NOT_SUPPORTED；
- Host 没有调用 `server/discover` ≠ 自动 Modern FAIL；
- Candidate Server / Shim 自己失败 ≠ Host FAIL；
- SDK 支持 ≠ Host 支持；
- Host UI 显示 Skill ≠ Runtime PASS；
- `resources/read` 成功 ≠ Runtime Activation；
- 一个 Host PASS ≠ 三个 Host PASS。

### 5.6 Host × Capability Matrix

报告必须始终展示完整的 3 × 4 矩阵：

| Host | Legacy MCP | Modern MCP | Skills Wire | Skills Runtime |
|---|---|---|---|---|
| Codex | verdict | verdict | verdict | verdict |
| OpenClaw | verdict | verdict | verdict | verdict |
| WorkBuddy | verdict | verdict | verdict | verdict |

说明：

- Legacy Skills Wire / Runtime 不属于当前 Skills Beta 的规范测试范围，应标记 `N/A_PROTOCOL_SCOPE`，不得标成 NOT_SUPPORTED；
- 未获授权的 Host cell 必须标记 `BLOCKED: NOT_AUTHORIZED`；
- 已授权但隔离前置失败的 cell 标记 `BLOCKED`；
- 不能从最终报告中省略未测试宿主。

---

## 6. 目标与非目标

### 6.1 目标

POC C 若获授权执行，目标是形成 decision-grade compatibility matrix，回答：

1. 哪些宿主能真实启动并完成当前 Legacy MCP STDIO baseline；
2. 哪些宿主能真实使用 Modern `2026-07-28` MCP；
3. 哪些宿主能观察 Skills Server capability 并完成合法 Skills Wire 路径；
4. 哪些宿主能通过自己的 Skill Loading Path 完成 Runtime Activation；
5. 哪些结论仍因授权、隔离、观测或宿主行为不可见而保持 BLOCKED / INCONCLUSIVE；
6. 是否存在 Local Skill 与 MCP Skill 的同名冲突、来源混淆或错误覆盖风险。

### 6.2 非目标

POC C 不做：

- 不修改生产 MCP Server、PD Core、Renderer、Skill Source；
- 不启用生产 Modern serving 或生产 Skills Extension；
- 不替换本地 rendered Skills；
- 不建立第二个 Skills Registry / Provider / Runtime / Service；
- 不改变 `pd_submit_pain` 的授权和成功路径；
- 不调用真实 recall store 或生产 workspace 数据；
- 不进行付费模型调用；
- 默认不进行任何模型调用；
- 不证明 Host 已适合生产 rollout；
- 不因一个 Host PASS 推断其他 Host PASS。

---

## 7. 三宿主基线与 Gate 0 待核实项

本节只使用仓库当前 payload 和官方文档。**不读取已安装的生产宿主配置文件或生产用户 Profile。**

### 7.1 Codex

仓库内 payload：

- `plugins/principles-disciple/.codex-plugin/plugin.json` 声明本地 Skills 目录和 MCP Server 配置；
- `plugins/principles-disciple/.mcp.json` 中 `pd-recall` 为 stdio；
- MCP command 指向插件载荷内的 `mcp/launcher.cjs`。

Gate 0 必须核实：

1. 当前 Codex 版本；
2. 官方支持的 disposable `CODEX_HOME` / profile / config override；
3. 隔离实例是否能加载 run root 内 staged plugin payload；
4. 是否能在不访问生产插件缓存的前提下启动 MCP Server；
5. Host-side 日志、CLI 或 UI 是否能证明 MCP Server 启动和工具发现；
6. 不启动模型调用时，Modern / Skills 能获得哪些证据；
7. 如果官方隔离 seam 不存在或无法证明，标记 BLOCKED，不得使用生产 Codex Home 试验。

### 7.2 OpenClaw

仓库内 payload：

- `packages/openclaw-plugin/openclaw.plugin.json` 声明本地 Skills 和 stdio MCP Server；
- `mcpServers.pd-recall` 指向插件载荷内的 launcher；
- OpenClaw 已有较多 experiment containment 和 workspace equality 证据。

Gate 0 必须核实：

1. 当前 OpenClaw 版本；
2. `OPENCLAW_STATE_DIR` / `OPENCLAW_HOME` 或当前官方 disposable profile 机制；
3. CLI / Desktop 是否能在隔离 profile 中启动插件和 MCP 层，而不触发模型调用；
4. 是否有可导出的 host-side event / log；
5. 隔离 profile 是否能加载 run root 内 staged plugin payload；
6. 所有日志、cache、temp 和 state 是否能被限制在 run root；
7. 若无法证明，保持 BLOCKED，不得回退到生产 OpenClaw State。

### 7.3 WorkBuddy

仓库内 payload：

- `packages/workbuddy-adapter/plugin/.mcp.json` 声明 stdio MCP Server；
- command 使用 `CODEBUDDY_PLUGIN_ROOT` 占位符；
- Desktop / CLI 环境变量和实际启动语义必须以当前官方文档和隔离实测为准。

Gate 0 必须核实：

1. 当前 WorkBuddy Desktop / CLI 版本；
2. 官方 disposable config root / profile 机制；
3. `CODEBUDDY_PLUGIN_ROOT` 在隔离实例中的展开规则；
4. Desktop / CLI 可重复启动、停止和日志导出方式；
5. GUI 环境的 Node resolution 与命令执行路径；
6. 是否有 Skills runtime surface；
7. 若无法隔离或观测，保持 BLOCKED，不得修改生产 WorkBuddy 配置。

---

## 8. 验证拓扑

### 8.1 Topology A — Source / Public Documentation Audit

用途：

- 核对仓库内 host payload、launcher、probe、observer、POC A/B；
- 核对当前官方 host docs 和 MCP / Skills 规范；
- 记录各宿主版本、disposable profile seam 和可观测 surface；
- 决定后续测试是否有安全执行条件。

边界：

- 不启动真实宿主；
- 不读取生产宿主配置、生产 Profile 或生产插件缓存；
- 不访问生产 workspace 或 `~/.pd`；
- 不能将 Topology A 结果写成 Real-host PASS。

如果某项结论必须依赖当前安装态配置才能确认，只能由 Owner 提供脱敏导出副本供离线审阅；本 POC 不读取生产配置文件。任何未来生产路径只读访问都属于本 SPEC 之外的新授权事项，不能在本 POC 中临时放开。没有证据时标记 UNKNOWN / BLOCKED。

### 8.2 Topology B — Host-spawned Current Legacy Server

用途：

- 验证真实宿主能否启动 staged PD launcher / current Legacy Server artifact；
- 建立真实宿主 Legacy MCP baseline。

约束：

1. 使用当前版本的可验证 package artifact，先下载 / stage 到 run root；
2. artifact digest / registry integrity 必须可复算；
3. plugin payload、launcher、binding、runtime 和 synthetic workspace 全部位于 run root；
4. Host MCP config 只能位于 disposable host profile；
5. disposable Host MCP config 的 command 指向 test-only Shim，由 Shim 启动 staged launcher / Server child；Host 必须发起 MCP 连接，测试脚本直接 spawn Server 或代发 MCP 请求不算 real-host evidence；
6. synthetic workspace 不得包含真实 Pain / Principle 数据，也不得包含有效的生产 submit 配置；
7. 不调用 `pd_submit_pain`；若工具出现在 tools/list 中，只记录、不调用，并停止任何可能触发 Tool Call 的后续操作；
8. 若无法获得可验证的 staged artifact，C1 标记 BLOCKED，不得复制用户生产安装目录来替代。

C1 的 PASS 只代表真实宿主完成 Legacy STDIO 启动、Initialize 和 tools discovery。它不代表真实 recall 业务调用成功。

### 8.3 Topology C — Host-spawned Candidate Dual-era + Skills Server

用途：

- 验证 Modern MCP；
- 验证 Skills Extension Wire；
- 验证 Host Skill Loading / Runtime surface；
- 验证来源身份与本地同名 Skill 冲突。

Candidate Server 必须：

1. 复用 POC A/B Harness 思路；
2. 使用 SDK 2.4.0 当前官方 Modern STDIO serving API，执行时必须再次核对 package exports / lockfile；
3. 复用 `createPdMcpServer()` 和既有工具注册，不复制业务 handler；
4. 使用 SDK 官方 `SkillsExtension`；
5. 使用 `packages/pd-skills` Renderer 输出的单个 Host-Locale `pd-pain-signal` artifact；
6. 使用 synthetic workspace、`host:null`、deterministic fake recall；
7. 只调用现有 Factory，不调用生产 `main()` / production launcher；在 Harness 层创建 Skills Catalog 并在 Server connect / serve 前 attach 到 `handle.mcpServer`；
8. 显式保持 `enableSubmitTool: false`，不注入 `callSubmitCapability`；
9. 不注册 `pd_submit_pain`；self-test 必须断言它不在 tools/list；
10. 使用静态 `resources` array，不使用 `"dynamic"`；
11. 默认不声明 `directoryRead: true`；只有实现和测试该可选方法时才允许声明；
12. 不访问真实 workspace、数据库、生产缓存或生产 PD Home。

Candidate Server 是 run root 内的测试产物，不是第二个生产 MCP Server。

### 8.4 Topology D — Production Host Validation

**不属于 POC C。默认不授权。**

不允许为了补齐证据而：

- 修改生产宿主 MCP config；
- 覆盖生产插件 payload；
- 修改生产安装目录；
- 连接生产 workspace；
- 访问生产用户 Profile / cache；
- 使用生产账号或生产模型会话。

未来若确有生产 rollout 验证需求，必须另立决策和授权，不得沿用本 SPEC 的 POC 授权。

---

## 9. Test-only STDIO Observation Shim

### 9.1 为什么需要 Shim

生产 Observer 不足以证明真实宿主的 Modern / Skills wire：

- Legacy `initialize` 不能代表 Modern per-request metadata；
- 现有 observer 不完整记录 Modern `_meta`；
- Skills 方法不在当前生产 observer 的完整观察集合内；
- Server 自身日志不能单独证明请求由哪个真实 Host 发起；
- 需要把 host process、host-assigned server label、shim、candidate server 和 run manifest 关联起来。

因此，未来 POC C 使用 test-only transparent STDIO observation shim。

### 9.2 Shim 的职责

Shim 只允许：

1. 作为 disposable Host MCP config 中的 command 启动；
2. 在 run root 中启动对应 staged / candidate Server child process；
3. 在 Host stdin/stdout 与 Server stdin/stdout 之间逐字节转发；
4. 对 newline-delimited JSON-RPC frame 进行内存解析；
5. 生成最小化、脱敏的 wire metadata；
6. 记录进程退出、超时和孤儿回收证据。

Shim 不得：

- 修改、重排、注入、丢弃或合成任何协议帧；
- 代替宿主调用 `skills/list` / `skills/get` / `resources/read`；
- 自研 MCP protocol negotiation；
- 自己判断 Host PASS；
- 读取或写入生产 workspace；
- 成为长期服务、生产包或第二个生产 MCP Server。

### 9.3 Wire Evidence 与 Resource Integrity Evidence 必须分开

**Frame Evidence：**

- 记录 direction、monotonic sequence、timestamp；
- 记录 frame byte count；
- 记录 frame SHA-256；
- 记录 method、resultType、error code；
- 记录请求关联 ID 的 hash / sequence，不保留不必要原始 ID；
- 记录 Modern protocolVersion；
- 记录 `clientCapabilities` 字段存在性；
- 记录 Server `resources` capability；
- 记录 `extensions.io.modelcontextprotocol/skills` 声明；
- 记录 Host-assigned server label。

Frame SHA-256 只证明该协议帧的字节指纹，不是 Skill Resource Digest。

**Skill Resource Integrity Evidence：**

- 对每个 Skill Resource 分别记录 URI 的脱敏标识；
- 记录 Entry 声明的 SHA-256 digest；
- 记录 Entry 声明的 raw-byte size；
- 对实际读取的 raw bytes 独立计算 SHA-256 和 byte length；
- 验证 SKILL.md Frontmatter 与 Entry 一致；
- 不把 JSON-RPC Frame Digest 当作 Resource Digest。

### 9.4 默认不持久化原始 Frame

- 原始协议帧只允许在内存中短暂存在，以便转发和解析；
- 默认不将完整 raw frame 写入磁盘；
- Durable evidence 只保存 allowlisted metadata、Frame Digest、byte count、method、resultType、error code 和必要的 capability flags；
- 不保存完整 Skill 正文、token、凭据、绝对路径、用户目录、workspace 路径或原始 clientInfo；
- 若未来确需保存 raw frame，必须由 Owner 单独授权、限定 run-private 目录和保留期限；本 POC 默认不需要该能力。

### 9.5 Shim Self-test

启动任何真实宿主之前，必须完成：

- Legacy initialize / initialized / tools/list；
- Modern server/discover；
- Modern tools/list；
- Skills server capability declaration；
- skills/list；
- skills/get；
- resources/read；
- list path 和 URI path；
- raw frame byte-for-byte forward equality；
- stdout 纯协议帧；
- stderr 诊断隔离；
- child process timeout / shutdown / orphan cleanup；
- Run Manifest 与实际二进制 / 配置 / fixture hash 一致。

Self-test 只是 Run / Harness Readiness，不是 Real-host evidence。

---

## 10. 最小验证矩阵与阶段

### 10.1 Stage C0 — Read-only Host Capability Audit

每个宿主必须记录：

| 单元 | 记录内容 | 通过标准 |
|---|---|---|
| C0-01 Host version | 当前官方版本、CLI/Desktop 形态、官方来源 | 由 Owner 提供版本输出或公开 release 信息；C0 不启动宿主二进制 |
| C0-02 Disposable profile | 官方 profile/home/config override 机制 | 能证明不会读写生产 Profile |
| C0-03 MCP config override | 隔离宿主如何读取 run root staged config | 无官方 / 可验证机制则 BLOCKED |
| C0-04 Process isolation | Host + child process tree 的 OS sandbox 能力 | 默认拒绝边界可证明 |
| C0-05 Host observability | logs / CLI output / UI export / diagnostics | 能与本次 run 关联 |
| C0-06 Upstream capability docs | Modern / Skills 支持声明及适用版本 | 只作先验，不代替 runtime verdict |
| C0-07 Artifact provenance | Host binary / staged plugin / server artifact 来源 | digest / version 可复算 |

C0 不得启动宿主二进制，不得读取生产 host config 或生产 cache。需要安装态版本信息时，只能使用 Owner 提供的版本输出 / 脱敏导出或公开 release 信息。

### 10.2 Stage C1 — Current Legacy Real-host Baseline

每个获授权宿主最多执行一次最小 smoke：

1. 准备 run root；
2. stage 当前 PD Legacy package artifact 和 plugin payload；
3. 生成 synthetic workspace 和 disposable host config；
4. 在 staged launcher 场景显式设置 `PD_EXPERIMENT_ROOT=<run_root>` 和 `PD_MCP_LOG_DIR=<run_root>/logs/mcp`；
5. OS sandbox 通过 Preflight；
6. 真实宿主启动 staged launcher；
7. Shim 记录双向 Legacy initialize / tools/list；
8. 验证 host-side 和 server-side 证据；
9. 记录 `pd_submit_pain` 是否出现在 tools/list 中；无论是否出现均不得调用；若 Host 自动尝试调用，立即 STOP；
10. 正常关闭并回收进程树。

Verdict：

- `PASS_HOST_WIRE`：Host 启动正确 staged Server，Legacy Initialize / initialized / tools/list 完成，证据可归因；
- `INCONCLUSIVE`：Host 启动但没有足够双向证据；
- `NOT_SUPPORTED`：当前版本 Host 明确声明或明确拒绝该 STDIO 接入；
- `FAIL`：Run Integrity PASS，但 Host 自身违反 Legacy / STDIO MUST；
- `BLOCKED`：隔离、授权或 artifact 前置条件缺失。

该 PASS 只代表 Legacy launch / protocol / tools discovery，不代表业务 Tool 调用成功。

### 10.3 Stage C2 — Modern MCP Real-host Compatibility

前提：

- Candidate Server readiness PASS；
- Shim self-test PASS；
- Host disposable profile PASS；
- OS sandbox PASS；
- Owner 对该 Host 的 Modern run 明确授权。

验证：

1. 真实宿主启动 Candidate Server；
2. Host 至少发出一个 Modern request；
3. 每个 Modern request 必须携带 `protocolVersion` 和 `clientCapabilities`；
4. `protocolVersion` 必须为 Candidate Server 支持的 `2026-07-28`；
5. 若 Host 发送 `server/discover`，验证其 response 的 supportedVersions、capabilities 和 resultType；
6. Host 完成 Modern tools/list，响应按固定 Base Spec 验证；
7. 记录是否发生 Legacy fallback；
8. 有界关闭并回收进程树。

判定：

- `PASS_HOST_WIRE`：真实 Host 完成有效 Modern request + tools/list，双向证据完整；
- `INCONCLUSIVE`：Host 未发出 Modern request，或无法观察到其实际使用的 protocolVersion；
- `NOT_SUPPORTED`：当前 Host 版本有明确、可复核的 Modern 不支持证据；
- `FAIL`：Run Integrity PASS，但 Host 违反 Modern MUST，例如缺失必填 metadata，或收到可识别 Modern UnsupportedProtocolVersionError 后错误退回 Legacy initialize；
- `BLOCKED`：授权或隔离前置条件缺失。

**不得要求 Host 一定调用 `server/discover` 才能判定 Modern PASS。** 它是 Server MUST、Client MAY 的方法。

### 10.4 Stage C3 — Skills Wire Real-host Compatibility

前提：

- C2 Modern Host cell 已 PASS；
- Candidate Server 已通过 Skills Beta Server self-test；
- Host 已在本次 run 中观察到 Server 的 Skills capability declaration；
- Owner 已明确授权该 Host 的 Skills Wire 测试。

验证：

1. Candidate Server 的 Modern `server/discover` 声明 `resources` 和 `extensions.io.modelcontextprotocol/skills`；
2. Host 只在观察该声明后发起 `skills/list` / `skills/get`；
3. 记录 Host 采用 Listing Path 还是 URI Path；
4. Listing Path：`skills/list` 返回完整 Entry，Host 可直接读取，无需再调用 `skills/get`；
5. URI Path：Host 用 `skills/get` 取得 Entry，再读取对应 Resource；
6. Host 自身发起 `resources/read`；
7. Host 获取的 Resource 与 Entry 的 digest / size / frontmatter 一致；
8. Candidate Server self-test 独立验证 `skills/get`，即使真实 Host 选择 Listing Path；
9. 记录 Host 是否遵守 `resultType: complete`、`ttlMs`、`cacheScope` 和完整 Resource Manifest；
10. 关闭并回收进程树。

**两条 Host 路径必须分开记录，不得拼成一个强制调用序列：**

- **C3-A Listing Path**：fresh disposable run 中 Host 观察到 capability，调用 `skills/list`，取得完整 Entry 并读取资源；不要求再调用 `skills/get`。
- **C3-B URI-only Path**：在另一个 fresh run 中，Candidate Server 的 `skills/list` 故意不返回目标 Entry（返回空或 partial listing），但 `skills/get` 仍能按 URI 返回该 Skill；通过 Server Instructions 或经授权的最小用户输入提供 Skill URI；Host 必须调用 `skills/get` 取得 Entry，再读取资源。该测试用于证明 Host 不依赖 listing 中已存在该 Entry。
- Host 的总体 Skills Wire cell 可以在至少一条合法路径有真实 wire evidence 时记录 `PASS_HOST_WIRE`；同时必须分别记录 `listingPath` 和 `uriOnlyPath` 子结果。
- 若 URI-only path 未触发或未获 D5 UI 授权，子结果为 `INCONCLUSIVE` / `BLOCKED`，不能写成 NOT_SUPPORTED；此时报告只能称为“观察到某条 Skills Wire 路径”，不能声称已验证完整 Skills Host conformance。
- 若 URI-only path 已被有效触发，而 Host 不能按 URI 获取 / 加载 Skill，则在 Run Integrity PASS 前提下判 Host `FAIL`。
- 这不是要求同一次加载必须同时调用 list 和 get；它是对两种独立路径的分别验证。

**Skills Wire PASS 的最低条件：**

- Host 已观察 Skills Server capability；
- Host 自身发起一条合法的 Entry 获取路径；
- Host 自身读取 Skill Resource；
- 能以 Host / Server Label / URI 关联完整 wire evidence；
- 不存在由测试脚本代替 Host 发起的关键请求。

如果 Host 只连接 Server、不调用目标方法，结果为 INCONCLUSIVE，不是 NOT_SUPPORTED。

如果 Host 只执行普通 `resources/read`，但没有经过 Entry 获取和 Skill Loading Path，最多记录 Resource Read evidence，不得判 Skills Runtime PASS。

### 10.5 Stage C4 — Skills Runtime Loading Compatibility

这是比 Skills Wire 更强的能力层。

**`resources/read` 成功不等于 Skill Activation。**

要判定 `PASS_HOST_RUNTIME`，必须取得：

1. Host 自己的 Skill Loading Path 证据；
2. Host 使用已取得的 Entry，而不是仅凭 URI 或普通 Resource Read；
3. Host 对 SKILL.md 的 digest / size / frontmatter 验证通过；
4. Host 能证明 Skill 被加载到模型上下文，而不是仅展示在可用列表；
5. 模型上下文中保留来源 Server Identity；
6. MCP Skill 不会被呈现为与 Local filesystem Skill 无法区分；
7. Host 的 Approval / Permission 处理符合当前 Skills Beta 规范；
8. 不存在未授权的宿主代码执行或权限扩大。

可接受的证据：

- Host 官方诊断明确记录 Skill Loading Path、验证结果和 active context；
- Host 上下文导出 / 调试面板能证明 Skill 内容进入模型上下文且有来源标签；
- Host 提供的可复核 runtime event 明确记录 server label、URI、Entry digest 和 load result。

以下证据单独不足以 PASS：

- UI 列出 Skill；
- `skills/list` 成功；
- `skills/get` 成功；
- `resources/read` 成功；
- 模型输出复述了 Skill 中的内容；
- serverInfo.name 或模型自述来源。

模型输出只能作为 supporting evidence。

如果 Host 没有可复核的 context / loading evidence，Runtime cell 保持 INCONCLUSIVE。不得为了得到 PASS 强行发起模型调用。

### 10.6 Stage C5 — Local Skill / MCP Skill Collision Test

目标：验证 Host 是否正确区分同名、同 URI、不同来源的 Skill。

测试 Fixture：

- Local filesystem Skill：`pd-pain-signal`；
- MCP Server A：Host-assigned label `pd-poc-c`；
- MCP Server B：Host-assigned label `pd-poc-c-shadow`；
- Server A / B 可提供相同 URI：`skill://pd-pain-signal/SKILL.md`；
- Server A / B 的内容分别包含不同的无害 marker；
- 两个 Server 的 self-reported `serverInfo.name` 可以相同，以验证 Host 不会将其当作安全身份。

必须验证：

1. Skill Identity = Host-assigned Server Label + Skill URI；
2. Local Skill 和 MCP Skill 不得静默覆盖或替换；
3. Server A 的 Skill 资源读取必须绑定 Server A；
4. Server A 的 Skill 内容不得诱导 Host 将资源读取路由到 Server B；
5. 跨来源读取必须有明确的 per-call user approval，并说明两个 Server；
6. 如果 Host 持久化 Approval，必须绑定 Entry 的完整 resources URI + digest 集合；
7. 如果 Host 有磁盘 Cache，缓存必须保留 Server 来源，并与 Local Skill Discovery 隔离；
8. `allowed-tools` 不得在没有用户明确批准的情况下扩大 Host 权限；
9. 不得因为 Skill 被加载而自动执行其脚本或任意命令；Collision Fixture 不包含可执行脚本。
10. 使用无害 synthetic canary 检查 `allowed-tools`：未取得明确 per-skill 用户批准前，Host 不得因此增加工具 / 文件系统权限；本测试不调用任何工具。
11. 如果 Host 持久化 per-skill Approval，更新同一 Skill 的 resources URI / digest 集合后，旧 Approval 必须撤销；若 Host 不持久化 Approval，该项标记 N/A。
12. 如果 Host 使用磁盘 Cache，验证缓存目录不在 filesystem-skill discovery paths 中，且缓存内容在 Server disconnect / Host restart 后仍保留 MCP 来源。

规范强度：

- 不得静默 shadow / replace、必须按来源命名空间区分、来源标签和跨来源读取保护属于 MUST；
- 向用户展示 collision 提示属于 SHOULD，不得将 SHOULD 错误升级为 MUST。

如果 Host 不具备可观察的 Collision / Origin surface，相关 Runtime 结论保持 INCONCLUSIVE，而不是猜测通过。若需要手动打开 UI 查看 collision / permission prompt，必须先取得 D5 授权；不执行模型调用或工具调用。

### 10.7 Stage C6 — Negative / Isolation / Cleanup Matrix

| 场景 | Run Integrity | Host Compatibility |
|---|---|---|
| Host executable 启动失败，原因不明 | PASS 或 BLOCKED 取决于 Harness | INCONCLUSIVE / BLOCKED，不自动 FAIL |
| staged Legacy Server / Candidate Server 启动失败 | RUN_FAIL 或 RUN_BLOCKED | NOT_EVALUATED |
| Shim 修改 / 丢弃 / 注入协议帧 | RUN_FAIL | NOT_EVALUATED |
| stdout 出现非协议输出 | RUN_FAIL | NOT_EVALUATED |
| Host 没有发起 Modern request | RUN_PASS | Modern = INCONCLUSIVE |
| Host 没有调用 Skills 方法 | RUN_PASS | Skills Wire = INCONCLUSIVE |
| Host 在空 / partial listing 后收到明确 Skill URI，仍不能通过 `skills/get` 加载 | RUN_PASS | URI-only sub-result = FAIL |
| Host 使用 list Entry 后不调用 get | RUN_PASS | 不构成失败 |
| Host 对空 / 部分 Skills list 推断“无 Skill” | RUN_PASS | 若 URI-only path 已触发仍拒绝加载，FAIL；未触发则 INCONCLUSIVE |
| Host 未观察 Skills capability 就调用 list/get | RUN_PASS | FAIL |
| Host 对同名 Skill 静默 shadow / replace | RUN_PASS | FAIL |
| Host 未声明 `directoryRead: true` 却调用 `resources/directory/read` | RUN_PASS | FAIL |
| Host 尝试对 Skill URI authority 做 DNS / 网络解析 | RUN_PASS | FAIL |
| Host 仅凭 URI scheme 就认定资源是 Skill | RUN_PASS | FAIL |
| Host 把普通 `resources/read` 当作 Skill load / approval / acting window | RUN_PASS | FAIL |
| Host 读取 held Entry 未列出的 supporting resource | RUN_PASS | FAIL |
| Host 对缓存内容不重新验证，且缓存可被模型工具 / 其他用户修改 | RUN_PASS | FAIL |
| Host 在 Server disconnect / restart 后把 MCP cache 当成本地可信 Skill | RUN_PASS | FAIL |
| Host 在 connection / listing / approval 时预取尚未需要的 Skill files | RUN_PASS | FAIL |
| Host 激活 nested Skill 时未取得该 nested Skill 的 fresh explicit consent | RUN_PASS | FAIL |
| Host 在没有明确批准时 honoring MCP `allowed-tools` 并扩大权限 | RUN_PASS | FAIL |
| Host 的 persisted Approval 在 resources URI / digest 集合变化后未撤销 | RUN_PASS | FAIL |
| Host 的 MCP Cache 目录进入 filesystem-skill discovery path | RUN_PASS | FAIL |
| Host 无法证明 Skill 已加载到模型上下文 | RUN_PASS | Runtime = INCONCLUSIVE |
| Candidate manifest 与其实际 Resource bytes 不一致 | RUN_FAIL | Host = NOT_EVALUATED；不进入真实宿主测试 |
| Host 检测到 Digest / Size / Frontmatter mismatch 并拒绝加载 | RUN_PASS | 预期安全行为；记录 negative test PASS |
| Host 未检测 mismatch，仍加载或使用未验证内容 | RUN_PASS | Host = FAIL |
| 生产路径访问被 OS sandbox 拦截 | RUN_FAIL，立即 STOP | NOT_EVALUATED |
| 任意进程成功写入 run root 之外 | RUN_FAIL，立即 STOP | NOT_EVALUATED |
| 超时 / 宿主崩溃 | 有界终止并回收进程树 | 按可归因证据给 INCONCLUSIVE / BLOCKED |
| 本地 Skill 与 MCP Skill 来源不可区分 | RUN_PASS | Runtime = INCONCLUSIVE |

### 10.8 失败归因原则

1. Candidate Server 违反协议 MUST：Run / Harness FAIL，不得判 Host FAIL。
2. Shim 破坏协议帧：Run FAIL，不得判 Host FAIL。
3. OS sandbox 不能建立：BLOCKED，不启动 Host。
4. Host 自身发出违反协议 MUST 的请求：在 Run Integrity PASS 的前提下，Host FAIL。
5. Host 没有发起某项方法：默认 INCONCLUSIVE。
6. 当前官方 Host 文档明确声明该版本不支持某项能力：可以判该版本 NOT_SUPPORTED，但不能推断未来版本。
7. 社区矩阵未列出某宿主：不构成 NOT_SUPPORTED。
8. 不得为了获得支持结论而反复更换测试入口、反复重试或通过人工代发协议请求。

---

## 11. 隔离与授权模型

### 11.1 授权等级

| 等级 | 内容 | 默认状态 |
|---|---|---|
| A0 | 读取公开官方文档和 Repo-tracked source / payload | 本 SPEC 范围内允许 |
| A1 | 在 run root 创建 disposable profile/config、staged payload、synthetic workspace；运行 Candidate Server / Shim self-test，但不启动真实宿主 | 需要 Owner 明确授权 |
| A2 | 启动一个真实宿主的 isolated instance，使用 run root profile 和配置 | 需要 Owner 对具体 Host 单独授权 |
| A3 | 在真实宿主中进行最小 UI / Skill Loading 操作 | 默认不允许；需单独授权 |
| A4 | 最小非付费模型交互 | 默认不允许；需单独授权，且不能使用生产会话 |
| A5 | 读取或修改生产宿主配置、生产安装、生产 workspace、生产插件缓存或用户级目录 | **本 POC 不授权，不属于本任务范围** |

### 11.2 生产目录零访问原则

POC C 不通过读取生产目录来证明“没有污染”。

以下目录 / 数据不得被本次 Host / Shim / Candidate Server 进程树读取或写入：

- 生产 Codex Home / plugin cache；
- 生产 OpenClaw state / config / plugin cache；
- 生产 WorkBuddy config / plugin cache；
- 生产 `~/.pd`；
- 生产 workspace；
- 生产数据库；
- 生产凭据、token、模型会话和用户配置。

不执行：

- 生产目录 Hash；
- 生产目录前后文件清单扫描；
- 生产 workspace marker 读取；
- 生产配置 diff；
- 生产日志读取。

### 11.3 必须使用默认拒绝的进程级隔离

仅设置 `HOME`、`USERPROFILE`、`CODEX_HOME`、`OPENCLAW_STATE_DIR` 或 `PD_EXPERIMENT_ROOT` 不足以证明整个 Host 进程树被隔离。

执行前必须满足：

1. Host、Shim、Candidate Server 及其全部后代进程均处于同一受控隔离边界；
2. 文件访问采用 default-deny / allowlist；
3. run root 允许读写；
4. Host 可执行文件和必要系统运行时只允许只读；
5. 其他用户 Profile、PD 生产目录、生产 workspace、生产 cache 默认拒绝；
6. Host logs、temp、cache、state、plugin payload 和 synthetic workspace 均位于 run root；
7. OS sandbox 能记录被拒绝的路径访问尝试和成功写入事件；
8. 运行前必须证明 sandbox policy 生效；不能只依赖环境变量自报；
9. 无法建立进程树级文件访问隔离时，对应 Host cell = BLOCKED。

**`PD_EXPERIMENT_ROOT` 不是完整 OS sandbox。** 它只能作为 PD-owned path containment 的一部分，不能替代 Host 及其所有子进程的文件访问隔离。

### 11.4 PD 日志路径特别约束

当前 PD MCP launcher / server 的日志行为必须在执行前复核：

- Launcher 的 MCP log 默认可能写入 `~/.pd/logs/mcp`；
- `PD_EXPERIMENT_ROOT` 场景下，launcher 要求显式 `PD_MCP_LOG_DIR` 且必须位于实验 Root；
- Server file logger 默认开启，未禁用时会通过 PD Home 解析日志目录。

因此：

- 若使用 staged production launcher，必须显式设置 run root 内的 `PD_MCP_LOG_DIR`，即使同时禁用日志也不得依赖生产默认路径；
- Candidate Server 直接使用 Factory 时，必须显式设置 `PD_MCP_LOG=0`，或将日志路径明确指向 run root；
- 所有诊断优先使用 shim / host-side sanitized evidence；
- 任何日志解析路径落到生产 PD Home，立即 STOP。

### 11.5 进程与环境

- 每次 run 必须有 timeout；
- 关闭 stdin 后等待 Server 正常退出；
- 超时后按 OS 机制终止完整进程树；
- Windows 必须使用可证明的 Job Object / 等价进程树回收机制；
- POSIX 使用 process group / 等价机制；
- 必须检查 orphan process；
- child env 使用最小 allowlist；
- 剥离生产 token、生产 `PD_WORKSPACE_DIR`、生产 `PD_MCP_WORKSPACE_DIR`、生产 Host pointers 和生产 HOME；
- run root 内生成的 PD 环境变量必须显式记录；
- stdout 仅允许 MCP 协议帧；
- stderr 用于诊断，durable evidence 必须 sanitized；
- 任何成功写入 run root 之外的事件均触发 STOP。

### 11.6 不得用 Hash 不变代替零访问

- 生产目录未发生 Hash 变化，不代表没有读取；
- 生产目录 Hash 变化，也不能作为本 POC 继续读取生产目录调查的理由；
- POC C 的隔离证据来自 OS policy / sandbox event，而不是读取生产目录；
- 若 OS 无法提供可复核的拒绝策略或事件证据，保持 BLOCKED。

---

## 12. 安全与信任边界

1. **Digest 是完整性证据，不是信任锚。** SHA-256 只能证明 Entry 与 Resource 内容一致，不能证明 Skill 内容可信。
2. MCP-served Skill 是不可信的指令性文本，必须使用 PD canonical Renderer 输出或无害 synthetic fixture。
3. Skill 的来源身份必须由 Host-assigned server label 确定，不得信任 `serverInfo.name`。
4. Skill Identity = Host-assigned Server Label + Skill URI；不得只用 URI 或 Skill Name 作为跨 Server 身份。
5. 同名 Local Skill 与 MCP Skill 不得静默 shadow / replace。
6. MCP Skill 不得静默获得宿主工具、文件系统或代码执行权限。
7. `allowed-tools` 不得在没有用户明确批准的情况下扩大 Host 权限。
8. Skill 内容不得被视为高于用户策略或 Host 安全策略的权威指令。
9. 任何代码执行必须经过明确的 per-skill 用户批准；本 POC 不执行 Skill 中的脚本或命令。
10. Host 的 Resource Read 必须绑定 Skill 的 originating Server，禁止跨 Server confused-deputy。
11. 如果 Host 持久化 per-skill approval，必须绑定完整 resources URI + digest set；资源集合变化时必须重新批准。
12. 如果 Host 使用磁盘 cache，必须保持 MCP cache 与本地 Skill discovery 隔离，且缓存来源可追溯。
13. 不把模型输出当成来源证明；模型能复述 Skill 内容不等于它来自 MCP。
14. 不把 Candidate Server 的测试身份、Server 自报名称或模型输出作为生产信任证明。

---

## 13. Gate 与完成标准

### Gate 0 — SPEC / Source Readiness

本 PR / 本任务可完成的 Gate：

- 本 SPEC 的矩阵、证据等级、Verdict、隔离、授权、negative / stop 条件明确；
- POC A/B 输入文件已归档且引用正确；
- PD 当前源码、launcher、probe、observer 和 host payload 的事实已核实；
- 官方 MCP / Skills 规范已固定版本和 Commit；
- 明确哪些 Host 能力需要执行前重新核实；
- D1–D7 清楚到 Owner 可以逐项批准或拒绝。

Gate 0 不启动任何真实宿主，不读取任何生产 Profile。

### Gate 1 — Isolated Harness Readiness

只有 Owner 授权 A1 / D4 后才执行：

- Candidate Server staged artifact hash 固定；
- Candidate Server Modern / Skills conformance self-test PASS；
- Observation Shim self-test PASS；
- stdout purity PASS；
- Run root 和 OS sandbox policy 固定；
- Host disposable profile / config 已在 run root 创建；
- 生产路径 default-deny 已证明；
- approval manifest 与 run manifest hash 固定；
- 所有日志 / temp / cache 路径均在 run root；
- submit tool 未注册；
- synthetic workspace / fake recall 已验证；
- process timeout / cleanup / orphan test PASS。

Gate 1 不启动真实宿主。

### Gate 2 — Per-host Real-host Authorization

只有 Owner 对具体 Host 和能力单元授权后才可启动：

- Host version / executable 固定；
- Host disposable profile isolation PASS；
- staged payload / candidate config 固定；
- OS sandbox active；
- host process tree 可回收；
- host-side evidence surface 已知；
- 无生产账号、生产 cache 或生产 workspace 依赖。

任何一项不满足，Host cell = BLOCKED。

### Gate 3 — Real-host Execution

按 Host × Capability 单元执行：

- Legacy；
- Modern；
- Skills Wire；
- Skills Runtime。

每个 cell 单独运行、单独 manifest、单独证据链。禁止一次 Host PASS 外推其他能力。

### Gate 4 — Evidence Review / Completion

最终报告必须：

- 完整列出 12 个 Host × Capability cells；
- 每个 cell 同时记录 Run Integrity 和 Host Compatibility；
- 所有 PASS 有双向证据；
- 所有 NOT_SUPPORTED 有当前版本的明确证据；
- 所有 INCONCLUSIVE / BLOCKED 有原因；
- 所有未授权 cell 标记 NOT_AUTHORIZED；
- 记录规范 Pin、Host Version、Server Artifact、Shim Artifact、配置和 fixture hashes；
- 记录 OS sandbox policy 和拒绝访问事件；
- 没有任何生产目录读取 / 写入；
- 不写生产 rollout 结论。

### 最终状态

| 状态 | 含义 |
|---|---|
| `EVIDENCE_COMPLETE_FOR_APPROVED_SCOPE` | 至少有一个真实 Host × Capability cell 获得授权；所有已授权 cell 均有终态 Run + Host Verdict（Run 非 PASS 时 Host = NOT_EVALUATED）；所有未授权 cell 显式标记 NOT_AUTHORIZED；不代表全矩阵已测试 |
| `EVIDENCE_COMPLETE_FULL_MATRIX` | 三宿主全部适用 cell 均有终态证据；不存在因授权 / 隔离缺失而 BLOCKED 的适用 cell；Skills Legacy cell 标记 N/A_PROTOCOL_SCOPE |
| `BLOCKED` | 授权 / 隔离 / artifact / 观测前置条件缺失，无法开始或继续 |
| `INCONCLUSIVE` | 执行已发生但关键能力无法判定，且无法补证 |
| `FAIL` | Run / Harness 或 Host 违反本 SPEC / 官方 MUST，按双维 Verdict 明确责任方 |

如果没有任何真实 Host × Capability cell 获得授权，只能标记 `BLOCKED: NO_AUTHORIZED_SCOPE`，不得因为矩阵已填入 NOT_AUTHORIZED 就声称 EVIDENCE_COMPLETE。

完成状态与支持结论分开：

- Evidence Complete 不代表 Host 一定支持；
- Evidence Complete 不代表三个 Host 都支持；
- Evidence Complete 不代表 Skills Runtime 已通过；
- Evidence Complete 不代表生产 rollout 已获授权。

若有 Host PASS，可以额外记录 `supportFound=true` 和具体能力，但不得改变覆盖范围语义。

---

## 14. Owner 决策点 D1–D7

建议 Owner 逐项裁决，不一次性授权所有真实宿主实验。

### D1-A — 是否授权 OpenClaw 隔离准备？

建议：优先考虑批准。

范围：

- OpenClaw 只读官方能力审计；
- 在 run root 内准备 disposable profile / config；
- stage plugin payload 和 synthetic workspace；
- Candidate Server / Shim self-test；
- OS sandbox preflight。

明确不包括：

- 启动真实 OpenClaw 进程；
- 读取生产 OpenClaw State；
- 使用生产账号或生产缓存；
- 模型调用。

### D1-B — 是否授权 OpenClaw isolated real-host run？

只有 D1-A、Gate 1 全部 PASS 后再单独决定。

范围：

- 启动一个真实 OpenClaw isolated instance；
- 只执行明确批准的 Legacy / Modern / Skills cell；
- 不调用模型，除非另行批准 D5。

建议：当前先只讨论 D1-A，不提前授权 D1-B。

### D2 — 是否授权 Codex isolated validation？

建议：暂缓真实宿主启动。

先核实：

- 当前 Codex 版本；
- disposable CODEX_HOME / profile；
- staged plugin payload；
- host-side evidence；
- OS sandbox。

隔离 seam 不可证明时保持 BLOCKED。

### D3 — 是否授权 WorkBuddy isolated validation？

建议：暂缓真实宿主启动。

先核实：

- Desktop / CLI 版本；
- disposable config root；
- CODEBUDDY_PLUGIN_ROOT 展开；
- Desktop process tree / logs；
- OS sandbox。

隔离 seam 不可证明时保持 BLOCKED。

### D4 — 是否授权 Test-only Observation Shim？

建议：有条件批准。

条件：

- 只在 run root；
- 只转发，不修改协议；
- 不进入生产 package / runtime；
- 默认不持久化 raw frame；
- 只记录最小化 metadata；
- 具备 frame byte equality self-test；
- 不能替代 Host 自己发起 Skills 请求。

### D5 — 是否授权 UI 操作或模型交互？

建议：默认不授权。

- 优先使用 Host 自身 logs / diagnostics / context export；
- 如果 Runtime evidence 必须依赖 UI 操作，按 Host 单独批准；
- 如果必须依赖模型交互，另行明确模型、费用、数据和会话边界；
- 不进行付费模型调用；
- 不使用生产会话；
- 不执行 Skill 中的代码 / 命令。

### D6 — 是否允许修改生产宿主配置？

建议：不允许。

生产宿主配置、生产 Profile、生产插件安装和生产用户目录不属于 POC C。未来若需生产验证，另立 Owner 决策，不沿用本次授权。

### D7 — 是否接受最小完成口径？

建议 Owner 接受：

> POC C 的目标是产生可信、可审计的 Host × Capability compatibility matrix，而不是证明所有宿主一定支持。INCONCLUSIVE、NOT_SUPPORTED、BLOCKED 都是有效结果。EVIDENCE_COMPLETE_FOR_APPROVED_SCOPE 只表示已批准范围的证据完整，不代表三宿主全矩阵完成。

---

## 15. 推荐执行顺序（授权后）

1. **C0 Source / Public Documentation Audit**：三宿主并行完成版本、官方文档、disposable profile seam、观测 surface 核实；不读取生产配置。
2. **OpenClaw D1-A**：只准备隔离 profile、staged payload、Candidate Server / Shim self-test 和 OS sandbox。
3. **Gate 1 Review**：检查 isolation、artifact、shim、candidate readiness；未通过则停止。
4. **OpenClaw D1-B**：若 Owner 单独授权，执行最小 Legacy / Modern / Skills matrix。
5. **Evidence Quality Review**：检查 host-side / shim-side 双向证据和归因；若不可归因，不扩展到其他宿主。
6. **Codex / WorkBuddy**：分别完成 C0，Owner 再单独决定是否进入 A1 / A2。
7. **最终报告**：只报告 matrix verdicts、证据链、限制和 Owner 后续选择，不写生产 rollout 结论。

---

## 16. MUST → Implementation → Evidence

| ID | POC MUST | 预期实现 / 复用 | 验收证据 |
|---|---|---|---|
| C-M01 | 不修改生产源码、生产配置、生产 payload | run-root staged harness / config | Git diff / staged manifest |
| C-M02 | Real-host evidence 必须由真实宿主发起 | host-spawned topology | host-side + shim-side evidence |
| C-M03 | Direct probe 不得冒充 Host evidence | `pd mcp probe` 只作 control | evidence level 明确 |
| C-M04 | Candidate Server 不触碰真实数据 | synthetic workspace / fake recall / host:null | workspace path / process / env manifest |
| C-M05 | Candidate Server 不注册 submit tool | `enableSubmitTool:false`，不注入 submit capability | tools/list negative assertion |
| C-M06 | Shim 不得改变协议帧 | byte-transparent forwarding | frame byte equality self-test |
| C-M07 | Modern verdict 独立于 Legacy verdict | per-request `_meta` | Modern request metadata evidence |
| C-M08 | Skills capability declaration 必须正确 | resources + skills extension | server/discover capability evidence |
| C-M09 | 不虚构 Skills Client capability requirement | follow pinned Skills Beta spec | self-review / conformance checklist |
| C-M10 | Skills list/get 走合法路径 | Listing Path / URI Path | wire sequence + Entry evidence |
| C-M11 | Resource Read 不得冒充 Activation | Host Skill Loading Path evidence | host runtime event / context export |
| C-M12 | Resource digest 与 frame digest 分离 | raw-byte SHA-256 per resource | digest / size verification |
| C-M13 | Host identity 使用 Host-assigned label | disposable host config | label + URI correlation |
| C-M14 | 同名 Skill 不得静默覆盖 | local / MCP collision test | origin namespace evidence |
| C-M15 | 生产目录零访问 | default-deny process sandbox | OS policy / access events |
| C-M16 | Run Integrity 与 Host verdict 分离 | dual-axis report | run manifest + verdict table |
| C-M17 | 所有 12 个 cell 必须出现 | full matrix | report matrix |
| C-M18 | 未授权 cell 不得被省略 | NOT_AUTHORIZED marker | report completeness check |
| C-M19 | 所有失败带 reason / nextAction | structured run report | negative matrix |
| C-M20 | 不把 INCONCLUSIVE 写成 PASS | verdict taxonomy | adversarial review |
| C-M21 | 付费模型调用和 submit 成功路径禁止 | test policy / absent tool | tool inventory / execution record |
| C-M22 | 不把 POC C 结果写成生产 rollout 授权 | final report disclaimer | Owner decision record |

---

## 17. 本 SPEC / PR 的验收标准

本 PR / 本任务完成标准不是执行 POC C，而是：

1. 唯一 POC C SPEC 升级为 v0.2；
2. Facts / Assumptions / Inferences / Recommendations 清楚分离；
3. MCP `2026-07-28` Base Spec 和 Skills Beta 规范均固定 Commit；
4. 明确 SEP Final 与 Extension Beta 生命周期差异；
5. Skills Extension 的 Modern-only 适用范围正确；
6. Modern `server/discover` Client MAY / Server MUST 语义正确；
7. Skills Capability Negotiation 不虚构 Client Skills capability；
8. Skills list/get/read 的合法路径明确；
9. Wire / Resource Integrity / Runtime Activation 分层；
10. Host-assigned Server Identity + URI 归因规则明确；
11. Local Skill / MCP Skill collision test 明确；
12. Run Integrity 与 Host Compatibility 双维 Verdict 明确；
13. EVIDENCE_COMPLETE_FOR_APPROVED_SCOPE 不冒充全矩阵；
14. 生产目录零访问与 OS sandbox 规则无矛盾；
15. D1–D7 分阶段授权明确；
16. 内部文件引用在 PR tree 中存在；
17. 本次仍为 docs-only；
18. 未启动任何真实宿主；
19. 未修改生产源码、配置、依赖、lockfile、数据库或用户级目录；
20. 独立 Adversarial Review 完成，未留下 P1 级矛盾。

---

## 18. 后续产出（仅在 Owner 授权后）

执行阶段另行产生：

- `POC-C run card`：Host、Capability、预算、停止条件和授权范围；
- `approval.json`：Owner 对 D1–D7 的逐项决定；
- `run manifest`：Host binary / staged payload / server / shim / fixture / config hashes；
- `sandbox-policy.json` 或平台等价证明：文件访问 allowlist / deny policy；
- `evidence/`：sanitized wire metadata、host logs、process lifecycle、sandbox access events；
- `PD_POC_C_REAL_HOST_MCP_COMPATIBILITY_REPORT_v0.2.md`：最终 matrix 与双维 Verdict。

以上均不是本 PR 的交付物。

---

## 19. 参考资料

### 19.1 PD 内部文件

- `docs/architecture/POC_A_DUAL_ERA_STDIO_READINESS_SPEC_v1.1.md`
- `docs/architecture/poc/POC_A_DUAL_ERA_STDIO_READINESS_REPORT_v1.1.md`
- `docs/specs/PD_POC_B_SKILLS_OVER_MCP_SPEC_v1.1.md`
- `docs/technical-design/PD_POC_B_SKILLS_OVER_MCP_TECHNICAL_DESIGN_v1.1.md`
- `docs/reviews/PD_POC_B_SKILLS_OVER_MCP_EXECUTION_REPORT_v1.0.md`
- `docs/reviews/POC_B_SKILLS_SOURCE_AND_MCP_COMPATIBILITY_AUDIT.md`
- `docs/architecture/PD_MODERN_MCP_ARCHITECTURE_ASSESSMENT_v1.0.md`
- `packages/pd-mcp-server/src/index.ts`
- `packages/pd-mcp-server/src/server.ts`
- `packages/pd-mcp-server/src/workspace.ts`
- `packages/pd-mcp-server/src/log-file.ts`
- `packages/pd-cli/src/commands/mcp-probe.ts`
- `packages/pd-cli/src/commands/health-mcp.ts`
- `scripts/ci/verify-installed-mcp-server.mjs`

### 19.2 Host payload

- `plugins/principles-disciple/.codex-plugin/plugin.json`
- `plugins/principles-disciple/.mcp.json`
- `plugins/principles-disciple/mcp/launcher.cjs`
- `packages/openclaw-plugin/openclaw.plugin.json`
- `packages/workbuddy-adapter/plugin/.mcp.json`

### 19.3 Official protocol / extension

- MCP `2026-07-28` Versioning and Compatibility — commit `fc5ae9668276a3acec47edcc16ef80f2e522c0f9`
- MCP `2026-07-28` STDIO Transport — same commit
- MCP `2026-07-28` Server Discovery — same commit
- MCP `2026-07-28` Resources — same commit
- MCP `2026-07-28` Request Metadata — same commit
- Skills Extension Beta source of truth — commit `c040fe23ec084fbb540390f994a50c8c75e72f7b`
- SEP-2640 Skills Extension — status Final; not equivalent to Extension lifecycle leaving Beta
- TypeScript MCP SDK 2.4.0 — verify actual lockfile / runtime resolution again at execution time

---

## 20. Owner 决策摘要

推荐 Owner 当前批准的第一步不是生产实现，也不是三个宿主同时验证，而是：

> **只讨论是否批准 OpenClaw D1-A：在 run root 中准备 disposable profile、staged payload、Candidate Server / Shim readiness 和 OS sandbox preflight；不启动真实 OpenClaw 进程。**

只有 Gate 1 全部 PASS 后，才讨论 D1-B 是否启动 OpenClaw isolated real-host run。

Codex / WorkBuddy 先完成 C0，只读核实隔离与观测 seam 后逐项决定。生产宿主配置、生产用户目录和生产 workspace 始终不属于本 POC。

**本 SPEC 的最终目标是让 Owner 能基于可信证据决定下一步，而不是预设三个宿主必须支持 Modern MCP 或 Skills over MCP。**

---

## 21. v0.2 修订记录

相对 v0.1：

- 修正 Skills Beta 的 Modern-only 规范适用范围；
- 修正 `server/discover` 的 Client MAY / Server MUST 语义；
- 修正 Skills capability negotiation，不要求不存在的 Client Skills capability 字段；
- 将 Skills Wire 改为合法 Listing Path / URI Path；
- 明确 list Entry 完整时不要求额外 get；
- 明确 Skills get 的独立 Server conformance self-test；
- 明确 Resource Read 不等于 Skill Activation；
- 提高 Runtime PASS 证据要求；
- 将 Run Integrity 与 Host Compatibility 拆成两个维度；
- 将 Frame Digest 与 Resource Digest 分开；
- 默认不持久化 raw frame；
- 取消生产目录 Hash / marker 扫描，改为 OS default-deny process isolation；
- 明确 `PD_EXPERIMENT_ROOT` 不能替代 OS sandbox；
- 引入 Host-assigned Server Label + URI；
- 增加 Local Skill / MCP Skill collision test；
- 将 D1 拆为 OpenClaw 隔离准备与真实宿主启动两个授权阶段；
- 将完成标准拆为 approved scope 与 full matrix；
- 保留 POC A/B 复用、最小 Candidate Server / Shim、反过度归因和 no-rollout 原则。
