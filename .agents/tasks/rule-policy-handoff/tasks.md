# Implementation Plan: Evolving Work-State Governance (RuleHost Protocol v2)

## Overview

按七个阶段实施，每个阶段一个 PR，按顺序合并，由 Owner 合并。语言为 TypeScript，测试使用 vitest + fast-check（每个属性测试 `numRuns ≥ 100`）。权威来源为总 SPEC `SPEC-PD-RULE-POLICY-001-v0.4.md`；提示词全文在 design.md"提示词"一节，属于逐字交付物。

- 阶段 1（任务 1–4）：事实层。已完成，PR #2929。
- 阶段 2（任务 5–10）：认知动作注册表与提示词（含追问）、登记与申辩、`pd mode` 命令、恢复控制面。
- 阶段 3（任务 11–19）：事实目录、规则表达式、RulePolicyV2、登记状态事实、判定器与执行力度、文字与解释、判断记录、gate 接入与提醒送达。结束时可运行人工编写的规则。
- 阶段 4（任务 20–24）：测试运行器与回放、生成循环、语义评审与审批、规则卡片、情况自评提示与宿主文字。结束时可从原则自动生成规则。
- 阶段 5（任务 25–31）：Owner 标注与标注用例、指标、Refiner 与挑战者、登记可信度、事实需求、Console。结束时可自我改进。
- 阶段 6（任务 32–33）：BDD、真实宿主端到端、文档。
- 阶段 7（任务 34–35）：旧代码链路退役，条件满足后进行。

通用约束（每个任务都适用）：

- 在独立 worktree 中开发（`npm run dev:worktree`），先持有写租约（`npm run dev:lease -- acquire`），不在主检出目录写代码。所有文件读写使用以 worktree 路径开头的绝对路径，结束时确认主检出目录 `git status` 没有新增内容。
- 开工前运行 `npm run error:context -- --paths <逗号分隔的文件> --signals <逗号分隔的概念>`，把 HIGH 命中的 Required evidence 转成测试；交付前用 diff 模式再跑一次。
- 新增回归测试须证明在修复前的代码上失败；特征化测试注明无红阶段。属性测试做一次变异检验。
- 任何失败路径都带 reason 和 nextAction，不写空 catch，对不可信输入不用 `as` 绕过校验。
- 新增代码不得导入 Requirement 22.1 列出的旧链路模块。
- 新文件统一使用 LF 换行。

## Tasks

- [x] 1. 准备开发环境与实施前核实
  - [x] 1.1 创建阶段 1 worktree 并完成就绪检查
    - 运行 `npm run dev:worktree -- <ticket> rule-policy-facts`，确认 `npm run dev:worktree:ready` 为 READY
    - 运行 Pass 1 error:context，记录命中的 EP 与对应验证步骤
    - _Requirements: 1.1, 16.1_
  - [x] 1.2 核实 V1、V2、V7、V10 并把结论写入 PR 描述
    - V1：三个工作区 `pd activation list --channel code_tool_hook` 结果。**结论：因环境限制未核实**。已有的 code_tool_hook 激活继续按现有路径运行，不被本功能停用；新生成与新审批才要求 RulePolicyV1；存量激活的复核交 Owner
    - V2：OpenClaw 改为在 `TrajectoryDatabase` 增加只读方法并经 `RuleContextDataSource` 注入行读取器
    - V7：三宿主会话 id 同源；OpenClaw 占位符须置空 declareHint，锁定使用 `sessionId` 而非 `sessionKey`
    - V10：历史路径多为 `<path:basename>` 且补丁常被截断，只提供可证明目录目标的下限（设计 §1、K9）
    - 核实报告：`.tmp/rule-policy/phase1-verification.md`（worktree 内，被 gitignore）
    - _Requirements: 1.2, 5.4, 10.12_

- [x] 2. 历史可用性修复（独立 PR，Requirement 16）
  - [x] 2.1 `RuleToolOutcome` 增加 `unknown` 并修改 History_Builder
    - 修改 `rule-context-v2.ts` 的类型与 `isRuleToolOutcome`
    - 修改 `behavior-history.ts:51-54`，unknown 行纳入窗口
    - 盘点全部 `RuleToolOutcome` 与 `outcome ===` 消费者并逐一处理
    - 用 Codex 形状的脱敏夹具写回归测试（修复前红）
    - _Requirements: 16.1_
  - [x] 2.2 结果类计数不计入 unknown
    - 修改 `computeBehaviorFacts` 与 `computeConservativeBehaviorFacts`
    - _Requirements: 16.2_
  - [x] 2.3 Write property test for unknown outcome exclusion
    - **Property 18: unknown outcome 不计入结果类计数**
    - **Validates: Requirements 16.2**
  - [x] 2.4 Codex project_dir 与脱敏收敛根（K9）
    - K9：`production-pain-evidence.ts` 的 `sanitizeToolParams` 改用项目目录（与 `project_dir` 同一个值）作为收敛根；项目内目标以项目相对路径存储，项目外仍为 `<path:basename>`
    - 回归测试须证明修改前红；确认同一调用重投递仍幂等；不改表结构，不回填历史
    - 真实新装环境实测待任务 21.2 补做
    - _Requirements: 16.3, 16.4_

