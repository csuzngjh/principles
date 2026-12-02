# PD R4/T7b Dataset Expansion Plan

Machine JSON: `docs/reports/PD_R4_T7B_DATASET_EXPANSION_PLAN.json`

**Status:** PREPARATION_COMPLETE_T7B_NOT_STARTED
**Authority:** SPEC v0.3 §6.1/§6.2/§6.3 + HANDOFF T7b
**Hard ordering rule:** T7b starts only after T6. This report performs inventory, classification, and planning only; it does not execute T7b historical expansion or prospective observation.

## 1. Direct answers for Owner

1. **当前有哪些可以继续利用的真实案例？**
   21 个保守独立来源组只是候选上限，不是正式准入的完整研究样本。D6-b 只授权 S01–S16 的 phase1 历史审计用途；在该有限范围内，8 个 frozen strong-lineage 来源组、2 个 expectation-labeling READY 案例（S07/S14）、12 个 PIPELINE_REPLAY READY frozen 样本只能作为历史审计证据引用，不能作为 T7b 扩容执行授权。所有记录的 R4/T7b expansion authorization 都是 **NOT_AUTHORIZED**；严格完整 behavior-deviation events 仍是 **0**。

2. **历史数据还能新增多少独立来源组？**
   相对 frozen S01–S16 范围，最多还能策展 **11 个**冻结集外独立来源组；但这 11 个已经包含在 21 个候选上限内。因此相对当前 21 组候选基线，历史新增空间是 **0**。历史数据不能单独达到 50 或 100。

3. **哪些案例可以通过补齐证据提升质量？**
   优先级最高的是 S07/S14 的质量收尾、8 个 frozen strong-lineage 组、11 个 novel strong-lineage 组。 PARTIAL rows 只能作为 mining leads；缺失 host/conversation/tool-output 的记录只能在新增授权下做 host-native cross-check，不能补造。

4. **哪些只能作为合成研究变体？**
   所有 partial/missing evidence rows 都只能作为 SYNTHETIC/DERIVED 变体或 admission fixture 种子。由于历史严格完整行为事件为 0/106，即使 strong-lineage rows 当前也只能支持管道/泛化变体，不能支持行为完整变体。

5. **三个宿主未来如何持续积累新案例？**
   OpenClaw/Codex/WorkBuddy 都必须通过现有 writer + Probe 同时积累 Pain 与未触发 Pain 的正常机会。OpenClaw 是历史主轴；Codex/WorkBuddy 对宿主多样性必要，但不能为凑数人工制造 Pain。

6. **达到 50 和 100 分别还需要多少真实独立来源组？**
   以 21 组为当前候选基线：到 50 还需 **29 个新增真实独立来源组**；到 100 还需 **79 个**。

7. **T6 完成后第一轮 T7b 应该优先采集什么？**
   优先做三件事：① incremental D6 审查两个重复偏差 novel groups（`sg-1b9e4e09bb46`、`sg-b69c651dc298`）；②完成 S07/S14 质量收尾；③开始三宿主前瞻观察，并把 non-Pain 机会纳入分母。

## 2. Re-verified baseline

| 指标 | 当前核实值 | 解释 |
| --- | --- | --- |
| 历史 Pain rows | 106 | trajectory.db pain_events |
| Strong-lineage candidate rows | 65 | 不是 65 个独立案例 |
| 保守独立研究来源组 | 21 | 当前候选上限，不等于 strict complete |
| 冻结集外 strong-lineage candidate rows | 56 | 行数，不是独立组数 |
| 冻结集外新增独立来源组 | 11 | 已包含在 21 组上限内 |
| Strict complete behavior-deviation events | 0 / 106 | 环境、精确 tool-turn、期望证据等不完整 |
| 历史环境快照完整率 | 0 / 106 | legacy trajectory v2 无 environment_snapshots |
| raw mechanical source groups | 32 | 机械 session 分组 |
| verified independent source groups ceiling | 31 | 独立性验证上限，不等于研究可用 |

