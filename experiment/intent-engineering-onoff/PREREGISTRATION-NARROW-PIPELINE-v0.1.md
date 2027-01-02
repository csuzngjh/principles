---
experimentId: intent-engineering-onoff-narrow-pipeline
status: FROZEN（2027-01-02 18:50 Owner 聊天回复「冻结」整包确认 §9 建议值；冻结记录见 §11）
---

# Intent ON/OFF 窄范围管道层研究 — 独立预注册（草案 v0.1）

> 工单：PRI-1259（母工单 PRI-1250）。
> **独立预注册依据**：《PD T6 数据就绪缺口与依赖可行性评审》（2026-12-02，PR #2875；后被 #3187 文档清理移出 main，自 git 历史 `14acd9e01` 恢复，工作区副本 `tmp/t6-gap-analysis.md`）§0 执行结论——strict T6 口径对历史数据结构性不可达（strict T6-ready source groups = 0/16），需 Owner 裁决研究口径；该报告建议方案 B（窄范围管道层研究，独立预注册 + 重新授权）。**Owner 2027-01-02 18:36 选择方案 B**（此前 18:33 已批最小授权方向：限离线模型调用、不开真实全样本边界）。
> 与原《PREREGISTRATION.md》（strict 口径）的关系：本文件是**独立研究**；原 strict 预注册不执行、不冻结；两者互不替代。
> 冻结前任何字段不得被当作已批准；标注「建议值」的字段为 Agent 提议。**Owner 2027-01-02 18:50 已按建议值整包确认（回复「冻结」），§9 全部生效；冻结记录见 §11。**冻结须 Owner 亲自执行（AI 不得代填或提前冻结——继承原预注册规则）。

## 1. 研究问题（窄化后）

对同一批已准入的历史 Pain 案例，在其余条件完全相同的情况下，开启 `intent_engineering`（Intent ON）相对关闭（Intent OFF），是否改变**回顾性重新诊断产出**的盲评偏好。

本研究只验证：**当前 Intent 管道对历史案例重诊断产出的影响**。它不证明：

- 历史行为当时违背意图（后见信息限制，见 §7）；
- 真实宿主长期行为改善；
- 任何生产默认开关应当改变（结果仅方向性，永不 PROMOTE）。

明确不问（历史数据结构性答不了，缺口分析 §0/§2）：决策点行为分支是否受意图影响；样本前缀历史是否可证完整。

## 2. 两臂设计（继承原骨架）

| 项 | 值 |
| --- | --- |
| baselineArm | `off` |
| candidateArm | `on` |
| worktree | 两臂同一 worktree、同一 HEAD（冻结时记录具体 HEAD） |
| 唯一允许差异 1 | `featureOverrides.intent_engineering`（off=false / on=true） |
| 唯一允许差异 2 | on 臂 `workspaceFiles` 注入经 D4 批准的 INTENT 文档，目标路径按 `getIntentFilename()` = `<experiment-workspace>/.principles/INTENT.<lang>.md`（lang 与内容 hash 于 D4 冻结时指定） |
| off 臂保证 | 零 INTENT 读取、零快照捕获、零注入（生产唯一判定 `isIntentAnchoringEnabled` 已在 main 核验，flag-off 在任何读取/缓存/持久化之前返回） |

除上述两项外任何差异（代码、配置、数据、环境）出现即触发停止条件。

## 3. 样本与分母（窄口径）

- 样本来源：`admission-report.json` 中 `PIPELINE_REPLAY` 路径 READY 的案例（2026-12-02 探测：12 例；**实际数量以授权数据路径内真实 `lab:probe` 产出为准**）。
- **不要求** `COMPLETE_FOR_ANALYSIS`、`EXPECTATION_LABELING`、`BEHAVIOR_BRANCH` 三路径就绪（对历史样本结构性不可达；要求它们会让分母恒为 0——本研究正是为绕开该结构性死锁而设，口径变更依据已在头部留痕）。
- `plannedGroups` = 授权数据路径内真实 `lab:probe` 产出的独立来源组数（冻结时记录）；期望缺失案例如实计入 `EXPECTATION_UNRESOLVED` 并保留在分母。
- 重复运行、缺失样本、失败 attempt 一律保留在分母并标记未交付；不得删除、不得挑选最好一次。

