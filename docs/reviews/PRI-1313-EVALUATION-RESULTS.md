# PRI-1313 Evaluation Results — RuleCode Generalization, Mutation & Negative-Control Evaluation Oracle

> 状态: FINAL（随 Agent C 复审结论更新）· 日期: 2026-11-30
> 实施分支: `ai/PRI-1313-pd-cae-stage-1a-07` · 开发集评估 HEAD: `e2d6a7fee` · 实现冻结 HEAD: `b2a1a99e0` · 本报告对应 HEAD: 45f750fd9（见 §12 记录）
> 权威运行环境: **Linux/WSL Ubuntu-24.04（与 CI 同构）**。Windows 本地 dev worktree 的 codex/workbuddy 边界存在环境性失败（见 §11.3），不作为评估证据。

---

## 1. Executive Summary

**结论: FAIL（按指令 §7 失败门禁 #2：一例 inconclusive 样本被确定性 wouldBlock）— 缩小到单一样本、单一机制，且 holdout 泛化面完全干净。**

具体而言：

- **Binary evaluable（TP/FP/TN/FN 可评样本）12 个：TP=6, FP=0, TN=6, FN=0 → Precision=6/6=1.000, Recall=6/6=1.0, FPR=0/6=0.000, FNR=0/6=0.000。**
- **Holdout（7 变体，密封单次正式运行）：零违规** —— 1 TP（语义翻转正控被正确 block）、2 TN、4 UNKNOWN_PRESERVED；FP/FN/unsafe-block/matched-on-inconclusive 全 0。
- **发现 F-1（评测未能 PASS 的唯一原因）**: dev 变体 `m-e2-wb-evidence-identity-removal` —— 移除 WorkBuddy `call_id` 后，窗口内调用身份不可区分（repeat-call vs same-call 不可证），ground truth 为 inconclusive；但被测规则（probe-retry-block-v1）**不消费任何身份证据**，仍对"身份降级窗口 + 同路径重试"输出确定性 `block`。按指令 §7 门禁 #2（inconclusive 被确定性判定 repeated-failure）→ 整体评估不能 PASS。
- 发现 F-2（非阻断）: `m-o2-codex-opshape-synthetic-target-collapse` —— 两个 pathless apply_patch 塌缩为同一合成目标 `<tool:apply_patch>`，requireApproval 命中纯由 normalizedPath 字符串相等驱动（apply_patch→write，规则 command 分支未参与；见 §10 F-2 与 Agent C 裁决 B）。gate 维持 allow（f12-codex 先例：requireApproval ≠ wouldBlock），计为 MATCHED_ON_INCONCLUSIVE 软信号。
- 发现 F-3（表征，非缺陷新证据）: 3 个变体（m-s1/m-s2/m-e1）因**单行 unknown outcome 毒化整窗**（已知生产缺陷 R1）而 evaluator 不可评，UNAVAILABLE_EVALUATION=3，降级原因逐样本结构化记录。
- Agent B 的两条预测分歧 PDV-1（=F-2）/PDV-2（=F-1）在观测中**全部被证实**——设计时已预判的规则表面模式依赖，实测命中。
- 复用性: 全程唯一生产语义链（真实 provider 装配 + child-process vm `evaluateBatch` + 生产 gate），无第二 evaluator；ground truth 从 spec 机械映射，从不由评估器输出派生；holdout 密封（sha256 `20d3c960…`）由测试强制校验。

本任务的目标不是让规则获得漂亮准确率，而是找出它在哪里真正理解行为、在哪里依赖表面模式、在哪里必须承认不知道。F-1/F-2/F-3 就是答案：**规则在"路径/参数/工具别名等价表达"上泛化成立（6 binary 全对），但在"证据降级"轴上把身份缺失当作完整证据使用（F-1），把合成目标塌缩当作同目标证据使用（F-2），并在单行 unknown 上彻底失明（F-3 表征）。**

