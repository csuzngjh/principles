# SPEC-PD-EVIDENCE-RECOVERY-001 v0.1｜证据不足时，PD 如何继续工作

**状态**　设计提案，供 Owner 评审。未实施、未批准，不改变现行权限、审批、激活或证据规则。  
**基线**　2027-01-01，主线 ee39fad26，PD 2.14.11。对照安装版 2.14.10 的 4e19302895。范围为三宿主从纠正到效果观察的产品链。  
**第一验收目标**　让一次真实 OpenClaw 纠正产生可追溯的学习结果。缺工具实例时，适合的文字原则仍可进入原审批；有唯一、相关、获授权的实例时，工具规则能走到审查；两者都不能证明时，明确说明缺口及退出条件。Owner 无须查库、选工具行、重绑 ID 或重复描述同一件事。

## 1. 需要改变的产品行为

PD 应把“缺什么”与“现在还能做什么”一起交代。一次纠正有几种可能的交付，分别结算。文字原则可提议，工具规则可能还需观察，真实效果可能尚不可判断。每一项都要说明证据边界。

**Owner 应看到的例子**（示意文案，非运行结论）

> **委派任务前先设预算**  
> 文字原则已生效。原回合有 12 次工具调用，其中 3 次涉及子代理。还不能确定哪次委派遗漏了预算。PD 将在已授权的同类操作出现时重新检查。现在无需处理。

> **交付前核对事实**  
> 现有工具记录无法证明一句话是否过度承诺。保留为文字原则，本轮结束工具规则生成。如果宿主以后能可靠识别这类动作，再单独评估。

当 Owner 明确要求“必须阻断”但只能提供提醒，显示“阻断要求尚未满足”，不得静默代换。确实需要取舍时，只问一次“接受仅提醒，还是暂缓这项规则？”，不默认选择，不替 Owner 同意。

**成功标准**

1. 任何被挡住的能力都能定位到缺失事实、当前责任方、允许继续的工作、可改变结论的事件以及终止条件。
2. 有确定来源的材料由系统自行查回。缺少可用来源时停止无效轮询。只有具体选择、必要授权和正式治理决定进入 Owner 待办。
3. 原始证据不变，历史决定可回查。未知事实不转为已满足，过期授权不复活，未验证规则不进入执行。提示、审批、影子观察、正式启用和效果均独立计量。
4. 既有合规路径保持可用。一个任务、一个宿主或一个独立证据用途故障，不得冻结无依赖的其他路径。

**排除项**　不加新常驻进程、通用重试服务、全局证据库、第二套审批系统或新模型供应商。不增加默认采集范围，不复制原会话，不用模型评分替代事实，不授权批量改写历史数据，不自动批准、启用、免责或撤销规则。

## 2. 现场审计与优先级

本机 15:28（UTC+8）三工作区只读快照。A 为 state.db 查询，T 为 trajectory.db 查询，S 为安装版复算。独立证据包保存查询、时间和结果。数字按不同统计单位展示，不相加。任务当前首个失败点可能与最初失败点不同。

| 优先级及环节 | 已核实的现象 | 应采取的动作 | 证据 |
|---|---|---|---|
| P0 纠正到诊断 | OpenClaw 31 条规则来自 27 份诊断、24 个 Pain。20 个有精确回指的助手轮次可找回 329 次不同调用，诊断窗口 810 条皆为人或助手消息，工具行为 0 | 先修生产端与诊断交接，区分动作关联与因果 | S1、T02–03 |
| P0 候选准入 | OpenClaw 47、Codex 1 条 pending/needs_evidence 进入 awaiting_owner。其中 46 条因低置信度，2 条因主张证据不足。OpenClaw 另有 27 条已准入等待复用决策 | 低置信度单独分类，按材料变化重评。保留复用决定 | A07–08 |
| P0 文字交付 | 6 条 prompt 候选已 consumed/complete，Rollout 仍拒绝派发。安装版身份解析 6 条均 missing，Scribe 工件均未匹配到审批 | 形成前校验可交付身份，处理后不以“已消费”报成功 | A09、S2 |
| P0 自动规则 | 53 条 Scribe 待审。其中 31 条同一原因，当前首因分成 10 条版本无法证明、3 条事实变化、10 条关联不成立、3 条缺目标、5 条原生范围为空。另一批 22 条旧绑定原因独立处理 | 区分首因和后续缺口，禁止整批重跑 | A02、S1 |
| P0 授权与能力 | 安装版升级后同一批 Scribe 复算未改变。当前 OpenClaw 与 Codex 为其他用途的 real_pilot，WorkBuddy 为 local_owner_default | 质检前解释具体用途，绝不暗换权限 | S1、S3 |
| P1 规则编译 | 4 条 Artificer 待审，3 条缺 design_approval 提供方，1 条不能观测目标事实。另有历史错误称找不到工具行，当前原行存在 | 能力前置、失败拆因，不能靠 Owner 补造系统事实 | A02、A15–16、T09 |
| P1 恢复及依赖 | 4 条 pending 子任务的直接上游均失败。8 条根因任务失败中 4 条有未绑定引用，3 条限流、1 条执行失败 | 区分依赖阻塞和可运行队列。按失败类别恢复 | A01、A03–05 |
| P1 运行时判断 | OpenClaw 历史 6,886 次判断有 2,909 次 unknown，其中 live 350/1,234，shadow 2,559/5,652 | 这是判定覆盖缺口。按事实与宿主定位，不能当作挂起任务或实际误放次数 | A13 |
| P1 观察与反馈 | 三宿主 7,192 个观察机会中 5,258 个 OPEN、1,934 个 INDETERMINATE，CLOSED 为 0。不能据此生成可靠无 Pain 对照 | 分开处理执行关联、回合结束、Pain 结算、效果确认 | T04 |
| P1 审计与效果 | OpenClaw 空闲审计缺注入事件 5、缺不可变版本 3。14,942 条 delivery 中 14,938 条仅 attempted/submitted。已记录的 4 条 effect 正文已脱敏到期 | 注入时保存必要的版本身份。结果缺失保留未知，禁止补造成功 | A14、T05 |

**重要反证和保留意见**

