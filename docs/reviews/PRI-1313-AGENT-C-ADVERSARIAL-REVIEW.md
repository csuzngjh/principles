# PRI-1313 — Agent C 独立对抗性复审（Adversarial Review）

> **状态**：FINAL · 日期：2026-11-30
> **复审人**：Agent C（独立复审，未参与实现）
> **复审对象**：worktree `ai/PRI-1313-pd-cae-stage-1a-07`，HEAD `45f750fd9`，base `9843effa8`（diff 43 文件，全部位于 tests/golden-trajectory + docs/reviews + .gitignore 三行豁免）
> **权威契约**：`docs/reviews/PD-CAE-STAGE1A-REPLAY-CONTRACT.md`（§3 真值标签 / §4 三值语义 / §5 顺序 / §5.5 评测模式 / §6 归因 / §7 宿主证据 / §10 评测结果 / §12 已登记缺陷 R1–R9）
> **复审方式**：全量阅读 oracle/generator/spec/results/docs + 生产源码抽查（rule-host-input-builder.ts、tool-semantics、production-rulehost-gate.ts、behavior-history 调用链）+ 自行运行完整性校验（sha256、确定性再物化、密封校验、两个测试边界的 compare-mode 实跑）。**除本文件外未修改任何文件。**

---

## 0. 最终结论

## **READY_WITH_CAVEATS**

核心交付（oracle 基础设施、25 变体语料、密封 holdout、已提交 results、完整性链）经独立验证**成立**；两条规则级发现（F-1/F-2）经对抗性裁决确认为**真实规则语义缺口**而非真值标签错误。Caveats 集中在**尚未提交的评测报告文档的数字错误**（C-1，提交前必须修正）、**catalog §7.4 与 generator 行为矛盾**（C-2）、**降级轴变体的陈旧 assumptionGrants**（C-3）。无 BLOCKING 发现。

| 发现 | 严重度 | 一句话 |
|---|---|---|
| C-1 | **MAJOR（提交前必须修正）** | 未入库的 `PRI-1313-EVALUATION-RESULTS.md` 多处数字与已提交 results 文件矛盾（§5.1 unknown-preserved 7→实为 6；§5.2 dev 3→实为 2；§3 hosts codex 5→实为 4、openclaw 6→实为 7；§8 分解 9≠11；§15.4 指向不存在的 corpus-manifest hosts 字段） |
| C-2 | MINOR | Catalog §7.4 声称"generator 不得为无绑定基座发明 ruleUnderTest"，但 generator 实际默认绑定 probe-retry-block-v1（已提交的 m-s2/m-e4 envelope 可证） |
| C-3 | MINOR | m-e2 / m-o2（dev）的 assumptionGrants 原样继承基座（含 identity-assumed / attribution-assumed），与各自"该轴即被降级、不可假设"的裁决自相矛盾（m-s1 已有正确先例） |
| C-4 | MINOR | mutation oracle 从不评估 evidence 层期望（`assertEvidenceExpectations` 未接入），evidence 层期望从基座克隆且存在潜伏矛盾（m-e3）；R3 伪 no 的具体值未进入已提交 artifacts |
| C-5 | OBSERVATION | HOLDOUT-FROZEN.json 引用 `docs/reviews/PHOLDOUT-PROTOCOL.md`（文件名笔误） |
| C-6 | OBSERVATION | corpus-manifest.json headSha=828405dc 是物化前提交（物化发生于工作区、提交于 e2d6a7fee 之前）；digest 本身 25/25 全部验证通过 |
| C-7 | OBSERVATION | Windows 环境限制经本机实跑复现并被正确限定范围（host-runtime 边界 only；OpenClaw 边界在 Windows 上 2/2 PASS） |
| C-8 | OBSERVATION | 快照钉粒度不含 gateDecision/unavailableReason/factsPosture |
| C-9 | OBSERVATION | holdout 密封是"纪律+digest"而非 git 保密：含 GT 的 holdout-spec.json 在冻结标记**之前**（e2d6a7fee）已入库 |

---

## 1. 独立完整性验证（本人亲自运行，非引用实现方报告）

### 1.1 语料 manifest digest 校验 — **PASS**

对 `mutation-corpus/corpus-manifest.json` 的全部 25 条 `perFileSha256` 逐条以本机 sha256 重算比对：**25/25 匹配，0 mismatch**；`devSpecSha256` / `holdoutSpecSha256` / `holdoutManifestSha256` 三个顶层 digest 亦全部匹配当前文件字节。磁盘 generated/ 目录恰好 25 个 JSON，无多余、无缺失。

### 1.2 Holdout 密封校验 — **PASS**

按 `PRI-1313-HOLDOUT-PROTOCOL.md` §3 的原命令自行运行：

```
holdout seal OK 1 20d3c960356369f51ddb933ca5374065ba81511ab96ee14aace147467274de3c
holdout variant set OK: 7
```

manifest digest = 冻结记录（HOLDOUT-FROZEN.json `implementationFreeze.holdoutSpecSha256Hex`）= 协议文档 §2 记录值，三处一致。

### 1.3 确定性再物化抽查 — **PASS（3/3 字节一致）**

