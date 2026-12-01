# POC A --- Dual-era STDIO MCP Readiness

## 正式技术规格说明书（SPEC）v1.1

-   **项目**：Principles Disciple（PD）
-   **工作流**：PD Modern MCP Evolution
-   **POC 编号**：POC-A
-   **版本**：v1.1（修订版）
-   **状态**：Ready for gated feasibility assessment；通过前置 Gate
    后才允许创建 harness
-   **决策级别**：LIMITED_POC；不构成生产迁移授权
-   **文档日期**：2026-11-28
-   **基线依据**：`PD_MODERN_MCP_ARCHITECTURE_ASSESSMENT_v1.0.md`
-   **审计报告基线 HEAD**：`e30202366f53df60ccaf7589f7988cf445a52fba`
-   **审计报告记载日期**：2026-11-29（与本文档日期不一致；作为来源日期疑点记录，不擅自更改原报告）

------------------------------------------------------------------------

## 1. Executive Summary

### 1.1 背景（来自架构审计，执行前必须复核）

架构审计报告记录：

-   当前唯一生产 MCP Server 为 `packages/pd-mcp-server`。
-   生产入口使用 legacy `StdioServerTransport` + `server.connect(...)`。
-   Server 依赖 `@modelcontextprotocol/server@2.4.0`。
-   PD Core 按架构约束保持 MCP-SDK-free。
-   三个宿主通过各自 payload/launcher 接入同一生产 MCP Server，并共享
    `createProductionHostRuntime` 的宿主无关逻辑。
-   当前生产 wiring 尚未被证明支持报告所称的 `2026-07-28`
    modern/stateless MCP serving。

以上均是**审计报告中的基线陈述**，不是本 SPEC
对当前仓库状态的独立确认。执行前必须在当前 HEAD 重新核验。

### 1.2 本 POC 的真实问题

本 POC 不预设新版协议一定适用于 STDIO，也不预设 SDK 的 `serveStdio`
一定能同时处理新旧客户端。

本 POC 要按顺序回答三个问题：

1.  **协议适用性**：审计报告所指的 `2026-07-28` 规范修订是否定义了适用于
    STDIO transport 的 modern server/client 交互？如果 stateless/modern
    serving 只适用于其他 transport，本 POC 的 dual-era STDIO
    目标即不成立，应停止并报告 BLOCKED / NOT APPLICABLE。
2.  **SDK 能力**：当前仓库实际锁定并安装的 SDK 版本是否提供可用于该
    modern STDIO 交互的服务入口？`serveStdio` 只是待核实的候选 API
    名称，不得仅凭报告或网络文章推断其存在、签名或行为。
3.  **PD 可复用性**：在不修改生产源码、不复制业务实现的前提下，能否复用
    PD 当前 MCP Server 的相同工具注册和 handler，分别通过 legacy 与
    modern client 的真实 STDIO 子进程交互？

### 1.3 双时代的精确定义

如果且仅如果前述协议和 SDK Gate 均通过，才开展双时代验证：

-   Legacy client 使用当前 SDK 明确支持的 legacy initialize 流程。
-   Modern client 使用目标规范修订明确规定的 modern STDIO
    初始化/发现流程。
-   两条路径分别启动独立 server child process；一个 STDIO 进程对应一个
    client session。
-   两条路径使用同一份 POC server child entry、同一 serving
    implementation 和同一 PD tool registration/handler。
-   不表示一个 STDIO 进程同时服务多个 client。
-   不表示三个真实宿主已经支持 modern MCP。

**重要版本语义：**`2026-07-28` 在本 SPEC
中仅指架构审计报告引用的规范修订日期/目标规范版本。不得未经规范证据就把字符串
`2026-07-28` 当成 wire-level `protocolVersion` 值发送。具体 wire
protocol version、请求方法、参数和响应结构必须逐项以目标规范及当前安装
SDK 为准。

### 1.4 结论状态

本 POC 最终只能产生以下结论之一：

-   **PASS**：目标规范明确支持 STDIO modern 交互；当前锁定 SDK
    提供对应能力；PD 现有 server 构造与工具处理可安全复用；最小真实
    STDIO 测试通过。
-   **BLOCKED**：协议不适用于 STDIO、SDK API 不存在/不明确、Server
    factory 不可复用、测试 seam
    不安全，或需要修改既有源码/依赖才能继续。