- [x] 3. 会话写入目标计数（Requirement 1）
  - [x] 3.1 扩展 RuleContextV2 类型与校验器
    - 在 `RuleBehaviorFacts` 增加 `sessionWriteTargets`
    - 修改 `validateRuleContextV2`：unavailable 不变量不约束该字段，只校验其结构
    - _Requirements: 1.7_
  - [x] 3.2 Write property test for unavailable-context validation
    - **Property 2: 历史不可用时的上下文校验**
    - **Validates: Requirements 1.7**
  - [x] 3.3 实现纯路径工具 `rule-policy-paths.ts`
    - `toPolicyPathKey`、`isWithinPrefix`、`matchesAnyPrefix`；realpath 包装放在 host-runtime `rule-policy-paths-fs.ts`
    - _Requirements: 10.10, 10.11_
  - [x] 3.4 Write property test for path key normalization
    - **Property 13: 路径键规范化**
    - **Validates: Requirements 10.10**
  - [x] 3.5 Write property test for segment prefix containment
    - **Property 14: 段前缀包含**
    - **Validates: Requirements 10.11**
  - [x] 3.6 实现 `host-runtime/src/session-write-targets.ts`
    - 入参为注入的行读取器；会话级无 LIMIT；排除 blocked 与豁免；只计入可证明目录的目标
    - _Requirements: 1.1, 1.2, 1.3, 1.4, 1.6_
  - [x] 3.7 Write property test for session write target count
    - **Property 1: 会话写入计数等于参考模型**
    - **Validates: Requirements 1.1, 1.2, 1.3, 1.4**
  - [x] 3.8 接入三个宿主的 Context_Provider
    - 三宿主的 context 都带 `facts.sessionWriteTargets`，含 catch 分支与各早退分支；默认豁免声明点 `rule-policy-host-defaults.ts`
    - _Requirements: 1.5, 1.6_

- [x] 4. Checkpoint — 阶段 1 验收
  - 运行受影响包的全部测试与 `npm run check:error-handbook`，确认全部通过
  - 运行 Pass 2 error:context，填写 PR Task Risk Contract，按 PR 模板提交阶段 1 PR（不合并）
  - 如有问题，向 Owner 提出

- [x] 5. 阶段 2 准备
  - [x] 5.1 确认前置条件并创建阶段 2 worktree
    - 确认 PR #2929 已合并到 origin/main；未合并时停止，向 Owner 确认是等待合并还是在其分支上叠加
    - 从最新 origin/main 创建 worktree 并持有租约；运行 Pass 1 error:context
    - 把总 SPEC v0.4（连同 v0.3 作为前置版本）移入 `docs/specs/`；按 v0.3 §6 与 v0.4 §12 修订 `docs/specs/SPEC-RULECODE-QUALITY-001-v0.2.md`，PR 描述引用 Owner 授权
    - _Requirements: 2.4, 5.2_

- [x] 6. 认知动作注册表（Requirement 2）
  - [x] 6.1 实现 `rule-policy/cognitive-acts.ts`
    - 8 个动作的中英文字逐字取自 design.md P-2；产出骨架一致；按 design.md §2 上限表实现 `validateOutput`；scope 复用 `toPolicyPathKey`
    - 支持 `customAnswers` 与 `requiredCustomCheckIds`；实现 `STATE_PRESETS` 与版本号
    - _Requirements: 2.1, 2.2, 2.3, 2.5, 2.6_
  - [x] 6.2 Write property test for act output validation
    - **Property 3: 动作产出校验**
    - **Validates: Requirements 2.2, 2.6, 3.4**
  - [x] 6.3 编写注册表快照与单一来源测试
    - 中英文快照；断言新增源文件中没有重复定义动作标题的字面量
    - _Requirements: 2.1, 2.4_