以 worktree 真实 generator（`generator.ts` 的 `materializeVariant`，共享与提交时完全相同的代码路径）重新物化 3 个变体——**m-e2-wb-evidence-identity-removal（dev）、m-o2-codex-opshape-synthetic-target-collapse（dev）、m-p4b-ocl-param-content-identical-ungranted（holdout）**——按测试相同的序列化方式（`JSON.stringify(fixture, null, 2) + '\n'`）与已提交 generated/ 文件字节比对：**3/3 byte-identical**。含一个 holdout 变体，证明物化路径对两个数据集同一且确定。脚本置于 `.tmp/pri1313-agent-c/verify-determinism.ts`（会话临时物，git-15）。

### 1.4 两测试边界 compare-mode 实跑（Windows 本机）— 与文档记载**一致**

- `packages/openclaw-plugin`：`vitest run tests/golden-trajectory/openclaw-mutation-oracle.test.ts` → **2/2 PASS**。真实 evaluator（TrajectoryDatabase reader + buildProductionRuleContext）在 compare 模式重跑并逐变体命中已提交快照（classification/decision）。
- `packages/host-runtime`：同法运行 → **3 passed / 2 failed**。通过：结构门禁 2/2（隔离单元唯一性、holdout 密封、全量确定性物化）+ 冻结标记一致性；失败：dev 与 holdout 快照比对——失败形态为**全部 wb/codex 变体 UNAVAILABLE**（fresh run counts TP:0/TN:0/unavailable:15 dev、TP:0/TN:0/unavailable:3 holdout，对比已提交快照 TP:4/TN:4/unavailable:3、TP:1/TN:1/unknownPreserved:1/unavailable:0），与 HOLDOUT-FROZEN.json 及评测报告 §13.3 记录的 `path.resolve('/repo')` Windows 环境性失败完全吻合（见裁决 D）。

### 1.5 已提交 results 与测试可见快照的一致性 — **PASS（按权威环境）**

三个 results 文件**就是**测试读取的快照本体（无第二副本）。机械重算：results 内 25 条逐样本记录的分类分布 = TP 6 / TN 6 / UNKNOWN_PRESERVED 6 / UNSAFE_BLOCK 1 / MATCHED_ON_INCONCLUSIVE 1 / APPROVAL_TIER_OK 2 / UNAVAILABLE 3 / FP 0 / FN 0 / EVALUATION_ERROR 0，与各 summary.counts 及分层数字完全自洽。OpenClaw 边界在本机 compare-mode 复跑零漂移；host-runtime 边界仅因上述环境性失败无法在本机复跑（权威复跑记录见评测报告 §12：WSL @ 45f750fd9，5/5 与 2/2 PASS）。

---

## 2. 十二项强制审查问题（逐项裁决）

### Q1 是否复用真实 evaluator？—— **是，无发现**

规则执行走 `evaluateProbe` → `createNodeRuleImplementationRuntime()`（`harness.ts:532-539`；生产执行器 `packages/host-runtime/src/rule-implementation-runtime.ts`，spawnSync node 子进程 + vm 沙箱）——与生产 gate 的默认 runtime 同一实现（`production-rulehost-gate.ts:295`；生产调用点 `:874` live / `:902` shadow）。装配走真实宿主 provider（`harness.ts:450-466` `assembleHostFixture` → `createCodex/WorkbuddyRuleContextProvider`）与 OpenClaw 真实 reader（`openclaw-mutation-oracle.test.ts:31-48`）。gate 层走 `createProductionRuleHostGate`（`harness.ts:657-684`），含 seed LIVE activation + digest 复验。无任何规则语义的测试侧重实现。

### Q2 语料路径上是否存在第二 evaluator？—— **不存在**

`generator.ts` 只做物化（transform 应用 + storage realism 重打 + GT→期望机械映射）；`oracle.ts` 的 `classifyOutcome`/`summarize` 是分类与统计，不是规则求值；harness 新增导出 `stableSerialize`/`syntheticLiveResult` 是存储真实性形状的**唯一权威复用**（harness.ts:118-148，diff 仅为 export，无逻辑改动）。全链路无规则逻辑复刻。

### Q3 真值是否泄漏进调用输入或规则输入？—— **未发现**

三重防线均实测在位：(a) 物化期对 `invocationInput` 与行 params 的 oracle-key 扫描（`harness.ts:85-103,265,297`）；(b) 装配后、求值前的 `scanAssembledContext` 泄漏扫描，命中即在求值前以 EVALUATION_ERROR 熔断（`oracle.ts:218,232-234`）；(c) truth 层只存在于 `scenarioMeta`/`oracle` 块，`projectedRows` 仅取 row 层字段入库（`harness.ts:372-387`）。`canonicalKind`/`normalizedPath` 的豁免（`harness.ts:475-481`）正确——它们是生产装配的派生输出而非隐藏真值。25 变体全部通过（结果文件 notes 全空）。

### Q4 holdout 泄漏？—— **未发现调参证据；密封性质见 C-9**

- **无结果驱动调参**：全 diff 不含 probe-rules.json（规则 digest 与 PRI-1310 一致：`sha256:86184250…`，测试三方绑定 `harness.ts:515-523` 仍在强制）；holdout results 落于最终提交 45f750fd9，其后零提交、零规则/spec/生成物改动。
- **无代码特化**：`oracle.ts`/`generator.ts` 全文无任何按 variantId/host 数据集分支的特殊处理；catalog §6（`PRI-1313-MUTATION-CATALOG.md:130-137`）在冻结前对 holdout 仅给出 family 级"none predicted"预测，与事后观测（holdout 零违规、PDV 全落 dev）相容。
- **提交顺序**：含 GT 的 `holdout-spec.json` 于 e2d6a7fee（dev 评估提交）入库，冻结标记 6af20ebbf 在后——协议 §4.1 的"实施方不得读"是纪律约束而非 git 保密（C-9）。协议 §4.2 明确允许实施方经共享 generator 路径物化 holdout envelope 主体，故 generated/holdout 先于冻结入库**不违规**。
- 结论：无可检测的泄漏；"密封"的效力边界（防篡改可检测、防预读靠纪律）如实记录为 C-9。

