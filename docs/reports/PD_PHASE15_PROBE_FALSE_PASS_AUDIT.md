# PD Phase 1.5 — Probe False-PASS 风险审计矩阵

**版本：** v1.0
**日期：** 2026-11-29
**审计对象：** `scripts/dev/pd-lab/admission-probe.mjs`（审计基线 origin/main `1b50814cec`，行号以该基线为准）
**方法：** 全文（3001 行）逐段人工核验 + 4 路并行调查代理交叉验证 + 负向测试实证。行号为审计时点行号，修复后的当前行号见代码。
**状态：** 六项全部完成审计；3 项 CONFIRMED 已修复，2 项 CONFIRMED 属契约内设计并已补诚实披露，1 项 SUSPECTED 属上游治理语义（已代码收口）。

---

## 审计总表

| Risk ID | 证据状态 | 当前位置（基线行号） | 触发条件 | 修复状态 |
|---|---|---|---|---|
| R1 | CONFIRMED | `admission-probe.mjs:2867, 2978` | 任何运行 | 已修复：`ok` 重算 |
| R2 | CONFIRMED | `:514-559`（per-case 文件）、`:301-356`（D6 文件） | 调用者手写授权 JSON | 已修复：绑定 + 撤回注册表 + 入口门 |
| R3 | CONFIRMED | `:459-474` | 副本只在未列入字段带脱敏标记 | 已修复：递归扫描 |
| R4 | CONFIRMED | `:2539-2544` | 快照只有两个 DB 文件 | 已修复：fidelityMode 契约 |
| R5 | CONFIRMED | `:988-990`（`.get() ?? null`）、`:2628` 门控 | sessions 行缺失 | 已修复：SOURCE_GAP 结构化 |
| R6 | CONFIRMED（设计内） | `:93-95`（注释）、`:101-109`（BASE 集合） | preview-only 工具输出 + replay READY | 已补披露：limitation + completeness INCOMPLETE（路径语义按 CONTRACT §2.4 保持不变） |

另记录 3 项审计过程中新发现的补充风险（S-1..S-3，见 §8）。

---

## R1 — `report.ok` 恒为 true（CONFIRMED，已修复）

- **文件与符号**：`admission-probe.mjs` main()，report 对象字面量 `ok: true`（:2867）与 stdout summary `ok: true`（:2978）。全文件无任何将 `ok` 置 false 的代码路径——失败一律 `structuralFailure` 直接 exit 1，报告根本不落盘；落盘的报告 `ok` 恒 true。
- **触发条件**：任何成功完成的运行，包括 100% BLOCKED 的运行。
- **修复前行为**：任何按 `ok` 或 exit code 判 PASS 的下游消费者（t6-qualification `deriveDataIntegrity` 的 `ok === true` 子句、shell 管道）都会误判。
- **修复**：
  1. `ok` 重算为诚实聚合：所有请求路径 READY 且完整性检查通过且授权 GRANTED 且无脱敏标记且无 invalidPlan 才为 true；任一路径 BLOCKED / NOT_EVALUATED / NOT_PROBED / FAIL → false。
  2. 报告新增 `executionStatus / reportGenerated / admissionStatus / integrityStatus / authorizationStatus / redactionStatus / pathResults / limitations / evidenceRefs / inputDatasetSha256`（SPEC §6 全字段）。
  3. stdout summary 镜像 `ok + admissionStatus + integrityStatus + authorizationStatus + redactionStatus + fidelityMode`。
  4. exit code 语义已在 USAGE 注明：exit 0 = "运行完成并写出报告"，不是准入判定；判定必须读报告字段。
