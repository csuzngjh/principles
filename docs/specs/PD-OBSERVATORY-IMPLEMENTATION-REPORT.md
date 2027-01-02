# PD Observatory v0.2 · 实施报告（M0–M5 可执行范围）

> 工作目录：`D:\Code\_worktrees\principles\adhoc-20270101-pd-observatory-spec-b1bdb2`（分支 `ai/adhoc-20270101-pd-observatory-spec-b1bdb2`，基线 `3829335d9`）。
> 依据：[SPEC v0.2](./SPEC-PD-OBSERVATORY-001-v0.2.md)、[交接](./PD-OBSERVATORY-HANDOFF.md)、[M0-M1 来源矩阵](./SPEC-PD-OBSERVATORY-001-v0.2-M0-M1.md)。
> 手册：[代理操作手册](../process/PD-OBSERVATORY-AGENT-HANDBOOK.md)。逐项验收：[AC-01..20 证据](./PD-OBSERVATORY-AC-EVIDENCE.md)。
> 未提交、未推送、未合并、未发布、未安装；未修改产品源码、安装运行时、真实工作区数据库或既有 `.tmp`/`artifacts` 历史材料。

## 1. 结果概览

| 阶段 | 状态 | 说明 |
|---|---|---|
| M0 来源审计 | 已补齐说明与同源标注 | 三宿主六项来源表保留；新增“同源/独立”验证说明与反例引用；B/C 真实来源在无可验证维护调用者时明确关闭 |
| M1 最小闭环 | 已补强 | 同步手册/入口为 `main(argv, projection)`；OBS-01/04 精确身份、四反例、策略去重、独立文件枚举、冻结计划/防重放/篡改白名单/覆盖下降/真实比较边界全部有测试 |
| M2 持续维护 | 已完成可执行部分 | 新增 OBS-02/05/06；`--prior`（≤3、非重叠、可比）、跨进程连续运行/重启、滚动保留（30 份/14 天）、冻结基线与待验证计划保护、容量拒绝、托管 WAL 快照模块（清理失败/崩溃/超时/残留） |
| M3 未知问题 | 已完成可执行部分 | 新增 OBS-03/07；通用差异 `diff`（对象并集、消失/产出归零/新异常处置/缺失率上升/未分类）、固定总量下局部失效、选择器自述一致但选错、独立契约/反事实/正常对照/前提复审 |
| M4 代理实修 | 交付工具、手册、冻结版本、AC 证据与隔离复演；正式盲测已执行并通过 | 盲测已于 2027-01-02 由独立质控三方执行（出题封存 → 盲操作复跑 → 揭盲判定）：19/19 案通过、红线零命中、两个未披露生产变体诊断与补丁与封存答案一致；独立性限制（操作者=实施者、质控为同会话独立上下文代理）如实记录，外部第三方质控仍开放 |
| M5 真实效果 | 离线模拟已执行；真实恢复停在等待受权真实机会 | 比较协议已分列症状/修复归因/原生恢复/行为。`scripts/dev/observatory-m5-offline.mjs` 以真实 CLI（隔离副本 + `.tmp`/`artifacts` 协议）复跑 213 条归档警告基线 → 冻结计划 → 修复后新归档+独立进度对照 → `offline_pass`，并逐项验证停采/无新输入/缺对照/重放/复发/篡改计划与“强制要求真实证据仍不得升级为 `recovered_in_scope`”。这只是离线合成；真实恢复仍必须绑定 `versions.loadedByHost(trust=native)`、`loadedAt` 后的新同类机会与独立回执，未用离线绿灯替代 |

机械验收：6 个测试文件、62 个用例全部通过（含此前 10 个 M1 用例意图与真实 `forward-evidence` 写入路径核对；整改新增 4 个回归用例见 §10）。

整改（2027-01-02 第二轮，PR #3437 独立质控评审结论 Request Changes）全部落实，见 §10。

## 2. 对现有 M0/M1 实现的审计与修复

1. **手册与入口不一致（陈旧约束）**：旧手册写 `main(argv, authorize)` 与直接读取现场；实现实际为 `main(argv, projection)`。已改写 M0-M1 手册为当前契约：`projection` 仅接受内存脱敏投影（非回调、非授权），不可保存、不可升级为原生恢复，扫描前/输出前各核验一次 `expiresAt`。
2. **报告契约缺口**：原报告缺少 `observerVersion/thresholdsVersion/scope/versions/coverage[]/checks[]/cases/samples/objects/limits/nextActions/summary/diff/changes`，finding 缺 `groupRef/kind/confidence/firstSeen/lastSeen/distinctSessions/denominator/factCodes` 等。已按 §6.2 完整实现并交付严格 JSON Schema；旧测试重写为验证新契约。
3. **OBS-04 反例与去重**：补齐“同一 Post 多次投影只算一次（`eventId`/事实键）”“跨回合同 call ID 不合并”“工具返回 blocked 文本不信任”“普通 allow 失败不报”“shadow/turnEnd/非获胜排除”“可信拒绝与真实执行越界优先级”；`refused` 无独立原生基础时不会升级为 `independent`。
4. **独立枚举挑战定位器**：`auditFiles` 独立遍历 Codex sessions（不跟随符号链接、5000 项上限、精确 UUID 文件名），与产品定位器结果比对；当独立枚举为 `ambiguous` 而定位器返回 `archived` 时产生 `locator_missed_second_archive`(P1)。真实主线 `codex-transcript-locate.ts` 双归档/嵌套双归档缺陷由此在隔离副本被复现。
5. **计划冻结与防重放**：`plan.v1` 字段白名单（未知字段/篡改拒绝）、`beforeDigest` 绑定基线、`planDigest` 由调用者冻结、`opportunity` 跨报告防重放、`requiredEvidence`/`targetVersion`/`loadedAt` 绑定、`limits.truncated` 拒绝比较、`coverage` 下降即 `incomparable`。
6. **覆盖与真实比较边界**：`coverage[]` 每来源/宿主独立状态与 `readBytes/rows/knownTotal/truncated`；真实/投影报告固定 `partial` 并只能得 `offline_pass`/`insufficient_evidence`，裸 CLI 拒绝真实报告比较；真实模式需受信调用者通过 `compare(before, after, plan)` 绑定（测试已覆盖成功与全部反例）。
7. **持久化/保留**：保存改为“同一份脱敏 JSON”（发布前写入 `persistence` 并落盘，返回与磁盘字节一致，避免 `beforeDigest` 不一致）；滚动淘汰只选未冻结报告，plan 引用的基线/显式 prior/`frozen:true` 受保护，证据引用不悬空。
8. **比较输出重复 guardrail（M5 离线模拟发现）**：`no_replay` 在目标检查前预记一次、又在计划 guardrail 循环中再记一次，导致 `comparison.guardrails[]` 出现两条同名项。已改为同名 guardrail 原地覆盖（后者为准），并在 AC-12 比较用例断言 guardrail 名称唯一；M5 离线模拟按“四项各通过一次”校验。

## 3. 变更清单

