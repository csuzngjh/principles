# PRI-1326 RuleCode Evidence Compatibility Remediation — 实施交付报告

> 工单：PRI-1326（审计已合并 #2850；本报告覆盖其"最小安全整改顺序"第 1–6 步的实现）
> 分支：`ai/PRI-1326-evidence-compat-remediation`（base `afdda451e` = origin/main）
> PR：https://github.com/csuzngjh/principles/pull/2852（OPEN，待 Owner 评审；未合并）
> 性质：工程交付。**本次完成的含义是 Evidence Compatibility Gate 工程交付完成，不等于 Owner 已批准生产激活，不扩大 Shadow/Live。**

---

## A. 执行摘要

**解决了什么**：PRI-1326 审计指出的三层结论中最关键的一层——"预防链未机器闭环"——已在工程上闭环：

1. 激活准入门禁：不符合 PRI-1324 证据语义的 RuleCode（四类缺陷）在 `canActivate` 被 fail-closed 拒绝，且拒绝携带结构化原因与下一步建议；
2. 存量分类：全部 validated rule 工件（active 与历史）由只读 read model 分类为 compatible / incompatible / unverified，incomplete 与 scan_failed 绝不清洗成 clean；
3. 生成端缺陷：deterministic template 不再生成无证据约束的 raw-path 匹配；
4. 评估端覆盖：系统对抗用例从 2 条（context 可用性）扩展到 16 条（+14 条目标证据/调用身份退化矩阵）。

**最重要的缺陷**（按审计定级）：F-2（P1 系统性预防缺口）——Artificer prompt 已教授正确语义但仅是"建议"，本次将其落为机器强制；F-1（P1 潜在/再激活风险）由同一门禁 + 只读分类覆盖（历史上确有 1 个同类工件到达过 live 通道，当前均已停用）。

**是否达到生产级兼容性门禁要求**：是。以真实生产调用链（真实 SQLite store、真实 sandbox 门禁、真实 CLI/Console 消费面）验证；全套件 10346 tests 全绿。**未越权**：不激活、不停用、不迁移、不重写批准记录、不扩大 Shadow/Live。

## B. 规范一致性

* 使用的既有规范：`docs/specs/SPEC-RULECODE-QUALITY-001-v0.2.md`（未新建立平行总体 SPEC）；整改需求唯一来源 `docs/reviews/PRI-1326-RULECODE-EVIDENCE-COMPATIBILITY-AUDIT.md`（从 origin/main 读取最新版，PR #2850 已合并，非本地过期副本）。
* PRI-1324 契约继承方式：**零重定义**。`RuleTargetEvidence` / `RuleCallIdentityRelation` 枚举、`computeBehaviorFacts` 的"双侧 structured_path 才能正向同目标、弱证据降级 unknown、缺失按 unproven"语义全部原样复用；scanner/matrix 只是这些语义的检测与退化用例表达。缺失 `callIdentityRelation` 一律按 unproven 处理；`paramsSummary.path` 不被当作已证明证据；未通过降低证据标准让历史规则重新通过（恰恰相反——原可通过的历史形状现在被拒绝）。
* 架构重复避免：未新建治理系统、Policy Engine、Event Store、迁移服务、第二套激活注册/审批系统/兼容性 Read Model/Dashboard/账本；复用 `legacy-rule-contract-scanner` 的掩码技术与消费模式、`RuleHostWriter.canActivate` 单一准入缝、`ActivationCompatibilityReadModel`、`pd runtime compatibility-scan`、Console 5B-F 视图链、evaluator 对抗用例生成点与 sandbox 重放执行器。

## C. Reality Audit（Connection Before Creation）

**已存在的能力**：
* 可执行性掩码（`maskNonExecutableText`，长度保持 1:1）；
* 激活准入 choke point（`canActivate`，promotion 经 `validateProductionArtifact` 复用同一缝，实测 `runtime-activation.ts:688/726`）；
* 兼容性 read model + CLI + Console 三面消费链（含 skip 聚合/incomplete 语义的成熟先例）；
* 正确语义参考实现（`computeBehaviorFacts` + `probe-rules.json` probe 规则）。

**只是没接通的能力**：证据语义检查本身没有"缺失的能力"需要发明——它是把既有掩码扫描技术对准 PRI-1324 语义的新检测点，接在既有准入缝与既有 read model 上。

