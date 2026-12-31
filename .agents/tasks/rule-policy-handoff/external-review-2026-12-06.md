# RulePolicy 三个堆叠 PR 独立评审

评审者：独立外部评审（未参与实现）  
评审对象：#2929 → #2936 → #2940  
评审 HEAD：#2940 `4cc707ede84542ee8e054f26a43869ee8762ad2e`；`origin/main` = `794899f62d4e999da4b86c9aae39f99966797bf2`  
评审证据目录：`.tmp/review/`

# 总体结论

- #2929：**修复后可合并**。阶段 1 代码主体我没有发现 P0/P1 正确性问题，但必须先替换 `PRI-0`、重新基线到当前 main、处理 holdout-v2 派生信封的 Owner 决定；它不是当前堆叠的直接祖先状态，不能按现状无脑顺序合并。
- #2936：**当前不可合并；修复后可重新评审**。裸 `pd` 恢复控制可被本地假冒二进制绕过，是我确认的安全边界缺口（P0）；另有跨宿主 session 身份混淆、schema/宿主默认值等必须先定夺的问题。
- #2940：**当前不可合并；需要设计修正后重新评审**。RulePolicyV2 在生产上没有可用的 Owner enforcement 写入路径，提醒计数与真实送达/物理 tool call 脱钩，`session.writeTargets` 的“下限”被表达式引擎当作精确数使用；这些不是测试边角，而是核心语义缺陷。

**推荐动作**：不要按现状合并任何一个。先修 #2936 的恢复控制安全边界和身份模型，再修 #2940 的 enforcement 生产路径、提醒计数/送达语义、lower-bound 类型语义；随后把整个栈 rebase 到最新 `origin/main`，替换全部 36 个 `PRI-0`，补跑完整 Verify Merge Gate/真实宿主验证后再评审。

合并干跑：`git merge-tree --write-tree origin/main HEAD` 失败，`packages/host-runtime/src/index.ts` 有 content conflict。未 push、未改分支。

# 每个 PR

## #2929（阶段 1：unknown outcome、K9、session write-target facts）

### 阻塞问题（P0/P1）

没有发现阶段 1 代码本身的 P0/P1，但以下是合并前的硬性流程阻塞：

- [P1] **36 个 export admissions 仍是 `PRI-0` 占位，其中阶段 1 至少 4 个**  
  `packages/principles-core/src/runtime/__tests__/fixtures/export-admissions.json`  
  证据：`node scripts/check-core-export-surface.mjs` 通过，但输出明确列出 `+36`，全部 `admitted PRI-0`；我另用脚本统计 exactly 36。该 gate 只机械接受占位，不证明真实工单/Owner 授权。评审指令明确要求合并前替换。
  - 建议：为每个新增 export 填真实 Linear/工单号与 Owner 复核依据；否则删除对应公共面。

- [P1] **堆叠拓扑已经失效，不能按“当前 head 顺序”直接合并**  
  证据：`#2929` head `8d0facee7` 是把旧 main 合入阶段 1 的 merge commit；`merge-base(#2929,#2936)=67fd56402`，`#2936` 不是 `#2929` head 的 descendant；`#2940` merge 到当前 main 已在 `packages/host-runtime/src/index.ts` 冲突。
  - 建议：等代码问题修完后，整栈重新 rebase/restack 到最新 main，再重跑完整 gate。

### 非阻塞问题（P2/P3）

- [P2] **OpenClaw 无效/缺失 session 的早退分支没有携带结构化 `sessionWriteTargets`**  
  `packages/openclaw-plugin/src/core/rule-context-assembler.ts`（早退使用 `UNAVAILABLE_RULE_CONTEXT`）；`packages/principles-core/src/runtime/internalization/rule-context-v2.ts`  
  证据：正常路径在 history 查询前计算并透传 `sessionWriteTargets`，但 falsy/empty session 直接返回冻结 sentinel， sentinel 无该字段。影响较小，因为此时本来没有可信 session 可计数；但与“每个 context 分支都带字段”的要求不一致。
  - 建议：要么明确 SPEC 允许无 session 早退省略该 fact，要么让 sentinel 携带结构化 `unavailable`。