- **测试证据**：`pd-lab-admission-probe.test.ts` Phase 1.5 describe「report state model and ok semantics」——无授权世界 `ok=false + admissionStatus=BLOCKED`；全授权世界（BEHAVIOR_BRANCH 被 ENVIRONMENT_UNAVAILABLE 阻断）`ok=false`；DB_ONLY 世界 `ok=false + NOT_EVALUATED`；payload 完整性失败世界 `ok=false + admissionStatus=FAIL`。
- **剩余风险**：历史上已落盘的旧报告（`ok: true` 常量时代）不可据信；t6 对旧报告保留 legacy 派生路径（有披露）。

## R2 — 授权自我声明即可通过（CONFIRMED，已修复）

- **文件与符号**：
  - per-case：`loadAuthorizations`（:514-559）+ `analyzeAuthorization`（:1667-1805）——语义校验完备（purpose 精确匹配、有效期、撤回、scope），但记录本身来自调用者 `--authorizations` 文件，无来源验证。
  - D6：`loadD6Decision`（:301-356）——同样只验形状与 digest 绑定；测试自身就是手写 decision JSON 拿到 `RAN_WITH_D6` 的（P1-6 describe）。
- **触发条件**：手写 `{"S01":{"status":"granted",...}}` 即可让 `AUTHORIZATION_UNVERIFIED` 消失；手写 `{kind:"owner-decision",approved:true,...}` 即可得到 `RAN_WITH_D6`。
- **修复**（三层，全部 fail-closed）：
  1. **D6 决策记录可验证形态**：新增必填 `decisionId`、`purpose`（必须与 `--study-purpose` 逐字相等——借 `intent-engineering-onoff` 之授权跑本审计直接拒绝）、`effectiveAt/expiresAt`（覆盖评估时点）、`approvalEvidence`（Owner 受控审批记录锚，无锚不可复核）；自带 `withdrawnAt/withdrawalRef` 即拒绝。
  2. **git 保护撤回注册表**：`scripts/dev/pd-lab/decision-revocations.json`（`pd-lab-decision-revocations.v1`，code-traveling，与 challenge-studies 撤回注册表同模式）；decisionId 命中 → `d6_decision_revoked` 硬失败。路径模块相对，不给调用者 CLI 覆盖面（`PD_LAB_DECISION_REVOCATIONS_FILE` 仅为测试缝，报告中如实披露该限制）。
  3. **per-case 授权必须绑定数据集级 D6**：记录须携带 `decisionId === d6Grant.decisionId`；无 D6 或不匹配 → `AUTHORIZATION_UNVERIFIED`（新结构化拒绝理由）。手写 per-case 文件单独不再构成授权。
  4. **入口 fail-closed**（PD-LAB-USAGE.md:92 官方 follow-up 的收口）：非脱敏数据集 + 无 `--d6-decision` + 无 `--fixture` 声明 → `real_data_requires_d6_or_fixture_declaration` 直接拒绝，快照一个字节不读。
  5. 报告披露 `AUTHORITY_PROVENANCE_UNVERIFIED`（沿用 t6 先例：本地字节校验不等于外部审批主体认证）。
- **测试证据**：Phase 1.5 describe「entry fail-closed gate」（3 例）+「D6 decision verifiable-authorization shape」（8 例：缺 decisionId / purpose 借用 / 缺 approvalEvidence / 未生效 / 过期 / 自带撤回 / 注册表命中 / per-case 无绑定与错绑）。
- **剩余风险**：`--fixture` 是调用者的**声明**而非探针可验证的事实——声明后探针不校验快照是否真为合成数据，因此一个真实快照可经 `--fixture` 打开做结构审计（无授权时所有路径非 READY，报告 `fixtureMode: true` 与 realDataProbe `NOT_RUN_WITHOUT_D6` 如实留痕）。真实数据路径（RAN_WITH_D6 状态）仍只有 D6 一条路，但"真实快照不可打开"的强表述不成立——快照来源核验属后续工单。

## R3 — 脱敏检测只覆盖 4 个字段路径（CONFIRMED，已修复）

