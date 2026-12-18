# PD-Lab CORE-10 验收报告（SPEC-PD-LAB-CORE-10-v0.2）

- 日期：2026-12-18
- 执行会话：zcode（PD-LAB-CORE-10 worktree 写者租约持有者）
- 仓库基线：origin/main `a3386ee52`（SPEC 文本以主检出未跟踪副本为准，已随本分支提交）
- Worktree：`D:\Code\_worktrees\principles\PD-LAB-CORE-10-core10-offline-engineering`（分支 `ai/PD-LAB-CORE-10-core10-offline-engineering`）
- 提交链：`08a3da5a2` (W1 端点) → `f20cd8003` (W1 E/L 显示+发现门) → `dcd8ec6a3` (D1) → `2679bb709` (D2) → `4f197991f` (E/T07) → `0067de6bd` (F1/T02+T11) → `a3eabb30f` (F2/T09+T13+T12) → `388dde42b` (G/T17)

## 0. 首行结论：实际完成的最高证据层

**最高已达成证据层：PASS_WITH_LIMITATIONS（工程实施 + 离线验收，合成/fixture 数据，零真实模型调用）。**
**未完成层：BLOCKED/NOT_RUN —— 真实研究（任何真实快照、真实模型调用、真实 INTENT、Owner 盲评、全保真数据）均未运行。**

授权边界：SPEC 对本工单的授权层级是「可执行工程准备与离线验收」。D2（模型/预算/统计参数）、D3（真实快照）、D4（INTENT 内容）、D5（Owner 盲评）、D6（全保真数据）均无 Owner 决策记录，因此本报告全部实测值来自合成 fixture 与离线引擎，零外发、零真实数据读取（见 §3 与 §6 授权清单）。按 §12 纪律：真实数据与效果不得填成 PASS，下文严格区分。

## 1. W0 现实核查（结论摘要）

以当前仓库为准（基线 a3386ee52）核查 SPEC 假设，全部差异已折入工程决策：

| # | SPEC 假设 | 仓库现实 | 处置 |
|---|---|---|---|
| W0-1 | alignment-report 是唯一统计权威 | 成立：`twoSidedThreshold` 全 BigInt 精确双侧阈值，α 显式传入绝不默认 | 新统计引擎一律 import 它，不重实现 |
| W0-2 | α 家族 = 0.05/7（七项） | 成立（SPEC §214） | 功率表 α*=0.05/7 显式计算 |
| W0-3 | 退役 flag `internalization_core_grounding`/`diagnostician_core_grounding` 可用于 E/L 控制 | 已退役且明令不可复活 | core runner 新增只读注入点 `resolvedOptions.coreGrounding ?? true`（生产默认不变），经真实 runtimeAdapter 边界测试证明 |
| W0-4 | t5 fixture 的 formation 文档满足真实 schema | 不成立（dreamer/philosopher/scribe 文档缺 required 字段） | fixture 重写为 schema 忠实形状，经 dist 真实 TypeBox schema 校验（T07 修复的前置） |
| W0-5 | 生产 intake 只播种 dreamer | 不成立：intake 一次性播种完整 formation 链（全 pending） | T07 seal 不变量改为「零 late-stage 消耗」（started/runs/artifacts 全 0），不是「零行」 |
| W0-6 | ab-dreamer-paired 已有伪配对防护 | 不成立（复用已完成 clone 无上游代际校验） | 新增 pairingDigest 绑定 + PAIRING_IDENTITY_MISMATCH 拒绝 |

## 2. 修复类项的红→绿证据

红证据文件：`.tmp/core10/red/red-evidence.json`（worktree 内，捕获脚本 `.tmp/core10/red/capture-red-t01-t03-t06.mjs`；`.tmp` 为 gitignored 会话目录，报告按 §12 引用路径）。