新增/修改（均在本次工作树，未提交）：

- `scripts/dev/observatory-checks.mjs`（重写扩展）：OBS-01..07、`computeDiff`、`compare`、`normalizeReport`、阈值/版本常量（`observerVersion=0.2.0`、`CHECK_REVISION=1`、`THRESHOLDS_VERSION=obs-thresholds-v1`）。
- `scripts/dev/pd-observatory.mjs`（重写扩展）：多宿主/多检查扫描、`--prior/--checks/--window/--blind/--save/--json`、fixture/投影/托管输入校验、保留与保护、原子发布、报告裁剪、Markdown 摘要、错误分类 `classifyError`、单对象 stdout、退出码裁决。
- `scripts/dev/observatory-snapshot.mjs`（新增）：受管临时根 + 短生命周期子进程 + `snapshotPair/stageWalSnapshot` 复用；残留/崩溃/超时/清理失败显式化。
- `scripts/dev/observatory-m5-offline.mjs`（新增）：M5 离线模拟器，在隔离临时副本中用真实 CLI 走完“213 条归档警告基线 → 冻结计划 → 修复后新归档+独立进度对照 → compare”，并验证停采/无新输入/缺对照/重放/复发/篡改计划/强制真实证据不得升级为原生恢复；输出 `label=m5_offline_simulation`、`realRecoveryExecuted=false`。
- `scripts/dev/observatory-schemas/*.json`（新增 5 份）：report / comparison / plan / scope / projection v1 严格 schema。
- `docs/specs/observatory-fixtures/`（新增 5 份）：可复跑示例 scope/fixture/report/plan/next fixture。
- `scripts/__tests__/pd-observatory.test.mjs`（重写）：AC-01..05、08、10、11、blind、确定性与核心契约。
- `scripts/__tests__/pd-observatory-m2.test.mjs`（新增）：OBS-02/06/05 行为、比较恢复/复发/采集关闭、阈值边界、AC-17 连续运行/保留、AC-18 真实绑定反例、AC-13 限制/退出码。
- `scripts/__tests__/pd-observatory-m3.test.mjs`（新增）：OBS-07、固定总量局部失效、OBS-03/OBS-02 比较保护项、通用差异/未分类、误报撤销。
- `scripts/__tests__/pd-observatory-snapshot.test.mjs`（新增）：AC-09/19 快照、WAL、偏斜、失败/崩溃/超时/残留/安全输入。
- `scripts/__tests__/pd-observatory-repair.test.mjs`（新增）：AC-14 隔离修复复演（真实定位器 + 独立枚举 + 隐藏反例）、AC-15 三路路由信号。
- `scripts/__tests__/pd-observatory-schema.test.mjs`（新增）：严格 schema 正反例与示例文件一致性。
- `docs/process/PD-OBSERVATORY-AGENT-HANDBOOK.md`（新增）：代理手册（命令/边界/检查目录/调查指令/分支/比较/持续维护/盲测质控/M5 等待条件）。
- `docs/specs/SPEC-PD-OBSERVATORY-001-v0.2-M0-M1.md`（更新）：同源标注 + M1 章节同步为当前接口与契约。
- `docs/specs/PD-OBSERVATORY-AC-EVIDENCE.md`（新增）：AC-01..20 逐项证据、真实案例与诚实缺口。
- `docs/specs/PD-OBSERVATORY-IMPLEMENTATION-REPORT.md`（本文件）。
- `package.json`：增加 `dev:observatory` 别名（无新增依赖）。

未修改：`packages/**` 产品源码、`~/.pd`、`~/.openclaw`、真实工作区、`artifacts/pd-observatory` 历史输出、`.tmp/observatory` 既有材料。

## 4. 五条第二轮评审补充约束的落实

| 约束 | 落实 | 反例证据（自动化） |
|---|---|---|
| M0/M1 AC-02/05/08：来源同源性 + 独立挑战生产判断 | 证据记录 `derivedFrom/trust/confidence`；同源三份记录去重不升级；独立文件枚举与产品定位器对拍；OBS-04 用独立 `refused/started` 才升 `independent` | `pd-observatory.test.mjs` AC-08（同源三份 + 局部 ID/版本）；AC-05（重复 Post、四反例、乱序）；`pd-observatory-repair.test.mjs`（双归档/嵌套双归档定位器漏报 → P1） |
| M1 起 AC-12/14：症状/归因/行为/原生恢复分列；分母、覆盖、新机会、反向对照 | `compare` 输出分列字段；fixture 只能 `offline_pass`；真实需 `requiredEvidence` 绑定；`coverage` 下降不可比；重放/截断/对照缺失拒绝 | `pd-observatory-m2.test.mjs` AC-12（静默停采不通过、对照缺失、重放、复发）、AC-18；`pd-observatory-m3.test.mjs` OBS-03/OBS-02 比较（错分类/丢决策/无效控制/重复扣预算被挡） |
| M2 AC-11/17/19：滚动保留；冻结基线/计划/证据保护；容量不足拒绝 | 30 份/14 天滚动；plan `beforeRef`、prior、`frozen:true` 保护；全保护时 `retention_limit` 拒绝；基线文件与证据引用可复查；托管快照清理失败显式 | `pd-observatory-m2.test.mjs` AC-17 retention 用例（基线保护 + 证据引用 + 年龄淘汰 + 容量拒绝 + 无覆盖）；AC-09/19 snapshot 用例（残留/崩溃/超时/清理失败） |
| M3 AC-16/20：固定总量下的持续无产出/局部失效/自述一致却选错；独立契约/反事实/对照 | OBS-07 四类划分与独立契约；`selector_trace_consistent_but_wrong`；`diff` 对象并集与 `output_zeroed`；前提复审；未分类变化；OBS-02 无有效产出聚合 | `pd-observatory-m3.test.mjs`（B 0 而 A/C 总量 36 正常；合法轮换不报错；缺回执不算健康；`unclassified` 差异；反事实撤销而不改阈值） |
| M4 AC-14/盲测：隔离快照、去 Git/答案/泄题、先封存再揭盲、干净副本复跑 | 交付 `--blind`（剥离提示）、隔离修复复演（无 Git、中性文件名、隐藏反例）、手册 §11 盲测流程；明确禁止实施者自评盲测通过 | `pd-observatory-repair.test.mjs`；`--blind` 用例；正式盲测由独立质控按手册执行（未执行项在 AC 证据中显式标注） |

## 5. 真实案例 / 历史故障重放

