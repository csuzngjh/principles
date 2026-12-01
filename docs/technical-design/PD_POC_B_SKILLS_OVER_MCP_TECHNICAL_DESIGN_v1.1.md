# PD POC B — Skills over MCP 技术方案（Technical Design）v1.1

> 版本：v1.1  
> 日期：2026-11-30  
> 配套规范：`PD_POC_B_SKILLS_OVER_MCP_SPEC_v1.1.md`  
> 原则：复用优先、Harness 层接入、生产代码零改动

## 1. 技术方案摘要

本方案只做一件事：将 PD 已有的 `pd-pain-signal` 渲染产物，通过 MCP SDK 2.4.0 官方 Skills Extension 暴露给 POC A 的 STDIO 测试客户端，并完成 Legacy / Modern 两个协议时代的真实 Wire 验证。

不新建独立服务，不新建 Registry，不改生产 Factory，不改 Renderer，不修改宿主安装配置。

```text
PD canonical source
       |
       v
Existing Host Config + renderWorkspace()
       |
       v
RenderedFile.content
       |
       v
memorySkillFiles()
       |
       v
SkillsExtension.load(..., { strict: true })
       |
       v
Existing createPdMcpServer()
       |
       v
SkillCatalog.attach(handle.mcpServer)
       |
       v
Existing POC A STDIO child / serveStdio
       |
       v
Existing MCP Client + SkillsClient
       |
       v
skills/list -> skills/get -> resources/read
```

POC B 不实现新的协议处理器。新增代码只负责把 Renderer 输出接到 SDK 官方 Extension，并把测试断言加入 POC A 既有 Harness。

## 2. 实施前源码定位

先在当前 checkout 定位并阅读真实实现：

| 内容 | 目标位置 / 定位方法 |
|---|---|
| Canonical source | `packages/pd-skills/skills/pd-pain-signal/{zh,en}.md` |
| Host 配置 | `packages/pd-skills/hosts/{codex,openclaw,workbuddy}.json` |
| Renderer | `packages/pd-skills/src/index.ts` |
| Renderer 导出 | 确认 `renderWorkspace` 的实际导出签名 |
| 渲染结果 | 确认 `RenderedFile` 的 `host/lang/skill/relativePath/content` 字段 |
| PD Skill 生命周期清单 | `packages/create-principles-disciple/skill-catalog.json` |
| MCP Factory | `packages/pd-mcp-server/src/server.ts` |
| POC A 报告 | `docs/architecture/poc/POC_A_DUAL_ERA_STDIO_READINESS_REPORT_v1.1.md` |
| POC A 子进程 Harness | 搜索 `pd-poc-child`、`serveStdio`、`createPdMcpServer` |
| SDK 依赖 | `packages/pd-mcp-server/package.json`、根 `package-lock.json` |

只读定位命令：

```bash
rg -n "renderWorkspace|interface RenderedFile|type RenderedFile" packages/pd-skills
rg -n "createPdMcpServer|serveStdio|pd-poc-child" packages/pd-mcp-server packages
rg -n "SkillsExtension|memorySkillFiles|SkillsClient" packages
```

若当前仓库结构与文档路径不同，以源码为准，先记录差异；不得创建同名替代模块绕过定位。

## 3. 四个 Profile 与渲染路径

| Profile ID | Host | Locale | 仓库交付产物 |
|---|---|---|---|
| `codex-en` | Codex | en | `plugins/principles-disciple/skills/pd-pain-signal/SKILL.md` |
| `openclaw-zh` | OpenClaw | zh | `packages/openclaw-plugin/templates/langs/zh/skills/pd-pain-signal/SKILL.md` |
| `openclaw-en` | OpenClaw | en | `packages/openclaw-plugin/templates/langs/en/skills/pd-pain-signal/SKILL.md` |
| `workbuddy-zh` | WorkBuddy | zh | `packages/workbuddy-adapter/plugin/skills/pd-pain-signal/SKILL.md` |

**路径检查：** 交付文件位于 `skills/pd-pain-signal/SKILL.md`，不是 `skills/SKILL.md`。

### 3.1 读取内容的优先方式

首选现有 Renderer：