**真正缺失（本次新建）**：
1. evidence-semantics scanner 模块（检测逻辑本体）；
2. read model 的证据分类段（对全量 validated 工件的查询投影）；
3. evaluator 的目标证据退化用例族 + 重放输入的 provenance 覆盖点（additive 可选字段）；
4. template 生成器的证据门禁。

**最终修改了什么 / 为什么不修改其他模块**：
* 未改 `rule-context-v2.ts`（契约本体）、`artificer-prompt-builder.ts`（已正确、advisory 性质保留）、`behavior-history.ts`（生产者正确）、`production-rulehost-gate.ts` 与 host-runtime 本地扫描副本（published-bundle 发布约束——运行时执行背stop 列为 follow-up）、Artificer/Evaluator 主体、Owner 审批流、SQLite schema、feature flag 体系。

## D. 代码变更清单

| 文件 | 变更 | 对应需求 |
| --- | --- | --- |
| `packages/principles-core/src/runtime/internalization/evidence-semantics-scanner.ts` | 新增：4 类缺陷扫描（A raw normalizedPath 比较 / B paramsSummary path-command fallback / C callIdentityRelation 未验证 / D 非 v2 隐藏 context 读取），双掩码位置对齐判定可执行性，注释与字符串不误报 | P0-1 |
| `packages/principles-core/src/runtime/activation/writers/rule-host-writer.ts` | `canActivate` 在 sandbox 前无条件运行扫描；拒绝 = `evidence_semantics_incompatible:<classes>` + nextAction，riskLevel high | P0-2 |
| `packages/principles-core/src/runtime/activation-compatibility-read-model.ts` | 新增 `evidenceCompatibility` 只读分类段（全量 validated rule 工件、active 归属、skip 聚合、incomplete 语义、scan_failed 保 incomplete） | P0-3/P0-6 |
| `packages/pd-cli/src/commands/runtime-compatibility-scan.ts` | 人类输出 + `--json` 证据段；exit 契约不变（升级 preflight 范围保持退役符号维度）；导出 `formatTextOutput` 供接线测试 | P0-6 |
| `packages/pd-console/src/shared/compatibility-scan-contract.ts` / `server/routes/compatibility-scan.ts` / `ui/utils/validators.ts` / `ui/pages/activation/ActivationPage.tsx` / `ui/i18n/{en,zh-CN}.json` | Console 全链接入：契约视图、路由映射（byClass/activeArtifactIds/unverifiedCount）、fail-closed validator、激活页状态行、双语文案 | P0-6 |
| `packages/principles-core/src/runtime/internalization/template-generator.ts` | pathRegex 分支生成 `targetEvidence === 'structured_path'` 门禁；command/content 分支保留（当前动作形状匹配）并注释边界 | P0-4 |
| `packages/principles-core/src/runtime/internalization/v2-adversarial-cases.ts` | 新增 `generateTargetEvidenceAdversarialCases`（14 条退化用例） | P0-5 |
| `packages/principles-core/src/runtime/golden-trace.ts` | additive：`GoldenTraceCaseSchema.actionTargetEvidence`（closed-set 校验）、`SyntheticRuleHostInputOverrides.actionTargetEvidence`、`createSyntheticRuleHostInput` 应用覆盖 | P0-5 |
| `packages/principles-core/src/runtime/internalization/{adversarial-case.ts,evaluator-output.ts}` | AdversarialCase 贯通 + closed-set 类型守卫（无 as-cast） | P0-5 |
| `packages/principles-core/src/runtime/internalization/{refiner-sandbox-wrapper.ts,golden-trace-replay-validator.ts}` | 两个重放执行器传入 provenance 覆盖 | P0-5 |
| `packages/principles-core/src/runtime/internalization/evaluator-runner.ts` | write-kind 生成点返回 context 用例 + 矩阵用例 | P0-5 |
| `packages/principles-core/src/runtime/{index.ts,internalization/index.ts}` | barrel：仅 +1 类型导出（`EvidenceCompatibilityReport`，带 admission 记录）；scanner 刻意不导出（消费者走内部导入） | P3/导出门 |
| `packages/principles-core/src/runtime/proven-channel-baseline.ts` | 生产源内联合成规则按契约重写（原为 raw startsWith + paramsSummary.path fallback——审计 F-4 在生产源的实例） | AC-14 整改 |
| `packages/principles-core/src/runtime/activation/__tests__/helpers.ts` | 共享 fixture 规则改证据兼容形状；golden trace 参数键改用提取器可识别的 `path` | AC-14 整改 |
| `packages/principles-core/src/runtime/internalization/__tests__/evaluator-out-of-scope-governance.test.ts` | 治理路由 fixture 改为仅经 unavailable/truncated 姿态触发 out-of-scope，其余走 structured-path 策略 | AC-14 整改 |
| `packages/host-runtime/tests/fixtures/golden-trajectory/README.md` | fixture 意图分离标注 | P0-7 |
| 测试文件 ×9（scanner 26 / writer +6 / read-model +6 / CLI +5 / console +4 / matrix 11 / E2E 4 / 两处既有 pin 更新） | 正/负/FP/负控/生产路径 | Phase 1/3 |
| `.changeset/pri-1326-evidence-compatibility-gate.md` | 五包 changeset | 发布链 |
| `SOURCE-AND-PLAN.md` | Reality Audit 记录 | Phase 0 |