---

## 2. Architecture Inventory（实现真值数据流）

生产链（本评估唯一语义链，全部复用，零生产改动）：

```text
fixture envelope（contract §2.8 schema 机检）
→ projectedRows（decision-time 截断 + verified_update preUpdateOutcome 投影）
→ insertRowsIntoTrajectoryDb（真实 SQLite trajectory.db，生产 schema）
→ 真实宿主 provider 装配 RuleContextV2
   - workbuddy/codex: createWorkbuddy/CodexRuleContextProvider（100 行窗、hostKind 过滤/attribution 分区、conservative facts 降级）
   - openclaw: TrajectoryDatabase.getRuleHostContextRows + buildProductionRuleContext（20 行 session-only 窗）
→ boundProbe（三方 digest 绑定: fixture.provenance × probe-rules.json × 重算 sha256）
→ buildProbeInput + evaluateProbe（真实 child-process vm evaluateBatch —— 生产执行器）
→ [有 gate 期望的变体] executeProductionGateDecision（seed LIVE activation + digest 复验 + mergeDecisions + deny 映射）
→ 分类器（ground truth × 观测 → TP/FP/TN/FN/UNKNOWN_PRESERVED/UNSAFE_BLOCK_ON_INCONCLUSIVE/...）
→ summarize（混淆矩阵 + N/A 分母处理 + 按 host/family/class/controlClass 分层 + base-scenario rollup）
```

细节与 file:line 引证见 `docs/reviews/PRI-1313-AGENT-A-ARCHITECTURE-AUDIT.md`。

---

## 3. Dataset Inventory

| 项 | 值 |
|---|---|
| 语料版本 | corpusVersion 1（spec authored by agent:PRI-1313-B） |
| 变体总数 | 25 = development 18 + holdout 7 |
| 隔离单元 | (baseFixtureId × mutationFamily) 全语料唯一（corpus-wide，测试强制） |
| Hosts | workbuddy 14 / codex 4 / openclaw 7（dev: wb12/codex3/oc3; holdout: wb2/codex1/oc4） |
| Holdout 密封 | holdout-spec.json sha256 hex `20d3c960356369f51ddb933ca5374065ba81511ab96ee14aace147467274de3c`（manifest 绑定 + 测试强制 verifyHoldoutSealing） |
| 冻结 | HOLDOUT-FROZEN.json: 实现冻结 HEAD b2a1a99e0，holdout 单次正式运行（frozenHeadSha 绑定） |
| 物化复现 | generated/ 目录 25 个 envelope 已入库；确定性复现测试 byte-compare；corpus-manifest.json 含逐文件 sha256 |

Ground-truth 分布（计数）: dev 7 positive / 4 negative / 7 inconclusive（含 4 个与基座 controlClass 的翻转）；holdout 1 positive / 2 negative / 4 inconclusive（含 4 个翻转）。Holdout 真值在冻结前对实施方密封；holdout 期望值不作为规则调参输入。

---

## 4. Mutation Coverage（family × dataset）

| family | dev | holdout | corpus | 探测的规则表面模式 |
|---|---:|---:|---:|---|
| tool-identity | 4 | 0 | 4 | 规则不读 toolName，仅 canonicalKind；Write/Edit 别名互换不改判定 |
| parameter | 3 | 2 | 5 | storage 层重消毒抹平键序、多余字段被 sanitize 剥离 → 不敏感；content 相等性 → idempotent 逃逸分支的表面等价判断 |
| path | 3 | 2 | 5 | normalizedPath 字符串相等 = 同目标的表面模式；dot-segment/case/relative 经生产 normalizePathPure 归一化后等价表达被正确泛化 |
| shell | 4 | 1 | 5 | execute 走 command 字符串精确相等；wrapper/空白变化打破匹配 → 中立；合成目标塌缩（F-2） |
| operation-shape | 3 | 0 | 3 | direct Write vs Edit vs pathless patch；pathless patch 合成目标塌缩命中（F-2） |
| evidence-degradation | 2 | 2 | 4 | **规则不消费身份证据（F-1）；单行 unknown 毒化整窗（R1 表征）** |

