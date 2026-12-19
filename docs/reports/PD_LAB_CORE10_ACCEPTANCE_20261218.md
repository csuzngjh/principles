# PD-Lab CORE-10 验收报告（SPEC-PD-LAB-CORE-10-v0.2）— 评审整改后重新出具

- 日期：2026-12-19
- 版本：第 3 版，替代第 2 版。第二轮独立复审对评审头 `a5d04eb5d` 判 REQUEST CHANGES（T04/T05/T06/T07/T17 五项退回）；本版记录其整改与再判定。第 2 版相对第 1 版的撤回与改判保留在 §0.1–§0.3（第一轮历史）。
- 执行：zcode
- 仓库基线：origin/main `0f32c4ba0`（PR #3129 已由 Owner squash 合并 `e62275be0`；本整改 rebase 到合并后的 main 上——整改涉及的文件在评审头 `a5d04eb5d` 与 origin/main 间字节一致，无冲突面）。PR #3129 不再接受推送（已合并），整改以**新跟进 PR** 交付。
- Worktree：`D:\Code\_worktrees\principles\PD-LAB-CORE-10-core10-offline-engineering`（分支 `ai/PD-LAB-CORE-10-core10-offline-engineering`）
- 提交链：… → `a5d04eb5d`（第二轮评审头）→ `b38d9d1c5`（第二轮整改：T04/T05/T06/T07/T17）→ `9663f6d48`（错误经验记录）→ `5e282d981`（自审追加：改写行规则）→ `0a74f4b67`（全量门发现的并行分片撕裂读取竞态：原子写 + 短重试 + 三例回归）→ 本提交（报告第 3 版）

## 0. 首行结论：实际完成的最高证据层

**最高已达成证据层：PASS_WITH_LIMITATIONS —— 工程实施 + 离线验收（合成 fixture 数据，零真实模型调用）。**
**未完成层：NOT_RUN —— 真实研究（真实快照、真实模型、真实 INTENT、Owner 盲评、全保真数据）一项都没有运行。对真实实验的结论仍是 NO-GO：D2–D6 没有任何授权记录。**

逐项计数（T01–T17）：**PASS 11 项**（T01、T02、T06、T07、T09、T10、T11、T13、T14、T15、T16）；**PASS_WITH_LIMITATIONS 6 项**（T03、T04、T05、T08、T12、T17）；FAIL 0 项。没有一行依据真实数据。T04/T05/T06/T07/T17 五项在本轮经历「退回 → 整改 → 再判定」，见 §0.0。

### 0.0 第二轮独立复审（REQUEST CHANGES）的整改结论

第二轮复审对 `a5d04eb5d` 的判定：PASS 9（T01/T02/T09/T10/T11/T13/T14/T15/T16）、LIMITED 3（T03/T08/T12）、**退回 5（T04/T05/T06/T07/T17）**，真实实验维持 NO-GO。整改后再判定：

| 项 | 评审发现 | 整改 | 再判定 |
|---|---|---|---|
| T07 | 配对摘要只覆盖部分上游输入：跑完一臂后注入 memory，另一臂照常执行 | 封存覆盖全部非 harness 文件（memory、state、trajectory、config）；封存时/恢复时/执行前三点校验；memory-only 负例在另一臂执行前拒绝（`SEALED_CONTENT_CHANGED`，事故留痕） | **PASS** |
| T06 | 配对续跑复用终态记录无身份校验；普通与配对两入口身份语义不一致 | 单一身份权威（ab-lib `manifestIdentity`/`executionIdentity`/`assertRunIdentity`）两入口共用；换预注册/预算账本/删账本/臂构建/冻结臂序种子五类漂移都在任何单元执行之前整调用拒绝（`RUN_IDENTITY_MISMATCH`，incidents 留痕） | **PASS** |
| T05 | 曝光校验只断言 principle ID 子串，ids-only 攻击通过 | 校验真实 PromptBuilder 渲染的 `T-xx: <正文>` 行 + 臂注册表=冻结注册表；四组 E/L 策略 × ids-only/删正文/未注册行负例 | **PASS_WITH_LIMITATIONS**（真实链路仍只驱动策略 A；B/C/D 的晚段子集在模块层经真实 builder 验证） |
| T17 | 后段（distiller/dreamer/philosopher/scribe）请求输入不绑定 | `verifyStageRequests` 按阶段把每个请求的输入绑定到上一阶段的持久 artifact（ID+内容摘要），fixture 捕获真实 PromptBuilder 请求；ids-only/改注册表/换后段输入/外来 prior 负例全拒绝 | **PASS_WITH_LIMITATIONS**（合成世界 2 样本；真实链路 NOT_RUN） |
| T04 | 工作区仍是整库字节复制：截止 2026-01-01 的样本读到 2026-11-20 的会话，未绑定样本能看到绑定样本的会话 | 两个库按「事件自己的会话 + 出生 ≤ 截止 + 未在截止后改写」重建；首次 CLI 前与运行后从工作区自身读边界双校验；不可隔离样本在入口拒绝（只允许回顾）；泄漏未来信息的运行是终态失败 | **PASS_WITH_LIMITATIONS**（合成 only；真实快照会被拒——有意 fail-closed，见 §10） |