-   **FAIL**：已进入合规实验，但实际 wire
    behavior、工具行为、输出纪律或隔离出现违反规范/本 SPEC 的结果。

BLOCKED 是有效结论，不得为了得到 PASS 扩大任务范围。

即使 PASS，也只代表 **当前 SDK + PD isolated harness 的双时代 STDIO
readiness 得到验证**，不代表 OpenClaw、Codex、WorkBuddy
的真实二进制支持，也不授权生产迁移。

------------------------------------------------------------------------

## 2. 基线事实与证据边界

以下信息来自架构审计报告，必须在当前 HEAD 重新核对：

  --------------------------------------------------------------------------------------------------------------------
  项目                    审计报告记录                                    本 POC 要求
  ----------------------- ----------------------------------------------- --------------------------------------------
  唯一生产 MCP Server     `packages/pd-mcp-server`                        重新确认

  SDK                     `@modelcontextprotocol/server@2.4.0`            确认 lockfile 与运行时解析版本一致

  生产 transport          legacy `StdioServerTransport` + `connect`       不修改

  Core 边界               PD Core MCP-SDK-free                            保持不变

  生产工具                `pd_recall_principle_pains`、`pd_submit_pain`   从源码读取真实定义

  Skills                  `packages/pd-skills` 单一内容源与 renderer      本 POC 不触碰

  当前 probe              `pd mcp probe` 为 legacy-only                   不修改

  现有保护                workspace binding、stdout/stderr                只核查与本 POC
                          discipline、deadline、admission/orphan          相关的保护；不重复实现或无必要重测内部机制
                          limiter、32 KiB response budget、bounded        
                          shutdown drain、submit receipt/reconciliation   

  宿主                    三宿主 wiring 存在，真实 runtime 未验证         不启动真实宿主，不作支持声明
  --------------------------------------------------------------------------------------------------------------------

### 2.1 日期异常

架构审计文件记载日期为 `2026-11-29`，本 SPEC 日期为
`2026-11-28`。执行代理必须记录实际系统日期、时区、当前 HEAD
和工作区状态。不得修改原报告日期，也不得把其未来日期当作已核实事实。

### 2.2 证据分层

所有结论必须区分：

1.  **Normative protocol support**：目标官方规范明确规定该交互适用于所选
    transport，并给出请求/响应契约。
2.  **SDK capability**：当前安装 SDK 的实际
    exports、类型声明、实现或随包测试证明相应 API/行为存在。
3.  **PD harness verified**：真实子进程 STDIO wire-level 测试证明本次 PD
    harness 可工作。
4.  **Production wiring verified**：当前 PD 生产入口实际使用该路径。
5.  **Host runtime verified**：真实宿主二进制与该 Server 的互操作测试。
6.  **Production approved**：另行架构、安全评审和 Owner 明确授权。

本 POC 最多验证第 1--3 层，不验证第 5--6 层。不得把 SDK 支持写成 PD
生产支持，更不得写成宿主支持。

### 2.3 来源优先级

遇到冲突时按以下顺序判断：

1.  目标 MCP 规范修订的官方 normative text；
2.  当前安装 SDK 的 package exports、types、源码/实现和随包测试；
3.  官方 SDK 对应版本文档/release notes；
4.  PD 当前 HEAD 的源码与测试；
5.  原架构审计报告中的摘要；
6.  第三方文章或推测（不得作为通过 Gate 的唯一依据）。

若无法取得官方规范正文或 SDK 本地证据，标记 BLOCKED，不猜测。

------------------------------------------------------------------------

## 3. 目标与非目标

### 3.1 目标

G1. 冻结当前仓库、SDK、Node 和工作区基线。

G2. 确认 `2026-07-28` 目标规范是否定义适用于 STDIO 的 modern
server/client 交互，并提取精确 wire contract。

G3. 检查当前实际安装的 `@modelcontextprotocol/server` 是否提供对应
modern STDIO serving API；只有本地证据确认后才可使用 `serveStdio`
这一名称。

G4. 检查 PD MCP Server 是否存在可安全复用的 Server factory/registration
seam，且无需改动生产文件。

G5. 在独立 harness 中，以相同 server entry 和相同工具注册逻辑，分别测试
legacy 与 modern client 的真实 STDIO 往返。

G6. 至少使用只读 `pd_recall_principle_pains` 工具（及现有安全测试注入
seam）验证一次真实 handler 调用；若无法安全注入 deterministic fake
recall capability，停止并标记 BLOCKED。