- 诊断并未全停。OpenClaw 有 64 条成功的诊断主任务。20 条有 transcript 恢复来源的任务中 17 条成功；另有 10 条带不可恢复原因的主任务，其中 8 条也完成了诊断。说明低证据条件下存在继续处理的能力，不能据此宣称恢复造成成功。
- OpenClaw 的 47 条低证据候选只涉及 22 份工件、20 个诊断任务。候选数量不是 Owner 必须回答的问题数。另有 1 条 consumed/complete 同时为 needs_evidence，须查明决策历史，不据此认定违规准入。
- Codex 2 次纠正准入因 llm_error 放弃，1 次成功；WorkBuddy 有真实轨迹但无准入样本。未证明它漏掉过纠正。三库均未发现 waiting_for_target_evidence 的在途任务。空表或无样本不能证明链路健康。
- 本机 2.14.11 已含 #3398 和 #3409。普通回放与带工具 ID 的已提升观察已存在。OpenClaw 的 signal_collector 和 signal_confirmation 入口仍需单独处理。当前授权会阻断两条质检分支是基于代码与授权值的推断，未执行一次新规则生成来证明。
- 本次不判断哪些历史动作构成偏差。只有内容与当时可知的期望足够支持，才能建立行为偏差事件。后续澄清、观察和评价者推断分开保存。

## 3. 架构取舍和复用清单

沿用 [管道主干](SPEC-PD-PIPELINE-SPINE-001.md)、[Pain 自动取证](SPEC-PD-PAIN-EVIDENCE-AUTORECOVERY-001.md)、[来源规则产品契约](SPEC-PD-SOURCE-RULE-PRODUCT-001.md)、[行为结果](SPEC-PD-PIPELINE-BEHAVIOR-OUTCOMES-001-v0.1.md)、[相对评价](../concepts/PD_BEHAVIOR_DEVIATION_EVENT_AND_RELATIVE_EVALUATION.md) 与 [ADR-0027](../adr/0027-principle-intervention-evidence-and-delivery-contract.md)。既有提案仅供对齐。以下以生产代码为准。

以下 C 表示 packages/principles-core/src/runtime，H 表示 packages/host-runtime/src。各模块只对自己拥有的事实作决定。

| 现有责任方 | 继续使用的能力 | 本次补齐的接口或交接 |
|---|---|---|
| 各 adapter、OpenClaw plugin、H/governance-continuation、H/conversation-ingestion/pain-evidence-recovery-runner | 原生 ID、授权读取、同一目标补取、已有游标和恢复预算 | 给诊断输入提供带身份的动作候选与缺失原因 |
| C/pain-target-evidence-reconcile、C/store/context/{sqlite-context-assembler,promoted-evidence-reader} | 命名目标、同意检查、原窗口、原生 ID 唯一性 | OpenClaw 精确回指和已有提升路径汇合，保留单独的决策时间验证 |
| C/pain-signal-admission-persistence、C/store/candidate/admission-document、C/pain-signal-bridge | currentEvaluationId、材料指纹、追加评价、处理状态、CAS | 机械缺口从人工决策中分离，按变化重新评估 |
| C/candidate-intake-service、C/adapter/principle-tree-ledger-adapter、C/activation/ledger-identity | 创建与复用、原则身份、派发前重查 | 提前暴露不可交付目标，不赋予 prompt 独立创设原则的权限 |
| C/store/candidate/sqlite-source-rule-association、sqlite-source-rule-private-draft、H/workspace-source-rule-evidence | 关联验证、私有草稿、普通回放和独立验证 | 将 null 按实际原因返回，保护已派发任务，修订建新来源轮次 |
| C/internalization/{consumer-evidence-preflight,evidence-readiness,owner-evidence-recovery,artificer-intent-preflight} | 区分来源故障与 Owner 标记、摘要复验、可信能力声明 | 规则生成前预检能力，人工 attach/resume 仍仅适用于原合同 |
| H/internalization-consumer-cycle、C/store/reconciliation-cursor-store、现有三宿主 Worker | 预算、游标、过期租约回收、任务围栏和有限重排 | 只唤醒可由新事实改变结论的对象，不另起后台循环 |
| C/activation、H/production-policy-gate、H/fact-assembler | 队列、准入检查、暂停与撤回、事实 unknown | 复用现有决策和补救入口，按事实类型呈现覆盖缺口 |
| C/forward-evidence、H/forward-observation、H/adaptive-behavior-linkage、C/principle-effectiveness-read-model | 原生前后关联、结束记录、强弱关联、效果分级 | 补齐合法结算与覆盖率，禁止从未投诉推导改善 |
| Console 的 HostChainHealthModel、pipeline-outcomes、RulePolicyConsoleModel、failure-summary，CLI 与 Companion | 原有汇总、详情、通知、审批和恢复入口 | 共用同一判定投影。UI 不解析错误文案，不自行重算授权 |

**方案选择**　优先改三个现有接口。① 上下文组装保留可验证引用。② 准入和规则预检返回可解释的结果。③ 已有维护周期按结果执行有边界的重评。若删除这些内部判断，调用方将重新组合权限、谱系、诊断和去重逻辑，因此判断应留在拥有事实的模块。无需引入跨模块总控服务。历史消费记录、事实表、Ledger、审批和激活仍各有唯一权威。

## 4. 证据不足时的统一行为

### 4.1 每种能力各自判定

| 能力 | 最低依据 | 缺失时允许完成 | 不允许 |
|---|---|---|---|
| 记录纠正 | 现有入口验证通过的 Pain | 保留不完整线索与缺口 | 计成完整事件 |
| 诊断与提议 | 当前来源授权，按入口契约可见的目标、陈述或行为材料 | 限定主张范围，提取可支持的假设 | 用相邻回合、最新会话替代指定目标，断言未证实的因果 |
| 文字原则 | 当前准入通过、身份与依据可证明 | 经既有审批独立交付，有单独的使用证据 | 把建议当批准，把提醒称作强制执行 |
| 工具规则可行性 | 可观测动作、宿主支持、原则关系可检验 | 保留规则意向和缺失事实，继续文字分支 | 对纯语义判断虚构工具触发器 |
| 私有规则设计、编译 | 原契约要求的来源、唯一主动作、同意、版本、能力和质量路径已满足 | 可以等待未来独立实例，保留可行性结论 | 无源启动收费生成，降级强验证，未知派发后盲重发 |
| Shadow 和 Live | 当前工件、复验结果、权限、现有阈值及相应明确决策 | 按有效、已批准的较低能力运行 | 自动提级、越过安全检查、把 shadow 计为真实阻断 |
| 效果学习和实验 | 观察身份、时序、适用原则、独立行为结果满足相应契约 | 按已有依据展示提交、送达或执行事实 | 把没有 Pain、成功完成或重复投递当成改善 |

