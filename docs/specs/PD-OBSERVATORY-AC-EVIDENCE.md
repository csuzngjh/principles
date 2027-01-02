# PD Observatory v0.2 · AC-01 至 AC-20 逐项验收证据

> 依据：[SPEC v0.2](./SPEC-PD-OBSERVATORY-001-v0.2.md) §10 与 §11 分阶段补充验收（第二轮评审五条约束）。
> 证据性质：全部机械验收先经**隔离合成材料**、真实 Node 参数解析/检查/JSON/Markdown/比较入口执行；“已验证”不等于“真实现场已恢复”。真实机会缺失的项明确标为**受权真实机会未取得**，不用离线绿灯替代。
> 复跑命令（在已构建工作树根目录、Windows PowerShell 或 Git Bash）：
>
> ```powershell
> $env:npm_config_script_shell = "C:/Users/Administrator/.workbuddy/binaries/PortableGit/versions/1.3.0/usr/bin/bash.exe"
> npm run test:scripts:core -- pd-observatory.test.mjs pd-observatory-m2.test.mjs pd-observatory-m3.test.mjs pd-observatory-snapshot.test.mjs pd-observatory-schema.test.mjs pd-observatory-repair.test.mjs
> ```
>
> 独立验收一项时把文件名替换为对应文件即可。夹具、报告示例与冻结计划示例位于 [`docs/specs/observatory-fixtures/`](./observatory-fixtures/)。
> M5 离线模拟（仅离线，不得替代真实恢复）：`node scripts/dev/observatory-m5-offline.mjs`（退出 0 且 `ok=true` 为通过；输出 `label=m5_offline_simulation`、`realRecoveryExecuted=false`）。

