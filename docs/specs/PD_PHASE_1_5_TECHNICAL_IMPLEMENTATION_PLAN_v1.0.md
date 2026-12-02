# PD Phase 1.5 — Technical Implementation Plan

**文档类型：** 技术实施方案  
**版本：** v1.0  
**日期：** 2026-11-29  
**状态：** Implementation Plan — 受 Owner 决策与 SPEC Gate 约束  
**对应 SPEC：** `PD_PHASE_1_5_SPEC_v1.0.md`

---

## 0. 实施总原则

本方案将 Phase 1.5 拆成可独立审查、可回滚、可验证的工程任务。实施者必须先检查当前仓库状态和实际代码，不得根据文档中的文件名猜测实现细节。

**禁止：**

- 清理、覆盖或重置现有未提交修改；
- 修改生产 `state.db` / `trajectory.db`；
- 在 D6 未批准前读取全保真历史数据；
- 在 D3 未批准前启动新的快照采集；
- 为了提高 READY 数量而放宽准入条件；
- 伪造历史 `turn_id`、`host_kind`、Expectation 或环境快照。

## 1. 实施前检查与保护

### 1.1 仓库基线

开始前执行并保存：

```bash
git status --short
git branch --show-current
git rev-parse HEAD
git diff --stat
git diff --cached --stat
```

要求：

1. 将开始时的 HEAD、分支和工作区状态写入 `phase1.5-implementation-baseline.json`。
2. 不得运行 `git reset --hard`、`git clean -fd` 或任何会丢弃工作区内容的命令。
3. 不得为了方便而 stash、覆盖或移动 Owner / 用户已有的未提交修改。
4. 若发现当前分支或文件状态与实施任务冲突，先停止对应文件的写入，记录冲突；不得擅自清理。

### 1.2 证据与数据边界

本阶段先修代码与契约，再进行授权数据操作。

- 可先对 Probe、Schema、测试代码进行只读审查。
- 全保真数据库和 Blob 读取必须等待有效 D6。
- 新 T1 采集必须等待有效 D3。
- 所有分析操作使用只读输入或隔离副本。
- 所有新产物写入明确的 Phase 1.5 工作目录，不覆盖 `.tmp/pd-phase1/` 原始产物。

## 2. 工作流总览

| Workstream | 内容 | 依赖 | 完成标志 |
|---|---|---|---|
| WS-0 | 仓库与数据安全基线 | 无 | 基线记录完成 |
| WS-1 | Probe Trust Remediation | WS-0 | false-PASS 风险修复 + 负向测试 |
| WS-2 | Snapshot Contract | WS-0 | FULL_FIDELITY / DB_ONLY 契约与测试 |
| WS-3 | D6 / D3 Governance Integration | Owner 决策 | 授权与采集边界可验证 |
| WS-4 | Blob-aware T1 Capture | D6 + D3 + B-1 | 完整快照及 Hash/Manifest |
| WS-5 | Real Probe & Regeneration | WS-1~4 | 真实报告与同 digest 派生产物 |
| WS-6 | Expectation Review | WS-5 + Owner | 首批 8 条复核记录 |
| WS-7 | Forward Evidence Capture | WS-1~2 | turn_id 与环境证据前向采集 |
| WS-8 | Final Gate & Handover | 全部 | 验收报告与残余风险 |

---

## 3. WS-1：Probe Trust Remediation

### 3.1 先做代码级风险盘点

已知入口：

- `scripts/dev/pd-lab/admission-probe.mjs`
- 真实数据尝试中，Blob Manifest Guard 位于 `openTrajectoryReadonly` 之前。
- `sqlite-context-assembler.ts` 的 `owner_reported_no_host_trace` 短路逻辑位于已报告的 322–330 行附近；实施前必须以当前 HEAD 重新定位。

不要直接照抄旧行号。先搜索函数、条件和调用链，生成：

`PROBE_FALSE_PASS_AUDIT.md`

每个风险必须记录：

| 字段 | 内容 |
|---|---|
| Risk ID | 稳定编号 |
| 证据状态 | CONFIRMED / SUSPECTED / NOT_REPRODUCED |
| 文件与符号 | 当前代码位置 |
| 触发条件 | 可复现输入 |
| 预期行为 | 应拒绝/降级/通过 |
| 当前行为 | 实际观察 |
| 修复 | 最小必要变更 |
| 测试 | 正向、负向、边界 |
| 剩余风险 | 未覆盖部分 |