G7. 验证 stdout 纯净、stderr 分离、子进程隔离、基本启动/断连/关闭行为。

G8. 对 `pd_submit_pain` 只验证工具暴露的
schema/元数据及未授权请求被拒绝；不执行成功提交。

G9. 给出 PASS / BLOCKED / FAIL 结论及证据。

### 3.2 非目标

-   不修改 `packages/pd-mcp-server/src/index.ts` 或任何生产启动入口。
-   不修改 `packages/pd-mcp-server/src/server.ts`、工具注册或 handler。
-   不修改 PD
    Core、`packages/principles-core`、`packages/host-runtime`。
-   不修改 OpenClaw、Codex、WorkBuddy
    adapters、payload、manifest、launcher、Hook 或宿主配置。
-   不修改 `pd mcp probe`。
-   不实施 Skills over MCP（POC B）。
-   不实现 MCP Events、Tasks、MRTR、Apps、Agent Identity 或 delegated
    authorization。
-   不创建第二个生产 MCP
    Server、daemon、Provider、Registry、数据库表或服务。
-   不运行真实 Agent、真实宿主、AutoConsumer、Service Host worker 或生产
    Hook。
-   不访问真实用户数据、生产/实验数据库或既有生产/实验 Workspace。
-   不执行成功的 `pd_submit_pain` 提交，不制造 Owner consent，不触发
    Principle/Examiner/RuleCode 或后续 pipeline。
-   不升级、降级、重新安装 SDK 或任何依赖。
-   不修改 package manifest、lockfile、脚本配置、测试配置或 CI 配置。
-   不以 mock/in-memory transport 代替最终 STDIO wire-level 证据。
-   不复制生产工具 schema/handler 到 POC 来制造"兼容"结果。

------------------------------------------------------------------------

## 4. 架构约束与目标拓扑

### 4.1 目标拓扑（仅在 Gate 通过后）

``` text
Legacy client process                         Modern client process
        |                                              |
        | real STDIO                                   | real STDIO
        v                                              v
POC server child process                      POC server child process
        |                                              |
        +----------- same POC child entry -------------+
                           |
                one verified serving API
                           |
              existing PD Server factory
                           |
             existing PD tool registration
                           |
             deterministic fake recall only
```

图中两个 server child process 是分别启动的两个实例，不是一个进程复用两条
STDIO session。

### 4.2 必须满足的实现约束

-   两种 client 测试必须使用同一份 POC child entry 和同一 serving API。
-   不允许分别复制 legacy/modern 两套 PD tool schema 或业务 handler。
-   不允许复制 `server.ts` 中的生产工具注册实现。
-   不允许 import 会自动启动生产 transport、读取生产 Workspace 或启动
    worker 的生产入口。
-   必须确认现有 factory 可独立 import，且 import 无生产副作用。
-   若无可复用 factory，停止并 BLOCKED；不得新增生产 export 方便测试。
-   若当前 SDK 不存在目标 modern STDIO API，停止并 BLOCKED；不得升级
    SDK。
-   若目标规范不定义 modern STDIO 交互，停止并 BLOCKED / NOT
    APPLICABLE；不得擅自改用 HTTP 或其他 transport。
-   若必须伪装成真实宿主或绕过 workspace binding 才能运行，停止并
    BLOCKED。

### 4.3 文件范围

本次只允许新增：

-   本次唯一 run-id 目录中的 POC harness、测试和脱敏证据；
-   最终报告：`docs/architecture/poc/POC_A_DUAL_ERA_STDIO_READINESS_REPORT_v1.1.md`。

建议 run 目录：

`artifacts/poc/modern-mcp/dual-era-stdio/<unique-run-id>/`

若目录/报告已存在，禁止覆盖；另选新 run-id 或 duplicate-safe
文件名，并在报告中记录。

不得修改任何既有文件。不得修改 Git 引用。

------------------------------------------------------------------------

## 5. 前置 Gate 与基线冻结

### 5.1 基线记录

执行前记录：

-   实际日期、时间和时区；
-   仓库路径（最终报告中可脱敏）；
-   branch、HEAD；
-   `git status --porcelain=v2 --untracked-files=all`；
-   staged/unstaged diff 的摘要与 SHA-256（不要把可能含密钥的 diff
    原文写入报告）；
-   现有 modified/untracked 文件清单；
-   现有 modified 与 untracked 文件的 SHA-256 manifest（对 symlink 记录
    link target，不跟随仓库外目标）；