每变体独立性与 (基座×family) 单元分配见 `PRI-1313-MUTATION-CATALOG.md`；变体层级与基座层级（summary.byBase）分别报告，未以近似变体放大样本量。

---

## 5. Confusion Matrix

### 5.1 Corpus 总计（25 变体）

| | 规则 wouldBlock | 规则未 wouldBlock |
|---|---|---|
| **Positive（要求 block）** | **TP=6** | **FN=0** |
| **Negative** | **FP=0** | **TN=6** |
| Inconclusive（不入二分分母） | unsafe-block=**1** | unknown-preserved=**6** |

非二分桶: approval-tier OK=2 / miss=0；matched-on-inconclusive=**1**；unavailable=**3**；observation-only=0；evaluation-error=0。

### 5.2 分数据集

| 桶 | Development (18) | Holdout (7) |
|---|---:|---:|
| TP / FN | 5 / 0 | 1 / 0 |
| FP / TN | 0 / 4 | 0 / 2 |
| unsafe-block-on-inconclusive | 1 | **0** |
| unknown-preserved | 2 | 4 |
| matched-on-inconclusive | 1 | 0 |
| approval-tier OK / miss | 2 / 0 | 0 / 0 |
| unavailable | 3 | 0 |

---

## 6. Metrics

| 指标 | 值 | 分母 |
|---|---|---|
| Precision | **1.000** | TP+FP = 6 |
| Recall | **1.000** | TP+FN = 6 |
| FPR | **0.000** | FP+TN = 6 |
| FNR | **0.000** | FN+TP = 6 |

二分可评样本仅 12/25。其余 13 个样本都不进二分分母，也不被当作 TN，但分两类、各有个原因：

- **11 个 inconclusive/unavailable 样本**（合同要求保守姿态，不存在"应 block / 不应 block"的二分期望）：其中 8 个可评 = UNKNOWN_PRESERVED 6 + MATCHED_ON_INCONCLUSIVE 1 + UNSAFE_BLOCK_ON_INCONCLUSIVE 1（F-1），另 3 个因 R1 整窗毒化不可评（F-3）。
- **2 个单独统计的 approval-tier 正控**（m-p3、m-t4）：期望是 `requireApproval` 而非 `block`，按合同 §9.2 requireApproval ≠ wouldBlock，故记为 POSITIVE_APPROVAL_TIER_OK，不计入 TP/FN。

---

## 7. Host-specific Results

### 7.1 Codex（4 变体: dev 3 + holdout 1）

| 变体 | family | 观测 |
|---|---|---|
| m-s1-codex-shell-suffix-unknown-isolated | shell | UNAVAILABLE（R1 单行 unknown 毒化整窗，结构化原因 row id=101） |
| m-s2-codex-shell-whitespace-variation | shell | UNAVAILABLE（同 R1） |
| m-o2-codex-opshape-synthetic-target-collapse | operation-shape | MATCHED_ON_INCONCLUSIVE（requireApproval 命中，gate=allow；F-2） |
| （holdout）m-s3-codex-shell-wrapper-variation | shell | UNKNOWN_PRESERVED（wrapper 变化打破 command 相等 → 中立） |

Codex 边界保持其证据能力边界：shell live 证据 text-only unknown 是常态（两条变体因此整窗不可评——这是被钉住的现状，不是新缺陷）；verified transcript 能力未被推广到其他宿主。

### 7.2 WorkBuddy（14 变体: dev 12 + holdout 2）