报告称有 6 处 false-PASS 面。当前材料明确点名 3 项，另外 3 项必须从当前实现中定位，不能根据推测补齐。

### 3.2 修复 A：报告状态不得恒定 PASS

建议将报告模型拆成三个维度：

```json
{
  "reportGenerated": true,
  "executionStatus": "COMPLETED",
  "admissionStatus": "BLOCKED",
  "ok": false,
  "pathResults": {
    "PIPELINE_REPLAY": {
      "status": "BLOCKED",
      "reasons": ["AUTHORIZATION_UNVERIFIED"]
    },
    "EXPECTATION_LABELING": {
      "status": "NOT_EVALUATED",
      "reasons": ["D6_NOT_GRANTED"]
    },
    "BEHAVIOR_BRANCH": {
      "status": "BLOCKED",
      "reasons": ["ENVIRONMENT_UNAVAILABLE"]
    }
  }
}
```

以上是建议结构示例，不是现有 Schema 的既定事实。实施时应兼容当前消费者，必要时采用版本化 Schema。

语义要求：

- `reportGenerated`：只表示报告文件成功生成。
- `executionStatus`：只表示 Probe 是否实际完成执行。
- `admissionStatus`：表示所请求研究路径的总体准入结果。
- `ok`：仅当所有必需检查通过且所有请求路径均 READY 时为 true。
- 任一路径为 BLOCKED、NOT_EVALUATED、NOT_PROBED 或 FAIL，`ok` 必须为 false。
- 不允许异常被 catch 后继续输出 READY。
- 不允许静态预计算结果冒充真实 Probe 结果。

必须增加测试：

1. 全部路径 READY → `ok=true`。
2. 任一路径 BLOCKED → `ok=false`。
3. 任一路径 NOT_EVALUATED → `ok=false`。
4. Probe 未执行 → `executionStatus=NOT_PROBED`，`ok=false`。
5. 仅报告成功写盘 → 不得导致 `ok=true`。
6. 内部异常、缺失字段、未知状态 → fail-closed。

### 3.3 修复 B：Authorization 独立可信

禁止把调用参数中的 `approved: true`、`owner: true` 或任意自声明字段当作授权证明。

建议流程：

1. Owner 在受控位置形成独立 D6 决策记录。
2. 决策记录包含唯一 ID、Purpose、Scope、有效期、允许动作、存储、撤回规则。
3. Probe 输入仅引用该决策记录，不自行创造授权事实。
4. Probe 校验：
   - 决策记录存在；
   - 来源可验证；
   - Purpose 精确匹配；
   - Case / 数据范围在授权 Scope 内；
   - 当前时间位于有效期；
   - 未撤回；
   - 所请求操作属于允许动作。
5. 任何校验失败 → `AUTHORIZATION_UNVERIFIED` 或更精确的拒绝原因。

如果仓库没有数字签名基础设施，不要临时设计一套复杂 PKI。先复用已有受控审批存储和审计机制；但必须保证调用者不能仅靠自己提交一个 JSON 就完成自授权。若无法验证审批主体，授权状态保持 UNVERIFIED。

负向测试至少覆盖：

- 无决策记录；
- 错误 Purpose；
- Case 超出 Scope；
- 过期；
- 已撤回；
- 操作类型不允许；
- 修改决策内容后 Hash / 审计链不匹配；
- 调用者自造 `approved=true`；
- 伪造 Owner 身份。

### 3.4 修复 C：脱敏检测覆盖完整输出 Schema

实施步骤：

1. 找到 Probe 所有输出 Schema、嵌套对象和数组。
2. 对全部字符串叶节点执行统一扫描；对已知敏感字段增加字段级检查。
3. 扫描范围至少覆盖：
   - 原始文本与 Turn 内容；
   - Tool 参数与返回值；
   - Session / Workspace / 用户关联字段；
   - 文件路径与错误堆栈；
   - 诊断、异常、摘要和 Remediation 字段；
   - 未来 Schema 新增字段。
4. 新增字段若未声明脱敏策略，Schema 校验失败。
5. 发现敏感信息时不得只在报告中写“已脱敏”；必须阻断导出或执行可验证的脱敏后再重新扫描。

测试采用合成 Canary 值，不使用真实秘密：