-   Node、package manager 版本；
-   SDK lockfile 版本和实际 runtime resolution；
-   POC 目标目录/报告路径是否已存在。

架构审计记录 HEAD：`e30202366f53df60ccaf7589f7988cf445a52fba`。若当前
HEAD 不同，不得切换分支或重置；以当前 HEAD
为执行基线，重新核对所有相关源码，并记录 HEAD drift。

基线 manifest 必须在创建 POC 文件前计算。随后可将 manifest 写入新 run
目录。不得 stash、clean、format、覆盖或删除 Owner 现有修改。

### 5.2 Gate 0：环境与基线

若仓库状态无法可靠冻结、发现基线文件会被覆盖，或不能保护既有未提交工作，停止并报告
BLOCKED。

### 5.3 Gate 1：规范适用性与 SDK 能力

只读检查：

1.  目标 `2026-07-28` 官方规范是否定义 STDIO transport 下的 modern
    server/client 交互。
2.  modern serving 是否真的通过 STDIO，而不是只适用于 HTTP/Streamable
    HTTP 等其他 transport。
3.  该规范修订的准确初始化/发现方法是什么；只有规范明确规定时才使用
    `server/discover`。
4.  该修订的 wire-level protocol version
    是什么；不得把修订日期直接当成版本字段。
5.  `tools/list`、`tools/call` 在该交互中是否仍适用，以及调用前置条件。
6.  当前 workspace 实际解析的 `@modelcontextprotocol/server` 版本。
7.  package exports、types、声明文件、实现和随包测试是否包含 modern
    STDIO serving API。
8.  `serveStdio`
    是否存在、准确签名、参数、返回值、启动/关闭语义；不得猜测。
9.  同一 serving API 是否明确兼容 legacy initialize
    client，还是需要另一套入口。

若官方规范正文无法取得、规范未定义 modern STDIO、SDK API
不存在/不清楚、或必须升级 SDK 才能继续，停止并标记
BLOCKED。不得通过网络文章或模型推断补齐 schema。

**SDK 版本规则：**审计报告记录 2.4.0。若 lockfile 或运行时解析版本与
2.4.0 不一致，记录 drift 并停止等待 Owner 重新确认基线；不得在本 POC
中自动适配新版本。

### 5.4 Gate 2：PD Server 可复用性

只读检查：

-   `packages/pd-mcp-server/src/server.ts`
-   `packages/pd-mcp-server/src/index.ts`
-   workspace binding 实现
-   工具注册与 capability injection seam
-   相关既有测试
-   package manifest 和 lockfile（只读）

确认：

1.  是否存在不触发生产入口副作用的 Server factory。
2.  能否复用生产 tool registration，而不是复制 schema/handler。
3.  是否存在现有 fake recall capability 注入点。
4.  POC workspace/host binding 是否能在不伪装真实宿主的情况下通过现有
    contract。
5.  import factory 是否会打开真实 DB、读取生产/实验 Workspace、创建
    worker 或启动 transport。

如果必须改动任何既有源码才能复用，停止并 BLOCKED。

如果不能使用 deterministic fake recall 而不连接真实 store，停止并
BLOCKED。不得因为 `pd_recall_principle_pains`
是只读工具就默认真实数据访问安全。

------------------------------------------------------------------------

## 6. Harness 设计

仅在 Gate 0、1、2 全部通过后实施。

### 6.1 进程模型

-   通过真实子进程启动 STDIO server。
-   Legacy 与 modern 分别启动独立 child process。
-   两者使用同一个 POC child entry 和同一个已验证 serving API。
-   捕获 stdin/stdout/stderr、exit code、signal、启动/响应/关闭耗时。
-   不使用 `InMemoryTransport` 作为最终兼容性证据。
-   若当前仓库没有现成 runner/loader 可以安全运行新增
    harness，不安装依赖，停止并 BLOCKED。

### 6.2 环境与 Workspace 隔离

-   使用最小 OS 环境 allowlist；仅保留当前操作系统和 Node
    子进程运行必需的变量。
-   不直接继承完整 parent `process.env`。
-   Windows 下由执行代理确认 Node 运行所需的系统变量（例如
    PATH/SystemRoot/TEMP/TMP，具体以实测为准），不可机械照抄固定清单。
-   剥离所有 PD workspace、experiment、DB、state、cache、worker、service
    identity 等变量；只显式注入本次 POC 所需变量。
