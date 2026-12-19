# reality-audit.md — SPEC-PD-LAB-CORE-10 v0.3 WP0 现实核对

基线：`1c755bfb01d2f19a82826b28a7662be9784398e1`（= origin/main = #3150 发布提交；#3129 `e62275be0`、#3148 `477e5c891` 均已合入）。
执行 worktree：`D:\Code\_worktrees\principles\adhoc-20261219-core10v03-wp0-reality-audit`，分支 `ai/adhoc-20261219-core10v03-wp0-reality-audit`，HEAD = 基线，审计路径 diff 为空（无构建漂移）。
环境：Windows win32 10.0.26300 · Node v26.12.1 · npm 11.20.0 · `npm run typecheck:pd-lab-tests` 基线绿 · **`npm run test:scripts:lab` 基线全绿（81 文件 / 2255 通过 + 7 跳过 / 0 失败 / 801s，基线 1c755bfb01，2026-12-19 实测）**。
错误路由（plan mode，14 路径 9 信号）：EP-10 HIGH(18)、EP-03 HIGH(4)、EP-07 MEDIUM(2)。必查项已转入验证计划：缺失型评审结论须读实现层验证（EP-10/ERR-233）；fail-loud + 结构化 reason + nextAction（EP-03/rc-9）；状态行每个子句有独立 witness 字段并在不一致组合下测试（ERR-182）；血缘单一权威（EP-07/rc-6）。

状态图例：**已具备** = 现有生产路径可直接使用；**需接通** = 能力存在但信息流断开（Connection Before Creation）；**缺失** = 无现有能力，需新建；**待验证** = 声明存在但未实测。

## A. 模型调用边界（WP3 事实基础）

### A.1 PiAiRuntimeAdapter（packages/principles-core/src/runtime/adapter/pi-ai-runtime-adapter.ts）

| 项 | 状态 | 证据 |
|---|---|---|
| `config.fetch` 注入点 | **已具备（生产零接线）** | `PiAiRuntimeAdapterConfig.fetch?: FetchFunction` :248-257（注释：applied at EVERY completeSimple boundary, PRI-966 G2 P1-01）；消费 5 处全部 `this.config.fetch ?? getPiAiFetchForApi(model.api)`：healthCheck :777、tryToolCallPath :1623、tryJsonModePath :1712、repairLLMCall :1858（#3148 相邻轮已补）、completeWithRetry :1973 |
| completeSimple 调用面 | 已收敛 | 6 处：:771/:1633/:1731/:1844/:2001（+import :22）；全部经 config.fetch 可覆盖 |
| 请求预算（adapter 内部） | 已具备 | RunRequestBudget=3 :118 + REPAIR_REQUEST_RESERVE=1 :138；completeWithRetry :1981 `consumeRunRequest`；repair beforeSend :1830 |
| 三路径 fallback 链 | 已具备 | :1020-1046（tool-call → json-mode → repair） |

### A.2 传输层与工厂

| 项 | 状态 | 证据 |
|---|---|---|
| `getPiAiFetchForApi` | 已具备 | 定义于 pi-ai-http-transport.ts:120（非 pd-cli）；经 runtime/index.ts:397 re-export；非测试 caller 仅两 adapter 内 7 处 |
| transport seam 注册 | 已具备 | io-seam-registry.json `pi-ai-http-transport`（网络出站、无 fs/DB I/O） |
| CLI 模型工厂 | 需接通 | pd-cli/src/services/runtime-adapter-resolver.ts :317-330 默认 `new PiAiRuntimeAdapter({...})` **不传 fetch**；L2 分支 :291-315；其余 10+ 组装点（host-runtime internalization-consumer-cycle :404/:548/:955-984、correction-observer :66、idle-turn-auditor :136、signal-classifier :87、pd-cli pain-retry :622、run-rulehost :140、core pain-signal-runtime-factory :419/:959）均不传 fetch |
| **L2AgentLoopAdapter fetch 钩子** | **缺失** | l2-agent-loop-adapter.ts 无 `fetch` 字段（:71-106）；pdStreamSimple :287-289 与 L1 fallback :694-699 硬编码 `getPiAiFetchForApi`；L2 每 turn = 一次 wire 请求，adapter 的 S6 预算机制不覆盖 |
| **connection-probe 绕过** | **缺失（不受控出站）** | pi-ai-connection-probe.ts :286 `fetchImpl ?? globalThis.fetch`（model-list 探针）、:328-336 completeSimple 无 fetch/signal 预算；业务管线不经过，但 WP5 禁网演练观察面须包含它 |
| pi-ai SDK 自动重试 | 待验证 | completeWithRetry `maxRetries: transportMaxRetries` :1967 交给 pi-ai；物理 wire 尝试数在 PD 侧不可见（:110-113 设计注释）——预算须按"每次物理尝试独立预扣"处理，在 fetch 包装层计数 |