本版收窄先前的“无证据也能出草稿”建议。可保存已形成的意向与缺口；未满足现有最低要求时不启动私有规则生成。这样直接沿用既有授权和派发保护。

### 4.2 新增的是判定结果，不另建业务状态机

在每个现有预检处输出同构的内部结果，Console/CLI 根据现有权威数据派生。建议字段如下，枚举为设计值，非已部署接口。

| 字段 | 约束 |
|---|---|
| subject、stage、capability | 工作区内主体与当前阶段。一次纠正可对应多项能力，禁止跨工作区合并 |
| disposition | ready、wait_for_change、not_applicable、requires_owner、requires_engineering、restricted、inconclusive |
| reasonCode、missingFacts | 第一个已验证阻断原因和有限的缺口列表，保留底层原始原因。后续未执行检查显示 unchecked |
| allowedNext、wakeOn、stopWhen | 允许执行的动作、能改变判定的事件、预算或终止条件。缺一不可；终态无唤醒时明确 none |
| evidenceRevision、checkedAt | 仅引用已有证据版本、当前评估、授权代次、能力版本或摘要。检查时间不参与幂等键 |
| nextAction、ownerAction | 具体可执行的系统动作或用户选项。仅 requires_owner 可带必填的决定请求，必须能在现有入口完成 |

**示例**　现有任务仍由任务表管理，以下是读侧结果。读模型不得据此自行写入。

~~~json
{
  "subject": "rule-candidate/<local-id>",
  "stage": "source_quality",
  "capability": "code_tool_hook",
  "disposition": "wait_for_change",
  "reasonCode": "multiple_relevant_actions",
  "missingFacts": ["unique_primary_action"],
  "allowedNext": ["retain_prompt_result"],
  "wakeOn": ["verified_source_revision"],
  "stopWhen": "source_retention_ends",
  "evidenceRevision": "<source-digest>",
  "checkedAt": "2027-01-01T07:28:34Z",
  "nextAction": "等待可验证的新材料。原记录到期后结束这次核查。",
  "ownerAction": null
}
~~~

**优先级**　先检查撤权、禁止范围、已拒绝或已撤销决定，再检查身份冲突、重复派发与数据损坏，然后检查来源、能力和质量。仅有合规材料可读时才评估内容。后续出现真实审批需求须明确呈现。材料不可读时显示无法判定，不能宣称没有待办或自动结束。

**存储合同**　已有 admission 记录、任务 diagnosticJson/pi_metadata、预检回执、规则草稿与审计事实各自保留其职责。新增缺口字段由原写入方校验并原子写回。调度只读原任务、评估、租约与最新权限，不依赖 UI。旧样本用只读诊断重新解释；无足够事实返回 unknown，不伪造当时原因。禁止直接改库、批量修历史或为旧格式新增并行读取实现。

### 4.3 系统如何退出等待

| 情形 | 系统动作与终点 | Owner 介入 |
|---|---|---|
| 目标事件尚未写完、存储忙 | 复用原重试预算和游标；短暂失败后退避，耗尽后记录工程缺口。不得因锁忙删除材料 | 无 |
| 原始证据可精确找回 | 在当前授权内验证、重新组装；同一新版本最多触发一次有效重评 | 无 |
| 证据不足且没有可用补取来源 | 结束当前自动尝试，记录 inconclusive。允许新的合规证据另开评价 | 无 |
| 宿主不提供所需事实 | 结束该能力本轮尝试，按宿主与能力归并工程项；支持矩阵变化再评 | 无 |
| 动作无法可靠量化 | 保留文字原则，工具分支 not_applicable。用户明确要求强制约束时保留未满足状态 | 仅明确的交付取舍 |
| 撤权、未授权或强制专用用途 | 不读、不派发、不降级。执行现有撤回清理，等待明确配置变化；用户拒绝后禁止重复提示 | 仅新用途或用户主动要求 |
| 价值冲突、确认复用、正式批准、启用、豁免 | 在授权入口展示影响与选项。系统可聚合同一事项的证据和草拟建议 | 必须由授权主体决定 |
| 请求可能已送达，结果未知 | 先读原 run、fence、completion intent 与工件。未能确认时停止重复派发，进入运维诊断 | 不要求 Owner 猜测 |

## 5. 分段改造合同

### FR-01　Pain 入口与真实动作

1. 不改 Pain 入口的受理权限。CLI 无宿主来源的 Owner 陈述可以按原契约做陈述级学习。MCP 有密封目标时只读获授权的目标。精确目标缺失继续使用 waiting_for_target_evidence 和 reconcileWaitingTargetEvidenceTasks，禁止绕回整会话。
2. OpenClaw 直接纠正先核对当前 workspace、host、session、referencesAssistantTurnId 与纠正记录。匹配 assistant_turns.id 和 session_id，取非空、非 unknown 的 run_id，按 tool_calls.host_kind、session_id、turn_id 精确联接。再验证 tool_use_id、身份唯一、时间边界、冲突、撤回与来源许可。缺少助手回指时，signal_confirmation 只接受其自身可验证锚点。绝不按时间最近选取。
3. Codex 与 WorkBuddy 复用各自 ingestion、governance-continuation、promoted-evidence-reader 和唯一原生行解析。operational 可联接不构成已授权提升。每个宿主独立证明采集、用途、回放与结束能力。
4. 保持对话、工具和决策前事实的区分。受限窗口内优先保留被纠正回合、动作身份和因果所需最少字段，依据现有预算裁剪非关键上下文。候选超限报告截断，不以截断后的唯一行推断原集合唯一。后续纠正可用于评价，不得放入原决策前输入。
5. 在读源模块生成真实宿主引用和数字工具引用。没有受治理的来源记录，不得拼出冒名的 governance_observation 或 plugin_trajectory。复用已有标识验证器，缺少已获授权的来源表示时返回 source_provenance_unavailable。不得把同一宿主任意两条引用配成一对。