- [P2] **holdout-v2 `m-ta2` 派生信封被重新生成，评测含义需要 Owner 显式确认**  
  证据：PR 自述改写了一个已封存 holdout-v2 派生信封；error-context 也把 generated fixture 同 EP-06  HIGH 命中关联。  
  为什么重要：如果 golden 期望值来自当前实现而不是独立冻结语义，回归语料会把当前缺陷固化成“正确”。  
  建议：不要只在 PR 描述里说明；补一份 rebind 证据，证明 reviewed outcomes 未移动，或由 Owner 明确接受语义变化。

- [P3] **`includesCurrent` 恒为 `true` 的语义容易误导**  
  `packages/host-runtime/src/session-write-targets.ts`  
  即使当前目标不可证明或被排除也返回 true。当前该字段似乎只是信息性，不影响计数正确性；建议重命名或改为真实三态/删除。

### 已验证无问题的重点项

- p3 全量 `npm run build` 通过；阶段 1 相关 host-runtime/core 测试包含在 154 + 320 个 targeted 测试中通过。
- `sessionWriteTargets` 实现确实是下限方向：只计可证明项目内目标，排除 blocked、合成 `<...>` 标签、截断 header、不可证明目录；读取异常会变 structured `unavailable`。未看到多计路径。
- `toPolicyPathKey` / `matchesAnyPrefix` 使用整段 prefix；空 prefix 不匹配；win32 lower-case。我的 probe 中 `SRC/A.ts` → `src/a.ts`。
- K9 路径边界有整块匹配，不是裸 `startsWith`；`../` 不会简单当作项目内。
- `unknown` outcome 加入后，现有行为计数逻辑不把 unknown 当 failure/success； targeted core/host 测试均绿。

### 我没能验证的事项与原因

- 没有完成“挑 3–5 个关键测试，临时改坏被测代码确认变红”的 mutation red 验证；时间主要花在阶段 2/3 安全与语义对抗上。PR 自称 `policy_digest_unbound` mutation 未杀死，不能视为已解决。
- 没有在 `origin/main` 独立复现 host-runtime golden-trajectory 44 个失败；当前 main 已合入 Windows fixture 修正 #2939，原基线声明很可能已过时，必须重新跑而不能引用旧结论。
- 未做真实新装宿主端到端实测；本评审只读源码、单元/property/integration 测试与局部 Node probe。

## #2936（阶段 2：认知动作、Mode_Store、`pd mode`、恢复控制面）

### 阻塞问题（P0/P1）

- [P0] **裸 `pd` 恢复控制可被假冒二进制绕过**  
  `packages/principles-core/src/runtime/internalization/bash-risk.ts:128-154`；`packages/host-runtime/src/mode-state-facts.ts:273+`  
  证据：
  - `isModePdExecutable` 对 `word === 'pd'` 无条件 `return true`。
  - 我在 `.tmp/review/fakepd/pd.cmd` 放了一个只 echo 的假二进制，然后运行 Windows cmd：`pd mode declare --workspace w --project p --session s --file x.json`，输出为 `FAKE_PD_EXECUTED mode declare ...`（见 `.tmp/review/fake-pd-cmd-output.txt`）。
  - probe 同时确认：未授信绝对路径、链式命令、重定向、`./pd` 会被拒绝；这说明作者知道威胁模型，但裸 `pd` 仍完全依赖 shell 查找环境。
  - 为什么重要：恢复控制命令被 RulePolicy 明确豁免。命令文本看起来是合法的 `pd mode declare`，但实际执行的二进制可以任意作恶；在 cmd 当前目录解析或 PATH 可被影响时，这就是拦截器后门。
  - 建议：不要把 bare `pd` 当 trusted。hints 与 recognizer 都只使用 installer 可证明的绝对 shim；无法证明 shim 时，不生成恢复 hint，也不把 bare `pd` 标为 recovery control。若 Owner 明确接受裸 `pd` 残余风险，也必须写进 SPEC 的威胁模型并用 host shell 语义逐项证明；我不建议接受。