- [x] 7. 登记格式与存储（Requirement 3、5）
  - [x] 7.1 实现 `rule-policy/mode-declaration.ts`
    - ModeDeclarationV1 与 WaiverV1 的类型与校验；逐个动作调用注册表校验；拒绝未知字段、原型污染键、超过 32KB
    - _Requirements: 3.1, 3.2, 3.3, 3.4_
  - [x] 7.2 Write property test for declaration validation and path confinement
    - **Property 4: 登记校验、往返与路径限定**
    - **Validates: Requirements 3.1, 3.2, 3.3, 4.2**
  - [x] 7.3 实现 Mode_Store 与 `mode_declarations` 表
    - 登记与申辩共用序列；事务内递增；写入前脱敏、键排序 JSON、sha256；读出时重新校验；登记 `io-seam-registry.json`
    - _Requirements: 5.1, 5.2, 5.3, 5.4_
  - [ ]* 7.4 Write property test for append-only revisions
    - **Property 5: 存储只追加且版本连续**
    - **Validates: Requirements 5.1, 8.2**
  - [x] 7.5 Write property test for sanitize-then-digest
    - **Property 6: 先脱敏再摘要**
    - **Validates: Requirements 5.3, 13.3**

- [x] 8. `pd mode` 命令（Requirement 4）
  - [x] 8.1 实现 `pd-cli/src/commands/mode.ts` 的 `declare`、`waive`、`show` 并注册到命令树
    - 按 design.md §3 的处理顺序；拒绝占位符会话 id；`declare` 读取当前生效规则的追问 id；`waive` 检查规则允许申辩、额度与理由长度
    - 本阶段没有生效的 RulePolicyV2 规则时，追问集合为空、`waive` 一律 `waiver_not_allowed`；接口预留给阶段 3
    - `--json` 严格单对象输出；每个 `process.exit` 后 `return`；输出文字见 P-10
    - _Requirements: 4.1, 4.2, 4.3, 4.4, 4.5, 4.6, 4.7, 4.8, 5.5_
  - [x] 8.2 编写真实 Commander 解析测试
    - 覆盖 declare 成功与各失败分支（文件位置、symlink、内容非法、缺追问回答、超限、会话不存在、占位符、含密钥内容）、waive 成功与各失败分支、show、`--json`
    - 每个失败分支断言库行数不变；`process.exit` 打桩后断言无后续写入
    - _Requirements: 4.1, 4.2, 4.3, 4.4, 4.5, 4.6, 4.7, 4.8, 5.5_

- [x] 9. 登记与申辩不会被拦截（Requirement 6）
  - [x] 9.1 注册恢复控制面 `mode_declare`、`mode_waive` 并扩展识别逻辑
    - `RECOVERY_CONTROL_SURFACES` 增加条目，扩展 `RecoveryControlCapability`；`identifyRecoveryControl` 用 `bash-risk.ts` 切分器识别；按合同处理 `protectedCapabilities`
    - _Requirements: 6.1, 6.2, 6.3_
  - [x] 9.2 Write property test for recovery command recognition
    - **Property 7: 恢复控制命令识别**
    - **Validates: Requirements 6.2, 6.3**
  - [x] 9.3 更新内置豁免并验证设计门禁下放行
    - `rule-policy-host-defaults.ts` 的内置豁免由 `.principles/plans/` 改为 `.principles/modes/`，同步阶段 1 的测试
    - gate 级集成测试：设计门禁 `not_approved` 时两个命令都放行
    - _Requirements: 6.4, 6.5_

- [x] 10. Checkpoint — 阶段 2 验收
  - 运行受影响包测试、CLI 解析测试、导出面守卫与 `npm run check:error-handbook`，确认全部通过
  - 运行 Pass 2 error:context，填写 PR Task Risk Contract，提交阶段 2 PR（不合并）
  - 如有问题，向 Owner 提出

- [x] 11. 事实目录与事实装配（Requirement 7）
  - [x] 11.1 实现 `rule-policy/fact-catalog.ts` 与 `internalization/command-class.ts`
    - 第一版 15 个事实的 id、类型、枚举、中英标签、`FACT_CATALOG_VERSION`
    - Command_Classifier 复用 `bash-risk.ts` 切分器与 git 全局选项解析，逐段识别取并集
    - _Requirements: 7.1, 7.2_
  - [x] 11.2 Write property test for command classification
    - **Property 19: 命令分类**
    - **Validates: Requirements 7.2**
  - [x] 11.3 实现 `host-runtime/src/fact-assembler.ts` 与三宿主会话活动读取器
    - 只计算被引用的事实；会话活动与历史各读一次；失败串、上一次高影响命令、最后写入；扫描上限与未知；无 designGate 宿主为未知
    - Codex/WorkBuddy 包装现有工作区读函数；OpenClaw 在 `TrajectoryDatabase` 增加只读方法并经 `RuleContextDataSource` 注入
    - 核实 V11、V12 后确定时间比较方式与扫描上限
    - _Requirements: 7.3, 7.4, 7.5, 7.6_
  - [x] 11.4 Write property test for fact assembly
    - **Property 9: 事实装配等于参考模型**
    - **Validates: Requirements 7.3, 7.4, 7.5**
  - [x] 11.5 在 RuleHostInput 增加 `action.targetPaths` 与 `action.commandClasses`
    - 条件展开加入 `buildRuleHostAction`，字段缺省时输出与现状逐字节相同；补丁复用 `extractFileHeaderPatchTargets`，解析失败或超过 1 MiB 时字段缺省
    - 必须保持通过：`codex-payload-action-parity.test.ts`、`rule-host-input-builder.test.ts`、`promotion-evidence-snapshot.test.ts`、`golden-trajectory-fixture-pack.test.ts:191`
    - _Requirements: 7.7, 10.12_