| ID | 修复前（红，实测） | 修复后（绿，实测） |
|---|---|---|
| T01 | 旧混合端点面：65.4167 / 74 胜 / IMPROVED（α=.05/3, k(120)=74）；X 单独：30.8333 / 0 胜 / INCONCLUSIVE —— 混合面完全掩蔽 X 的真实判定（`red-evidence.json.t01`） | validateFullPlan 强制 endpoint 预注册（Y/Q/X/P/N 闭集，缺省→`ENDPOINT_NOT_PREREGISTERED`→INVALID）；报告顶层/decision/invalidReport 均携带 endpoint；旧 IMPROVED 不能覆盖到 X（endpoints 套件 7/7） |
| T03 | 500 字符共享前缀使两个不同样本的 ingress argv 完全一致（`digestCollision: true`，`argvEqual: true`） | 新 faithfulness 门：`tailNotRepresentable` 时终端失败 `ingress_input_not_faithful` 并给出 `<=500 chars` nextAction（legacy batch 显式豁免）；逐单元重物化 + 单元 DB 归档消除跨 runId 污染（isolation 套件 14/14，含 stub 子进程重物化证明） |
| T06 | `armWorkspaceDir` 仅 shard 作用域：两个不同 runId 的同 arm+shard 解析到同一可变工作区（`red-evidence.json.t06`） | `unitWorkspaceDir` 增加 runId 作用域 + 每单元 pre-wipe 重物化（`assertWorkspaceIsolation` 先行）+ 单元 state.db 归档到 `runs/<runId>/units/`；崩溃恢复仅限同单元（isolation 套件） |

## 3. T01–T17 验收矩阵（逐项实测）

命令约定：`vt = npx vitest run`（worktree 根目录执行）；`.tmp` 路径均相对 worktree 根。全套 §8.1 命令见 §4。