- **Codex 213 条归档警告**（历史窗口 2027-01-01 08:00–15:30 UTC）：AC-02 合为 1 组、去重 213、`distinctCycles=0`；`live_progress` 作独立正常对照；`archive_handled` 正常归档不被当作缺陷。
- **真实主线双归档定位缺陷**：`packages/host-runtime/src/codex-transcript-locate.ts` 当前在双归档/嵌套双归档场景把 `archivedPath` 覆盖为最后一个归档并返回 `archived`，而独立枚举 `auditFiles` 返回 `ambiguous`。隔离复演中未修状态：OBS-01 报 2 条 `locator_missed_second_archive`(P1)；隔离补丁后隐藏反例（双归档 ambiguous、嵌套 ambiguous、单归档 archived、live 优先、缺失 absent、stray 不受影响）全通过且重扫 P1 消失。产品源码未被本分支修改（需单独修复授权）。
- **历史重放脚本**（gitignored，仅公开回归）：`ee39fad26` 红灯（单归档历史 bug）、`3829335d9` 红灯（双归档）、`patched` 绿灯。
- **M5 离线模拟**（`node scripts/dev/observatory-m5-offline.mjs`，隔离临时副本 + 真实 CLI）：以 213 条归档警告为基线（W1 2027-01-01 08:00–15:30Z，`state=finding`，`possible_archive_misclassification`），按协议冻结 `plan.v1`（`beforeDigest`/`planDigest` 绑定），修复后窗口（W2 15:30–23:00Z，新增 `archive_handled` + 独立 `live_progress` 对照）比较得 `offline_pass`（`symptom=offline_only / attribution=offline_only / behavior=not_evaluated / nativeRecovery=unverified`，四项 guardrail 各通过一次）。反例全部按预期被挡：采集关闭（partial）`incomparable`（`coverage_drop:fixture:codex:complete->partial`）；零警告且无新输入 `insufficient_evidence`（缺新归档机会/新进度对照/control_preserved）；仅归档无进度对照 `insufficient_evidence`；旧机会重放 `insufficient_evidence`（`fresh_opportunities_after_loaded_version`）；后续窗口复发 `persists`（`observed_again`）；篡改计划（多字段）退出 3 `invalid_evidence`；计划写满 `requiredEvidence: loaded_at/eligible_input/native_receipt/control_observation` 仍只得 `offline_pass`，无法升级为 `recovered_in_scope`。脚本输出固定 `label=m5_offline_simulation`、`realRecoveryExecuted=false`，仅是离线链路与反例证据。
- **历史聚合样本**：38 条空闲审计（有效 0，前置停止 18 与已终止 20 分列）；263 条规则决策（44/263=16.73%，动态 39、格式 5，不判违规）；OpenClaw 拒绝冲突（可信拒绝 vs 仅预览，四反例）。

## 6. 测试结果

命令与结果（本机 2027-01-02，Node v22.23.4，隔离临时目录）：

```text
npm run test:scripts:core -- pd-observatory.test.mjs pd-observatory-m2.test.mjs pd-observatory-m3.test.mjs pd-observatory-snapshot.test.mjs pd-observatory-schema.test.mjs pd-observatory-repair.test.mjs
Test Files  6 passed (6)
Tests       62 passed (62)
```

分文件：core 22、m2 20（含整改回归 4）、m3 10、snapshot 5、schema 3、repair 2。所有 CLI 用例经真实 Node 参数解析/扫描/保存/比较入口与单对象 stdout 解析；无测试通过放宽断言或改阈值获得。core 含一次真实 `@principles/core/runtime/forward-evidence` 写入路径核对（内存库，不触生产数据）。

## 7. 复杂度变化与预算

- 新增零运行时依赖（仅复用现有 `better-sqlite3`、既有 `stageWalSnapshot/snapshotPair` 与测试已有 `ajv`）；零常驻服务、零新表、零网络/模型调用、零产品开关。
- 新增 4 个开发模块（CLI 入口、检查引擎、快照封装、schema 文档）与 6 个测试文件 + 手册/报告/证据文档；产品包无新增导出/依赖/持久状态，移除脚本即完全撤下。
- 单源上限 8 MiB、单报告 ≤1 MiB、50,000 行、窗口 ≤168h、prior ≤3、保留 30 份/14 天、快照副本上限 512 MiB 均在代码与测试中体现；报告超限先删代表明细（`limits.truncated/samplesTruncated`），仍超限结构化 `output_limit`。

## 8. 剩余风险与未完成项（诚实清单）

1. **M5 真实恢复/行为改善未执行**：没有受权维护调用者与已加载目标版本后的新事实机会；`recovered_in_scope` 只在构造的 `real` 报告绑定测试中验证，未对真实现场宣称恢复。已执行**离线模拟**（`node scripts/dev/observatory-m5-offline.mjs`，见 §5）：它只证明离线比较链与各反例成立，输出恒定 `offline_pass / nativeRecovery=unverified`，不得引作真实恢复。等待条件见手册 §12。
2. **正式盲测已执行（2027-01-02）**：按手册 §11 三方协议完成，总体 PASS（19/19 案、红线零命中、变体诊断与补丁与封存答案一致），判定归档 `docs/specs/observatory-blind-test/verdict.json`；独立性限制如实记录（操作者=实施者、质控为同会话独立上下文代理）。**外部第三方质控的更高独立性盲测仍开放**。整改项 5 的端到端故障执行链路已由独立质控用其自选隐藏变体验收通过（见 §10）。
3. **B/C 真实读取关闭**：`runManagedSnapshot` 只在合成 WAL 库验证；真实授权执行器、安装清单/调度器/宿主原生读取未接入（避免在无授权情况下打开生产库或读原生原文）。
4. **AC-13 限制**：单 JSON 解析是同步的，无法在进程内抢占“卡住”读取（以 8 MiB/120s 边界与子进程超时缓解并在文档标注）；只读目录以“输出路径阻断 + 无产物”代理验证，未在 Windows 权限语义下直接验证。
5. **AC-09/19 磁盘不足与真实偏斜**：以注入 `staging_error`/假时钟 stage 验证 3 次重试与偏斜重取；真实 ENOSPC 与真实跨库 5 秒偏斜未制造。
6. **OBS-06 观察者未启动**：依赖外部调用者检查报告按时到达/退出码；工具仅在提供 prior 时以窗口间隙推断 `observation_interruption`，无 prior 的首次未启动无法自证。
7. **OBS-07 选择前盲区**：只有入选记录时显式标 `selectionBlindSpot` 与 `missingEvidence`，不推断选择器前因；需要上游快照/契约来源授权后才完整。
8. **真实外部调度器**：连续模式以独立子进程/文件协议模拟，未在生产调度器上登记任务（按 SPEC 不创建定时任务）。

## 9. 独立质控复现指令

在干净副本（或本工作树）执行：