-   不从 `cwd`、`HOME`、`USERPROFILE` 推导 workspace。
-   如需 workspace，只使用本次新建的 POC 临时目录。
-   只允许使用现有 binding contract 明确支持的 test marker；不得伪造
    OpenClaw/Codex/WorkBuddy 身份。
-   如果 binding 只接受真实宿主身份，则本 POC 不绕过它，直接 BLOCKED。

### 6.3 数据隔离与工具调用

-   不连接生产/实验 DB、trajectory/evolution/event store。
-   不启动 worker、AutoConsumer、Service Host 或 Agent。
-   `pd_recall_principle_pains`：仅在现有注入 seam 可提供 deterministic
    fake 且能证明不访问真实 store 时执行成功调用。
-   `pd_submit_pain`：只允许读取
    schema/metadata，并测试缺少授权时按当前生产规则拒绝。**不执行成功
    submit，不伪造 Owner consent，不创建
    receipt/task，不触发下游流程。**
-   不因测试方便而设置 `enableSubmitTool` 或绕过 host/Owner
    authorization gate，除非该行为本来就是现有、受测试约束的专用 fake
    seam；即便如此，本 POC 仍不需要成功 submit。

### 6.4 STDIO 输出纪律与证据脱敏

-   stdout 只允许协议帧。
-   stderr 只允许脱敏诊断。
-   不允许 banner、debug、测试进度写入 stdout。
-   stdout/stderr 原始字节仅在内存中解析；默认不持久化 raw logs。
-   只保存经过脱敏的 JSON-RPC transcript、帧摘要、字节数和 SHA-256。
-   若测试数据完全是固定 synthetic fixture 且完成 secret
    scan，可保存脱敏
    transcript；不得保存包含真实路径、用户标识、token、API key 或 Owner
    consent secret 的原始帧。
-   无法解释的非协议 stdout 字节属于 FAIL。

### 6.5 现有内部保护的处理原则

本 POC 不重新实现，也不要求重复压力测试 PD 内部治理逻辑。对以下机制：

-   workspace binding；
-   stdout/stderr discipline；
-   deadline；
-   admission/orphan limiter；
-   response budget；
-   bounded shutdown drain；
-   submit receipt/reconciliation；

执行以下处理：

1.  以当前 HEAD 源码核对其存在与实际边界；
2.  复用现有、已存在且安全的测试结果作为回归证据；
3.  只对 POC 新增的 transport/process 生命周期行为进行必要 black-box
    测试；
4.  不新增内部 limiter 压测、不模拟真实 submit
    timeout、不重跑可能访问真实 DB 的集成测试；
5.  若 harness 需要绕过/关闭这些保护才能运行，则 BLOCKED。

最终报告必须区分
`SOURCE_REVIEWED`、`EXISTING_TEST_REFERENCED`、`POC_BLACK_BOX_TESTED` 和
`NOT_RETESTED`，不能把源码阅读写成运行测试通过。

------------------------------------------------------------------------

## 7. 协议测试流程

### 7.1 Legacy 路径

1.  启动 POC server child process。
2.  使用当前 SDK 明确支持的 legacy client/transport 发起 initialize。
3.  仅使用 SDK 和 legacy 规范共同确认的 legacy protocol
    version；架构审计列出的 `2025-11-25`、`2025-06-18`
    等版本需重新核对。
4.  按对应规范发送 initialized notification（若要求）。
5.  执行 tools/list。
6.  执行 `pd_recall_principle_pains` 的 deterministic fake 调用。
7.  检查 `pd_submit_pain`
    工具暴露情况及无授权调用的拒绝行为（仅在调用不会产生真实副作用时）。
8.  正常关闭 client/server。

### 7.2 Modern 路径

1.  启动同一 POC child entry 的独立 server process。
2.  严格按 Gate 1 已确认的 `2026-07-28` 规范 STDIO 流程发起 modern
    初始化/发现。
3.  只有当规范正文明确规定 `server/discover`
    时，才调用该方法；否则使用规范规定的实际方法。
4.  不得将 `2026-07-28` 修订日期直接写入 protocol version
    字段，除非规范明确要求。
5.  按规范规定执行 tools/list、tools/call（若这些方法在该交互中适用）。
6.  执行 `pd_recall_principle_pains` deterministic fake 调用。
7.  对 `pd_submit_pain` 只测试 schema/metadata 和未授权拒绝。
8.  正常关闭 client/server。