- 在每一种输出字段中注入 Canary；
- 确认所有位置均被发现；
- 测试深层嵌套、数组、空值、编码和异常路径；
- 确认日志与临时文件没有旁路泄漏。

### 3.5 修复 D：AB 实验臂状态一致性

当前审计指出 AB 臂使用新建空 `state.db`，历史 Runs 不在实验臂内。

先确认当前 AB 实验设计的真实目的：

- 若目标是复现历史状态：从同一受控快照创建两个隔离副本，记录两臂的初始 DB digest。
- 若目标是干净启动：显式命名为 `CLEAN_START`，不得宣称承接历史 Runs。

两臂必须：

- 从同一基线快照初始化；
- 使用独立可写副本；
- 保留不可变原始快照；
- 记录初始化脚本版本和输入 Hash；
- 对实验臂差异进行审计；
- 不访问或写入生产库。

测试：两臂初始状态相同、写入互相隔离、原始快照不变、历史 Runs 未丢失。

### 3.6 修复 E：Turn / ToolCall 关联缺口

历史 Tool Call 缺少 `turn_id`，现有时序近似不能作为精确关联。

本阶段只修前向写入：

1. 定位 Turn 创建与 Tool Call 持久化入口。
2. 复用现有 canonical Turn ID。
3. 在 Tool Call 写入时同步写入 `turn_id`。
4. 若事务边界无法覆盖两者，使用现有可靠事件关联机制并证明最终一致性。
5. 新数据缺失 Turn ID 时，写入失败或进入明确的待关联状态，不得静默按时间猜测。

历史记录继续保留 NULL。任何历史关联补充必须由独立同期证据支撑，并写入派生映射，不得覆盖原始行。

### 3.7 修复 F：NOT_PROBED / NOT_EVALUATED 语义

Quality Summary 中的 READY=0 是静态阻塞评估，不是 Probe verdict。必须在实现和报告中明确：

- `NOT_PROBED`：没有真实执行；
- `NOT_EVALUATED`：当前输入/授权条件不允许执行；
- `BLOCKED`：已执行准入判定并发现具体阻断；
- `READY`：真实检查通过。

增加防回归测试，确保静态生成器无法将自身结果写成 `PROBE_EXECUTION`。

---

## 4. WS-2：Snapshot Contract

### 4.1 模式判定

建议建立单一 Snapshot Manifest，声明：

```json
{
  "schema": "pd-lab-snapshot.v1",
  "snapshotId": "owner-assigned-id",
  "fidelityMode": "FULL_FIDELITY",
  "capturedAt": "ISO-8601 timestamp",
  "consistencyStatus": "CONSISTENT_WITHIN_WINDOW",
  "components": {
    "stateDb": {
      "path": "state.db",
      "sha256": "..."
    },
    "trajectoryDb": {
      "path": "trajectory.db",
      "sha256": "..."
    },
    "blobStore": {
      "status": "CAPTURED",
      "manifestPath": "blob-manifest.json",
      "manifestSchema": "pd-lab-blob-manifest.v1"
    }
  },
  "scope": {
    "caseIds": ["S01", "S02"],
    "blobSelection": "REQUIRED_LINKED_TURNS_ONLY"
  },
  "capture": {
    "executor": "approved-executor",
    "toolVersion": "...",
    "decisionRefs": ["D3-id", "D6-id"]
  }
}
```

此 JSON 是契约建议示例。实际字段需与仓库现有 Schema 对齐，避免平行造出第二套 Manifest。

### 4.2 FULL_FIDELITY 校验

执行顺序：

1. 校验顶层 Manifest Schema。
2. 校验 `fidelityMode=FULL_FIDELITY`。
3. 校验两个 DB 文件存在、可读、Hash 正确。
4. 校验 `blob-manifest.json` 存在且符合 `pd-lab-blob-manifest.v1`。
5. 校验 `blobs/` 存在。
6. 校验 Manifest 声明的每个 Payload 均存在。
7. 校验每个 Payload Hash。
8. 校验 Blob 范围与 S01–S16 所需关联 Turn 一致。
9. 校验三个组件的时间边界和 `CONSISTENT_WITHIN_WINDOW`。
10. 校验 D3 / D6 引用。
11. 全部通过才允许标记 FULL_FIDELITY。

缺失任一必需项，必须拒绝 FULL_FIDELITY。不得通过创建空 Manifest 或空 `blobs/` 目录满足检查。

### 4.3 DB_ONLY 校验

DB_ONLY 必须显式声明：

