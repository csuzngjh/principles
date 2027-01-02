# PD Observatory · M5 真实运行闭环实施与验收报告

| 项目 | 记录 |
|---|---|
| 日期 | 2027-01-02（UTC+8） |
| 任务来源 | Owner M5 真实运行闭环任务书（PR #3437 通过独立工程质控后进入 M5） |
| 实施工作树 / 分支 | `D:\Code\_worktrees\principles\adhoc-20270102-observatory-m5-real-de218c` / `ai/adhoc-20270102-observatory-m5-real-de218c` |
| 基线 | 已过四轮独立质控的 PR #3437 分支头 `b9fa8610c`（stacked PR #3441 base 为该分支）。**QC 第五轮后分支已 rebase 到纯 `b9fa8610c` 基线，去掉了早先混入的 `origin/main` 合并提交 `5589daaae`**，PR 相对 base 的三点差异只含本 M5 变更文件，不再含主线无关重构/changeset（§9 F9 中引用的 `704e06b79` 为当时主线版本调查的历史事实）。 |
| 授权边界 | Owner 授权真实数据只读观测、故障调查、代码修复、隔离验证及效果复查；**未授权**合并 PR、发布版本、重装正式运行时、修改 `.pd/` `.state/` 或治理数据。全程零违规写入 |
| 独立质控 | 原 Codex 助手继续担任独立质控负责人；本 PR 保持未合并提交复审 |

> **七阶段状态总览（本报告最重要的纪律）**
> 1. 代码已实现 ✅（缺口一、缺口二、`live-*` 统一入口、orphan 幂等修复）
> 2. 生产路径已接通 ✅（`main(argv, projection)` 受信维护通道 + 宿主原生加载日志 + WAL 快照子进程 + 生产 `createProductionHostRuntime` 写入路径）
> 3. 隔离测试已通过 ✅（与 Codex 并行 QC5 提交整合后：标准命令 `npm run test:scripts:core -- pd-observatory` **121/121** 连续两次通过；根目录直接 vitest 默认并行 **121/121**、串行 **121/121**；orphan 生产回归 **4/4** 经独立进程红转绿验证；下游既有测试全绿）
> 4. 真实宿主实际加载 **三宿主统一保守不宣称（与 Codex 独立质控最终口径一致）**：本地采集器对 OpenClaw/Codex/WorkBuddy 一律输出 `loadedByHost=[]`、`nativeReceipts=[]`、`availability.native=false`（`reason=host_instance_loaded_version_unverified`），所有库存/活动 triage 信息 `loadProven:false`；`compare` 对三种历史启发式 producer 一律拒发 `loaded_receipt_binding_unverified`。**本次 orphan 修复位于 `principles-core`，现场所有宿主均未加载新修复代码**
> 5. 真实运行症状恢复 **部分未发生**：orphan 写放大症状在现场修复部署前不会恢复（现场 compare 如实停在 `insufficient_evidence`）；OpenClaw 规则 unknown 症状经正式 compare 判定为 **`persists`**
> 6. 修复归因成立 **仅工程与副本层成立**（同一输入修复前红、修复后绿、真实副本重放 0 新增且反向用例保留）；现场归因待部署加载后新机会证明
> 7. Agent 行为改善 **未发生 / 未评估**（`behavior: not_evaluated`；PD-Lab D 级实验未在本轮授权与范围内执行，不以日志消失或计数推断行为改善）

---

## 1. 两个技术缺口的实现与生产接线说明

### 1.1 缺口一：真实运行数据提取器与受信维护执行环境（Connection Before Creation）

未新建任何数据库、守护进程、授权账本、模型调用或网络通道；全部复用现有能力：

| 环节 | 复用的现有能力（权威位置） | 新增连接代码 |
|---|---|---|
| 绑定工作区核验 | 安装器绑定清单 `~/.pd/install.json` 的 `workspaces[]` | `scripts/dev/observatory-live.mjs` `createMaintenanceSession`（realpath 比对，非绑定拒绝 `maintenance_authorization_required`） |
| 会话材料读取授权 | `readSourceMaterialAuthorization`（`@principles/host-runtime/source-material-authorization`，直接查 consent v3 账本，无缓存、撤回即时生效） | 扫描前、提取后输出前、保存后、compare 前均实时重验 |
| 本地暂停控制 | `localObservationPause(workspaceDir)`（只读调用，不传写参，不碰 marker） | 同上，暂停时 fail-closed 拒绝 |
| 前向观察授权状态 | `inspectForwardObservationAuthorization`（`@principles/core/runtime/forward-observation-scope`） | 作为 provenance 只读上报；不把产品采集许可或 `local_owner_default` 当作复制授权，也不把前向实验许可当运维授权 |
| 本次 Owner 维护授权的任务绑定 | Owner 在对话中明确下达的只读维护任务书 | 短租约内存投影（默认 30 分钟，`purpose='observatory_m5_maintenance'`），`generation` 派生自**当前宿主 consent 记录规范 JSON + 宿主 + purpose + workspaceRef**（**QC 五轮解耦：不再混入 `active.json` 安装/release 代次**，也不混入其他宿主的 consent 项）；**不新建授权账本、不自签文件、不落地 `workspace-bindings.json`** |
| WAL 一致性快照 | `snapshotPair`（`scripts/dev/pipeline-funnel-snapshot.mjs`）与 `stageWalSnapshot`（`@principles/core/runtime/pain-recall`）+ `observatory-snapshot.mjs` 的 `createManagedRoot`/`verifyManagedRoot` | `scripts/dev/observatory-live-reader.mjs` 在受管临时根子进程内执行（`TMP/TEMP/TMPDIR` 重定向到工作树 `.tmp/observatory/snap-*`），先验证 `os.tmpdir()` 落点；**生产原库零 SQLite 打开**；只 SELECT 白名单非敏感列；关闭句柄后 dispose；父进程验证临时根残留为 0 再删目录，残留即 `cleanup_failed`（exit 4） |
| 真实行转换与检查 | 纯检查引擎 `analyze`（`observatory-checks.mjs`）与报告构建 `buildReport`/`main(argv, projection)`（`scripts/dev/pd-observatory.mjs`） | reader 把真实查询结果严格映射为各检查 `rowsByCheck` 契约（`isId`/`isAt` 规范化、未知文本绝不外带）；`complete` 由真实读取覆盖计算，`source` 显式标注 `pd_record` |
| 报告留存与比较 | 既有 `--save` 原子发布、`atomicWriteSeal`（报告 `.sha256` sidecar）、`plan --seal`、`verifyRealReport`、compare R1–R4 证据下限 | 新增 `live-scan` / `live-plan` / `live-compare` CLI 子命令（在 `pd-observatory.mjs` 唯一入口内）调用 `runLiveScan` / `runLivePlan` / `runLiveCompare`，底层仍调用同一 `main()` |

**Owner 本次授权如何接入现有可核验环境（不自签说明）**：PD 的 consent 账本与 `install.json` 是**已有的、非本工具写入的权威状态**——本工具只读取并实时核验它们，绝不写入。Owner 本次对话指令的任务租约（purpose + 失效时间）只存在于本次进程内存投影中。QC 五轮将授权代次与运行时版本代次彻底分离：`generation` 只随**本宿主 consent 记录语义内容**、purpose、workspaceRef 变化；**正常升级产品/更换 loadedVersion 不改变 `generation`**（隔离测试模拟 `installedVersion` 与 `loadedByHost.version` 同时升级后，`live-compare` 正常执行不抛 `authorization_changed`）。真实撤权（`revoked`）或暂停立即被 `assertLive` 阻断（`maintenance_authorization_required`）；重新授权导致 consent 记录内容变更、purpose 变更或跨工作区混比则抛 `authorization_changed`。均经正式入口隔离测试验证。

### 1.2 缺口二：实际加载证据生产者

> **最终整合声明（QC 第五轮与 Codex 并行修复合并后的有效口径，覆盖本节下文早期描述）**：三宿主本地日志采集器（OpenClaw 注册日志、Codex `hook_timing`、WorkBuddy `HookExecutor`）**一律不输出 native 加载条目或回执**（`loadedByHost=[]`、`nativeReceipts=[]`、`native=false`），且 `compare` 拒绝任何携带 `openclaw_gateway_native_log` / `codex_host_hook_timing_log` / `workbuddy_host_hook_executor_log` producer 的历史回执（报 `loaded_receipt_binding_unverified`，即使报告密封有效）。调查者需要的进程/版本信息以 triage 形式放在 `availability.observedGatewayTriage`（OpenClaw 观测到的网关 PID 与注册时刻）和 `availability.inventoryOnly`（分离的 adapter 与 `@principles/core` 版本，全部 `loadProven:false`）。详见 §11.4 与 §11.7。

生产者 `scripts/dev/observatory-load-evidence.mjs`（只读、独立开发工具模块，在产品热路径零侵入）：

- 证据源为**宿主进程自己写的运行日志**，而非 PD 自报或安装清单：
  - OpenClaw 网关日志：`~/.openclaw/tmp/openclaw/openclaw-*.log` 中 `Principles Disciple Plugin registered.` 与 `plugins.gateway-load.plugin.principles-disciple ... loadFailedCount=0.0 registerFailedCount=0.0`。
  - Codex 宿主日志库 `~/.codex/logs_2.sqlite`（用 `stageWalSnapshot` 只读暂存副本读取，绝不直接打开原库）的 `codex_hook_timing` 记录：`plugin="principles-disciple" status=Completed failed=false exit_code=0`。
  - WorkBuddy 宿主日志 `~/.workbuddy/logs/<日期>/*.log`：`[HookExecutor]` 的 `wrapper.cjs` spawn 与子进程退出 `code=0 timedOut=false` 配对（宿主在 exit 行截断了 `cmd=`，采集器按子进程 PID 关联已确认的 `wrapper.cjs` spawn，绑定更严）。
- **版本区分（源码 / 安装 / 配置 / 实际加载）**：
  - 报告 `versions.installedVersion`：来自 `~/.pd/active.json`（安装产品版本 `2.14.12`）。
  - `loadedByHost[].version`（`trust:'native'`）**仅在 native 证据充分时输出**：目前只有 OpenClaw 满足（`version=8.5.2` 插件 bundle 版本，bundle 内嵌 `@principles/core` 代码已用特征串核实，加载 bundle 即加载其内嵌 core 字节，`components.core.loadProven=true`）。Codex `0.20.2`（插件包 `0.3.125`）与 WorkBuddy `0.13.5`（宿主应用 `5.14.3`、wrapper `0.2.2`）现在只在 `loadAvailability.inventoryOnly` 中作为**库存版本**呈现，并同时列出经 `createRequire(adapterEntry).resolve('@principles/core/package.json')` 解析出的独立 core 包版本（两者当前均为 `@principles/core 14.9.2`）与 `loadProven: false`——明确"adapter 版本 ≠ core 版本，且两者都未获 native 内存加载证明"。
  - 回执字段绑定：`host`、`scopeRef`、`instance`、`version`、`loadedAt`、`evidenceRef`（回执 ref）及原生来源 `producer`/`originRef`（可回溯到具体原生日志行/时刻），`factCode='loaded_version_receipt'`，`trust='native'`。
- **字节未替换证明（防止"加载的是旧字节，标的是新版本"）**：要求被加载入口文件 `mtime <= loadedAt`（仅 2–5s 时钟容差），且 Codex 宿主进程 PID 当前存活、WorkBuddy 宿主 PID 当前存活；把入口文件 SHA-256 记入 provenance（非敏感摘要）。
- 不满足上述条件时输出 `loadedByHost: []`（不伪造任何加载声明），并在 `loadAvailability` 写明拒绝原因。**绝不由安装清单推断实际加载**（`install.json` / cache 目录名 / `active.json` 单独都不能产生 native 加载条目）。

---

## 2. OBS-01 至 OBS-07 真实数据覆盖矩阵