- [P1] **Mode_Store/reminder 读取不按 `host_kind` 分区，跨宿主 session id 碰撞会互相满足义务/消耗额度**  
  `packages/principles-core/src/runtime/store/mode-declaration/sqlite-mode-declaration-store.ts:605-611,685-693`；`packages/host-runtime/src/mode-state-facts.ts:203-204`  
  证据：schema 存 `host_kind`，CLI 也写 `host_kind`，但 `listForSession` 和 `countWaiversForRule` SQL 只按 `project_workspace_path + host_session_id` 过滤；`loadModeStateFact` 根本不传 host kind。reminder 查询同样只按 project+session。  
  为什么重要：仓库自己的 trajectory 代码已承认不同宿主 session id 可碰撞；一旦碰撞，OpenClaw 的 declaration/waiver 可以让 Codex 的同 id session 满足义务或豁免规则。这会产生错误放行。  
  建议：把 host identity 明确建模为 `(host_kind, host_session_id)` 复合键，所有读取、quota、reminder 查询都按 host 过滤；若产品故意把 session id 视为跨宿主全局唯一，必须在 SPEC 中写出并证明每个宿主 id 不会碰撞。

### 非阻塞问题（P2/P3）

- [P2] **无 `--host` 且 trajectory 无法归因时默认写 `openclaw`，会污染审计事实**  
  `packages/pd-cli/src/commands/mode.ts:223-229,290-310`  
  证据：`readObservedHostKinds` 吞掉查询错误返回空数组；`resolveHostKind` 在无法推断时返回 `DEFAULT_HOST_KIND='openclaw'`。  
  评估：由于当前读取不按 host 过滤，错误 host 暂时不改变义务判定，所以我没有把它单独定 P1；但它会写错 append-only 审计列，并会让未来正确按 host 过滤后变成功能 bug。建议拒绝并要求显式 `--host`，仅在单一可信 host 时自动推断。

- [P2] **schema baseline 变了但版本仍是 `004`，所有既有 004 工作区都会因 drift 硬失败**  
  `packages/principles-core/src/runtime/store/sqlite-connection.ts:14,784-799`  
  证据：我模拟旧库（删除 `mode_declarations`、policy 表、`activation_decisions.enforcement_json`）后 reopen，得到：`state.db schema baseline is incompatible (found: 004 (drifted object: table:activation_decisions drifted from baseline DDL), required: 004)`。  
  好处是 fail loud，不是静默坏掉；代价是升级后所有现有开发工作区都不可用，恢复路径要求备份/归档再 init，不是简单 `pd runtime init --confirm`。Clean-Slate 可以接受破格式，但这必须是 Owner 明确决定；至少建议升版本并把恢复步骤写得更不容易误操作。

- [P2] **waiver quota 检查与写入不在同一事务，配额可被并发合法调用越过**  
  `packages/pd-cli/src/commands/mode.ts:607-616`；`sqlite-mode-declaration-store.ts:685-744`  
  证据：先 `countWaiversForRule`，后 `store.waive`；`waive` 只在自身 transaction 内分配 revision，不重新检查 quota。两个并发 CLI 进程都可读到 quota 未用完然后都写入。  
  评估：PR 已自述。虽然并发 Owner 操作少见，但宿主 agent 可以并行发起多个恢复命令；quota 是 Owner 控制语义，建议阻塞合并前修掉。修法：在 store 增加 `waiveWithQuota`，同一 IMMEDIATE transaction 内 count + insert + readback。

- [P3] **`readObservedHostKinds` 静默吞 DB 错误**  
  `packages/pd-cli/src/commands/mode.ts:223-229`  
  这违反 rc-9 的精神；应返回结构化 `host_attribution_unavailable` 并拒绝或要求 `--host`。

### 已验证无问题的重点项

- 认知动作注册表、declaration/waiver JSON 校验、路径/大小限制、读出 reparse、revision continuity、append-only triggers 的实现总体严谨。
- targeted pd-cli 测试：`mode.test.ts`、`mode-rule-policy-seam.test.ts`、`mode.waive-quota.property.test.ts` 共 98 passed / 1 skipped。
- targeted core mode store/property tests通过；sanitizer 对 AWS key、PEM、Bearer 在 Mode_Store 与 Decision_Ledger 写入路径有拒绝测试。
- 链式命令、重定向、未授信绝对路径、`./pd` 在 recognizer probe 中均被拒绝。
- `pd mode` 有真实 Commander wiring/CLI tests；未看到 `--json` 多对象输出问题。