- [x] 12. 规则表达式（Requirement 9）
  - [x] 12.1 实现 `rule-policy/rule-expression.ts`
    - 语法树类型、`checkExpression`（类型规则与上限）、`evaluateExpression`（Kleene 三值、步数上界）、求值轨迹
    - _Requirements: 9.1, 9.2, 9.3, 9.4, 9.5_
  - [x] 12.2 Write property test for checker safety
    - **Property 21: 表达式检查器保证可安全求值**
    - **Validates: Requirements 9.1, 9.2, 9.4**
  - [x] 12.3 Write property test for three-valued soundness
    - **Property 22: 三值逻辑的可靠性**
    - **Validates: Requirements 9.3**
  - [x] 12.4 Write property test for trace soundness
    - **Property 23: 求值轨迹的可靠性**
    - **Validates: Requirements 9.5**

- [x] 13. RulePolicyV2 与校验（Requirement 11）
  - [x] 13.1 实现 `rule-policy/rule-policy.ts`
    - RulePolicyV2 与 PolicyEnforcement 类型；`validateRulePolicyV2` 调用 `checkExpression`；测试用例数量与事实类型；批准声明词表常量化
    - _Requirements: 11.1, 11.2, 11.3, 11.4, 11.5, 11.6, 11.7_
  - [x] 13.2 Write property test for rule policy validation
    - **Property 8: 规则校验**
    - **Validates: Requirements 11.1, 11.2, 11.3, 11.4, 11.5, 11.6, 11.7**

- [x] 14. 登记状态事实（Requirement 8）
  - [x] 14.1 在 `rule-context-v2.ts` 增加 `modeState` 类型与校验
    - history unavailable 的不变量不约束它；扩展 Property 2 测试覆盖 modeState
    - _Requirements: 8.2, 8.3_
  - [x] 14.2 实现 `host-runtime/src/mode-state-facts.ts`
    - 读取 Mode_Store 与 Decision_Ledger（当前会话）；聚合动作、追问回答、交叉核对分、申辩、提醒时间；三态；会话 id 无效时 unavailable
    - 核实 V3 后确定 `pdBin`；拼 declareHint、waiveHint、suggestedFile
    - 依赖任务 17.1 的 Decision_Ledger 读取接口；17.1 未完成时先实现接口并在 17.1 中补齐
    - _Requirements: 8.1, 8.2, 8.3, 8.4, 8.5, 8.6, 8.7_

- [x] 15. 判定器与执行力度（Requirement 10、12）
  - [x] 15.1 实现 `rule-policy/policy-evaluator.ts`
    - 按 design.md §11 的判定顺序实现 `evaluatePolicy` 与 `toRuleHostResult`；执行力度、会话内升级、申辩、新鲜度、范围检查、交叉核对开关
    - `RuleHostResult` 增加 `advisory`，同步 `validateRuleHostResult` 与 `normalizeRuleHostResult`（只允许在 allow 时出现）
    - _Requirements: 10.1, 10.2, 10.3, 10.4, 10.5, 10.6, 10.7, 10.8, 10.9, 10.11, 12.1, 12.2, 12.3, 12.4, 18.3_
  - [x] 15.2 Write property test for obligation timing
    - **Property 10: 义务满足的时间语义**
    - **Validates: Requirements 10.5**
  - [x] 15.3 Write property test for builtin exemption
    - **Property 11: 内置豁免不可移除**
    - **Validates: Requirements 6.5**
  - [x] 15.4 Write property test for evaluator structure
    - **Property 12: 判定器的结构性质**
    - **Validates: Requirements 10.1, 10.2, 10.3, 10.4, 10.6, 10.7, 10.9**
  - [x] 15.5 Write property test for enforcement escalation
    - **Property 24: 执行力度与升级**
    - **Validates: Requirements 12.1, 12.2, 12.3, 12.4**
  - [x] 15.6 Write property test for waiver quota and timing
    - **Property 25: 申辩的额度与时效**
    - **Validates: Requirements 10.6, 12.6**
  - [x] 15.7 删除 `IS_WITHIN_PREFIX_SOURCE`
    - 确认无消费者后删除，同步 Property 14 测试中对应的一致性用例
    - _Requirements: 10.11_