下表为**提取器接线后在本机实测**的真实来源与覆盖情况（适用分母是否非空取决于现场窗口内是否有对应机会）：

| 检查 | 真实权威来源（读取入口） | 提取逻辑要点 | OpenClaw 宿主实测 | Codex 宿主实测 | WorkBuddy 宿主实测 |
|---|---|---|---|---|---|
| OBS-01 | 工作区 `governance_transcript_checkpoints`（WAL 副本只读）+ 生产定位器 `locateCodexTranscriptByRolloutIdentity` + 独立磁盘枚举 `auditFiles` | 仅 `archive_handled`（`lookup=catch_up_transcript_archived`, `repeatWarnings=0`）、真实定位失败（missing/ambiguous）产出事件行；正常 live 文件不伪装 warning | 不适用（引擎按协议跳过非 Codex） | 24h/72h/168h 均 `clear`（1 个已归档 checkpoint 正确定位为 `archive_handled` 对照；无真实 missing 定位失败） | 不适用 |
| OBS-02 | `idle_audit_outcomes`（trajectory 副本）+ `idle_audit_principle_verdicts` / `idle_audit_intent_verdicts`（verdict 行） | 直接复用生产 outcome 枚举、`execution_stage`、`budget_reserved`、`adapter_started`、`transport_attempts`；verdict 行如实读取（本机三库两 verdict 表行数均为 0） | `finding`：`idle_audit_no_effective_judgment`（24h 3 次 `invalid_output` 且 `completion_unconfirmed`；72h 19 个终态分母含 18 `model_failure` 但 0 有效判断） | `clear(no_applicable_audit)`（窗口内 5–19 条全是前置停止 `inconclusive:*`，`adapterStarted=0`） | `finding`：`idle_audit_no_effective_judgment`（6 个不同键 `invalid_output`、5 个 `completion_unconfirmed`、0 有效判断） |
| OBS-03 | `state.db` `policy_decisions`（WAL 副本白名单列） | `decision_id` 去重键，`version=artifact_id`，`activation=activation_id`，`unknownFacts` 从 `trace_json.unknownFacts` 提取 `id+reason`（过滤非安全 token） | `finding`：`rule_unknown_rate_above_threshold`（24h live 522 决策、unknown 128 = **24.52%**、12 session；全部为 `action.commandClasses`：`command_dynamic_unresolved` 110、`command_unparsed` 18） | `not_applicable(no_decision_records)`（`policy_decisions` 0 行） | `not_applicable(no_decision_records)`（`policy_decisions` 0 行） |
| OBS-04 | trajectory `observation_opportunities` + state `policy_decisions`（模式核对） | 只将 `pd_action ∈ {deny, allow}` 映射为获胜 Gate 决策行（`winner=true, turnEnd=false, mode=live`）；`unevaluated` 不伪造成 allow/deny；所有行共享同一 `rule` 字段避免假 `identity_conflict` | `finding`：`post_for_denied_unresolved` **P1**（4 组、跨 2 个会话，live deny 后出现冲突 Post 事实；`missingEvidence: ['trusted_native_disposition']`） | `not_applicable(no_live_call_opportunities)`（581/582 机会为 `unevaluated` 而非 allow/deny Gate 裁决） | `not_applicable(no_live_call_opportunities)`（窗口内无 deny/allow 获胜决策） |
| OBS-05 | `state.db` `tasks` + `runs` + `.state/<host>-worker-liveness.json` 当前已完成周期 | `needs_human_review → waitReason:'owner'`（合法等待）；`pending` 才可调度；单次快照只有 1 个已证明周期，不伪造多周期 | `waiting(legitimate_wait)`（67 个 Owner 等待合法保留，0 误报停滞；4 个 pending 可调度） | `not_applicable` / `clear`（库存 4 个任务全 `succeeded`） | `not_applicable(no_tasks_in_window)`（`tasks` 表 0 行；WorkBuddy 仅显式 `PD记录痛苦：` 产生 Pain，属产品既定边界非故障） |
| OBS-06 | 引擎要求"精确原生身份 + 契约必采"的原生事件输入 | 校准后不再把 code-mode `exec` 子命令转录行当 hook 义务事件（消除误报）；无合格输入时诚实 `not_applicable`；独立聚合信号改由 `--explain` `observedSignals` 提供 | `not_applicable(no_schedules_or_native_events)` | `not_applicable`（引擎输入），但 **`--explain` `observedSignals` 提供真实入口证据**（窗口内 orphan 诊断与 `hook_timing` 成败统计） | `not_applicable`（当前检查器来源范围） |
| OBS-07 | state `policy_decisions`（live gate 边）+ `intervention_evidence_records`（delivery 边） | gate `finalSelected=true`（已入选并产生决策记录），`decision` 由 `conclusion` 映射；delivery `delivered=true`（PD 投递记录）但**不伪造独立 `receipt`** → 缺宿主独立回执时诚实报 `delivery_receipt_missing` P2 覆盖线索 | `finding`：gate fulfilled 394 / unknown 128（不判违规）；delivery `delivery_receipt_missing`（682 次投递缺宿主独立接收回执的覆盖线索，非 Agent 未遵循证据） | `not_applicable`（无 live gate/delivery 记录） | `not_applicable` |

---

## 3. 三宿主实际运行与证据可用性报告（实测时刻 2027-01-02 约 15:12–15:25 UTC+8）

| 维度 | OpenClaw | Codex | WorkBuddy |
|---|---|---|---|
| 宿主运行状态 | OpenClaw gateway **在运行**：PID `10568`，监听 `127.0.0.1:18789`，启动于 `2027-01-02T01:15:39Z`（09:15:39 本地） | Codex App / `app-server` **在运行**：`codex.exe app-server` PID `37036`（宿主日志 `process_uuid` 前缀 `pid:37036:...`），App 启动于 `2027-01-02` 09:28 本地 | WorkBuddy 主进程 **在运行**：宿主 PID `38564`（`[HookExecutor]` 日志活跃，最近 hook 退出记录于扫描前几秒内） |
| 已安装运行时 | `~/.pd/runtime`（`active.json`：`productVersion 2.14.12`、`sourceCommit 3829335d9`、安装代次 `generation 36`，安装于 01-01 23:46） | 同一 canonical runtime + Codex 插件 cache 三版本目录（`0.3.122` / `0.3.124` / `0.3.125`），`pd-locate` 官方定位当前插件根为 `0.3.125` | canonical runtime `workbuddy-adapter` + 插件 cache `0.2.2`（`wrapper.cjs` dumb transport） |
| 实际加载代码版本（最终整合统一口径） | **native 未证明（不产回执）**：注册日志观测到网关 PID `10568`（启动 `01:15:52Z`）、插件注册 `01:17:27.150Z` 作为 `observedGatewayTriage`（`loadProven:false`）；库存插件版本 `8.5.2` 在 `inventoryOnly.plugin` | **native 未证明（不产回执）**：Hook Completed 计数在 `observedHookExecutions`；`inventoryOnly` 分离记录 adapter `0.20.2` 与解析到的 core `14.9.2`（`loadProven: false`） | **native 未证明（不产回执）**：`inventoryOnly` 分离记录 adapter `0.13.5` 与解析到的 core `14.9.2`（`loadProven: false`） |
| Consent v3 账本（`readSourceMaterialAuthorization`） | 目标宿主 `granted`（本工具实时重读核验通过） | `granted`（`install_default`，实时核验通过） | `granted`（`install_default`，实时核验通过） |
| 前向观察授权 | `ok:true, mode:'real_pilot'`，有效至 `2027-04-01`（限 openclaw） | `ok:true, mode:'real_pilot'`，有效至 `2027-01-20`（限 codex） | 试点授权 `expiresAt 2026-12-19` **已过期**，检查器回退 `mode:'local_owner_default'`（`local_owner_default` 不被本工具用来授予维护复制权限；复制权限来自 consent `granted` + Owner 本次维护指令租约） |
| 原生 Hook 可观测性 | OpenClaw 网关 `openclaw-*.log` 可读（JSON 行，含 `_meta.date`） | `logs_2.sqlite`（90MB+，`stageWalSnapshot` 可读）含 `codex_hook_timing` 与 `codex_core_plugins::*`；原生日志**不含**版本字符串本身（版本绑定靠已加载入口文件 mtime+sha256 核验） | `HookExecutor` spawn 行含完整 wrapper 路径与版本目录，exit 行 `cmd=` 被宿主截断且 `code=0` 的退出被标为 `abnormal exit` Warning（退出码语义口径问题，见 §4 发现 F8） |
| 独立宿主会话文件（C 级回执） | 本批 4 个 deny 冲突所属会话（前缀 `fc7536af`、`bd2bb03c`）的原生 `.trajectory.jsonl` 在 `agents/main/sessions/` 下已不存在（原生轮转/清理），**无法独立核验拒绝后是否执行** | 原生 rollout 文件可读（含 `.jsonl.zst` 归档与巨型活跃 `.jsonl`）；code-mode 下为 `custom_tool_call name="exec"`（1102 次）而非 `function_call` | 原生会话转录存在（workbuddy catch-up `catchUpProcessed: 30` 证明可读），未抽取原文进报告 |

---

## 4. 首次真实巡检发现清单（不预设故障目标，按实际影响排序）

巡检方式：三宿主绑定工作区 × 24h / 72h / 168h 九个窗口全量适用检查，全部 `coverage.status='complete'`（共 9 份 `--save` 真实报告，报告只存哈希别名与枚举，不含正文/路径）。每次端到端耗时 **1.9–3.0 秒**（含子进程 WAL 快照、原生证据采集与报告构建），引擎计算本身仅 `3–78 ms`。另附 `--explain` 的独立聚合信号（`observedSignals`）。