## 3. Historical evidence basis — degraded forensic tier

| 项目 | 真实状态 |
| --- | --- |
| source audit | PD_PRI1330_HISTORICAL_LINEAGE_AUDIT.json |
| snapshot formality | NOT_FORMAL |
| snapshot status | DEGRADED |
| snapshot mode | LEGACY_FORENSIC |
| consistency | UNPROVEN |
| formal manifest present | false |
| blob store evidence | UNAVAILABLE_OPTIONAL_EVIDENCE |
| probe binding | UNBOUND_SNAPSHOT_MANIFEST_MISSING |
| formal research admission | NOT_FORMALLY_ADMITTED |

含义：历史血缘候选、正式准入研究样本、严格完整行为偏差事件是三个不同证据等级。21 组只是保守候选上限；65 rows 只是 strong-lineage rows；strict complete 仍是 0/106。快照降级不会导致删除或重新分类历史记录，但也不允许把候选证据提升为正式准入样本。

## 4. Authorization inventory and boundary

| 项 | 事实 |
| --- | --- |
| D6 decisionId | D6-b-20261201-PRI-1328 |
| purpose | phase1-historical-dataset-audit |
| sampleRange | S01-S16 |
| expiresAt | 2026-12-08T23:59:59.000Z |
| retentionDays | 7 |
| scope limit | Covers S01-S16 for phase1-historical-dataset-audit only. It does not authorize R4/T7b expansion, additional Pain rows, new snapshots, or prospective observation. |
| raw retention | raw controlled snapshot and raw review materials deleted after final probe; deletion evidence retained |

| PRI-1328 final probe | 值 |
| --- | --- |
| realDataProbe | RAN_WITH_D6 |
| integrity / historical-audit authorization / redaction | PASS / GRANTED_PHASE1_HISTORICAL_AUDIT_ONLY / CLEAN |
| overall admission | BLOCKED |
| PIPELINE_REPLAY | 12 READY / 4 BLOCKED |
| EXPECTATION_LABELING | 2 READY / 14 BLOCKED |
| BEHAVIOR_BRANCH | 0 READY / 16 BLOCKED |

**边界：** row 级 historicalAuditAuthorizationStatus=GRANTED_PHASE1_HISTORICAL_AUDIT_ONLY 只表示该 frozen sample 在 D6-b 历史审计目的下可用，并且必须逐样本匹配授权记录；它绝不是 T7b 执行授权。group/queue 级 historicalAuditCoverageStatus 只是覆盖元数据，明确表示 frozen sample rows only、不是 group-wide authorization。JSON 中每条 row、每个 source group、每条 remediation queue 的 r4T7bExpansionAuthorizationStatus 均为 NOT_AUTHORIZED；包括 S01–S16 在内，任何 R4/T7b 扩容使用都需要新的增量授权。非 frozen Pain rows、host-native cross-check、新快照和前瞻观察也都需要新的增量授权。原 controlled raw snapshot 已删除，当前只能使用保留的授权/Probe/派生元数据和公开脱敏报告做规划。

## 5. Historical candidate classification

| 分类 | Rows | 含该类的来源组数 | 含义 |
| --- | --- | --- | --- |
| STRONG_LINEAGE | 65 | 21 | 轨迹上下文 + pain_diagnoses strong chain + verified session + valid host；仍非 strict complete |
| PARTIAL_EVIDENCE | 30 | 6 | 有轨迹上下文但缺 strong lineage；mining lead |
| MISSING_EVIDENCE | 8 | 7 | 有 verified session 但 host/conversation 证据不足 |
| NOT_USABLE | 3 | 1 | sentinel cli / 无独立真实 session 证据 |

分类口径补充：groupsContainingPartialEvidence=6 表示**含有** Partial Evidence rows 的来源组；partialOnlyGroups=3 表示**只有** Partial Evidence、没有 Strong-lineage rows 的来源组。Strong+Partial 混合组为 3 个，不能与 partial-only 混算。

