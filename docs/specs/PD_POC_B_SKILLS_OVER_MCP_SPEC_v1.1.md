# PD POC B — Skills over MCP 规范（SPEC）v1.1

> 版本：v1.1  
> 日期：2026-11-30  
> 状态：实施基线候选  
> 配套文档：`PD_POC_B_SKILLS_OVER_MCP_TECHNICAL_DESIGN_v1.1.md`

## 1. 执行摘要

POC B 验证：PD 能否复用现有 `pd-pain-signal` Skill 内容、Renderer、MCP Server Factory 和 POC A STDIO Harness，通过官方 MCP Skills Extension（SEP-2640）发布 Skill，并在 Legacy / Modern 两种协议版本下完成发现、获取、读取和完整性验证。

核心路线：

1. 复用 `packages/pd-skills` 的 canonical source、host 配置和 `renderWorkspace()`。
2. 每次取得一个确定的 Host-Locale 渲染结果。
3. 使用 SDK 2.4.0 的 `memorySkillFiles()` 构建内存 Skill 文件树。
4. 使用 `SkillsExtension.load(..., { strict: true })` 构建 SDK `SkillCatalog`。
5. 在 Harness 层将 Catalog attach 到 `createPdMcpServer()` 返回的裸 `McpServer`。
6. 复用 POC A 的 STDIO 子进程、协议协商和 MCP Client。
7. 四个 Profile 顺序执行，每个 Profile 分别验证 Legacy 与 Modern，共八个基础运行组合。

**生产源码改动必须为零。** 允许在 POC A 现有测试/Harness 范围内增加测试代码；不允许为 POC B 修改生产 Factory、Renderer、Skill Source、安装器或宿主配置。

## 2. 已确认事实与复用资产

以下来自 `POC_B_SKILLS_SOURCE_AND_MCP_COMPATIBILITY_AUDIT.md` 及后续 SDK 核验材料。实施前必须在当前 checkout 重新确认，不能把历史审计快照当成当前工作区状态。

| 资产 | 位置 | 用途 |
|---|---|---|
| Canonical Skill Source | `packages/pd-skills/skills/pd-pain-signal/{zh,en}.md` | 唯一源；只读输入 |
| Host Config | `packages/pd-skills/hosts/{codex,openclaw,workbuddy}.json` | 直接复用宿主/语言配置 |
| Renderer | `packages/pd-skills/src/index.ts` | 复用 `renderWorkspace()` 和 `RenderedFile.content` |
| 渲染产物 | 四个 Git 跟踪的宿主交付目录 | 与 Renderer 输出交叉核验 |
| Skill 生命周期清单 | `packages/create-principles-disciple/skill-catalog.json` | PD 技能身份和生命周期唯一事实源 |
| MCP Factory | `packages/pd-mcp-server/src/server.ts` | 复用 `createPdMcpServer()` 裸 `McpServer` |
| POC A Harness | POC A 报告及其现有测试代码 | 复用 STDIO、协议协商、进程生命周期和 Client |

SDK 2.4.0 已提供：

- `@modelcontextprotocol/server/ext/skills`：`SkillsExtension`、`SkillsExtension.load()`、`SkillCatalog`、`memorySkillFiles()`。
- `@modelcontextprotocol/client/ext/skills`：`SkillsClient.list()`、`get()`、`read()`。
- SEP-2640 方法：`skills/list`、`skills/get`、`resources/read`；可选 `resources/directory/read`。
- SDK 内建 Digest、Size 和 Skill frontmatter 验证。
- 每个 Skill 最多 512 个文件、总大小最多 16 MiB。
- `SkillsExtension.attach()` 在 SDK 2.4.0 中标记为 experimental，必须锁定当前依赖版本。

**证据纪律：** POC A 的 PASS 仅证明既有 Tools 在双协议下的行为，不代表 Skills / Resources 已经通过 Wire 测试。

## 3. 目标与非目标

### 3.1 目标

- 四种现有 Host-Locale 渲染结果均可被 SDK strict 加载。
- `skills/list` 能发现目标 Skill。
- `skills/get` 能按 URI 获取条目。
- `resources/read` 返回与 Renderer 输出逐字节一致的 `SKILL.md`。
- SDK Digest、Size、Frontmatter 校验通过。
- Legacy `2025-11-25` 与 Modern `2026-07-28` 均完成真实 STDIO Wire 验证。
- 通过专项探针核验 SDK 对同名、不同 URI Skill 的行为。
- 证明 POC 不触碰生产数据、用户级配置和宿主安装目录。