| 编号 | 优先级/影响 | 发现 | 证据与来源 | 分类（真实异常 / 合理等待 / 正常反例 / 数据不足 / 观测系统问题） |
|---|---|---|---|---|
| **F1** | **P1 · 高**（观测成本持续发生却无新价值、写放大 6.2 倍） | Codex `orphan_post_tool_call` 覆盖诊断被**重复写放大**：7 天窗口内 7874 行诊断仅对应 **1271 个**唯一 Post（`toolCallRowid` 唯一数）；其中 **41 个 Post 各被写入精确 162 次**相同诊断（`41×162=6642` 行，占 84%），时间戳间隔精确 **120 秒**、从 `2026-12-31T14:58:01Z` 持续到 `2027-01-01T04:53:27Z`（约 9.9 小时） | Codex trajectory 快照副本独立 SQL 聚合（`COUNT(DISTINCT json_extract(...toolCallRowid))`）；调用链 `production-pain-evidence.ts:761`（已存在行重放分支）→ `forward-evidence.ts:409` orphan 分支无条件 INSERT；违反该文件 722 行"same physical host-call identity is idempotent"注释契约与既有 ERR-244 指纹 | **真实异常（代码缺陷，已在本 PR 最小修复）**；根因非宿主丢数据——是重放诊断无幂等。属于此前无专用告警的新问题（SPEC 历史样本只记录过 213 条 `missing`） |
| **F2** | **P1 · 高**（宿主侧 hook 执行大面积失败） | Codex 宿主原生日志 `codex_hook_timing` 显示 `principles-disciple` hook **大面积 Failed 且子进程未启动**：窗口 `2026-12-28T11:56Z` 至 `2027-01-02T06:27Z` 跨 7 个宿主进程 PID，共 **753 次 Failed vs 27 次 Completed**（PreToolUse 283 Failed / 18 Completed；PostToolUse 367 Failed / 5 Completed；UserPromptSubmit 41/2；SessionStart 37/1）。**近 24h 窗口仍在持续**（PreToolUse 71 failed vs 9 completed、PostToolUse 76 failed vs 2 completed）。Failed 特征为 **`ms=1–3ms` 且 `exit_code` 缺失**（子进程 1–3ms 内未启动成功），非超时（timeout=5s）、非 adapter 内部非零退出（Completed 全部 `exit_code=0, ms≈2000–2800ms`） | `logs_2.sqlite` 快照副本 `target='codex_hook_timing'` 原生日志（C 级宿主证据）+ `observedSignals.codexHookTimingWindow`。交叉分布：大量 Failed 集中在 `thread_spawn` / `startup_prewarm` 上下文的线程（含 `inter_agent_communication` 子代理相关线程），而主会话 `01a2d1df-...` 在 PID `37036` 内多次 Completed | **真实异常（宿主侧 hook 派发/启动层失败）**，但**最早分歧点在宿主闭源 `codex_hooks::engine::dispatcher` 内部**，现有日志未给出失败原因文本 → 根因细节属**数据不足**，不强行改 PD adapter 代码掩盖 |
| **F3** | **P1 · 高**（拦截后仍记录到执行冲突线索） | OpenClaw **4 组 P1 `post_for_denied_unresolved`**（`post_for_pd_denied_opportunity` 诊断 4 条）：24h 内（`2027-01-01T14:51Z`、`14:58Z` 与 `2027-01-02T03:07Z`、`03:14Z`）跨 2 个会话，4 个机会 `pd_action='deny'`、`execution_state='not_executed_pd_blocked'`，但收到声称执行的 Post 而记为冲突（`conflict_count` 递增）。正式 compare 对未知率症状给出 `persists`；对冲突本身，引擎正确输出 `possible_refusal_misclassification` 假设与 `missingEvidence: ['trusted_native_disposition']` | trajectory 快照 `observation_opportunities` 与 `observation_coverage_diagnostics`（`post_for_pd_denied_opportunity` 4 行）+ Observatory OBS-04 真实报告（报告 `8657b1de` / `e382b14a` 等） | **数据不足（真实冲突记录，但 C 级裁决证据缺失）**：涉及会话的原生 `.trajectory.jsonl` 已被宿主清理，无法证明是"拒绝回执误分类"还是"拒绝后另一次调用"。按 SPEC 设计保留 B 级冲突线索，**不擅自清除冲突也不改判违规** |
| **F4** | **P2 · 中高**（规则评估大量无法给出结论） | OpenClaw 规则 live `expr_result='unknown'` 比例高且 24h 内上升：24h **128/522 = 24.52%**（12 会话），72h 150/779（19.26%），168h 7 天累计 295 条 live unknown。`unknownFactBreakdown` **100%** 集中于 `action.commandClasses`：`command_dynamic_unresolved` 110、`command_unparsed` 18（24h），主涉规则 `rule-pre-delivery-coverage-check-v1`（交付前核对 Gate） | Observatory OBS-03 真实报告（`e382b14a` 等）+ `trace_json.unknownFacts` 结构化枚举；正式 `live-compare` 在非重叠窗口判定 **`persists`**（after 256 个全新非重放机会仍属目标） | **真实趋势/覆盖问题（非违规计数）**：动态命令未静态解析，不等于 128 次违规；但集中在交付核对 Gate 会降低治理确定性。属 SPEC §2 历史已观察趋势的延续与上升，非本次新发现类型 |
| **F5** | **P2 · 中**（模型审计资源消耗无有效产出） | 空闲审计 24h 内无有效判断聚合：OpenClaw 24h 3 个不同审计键 `invalid_output`（且 `execution_stage='completion_unconfirmed'`，3 次传输尝试）产出 0 有效判断；72h 分母更宽（18 `llm_failed`、1 `timeout`、3 `invalid_output`）。WorkBuddy 24h 6 个不同审计键 `invalid_output`（5 个 `completion_unconfirmed`）→ 同样命中 `idle_audit_no_effective_judgment` | Observatory OBS-02 真实报告（OpenClaw 报告 `e382b14a`、WorkBuddy `811fedd2`）；生产表 `idle_audit_outcomes` | **真实异常趋势（模型侧/输出契约层）**，但 3 或 5 个终止未确认（`termination_unconfirmed`）单列，且 `invalidKind` 在表中无细分列（诚实标 `unknown`），具体是适配器返回无效还是 `parseJudgments` 拒绝需隔离 fixture 进一步定位（`missingEvidence: ['failure_stage_disambiguation']`） |
| **F6** | **P2 · 覆盖线索** | OpenClaw 656 次 `delivery` 记录无独立宿主接收回执 → OBS-07 报 `delivery_receipt_missing`（P2 `coverage_gap`，82 条非 finding 的 gate unknown 不判缺陷） | state `intervention_evidence_records`（`record_kind='delivery'`）+ OBS-07 报告 | **观测覆盖缺口（不是"原则未生效"证明）**：PD 记录发出投递，但缺宿主侧确认进入模型上下文的原生回执。同时 `selectionBlindSpot: true`（只有最终入选记录，选择前契约不可见） |
| **F7** | **合理等待（非故障）** | OpenClaw 67 个 `scribe`/`rollout_reviewer` 任务 `status='needs_human_review'`（7d 内 `scribe` 57、`rollout_reviewer` 6 等）长期未推进 | state `tasks` 状态分布 + OBS-05 报告（`state='waiting', reason='legitimate_wait'`, `waitingReasons: {owner: 67}`, `stalledTasks: 0`） | **合理等待 Owner 治理审批**：Owner 审批权归 Owner，工具与代理**绝不**自动批准或清理 |
| **F8** | **正常反例 / 观测易误导源（未当成产品 bug 改）** | ① `worker-liveness.json` 的 `lastDegradedReason` 粘滞显示旧错误（Codex 显示 `catch_up_transcript_missing`、WorkBuddy 显示 `fact_requests drifted from baseline DDL`），但实测两 worker 最近完成周期 `lastCycleMode` 均为 **`ready`**、Codex 定位器实测返回 **`catch_up_transcript_archived`**（正确识别 `.jsonl.zst` 归档，归档文件独立枚举确实存在）、三库 `state.db` 用当前 core `getExpectedStateBaselineSql()` 核验 **0 drift**。② Codex 对非 Pre 白名单工具（如 MCP `get_pr_info`）的孤儿 Post 仅零星几条（非孤儿主因） | 直接调用已安装定位器 `locateCodexTranscriptByRolloutIdentity` 实测；用 `getExpectedStateBaselineSql()` 对三库快照逐对象比对（`drifted: []`）；`worker-liveness.ts:178` + 既有测试 `worker-liveness.test.ts:187–206` 明确契约保留历史 `lastDegradedReason` | **正常反例（`lastDegradedReason` 是"历史最后一次降级"字段）+ 观测易误导点**：不推翻既有产品契约去改字段，而是由 Observatory 提取器只读 `lastCycleMode` 并在手册写明。WorkBuddy `state.db` 业务表空且 `tasks=0` 也是"WorkBuddy 不自动产 Pain"的正常设计，非 schema 损坏 |
| **F9** | **部署/加载版本差异（供 Owner 决策，非本 PR 自动部署）** | 已安装运行时 `2.14.12`（`sourceCommit 3829335d9`）落后于当前主线 `704e06b79` 共 7 个非合并提交（含 #3439 `bind Codex R5 receipts by native turn identity`、#3434 intent UTF-8 block budget、#3433/#3432/#3431 重构等）；Codex marketplace checkout（`~/.codex/.tmp/marketplaces/principles`）已在 `704e06b79`（13:33 拉取），但 Codex 插件 `PLUGIN_DATA/runtime` 仍运行 `0.20.2` 安装 cohort | `~/.pd/active.json`、git `log 3829335d9..origin/main`、`pd-locate` 实测 `readInstalledRuntimeVersions` | **真实部署/加载滞后事实**：不重复编写主线已有修复；新修复（本 PR orphan 幂等）同样需经 Owner 授权发布与安装后才会被现场加载 |

---

## 5. 真实案例完整调查记录（F1：`orphan_post_tool_call` 诊断重放写放大）

严格按任务书第四节顺序执行，且**未预设故障目标**（F1 由三窗口全量巡检从 trajectory 聚合数据中主动挖出）：

1. **真实数据扫描主动发现**：全量巡检对 Codex trajectory 覆盖诊断聚合发现 `orphan_post_tool_call` 7874 行，但底层 `tool_calls` 只有 1851 行——诊断行数远超物理 Post 行数，怀疑重复计数。
2. **聚合具体案例**：按 `json_extract(source_event_identity_json,'$.toolCallRowid')` 分组，得到 1271 个唯一 Post：`1228` 个只有 1 条诊断、`2` 个有 2 条、**`41` 个各有 162 条**。这 41 个 Post 全部是 `tool_calls.id` 连续段（含 `1426–1430` 等）中同一 session 的 `Bash` Post。
3. **独立证据与正常对照**：
   - 独立 SQL 核对 `COUNT(DISTINCT toolCallRowid)=1271` 与 `COUNT(DISTINCT toolCallId)=1271` 一致；正常对照为 1228 个仅 1 条诊断的 Post（去重粒度天然正确）。
   - 时间线独立证据：取 `tc_rowid=1430` 的前 30 条诊断 `created_at` 为 `14:58:01.835Z`、`15:00:01.616Z`、`15:02:01.733Z`…间隔精确 **120s**（service_host worker 周期），连续 162 次至 `2027-01-01T04:53:27Z`。
4. **定位最早分歧点**：读代码发现 `packages/host-runtime/src/production-pain-evidence.ts:751–766` 在 `existing`（已落库相同 `tool_use_id` 行，注释明言 *"Same physical host-call identity is idempotent"*）分支再次调用 `linkToolCallToOpportunity`，而 `packages/principles-core/src/runtime/forward-evidence.ts` 的 `row === undefined`（orphan）分支**无条件调用 `recordCoverageDiagnostic`（纯 INSERT）**。只要 catch-up/defer 或重投让同一窗口被重放，每周期固定增加 N 条诊断——与既有错误模式 **ERR-244**（"coverage diagnostics grow by a constant per cycle"）同指纹，属于 ERR-244 修主路径后的**兄弟分支残留**。
5. **可证伪根因假设**：若根因确为"orphan 分支未按持久化 `toolCallRowid` 幂等去重"，则在生产入口对同一物理孤儿 Post 重投第二次（返回 `metadata.duplicate=true`）时诊断表会增加一行；加入严格的 `(host_kind, session_id, toolCallRowid)` 去重后，第二次零新增，而不同物理 Post 仍新增诊断。
6. **核对安装版本与最新源码**：`git log` 显示 `forward-evidence.ts` 最近提交 `b2843d162`（#3423）**已包含在安装版 `3829335d9`**；当前 `origin/main@704e06b79` 的该分支同样无去重 → **主线未修，不是重复补丁，也不是部署滞后**。
7. **冻结修复前报告与验证契约（QC 五轮修正）**：原报告引用的基线 `d47f8d6f-...` 已被五轮前的测试污染触发轮转淘汰（见 §11.1），已用原精确窗口重采新报告 `53041c33-192f-4751-acb7-52c754fc6947.json`（新 reportId、新密封摘要）。**原先用 `live-plan` 冻结的 `checkId=OBS-01 / targetRef=stalled_no_progress` 计划（`plan-codex-orphan-74383144.json`）与本故障不匹配，正式作废（标记 superseded），不得再作为 orphan 写放大的验证依据**。orphan 写放大的最小验证契约改为 `live-verify-orphan`（复用 `coverageDiagnostics` 聚合事实 + 生产写入器重放契约，见 §6.2 与 §11.5）。
8. **通过真实生产入口复现 + 修复前失败的回归测试**：
   - 测试文件（**只先加测试，不改产品代码**）：`packages/host-runtime/tests/post-orphan-diagnostic-idempotence.test.ts`，驱动完整生产运行时 `createProductionHostRuntime({ hostKind: 'codex' }).dispatch(event)`（真实入口 → handler → 事务 `.immediate()` → SQLite 持久化 → `linkToolCallToOpportunity` → 读表计数断言）。
   - **修复前运行结果（红）**：3 个用例全部 **AssertionError**（非环境错误），断言失败行：
     - `AssertionError: expected 2 to be 1`（第二次重投后诊断 2 条，期望保持 1 条）
     - `AssertionError: expected 3 to be 2`（用例 2 中重复 Post 多写了 1 条）
     - `AssertionError: expected 2 to be 1`（用例 3 重投多写）