### 我没能验证的事项与原因

- 未做 symlink/路径穿越的完整 filesystem matrix；源码显示使用 realpath 并要求位于 `<project>/.principles/modes/` 内，但我没有逐平台构造 NTFS junction/symlink。
- 未验证真实 OpenClaw/Codex/WorkBuddy session id 的实际唯一性；这正是我建议按 host 分区而不是依赖假设的原因。

## #2940（阶段 3：Fact Catalog、表达式、RulePolicyV2、gate、ledger、三宿主送达）

### 阻塞问题（P0/P1）

- [P1] **生产上没有 Owner enforcement 的写入路径，RulePolicyV2 正常流程永远无法被激活执行**  
  `packages/principles-core/src/runtime/activation/activation-control-types.ts:21`；`packages/principles-core/src/runtime/activation/sqlite-activation-safety-store.ts:195-207`；`packages/host-runtime/src/rule-policy-active.ts:113-137`  
  证据：
  - gate 要求最新 activation decision 里的 `enforcement_json`，缺失即 `enforcement_missing` 并跳过。
  - 但 `ActivationDecisionRecord` 类型没有 enforcement 字段；生产 promotion/deactivation/recovery INSERT 全部不写 `enforcement_json`。
  - 全库搜索 `enforcement_json` 的生产 writer：只有 reader/schema/test fixture；`packages/host-runtime/tests/helpers/rule-policy-gate-fixture.ts` 手工 SQL 造数据，不是生产路径。
  - 为什么重要：阶段 3 的核心 observable behavior 在真实 Owner 流程不可达；测试 green 是测试直接写数据库造成的假象。违反 mvp-q-2/how-observed，也使“Owner 决定执行力度”的 contract 没有实现。
  - 建议：明确 Owner 在 promotion/activation 决策时如何选择 observe/remind/block、升级阈值、waiver quota；把该字段纳入 activation decision type、UI/CLI、digest/evidence binding、idempotency 和审计；增加一条从 Owner approval 到 gate enforcement 的端到端测试。

- [P1] **提醒升级计数既不是“实际送达次数”，也不是“物理 tool call 次数”**  
  `packages/host-runtime/src/production-policy-gate.ts:306,459,487-495`；`packages/principles-core/src/runtime/store/rule-policy/sqlite-decision-ledger-store.ts:689-717,760-767`；`packages/openclaw-plugin/src/hooks/policy-advisory.ts:75-100`  
  证据：
  - gate 在返回宿主前就写 ledger；`advisoryDelivered` 只根据是否生成了 advisory 文本设置（`production-policy-gate.ts:306,459`），并不知道 adapter 是否真送达。
  - OpenClaw 缺失 `toolCallId`、pending 溢出、过期、synthetic/错误 tool result、message 形状不符都在 `policy-advisory.ts` 之后才被发现；此时 ledger 已经写入。
  - `listRemindersForSession` 查询只看 `mode='live' AND conclusion='remind'`，不看 `advisory_delivered`。
  - 我的 `.tmp/review/ledger-adversarial-probe-output.json`：同一逻辑输入写两次得到两个 random UUID；schema 无 `tool_call_id`；即使一行 `advisoryDelivered=false` 也仍被 reminder query 返回。
  - Codex 自己的 evidence recorder 注释也说 `additionalContext` 的 host consumption “not confirmable”。
  - 为什么重要：`escalateAfterReminders` 的产品语义是“忽略/收到提醒 N 次后升级”。当前实现会在未送达或重复 hook 投递时错误升级为 block，或在重复投递时把一次行为算多次。正常使用中会产生错误拦截。
  - 建议：把 delivery outcome 建模成宿主回执（至少 delivered/undelivered/unknown + toolCallId/attempt id），reminder escalation 只统计已送达且去重的 physical call；若宿主不能确认，应保持 observe 或明确按 Owner 选择的保守语义，而不是隐式当作 delivered。

