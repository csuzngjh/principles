# PD Observatory v0.2 · M0 来源矩阵与 M1 试点

[验收依据](./SPEC-PD-OBSERVATORY-001-v0.2.md) · [入口](../../scripts/dev/pd-observatory.mjs) · [判定与比较](../../scripts/dev/observatory-checks.mjs) · [可执行样例](../../scripts/__tests__/pd-observatory.test.mjs)

本阶段交付单宿主单次检查。范围限定为 Codex OBS-01 与 OpenClaw OBS-04。WorkBuddy 只审计来源。开发入口不写 PD、不启动宿主、不读原生会话内容、不连接网络。撤下脚本或停止调用即可关闭。没有常驻服务、生产表、产品开关或新增依赖。

## M0 · 证据能回答什么

代码锚点为 3829335d9。安装清单 2.14.12 指向该提交。下表每格左侧是生产路径，右侧是本机事件日志与独立证据能证明的范围。verified 表示仅对列明的粒度实测，absent 表示抽样入口缺字段，unverified 表示未获独立证明。未推断其他版本、其他渠道或撤回后的状态。

| 事实 | Codex | OpenClaw | WorkBuddy |
|---|---|---|---|
| 调用身份 | [摄取](../../packages/codex-adapter/src/ingestion/catch-up.ts) 的 rollout、checkpoint verified，完整工具键 absent | [Hook](../../packages/openclaw-plugin/src/hooks/pain.ts) 的原生 Pre 需 sessionId、runId、toolCallId，与 turn 对齐。日志有部分 call，完整键 absent | [解码器](../../packages/workbuddy-adapter/src/codec/input-decoder.ts) 的 session、turn、toolCallId，日志完整键 absent |
| 执行前拒绝 | Pre 决策与独立回执分开，unverified | rulehost_blocked 作为 PD 事件 verified，原生拒绝 unverified | PreToolUse 的宿主处置 unverified |
| 执行器启动 | 原生执行器启动 absent | 原生启动 absent，after 不能替代 | 原生启动 absent |
| 执行结果 | 转录结果未读取，unverified | tool_call 记录 verified，独立结果 unverified | PostToolUse 与 PostToolUseFailure 区分，原生结果 unverified |
| 当前实例加载 | Hook 构件 unverified | 插件构件 unverified | Hook 构件 unverified |
| 独立读取 | 本次交互限定的精确文件名元数据 verified，历史内容不读 | 维护日志 verified，独立执行回执权限 unverified | 维护日志字段盘点 verified，独立转录权限 unverified |

适用于全表的核对条件如下。

- 时间使用 UTC 半开区间。2027-01-01 08:00 至 15:30 的 events 日志抽样分别为 Codex 213、OpenClaw 1958、WorkBuddy 176 行。后两者分别有 455、102 行含 toolCallId。三个样本均未见顶层或 data 内的 turnId、executionStarted、loadedVersion。字段缺失只限制该入口。日志 ts、文件枚举时刻、服务 completedAt 是三个时间。接收时刻和历史文件状态未知。
- 从 install.json、active.json、service/run-once-status.json 读取安装、唯一 authorized 绑定、近一小时非 dry-run 状态。三个 worker 均报告 pd.worker-adapter.v1，不能证明 Hook 实例载入。复用 [材料授权](../../packages/host-runtime/src/source-material-authorization.ts) 与同意记录，维护用途还需调用方独立复核。没有整库暂存依据，B 关闭，不打开生产 SQLite 或复制 WAL。无原生回执时关闭对应成功判断。
- [核心关联](../../packages/principles-core/src/runtime/forward-evidence.ts) 复用既有 schema 和 writer。内存库中完整 OpenClaw Pre 成立，移除 openClawPre 后 identityStatus 为 incomplete。deny 后 Post 会保留冲突且不链接执行行。独立执行启动才触发最高优先级。生产日志不按相近时间拼接。
- [定位器](../../packages/host-runtime/src/codex-transcript-locate.ts) 与独立文件枚举共同检查同一 rollout。两者共享文件系统，不能互相证明历史状态。固定反例覆盖无文件、单归档、双归档、恢复活动、双活动。未授权解压、移动检查点或修改现场。

**同源与独立性标注（第二轮评审补充）**：表内每个“verified/absent/unverified”只说明证据存在性，不说明来源独立。具体地：调用身份、Post 状态、PD 决策、UI/日志由同一 Hook/写入路径产生（同源，报告 `derivedFrom` 只含 `pd_record`，`confidence` 不得升为 `independent`）；Codex 转录定位与独立文件枚举共享同一文件系统，只是两种算法；OpenClaw 的 `refused/started` 只有在受信调用者以独立原生回执给出时才是 `native` 来源；WorkBuddy 的 Pre/Post 原生处置仍为 `unverified`。`scripts/dev/observatory-checks.mjs` 的 OBS-04 以 `source/derivedFrom` 计算 `confidence`，同一 `eventId` 的重复投影按物理事件去重；AC-08 用例覆盖“同源三份记录不升级为独立证明”。独立检查见 `scripts/__tests__/pd-observatory.test.mjs`（AC-02/05/08）与 `pd-observatory-repair.test.mjs`（真实定位器 vs 独立文件枚举）。

## M1 · 从扫描到复核