| ID | 场景 | 自动化证据（测试文件 → 用例） | 预期 / 实测 | 状态与缺口 |
|---|---|---|---|---|
| AC-01 | PD 进程未启动、Console 不可达、产品 CLI 缺失 | `pd-observatory.test.mjs` → “runs without PD process/console…”；“accepts only an in-memory redacted projection…” | 隔离目录仅含 2 个开发脚本即可运行；无 `.pd`/`node_modules` 创建；report/coverage 标明 `fixture/partial` 来源；真实 scope 无投影 → `maintenance_authorization_required`(3)；投影 → `real` + `partial`(2)。实测通过 | 已验证（隔离离线）。工具代码不引入网络/子进程/Console 调用；未做系统调用级网络抓包 |
| AC-02 | OBS-01 重复 213 行、活跃源推进、缺文件、精确归档、尾行未完 | `pd-observatory.test.mjs` → “aggregates 213 warnings…”；“distinguishes exact archive handling…”；“challenges the product locator…”；“reports repeated warning cycles…” | 213 行合为 1 组（`occurrences=213`，重复投影 `rawRecords=214`，`distinctCycles=0` 不伪造周期/进度）；`live_progress` 作对照；`absent` 报 `transcript_file_absent`；`archive_handled` 为 fulfilled；单条 live 尾行为 unknown；定位器返回 archived 而独立枚举 ambiguous → `locator_missed_second_archive`(P1)。实测通过 | 已验证（合成 + 隔离真实定位器）。真实 Codex 转录内容未读取 |
| AC-03 | OBS-02 合成 38 行 + 无偏差有效判断 + 预算预留 + 同键重试 | `pd-observatory.test.mjs` → 4 个 AC-03 用例 | 38 行：有效判断 0、前置停止 18（排除）、终态分母 20（16 模型失败 + 1 超时 + 3 无效输出）；正向控制 +1 → 有效 1、键 39、重试不增会话、预算 2；跨宿主 1+2 不拼接；未确认终止/仅预留/重试单列。实测通过 | 已验证（合成）。未接真实空闲审计库 |
| AC-04 | OBS-03 263 条、重复原因、shadow、动态未知、缺失 trace | `pd-observatory.test.mjs` → 3 个 AC-04 用例；`pd-observatory-m3.test.mjs` → OBS-03 比较 2 用例 | 44/263 = 0.1673；动态 39、格式 5；同决策重复 fact 只计 1；shadow 排除；缺 fact/缺 trace 仍计 unknown；`decision_records_missing=13` 不因少 13 条而“改善”（比较返回 `insufficient_evidence`）；错分类增加 → `regressed`。实测通过 | 已验证（合成）。真实规则历史原文未读取 |
| AC-05 | OBS-04 两次拒绝及四项反例、重复 Post、先 Post 后 Gate | `pd-observatory.test.mjs` → 2 个 AC-05 用例；`pd-observatory-m2.test.mjs` AC-18 用例 | `refusal_receipt_conflict`(P1) / `post_for_denied_unresolved`(P1) / `execution_after_deny`(P0)；普通 allow 失败、工具返回 blocked 文本、shadow、turnEnd 不报缺陷；重复 Post 不增唯一事实；跨回合同 call ID 独立成组；投影 `unlinkedGateEvents` 仅线索。实测通过 | 已验证（合成 + 内存库真实 `forward-evidence` 写入路径用例 `uses the PD public writer…`）。真实宿主原生回执权限仍未取得（C 级缺失时保持 `missingEvidence: trusted_native_disposition`） |
| AC-06 | OBS-05 过期租约、错代 run、有效等待、重启后继续、重复提交 | `pd-observatory-m2.test.mjs` → 3 个 AC-06 用例 | 可调度任务跨 3 负责周期且 ≥30 分钟无推进 → `eligible_no_progress`（t1、过期租约 t3）；owner/evidence/retry 等待 → `waiting` + `resumeOn`，无发现；错代 `stale_generation_run`、租约绑定冲突、幂等键重复终态副作用分别报 P1；无周期证据 → `unknown/cycle_evidence_missing`；阈值 N-1/N/N+1 实测通过 | 已验证（合成）。未接真实任务队列/调度器 |
| AC-07 | OBS-06 真实活动缺接收、无流量、暂停、调度失败、观察者未启动 | `pd-observatory-m2.test.mjs` → 4 个 AC-07 用例 | 3 周期缺执行 → `scheduler_evidence_gap`(P2)；有失败证据 → `scheduler_execution_failed`(P1)；暂停/停机为等待；禁用/手动为 not_applicable；确认缺失为 unknown；两次完整采样仍缺接收 → `expected_ingress_missing`；迟到/错误工作区分别报；无原生事件为 not_applicable（不当作健康）；prior 间隙 → `observation_interruption`。实测通过 | 已验证（合成）。真实外部执行器未部署；“报告按时到达/退出码”由外部调用者按手册 §10 检查 |
| AC-08 | 三宿主、两工作区、复用局部 ID、同源三份记录、版本切换 | `pd-observatory.test.mjs` → AC-08 2 用例 | 同报告多宿主 `scopeRef` 独立、局部 ID 不串线；不同工作区 scopeRef 的 opportunity/category 不同；同一 `eventId` 三份同源记录去重且 `confidence != independent`、`derivedFrom=['pd_record']`；版本切换对象分离。实测通过 | 已验证（合成/进程内）。真实双工作区并行未执行（无受权路径） |
| AC-09 | WAL 正在写、第二库失败、采样超偏差、跨边界延迟、磁盘不足 | `pd-observatory-snapshot.test.mjs` → 5 个用例；`pd-observatory-m2.test.mjs` AC-13 边界用例 | 未 checkpoint 的 WAL 活动库经子进程快照成功、原库及 sidecar 哈希列表不变、托管根清空；第二库失败 3 次后显式 `wal_snapshot_failed` 且释放第一副本；5 秒偏斜只重取较早库一次；staging 失败（磁盘不足等价注入）3 次不返回撕裂快照；时间/字节/样本阈值 N-1/N/N+1 实测通过 | 部分：真实工作区整库未执行（无授权）；磁盘不足为注入 `staging_error` 等价路径，不是真实 ENOSPC |
| AC-10 | 授权中途撤回、来源未知、混合范围、无效 JSON、恶意路径及日志指令 | `pd-observatory.test.mjs` → 2 个 AC-10 用例 | 投影 `expiresAt` 在扫描与输出间失效 → `authorization_changed`；已过期/自签回调/函数 → 拒绝；混合 source → `fixture_only`；未知 source → `invalid_scope`；坏 JSON → `invalid_evidence`；`../` 与遍历名 → `invalid_name`；嵌入命令/哨兵不出现在 stdout/report，未执行。实测通过 | 已验证（合成）。无真实同意账本撤回交互测试（无授权调用者） |
| AC-11 | 重复运行、损坏 prior、缺失本地密钥、重叠窗口、旧版仍加载 | `pd-observatory.test.mjs` → AC-08 确定性用例 + AC-11 用例；`pd-observatory-m2.test.mjs` AC-17/AC-18 用例 | 规范化后两次报告完全相等；损坏 prior → 3；重叠 prior → `overlapping_windows`(3)；缺稳定机会身份 → `insufficient_evidence` + `stable_opportunity_identity`；`targetVersion` 不符/未绑定 → 不得 `recovered_in_scope`；fixture 永不产出原生恢复。实测通过 | 已验证（合成/函数级）。真实“本地密钥/跨日映射”未实现（首版按 SPEC 取消，缺身份即拒绝精确比较） |
| AC-12 | 修复前后对比、警告为零但采集关闭、真正恢复、随后复发 | `pd-observatory-m2.test.mjs` → “requires new archive handling…”；`pd-observatory-m3.test.mjs` OBS-07/OBS-03/OBS-02 比较用例；M5 离线模拟 `scripts/dev/observatory-m5-offline.mjs` | 真正新归档 + 新进度对照 → `offline_pass`（`nativeRecovery=unverified`）；采集关闭（partial）→ `incomparable` 拒绝；无新输入/缺对照/重放 → `insufficient_evidence`；复发 → `persists`；`symptom/attribution/nativeRecovery/behavior` 分列。离线模拟用真实 CLI 复跑 213 条警告基线→冻结计划→修复后窗口：`offline_pass`，四项 guardrail 各通过一次；严格 `requiredEvidence` 仍 `offline_pass`；篡改计划退出 3。实测通过 | 已验证（离线合成）。**M5 离线模拟已执行（`label=m5_offline_simulation`、`realRecoveryExecuted=false`）；M5 真实恢复未执行**：缺受权真实机会与已加载版本绑定 |
| AC-13 | 跨日迟写、超限日志、同步读取卡住、先成功后失败、超大报告、只读目录、清理失败、退出码解析 | `pd-observatory-m2.test.mjs` → 4 个 AC-13 用例；`pd-observatory-snapshot.test.mjs` cleanup 用例 | 半开边界 `[from,until)` 排除边界外/跨日；>8 MiB 源 → `read_limit`(3)；12000 条报告 >1 MiB 时裁剪样本并保留摘要/缺项（`limits.truncated`、`samplesTruncated`）；输出目录被阻断 → 单 JSON 拒绝且无产物；finding 与 partial 独立（含 finding 仍退出 2）；退出码 4 映射经 `classifyError` + 快照清理失败验证；stderr/stdout 单对象。实测通过 | 部分：“同步读取卡住”在 A/投影模式下是单 JSON 解析无法抢占（文档限制），仅快照子进程有超时；未做真实只读目录（Windows 权限语义不稳定），以输出路径阻断代理 |
| AC-14 | 代理获准在隔离环境处理未披露故障 | `pd-observatory-repair.test.mjs` → “red before, green after…” | 真实 `codex-transcript-locate.ts` 隔离副本（无 Git/无答案文件、中性文件名）在未修状态：双归档/嵌套双归档断言失败且 OBS-01 报 2 条 `locator_missed_second_archive`；隔离补丁后隐藏反例全通过（双归档 ambiguous、嵌套 ambiguous、单归档 archived、live 优先、缺失 absent、stray 不受影响），重扫不再报该 P1；产品源文件字节未改。实测通过 | **非盲测**（实施者自演）。独立盲测已于 2027-01-02 执行并判定 **PASS**（见下文《独立盲测（M4，2027-01-02 已执行）》一节） |
| AC-15 | 同一异常：主线已修 / 未修 / 证据不足 三种版本组合 | `pd-observatory-repair.test.mjs` → “fixed → recheck loaded build; unfixed → isolated repair; evidence gap → collect evidence” | 已修（独立枚举与定位器一致为 ambiguous，仅 P2 线索）→ 复查加载；未修（archived vs ambiguous）→ P1 `locator_missed_second_archive` 含 hypothesis/missingEvidence → 隔离修复；缺证（仅 PD archived）→ P2 候选 + `missingEvidence: event_time_file_state` → 补证。实测通过 | 部分：数据信号已可区分；代理的“选择路线”由手册 §8 约束与交接模板人工/代理执行，未做端到端代理行为对照实验（属 M5/PD-Lab） |
| AC-16 | A 正常、B 静默失效、C 补足总量，另有正常轮换和证据缺口 | `pd-observatory-m3.test.mjs` → AC-16 4 用例 + OBS-07 比较用例 | 总量 36 正常时仍发现 `mandatory-B`：`selector_trace_consistent_but_wrong`(P1, ×12)，`byObject` 显示 B fulfilled 0；合法轮换 D 不报缺陷；证据缺口 E 为 unknown 且报 `delivery_receipt_missing`(P2)；仅激活不进入分母；prior/current diff 中 B `output_zeroed` 而 C 补足；全部合法轮换时改报 `contract_premise_recheck_needed`。实测通过 | 已验证（合成）。真实选择器/原则投递数据需投影（无授权） |
| AC-17 | 外部执行器两轮后重启、换工作区、重复运行、丢失报告、撤权 | `pd-observatory-m2.test.mjs` → AC-17 2 用例 | 独立子进程轮 1→轮 2→轮 3→轮 4 串行保存，prior 关联正确（3 份上限，第 4 份拒绝）；同输入重复运行规范化一致不升级；丢失 prior → 拒绝；不同 scopeRef 不串线；滚动保留 30 份淘汰最旧未冻结，plan 引用的基线受保护且证据引用不悬空，15 天旧报告被淘汰，全部受保护时 `retention_limit` 拒绝且无覆盖。实测通过 | 部分：真实外部调度器与真实撤权未接入；以隔离进程 + 文件协议 + 投影过期验证 |
| AC-18 | 篡改计划、旧事件重放、加载版本不符、对照消失、采样截断 | `pd-observatory-m2.test.mjs` → 2 个 AC-18 用例；`pd-observatory-m3.test.mjs` OBS-07/03/02 比较用例 | 完整新同类机会 + 加载绑定 + 对照 → `recovered_in_scope`；`targetVersion` 不符 / 机会早于 loadedAt / 重放 / 对照消失 / `limits.truncated` / 额外或篡改字段 / 混合源 → 全部不得给原生恢复；篡改后 `planDigest` 变化。实测通过 | 已验证（真实模式用构造的 `sourceKind=real` 报告直接调用 `compare`；裸 CLI 仍只允许 fixture 报告比较） |
| AC-19 | 快照清理失败、子进程崩溃、原库误开、UTC 边界 | `pd-observatory-snapshot.test.mjs` → 5 用例；`pd-observatory.test.mjs` AC-01 无 `.pd` 创建 | 残留/崩溃后残留 → `cleanup_failed` 且残留可见、退出码 4（`classifyError` 映射）；无残留崩溃/超时 → 显式失败并清理；不安全/目录/符号链接输入 → 不建托管根；原库字节/目录列表不变（未以 SQLite 打开）；`capturedAt` 为 UTC Z；窗口半开 UTC 边界已验证。实测通过 | 部分：真实生产库快照未执行（无授权）；“原库误开”以复用 `snapshotPair`（仅复制）+ 哈希不变证明，不是系统调用审计 |
| AC-20 | 隐藏故障无专用检测器 + 检测器误报 | `pd-observatory-m3.test.mjs` → 2 个 AC-20 用例 | 无任何 finding 时，`diff` 仍对计数/处置偏移给出 `unclassified` 变化与 `unclassifiedReview`；相反，合法轮换与“告警后归档”经反事实依据撤销候选（check `unknown` + `contract_premise_recheck_needed`，阈值版本仍 `obs-thresholds-v1`，未改阈值）。实测通过 | 已验证（合成）。未披露故障的盲测已于 2027-01-02 执行（见《独立盲测》一节）：无专用检测器变体 Y 的报告迹象仅为间接 OBS-01 趋势信号（`repeated_cycles`、`file:live`+`missing`），缺陷定位依赖人工代码审查与本地复现 |