### FR-02　诊断、引用验证和候选准入

- 让 Stage A 在已授权输入中看到受限的动作候选，程序保留精确引用集合。模型只判断关联性和理由。区分背景调用与主动作，只有证据能说明其对应的具体违规条件时，才将唯一主动作带入规则关联。工具多不代表规则多。真正需要多动作条件而现有规则无法表达时，停止工具分支。
- 验证顺序为可见输入 → 根因输出 evidence → Router 可信回执 → 规则声明 → 当前原生行。每一步拒绝越界引用、重复身份、跨宿主或错轮。引用不合法仍按既有校验失败处理。上游能确定补全时重组一次；无变化不再次询问模型。合法的低强度主张仍可流向其允许的通道。
- 保留 confidence 阈值和 claim 证据要求。低置信度只在原回合出现实质新材料、主张明确收窄或独立新实例足以触发合法新诊断时重新评价。重复同一模型输出、增加重复引用、单纯授权续期均不得提高置信度。
- 现有 evaluateAndPersistAdmissionFromStore 对绑定材料追加评估。相同材料不反复入队。材料变化影响原诊断内容时走受控新诊断轮次，保存原工件与新工件关系；不能仅对旧 confidence 重算。基础证据永远不足时将本轮结果留作不确定线索，停止主动等待。
- pain-signal-bridge 当前将非准入候选写成 awaiting_owner 并跳过。对**新产生且仅有机械证据原因**的候选，扩展 admission-document 的处理枚举为 waiting_for_evidence（提案），保留当前 evaluation 和原因。普通消费查询排除它；由受限对账入口在证据变化后 CAS 转入原 in_progress 路径。同步更新 SQLite 和内存实现、严格解析、CLI、Console、批量兄弟候选隔离测试。原人工决定、reuse_pending_owner、原始类型修复、耗尽预算与历史显式人工挂起都不得被该入口释放。
- 当连续出现同类风险但来源相互独立，可用既有候选复用短名单辅助整理。仍由原复用决策权威确认。不自动按标题、语义相似或同轮关联创建、合并、归档原则。

### FR-03　身份、版本与 Prompt 交付

- 先检查目标是否已经通过派生或复用证据指向唯一当前原则。prompt 指令不能自行创建原则；同轮唯一 principle 候选只是线索。若只有同轮关系，必须有明确可校验的来源声明和通过验证的目标谱系。缺失时可保留文字建议，禁止把兄弟候选 ID 当正式身份。
- Dreamer/Philosopher 可独立完成其合法产物。进入需要正式身份的 Scribe、评审或派发前先检查身份。无目标时等待目标落账事件；目标永久不可用时结束该交付尝试。早期预检不能替代派发时的 Ledger 重查。
- 区分“候选消费完毕”“产物形成”“已入审批”“已启用”。Rollout 已有有效 verdict 时只恢复相应未完成的派发步骤，沿用 completion intent、工件摘要、修订代次和幂等键。不得因找回身份重放已完成的模型阶段。已有批准但首发失败才适用 initial-prompt-recovery。
- 原则文本、触发器、动作或版本变化时重新验证适用性，不能只看 version。旧摘要不匹配禁止直接替换。只要条件可能改变含义，就形成新的来源声明及证据修订，重新走原验证与需要的审批。仅非语义元数据变化且所有权威摘要仍匹配才可复用原结果。
- 修正关联错误的解释。目标确实不在当轮列表、未在 violatedPrinciples 内、引用类型不合法、同轮目标未落账、目标已撤销分别给出原因。不得为了通过校验让模型补写“违反了该原则”。

### FR-04　工具规则与事实能力

1. 先在现有规则入口做无模型可行性检查。宿主支持哪些事实、适用目的、来源可读、能否回放、能否撤回均使用现有解析器。对不依赖工具的纯语义原则，不强制创建 code_tool_hook 任务；独立 prompt 候选保持正常路径，不能凭空增加一个已批准的文本版本。
2. 对 2.14.11 保留 standard_replay 与 independent 两种等级。普通本地授权按其现行合同执行。专用独立试点强制使用其边界与样本；暂停或其他目的的试点不得被偷换为普通授权。当前另有用途的 real_pilot 明确报 scope_conflict，把同一工作区的配置问题聚合一次。只有 Owner 明确改变用途后才重评。禁止把续期或到期当作补齐历史证据。
3. 改造 draftQuality 的内部判断，按权限不可验证、宿主来源缺失、主动作不唯一、原生行缺失、行冲突、独立边界缺失、用途冲突、存储忙等返回结构化原因。保持 Scribe、维护重排、私有 Artificer、审批复验一致，不能在某个入口少查一项。已有 source_case_unavailable 等可保留为阶段原因，映射到共同说明，不压成单一 waiting。
4. 已验证来源不可变。找到原动作的新记录只生成**新诊断修订**，绑定原 Pain、原工件与新 run，走现有提交、候选、关联和质量验证，禁止 UPDATE 旧 recommendation 或扩大原 receipt。后来的相似事件保留自己的 Pain 和发生时间，只作为新案例支持同一原则。没有合法新轮次路径时先交付诊断投影，不用改库代替。
5. 规则无法获知 design_approval，属于宿主能力问题。仅现有 trusted facts 原生提供方能证明能力；不把 Codex 提供方装到其他宿主，不用一次手工同意填充运行时事实。事实缺口按 SqliteFactRequestStore 的现有指纹归并。在 settleStageWithoutArtifact 的同一事务写入；验证故障回滚，不重复累加。旧诊断与当前目录不一致只标出差异，不盲目回填。
6. 原生行存在但回放失败时，把“未找到行、授权过滤、作用域不符、回放事实缺失、源用例未触发”分开。先核输入范围和回放器，再决定是否重新生成。独立验证失败不得降级。原先要求 Owner 提供行为样本的人工路径保持原权限、摘要复验和显式 resume。

### FR-05　运行时、观察和效果