1. 使用当前源码导出的 `renderWorkspace()`，复用对应 Host Config 和 canonical source；
2. 从返回的 `RenderedFile[]` 中精确筛选当前 `host + lang + skill`；
3. 断言只命中一份；
4. 只取 `RenderedFile.content`；
5. 不调用 `writeWorkspace()`。

`renderWorkspace()` 的参数必须沿用当前源码和现有测试中的真实调用方式，不得在 POC B 中重新发明参数结构。

交叉核验：

- 对应已提交渲染产物必须存在；
- 执行项目现有的 `render --check`；
- Renderer 结果与 tracked artifact 不一致时，停止测试并报告漂移，不允许静默选择其中一份继续。

### 3.2 禁止直接使用源模板

以下文件不能直接作为 MCP 内容：

```text
packages/pd-skills/skills/pd-pain-signal/zh.md
packages/pd-skills/skills/pd-pain-signal/en.md
```

源文件含 Renderer 占位符。必须返回 Renderer 的最终文本。

### 3.3 路径和元数据保护

`RenderedFile.absolutePath` 仅供测试内部定位，不得写入：

- Skill URI；
- Resource metadata / `_meta`；
- stdout / stderr；
- 对外测试结果中的 Skill 条目。

## 4. 内存 Skill 文件树

使用 SDK 官方 `memorySkillFiles()`。每次 Profile 只装载一个 Skill。

```ts
const files = memorySkillFiles({
  "pd-pain-signal/SKILL.md": renderedFile.content,
});
```

说明：

- `memorySkillFiles()` 的 key 是相对 Skill 文件路径；
- `pd-pain-signal/` 是 Skill 目录；
- `SKILL.md` 是 Skill 根目录下的主文件；
- frontmatter `name` 必须为 `pd-pain-signal`；
- 不使用绝对路径；
- 不把 `SKILL.md` 放在没有 Skill 目录的根层；
- 不将请求 URI 变量拼成文件 key。

该结构与 SDK 官方 TypeScript 示例的 `memorySkillFiles({ 'release-notes/SKILL.md': ... })` 目录约定一致。

## 5. SDK 官方 Extension 加载

### 5.1 导入路径

服务端：

```ts
import {
  memorySkillFiles,
  SkillsExtension,
} from "@modelcontextprotocol/server/ext/skills";
```

客户端：

```ts
import { SkillsClient } from "@modelcontextprotocol/client/ext/skills";
```

不得从 SDK 内部 `dist` 文件路径导入。

### 5.2 严格加载

```ts
const skillCatalog = await SkillsExtension.load(
  memorySkillFiles({
    "pd-pain-signal/SKILL.md": renderedFile.content,
  }),
  { strict: true },
);
```

要求：

- SDK 版本固定为 2.4.0；
- `strict: true`；
- Frontmatter、目录结构、Skill Name 或资源清单校验失败时，当前 Profile 必须失败；
- 不允许捕获错误后降级到自研 Resource Handler；
- 不允许忽略 warning 后继续发布不完整 Skill。

SDK 负责计算每个资源的 SHA-256 Digest 和 Size；PD 不另建持久化 Digest Registry。

### 5.3 URI

当前 Profile 只有一个 Skill，预期 URI：

```text
skill://pd-pain-signal/SKILL.md
```

- URI Skill Path 最后一个段为 `pd-pain-signal`；
- 与 frontmatter `name` 一致；
- 不包含磁盘路径、workspace 路径或宿主安装目录；
- 不为同一 Profile 创建多个 URI 别名。

### 5.4 同名 Skill 的正确处理

SEP-2640 定义 Skill 身份为 URI；跨 Server 则为 Host-assigned Server Identity + URI。`name` 是名称标签，不是唯一身份。一个 Server 的 listing 可以出现同名 Skill，但 Host 必须按 URI 区分，不得静默覆盖或丢弃。

因此：

- 不得把四个 frontmatter 都是 `pd-pain-signal` 直接判定为协议冲突；
- 主矩阵每次只装载一个 Profile，避免同一测试 Server 暴露其他宿主变体；
- 测试报告记录每个 Profile 的独立 Server Identity；
- 额外执行一个纯内存探针，验证 SDK 2.4.0 对不同 URI、相同 `name` 的 strict 加载行为。