9. **最小化修复**：仅修改 `packages/principles-core/src/runtime/forward-evidence.ts` 的 orphan 分支（净增约 15 行，含注释）——插入诊断前 `SELECT 1 FROM observation_coverage_diagnostics WHERE diagnostic_kind='orphan_post_tool_call' AND host_kind IS ? AND session_id IS ? AND json_extract(source_event_identity_json,'$.toolCallRowid') = ? LIMIT 1`（命中已有 `(host_kind, session_id)` 索引前缀），已存在则直接返回 `{ status: 'orphan' }`。
   - **不删历史数据、不改返回契约、不改阈值、不加表/迁移/索引/配置开关**。
10. **同一测试红转绿**：全量 `npm run build` 后运行同一测试文件 → **3/3 通过**（绿测试输出 `Tests 3 passed (3)`）。
11. **验证下游消费者与反向案例**：
    - 回归测试内反向用例：不同 `toolCallId` 的不同物理孤儿 Post **仍各自新增**诊断；已标记 orphan 的同一 Post 在后来补写 Pre 机会（`capturePreGateOpportunity`）后重放仍 **成功 `linked`**（去重不是黑名单，不阻塞恢复关联）；不触碰 `rejectConflict` 等 conflict/incomplete 分支（未改它们的语义）。
    - 既有测试：`principles-core` 的 `forward-evidence.test.ts`(32) + `forward-evidence-v02-contract.test.ts`(7) + `pain-signal-observability.test.ts`(31) = **70/70 通过**；`host-runtime` 的 `production-pain-evidence.test.ts`(59) + `production-pain-evidence-outcome-contract.test.ts`(27) + `production-pain-evidence-project-root.test.ts`(7) + `pain-evidence-host-dedup.test.ts`(6) = **99/99 通过**。其中 `rule-policy-follow-up` 的 `coverage_interrupted` 是 `SELECT 1 ... LIMIT 1` 存在性判断，诊断去重不改变真假，核心冲突保护零削弱。
12. **重新采集修复后的运行证据（真实快照副本重放实验）**：
    - 用 `stageWalSnapshot` 取真实 Codex trajectory 快照，复制到独立**可写实验副本**（不碰生产原库与 staged 原件），提取那 41 个真实历史 Post（其历史诊断恰为 6642 条），用修复后的生产 `linkToolCallToOpportunity`（编译后 dist）连续重放 **3 轮（123 次调用）**：
      - 返回状态全为 `'orphan'`（语义未变），这 41 个 Post 的诊断数从 `6642` 到 `6642` → **新增 0 条**（未修复时每轮会新增 41 条，3 轮新增 123 条）。
      - 新插入 1 条从未见过的孤儿 Post：首次照常写 **1 条**诊断（`status='orphan'`），随后再重放 3 次仍为 **1 条**（总数 7874 → 7875 后不再增长）。
13. **使用 Observatory 正式 compare 入口验证效果**：见下节（真实 compare 给出非恢复判定并准确列出剩余部署条件，未伪造上线）。

---

## 6. 修复前后代码、回归测试、对照与正式 compare 效果证据

### 6.1 代码变更

```diff
--- a/packages/principles-core/src/runtime/forward-evidence.ts
+++ b/packages/principles-core/src/runtime/forward-evidence.ts
@@ linkToolCallToOpportunity · row === undefined (orphan branch) @@
   if (row === undefined) {
+    const alreadyDiagnosed = db.prepare(`SELECT 1 FROM observation_coverage_diagnostics
+      WHERE diagnostic_kind = 'orphan_post_tool_call' AND host_kind IS ? AND session_id IS ?
+        AND json_extract(source_event_identity_json, '$.toolCallRowid') = ? LIMIT 1`)
+      .get(input.hostKind ?? null, input.sessionId ?? null, input.toolCallRowid);
+    if (alreadyDiagnosed !== undefined) {
+      return { status: 'orphan' };
+    }
     recordCoverageDiagnostic(db, { ... }); // 原有逻辑原样保留
     return { status: 'orphan' };
   }
```
（完整代码注释说明 ERR-244 兄弟分支背景与边界，见 git diff。）

### 6.2 正式 compare 与 orphan 验证契约结果（QC 五轮更新）

**1) orphan 写放大的匹配验证契约（新正式入口 `live-verify-orphan`）**：引擎检查器本身没有"诊断写放大"finding，因此不再用 OBS-01 `stalled_no_progress` 计划冒充验证。新入口直接复用真实快照的 `coverageDiagnostics` 聚合事实 + 隔离工作区内生产写入器（`createProductionHostRuntime.dispatch`、`recordVerifiedToolOutcomes`、`capturePreGateOpportunity`）重放契约。

对真实 Codex 工作区执行正式子进程命令：
`node scripts/dev/pd-observatory.mjs live-verify-orphan --workspace "C:/Users/Administrator/.codex/pd-workspace" --window 24h`（exit 0）实测输出：
- 真实窗口聚合信号（截至 `2027-01-02T08:27:39Z` 快照）：`orphanPostDiagRows=161`、`orphanDistinctPostRows=161`、`orphanExtraDiagRows=0`、`orphanPostsWithMultipleDiagnostics=0`、`orphanMaxDiagnosticsPerPost=1`（与独立质控指出的 161 Post / 161 诊断 / max=1 完全一致）。
- `controlledContractVerdict = "contract_verified_in_isolation"`（`pass: true`：同一 Post 经 5 次重放均被生产写入器识别——3 次 `skipped_final` + 2 次 `duplicate:true` 且 `tool_calls` 物理行数恒为 1，`extraDiagnosticsFromReplay=0`；新孤儿仍 +1；正常 Pre→Post 关联 `linked_exact` 且晚到 Pre 补链后重放新增 orphan 诊断 = 0）。
- **`liveDeployedEffect.verdict = "insufficient_evidence"`**（`replayWitnessPresent: false`，`reason: "no_replay_burden_observed_in_window__max_per_post_equals_1_is_not_evidence_of_fix"`）——**窗口 max=1 不被误判为修复生效**（未部署修复的现场窗口同样 max=1）；只有当窗口内出现 `orphanPostsWithMultipleDiagnostics > 0`（确有重放负担）时才判 `duplicate_diagnostics_observed_in_window` 并列明冗余条数。

**2) 引擎 `live-compare` 正式链路（QC 五轮后新代次公式）**：

| 比较 | before / after（报告 ID，均为 QC 五轮后新采集） | plan | 正式裁决 | 证据含义 |
|---|---|---|---|---|
| OpenClaw `OBS-03` 非重叠 6h 等长窗口 | before `300f1871-3c0a-40c8-ba87-bf25cbab06a1`（`2027-01-01T08:30:49Z`–`14:30:49Z`，含目标 finding）/ after `6026c7a0-3663-4c86-957e-c0b2420371bc`（`14:30:49Z`–`20:30:49Z`） | `plan-d7e21d80-ea5.json`（digest `85091033a5fd866a15c8482495deda2d78ae63a1ccd65c291b17085eadf333bd`） | `insufficient_evidence`（`missingEvidence: ["stable_opportunity_identity"]`，`nativeRecovery: "unverified"`） | 全链路密封核对、当前授权重验、代次核对、R1–R4 回执绑定全部通过（无 `authorization_changed`、无 `loaded_receipt_*_mismatch`）；因 `independent=false`（PD 自记录非独立证据）样本不带 `opportunity` 独立键，`compare` 按 SPEC 停在精确比较所需身份门槛——**如实拒绝给恢复，不伪造 `independent` 或机会键**。 |
| OpenClaw `OBS-03` 早期 `persists` 记录（历史事实，旧代次） | before `315cc67d-...`（仍在）/ after 原 `82ccce25-...`（**已被污染测试轮转淘汰**，重采替代为 `baf3deed-e699-4197-a799-66bcea6d9938.json`） | 旧 `plan-obs03-clean-74443039.json`（旧 instance `oc-inst-...` 口径） | 历史裁决曾为 `persists`；**新 live-compare 重跑旧报告会被 `authorization_changed` 拒绝**（旧报告冻结时记录的是含 activeGen 的旧 `generation`） | 旧 `persists` 结论本身（当时窗口内症状持续）仍是真实历史观察，但不能用新代次会话去给旧封存报告续签比较——按新基线重新扫描成对 before/after 即可。 |

### 6.3 七阶段核对（本修复案例）

| 阶段 | 结论 | 证据 |
|---|---|---|
| 1. 代码已实现 | ✅ | `forward-evidence.ts` orphan 去重守卫 |
| 2. 生产路径已接通 | ✅ | `createProductionHostRuntime` 真实 dispatch 路径写库，非内部 helper 单测 |
| 3. 隔离测试已通过 | ✅ | 红（3 AssertionError）→ 绿（3/3）；169 项既有测试全绿；真实快照副本 123 次重放 0 新增 |
| 4. 真实宿主实际加载（新修复） | ❌ 未发生 | 现场 `~/.pd/runtime` 仍为 `2.14.12`（`3829335d9`），未经 Owner 授权不安装不替换运行时 |
| 5. 真实运行症状恢复 | ❌ 未发生（待部署观察） | 正式 compare `insufficient_evidence`，不把离线绿当现场恢复 |
| 6. 修复归因成立 | **工程与副本层成立；现场归因待加载后证明** | 修复前红与修复后绿同输入；副本真实 41 行重放由 +41/轮降为 0；反向新事件仍记录 |
| 7. Agent 行为改善 | **未发生 / 未评估** | `behavior: not_evaluated`；需部署后新机会及适用 PD-Lab 契约 |

**剩余部署与观察条件（给 Owner 的明确清单）**：Owner 审阅并合并本 PR（及 stacked 基线 #3437）→ 走正常发布/安装更新 `~/.pd/runtime`（需 Owner 专项授权，本次未执行）→ 确认宿主进程/hook 加载新版本（`live-scan --explain` 的 `versions.loadedByHost.version` 与 `entrySha256` 变化）→ 在非重叠窗口复采并用 `live-compare` 比较。

---

## 7. Observatory 自身误报、漏报、性能开销及改进结果

### 7.1 本轮实测发现并当场校准的提取器误报（3 项，均有真实复现对照）

| 误报项 | 初始表现（未校准前实测） | 根因（提取器映射侧，非引擎产品故障） | 校准后与验证 |
|---|---|---|---|
| OBS-04 假 `identity_conflict` | 首轮扫描报出 **4 条 P1 `identity_conflict`**（facts `["conflict","deny"]`） | 提取器只给 `deny` 行传了 `rule` 字段而 `conflict` 行未传，检查器比较同组 `r.rule` 是否一致触发 `r.rule !== first.rule` | 同一 opportunity 的所有行统一携带 `rule` → 假 `identity_conflict` 清零，正确显露出真实的 4 组 `post_for_denied_unresolved`（P1） |
| OBS-01 假 warning 计数 | Codex 3 个定位完全正常的 live 文件被喂为 `reason:'other'` → `warningEvents:3`、check `unknown(evidence_insufficient)` | `OBS-01` 检查器把 `other` 计入 `warningEvents`，正常 live 文件存在不是警告 | 定位器 `ok` 且无持久 missing 降级时不产出 warning 行；校准后 Codex OBS-01 为 `clear(ok)`（1 个归档正常识别对照） |
| OBS-06 假 `expected_ingress_missing` | 首轮 Codex 24h 报 **176 个**、72h 报 **400 个** P2 `expected_ingress_missing` | 提取器把 rollout 里的 `custom_tool_call`（含 code-mode `exec` 内部子命令）全部当作 `contractRequiresCollection=true` 的 hook 义务事件，并与错误的关联列（`governance_observations` 的 id 列，其中 `transcript_tool_call_id` 1837 行里仅 1 行非空）对账；实测 PD 已通过 `tool_calls` 正常落库这些事件 | 移除不可靠义务假设的输入，OBS-06 无合格契约源时诚实 `not_applicable`；孤儿 Post 与 hook 失败事实改由 `--explain` 的 `observedSignals`（无判定阈值、纯计数）独立呈现，供调查代理判断 |