整改自审中追加发现并修复（P1 级）：时点视图按出生列过滤后，**出生在截止前、但截止后被原地改写的行**（`created_at ≤ cutoff` 而 `updated_at > cutoff`；`tasks`/`pi_artifacts`/`sessions`/`fact_requests` 等真实表都有 `updated_at`）仍然泄漏改写后的内容，读边界校验也只查同一出生列。SQLite 的 UPDATE 原地覆盖不留历史，该行无法投影回截止状态 → 每个时间样、非出生、非过期列都是改写标记：builder 拒绝样本（`TIME_POINT_ISOLATION_IMPOSSIBLE`），物化相校验镜像同一规则（`ROW_MODIFIED_AFTER_CUTOFF`）；过期型列豁免（行从出生起就合法指向未来过期时点）。`ingest_checkpoint`/`reconciliation_cursor` 经生产写入方核实为运行时游标，并入丢弃清单。已记 ERR-024 新增 occurrence（caughtBy self-review）。

**过程事故（如实披露）**：整改早期一次 `git checkout` 误把两个未提交实现文件还原到旧版（git-4 的具体化）。处置：按会话记录逐条重建两个文件 → 语法与全量测试复验 → 先提交保存点再继续；此后未对未提交文件做过任何 checkout，本轮全部红证在提交之后取得。另：#3129 在整改期间被 Owner 合并，整改以新跟进 PR 交付。

### 0.0A 相对第 2 版计数的变化

第 2 版的 11 PASS / 6 LIMITED 计数维持不变，但 T04/T05/T06/T07/T17 五项的证据层全部重做：T06/T07 在第 2 版已是 PASS，本轮退回后以更强证据复得 PASS；T04/T05/T17 维持 LIMITED，但限制的内容变了（旧的「未接入口/ID 子串」限制已消除，新的限制是「合成 only + 真实快照 fail-closed 拒绝」）。

证据分三层，§3 每行标明自己到哪一层：

- **L0 纯逻辑**：只证明统计/守门函数本身正确。
- **L1 合成世界的真实入口**：真实 `ab-run` / `ab-dreamer-paired` 入口 + fixture CLI + 真实 core dist + 真实 schema。证明控制接在了执行路径上，不证明真实模型行为。
- **L2 真实链路**：未运行。

授权边界：SPEC 对本工单的授权是「工程准备与离线验收」。D2（模型/预算/统计参数）、D3（真实快照）、D4（INTENT 内容）、D5（Owner 盲评）、D6（全保真数据）均无决策记录。本报告全部实测值来自合成数据，零外发。

### 0.1 相对第 1 版撤回或改判的结论

| # | 第 1 版的说法 | 处置 | 事实 |
|---|---|---|---|
| 1 | smoke 5 个失败「与本改动无关的既有/本地环境失败」 | **撤回** | PR 基线 CI `790c229e3` 的 smoke 21/21 通过；失败是本分支的回归，替换掉按单元擦除工作区的做法后消失。当时的「双态复现」其改动前状态取自同一会话已改动的工作树，不构成基线证据。 |
| 2 | T01 PASS（只验证了 α=.05/3 的 74 胜反例） | **撤回后重判 PASS** | 评审人的 α=0.05/7、76 平反例在评审提交上判 IMPROVED（§0.2）。 |
| 3 | T06 PASS（预算只用顺序调用验证） | **撤回后重判 PASS** | 并发争用下上限被击穿（§0.2）。 |
| 4 | T03/T04/T05/T12 PASS | **改判 PASS_WITH_LIMITATIONS** | 控制模块存在且有单测，但评审时没有接在实际执行的入口上，或没有在入口层验证。 |
| 5 | T17 PASS | **改判 PASS_WITH_LIMITATIONS** | 第 1 版的冻结索引验证用的是手工构造的合成文档，不是 harness 产出的链。 |
| 6 | 「无新的可复用错误教训」 | **撤回** | 已记录 4 条（§0.3）。 |

### 0.2 评审整改对照

「红」列都是在评审对象 `c7b3f5bea`（或 `32626e290`）的模块/入口上实跑的结果；「绿」列是当前提交。复算方法见 §2。