### 7.3 双时代一致性

比较： - PD 工具名称集合； - 输入 schema； -
description/annotations（只比较源码真实声明的字段）； - recall fake
handler invocation； - 返回内容语义； - 错误分类。

允许协议 envelope 不同；不允许 PD tool contract 或 handler
业务语义发生非预期变化。

若 modern 规范没有规定与 legacy 相同的 tools
surface，必须明确记录不可直接比较的字段，不得为了做 parity
而人为映射或改写生产 schema。

------------------------------------------------------------------------

## 8. 最小测试矩阵

  -----------------------------------------------------------------------------------------------------------------------------------
  ID                测试              级别              通过条件
  ----------------- ----------------- ----------------- -----------------------------------------------------------------------------
  POC-00            基线冻结          必需              branch/HEAD/status/hash manifest 已保存

  POC-01            SDK pin 与        必需              lockfile/runtime 版本一致；API 证据完整
                    exports                             

  POC-02            规范与 STDIO      必需              官方规范明确支持目标 STDIO 交互及准确 wire contract
                    适用性                              

  POC-03            PD factory        必需              无既有源码改动、无 import 副作用、工具注册可复用
                    可复用性                            

  POC-04            Legacy            必需              真实 STDIO 子进程成功完成规范流程
                    initialize +                        
                    tools/list                          

  POC-05            Legacy recall     必需              只调用 deterministic fake，输出符合真实 schema
                    tools/call                          

  POC-06            Modern            必需              使用规范明确规定的方法，真实 STDIO 子进程成功完成
                    初始化/发现                         

  POC-07            Modern tools/list 条件必需          目标规范定义该方法时成功；否则记录不适用及依据

  POC-08            Modern recall     条件必需          目标规范定义该方法时成功，且 handler 语义与 legacy 等价
                    tools/call                          

  POC-09            Tool contract     必需              对可比较字段，legacy/modern 与源码契约一致
                    parity                              

  POC-10            Submit            必需              `pd_submit_pain`
                    authorization                       未授权请求被拒绝且无副作用；若无法安全调用则只做源码/既有测试核查并标记限制
                    negative test                       

  POC-11            stdout/stderr     必需              stdout 仅协议帧；stderr 与持久化证据已脱敏

  POC-12            env/workspace     必需              仅 POC allowlist/workspace；无宿主身份伪装或 fallback
                    isolation                           

  POC-13            process lifecycle 必需              启动失败、client disconnect、正常关闭无遗留 child process

  POC-14            side-effect audit 必需              未发现 DB/Workspace/worker/真实提交副作用；无法证明时不得 PASS

  POC-15            existing guard    必需              相关内部保护有源码定位；既有测试结果被正确分类，不冒充本 POC 新测试
                    regression review                   

  POC-16            Git integrity     必需              既有文件 hash/status 不变；仅新增授权 POC 文件
  -----------------------------------------------------------------------------------------------------------------------------------

**不属于本 POC 必测项：**并发压力、orphan limiter 压测、10 秒 deadline
压测、32 KiB response budget 压测、submit timeout receipt/reconciliation
全流程。它们属于 PD 内部机制，除非现有独立测试已安全覆盖，否则本 POC
仅做源码审查和既有测试引用，不扩大实验。

------------------------------------------------------------------------

## 9. 停止条件与判定

### 9.1 BLOCKED

出现任一情况即 BLOCKED：

-   目标规范没有定义 modern STDIO 交互；
-   官方规范正文/具体 wire contract 无法核实；
-   `serveStdio` 或等价 API 在当前 SDK 中不存在/契约不明；
-   当前 SDK lockfile/runtime 版本不一致或偏离审计基线；
-   同一 serving implementation 不支持 legacy 与 modern
    client，且需要生产双入口/双 Server 才能继续；
-   PD Server factory 不可安全复用；
-   无安全 deterministic fake recall seam；
-   workspace binding 需要伪造真实宿主身份；
-   需要修改任何既有源码、依赖、配置或 Git 引用；
-   无现成工具链可执行 harness 且需要新增依赖。

### 9.2 FAIL

出现任一情况即 FAIL：

