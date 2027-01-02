# PD Observatory · M5 真实运行闭环实施与验收报告

| 项目 | 记录 |
|---|---|
| 日期 | 2027-01-02（UTC+8） |
| 任务来源 | Owner M5 真实运行闭环任务书（PR #3437 通过独立工程质控后进入 M5） |
| 实施工作树 / 分支 | `D:\Code\_worktrees\principles\adhoc-20270102-observatory-m5-real-de218c` / `ai/adhoc-20270102-observatory-m5-real-de218c` |
| 基线 | 已过四轮独立质控的 PR #3437 分支头 `b9fa8610c` + 并入最新主线 `origin/main@704e06b79`（merge commit `5589daaae`） |
| 授权边界 | Owner 授权真实数据只读观测、故障调查、代码修复、隔离验证及效果复查；**未授权**合并 PR、发布版本、重装正式运行时、修改 `.pd/` `.state/` 或治理数据。全程零违规写入 |
| 独立质控 | 原 Codex 助手继续担任独立质控负责人；本 PR 保持未合并提交复审 |

> **七阶段状态总览（本报告最重要的纪律）**
> 1. 代码已实现 ✅（缺口一、缺口二、`live-*` 统一入口、orphan 幂等修复）
> 2. 生产路径已接通 ✅（`main(argv, projection)` 受信维护通道 + 宿主原生加载日志 + WAL 快照子进程 + 生产 `createProductionHostRuntime` 写入路径）
> 3. 隔离测试已通过 ✅（Observatory 套件 102/102 并行与串行全绿；orphan 回归 3/3 红转绿；下游 169 项既有测试全绿；真实快照副本重放实验 0 写放大）
> 4. 真实宿主实际加载 **部分发生**：OpenClaw `8.5.2`、Codex adapter `0.20.2`、WorkBuddy adapter `0.13.5` 均为**宿主当前实例已加载**（宿主原生日志证实）；**本次新修复的代码（orphan 幂等）未在已安装运行时中，现场宿主尚未加载新修复**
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
| 本次 Owner 维护授权的任务绑定 | Owner 在对话中明确下达的只读维护任务书 | 短租约内存投影（默认 30 分钟，`purpose='observatory_m5_maintenance'`），`generation` 派生自当前 consent 账本字节 + 宿主 + purpose + `~/.pd/active.json` 安装代次；**不新建授权账本、不自签文件** |
| WAL 一致性快照 | `snapshotPair`（`scripts/dev/pipeline-funnel-snapshot.mjs`）与 `stageWalSnapshot`（`@principles/core/runtime/pain-recall`）+ `observatory-snapshot.mjs` 的 `createManagedRoot`/`verifyManagedRoot` | `scripts/dev/observatory-live-reader.mjs` 在受管临时根子进程内执行（`TMP/TEMP/TMPDIR` 重定向到工作树 `.tmp/observatory/snap-*`），先验证 `os.tmpdir()` 落点；**生产原库零 SQLite 打开**；只 SELECT 白名单非敏感列；关闭句柄后 dispose；父进程验证临时根残留为 0 再删目录，残留即 `cleanup_failed`（exit 4） |
| 真实行转换与检查 | 纯检查引擎 `analyze`（`observatory-checks.mjs`）与报告构建 `buildReport`/`main(argv, projection)`（`scripts/dev/pd-observatory.mjs`） | reader 把真实查询结果严格映射为各检查 `rowsByCheck` 契约（`isId`/`isAt` 规范化、未知文本绝不外带）；`complete` 由真实读取覆盖计算，`source` 显式标注 `pd_record` |
| 报告留存与比较 | 既有 `--save` 原子发布、`atomicWriteSeal`（报告 `.sha256` sidecar）、`plan --seal`、`verifyRealReport`、compare R1–R4 证据下限 | 新增 `live-scan` / `live-plan` / `live-compare` CLI 子命令（在 `pd-observatory.mjs` 唯一入口内）调用 `runLiveScan` / `runLivePlan` / `runLiveCompare`，底层仍调用同一 `main()` |