- **文件与符号**：`detectRedaction`（:459-474）——仅 `diagnosisTarget.{reasonSummary,provenanceReason,workspaceDir}`（每样本首个命中即 break）+ `painEvent.reason`。
- **触发条件**：副本只在未列入字段（如 `painEvent.text`、深层嵌套 note）带 `«redacted sha256:… len:N»` 标记 → 被当作全保真求值，可能给 READY。
- **修复**：`collectRedactionMarkers` 对每个样本的全部字符串叶节点递归扫描（对象/数组任意深度），命中字段路径记录进报告（有界 20 条 + 总计数）；检测语义不变（脱敏副本 → 结构审计照跑、路径 NOT_EVALUATED）。
- **测试证据**：Phase 1.5 describe「recursive scan」——marker 埋进 `painEvent.text` 与 `samples[0].newNestedField.deep[0].note` 均被检出，`redactionMarkerFields` 含两处路径；NOT_EVALUATED 理由不变。
- **剩余风险**：扫描针对 `«redacted …»` 标记格式；非本约定的脱敏痕迹（如手工星号）不在检测范围（报告 schema 未声明该格式，属已知边界）。

## R4 — Blob manifest 缺失即硬退 / 快照保真度不可声明（CONFIRMED，已修复）

- **文件与符号**：`:2539-2544`——`snapshot_blob_manifest_missing` 在 `openTrajectoryReadonly`（:2555）之前触发，exit 1 无报告；`state.db` 全文件仅注释提及（:1818），完全不被检查。
- **触发条件**：冻结 T1 快照（只有 state.db + trajectory.db，无 blob-manifest.json / blobs/）无法做任何结构性审计；反向地，一个缺 state.db 的快照静默通过。
- **修复**：`pd-lab-snapshot.v1` snapshot manifest（SPEC §R2 契约，`loadSnapshotManifest`）：
  - 缺 manifest / 非法 fidelityMode / 模式与文件不一致 / 组件 digest 不匹配 → 结构性拒绝（`snapshot_manifest_missing` / `snapshot_manifest_invalid_fidelity_mode` / `snapshot_component_missing` / `snapshot_manifest_digest_mismatch`）。
  - FULL_FIDELITY：三组件 + blob-manifest + blobs/ 全部声明并逐一验 digest；`CONSISTENT_WITHIN_WINDOW` 硬性要求；D3/D6 decisionRefs 必填；声明范围内的每个 blob payload 预校验——失败不中断运行而是**诚实降级**（`integrityStatus=FAIL` + 全路径 BLOCKED + admissionStatus=FAIL + 报告照写，per-sample 证据码保留），声明式 FULL_FIDELITY 不再可能掩盖破损 payload。
  - DB_ONLY：双 DB 显式声明 + blob store `NOT_CAPTURED` 带原因；不依赖 blob 的结构性审计照跑；引用 blob 的样本三路径 NOT_EVALUATED（`blob_store_not_captured_db_only_snapshot`）；无 blob 引用的样本保持完整评估。DB_ONLY 不得声明 CAPTURED，FULL_FIDELITY 不得声明 NOT_CAPTURED。
  - state.db 从此被声明、核在、digest 验证（false-PASS 面「复制了 trajectory.db 但没 state.db」收口）。
  - 打开的 trajectory.db 字节绑定 manifest 声明 digest（`snapshot_pin_mismatch` 独立于 D6 pin）。
- **测试证据**：Phase 1.5 describe「snapshot fidelity contract」（8 例：缺 manifest / 非法 mode / digest 不符 / 缺 state.db / FF 声明无 blob / payload 缺失降级 / DB_ONLY 两态 / DB_ONLY 不得升级）。
- **剩余风险**：state→trajectory 行级交叉核对仍属盲区（契约文档明记，未静默宣称）；冻结 T1 至今无 sidecar manifest，真实数据运行仍待 D6-b/D3-b。

## R5 — sessions 行缺失静默跳过（CONFIRMED，已修复）