> 上述校准全部发生在**数据提取器/接线层**（本轮新写的代码），**没有修改 `observatory-checks.mjs` 的任何检查判据、阈值、白名单或比较证据下限**——四轮质控定型的引擎零削弱。

### 7.2 仍存在的引擎/协议盲区（如实记录，未强行掩盖）

1. **报告 1 MiB 硬边界清空 `samples` 与 `compare` 的互斥效应**：多检查 24h 真实报告原始大小超过 1 MiB → `shrinkReport` 按 SPEC §9 第 3 步清空 `samples`（最终文件只剩 ~236KB、`limits.truncated=true`），导致该报告用于 `compare` 时 `beforeSamples=0`、必然返回 `insufficient_evidence(baseline_finding_for_target)`。**改进方法（已写入手册）**：趋势与 compare 采样用单 `--checks <id>` 缩小输入，使样本保留。建议后续版本在 `shrinkReport` 清空前优先保留目标 finding 相关的最小样本集（需走独立评审）。
2. **Codex 检查器分母盲区（`not_applicable` ≠ 健康）**：Codex 的 `policy_decisions` 为 0、`observation_opportunities.pd_action` 581/582 为 `unevaluated`（非 `allow/deny`），导致 OBS-03/04/05/07 在 Codex 上 `not_applicable`、OBS-01 因无定位失败 `clear`——即使宿主 `hook_timing` 显示大量 hook Failed、`observedSignals` 显示历史孤儿写放大。**`coverage: complete` 只代表输入来源读取完整，绝不代表宿主健康**（手册 §13.4 已明确）。
3. **OBS-02 `no_finding` 无 verdict 行的口径张力**：生产有效判断函数 `summarizeIdleTurnAuditEffectiveness` 要求 `outcome` 成功**且**在 `idle_audit_*_verdicts` 有非 uncertain 行；本机三张库两张 verdict 表均为 **0 行**，导致窗口内 `no_finding` 若 `attempts>0` 会被 OBS-02 归入 `judgment_missing`（`unexplained_missing`）。本轮扫描窗口中的 OBS-02 finding 主要由真实 `invalid_output`/`llm_failed` 贡献（OpenClaw 24h `judgmentMissing: 0`），未触发假阳性，但此口径边界已记录供后续校准观察。
4. **OBS-07 分组碎片化与原生回执缺位**：delivery 按 `principle_id` 分组产生 40+ 条 `delivery_receipt_missing` P2 线索（同属"缺宿主独立接收回执"一个上游原因），淹没部分首页展示；SPEC 的"按最早断点归并同一上游事件"在本检查分组上体现不足，列入后续优化建议（不在本轮改动质控基线）。
5. **OBS-06 调度子项未接**：本机单快照 liveness 只保留最近 1 个已完成周期，直接当全窗口周期序列喂入会误报 `scheduler_evidence_gap`，故提取器暂不喂 `schedule` 行（诚实 `not_applicable`），多周期证据需依赖跨次 `--prior` 或 service_host 历史周期日志补齐。

### 7.3 性能与开销实测（本机实测，非估算）

| 指标 | 实测值 | SPEC §9 预算 |
|---|---|---|
| `live-scan` 端到端墙钟耗时（含受管子进程 spawn、双库 `stageWalSnapshot` WAL 复制与 SHA-256 校验、只读 SQL 提取、原生加载日志扫描、报告构建与 `--save` 原子落盘） | **1.9–3.0 秒/次**（三宿主 × 三窗口 9 次连续运行实测区间；24h openclaw 约 2.5s、72h 约 2.6s、168h 约 2.6s；Codex 约 2.8–3.0s；WorkBuddy 约 1.9s） | A 层 5s、B/C 合计 60s（**远低于 60s 预算**） |
| 引擎 `limits.durationMs`（纯 `analyze`+报告构建） | **3–78 ms** | — |
| 受管子进程峰值 RSS | 由 `provenance.childMaxRssKiB` 实时上报（单检查轻负载典型为百 MB 级 Node 基线；本次快照 DB 复制最大工作区 `state.db` 82MB、`trajectory.db` 69MB，均远低于 512MiB 单库副本上限） | 峰值 RSS 目标 256 MiB（Node 运行时基线含快照缓冲，后续可在 reader 内做 SQL 分页进一步压峰值） |
| 报告体积（`--save` 未截断单检查） | 约 200–400 KB | ≤ 1 MiB（超限自动裁剪且 compare 拒收） |
| 产品侧增量开销 | **0**（Observatory 按需独立进程运行，不在产品 Hook 热路径加任何回调、不写 `.pd/`/`.state/`、不调模型、不发网络请求） | 0 新增产品依赖/常驻进程 |

---

## 8. 可供其他 AI 助手直接使用的日常维护操作手册

完整手册已更新到 [`docs/process/PD-OBSERVATORY-AGENT-HANDBOOK.md`](../process/PD-OBSERVATORY-AGENT-HANDBOOK.md) §13（含命令、参数、授权边界、加载证据来源与调查纪律）。最常用的四条命令（复制即用）：

```powershell
# 日常巡检（保存基线；stdout 为报告 JSON，退出码 0 或 2 都需读 findings）
node scripts/dev/pd-observatory.mjs live-scan --workspace "D:\.openclaw\workspace" --host openclaw --window 24h --save --json

# 深入分诊（附带 observedSignals：孤儿诊断重复倍数、诊断 Top、hook 宿主失败统计、加载证据来源）
node scripts/dev/pd-observatory.mjs live-scan --workspace "C:\Users\Administrator\.codex\pd-workspace" --host codex --window 24h --checks OBS-03 --explain --json

# 冻结计划（从 before 报告自动取 beforeRef/beforeDigest 并执行 plan --seal）
node scripts/dev/pd-observatory.mjs live-plan --before <before.json> --checkId OBS-03 --target rule_unknown_rate_above_threshold

# 正式比较（实时重验当前授权，核对 seal 与报告完整性）
node scripts/dev/pd-observatory.mjs live-compare --before <before.json> --after <after.json> --plan <plan.json> --json
```

**日常工作流提示**：先跑 `live-scan --explain` 看 `coverage`、`checks`、`findings` 与 `provenance.observedSignals` → 对候选异常查 §4 同类判据避免被 `lastDegradedReason` 历史残留或 `not_applicable` 误导 → 需要改代码时按仓库工作树/租约/`error:context`/生产入口红转绿规范执行 → 修好后在非重叠窄窗口重扫并 `live-compare` → 未部署修复前只报告七态中的前 3 阶段。

---

## 9. 尚未完成事项、真实阻塞条件与下一次复查条件

| 事项 | 当前状态 | 真实阻塞条件 | 下一次复查 / 触发条件（自动可执行） |
|---|---|---|---|
| orphan 写放大修复上线与现场恢复确认 | 代码修复 + 红转绿 + 副本重放验证已完成 | 需 Owner 合并 PR（含 stacked #3437）并授权发布/安装到 `~/.pd/runtime`（本次未获专项发布/重装授权） | Owner 部署新版本后：对 Codex 绑定工作区执行 `live-scan --workspace ... --host codex --window 24h --explain --json`（可在任意后续时间由维护会话执行），检查新 `entrySha256` 与加载回执，再比较相邻非重叠窗口 `observedSignals.orphanMaxDiagnosticsPerPost` 是否回落到 1（新孤儿不再多写） |
| Codex 宿主侧 hook 大面积 Failed（F2） | 原生 `hook_timing` 证据确凿（Failed `ms=1–3` 无 exit_code） | 宿主 Rust 闭源 `dispatcher.rs` 未在 `logs` 中记录失败原因文本；本工具无法仅靠现有日志确定是 cwd 失效、环境注入还是宿主策略拒绝 | 下次复查：用 `live-scan --workspace "C:\Users\Administrator\.codex\pd-workspace" --host codex --window 24h --explain --json` 查看 `observedSignals.codexHookTimingWindow` 的 failed/completed 比；若仍 >50%，建议在 Codex 宿主侧开启更详细 hook 调试日志或提供最小观测增强方案给 Owner 拍板（需 Owner 决定，不自动改配置） |
| OpenClaw `post_for_denied_unresolved`（F3） | 4 组 P1 冲突记录，缺 C 级回执 | 涉及会话的原生 `.trajectory.jsonl` 已被宿主清理，无法补证历史执行事实 | 仅对**未来新发生**的 deny 冲突及时冻结（在宿主清理前）原生会话证据，再用 `replay_refusal_and_execution_controls` 复现；在此之前保持 B 级线索不关闭 |
| OpenClaw `rule_unknown_rate_above_threshold`（F4） | 正式 compare 判定 `persists`（24.52%） | 动态命令静态解析覆盖改进属 `fact-assembler` 解析策略优化，超出本次最小范围，需单独立项/授权 | 下一次常规巡检 `live-scan --host openclaw --checks OBS-03 --explain --json` 查看 `unknownRate` 与 `unknownFactBreakdown` 是否仍由 `command_dynamic_unresolved` 主导 |
| 空闲审计 `invalid_output` / `completion_unconfirmed`（F5） | OpenClaw 与 WorkBuddy 均有 finding | DB 无 `invalidKind` 细分字段，需隔离 fixture 驱动真实适配器边界（SPEC §5 OBS-02） | 出现新一轮 ≥3 个同层审计键无有效判断时重扫 `OBS-02`；若要定位 adapter/parse 阶段需 Owner 批准运行一次模型调用复现 |
| WorkBuddy 前向观察试点授权过期 | `forward-observation-authorization.json` 已于 `2026-12-19` 过期（当前回退 `local_owner_default`） | 续期授权属于 Owner 治理决定，代理**绝不自签续期** | 若 Owner 希望恢复 WorkBuddy 前向观察试点，由 Owner 显式决定是否续签（Owner 治理权） |
| WorkBuddy `HookExecutor` 将 `code=0` 退出标为 `abnormal exit` Warning | 实测宿主日志口径现象 | 宿主侧判定规则未公开在本仓库（推测与 stderr 非空有关，未证实） | 观察性记录即可；后续若取到宿主规则说明再核对 |
| Agent 行为改善（PD-Lab D 级） | 未执行，`behavior: not_evaluated` | 需 D 级实验授权与完整上下文验证契约，不能从事件数/日志消失推断 | 由 Owner 决定是否走 `docs/process/PD-LAB-USAGE.md` 预注册实验 |

---

## 10. 完整测试、门禁、变更清单与独立质控复现指令

### 10.1 变更文件清单（全部位于工作树 `D:\Code\_worktrees\principles\adhoc-20270102-observatory-m5-real-de218c`）

**产品最小修复（1 个文件）**
- `packages/principles-core/src/runtime/forward-evidence.ts`：`linkToolCallToOpportunity` orphan 分支按 `(host_kind, session_id, toolCallRowid)` 幂等去重诊断写入。