### 3.2 非目标

POC B 不做：

- 修改 canonical Skill source、Renderer 或四宿主交付机制；
- 修改 `skill-catalog.json` 生命周期定义；
- 修改生产 `createPdMcpServer()`、生产 `main()` 或 `@principles/core`；
- 修改 Codex / OpenClaw / WorkBuddy manifest、安装器、缓存目录或 MCP 配置；
- 新增 Skill Registry、Provider、Service、Daemon、数据库、持久化 Digest 清单或内容缓存层；
- Fork SDK 或自研 SEP-2640 方法、Resource Template、Digest、路径安全；
- 证明真实宿主产品已经支持 Skills over MCP；
- 检查用户级已安装 Skill 副本。

## 4. 强制架构决策

### D-01：官方 SDK Extension

**MUST** 使用锁定版本 `@modelcontextprotocol/server@2.4.0` 的 `./ext/skills` 官方实现。

**MUST NOT** Fork SDK、自研 `skills/list` / `skills/get`、重复注册 Skill Resource Template、自建 Digest 或 Registry。

### D-02：PD 内容真源不变

**MUST** 使用 `packages/pd-skills/skills/pd-pain-signal/{zh,en}.md` 作为 canonical source。

**MUST** 通过现有 Renderer 获取最终文本。源文件包含 `{{capability ...}}`、`{{host.optional...}}` 等占位符，禁止直接作为 MCP 返回内容。

### D-03：复用 Renderer

**MUST** 复用 `renderWorkspace()` 和 `RenderedFile.content`。

**MUST NOT** 自行实现模板替换、宿主 frontmatter 拼接，或为了 POC 调用 `writeWorkspace()` 写盘。

Renderer 参数必须沿用当前源码导出签名和现有测试用法，不得猜测或重写 API。

`RenderedFile.absolutePath` 不得进入 URI、metadata、日志或协议返回值。

### D-04：每次一个隔离 Profile

| Profile ID | Host | Locale |
|---|---|---|
| `codex-en` | Codex | en |
| `openclaw-zh` | OpenClaw | zh |
| `openclaw-en` | OpenClaw | en |
| `workbuddy-zh` | WorkBuddy | zh |

每个运行实例只加载一个 Profile 的一个 Skill 变体。每个 Profile 分别运行 Legacy 与 Modern。主矩阵共 4 × 2 = 8 个短生命周期子进程，不是四个长期 Server 或四套长期配置。

### D-05：同名 Skill 不等于身份冲突

不得再把“同名”直接认定为 SEP-2640 冲突。

SEP-2640 定义：

- 同一 Server 内 Skill 身份由 URI 标识；
- 跨 Server 身份由 Host-assigned Server Identity + URI 标识；
- `name` 是名称标签，不是唯一标识；
- 同一 Server 的 listing 中名称 SHOULD 尽量唯一，但不保证唯一；若出现同名，Host MUST 区分，不得静默丢弃或覆盖。

四种变体的 frontmatter `name` 均为 `pd-pain-signal`。主矩阵每次只加载一个 Profile，URI 使用：

`skill://pd-pain-signal/SKILL.md`

这是为了隔离测试内容，不是因为协议禁止同名。

**MUST** 增加一个纯内存 SDK 探针：用不同 URI 前缀和相同最终名称构建多份 Skill，验证 SDK 2.4.0 strict 加载、entries 保留和 URI 区分行为。探针失败时记录最小复现；不得改 PD canonical source 来绕过。

### D-06：内存文件树必须包含 Skill 目录

正确结构：

```ts
memorySkillFiles({
  "pd-pain-signal/SKILL.md": renderedContent,
});
```

`memorySkillFiles()` 的 key 是相对文件路径，`pd-pain-signal/` 是 Skill 目录。不得将 `SKILL.md` 放在没有 Skill 目录名的根层，也不得使用绝对路径。

### D-07：SDK 负责 Digest 和协议校验

**MUST** 使用 `SkillsExtension.load(..., { strict: true })` 和 SDK `SkillsClient`。

**MUST NOT** 新增 PD 持久化 Digest 字段、Digest Registry、独立完整性服务或自研 SHA-256 协议处理。