### A.3 WP3 结论（发送边界）

最小接通方案（保留生产默认行为；无研究配置时逐字节同现状）：
1. `L2AgentLoopAdapterConfig` 增加 `fetch?`，穿透 pdStreamSimple :288 与 L1 fallback :697 两处（runAgentLoop 第 6 参 :531 已接受注入 stream 函数）。
2. 研究侧预算/授权 fetch 包装器（lab 侧工厂）经 `config.fetch` 注入；child CLI 经研究配置节引用账本与授权快照（权限来自账本+授权记录内容，fail-closed，而非环境布尔）。
3. connection-probe 两条出站在禁网演练中纳入观察面；真实研究模式下 probe 须计入授权或禁用。
4. 每个 attemptId 独立预扣（fetch 包装层计数物理尝试），CLI 逻辑步与 HTTP 实发分层记账。

## B. E/L 展示策略注入点（WP2 事实基础）

现成开关：`core-display-policy.ts`（4 行，`CORE_DISPLAY = Object.freeze({early:true, late:true})`，注释明确"An isolated Lab arm changes only these two defaults in its pinned source revision"）+ 每 runner `coreGrounding` 构造参数（可覆盖）。

### B.1 E（early=false）生效处

| # | 位置 | 内容 |
|---|---|---|
| 1 | l2-agent-loop-adapter.ts:411-413 | 工具协议文本（toolInstruction） |
| 2 | tools/agent-tool-contract.ts:131,135-136,143-145,162 | read_principles 描述/成功响应核心段/失败文案 |
| 3 | diag-rootcause-runner.ts:169 → rootcause-prompt-builder.ts:283-290 | PHASE 3.5 块（fallback '\n' 保持字节对齐 :288） |
| 4 | diag-distiller-runner.ts:133 → distiller-prompt-builder.ts:130-131,158,214 | CORE AXIOMS 段 + 条件文案 |
| 5 | dreamer-runner.ts:208 → dreamer-prompt-builder.ts:141,294 | 协议锚点段 |
| 6 | router-prompt-builder.ts:216,:252 | Stage B 提及 + violatedPrinciples.principleId 允许 T-xx |

### B.2 L（late=false）生效处

| # | 位置 | 内容 |
|---|---|---|
| 7 | philosopher-runner.ts:133 → philosopher-prompt-builder.ts:115 | CORE AXIOMS 块 |
| 8 | scribe-runner.ts:268 → scribe-prompt-builder.ts:136,147 | 系统提示拼接 |

### B.3 门控盲区（WP2 必须处置并写验收）

| 盲区 | 事实 | 处置 |
|---|---|---|
| dreamer-prompt-builder.ts:41,:45,:315 | SIA v1.2 约束文本**无条件**提及 "CORE AXIOMS"（"when present" 措辞） | E 臂下指涉不存在段——用 exposure ledger 判定是否构成系统侧泄露；必要时该三行随 early 条件化 |
| distiller groundedOnCorePrincipleIds | early=false 时 schema 字段仍在，文案降级为 "when a CORE AXIOMS section is supplied" :158,:214；模型仍可填 T-xx | strip-fabricated-ids.ts 兜底 + 曝光回执记录实际展示分类 |
| rootcause ambiguityNotes 引导语 | 写在 axiom block instruction 内（:285-286），关闭后无替代指引（fallback 仅 '\n'） | E 臂下保持真实上游残留（处理效应的一部分），曝光回执记录 |
| Router 核心原则数据通道 | 无（trustedContext 只含 ledger 内部化原则）；:252 仅提示文本 | E 臂对 Router 只需 :216/:252 两处 |
| 宿主 active-principle-prompt.ts | 展示内部化原则，与 CORE_DISPLAY 无联动；核心注入通道已退役（core-axiom-block.ts:8-9 注释） | 非本实验管辖，不改动；写入盲区记录 |