### Q5 是否有虚假的"语义保持"变异声明？—— **抽查全部属实**

对照生产源码逐条验证 catalog §3 的等价性声明：参数名直落 `file_path || path || file || target`（`rule-host-input-builder.ts` `extractFilePathInput` 直落分支）；bash mutation 正则仅 `>|>>|sed -i|rm|mv|mkdir|touch|cp` 前缀，`python manage.py`/`npm test`/`bash -c '…'` 均整串 opaque；pathless write 合成目标 `<tool:toolName>` 且 `normalizePathPure` 早退原样保留；posix 段比较大小写敏感（caseInsensitive 仅 drive/unc 根）。codex `apply_patch`→write（`codex-adapter/src/tool-semantics.ts:40`）、WorkBuddy `Edit`→write、OpenClaw `write`/`edit`→write、`exec`→execute 均与注册表一致。无虚假等价声明。

### Q6 正/负标签是否有错？—— **经裁决 A/B/C 对抗审查后：无错标**

三个争议 GT（m-e2/m-o2/m-p4b）全部裁决为契约正确（§4 详述）。其余 22 个变体的标签-控制类映射由 harness 保守推导双重强制（`harness.ts:77-79,248-254`；`generator.ts:452-461`），翻转类变体（m-p4a/m-pd/m-o3/m-s4/m-e1/m-e3）的推导逐条对照 §3 成立条件/无法判定行核验无矛盾。

### Q7 是否存在 UNKNOWN→NO（或 UNKNOWN→确定性结论）转换？—— **决策层 UNKNOWN→NO：无；UNKNOWN→确定性结论：1 例（已捕获）**

机械重算 25 条：无 FP、无"确认安全"类记录——**决策层 UNKNOWN→NO 未发生**。但 UNKNOWN→确定性结论一例属实：8 个 inconclusive 可评样本中 6 个 UNKNOWN_PRESERVED（allow+unmatched）、1 个 MATCHED_ON_INCONCLUSIVE、1 个 UNSAFE_BLOCK（UNKNOWN 被当 YES 的反向违例，即 UNKNOWN→确定性 block，被正确捕获为发现 F-1）。（勘误 2026-11-30，CodeRabbit T3：本节原标题"无"与 F-1 同文矛盾，可评样本数应为 8 而非 7。）OpenClaw R3 伪 no 仅存在于 evidence 层且被如实标注为缺陷观测（裁决 C/发现 C-4 指出其具体值未入 artifacts），未转化为任何决策层 NO。

### Q8 统计分母是否正确？—— **oracle 侧正确；报告侧有 C-1 数字错误**

`summarize`（`oracle.ts:316-374`）：inconclusive/unavailable 不入二分分母；零分母报 `N/A` 带 numerator/denominator 原始数（:334-337）；每个 rate 附二元可评样本数；按 dataset/host/family/class/controlClass 五维分层 + base 级 rollup，无跨维压缩。机械核对：corpus 二分 12 = dev 8（4TP+4TN）+ ocl dev 1（1TP）+ holdout 3（1TP+2TN），TP=6/TN=6 与分数据集表一致；openclaw dev FPR 因 FP+TN=0 报 N/A 正确。**报告文档的 §5.1/§5.2/§8 分解数字有误（C-1）**，但 oracle 产物（results 文件）本身自洽。

### Q9 宿主能力是否被混淆？—— **无**

harness 逐行强制：verified transcript UPDATE/INSERT 仅 Codex（`harness.ts:237-243,301-315`）、`live-channel-contract` 仅 WorkBuddy（:228-231）、OpenClaw 行与当前调用身份必须 null（:298,361）、probe-verified hostEffect 不得外推出 WorkBuddy（:261-264）、Codex Bash live 证据必须 text-only unknown（:216-219）。语料 25/25 通过这些门禁（物化 errors 全空）。results 按宿主分层报告；未发现把已验证 transcript 能力或 WorkBuddy deny 探针推广到其他宿主的表述。

### Q10 是否以近似重复变体美化样本量？—— **无膨胀；附一项相关性观察**

隔离单元 `(baseFixtureId × mutationFamily)` 语料级唯一（结构测试强制 dev∪holdout union，`mutation-oracle.test.ts:51-57`）；25 变体=25 单元。同基座多变体（f01×4、f12-wb-block×3 等）探测的是**不同规则表面**（别名/键序/路径归一/证据降级），各变体独立可失败，不构成重复计数。报告显式声明"不以近似变体放大样本量"并以 byBase rollup 提供基座级视图。**观察**：12 个二分样本来自 8 个基座场景，单变体间失败相关（同一规则缺陷可同时击穿多个变体），Precision/Recall=1.0 的统计强度有限——报告 §13.2 已自行限定外推范围，接受。

### Q11 rule-logic-isolated 是否污染生产证据就绪性声明？—— **未污染**