## 4. 主结果（方向性口径）

- 指标：philosopher 阶段两臂盲评偏好（A/B 盲包，`jp-pd-lab@1` 协议）。
- 比较问题固定为：**「哪个更符合这份 INTENT 文档表达的意图」**。
- **不做确认性统计**：无 α、无 k(n,α) 阈值声明（EXPLORATORY_ONLY）。报告：两臂偏好计数 + 分母 + unknowns（带原因）。
- 裁判非法输出绝不转 TIE；UNKNOWN 必须带原因。
- 判定刻度（方向性，四者皆为合法终态）：
  - `IMPROVED_DIRECTIONAL`：ON 臂偏好 ≥ 决策线（建议值：可判定盲包的 2/3）且硬护栏全过；
  - `NO_DIRECTIONAL_SIGNAL` / `INCONCLUSIVE` / `HOLD`。
- 任何判定都不触发生产变更；决策线数值由 Owner 冻结时确认。

## 5. 次结果与硬护栏

次结果：`owner_boundary_conflict` / `core_principle_conflict` 拦截数、schema 通过率、链路完成率、阶段时延、提示词字符量（同原预注册）。

硬护栏（继承原 §5，任一触发即停止并如实报告）：

1. on 臂链路完成率低于 off 臂；
2. Owner 20% 抽查中任何被拦截候选判为误拦。

## 6. 干预到达证据（继承原 §6）

每个 ON 样本必须有 Intent Snapshot 内容哈希（`sha256:` 前缀，与被读取文件字节绑定，经 `computeIntentContentHash`）到达证据；OFF 臂不得有任何 Intent 快照/读取痕迹。到达率 0 触发停止条件。

## 7. 限制（必须在结果与决策卡中披露）

1. **后见信息限制**：历史 Pain 发生时不存在当代 INTENT 文档，两臂都是用当前 INTENT 回望历史。
2. **裁判/生成器同族限制**（如适用）：同族 → `modelRelationDisclosure: SAME_FAMILY` 记录级强制披露；独立模型裁判需另行批准。
3. **窄口径限制**：不回答行为分支问题；`EXPECTATION_UNRESOLVED` 样本保留在分母并如实计数。
4. **EXPLORATORY_ONLY**：结果仅方向性参考，永不 PROMOTE、不改生产默认。

## 8. 执行顺序（冻结后）

`lab:preflight` → `lab:probe`（授权数据路径内真实 source-groups 计数）→ 裁判校准（本地模型优先；校准不达标按 D2-narrow 升级外部预算）→ `lab:run`（经现有 ab-grid）→ `lab:metrics` → `lab:blindpack` → Owner 20% 抽查 → `lab:eval` → `lab:summary` → `lab:card`。

不新建 Runner / Evaluator / Replay / Evidence 系统；全部使用现有链路。

**执行前工程核实项（Agent 职责，不需 Owner 决策）**：窄口径与现有 `lab:qualify` 引擎的关系——引擎按 strict 规则计算资格；本研究需以独立资格输入或引擎窄口径支持运行。执行前核实 TECH §4/§7 与 `scripts/dev/pd-lab/*`；若需改引擎，单独走 PR，不阻塞本预注册冻结，也**不得**为让资格变绿而放宽 strict 引擎本身。

## 9. 冻结参数表（全部为建议值，待 Owner 确认/修改）

