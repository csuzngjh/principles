# PD-Lab CORE-10 验收报告（SPEC-PD-LAB-CORE-10-v0.2）— 评审整改后重新出具

- 日期：2026-12-18
- 版本：第 2 版，替代 `c7b3f5bea` 上的第 1 版。第 1 版的 T01/T03/T04/T05/T06/T12/T17 判定和 smoke 失败归因被评审否决；本版逐项改判，撤回清单见 §0.1。
- 执行：zcode（接管并行执行者未完成的修复；修复提交 `32626e290` 由并行执行者完成）
- 仓库基线：origin/main `a3386ee52`（PR 合并基 `790c229e3`）
- Worktree：`D:\Code\_worktrees\principles\PD-LAB-CORE-10-core10-offline-engineering`（分支 `ai/PD-LAB-CORE-10-core10-offline-engineering`）
- 提交链：… → `78723a156` (F1) → `89b49a555` (F2) → `1e3e112b0` (G) → `c7b3f5bea` (H，第 1 版报告，评审对象) → `32626e290` (评审修复轮 1) → `d24ae7049` (修复轮 2：每重复独立上游、离线传输门、分阶段合成回放) → `4540ca1a0` (回归测试 + 全单元身份预检) → `d9eeb7886` (错误经验记录) → 本提交（报告第 2 版）

## 0. 首行结论：实际完成的最高证据层

**最高已达成证据层：PASS_WITH_LIMITATIONS —— 工程实施 + 离线验收（合成 fixture 数据，零真实模型调用）。**
**未完成层：NOT_RUN —— 真实研究（真实快照、真实模型、真实 INTENT、Owner 盲评、全保真数据）一项都没有运行。对真实实验的结论仍是 NO-GO：D2–D6 没有任何授权记录。**

逐项计数（T01–T17）：**PASS 11 项**（T01、T02、T06、T07、T09、T10、T11、T13、T14、T15、T16）；**PASS_WITH_LIMITATIONS 6 项**（T03、T04、T05、T08、T12、T17）；FAIL 0 项。没有一行依据真实数据。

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

## 3. T01–T17 验收矩阵（逐项实测）

命令约定：`lab` = `npm run test:scripts:lab`，`core` = `npm run test:scripts:core`（均为 CI 原命令，本机实测，见 §4）。