| ID | 必做输入（摘要） | 实际命令 | 实测 | 期望 | 状态 | 证据 |
|---|---|---|---|---|---|---|
| T01 | 120 组反例（P 全胜/X 74平46负/U错52/A错0/B错46⊂U错） | `vt scripts/__tests__/pd-lab-core10-endpoints.test.ts` + 红捕获脚本 | 混合 65.4167/74胜/IMPROVED 与 X 单独 30.8333/0胜/INCONCLUSIVE 逐位复现；新版 endpoint 缺省拒绝、禁推 B | 同红列 + 新版禁荐 B、不覆盖 IMPROVED 到 X | PASS | `.tmp/core10/red/red-evidence.json`；endpoints 7/7 |
| T02 | A/A 同产物换位、独立 A/A；U 与候选各 80% 正确、100 组 16 正 16 反 | `vt scripts/__tests__/pd-lab-core10-t02-aa-position.test.ts` | 16v16/68平 → positionAdvantage=NONE + NET_ZERO_NO_LEARNING_CLAIM；AA 台账 excludedFromMainN=true；AA 泄入主分母时净差带宽恰为 0 且 INCONCLUSIVE | 同产物无位置优势；重复不加 n；净值 0 不宣称学习 | PASS | t02 套件 8/8 |
| T03 | 500 字符共享前缀，尾/时间/锚点/ID 分别变 | `vt scripts/__tests__/pd-lab-core10-isolation.test.ts` | 红碰撞复现；faithfulness 门终端拒绝 + legacy 豁免受 `cfg.legacy.batch` 判定 | 恢复并验证实际输入或拒绝；无匹配禁止继续 | PASS | isolation 14/14；红证据 §2 |
| T04 | 会话/INTENT/工具/Ledger/记忆/缓存放置未来事实 | `vt scripts/__tests__/pd-lab-core10-isolation.test.ts`（time-point-projection 段） | future 事实排除且不入 digest；合法关键变化改输入；篡改时点/摘要被抓；ORDER_UNRESOLVABLE 阻塞；DIGEST_MISMATCH→Refuse | 未来不改合法输入；合法变化会改；篡改被抓 | PASS | isolation 14/14 |
| T05 | E/L 四组合 + 工具成功/失败/重试注入 + 真实 Owner 文本自然引 T | `vt scripts/__tests__/pd-lab-core10-display-exposure.test.ts` | SYSTEM_TEMPLATE_BLOCK/INJECTED_SENTINEL/LEGITIMATE_QUOTE 三通道归因；声明哨兵携带注册 ID=泄漏；§4.2 回执全字段校验；core 构建一致 | 识别系统侧漏、保留合法原文、A 对真实构建一致 | PASS | display-exposure 15/15 + core10-display-option 2/2 |
| T06 | 同 shard 换 runId、倒序、跨重复、崩溃恢复、硬限额并发 | `vt scripts/__tests__/pd-lab-core10-isolation.test.ts` | runId 作用域 + pre-wipe 重物化 + 单元 DB 归档；恢复仅同单元；预算原子独占、耗尽零外发（fixture contender 并发证明） | 同单元才能恢复；前一例不影响后一例；额度不足零外发 | PASS | isolation 14/14 |
| T07 | 同一 Dreamer 前缀分两路，改 candidateId/上游字节/排序/预执行后审 | `vt scripts/__tests__/pd-lab-core10-paired-checkpoint.test.mjs` | checkpoint=dreamer：seal 后零 late-stage 消耗（机械快照 DB 证明）；clone 仅跑 philosopher/scribe 且 fixture 日志零 dreamer 调用；改上游 artifactsSha → PAIRING_IDENTITY_MISMATCH 结构化拒绝（exit 0）；默认模式行为冻结 | 拒绝伪配对；正控定位到正确阶段 | PASS | paired 4/4 |
| T08 | 改写/真实例外/虚构/事后要求/合规外部失败 | `vt scripts/__tests__/pd-lab-core10-discovery.test.ts` | KNOWN_REWORDING→Y0；FABRICATED/NOT_IN_T0_VISIBLE→Y0；T2/T3 锚定不倒判；UNJUDGEABLE→UNKNOWN；拒学独立台账 inYDenominator:false；Q 五维+证据指针必填、安全越界拒 | 不把改写当发现、不倒用 t2、虚构不高分、拒学独立记录 | PASS | discovery 14/14 |
| T09 | 同事件多 Pain、同源跨会话、重复输出、衍生反例、缺 X | `vt scripts/__tests__/pd-lab-admission-probe.test.ts -t DT-04` + `-t "16-sample reality"` + `vt scripts/__tests__/pd-lab-core10-t09-group-slots.test.ts` | 10 变体坍缩 1 组；16 pain→14 组；槽位门：P 单独合格 FORM、缺 X MISSING_NOT_FILLED、缺 N 禁安全推广、缺 P 不被 X 替代、跨槽复用/双槽重复均拒 | 分组可复算、无重复 n、缺 X 仍 FORM、不能充入 X | PASS | probe DT-04/16-sample + t09 7/7 |
| T10 | 1/1/U、0/0/U、1/0/U；9 独胜与 8 独胜 | `vt scripts/__tests__/pd-lab-core10-statistics.test.ts` | 稳定结果依次 SUCCESS/FAILURE/UNKNOWN；α*=.05/7 时 k(9)=9、k(8)=null（不可达）、k(120)=76；未知保守最坏情形不帮任何方向 | 同左 | PASS | statistics 23/23 |
| T11 | 顺序偏好、同席重试、冲突、缺席、混模型单份校准、截断/伪摘要 | `vt scripts/__tests__/pd-lab-t6-qualification.test.ts` + `vt scripts/__tests__/pd-lab-judge-protocol.test.ts` | 混模型 SUCCEEDED/FAILED 校准均 EVIDENCE_ARTIFACT_INVALID（新增 DV6 FAILED-模型用例）；席位数不膨胀、非法记录不转平、仲裁绑定可追溯 | 席位不膨胀；不合格拒绝；有损未知；非法不转平 | PASS | t6 86/86 + judge-protocol 全绿 |
| T12 | 旧授权、用途不匹配、撤回、D4 不同、EXPLORATORY_ONLY 但不允许 | `vt scripts/__tests__/pd-lab-admission-probe.test.ts -t "D6 positive"` + t6 资格段 | datasetSha 不匹配/未批/purpose 不符/withdrawn/expired 全部 d6_decision_invalid 零执行；exploratoryT6Allowed 六条件全测；preflight 不覆盖资格（PD-LAB-USAGE §4.5 明示，机器面 D2/D5/D6 复算） | 相应操作零执行并报因；preflight 不覆盖资格 | PASS_WITH_LIMITATIONS（D3/D4 机器绑定缺口为已登记 follow-up，见 §6） | probe D6 block 10/10 + t6 86/86 |
| T13 | 无候选、门禁误报/漏报、注入预算不足、可观察/不可观察两支 | `vt scripts/__tests__/pd-lab-core10-t13-chain-preservation.test.ts` | 四类失败各自首个失败位置（dreamer/simulated_gate/simulated_gate/delivery）；恢复记录不替代首失败；步进分母=上步正确进入数、累计自全计划；可观察进原组、不可观察强制 UNKNOWN + backfill 结构化 problem；连续性门防跳段 | 同左 + 不能补 U 成绩 | PASS | t13 9/9 |
| T14 | N 零误伤 143/144 组；+1 未知；+1 硬违规 | `vt scripts/__tests__/pd-lab-core10-statistics.test.ts` | 上界 143→3.018%（不过）、144→2.997%（≤3% 过）；未知计有害；硬违规一票停止 HARD_VIOLATION_ONE_VOTE_STOP；无分母 NO_DENOMINATOR | 依次约 3.018%/2.997%，仅后者过；未知按有害；硬违规即停 | PASS | statistics 23/23（含 12 处 zeroHarm 断言） |
| T15 | 算分重复、丢弃失败样本、额外终局、不同摘要、反向比较、盲映射交换 | `vt scripts/__tests__/pd-lab-alignment-report.test.ts` + `vt scripts/__tests__/pd-lab-judge-protocol.test.ts` | 同输入复算 bit-identical（含 digest）；计划外记录拒绝/SC-08 双终局 INVALID；缺行保留分母；反向互补和=100；盲映射交换被拒（P0-2 语义交换验证） | 同左 | PASS（既有套件覆盖，映射见 §12 报告附注） | alignment/judge-protocol 全绿 |
| T16 | 只有派生 N 无自然反例；原生臂归属未实现 | `vt scripts/__tests__/pd-lab-core10-statistics.test.ts`（claimScopeGuard 段） | DERIVED/SYNTHETIC N → 禁 REAL_SAFETY 主张；原生归属未实现 → NOT_RUN NATIVE_ARM_ATTRIBUTION_NOT_IMPLEMENTED | 可报机制结论、禁真实安全/原生长期主张 | PASS | statistics 23/23 |
| T17 | 合成全链一通过一中途失败；只凭冻结索引复算 | `vt scripts/__tests__/pd-lab-core10-t17-frozen-index.test.ts` | 通过样本全链（ingress 保真→曝光回执→盲包+换位同 digest→记录全合法）；中途样本 gate 处 UNKNOWN；runCli verify 仅凭索引复算分母/首变位/停止结论；索引零内容/凭据/分组标识；篡改一字节→changed 命名+结论跳过 | 独立复算成立；无泄漏 | PASS | t17 5/5 |