```json
{
  "fidelityMode": "DB_ONLY",
  "components": {
    "stateDb": {"status": "CAPTURED"},
    "trajectoryDb": {"status": "CAPTURED"},
    "blobStore": {
      "status": "NOT_CAPTURED",
      "reason": "Owner-approved DB-only structural audit"
    }
  }
}
```

DB_ONLY 可执行不依赖 Blob 的结构性检查。凡是依赖 Turn 文本或 Blob Payload 的路径，必须返回明确的 BLOCKED / NOT_EVALUATED 原因。

### 4.4 一致性边界

不要假设两个 SQLite 文件加一个 Blob 目录天然构成同一时点快照。

实施者应先复用现有快照机制，明确其事务、冻结、WAL、复制和 Blob 清单生成边界。若无法证明一致性，输出 `CONSISTENCY_UNPROVEN`，不得升级为 FULL_FIDELITY。

### 4.5 负向测试

- 缺少 fidelityMode；
- 非法 mode；
- FULL_FIDELITY 缺 Blob Manifest；
- Manifest 存在但 Blob 目录缺失；
- Payload 缺失；
- Payload Hash 不匹配；
- DB Hash 不匹配；
- Manifest 与实际文件列表不一致；
- 不同时间窗口混合；
- DB_ONLY 未显式声明 Blob 未采集；
- DB_ONLY 请求依赖 Blob 的研究路径；
- Manifest 声明范围大于 D6 Scope。

---

## 5. WS-3：D6 / D3 Governance Integration

### 5.1 D6

本次 Purpose：

`phase1-historical-dataset-audit`

D6 应只覆盖审计所必需的最小范围。建议先覆盖 S01–S16 及其必要的关联 Turn / Tool / Blob 证据；如果需要读取 106 条 Inventory 的全保真内容，必须另行明确列出理由和范围，不得默认扩展。

Probe 只接受受控审批记录引用。命令行参数中的文件路径不是授权本身。

### 5.2 D3

D3 只批准本次一次性 T1 采集，至少说明：

- 执行者；
- 采集时间窗口；
- `state.db` / `trajectory.db` / Blob 的范围；
- 一致性机制；
- Hash 算法；
- 存储位置；
- 访问控制；
- 保留期限；
- 失败时是否保留不完整快照；
- 不完整快照的标记方式。

长期周期采集另行审批，不在本次默认授权范围内。

### 5.3 顺序

1. Owner 批准 D6 Purpose / Scope / 限制。
2. Owner 批准 D3 一次性采集计划。
3. Owner 确认 B-1 Blob 范围。
4. 执行受控采集。
5. 只读校验与 Probe。
6. 输出真实报告。

代码修复和纯结构性测试可以在授权等待期间并行进行，但不得提前读取全保真数据。

---

## 6. WS-4：Blob-aware T1 Capture

### 6.1 采集范围

默认最小范围：S01–S16 研究样本所需的关联 Turn Blob 与必要关联元数据。

不得因为 Blob 采集技术上方便而导出整个 Blob Store。

### 6.2 采集流程

1. 读取已批准 D3 / D6 记录。
2. 锁定样本范围与 Blob 选择规则。
3. 建立一致性边界。
4. 捕获 `state.db`。
5. 捕获 `trajectory.db`。
6. 采集所需 Blob Payload。
7. 生成 `blob-manifest.json`。
8. 生成 Snapshot Manifest。
9. 对 DB、Manifest、Payload 分别计算 SHA-256。
10. 在隔离位置读回并重新校验。
11. 生成采集报告。
12. 将快照设为只读。

### 6.3 失败处理

- 部分成功不得标记 FULL_FIDELITY。
- 若 Owner 允许保留不完整采集结果，必须标记 DB_ONLY 或 `INCOMPLETE_CAPTURE`，并明确缺失组件。
- 不得用旧快照中的 DB 与新采集的 Blob 拼接成“同一 T1”。
- 不得从缓存或其他时点补 Blob，除非其时间与一致性关系可证明且被授权。

---

## 7. WS-5：真实 Probe 与派生产物再生成

### 7.1 输入前置检查

- 有效 D6；
- 有效 D3（若使用新快照）；
- Snapshot Manifest 通过；
- 数据集 digest 确认；
- 研究 Purpose 精确匹配；
- 授权 Scope 覆盖所请求样本；
- Probe 版本和代码 HEAD 已记录。