**Owner 本次授权如何接入现有可核验环境（不自签说明）**：PD 的 consent 账本与 `install.json` 是**已有的、非本工具写入的权威状态**——本工具只读取并实时核验它们，绝不写入。Owner 本次对话指令的任务租约（purpose + 失效时间）只存在于本次进程内存投影中，且 `generation` 由真实账本内容与安装代次决定：账本一旦撤回，下一次 `readSourceMaterialAuthorization` 立即阻断；账本或安装代次一旦变更，`generation` 改变，历史报告与新投影在 `verifyRealReport` 中被判 `authorization_changed` 拒绝。已用隔离测试实证。

### 1.2 缺口二：实际加载证据生产者

生产者 `scripts/dev/observatory-load-evidence.mjs`（只读、独立开发工具模块，在产品热路径零侵入）：

- 证据源为**宿主进程自己写的运行日志**，而非 PD 自报或安装清单：
  - OpenClaw 网关日志：`~/.openclaw/tmp/openclaw/openclaw-*.log` 中 `Principles Disciple Plugin registered.` 与 `plugins.gateway-load.plugin.principles-disciple ... loadFailedCount=0.0 registerFailedCount=0.0`。
  - Codex 宿主日志库 `~/.codex/logs_2.sqlite`（用 `stageWalSnapshot` 只读暂存副本读取，绝不直接打开原库）的 `codex_hook_timing` 记录：`plugin="principles-disciple" status=Completed failed=false exit_code=0`。
  - WorkBuddy 宿主日志 `~/.workbuddy/logs/<日期>/*.log`：`[HookExecutor]` 的 `wrapper.cjs` spawn 与子进程退出 `code=0 timedOut=false` 配对（宿主在 exit 行截断了 `cmd=`，采集器按子进程 PID 关联已确认的 `wrapper.cjs` spawn，绑定更严）。
- **版本区分（源码 / 安装 / 配置 / 实际加载）**：
  - 报告 `versions.installedVersion`：来自 `~/.pd/active.json`（安装产品版本 `2.14.12`）。
  - `loadedByHost[].version`（`trust:'native'`）：**当前实际执行的代码包版本**——OpenClaw 取被注册插件目录 `package.json`（`8.5.2`），Codex 取 `pd-hook.cjs` 转发目标的 `PLUGIN_DATA/runtime` adapter `package.json`（`0.20.2`，与插件包版本 `0.3.125` 不同！），WorkBuddy 取 `wrapper.cjs` 转发的 canonical adapter `package.json`（`0.13.5`，与宿主应用版本 `5.14.3`、插件 manifest `0.2.2` 均不同！）。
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
| 实际加载代码版本（native） | **插件包 `8.5.2`**，加载/注册时刻 `2027-01-02T01:17:27.150Z`（网关日志 native） | **adapter `0.20.2`**（`hostRuntime 6.10.2` / `core 14.9.2` cohort），最近一次窗口内原生 Completed PreToolUse 于 `2027-01-02T06:27:31Z`（`logs_2.sqlite` native） | **adapter `0.13.5`**，最近一次 hook 正常退出 `2027-01-02T07:19–07:24Z`（`HookExecutor` 日志 native） |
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
7. **冻结修复前报告与验证计划**：已通过 `live-scan --save` 冻结 Codex 基线报告（如 `d47f8d6f-4aee-400c-84fd-710d51bf5376.json`），并用 `live-plan`（内部执行 `plan --seal`）封存修复前计划 `plan`（SHA-256 sidecar 写入）。Codex 的正式 compare 结果见第 6 节（如实停在非恢复判定）。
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

### 6.2 正式 compare 结果（全部经 `live-compare` 走 `main(['compare',...], projection)` 完整链路：报告密封核对 → 当前授权重验 → `plan --seal` 摘要核对 → compare() 可比性与证据下限）