### Route A priority queue — novel strong groups

| 优先级 | Source group | Pain rows | Strong rows | Sources | 为什么优先 |
| --- | --- | --- | --- | --- | --- |
| A1_REPEAT_DEVIATION_NOVEL_GROUP | `sg-1b9e4e09bb46` | 12 | 12 | manual, user_correction | 重复偏差集中在同一独立组；Owner 审查单位收益高，但仍只算 1 个独立来源组 |
| A1_REPEAT_DEVIATION_NOVEL_GROUP | `sg-b69c651dc298` | 10 | 10 | user_correction | 重复偏差集中在同一独立组；Owner 审查单位收益高，但仍只算 1 个独立来源组 |
| A2_SINGLE_CASE_NOVEL_GROUP | `sg-6dd57b208b17` | 1 | 1 | manual | 单案例 strong-lineage 组；排在重复组之后 |
| A2_SINGLE_CASE_NOVEL_GROUP | `sg-e762e2e0a40c` | 1 | 1 | manual | 单案例 strong-lineage 组；排在重复组之后 |
| A2_SINGLE_CASE_NOVEL_GROUP | `sg-ee51ac8e6d19` | 1 | 1 | manual | 单案例 strong-lineage 组；排在重复组之后 |
| A2_SINGLE_CASE_NOVEL_GROUP | `sg-b11aa22cb2a4` | 1 | 1 | user_correction | 单案例 strong-lineage 组；排在重复组之后 |
| A2_SINGLE_CASE_NOVEL_GROUP | `sg-eb94089c4a90` | 1 | 1 | user_correction | 单案例 strong-lineage 组；排在重复组之后 |
| A2_SINGLE_CASE_NOVEL_GROUP | `sg-8e89b879ca8a` | 1 | 1 | user_correction | 单案例 strong-lineage 组；排在重复组之后 |
| A2_SINGLE_CASE_NOVEL_GROUP | `sg-88134a1adba1` | 1 | 1 | user_correction | 单案例 strong-lineage 组；排在重复组之后 |
| A2_SINGLE_CASE_NOVEL_GROUP | `sg-e6b7d48b8434` | 1 | 1 | user_correction | 单案例 strong-lineage 组；排在重复组之后 |
| A2_SINGLE_CASE_NOVEL_GROUP | `sg-1844a59f20ac` | 1 | 1 | user_correction | 单案例 strong-lineage 组；排在重复组之后 |

**重要：** `sg-47fd994c06b8` 和 `sg-b948ee37127d` 也有 strong beyond-frozen rows，但它们已经被 frozen samples 覆盖；这些行只能增强组内证据或变体设计，**不增加独立来源组数**。

### Missing and supplementability summary

| 缺失原因 | Rows |
| --- | --- |
| EXACT_TOOL_TURN_ATTRIBUTION_UNAVAILABLE | 106 |
| DIGEST_VALIDATED_ENVIRONMENT_UNAVAILABLE | 106 |
| HOST_BOUND_PRE_PAIN_TOOL_ACTION_UNAVAILABLE | 98 |
| OWNER_EXPECTATION_NOT_PROBED_OR_UNREVIEWED | 90 |
| PAIN_DIAGNOSIS_STRONG_CHAIN_MISSING | 35 |
| COMPLETE_CONVERSATION_CONTENT_UNAVAILABLE | 8 |
| OWNER_EXPECTATION_UNRESOLVED | 8 |
| HOST_ATTRIBUTION_UNRESOLVED | 6 |
| VERIFIED_SESSION_UNAVAILABLE | 3 |
| VALIDATED_TIME_ORDERING_UNAVAILABLE | 3 |
| OWNER_EXPECTATION_PRESENT_BUT_EVALUATION_EVIDENCE_UNAVAILABLE | 3 |
| OWNER_EXPECTATION_RESEARCH_INFERENCE_NOT_OWNER_BOUND | 2 |
| OWNER_EXPECTATION_LATER_CLARIFICATION_NOT_CONTEMPORANEOUS | 1 |

