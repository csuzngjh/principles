# Intent ON/OFF 试点 — Owner 决策卡（草稿，无真实运行结果）

> **状态：DRAFT。** 本卡当前不含任何真实 T6 结果 — 真实 T6 资格为 BLOCKED（见 §2）。
> 真实运行完成前，本卡所有结果字段保持 TBD；任何数字都必须能从 `decision-input.json` 与归档原始证据复算。

> **2027-01-02 口径裁决与冻结记录（评审修复 P2-b，Owner 19:23「补」授权）**：strict T6 维持 BLOCKED（数据就绪缺口：《PD T6 数据就绪缺口分析》#2875，被 #3187 移出 main、自 git 历史 `14acd9e01` 恢复；strict T6-ready source groups = 0/16 为结构性不可达）。Owner 2027-01-02 18:36 裁决（「B」）：采纳方案 B 窄范围管道层研究，独立预注册并冻结——`PREREGISTRATION-NARROW-PIPELINE-v0.1.md`（FROZEN；SHA-256 `167a38a0951b402185d02a88b9559b375879199f3eefe2de16c57bc9cbf34ac5`；代码 HEAD `0a7a0224c`；PR #3446）。冻结指纹全记录见 PRI-1259 冻结评论（dataset digest、裁判协议 digest 结构+运行时双验证、INTENT 文档指纹 `8a5131a5…`）。**本卡仍为 strict 口径记录（不执行、不冻结）**；窄研究成果卡将由 `lab:card` 按窄预注册产出，届时回指本卡。

工单：PRI-1259。配对预注册：`experiment/intent-engineering-onoff/PREREGISTRATION.md`（仍为 DRAFT / NOT FROZEN）。

## 1. 结论（当前）

**T6 启动资格：BLOCKED — 真实 T6 不得启动。**

本轮启动前门禁复核基线：`origin/main` HEAD `1da1cdfe14b3c0a471e2b990a2aa376bbefe840b`（2026-12-02 复核时 worktree 与该 HEAD 一致）。本轮没有执行真实快照、真实 `lab:run`、外部模型调用或 Owner 盲评。

机械复算（2026-12-02，`npm run lab:qualify -- --input <安全输入> --out <只读派生输出>`）：

```json
{
  "status": "BLOCKED",
  "blockedReasons": [
    "EVIDENCE_MISSING_FOR_CLAIM",
    "DATA_PATH_AUTHORIZATION_INVALID",
    "NO_READY_SOURCE_GROUPS",
    "D2_NOT_APPROVED",
    "D5_NOT_APPROVED",
    "D6_NOT_APPROVED",
    "MODEL_CALIBRATION_NOT_RUN"
  ],
  "readyIndependentSourceGroups": 0,
  "t6Permissions": {
    "confirmatoryT6Allowed": false,
    "exploratoryT6Allowed": false,
    "promotePossible": false
  },
  "judgeProtocolDigest": "sha256:82c78a1e399165f08fb5dd22be68a8aef2dbfeff1e8ffb953f2f02668e4459a5"
}
```

说明：输入中的 `alpha=0.05` 与 `minimumIndependentSourceGroups=14` 仍是 SPEC/历史报告中的演示参数，**不是 D2 冻结批准**；因此 `EVIDENCE_MISSING_FOR_CLAIM` 是如实结果。与 2026-11-22 旧卡相比，最新受控 admission 证据使 `dataIntegrityValid=true` 可以机械绑定，`DATA_INTEGRITY_UNPROVEN` 不再是本轮阻断项；这不改变 BLOCKED 结论。

## 2. 当前 main 与相关 PR 核验

| 项 | 当前状态 | 证据 |
| --- | --- | --- |
| PR #2684 生产 Intent Reader | MERGED；merge commit `8389a54cb04bab5e4618e624eff851cd27a79d85` 是当前 main 祖先 | GitHub compare：main ahead 180 / behind 0 |
| PR #2740 Judge Protocol 与 T7a Gate | MERGED；merge commit `3b8d1e3035803b0c2ba2088b74d674d28096359c` 是当前 main 祖先 | GitHub compare：main ahead 130 / behind 0 |
| PR #2744 T6 Phase A | MERGED；merge commit `f2c127859b5c0a656de616a3a23c89821fd76598` 是当前 main 祖先 | GitHub compare：main ahead 123 / behind 0 |
| PR #2861 Phase 1.5 真实数据证据 | MERGED；`7c754e811f079d398eda1a6f12fecfcd53d482da` 在当前 main 祖先链 | 本地 ancestry 核验 |
| PR #2871 三宿主前瞻环境快照接线 | MERGED；`0cb87753fa69da985afdd7057bc5e2e8f58d75f0` 在当前 main 祖先链 | 本地 ancestry 核验 |
| PR #2873 R4/T7b 数据扩容准备 | MERGED；`ad9c2c0a7189070880516cee3ce6b867aea3452f` 在当前 main 祖先链 | 本地 ancestry 核验 |