| 比较 | before / after（报告 ID） | plan（已封存） | 正式裁决 | 证据含义 |
|---|---|---|---|---|
| OpenClaw `OBS-03` 规则 unknown 症状真实复查 | before `315cc67d-5def-4624-9c58-bf55f174998f`（非重叠 18h 窗口）/ after `82ccce25-a607-4756-878a-c50835a566a4`（后 6h 新窗口），单检查扫描无 1MiB 样本截断（before samples 266、after 256） | `plan-obs03-clean-74443039.json`（`beforeDigest` + `planDigest 9508b...` 同类封存；targetVersion `8.5.2`、instance `oc-inst-81631cf010b9675e` 与真实加载一致） | **`verdict: "persists"`**（`symptom: "observed_again"`, `nativeRecovery: "unverified"`, `attribution: "unverified"`） | 256 个全新非重放机会（`replayed: 0`）下目标发现仍持续（`rule_unknown_rate_above_threshold`）。证明受信 live-compare 全链路（含原生加载回执与授权绑定）已实际跑通且能正确识别"未恢复" |
| Codex orphan 写放大案例正式 compare（现场尚未部署修复） | before `54a4f3ce-210b-47da-afe8-c5a38e1a74f8` / after `97817395-f86d-45f3-b741-04560be6b183`（非重叠窗口、comparable=true） | `planRef: plan-76382439`（已 seal） | **`verdict: "insufficient_evidence"`**（`missingEvidence: ["baseline_finding_for_target"]`, `symptom: "unknown"`, `nativeRecovery: "unverified"`） | 两层原因如实记录：① 现场 `~/.pd/runtime` 仍是未修复代码，现场数据层 orphan 诊断行为尚未改变；② 当前引擎检查器没有针对"诊断写放大"的 finding 基线项（属 §7 盲区），compare 按协议拒绝给无基线 finding 的目标签发恢复——**绝不为了宣布成功而放宽基线或伪造加载回执** |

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

### 10.2 测试与门禁实测结果

- Observatory 测试套件（8 个 vitest 文件，含既有 96 用例 + 新增 6 用例）：**默认并行 102/102 通过**（13.9s）；**串行 `--no-file-parallelism` 102/102 通过**（36.2s）。
- orphan 修复回归测试：修复前 **3 failed（AssertionError ×3）**，修复后 **3 passed**。
- 下游消费者既有测试：`principles-core` 3 文件 **70/70**、`host-runtime` 4 文件 **99/99**，合计 **169/169 全绿**。
- `npm run build`（11 个 workspace 并行构建含 TypeScript 编译）：**全部 OK**（orphan 修复前后各执行一次）。
- `npx eslint`（全部新增/修改的 `.mjs` 文件）：**0 errors, 0 warnings**。
- `error:context`：实施前按目标路径/信号运行命中 **EP-03 HIGH**（第 15 条 ERR-244 已由红转绿回归测试覆盖）；交付前 diff 模式已运行（注：默认 basis 为 `origin/main...HEAD`，因 stacked 结构包含 #3437 已过质控文件，主要触发 EP-09/EP-10/EP-01/EP-02/EP-05/EP-03，其中本次唯一改动的产品文件 `forward-evidence.ts` 落在 EP-03，其对应验收点已由红转绿测试满足）。

### 10.3 独立质控复现指令（Windows PowerShell / Git Bash，在指定工作树执行）