### B.4 WP2 结论（策略接线）

臂= pinned source revision 上改 `core-display-policy.ts` 两常量（A=1/1, B=0/1, C=0/0, D=1/0），runner 构造参数不动（保持真实生产链）；V07/V08 验证每臂每段实际可见正文与计划一致。注册表指纹（内容+顺序）在 lab 侧 core10-display-exposure.mjs 已具备（#3129）。

## E. 文档、契约与上轮验收现状

### E.1 上轮（#3129/#3148）验收基线

- 第 3 版验收报告 `docs/reports/PD_LAB_CORE10_ACCEPTANCE_20261218.md`（291 行）：**PASS 11**（T01/T02/T06/T07/T09/T10/T11/T13/T14/T15/T16）、**PASS_WITH_LIMITATIONS 6**（T03/T04/T05/T08/T12/T17）、FAIL 0。最高证据层 PASS_WITH_LIMITATIONS（工程+离线验收，零真实模型调用）；真实研究 NO-GO（D2–D6 零授权记录）。
- 第二轮复审四个 P1 负控（均已修，#3148 各配真实入口负例）：
  1. 配对上游封存不完整（T07）→ 现封存全部非 harness 文件 + 三点校验 + memory-only 负例执行前拒（`SEALED_CONTENT_CHANGED`）；
  2. 配对恢复无身份校验（T06）→ 单一身份权威 `assertRunIdentity`（ab-lib.mjs），五类漂移执行前拒（`RUN_IDENTITY_MISMATCH`）；
  3. 曝光只看 ID 子串 + 后段输入不绑定（T05/T17）→ 真实 PromptBuilder 渲染正文行 + 注册表指纹 + 逐阶段输入 id+摘要绑定（`STAGE_INPUT_UNBOUND`）；
  4. 时点工作区未隔离（T04）→ 两库按"事件自己会话+出生≤截止+未截止后改写"重建，CLI 前后双相校验，改写行拒（`ROW_MODIFIED_AFTER_CUTOFF`）。
- 6 项限制的性质（v0.3 要求"本批所需边界"）：T03 短文本碰撞未消除；T04/T05/T17 限制=合成 only + 真实快照 fail-closed 拒绝；T05 真实链路只驱动策略 A（B/C/D 晚段仅模块层）；T08 裁判是合成字符串谓词；T12 无真实请求走过 D2–D6 绑定边界。

### E.2 已核实的文档漂移（v0.3 §3.1 要求核对——两项均属实）

| 漂移 | 文档说法 | 当前代码事实 | 处置 |
|---|---|---|---|
| D6 fail-closed | PD-LAB-USAGE.md §5.2（L92）称 lab:probe "不会阻止真实快照、工具入口缺 fail-closed D6 校验（follow-up）" | follow-up 已实现：admission-probe.mjs:3539-3547（#2831 `c748a695d`）无 `--d6-decision` 且非 `--fixture` 即拒 `real_data_requires_d6_or_fixture_declaration` | 本批更新 USAGE §5.2 消除漂移 |
| 快照脚本 | TECH v0.3 §2.2（L66）/v0.2 §3.1 称 snapshot-and-discover.mjs "源路径写死 D:/.openclaw/...、不含 blob" | 已参数化（`--source-workspace`/`--out` 必填，缺省 exit 2，"No defaults, no machine paths, no env fallback" L9-13）；含 backup API 两库副本 + 被引用 blob + blob-manifest + PARTIAL_CONSISTENCY exit 1 + staging 身份锚围栏 | 记录 drift；WP1 真实分支 runbook 以现实现为准 |
| CORE-10 v0.3 SPEC | 仓库无 v0.3 文件 | v0.2（#3129 引入）是唯一 CORE-10 规格 | 本批将 v0.3 SPEC 补入 docs/specs/ |

### E.3 snapshot-and-discover / freeze-dataset 真实副作用（v0.3 §4.1 要求核对）