主矩阵不依赖单 Server 同时装载四个变体。

## 6. 接入现有 MCP Factory

### 6.1 生产 Factory 不修改

现有 `createPdMcpServer()` 返回裸 SDK `McpServer`。POC B 只在 Harness 层调用：

```ts
skillCatalog.attach(handle.mcpServer);
```

不得把 Extension 接线写入：

```text
packages/pd-mcp-server/src/server.ts
```

不得改变生产 `main()`、Factory 返回契约或 `@principles/core` 的依赖图。

### 6.2 接入顺序

1. 获取 Renderer 输出；
2. 创建内存 SkillFiles；
3. `await SkillsExtension.load(..., { strict: true })`；
4. 调用现有 `createPdMcpServer()` 创建 Handle；
5. `skillCatalog.attach(handle.mcpServer)`；
6. 再进入 POC A 已有 STDIO connect / serve 生命周期。

`attach()` 必须发生在 Server connect 之前。每个 MCP Server 只 attach 一个 Skills Extension。

### 6.3 Harness 伪代码

以下仅表达接线顺序。Factory 参数、Handle 类型、`serveStdio` 的具体签名必须沿用 POC A 当前源码，不得照抄伪代码制造新 API。

```ts
const skillCatalog = await SkillsExtension.load(
  memorySkillFiles({
    "pd-pain-signal/SKILL.md": renderedFile.content,
  }),
  { strict: true },
);

const factory = () => {
  const handle = createPdMcpServer(existingPocAOptions);

  // 必须在 connect / serve 之前完成
  skillCatalog.attach(handle.mcpServer);

  return handle;
};

// 使用 POC A 既有 child / serveStdio 入口
await existingPocAStdioRunner(factory);
```

如果现有 Runner 会多次调用 factory，必须保证每个 Server 实例只 attach 一次；必要时为每个实例独立构造 Catalog。不得把同一个已 attach 的 Catalog attach 到第二个 Server。

## 7. POC A Harness 复用范围

### 7.1 必须复用

- child process 启动器；
- `pd-poc-child` 入口或其现有等价实现；
- `serveStdio(factory)` 生命周期；
- Legacy / Modern 协议初始化；
- STDIO Transport；
- MCP Client；
- 进程退出、超时、异常收集；
- STDOUT 纯净性检查；
- `createPdMcpServer()` 既有测试参数和 `callCapability` 测试替身。

### 7.2 允许新增

只允许增加：

- Profile 选择和 `RenderedFile` 精确筛选；
- `memorySkillFiles()` 内存文件映射；
- `SkillsExtension.load()` 与 `attach()` 接线；
- SDK `SkillsClient` 调用；
- 内容、Digest、Size、Frontmatter 断言；
- 必要负向测试。

### 7.3 禁止新增的架构模块

```text
ProfileRegistry
SkillProvider
SkillDatabase
SkillDigestStore
SkillDaemon
McpSkillService
独立 Server Manager
第二套 STDIO Transport
第二套协议版本协商器
```

若确实需要一个小型纯函数筛选 `RenderedFile[]`，放在现有 POC A 测试文件附近；不要为此创建通用插件框架。

## 8. 客户端测试

### 8.1 SDK SkillsClient

在 POC A 已建立的 MCP Client 会话上使用：

```ts
import { SkillsClient } from "@modelcontextprotocol/client/ext/skills";

const skillsClient = new SkillsClient(client);

const entries = await skillsClient.list();
const entry = await skillsClient.get(
  "skill://pd-pain-signal/SKILL.md",
);

// SDK read 负责校验资源 size、digest 和 SKILL.md frontmatter
const skillContent = await skillsClient.read(entry);
```

以当前 SDK 2.4.0 `.d.mts` 的实际类型为准，尤其核对 `read()` 返回结构。不得自行重写 SkillsClient 的验证逻辑。返回文本或 Blob 的断言必须按实际返回类型处理。

可额外通过既有低层 MCP Client 发一次原始 `resources/read`，核对 Wire 响应；不得另建协议客户端。

### 8.2 内容与 Digest 断言

每个 Profile、每个协议版本都必须验证：