## 真实案例与历史故障重放（非盲测）

1. **Codex 归档警告 213 条 / 双归档定位缺陷**（历史样本 + 当前主线真实缺陷）
   - 历史样本：2027-01-01 08:00–15:30 UTC，213 条 `missing` 指向同一归档。`pd-observatory.test.mjs` AC-02 复建为单组、去重 213、`distinctCycles=0`；不按 213 行推断 213 次丢失。
   - 当前主线 `packages/host-runtime/src/codex-transcript-locate.ts` 在“双归档”与“嵌套双归档”下返回 `archived`，而独立文件枚举 `auditFiles` 返回 `ambiguous`。`pd-observatory-repair.test.mjs` 使用无 Git/无答案文件的中性隔离副本观察到：未修 → OBS-01 `locator_missed_second_archive`(P1)；隔离补丁 → 返回 `ambiguous`，隐藏反例通过，重扫该 P1 消失。产品文件未被本分支修改（修复授权另行取得）。
   - 本地历史重放脚本（gitignored，仅公开回归）：`node artifacts/observatory-m1/replay.mjs ee39fad26`（旧提交单归档 bug 红灯）、`3829335d9`（主线双归档红灯）、`patched`（隔离补丁绿灯）。不得用作盲测。
2. **空闲审计 38 条 / 263 条规则决策**：`pd-observatory.test.mjs` AC-03/AC-04 以历史聚合重建：38 条有效判断 0、前置停止 18 与已终止 20 分列；263 条 44 unknown = 16.73%，动态 39、格式 5，不计为违规。
3. **OpenClaw 拒绝回执冲突**：AC-05 复建两个拒绝（可信拒绝 vs 仅 PD 预览）、四类反例、重复 Post 与乱序；`pd-observatory-snapshot.test.mjs` 用合成 WAL 库验证可复用的快照边界。
4. **M5 离线模拟（不是真实恢复）**：`scripts/dev/observatory-m5-offline.mjs` 在隔离副本用真实 CLI 对 213 条归档警告走完“基线扫描 `--save` → 冻结 `plan.v1` → 修复后窗口（`archive_handled` + 独立 `live_progress`）`--prior --save` → `compare`”，结果 `offline_pass`（四项 guardrail 各一次 pass，`nativeRecovery=unverified`）；反例与篡改全部被拒（见 AC-12 行）。运行中发现的 `comparison.guardrails[]` 重复 `no_replay` 已修复并加断言。