### D-08：只在 Harness 层接入

在 POC A 测试 Harness 中，将 `SkillCatalog.attach(handle.mcpServer)` 接到 `createPdMcpServer()` 返回的裸 `McpServer`。

`attach()` 必须在 Server connect / STDIO 启动之前完成。不得修改生产 Factory、生产 `main()` 或生产 Tool Handler。

### D-09：复用 POC A

必须复用 POC A 的协议版本选择、STDIO Transport、子进程生命周期、MCP Client、超时与异常收集、STDOUT 检查，以及 `createPdMcpServer()` 测试注入边界。

POC A 只覆盖 Tools；POC B 必须新增 Skills 专属断言。

### D-10：不启用可选目录读取

本 POC 只需 `skills/list`、`skills/get`、`resources/read`。除非测试证明必要，不启用可选 `resources/directory/read`。

## 5. 四种渲染产物路径

实施时必须在当前 checkout 重新确认文件存在、Git 跟踪状态和内容一致性。

| Profile | 完整路径 |
|---|---|
| Codex / en | `plugins/principles-disciple/skills/pd-pain-signal/SKILL.md` |
| OpenClaw / zh | `packages/openclaw-plugin/templates/langs/zh/skills/pd-pain-signal/SKILL.md` |
| OpenClaw / en | `packages/openclaw-plugin/templates/langs/en/skills/pd-pain-signal/SKILL.md` |
| WorkBuddy / zh | `packages/workbuddy-adapter/plugin/skills/pd-pain-signal/SKILL.md` |

路径必须包含 `pd-pain-signal/`，不得误写为 `.../skills/SKILL.md`。四份内容是宿主/语言变体，不应误称为同一份字节内容。实施前运行现有 `render --check`。

## 6. 协议与身份要求

### 6.1 URI

主矩阵每次只加载一个 Skill，预期 URI：

`skill://pd-pain-signal/SKILL.md`

Skill Path 最后一个段必须与 frontmatter `name` 一致。URI 不得包含磁盘路径、workspace 路径或宿主安装目录。

### 6.2 Server Identity

测试报告为每个 Profile 记录独立来源标签，例如：

- `poc-b/codex-en`
- `poc-b/openclaw-zh`
- `poc-b/openclaw-en`
- `poc-b/workbuddy-zh`

这是测试记录的 Host-assigned Server Identity，不需要写入 Skill 内容或 URI。

### 6.3 方法与协议版本

| 方法 | 要求 |
|---|---|
| `skills/list` | MUST |
| `skills/get` | MUST |
| `resources/read` | MUST |
| `resources/directory/read` | 不启用 |

协议版本：

- Legacy：`2025-11-25`
- Modern：`2026-07-28`

SDK 2.4.0 的 Skills 方法可用于两个协议时代。Modern 缓存字段行为与 Legacy 不同；不得要求 Legacy 响应出现 Modern 专属缓存字段。

## 7. 安全、隔离与副作用约束

以下均为 MUST：

1. 不读取、创建、修改或删除生产数据库、`~/.pd`、`~/.codex`、`~/.openclaw`、`~/.workbuddy` 或三宿主安装缓存。
2. 不调用会绑定生产 workspace 或触发生产初始化的 MCP `main()`。
3. 只调用现有 `createPdMcpServer()`，使用 POC A 隔离测试依赖和 `callCapability` 测试替身。
4. 不调用 `pd_submit_pain` 真实成功路径。
5. 子进程显式设置 `PD_MCP_LOG=0`。PD MCP 文件日志默认开启，不能依赖环境默认值。
6. 至少确保 `PD_MCP_WORKSPACE_DIR`、`PD_WORKSPACE_DIR` 未设置；其余 workspace / DB / host 变量沿用 POC A 最小环境变量白名单。
7. STDOUT 只能包含合法 MCP STDIO 帧；诊断信息写 STDERR。
8. `RenderedFile.absolutePath`、workspace 路径、用户目录不得进入协议 metadata 或日志。
9. 主路径使用 `memorySkillFiles()` 的固定相对 key；不得把请求 URI 变量拼接成磁盘路径。

## 8. 测试要求

### 8.1 八个基础组合

