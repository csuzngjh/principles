# launch-runbook — SPEC-PD-LAB-CORE-10 v0.3 首批启动交接

> 适用对象：获本批启动授权后的执行者。本文件只含已验证的命令形状与必须复核的事实；敏感值（API key、真实路径、真实样本内容）一律经批准的环境引用/受控根供给，**禁止写入本文件或任何仓库文件**。
> **BLOCKED**。本机限定调查已完成，当前合格组上限为 0。以下命令是条件模板，真实研究未运行，不可整段执行。D3/D6 调查权限不覆盖正式采集或生成。

## 0. 启动前必须成立的条件（缺一即 BLOCKED，不自动重签）

1. 启动指令绑定：批次 id（batch-core10-r1）、冻结索引根摘要、允许范围、成本上限、失效时间、停止责任人（v0.3 §11.2/§12-1）。
2. D2–D6 决策文件齐备且未撤回（`scripts/dev/pd-lab/decision-revocations.json` entries 为空或不含 bound id）。
3. D2 批准的模型角色分离：生成器/裁判（异族同版本双席）/辅助，各自用途/端点/子限额。
4. config.executionProof 通过 `verifyExecutionProof`（每次 spawn 前自动重验）。
5. G1–G7 逐项复核（见 owner-card）。

## 1. 工作区与身份

```powershell
# Windows PowerShell，主检出只读；本批工作在任务 worktree
Set-Location -LiteralPath $ApprovedWorktree
git rev-parse HEAD                      # 必须等于冻结提交
git status --short                      # 必须干净
npm run dev:lease -- status             # 租约在位
npm run dev:worktree:ready              # L1-L3 READY
```

## 2. 离线验证与受控输入检查

```powershell
npm run typecheck:pd-lab-tests
npm run test:scripts:lab
npm run test:scripts:core
npm test -w @principles/pd-cli -- research-send.test.ts runtime-adapter-resolver.test.ts
npm test -w @principles/core -- research-send-gate.test.ts

# 以下涉及受控输入，仅在对应批准及摘要核验后单步执行。
npm run lab:preflight -- --config "$Config"        # CORE-10 无发送演练（§8.1 层3）
npm run lab:calibrate -- --mode synthetic --calibration-set "$CalSet" --out "$Out"   # 校准演练
npm run lab:qualify -- --input "$QualificationInput" --out "$QualificationOut"       # 资格（只读）
npm run lab:probe -- --dataset "$Dataset" --snapshot "$Snapshot" --out "$ProbeOut" --expectations "$Expectations" --authorizations "$Authorizations" --cross-session-review "$CrossSessionReview" --study-purpose "$StudyPurpose" --d6-decision "$D6Decision"
```

## 3. 真实批次执行链（获授权后）

### 3.1 校准（先于 T6 资格，§6.1）

```powershell
# 真实模式：无授权文件时输出 BLOCKED（合法结论），exit 0
npm run lab:calibrate -- --mode real --calibration-set "$CalSet" --authorization "$CalAuth" `
  --budget-ledger "$Ledger" --revocation-registry "$RevRegistry" --out "$Out"