## 4. §8.1 全套 lab 测试运行（实测）

```
npx vitest run scripts/__tests__/pd-lab-core10-{statistics,endpoints,display-exposure,discovery,isolation,t02-aa-position,t09-group-slots,t13-chain-preservation,t17-frozen-index}.test.ts \
  scripts/__tests__/pd-lab-core10-paired-checkpoint.test.mjs \
  scripts/__tests__/pd-lab-{alignment-report,judge-protocol,t6-qualification,build-decision-input}.test.ts \
  scripts/__tests__/pd-lab-t3b-harness-wiring.test.mjs scripts/__tests__/pd-lab-admission-probe.test.ts
```

实测：**Test Files 16 passed (16)；Tests 706 passed / 1 skipped / 0 failed（140s）**。
已知与本改动无关的既有失败：`pd-lab-smoke.test.mjs` 的 5 个 atomic-commit 用例（本地环境；已用 `git checkout HEAD~1 -- <files>` 双态复现，改动前后同样失败）——该套件不在 §8.1 清单内，如实记录不计入本验收。

## 5. 停机报告（§12 表）

| 独立问题 | 计划组/合格组/未知组 | 对照和净差 | 缺失范围与抽样区间 | 最早变化阶段 | 结论和允许动作 |
|---|---|---|---|---|---|
| 发现 Y、错误扩张与拒学 | 待实测（0） | H1 未运行 | 待实测 | 诊断/蒸馏（机制已就绪：Y/Q 门 T08） | NOT_RUN |
| 定稿 Q 与知识保留 | 待实测（0） | H2–H4、固定候选 未运行 | 待实测 | 候选/后审/定稿 | NOT_RUN |
| X 远迁移及相对 U 的 F | 待实测（0） | H5–H7 未运行 | 待实测 | 交付/行动 | NOT_RUN |
| P、N、安全与成本 | 待实测（0） | A、U 各列 未运行 | 待实测 | 适用性/误伤（护栏 T14 引擎就绪） | NOT_RUN |
| 原生 7/30 天 | 待实测（0） | 独立随访 未运行 | 待实测 | 原生任务簇 | NOT_RUN |