- [x] 16. 文字与解释（Requirement 9.6、10.15）
  - [x] 16.1 实现 `rule-policy/policy-messages.ts`
    - `renderBlockMessage`（P-3）、`renderReminderMessage`（P-3b）、`renderScopeDriftMessage`（P-4）、`renderSituationGuidance`（P-1）、`explainTrace` 与 `explainExpression`（P-9）；文字逐字取自 design.md；3000 字符上限与裁剪顺序
    - _Requirements: 9.6, 10.15_
  - [x] 16.2 Write property test for message completeness and length
    - **Property 20: 拦截与提醒文字的完整性与长度**
    - **Validates: Requirements 10.15**

- [x] 17. 判断记录（Requirement 13.1–13.3、13.6、13.7）
  - [x] 17.1 实现 Decision_Ledger store 与表定义
    - `policy_decisions`、`policy_session_counters`；快照脱敏与 4KB 上限；读取当前会话提醒时间的接口；保留期接入现有清理机制（须核实入口）
    - _Requirements: 13.1, 13.2, 13.3, 13.6, 13.7_

- [x] 18. gate 接入与提醒送达（Requirement 10.13、10.14、12.5、22.1）
  - [x] 18.1 在 `production-rulehost-gate.ts` 接入 RulePolicyV2
    - 按 design.md §13：digest、识别与校验、目录版本、读取激活决定中的执行力度、一次装配事实与 modeState、进程内判定、包装为 `LoadedImplementation`、live/shadow/challenger 分开、汇总 live advisory、写判断记录与计数、观测与降级、`policyEvaluated` 元数据；没有 code 候选时不启动子进程；code 分支不变
    - _Requirements: 10.13, 10.14, 13.1, 13.2, 13.6_
  - [x] 18.2 Write property test for live isolation
    - **Property 15: shadow 与挑战者不影响 live**
    - **Validates: Requirements 10.13, 17.5**
  - [x] 18.3 Write property test for policy artifact integrity
    - **Property 16: policy 产物完整性**
    - **Validates: Requirements 10.14**
  - [x] 18.4 实现三宿主的提醒送达
    - Codex：PreToolUse 放行并输出 `additionalContext`；OpenClaw：核实 V13 后用 `tool_result_persist` 追加；WorkBuddy：核实 V14，无通道时降级为 observe 并记录
    - 每个宿主一个集成测试
    - _Requirements: 12.5_
  - [x] 18.5 增加旧链路导入约束
    - 扩展现有架构守卫，覆盖 `rule-policy/`、`store/rule-policy/` 与本功能新增的 host-runtime、pd-cli、pd-console 文件；先证明违规导入时守卫变红
    - _Requirements: 22.1_

- [x] 19. Checkpoint — 阶段 3 验收
  - 用一条手写的 RulePolicyV2（经测试夹具直接激活）在 gate 集成测试中验证提醒、升级为拦截、登记后放行、申辩后放行
  - 运行全部属性测试与受影响包测试、导出面守卫、架构守卫、`npm run check:error-handbook`，确认全部通过
  - 运行 Pass 2 error:context，填写 PR Task Risk Contract，提交阶段 3 PR（不合并）
  - 如有问题，向 Owner 提出

- [x] 20. 测试运行器与回放（Requirement 14）
  - [x] 20.1 实现 `rule-policy/policy-testing.ts`
    - `runPolicyTests`、`buildPolicyCaseMatrix`（固定矩阵覆盖 design.md §15 列出的判定器行为）
    - _Requirements: 14.1_
  - [x] 20.2 实现 `rule-policy/policy-replay.ts` 与来源用例重建
    - 与 Fact_Assembler 共用事实计算函数；报告来源用例结果、触发份额、未知份额、样例与人话解释；核实 V15
    - _Requirements: 14.2, 14.3, 14.5_
  - [x] 20.3 Write property test for replay consistency
    - **Property 30: 回放只读且与逐次判定一致**
    - **Validates: Requirements 14.2, 14.3**
  - [x] 20.4 实现 `pd rule replay`
    - 只读打开 trajectory；真实 Commander 测试；断言数据库文件 hash 不变；`--json` 严格
    - _Requirements: 14.3, 14.4_