```bash
# 0. 环境（Git Bash；node 在默认 PATH）
export npm_config_script_shell="C:/Users/Administrator/.workbuddy/binaries/PortableGit/versions/1.3.0/usr/bin/bash.exe"
export CODEBUDDY_SAFE_DELETE_ENABLED=0 SAFE_DELETE_ENABLED=0
cd "D:/Code/_worktrees/principles/adhoc-20270102-observatory-m5-real-de218c"

# 1. 构建与全量测试（默认并行 + 串行）
npm run build
npx vitest run scripts/__tests__/pd-observatory.test.mjs scripts/__tests__/pd-observatory-schema.test.mjs scripts/__tests__/pd-observatory-m2.test.mjs scripts/__tests__/pd-observatory-m3.test.mjs scripts/__tests__/pd-observatory-repair.test.mjs scripts/__tests__/pd-observatory-snapshot.test.mjs scripts/__tests__/pd-observatory-auth.test.mjs scripts/__tests__/pd-observatory-live.test.mjs
npx vitest run --no-file-parallelism scripts/__tests__/pd-observatory.test.mjs scripts/__tests__/pd-observatory-schema.test.mjs scripts/__tests__/pd-observatory-m2.test.mjs scripts/__tests__/pd-observatory-m3.test.mjs scripts/__tests__/pd-observatory-repair.test.mjs scripts/__tests__/pd-observatory-snapshot.test.mjs scripts/__tests__/pd-observatory-auth.test.mjs scripts/__tests__/pd-observatory-live.test.mjs

# 2. orphan 生产入口回归测试（可对照 main/未修分支验证红：把 forward-evidence.ts 还原到 HEAD~ 再 build 即可复现 3 红）
cd packages/host-runtime && npx vitest run tests/post-orphan-diagnostic-idempotence.test.ts && cd ../..
(cd packages/principles-core && npx vitest run src/runtime/__tests__/forward-evidence.test.ts src/runtime/__tests__/forward-evidence-v02-contract.test.ts src/runtime/__tests__/pain-signal-observability.test.ts)

# 3. 真实现场只读巡检与加载证据（注意：这是只读操作，不修改生产 DB 或运行时）
node scripts/dev/pd-observatory.mjs live-scan --workspace "D:\.openclaw\workspace" --host openclaw --window 24h --explain --json
node scripts/dev/pd-observatory.mjs live-scan --workspace "C:\Users\Administrator\.codex\pd-workspace" --host codex --window 24h --explain --json
node scripts/dev/pd-observatory.mjs live-scan --workspace "C:\Users\Administrator\.workbuddy\pd-workspace" --host workbuddy --window 24h --explain --json

# 4. 既有离线模拟、E2E 与门禁
node scripts/dev/observatory-m5-offline.mjs
node scripts/dev/observatory-e2e-fault.mjs
npm run check:docs-structure
git diff --check
```

**质控预期核对点**：
- `live-scan --explain` 返回 `report.sourceKind === 'real'`，`coverage[0].status === 'complete'`，报告文件内无绝对路径/正文；`provenance.loadAvailability.native === true`（三宿主原生日志均给出真实加载版本）且 `provenance.observedSignals` 存在。
- 裸 CLI（非 `live-*`）对真实报告 compare 仍然封顶 `insufficient_evidence`（四轮质控语义未变）；篡改报告或删 `.sha256` 后 `live-compare` 直接 exit 3 拒绝；consent 改为非 granted 时（**请勿在生产账本测试，使用测试内临时目录**）执行环境立即拒绝——本测试已在隔离临时账本自动化验证。

---

## 一页摘要给 Owner

**最值得看的三件事**：
1. **Codex 孤儿诊断写放大已被本 PR 修复**（F1）：7874 条诊断其实只有 1271 个真实孤儿 Post，41 个 Post 被每 2 分钟重复写了 162 次。只改一处 `forward-evidence.ts` 判断让同一已落库 Post 不重复写 orphan 诊断，生产入口测试红转绿、169 项下游测试全绿、真实快照副本重放 0 新增。**但现场还在跑旧版 `2.14.12`**：需要您审阅合并并授权发布安装后才会在现场生效（我们未碰安装目录）。
2. **Codex 上 PD Hook 大量在 1–3ms 内启动失败**（F2，P1）：来自 Codex 自己的原生日志，过去几小时仍有 Pre 71 败 9 成、Post 76 败 2 成；失败的 hook 子进程根本没跑起来（无退出码），这直接解释为什么 Codex 上 Pre 决策机会稀少、Post 找不到 Pre 配对。失败多集中在 `thread_spawn`/预热线程上下文，宿主日志没写具体失败原因——这是下一步最值得查宿主侧日志/配置的点（本轮未乱改代码去猜根因）。
3. **OpenClaw 交付前核对 Gate 的 unknown 率 24.52% 且仍在持续**（F4，正式 compare 判 `persists`）+ 4 组 P1 拒绝后 Post 冲突线索（F3，因原生会话文件已被清理无法独立裁决）+ 67 个正常等您审批的任务（合理等待，不该清）。WorkBuddy 空闲审计也有 6 次无效输出且无有效判断（F5）。

**日常维护已经可以直接交给其他 AI 跑**：`node scripts/dev/pd-observatory.mjs live-scan ...` 一条命令即可巡检，不需要您查库、填 ID 或写 JSON；关闭方式就是停止使用 `live-*` 子命令或删除这几个开发脚本，PD 产品和运行时完全不受影响。