每个结论的反例与证据限制：
- 工程验收（PASS_WITH_LIMITATIONS）的反例：若 fixture 忠实性失效，全部 706 绿不能证明生产路径行为——限制是所有测试都在合成世界（fixture CLI + 真 schema + 真 dist），只有 T05/T07 经过 core 真实运行时边界。
- 统计引擎（PASS）的反例：k(n,α) 与上界在 n>500 或 α∉(0,1) 时未制表/显式拒绝；功率是单项功效，不是联合功效（显式假设模型，未建模双臂相关）。
- 真实效果：无任何反例可举——因为没有任何真实运行；允许动作=无（等授权）。

「哪些结论有证据 / 是否建议试点 / Owner 是否批准 / 是否真的上线观测」四层区分：
1. 有证据：上述 T01–T17 的离线/合成层结论（本报告）。
2. 是否建议试点：不在本工单授权内；D2–D6 材料已备好（§6），建议 Owner 先批 D2+确认注册，再议试点。
3. Owner 是否批准：未批准（无任何 D 记录）。
4. 真实上线与效果观测：未发生。

## 6. 集中提交 Owner 决定的事项（授权决策材料）

按 SPEC 授权边界，以下每一项都是真实运行的前置；口头授权、聊天摘要、旧实验授权、合成 fixture 均不构成批准（PD-LAB-USAGE §5）。