- [P1] **`session.writeTargets` 是 lower bound，却被表达式系统当精确 number 求值**  
  `packages/principles-core/src/runtime/internalization/rule-policy/fact-catalog.ts:129`；`packages/host-runtime/src/fact-assembler.ts:321-324`；`packages/principles-core/src/runtime/internalization/rule-policy/rule-expression.ts`（number compare）  
  证据：SPEC v0.4 明确写“本会话已修改文件数（下限）”；assembler 把 `lowerBound` 直接放进 number fact。我的 probe：表达式 `session.writeTargets < 3` 在 lowerBound=2 时返回 `true`，但 lowerBound=2 与实际值 5 完全相容，因此这个 true 是不可证明的。  
  为什么重要：这违反三值逻辑的核心目的。`>=` 场景主要造成漏触发/错误 false；`<`、`<=`、`!=` 可造成错误 true，从而错误 remind/block。  
  建议：把 fact type 改成 `lowerbound` 或 interval/proof-aware 类型，并为每个比较符定义可证明语义。例如 lower bound `L`：`L >= n` 可证 true，否则 unknown；`<`/`==` 通常不可证；不要把它当 exact number。若只允许 `>=`/`>`，也应在表达式 validator 层限制。

- [P1] **求值器没有实现 design.md §11 的 normalizedPath fallback**  
  `packages/principles-core/src/runtime/internalization/rule-policy/policy-evaluator.ts:203-212`；design.md §11 line 413  
  证据：设计写“目标 = `action.targetPaths ?? [normalizedPath 的键]`”；实现只读 `input.action.targetPaths`，不是数组就 `unproven`。我的 probe：同一个 write input，有 `targetPaths` 时 `block/obligation_unmet`，删掉该字段但保留 `normalizedPath` 时变 `unknown/target_unproven`（见 `.tmp/review/adversarial-probes-output.json`）。  
  为什么重要：公共 contract 与实现不一致；任何只填 normalizedPath 的宿主/重放路径都会静默 fail-open。  
  建议：实现 fallback，但只能用可证明为项目内 policy key 的 normalizedPath；合成 `<tool:...>`、opaque command、外部路径仍必须 unproven。补 contract test。

### 非阻塞问题（P2/P3）

- [P2] **`policy_decisions` retention 接口未接清理入口；`mode_declarations` / `policy_session_counters` 没有明确保留策略**  
  `sqlite-decision-ledger-store.ts`；`sqlite-connection.ts` triggers  
  证据：7 天 DELETE floor 存在，但无生产 caller；其他表 append-only 或只增。  
  建议：至少写清Owner接受的无界增长策略或接清理入口；不要在 PR 里留“存在但不可观察”的接口。

- [P2] **shadow/challenger observational metadata 仍需明确宿主暴露边界**  
  `packages/host-runtime/src/production-policy-gate.ts:215-249`；`production-rulehost-gate.ts:1014+`  
  测试证明 shadow/challenger 不影响 decision/advisory/evaluatedLiveRules；但 `policyObservations` 包含各 mode 的 ruleId/reason。若宿主把 metadata 原样展示给模型，就可能泄露 challenger 信息。建议明确 metadata 是 operator telemetry，adapter 不得转发给模型；或把 shadow/challenger observations 从 host metadata 分离。

- [P2] **`rulehost-evidence` 卫星包 production baseline 91,116 → 112,467（+23.4%）但 audit 文档未同步**  
  `scripts/build/check-satellite-purity.mjs:52-69`；`docs/release/bundle-budget-audit.md`  
  证据：guard 注释说增长来自 session-activity readers (`src/core/trajectory.ts`) 与 cognitive-act registry；audit 文档仍停在 PRI-1333 的 80,777。  
  评估：增长有功能原因，但卫星包边界值得重新设计：rulehost-evidence 是否真的需要完整 trajectory reader/cognitive act 文案？至少必须同步 audit 文档并由 Owner 接受。

- [P2] **OpenClaw 送达机制有界性和过期处理做得较好，但真实 host seam 未实测**  
  `packages/openclaw-plugin/src/hooks/policy-advisory.ts`  
  pending map 64 条、10 分钟 TTL、按 toolCallId 一次性消费，设计合理；但我无法验证真实 OpenClaw 版本确实同步调用 `tool_result_persist` 且 toolCallId 稳定一致。V13 仍是未验证项。