| 发现 | 评审人反例 | 红（评审对象实测） | 修复 | 绿（当前实测） | 残余限制 |
|---|---|---|---|---|---|
| P1-1 端点混合误判 | 120 组，P 全胜，X 76 平/44 负/0 胜，α=0.05/7，整体标为 X | 混合面 `65.8333 / 76 胜 / IMPROVED`；X 单独 `31.6667 / 0 胜 / INCONCLUSIVE`。已提交的 2 个反例用例在旧模块上失败：`expected 'ESTIMABLE' to be 'INVALID'` | `32626e290`：计划按 `[caseId, caseVersion, opportunityId]` 绑定冻结注册表，不匹配/多余/重复/缺失均 `OPPORTUNITY_ENDPOINT_MISMATCH → INVALID` | 混合面 `INVALID`，无判定；X 单独仍 `0 胜 / INCONCLUSIVE`；endpoints 10/10 | 绑定依赖计划携带 `opportunities`；没有该字段的计划一律按未预注册拒绝 |
| P1-2 预算并发击穿 | 上限 1，4 个进程同时申请 | 放行数随交错变化（两次分别放出 3 个和 2 个，其余重命名 EPERM），账本只记 1。已提交的并发用例在旧模块上失败：`EPERM … rename` | `32626e290`：`mkdir` 互斥锁包住整个读-算-写-改名，5 秒超时 `BUDGET_LOCK_BUSY`，不偷陈旧锁 | 恰好 1 个放行，3 个 `REQUEST_BUDGET_EXHAUSTED`，账本 1/1 | 锁残留（持有者崩溃）需人工核对账本后才能继续，属有意设计 |
| P1-3 控制未接线 | 短文本样本共享 500 字符前缀 | 时点投影、E/L 曝光回执、发现评分、runId 作用域工作区都只有模块和单测；两个入口没有调用它们 | `32626e290` + `d24ae7049`：`projectedIngress` 接入两个入口；曝光在 fixture 捕获的真实 PromptBuilder 请求上验证；发现评分在回放链的 distiller 阶段执行；单元工作区落地 | 两个入口的每次运行都经过时点投影；smoke 21/21、isolation 22/22、paired 8/8 经真实入口 | 见 T03/T04/T05 的限制列 |
| P1-4 T17 证据不足 | 冻结索引只凭手工文档验证 | 索引不是从 harness 产出的链算出来的 | `d24ae7049`：`replaySyntheticTrace` 驱动真实入口，绑定记录、捕获请求和产出 artifact，再算结论并建索引 | smoke 的 `verifyTrace`：通过样本全链成立；篡改请求 `TRACE_BINDING`；停止结论 `INCONCLUSIVE`；t17 5/5 | 合成世界、2 个样本；真实链路未运行 |
| CI 阻断 | `c7b3f5bea` 4 个 job 失败 | smoke 失败即上条回归；`32626e290` 只剩 Verify Merge Gate，唯一错误是 `TS2353 costCapMicros` | 回归已修；`d24ae7049` 补上类型声明 | 本机 `typecheck:pd-lab-tests` EXIT 0；本机两道脚本门见 §4 | 新提交的 CI 以 PR 检查页为准 |

### 0.3 错误经验记录

经 `npm run error:record` 写入，`npm run check:error-handbook` 通过。

| 教训 | 记录 | 现在的守卫 |
|---|---|---|
| 把 CI 失败自报为「既有」却没有对基线复现 | ERR-078 recurrence | 无机械守卫（评审清单） |
| 组件有孤立单测但没接在执行路径上，验收仍判 PASS | ERR-024 recurrence | `pd-lab-smoke.test.mjs`（经真实入口的 `verifyTrace`） |
| 守卫接受了它自己声明的规则所禁止的输入 | ERR-146 recurrence | `pd-lab-core10-endpoints.test.ts` |
| 「原子扣减」实为无互斥的读改写，且只做了串行测试 | 新模式 ERR-235 | `pd-lab-core10-isolation.test.ts` 的 `four simultaneous callers can obtain only one send permission` |

### 0.3A 第二轮评审新增记录（`9663f6d48` + `5e282d981`）

| 教训 | 记录 | 现在的守卫 |
|---|---|---|
| 配对身份只覆盖部分上游输入，两臂上游可静默分叉 | ERR-188 recurrence | 封存=全部非 harness 文件；三点校验（paired 套件 memory-only 负例） |
| 恢复复用只对普通入口做了绑定，配对入口复用终态记录无身份校验 | ERR-083 recurrence | `assertRunIdentity` 单一权威，两入口共用（paired 套件 5 负例） |
| 曝光校验断言 ID 子串而非渲染正文；后段输入不绑定 | ERR-180 recurrence | `verifyStageExposure` 正文行校验 + `verifyStageRequests` 逐阶段绑定（smoke `verifyTrace` 负例） |
| 时点防线只坐在一条读路径上（整库复制 / 出生列），其余读路径不设防 | ERR-024 recurrence ×2（评审发现 + 自审发现） | `buildTimePointDatabase` + 读边界双相校验 + 改写列规则（`ROW_MODIFIED_AFTER_CUTOFF`） |

## 1. W0 现实核查（结论摘要）

以当前仓库为准核查 SPEC 假设，全部差异已折入工程决策：

| # | SPEC 假设 | 仓库现实 | 处置 |
|---|---|---|---|
| W0-1 | alignment-report 是唯一统计权威 | 成立：`twoSidedThreshold` 全 BigInt 精确双侧阈值，α 显式传入 | 新统计引擎一律 import 它，不重实现 |
| W0-2 | α 家族 = 0.05/7（七项） | 成立（SPEC §214） | 功率表 α*=0.05/7 显式计算 |
| W0-3 | 退役 flag `*_core_grounding` 可用于 E/L 控制 | 已退役且明令不可复活 | core runner 新增只读注入点 `resolvedOptions.coreGrounding ?? true`，生产默认不变 |
| W0-4 | t5 fixture 的 formation 文档满足真实 schema | 不成立 | fixture 重写为 schema 忠实形状 |
| W0-5 | 生产 intake 只播种 dreamer | 不成立：一次性播种完整 formation 链 | T07 seal 不变量改为「零 late-stage 消耗」 |
| W0-6 | ab-dreamer-paired 已有伪配对防护 | 不成立 | pairingDigest 绑定 + `PAIRING_IDENTITY_MISMATCH` |

## 2. 修复类项的红→绿证据（可复算）