- `experiment/prompt-v2/scripts/snapshot-and-discover.mjs`（1706 行）：源库只读永写不源；副本经 better-sqlite3 backup API；`--out` write-once（存在即拒）；私有 staging + 原子 rename 发布；硬门 exit 1 = integrity 失败/核心表缺失/行数分歧/PARTIAL_CONSISTENCY。
- `experiment/prompt-v2/scripts/freeze-dataset.mjs`（193 行）：硬编码读 `<repoRoot>/.tmp/prompt-v2-inventory/snapshot` 两库；写 4 个文件（全保真 gitignored + 脱敏提交副本 + 两个 manifest）；内嵌 `frozenAt` 与 `v1BaseCommit 0485046e`——**一次性历史再生成脚本，非通用工具**；WP1 真实分支不得直接执行它做新冻结。

### E.4 数据可行性事实（feasibility 报告输入）

- 血缘审计（PD_PRI1330，Remediated v1.2）：106 Pain rows / 32 raw groups / 31 verified independent（sentinel 组无效）/ **strict complete 0/106** / strong-lineage 65（9 frozen + 56 unfrozen）/ novel groups 11 / **defensible 21 组** / 宿主多样性 1（openclaw）。
- 扩容计划（PD_R4_T7B）：S01–S16 三路径 12/2/0 READY，overall admission BLOCKED；唯一 D6 记录 `D6-b-20261201-PRI-1328` 已于 2026-12-08 过期且快照已删除；扩容授权全 NOT_AUTHORIZED；历史到 50 组还缺 +29、到 100 缺 +79，均须前瞻采集。
- 结论：**历史 21 组保守上限 > 探索目标 6–10 组，但三路 READY 现状为 0**——真实可行性与逐表裁决（§4.2 table-policy）完全取决于新 D3/D6 采集后的实测，本批只交付机制与漏斗账。

### E.5 契约要点（实现须对齐）

- CONTRACT v0.3：资格枚举 `INCOMPLETE/COMPLETE_FOR_ANALYSIS` + 三路径 READY；k(n,α) 表（n=6→6、9→8、10→9、120→76 与 T10 一致）；Judge Slot/Attempt 完整性（席位不膨胀、冲突先于去重）；assignment 键 = candidateConfigId+caseId@version+opportunityId+repetitionId+referenceId；`jp-pd-lab@1` 定义于 judge-protocol.mjs:59。
- USAGE §4：lab:qualify 只机械复算 D2/D5/D6（APPROVAL_KEYS），D3/D4 人工核对并绑定；preflight 通过≠资格。
- HANDOFF（310 行 DRAFT）：D1–D6 Owner 决策表在 §2；T7a 是 T6 前置；T1 快照输出 `artifacts/pd-lab/snapshots/<日期>/`。
- 行为偏差事件规范（Owner 确认 v1.0）：Pain 是入口不是样本；四级分类；期待三分 EXPLICIT_AT_TIME/LATER_CLARIFICATION/RESEARCH_INFERENCE；hindsight leakage 禁止；106 是候选入口盘点数不是完整事件数。

## C. pd-lab 脚本区（scripts/dev/pd-lab/，13+ 模块）

### C.1 资格与授权引擎

| 模块 | 状态 | 关键事实 |
|---|---|---|
| t6-qualification.mjs（1812 行，纯） | 已具备 | 三态资格；t6Permissions.exploratoryT6Allowed 九条件（TQ:1790-1803）；`validateQualificationInput` 输入闭集（TQ:237-372）；校准证据 schema `pd-lab-judge-calibration.v1` 全量机械再推导（TQ:716-816，模型一致性/precision 重算/flip 分母）；D2/D5/D6 审批记录 schema（TQ:418-531）+ 参数交叉绑定矩阵（TQ:1370-1384）；realDataProbe 三重绑定（TQ:948-990） |
| t6-qualify.mjs（CLI） | 已具备 | `--input --out`（write-once）；证据 sha256 从实际字节重算（:141-146）；exit 0=任意 status/1=结构无效/2=usage |
| admission-probe.mjs（4293 行，lab:probe） | 已具备 | D6 fail-closed 入口门（:3515-3543）；expectations/authorizations/cross-session-review/forward-input/d6-decision 全 schema；realDataProbe 三态（RAN_WITH_D6/RAN_WITH_D6_FIXTURE_EXERCISE/NOT_RUN_WITHOUT_D6）；输出 admission-report + remediation-queue + source-groups |
| forward-authorization.mjs | 已具备 | validate/create/withdraw；落盘 `<workspace>/.state/forward-observation-authorization.json`；记录决策非审批 |
| decision-revocations.json | 已具备（空壳） | `entries: []`；git 保护；`PD_LAB_DECISION_REVOCATIONS_FILE` 仅为测试缝 |