> 2027-01-02 同步：如下接口已由实现替代早期 `main(argv, authorize)` 与“直接读取现场”的旧说明。当前入口为 `main(argv, projection)`，仅接收隔离合成夹具（`sourceKind=fixture`）或受信维护调用者提供的、限定窗口的内存脱敏投影（`sourceKind=real`，`coverage=partial`，不可保存、不可升级为原生恢复）。

在已构建工作树中运行以下测试。它们在隔离目录创建输入，用真实 Node 参数解析扫描、保存和比较，并清理自建材料。

```powershell
npm run test:scripts:core -- pd-observatory.test.mjs pd-observatory-m2.test.mjs pd-observatory-m3.test.mjs pd-observatory-snapshot.test.mjs pd-observatory-schema.test.mjs pd-observatory-repair.test.mjs
```

独立试用时把 [示例 scope](./observatory-fixtures/observatory-example-scope.json) 与 [示例 fixture](./observatory-fixtures/observatory-example-fixture.json) 分别存入工作树 `.tmp/observatory/`：

```powershell
node scripts/dev/pd-observatory.mjs scan --scope observatory-example-scope.json --from 2027-01-01T08:00:00Z --until 2027-01-01T15:30:00Z --json
```

- 夹具模式：scope 的 `workspace` 为 `"fixture"`、`sources` 只含 `"fixture"`、可选 `fixture` 文件名；测试夹具与真实路径隔离。`--checks` 可选固定 ID；多宿主夹具通过 `rowsByCheck` 与行内 `host` 区分宿主。未知字段、重复 host、跨范围引用、混合真实来源均拒绝。
- 投影模式：`main(argv, projection)` 的第二个参数是内存对象 `pd.observatory.projection.v1`（`host/from/until/expiresAt/rows|rowsByCheck/unlinkedGateEvents`）。它不是授权回调，函数或自签授权对象一律 `maintenance_authorization_required`；`expiresAt` 在扫描前与输出前各校验一次，中途失效报 `authorization_changed`。投影报告不可 `--save`、`complete=false`、`coverage.status=partial`。
- 真实 B/C 来源：没有可验证的受信维护调用者时明确关闭（`maintenance_authorization_required`），不打开生产 SQLite、不读原生原文、不复制 WAL。整库快照复用见 [observatory-snapshot.mjs](../../scripts/dev/observatory-snapshot.mjs)（受管独占临时根 + 短生命周期子进程 + 既有 `snapshotPair/stageWalSnapshot`；任何残留/崩溃残留为 `cleanup_failed`，退出 4）。
- 先读 `coverage`、`versions`、`checks[].state`、`findings`、`cases`、`evidence`；退出 2 仍需处理局部发现。报告含 `sourceKind`（`fixture|real`，禁止混合）、`coverage[]`、`checks[]`（`eligible=evaluated+unknown`、`thresholds`、`truncated`、`waiting`）、`evidence[]`、`findings[]`（含 `findingRef/groupRef/scopeRef/kind/priority/confidence/firstSeen/lastSeen/occurrences/distinctSessions/denominator/factCodes/evidenceRefs`）、`cases[]`、`samples[]`、`objects[]`、`limits`、`nextActions[]`、`diff/changes`、`summary`。
- `--save` 只允许 fixture 报告，写入 `artifacts/pd-observatory/<reportId>.json`（原子、不覆盖）。滚动保留上限 30 份 / 14 天；`plan.v1` 引用的 `beforeRef`、显式 prior、`frozen:true` 报告受保护不淘汰；容量无法释放时拒绝新保存（`retention_limit`）。`--prior` 最多 3 份、必须可比且不重叠。`--blind` 剥离调查提示。
- 比较：`compare --before --after --plan`；计划在 `.tmp/observatory/` 冻结 `plan.v1`（`beforeDigest = SHA-256(原键序 JSON.stringify(before))`、`beforeRef`、`checkId`、`revision=1`、`scopeRef`、`targetRef`、`changeAxis=loadedVersion`、`opportunity`、`success`、`minNew`、`guardrails[]`、`requiredEvidence[]`、`windowHours`；可选 `planRef/controlRef/targetVersion/targetReason`）。严格白名单字段，篡改/扩展字段拒绝；调用者另存 `planDigest`。fixture 仅能得 `offline_pass`（`nativeRecovery=unverified`）；真实比较只有在 `versions.loadedByHost`/`requiredEvidence` 绑定齐全且新机会晚于 `loadedAt` 时才可能 `recovered_in_scope`。裸 CLI 拒绝真实/投影报告比较（`maintenance_authorization_required`）。
- 合法等待在 `checks[].waiting` 单列并附 `resumeOn`；缺证保持 `unknown` 并列出 `missingEvidence`。通用差异 `diff` 在缺基线、覆盖下降、停用、版本/revision 变化或窗口重叠时写入 `blocked`，不强行比较。
- OBS-01 复查需新归档被正确识别、停止重复告警，另有活动流实际入库、偏移增长、重读无新增诊断。OBS-04 复查需同一调用的独立拒绝回执及正常执行对照，保留真执行和跨回合反例。缺证先补可信来源。出现执行越界交人工评估，不自动改核心判断。

自动趋势、受保护轮转、盲测与行为改善按后续阶段执行。本轮没有证明无人提示的代理发现率，也没有证明安装后恢复。