每组都是：把模块或入口临时换回旧版本 → 跑**已提交的**测试 → 红 → `git checkout HEAD -- <文件>` 还原 → 绿。本机实测输出在 worktree 的 `.tmp/core10/red-evidence/`（gitignored，不入库），任何人可按同样步骤复算。

| 修复 | 旧版本 | 命令 | 旧版本上的结果 | 当前 |
|---|---|---|---|---|
| 端点混合拒绝 | `c7b3f5bea:scripts/dev/pd-lab/alignment-report.mjs` | `npx vitest run scripts/__tests__/pd-lab-core10-endpoints.test.ts -t "mislabeled X even at"` | 2 失败：`expected 'ESTIMABLE' to be 'INVALID'` | endpoints 10/10 |
| 预算并发 | `c7b3f5bea:scripts/dev/pd-lab/request-budget.mjs` | `…pd-lab-core10-isolation.test.ts -t "simultaneous callers"` | 1 失败：`EPERM … rename` | isolation 22/22 |
| 每重复独立上游；占用工作区不毁证据 | `32626e290:experiment/prompt-v2/scripts/ab/ab-dreamer-paired.mjs` | `…pd-lab-core10-paired-checkpoint.test.mjs -t "per-repetition upstream identity"` | 3 失败：`smoke-s1@repeat-1.upstream.json` 不存在；两个占用用例 exit 0 | paired 8/8 |
| 外来身份记录不续跑、不覆盖 | `c7b3f5bea` 和 `32626e290` 的 `ab-run.mjs` | `…cli-pain-lab-runtime-safety-regression.test.mjs -t "FOREIGN unit identity"` | `c7b3f5bea`：exit 0（当作 done 续跑）。`32626e290`：前一个臂已调用过 CLI | runtime-safety 80/80 |
| 重跑前归档旧记录 | `32626e290:…/ab-run.mjs` | 同上 `-t "archives its PRIOR"` | 1 失败：没有 attempts 归档 | 通过 |

补充一处本轮发现的缺口：`32626e290` 的身份检查只在轮到冲突单元时才触发，排在它前面的单元已经执行并消耗了额度。`4540ca1a0` 把检查前移到整个调用开始之前（清单重写、工作区、CLI 调用都还没发生），单元级检查保留为最后一道。

评审人两个反例的独立探针输出另存于 `.tmp/core10/red-evidence/reviewer-counterexamples.txt`。

### 2A. 第二轮整改的红→绿（`a5d04eb5d` → 当前，2026-12-19 实测）

方法与第 1 轮相同：把生产文件换回旧提交 → 跑**已提交的**第二轮测试 → 红 → `git checkout HEAD -- <文件>` 还原 → 绿。原始输出在 worktree `.tmp/core10-r3/red-evidence/`（gitignored）。

| 对照 | 旧版本 | 已提交测试 | 旧版本实测（红） | 当前（绿） |
|---|---|---|---|---|
| T05 曝光正文校验 | `a5d04eb5d` 生产文件 | `pd-lab-core10-display-exposure` 21 例 | **6 失败 / 15 过**（ids-only、删正文、未注册行负例全红） | 21/21 |
| T06 身份常量 | `a5d04eb5d` 生产文件 | runtime-safety 的 `SAME execution identity` | **1 失败**（运行状态泄漏进身份，run 无法续跑） | 过 |
| T07/T06/T04 真实入口负例 | `a5d04eb5d` 生产文件 | paired `-t "review 2"` | **12 失败 / 1 过 / 8 跳过**（memory 注入、换账本/种子/构建、时点隔离负例全红） | 21/21 |
| T17/曝光回放绑定 | `a5d04eb5d` 生产文件 | `pd-lab-smoke` 21 例 | **4 失败 / 17 过** | 21/21 |
| 并行分片撕裂读取（整改追加） | `5e282d981` 入口文件 | torn-manifest 三例 | **2 失败**（沿用读取裸崩溃；持续不可读无结构化拒绝），并发例该轮未触发（概率型——同日全量 lab 门实测触发：RUN_IDENTITY_MISMATCH 级联 4 失败） | 3/3 |

另：并发竞态本身在全量 lab 门（整改期间实跑）中复现为 `pd-lab-smoke` 的 T17 recovery/metrics/blindpack/summary 4 连失败，修复后由最终门禁复跑验证（见 §4）。

## 3. T01–T17 验收矩阵（逐项实测）

命令约定：`lab` = `npm run test:scripts:lab`，`core` = `npm run test:scripts:core`（均为 CI 原命令，本机实测，见 §4）。