### C.2 预算与发送（WP3 核心）

| 模块 | 状态 | 关键事实 |
|---|---|---|
| request-budget.mjs（209 行） | 已具备（claim 层） | `pd-lab-request-budget-ledger.v1`：claim 原子预扣（tmp+rename :155-157）、`REQUEST_BUDGET_EXHAUSTED`/`COST_CAP_REFUSED`/`BUDGET_LEDGER_CHANGED`；mkdir 锁并发（:66-81，5s 超时）；崩溃无自动恢复、损坏隔离（:55-65） |
| settle/refund | **缺失** | claim 一旦写入不可逆（:169-172 注释）；无结算/对账 API——v0.3 §6.2-6 要求 reserved/sent/settled/unknown 等价证据 |
| `sendQualifiedRequest`（:173-209） | 需接通 | 每请求 D2–D6+D3+D4 校验 + claim + sendOnce 齐备，**但无生产调用方**（唯一调用在测试 t6-qualification.test.ts:2312-2350） |
| 校准先行分支 | **缺失** | sendQualifiedRequest 先查 T6 权限（:175-179）再校验决策——v0.3 §6.1 要求校准作为资格前置走同一机制的可核验用途分支 |
| 角色绑定（生成/裁判/辅助） | **缺失** | D2.parameters.model 与校准 judgeModel 的分离校验存在（TQ:761-782），但发送侧无 per-role 许可命中 |
| attemptId 物理尝试记账 | **缺失** | 现在每 CLI 步一个 claim；无"每次物理尝试独立 attemptId"层 |
| 预算接线 | 需接通 | `PD_LAB_REQUEST_BUDGET_FILE` 未设即 OFF（:12-15）；ab-run/真实执行入口不调 createRequestBudget |

### C.3 数据工程（WP1 核心）

| 模块 | 状态 | 关键事实 |
|---|---|---|
| time-point-projection.mjs（187 行，纯） | 已具备 | 12 个 VIEW_STORES；FUTURE_INFORMATION 排除；ORDER_UNRESOLVABLE 阻断；verifiedTimePointInput 合成法务视图 |
| time-point-workspace.mjs（387 行，I/O） | 已具备 | v2；BIRTH_COLUMN_PREFERENCE 21 列；游标丢弃 `CHECKPOINT_TABLES`（source_rule_worker_cursor/ingest_checkpoint/reconciliation_cursor）；conversation-scoped + birth≤cutoff + 改写行拒（TIME_POINT_ISOLATION_IMPOSSIBLE / ROW_MODIFIED_AFTER_CUTOFF）；verify 五类边界 |
| **table-policy** | **缺失（待建）** | 全仓零匹配——v0.3 §4.2 的逐表五决策（保留/按不可变父版本恢复/重建/排除无关状态/拒绝）+ schemaDigest/consumer/proofRef/impact/reviewer 无对应机制 |
| admission→run 消费路径 | **缺失** | ab-grid/ab-run 不读 admission-report、不生成 time-point 工作区；编排只存在于测试 |
| 漏斗账（event-ledger/funnel） | **缺失** | v0.3 §4.4 的九级漏斗（信号→轨迹→事件→期待可判→可隔离→三路 READY→独立组→可探索→注册首批）无对应模块 |
| 参考卡封存流程 | **缺失** | §4.4-3 两批评者+第三人仲裁机制未建（judgment 卡片机制在 judge-protocol 有可比结构） |

### C.4 CORE-10 五件套