```text
skills/list
  -> 当前 Profile 的 pd-pain-signal

skills/get(skillUri)
  -> 该 Skill 的完整 entry

resources/read(skillUri)
  -> Renderer 输出的 SKILL.md

SkillsClient.read(entry)
  -> SDK size / digest / frontmatter 校验通过
```

逐字节比较：

```ts
const expectedBytes = Buffer.from(renderedFile.content, "utf8");

// 按 SDK read() 实际返回类型提取 actualBytes
assert.deepEqual(actualBytes, expectedBytes);
```

Digest 独立复算：

```ts
const expectedDigest =
  `sha256:${createHash("sha256").update(expectedBytes).digest("hex")}`;
```

与 `entry.resources` 中对应 `SKILL.md` Resource 的 `digest` 比较。

Digest 位于每个 Resource 条目，不是 Skill 顶层字段。

## 9. 八个基础运行组合

| Profile | Protocol | 测试来源身份 |
|---|---|---|
| Codex / en | `2025-11-25` | `poc-b/codex-en` |
| Codex / en | `2026-07-28` | `poc-b/codex-en` |
| OpenClaw / zh | `2025-11-25` | `poc-b/openclaw-zh` |
| OpenClaw / zh | `2026-07-28` | `poc-b/openclaw-zh` |
| OpenClaw / en | `2025-11-25` | `poc-b/openclaw-en` |
| OpenClaw / en | `2026-07-28` | `poc-b/openclaw-en` |
| WorkBuddy / zh | `2025-11-25` | `poc-b/workbuddy-zh` |
| WorkBuddy / zh | `2026-07-28` | `poc-b/workbuddy-zh` |

每个组合使用 POC A 既有独立子进程生命周期。每次只服务一个 Profile。

### 9.1 Legacy / Modern 差异

- Legacy `2025-11-25` 不要求出现 Modern 缓存字段。
- Modern `2026-07-28` 按 SDK 2.4.0 行为检查 `ttlMs` / `cacheScope`。
- 不在 PD 侧为 Legacy 伪造 Modern 字段。
- 不把缓存字段差异误判为 Skill 内容差异。

POC A 原有 PASS 只覆盖 Tools 双时代。POC B 必须重新执行 Skills Wire。

## 10. 负向测试

### 10.1 未知 Skill URI

对不存在的 URI 调用 `skills/get` 或 `resources/read`。

预期：请求失败、不返回其他 Profile 内容、不返回本地路径。错误结构按 SDK 2.4.0 实际行为断言，不硬编码未经核验的错误文本。

### 10.2 非法 Skill

用测试专属内存文件构造缺失 `name`、缺失 `description`、Name 与 URI 最后段不一致、非法 Name 或非法目录结构。

`strict: true` 必须使 Catalog 加载失败；失败后不得启动 STDIO Server。

### 10.3 Digest 篡改

只修改测试专属内存对象：

1. 创建 `memorySkillFiles`；
2. `SkillsExtension.load()`，让 SDK 计算初始 Digest；
3. 修改内存对象中的 `SKILL.md` 内容；
4. 通过 Server 读取资源；
5. 验证 SDK 检测到内容与加载时 Digest 不一致并拒绝返回有效内容。

不得修改仓库文件。

### 10.4 同名多 URI 探针

使用：

```text
codex/en/pd-pain-signal/SKILL.md
openclaw/zh/pd-pain-signal/SKILL.md
openclaw/en/pd-pain-signal/SKILL.md
workbuddy/zh/pd-pain-signal/SKILL.md
```

四份 frontmatter 均为 `name: pd-pain-signal`，内容使用不同测试标记。验证 strict load、entries 数量、URI 唯一性、内容未覆盖和按 URI 读取对应关系。

SEP-2640 允许不同 URI 的 Skill 具有相同 name；该探针核实 SDK 2.4.0 的具体行为，不改变主矩阵每次一个 Profile 的隔离方式。

## 11. 环境隔离和进程纪律

### 11.1 子进程环境

沿用 POC A 的隔离环境构造方式，不直接继承完整 `process.env`。

至少：

