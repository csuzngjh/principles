# PD POC B — Skills over MCP 实施与验收报告 v1.0

> 执行依据：`docs/specs/PD_POC_B_SKILLS_OVER_MCP_SPEC_v1.1.md` 与
> `docs/technical-design/PD_POC_B_SKILLS_OVER_MCP_TECHNICAL_DESIGN_v1.1.md`。
> 本报告由 2026-11-30 r2 完成轮次重写；r1 的 `PASS_WITH_LIMITATIONS` 证据保留在
> `artifacts/poc/modern-mcp/skills-over-mcp/20261130T124053-r1/`，不再作为最终结论。
>
> 本轮未修改生产源码、生产配置、依赖、锁文件、数据库、宿主安装目录或用户级目录；
> 未 install / build --write / migrate / commit / push / reset / clean / stash / checkout。

---

## 1. Executive Summary

**最终状态：`PASS`**

- Gate 0：PASS
- 真实 STDIO 矩阵：4 Profile × 2 Protocol = **8/8 PASS**
- 负向测试：**7/7 PASS**
- 探针：**2/2 PASS**
- 合计：**17/17 PASS，0 FAIL，0 BLOCKED**
- 客户端侧 Digest / Size mismatch 已由 SDK `SkillsClient` 真实触发并拒绝：
  `SkillVerificationError reason=digest` 与 `reason=size`
- 生产源码 diff：本轮新增为 **0**

证据分层：

1. **SDK API 已确认**：`@modelcontextprotocol/server|client|core` 均为 2.4.0，
   官方 `server/ext/skills` / `client/ext/skills` 导出、类型声明和实现均已核验。
2. **PD Harness Wire 已通过**：真实 Windows 子进程 STDIO 完成双协议 Skills wire。
3. **真实宿主兼容性**：Codex / OpenClaw / WorkBuddy 均仍为 **NOT VERIFIED**；
   本报告不把 SDK 能力或 Harness PASS 表述为真实宿主已支持。

---

## 2. 执行环境与位置

| 项 | 值 |
|---|---|
| 仓库 | `D:\Code\principles` |
| Git HEAD | `9634e478c1e6f589179740457aca026e632e4490` |
| Node | v26.12.1 (`win32 x64`) |
| MCP SDK | `@modelcontextprotocol/server|client|core` 2.4.0 |
| POC B Harness | `artifacts/poc/modern-mcp/dual-era-stdio/skills-over-mcp-harness/` |
| 本轮证据目录 | `artifacts/poc/modern-mcp/skills-over-mcp/20261130T142643-r2/` |
| 合成 workspace | `artifacts/poc/modern-mcp/skills-over-mcp/20261130T142643-r2/workspace/` |

Harness 位于 POC A 既有 `dual-era-stdio` 测试树内；它复用 POC A 的
`env-allowlist.mjs`、`fixtures.mjs`、`redact.mjs`，不修改 POC A 原文件，
也不修改任何生产源码。

---

## 3. Gate 0

全部 PASS。证据：`evidence/gate0.json` 及分项 JSON。

| 核验项 | 结果 |
|---|---|
| 两份 v1.1 文档作为执行依据 | PASS |
| SDK declared / lockfile / resolved / client / core 全部 2.4.0 | PASS |
| `SkillsExtension`、`memorySkillFiles`、`SkillsClient`、`SkillVerificationError` 官方导出 | PASS |
| `.d.mts` 签名：`memorySkillFiles(Record<string, string | Uint8Array>)`、`SkillsClient.list/get/read` | PASS |
| SDK 实现证据：memory file live read、server read-time digest check、client size/digest/frontmatter verification、Modern cache handling | PASS |
| `renderWorkspace()` 可调用，四份产物存在、git-tracked、逐字节一致 | PASS |
| frontmatter `name` 均为 `pd-pain-signal` | PASS |
| `checkWorkspace()` 无漂移；官方 `dist/cli.js render --check` exit 0 | PASS |
| 三个 Host Config 存在且目的地映射为 Codex/en、OpenClaw/zh+en、WorkBuddy/zh | PASS |
| `packages/create-principles-disciple/skill-catalog.json` 为 active `pd-pain-signal` 生命周期事实源 | PASS |
| `createPdMcpServer()` 导出、Handle 暴露裸 `mcpServer`、合成 `host:null` 构造成功、未进入生产 `main()` | PASS |
| POC A Harness 文件存在并可复用 | PASS |