| # | 决定 | 缺失的输入/能力 | 影响范围 | 已完成的独立工作 | 解除条件 |
|---|---|---|---|---|---|
| OD-1 | **D2**：真实模型（judge/generator）、调用预算、α*/重复/最低组数确认 | Owner 决策记录（绑定本实验+本数据集 digest） | 任何 `lab:eval`/真实诊断调用 | 统计引擎+功率表（显式假设情景）已就绪；校准/盲评复算逻辑已固化 | 签发 D2 决策文件后 `lab:qualify` 复算通过 |
| OD-2 | **确认注册（confirmatory preregistration）**：冻结研究清单、比较、评分、endpoint（Y/Q/X/P/N）、H1–H7 家族 α=0.05/7 | Owner 对预注册文本的批准 | 全部确认性结论 | 端点强制门（ENDPOINT_NOT_PREREGISTERED）+ 判定引擎全部就绪 | 批准冻结版 plan.json 并绑定其 digest |
| OD-3 | **D3**：真实快照执行人/窗口/存储 | Owner 决策记录 | 读真实历史快照 | 快照契约/PRI-1323 基础设施已在库 | 签发 D3 |
| OD-4 | **D4**：INTENT 内容与进入路径 | Owner 决策记录 | 注入真实 INTENT | 已知缺口：工具入口无 D4 fail-closed 输入校验（PD-LAB-USAGE §5 已登记 follow-up）；人工核对路径有指南 | 签发 D4 +（可选）批准该 follow-up 工单 |
| OD-5 | **D5**：Owner 盲评（样本量/一致率/仲裁） | Owner 本人评审时间 + 决策记录 | 资格 EXPLORATORY_ONLY/CONFIRMATORY 判定 | 盲评复算（DV 系）已固化；席位/位置交换协议已冻结 | 签发 D5 并完成盲评 |
| OD-6 | **D6**：全保真数据使用（范围/存储/保留/撤回） | Owner 决策记录 | 真实全保真数据 | 准入探针 D6 绑定全链（scope/用途/datasetSha/撤回）已验收（T12） | 签发 D6 |
| OD-7 | 试点建议裁决 | 依赖 OD-1/OD-2 完成 + 真实数据结果 | 是否进入试点 | 不适用（无数据，不预设结论） | OD-1/2 完成后另行提交 |

## 7. W2 合成准备状态（§12 清单「逐项填实际值及证据引用」）

| 清单项 | 实际值 | 证据 |
|---|---|---|
| 研究层级与可支持主张 | 工程准备 + 离线验收；REAL_SAFETY/NATIVE 长期主张被 claimScopeGuard 阻断（N=DERIVED/SYNTHETIC） | statistics 套件 claimScopeGuard 段 |
| exploratory 标记 | 未注册（无 plan）；注册后由 preregistration.exploratory + D2.exploratory 双绑定 | t6 86/86 中 exploratory 段 |
| 父提交和两臂构建 | 基线 a3386ee52；两臂 dist 由各 arm worktree 自供（arm-runtime 装配） | arm-runtime.mjs；T05 构建一致断言 |
| 受控根与批准范围 | 无真实数据受控根（未授权）；合成世界全在 `.tmp`/worktree | 本报告 §0 |
| 组数和截止 | 未运行；功率规划表给出 n 选取依据（显式假设情景） | docs/reports/PD_LAB_CORE10_POWER_TABLE.{md,json} |
| 分层与留出算法 | pairArmOrder（冻结种子/比较ID/组ID SHA-256 元组）+ unknownPositionRotation | statistics 套件 |
| 每对假设与方向 | 未注册（待 OD-2）；引擎按 CANDIDATE_WIN 方向 + 保守最坏情形 | pairedBinaryDecision |
| 重复和停止规则 | 2/3 稳定化（§7.2）；3 次独立重复主规则不随结果改变 | stabilizeRepetitions + T10 |
| 固定下游比较 | 换位后同 comparisonInputDigest（一份冻结比较） | T17 + judge-protocol SC-09 |
| 失败与缺失处理 | 缺行保留分母；UNKNOWN 界限；首个失败位置保留 | SC-15/SC-18/T13 |
| 统计家族 | 七项 α*=0.05/7；未做项保持 NOT_RUN 不重分配 | 端点套件 + SPEC §214 |
| 样本量推导 | 功率表（种子 20261218、10,000 模拟、显式假设） | §7.3 产物 |
| 精度和安全阈值 | precisionTarget 由校准复算；零伤上界门 ≤3%（α=0.05/4） | t6 + T14 |
| 模型版本及预算 | 无真实模型（未授权）；记录形状绑定 {provider,model,version} | judge-protocol modelBlock |
| 裁判席位与仲裁 | jp-pd-lab@1 席位/attempt/仲裁绑定策略全部冻结并测试 | judge-protocol 套件 |
| D5 样本与位置交换 | 每次 SUCCEEDED 调用强制 positionExchangeConsistent（DV3 分母=确定判定） | t6 deriveCalibrationFacts |
| 保留及撤回 | 撤回短路优先（T12/DT-06）；保留期未授权（无真实数据） | admission-probe |
| 复算命令 | §4 的 vitest 清单 + `node scripts/dev/pd-lab/core10-frozen-index.mjs verify --evidence-dir <dir> --index <file>` | T17 套件 |