```text
PD_MCP_LOG=0
PD_MCP_WORKSPACE_DIR 未设置
PD_WORKSPACE_DIR 未设置
```

其他可能影响 DB、生产 workspace 或宿主安装路径的变量按 POC A 最小环境变量白名单处理。

### 11.2 不调用生产 main()

只调用现有 Factory，并使用测试依赖替身。不得进入会绑定真实 workspace 或启动生产日志的路径。

### 11.3 STDOUT / STDERR

- STDOUT：仅 MCP JSON-RPC STDIO 帧；
- STDERR：诊断信息；
- 显式 `PD_MCP_LOG=0`，避免 PD MCP 文件日志默认开启造成副作用；
- 不允许普通 `console.log` 污染 STDOUT。

### 11.4 目录访问

禁止访问：

```text
~/.pd
~/.codex
~/.openclaw
~/.workbuddy
```

只读当前仓库源文件、配置、Renderer 输出和测试代码。

## 12. 推荐实施步骤

### Step 0：冻结当前基线

记录：

```bash
git rev-parse HEAD
git status --porcelain=v1 -uall
```

对完整状态输出计算 SHA-256，保存到本次 `.tmp` 测试报告目录。

不得硬编码历史审计中的 58 或 947 项状态；必须以当前 checkout 重新采集。

### Step 1：核验 SDK 版本和导出

确认：

```text
@modelcontextprotocol/server 2.4.0
@modelcontextprotocol/client 2.4.0
@modelcontextprotocol/core 2.4.0
```

确认以下导出：

```text
@modelcontextprotocol/server/ext/skills
  SkillsExtension
  memorySkillFiles

@modelcontextprotocol/client/ext/skills
  SkillsClient
```

不得执行 npm install，不得改 package.json / package-lock.json。

### Step 2：核验 Renderer 和四种输出

- 使用现有 Renderer API；
- 获取四个 Profile 的 `RenderedFile.content`；
- 每个 Profile 只命中一个目标文件；
- 检查 `frontmatter.name`；
- 与四个 tracked artifact 字节比较；
- 执行 `render --check`。

任何一项不一致，停止并报告。

### Step 3：构造单 Profile 内存 Catalog

```ts
const catalog = await SkillsExtension.load(
  memorySkillFiles({
    "pd-pain-signal/SKILL.md": renderedContent,
  }),
  { strict: true },
);
```

验证 Catalog 只包含当前目标 Skill，URI 为 `skill://pd-pain-signal/SKILL.md`，Digest 和 Size 可独立复算。

### Step 4：Harness 层 attach

- 调用现有 `createPdMcpServer()`；
- 复用 POC A 测试参数和 `callCapability` 测试替身；
- `catalog.attach(handle.mcpServer)`；
- 不改生产 Factory；
- attach 后再启动 STDIO。

### Step 5：复用 POC A 子进程和客户端

每个 Profile、每个协议版本分别启动短生命周期子进程，复用原有 initialize / protocol negotiation、STDIO Transport、MCP Client、timeout、exit 和 stderr 检查。

### Step 6：执行 Skills Wire

依次执行：

1. `skills/list`
2. `skills/get`
3. `resources/read`
4. `SkillsClient.read()`

检查完整内容、Digest、Size、Frontmatter。

### Step 7：执行负向测试

执行未知 URI、非法 Skill、Digest 篡改、同名多 URI 探针和 STDOUT 污染测试。

### Step 8：执行八个基础组合

四 Profile × 两协议版本全部执行。失败必须保留 Profile、协议版本、子进程退出码和 STDERR。

### Step 9：收口审计

重新采集：

```bash
git rev-parse HEAD
git status --porcelain=v1 -uall
```

与 Step 0 状态快照比较。要求：

- HEAD 不变；
- 生产源码无差异；
- package.json / lockfile 无差异；
- 数据库和用户目录无访问；
- 所有子进程退出；
- 只留下明确允许的 Harness 测试代码和 `.tmp` 结果。

## 13. 通过标准

### 功能

- 八个 Profile-Protocol 组合全部 PASS；
- `skills/list`、`skills/get`、`resources/read` 完成真实 Wire 验证；
- 返回内容与 Renderer 输出逐字节一致；
- `SkillsClient.read()` 完成完整性校验；
- Digest、Size、Frontmatter 断言通过。