**回归测试（2 个新文件）**
- `packages/host-runtime/tests/post-orphan-diagnostic-idempotence.test.ts`（3 个生产入口测试，红转绿 + 反向保护）。
- `scripts/__tests__/pd-observatory-live.test.mjs`（6 个测试：绑定白名单拒绝、WAL 快照原库字节不变、consent 撤回即时阻断、跨代 `generation` 拒绝、报告篡改/缺密封拒绝；加载证据回执绑定与字节替换/非零 exit/超时/伪造路径反例）。

**M5 接线与提取器（3 个新文件 + 1 个修改）**
- `scripts/dev/observatory-live.mjs`（受信维护执行环境、`runLiveScan`/`runLivePlan`/`runLiveCompare`、受管提取子进程管理）。
- `scripts/dev/observatory-live-reader.mjs`（受管 WAL 快照只读读取与 OBS-01..07 行提取、独立聚合信号）。
- `scripts/dev/observatory-load-evidence.mjs`（三宿主原生日志加载证据采集与字节未替换证明）。
- `scripts/dev/pd-observatory.mjs`（仅 CLI 层新增 `live-scan`/`live-plan`/`live-compare` 分发与错误码注册；`main()` 和全部四轮质控判据未改）。

**文档（2–3 个）**
- `docs/specs/PD-OBSERVATORY-M5-REAL-RUN-REPORT.md`（本报告）。
- `docs/process/PD-OBSERVATORY-AGENT-HANDBOOK.md`（§13 日常维护入口）。

### 10.2 测试与门禁实测结果（QC 第六轮整改后最新实测）

- 仓库标准脚本命令（cwd 在 `scripts/`）：`npm run test:scripts:core -- pd-observatory` → **8 个文件 126/126 通过**；**连续第二次运行仍 126/126 通过**（无状态累积、无目录污染）。首次（整改前）本命令实测为 100/102（live 测试 2 项失败），整改后通过。
- 根目录直接 vitest（8 个测试文件，共 126 用例）：**默认并行 126/126 通过**；**`--no-file-parallelism` 串行 126/126 通过**。测试中包含对正式 `artifacts/pd-observatory` 与 `.tmp/observatory` 全目录文件名+SHA-256 快照前后相等的硬断言（证明测试零写入、零轮转）。
- orphan 生产回归 `packages/host-runtime/tests/post-orphan-diagnostic-idempotence.test.ts`（增至 **4 用例**，新增 `recordVerifiedToolOutcomes` `skipped_final` 见证与晚到 Pre 生产路径补链）：在**独立子进程**中临时移除 `dist` 去重守卫后 **4/4 失败（exit 1）**，且 `executeOrphanReplayContract` `pass=false`、`extraDiagnosticsFromReplay=5`（1→6）；恢复守卫后 **4/4 通过（exit 0）**，契约 `pass=true`、`extraDiagnosticsFromReplay=0`（1→1）。测试间仅用全新子进程验证，避免 Node ESM 模块缓存导致假绿（本轮实测踩过并已用独立子进程修正方法学）。
- 下游既有回归：`host-runtime` 5 文件（含 orphan 4 用例）**103/103**，`principles-core` 3 文件 **70/70**（其余 169 项下游测试全部保持绿）。
- 既有 M5 离线模拟 `node scripts/dev/observatory-m5-offline.mjs`：**`ok=true`**；真实摄取 E2E `observatory-e2e-fault.mjs`：**exit 0**。
- `npx eslint`（全部修改的 `.mjs` 文件）：**0 errors**；`git diff --check` 与 `npm run check:docs-structure`：通过。

### 10.3 独立质控复现指令（Windows PowerShell / Git Bash，在指定工作树执行）

```bash
export npm_config_script_shell="C:/Users/Administrator/.workbuddy/binaries/PortableGit/versions/1.3.0/usr/bin/bash.exe"
export CODEBUDDY_SAFE_DELETE_ENABLED=0 SAFE_DELETE_ENABLED=0
cd "D:/Code/_worktrees/principles/adhoc-20270102-observatory-m5-real-de218c"

# 1. 仓库标准命令 + 直接 vitest（并行/串行）
npm run test:scripts:core -- pd-observatory
npx vitest run scripts/__tests__/pd-observatory.test.mjs scripts/__tests__/pd-observatory-schema.test.mjs scripts/__tests__/pd-observatory-m2.test.mjs scripts/__tests__/pd-observatory-m3.test.mjs scripts/__tests__/pd-observatory-repair.test.mjs scripts/__tests__/pd-observatory-snapshot.test.mjs scripts/__tests__/pd-observatory-auth.test.mjs scripts/__tests__/pd-observatory-live.test.mjs
npx vitest run --no-file-parallelism scripts/__tests__/pd-observatory.test.mjs scripts/__tests__/pd-observatory-schema.test.mjs scripts/__tests__/pd-observatory-m2.test.mjs scripts/__tests__/pd-observatory-m3.test.mjs scripts/__tests__/pd-observatory-repair.test.mjs scripts/__tests__/pd-observatory-snapshot.test.mjs scripts/__tests__/pd-observatory-auth.test.mjs scripts/__tests__/pd-observatory-live.test.mjs

# 2. orphan 生产回归（包内）
cd packages/host-runtime && npx vitest run tests/post-orphan-diagnostic-idempotence.test.ts && cd ../..

# 3. orphan 匹配验证契约（正式 CLI，只读现场窗口聚合 + 隔离临时工作区生产写入器，不碰生产库/运行时）
node scripts/dev/pd-observatory.mjs live-verify-orphan --workspace "C:\Users\Administrator\.codex\pd-workspace" --window 24h

# 4. 现场只读巡检（注意新口径：含 OBS-06 时 coverage.status=partial / exit=2 是能力缺口显式表达；Codex/WorkBuddy loadAvailability.native=false）
node scripts/dev/pd-observatory.mjs live-scan --workspace "D:\.openclaw\workspace" --host openclaw --checks OBS-03 --window 24h --explain --json
node scripts/dev/pd-observatory.mjs live-scan --workspace "C:\Users\Administrator\.codex\pd-workspace" --host codex --window 24h --explain --json

# 5. 既有离线模拟、E2E 与门禁
node scripts/dev/observatory-m5-offline.mjs
node scripts/dev/observatory-e2e-fault.mjs
npm run check:docs-structure
git diff --check
```

**质控预期核对点**：
- 测试运行前后正式 `artifacts/pd-observatory` 与 `.tmp/observatory` 文件清单和 SHA-256 **完全不变**（测试内有自动硬断言）。
- 无库/单库缺失/缺表/读取失败/截断时 `coverage.status='partial'`、依赖检查 `state='unknown'`、`exitCode=2`；OBS-06 当前恒为能力缺失（`unknown`/`coverage_incomplete`）而非 `not_applicable`。
- OpenClaw `loadedByHost` 有 `instance: oc-pid-*` native 条目；Codex/WorkBuddy `loadedByHost=[]`、`loadAvailability.native=false`、`inventoryOnly.core.loadProven=false`。
- 裸 CLI compare 仍封顶非恢复；撤权/purpose/工作区变更拒绝；正常版本升级允许比较。

验证。

---

## 11. QC 第五轮整改详录（评审提交 `14a47aa42`，5 个 P1 全部针对性修复）

### 11.1 P1-01 测试污染正式观测证据 → 彻底隔离 + 缺失材料如实重采

- **根因**：`pd-observatory.mjs` 的 `inputRoot`/`saved` 是按自身 `import.meta.url` 推导的模块级常量；live 测试直接用默认模块执行 `--save`/`plan --seal` 和留存，且 reader 聚合把测试报告写进正式 `artifacts/pd-observatory`（上限 `maxSavedReports: 30`），轮转淘汰了 3 份报告；`runLiveCompare` 还在正式 `.tmp/observatory` 落盘 `workspace-bindings.json` 绑定账本。测试里又用 `process.cwd()` 和硬编码 `D:/Code/.pd-tmp` 拼路径，导致 `npm run test:scripts:core -- pd-observatory`（cwd=`scripts/`）下 2 项失败。
- **修复**：
  - `pd-observatory.mjs` 导出只读 `storageDirs()`；`observatory-live.mjs` 所有 scope/plan/报告读取/快照父目录全部取自**被调用的同一个 engine 实例的 `storageDirs()`**（生产 CLI 默认即原目录，行为不变；测试注入 `isoCli` 后全部落入 `isoRoot`）。
  - **删除磁盘 `workspace-bindings.json` 账本**：`live-compare` 的工作区路径改为显式 `--workspace` 或在安装清单 `workspaces[]` 上重算 `workspaceRef` 哈希匹配得到，不落任何绑定文件。
  - 测试引擎完全隔离：与仓库其他测试一致把 `pd-observatory.mjs` + `observatory-checks.mjs` 复制到 `os.tmpdir()` 下的 `isoRoot/scripts/dev/` 再动态 import；所有测试工作区与 fake home 也建在 `os.tmpdir()`；零 `D:/Code/.pd-tmp` 字面量；在测试内显式 `process.chdir(isoRoot)` 验证不依赖 cwd。
  - 硬保护断言：测试套件前后对正式 `artifacts/pd-observatory` 和 `.tmp/observatory` 做**全文件清单 + SHA-256 映射相等断言**（并有一个专门触发 35 份过期报告在隔离目录轮转的对照用例，证明正式目录数量和内容不变）。
- **缺失 3 份材料的核查与重采（绝不伪造原封存）**：
  - 缺失原因已确认：被五轮前未隔离测试触发的 30 份容量留存轮转淘汰（gitignored 本地产物，原封存字节与 sidecar 已不在磁盘，**无法恢复原始封存摘要，本报告也不声称恢复**）。
  - 已通过正式子进程 CLI `live-scan --save` 重新采集 3 份**新报告**（各自生成新 UUID reportId、新写入 body 摘要与匹配的新 `.sha256` sidecar，脚本已验证 sidecar 与文件 sha256 一致）：

| 已被淘汰的原报告 ID | 重采的新报告 ID（`artifacts/pd-observatory/` 下） | 窗口与口径 | 新报告覆盖/发现摘要 |
|---|---|---|---|
| `d47f8d6f-4aee-400c-84fd-710d51bf5376`（Codex 24h survey） | `53041c33-192f-4751-acb7-52c754fc6947.json` | 原精确窗口 `2027-01-01T07:12:56.393Z`–`2027-01-02T07:12:56.393Z`，全 7 检查 | `partial`（仅 OBS-06 能力缺口为 `unknown/coverage_incomplete`，OBS-01 clear，其余 not_applicable 均有真实来源依据），exit 2，密封一致 |
| `82ccce25-a607-4756-878a-c50835a566a4`（OpenClaw OBS-03 clean compare after） | `baf3deed-e699-4197-a799-66bcea6d9938.json` | `315cc67d`（仍存在）的 `window.until`（`2027-01-02T01:20:39.920Z`）至 `08:27:40.317Z` 非重叠窗口，单 `OBS-03` | `complete`，`OBS-03: finding`（1 条），exit 0，密封一致 |
| `97817395-f86d-45f3-b741-04560be6b183`（Codex orphan after） | `90057e0c-2fb0-4999-acaf-ea31c04a97ff.json` | `54a4f3ce`（仍存在）的 `window.until`（`2027-01-01T07:19:31.897Z`）至 `08:27:40.319Z` 非重叠窗口 | `partial`（OBS-06 能力缺口显式 unknown，其余 clear/not_applicable），exit 2，密封一致 |

### 11.2 P1-02 缺库却报 complete、OBS-06 空数组、多宿主混读 → 按真实来源逐项判定完整度