- [P3] **`policy_digest_unbound` 变异未杀死不应简单删除**  
  `production-rulehost-gate.ts` policy digest branch  
  该分支在没有 Owner digest binding 的激活上仍是有意义防御。建议补直接单测/集成 mutation，而不是以“不可达”删除。

### 已验证无问题的重点项

- 未发现任何路径执行策略产物里的代码：policy artifact 只 JSON.parse + validate + pure evaluator；没有 eval/child_process。policy-only 时测试也证明 RuleCode runtime batch 数为 0。
- digest 篡改测试存在于 targeted suite 并通过：改 artifact 一个字节后 gate skip，并出现 `artifact_content_tampered`；我没有看到 tampered policy 被执行。
- targeted host-runtime rule-policy tests 154 passed，包含 shadow/challenger 不影响 live decision/advisory、waiver/declaration、ledger failure 不破坏 gate、无 advisory channel 降级等。
- targeted core evaluator/expression/property/ledger/mode tests 320 passed。
- openclaw `gate-rule-policy-advisory` targeted 4 passed。
- 1000 target patch probe：action 提取出 1000 个 targets，`action.targets` fact 为 `{unknown:true, reason:'targets_limit_exceeded'}`，没有截断后误判。
- Windows 大小写 probe：`SRC/A.ts` 与 scope `src` 都规范化为小写 key，表达式匹配正常。
- 旧 state.db probe：缺新表/列会明确报 schema drift，不是静默崩溃；但 gate 层总体仍会按既存 fail-open 策略 allow + warning/degraded marker。
- `npm run check:error-handbook` PASS；`node scripts/check-core-export-surface.mjs` exit 0；`error:hotspots` 无“requires enforcement decision”。

### 我没能验证的事项与原因

- Codex adapter 全量测试 40 files / 539 tests PASS；WorkBuddy adapter 全量测试 26 files / 366 tests PASS。已确认 Codex `additionalContext` 不带 `permissionDecision` 的 encode 设计、WorkBuddy `advisoryChannelAvailable:false` 降级逻辑存在于源码；但真实宿主 consumption/展示仍未实测。
- OpenClaw 16k tool result truncation 与 reminder appended 后的实际可见性未验证；需要真实 host 或高保真 seam test。
- PD-Lab 行为实验未运行；这是 PR 自述且我同意不能视为已完成。
- 完整 `verify:merge` 未运行；堆叠 conflict 与 P0/P1 已足以阻塞，继续跑完整发布 gate 性价比低。
- 没有验证所有 HIGH error-context 命中都有可执行证据。EP-03/EP-12/EP-06/EP-14 等命中很宽；报告中的 P0/P1 已覆盖若干最关键 rc-9/host boundary/generated artifact 问题，但不能把 PR 描述中的“已处理 error-context”当作完成。

# 对抗用例结果

1. **假 `pd` 脚本**：在 `.tmp/review/fakepd/pd.cmd` 放假二进制，Windows cmd 当前目录执行 bare `pd mode declare ...`，输出 `FAKE_PD_EXECUTED ...`。结论：P0 成立；bare `pd` 不应被识别为恢复控制。
2. **1000-target patch**：构造 1000 个 `*** Add File` header；提取到 1000 targets，`action.targets` fact 是 `unknown/targets_limit_exceeded`。结论：实现符合“不截断”的要求。
3. **重复投递同一逻辑 `before_tool_call`/toolCallId**：ledger probe 证明无 tool_call_id、无 idempotency；相同输入重复写就是多行，reminder count 增加。结论：重复投递会刷高计数；更严重的是计数本来就不代表送达。
4. **篡改已批准 policy artifact 一字节**：执行 PR 自带 integration test（targeted host suite）通过；gate 输出 `artifact_content_tampered` 并跳过。结论：此项当前实现可信。
5. **旧 state.db**：模拟删除新表/列后 reopen，明确报 schema baseline drift；不静默成功。结论：fail loud 成立，但升级体验/版本策略需 Owner 决定。
6. **shadow 文案泄露**：targeted host tests/property 通过，shadow/challenger 不进入 live decision/advisory/evaluatedLiveRules。结论：核心 leak 已修；但 shadow/challenger observation metadata 的宿主暴露边界仍应明确。
7. **Windows 大小写前缀**：probe 中 target/scope key 均小写，`anyUnder` 匹配正常。结论：此项通过。
8. **normalizedPath fallback**：删除 `targetPaths` 后由 block 变 unknown；证明 design fallback 未实现。结论：P1。
9. **lower-bound 误用**：`lowerBound=2 < 3` 被求 exact true。结论：SPEC/实现语义 P1。