| 可能补齐方向 | Rows |
| --- | --- |
| OWNER_EXPECTATION_REVIEW_REQUIRED_FOR_UNREVIEWED_ROWS | 89 |
| FULL_TOOL_OUTPUT_MAY_BE_RECOVERED_UNDER_AUTHORIZED_SCOPE | 14 |
| SOURCE_GAP_MAY_BE_CROSS_CHECKED_IN_HOST_NATIVE_RECORDS | 5 |
| HOST_ATTRIBUTION_MAY_BE_CROSS_CHECKED_IN_HOST_NATIVE_RECORDS | 3 |

| 历史上不可补造 | Rows |
| --- | --- |
| HISTORICAL_ENVIRONMENT_CANNOT_BE_BACKFILLED | 106 |
| LEGACY_SCHEMA_V2_HAS_NO_TOOL_CALL_TURN_ID | 106 |
| HISTORICAL_STRONG_LINEAGE_CANNOT_BE_CREATED_RETROACTIVELY | 35 |
| SENTINEL_SESSION_IS_NOT_INDEPENDENT_SOURCE | 3 |
| POST_HOC_OR_INFERRED_EXPECTATION_CANNOT_BECOME_CONTEMPORANEOUS | 3 |

期望证据口径已拆分：EXPLICIT_AT_TIME 但工具/会话证据不足的 rows 不再被混同为“期望不存在”；LATER_CLARIFICATION 或 RESEARCH_INFERENCE 不能被事后升级为决策点当时可见的 Owner 期望；sentinel rows 没有任何可执行的补齐方向。remediationQueue 中所有非 sentinel 的 T7b 候补动作都要求 round-level incremental D6；该标记本身不是授权。

### Identifier minimization

本规划文件不重复公开原始 sessionId 或 canonicalPainId；row 级追溯使用 painEventId + sourceGroupId，并可回到已公开的权威审计/ inventory 输入继续解析。这不删除原始审计文件或 Pain Inventory 中的任何信息，只是避免在扩容规划中重复暴露不必要的历史会话标识。

### Split governance

所有 real cases、historical candidates、synthetic variants 和 normal observation opportunities 都必须按 **sourceGroup** 划分开发/校准/保留集；同一 sourceGroupId 的任何行或变体不得跨集合。当前准备报告不预先分配 split，因为 T7b 尚未启动且没有新数据集发布授权。JSON 中的 routeAHistoricalRepair.remediationQueue 是本轮数据补齐队列的权威机器可读形式。

### Reproducible verification

只读核验命令：

    node scripts/dev/pd-lab/verify-r4-t7b-dataset-expansion-plan.mjs

该脚本只读取公开审计输入、 controlled PRI-1328 probe/授权输入（在本机可用时）与本 JSON/Markdown，核验输入 SHA-256、106 rows、32 groups/queue、分类计数、追溯关系、inventory 派生字段、controlled probe 复制结果、授权边界、历史证据等级、Partial 统计口径、JSON/Markdown 核心事实一致性和标识符最小化；它不修改任何原始数据，也不补造缺失证据。controlled 输入不可用时，对应权威核验会明确 SKIP，而不是用计划文件自我循环证明。

## 6. Route B — research variants

- 合成/派生变体对真实独立案例数的贡献恒为 **0**。
- 每个变体必须保留原始 `sourceGroupId`，标记 `SYNTHETIC/DERIVED`，并且同组变体不得跨开发/校准/保留集。
- 当前可用种子：
  - S07/S14：期望敏感的管道变体与裁判校准边界；
  - sg-1b9e4e09bb46 / sg-b69c651dc298：约束、顺序、干扰变化的高价值种子（授权后）；
  - partial-evidence groups：只适合做负向/缺证据 admission fixture。

## 7. Route C — prospective observation