补充 SDK 事实：`memorySkillFiles()` 类型说明明确 “File contents are always read live”，
因此 r2 的 digest tamper 使用 SDK 公开内存适配器的 live-read 语义，而不是 monkey-patch。

---

## 4. 命令执行证据

证据：`evidence/execution-log.json`，stdout/stderr 全文在 `step*.stdout.log` / `step*.stderr.log`。

| Step | 命令 | Exit | Duration |
|---|---|---:|---:|
| step01-gate0 | `node --import tsx .../gate0.mjs --run-dir=.../20261130T142643-r2` | 0 | 2102 ms |
| step02-render-check | `node packages/pd-skills/dist/cli.js render --check` | 0 | 78 ms |
| step03-runner | `node --import tsx .../runner.mjs --run-dir=.../20261130T142643-r2` | 0 | 26770 ms |

首次在 WSL Node v22 下尝试执行失败于 esbuild 平台不匹配；该失败未计入验收，
随后改用 Windows Node v26.12.1 重新完整执行。最终证据全部来自 Windows Node 运行。

---

## 5. 八组合真实 STDIO 矩阵

每个组合均独立完成：Catalog strict load → attach before connect → 子进程 `serveStdio` →
Client connect/initialize → `skills/list` → `skills/get` → `SkillsClient.read()` →
低层 `resources/read` → close → pid 回收 → stdout purity audit。

| Profile | Server Identity | Protocol | 协商版本 | Bytes | 独立 SHA-256 | 结果 |
|---|---|---|---|---:|---|---|
| codex-en | `poc-b/codex-en` | legacy | 2025-11-25 | 12,077 | `b00e6861690e8d99c4bf762625e182717246f28cab3cc364f4b1e56476590cb2` | PASS |
| codex-en | `poc-b/codex-en` | modern | 2026-07-28 | 12,077 | 同上 | PASS |
| openclaw-zh | `poc-b/openclaw-zh` | legacy | 2025-11-25 | 10,998 | `806ac06be6224a6c9a81d727fdde477d0792038409d7d5f299ae37f65c62e484` | PASS |
| openclaw-zh | `poc-b/openclaw-zh` | modern | 2026-07-28 | 10,998 | 同上 | PASS |
| openclaw-en | `poc-b/openclaw-en` | legacy | 2025-11-25 | 12,097 | `10db19f0220c064505b896cb5840c3cbae9084920d747c9449d2c23e225116b7` | PASS |
| openclaw-en | `poc-b/openclaw-en` | modern | 2026-07-28 | 12,097 | 同上 | PASS |
| workbuddy-zh | `poc-b/workbuddy-zh` | legacy | 2025-11-25 | 11,036 | `5ae7bd8cdd91cf6d61f58a9eb071a00f11d6d8817ff3c08a21128e7d02825745` | PASS |
| workbuddy-zh | `poc-b/workbuddy-zh` | modern | 2026-07-28 | 11,036 | 同上 | PASS |

每项证据：`evidence/matrix/<profile>.<era>/checks.json` 与 `stderr.log`。

每组合记录并断言：

1. `initializeResult.serverInfo = pd-mcp-server@0.5.2`；
2. initialize capabilities 含 `resources`、`tools`、`extensions[io.modelcontextprotocol/skills]`；
3. Host-assigned Server Identity 已按上表记录；它只作为测试身份，不写入 Skill 正文或 URI；
4. `skills/list` 恰好 1 条，`uri=skill://pd-pain-signal/SKILL.md`，`name=pd-pain-signal`；
5. Modern 含 `ttlMs=0`、`cacheScope=private`；Legacy 无缓存字段；
6. `resources[0].size` 等于 UTF-8 字节数，`digest` 等于 Runner 独立 SHA-256；
7. `skills/get` 与 list 的 URI/digest 一致；
8. `SkillsClient.read()` 返回 `verified=true`，bytes 逐字节一致，text 完全相等，frontmatter name 正确；
9. 低层 `resources/read` 文本与 Renderer 输出完全相等；
10. 无 `{{` 占位符、仓库绝对路径、用户主目录或盘符路径；
11. 子进程 catalog 只加载 1 条，factory 只调用 1 次；
12. 子进程退出无残留；
13. STDOUT `violations=0`、`trailingBytes=0`。