# 与 PR 描述不一致之处

- “裸 `pd` 不能被 agent 写入的文件冒充 / 是接受的残余风险”：至少 Windows cmd 当前目录解析下已被我实证可冒充；不能接受为低风险。
- “reminder 计数后可升级”：实现计数的是生成的 ledger verdict，不是宿主实际收到/展示的 reminder；OpenClaw 缺 toolCallId 时 PR 自述属实，而且比自述更根本。
- “shadow/challenger 不影响 live”：decision/advisory 层面验证通过；但 `policyObservations` 仍带 shadow/challenger ruleId/reason，需要限定为 operator telemetry，不能笼统说完全不出现。
- “schema 不 bump 可接受/运行 init 即可”：确实 fail loud，但所有旧 004 workspace 会因 drift 拒绝；恢复不是简单 init，而是备份/归档后重建。需要 Owner 明确接受。
- “export surface gate 通过”：机械上通过，但 36 个 admission 全是 `PRI-0`，不能当作授权完成。
- “rulehost-evidence budget 已处理”：guard 被提高是事实；audit 文档未同步，且 +23.4% 需要 Owner 明确批准/更好拆分方案。
- “CI green”：只有 #2929 看到完整 checks；#2936/#2940 没有完整 Verify Merge Gate 证据，且当前 merge dry-run 已冲突。

# 建议的后续工单（不要塞进当前 PR）

1. 建立 `(host_kind, host_session_id)` 的正式 session identity contract，并迁移 trajectory/mode/ledger 所有读写。
2. 设计并实现 Owner enforcement decision UI/CLI：类型、digest/evidence binding、idempotency、审计、Console 展示。
3. 设计 reminder delivery receipt protocol：host adapter 回写 delivered/undelivered/unknown，gate 不再在 delivery 前假定 true。
4. 在表达式类型系统中加入 lower-bound/interval fact，或禁止对 lower-bound fact 使用不安全比较符。
5. 设计 recovery-control trust root：installer-owned shim 解析、host shell 语义矩阵、无法证明时拒绝而不是 fallback。
6. RulePolicy artifact 生产生成链路：从 principle/rule proposal 到 Owner-approved RulePolicyV2 artifact 的 writer 目前似乎也不在生产路径中，应作为独立工作核实/实现。
7. 为 retention/cleanup 设计统一生命周期：policy decisions、mode declarations、session counters。
8. 重新评估 rulehost-evidence 卫星包依赖拆分，避免把完整 trajectory/cognitive-act 文案打入 read-side satellite。
9. 重新跑并记录 `origin/main` golden-trajectory/pd-cli timeout 基线；不要继续引用未复现的旧基线。

# 验证记录摘要

- build：p3 `npm run build` PASS。
- targeted tests：core 7 files / 320 tests PASS；host-runtime 9 files / 154 tests PASS；pd-cli mode 3 files / 98 passed + 1 skipped；openclaw policy advisory 1 file / 4 tests PASS；codex-adapter 40 files / 539 tests PASS；workbuddy-adapter 26 files / 366 tests PASS。
- `npm run check:error-handbook` PASS。
- `node scripts/check-core-export-surface.mjs` exit 0，但 +36 全部 `PRI-0`。
- `npm run error:context -- --base origin/main` 完成；多个 HIGH（EP-03/EP-12/EP-06/EP-14/EP-01/EP-07/EP-05/EP-10），报告正文已处理最关键可证问题。
- `npm run error:hotspots`：无需要当场 enforcement decision 的项。
- merge dry-run：`packages/host-runtime/src/index.ts` conflict。