| 宿主 | 接线状态 | 当前可提供 | 当前仍缺 | Probe 含义 |
| --- | --- | --- | --- | --- |
| openclaw | wired (PR #2871 merged) | runtimeVersion, agentConfigDigest, modelConfigDigest when context exists, featureFlagsDigest | hostVersion, repoCommit, workspaceStateDigest | BEHAVIOR_BRANCH remains NOT_EVALUATED until all required facts are truly available; do not fabricate. |
| codex | wired (PR #2871 merged) | runtimeVersion, agentConfigDigest, modelConfigDigest when context exists, featureFlagsDigest | hostVersion, repoCommit, workspaceStateDigest | BEHAVIOR_BRANCH remains NOT_EVALUATED until all required facts are truly available; do not fabricate. |
| workbuddy | wired (PR #2871 merged) | hostVersion when payload version exists, runtimeVersion, agentConfigDigest, modelConfigDigest when context exists, featureFlagsDigest | repoCommit, workspaceStateDigest | BEHAVIOR_BRANCH remains NOT_EVALUATED until all required facts are truly available; do not fabricate. |

前瞻观察必须记录：source group、宿主、任务场景、事前期望、实际行为、工具调用、环境快照状态、证据完整性、授权状态、标注状态，以及是否 non-Pain opportunity。只采集 Pain 会形成偏差富集挑战集，不能估计日常偏差率。

## 8. Diversity ledger

| 维度 | 全部 106 rows | Strong-lineage 65 rows |
| --- | --- | --- |
| host | {"null":6,"openclaw":100} | {"openclaw":65} |
| pain source | {"manual":33,"user_empathy":1,"tool_failure":1,"user_correction":52,"llm_paralysis":19} | {"manual":22,"user_correction":43} |
| diagnosis category | {"Design":37,"People":28,"Assumption":6,"undiagnosed":35} | {"Assumption":6,"Design":34,"People":25} |
| session shape proxy | {"sentinel":3,"uuid_session":92,"pri768_named_scenario":11} | N/A — proxy only |

任务场景不能被脱敏公开产物可靠分类；session label shape 只是机械代理，不是语义任务分类。语义场景标签必须在授权复核时由 Owner/curator 记录。

## 9. Path to 50 and 100

| 阶段 | 真实独立来源组目标 | 还需新增 | 主要来源 |
| --- | --- | --- | --- |
| 当前候选基线 | 21 | — | 历史库存识别结果 |
| T7b round 1 after T6 | 21 ceiling unchanged | +0 beyond ceiling | 把 11 个已识别 novel groups 从候选变为授权/策展覆盖 |
| 达到 50 | 50 | +29 | 必须来自前瞻或新真实来源 |
| 达到 100 | 100 | +79 | 必须来自持续前瞻观察 |

## 10. First real T7b round — minimum execution checklist

1. 确认 T6 已完成；否则不得启动 T7b 真实扩充。
2. 创建 round-1 incremental D6：明确目的、样本/来源组范围、存储、保留、撤回、host-native cross-check 是否允许。
3. 先跑现有 Admission Probe synthetic fixture 测试，确认机制未退化。
4. 首批历史补齐顺序：`sg-1b9e4e09bb46`、`sg-b69c651dc298` → 其余 9 个单案例 novel groups → frozen strong groups 质量收尾。
5. 对 S07/S14 只做质量收尾，不得把它们宣传为 strict complete behavior events。
6. 前瞻观察单独取得 D3/D6 增量授权；从第一轮就记录 non-Pain opportunities。
7. 每次发布记录 datasetVersion、新增独立来源组、完整率、来源多样性、争议率、可执行率、撤回/排除数量。
8. real / historical-candidate / synthetic-variant / normal-opportunity 四类计数必须分开。

## 11. Explicit non-goals

- 不回填历史环境快照；
- 不把事后纠正伪装成事前期望；
- 不降低 Admission 标准；
- 不把合成数据冒充真实数据；
- 不新建采集服务、数据库表、daemon、feature flag 或第二套证据体系；
- 不改变 T6 → T7b 的顺序。