| ID | 必做输入（摘要） | 套件与实测 | 层 | 状态 | 证据边界 |
|---|---|---|---|---|---|
| T01 | 120 组反例：P 全胜，X 76 平，α=0.05/7 | `pd-lab-core10-endpoints` 10/10：混合标 X → INVALID；X 单独 0 胜 INCONCLUSIVE；缺/重/多/陈旧绑定拒绝；端点闭集 | L0 | **PASS** | 统计引擎纯逻辑；红→绿见 §2 |
| T02 | A/A 同产物换位、独立 A/A | `pd-lab-core10-t02-aa-position` 8/8；`pd-lab-core10-statistics` 24/24 | L0 | **PASS** | — |
| T03 | 500 字符共享前缀，尾/时间/锚点/ID 分别变 | `pd-lab-core10-isolation` 22/22；`core` 的 `an incomplete record cannot replay S02 via a truncated CLI request` | L1 | **PASS_WITH_LIMITATIONS** | CLI 表达不了的尾段：非 legacy 运行在入口拒绝（`ingress_input_not_faithful`，记录 `faithfulness.unsupportedFields` 与 `sourceDigest`）。**评审人的短文本碰撞本身没有消除**：正文完全相同的两个短样本，argv 和 inputDigest 仍然相同；legacy batch 保持旧行为 |
| T04 | 会话/INTENT/工具/记忆放置未来事实 | isolation 22/22；两个入口的每次运行都经 `projectedIngress`（合成世界数据集自带 `timePoint`，含 `T17-FUTURE-CORRECTION`） | L1 | **PASS_WITH_LIMITATIONS** | 只用合成的时点条目验证；从未投影过真实快照（D3 未授权） |
| T05 | E/L 四组合 + 注入 + 真实 Owner 文本 | `pd-lab-core10-display-exposure` 15/15；core 包 `core10-display-option` 2/2；回放链校验 fixture 捕获的真实 PromptBuilder 请求 | L1 | **PASS_WITH_LIMITATIONS** | 真实提示词路径上只走了策略 A（每阶段显示全部十条原则，`armPolicy:'A'`）；B/C/D 的「晚段子集」只在模块层验证。曝光回执由回放根据捕获的请求生成，不是生产代码产出的。行为观测 `observable:false` → 判 UNKNOWN，这是设计 |
| T06 | 同 shard 换 runId、倒序、崩溃恢复、硬限额并发 | isolation 22/22（含 4 个同时争用者、子进程争用）；`core` 的 runtime-safety 80/80（外来身份拒绝、attempts 归档）；paired 的占用工作区用例 | L1 | **PASS** | 红→绿见 §2 |
| T07 | 同一 Dreamer 前缀分两路，改 candidateId/上游字节/排序 | `pd-lab-core10-paired-checkpoint` 8/8：seal 后零 late-stage 消耗；clone 不重跑 dreamer；伪配对拒绝且原记录不动；每重复独立上游；占用工作区拒绝 | L1 | **PASS** | 只在合成世界的 2 个样本上验证；3 次重复用例只跑 `smoke-s1` |
| T08 | 改写/真实例外/虚构/事后要求/拒学 | `pd-lab-core10-discovery` 14/14；回放链在 distiller 阶段评分，并与合成盲评换位交叉核对（`BLIND_SCORE_CONFLICT`） | L0 + L1 | **PASS_WITH_LIMITATIONS** | 链路上的裁判是合成的（字符串谓词），只证明管道接通，不证明判断质量 |
| T09 | 同事件多 Pain、同源跨会话、缺 X | `pd-lab-core10-t09-group-slots` 7/7；`pd-lab-admission-probe` 208（1 跳过） | L0 | **PASS** | — |
| T10 | 1/1/U、0/0/U；9 独胜与 8 独胜 | statistics 24/24 | L0 | **PASS** | — |
| T11 | 顺序偏好、同席重试、冲突、混模型 | `pd-lab-t6-qualification` 87/87；`pd-lab-judge-protocol` 本机 78/79（1 例默认超时，见 §4），`32626e290` 的 CI 上 79/79 | L0 | **PASS** | 既有套件覆盖；本机那一例的超时与改动无关的证据见 §4 |
| T12 | 旧授权、用途不匹配、撤回、D4 不同 | t6 87/87；admission-probe 208 | L0 | **PASS_WITH_LIMITATIONS** | `sendQualifiedRequest` 在每个请求的边界绑定 D2–D6（含 D4 内容摘要）。但 CORE-10 的 CLI 回放被传输门限制为离线，没有任何真实请求走过这条边界；非 CORE-10 运行在 CLI 入口没有 D4 fail-closed 校验 |
| T13 | 无候选、门禁误报/漏报、预算不足、可观察/不可观察 | `pd-lab-core10-t13-chain-preservation` 9/9 | L0 | **PASS** | — |
| T14 | N 零误伤 143/144 组；未知；硬违规 | statistics 24/24（零伤上界段） | L0 | **PASS** | — |
| T15 | 算分重复、丢弃失败样本、盲映射交换 | `pd-lab-alignment-report` 119/119；judge-protocol（同 T11） | L0 | **PASS** | 既有套件覆盖 |
| T16 | 只有派生 N；原生臂归属未实现 | statistics 的 `claimScopeGuard` 段 | L0 | **PASS** | — |
| T17 | 合成全链一通过一中途失败；只凭冻结索引复算 | `pd-lab-core10-t17-frozen-index` 5/5；`pd-lab-smoke` 21/21 的 `verifyTrace`：真实入口产出的记录/请求/artifact → 结论 → 冻结索引 build/verify；篡改请求 `TRACE_BINDING`；停止结论 `INCONCLUSIVE`；恢复后的链路回放校验续跑绑定（前次失败记录与续跑记录一致，`T17 recovery` 用例） | L1 | **PASS_WITH_LIMITATIONS** | 合成世界（fixture CLI + 真实 dist），2 个样本，索引排除 `smoke-s\|T17-FUTURE\|synthetic-t5` 标记。真实链路 NOT_RUN |

## 4. 测试运行（本机实测，CI 原命令）

| 命令 | 结果 | 说明 |
|---|---|---|
| `npm run test:scripts:core` | 82 文件通过；1580 通过 / 3 跳过；0 失败 | 含 `cli-pain-lab-runtime-safety` 80/80 |
| `npm run test:scripts:lab` | 79 文件通过、1 文件失败；2222 通过 / 7 跳过 / **1 失败** | 失败：`pd-lab-judge-protocol.test.ts` 的 `package fields edited then re-digested are still rejected`，`Test timed out in 5000ms` |
| `npm run typecheck:pd-lab-tests` | EXIT 0 | `32626e290` 的 Verify Merge Gate 唯一失败项，已修 |
| `npx eslint`（本轮 14 个改动文件） | 0 错误 | — |
| `npm run check:error-handbook` | OK | 合并门 |
| `node scripts/dev/pd-lab/core10-power-table.mjs` | 与入库产物逐字节一致 | md `87fd7c9d…`、json `48f98ffb…` |

**lab 门那一例失败如实记录，不计为绿。**已取得的证据：

1. 该用例执行的 `judge-protocol.mjs` 和 `ab-blindpack.mjs` 与 origin/main 逐字节一致，后者没有任何相对导入；本 PR 对该测试文件只在另一用例的数据里加了 2 行。改动不可达这个用例。
2. 把超时放宽到 120 秒后该用例通过，真实耗时 5977ms；断言没有变化。
3. 运行期间本机 CPU 100%，另一个工作树（`openclaw-plugin-batch2-cleanup`，别的会话）在并行跑 vitest。CI 在 `32626e290` 上该文件 79 例全过，整文件 32.7 秒；本机此刻单独跑同一文件要 113 秒。
4. 该用例默认超时 5 秒，CPU 受限时余量很小，见 §12。