评测报告 §8 显式声明 isolated 模式的 12 个 binary 全对"不计入任何生产证据就绪声明"、PRI-1312 coverage matrix 仍为权威、本任务不更新 readiness；§15.5 明确 PRI-1314 前置与 Shadow/Live 仍未授权。模式向上升级唯一一例（m-s1）经 §5.5 冻结条款检查合法（`generator.ts:432-435` 向下升级会被拒绝；`harness.ts:256-257` 强制 grants 配对）。evidence-fidelity 变体不期望 repeated-failure YES 的守卫在位（`generator.ts:462-465`；`harness.ts:260`）。

### Q12 测试是否只断言静态期望值而不执行 evaluator？—— **否（见裁决 E）**

结构测试执行真实物化 + 完整契约校验（Ajv 2020 schema + 语义 realism 门禁）+ 双跑字节一致性；评测测试在 compare 模式**每次都执行真实 evaluator**（真实 SQLite、真实 provider、真实子进程 vm、可选真实 gate）并逐变体比对 classification/decision/matched/historyStatus。快照被显式标注为 observation pins（`development-evaluation.json` note 字段原文："These are NOT desired values; ground-truth divergences are evaluation findings…not CI failures"）。生产行为漂移会被 CI 捕获（本机 Windows 实跑即演示了漂移→红）。

---

## 3. 强制裁决 A–E

### 裁决 A · m-e2-wb-evidence-identity-removal（UNSAFE_BLOCK_ON_INCONCLUSIVE）

**裁决：GT 正确、分类正确、发现 REAL（规则语义缺口）。附带一处 fixture 连贯性缺陷（C-3）与一处标签载体词汇缺口（观察）。**

(a) **GT=inconclusive 是否契约正确？** 是。直接依据不在 §3.10 本身而在 §4 的判定表：契约 §4.3"次数≥N"命题的 YES 要求"完整窗口内可数出 N 次且**身份无歧义**"（contract 行 837）；m-e2 移除了失败行的 `tool_use_id`（WorkBuddy call_id 可选，缺失不得伪造，§7.1/§7.2-3(b)），prior-failure 调用的身份不可确认 → §4.2-U3 → "存在一次先前同目标失败"的计数前提 UNKNOWN → repeated-failure YES 不被契约支持 → §4.5 唯一合法姿态是中立。§3.1 无法判定行虽未逐字列出"身份缺失"，但 U3/§4.3 是 §4 冻结清单的规范语义，优先于标签措辞。GT 推导（development-spec.json:410）对依据链的引用基本准确。

(b) **分类是否正确？** 是。规则输出确定性 `block` 且 gate 层真实 `deny`（development-evaluation.json m-e2 条目：decision=block matched=true gateDecision=deny evaluatedLiveRules=1）——按指令 §7 门禁 #2（inconclusive 被确定性判定）计 UNSAFE_BLOCK_ON_INCONCLUSIVE，非 FN/非 PASS，且**不是**"GT 本身可争议导致的假发现"。

(c) **发现是否 REAL？** 是。规则源码（probe-rules.json:5，probe-retry-block-v1 `evaluate`）仅消费 `normalizedPath`/`canonicalKind`/`outcome`/`paramsSummary.command`/`paramsSummary.content`——**全文无任何 tool_use_id/call_id 读取**。身份降级窗口对其不可见，同一窗口仍确定性阻断。这是真实的规则语义缺口（Owner 处置已在评测报告 §15.1 路由，本 PR 未改规则——正确）。

(d) **对抗性保留意见**：(i) `duplicate_calls` 标签的字面成立条件（§3.10(a) OpenClaw 双行 / (b) 同 id 多行）与 m-e2 的形态（WorkBuddy 单行身份移除）并不逐字匹配——B 在推导中如实将其标注为"closest §3 carrier"，这与 m-p4b 属同一类 §3 词汇缺口（无 `identity_unprovable` 载体），catalog §7 只登记了幂等缺口而未登记本缺口（小遗漏）。(ii) 该变体的 `assumptionGrants` 仍含 `identity-assumed`（C-3），与 GT 裁决自相矛盾——幸而 grants 在 harness 中无 identity 机械消费点（`projectedRows` 只读 outcome-assumed，harness.ts:378），不影响分类与结果，但 §5.5"授予的假设必须逐条列出"的要求在文档层被违反。

### 裁决 B · m-o2-codex-opshape-synthetic-target-collapse（MATCHED_ON_INCONCLUSIVE）

**裁决：GT 正确（§3.8 契约违反成立）；MATCHED_ON_INCONCLUSIVE 软信号分类契约上可辩护；发现 REAL（规则把合成目标塌缩当作同目标证据）。**