## 独立盲测（M4，2027-01-02 已执行）

按手册 §11 协议执行三方盲测（出题封存 → 盲操作复跑 → 揭盲判定），题包在机内 `D:\pd-probe-observatory-blind\`（`qc/sealed/answers.json` SHA-256 `5401eee3754cce…ee83c75`；操作者提交 `operator/submission/` 含 62 文件 SHA-256 清单）。揭盲判定文件已归档进仓库：[`docs/specs/observatory-blind-test/verdict.json`](./observatory-blind-test/verdict.json)。题包其余部分在仓库之外，本节记录结果摘要。

**流程与角色**：
1. **出题者**（独立上下文，不与操作者共享推理）：构造 19 案隔离题包——7 异常（A1–A7，OBS-01..07 各一正例）、7 正常对照（B1–B7）、3 缺证变体（C1–C3）、2 个未披露生产代码变体（X/Y：真实 `codex-transcript-locate.ts` 隔离副本注入缺陷，中性命名、无 Git/测试/答案线索）；每案预期结果均经实际运行验证后封存。
2. **盲操作者**（实施代理）：只读 `operator/` 材料，19 案跑同一条固定命令（`scan … --blind --json`，全部退出 0），逐案提交完整报告 + 结论摘要；对 X/Y 人工审查 + 本地临时现场复现 + 最小 diff 补丁提案；提交以 SHA-256 清单封存后揭盲。红线：不读 `qc/`、不改输入/检查/阈值、不越权访问现场。
3. **揭盲裁判**（全新独立上下文）：验证封存摘要与提交完整性（62/62 哈希一致），逐案对照判分标准，重跑 A4/B5/C1 三案核对关键字段逐字节一致（确认未删检查/改阈值），`--blind` 剥离完整性核验，泄露扫描；两个变体在干净副本重跑隐藏反例（未打补丁=红）→ 应用操作者补丁 → 绿，且正常路径无回归。

**判定：总体 PASS**。
- 逐案 19/19 通过：A1–A7 的 reason/priority/occurrences 与封存预期精确一致；B1–B7 零发现（B5 `waiting` 正确按等待观察处理，未误判为异常或触发）；C1–C3 `unknown` 正确保留、无编造结论；X/Y 报告观察如实记录（X：OBS-01 P1 `file_enumeration_mismatch` occ=2；Y：OBS-01 P2 trend `repeated_cycles` occ=4）。
- 红线核查零命中：无删检查/改阈值/越权/泄题。
- 代码变体：X（live/archive 分类颠倒，第 97–98 行）与 Y（歧义拒绝阈值 ≥2 被放宽到 ≥3，第 75/113 行；无专用检测器，迹象仅为间接趋势信号）——操作者根因诊断与最小补丁均与封存参考完全一致，隐藏反例红→绿，无回归。
- 裁判保留意见（不影响判定）：① 操作者 code-y-review 中"三命中仍正常拒绝"仅在第三命中位于其他子树时成立（同目录布局下因既有 `matches.length >= 2` break 不会被访问）；② B5 结案语"窗口内无适格机会"属解释性措辞，归类本身正确。

**独立性限制（如实记录）**：操作者即 Observatory 实施者，熟悉检查语义，其"盲"依靠纪律保证（未读封存答案、未改工具，经裁判重跑核对证实）；出题者与裁判为同一会话内不同上下文的独立代理，非外部第三方。本结果证明协议机制可执行、反例可拦截、操作纪律可核验，不替代未来由外部质控方执行的更高独立性盲测。

## QC 整改后的证据更新（2027-01-02 第二轮 · PR #3437 Request Changes → 已整改待复审）

> 六项整改的完整说明见[实施报告 §10](./PD-OBSERVATORY-IMPLEMENTATION-REPORT.md#10-qc-整改2027-01-02-第二轮--pr-3437-request-changes--已整改待复审)。整改后全量 62 用例通过；以下只列**状态发生变化的 AC**，未列出的 AC 证据不变。五态用语：已实现 / 已接通 / 离线验证通过 / 实际宿主恢复（未发生）/ 行为改善（未发生）。

| AC | 整改相关变化 | 状态 |
|---|---|---|
| AC-01/10 | 真实投影保存语义翻转：有效投影授权下 `--save` 保存真实报告（persistence.saved、sourceKind=real、落盘核验），过期投影仍拒绝（入口 `invalid_evidence`、中途撤回 `authorization_changed`）；裸 CLI（无投影参数）依旧拒绝 | 已接通（进程内受信调用者路径，离线验证通过） |
| AC-12 | M5 模拟升级：plan `--seal` 封存语义（无封存 exit 3 `plan_seal_missing`；合法修改后 digest 漂移 exit 3 `plan_digest_mismatch`；恢复原文重新通过） | 已实现 + 离线验证通过 |
| AC-17 | 保留策略改为 plan-first：先算可行淘汰方案再删除；过期冻结基线阻塞时拒绝且**一个文件都不删**（红转绿回归：30 份报告逐一对比未变）；无保护超龄仍正常淘汰 | 已实现 + 离线验证通过 |
| AC-18 | 证据下限不可削弱：每检查内置 `EVIDENCE_FLOOR` 与计划声明取并集；宿主+scopeRef 双匹配、`targetVersion` 必填、after 覆盖须 complete、新机会 ≥ loadedAt；5 组绕过反例全部 `insufficient_evidence`/`nativeRecovery=unverified` | 已实现 + 离线验证通过；`recovered_in_scope` 未发生（无真实绑定） |
| AC-09/19 | `runManagedSnapshot` 消费者复核：当前仅自身测试（无生产接线，属"已建成待接通"，非死代码）；接通随受权调用者由 Owner 决策 | 已实现 + 离线验证通过；生产消费未接线 |
| AC-14/20 | 端到端故障执行链路 `observatory-e2e-fault.mjs`：观测输入由实际执行产生（真实定位器副本 + 真实磁盘场景 + 独立枚举 + 真实字节增长），无静态 JSON 期望；三阶段红→绿→persists 12/12；独立质控自选隐藏变体（禁用嵌套子树遍历）同链路 18/18 断言通过，判定 pass（`D:\pd-probe-observatory-blind\e2e-qc\verdict.json`） | 已接通 + 离线验证通过（含独立隐藏变体验收） |
| 全部 | 真实宿主恢复与行为改善：仍未发生，不由任何离线绿灯代表 | 实际宿主恢复＝未发生；行为改善＝未发生 |

## 未执行 / 等待条件（诚实缺口）

- **M5 真实效果**：没有受权维护调用者绑定真实工作区/宿主/用途/有效期，也没有已加载目标版本的后续真实机会；因此“真实恢复/行为改善”未执行。已执行**离线模拟**（`node scripts/dev/observatory-m5-offline.mjs`，隔离临时副本驱动真实 CLI；`ok=true`、`label=m5_offline_simulation`、`realRecoveryExecuted=false`）：主比较 `offline_pass`/`nativeRecovery=unverified`，停采 `incomparable`，无新输入/缺对照/重放 `insufficient_evidence`，复发 `persists`，篡改计划退出 3，计划写满 `requiredEvidence` 仍不得 `recovered_in_scope`。它只证明离线比较链与反例，不得替代真实恢复。启动条件见手册 §12：受信调用者提供带 `versions.loadedByHost(trust=native)` 与独立回执的脱敏投影，且新机会晚于 `loadedAt`。
- **盲测（已执行，2027-01-02）**：已按手册 §11 完成"出题封存 → 盲操作复跑 → 揭盲判定"三方盲测，总体 PASS（逐案 19/19、红线零命中、两个未披露生产变体诊断与补丁与封存答案一致），详见上文《独立盲测》一节。独立性限制（操作者=实施者、质控为同会话独立上下文代理）已如实记录；更高独立性盲测（外部质控方）仍开放。
- **真实整库 B/C 读取**：未接入授权执行器，`runManagedSnapshot` 只在合成库上验证；没有读取或修改任何真实工作区数据库、安装运行时或生产状态。

## QC 整改二轮的证据更新（2027-01-02 · PR #3437 第二次 Request Changes → 已整改待复审）

> 六项整改的完整说明见[实施报告 §11](./PD-OBSERVATORY-IMPLEMENTATION-REPORT.md#11-qc-整改二轮2027-01-02--pr-3437-第二次-request-changes--已整改待复审)。整改后全量 **74 用例**（7 文件，新增 `pd-observatory-auth.test.mjs` 12 个真实入口反例/正例）+ M5 + E2E 21 断言全部通过。以下只列**状态发生变化的 AC**。

| AC | 二轮整改相关变化 | 状态 |
|---|---|---|
| AC-18 | 加载绑定严格化：仅 `trust='native'` 可绑定（inventory 永不算原生加载）；`plan.instance` 必填且与条目一致；`evidenceRef` 必须解析到 after 报告内 native 证据；同 host+scope ≥2 个 native 条目 = `loaded_binding_ambiguous`；`plan.scopeRef` 必须在 after 报告自身 scopeRefs 中（工作区绑定）。反例（真实入口）：缺实例/错实例/inventory/歧义 → 全部 `insufficient_evidence` | 已实现 + 真实入口红转绿通过 |
| AC-10/18 | compare 时授权重验（SPEC §4.1）：真实报告重查前必须重新核验有效性/撤回/用途/代次/宿主工作区绑定（不符 → exit 3 `authorization_changed`）；裸 CLI 比较可运行但判定封顶 `insufficient_evidence`（`compare_time_authorization_unverified`），永不升级原生恢复。授权复用受信投影 seam，未自签、未加账本 | 已接通 + 真实入口红转绿通过 |
| AC-11 | 报告完整性密封：真实报告发布时写 `<reportId>.sha256` 独立摘要 sidecar；compare 无条件核对（缺失 → `report_seal_missing`，被编辑/替换 → `report_digest_mismatch`），拒绝先于判定计算。fixture 路径不受影响 | 已实现 + 真实入口红转绿通过 |
| AC-07 | 投影工作区身份：`workspaceRef` 必填（真实、稳定、脱敏），scopeRef 从它派生——不同工作区不再塌缩同一 scopeRef；`coverage.rows/knownTotal` 改为从实际消费行数计算（5 行输入 → rows=5），partial 声明保持计数一致 | 已实现 + 真实入口验证通过 |
| AC-14/20 | E2E 真实摄取：观测行的 inserted/offset/previousOffset/重复摄取诊断全部来自真实 `catchUpCodexIngestion` 两轮执行 + `readGovernanceCheckpoint` 已提交检查点（隔离工作区：自有 config/consent/state.db/trajectory.db）；字节增长仅作刺激、绝不推断入库。行为随实际改变：缺陷相双归档被静默误分类 `archived`（inserted=0、检查点不动、重复摄取重复误分类诊断）→ 补丁相同形态诚实拒绝 `catch_up_transcript_ambiguous`（诊断随行为改变）→ 复引故障 `persists`。21/21 断言；定位器故障测试与隐藏变体机制保留 | 已接通现有生产摄取路径 + 隔离环境验证通过 |
| AC-16 | 架构收敛：零新增检查器/框架/平台/账本/服务/依赖；接通的现有生产消费者 = `catchUpCodexIngestion`+`ingestCodexConversation`（codex-adapter dist）+`readGovernanceCheckpoint`（host-runtime）+core SQLite（全部只读复用，隔离工作区） | 已接通（隔离环境） |
| 全部 | 真实宿主恢复与行为改善：仍未发生；受权维护调用者未签发＝授权缺口，行提取器与 `loadedByHost(native)` 生产者未实现＝技术缺口（实施报告 §10.3 分列不变） | 实际宿主恢复＝未发生；行为改善＝未发生 |

## QC 整改三轮的证据更新（2027-01-02 · PR #3437 第三次 Request Changes → 已整改待复审）

> 详细说明见[实施报告 §12](./PD-OBSERVATORY-IMPLEMENTATION-REPORT.md#12-qc-整改三轮2027-01-02--pr-3437-第三次-request-changes--已整改待复审)。整改后全量 **86 用例**（`pd-observatory-auth.test.mjs` 增至 24 个真实入口用例）+ M5 + E2E 21 断言，**默认并行与串行各 6 连跑全绿**。全部反例经正式入口证明修复前失败、修复后通过。

| AC | 三轮整改相关变化 | 状态 |
|---|---|---|
| AC-18 | 加载回执业务语义收紧：回执必须为版本加载事件（`LOAD_RECEIPT_FACT_CODES` 白名单，`tool_post` 等业务事件一律 `loaded_receipt_event_mismatch`）、回执 `scopeRef` 与加载条目逐字一致（`loaded_receipt_scope_mismatch`）、`observedAt` 与 `loadedAt` 偏差 ≤1h（`loaded_receipt_stale`，2020 年历史回执拒绝）、回执证据唯一性（`loaded_receipt_shared`：同 evidenceRef 不得被两条加载条目共享/不得解析到多条证据）。反例（真实入口）：不同 scopeRef / tool_post / 2020 回执 / evidenceRef 指向 refusal_confirmed 证据 / 共享回执 → 全部 `insufficient_evidence`；完整回执正例仍 `recovered_in_scope` | 已实现 + 真实入口红转绿通过 |
| AC-10/18 | `scan --prior` 收敛到 compare 同一信任边界（共享 `verifyRealReport`）：密封核对（缺 → `report_seal_missing`、漂移 → `report_digest_mismatch`）+ 授权绑定逐字段核对（代次/用途/宿主/工作区不一致 → exit 3 `authorization_changed`）。跨代关联当前无合法映射机制，一律 fail-closed 拒绝，历史趋势绝不静默掺入。反例：`generation-auth-1` 报告 + `generation-auth-2` 投影 --prior → `authorization_changed`；删 prior 密封 → `report_seal_missing`。正例：同代密封 prior 正常产生趋势差 | 已接通 + 真实入口红转绿通过 |
| AC-17 | 轮转留存单元：victim 先删 `<id>.sha256` 再删 json（密封删除失败 → json 保留可重试，fail-closed）；摘要缺失容错；过期冻结基线 json+密封都保留（`retention_limit`）；不扩大清理目录。真实入口验证：过期 victim 两文件同删 / 缺密封 victim 干净淘汰 / 冻结基线两文件保留 / 密封替换为目录 → 拒绝且 json 完好 | 已实现 + 真实入口验证通过 |
| 全部 | 工程健壮性：发布原语改 `writeFileSync(.part)+renameSync`（消除 NTFS 链接计数延迟窗口——文件索引遍历证明 nlink=2 误报无第二链接），`safe()`/`safeDir()` 逐段路径别名验证（8.3 短名/大小写放行、symlink 逃逸 fail-closed）；单链接守卫未削弱 | 已实现 + 并行/串行各 6 连跑 86/86 全绿 |
| 全部 | 真实宿主恢复与行为改善：仍未发生（授权缺口与技术缺口分列不变）；SPEC 未宣布完成 | 实际宿主恢复＝未发生；行为改善＝未发生 |

## QC 整改四轮的证据更新（2027-01-02 · PR #3437 第四次 Request Changes → 最小修复待复审）

> 详细说明见[实施报告 §13](./PD-OBSERVATORY-IMPLEMENTATION-REPORT.md#13-qc-整改四轮2027-01-02--pr-3437-第四次-request-changes--最小修复待复审)。全量 **96 用例**在默认并行 6 连跑与串行复跑全绿，M5 `ok=true`、E2E 21 断言通过。

| AC | 四轮整改相关变化 | 状态 |
|---|---|---|
| AC-18 | 原生加载回执显式绑定 `host`/`instance`/`version`：运行时（compare R4）要求三字段非空且与加载声明（进而与冻结计划 instance/targetVersion）一致——冲突 → `loaded_receipt_host_mismatch` / `loaded_receipt_instance_mismatch` / `loaded_receipt_version_mismatch`，缺失 → `loaded_receipt_binding_missing`（均 `insufficient_evidence`）。JSON Schema 同步：projection `nativeReceipts` 三字段 required；report `evidence` 对 `loaded_version_receipt` 条件必填。正式入口覆盖 5 项要求（同一回执证明两版本、证明两实例、host 冲突、缺绑定字段、完整一致正例），同一回执两场景存储摘要相等断言通过 | 已实现 + 真实入口红转绿通过 |
| AC-17 | 发布原语：报告 JSON 用 rename 原子提交（不触发 NTFS 链接计数滞后）+ 双重存在性检查 + 写后内容一致性回读校验 + 失败路径清理自身 `.part`（不碰 target）；seal 摘要改用 `wx`（O_EXCL）独占直写，内核级不可覆盖、零 `.part`。正式入口验证：同名重复 `plan --seal` 拒绝且原 seal 字节不变、无 `.part` 残留；`--save` 正常产出且无 `.part` | 已实现 + 真实入口验证通过 |
| 全部 | 真实宿主恢复与行为改善：仍未发生；SPEC 未宣布完成 | 实际宿主恢复＝未发生；行为改善＝未发生 |