- [ ] 21. 生成循环（Requirement 15.1–15.4）
  - [ ] 21.1 改造 Artificer：输出契约、提示词与修订循环
    - 提示词逐字取自 P-5，事实目录、动作说明从注册表渲染；来源用例事实由 PD 覆盖；校验 → 测试 → 回放 → 修订至多 3 轮；严格度预算从工作区配置读取
    - `unsupported` 不写 artifact；`fact_unavailable` 时写 Fact_Request（接口在任务 29 实现前先写入任务记录）
    - 桩模型测试覆盖 policy、unsupported、非法输出、修订收敛与耗尽；提示词快照断言不含 `function evaluate`
    - 进度（2026-12-07，批次 B2 中间态，worktree `adhoc-20261206-rule-policy-batch-b2-21-1-a55bd8`，commit `698937cf1`）：核心生成循环、严格度配置、PD 覆盖来源事实、host evidence provider、unsupported 无 artifact、4 个桩模型测试已实现；尚未完成 export admissions/导出面检查、Fact_Request 持久化断言、P-5 逐字快照、完整回归/error:context/verify:merge 与正式批次报告，故本任务仍为未完成
    - _Requirements: 15.1, 15.2, 15.3_
  - [ ] 21.2 删除自由代码生成分支
    - 盘点 `artificer-code-bearing`、`artificer-l2-tool-contract`、`artificer-output-typebox`、`artificer-l2-adapter` 等的消费者：只服务生成侧的删除；仍被存量执行、审批或 Console 使用的部分保留到任务 35
    - _Requirements: 15.4_

- [ ] 22. 语义评审与审批（Requirement 15.5–15.7）
  - [ ] 22.1 改造 Rule_Evaluator_Stage
    - 评审输入与检查项按 P-6；保留 adversarialResult 剥离
    - _Requirements: 15.5_
  - [ ] 22.2 改造审批路径与执行力度决定
    - 新审批缺合法 policy 拒绝 `policy_missing`；审批时重跑测试与矩阵，失败拒绝 `policy_tests_failed`
    - Owner 选择的 `PolicyEnforcement` 写入激活决定记录（核实现有字段，必要时增加 `enforcement_json` 列）；调整执行力度为新的激活决定
    - 存量 code 类激活不受影响，不停用或改写任何存量激活
    - _Requirements: 12.7, 15.6, 15.7_
  - [ ] 22.3 适配 policy 产物的消费者
    - 盘点读取 `implementationCode` 的代码（Console activations、`owner-decision-review`、`rulecode-shadow-summary`、`openclaw-promotion-checks`、`recovery-composition`、`pitask-metadata`、`internalization-orchestrator` 等），遇到 policy 产物时改读 `rulePolicy` 或明确跳过并给出 reason；每个消费者一个测试
    - _Requirements: 15.6_

- [ ] 23. 卡片、情况自评提示与宿主文字（Requirement 19）
  - [ ] 23.1 实现 `rule-policy/rule-policy-card.ts`
    - 模板逐字取自 P-8；宿主限制自动列出；中英快照测试
    - _Requirements: 19.1_
  - [ ]* 23.2 Write property test for card determinism and completeness
    - **Property 17: 卡片确定且完整**
    - **Validates: Requirements 19.1**
  - [ ] 23.3 核实 V8 并在三个宿主注入情况自评提示
    - 存在 live RulePolicyV2 规则时调用 `renderSituationGuidance`；只有 shadow 或无规则时不注入；宿主不各自定义文字
    - _Requirements: 19.2, 19.3_
  - [ ] 23.4 OpenClaw 文案分流并锁定 Codex、WorkBuddy 的原样传递
    - _Requirements: 19.4, 19.5_

- [ ] 24. Checkpoint — 阶段 4 验收
  - 用调查备份中的 3 条真实原则（先复制到 `.tmp/` 再只读打开）做一次真实模型生成评估：记录生成轮次、测试与回放结果、卡片文字；结果附 PR，不进 CI
  - 运行受影响包测试与守卫、`npm run check:error-handbook`；运行 Pass 2 error:context，填写 PR Task Risk Contract，提交阶段 4 PR（不合并）
  - 如有问题，向 Owner 提出

- [ ] 25. Owner 标注与标注用例（Requirement 13.4、13.5）
  - [ ] 25.1 实现 `policy_labels`、`policy_label_cases` store 与 `pd rule label`
    - 标注写入经现有 Owner identity 校验；"拦对了 / 拦错了"由判断快照生成用例；"该拦没拦"由选定调用经回放计算函数重建事实生成用例
    - 真实 Commander 测试
    - _Requirements: 13.4, 13.5_
  - [ ] 25.2 Write property test for label case fidelity
    - **Property 26: 标注用例忠实于标注**
    - **Validates: Requirements 13.5**

- [ ] 26. 指标与改进触发（Requirement 17.1、17.2）
  - [ ] 26.1 实现 `rule-policy/policy-metrics.ts`
    - 触发率、遵从率、申辩率、误判、漏拦；`shouldRefine`；默认窗口 14 天
    - _Requirements: 17.1, 17.2_
  - [ ] 26.2 Write property test for metrics
    - **Property 28: 指标与改进触发**
    - **Validates: Requirements 17.1, 17.2**