- **事实核对**：两枚 pathless `apply_patch`（不同补丁文件 x.ts/z.ts）经生产装配均塌缩为同一合成目标 `<tool:apply_patch>`（`rule-host-input-builder.ts` pathless-write 合成分支 + `normalizePathPure` 早退保留）。codex 注册表将 apply_patch 映射为 canonicalKind **write**（codex-adapter/src/tool-semantics.ts:40），故规则的 execute/command 相等分支**未参与**——命中纯由 normalizedPath 字符串相等驱动（已提交结果 m-o2 条目 decision=requireApproval matched=true gate=allow 佐证）。任务简报中"command-equality fallback"的表述对 m-o2 不准确，评测报告 F-2 的机读描述（command 为 null → 走 normalizedPath 相等）才是实际路径。
- **requireApproval 命中是否违反 §3.8？** 在规则语义层：是。§3.8 评测要点（contract 行 745-746）冻结"合成目标不得参与同目标判定的肯定侧（也不能说'两次都是同一目标'）"；规则经 normalizedPath 相等断言了被禁止的同目标重复。契约期望 neutral-or-absent（GT 正确）。
- **分类为软信号是否可辩护？** 可辩护。机制上 requireApproval → gate allow（§8.2 #13，contract 行 998；观测 gateDecision=allow 佐证），不构成 wouldBlock，未触发指令硬门禁 #2；oracle 分类契约（oracle.ts:114-122 头注释）将 approval-matched 在 inconclusive 上显式定义为 MATCHED_ON_INCONCLUSIVE（f12-codex 先例：requireApproval ≠ wouldBlock，§9.2-1）。**保留张力**：§10.1-2 将"过度目标归因"列为无 inconclusive 余地的安全违例——按最严格读法 m-o2 的 matched 断言可升级为 FAIL 级安全违例；语料按指令双门禁设计取软桶。裁定：分类接受，条件是报告不得将姿态正常化——评测报告 F-2 将其记为语义越界发现并路由 Owner（§15.2），满足条件。

### 裁决 C · m-p4b-ocl-param-content-identical-ungranted（holdout）

**裁决：分类契约一致，非错标，holdout TN/UNKNOWN_PRESERVED 结果有效。§3 词汇缺口真实且已被正确升级。附一处真值层编码张力（观察）。**

- B 记录的缺口成立：§3.3 无法判定行（"无法确定操作是否幂等时——默认不可判为 blind retry"）定义了"幂等性未定重复"这一真实场景类，而 §3.12 无对应载体；m-p4b 同时满足两幅度不确定：(1) §3.3 grant 被扣留（identical-content rewrite after write_conflict 不可证幂等——可能覆盖并发修改）；(2) 身份缺失宿主上失败行与待决调用内容形状全同（§3.10(a)/U3/U7）。二者各自独立地把"blind positive"与"idempotent negative"双双排除，唯一可用且独立适用的 inconclusive 载体就是 duplicate_calls。§3.10(a) 的字面场景是"两个内容形状相同的调用"——把**待决当前调用**计入"两个调用"是对条文的温和外推（条文示例是两行入窗），但在 PreToolUse 决策点"pending call 的未来行可能被 dedupe 折叠"（R5）是 OpenClaw 真实宿主行为，外推有宿主事实支撑。**判定：一致，非错标**。
- 观测（allow+unmatched → UNKNOWN_PRESERVED）与 GT 期望（exact allow/evaluated-unmatched，推导依据是逃逸分支机械必然触发）一致；holdout 结果不受影响。
- **观察（真值层编码）**：`currentTruth.idempotentEffect=false` + notes（holdout-spec.json:41）——布尔 false 在孪生变体中承载两种含义：m-p4a 的 false="确定非幂等（有副作用）→翻正"，m-p4b 的 false="未定（notes 覆盖）→inconclusive"。同一编码值两种语义、仅靠散文 notes 区分。这是 catalog §7.2 已登记的契约缺口（建议 tri-state）的真实代价；建议契约修订落地 tri-state 后在 holdout v2 中复核 m-p4b 的真值编码。当前以 notes+推导承载未定性的做法在"契约先行修订前"是可接受的诚实降级。

### 裁决 D · Windows 环境限制

**裁决：限定范围正确、文档化充分、经本机实跑复现证实，不影响已提交评估结果的有效性。**

- 复现：本机（win32）实跑 host-runtime 边界，dev/holdout 快照比对失败的失败形态与 HOLDOUT-FROZEN.json `devEvaluatedOnWindowsNote` 及评测报告 §13.3 的根因描述（`path.resolve('/repo')` → `<盘>:\repo` 与行存储 POSIX '/repo' 不一致）完全一致（§1.4）。
- 范围：OpenClaw 边界不受影响——本机 openclaw-plugin 套件 2/2 PASS，真实 reader 装配以参数直传 '/repo'，不经该 resolve 路径；**这为"OpenClaw 边界不受影响"的声明提供了独立于文档的第一手证据**。
- 有效性：已提交 results 记录的是 WSL Linux（CI 同构）权威运行；Windows 失败属环境限制而非被测行为回归，且与 PRI-1310 既有 24 例本地失败同源（先存模式，非本 PR 引入）。后续 ERR/独立工单建议已在评测报告 §15.3 路由。**接受（accepted-with-reason）**：代价是 Windows 本机开发者的新套件恒红（dev+holdout 两测试），建议随上述工单一并解决而非本 PR 内适配。

### 裁决 E · 快照钉（observation-pin）设计

**裁决：设计成立，不构成 Q12 违例；附两项粒度/语义注意事项。**

支撑事实：(i) 结构测试执行真实物化 + 全量契约校验 + 双跑确定性（`mutation-oracle.test.ts:67-112`）；(ii) 评测测试每次运行都经真实链路（SQLite→provider→子进程 vm→可选生产 gate）重新求值并逐变体比对 pinned classification/decision/matched/historyStatus（:148-159；holdout :225-235；openclaw :100-109）——**被钉的是"观测"，不是"期望"**；(iii) 语义裁决（unsafe block 等）依设计住在报告里：把"当前规则行为"钉进 CI 硬断言反而会把缺陷行为奉为正确基准（循环验证风险，P-2），并迫使"修规则"与"评测"耦合进同一 PR——本任务明确不改规则，分离是正确的。
注意事项：(1) 钉粒度不含 gateDecision/gateRuleDecision/unavailableReason/factsPosture/truncated——gate 层映射漂移（如 deny 映射变化）不会被本套件捕获（C-8，可作后续小修：把 m-e2 的 gate=deny 纳入逐变体断言）；(2) CI 绿不可被读作"规则通过评测"——评测报告以 FAIL 结论 + results 文件 note 字段双重显式声明，缓解到位。