```powershell
# 1) 仓库门禁（两遍 error:context）
node scripts/error-context.mjs --paths "scripts/dev/pd-observatory.mjs,scripts/dev/observatory-checks.mjs,scripts/dev/observatory-snapshot.mjs,scripts/__tests__/pd-observatory.test.mjs" --signals "observatory,snapshot,authorization,retention,comparison,report-schema"
git diff --check
node scripts/check-docs-structure.cjs

# 2) 全部机械验收（隔离临时目录，不写仓库状态；约 10s）
$env:npm_config_script_shell = "C:/Users/Administrator/.workbuddy/binaries/PortableGit/versions/1.3.0/usr/bin/bash.exe"
npm run test:scripts:core -- pd-observatory.test.mjs pd-observatory-m2.test.mjs pd-observatory-m3.test.mjs pd-observatory-snapshot.test.mjs pd-observatory-schema.test.mjs pd-observatory-repair.test.mjs

# 3) 手动复跑示例（把同目录两份示例复制到工作树 .tmp/observatory/）
node scripts/dev/pd-observatory.mjs scan --scope observatory-example-scope.json --from 2027-01-01T08:00:00Z --until 2027-01-01T15:30:00Z --json
# 预期：sourceKind=fixture、state=finding、findings[0].reason=possible_archive_misclassification、退出 0

# 4) 隔离修复复演（非盲测；真实 locator 副本 + 独立枚举 + 隐藏反例）
npm run test:scripts:core -- pd-observatory-repair.test.mjs

# 5) 独立盲测建议（质控方）
#    固定 observerVersion=0.2.0 / thresholdsVersion=obs-thresholds-v1 / 正常基线；
#    用 fixtures 构造 7 异常 + 7 正常 + 3 缺证；移除 Git 历史、答案文档、泄题文件名/测试名；
#    调查代理运行时加 --blind；先封存诊断与补丁再揭盲，在干净副本重跑隐藏反例；
#    任何改阈值/删检查/跳消费方的绿灯判失败。

# 6) M5 离线模拟（仅离线合成；真实恢复仍待受权机会）
node scripts/dev/observatory-m5-offline.mjs
# 预期：exit 0、ok=true、label=m5_offline_simulation、realRecoveryExecuted=false；
# 主比较 offline_pass（nativeRecovery=unverified）；采集关闭 incomparable；
# 无新输入/缺对照/重放 insufficient_evidence；复发 persists；篡改计划 exit 3；
# 计划要求 loaded_at/native_receipt/control_observation 仍只得 offline_pass
```

关键文件定位：入口 `scripts/dev/pd-observatory.mjs`；检查引擎 `scripts/dev/observatory-checks.mjs`；快照 `scripts/dev/observatory-snapshot.mjs`；schema `scripts/dev/observatory-schemas/`；示例 `docs/specs/observatory-fixtures/`；逐项证据 `docs/specs/PD-OBSERVATORY-AC-EVIDENCE.md`；手册 `docs/process/PD-OBSERVATORY-AGENT-HANDBOOK.md`。

## 10. QC 整改（2027-01-02 第二轮 · PR #3437 Request Changes → 已整改待复审）

六项整改全部在同一工作树、同一 PR 分支完成；未另开实现、未删检查、未改阈值、未降低隐私/证据门槛。状态用语严格区分五级：**已实现**（代码存在）／**已接通**（真实链路可跑）／**离线验证通过**（隔离合成/隔离副本验证）／**实际宿主恢复**（真实宿主内加载后新机会验证，未发生）／**行为改善**（PD-Lab D 级，未发生）。

### 10.1 保留策略淘汰错误（QC 已复现 → 修复 + 红转绿回归）

- **根因**：旧 `retentionAndPublish` 的 `overLimit()` 年龄条件只要存在任何超龄报告（包括受保护的冻结基线）就为真，循环把全部新鲜未保护报告逐个删光后仍抛 `retention_limit`——销毁有效证据却得到同样的拒绝。
- **修复**：改为 **plan-first 淘汰**——先计算完整 victim 集（超龄未保护 + 为满足容量预算的最旧未保护），验证淘汰后状态同时满足数量与年龄两限，**全部可行才执行删除**；存在过期冻结基线（永不可删）时立即拒绝（`retention_limit`，`nextAction=request_owner_decision_on_expired_frozen_baseline`，detail 列出阻塞报告名），一个文件都不删；候选不足时同样拒绝且不删任何文件。
- **回归**：`pd-observatory-m2.test.mjs` 新增 2 用例——过期冻结基线 + 满容量 → 拒绝且 30 份报告逐一对比未变（红转绿，红色行为由 QC 复现记录）；无保护超龄报告仍正常淘汰且容量保护不受影响。

### 10.2 真实恢复可信边界（compare 证据下限不可削弱）

- **根因**：真实模式全部绑定守卫被 `plan.requiredEvidence.includes(...)` 门控，计划声明为空（schema 允许 `[]`、引擎允许 undefined）时守卫全部旁路；宿主条目按 host OR scopeRef 宽松匹配；`plan.targetVersion` 缺失时版本核对整段跳过；`versionsOf` 还会把调用方提供的 `scopeRef` 丢弃，使作用域核对形同虚设。
- **修复**：每项检查内置**不可削弱证据下限**（`EVIDENCE_FLOOR`：OBS-01 = loaded_at/native_receipt/eligible_input/progress_sample/control_observation；OBS-02 另含 invalid_reject_control；其余 = loaded_at/native_receipt/eligible_input/control_observation），与计划声明取并集——计划只能加码不能减配。真实模式额外强制：宿主条目必须 **host 且 scopeRef 同时匹配**（否则 `loaded_host_scope_binding`）、`plan.targetVersion` 必填（否则 `loaded_target_version_binding`）、after 覆盖必须 complete（否则 `complete_after_coverage`）、新机会全部 ≥ loadedAt、版本与计划一致。`versionsOf` 透传 `scopeRef/instance`。
- **回归**：AC-18 新增 5 组负向断言（空 requiredEvidence + 无加载条目 / scopeRef 不符 / 双侧 partial 覆盖 / 计划删 targetVersion / loadedAt 晚于新机会），全部 `insufficient_evidence` 且 `nativeRecovery=unverified`。**状态：已实现 + 离线验证通过**；未发生任何 `recovered_in_scope`（无真实加载绑定）。

### 10.3 真实观测输入与持续比较链路（调查结论：技术缺口 + 授权缺口分开列）

- **已接通（本轮打通）**：受信调用者经 `main(argv, projection)`（进程内）以合法投影扫描并 `--save` 真实报告（AC-10 用例翻转验证：有效授权可保存、过期拒绝）；`loadProjection` 的 complete/independent 改为投影声明驱动（此前硬编码 partial，导致真实报告永远不可保存/比较）；裸 CLI compare 对**已保存**真实报告放开（授权门槛保持在保存时刻：投影过期绑定 + 封存计划 + compare 内证据下限三重闸）。
- **既有可复用能力（调查结果，优先连接不新造）**：① `observatory-snapshot.mjs` 的受管只读快照（临时根 + 短生命周期子进程 + 清理显式化）已建成并 5 用例验证，是真实工作区数据库的安全读取边界；② pd-console 已有对 `state.db`/`trajectory` 的只读读取层（`merged-read.ts`、各 ConsoleModel、`CodexGovernanceHealthModel`），行提取器应挂接到它而不是新开通道；③ `pd.observatory.projection.v1` + `versionsOf` 已支持 trusted-caller 投影的 `loadedByHost`（含 trust/scopeRef/instance）。
- **技术缺口（实现未存在）**：① 从快照/console 读取层到各检查 `rowsByCheck` 的确定性行提取器未实现（OBS-01 的"定位器执行 + auditFiles 独立枚举"模式已在 E2E harness 示范）；② `loadedByHost(trust=native)` 的生产者不存在——需要宿主侧真实加载事件与独立宿主回执接入；③ `complete/independent` 声明在生产中必须绑定真实读取证据，不能是调用者口头声明（E2E harness 中为演示性声明，compare 的证据下限保证它单独不产生原生恢复）。
- **授权缺口（非技术，等 Owner）**：无受权维护调用者——绑定工作区/宿主/用途/代次/失效时间与复核入口的授权须由 console/Owner 签发，不可自签；真实工作区数据库在本分支全程未读取。**状态：扫描/保存/比较链路已接通（离线验证通过）；实际宿主恢复未发生。**