- [ ] 27. Refiner 与挑战者（Requirement 17.3–17.8）
  - [ ] 27.1 实现 `policy_refiner` 任务
    - 核实 V16 后接入现有内化任务队列与 runner；提示词逐字取自 P-11；检查含全部标注用例，至多 3 轮
    - 桩模型测试覆盖 revision、no_change、标注用例失败被拒
    - _Requirements: 17.2, 17.3, 17.4, 17.8_
  - [ ] 27.2 实现挑战者试跑、对比、批准、拒绝与回滚
    - 同一 `rule_lineage_id` 的新 artifact 以 challenger 模式激活；试跑结束条件；对比数据；批准替换并保留版本链；拒绝理由进入下一轮输入；回滚到任一已批准版本
    - _Requirements: 17.5, 17.6, 17.7_
  - [ ] 27.3 Write property test for no-regression gating
    - **Property 27: 改进版不会退步**
    - **Validates: Requirements 17.4, 17.6**

- [ ] 28. 登记可信度（Requirement 18）
  - [ ] 28.1 实现 `rule-policy/credibility.ts` 并接入 `pd mode declare`
    - 引用核对分与命令核对分；写入 `cross_check_json` 并在 CLI 输出中给出
    - _Requirements: 18.1, 18.2_
  - [ ] 28.2 Write property test for cross-check scores
    - **Property 29: 交叉核对分**
    - **Validates: Requirements 18.1, 18.2**
  - [ ] 28.3 实现 `declaration_audit` 离线抽查任务
    - 按比例抽取；提示词逐字取自 P-12；结果写为 offline_review 标签；不改变判决；桩模型测试
    - _Requirements: 18.4_

- [ ] 29. 事实需求（Requirement 21）
  - [ ] 29.1 实现 `fact_requests` store 与写入路径
    - 指纹合并计数；Artificer 与 Refiner 的 `fact_unavailable` 写入；状态由 Owner 维护
    - _Requirements: 21.1, 21.2, 21.3_

- [ ] 30. Console（Requirement 18.5、20）
  - [ ] 30.1 审批页：卡片、测试报告、回放报告与执行力度选择
    - _Requirements: 20.1_
  - [ ] 30.2 激活页与会话视图：指标、最近判断与标注入口、版本链与回滚、登记与申辩、核对分与质量标签、记为 pain
    - _Requirements: 18.5, 20.2, 20.3_
  - [ ] 30.3 挑战者对比卡片、严格度设置、事实需求列表
    - 严格度保存到现有工作区配置 SSoT（核实键名约定）
    - _Requirements: 20.4, 20.5, 20.6_
  - [ ] 30.4 Console 测试
    - server model 单元测试与 UI 渲染测试；写操作经 Owner identity 校验
    - _Requirements: 20.1, 20.2, 20.3, 20.4, 20.5, 20.6_

- [ ] 31. Checkpoint — 阶段 5 验收
  - 在集成测试中走通：标"拦错了" → 指标触发 → Refiner（桩模型）给出改进版 → 通过全部标注用例 → 挑战者试跑 → 批准替换 → 回滚
  - 运行受影响包测试与守卫、`npm run check:error-handbook`；运行 Pass 2 error:context，填写 PR Task Risk Contract，提交阶段 5 PR（不合并）
  - 如有问题，向 Owner 提出

- [ ] 32. 端到端与文档
  - [ ] 32.1 新增 BDD `.feature` 与步骤定义
    - 场景按 design.md 测试策略中的 BDD 一行
    - _Requirements: 6.4, 10.5, 12.3, 12.6, 17.6_
  - [ ] 32.2 真实宿主端到端实测
    - Codex 与 OpenClaw：大改动、反复失败、准备提交三类规则；提醒后遵从、忽略后升级为拦截、申辩、标注、改进版试跑；WorkBuddy 至少一次被拦
    - 记录：文字完整出现在模型可见结果中（含 V6）、自评偏差、子代理情况（V9）；补做阶段 1 新装环境实测；脱敏日志附 PR
    - _Requirements: 10.15, 12.5, 16.3, 16.4, 19.2_
  - [ ] 32.3 更新文档
    - `ACTIVATION_CHANNELS.md`、`rulehost-owner-runbook.md`（登记、申辩、标注、改进、回放的排障）、`SPEC-RULECODE-QUALITY-001-v0.2.md` 修订核对
    - _Requirements: 15.1, 17.6_

- [ ] 33. Checkpoint — 阶段 6 验收
  - 运行全仓相关测试、`npm run check:error-handbook`、`npm run error:hotspots`，处理 ENFORCEMENT DECISION REQUIRED 项
  - 运行 Pass 2 error:context，填写 PR Task Risk Contract，提交阶段 6 PR（不合并）
  - 如有问题，向 Owner 提出