## 3. 代码与证据状态矩阵

| 核验项 | 结论 | 当前证据 / 边界 |
| --- | --- | --- |
| `intent_engineering` 权威 flag | VERIFIED | `feature-flag-contract.ts` 注册为 quiet、默认 `false`；生产谓词为 `isIntentAnchoringEnabled` |
| 生产 Reader 接线 | VERIFIED | `pain record` / `diagnose` / `pain retry` 经 `resolveWorkspacePipelineHostDeps` 注入 host-neutral reader；OpenClaw 使用插件 adapter；未发现回退到无 Reader 路径 |
| OFF 零读取 / 零快照捕获 / 零注入 | VERIFIED（机制层） | host reader 在任何 fs/cache 前检查 flag；Stage A 在读取持久化快照或 INTENT 前检查同一谓词；Dreamer/Philosopher/Scribe 在 flag-off 时剥离战略内容；聚焦回归 30/30 + host reader/host deps 24/24 |
| ON Intent Snapshot 内容哈希到达证据 | VERIFIED（机制层）；T6 到达率 NOT_RUN | `computeIntentContentHash` 为 `sha256:` 内容哈希；Stage A snapshot 先持久化再调用模型，`intentSnapshot.contentHash` 可进入诊断/形成链证据。尚未发生真实 T6，因此没有实验样本到达率 |
| Judge Protocol 版本与 digest | VERIFIED | `jp-pd-lab@1`；当前 main 复算 digest 仍为 `sha256:82c78a1e399165f08fb5dd22be68a8aef2dbfeff1e8ffb953f2f02668e4459a5` |
| T6 双臂身份映射 | VERIFIED | `baselineArm`/`candidateArm` 为配置必填、必须不同且必须存在；`ab-run` 记录臂角色，`ab-metrics`/`ab-blindpack` 等下游从配置取角色而非字母序 |
| 生产默认值或生产 workspace | UNCHANGED / NOT_TOUCHED | 本轮未修改生产 flag、生产 workspace、历史实验记录、历史评分或历史哈希 |

## 4. T7a 最新数据准入与校准事实

最新真实 admission 派生证据来自 PRI-1328 controlled probe（本轮只读取脱敏元数据/计数/digest，不读取原始快照正文）：

| 项 | 当前事实 |
| --- | --- |
| admission report | SHA-256 `8f17a9f010a4b21a1e5b87910d68a2a3eddf601894c322614bf70adf56069bab`；dataset `0db86954ab6c22474de64188142aed10df8479ab6c797634bb27ee54baec7d6b`；`realDataProbe=RAN_WITH_D6`；overall `admissionStatus=BLOCKED` |
| source-groups | 文件 SHA-256 `2072cb666cf548d8b31f873400bc131dda543db4d75c4ccf7d4d000d8387cc6e`；16 cases / 14 independent source groups；digest 与 admission 记录一致 |
| PIPELINE_REPLAY | 12 READY / 4 BLOCKED / 0 NOT_EVALUATED |
| EXPECTATION_LABELING | 2 READY / 14 BLOCKED / 0 NOT_EVALUATED（S07、S14） |
| BEHAVIOR_BRANCH | 0 READY / 16 BLOCKED / 0 NOT_EVALUATED |
| completeness | 16/16 `INCOMPLETE`；strict T6-ready source groups = **0** |
| 关键解释 | T6 资格引擎要求组内每个 case 同时满足 `COMPLETE_FOR_ANALYSIS` 且 PIPELINE_REPLAY、EXPECTATION_LABELING、BEHAVIOR_BRANCH 全 READY；因此 12 条 pipeline-ready rows 和 2 条 expectation-ready rows 都不能直接作为 T6 可执行分母 |

Judge Calibration：

- 合成协议校验机制存在且 digest 未漂移；这只是协议/引擎验证，不是实时裁判校准。
- 真实裁判模型校准：`NOT_RUN`，真实模型调用数 **0**。
- Owner 盲评：`NOT_RUN`，样本数 **0**。
- 位置翻转率、真实一致率、真实分歧类型：未测量。

## 5. D2–D6 授权矩阵（本轮重新核验）