| Profile | Legacy `2025-11-25` | Modern `2026-07-28` |
|---|---:|---:|
| Codex / en | MUST | MUST |
| OpenClaw / zh | MUST | MUST |
| OpenClaw / en | MUST | MUST |
| WorkBuddy / zh | MUST | MUST |

每个组合验证：

1. 子进程启动、MCP 初始化和协议版本正确；
2. `skills/list` 返回当前 Profile 的目标 Skill；
3. URI 为 `skill://pd-pain-signal/SKILL.md`；
4. `skills/get` 按 URI 返回条目；
5. `resources/read` 返回 `SKILL.md`；
6. 内容与 `RenderedFile.content` UTF-8 字节完全一致；
7. `resources[].size` 等于 UTF-8 字节长度；
8. `resources[].digest` 等于独立复算的 SHA-256；
9. `SkillsClient.read()` 的 size、digest 和 frontmatter 校验通过；
10. `frontmatter.name` 与 URI Skill Path 最后一个段一致；
11. STDOUT 只有协议帧；
12. 子进程正常退出且无残留。

### 8.2 负向测试

| 场景 | 预期 |
|---|---|
| 未知 Skill URI | 请求失败，不返回其他 Skill 内容 |
| 非法 Frontmatter | `strict: true` 加载失败，不启动服务 |
| Name 与 URI 最后段不一致 | 严格加载失败 |
| Catalog load 后测试内存内容被篡改 | SDK read Digest 校验失败 |
| Digest / Size 不匹配 | SDK Client 验证失败 |
| 子进程启动失败或异常退出 | Harness 收集退出码/STDERR 并回收进程 |
| STDOUT 混入普通日志 | 测试失败 |

### 8.3 同名多 URI 探针

纯内存构造：

```text
codex/en/pd-pain-signal/SKILL.md
openclaw/zh/pd-pain-signal/SKILL.md
openclaw/en/pd-pain-signal/SKILL.md
workbuddy/zh/pd-pain-signal/SKILL.md
```

四份 frontmatter 均为 `name: pd-pain-signal`，内容使用不同测试标记。验证 SDK strict 加载、entries 数量、URI 唯一性、内容未覆盖以及按 URI 读取的对应关系。

该探针不改变主矩阵“每次一个 Profile”的隔离方式。

### 8.4 缓存字段

- Legacy：不要求 Modern 缓存字段。
- Modern：按 SDK 2.4.0 对 `2026-07-28` 的行为检查 `ttlMs` / `cacheScope`。
- 不自建缓存系统或失效服务。

## 9. MUST → Implementation → Test

| ID | MUST | 复用实现 | 验收测试 |
|---|---|---|---|
| M-01 | 只用官方 SDK 2.4.0 Skills Extension | `@modelcontextprotocol/server/ext/skills` | 版本检查、Extension attach |
| M-02 | 使用 canonical source 和 Renderer | `packages/pd-skills` | Renderer 输出核对 |
| M-03 | 只返回渲染产物 | `RenderedFile.content` | Wire 内容逐字节比较 |
| M-04 | 复用 Host Config | `packages/pd-skills/hosts/*.json` | 四 Profile 映射检查 |
| M-05 | 不新增 Registry | `skill-catalog.json` | 代码审查，无第二份技能名单 |
| M-06 | 内存文件树包含 Skill 目录 | `memorySkillFiles()` | URI 与 `pd-pain-signal/SKILL.md` 对齐 |
| M-07 | SDK strict 校验 | `SkillsExtension.load()` | 非法 Frontmatter / URI 负向测试 |
| M-08 | SDK 负责 Digest | `SkillCatalog` + `SkillsClient` | Digest、Size、Frontmatter 验证 |
| M-09 | Harness 层 attach | `createPdMcpServer()` | 生产源码 diff 为零 |
| M-10 | 复用 POC A STDIO | 既有 child / serveStdio / Client | 八个基础组合 |
| M-11 | 双时代真实 Wire | POC A 协议协商 | Legacy / Modern 分别实测 |
| M-12 | 同名语义不靠猜测 | SEP-2640 + SDK 2.4.0 | 同名多 URI 探针 |
| M-13 | 生产和用户目录隔离 | POC A 环境策略 | 环境变量、路径、Git 状态审计 |
| M-14 | STDOUT 纯协议帧 | POC A STDIO 断言 | STDOUT 污染负向测试 |

## 10. Gate 与通过标准

### Gate 0：实施前准备