| ID | 必做输入（摘要） | 套件与实测 | 层 | 状态 | 证据边界 |
|---|---|---|---|---|---|
| T01 | 120 组反例：P 全胜，X 76 平，α=0.05/7 | `pd-lab-core10-endpoints` 10/10：混合标 X → INVALID；X 单独 0 胜 INCONCLUSIVE；缺/重/多/陈旧绑定拒绝；端点闭集 | L0 | **PASS** | 统计引擎纯逻辑；红→绿见 §2 |
| T02 | A/A 同产物换位、独立 A/A | `pd-lab-core10-t02-aa-position` 8/8；`pd-lab-core10-statistics` 24/24 | L0 | **PASS** | — |
| T03 | 500 字符共享前缀，尾/时间/锚点/ID 分别变 | `pd-lab-core10-isolation` 22/22；`core` 的 `an incomplete record cannot replay S02 via a truncated CLI request` | L1 | **PASS_WITH_LIMITATIONS** | CLI 表达不了的尾段：非 legacy 运行在入口拒绝（`ingress_input_not_faithful`，记录 `faithfulness.unsupportedFields` 与 `sourceDigest`）。**评审人的短文本碰撞本身没有消除**：正文完全相同的两个短样本，argv 和 inputDigest 仍然相同；legacy batch 保持旧行为 |
| T04 | 会话/INTENT/工具/记忆放置未来事实 | 时点模块 13/13（含改写行拒绝、真实 runtime state.db 重开）；两个真实入口的配对上游+克隆+普通臂全部按事件/时点重建并「CLI 前 + 运行后」双相校验；负例：无时间列表拒绝（零 CLI 调用）、改写行拒绝（真实 schema 表、零 CLI 调用）、运行中拉入未来文本三入口各一终态失败 | L1 | **PASS_WITH_LIMITATIONS** | 只用合成时点条目；真实快照从未投影（D3 未授权）；真实快照会因 6 张无时间列 RulePolicy 子表 + 改写行规则被拒（有意 fail-closed）；内容被改而 schema 无任何时间列的行不可检出 |
| T05 | E/L 四组合 + 注入 + 真实 Owner 文本 | `pd-lab-core10-display-exposure` 21/21（ids-only/删正文/未注册行 × 真实 builder 四策略）；回放校验 fixture 捕获的真实请求的渲染正文 + 注册表指纹 | L1 | **PASS_WITH_LIMITATIONS** | 真实链路只驱动策略 A；B/C/D 晚段子集在模块层经真实 builder 验证；曝光回执由回放生成，不是生产代码产出 |
| T06 | 同 shard 换 runId、倒序、崩溃恢复、硬限额并发 | isolation 22/22（含并发争用）；runtime-safety（外来记录拒绝、身份常量回归、空记录=外来）；paired 5 负例：预注册/账本/删账本/种子/臂构建全在入口拒绝（incidents 留痕、零副作用） | L1 | **PASS** | 身份含账本创建时间：每次新账本都是新身份（有意）；无身份绑定的旧格式记录按外来拒绝（有意收紧，Clean-Slate §2A） |
| T07 | 同一 Dreamer 前缀分两路，改 candidateId/上游字节/排序 | paired 21：封存=全部非 harness 文件清单+内容摘要；封存/恢复/执行前三点校验；memory-only 负例执行前拒；表级改写负例 `SEALED_CONTENT_CHANGED`；clone 不重跑 dreamer；伪配对拒绝；每重复独立上游 | L1 | **PASS** | 合成世界 2 样本；3 重复用例只跑 smoke-s1 |
| T08 | 改写/真实例外/虚构/事后要求/拒学 | `pd-lab-core10-discovery` 14/14；回放链在 distiller 阶段评分，并与合成盲评换位交叉核对（`BLIND_SCORE_CONFLICT`） | L0 + L1 | **PASS_WITH_LIMITATIONS** | 链路上的裁判是合成的（字符串谓词），只证明管道接通，不证明判断质量 |
| T09 | 同事件多 Pain、同源跨会话、缺 X | `pd-lab-core10-t09-group-slots` 7/7；`pd-lab-admission-probe` 208（1 跳过） | L0 | **PASS** | — |
| T10 | 1/1/U、0/0/U；9 独胜与 8 独胜 | statistics 24/24 | L0 | **PASS** | — |
| T11 | 顺序偏好、同席重试、冲突、混模型 | `pd-lab-t6-qualification` 87/87；`pd-lab-judge-protocol` 本机 78/79（1 例默认超时，见 §4），`32626e290` 的 CI 上 79/79 | L0 | **PASS** | 既有套件覆盖；本机那一例的超时与改动无关的证据见 §4 |
| T12 | 旧授权、用途不匹配、撤回、D4 不同 | t6 87/87；admission-probe 208 | L0 | **PASS_WITH_LIMITATIONS** | `sendQualifiedRequest` 在每个请求的边界绑定 D2–D6（含 D4 内容摘要）。但 CORE-10 的 CLI 回放被传输门限制为离线，没有任何真实请求走过这条边界；非 CORE-10 运行在 CLI 入口没有 D4 fail-closed 校验 |
| T13 | 无候选、门禁误报/漏报、预算不足、可观察/不可观察 | `pd-lab-core10-t13-chain-preservation` 9/9 | L0 | **PASS** | — |
| T14 | N 零误伤 143/144 组；未知；硬违规 | statistics 24/24（零伤上界段） | L0 | **PASS** | — |
| T15 | 算分重复、丢弃失败样本、盲映射交换 | `pd-lab-alignment-report` 119/119；judge-protocol（同 T11） | L0 | **PASS** | 既有套件覆盖 |
| T16 | 只有派生 N；原生臂归属未实现 | statistics 的 `claimScopeGuard` 段 | L0 | **PASS** | — |
| T17 | 合成全链一通过一中途失败；只凭冻结索引复算 | `pd-lab-core10-t17-frozen-index` 5/5；`pd-lab-smoke` 21/21 的 `verifyTrace`：真实入口产出的记录/请求/artifact → 结论 → 冻结索引 build/verify；ids-only、改注册表、换 distiller 输入、外来 prior、错 prior 摘要五个负例全拒绝；逐阶段输入绑定 `STAGE_INPUT_UNBOUND`；恢复后的链路回放校验续跑绑定 | L1 | **PASS_WITH_LIMITATIONS** | 合成世界（fixture CLI + 真实 dist），2 个样本。真实链路 NOT_RUN |