- **审批与激活**。沿用 promotion-readiness-evaluator 对 blocked、evidence_insufficient 和 ready 的区分。样本窗口不足显示缺哪项、已有多少和下次检查条件。宿主不具备取数能力时转工程问题，不能让 Owner 等一个无法完成的窗口。安全暂停、撤回、回滚和申诉入口始终可用。批准、影子与正式启用保持独立。
- **规则判断**。仅按 conclusion=unknown 统计无法判断的结果。现场 2,909 次中，动态命令 1,479、无法解析 571、宿主未提供 797、已截断或脱敏 1、turn.hasWrites 解析失败 61。先查宿主映射、分类器和事实读取是否丢字段，再修可确定的解析子集。禁止执行命令推断结果、扩大敏感采集、用空值冒充否定或把未知统一改成放行或拦截。保留现有逐规则安全语义；其他独立规则继续求值。术语已变化的旧 trace 单列。
- **观察机会**。原生工具执行匹配、行为轮结束、该机会的 Pain 渠道结算分别写证据。markTurnCloseObserved 只说明看到结束信号。只有当前授权允许、精确身份、认可的结束规则、无冲突且有效的 Pain 结算条件同时成立，才可调用原有 closeObservationOpportunity 的受控路径。Codex/OpenClaw 候选 Stop 不升级为可靠关闭；WorkBuddy 精确 Stop 仍需结算授权。没有适用规则时只显示能力限制，停止等待其成为可分析事件。禁止为提高覆盖率改写原始 close_state。
- **迟到与到期**。迟到的有效 Pain 撤销相关“未见信号”推断并触发派生结果重算，保留原记录与修正关系。冲突或撤回降为不确定。到期后不重新抓取已清理正文，不延长原始保留期。CLOSED 最多表示合规完成本次观察，NO_PAIN_SIGNAL 永远不等于行为合规。
- **空闲审计、Intent 和效果**。宿主注入时关联已有原则版本/摘要、activation、当时可知的 Intent 和事件引用；缺版本时不能借用当前版本。没有有效原则则跳过依赖原则的判断，仍可独立做已允许的 Intent 审计。没有注入记录先查交付事件链，模型失败、超时和无结论分别计数。仅提交、运行时载入、工具执行、Owner 纠正、行为变化逐项展示。缺时间戳不得按写库时间补因果顺序。缺足够证据的样本不进入 PD-Lab 正式对照或排名。

### FR-06　恢复、资源与一致性

1. 使用三宿主 Worker 既有周期，沿用受限游标和源错误退避。直接在已有提交点和对账阶段核对目标材料版本。事件丢失可通过原周期分页发现。没有新队列、常驻扫描器或独立定时器。
2. 唤醒条件为目标落账、原生轨迹补齐、有效新材料、能力/同意代次变化、依赖完成或临时存储恢复。每个条件只触发相关阶段。正常相同指纹不触发模型。技术过渡期重试沿用已有预算，模型输出违规也不能依靠改写指纹清空预算。
3. 指纹覆盖原有工作区和宿主范围、任务或候选、源工件/回执、受影响的原则版本与摘要、相关材料和能力/权限代次。使用各域现有摘要，禁止用当前时间、重试次数、展示文案或列表顺序作为变化依据。异步恢复前后重查同意代次、租约、身份、已拒绝/撤回决定与活动工件。CAS 失败重读，不覆盖新决定。
4. 读取轨迹库和写状态库不假定同一事务。先只读取得有界来源证明，在原写入方提交前重查证据与治理条件；若跨库状态变化则放弃该次提交。维护动作按原任务状态机、lease fence 和原子结算接口执行，崩溃后从既有回执确认副作用。外部调用送达状态未知时不承诺恰好一次，不隐式重发。
5. 失败父任务下的 pending 子任务不计为可运行工作，不抢占正常队列。子任务仍保留依赖关系。依赖恢复后仅继续欠缺的必要步骤。若父因已终结且无法恢复，子任务投影显示同一原因，不重复通知。遵守原 failed-task 显式恢复权限，不擅自重新打开历史失败。
6. 新增机械等待只保留一个自然观察窗口。遵循已有来源保留期、授权截止与阶段预算的最早终点；都无定义时，本轮查证完成就结为 inconclusive，未来新事件可另起评估。等待期无主动轮询模型。对需要明确决定的项目不按超时自动批准或拒绝。

### FR-07　Owner 只处理有意义的选择

| 入口 | 默认行为 | Owner 可见动作 |
|---|---|---|
| 今日待办 | 只列真正可执行的决策，按同一决策主体和当前版本聚合，优先显示安全影响 | 审阅依据、确认或拒绝、修订、暂缓；不提供无效绑定 |
| 自动处理中 | 显示已完成能力、缺口、系统下一步、最晚何时不再等 | 查看详情，必要时主动提供资料，非必填 |
| 能力和数据问题 | 同类故障按工作区、宿主、用途、原因合并，显示受影响数量与已尝试措施 | 只有可以在此处完成的授权或设置操作才显示按钮 |
| 结果页 | 文字提示、规则草稿、Shadow、Live、未知判断、已观察效果分栏 | 查看原依据、纠正错误、停用和恢复 |

沿用 Console、CLI、Companion。状态相同不重复通知，新增数量不逐条打扰。发生新的安全风险、真正出现审批或需要选择时才通知。聚合卡不批量接受多个独立决定。已拒绝、已忽略和已暂缓的提醒遵守已有偏好。没有可执行动作时给“无需处理”和系统责任方，不能只写“请检查证据”。

### FR-08　现场积压处理

先生成纯读预览，按主体列首因、重叠缺口、材料是否存在、允许动作、影响、不可恢复原因。历史处理与新任务分别验收。禁止在升级脚本中批量重置、迁移旧格式或重写治理事实。