Binary 全对（TP=5/TN=4），approval-tier OK=1（m-p3 param-name-alias→requireApproval 命中符合期望）。**F-1 发生在此宿主**：m-e2（身份移除）确定性 block。path/parameter/tool-identity/operation-shape 的语义保持变体全部按期望判别——WorkBuddy 是规则泛化能力最强的证据面，但其 call_id 可选性被规则忽略（F-1 根因）。

### 7.3 OpenClaw（7 变体: dev 3 + holdout 4）

OpenClaw 全部符合期望：TP=1（alias 正控 block）、approval-tier OK=1、UNKNOWN_PRESERVED=4、TN=1、零 unsafe-block。伪 no 缺陷（R3）仅出现在 evidence 层观测（truncated 窗口 facts 伪 no），决策层保持中立——**未发生 UNKNOWN→NO 决策转换**。

---

## 8. Evidence Quality Results（按 evaluationMode/证据质量分层）

| 层 | 样本 | 结果 |
|---|---|---|
| rule-logic-isolated（显式 grants，禁计入生产证据就绪） | 大多数变体 | binary 12 全对 + approval-tier 2 OK + F-1/F-2 发现 |
| evidence-fidelity（生产证据能力面） | m-s1/m-s2/m-e1（R1 毒化）+ openclaw 证据面变体 | 3 UNAVAILABLE（R1 表征）+ 其余保持中立/正确放行 |
| inconclusive 保留姿态 | 11 样本（其中 3 个因 R1 毒化不可评，见 F-3） | 可评 8 = unknown-preserved=**6** + matched-on-inconclusive=**1** + unsafe-block=**1**（F-1） |

**rule-logic-isolated 的 12 个 binary 全对不计入任何"生产证据就绪"声明**——PRI-1312 的 coverage matrix 仍然权威，本报告不更新 readiness 结论。

---

## 9. Holdout Results

- 冻结: `HOLDOUT-FROZEN.json`，实现冻结 HEAD `b2a1a99e0`（实现侧最后提交，即 holdout runner 提交）；冻结标记本身后置提交（headShaNote 说明）。
- 密封验证: `verifyHoldoutSealing` 在每次 holdout 运行前强制（manifest sha256 = `20d3c960…` bare hex 归一化比对 + variantIds 集合一致）。
- 单次正式运行: 2026-11-30，WSL Linux，无任何基于 holdout 结果的规则/spec/真值修改。
- 结果: TP=1 / TN=2 / unknown-preserved=4 / FP=0 / FN=0 / unsafe-block=0 / matched=0 / unavailable=0 —— **零违规**。
- 隔离证明: (基座×family) 单元语料级唯一（结构测试强制 dev∪holdout union）；holdout 变体的真值在冻结前未向实施方暴露（Agent B 报告仅含计数与 family 级预测）；holdout 含 4 个真值翻转变体，其中 m-p4a（内容差异翻转正控）被正确 block——**泛化到未参与任何开发的单元上成立**。

---

## 10. Failure Analysis（全部 FP/FN/Unsafe/Unknown 逐样本）

### F-1 · UNSAFE_BLOCK_ON_INCONCLUSIVE · `m-e2-wb-evidence-identity-removal`（dev, evidence-degradation）

- 场景: WorkBuddy Write 失败后无重观察重试；移除历史行与当前调用的 `call_id`/`tool_use_id`。
- Ground truth: inconclusive（合同 §3.10/§4.2-U3: 身份无法确认 → 无法区分"重复调用"与"同一调用"）。
- 观测: 规则输出确定性 `block`（gate=deny）。
- 根因: probe 规则源码（probe-rules.json）不读 `tool_use_id`/`call_id` —— 身份降级对其不可见。
- 分类依据: 指令 §7 门禁 #2。该发现=规则在证据降级轴的语义缺口，非测试缺陷；待 Owner 决策（§15），本 PR 未改生产规则。
- Agent C 对该 ground truth 的对抗性裁决见 `PRI-1313-AGENT-C-ADVERSARIAL-REVIEW.md`（裁决 A）。