| 模块 | 状态 | 关键事实 |
|---|---|---|
| core10-display-exposure.mjs（504 行，纯） | 已具备 | 四臂策略表（A E1L1/B E0L1/C E0L0/D E1L0 :38-43）；registry 内容+顺序指纹；`verifyStageExposure` 基于语句文本整行 `T-xx: <statement>`（非 id 子串）；48 字符 shingle 泄漏检测；DISPLAY_POLICY_UNRECORDED fail-closed |
| core10-chain-preservation.mjs | 已具备 | 9 链级、6 值结果闭集、首变位置不可回改、可观察/不可观察分支纪律 |
| core10-discovery-scoring.mjs | 已具备 | Y 四要件、t2/t3 锚定直接 Y0、拒学账本、Q 五维门（总分≥8+前两维 2+无 0+无越权）、UNJUDGEABLE≠0 |
| core10-power-table.mjs | 已具备 | α*=0.05/7、n 网格 10–500、显式假设声明（INDEPENDENT_SIDES_EXPLICIT_ASSUMPTION） |
| core10-frozen-index.mjs（409 行） | 已具备（合成域）+ **需扩展（真实域）** | build/verify 完整性 + 结论重算；**合成限制集中于此**：`replaySyntheticTrace` 硬编码 10 原则×2 样本（:333 `T5_PLAN_MISMATCH`）、`syntheticSwap` 字符串包含裁判（:253-276）、`verifyStageRequests` 硬编码 `modelVersion==='synthetic-t5'`（:290）、scope='SYNTHETIC_ONLY'（:407）——v0.3 要求"大于两例的不同样本量、真实证据分域" |

### C.5 裁判协议与统计

| 模块 | 状态 | 关键事实 |
|---|---|---|
| judge-protocol.mjs（1128 行） | 已具备 | jp-pd-lab@1 冻结协议+digest；buildJudgePackage/swapJudgePackage/parseJudgeResponse（REJECT_NEVER_TIE）/validateProtocolRecord/buildProtocolRecord；泄漏门 checkPackageForLeaks；comparisonInputDigest 共享（原包=交换包同 digest） |
| judge-protocol-validate.mjs（lab:judge-validate） | 已具备（只读） | bundle 机械复验；**明确不做活体校准**（无 D2 时 calibration 恒 NOT_RUN） |
| **活体校准执行器** | **缺失（最大单点）** | 无任何 CLI 组装校准包、按 D2 真实调用裁判、写 `pd-lab-judge-calibration.v1` 报告——现状一切逻辑假设校准报告已存在 |
| alignment-report.mjs | 已具备 | twoSidedThreshold（BigInt 精确）；IMPROVED/REGRESSION/INCONCLUSIVE；bootstrap 显式 NOT_ESTIMABLE（:1795-1804）——探索批次够用 |
| study-statistics.mjs（814 行） | 已具备 | stabilizeRepetitions（2/3）、pairedBinaryDecision（保守最坏）、A/A 账本+位置交换、zeroHarm 护栏（α=0.05/4, ≤3%）、powerPlanningTable、pairArmOrder（冻结元组 SHA-256 交替）、unknownPositionRotation、claimScopeGuard |

### C.6 配置

| 项 | 状态 | 关键事实 |
|---|---|---|
| experiment-config.mjs（1489 行） | 已具备（v0.2 域） | KNOWN_TOP_LEVEL_FIELDS 闭集（:440-456）；arms 恰两个+expectedHead 绑定；preregistration/dataset/snapshot digest 全绑定 |
| **v0.3 新字段** | **缺失** | requireOfflineTransport、repeatRunPicks、E/L 展示策略字段、budget（cap/cost/ledger）均不在 schema——扩展须同步生成方/校验器/使用者/示例/测试（v0.3 §6.1 单一契约要求） |

### C.7 测试覆盖（scripts/__tests__/，26 个 pd-lab 文件）

- T01–T17 → 测试映射已齐，**唯 T15（算分复算纪律）无专属测试**；T11/T12 嵌在 t6-qualification.test.ts。
- 现有负控可直接复用：并发竞争（isolation :372-440）、伪配对（paired-checkpoint）、混合模型校准拒绝（t6 :1236）。

## D. AB 实验链（experiment/prompt-v2/scripts/ab/，15 文件 6444 行）

### D.1 入口与身份