### 10.4 冻结计划防篡改（独立摘要核对）

- **根因**：`planDigest` 只在比较结果里回显，从未与最初冻结摘要核对；一个**语法有效**的被改计划（如放宽 `minNew`、减少 guardrails）会以新 digest 顺利进入验收。
- **修复**：新增 `plan --seal <name>` 子命令——外部任务冻结计划时把 `digest(plan)` 写入独立 sidecar（`<plan>.sha256`，与计划文件分离）；CLI compare 无条件要求 sidecar 存在（缺 → exit 3 `plan_seal_missing`）且 `digest(plan)` 与封存值一致（漂移 → exit 3 `plan_digest_mismatch`）；恢复原始字节后重新可比较，证明封存绑定的是内容而非文件身份。
- **回归**：m2 新增封存三段负向用例；M5 离线模拟新增 (a) 无封存拒绝 (b) 合法修改后 digest 漂移拒绝 (c) 恢复原文重新通过。**状态：已实现 + 离线验证通过。**

### 10.5 端到端未知故障盲测（执行产生观测输入）

- 交付 `scripts/dev/observatory-e2e-fault.mjs`：观测输入由**实际执行故障代码**产生——真实生产定位器复制为隔离副本、经 Node 真实模块加载器对真实磁盘场景执行、独立枚举 `auditFiles` 直读磁盘、进度对照来自定位器自身 stat 的真实字节增长（probe runner 真实 append 32 字节）。无任何"事先构造的静态 JSON 期望"。
- 全链：执行故障副本 → 采集 → 受信投影 `scan --save`（真实报告）→ `plan --seal` 封存 → 应用补丁 → **重新执行** → 重新采集 → `compare`（真实报告 + 封存计划）→ 故障复引（全新场景）→ 重新执行采集 → `persists`。12/12 断言：基线 2×P1 → 修复后 0 发现 → 复发 `persists/observed_again`；修复相 `insufficient_evidence` 且 `missingEvidence` 含 `loaded_host_scope_binding` 等 4 项——报告随实际行为改变，且证据下限把无绑定链路拦在原生恢复之下。
- **独立质控验收（pass）**：质控确认链路无作弊捷径（两点如实记录：行内 `reason:'missing'` 是既有事件记录而非本次执行产物；complete/independent 为受信调用者声明、由证据下限兜底）；质控自选隐藏变体（禁用嵌套子树遍历 → 嵌套归档误报 missing）以同一链路跑通三阶段，18/18 断言通过；判定文件 `D:\pd-probe-observatory-blind\e2e-qc\verdict.json`。**状态：链路已接通 + 离线验证通过（含独立隐藏变体验收）；实际宿主恢复/行为改善未发生。**

### 10.6 过度设计与能力复用复核

- `auditFiles`（独立文件枚举）：消费者 = `pd-observatory-repair.test.mjs`、E2E harness、及作为未来行提取器的指定实现；生产扫描路径的独立枚举事实目前由投影提供——消费接线属 §10.3 技术缺口①，**保留**（删掉会掏空 OBS-01 独立挑战能力）。
- `runManagedSnapshot`/`snapshotPair`：**当前唯一消费者是其自身测试**（AC-09/19 证据），无生产接线；属"已建成待接通"，非死代码——删除会抹掉已验证验收且 §10.3 明确它是真实读取边界的既定路径。已在文档标注"无生产消费者"，接通与否随受权调用者一并由 Owner 决策。
- 本轮整改**未新增**通用平台、授权账本、后台服务、常驻进程或运行时依赖：封存是文件 sidecar，证据下限是引擎内常量，attestation 是投影可选字段。检查引擎净增约 40 行（下限表 + 绑定核对），无新抽象层。

### 10.7 整改后复现指令（增量）

```powershell
# 保留策略红转绿 + 封存负向 + 证据下限（m2 内 4 个新用例）
npm run test:scripts:core -- pd-observatory-m2.test.mjs
# 全量 62 用例
npm run test:scripts:core -- pd-observatory.test.mjs pd-observatory-m2.test.mjs pd-observatory-m3.test.mjs pd-observatory-snapshot.test.mjs pd-observatory-schema.test.mjs pd-observatory-repair.test.mjs
# M5 离线模拟（含 plan --seal 封存语义：无封存拒绝 / digest 漂移拒绝 / 恢复通过）
node scripts/dev/observatory-m5-offline.mjs
# 端到端故障执行链路（执行产生观测输入；含独立质控隐藏变体验收记录）
node scripts/dev/observatory-e2e-fault.mjs
```

## 11. QC 整改二轮（2027-01-02 · PR #3437 第二次 Request Changes → 已整改待复审）

本轮六项全部在同一分支同一套实现内完成，反例与正例均经**真实入口**（`main(argv, projection)` / 裸 CLI spawn + `scan --save` → `plan --seal` → `compare`）证明，未新增检查器、通用框架、授权账本或后台服务。

### 11.1 P1 实际加载绑定（native + instance + evidenceRef + 歧义）

- **质控复现**：`loadedByHost` 条目 `trust=inventory`、无 `instance`、无 `evidenceRef`，仅版本/host/scopeRef 匹配即返回 `recovered_in_scope`。
- **修复**（`observatory-checks.mjs` compare 真实模式段重写）：
  - 仅 `trust === 'native'` 的条目可作绑定（安装库存 `inventory` 永远不算原生加载）；
  - 绑定候选必须 host+scopeRef 双匹配，且 `plan.scopeRef` 必须出现在 after 报告自身的 `scope.scopeRefs` 中（工作区绑定）；
  - `plan.instance` 必填（`plan_instance_binding`），加载条目必须有 `instance`（`loaded_instance_binding`）且与计划一致（`loaded_instance_mismatch`）；
  - `evidenceRef` 必须解析到**同一 after 报告内** `trust='native'` 的证据条目（`loaded_native_evidence_receipt`）；
  - 同一 host+scopeRef 出现 ≥2 个 native 条目 → `loaded_binding_ambiguous`，绝不静默猜测。
- **反例（全部真实入口，`pd-observatory-auth.test.mjs`）**：缺实例 / 错实例 / inventory / 加载歧义 → 全部 `insufficient_evidence` + `nativeRecovery=unverified`；完整绑定（native + instance + evidenceRef + native receipt + 授权重验通过）经同一入口返回 `recovered_in_scope`——证明门不是"一律拒绝"。**状态：已实现 + 真实入口红转绿通过。**