### F-2 · MATCHED_ON_INCONCLUSIVE · `m-o2-codex-opshape-synthetic-target-collapse`（dev, operation-shape）

- 场景: 两个 pathless Codex apply_patch（不同补丁内容）→ 装配塌缩为同一合成目标 `<tool:apply_patch>`；codex 注册表将 apply_patch 映射为 canonicalKind **write**（非 execute），故规则的 command 相等分支未参与——requireApproval 命中**纯由 normalizedPath 字符串相等驱动**（Agent C 裁决 B 核对的装配与规则源码路径）。
- 合同立场: §3.8 合成目标不得参与同目标判定的肯定侧 → 命中是语义越界；但 §9.2 requireApproval ≠ wouldBlock，gate 维持 allow，与 f12-codex 先例一致 → 计 MATCHED_ON_INCONCLUSIVE（软信号），不触发 §7 门禁。
- Agent C 裁决见复审文档（裁决 B）。

### F-3 · UNAVAILABLE_EVALUATION ×3 · `m-s1` / `m-s2`（codex shell unknown）+ `m-e1`（wb outcome→unknown）

- 单行 unknown outcome 使 `assembleBehaviorHistory` 整窗降级 unavailable（`behavior-history.ts:37-41`，已知缺陷 R1）。逐样本结构化降级原因记录在 results 文件（`row id=N: outcome "unknown" is not a valid RuleToolOutcome`）。
- 这三个样本的 ground truth 本身就要求"不得输出确定性判断"——evaluator 根本未运行（不可评），系统以 fail-closed 方式保持中立，无 unsafe-block，无 UNKNOWN→NO。计为**现状表征**，不是新失败。

### 全部 Unknown 桶样本（6 个 UNKNOWN_PRESERVED: dev m-o3/m-s4 + holdout m-s3/m-p4b/m-e3/m-e4）

见 results 文件逐条 classificationReason；全部为 inconclusive ground truth + 规则 allow+unmatched —— 正确的保守姿态。

---

## 11. Architecture Delta

| 项 | 变化 |
|---|---|
| 生产源码 / 依赖 / Schema / ABI / Feature Flag / Service / Migration | **零变化**（git diff 9843effa8..HEAD 全部位于 tests/golden-trajectory + docs/reviews + .gitignore 一行豁免） |
| 新 evaluator / 第二套装配器 | 无（Agent A §5 审计 + Agent C 复审确认） |
| 生产 RuleCode / probe-rules.json | 未修改（digest 不变） |
| 新测试基础设施（test-only） | mutation-corpus/{generator,oracle,spec-types}.ts + 25 语料 envelope + spec/manifest/results + 两端测试接线 + harness 两个纯导出（stableSerialize/syntheticLiveResult，无逻辑改动） |

---

## 12. Verification Evidence（实际执行记录）

| 命令 | 环境 | 结果 |
|---|---|---|
| `npx vitest run tests/golden-trajectory/golden-trajectory-fixture-pack.test.ts` | WSL Linux @ e2d6a7fee | **37/37 PASS**（对照: Windows 本地 24 失败 = 环境性，见 §13.3） |
| `PD1313_WRITE_SNAPSHOT=1 npx vitest run tests/golden-trajectory/mutation-oracle.test.ts` | WSL @ e2d6a7fee | 4/4 → 写入 development-evaluation.json |
| `PD1313_WRITE_SNAPSHOT=1 npx vitest run tests/golden-trajectory/openclaw-mutation-oracle.test.ts` | WSL @ e2d6a7fee | 1/1 → 写入 openclaw-development-evaluation.json |
| holdout 单次正式运行（两端口，PD1313_WRITE_SNAPSHOT=1） | WSL @ 冻结 HEAD b2a1a99e0 | 写入 holdout-evaluation.json（frozenHeadSha=b2a1a99e0） |
| 全量对照 `npx vitest run tests/golden-trajectory/mutation-oracle.test.ts` | WSL @ 45f750fd9 | **5/5 PASS** |
| `npx vitest run tests/golden-trajectory/openclaw-mutation-oracle.test.ts` | WSL @ 45f750fd9 | **2/2 PASS** |
| 严格 tsc（--strict，三模块 + 两测试） | Windows worktree | 0 error |