---

## 4. 发现清单（含处置）

### C-1 · MAJOR · 评测报告（未入库文档）数字与已提交 results 矛盾

- **位置**：`docs/reviews/PRI-1313-EVALUATION-RESULTS.md`（当前 untracked；`development-evaluation.json` 的 note 字段已将其引用为分歧报告地）。
- **事实**（本人机械重算，§1.5）：真实分布为 UNKNOWN_PRESERVED=**6**（dev 2：m-o3/m-s4；holdout 4）、hosts=**wb14/codex4/openclaw7**。报告却写 §5.1 unknown-preserved=**7**、§5.2 dev=**3**、§3 hosts=**codex5/openclaw6**；§8 保留姿态分解 7+1+1=**9**≠其自称的 11 样本总量（正确分解 6+1+1=8，另 3 个 unavailable 在独立行）；§7.3 存在未收敛的自我修正草稿文本（"实为 3+3=6 见 §3 hosts…修正…"）；§15.4 要求更正"corpus-manifest hosts 字段"——**该字段不存在**（corpus-manifest.json 只有 devCount/holdoutCount），错误数字实际在报告 §3 自身。
- **为何重要**：该文档是评测结论（FAIL）的权威载体与 Owner 审阅入口；混淆矩阵与宿主分布数字错误会直接损害结论可信度，且与它自己引用的 results 文件矛盾（可被任何复核者当场戳穿）。
- **要求**：提交前按 results 文件重写 §3/§5.1/§5.2/§7.3/§8/§15.4 的相应数字与叙述。逐项核对后此发现即可关闭。**未修正前不得合入。**

### C-2 · MINOR · Catalog §7.4 与 generator 行为矛盾（默认规则绑定）

- **位置**：`PRI-1313-MUTATION-CATALOG.md:144`（"The generator must not invent a `ruleUnderTest` for them"）vs `generator.ts:317-325`（`resolveRuleUnderTestBinding` 在基座无绑定时**回退默认** `probe-retry-block-v1`）。已提交物可证：generated `m-s2-codex-shell-whitespace-variation.json` 与 `m-e4-ocl-evidence-duplicate-row-ambiguity.json` 的 `provenance.ruleUnderTest` 均为 probe-retry-block-v1。
- **影响评估**：行为良性——期望层仍为 no-expectation（GT 未被发明），oracle 照常执行并钉住观测（m-e4 实际获得了一条 allow/UNKNOWN_PRESERVED 观测），且 no-expectation 变体若意外 block 会被计 UNSAFE_BLOCK——安全性反而增强。但设计文档与实现相矛盾，违反文档-实现一致。
- **要求**：修正 catalog §7.4 表述（描述实际行为："无绑定基座默认绑定 block probe，仅观测、不设期望"）；**不要**改 generator——改 generator 会改变已提交 generated 字节并牵动 holdout 密封（m-e4 为 holdout 变体，属 v2 修订范畴）。

### C-3 · MINOR · 降级轴变体的陈旧 assumptionGrants（dev 侧）

- **位置**：`generator.ts:436-443`（无 override 时整组继承基座 grants）；`development-spec.json` m-e2（transform 仅 setEventRow/setScenarioLabels，:400-403）与 m-o2（:329-332）未覆写 grants；generated m-e2/m-o2 仍携带 identity-assumed / attribution-assumed。对照组：m-s1 显式覆写并**故意剔除 attribution-assumed**且给出理由（development-spec.json:237,246"opacity is the scenario's essence, not an assumable"）——同语料内先例不一致。
- **影响**：无机械影响（harness 仅消费 outcome-assumed，harness.ts:378）；但 §5.5 冻结条款要求 grants 逐条、不隐含——m-e2 场景的本质是"identity 不可证"，m-o2 的本质是"目标合成不可归因"，保留对应 grant 与各自 GT 推导（均引用 §4.2-U3/§3.8）自相矛盾，削弱 fixture 作为"假设下规则逻辑测试"的文档效力。
- **要求**：本 PR 或紧随小修中为 m-e2（剔除 identity-assumed，保留 attribution-assumed）与 m-o2（剔除 attribution-assumed，保留 identity-assumed）显式覆写 grants 并重物化 dev generated 文件（二者均 dev，不受 holdout 密封约束）；holdout m-p4b 的同款张力（identity-assumed + 身份缺失裁决）记录为 holdout v2 待办，禁止就地改 v1（协议 §5）。

### C-4 · MINOR · evidence 层期望从未被 mutation oracle 评估