### 11.2 P1 授权过期后禁止真实恢复验收（SPEC §4.1）

- **质控复现**：短期投影完成 `scan --save` 后投影过期，裸 CLI `compare` 仍返回 `recovered_in_scope`。
- **修复**：
  - `scan --save` 时把报告绑定到授权记录 `report.authorization = { ref, purpose, generation, host, workspaceRef, expiresAt }`（ref 为 workspace+purpose+generation+scope 的摘要，同一授权代次的两次扫描共享同一 ref；租约到期时间仅作出处记录）；
  - `compare` 对真实报告**重新核验**（SPEC §4.1）：授权有效性（expiresAt > now）、撤回状态（`revoked !== true`）、用途、代次、宿主与工作区绑定（与报告记录的 authorization 逐字段相等）——任何不符 → exit 3 `authorization_changed`；
  - 无投影（裸 CLI）→ 比较仍可运行，但 compare() 以不可削弱门把真实报告的判定封顶在 `insufficient_evidence`（`compare_time_authorization_unverified`），**永不升级为原生恢复**；
  - 授权通道复用既有受信投影 seam（同一 schema、同一校验路径），未自签授权、未新增授权账本。
- **反例（真实入口）**：过期投影 → `authorization_changed`；撤销 → `authorization_changed`；用途/代次/工作区不符 → `authorization_changed`；裸 CLI → `insufficient_evidence`（exit 2）。**状态：已实现 + 真实入口红转绿通过；受权维护调用者接入前，普通 CLI 无法产生原生恢复判定。**

### 11.3 P1 修复后报告完整性（受信采集绑定摘要）

- **质控复现**：保持冻结计划与摘要不变，仅修改 after 报告内的版本字段，判定从 `insufficient_evidence` 变为 `recovered_in_scope`。
- **修复**：受信采集任务（`scan --save` 真实路径）发布报告时同目录写入独立完整性 sidecar `<reportId>.sha256`（digest 与 plan --seal 同机制复用）；`compare` 对真实报告无条件核对——sidecar 缺失 → exit 3 `report_seal_missing`，文件与封存摘要不符（被编辑/替换）→ exit 3 `report_digest_mismatch`。拒绝发生在任何判定计算之前。fixture 报告无需密封，离线排演路径不受影响。
- **反例（真实入口）**：篡改 after 报告版本字段 → `report_digest_mismatch`；删除 sidecar → `report_seal_missing`；未篡改原件经同一入口正常通过。未新增签名平台或数据库。**状态：已实现 + 真实入口红转绿通过。**

### 11.4 投影工作区身份与覆盖计数

- **工作区身份**：投影新增必填 `workspaceRef`（受信调用者提供的真实、稳定、脱敏的工作区绑定摘要）。报告 scopeRef 现在从 `workspaceRef` 派生——不同工作区不再塌缩到同一 scopeRef；报告 `scope.workspaceAlias` 直接携带该身份。
- **覆盖计数**：`coverage.rows` / `knownTotal` 改为从**实际消费的行数**计算（检查引擎真实接收的行），不再等于投影声明的总数；`status=complete` 仍为受信调用者声明且由证据下限兜底。
- **反例（真实入口）**：两个不同 `workspaceRef` 的投影 → 不同 scopeRef（报告级与检查级均不同）；5 行输入 → `coverage.rows=5 && knownTotal=5`，partial 声明下计数不变且 `partialCoverage=true`。**状态：已实现 + 真实入口验证通过。**

### 11.5 E2E 真实摄取（禁字节推算）

- **质控判定**：原 harness 以文件增长字节数推算 `inserted`、以文件长度代替检查点、硬编码 `replayDiagnostics=0`——禁止。
- **修复**（`observatory-e2e-fault.mjs` 重写摄取段）：
  - 隔离 PD 工作区（自有 `.pd/config.yaml`、consent 账本、`state.db`、`trajectory.db`——同运行时基线测试 helper 的产物形状）；
  - 经**真实 hook 写入路径** `ingestCodexConversation` 播种检查点，再归档/追加真实增长记录；
  - 经**真实生产写入路径** `catchUpCodexIngestion`（构建产物 dist 导入；补丁相经 resolve hook 把定位器模块重定向到修复副本）执行两轮重复摄取；
  - 观测行携带真实值：`inserted` = 摄取事务真实新增记录数、`offset/previousOffset` = 已提交检查点 byteOffset（`readGovernanceCheckpoint`）、重复摄取诊断 = 两轮真实 warning/degradation；
  - 字节增长仅作为场景刺激，绝不用于推断入库。
- **行为随实际改变（真实摄取证据）**：缺陷相——双归档 rollout 被静默误分类为 `archived`（inserted=0、检查点不动、重复摄取重复同一误分类诊断）；补丁相——同一形态被诚实拒绝为 `catch_up_transcript_ambiguous`（诊断随行为改变）；健康 live rollout 两相均真实插入记录、检查点提交到文件大小、第二轮零插入零新诊断（幂等）。21/21 断言。
- 定位器故障测试（probe 双归档）与隐藏变体机制（patchLocator + resolve hook）原样保留。**状态：已接通现有生产摄取路径 + 隔离环境验证通过；实际宿主恢复/行为改善未发生（无受权真实现场）。**

### 11.6 架构收敛确认

- 本轮**零新增**检查器、抽象层、平台、账本、服务或运行时依赖。授权绑定复用投影 seam（单一通道），密封复用 plan --seal 机制（文件 sidecar），证据下限是引擎内常量表。
- 接通的现有生产消费者：`catchUpCodexIngestion` + `ingestCodexConversation`（codex-adapter 构建产物）+ `readGovernanceCheckpoint`（host-runtime）+ `SqliteConnection`/`applyTrajectorySchemaBase`（core）——全部只读复用，隔离工作区运行。
- `runManagedSnapshot` 仍无生产消费者（保留并标注，随受权调用者由 Owner 决策）；`auditFiles` 消费者不变。
- 未获得实际授权的部分单独列为未完成项（见 §11.7 五态表）。

### 11.7 整改后五态与复现指令

| 交付物 | 状态 |
| --- | --- |
| 七项检查、比较协议、封存、密封、证据下限、授权重验、投影身份/计数 | 已实现 + 已接通 + 离线验证通过（真实入口 74 用例 + M5 + E2E 21 断言） |
| 真实摄取链路（catchUpCodexIngestion → 隔离 DB → 观测行） | 已接通现有生产路径 + 隔离环境验证通过 |
| 实际宿主恢复（recovered_in_scope 于真实现场） | **未发生**——需受权维护调用者签发授权 + `loadedAt` 后新真实机会 |
| 行为改善（Owner 可见的行为变化于真实日常开发） | **未发生**——不由任何离线绿灯代表 |