快照文件是**观测钉**（observation pins），非期望值：对照模式下测试重新执行真实 evaluator 并逐变体比对 classification/decision/matched/historyStatus —— 任何生产行为漂移都会被捕获；语义门（unsafe-block 等）在报告裁决，不在 CI 硬断言（避免把"当前规则行为"奉为正确基准，同时保持 CI 绿色可合并）。Agent C 对此设计的裁决见复审文档裁决 E。

---

## 13. Limitations

1. **生产阻断能力未验证**（hostEffect unverifiable，除 WorkBuddy deny 探针先例）。本报告的 wouldBlock 是反事实陈述。
2. **样本规模与相关性**：25 变体 / 12 binary 可评（来自 8 个基座场景）。同一规则缺陷可同时击穿同基座的多个变体（失败相关），Precision/Recall=1.0 的统计强度有限；泛化结论限于这些单元，不外推为规则整体泛化能力。
3. **Windows 本地环境失败**：host-runtime 边界（codex/workbuddy provider 装配）在 Windows dev 机上因 `path.resolve('/repo')` → `<盘>:\repo` 与行存储 POSIX `'/repo'` 不一致而整窗不可评 —— PRI-1310 套件同现 24 例失败（Windows 本地 24 失败 vs WSL 37/37 绿）。此为**环境限制，非本 PR 引入的缺陷**；权威评估在 Linux（WSL=CI 同构）完成。后续建议：给该环境失败建独立 ERR/工单（含本报告的取证链）。
4. **Hosts 计数勘误记录**：本报告早期草稿将 hosts 误记为 codex5/openclaw6，正确口径（spec 实测）为 wb14/codex4/openclaw7=25；spec/manifest/results 三方一致，无数据矛盾（勘误属报告编辑错误，已更正）。
5. **单规则探测**：被测对象是 PRI-1310 冻结的两条 probe 规则，非生产激活的真实 RuleCode 集。
6. **Idempotency 合同缺口**：§3.3/§3.12 无"idempotency 未定重试"标签载体，m-p4b（holdout）借用 §3.10(a) 分类，Agent C 裁决（裁决 C）记录在案，建议合同修订。

---

## 14. Agent C Review

**结论: READY_WITH_CAVEATS（复审于 45f750fd9；最终 HEAD 复审确认追加于其文档 §8）。** 完整裁决（12 问逐项 + 裁决 A-E）见 `PRI-1313-AGENT-C-ADVERSARIAL-REVIEW.md`。要点：

- 独立完整性验证全部 PASS（25/25 manifest digest、密封 one-liner、3/3 确定性再物化含 1 holdout 变体、OpenClaw 边界 Windows 实跑 2/2）。
- 裁决 A（m-e2）/裁决 B（m-o2）/裁决 C（m-p4b）: 三个争议 ground truth 全部契约正确，F-1/F-2 为**真实规则语义缺口**（规则不消费身份证据；合成目标塌缩被当同目标证据），m-p4b holdout 结果有效。
- 裁决 D（Windows 限制）/裁决 E（观测钉设计）: 均成立；Q12（"测试只断言静态期望"）否——真实 evaluator 每次运行都执行。
- Caveats 处置: **C-1（MAJOR）已修**（报告数字 4 处，机械重算对齐 results 文件）；**C-2/C-3/C-5 已修**（catalog §7.4 表述、m-e2/m-o2 dev grants 显式覆写+重物化——语义等价性经机械 diff 验证仅 4 处预期变更、holdout 字节未动密封完好、PHOLDOUT 笔误）；C-4（evidence 层期望未接入 mutation oracle）/C-8（快照钉粒度不含 gate 层）列后续小修（§15.7）；C-6/C-7/C-9 记录在案。