| 项 | 状态 | 关键事实 |
|---|---|---|
| 子进程出口 | 已具备 | `spawnPdChild`（ab-lib:1179）唯一 spawn 点：`node <armWorktree>/packages/pd-cli/dist/index.js … --workspace <ws> --json`；模型调用在子进程内（pi-ai transport）；childEnv 剥离 5 指针变量、白名单重注入 |
| 身份权威 | 已具备（#3148） | `manifestIdentity`/`executionIdentity`/`assertRunIdentity`/`identityDrift` 单一权威；单元身份 unitDigest=sha256([unit,execIdentity,sample,armHead,budget,arms])（ab-run:207-209）；原子 manifest 写 + 撕裂读重试 |
| requireOfflineTransport | 已具备（离线域） | ab-lib:1222-1230：CLI 字节==fixture（pd-lab-t5-fixture-cli / core10-isolation-stub-cli）+ modelEnv∈{哨兵键}；CORE-10/projected 数据集强制（loadDataset:1254-1257）；**验收报告自认非安全边界**——v0.3 以"受批准的真实执行证明"替换 |
| dataset.repeatRunPicks | 已具备 | 白名单样本得 reps [0,1,2]（ab-run:192-195；paired:843-844）；`--reps` 只做上限过滤 |
| dataset.core10 {seed,comparisonId} + sample.sourceGroupId + sample.timePoint | 已具备（字段）/未填（数据） | plannedArmOrder 按 sourceGroupId+冻结种子排序交替首臂（:1361-1369）；当前仓库数据集 core10=null、timePoint=0、sourceGroupId 全 null（真实数据未进） |

### D.2 配对与四臂

| 项 | 状态 | 关键事实 |
|---|---|---|
| Dreamer 后分叉 | 已具备 | ab-dreamer-paired `--upstream-checkpoint dreamer`：上游（baseline 臂）pain record→diagnose→dreamer，sealDreamerPhase 封存（philosopher 未读取不变量），snapshotUpstream 全量封存（HARNESS_FILES 白名单外全部），restoreClone 三重校验，clone 侧只跑 ['philosopher','scribe']（:736） |
| 四臂 | 需接通（无需 schema 扩展） | config 恒双臂硬约束；v0.3 §5.2 路线 = 同一冻结研究下两组配对配置：pair1 baseline=A(E1L1)/candidate=D(E1L0)、pair2 baseline=B(E0L1)/candidate=C(E0L0)，臂构建在 pinned source revision 改 core-display-policy.ts；runId 跨配置不复用 |
| 两份 E 前缀 | 已具备（机制） | pair1 上游=E1 前缀（Distiller 截 Y/Dreamer 后封存），pair2 上游=E0 前缀；"不能冒充同候选对"由 pairingDigest+身份绑定保证 |
| 独立 A/A | 需接通 | 统计侧完备（splitMainAndAaPairs/aaFluctuationLedger/positionSwapAdvantage）；harness 无 A/A 路径——方案 = 第三配置 baseline=A1/candidate=A2（同 A 策略、独立臂构建与独立运行），ab-grid 双臂独立生成即两份独立采样 |
| 计划槽对账 | 缺失（执行侧） | §9.1-03 身份键（study/pair/comparison/group/event/rep/E/L/arm/stage/slot）在 ab 链零出现；assertRunIdentity 只对本次 invocation，不与冻结计划对账——新建 core10-plan-slots 双向差集 |
| 盲包/位置交换 | 已具备 | ab-blindpack 确定性 flip + 泄漏自检；judge-protocol swapJudgePackage 完整语义交换；研究清单元组排序 pairArmOrder 已在 plannedArmOrder 消费 |

### D.3 裁判/估算通道（WP3 必须收编）

| 项 | 状态 | 关键事实 |
|---|---|---|
| ab-eval.mjs / ab-diversity-eval.mjs | **绕过全部边界** | 裸 node:https 直连 open.bigmodel.cn（glm-5.3/ZAI_API_KEY），不经 transport/预算/授权（ab-eval:42-76）——旧百分制评分器，不能产出 jp-pd-lab@1 证据；CORE-10 真实模式下必须 fail-closed 拒绝 |
| 预算接线 | 已具备（harness 侧） | ab-run 三个 claim 点（pain record/diagnose/每 run-once 前注入预算校验 :489-494,:570-576,:720-726）；ingress 也计费 |
| preflight | 已具备（无发送） | ab-preflight fail-fast 无 CLI 调用；但 batch 锁定 legacy 两批——CORE-10 演练模式需扩展或新增入口 |