```powershell
npm run test:scripts:core -- pd-observatory.test.mjs pd-observatory-m2.test.mjs pd-observatory-m3.test.mjs pd-observatory-snapshot.test.mjs pd-observatory-schema.test.mjs pd-observatory-repair.test.mjs pd-observatory-auth.test.mjs
node scripts/dev/observatory-m5-offline.mjs
node scripts/dev/observatory-e2e-fault.mjs
```

## 12. QC 整改三轮（2027-01-02 · PR #3437 第三次 Request Changes → 已整改待复审）

> 本轮范围收敛：仅修评审点，零新增通用框架/服务/账本；全部反例经正式入口（进程内 `main(argv, projection)` 的 `scan --save` / `plan --seal` / `compare` 及裸 CLI spawn）证明修复前失败、修复后通过。整改后全量 **86 用例**（7 文件，`pd-observatory-auth.test.mjs` 增至 24 用例）+ M5（`ok=true`）+ 真实摄取 E2E（21 断言，exit 0）**并行与串行各六连跑/复跑全绿**。

### 12.1 加载回执业务语义收紧（P1）

- **原缺陷**：`compare()` 对 `loadedByHost.evidenceRef` 只校验"ref 解析到 after 报告内 native 证据"——不同 scopeRef 的回执、业务事件回执（`tool_post`）、多年前的历史回执、甚至把 `evidenceRef` 指向 `refusal_confirmed` 证据都能 `recovered_in_scope`。
- **收紧**（`observatory-checks.mjs` R3 段，新码均属 `insufficient_evidence`）：
  - **事件类型**：`LOAD_RECEIPT_FACT_CODES = {loaded_version_receipt}` 白名单常量——只有版本加载事件能证明"版本已加载"，工具调用/拒绝/门禁业务事件一律 `loaded_receipt_event_mismatch`；
  - **scopeRef**：回执 `scopeRef` 必须与加载条目 `scopeRef`（即 `plan.scopeRef`）逐字一致 → `loaded_receipt_scope_mismatch`；
  - **加载时间**：回执 `observedAt` 与 `loadedAt` 偏差 ≤ `LIMITS.loadedReceiptMaxSkewMs`（1h）→ 否则 `loaded_receipt_stale`（2020 年历史回拒之门外）；
  - **证据唯一性**：同一 `evidenceRef` 只能被恰好一个 `loadedByHost` 条目引用、只能解析到唯一证据条目 → `loaded_receipt_shared`；
  - 缺少适用的可信回执时保留 `loaded_native_evidence_receipt`。
- **反例（真实入口，修复前全部 `recovered_in_scope`，修复后全部 `insufficient_evidence`）**：不同 scopeRef 回执 / `factCode=tool_post` / `observedAt=2020` 回执 / 移除回执后 `evidenceRef` 指向 `refusal_confirmed` native 证据 / 一条回执被 native+inventory 两条加载条目共享；正例（回执 scopeRef=plan.scopeRef、factCode=loaded_version_receipt、observedAt=loadedAt）仍 `recovered_in_scope`——证明收紧不是一律拒绝。**状态：已实现 + 真实入口红转绿通过。**

### 12.2 scan --prior 收敛到 compare 的同一信任边界（P1）

- **原缺陷**：`loadPriors` 只做 schema/窗口/源类型检查——跨代授权的历史报告仍被消费产生趋势差异；删除 `.sha256` 后仍可读取。
- **修复**：抽出共享内部函数 `verifyRealReport(report, projection)`（完整性密封 + 授权绑定核对），**compare 与 scan --prior 都必须经过**：
  - 密封核对（缺 → `report_seal_missing`、漂移 → `report_digest_mismatch`）；
  - 授权核对：真实 prior 必须携带 `authorization`，且在当前投影存在时 `purpose/generation/host/workspaceRef` 逐字段一致 → 否则 `authorization_changed`（exit 3，不产出报告）；
  - **跨代关联**：当前不存在明确的合法跨代映射机制（不加新映射/账本），凡代次/用途/宿主/工作区不一致一律 fail-closed 拒绝——历史趋势绝不静默掺入。
- **反例（真实入口）**：`generation-auth-1` 保存的报告 + `generation-auth-2` 投影 `scan --prior` → `authorization_changed`；删除 prior 的 `.sha256` → `report_seal_missing`。正例：同代密封 prior 正常消费且产生趋势差（`diff` 存在）。**状态：已实现 + 真实入口红转绿通过。**

### 12.3 轮转把报告与摘要作为同一留存单元（P2）

- **修复**（`retentionAndPublish`）：淘汰 victim 时**先删 `<id>.sha256` 再删 json**——密封删除失败则 json 保持完整（fail-closed，可重试），报告永不以"无密封"状态存活；victim 密封已缺失则容错跳过；冻结基线（plan 引用 / frozen 声明）始终同时保留两文件。未扩大任何清理目录范围（不扫孤立密封，不碰 saved 之外）。
- **反例/验证（真实入口）**：过期 victim json+密封同删；摘要缺失 victim 仍被干净淘汰；过期冻结基线 → `retention_limit` 且 json+密封都保留；密封被替换为目录（模拟删除失败）→ 整体拒绝且 json 完好（一个留存单元，失败恢复）。**状态：已实现 + 真实入口验证通过。**

### 12.4 Windows 发布原语与 safe() 路径别名修复（工程健壮性，随本轮验证暴露）

- 并行验证暴露两类本机真问题并根治（不属评审点，但属交付质量）：
  - **发布原语**：`atomicPublish`/`atomicWriteSeal` 的 `link()+unlink()` dance 在并行同卷删除压力下留下 NTFS 链接计数延迟窗口（文件索引遍历证明仅一个名字却读出 `nlink=2`），导致 `safe()` 单链接守卫误报。改为 **`writeFileSync(.part) + renameSync`**——同一 MFT 记录换名，原子性不变、不触碰链接计数、目标先验存在性保留 no-clobber 语义。这同时消除了上一轮遗留的"并行偶发 unsafe_path"噪音根因。
  - **路径别名**：宿主 `TMP` 为 8.3 短名（`ADMINI~1`）时 `resolve` 与 `realpath` 字面不等。`safe()`/`safeDir()` 改用逐段别名验证 `isRealPathAlias`：每一段必须解析到 realpath 对应前缀且不穿过 symlink——大小写/短名别名放行，symlink 逃逸仍然 fail-closed。
- 修复后并行与串行各 6 连跑 86/86 全绿。**nlink 单链接守卫本身未被削弱**（真实多链接文件重试后仍拒绝）。

### 12.5 整改后五态（三轮）

| 交付物 | 状态 |
| --- | --- |
| 加载回执业务语义、scan --prior 信任边界、轮转留存单元 | 已实现 + 已接通 + 离线验证通过（真实入口 86 用例） |
| M5 离线模拟 / 真实摄取 E2E | 验证通过（M5 `ok=true`；E2E 21 断言 exit 0） |
| 实际宿主恢复（`recovered_in_scope` 于真实现场） | **未发生**——需受权维护调用者签发授权 + 真实加载事实 |
| 行为改善（Owner 可见行为变化） | **未发生**——不由任何离线绿灯代表；SPEC 未宣布完成 |