- `observatory-live-reader.mjs` 新增 `checkComplete`（各检查独立布尔值）与 `checkComplete` 透传（`session.makeProjection` → `projection.checkComplete` → `loadProjection` → `buildReport`；JSON Schema `projection.v1` 已同步可选字段）。
- **单库独立快照**：两库都在时走 `snapshotPair`（skew>5s 标相关检查 incomplete）；只有一库存在时对该库单独 `stageWalSnapshot`，只让依赖缺失库的检查报 partial，不株连只依赖现存库的检查。
- 对以下情况把对应检查 `checkComplete` 置 `false`：缺 `state.db`/`trajectory.db`（按各检查实际依赖表）、缺关键表（`policy_decisions`/`observation_opportunities`/`tasks`/`idle_audit_outcomes`/`intervention_evidence_records`/`governance_transcript_checkpoints`）、SQL 读取抛错（try/catch 记录 `<check>:read_failed` 或 `policy_read_failed` 后产 partial 报告，不再直接崩成 `extraction_failed`）、超过 `MAX_QUERY_ROWS` 截断、身份/模式不完整行被跳过、skew 超 5s、快照/打开失败。
- `pd-observatory.mjs` `buildReport`：逐检查用 `checkComplete` 调 `analyze`（`complete=false` 时引擎自动输出 `state='unknown'`, `reason='coverage_incomplete'`），并仅在所选检查全部 complete 时把宿主 `coverage.status` 置 `'complete'`（否则 `'partial'`、`exitForScan=2`）。QC 的"双库皆缺跑 OBS-03/04"反例现为 `coverage=partial`、两检查 `unknown/coverage_incomplete`、**exit 2**。
- **OBS-06 能力缺失显式区分**：因当前提取器没有可核验的契约级逐调用原生 ingress 来源（code-mode `exec` 子命令非 1:1 hook 事件、hook_timing 无 call id），`OBS-06` 显式 `checkComplete=false`（notes 含 `OBS-06:capability_unavailable_no_verified_ingress_source`），引擎报 `unknown/coverage_incomplete` 而非 `not_applicable`；对照用例证明当 `OBS-03` 来源完整但真实 0 行时仍是 `complete` + `not_applicable`。
- **同工作区多宿主隔离**：`policy_decisions`、`observation_opportunities` 与 `observation_coverage_diagnostics` 查询全部加 `host_kind = ?`（按真实库核对过 `host_kind` 取值就是 `openclaw`/`codex`/`workbuddy`），`aggregateSignals`（含 `opportunityActions`、`coverageDiagnostics`）也按请求宿主过滤。同工作区同时种 openclaw（20 unknown、10 deny 后执行、7 条 orphan 诊断）和 codex（50 非 unknown、30 allow、3 条 orphan 诊断）验证：openclaw 扫描 `OBS-03.eligible=20`/`OBS-04.eligible=10`，codex 扫描 `eligible=50` 且无任何 OBS-04 冲突 finding、orphan 聚合=3。注：`tasks` 与 `idle_audit_outcomes` 表本身无 `host_kind` 列（工作区级表），保持工作区粒度并在文档说明。

### 11.3 P1-03 授权代次与安装版本代次解耦

- `generation = digest([canonicalJson(hostConsentRecord), host, purpose, workspaceRef])`（键排序规范 JSON，空白/键序变化不误判；只含本宿主 consent 记录，不含其他宿主项）。删除 `activeGeneration()` 读取与测试参数 `activeGen`。
- 正式入口隔离测试：
  - 升级前后 `installedVersion`（2.14.12→2.15.0）与 `loadedByHost.version`（8.5.2→8.5.3，含匹配 native 回执）同时改变，`before`/`after` 的 `generation` 完全一致，`runLiveCompare` 正常返回比较结果而不抛 `authorization_changed`（且 `missingEvidence` 不含 `compare_time_authorization_unverified`/`loaded_receipt_*_mismatch`）。
  - 真实撤权（consent 改 `revoked`）→ 扫描与比较均立即抛 `maintenance_authorization_required`。
  - 撤权后重新授权（consent 记录内容变化）→ 旧报告 `live-compare` 抛 `authorization_changed`。
  - purpose 变更、跨工作区混比 → `authorization_changed`；裸 CLI（无投影）compare 仍不返回 `recovered_in_scope`（门槛未降低）。
- **已知边界（如实说明）**：代次公式本轮改变后，五轮前保存的旧真实报告（如 `315cc67d`）记录的 `authorization.generation` 是旧算法值，新会话对它们 `live-compare` 会按设计抛 `authorization_changed`（这是跨代保护在生效）。用新代码成对重采 before/after 即恢复正常比较。

### 11.4 P1-04 原生加载证据推断过度 → 进程实例绑定、组件级诚实降级

- **OpenClaw（注：初版曾按 QC 字面保留 PID 绑定回执，整合 Codex 质控意见后最终统一为不产本地回执，见 §11.7）**：早期实现曾把 `instance` 从路径摘要改为原生 PID + 启动时刻；与 Codex 的 `UNBOUND_LOAD_PRODUCERS` 严格质控合并后，OpenClaw 本地采集同样**不输出 native 回执**，仅把观测到的 PID/注册时刻放入非回执 `observedGatewayTriage`（下述 PID 区分逻辑作为 triage 观测仍有效）：
  - 绑定存活网关 PID、`loadFailedCount=0 registerFailedCount=0` trace、canonical 插件路径、`entry.mtime <= loadedAt`。实测本机网关日志 PID 10568，注册于 `2027-01-02T01:17:27.150Z`，instance `oc-pid-10568-1798852552`。
  - 构件归属：核实 OpenClaw `dist/bundle.js` 为内嵌 core 的单文件 esbuild bundle（含 `forward-evidence` 特征字符串且外部 `node_modules` 无 `@principles/core`），所以加载 bundle 即加载 bundle 内嵌的 core 字节——`components.core.loadProven=true` 仅限 OpenClaw 这种 bundle 形态，`version` 绑定插件 bundle 版本。
- **Codex / WorkBuddy**：取消 native 加载回执输出（`loadedByHost=[]`、`nativeReceipts=[]`、`loadAvailability.native=false`）。`loadAvailability.inventoryOnly` 明确给出：① adapter 库存版本/入口 sha/mtime（`loadProven:false`）；② 从 adapter 入口用 Node `createRequire` 实际解析出的 `@principles/core` 包版本与入口 sha（`loadProven:false`）——把 adapter 版本和 core 版本分开，明确两者都未被 Hook 日志证明已加载，`principles-core` 修复更未被证明加载。
- **附带修复的 Windows 真 bug**：原 `isPidAlive` 用 `process.kill(pid, 0)` 并把一切异常当进程死亡，而本机 OpenClaw 网关 PID 10568（实测仍在监听 18789）因高权限返回 **`EPERM`** 被误判为已退出！现 `EPERM` 正确视为存活，仅 `ESRCH` 判死。

### 11.5 P1-05 orphan 计划与故障不匹配 → 匹配的验证契约与重放见证

- **废止错误计划路径**：`runLivePlan` 现在强制校验 `before.findings` 中**确实存在**该目标 finding，否则抛 `baseline_finding_for_target`（测试验证不会写盘/封存无基线 finding 的 OBS-01 `stalled_no_progress` 计划）。原 `plan-codex-orphan-74383144.json` 标记作废不再引用。
- **新最小验证契约**（`live-verify-orphan` CLI / `runLiveOrphanVerification` / `executeOrphanReplayContract`，仅针对该具体缺陷，非通用指标框架）：
  - 现场窗口部分：复用 reader 在真实 WAL 快照副本上计算的 `coverageDiagnostics` 聚合，新增精确 `orphanExtraDiagRows`（`SUM(n-1)`）与 `orphanPostsWithMultipleDiagnostics`（窗口内诊断数 >1 的 Post 数，即确有重放且产生重复诊断的见证计数），保留 `orphanMaxDiagnosticsPerPost` 但明确标注它只是上下文指标。
  - 受控生产写入器重放部分（隔离临时工作区，跑完删除，且全程在授权会话 `assertLive` 内执行）：同时驱动两条真实生产写入路径——`recordVerifiedToolOutcomes`（catch-up `ingestion.ts:235` 实际调用的同一函数，重放返回 `skipped_final` 且 `id` 等于首次插入 `rowid`）与 `createProductionHostRuntime.dispatch`（返回 `metadata.duplicate:true`）。四条款缺一不可：① 同一 Post 真发生重放（5 次重放见证 + `tool_calls` 物理行数=1）；② 重放新增 orphan 诊断 = 0；③ 新孤儿 Post 仍恰好产生 1 条；④ 正常 Pre→Post 关联（`correlation_status='linked_exact'`、`tool_call_rowid` 正确）与**晚到 Pre 补链**（先 orphan 后 Pre，再经生产 `recordVerifiedToolOutcomes` 重放触发 relink 成功，且后续多次重放新增 orphan 诊断 = 0）均不受影响。
- **红→绿证据（独立全新子进程，消除 Node ESM 模块缓存干扰）**：
  - 修复前（仅临时移除 dist 中 `alreadyDiagnosed` 守卫）：包测试 **4/4 fail（exit 1）**；`executeOrphanReplayContract` `pass=false`，`samePostReplayed=true`（重放确实发生）但 `extraDiagnosticsFromReplay=5`（1→6）、`zeroNewDiagnosticsFromReprocessing=false`；其余条款（新孤儿、正常关联/晚到 Pre）仍 true——精准隔离缺陷。
  - 修复后（恢复守卫，磁盘已复核恢复）：包测试 **4/4 pass（exit 0）**；契约 `pass=true`、`extraDiagnosticsFromReplay=0`（1→1），四条款全 true。
  - 正式 CLI 在真实现场 24h 窗口（恰为 161 Post / 161 诊断 / max=1）实测 `liveDeployedEffect.verdict='insufficient_evidence'`（`replayWitnessPresent=false`），绝不拿 max=1 下降冒充修复生效。

### 11.6 Stacked PR 差异清理与未验证项声明

- 将本分支上 M5 的两个提交 rebase 到纯 `b9fa8610c`（#3437 分支头），移除先前 merge `origin/main` 产生的合并提交 `5589daaae`，随后 `--force-with-lease` 更新本 PR 分支（#3437 分支不动，两者仍 OPEN 未合并）。清理后 PR 三点 diff 仅包含 M5 相关文件（无 `.changeset`、无主线 worker/evidence-recorder 重构等无关变更）。
- **仍未验证/未发生的项（不夸大）**：
  - 本次 orphan 修复代码（`principles-core`）**未在已安装运行时加载**（现场仍为 `2.14.12` / `3829335d9`），真实运行症状恢复**未发生**，现场效果需 Owner 授权发布安装 + 真实重放机会后再验。
  - Codex/WorkBuddy 的实际加载构件身份**未被 native 证明**（主动降级），因此这两个宿主当前 `live-compare` 的原生恢复判定会因缺 native 加载事实而停在 `insufficient_evidence`——这是诚实能力边界，不是缺陷绕过。
  - OBS-06 逐调用原生 ingress 来源能力**仍未具备**（显式标能力缺失）。
  - F2（Codex 宿主 hook 大量 1–3ms 无退出码启动失败）**未改 adapter 代码**，根因仍待宿主侧更细日志证据。
  - Agent 行为改善仍为 `not_evaluated`。

### 11.7 与 Codex 并行 QC5 提交整合记录（Owner 拍板：整合双方成果重写指针）