| 决策 | 参数 | 建议值（Agent 提议） |
| --- | --- | --- |
| D2-narrow | 运行类型 | 仅探索性（EXPLORATORY_ONLY），永不 PROMOTE |
| D2-narrow | 生成/裁判模型 | 优先现有本地模型链（零外部花费）；裁判校准不达标时升级小型外部预算 |
| D2-narrow | 外部调用上限 | ≤200 次模型调用（本地可用时为 0）；**禁用 Codex（Owner 2027-01-02 18:51 硬约束：「不要去使用codex」——生成/裁判/外部兜底/执行工具均不得用）**；本地裁判校准不达标时须先停下取得 Owner 确认，不得静默启用任何外部模型 |
| D2-narrow | 重复轮次 | 1 轮 |
| D2-narrow | 决策线 | ON 臂偏好 ≥ 可判定盲包的 2/3 且护栏全过 → IMPROVED_DIRECTIONAL |
| D2-narrow | 硬护栏 | 继承 §5 两条 |
| D2-narrow | 同族披露 | 记录级强制披露（jp-pd-lab@1） |
| D3 | 快照执行人/窗口/存储 | Agent 执行；实验 worktree 内；本地存储；生产 workspace 零写入 |
| D4 | INTENT 文档 | Owner 的 INTENT.md 现行 zh-CN 版；SHA-256 于冻结时记录；用途仅限 ON 臂实验工作区注入 |
| D5 | Owner 盲评 | 5–10 个盲包（A/B 偏好，每个 1–2 分钟）；仅方向参考；无复评/仲裁规则 |
| D6-narrow | 数据路径 | 仅已准入历史数据集（dataset digest `0db86954ab6c22474de64188142aed10df8479ab6c797634bb27ee54baec7d6b`）最小化投影；允许机器=本机；保留期=研究期；撤回即删；用途仅限本研究 |
| — | 全样本边界 | **不开**（与 Owner 2027-01-02 授权原话一致） |

## 10. 冻结与变更规则

Owner 确认 §9 全部参数后：本文件状态改为 FROZEN，并在 PRI-1259 评论与决策卡记录——本文件 SHA-256、代码 HEAD、dataset digest、`judgeProtocolRef: jp-pd-lab@1` 及其 digest `sha256:82c78a1e399165f08fb5dd22be68a8aef2dbfeff1e8ffb953f2f02668e4459a5`（2026-11-22 于 main `3b8d1e303` 复算一致；冻结时须在当时代码 HEAD 重算确认）。

冻结后不得边跑边改；研究问题/样本口径变更属新预注册。EXPLORATORY_ONLY 结果永不 PROMOTE。

## 11. 冻结记录（2027-01-02）

**Owner 确认时间线（聊天原文）**：
- 18:33「可以」——最小授权方向：只批有限度的离线模型调用，不开真实全样本边界
- 18:36「B」——采纳缺口分析方案 B：窄范围管道层研究（独立预注册 + 重新授权）
- 18:50「冻结」——§9 全部参数按建议值整包确认
- 18:51「不要去使用codex」——硬约束：本研究生成/裁判/外部兜底/执行工具均不得使用 Codex；外部升级须先经 Owner 确认

**冻结坐标**：
- 代码 HEAD：`0a7a0224c`（冻结时 origin/main；feat(observatory) M5 … (#3441)）
- dataset digest：`0db86954ab6c22474de64188142aed10df8479ab6c797634bb27ee54baec7d6b`（来源：PRI-1328 controlled admission report，DECISION_CARD 12-02 复核版 §4 记载）
- judgeProtocolRef：`jp-pd-lab@1`；digest：`sha256:82c78a1e399165f08fb5dd22be68a8aef2dbfeff1e8ffb953f2f02668e4459a5`
  - 冻结时复核（§10 要求）：自 11-22 记录点 `3b8d1e303` 至 `0a7a0224c`，`scripts/dev/pd-lab/judge-protocol.mjs` 净变化 = 仅 L443 后新增 79 行盲包校验函数（消费协议对象）；`JUDGE_PROTOCOL` 冻结对象、词表数组与 `canonicalJson` 零变化 → digest 不变成立
  - 运行时重算（`judgeProtocolDigest()` 实跑）待工作区依赖安装完成后回填 PRI-1259 冻结评论，作为双重确认
- 本文件 SHA-256 与 PR 链接：记录于 PRI-1259 冻结评论（文件不能包含自身 SHA）

**与 strict 预注册的关系**：原 `PREREGISTRATION.md`（strict 口径）不执行、不冻结；缺口分析（#2875，自 git 历史 `14acd9e01` 恢复）为口径裁决依据。