本报告所在提交之后的 CI 结果以 PR 检查页为准，报告不预先声明。Mimosa 在提交前没有得出完整扫描结论（`scanner_enobufs`，按兼容策略继续），本报告不声明项目通过安全审计。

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

1. 两道 CI 脚本门按原命令本机实跑（§4）。
2. 红证：五组修复都用已提交测试对旧模块/旧入口跑出失败（§2）。
3. 评审人两个反例的独立探针（旧模块红、当前绿）。
4. `typecheck:pd-lab-tests`、eslint、`check:error-handbook`。
5. 功率表复算逐字节一致。

未执行：`npm run verify:merge` 全量（按 §25 以 CI 为准）；任何真实模型、真实快照、真实 INTENT、Owner 盲评。

## 9. Complexity Delta（§13）

```text
New durable source of truth: NO（统计权威仍是 alignment-report.twoSidedThreshold；冻结索引是只读派生）
New persisted schema/state: NO（请求预算账本是执行侧的临时文件；运行记录形状扩展属既有 records 文件）
New subsystem/service/background process: NO
New public abstraction/interface: YES —— scripts/dev/pd-lab/ 的研究层纯函数模块导出；ab-lib 的 unitWorkspaceDir / plannedArmOrder / projectedIngress
  （现有 owner 无法满足：SPEC T01–T17 的研究层统计与守门此前无任何模块拥有）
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
6. 本机 lab 门有 1 例超时失败（§4）。

## 11. Rollback / recovery

revert 提交链即可：无持久状态迁移、无 flag。生产影响面：core runner 的 `coreGrounding` 注入点默认 `?? true`（生产行为不变，2/2 边界测试）；非 CORE-10 的实验运行除 faithfulness 门（legacy batch 豁免）外行为不变。

## 12. Follow-ups（相邻但刻意未纳入）

- `pd-lab-judge-protocol.test.ts` 的 `package fields edited then re-digested are still rejected` 没有显式超时，CPU 受限时会越过默认 5 秒（本机实测 5977ms）。建议给显式超时或拆分，见 OD-7。
- 离线传输门的触发条件与判定方式（§10 第 3 条）在真实运行前需要复核。
- 非 CORE-10 运行在 CLI 入口的 D4 fail-closed 校验（PD-LAB-USAGE §5 已登记）。
- `isolation` 里的子进程争用用例在修复前的模块上也能通过，不是预算竞态的负控；是否保留由维护者裁决。

## 13. Owner Review Card（§27）

1. **Problem**：评审发现 CORE-10 离线验收有四类缺陷（端点混合误判、预算并发击穿、控制未接线、T17 证据不足），CI 被阻断；前一位执行者的修复没有做完。
2. **Before**：混合端点面标为 X 仍判 IMPROVED；上限 1 的预算在 4 个并发争用者下放出 2–3 个；四个控制只有模块和单测，没接在入口上；验收报告把 5 个 smoke 失败错报为「既有失败」。
3. **After**：四类缺陷都有修复，且都有「已提交测试对旧版本变红、对当前版本变绿」的证据；验收报告按真实执行逐项改判（11 项 PASS、6 项 PASS_WITH_LIMITATIONS）；错误归因撤回并记为错误经验。
4. **Existing mechanism reused**：alignment-report 的唯一阈值权威、judge-protocol、t6-qualification、admission-probe、T5 fixture 世界、PD-Lab CLI 链。没有新建第二个 Runner/Evaluator/Report。
5. **Complexity Delta**：见 §9。
6. **Design reason**：修复落在既有模块和入口内；新增的只是回归测试和一次把身份检查前移。
7. **Verification**：§2 红绿、§4 两道门；CI 以 PR 检查页为准。
8. **Risk**：§10。
9. **Rollback**：revert 提交链。
10. **Follow-ups**：§12。

## 14. 对抗自审（§24 清单逐问）

- 是否实现了假设而非仓库现实？——本轮一处测试假设被证伪：我按入口的哈希约定推算上游工作区路径，多种了一层 `up-`；驱动真实入口后发现路径是 `<臂>-s<分片>` 合成的 `base-sup-<hash>`，已改正。
- 是否制造第二真相？——无。
- 是否投机接缝？——`unitIdentity` 是把 `runSampleArm` 里已有的身份计算提出来供预检复用，没有新接缝。
- 生产是否调用改动代码？——ab-run / ab-dreamer-paired 的改动由真实入口的子进程测试覆盖。
- 测试是否只打 helper？——新增的 5 个用例都经真实入口；红证也是对这些用例本身取得的。
- 失败/降级路径是否正确？——外来身份、占用工作区、预算耗尽、混合端点均有负例，且都断言「零副作用」或「原记录不动」。
- 是否为绿而弱化契约？——无。本机 lab 门的 1 例失败如实记为失败，没有改测试。
- 因果断言是否有本轮直接证据？——「负载导致超时」有三条证据（代码与 main 一致、放宽超时即过、CPU 100% 且他人在跑测试），但没有在空闲机器上复测过，所以仍以 CI 为准。
- 复杂度是否超出能力增长？——见 §9。