-   已确认的规范流程被实现错误；
-   stdout 出现无法解释的非协议输出；
-   stderr/transcript 泄露敏感信息；
-   工具 schema/handler 发生非预期变化；
-   workspace/DB/生产/实验环境访问越界；
-   未授权 submit 未被拒绝或产生副作用；
-   child process 无法按约定关闭并留下进程/资源泄漏；
-   任何现有保护被绕过或弱化；
-   出现未经授权的既有文件、依赖、配置、数据或 Git 引用变化。

### 9.3 PASS

必须同时满足：

1.  Gate 0--2 全部通过；
2.  目标规范明确支持 modern STDIO；
3.  当前锁定 SDK 提供可验证的 serving API；
4.  legacy 与 modern 流程通过真实 STDIO 子进程测试；
5.  同一 child entry / serving implementation / PD factory 被复用；
6.  recall fake 调用成功，PD tool contract parity 通过；
7.  submit negative authorization test 无副作用，或其受限证据满足本 SPEC
    的明确替代判据；
8.  stdout/stderr、workspace、进程和副作用门禁通过；
9.  Git baseline 完整性通过；
10. 报告明确说明未验证真实宿主，不授权生产迁移。

任何必需 Gate 或测试无法验证，整体不得 PASS，应 BLOCKED。

------------------------------------------------------------------------

## 10. 证据与交付

### 10.1 证据文件

每次运行至少保存：

-   `run-metadata.json`：实际日期/时区、branch、HEAD、SDK/Node
    版本、OS、run-id；
-   `baseline-status.txt`：执行前 status；
-   `baseline-hash-manifest.json`：执行前 modified/untracked 文件 hash；
-   `sdk-protocol-inspection.md`：规范来源、版本语义、方法/字段依据、SDK
    exports/types/signature；
-   `server-factory-inspection.md`：factory 复用与 import side effect
    审查；
-   `legacy-transcript.sanitized.jsonl`；
-   `modern-transcript.sanitized.jsonl`；
-   `stderr-sanitized.log`；
-   `test-results.json`；
-   `test-results.md`；
-   `side-effect-audit.md`；
-   `git-after-status.txt`；
-   最终报告。

不得默认保存原始 stdout/stderr。只保存经过脱敏的帧/诊断、长度和 hash。

### 10.2 最终报告路径

`docs/architecture/poc/POC_A_DUAL_ERA_STDIO_READINESS_REPORT_v1.1.md`

若路径已存在，不覆盖，使用唯一新文件名并说明。

报告必须包括：

1.  Executive Summary；
2.  实际执行日期、branch、HEAD、Node/SDK 版本；
3.  来源审计日期异常；
4.  目标规范是否适用于 STDIO 及官方来源证据；
5.  SDK API 检查；
6.  PD factory 可复用性；
7.  harness 架构；
8.  legacy/modern 脱敏 transcript 摘要；
9.  tool schema/handler parity；
10. stdout/stderr、环境与 Workspace 隔离；
11. submit negative test；
12. 内部保护的源码审查/既有测试引用/未重测项；
13. 完整测试矩阵；
14. side-effect audit；
15. Git baseline hash 比对；
16. 未验证事项；
17. 最终 PASS/BLOCKED/FAIL；
18. 明确声明未测试真实宿主、未执行 POC B、未授权生产迁移。

------------------------------------------------------------------------

## 11. 回滚与结束条件

-   不执行 `git clean`、`reset`、`stash`、`checkout`、`rebase`、commit
    或 push。
-   不删除/修改执行前已有文件。
-   POC 子进程必须退出；若异常，先保留脱敏证据，再只终止本次 POC
    启动的子进程。
-   不自动删除临时目录或证据。
-   若发现疑似真实数据访问或敏感信息泄漏，保留必要证据并停止，不自动清理现场。
-   任务结束后不得自动启动 POC B、生产迁移或其他重构。

------------------------------------------------------------------------

## 12. 与原架构审计的对应关系

本 SPEC 只承接原报告中 POC A 的建议：

-   §3：唯一生产 MCP Server、SDK 版本、legacy transport；
-   §4：三个宿主的证据边界；
-   §7：安全与隔离问题；
-   §8：modern MCP capability assessment；
-   §9：未来方案 B 的最小接入方向；
-   §11--12：保持 Core 与现有宿主边界、兼容性验证；
-   §14：LIMITED_POC 决策。

原报告 Appendix 中的源码路径和官方 URL
只是审计线索。执行时必须重新核对当前 HEAD，并保存具体规范章节与 SDK
本地证据。

**本 SPEC 不授权生产迁移，不授权 POC B，不授权新增生产服务或重构。**