### 7.2 执行

真实 Probe 运行前先生成 `run-metadata.json`：

- Git HEAD；
- 工作区变更摘要；
- Probe 版本；
- 输入数据集 SHA-256；
- Snapshot ID；
- D6 / D3 Decision ID；
- 执行时间；
- 请求路径；
- Case 范围；
- fidelityMode。

随后执行 Probe，并保存原始 stdout / stderr、结构化报告和退出码。

### 7.3 产物再生成

必须从**实际 Probe 输入**重新生成：

- Dataset Inventory；
- Source Groups；
- Remediation Queue；
- Quality Summary。

所有文件必须引用同一个 `datasetSha256`。若某个文件引用脱敏副本 digest、另一个文件引用全保真 digest，整次运行不得验收。

Remediation Queue 的 `provenance` 必须区分：

- `STATIC_ANALYSIS`
- `PROBE_EXECUTION`

本轮真实 Probe 输出应以 `PROBE_EXECUTION` 标记。

### 7.4 对比

将真实 Probe 报告与 Phase 1 静态上界逐项对比，解释：

- 哪些阻断被解除；
- 哪些阻断仍存在；
- 哪些静态判断被真实数据修正；
- 是否出现新的缺失或不一致；
- 三条研究路径各自的实际 READY / BLOCKED / NOT_EVALUATED 数量。

不得以“READY 增加”作为唯一成功标准。

---

## 8. WS-6：Expectation Review

### 8.1 首批样本选择

先从 S01–S16 中按证据强度选 8 条。选择标准：

1. 原始 Turn 或等价同期证据可取得；
2. 时间戳可信；
3. 能定位 Pain 触发时间；
4. 期望内容可从原始证据直接支持；
5. 不需要依赖推测性补全。

由实施者提交排序和证据引用，Owner 最终确认 8 条名单。不得由 Agent 自行把“最容易获得 READY”的样本当作最有代表性的样本。

### 8.2 逐条复核

每条生成一份审阅卡：

- Case ID；
- 原始 Pain ID；
- Session / Source Group；
- 触发时间；
- 原始 Turn 引用；
- 可见的 Owner 表达；
- 时间关系；
- 建议 basis；
- 反证 / 歧义；
- 建议复核结果。

Owner 逐条确认或驳回。

### 8.3 结果规则

- `EXPLICIT_AT_TIME`：必须证明期望在触发前已可见。
- `LATER_CLARIFICATION`：明确记录为事后澄清，不得回写为触发时知识。
- `RESEARCH_INFERENCE`：明确标记推断，不得伪装成 Owner 原话。
- `NO_DEFENSIBLE_EXPECTATION`：证据不足以建立合理期望，是合法复核结果。

不得为了让 8 条全部进入 EXPECTATION_LABELING 而强行补标签。

---

## 9. WS-7：Forward Evidence Capture

### 9.1 Turn ID

实施者应定位：

- Turn 创建入口；
- Tool Call 构造入口；
- Tool Call 数据库写入入口；
- 重试与并发写入路径。

新增 `turn_id` 必须复用现有 canonical Turn ID。若数据库 Schema 允许，建立索引；外键约束是否可用应以现有迁移与历史数据兼容性评估为准，不得为了加外键破坏旧记录。

历史行保持 NULL。不要进行时间窗口回填。

### 9.2 环境快照

先建立最小必要字段清单，再实现采集：

- Host / Runtime 版本；
- Repo Commit；
- 工作区状态摘要；
- Model / Tool / Agent 配置版本或摘要；
- Feature Flags；
- 研究路径所需的环境参数；
- 捕获时间和采集器版本。

禁止采集 API Key、Token、密码或无关环境变量。对需要比较但可能敏感的配置，优先保存版本号或不可逆摘要。

### 9.3 向后兼容

- 老数据 `turn_id=NULL` 继续可读；
- 新数据必须精确关联；
- 旧宿主不支持新字段时必须有明确能力标记；
- 新字段缺失不得静默伪装成完整记录；
- 不得影响现有 Pain 写入主链路。

---

## 10. 测试矩阵