- **并发冲突的发现与保护**：我方完成 QC 五轮修复并推送原分支时，`git push --force-with-lease` 返回 `stale info` 拒绝覆盖——远端分支在本轮进行期间（`16:09`、`16:16`，时区 `-0800`、git 提交作者邮箱与 WorkBuddy 的 noreply 邮箱不同）被 Codex 并发推入 `d4e8307cf` 与合并提交 `7cacb0bda`。我方**未强行覆盖**（远端未被改动），先把本地已验证分支备份推至 `ai/adhoc-20270102-observatory-m5-qc5-workbuddy`（`1983708ec`）供审阅，并由 Owner 拍板采用"整合双方成果重写指针"。
- **整合方式与拓扑**：在干净 `b9fa8610c`（#3437 头）上保留我方 M5 提交（`7b0b8afd4`）与 QC 五轮提交（`1983708ec`），无损引入 Codex 的非 main 增量（`observatory-checks.mjs`、`m3`、`auth` 测试与 `reader`/docs 增量），剔除早先合并进来的 `origin/main` 合并节点 `5589daaae`。最终相对 base 的 diff 只含 M5/QC5 文件（含 `observatory-checks.mjs` 等由 Codex 改动同步的文件），不含 `.changeset` 或主线无关 worker 重构。
- **语义冲突的取舍（采用更严交集，绝不降低门槛）**：
  1. **加载回执**：Codex 在 `compare` 中引入 `UNBOUND_LOAD_PRODUCERS = {openclaw_gateway_native_log, codex_host_hook_timing_log, workbuddy_host_hook_executor_log}` 黑名单（命中即 `loaded_receipt_binding_unverified`，连旧封存回执一并拒绝）并将本地 `collectNativeLoadEvidence` 全部退役。我方保留 OpenClaw native 回执的方案与之互斥。**整合采用 Codex 的更严方案**：三宿主本地采集统一 `loadedByHost=[]`、`nativeReceipts=[]`、`native=false`，全部 triage `loadProven=false`；我方 `inventoryOnly` 分离 core/adapter 版本与 `isPidAlive` `EPERM` 修复继续保留在 triage 信息里（不用于回执）。我方测试中"期望 OpenClaw 产 native 回执"的断言同步改为"三宿主本地日志一律不产 native 回执，且库存 core 与 adapter 版本分离"。`auth.test.mjs` 中 Codex 新增的 3 个 producer 拒绝测试与 1 个完整正例（`producer: trusted_caller` 完整回执仍 `recovered_in_scope`，证明门非一律拒死）**全部保留并通过**。
  2. **引擎 `OBS-03` 准确率与 guardrail 强制下限**：完整保留 Codex 的收紧——非 unknown 决策只有在独立 oracle `expected` 一致或显式 `classification='correct'`（不与 `exprResult` 矛盾）时才计 `accuracy='correct'`，缺标签时 `accuracy_unverified` 且样本 `control=false`（报 `known_classification_control` 缺项而非默许为正确）；`compare` 强制用 `CHECK_GUARDRAILS[plan.checkId]` 完整下限，计划 `guardrails` 只能强调不能豁免。
  3. **OBS-02 生产字段映射与 outcome**：并入 Codex 发现并修复的真实映射问题——生产 `execution_stage` 存的是 `'completed'`（原我方只认 `'complete'` 导致漏映射，现两种都映射为 `'complete'`）；`IDLE_OUTCOMES` 补入真实存在的 `inconclusive:injection_association_unproven`（归 `precondition_stop` 排除项而非未映射丢失）。
  4. **缺库判定双兼容**：reader 返回给引擎的 `checkComplete` 保持我方按检查粒度精细判定（只依赖现存库的检查不受株连）；同时满足 Codex 测试对 `runLiveExtraction` 原始 `complete` 的期望（双库任一缺失时原始 `complete=false`，且 notes 含精确的 `'state_db_missing'`/`'trajectory_db_missing'`）。
  5. **测试隔离不容倒退**：Codex 在其 `live.test.mjs` 里新加的 2 个测试仍调用默认 `cli`（会写正式目录），整合时已全部移植进我方完全隔离的 `isoCli`/`deps` 框架；此外 `runLiveExtraction` 在未显式传 `parentDir` 时默认使用 `os.tmpdir()`（生产 `runLiveScan` 显式传入受管 `dirs.inputRoot`，行为不变），**任何测试直接调用 `runLiveExtraction` 也不会在仓库 `.tmp/observatory` 建临时目录**。
- **整合后实测全绿**：`npm run test:scripts:core -- pd-observatory` **121/121**（连续两次），根目录直接 vitest 默认并行 **121/121**、串行 **121/121**；M5 离线模拟 `ok=true`（exit 0）；真实摄取 E2E exit 0（`ok: true`）；orphan 包测试 4/4 保持通过。

## 12. QC 第六轮整改详录（评审提交 `0e48a75ca`，唯一 P1：巡检中途授权代次漂移）

- **问题与根因**：`createMaintenanceSession` 只在创建时计算一次 `generation`，`liveStatus()`（被 `assertLive` 调用）后续仅核对当前是否 `authorized`、暂停标记与租约过期，不重算当前 consent 记录的代次。质控在真实 `runLiveExtraction` 返回前撤回第一代授权并重新授予第二代授权，`readSourceMaterialAuthorization` 恢复 `authorized`，旧会话遂用旧 `generation` 生成并 `--save` 保存报告（`auth changed=true / old authorization used=true / saved=true / consentVerifiedLive=true`）。此外，`runLiveScan` 原先只在 `main()` 返回后做保存后 `assertLive`，若代次变化发生在 `main()` 内部 `--save` 期间，旧代次报告会先落盘再报错。
- **最小修复（未新增账本、服务、框架或 Owner 审批，未重新耦合安装代次）**：
  1. `scripts/dev/observatory-live.mjs`：把初始 `generation` 计算前移到 `liveStatus` 定义之前；在 `liveStatus()` 中（确认当前 `authorized`、未暂停、租约未过期后）重新读取同一 `.state/conversation-ingestion-consent.json`，复用既有 `computeGeneration(currentRaw, host, purpose, workspaceRef)` 计算当前代次并与会话初始 `generation` 严格相等比对；不一致（或授权文件读取失败）返回 `code: 'authorization_changed'`，由既有 `assertLive` 抛出 `Error('authorization_changed')`（属 `KNOWN_REASONS`）。`makeProjection`、扫描各阶段、compare、orphan 验证共用该 `assertLive` 自动获得该保护。
  2. `scripts/dev/observatory-live.mjs` + `scripts/dev/pd-observatory.mjs`：`runLiveScan` 调用 `main(argv, projection, session.assertLive)` 传入第 3 个可选回调 `beforeSave`；`main` 仅在 `if (v.save)` 分支最开头（`retentionAndPublish` 轮换与写报告/`.sha256` 之前）调用 `typeof beforeSave === 'function' ? beforeSave() : undefined`。裸 CLI 与所有既有双参调用方行为完全不变，`projection` 结构与 JSON Schema 未动。
- **正式入口回归（`scripts/__tests__/pd-observatory-live.test.mjs` 新增 describe `QC round 6 P1`，5 个用例覆盖要求 6 点）**：
  1. 授权中途撤回后重新授予 → 旧会话拒绝：用正式 `runLiveScan({save:true})` + 真实 `runLiveExtraction`，在包装 `runExtraction` 内断言提取 `ex.ok===true` 后撤回（断言 `isHostAuthorized===false`）再以新 `decidedAt`/`disclosureVersion` 重授（断言 `readSourceMaterialAuthorization` 返回 `{status:'authorized'}`，正向证明并非“未授权被拦”而是代次变化被拦），断言 `rejects.toThrow('authorization_changed')`、旧会话 `assertLive()`/`makeProjection()` 同样拒绝；同时核对 `isoSaved` 与 `isoTmp` 全部文件名+SHA-256 映射前后完全相等（零新增报告/封存、零 scope 残留、零 `snap-*` 残留）。
  2. 本宿主授权记录变化（仍为 `granted`）→ 旧会话拒绝：覆盖提取期改 `disclosureVersion`，以及 `deps.main` 包装层在提取后 `assertLive` 之后、`main()` 内部 `--save` 之前改 `decidedAt`/`evidenceRef` 两种时机，均拒绝且零新增文件。
  3. 其他宿主授权变化不误伤：同工作区 `codex` 撤回 + 新增 `workbuddy` 授权槽位，本宿主 `openclaw` 巡检正常保存报告与 `.sha256`，`generation` 与基线一致。
  4. 安装版本升级不改变授权 `generation`：提取期模拟安装 active release 代次变化与 `installedVersion` 升级，会话与报告 `generation` 保持原值且旧会话继续可用。
  5. 同一授权代次正常巡检通过：含仅重排 JSON 键序/缩进（canonicalJson 规范化不敏感）与正常保存复用。
  6. 拒绝时无新增错误报告或封存文件：上述全部拒绝用例均硬断言 `saved`/`inputRoot` 文件哈希映射逐字节相等。
- **红→绿证据（最终定稿测试代码，独立子进程消除 ESM 缓存）**：单进程脚本备份当前修复源文件、临时换回 `HEAD`（`0e48a75ca`）的 `observatory-live.mjs` 与 `pd-observatory.mjs` 后启动全新子进程跑 `npm run test:scripts:core -- pd-observatory-live -t "QC round 6 P1"`，并在 `finally` 按字节恢复且复核 SHA-256 一致。修复前结果：**exit 1，2 failed / 8 passed**——失败的恰为“撤回后重授”与“本宿主记录变化”两负例（修复前直接 resolve 并保存了旧代次报告），3 个正例（其他宿主、版本升级、同代次规范化）在修复前后均通过（负控制精准命中缺陷、未误伤正例）。恢复修复后同命令 **5/5 pass（exit 0）**。
- **全量复跑实测**：`npm run test:scripts:core -- pd-observatory` 连续两次 **126/126**；根目录直接 vitest 默认并行 **126/126**、`--no-file-parallelism` 串行 **126/126**；orphan 包测试 **4/4**；M5 离线模拟 `ok=true`（exit 0）、真实摄取 E2E `ok=true`（exit 0）；`eslint`（3 个改动 `.mjs`）0 错、`git diff --check` 通过。
- **正式证据零变化核对**：测试与验证运行前后，`artifacts/pd-observatory`（60 个文件）与 `.tmp/observatory`（46 个文件）共 **106 个文件**文件名与 SHA-256 逐一比对 **100% 一致**。
- **五态声明不变**：代码已实现、已接通、隔离环境验证通过；本次仅改观测/维护脚本（`scripts/dev`），不涉及运行时部署；orphan 生产修复仍未在已安装运行时加载，真实运行症状恢复未发生，Agent 行为改善未评估；本 PR 不自行合并。

## 一页摘要给 Owner

**最值得看的三件事**：
1. **Codex 孤儿诊断写放大已被本 PR 修复**（F1）：7874 条诊断其实只有 1271 个真实孤儿 Post，41 个 Post 被每 2 分钟重复写了 162 次。只改一处 `forward-evidence.ts` 判断让同一已落库 Post 不重复写 orphan 诊断，生产入口测试红转绿、169 项下游测试全绿、真实快照副本重放 0 新增。**但现场还在跑旧版 `2.14.12`**：需要您审阅合并并授权发布安装后才会在现场生效（我们未碰安装目录）。
2. **Codex 上 PD Hook 大量在 1–3ms 内启动失败**（F2，P1）：来自 Codex 自己的原生日志，过去几小时仍有 Pre 71 败 9 成、Post 76 败 2 成；失败的 hook 子进程根本没跑起来（无退出码），这直接解释为什么 Codex 上 Pre 决策机会稀少、Post 找不到 Pre 配对。失败多集中在 `thread_spawn`/预热线程上下文，宿主日志没写具体失败原因——这是下一步最值得查宿主侧日志/配置的点（本轮未乱改代码去猜根因）。
3. **OpenClaw 交付前核对 Gate 的 unknown 率 24.52% 且仍在持续**（F4，正式 compare 判 `persists`）+ 4 组 P1 拒绝后 Post 冲突线索（F3，因原生会话文件已被清理无法独立裁决）+ 67 个正常等您审批的任务（合理等待，不该清）。WorkBuddy 空闲审计也有 6 次无效输出且无有效判断（F5）。

**日常维护已经可以直接交给其他 AI 跑**：`node scripts/dev/pd-observatory.mjs live-scan ...` 一条命令即可巡检，不需要您查库、填 ID 或写 JSON；关闭方式就是停止使用 `live-*` 子命令或删除这几个开发脚本，PD 产品和运行时完全不受影响。