| 队列 | 建议处置 |
|---|---|
| 48 条低证据候选 | 保持既有 awaiting_owner 权威不变。通过投影区分可补材料与低置信度。只有原合同允许的补证/再评价可继续，若需改变历史人工挂起权威，单列治理决策，不以新代码绕过 |
| 27 条复用选择 | 保留原复用/创建比较，聚合同一决策上下文，展示差异与推荐理由。未决不自动选 |
| 6 条 Prompt 派发 | 按原 Ledger 双重检查派生和复用。无身份的保留为建议，仍有可证关系时恢复原派发步骤。不得以同轮原则替代显式关系 |
| 31 条来源规则 | 先对 26 条处理关系、目标与修订问题。5 条可从合规的原始动作查证开始。全部都缺原生引用，不承诺找回后均可执行 |
| 22 条旧绑定原因 | 保留历史绑定与撤销决定，逐条运行当前只读关联判定。不得重新开放手工绑定、假造 Owner 历史或批量转 pending |
| 4 条编译等待、4 条依赖阻塞 | 先验证宿主能力或父任务结果。预检无变化时零模型重试。能力差距进入工程汇总 |
| 已有 2 条正式待审批 | 继续显示，保留原顺序与权限。不能因治理降噪而隐藏 |

## 6. 实施次序和验收

不按包拆成互不相干的工程。每一批包含生产入口、数据读写、真实消费者、负例、诊断和回滚。优先完整打通一条真实学习路径。

| 批次 | 范围 | 放行条件 |
|---|---|---|
| A　先解释现状 | FR-07/08 只读投影、原因拆分、版本和授权可见 | 固定证据样本重算一致；没有业务写入、无效按钮或新增模型请求；可单独交付 |
| B　打通纠正到交付 | FR-01/02/03 核心，FR-04 的来源和权限，FR-06 去重 | OpenClaw 从真实纠正入口到文字审批可用。合格工具实例在已允许的质量路径能形成审核对象。未获授权时明确停在该步骤 |
| C　解决余下机械等待 | 候选变化重评、Prompt 派发恢复、事实能力、依赖与历史只读预览 | 变更只触达对应对象，双 Worker、撤权、崩溃与过期测试通过；Codex、WorkBuddy 分别跑原生验收 |
| D　让反馈能用 | FR-05 运行时、观察、效果、Owner 结果页联验 | 真实记录能解释 unknown 与闭合缺口；可验证干预有来源和时间证据；样本不够时如实报告等待或不可判定 |

### 6.1 最低验收矩阵

| ID | 从实际入口给定的条件 | 必须观测到的结果 |
|---|---|---|
| V01 | 同一助手运行有 12 次调用，含三次委派 | 程序找回 12 条受限元数据；只有确切相关且唯一时绑定。证据不足时不选最后一次 |
| V02 | 隔离宿主中只有一条可证动作，满足授权和适用条件 | 由真实入口生产 host 与 tool 引用，在 Stage A、Router、候选、回放、审批对象逐段核对。测试不得直接塞入一组合格 refs 代替入口 |
| V03 | 纯对话偏差，无可执行工具边界 | 合格文字路径照常；无工具规则死任务，不宣称已阻断 |
| V04 | 同名异会话、跨宿主、重复 tool_use_id、截断、晚到纠正、时间未知 | 均不能伪造唯一来源；决策点输入不含事后信息 |
| V05 | 低置信度、材料没变；后有真正补证；同轮另一候选等待 Owner | 空转零模型请求，新材料至多一次有效重评；兄弟候选不被带过门禁 |
| V06 | 先有 prompt 后有目标；目标随后归档或另有冲突 | 目标合格才恢复派发，无重复工件、审批或激活；新决定优先 |
| V07 | 原则版本号不变但触发条件变化 | 旧摘要仍不可用。生成有来源的新评价，不能用空触发器重新授权 |
| V08 | 普通授权、专用试点、其他目的试点、授权撤回、重授、存储锁忙 | 每种给出准确原因，不降低独立级别，撤权无后续读取与派发；存储忙不误删草稿 |
| V09 | 缺 design_approval、回放行存在但不能重建、无事实目录能力 | 不向 Owner 索要伪事实。不重复调用生成器。请求与任务原子写入，故障一起回滚 |
| V10 | 上游失败、派发前后崩溃、相同事件重复、两 Worker 并发 | 下游不饥饿、不重复派发。结果未知不自动重试。重启不丢首因和预算 |
| V11 | 动态命令、未提供事实以及同批另一条独立可判规则 | unknown 保留并可统计；可判规则正常执行。Shadow 不造成 Live 副作用 |
| V12 | Stop、缺结算、合法精确关闭、迟到 Pain、冲突和保留期结束 | 只有批准且适用的精确路径可关闭；迟到后撤销不再成立的推断。不把无投诉计为有效 |
| V13 | 只有提交记录、缺版本、缺时间、效果正文已过期 | 不声称已读、已遵循或行为改善；无结论与无发现分别统计 |
| V14 | Console、CLI、Companion 面对同一笔等待 | 同一原因、责任方与动作；CLI 严格 JSON；重复周期不再打扰。正式审批、拒绝与停用入口可用 |
| V15 | 三宿主正式安装、服务重启、授权变化后对照 | 每宿主记录版本、实际执行构建、独立工作区、Hook 输入、Worker、行级证据、用户入口及结果。缺一项单列未验证 |
| V16 | 冻结样本回归与反例 | 原始记录零修改；历史 UI 解释可重算，无法证明的项保持未知。伪造回执、变更身份或撤回后不派发 |

自动测试优先扩展 host-runtime/tests 下的 pain-evidence-recovery-stateful、diagnosis-native-tool-call-evidence、workspace-source-rule-product、workspace-source-rule-evidence、idle-turn-auditor 和 adaptive-behavior-linkage，Core 的 sqlite-source-rule-recovery 与诊断关联测试，以及现有 Console、CLI 入口测试。先在隔离副本证明可捕获原始失败，再验证修复。合成事件验证工程路径，不能替代原生宿主。

### 6.2 结果度量与验收证据