## 4. 测试运行（本机实测，CI 原命令；第 3 版终跑，2026-12-19）

| 命令 | 结果 | 说明 |
|---|---|---|
| `npm run test:scripts:core` | 83 文件；1598 通过 / 3 跳过 / **1 失败** | 失败 = PRI-1284 的 `resume with an OMITTED flag adopts the recorded budget`：5 秒默认超时（本机 CPU 被并行 vitest 打满时该用例 5.6–9s）。整改：该用例显式 30s 超时（断言未动，不弱化契约），隔离复跑 **84/84 全绿** |
| `npm run test:scripts:lab` | 81 文件；2254 通过 / 7 跳过 / **1 失败** | 整改期间该门曾 4 连失败（并行分片撕裂读取竞态，见 §2A），`0a74f4b67` 修复后本终跑仅剩 1 失败 = `aa-presence-run`：全量门负载下失败，隔离复跑 **100/100 全绿**，且该文件不 import 本 diff 任何模块（`grep -c "aa-presence-run\|ab-lib\|ab-run\|time-point" = 0`）。CI 为准 |
| `npm run typecheck:pd-lab-tests` | EXIT 0 | — |
| `npx eslint`（本轮回改文件） | 0 错误 | 2 条既有 unused-directive 警告（paired 测试文件，此前已存在） |
| `npm run check:error-handbook` | OK：194 活跃 / 480 occurrences | 合并门 |
| `npm run error:hotspots` | 无 `ENFORCEMENT DECISION REQUIRED` | — |

第 2 轮定向套件实测：时点模块 13/13、曝光模块 21/21、paired 21/21、smoke 21/21、runtime-safety 84/84（隔离）、isolation/harness/t17 随 129/129 组通过。

**终跑两处失败均已取证处置，不计为未解释红**：PRI-1284 超时例已显式化并隔离复绿；`aa-presence-run` 是全量门负载型抖动（隔离 100/100、零 diff 依赖）。整改期间 lab 门上 4 连失败不是环境问题——是我引入的并行分片撕裂读取竞态，已按缺陷修复（§2A），不以「负载」归因。CI 以 PR 检查页为准。Mimosa 在提交前没有得出完整扫描结论（`scanner_enobufs`，按兼容策略继续），本报告不声明项目通过安全审计。

## 5. 停机报告（§12 表）

| 独立问题 | 计划/合格/未知组 | 对照和净差 | 最早变化阶段 | 结论和允许动作 |
|---|---|---|---|---|
| 发现 Y、错误扩张与拒学 | 0 | 未运行 | 诊断/蒸馏（机制已接通，合成裁判） | NOT_RUN |
| 定稿 Q 与知识保留 | 0 | 未运行 | 候选/后审/定稿 | NOT_RUN |
| X 远迁移及相对 U 的 F | 0 | 未运行 | 交付/行动 | NOT_RUN |
| P、N、安全与成本 | 0 | 未运行 | 适用性/误伤 | NOT_RUN |
| 原生 7/30 天 | 0 | 未运行 | 原生任务簇 | NOT_RUN |

- 有证据的结论：仅 §3 的 L0/L1 层。
- 是否建议试点：不在本工单授权内，无数据不预设。
- Owner 是否批准：未批准。
- 真实上线与效果观测：未发生。

## 6. 集中提交 Owner 决定的事项

口头授权、聊天摘要、旧实验授权、合成 fixture 均不构成批准（PD-LAB-USAGE §5）。

| # | 决定 | 缺失的输入 | 已完成的独立工作 | 解除条件 |
|---|---|---|---|---|
| OD-1 | **D2**：真实模型、调用预算、α*/重复/最低组数 | Owner 决策记录（绑定本实验与数据集 digest） | 统计引擎 + 功率表（显式假设情景，含 H1/H3/H6 的联合敏感性）；请求预算账本与并发互斥 | 签发 D2 后 `lab:qualify` 复算通过 |
| OD-2 | **确认注册**：研究清单、比较、评分、endpoint、H1–H7 | Owner 对预注册文本的批准 | 端点强制门（逐单元绑定冻结注册表） | 批准冻结版 plan.json 并绑定 digest |
| OD-3 | **D3**：真实快照的执行人/窗口/存储 | Owner 决策记录 | 时点投影已接入两个入口（合成数据验证） | 签发 D3 |
| OD-4 | **D4**：INTENT 内容与进入路径 | Owner 决策记录 | 每请求边界的内容摘要绑定（`D4_CONTENT_MISMATCH`）；CLI 入口对非 CORE-10 运行仍无 fail-closed 校验 | 签发 D4 +（可选）批准该缺口工单 |
| OD-5 | **D5**：Owner 盲评 | Owner 评审时间 + 决策记录 | 盲评复算逻辑、席位/换位协议冻结 | 签发 D5 并完成盲评 |
| OD-6 | **D6**：全保真数据使用 | Owner 决策记录 | 准入探针 D6 绑定全链 | 签发 D6 |
| OD-7 | 是否修 §12 的 judge-protocol 超时余量 | Owner/维护者裁决 | 证据在 §4 | 批准后另开工单 |
| OD-8 | 试点裁决 | 依赖 OD-1/OD-2 | 不适用 | 另行提交 |