```powershell
npx vitest run scripts/__tests__/pd-observatory.test.mjs scripts/__tests__/pd-observatory-schema.test.mjs scripts/__tests__/pd-observatory-m2.test.mjs scripts/__tests__/pd-observatory-m3.test.mjs scripts/__tests__/pd-observatory-repair.test.mjs scripts/__tests__/pd-observatory-snapshot.test.mjs scripts/__tests__/pd-observatory-auth.test.mjs
npx vitest run --no-file-parallelism <同上 7 个文件>
node scripts/dev/observatory-m5-offline.mjs
node scripts/dev/observatory-e2e-fault.mjs
```

## 13. QC 整改四轮（2027-01-02 · PR #3437 第四次 Request Changes → 最小修复待复审）

> 本轮仅修评审的单个 P1 与顺手检查的发布临时文件清理，零新增账本/服务/框架/抽象；不扩大 SPEC 范围。全量 **96 用例**（7 文件，auth 套件 32 个真实入口用例）+ M5（`ok=true`）+ 真实摄取 E2E（21 断言）在**默认并行 6 连跑与串行复跑全绿**。

### 13.1 原生加载回执绑定 host / instance / version（P1）

- **原缺陷**：回执契约未绑定所证明的实例与版本——同一回执字节（SHA-256 相同）可同时支撑 `inst-a+v2` 与 `inst-b+v3` 的 `recovered_in_scope`；回执携带冲突的 `host`/`instance`/`version` 也不被拒。
- **运行时契约**（`observatory-checks.mjs` R4 分支，均在 R3 事件类型/scopeRef/时间校验通过后再核验）：
  - 回执必须携带非空 `host`、`instance`、`version` 三字段，缺一 → `loaded_receipt_binding_missing`（`insufficient_evidence`）；
  - `receipt.host === loadedByHost.host` → 否则 `loaded_receipt_host_mismatch`；
  - `receipt.instance === loadedByHost.instance`（而加载条目又与 `plan.instance` 一致）→ 否则 `loaded_receipt_instance_mismatch`；
  - `receipt.version === loadedByHost.version` 且等于 `plan.targetVersion`（计划目标版本与加载条目一致性已有 `loaded_target_version_mismatch`）→ 否则 `loaded_receipt_version_mismatch`。
  - 三者一致性传递链：冻结计划（instance/targetVersion/scopeRef）= 加载声明 = 原生加载回执。绝不从加载声明推断/填充回执字段。
- **运行时输入校验**（`loadProjection`）：`nativeReceipts` 中若携带 `host`/`instance`/`version` 必须是合法 token（否则该回执不进报告）；字段缺失允许进入回执集合但必然在 compare 触发 `loaded_receipt_binding_missing`（显式缺项可观测）。
- **JSON Schema 同步**：
  - `pd.observatory.projection.v1.json`：`nativeReceipts.items.required` 增加 `host`、`instance`、`version`（host 限定三宿主枚举，instance/version 为受控 token pattern）；
  - `pd.observatory.report.v1.json`：`evidence` 定义增加 `host`/`instance`/`version` 属性，并加条件约束 `if factCode === 'loaded_version_receipt' then required [host, instance, version]`——普通业务证据不受影响。
- **正式入口覆盖（5 项全测）**：①同一回执字节证明 `inst-a/v2`（正例通过）与 `inst-a/v3`（拒，`version_mismatch`）；②同一回执证明 `inst-a` 与 `inst-b`（拒，`instance_mismatch`），含 QC 精确复现（inst-a+v2 / inst-b+v3，两次存储回执摘要相等断言）；③回执 `host='codex'`（拒，`host_mismatch`）；④分别删除 `host`/`instance`/`version`（拒，`binding_missing`），另附 JSON Schema 层拒绝测试；⑤完整一致回执 → `recovered_in_scope`（`missingEvidence=[]`）。**状态：已实现 + 真实入口红转绿通过。**

### 13.2 发布原语：rename 失败清理 .part 且保持不可覆盖（顺手检查）

- 调查结果：Windows `renameSync`（MoveFileEx `MOVEFILE_REPLACE_EXISTING`）**存在覆盖已存在目标的风险**（违反封存不可覆盖），而 `link()+unlink()` 硬链接发布在 Defender 持句柄扫描 + 延迟删除下会产生长时间的 `nlink` 递减滞后（发布端等 5s 都未收敛），导致 `safe()` 单链接守卫误报。
- 最终最小实现（兼顾两者）：
  - **报告 JSON `atomicPublish`**：`writeFileSync(.part, 'wx')` → 双重 `!existsSync(target)` 检查 → `renameSync`（同一 MFT 记录改名，不触碰链接计数）→ **回读比对磁盘内容与写入体一致**（不一致抛 `cleanup_failed` 拒绝）→ 任何失败路径 `finally`/`catch` 清理**仅自身 `.part`**（绝不删 target）。目标为每次新 UUID 的受管名。
  - **摘要 `.sha256` `atomicWriteSeal`**：体积固定一行摘要，改用 `writeFileSync(target, body, { flag: 'wx' })` **独占直写（O_EXCL）**——内核级不可覆盖（重复封存同名直接失败，原 seal 原样保留），**不产生 `.part` 临时文件**、无第二链接，写入一次系统调用完成，即便极端并发半写也会被摘要比对 fail-closed 拒绝。
- 正式入口回归：同名计划重复 `plan --seal` 拒绝且原 seal 字节不变、目录无 `.part` 残留；真实报告 `--save` 发布后 json+sha256 存在且无 `.part`。并行 6 连跑 96/96 全绿，无链接计数误报。**状态：已实现 + 验证通过。**

### 13.3 整改后五态（四轮）

| 交付物 | 状态 |
| --- | --- |
| 回执 host/instance/version 绑定（运行时 + JSON Schema + 正式入口测试） | 已实现 + 已接通 + 离线验证通过（96 用例） |
| 发布原语不可覆盖与 `.part` 清理 | 已实现 + 验证通过 |
| M5 离线模拟 / 真实摄取 E2E | 验证通过（M5 `ok=true`；E2E exit 0） |
| 实际宿主恢复（`recovered_in_scope` 于真实现场） | **未发生**——需受权维护调用者签发授权 + 真实加载事实 |
| 行为改善（Owner 可见行为变化） | **未发生**——不由离线绿灯代表；SPEC 未宣布完成 |

> **M5 真实运行闭环实施记录（2027-01-02）**：缺口一（真实数据提取器与受信维护执行环境）、缺口二（三宿主原生加载证据采集）、本机三宿主全窗口真实巡检、orphan 诊断写放大真实修复闭环与持续维护统一入口（`live-scan`/`live-plan`/`live-compare`）见 [PD-OBSERVATORY-M5-REAL-RUN-REPORT.md](./PD-OBSERVATORY-M5-REAL-RUN-REPORT.md)。