---

## 6. 负向测试

| 用例 | 关键证据 | 结果 |
|---|---|---|
| `negative.unknown-uri` | 未知 URI 的 `skills/get` 与 `resources/read` 均拒绝；服务端随后仍可 `verified=true` 读取合法 Skill；错误不含 repo path | PASS |
| `negative.digest-tamper` | Catalog load 后修改 memory file；读取被 `-32603` 拒绝；SDK stderr 记录 “changed since the catalog was loaded; call reload()” | PASS |
| `negative.digest-size-mismatch` | 克隆真实 entry 后分别破坏 digest 与 size；SDK Client 分别抛出 `SkillVerificationError reason=digest` / `reason=size`；错误内容未作为 verified 返回；合法 control 仍 `verified=true` | PASS |
| `negative.invalid-frontmatter` | 缺 name、缺 description、name/URI 不匹配、非法 name、根级 SKILL.md 共 5/5 在 strict load 被拒绝；合法 control 加载成功；未启动服务 | PASS |
| `negative.child-startup-failure` | unknown profile 子进程 exit 1，stdout 0 字节，stderr marker 存在 | PASS |
| `negative.child-timeout` | hang marker 识别后仅终止本轮明确 pid，pid 退出 | PASS |
| `negative.stdout-pollution` | 普通日志混入 stdout 被审计检出，未被静默接受 | PASS |

证据：`evidence/negative.*.json`。

`negative.digest-size-mismatch` 不实现第二套协议、Resource Handler 或 Digest 校验；
它使用真实 STDIO server 返回的真实 bytes，仅克隆并破坏 client-side entry metadata，
由官方 `SkillsClient.read()` 自己执行 size/digest/frontmatter 验证。

---

## 7. 同名多 URI 探针

证据：`evidence/probe.same-name-multi-uri.json`。

- 输入四个不同路径前缀，四份 frontmatter `name` 均为 `pd-pain-signal`。
- `SkillsExtension.load(..., { strict: true })` 接受，`entries.length=4`。
- 4 个 URI 唯一，`skills/list` 返回 4 条。
- 逐 URI `read()` 内容与各自渲染产物一致，无覆盖或丢弃。
- 结论：SDK 2.4.0 支持“同名、多 URI、不同内容”并存；SPEC §6.3 Option A 在协议层可行。

该探针按设计使用纯内存 transport；主矩阵仍是真实 STDIO。

---

## 8. 隔离审计

证据：`evidence/probe.child-env-isolation.json`、matrix `stderr.log`、`run-metadata.json`。

- 子进程 `PD_MCP_LOG=0`。
- 子进程不含 `PD_MCP_WORKSPACE_DIR`、`PD_WORKSPACE_DIR`、`PATH`、`HOME`、`USERPROFILE`、`APPDATA`、`LOCALAPPDATA`、`NODE_OPTIONS`、`OPENCLAW_*`、`CODEX_*`、`WORKBUDDY_*`。
- factory 使用合成 run-dir workspace；不指向真实 workspace。
- 未调用生产 `main()`；未连生产数据库；未访问 `~/.pd`、`~/.codex`、`~/.openclaw`、`~/.workbuddy`。
- 未调用 tool handler，未触发 `pd_submit_pain` 成功路径。
- STDOUT 仅协议帧；诊断仅 STDERR。
- 每个测试子进程都有 pid 回收证据。

---

## 9. Git 与副作用审计

| 项 | 基线 | 最终 | 结论 |
|---|---|---|---|
| HEAD | `9634e478c1e6f589179740457aca026e632e4490` | 同左 | 未改变 |
| `git status --porcelain=v1 -uall` 行数 | 956 | 956 | 一致 |
| status SHA-256 | `e11ea9ed0b57b8dd78f69e3ed5b6dbbc2767efad0eb2eb0696a432c1a3ed7d61` | 同左 | 一致 |
| tracked diff | 6 个既有 `packages/pd-cli/**` 文件 | 同左 | 未扩大 |