```

- 校准调用经 sendCalibrationRequest：role='calibration'、独立校准授权、共享账本 claimAttempt + settle、每次发送前撤回新鲜复读。
- 校准用量计入批准总上限，单独报告，不计入研究样本。
- 校准报告（pd-lab-judge-calibration.v1）→ 供 lab:qualify 的 judgeModelCalibration 输入。

### 3.2 数据支线（D3/D6 授权后）

#### 按事件自动冻结（默认关闭）

部署自身不会授权全库复制。限批准的独立 Lab 采集进程，在受控检出中构建 core、host-runtime、codex-adapter，核对运行宿主实际使用相同构建。不得改写已安装 runtime。先跑合成门 `npm run test:scripts:lab -- pd-lab-snapshot-hardening.test.ts`。真实启用前须核实外部审批原件、数据保留与销毁责任、磁盘配额和宿主钩子超时。该模式等待两库和 blob 备份完成，存在延迟，先验证最大库大小下能按时返回。

1. 配置现有正式 forward 授权，purpose 为 core10-forward-freeze。只使用 inspectForwardObservationAuthorization 返回的 generationDigest。Codex 还要求会话导入开启、同意有效、当前 rollout 路径通过验证，首条完整 session_meta 在 128 KiB 内，且 id、文件名和会话一致。未验证版本不补值。
2. 由 Owner 独立签发 D3 和 D6 采集决定。两份 JSON 均须含 kind=owner-decision、scope 分别为 d3/d6、不同 decisionId、approvalEvidence、approved=true、withdrawn=false、fullFidelity=true、effectiveAt、expiresAt、retainUntil，且不得出现 withdrawnAt 或 withdrawalRef。必须逐项绑定以下共同字段。禁止借用先前调查权限。采集决定不代替冻结数据集后的逐例用途决定。
3. 受控计划 JSON 共同字段包括 workspace（源工作区原生规范绝对路径）、generation（上述代次摘要）、host、purpose、out（全新私有且位于工作区外的规范目录）、limit（正整数，按完整备份次数预算）、revocations（本检出 scripts/dev/pd-lab/decision-revocations.json 绝对路径）。计划另含 d3、d6 两个对象，各登记 file 绝对路径及原始字节 sha256 小写十六进制值。计划摘要由独立复核者冻结，不能从待执行文件临时自签。
4. 仅在获批的钩子进程设置 PD_LAB_FREEZE_PLAN 为计划绝对路径、PD_LAB_FREEZE_SHA256 为已核摘要。在其 Node 启动参数中于原有钩子入口前添加 `--import <core10-forward-freeze.mjs 的绝对 file URL>`，保持原生 stdin 和宿主环境，不向全局 NODE_OPTIONS 写入。取消预加载或撤回授权即可停止。未加载时不复制。禁止无条件全局开启。
5. 每个新建且身份完整的机会提交后、工具裁决前独占一个 capture-N。version/snapshot 保存两库与 blob，receipt.json 原子发布。没有回执的槽隔离并计额，禁止删槽再用。INCOMPLETE 按 missing 查缺，PENDING_REVIEW 仅进入复核。对照 opportunityId、cutoff、manifestSha256 和决定引用，按下一节构建 frozenVersion。每个时点独立物化，禁止共享后来的全局快照。按批准期限清理，撤回时立即停止使用。失败告警 forward_freeze_failed 不改变工具裁决。
6. 后续 Pain、完成轨迹与 Owner 反馈作为单独结果证据关联，不回填进先前输入。仍需完整性、期望与来源组复核及实际三路准入。OpenClaw 仅接受原生事件与上下文的 runId、toolCallId、工具名一致且会话有效的调用。不可从参数或缓存补齐身份。
7. 默认仅在显式加载时限时等待 500 ms。可给采集进程设置 PD_LAB_FREEZE_TIMEOUT_MS（1 至 2000 毫秒）。以宿主最短剩余时限扣除常规钩子耗时和安全余量后选值，余量不足则不要加载。每个订阅最多一个进行中的备份。超时、并发争用或不一致导致采集失败，不排队重试，保留原有工具裁决。已占用的未完成目录仍计额，按保留规则隔离清理。该时限不覆盖宿主启动、Git 观察和工具策略执行。对照未加载基线测量实际库规模下的延迟和漏采率，不能以扩大时限替代复核。

#### 现场核查与同期版本

1. 仅在另行授权的前向观察窗口内，用已安装并验证的宿主版本核查第一条事件。核对授权代次、原生会话、轮次、调用 ID、七个环境字段及其 payload 摘要。确认缺失率，再决定是否继续观察。未授权、Git 状态不完整、模型身份不明或同一工具调用无法唯一匹配时，不计为合格组。
2. 快照必须取自已批准的源和全新受控目录。D3Ref 和 D6Ref 是有效决定的引用，命令行填写引用本身不构成授权。仅当双库监控窗口稳定、blob 完整且事件的独立截止时刻与 snapshot-manifest.json 内 capture.consistentAt 精确相等时，才可使用同期版本。严禁把事件截止时刻改为后来抓取的时间。没有同期版本时继续拒绝无法定时的表。
3. 对每张无出生列但在截止时已有完整冻结版本的表，先核对用途、会话可见性和次序。将获准的表名与实际 CREATE TABLE SQL 的 UTF-8 摘要登记。consumer-map 顶层与样本 timePoint 使用相同的 cutoff 和 frozenVersion。下面仅示字段形状。manifestSha256 取完整清单原始字节的 64 位十六进制摘要，schemaDigest 带 sha256 前缀。冻结数据集和裁决文件均需进入既有复核与摘要链。不得以手填标签替代真实快照。
```json
{"cutoff":"<exact UTC ISO instant>","frozenVersion":{"manifestSha256":"<64 hex>","d3":"<D3Ref>","d6":"<D6Ref>","tables":[{"db":"state","table":"<reviewed table>","schemaDigest":"sha256:<64 hex>"}]}}
```
4. 保留 consumerMap 与 requiredConsumerEntries。逐表报告中 REBUILD 须 Owner 核实，不得跳过排序或可见性证据。按独立来源组去重，少于 6 组则停在数据门。自动冻结尚未获真实授权或部署。

```powershell
node experiment/prompt-v2/scripts/snapshot-and-discover.mjs --source-workspace "$Src" --out "$SnapRoot" --d3-ref "$D3Ref" --d6-ref "$D6Ref"
if ($LASTEXITCODE) { throw "Snapshot refused" }
$Snapshot = Join-Path $SnapRoot "snapshot"
node scripts/dev/pd-lab/core10-table-policy.mjs --databases "state=$Snapshot/state.db,trajectory=$Snapshot/trajectory.db" --consumer-map "$ConsumerMap" --out "$Out/table-policy"
# Snapshot 取上步输出的 snapshot 子目录。按 §2 执行带 D6 的 probe，逐例核对三路 READY。
node scripts/dev/pd-lab/core10-funnel.mjs --admission-report "$AdmissionReport" --expectations "$Expectations" --authorizations "$Authorizations" --source-groups "$Groups" --table-policy "$Out/table-policy/table-policy.json" --event-ledger "$EventLedger" --out "$Out/funnel"
node scripts/dev/pd-lab/core10-plan-slots.mjs --groups "$Groups" --repetitions 3 --picks "$Picks" --seed "$Seed" --comparison-id "$Cmp" --out "$Out/plan"
```

### 3.3 正式计划与执行（EXPLORATORY_ONLY 且 exploratoryT6Allowed=true、全部门通过并获本批启动指令后）

```powershell
# 两个配对配置（同一冻结研究）：pair1=A/D、pair2=B/C（臂构建 pinned display policy）
# 每组配对配置经 ab-dreamer-paired --upstream-checkpoint dreamer（§5.2）；A/A 用第三配置 A1/A2
# 计划中的全部三次重复事件必须在各自 repeatRunPicks 中。下列三行按冻结顺序调度，逐次复核退出码、终态与预算。
node experiment/prompt-v2/scripts/ab/ab-dreamer-paired.mjs --config "$ConfigPair1" --run-id "$RunIdPair1" --upstream-checkpoint dreamer
node experiment/prompt-v2/scripts/ab/ab-dreamer-paired.mjs --config "$ConfigPair2" --run-id "$RunIdPair2" --upstream-checkpoint dreamer
npm run lab:run -- --config "$ConfigAA" --run-id "$RunIdAA" --parallel 1 --reps 3 --formation-depth 1
# 三路产物独立核对后再汇集计划槽对应记录。标准 grid 报告不能替代 paired 的固定前缀证据。
node scripts/dev/pd-lab/core10-plan-slots.mjs --reconcile --plan "$Plan" --records "$Records" --out "$Out/reconciliation"
npm run lab:card -- --plan "$Plan" --judgments "$Judgments" --arbitrations "$Arbitrations" --blindmap "$Blindmap" --source-groups "$Groups" --out-dir "$CardOut"
```

- runId 跨配置不复用；第一组是正式探索分母的一部分（不试跑丢弃）。
- 每臂 exposure 回执经 core10-display-exposure 内容级校验（真实 PromptBuilder 渲染行 + 注册表指纹）。
- **正式裁判**走 judge-protocol（jp-pd-lab@1）+ 发送门；`ab-eval`/`ab-diversity-eval` 对 CORE-10 已 fail-closed 拒绝。

### 3.4 发送门接线（真实模式，child 内）

- harness 侧已收口：executionProof + 每次 spawn 撤回重验。
- ab-lib 从 executionProof.budget.ledgerPath 连接已存在的共享账本。若指定 PD_LAB_REQUEST_BUDGET_FILE 必须同路径。单次 spawn 调用 recordStep，父进程不按 CLI 次数预扣。PD_LAB_GENERATION 由父进程覆盖写入，包含 proof、workspace、stepId，不要手工设置。
- pd-cli 的 runtime-adapter-resolver 在普通 pi-ai 和 L2 Dreamer 两路注入 createResearchSendGateFetch。批准生成范围必须使用明确 HTTPS baseUrl 的 OpenAI-compatible chat/completions 接口。其他协议不在本批验收范围。逐次检查决策字节、请求模型、撤回、时窗、端点、停止标记、预算和未决扣款。
- 生成用 D2 绑定 kind=owner-decision、scope=d2、approved=true、withdrawn=false、role=generation、purpose、batchId、decisionId、decidedAt、expiresAt、endpoint、ledgerPath、ledgerCreatedAt、costCapMicros、maxRequestMicros、roleCaps.generation 及 parameters.model 和 parameters.callBudget。要求使用独立的生成批准，不能复用校准票。revocationRegistry 和 d2Ref.file 必须是受控绝对路径。账本代次、决策引用、实际模型和密钥环境名须与冻结配置一致。
- 发送门只约束运输和计费。每个真实批次还必须独立复核 D3–D6、T6、权限来源、实际构建及撤回，并核验四臂固定构建和正式交接。不能把能启动子进程当作这些检查已通过。
- 三环境分离：合成（fixture 字节锁）/ 禁网演练（真实构建+确定性 in-process 传输+外层禁网）/ 真实（gate+账本+撤回新鲜）。

## 4. 预算与停止

- 预算表：`budget-template.md`（D2 批准后填数值）；账本引擎：attempt 级原子预扣 + role 子限额 + settle 证据 + 紧急停（`requestEmergencyStop`）。
- 紧急停止：budget `requestEmergencyStop({reason})` → 下一次发送零外发；不宣称撤回已外发数据。
- 撤回：`decision-revocations.json` 登记后，下一次 claimAttempt/verifyExecutionProof/probe 即拒（每次新鲜复读）。
- 崩溃/结果不明：保留预扣，先对账，不自动退款不盲重发（sendQualifiedRequest/sendCalibrationRequest/settleAttempt 契约）。

## 5. 恢复与事故

- 同键恢复：`assertRunIdentity` 五类漂移执行前拒绝；恢复校验集（注册/计划/输入/种子/构建/配置/角色/上游/账本代次/已付尝试）见 ab-lib executionIdentity。
- 污染/破盲/越界：隔离可关联分支、保全证据、停批、通知 Owner；冻结原分母；实质设计调整=新版本+新根+重新准入。
- 冻结复算：`core10-frozen-index` build/verify + 真实域 REAL_PENDING_EVIDENCE（真实证据到位前 NOT_RUN）。

## 6. 首批操作顺序（§12 映射）

1. 复核启动指令绑定四事实 + 刷新撤回/资格/构建/数据/端点/账本/计价/存储 → 冲突即 BLOCKED 退回。
2. 冻结顺序第一个计划单元（第一组属正式分母）；首请求前验证预扣与证据写入能力。
3. 连续执行获准部分，跨阶段复核权限；技术故障限同身份/已对账/预注册允许重试的未终结单元。
4. 冻结原始回执→盲评→评分→揭盲；报告独立组/A-A 波动/Y/Q/错误扩大/拒学/分阶段损失/未知/成本；探索结论与后续建议分开。