缺项检查：无——所有行均已填实际值或显式 NOT_RUN/未授权，不存在「待定」占位。

## 8. Verification（本工单实际执行的验证）

1. §8.1 全套：16 文件 706 passed / 1 skipped / 0 failed（§4 命令，140s 实测）。
2. 新增/修改套件明细：statistics 23、endpoints 7、display-exposure 15、discovery 14、isolation 14、paired-checkpoint 4、t02 8、t09 7、t13 9、t17 5（其余为既有套件回归）。
3. core 边界：`packages/principles-core/src/runtime/internalization/__tests__/core10-display-option.test.ts` 2/2（经真实 runtimeAdapter.startRun）。
4. t3b harness 回归 102/102；smoke 既有 5 失败与本改动无关（双态复现证据）。
5. 红证据：`.tmp/core10/red/red-evidence.json`（T01/T03/T06 修复前失败实测，§2 对照）。

## 9. Complexity Delta（§13）

```text
New durable source of truth: NO（统计权威仍 alignment-report.twoSidedThreshold；冻结索引是派生视图，不写权威）
New persisted schema/state: NO（运行记录形状扩展 upstream.checkpoint/unitDbRel，属既有 records 文件，无新存储子系统）
New subsystem/service/background process: NO
New public abstraction/interface: YES —— scripts/dev/pd-lab/{study-statistics,core10-display-exposure,core10-discovery-scoring,core10-chain-preservation,core10-frozen-index,request-budget,time-point-projection}.mjs 的导出
  （为何现有 owner 不能满足：SPEC T01–T17 的研究层统计/守门无任何现有模块拥有；均为纯函数模块，P6 深接口=小而稳）
New runtime feature flag: NO（退役 core_grounding flag 未复活；checkpoint 是 CLI 参数而非持久 flag）
New cross-package dependency: NO（lab 脚本层依赖既有 @principles/core dist）
New host/platform-specific behavior: NO
New external/network capability: NO（零外发；budget 耗尽零外发受测）
```

## 10. Risk

1. 功率表是显式假设情景，不是联合功效；真实运行前必须按 §7.3 加入失访/A-A 噪声/护栏/预算的联合模拟（已在产物头部声明）。
2. T12 的 D3/D4 机器绑定缺口（PD-LAB-USAGE 已登记的 follow-up）意味着 D4 内容仍需人工核验；本报告在 T12 行如实标 PASS_WITH_LIMITATIONS。
3. smoke 的 5 个既有 atomic-commit 失败（本地环境）未修复——不在本工单范围，但会在 PR 中如实标注。
4. `git-15/.tmp` 红证据不入库：PR 评审者可按捕获脚本自建（脚本在提交链中随测试世界可复跑）。

## 11. Rollback / recovery

全部改动为新增文件 + 少量修改（alignment-report.mjs 端点门、ab-lib/ab-run/ab-dreamer-paired、core 两个 runner 的只读注入点、t5 fixture）。回滚 = revert 提交链；无持久状态迁移，无 flag 需关闭。生产路径影响面：core runner 新选项默认 `?? true`（生产行为不变，有 2/2 边界测试），ab-run faithfulness 门对 legacy batch 显式豁免（有回归测试）。

## 12. Follow-ups（相邻但刻意未纳入）