证据：`baseline-status.txt`、`baseline-status-sha256.txt`、`final-status.txt`、`final-status-sha256.txt`、`final-diff-name-status.txt`。

 protected-path diff 为空：

- `packages/pd-mcp-server/src/server.ts`
- `packages/pd-skills/**`
- `packages/create-principles-disciple/skill-catalog.json`
- `package.json` / `package-lock.json`

说明：基线本身已包含本报告文件的 untracked 行；本轮重写该报告不会改变 porcelain 行数或 hash。
`artifacts/` 与 `.tmp/` 均被 `.gitignore` 覆盖，因此 Harness 与证据不进入版本控制。

---

## 10. 边界与未验证事项

以下事项不影响 SPEC MUST 的 PASS 结论，且不得被后续文档误述为已验证：

1. Codex 真实客户端兼容性：**NOT VERIFIED**。
2. OpenClaw 真实客户端兼容性：**NOT VERIFIED**。
3. WorkBuddy 真实客户端兼容性：**NOT VERIFIED**。
4. `resources/directory/read` 未调用；SPEC 明确本 POC 不启用该可选方法。
5. 原始 wire 帧未逐帧持久化；协议版本、缓存字段、digest 均由 SDK 解析结果和逐项断言记录。
6. 同名探针按 SPEC 设计使用纯内存 transport，其结论限于 SDK 目录语义。
7. Legacy 客户端为 SDK 2.4.0 官方 legacy mode，未使用第三方 2025 客户端。

---

## 11. 验收门禁对照

- [x] 两份 v1.1 配套文档作为执行依据
- [x] Gate 0 必要核验通过并归档
- [x] SDK 三件套 2.4.0
- [x] 四种 Renderer 输出与 tracked artifact 一致
- [x] render --check 通过
- [x] 正确使用 `memorySkillFiles({ "pd-pain-signal/SKILL.md": content })`
- [x] `SkillsExtension.load(..., { strict: true })`
- [x] Harness 层 connect 前 attach
- [x] 复用 POC A STDIO / Client / 协议协商
- [x] 8/8 组合真实 Wire PASS
- [x] `skills/list`、`skills/get`、`resources/read` 真实 Wire PASS
- [x] 内容逐字节一致
- [x] Digest、Size、Frontmatter 校验通过
- [x] 负向测试全部符合预期，含客户端 Digest/Size mismatch
- [x] 同名多 URI 探针有明确结论
- [x] Legacy / Modern 缓存字段分别断言
- [x] `PD_MCP_LOG=0` 与 workspace env 隔离
- [x] STDOUT 只有协议帧
- [x] 子进程正常回收
- [x] 生产源码/配置/依赖/数据库/用户目录零改动
- [x] 原有用户工作区改动未覆盖
- [x] 执行报告证据完整

**最终判定：`PASS`。**

---

## 12. 证据清单

```text
artifacts/poc/modern-mcp/dual-era-stdio/skills-over-mcp-harness/
  profiles.mjs
  gate0.mjs
  execute.mjs
  pd-poc-b-child.mts
  runner.mjs

artifacts/poc/modern-mcp/skills-over-mcp/20261130T142643-r2/evidence/
  error-context.txt
  gate0.json
  gate0-sdk.json
  gate0-renderer.json
  gate0-skill-catalog-and-hosts.json
  gate0-factory.json
  gate0-poc-a.json
  execution-log.json
  step01-gate0.stdout.log / .stderr.log
  step02-render-check.stdout.log / .stderr.log
  step03-runner.stdout.log / .stderr.log
  run-metadata.json
  results.json
  matrix/<profile>.<era>/checks.json
  matrix/<profile>.<era>/stderr.log
  negative.unknown-uri.json
  negative.digest-tamper.json
  negative.digest-size-mismatch.json
  negative.invalid-frontmatter.json
  negative.child-startup-failure.json
  negative.child-timeout.json
  negative.stdout-pollution.json
  probe.child-env-isolation.json
  probe.same-name-multi-uri.json
  baseline-status.txt / baseline-status-sha256.txt / baseline-diff-name-status.txt
  final-status.txt / final-status-sha256.txt / final-diff-name-status.txt / final-diff-stat.txt
```