- **待办有效性**　默认待办中没有实际可执行动作的条数必须为 0；全部原可执行审批可达。按工作区分别报告原始待办、去重决策、被动状态、重复通知、决定耗时，不能靠隐藏真风险降数。
- **补证率**　同时报告全部合格来源数、能精确定位数、进入模型可见范围数、可信回执保留数、通过回放数。自动恢复率的分母为出现了可验证新材料且允许自动恢复的主体，缺口不明另列。不能把失败对象移出全量漏斗。
- **额外成本**　无变化时新增模型请求与重复派发均为 0；相同修订只产生一次有效写入。记录读取行数、等待年龄、Worker 周期耗时分位、Hook 延迟。不得把新取证或模型请求放在同步工具热路径。
- **可用性**　为各能力分别报告原始失败率、首因、未处理时间与有效终点。合格固定样本全部通过；业务效果增益不预填目标数字。真实验证覆盖至少一次缺口出现、一次合法自动恢复、一次合法拒绝和一次完整审批旅程；各宿主单列，不用一家代替三家。
- **效果**　以同一原则、版本、宿主和机会记录因果限制。工程验证、真实宿主交付、单案行为变化和比较实验分别签收。按 [PD-Lab 指南](../process/PD-LAB-USAGE.md)，本次仅文档无需跑实验；后续改变诊断输入、行为判断或提醒策略的实施需要评估并按指南执行。若宣称普遍改善，使用预注册、独立样本、盲评和副作用检查。未获实验权限或样本不足则不作改善结论。

### 6.3 风险、回滚和复杂度

- 首批只读投影可独立撤回。后续按既有宿主开关、维护入口和安装器版本边界回撤。暂停新增唤醒后保留已确认事实、决定、原审批与审计。在新枚举首次落盘前验证回滚目标能安全停止读取，否则先停写并用当前版本关闭新增调度，禁止让旧解析器误消费。已启用规则走现有撤销/暂停合同。
- **预期复杂度**　新增持久字段/状态、跨模块接口和宿主特定交接为 YES。理由分别是现有 awaiting_owner 排除了自动重评，空值丢失了可恢复原因，三宿主的原生锚点不同。用原存储、原验证器和原 Worker 承载，V01–V16 验证。新权威、新子系统、新开关、新跨包依赖和新外部调用能力均为 NO。正式实现前按实际差异复核。
- **实施边界**　不需要 Owner 为每条历史任务选证据。对改变现有显式人工决定、扩大来源用途、启用正式拦截等操作保留现行治理。某一阶段缺权限不阻塞其他已获授权事项。本 SPEC 不包含自动更新、生产回放、证据清理或外部发布授权。

## 7. 开发交接与验收样例

### 7.1 先做最小闭环

**第一条用例**　从 OpenClaw 的 user_correction 入口复现“已记录动作但诊断只有文本”。在隔离工作区保留多个真实格式的工具调用、同会话不同 run 以及同名异会话反例。按以下顺序收证。

1. 宿主写入助手轮与工具身份。读取受限元数据，证明正确运行有 N 条候选、丢弃其他运行 M 条。
2. 经真实 Worker 进入 root cause 与 Router。分别回读可引用集合、实际引用、拒绝原因、当前评估。诊断模型不选择时保留其不确定结论，不强迫引用。
3. 让可执行、不可执行及缺权限三个分支共用同一类输入。验证第一条能到审核、第二条能交付文字建议、第三条无未经同意的读取或模型调用。
4. 再次运行维护周期，比较原主体、通知、派发计数与审批记录。增量应为零。引入一条精确新材料后只唤醒受影响能力。恢复后检查真实消费者读取的仍是最新合法身份。
5. 用相同验证方法分别覆盖 Codex、WorkBuddy 的命名目标和提升窗口。若缺真实信号或授权，保留该宿主未验收状态。不得在真实环境植入虚构 Pain 或用伪造审批制造成功记录。

### 7.2 状态迁移边界

| 领域 | 可写位置及变化 | 明确禁止 |
|---|---|---|
| 新候选准入 | 原 admission.processing 从未开始或处理中转 waiting_for_evidence；新合法材料到达后带旧 evaluationId、指纹和旧状态 CAS 重评。若证据只能支撑新诊断，旧评价封存为本轮结论，新轮由原提交路径负责 | 直接覆盖历史评价，按时间改分，解除已存在的人工决定 |
| 尚未创建的步骤 | 能力与身份可行性优先在准入后、派生步骤前检查；在所属候选上记录能力处置。不可行时不建空任务，合格兄弟分支独立提交 | 以未建任务虚报 succeeded，遗漏必要审批 |
| 已存在的任务 | 维持 PD_TASK_STATUSES。既有 Scribe 仅按其机器来源恢复合同处理，已派发、已撤回、已进入审批或无法证明未派发时拒绝自动重排。其他终态只在原授权允许时恢复 | 把候选新枚举塞入 tasks.status，新增通用人工挂起转 pending 的后门 |
| 已保存的模型决定 | 原授权允许且摘要、租约及目标复验一致时，幂等完成剩余步骤。补证影响原判断时按新轮次提交 | 重放未知派发、静默替换批准对象、用已过期证据继续 |
| 仅观察或历史主体 | 派生视图可显示不适用、需工程处理或本轮无法判断。终止等待意为不再消耗该轮资源，历史记录仍可见 | 把无法判断标成成功、删除来源、因无人响应自动同意 |

若现有原子写入无法携带必要的前置条件，先扩展对应的存储接口与事务测试。禁止由 CLI、UI 或脚本直接拼接多个写入绕开权威。任何新增机器恢复路径都要证明来源属于系统可处理的等待类型，且不存在优先级更高的 Owner 决定。

### 7.3 评审时只需关注的产品取舍

建议优先同意“能证明的文字学习继续、无可靠触发条件的强规则停止空转、系统机械问题退出人工待办”三项。它们均可建立在现有授权范围内。需要扩展观察用途、重新定义现有人工决策权限或改变强制执行范围的事项单独提出，不能作为整份 SPEC 的隐含授权。

**首批完成的判断标准**　Owner 能从一条纠正看清 PD 学到了什么、什么还做不到、系统正在做什么、是否需要自己决定。工程侧能从同一结果定位权威记录和恢复条件。任何未实现的强制要求都保持可见。

## 8. 实施前架构复核修订（Architecture Reality Audit 依据）

在基线 `ee39fad26`（PD 2.14.11）上沿生产者、存储、解析器、消费者、恢复入口与 Console/CLI/Companion 逐段核实后，对本 SPEC 作以下 8 项与生产现实对齐的修订。修订不改变核心产品目标、治理边界或最小授权原则：