| 类别 | 必测场景 | 预期 |
|---|---|---|
| 报告状态 | 恒 true 回归 | 测试失败 |
| 报告状态 | 路径 BLOCKED / NOT_EVALUATED | `ok=false` |
| 授权 | 缺失 / 错 Purpose / 超 Scope / 过期 / 撤回 | 拒绝 |
| 授权 | 自声明 approved | 拒绝 |
| 脱敏 | 每个 Schema 字段注入 Canary | 全部检出或阻断 |
| Snapshot | FULL_FIDELITY 缺 Manifest | 拒绝 |
| Snapshot | Blob Hash 错误 | 拒绝 |
| Snapshot | DB_ONLY 依赖 Blob | BLOCKED / NOT_EVALUATED |
| Snapshot | 缺模式声明 | 拒绝 |
| Source Groups | digest 不匹配 | 拒绝验收 |
| Replay | 空 DB 冒充历史状态 | 拒绝 |
| Replay | 两臂基线不一致 | 拒绝 |
| S01/S08 | 无同期证据时补 host | 测试失败 |
| Expectation | 事后信息标记 EXPLICIT_AT_TIME | 测试失败 |
| Turn ID | 新 Tool Call 无 turn_id | 拒绝或显式待关联 |
| Turn ID | 历史 Tool Call 无证据回填 | 测试失败 |
| 生产只读 | Probe / Replay 写入生产库 | 测试失败 |
| 状态语义 | 未执行冒充 BLOCKED/READY | 测试失败 |

## 11. 验收产物清单

最终交付至少包括：

```text
docs/phase1.5/
  PD_PHASE_1_5_SPEC_v1.0.md
  PD_PHASE_1_5_TECHNICAL_IMPLEMENTATION_PLAN_v1.0.md
  PD_PHASE_1_5_OWNER_DECISION_REGISTER_v1.0.md
  PROBE_FALSE_PASS_AUDIT.md
  SNAPSHOT_CONTRACT.md
  SNAPSHOT_SCHEMA_EXAMPLES/
  TEST_MATRIX_RESULTS.md
  REAL_PROBE_RUN/
    run-metadata.json
    probe-report.json
    dataset-inventory.json
    source-groups.json
    remediation-queue.json
    quality-summary.json
    hash-manifest.json
  EXPECTATION_REVIEW/
  FORWARD_CAPTURE/
  PHASE_1_5_FINAL_ACCEPTANCE_REPORT.md
```

以上为建议目录。若仓库已有文档结构，应复用现有结构，不得为此另建重复的文档体系。

## 12. 端到端完成判定

只有同时满足以下条件，Phase 1.5 才能宣告完成：

1. Probe Trust Gate 通过；
2. Snapshot Contract Gate 通过；
3. D6 / D3 决策生效；
4. 授权范围内的 Blob-aware T1 采集完成并读回校验；
5. 真实 Probe 成功运行；
6. 所有派生产物 digest 一致；
7. 三条研究路径分别给出真实结果；
8. 首批 8 条 Expectation 复核完成，或明确记录尚未完成及原因；
9. Turn ID 前向写入测试通过；
10. 环境证据前向采集方案通过安全审查；
11. 生产数据库零修改；
12. 所有剩余限制和 Owner 决策显式列出。

若其中任何一项未完成，状态必须为 `INCOMPLETE / BLOCKED_WITH_EVIDENCE` 或更精确的限制状态，不得宣告完整 PASS。

---

## 附录 A — 已知实现定位（实施前必须重新核实）

- `scripts/dev/pd-lab/admission-probe.mjs`
- `sqlite-context-assembler.ts`
- 数据集：`experiment/prompt-v2/dataset/pain-dataset.json`
- Phase 1 原始探测产物：`.tmp/pd-phase1/`
- T1 快照：`artifacts/pri-1245-prompt-v2-fidelity-backup/prompt-v2-inventory/snapshot/`

这些是本轮审计材料中出现的路径，不保证当前分支或工作区路径未变化。实施前必须检查实际存在性、当前 HEAD 和未提交变更。

## 附录 B — 实施者最终报告模板

```text
Phase 1.5 Status:
Current HEAD:
Worktree baseline:
Owner decisions:
Files changed:
Data read:
Data written:
Production DB modified: NO / YES (YES means hard failure)
Probe trust findings:
Snapshot mode:
Snapshot digest:
D6 / D3 refs:
Real Probe executed: YES / NO
PIPELINE_REPLAY:
EXPECTATION_LABELING:
BEHAVIOR_BRANCH:
Expectation reviewed:
Forward turn_id:
Forward environment capture:
Tests:
Known limitations:
Remaining Owner decisions:
Final status:
```