### D.4 关键结论

1. 四臂不需要 config schema 扩臂——两组双臂配对配置 + 每臂 pinned display-policy 构建 + exposure 内容级校验（已具备）即可满足 v0.3 §5.2。
2. WP3 的真实执行证明替换 requireOfflineTransport 的"名称即权限"弱点：新增 `executionProof`（config 级受控工件：D2 绑定+账本身份+端点白名单+窗口+撤回新鲜度），仅它可解锁非 fixture 传输。
3. ab-eval/diversity-eval 在 CORE-10 数据集上 fail-closed 拒绝；正式裁判走 lab:calibrate（新建）+ judge-protocol + send-gate。
4. preflight CORE-10 演练模式（无发送、计划解析、请求上界、授权缺口、零研究终态）。

## F. 本批交付处置（每项审计发现 → 交付）

| 审计发现 | 处置 | 证据 |
|---|---|---|
| 账本引擎在 scripts，child 无法共享（A.3-1/A.3-2） | 迁入 core（io-seam `pd-lab-request-budget`）+ attempt/role/settle/stop 扩展 | `packages/principles-core/src/runtime/request-budget.ts`；isolation/t6/paired 套件迁移后全绿 |
| config.fetch 生产零接线 + L2/探针无钩子（A.1/A.2） | L2 `config.fetch` 穿透每 turn + L1 fallback；probe 增 fetch dep 管两段出站 | l2 测试线程断言；probe deps.fetch |
| 出站完全绕过预算的路径（C.2/C.3 表） | ab-eval/diversity-eval CORE-10 fail-closed 拒绝（`CORE10_EVAL_FORBIDDEN`）；connection-probe 出站可注入 | 两 CLI 守卫 + 子进程测试 |
| "名称即权限"的离线传输门弱点（D.3/E.1 遗留③） | `executionProof`（config 闭形字段）+ `verifyExecutionProof` 每次 spawn 重验窗/绑定/撤回 | pd-lab-core10-real-transport.test.mjs |
| 活体校准执行器缺失（C.5 最大单点） | `lab:calibrate` 两模式执行器（子代理 C 交付） | 见子代理报告 |
| table-policy/漏斗/计划槽缺失（C.3/C.4） | 三个新纯模块 + 测试（子代理 A/B 交付） | 见子代理报告 |
| T15 无专属测试（C.7） | pd-lab-core10-t15-recompute 专项（子代理 C 交付） | 见子代理报告 |
| frozen-index 合成域限制（C.4） | 真实域 REAL_PENDING_EVIDENCE 扩展（子代理 C 交付） | 见子代理报告 |
| preflight 无 CORE-10 演练（D.3） | CORE-10 无发送演练四块（本批） | pd-lab-core10-real-transport.test.mjs 演练例 |
| USAGE §5.2 漂移（E.2） | 已更新（D6 fail-closed 已落地事实） | docs/process/PD-LAB-USAGE.md |
| v0.3 SPEC 未入库（E.2） | 已补入 docs/specs/ | docs/specs/SPEC-PD-LAB-CORE-10-v0.3.md |
| child 内逐次预扣接线 | 账本/发送门/L2 线程已入 core；pd-cli resolver 接线为启动前最后一步（无 D2 无可验证真实 child 发送），NOT_RUN 待启动委派 | launch-runbook §3.4 |

## G. 遗留未覆盖项（诚实边界）

1. **真实数据路径全程 NOT_RUN**：D3/D6 零授权，probe/采集/table-policy 实测/漏斗实测零执行。
2. **真实校准 NOT_RUN**：D2/D5 零授权；lab:calibrate 真实模式 BLOCKED 是合法输出。
3. **pd-cli resolver 的 gate 注入接线**：无 D2 时无可验证的真实 child 发送路径；作为启动委派的一部分交付（runbook §3.4）。
4. T03 短文本碰撞未消除（上轮限制延续，非本批范围扩大项）；B/C/D 真实链路驱动仍受 fixture 锁约束直至 approved-real。
5. 四臂的臂构建（pinned display-policy 工作树实际创建）属启动期操作——本批交付其全部机制与校验，不预建真实臂（避免未授权的额外构建产物）。