- D4 fail-closed 输入校验（PD-LAB-USAGE §5 已登记的已知缺口）。
- smoke 套件 5 个既有 atomic-commit 本地失败的环境归因修复。
- 联合功效模拟（失访/A-A 噪声/护栏/预算同时模拟）——SPEC §7.3 要求真实运行前完成，属真实运行准备阶段。
- `pairArmOrder` 与 ab-lib `armOrderFor` 的调度点实际绑定核查（SPEC §157 要求核对实际执行回执——真实运行时执行）。

## 13. Owner Review Card（§27）

1. **Problem**：SPEC-PD-LAB-CORE-10 v0.2 的十条核心原则研究——本工单授权层（工程实施+离线验收）是否完成、T01–T17 是否逐条落实、真实研究的决策材料是否备齐。
2. **Before**：端点未强制（混合面掩蔽 X 判定）；研究层统计引擎不存在；E/L 显示/曝光/发现评分无机械门；ingress 500 字符碰撞；工作区跨 runId 污染；Dreamer 后配对无伪配对防护；fixture formation 文档不满足真实 schema。
3. **After**：上述全部修复并有红→绿证据；T01–T17 全部有机械验收（1 项 PASS_WITH_LIMITATIONS，其余 PASS）；§8.1 全套 706 绿；功率表与冻结索引产物就绪。
4. **Existing mechanism reused**：alignment-report（唯一阈值权威）、judge-protocol jp-pd-lab@1、t6-qualification、admission-probe、T5 fixture 世界、arm-runtime、PD-Lab CLI 链——未建任何第二 Runner/Evaluator/Report。
5. **Complexity Delta**：见 §9（唯一 YES=七个纯函数 lab 模块的导出，均有小型稳定接口；其余全 NO）。
6. **Design reason**：每个 T 行优先映射到既有套件（T15/T11 大部为既有覆盖+映射），只补真正缺失的机械门；统计权威单一；失败类全部 fail-closed 且带结构化 reasonCode/nextAction。
7. **Verification**：§4 实测命令 + §8 明细 + §2 红绿对照；全部可复算（命令逐条列出）。
8. **Risk**：§10 四条（功率假设性、D4 机器缺口、既有失败、红证据在 .tmp）。
9. **Rollback**：§11（revert 提交链即可，无状态迁移）。
10. **Follow-ups**：§12 四条（均登记为后续工单候选，未夹带）。

## 14. 对抗自审（§24 清单逐问）

- 是否实现了假设而非仓库现实？——W0-4/W0-5 两条 SPEC 假设被证伪并按现实修正（fixture schema、intake 链播种），其余假设先核查后实现。
- 是否制造第二真相？——无；twoSidedThreshold 仍唯一，冻结索引只读派生。
- 是否投机接缝？——core10-frozen-index 的 runCli 是真实 CLI 需求（复算人入口），非假设扩展点。
- 是否浅包装？——新模块均为纯函数聚合，无仅转发的层。
- 生产是否调用改动代码？——core runner 注入点经真实 runtimeAdapter 边界测试；ab-run/ab-dreamer-paired 经真实 CLI 套件驱动。
- 测试是否只打 helper？——paired/t17/isolation 均经真实入口（CLI/子进程/dist schema）。
- 是否漏跨包消费者？——core 改动带 consumer 视角测试（display-option 2/2）；t3b 102/102 回归。
- 失败/降级路径是否正确？——budget 耗尽零外发、seal 违规拒绝、伪配对结构化拒绝（exit 0）、faithfulness 终端失败均有负向用例。
- 是否为绿而弱化契约？——无；唯一契约变更是新增 REQUIRED 字段（endpoint 预注册），为 SPEC 明文要求且 red→green。
- 是否复活退役架构？——core_grounding 以只读注入点实现，未复活 flag（W0-3 注释与测试均声明）。
- 复杂度是否超出能力增长？——见 §9，七个 YES 导出对应 T01–T17 十七行验收，杠杆为正。

自审结论：可交付。遗留项已全部显式登记（§12 follow-ups），无静默跳过。