## 7. W2 合成准备状态

| 清单项 | 实际值 | 证据 |
|---|---|---|
| 研究层级与可支持主张 | 工程准备 + 离线验收；真实安全/原生长期主张被 `claimScopeGuard` 阻断 | statistics |
| exploratory 标记 | 未注册 | t6 |
| 父提交和两臂构建 | 合成臂自带 core dist；臂的 pd-cli 入口必须与 fixture 逐字节一致（`CORE10_TRANSPORT_UNVERIFIED`） | isolation |
| 受控根与批准范围 | 无真实数据受控根 | §0 |
| 组数和截止 | 未运行；功率表 + 联合敏感性为规划输入，不是测量 | `PD_LAB_CORE10_POWER_TABLE.{md,json}` |
| 分层与留出 | `pairArmOrder`；`plannedArmOrder` 按源组秩的奇偶决定臂序，重复轮翻转 | statistics、isolation |
| 重复和停止规则 | 2/3 稳定化 | statistics |
| 失败与缺失处理 | 缺行保留分母；未知界限；首个失败位置保留 | alignment-report、t13 |
| 统计家族 | 七项 α*=0.05/7 | endpoints |
| 样本量推导 | 功率表（种子 20261218、10,000 模拟、显式假设） | §4 复算一致 |
| 模型版本及预算 | 无真实模型 | judge-protocol |
| 裁判席位与仲裁 | jp-pd-lab@1 冻结并测试 | judge-protocol |
| 复算命令 | §2 的红绿步骤；§4 的两道门；`node scripts/dev/pd-lab/core10-frozen-index.mjs verify …` | t17 |

## 8. Verification（本工单实际执行的验证）

1. 两道 CI 脚本门按原命令本机实跑（§4，第 3 版数字）。
2. 红证：第 1 轮五组 + 第 2 轮各修复都用已提交测试对旧模块/旧入口跑出失败（§2/§2A）。
3. 评审人反例的独立探针（旧模块红、当前绿）。
4. `typecheck:pd-lab-tests`、eslint、`check:error-handbook`。
5. 功率表复算逐字节一致。
6. 配对套件 21/21（含第 2 轮全部负例 + 改写行负例）、时点模块 13/13、曝光模块 21/21、runtime-safety/隔离/harness/T17 129/129（重建后复验）。

未执行：`npm run verify:merge` 全量（按 §25 以 CI 为准）；任何真实模型、真实快照、真实 INTENT、Owner 盲评。

## 9. Complexity Delta（§13）

```text
New durable source of truth: NO（统计权威仍是 alignment-report.twoSidedThreshold；冻结索引是只读派生）
New persisted schema/state: NO（请求预算账本是执行侧的临时文件；运行记录形状扩展属既有 records 文件）
New subsystem/service/background process: NO
New public abstraction/interface: YES —— scripts/dev/pd-lab/ 的研究层纯函数模块导出；ab-lib 的 unitWorkspaceDir / plannedArmOrder / projectedIngress；**第 2 轮新增：`buildTimePointDatabase` / `verifyTimePointWorkspace` / `modificationColumns`（时点工作区唯一 I/O owner）、`manifestIdentity` / `executionIdentity` / `assertRunIdentity` / `identityDrift`（两入口共用的身份权威）、`verifyStageExposure` / `verifyStageRequests`**（现有 owner 无法满足：身份此前散在两个入口且配对侧不完整；时点视图此前没有工作区层 owner）
New runtime feature flag: NO
New cross-package dependency: NO
New host/platform-specific behavior: NO
New external/network capability: NO（CORE-10 的 CLI 回放被传输门限制为离线）
```

## 10. Risk

1. 全部证据在合成世界。fixture 忠实度一旦失效，L1 层的绿不能推出生产行为。
2. 真实提示词路径只验证了策略 A；B/C/D 的晚段子集没有在真实 PromptBuilder 输出上验证。
3. 离线传输门靠「入口文件哈希等于某个 fixture」和「modelEnv 只含哨兵键」判定，触发条件含实验名匹配（`/core[-_]?10/i`）。改名或换 CLI 可绕过，它不是安全边界。
4. T03 的短文本碰撞没有消除，只是对「数据集声明了 CLI 表达不了的字段」的样本拒绝。
5. 功率表和联合敏感性都是显式假设下的规划输入，不能用来推断十条原则的真实效果，也不能据此定确认性样本量。
6. 两处本机负载型失败已取证处置（PRI-1284 显式超时 + 隔离复绿；`aa-presence-run` 隔离 100/100 且零 diff 依赖），CI 为准。
7. 时点视图按 schema 的改写列拒绝「出生 ≤ 截止但截止后改写」的行；内容被改而未触及任何时间列的行不可检出（SQLite 无历史）——生产约定每张表都有 `updated_at` 类列，但这是约定不是保证。
8. 真实快照上时点样本将被拒绝（6 张无时间列的 RulePolicy 子表 + 游标表 + 改写行），只允许回顾性分析；解除需要 Owner 对表级定时做裁决（§12）。
9. 身份守卫对「无身份绑定的旧格式记录」按外来拒绝；只读消费者读旧 run 目录走 `assertRunManifestIdentity`（配对 manifest 已纳入默认发现）。