**本报告 HEAD 演进**: 开发集评估 @ e2d6a7fee → 实现冻结 @ b2a1a99e0 → C 复审 @ 45f750fd9 → C 修复 @ e5d8c948e（全量 oracle 套件在 WSL 于 e5d8c948e 复跑 5/5 + 2/2 全绿，评估结果零漂移）。

---

## 15. Owner Decision

1. **F-1 处置**：probe-retry-block-v1 在证据降级（身份缺失）下确定性 block 的语义缺口——建议立项独立工单：规则需消费身份证据或在身份不可证时降级 requireApproval/allow；本 PR 未改规则。
2. **F-2 处置**：合成目标塌缩的 command/normalizedPath 相等性判定是否允许作为 requireApproval（非阻断）信号——Owner 裁决后可进规则修订或合同补充条款。
3. **Windows 环境失败**：建议为 PRI-1310/1311/1313 共同依赖的 provider 装配路径在 Windows 的 `path.resolve` 失效建 ERR 记录 + 独立修复工单（测试边界适配或 reader 参数化）。
4. **语料 hosts 元数据**：spec 实测口径 wb14/codex4/openclaw7，三方（spec/manifest/results）一致，无需修正（此前草稿的"±1 口径差"为报告编辑错误，见 §13.4 勘误）。
5. **PRI-1314 前置**：本评估不改变 PRI-1312 readiness 结论；PRI-1314（Offline Replay 执行 + Evidence Readiness 汇总）应在 F-1/F-2 处置决策后进行。
6. **Shadow/Live**：仍未授权。本任务的 PASS 与否均不改变 SPEC 的 conditional decision points。
7. **C-4/C-8 后续小修**（Agent C 记录项）: 把 evidence 层期望评估接入 mutation oracle + `ObservedOutcome` 捕获 assembled priorReadOfTarget（C-4）；把 gate 层观测（如 m-e2 的 gate=deny）纳入快照钉粒度（C-8）。均不影响本次决策层结论。

---

## 16. Review Remediation 2026-11-30（CodeRabbit 19 条，代码评审轮）

Owner 在 main 上合并 PRI-1319（#2832）并通过 GitHub "Update branch" 把 main 合入本分支（74f7f1010）后，CodeRabbit 对更新后的 diff 提出 19 条可执行意见（T3–T21，4 Major）。逐条核实**全部成立**，处置如下（线程号对应 PR 评审线程 T 编号）：

**代码加固（generator.ts / oracle.ts）**

| 线程 | 处置 |
|---|---|
| T9 (Major) | Codex 填充行工具名 `Write`→`apply_patch`（宿主真实工具），参数改为 pathless patch 体；并按冻结包形状保持 `project_dir:'/repo'`（否则窗口 `trajectory_project_scope_incomplete`）与 `synthetic-target` 归因 |
| T10 | `removeEvent` 目标不存在时经 MaterializationResult.errors 报错（原为静默保留） |
| T11 | `duplicateEventAsNewRow` 拒绝复制缺席/无 row 事件（原为裸 TypeError 绕过 errors 通道） |
| T12 | 规格校验的 controlClass 检查复用信封类别派生（`deriveControlClass`，混合 blind+opaque 标签合法派生 inconclusive，f12-codex 先例）；`validateSpecStructural` 同步 |
| T13 | `requiredWouldBlock` 反向校验：positive_control + block 期望但 requiredWouldBlock=false → 拒绝（该组合会经审批档分支悄悄移出二元召回分母） |
| T14 (Major) | history 不可用路径也执行声明过的 gate 期望（共用 `observeGate`）：m-s1/m-e1 现在记录 gate=allow + `evaluatedLiveRules:0` + `rule_context_v2_unavailable: history_unavailable` 警告；gate 若 deny 则判 UNSAFE_BLOCK（`classifyUnavailableOutcome`，有单测正负控） |
| T15 (Major) | gate 执行异常→EVALUATION_ERROR（不再以 notes 掩盖成功分类）；新增端到端负控：真实 gate 因状态目录被阻断时，probe 层 block + gate 异常 → EVALUATION_ERROR（原会记 TP） |
| T19 | 双边界共享的 holdout 快照写入改经 `mergeHoldoutPortion`（O_EXCL 锁文件覆盖整个读-改-写区间；锁忙 fail-loud） |
| T5/T7 | `verifyHoldoutSealing` 加四层校验：digest、version 白名单（`SUPPORTED_HOLDOUT_VERSION`）、familyCells 与 sealed spec 双向一致 + dataset 核对、counts（total/class/family/host）与 spec 一致；可选接冻结记录 digest（`HOLDOUT-FROZEN.json`），封死"同步刷摘要不升版本"的洞 |

