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
| M4 代理实修 | 交付工具、手册、冻结版本、AC 证据与隔离复演 | 两个未披露生产变体与正式盲测由独立质控方执行；实施者的隔离修复复演（真实定位器、无 Git、隐藏反例、红转绿）作为工程证据，**不宣称盲测通过** |
| M5 真实效果 | 离线模拟已执行；真实恢复停在等待受权真实机会 | 比较协议已分列症状/修复归因/原生恢复/行为。`scripts/dev/observatory-m5-offline.mjs` 以真实 CLI（隔离副本 + `.tmp`/`artifacts` 协议）复跑 213 条归档警告基线 → 冻结计划 → 修复后新归档+独立进度对照 → `offline_pass`，并逐项验证停采/无新输入/缺对照/重放/复发/篡改计划与“强制要求真实证据仍不得升级为 `recovered_in_scope`”。这只是离线合成；真实恢复仍必须绑定 `versions.loadedByHost(trust=native)`、`loadedAt` 后的新同类机会与独立回执，未用离线绿灯替代 |

机械验收：6 个测试文件、58 个用例全部通过（含此前 10 个 M1 用例意图与真实 `forward-evidence` 写入路径核对）。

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
Tests       58 passed (58)
```

分文件：core 22、m2 16、m3 10、snapshot 5、schema 3、repair 2。所有 CLI 用例经真实 Node 参数解析/扫描/保存/比较入口与单对象 stdout 解析；无测试通过放宽断言或改阈值获得。core 含一次真实 `@principles/core/runtime/forward-evidence` 写入路径核对（内存库，不触生产数据）。

## 7. 复杂度变化与预算

- 新增零运行时依赖（仅复用现有 `better-sqlite3`、既有 `stageWalSnapshot/snapshotPair` 与测试已有 `ajv`）；零常驻服务、零新表、零网络/模型调用、零产品开关。
- 新增 4 个开发模块（CLI 入口、检查引擎、快照封装、schema 文档）与 6 个测试文件 + 手册/报告/证据文档；产品包无新增导出/依赖/持久状态，移除脚本即完全撤下。
- 单源上限 8 MiB、单报告 ≤1 MiB、50,000 行、窗口 ≤168h、prior ≤3、保留 30 份/14 天、快照副本上限 512 MiB 均在代码与测试中体现；报告超限先删代表明细（`limits.truncated/samplesTruncated`），仍超限结构化 `output_limit`。

## 8. 剩余风险与未完成项（诚实清单）

1. **M5 真实恢复/行为改善未执行**：没有受权维护调用者与已加载目标版本后的新事实机会；`recovered_in_scope` 只在构造的 `real` 报告绑定测试中验证，未对真实现场宣称恢复。已执行**离线模拟**（`node scripts/dev/observatory-m5-offline.mjs`，见 §5）：它只证明离线比较链与各反例成立，输出恒定 `offline_pass / nativeRecovery=unverified`，不得引作真实恢复。等待条件见手册 §12。
2. **正式盲测未执行**：两个未披露生产变体、独立代理隔离实修与干净副本复跑由独立质控方完成；实施者的 AC-14 复演为非盲测，仅证明工具能承载真实红转绿循环。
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