必须确认：

- v1.1 两份文档已审阅；
- 当前 SDK 三件套版本；
- 四个产物的实际路径；
- `render --check` 通过；
- POC A Harness 入口、Factory 参数和测试目录已定位；
- 当前 Git HEAD、工作区状态和状态 Hash 已记录；
- 环境隔离策略明确。

任何一项不能确认，标记 `BLOCKED`，不得猜测 API 或路径。

### Gate 1：POC B 完成

必须满足：

1. 四 Profile × 两协议，共八个基础组合全部 PASS；
2. `skills/list`、`skills/get`、`resources/read` 完成真实 Wire 验证；
3. 返回内容与 Renderer 输出逐字节一致；
4. Digest、Size、Frontmatter 校验通过；
5. 负向测试符合预期；
6. 同名 Skill 探针有明确结论；
7. STDOUT 纯净、子进程无泄漏；
8. 生产源码、配置、依赖和数据库无变化；
9. Git 前后状态差异已核对；
10. 报告区分 SDK 能力、POC Wire 结果和真实宿主兼容性。

状态定义：

- `PASS`：全部 MUST 通过；
- `PASS_WITH_LIMITATIONS`：核心链路通过，限制已明确；
- `BLOCKED`：依赖、API、路径、隔离或环境无法确认；
- `FAIL`：已执行且确定违反 MUST。

“没有运行”不得记为 PASS。

## 11. 交付物

仅要求：

1. 在 POC A 现有测试目录内扩展的测试代码；
2. 一份执行报告，包含 Git 基线、SDK 版本、四个 Profile 路径、八个组合结果、负向测试、同名探针、STDOUT/进程检查、零生产改动证明和未验证事项；
3. 必要的短期运行结果放在既有 `.tmp` 测试产物目录。

不要求长期服务、数据库、内容仓库、后台任务或管理界面。

## 12. 风险与未验证事项

| 项目 | 状态 | 处理 |
|---|---|---|
| SDK 2.4.0 Skills API | 本地类型/实现已核验 | 锁定版本执行 |
| 官方 SEP 与 SDK 逐条一致性 | 以官方规范文本为准 | 规范 MUST 不以 SDK 注释代替 |
| POC A Skills / Resources Wire | 未验证 | POC B 必须实测 |
| SDK 对同名多 URI 的 strict 行为 | 需目标探针确认 | 不预设结论 |
| 三个真实宿主是否消费 Skills over MCP | 未验证 | 不纳入 POC B 结论 |
| 用户级安装副本完整性 | 本次不检查 | 不访问安装目录 |
| `SkillsExtension.attach()` 稳定性 | SDK 2.4.0 标记 experimental | 固定版本，升级时重评估 |

## 13. 参考资料

### PD 内部源码与审计

- `docs/reviews/POC_B_SKILLS_SOURCE_AND_MCP_COMPATIBILITY_AUDIT.md`
- `docs/architecture/poc/POC_A_DUAL_ERA_STDIO_READINESS_REPORT_v1.1.md`
- `packages/pd-skills/src/index.ts`
- `packages/pd-skills/hosts/{codex,openclaw,workbuddy}.json`
- `packages/create-principles-disciple/skill-catalog.json`
- `packages/pd-mcp-server/src/server.ts`

### 官方协议与 SDK

- SEP-2640：<https://github.com/modelcontextprotocol/modelcontextprotocol/blob/main/docs/seps/2640-skills-extension.mdx>
- TypeScript SDK 2.4.0 Changelog：<https://github.com/modelcontextprotocol/typescript-sdk/blob/main/packages/server/CHANGELOG.md>
- Skills Server Guide：<https://ts.sdk.modelcontextprotocol.io/v2/servers/skills.html>
- `memorySkillFiles()` API：<https://ts.sdk.modelcontextprotocol.io/v2/api/%40modelcontextprotocol/server/ext/skills/files.html>

## 14. Owner 决策摘要

POC B 不是给 PD 再建一个 Skills 系统，而是用官方协议把 PD 已有 Skill 资产安全、可验证地暴露出来。

执行原则：

- 复用现有资产、Renderer、Factory 和 Harness；
- 只增加必要的测试接线；
- 不改生产代码；
- 不扩大到真实宿主兼容性；
- 先拿到真实 Wire 证据，再讨论生产接入。