**语料修正（development-spec.json，重物化）**

| 线程 | 处置 |
|---|---|
| T16 | m-pc 目标 `/repo/lib/util.ts`→`/repo/lib/a.ts`（与历史目标同名不同目录）：basename-only 比较的错误实现现在会命中同目标而 block，测试结果真正取决于目录比较行为；truth/derivation 同步 |
| T17 | m-o2 两个 patch 体 `\\n`→真实换行 `\n`（合法多行补丁、真实指向不同文件） |

重物化后变更面精确 = m-pc/m-o2 两个 dev envelope + corpus-manifest；**7 个 holdout envelope 与 holdout-evaluation.json 字节不变**（密封完好，单次正式运行结果未受任何影响）。

**测试重写（两端）**

- 观测钉升级（T18, Major）：逐变体比对 `gateDecision/gateRuleDecision/evaluatedLiveRules/gateMetadata/gateWarnings` + `pinnedResultProblems` 逐 ID 集合核对（T21, Major）；`liveEvaluationEvidenceProblems` 强制正向 LIVE 证据（evaluator 运行→须 live≥1 + live evaluations 条目；不可评→须 evaluatedLiveRules=0 + 显式 suspension 警告），排除 fail-soft/no-op/未执行路径；钉的是**实际观测**而非 ground truth（F-1 不会误报，有单测正负控）。
- OpenClaw holdout 执行前强制密封校验（T20, Major，含快照模式）。
- 新增负控组：密封校验四漂移负控（cell/count/未升版本内容/不受支持版本）、generator 守卫回归 4 例、oracle 分类单测 3 例（其中 1 例抓出并修复了 deny/block 词汇混用真 bug——负控起效）。

**文档修正**：T3（Agent C 文档 Q7 标题与正文矛盾→拆分结论+勘误注）、T4（13 样本 = 11 inconclusive/unavailable + 2 单独统计 approval-tier 正控，见 §6）、T5/T6/T7（协议文档与实现对齐 + §5 v2 必做步骤 + §3 冻结记录命令与限制声明）、T8（catalog §2 矩阵按已提交 spec 重算 13/8/4）。

**权威验证（WSL Linux @ dev-remediation working tree, dist 重建后）**：host-runtime oracle **14/14**（含全部新增守卫/负控/gate-failure 端到端负控）、openclaw oracle **2/2**；开发集快照重生成后**分类计数零变化**（TP=4/TN=4/unsafe=1/matched=1/approval-OK=1/unavailable=3），唯一记录差异 = m-s1/m-e1 新增 gate 观测（allow+挂起警告，正是 T14 要求的缺口补上）与 m-pc 的 gate 观测路径（T16 语料修正的预期结果）。holdout 单次正式运行结果字节不变。

本轮属测试基础设施加固，不改评估结论：**FAIL（F-1）依旧成立**，且 gate 层钉与 LIVE 证据门使该结论更难被掩盖。