## E. 测试报告

**总数与结果**（worktree 实测，非模型自报）：

| 套件 | 结果 |
| --- | --- |
| principles-core 全量 | **564 文件 / 10346 tests 全部通过，0 失败，exit 0**（`.tmp/pri1326-core-suite-v3.log`） |
| scanner 套件 | 26/26 |
| writer（canActivate） | 75/75 |
| read model | 19/19 |
| CLI 显示契约 | 5/5 |
| Console 路由+validator+UI | 693/693（含新增 4+2） |
| 对抗矩阵 | 11/11 |
| E2E（真实 SQLite + 真实 sandbox 门禁） | 4/4 |
| pd-cli 命令套件 | 159/159 |
| host-runtime 证据生产者 | 48/48 |
| openclaw-plugin tests/core | 944 通过 / 3 失败 = **既有环境性 flake**（见下） |

**原缺陷复现证据（修复前红）**：
* F-3：既有 template 测试钉死 raw-path 输出形状（`template-generator.test.ts:21`、`principle-compiler-core.test.ts:31` 原断言），修复后钉死 guard 形状——新旧断言互斥即红/绿证据。
* F-1/F-2：canActivate 在旧代码中无任何证据检查（Phase 0 逐行核实的实现真相）；`evidence_semantics_incompatible` 原因串在旧代码中不存在，writer 套件对其断言仅在含新门禁时通过。
* 审计 F-1 的真实形状类（历史 normalizedPath 比较、paramsSummary fallback、identity 缺失即用）作为 scanner 用例与 matrix 的 raw-path 规则负控保留——**负控在 pre-fix 形状上红、在 evidence-aware 实现上绿**（matrix 套件 11/11 显式断言）。

**端到端调用链**（E2E 测试，真实组件）：artifact → 内容解析/版本校验 → evidence-semantics scanner → 激活准入（真实 sandbox gate deps）→ read model（真实 `pi_artifacts ⋈ activations`）→ operator 输出。负向：不安全工件拒绝 + 分类 evidence_incompatible（ACTIVE 归属）；不可读工件 → incomplete（非 clean）；DB 失败 → scan_failed 且证据段带 reason。

**负向测试覆盖**：四类缺陷各自的拒绝路径；缺失 `requiresContextVersion` + 读 context → fail-closed；`"2"`（字符串）不视为 v2 → fail-closed；sandbox 未被调用（门禁前置性）；扫描器对注释/字符串/null 检查/typeof/字面量命令匹配不误报。

**历史兼容性扫描结果**：见 F 节。

**既有 flake 说明（非本 PR 回归）**：openclaw-plugin `config-health.test.ts` 在目录级并发运行时 3 例失败，但 (a) 单文件运行全绿；(b) 排除本 PR 修改的文件后目录运行仍复现——与本次改动无关的 Windows 跨文件环境污染，已在本地证据中区分记录。

## F. 历史 Artifact 处理（真实数据）

以工作树内新构建的 read model 对真实生产工作区做**严格只读**扫描（聚合计数，不含规则文本/路径/轨迹内容）：