### 兼容性

- Legacy 与 Modern 都能完成 Skills 发现和读取；
- Modern 缓存字段符合 SDK 行为；
- 同名多 URI 探针有明确结果；
- 不把 SDK 能力误写为真实宿主能力。

### 隔离

- 不触碰生产 DB、`~/.pd` 和宿主安装目录；
- `PD_MCP_LOG=0`；
- 不调用生产 `main()`；
- STDOUT 只有协议帧；
- 所有子进程正常回收。

### 代码与架构

- 生产源码改动为零；
- 不新增 Registry / DB / Daemon / Provider；
- 不新增自研 Digest / Resource Handler；
- 不改 SDK 版本和依赖锁；
- 只在 POC A Harness 范围增加必要测试接线。

## 14. 执行报告模板

建议报告名：

`PD_POC_B_SKILLS_OVER_MCP_EXECUTION_REPORT_v1.0.md`

报告至少包含：

```text
1. Executive Summary
2. Git Baseline / Final State
3. SDK Package Versions
4. Renderer / Artifact Verification
5. Four Profile Mapping
6. Eight Profile-Protocol Results
7. skills/list Results
8. skills/get Results
9. resources/read Results
10. Digest / Size / Frontmatter Verification
11. Negative Tests
12. Same-name Multi-URI Probe
13. STDOUT / STDERR / Process Lifecycle
14. Isolation and No-side-effect Audit
15. Production Source Diff = 0 Proof
16. Limitations / NOT VERIFIED
17. Final Gate Decision
```

不要只提供测试数量。每个失败必须能追溯到 Profile、协议版本和具体方法。

## 15. 不允许的“优化”

实施中不得自行增加：

- 通用多宿主 Profile 管理框架；
- Skill Registry / Skill DB；
- 内容版本管理服务；
- PD 自有 Digest 存储；
- 独立 MCP Skills Daemon；
- 自研 Skills Extension；
- 自定义 Resource 路由；
- 无需求依据的 256 KiB 响应限制或 2 秒 Handler Deadline；
- 第二套 STDIO Transport / 协议协商器；
- 对三宿主安装器、manifest 或生产 Factory 的顺手重构。

若 SDK 官方能力确实无法满足目标，先提交证据、最小复现和影响分析，等待 Owner 决策，不得自行扩大方案。

## 16. 参考资料与内部证据

### 官方资料

- SEP-2640：<https://github.com/modelcontextprotocol/modelcontextprotocol/blob/main/docs/seps/2640-skills-extension.mdx>
- TypeScript SDK 2.4.0 Changelog：<https://github.com/modelcontextprotocol/typescript-sdk/blob/main/packages/server/CHANGELOG.md>
- Skills Server Guide：<https://ts.sdk.modelcontextprotocol.io/v2/servers/skills.html>
- `memorySkillFiles()` API：<https://ts.sdk.modelcontextprotocol.io/v2/api/%40modelcontextprotocol/server/ext/skills/files.html>

### PD 内部源码与审计

- `docs/reviews/POC_B_SKILLS_SOURCE_AND_MCP_COMPATIBILITY_AUDIT.md`
- `docs/architecture/poc/POC_A_DUAL_ERA_STDIO_READINESS_REPORT_v1.1.md`
- `packages/pd-skills/src/index.ts`
- `packages/pd-skills/hosts/*.json`
- `packages/create-principles-disciple/skill-catalog.json`
- `packages/pd-mcp-server/src/server.ts`

## 17. 最终实施原则

POC B 是协议适配与证据验证，不是架构重建：

1. PD 现有 Skill 内容体系是唯一内容真源；
2. Renderer 是唯一渲染逻辑；
3. SDK 2.4.0 官方 Skills Extension 是唯一协议实现；
4. POC A Harness 是唯一测试进程与协议底座；
5. 新代码只服务于本次测试接线和断言；
6. 生产代码、生产数据和用户级安装目录保持零触碰；
7. 真实宿主兼容性没有证据就标记 `NOT VERIFIED`。

**最小实现、真实 Wire、完整证据。通过后再讨论生产接入。**