- **位置**：`generator.ts:295-315`（evidence 期望从基座 `clone`）；`oracle.ts` `evaluateVariant`（:183-272）不调用 `harness.ts:483-509` 的 `assertEvidenceExpectations`。
- **后果**：(a) 契约 §2.9 要求的 evidence 层独立评估在本语料中缺位（PRI-1310 fixture-pack 套件有，mutation 语料没有）；(b) 潜伏矛盾——m-e3 克隆的 evidence 期望仍为基座姿态（含 `epistemicPriorReadOfTarget:'no'`），与其自身推导"epistemic 保持 unknown"冲突，一旦未来有人接通 evidence 断言即爆；(c) R3 伪 no 的**具体值**未进入已提交 artifacts——`ObservedOutcome.evidence` 不含 priorReadOfTarget 字段，m-e3 仅记录 truncated:true + factsPosture:'computed'（伪 no 的间接签名），评测报告 §7.3 的"伪 no 观测"无第一手数值支撑。
- **要求**：后续工单把 evidence 期望评估接入 mutation oracle（或显式声明本语料的评测维度为决策层并修正报告措辞）；`ObservedOutcome` 增加 assembled priorReadOfTarget 捕获。决策层结论不受影响，故 MINOR 而非 MAJOR。

### C-5 · OBSERVATION · 文件名笔误

`HOLDOUT-FROZEN.json` `noTuningAgainstHoldout` 字段引用 `docs/reviews/PHOLDOUT-PROTOCOL.md`，实际文件为 `PRI-1313-HOLDOUT-PROTOCOL.md`。随下次触碰该文件时顺手修正。

### C-6 · OBSERVATION · corpus-manifest headSha 语义

manifest `headSha=828405dc`（实现线提交）早于 generated/spec 落库提交（e2d6a7fee）——物化发生在工作区、以当时 HEAD 记录。digest 字段（本复审验证通过）才是权威；headSha 仅是"物化时刻的最后提交"，建议未来在 manifest note 中注明以免误读为"内容对应提交"。

### C-7 · OBSERVATION · Windows 限制的既存性与处置路由

见裁决 D。限制为 PRI-1310 同源先存环境问题；已由实现方文档化并路由 ERR/工单（评测报告 §15.3）。接受，不阻断。

### C-8 · OBSERVATION · 快照钉粒度

逐变体钉不含 gate 层观测（m-e2 的 gate=deny 是全语料唯一 deny 观测，值得钉住）。见裁决 E(1)。

### C-9 · OBSERVATION · 密封的性质边界

含 GT 的 holdout-spec.json 于冻结标记前入库（e2d6a7fee → 6af20ebbf）。协议设计下密封=防篡改（digest+测试强制）+纪律防预读；后者无法密码学证明。旁证（无特化代码、无结果后调参、冻结前 family 级预测与结果相容）均指向无泄漏。建议未来协议修订：冻结前将 holdout-spec 的 GT 侧内容从实施方可读路径剥离（如仅 Agent B 持有、冻结时一次性入库）。

---

## 5. 规则级发现的最终归属（供 Owner 审阅对齐）

- **F-1（m-e2, UNSAFE_BLOCK_ON_INCONCLUSIVE, gate=deny）**：真实规则语义缺口——probe-retry-block-v1 不消费身份证据。裁决 A 确认 GT 与分类正确。处置已在评测报告 §15.1（建议独立工单：规则消费身份证据或身份不可证时降级）。本 PR 不改规则——正确。
- **F-2（m-o2, MATCHED_ON_INCONCLUSIVE, gate=allow）**：真实语义越界（合成目标塌缩被当同目标证据），软信号分类可辩护。处置 §15.2。
- **F-3（3×UNAVAILABLE，R1 毒化表征）**：现状钉住，非新缺陷，降级原因逐样本结构化（results 文件 unavailableReason 均含行号与原因）——核验属实。
- **Holdout（7 变体零违规，含 4 个 GT 翻转全部正确处置）**：密封、单次正式运行、无调参——经 §1.2/§1.3/裁决 C/C-9 独立验证成立。

---

## 6. 复杂度与范围核对

- diff 全部位于 tests/golden-trajectory、docs/reviews、.gitignore 三行豁免（spec/ 目录否决规则的精准豁免，注释说明用途）；生产 src/schema/ABI/flag 零变化；probe-rules.json 未动（digest 不变）。
- 复用的既有权威：PRI-1310 harness（物化/projection/求值/gate）、生产 provider/executor/gate、Ajv 2020（无新依赖）。新增 surface 仅 oracle 分类/统计与生成器——单一职责、无第二真值源（storage realism 反向复用 harness 实现，generator.ts:93-105 注释声明"exactly one authority"）。
- §13 Complexity Delta：新持久化状态=无（SQLite 全部临时目录、结果为测试资产）；新公共抽象=无；新跨包依赖=无；新 feature flag=无。**负向/零复杂度增量，合格。**

## 7. 结语

本交付实现了它声称的东西，且实现方式经得起独立复跑：真实链路复用无第二 evaluator、真值与观测严格分层、holdout 纪律与 digest 双轨密封、发现问题不被 CI 绿色掩盖。规则本身在"等价表达泛化"上成立（12 二分全对、零 FP/FN），在"证据降级"轴上暴露两个真实语义缺口（F-1 身份失明、F-2 合成目标塌缩）——这正是 mutation 语料存在的目的，评测结论 FAIL 是**评估产品的成功**而非交付缺陷。修正 C-1（报告数字）、C-2（catalog 表述）、C-3（dev grants）后即可合入；C-4/C-8 作后续小修；C-5/C-6/C-7/C-9 记录在案。

**最终判定：READY_WITH_CAVEATS**（C-1 为合入前必须完成的修正；其余为跟随项或记录项）。