| 工作区 | validated 工件 | compatible | incompatible | unverified | 备注 |
| --- | ---: | ---: | ---: | ---: | --- |
| WorkBuddy `~/.workbuddy/pd-workspace` | 0 | 0 | 0 | 0 | 无持久化工件 |
| Codex `~/.codex/pd-workspace` | 1 | **1** | 0 | 0 | 审计中的 active shadow design-gate 规则；证据兼容 |
| OpenClaw | — | — | — | — | **NOT SCANNED**：原工作区路径已退役/隔离（`pd-retired-quarantine-20261027`），审计 §4.3 的 5 个工件所在位置已不存在；其再激活本就须经新门禁 |

quarantined：0（本次不删除、不停用、不迁移——隔离 = 门禁拒绝再激活 + 分类可见）。

**需要 Owner 后续处理的对象**：
1. OpenClaw 隔离区中审计命名的 3 个不兼容指纹（`f9a49916b3dd` / `2f82cee56644` / `9606abaf4aba`）的处置（再生成/迁移/永久退役）；
2. 审计裁决维持：Shadow/Live 扩展仍冻结，待 Stage 1A blockers 与本门禁同时关闭后另行评估。

## G. 架构复杂度审查

* 是否新增持久化状态？**否**（分类为只读投影；无新表、无迁移）。
* 是否新增数据表？**否**。
* 是否新增公共接口？**1 个类型**（`EvidenceCompatibilityReport`，公共字段 `evidenceCompatibility` 的命名类型，pd-cli 消费；已记录 export admission，baseline 同步，门禁绿）。scanner 本体刻意不做 barrel 导出。
* 是否新增依赖？**否**。
* 是否新增后台服务/worker？**否**。
* 是否新增 feature flag？**否**（回滚 = revert，与 retired-symbol backstop 先例一致）。
* 复用既有资产？scanner 掩码技术、canActivate 单一准入缝、read model + CLI + Console 消费链、PRI-1324 契约本体、probe 范本、evaluator 生成点与重放执行器——全部复用。
* 可进一步简化处：scanner 的双掩码可抽象为共享工具（当前仅两处使用，按 P7 暂不抽）。

## H. GitHub / Linear

* **Branch**：`ai/PRI-1326-evidence-compat-remediation`（worktree `D:\Code\_worktrees\principles\PRI-1326-evidence-compat-remediation`，lease 持有 zcode）
* **Commits**（5 个，全部已推送）：
  1. `5e311c284` scanner + template 修复 + SOURCE-AND-PLAN
  2. `f68b9e3ca` 激活门禁 + read model + CLI/Console 接入
  3. `605d9f94e` 对抗矩阵 + 重放字段贯通
  4. `1b1351d13` fixture 意图分离 + changeset
  5. `da899a0b8` canonical fixtures 对齐（全量回归整改）
* **PR**：https://github.com/csuzngjh/principles/pull/2852（OPEN，MERGEABLE 待 CI，**未合并**——遵守"AI 不合并"）
* **Linear**：PRI-1326 → 状态重开置 **In Review**；已留中文证据评论（含整改内容、验证矩阵、生产只读扫描结果）；未重复建新工单。

## I. 剩余风险

**已解决**：审计 F-1（再激活风险——门禁覆盖全部激活动作入口）、F-2（预防缺口——生成/评估/激活三层的机器闭环）、F-3（模板缺陷）、F-4（fixture 意图分离 + 生产源范本整改）。

**尚未解决（follow-up，已列 PR）**：
1. host-runtime 运行时执行背stop（需 published-bundle 同步策略；当前无 active 不兼容规则，风险受控）；
2. 历史工件再生成/迁移工具（须经新门禁执行）；
3. scanner 静态局限：仅检查当前侧 guard 的历史路径比较无法识别（对抗矩阵在重放层补该语义）。

**BLOCKED**：无。

**需要 Owner 决策**：
1. OpenClaw 隔离区 3 个不兼容工件的处置方式；
2. PR 合并后的 Shadow 扩展评估（须与 Stage 1A blockers 同时关闭）。

**未来可考虑（不属于本次）**：Console 激活页证据段整页化；scanner 双掩码共享工具化；`te-v2-*` 用例的 per-rule 定制化。

---

*报告生成：ZCode（PRI-1326 整改执行会话，2026-12-01）；所有结论均有源码、测试日志或真实运行证据支撑。*
