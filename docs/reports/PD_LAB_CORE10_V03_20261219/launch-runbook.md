# launch-runbook — SPEC-PD-LAB-CORE-10 v0.3 首批启动交接

> 适用对象：获本批启动授权后的执行者。本文件只含已验证的命令形状与必须复核的事实；敏感值（API key、真实路径、真实样本内容）一律经批准的环境引用/受控根供给，**禁止写入本文件或任何仓库文件**。
> 当前状态：OFFLINE_VERIFIED——所有命令在合成世界/禁网演练验证；真实部分 NOT_RUN（D2–D6 无授权记录）。

## 0. 启动前必须成立的条件（缺一即 BLOCKED，不自动重签）

1. 启动指令绑定：批次 id（batch-core10-r1）、冻结索引根摘要、允许范围、成本上限、失效时间、停止责任人（v0.3 §11.2/§12-1）。
2. D2–D6 决策文件齐备且未撤回（`scripts/dev/pd-lab/decision-revocations.json` entries 为空或不含 bound id）。
3. D2 批准的模型角色分离：生成器/裁判（异族同版本双席）/辅助，各自用途/端点/子限额。
4. config.executionProof 通过 `verifyExecutionProof`（每次 spawn 前自动重验）。
5. G1–G7 逐项复核（见 owner-card）。

## 1. 工作区与身份

```powershell
# Windows PowerShell，主检出只读；本批工作在任务 worktree
cd D:\Code\_worktrees\principles\adhoc-20261219-core10v03-wp0-reality-audit
git rev-parse HEAD                      # 必须等于冻结提交
git status --short                      # 必须干净
npm run dev:lease -- status             # 租约在位
npm run dev:worktree:ready              # L1-L3 READY
```

## 2. 已验证命令（离线验收层）

```powershell
npm run typecheck:pd-lab-tests
npm run test:scripts:lab                # 基线 2255 + 本批新增全绿
npm run test:scripts:core               # core 门（含发送门/账本/线程新测试）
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

```powershell
node experiment/prompt-v2/scripts/snapshot-and-discover.mjs --source-workspace "$Src" --out "$SnapRoot/<日期>"   # 受控快照
node scripts/dev/pd-lab/core10-table-policy.mjs --databases "state=<snap>/.pd/state.db,trajectory=<snap>/.state/trajectory.db" --consumer-map "$ConsumerMap" --out "$Out/table-policy"
npm run lab:probe -- ...   #（§2 同款，真实快照 + 真实 D6）
node scripts/dev/pd-lab/core10-funnel.mjs --admission-report ... --event-ledger "$EventLedger" --out "$Out/funnel"
node scripts/dev/pd-lab/core10-plan-slots.mjs --groups "$Groups" --repetitions 3 --picks "$Picks" --seed "$Seed" --comparison-id "$Cmp" --out "$Out/plan"
```

### 3.3 正式计划与执行（资格 EXPLORATORY_ONLY 后）

```powershell
# 两个配对配置（同一冻结研究）：pair1=A/D、pair2=B/C（臂构建 pinned display policy）
# 每组配对配置经 ab-dreamer-paired --upstream-checkpoint dreamer（§5.2）；A/A 用第三配置 A1/A2
npm run lab:run -- --config "$ConfigPair1" --run-id "$RunIdPair1" --parallel 1 --reps 1 --formation-depth 1
npm run lab:run -- --config "$ConfigPair2" --run-id "$RunIdPair2" --parallel 1 --reps 1 --formation-depth 1
npm run lab:metrics -- --config "$ConfigPair1" --run-id "$RunIdPair1"
npm run lab:blindpack -- --config "$ConfigPair1" --run-id "$RunIdPair1"
node scripts/dev/pd-lab/core10-plan-slots.mjs --reconcile --plan "$Plan" --records "$Records" --out "$Out/reconciliation"
npm run lab:card -- --plan "$Plan" --judgments "$Judgments" --arbitrations "$Arbitrations" --blindmap "$Blindmap" --source-groups "$Groups" --out-dir "$CardOut"
```

- runId 跨配置不复用；第一组是正式探索分母的一部分（不试跑丢弃）。
- 每臂 exposure 回执经 core10-display-exposure 内容级校验（真实 PromptBuilder 渲染行 + 注册表指纹）。
- **正式裁判**走 judge-protocol（jp-pd-lab@1）+ 发送门；`ab-eval`/`ab-diversity-eval` 对 CORE-10 已 fail-closed 拒绝。

### 3.4 发送门接线（真实模式，child 内）

- harness 侧已收口：executionProof + 每次 spawn 撤回重验。
- **child 内逐次预扣**：账本引擎已入 core（`@principles/core/runtime/request-budget`）+ 发送门工厂（`createResearchSendGateFetch`）+ L2/探针 fetch 线程已穿透。剩余接线 = pd-cli `runtime-adapter-resolver.ts` 在检测到受控研究配置节时构造 gate 并注入 `config.fetch`——该接线是**启动前必须完成的最后一步**，当前 NOT_RUN（无 D2 时无真实 child 发送可验证），启动委派包含它。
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