- [ ] 34. 旧代码链路退役前提（Requirement 22）
  - [ ] 34.1 确认退役前提
    - 向 Owner 确认三个工作区没有 active 或 shadow 的 code 类 code_tool_hook 激活（V1）；确认 Owner 的清理工作已删除哪些模块
    - 前提不满足时停止，向 Owner 报告，不进入任务 35
    - _Requirements: 22.2, 22.3_

- [ ] 35. 旧代码链路退役
  - [x] 35.1 删除旧链路模块
    - 按 design.md §22 删除模块、gate 中执行 `implementationCode` 的分支、相关导出、基线、测试与文档引用；已被删除的模块跳过
    - _Requirements: 22.2, 22.3_
  - [x] 35.2 Checkpoint — 阶段 7 验收
    - 运行全仓相关测试、导出面守卫、架构守卫与 `npm run check:error-handbook`；运行 Pass 2 error:context，填写 PR Task Risk Contract，提交阶段 7 PR（不合并）
    - _Requirements: 22.2_

## Notes

- 标 `*` 的任务为可选：7.4（Property 5）与 23.2（Property 17）。其余属性测试保护安全边界或核心判决，为必做。
- 每个属性测试对应 design.md 中一个编号属性，测试描述以 `Property N:` 开头。
- 提示词是逐字交付物：实现与测试必须与 design.md"提示词"一节一致；修改提示词须更新 design.md 并经 Owner 评审。
- LLM 阶段只产出提案：Artificer 的规则、Refiner 的改进版、离线抽查的标签都不会在未经 Owner 批准时改变生效规则或执行力度。
- V1 未核实：已有 code 类激活继续按现有路径运行，不被本功能停用。
- PR 由 Owner 合并；任何任务都不执行 `gh pr merge` 或自动合并。

## Task Dependency Graph

```json
{
  "waves": [
    { "id": 0, "tasks": ["1.1"] },
    { "id": 1, "tasks": ["1.2", "2.1", "3.1", "3.3"] },
    { "id": 2, "tasks": ["2.2", "2.4", "3.2", "3.4", "3.5", "3.6"] },
    { "id": 3, "tasks": ["2.3", "3.7", "3.8"] },
    { "id": 4, "tasks": ["4"] },
    { "id": 5, "tasks": ["5.1"] },
    { "id": 6, "tasks": ["6.1"] },
    { "id": 7, "tasks": ["6.2", "6.3", "7.1", "9.1"] },
    { "id": 8, "tasks": ["7.2", "7.3", "9.2", "9.3"] },
    { "id": 9, "tasks": ["7.4", "7.5", "8.1"] },
    { "id": 10, "tasks": ["8.2"] },
    { "id": 11, "tasks": ["10"] },
    { "id": 12, "tasks": ["11.1", "12.1", "17.1"] },
    { "id": 13, "tasks": ["11.2", "11.3", "12.2", "12.3", "12.4", "13.1"] },
    { "id": 14, "tasks": ["11.4", "11.5", "13.2", "14.1"] },
    { "id": 15, "tasks": ["14.2", "15.1"] },
    { "id": 16, "tasks": ["15.2", "15.3", "15.4", "15.5", "15.6", "15.7", "16.1"] },
    { "id": 17, "tasks": ["16.2", "18.1"] },
    { "id": 18, "tasks": ["18.2", "18.3", "18.4", "18.5"] },
    { "id": 19, "tasks": ["19"] },
    { "id": 20, "tasks": ["20.1", "20.2", "23.1"] },
    { "id": 21, "tasks": ["20.3", "20.4", "21.1", "23.2"] },
    { "id": 22, "tasks": ["21.2", "22.1"] },
    { "id": 23, "tasks": ["22.2", "22.3", "23.3", "23.4"] },
    { "id": 24, "tasks": ["24"] },
    { "id": 25, "tasks": ["25.1", "26.1", "28.1", "29.1"] },
    { "id": 26, "tasks": ["25.2", "26.2", "28.2", "28.3"] },
    { "id": 27, "tasks": ["27.1"] },
    { "id": 28, "tasks": ["27.2"] },
    { "id": 29, "tasks": ["27.3", "30.1", "30.2", "30.3"] },
    { "id": 30, "tasks": ["30.4"] },
    { "id": 31, "tasks": ["31"] },
    { "id": 32, "tasks": ["32.1"] },
    { "id": 33, "tasks": ["32.2", "32.3"] },
    { "id": 34, "tasks": ["33"] },
    { "id": 35, "tasks": ["34.1"] },
    { "id": 36, "tasks": ["35.1"] },
    { "id": 37, "tasks": ["35.2"] }
  ]
}
```