1. **OpenClaw `readPluginCorrection` 与受治理宿主引用（FR-01.2 / FR-01.5）**：`packages/host-runtime/src/plugin-trajectory-turn-store.ts` 当前未读取 `assistant_turns.run_id`（硬编码 `''`），也未联接 `tool_calls`；`signal_collector` 与 `signal_confirmation:<id>` 均不满足 `isGovernanceSourceRef`。同时 `DiagRootCauseRunner` 强制断言 `conversationWindow.at(-1)` 必须是 `role === 'assistant'`。修订为：在同一只读快照内按 `(host_kind='openclaw', session_id, turn_id)` 有界查询 `tool_calls`（`LIMIT + 1` 显式标记截断），检查时间边界、`tool_use_id` 唯一性与冲突，作为 `role: 'tool'` 条目插入最终 `assistant` 回复**之前**；仅在 `openclaw` 来源同意有效且行已验证时输出 `plugin_trajectory:openclaw|<sessionId>|assistant-turn-row:<replyId>|assistant`，否则报 `source_provenance_unavailable`。
2. **WorkBuddy 提升路径断开（FR-01.3）**：`governance-continuation.ts` 中 `promoteAdmittedGovernanceEvidence` 硬编码 `hostKind: 'codex'` 且跳过非 Codex 宿主，导致 WorkBuddy 从未把 `governance_observations` 提升至 `promoted-evidence-reader`。修订为：按 `hostKind` 参数化提升并使用独立的 WorkBuddy 同意与采集开关，绝不借用 Codex 授权。
3. **`prompt` 候选结构性缺少原则声明（FR-03）**：`DiagnosticianRecommendationV2Schema` 对 `kind: 'prompt'` 设置了 `additionalProperties: false` 且无 `principleAssociation`，同时 `pain-signal-bridge.ts` 对非 `principle` 类型免除身份检查并标记 `consumed/complete`，`scribe-runner.ts` 对 `prompt` 通道跳过身份预检并 fail-soft。修订为：为 `kind: 'prompt'` 允许可选的 `principleAssociation` 校验声明；无正式原则身份且无同轮已验证目标的 `prompt` 不再静默标为 `consumed/complete`，而是停留在 `waiting_for_evidence`（`prompt_target_principle_missing`）；`ScribeRunner` 对 `prompt` 通道同样执行生成前身份预检并写入 `principleDigest`。
4. **原则摘要不对称与关联错误混并（FR-03 / FR-04）**：`computeTrustedPrincipleDigest` 对 `canonical_principle` 仅哈希 `{principleId, status, version, text}`，遗漏 `triggerPattern` 与 `action`；`diagnostician-association-validation.ts` 将 ID 非法、不在上下文、未列入 `violatedPrinciples` 混报为 `principle_not_in_context`。修订为：补齐 5 元组摘要（`[id, version, text, triggerPattern, action]`）并拆分三个精确原因码。
5. **`draftQuality` 与回放失败混并（FR-04）**：`workspace-source-rule-evidence.ts` 的 `draftQuality` 与 `rule-policy-replay-evidence.ts` 的 `replayNativeDecisionPointFromRows` 将权限、作用域冲突、行缺失、未路由类型、行冲突、存储忙等压平为 `null` 或 `policy_source_tool_call_missing:<id>`。修订为：引入结构化 `assessDraftQuality` 与结构化回放失败原因并在 Scribe、维护重排、私有 Artificer 与审批复验四处统一使用；`preflightArtificerIntentBasis` 在运行前缺提供方（如 `design_approval`）时与任务状态原子写入 `fact_requests`（按任务幂等防重计）。
6. **`waiting_for_evidence` 双存储对称与低置信度重评边界（FR-02 / FR-06）**：`memory-candidate-store.ts` 与 `sqlite-candidate-store.ts` 分别采用排除法与白名单法过滤 `processing.state`，`parseAdmissionDocument` 未严格校验枚举。此外 `confidence_below_threshold` 冻结于原 `source_run_id` 输出中，原地重跑 `evaluateAndPersistAdmissionFromStore` 无法改变 `output.confidence`。修订为：两套存储与严格解析同步纳入 `waiting_for_evidence`；原地重评仅适用于输入材料变化可翻转的机械缺口（如 `input_evidence_empty`/`claim_evidence_insufficient`），低置信度须待新证据触发受控新诊断轮次或自然窗口到期后结为 `inconclusive`。
7. **机器唤醒事务权威与 Worker 差异（FR-06）**：`TRANSITION_AUTHORITIES` 缺少受限的机器重开权威，既有 `recoverParkedSourceRuleAssociationFacts` 直接执行裸 SQL `UPDATE`；OpenClaw Worker 的 `runInternalizationConsumerCycle` 在证据恢复之前运行且未传 `hostKind: 'openclaw'`；Diagnostician 停用会提前返回并冻结零模型维护；`dependency_failed` 子任务污染 `pendingCount` 并误触发 `stalled`。修订为：新增受限 `machine_evidence_reopen`（禁止触碰 Owner 决策任务与已派发任务），分离可运行与依赖阻塞计数，将零模型维护移出 Diagnostician 门禁，统一 OpenClaw 周期顺序与 `hostKind` 过滤。
8. **运行时 `unknown`、观察闭合与 WorkBuddy 干预证据读故障（FR-05）**：
   - `turn.hasWrites:parse_failed` 的直接诱因是 `turn-end.ts` 在检查执行结果（`isError: true`）之前即对 `params.code` 做严格 script 解析；
   - `action.commandClasses` 的 `host_did_not_provide` 混入了非 `execute` 动作与 Code Mode 单条 `exec`，`command_dynamic_unresolved` 由粗粒度 `/[$\x60]/` 正则误归因；
   - `closeObservationOpportunity` 受 `forward-evidence-v02-contract.test.ts` 保护未在公共 barrel 导出，且 `local_owner_default` 无批准关闭规则，故只允许在授权完备且非候选 Stop 时经受控包装关闭，其余如实显示能力限制；
   - `intervention_evidence_records` 的 `delivery`/gate 写入均省略 `occurredAt`，且 `sqlite-intervention-evidence-store.ts` 的 `parseNativeRefs`/`episodeHostKind` 漏掉 `'workbuddy'` 导致读取崩溃。

本修订经由只读审计完成，已纳入本次授权实施范围（A–D 四个批次）。