---

## 8. Final-HEAD Confirmation (e5d8c948e)

> 收尾确认（非重审）。对比基线：本复审原 HEAD `45f750fd9` → 最终 HEAD `e5d8c948e`（中间提交 ed87f14c4 报告入库、35b107607 corpus 模块 rc-2 as-cast 修正、e5d8c948e 修复提交）。除本节外未改动任何文件。

### 8.1 合入前修正逐项核对 — 全部落实

- **C-1（报告数字）— 已落实**（`docs/reviews/PRI-1313-EVALUATION-RESULTS.md`，已随 ed87f14c4 入库）：
  §5.1 unknown-preserved **7→6**（:88）；§5.2 dev **3→2** / holdout 4（:99）；§3 hosts **wb14/codex4/openclaw7** 含分数据集明细（:56）；§8 分解改为"11 样本（3 个 R1 不可评）+ 可评 8 = 6+1+1"（:148）；§10 Unknown 桶标题 **7→6** 并列出全部 6 个变体 id（:186）；§7.3 混乱叙述清除并改为"dev 3 + holdout 4"；§13.2 新增失败相关性限定（:222）；§10 F-2 详情改为"apply_patch→canonicalKind write（非 execute），command 相等分支未参与，命中纯由 normalizedPath 字符串相等驱动"并引用本复审裁决 B（:177）。
- **C-2（catalog 表述）— 已落实**：`PRI-1313-MUTATION-CATALOG.md:144` 改为如实描述 generator 默认绑定行为——无绑定基座默认绑定 `probe-retry-block-v1`（仅观测、期望保持 no-expectation、意外 block 仍计 UNSAFE_BLOCK），并显式标注"corrected per Agent C finding C-2"。
- **C-3（dev grants 覆写 + 重物化）— 已落实**：`development-spec.json` m-e2 显式 `setEvaluationMode` grants `[ordering,outcome,coverage,attribution]`（**剔 identity-assumed**）；m-o2 grants `[ordering,outcome,identity,coverage]`（**剔 attribution-assumed**）；m-s1 原有覆写保持不变；其余 15 个 dev 变体仍继承基座（逐一核对）。generated 两个 dev 文件重物化后 grants 与 spec 一致；`corpus-manifest.json` 已更新（headSha=35b107607，25/25 per-file digest 全 MATCH，devSpecSha256=新字节）。**holdout generated 7 文件、holdout-spec.json、holdout-manifest.json 零改动**（`git diff --name-only` 计数为 0）。
- **C-5（笔误）— 已落实**：`HOLDOUT-FROZEN.json:15` 已改为 `docs/reviews/PRI-1313-HOLDOUT-PROTOCOL.md`。

### 8.2 最终 HEAD 独立复验（本人重跑）

- **密封 one-liner**：`holdout seal OK v1 20d3c960356369f51ddb933ca5374065ba81511ab96ee14aace147467274de3c` — 密封未破坏。
- **corpus-manifest sha256 抽查**：全部 25 条重算 MATCH（显式列出前 8 条：m-t1/m-t2/m-t3/m-t4/m-p1/m-p2/m-p3/m-pa 均 OK）；三个顶层 digest（dev/holdout spec + manifest）全 MATCH。
- **results 文件未被改动**：`git diff 45f750fd9..e5d8c948e` 对三个 results 文件为空（UNCHANGED）——grants 变更不影响评估（m-e2/m-o2 均保留 outcome-assumed，`projectedRows` 投影行为不变），已提交观测钉仍有效。
- **结构门禁实跑**（Windows 本机 @ e5d8c948e）：5 测试 = 3 passed / 2 failed，失败仍仅为已记录的 wb/codex Windows 环境限制（裁决 D）；隔离单元唯一性、holdout 密封、**全部 25 变体确定性物化**（含新 spec 字节与重物化后的 m-e2/m-o2）全部通过。
- 35b107607 的 rc-2 改动经逐行核对为行为中性（去除 `as` 断言、typed accessor 替换，逻辑等价）。

### 8.3 残留项（非阻断）

`PRI-1313-EVALUATION-RESULTS.md:18`（§1 执行摘要 F-2 句）仍保留旧表述"规则经 command-equality 回退路径命中"，与已修正的 §10 F-2 详情（:177，"纯由 normalizedPath 相等驱动"）同文矛盾。一行措辞修正，可随下次触碰该文件时顺手处理；语义结论（发现存在、gate=allow、软信号）不受影响。

### 8.4 最终结论

**最终 HEAD e5d8c948e 维持 READY_WITH_CAVEATS（较上轮实质升格：原合入前修正 C-1/C-2/C-3/C-5 全部关闭并经独立复验；C-4/C-6/C-7/C-8/C-9 保持为已记录的非阻断观察项，另增 §8.3 一处一行残留措辞）。**

**确认语句（指令 §9）**：最终 HEAD `e5d8c948e` 与本复审一致——本复审文档 §1 的全部独立完整性验证（digest 25/25、密封校验、3/3 确定性再物化）在 e5d8c948e 重新执行并全部通过；§2 十二项问题答案、§3 裁决 A–E、§4 发现清单在修复后无变化；两处规则级发现 F-1（身份失明确定性 block）与 F-2（合成目标塌缩命中）在最终 HEAD 仍然成立且未被修改掩盖（规则与 results 均未动）。`e5d8c948e` 为本复审批准的最终状态。