- **文件与符号**：`collectSessionFacts` 的 `.get(sessionId) ?? null`（:988-990）+ main 的 `facts.session !== null` 门控（:2628）——session 行缺失时 start-origin 维度 NOT_APPLICABLE、无任何 problem code，路径可 READY。
- **触发条件**：trajectory 中存在该 session 的 turns/tool_calls，但 sessions 表没有该行（悬挂 session）。
- **修复**：`analyzeSession` 对 `session === null` 显式产出 SOURCE_GAP（gapReason："no sessions row exists … while the trajectory carries N turn(s) …"）。SOURCE_GAP ∈ BASE_BLOCKING_CODES → 三路径全 BLOCKED；不新增 CONTRACT 码（复用现有闭集，ERR-146 round-trip 不变）。
- **测试证据**：Phase 1.5 describe「a MISSING sessions row is a SOURCE_GAP」——omitSessionRow 世界断言 SOURCE_GAP 存在、impact 文本含 'no sessions row exists'、PIPELINE_REPLAY BLOCKED。
- **剩余风险**：无（悬挂 session 现在不可能 READY）。

## R6 — PIPELINE_REPLAY READY 允许零完整工具输出（CONFIRMED 属契约内设计，已补诚实披露）

- **文件与符号**：`TOOL_RESULT_PREVIEW_ONLY/TOOL_RESULT_MISSING` 刻意不在 BASE_BLOCKING_CODES（:93-95 注释、:101-109）——CONTRACT §2.4 r8 明文：生产入口读取的是同一 preview，故 preview-only 不阻断 replay。
- **审计结论**：**不是缺陷，是已记录的契约语义**；false-PASS 的实质是"READY ≠ 证据齐备"未被充分披露。
- **修复**（不动路径语义，补三层披露）：
  1. 样本级 `completeness` 在存在 TOOL_RESULT_* 码时强制 INCOMPLETE（原先仅在 expectation 声明工具依赖时才如此）。
  2. PIPELINE_REPLAY READY 且存在 preview-only 码时，报告 `limitations` 明记该缺口（CONTRACT 依据 + 完整输出不在快照内）。
  3. 测试钉死：READY 保持、INCOMPLETE 成立、limitation 出现。
- **测试证据**：Phase 1.5 describe「PIPELINE_REPLAY READY with preview-only tool outputs discloses the limitation」。
- **剩余风险**：无新（披露后消费方可自行决定是否采信 replay READY）。

---

## §8 审计过程中的补充发现（S-1..S-3）

| ID | 发现 | 处置 |
|---|---|---|
| S-1 | `openTrajectoryReadonly` 的 pin 失败一律报 `d6_decision_invalid`，而 Phase 1.5 起 pin 亦可来自 snapshot manifest——来源混淆 | 已修复：`pinSource` 区分，manifest pin 失败报 `snapshot_pin_mismatch` |
| S-2 | stdout summary 的 `ok: true` 与报告 `ok` 是两处独立恒真点 | 已修复：summary 镜像报告 `ok` |
| S-3 | `--d6-decision` 的 TOCTOU 重验失败信息只提 D6 | 已修复：随 pinSource 分叉（同 S-1） |

## §9 检索范围声明（对应 SPEC Gate 1「未发现的项也需记录检索范围与结论」）

- 全文 3001 行逐段审读（main、classifySample、analyze*、load*、blob 安全读、WAL staging、source groups、remediation queue）。
- 4 路调查代理分别独立覆盖：probe 生态（consumers/tests/error paths）、snapshot/blob-manifest/派生产物生态、轨迹 schema 与写入路径、授权/审批治理先例。
- 异常吞噬专项：未发现任何 catch 后继续产出 READY 的路径（所有 catch 要么结构性失败、要么降级为结构化 problem/warning 并如实落盘）。
- 未发现除上述六项 + S-1..S-3 之外的其他 false-PASS 面。