| 决策 | T6 当前状态 | 可追溯证据与限制 |
| --- | --- | --- |
| **D2** 模型与试点授权 | **NOT_GRANTED** | 未找到绑定 T6 的模型/provider/version、外部调用许可、预算、α、重复次数、硬护栏、最低独立来源组数、区间方法/置信水平/精度目标或 ZAI GLM-5.3 同族处置批准。`OWNER_DECISION_REQUIRED` |
| **D3** 快照治理 | **NOT_GRANTED_FOR_T6** | `D3-b-20261201-PRI-1328` 只授权 `phase1-historical-dataset-audit` 的一次性快照：executor/machine/storage/cadence 均绑定 PRI-1328；不能转移为 T6 快照节奏或执行授权。T6 仍需 Owner 决定执行人、窗口/节奏、存储位置 |
| **D4** INTENT 文档授权 | **NOT_GRANTED** | 未找到获准进入实验工作区的 INTENT 完整内容、版本、SHA-256、目标路径或使用范围。`OWNER_DECISION_REQUIRED` |
| **D5** Owner 盲评授权 | **NOT_GRANTED** | 未找到盲评样本量、Owner 投入、最低一致率、最大位置翻转率、复评/仲裁规则。真实盲评数 = 0。`OWNER_DECISION_REQUIRED` |
| **D6** 全保真数据授权 | **NOT_GRANTED_FOR_T6** | `D6-b-20261201-PRI-1328` 精确绑定 S01–S16 与 dataset digest，但 purpose 只有 `phase1-historical-dataset-audit`；它不能转移为 T6 的 D6。PRI-1328/2871/2873 合并不产生新增 T6 授权。T6 仍需样本范围/dataset digest、快照/Blob 范围、机器、存储、保留、最小化投影、撤回流程和用途批准 |

口头推断、聊天摘要、旧实验授权、代码存在、CI 通过或 PR 合并均不构成批准。

## 6. 当前阻断原因与 Owner 待决策清单

当前阻断：

1. 预注册仍为 DRAFT / NOT FROZEN，声明性 α/最低组数/精度目标没有 Owner 冻结证据（`EVIDENCE_MISSING_FOR_CLAIM`）。
2. T6 数据路径授权无效：现有 D6-b purpose 不是 T6（`DATA_PATH_AUTHORIZATION_INVALID`）。
3. strict T6-ready independent source groups = 0（`NO_READY_SOURCE_GROUPS`）。
4. D2、D5、T6 适用的 D6 均未批准。
5. 实时裁判校准 NOT_RUN。
6. Owner 盲评 NOT_RUN（资格输入中不作为已通过证据）。

Owner 最少需要决策：

1. **D6(T6)**：是否允许为 T6 使用/重新采集哪些全保真样本、快照与 Blob；明确 dataset digest、机器、存储、保留、最小化投影、撤回与用途。
2. **D3(T6)**：是否需要新 T1 快照；若需要，批准执行人、窗口/节奏和存储。
3. **D2**：裁判/生成模型、provider/version、外部调用许可、预算、α、重复次数、硬护栏、最低独立来源组数、区间方法/置信水平/精度目标、ZAI GLM-5.3 同族裁判处置，以及是否只允许探索性运行。
4. **D4**：具体 INTENT 文档内容/版本/SHA-256、语言与目标路径、允许用途。
5. **D5**：Owner 盲评样本量、投入、最低一致率、最大位置翻转率、复评与仲裁规则。
6. 在上述参数确定后，由 Owner 冻结 `PREREGISTRATION.md`；AI 不得代填或提前冻结。

## 7. 结果字段（真实 T6 完成后填充）

| 字段 | 值 |
| --- | --- |
| 判定（IMPROVED / REGRESSION / INCONCLUSIVE / HOLD） | TBD |
| unknownsCouldChangeVerdict | TBD |
| 胜 / 负 / 未定组数（plannedGroups 分母） | TBD |
| k(n, α) 阈值与双侧判定过程 | TBD |
| 硬护栏 1：on 臂链路完成率 ≥ off 臂 | TBD |
| 硬护栏 2：误拦抽查结果 | TBD |
| Intent 干预到达率（ON 样本 content-hash 证据 / 分母） | TBD |
| 次结果（拦截数/schema 通过率/时延/字符量） | TBD |
| 限制（后见信息、同族裁判） | 见预注册 §7，结果解读时必须复述 |

## 8. 允许的决策建议边界

- IMPROVED 也不自动打开生产默认开关；生产默认变更需独立决策。
- EXPLORATORY_ONLY 结果永远不得 PROMOTE。
- HOLD / INCONCLUSIVE 是合法终态，如实记录。
- 本实验不证明历史行为当时违背意图，也不证明真实宿主长期行为改善。

## 9. 解除 BLOCKED 的最短路径（供 Owner 决策参考，不代决策）

1. Owner 先批准 D6(T6) + 必要的 D3(T6)，明确本轮数据/快照/Blob 边界；
2. 在授权边界内执行/复用可证明一致性的快照并运行真实 `lab:probe`；
3. Owner 批准 D2 + D4 + D5，并冻结 `PREREGISTRATION.md` 及全部 digest；
4. 完成真实裁判模型校准与 Owner 盲评校准；
5. 重跑 `lab:qualify`：只有 `CONFIRMATORY_READY` 才允许确认性 T6；`EXPLORATORY_ONLY` 需 D2 显式探索性授权且永不 PROMOTE；仍 `BLOCKED` 则继续停止。

在 1–5 完成前，可继续的工程准备仅限合成 fixture、只读核验、机制回归、数据治理设计和文档对账；真实数据、真实模型、盲评与真实 T6 必须继续停止。