## 11. Rollback / recovery

revert 提交链即可：无持久状态迁移、无 flag。生产影响面：core runner 的 `coreGrounding` 注入点默认 `?? true`（生产行为不变，2/2 边界测试）；非 CORE-10 的实验运行除 faithfulness 门（legacy batch 豁免）外行为不变。

## 12. Follow-ups（相邻但刻意未纳入）

- `pd-lab-judge-protocol.test.ts` 的 `package fields edited then re-digested are still rejected` 没有显式超时，CPU 受限时会越过默认 5 秒（本机实测 5977ms）。建议给显式超时或拆分，见 OD-7。
- 离线传输门的触发条件与判定方式（§10 第 3 条）在真实运行前需要复核。
- 非 CORE-10 运行在 CLI 入口的 D4 fail-closed 校验（PD-LAB-USAGE §5 已登记）。
- `isolation` 里的子进程争用用例在修复前的模块上也能通过，不是预算竞态的负控；是否保留由维护者裁决。
- 真实快照表级定时裁决（6 张无时间列 RulePolicy 子表 + `ingest_checkpoint`/`reconciliation_cursor` 游标表去留）→ D3 授权范围内另立工单。
- B/C/D 晚段子集的真实链路驱动（当前真实链路只跑策略 A）。

## 13. Owner Review Card（§27）

1. **Problem**：两轮独立评审分别发现 CORE-10 离线验收的缺陷：第 1 轮四类（端点混合误判、预算并发击穿、控制未接线、T17 证据不足）；第 2 轮四个 P1（配对摘要不完整、配对恢复无身份校验、曝光只看 ID 子串且后段输入不绑定、时点工作区未隔离），对 `a5d04eb5d` 判 REQUEST CHANGES。
2. **Before**：跑完一臂后注入 memory 另一臂照常执行；换预注册/账本/种子/构建都能续跑配对终态记录；ids-only 攻击通过曝光校验；时点样本读到截止后的会话和别人的会话；出生≤截止但截止后改写的行也泄漏。
3. **After**：四个 P1 全部修复并各配真实入口负例；自审追加修复改写行泄漏；两轮验收报告逐项改判（当前 11 PASS / 6 PASS_WITH_LIMITATIONS，每行写明证据层与限制）；真实实验维持 NO-GO。
4. **Existing mechanism reused**：ab-lib 既有身份/物化/守卫机制、Phase 1.5 两库种子契约、`time-point-projection` 纯投影、`core10-display-exposure`/`core10-frozen-index`、T5 fixture 世界与真实 PromptBuilder。没有新建第二个 Runner/Evaluator/Report/身份体系。
5. **Complexity Delta**：见 §9（新增接口都因「现有 owner 无法满足」而立：身份两入口收敛一处、时点视图首次有工作区层 owner）。
6. **Design reason**：修复落在既有模块和入口内；拒绝全部 fail-closed（拒绝样本/拒绝调用），不做有损的近似投影。
7. **Verification**：§2 红绿（含第 2 轮 §2A）、§4 两道门；CI 以 PR 检查页为准。
8. **Risk**：§10（重点：合成 only；真实快照 fail-closed 拒绝；无时间列改写不可检出）。
9. **Rollback**：revert 提交链。
10. **Follow-ups**：§12（真实快照表级定时裁决、B/C/D 真实链路驱动）。

## 14. 对抗自审（§24 清单逐问）

- 是否实现了假设而非仓库现实？——本轮两处被证伪：第 1 轮按入口哈希约定推算上游工作区路径（r2 已记）；**第 2 轮按「出生列足以投影时点」的假设实现视图，自审中被推翻（UPDATE 原地改写无历史），改为改写列规则并补两入口负例**。
- 是否制造第二真相？——无。身份权威是把两入口已有的部分语义收敛到 ab-lib 一个 owner；未来条目仍只有 `time-point-projection` 一个权威。
- 是否投机接缝？——`unitIdentity` 是把 `runSampleArm` 里已有的身份计算提出来供预检复用，没有新接缝。
- 生产是否调用改动代码？——ab-run / ab-dreamer-paired 的改动由真实入口的子进程测试覆盖。
- 测试是否只打 helper？——第二轮新增负例全部经真实入口（`ab-run` / `ab-dreamer-paired` 子进程）；红证也是对这些用例本身取得的。
- 失败/降级路径是否正确？——外来身份、换账本/种子/构建、memory 注入、ids-only、后段换输入、无时间表、改写行、运行中泄漏均有负例，且都断言「零副作用」或「原记录不动」。
- 是否为绿而弱化契约？——无。本机 lab 门的 1 例超时失败如实记为失败，没有改测试；两处收紧（无身份记录=外来、改写行拒绝）都写明为何不保留旧路径（Clean-Slate §2A）。
- 因果断言是否有本轮直接证据？——「负载导致超时」有三条证据（代码与 main 一致、放宽超时即过、CPU 100% 且他人在跑测试），但没有在空闲机器上复测过，所以仍以 CI 为准。
- 复杂度是否超出能力增长？——见 §9。
- **过程事故**：整改早期 `git checkout` 抹掉两个未提交文件（git-4 的具体化），已按会话记录重建、全量复验并先提交后继续；全部红证在提交之后取得（§0.0）。
