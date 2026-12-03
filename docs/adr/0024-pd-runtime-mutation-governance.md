# ADR-0024: PD Runtime Mutation Governance

| Field | Value |
| --- | --- |
| Status | **Accepted** |
| Date | 2026-09-04 |
| Supersedes | 无 |
| Superseded by | 无 |
| Related | ADR-0020（宿主适配器与多平台抽象）、ADR-0023（PD Installation Architecture Decisions，Accepted）、`packages/create-principles-disciple/src/update/*`（transactional update 子系统）、`packages/pd-cli/src/commands/runtime-artifact-repair.ts`（PRI-555 phase 1） |
| Decision evidence | Owner 于 2026-09-04 在 ADR-0024 审查后逐项裁决 D-1 至 D-7（见 §5 决议记录） |

---

## 1. Context

### 1.1 为什么需要这份 ADR

ADR-0023（Accepted）Decision 1 规定 `~/.pd/runtime` 是 canonical runtime，合法写入者为 **installer / updater / repair tool**，禁止 Agent、Adapter、Console 与用户脚本直接写入。

但 ADR-0023 只定义了**谁可以写**，没有定义**怎么写**。其审查报告 §3 的开放问题 Q-A 明确指出：repair tool 是本次决策唯一新增的风险敞口——2026-09-03 的 runtime artifact 污染事件（三个文件被写成占位文本）正是一次"修理式写入"。如果 repair tool 获得无约束的覆盖能力，它将成为与污染事件同构的新的污染来源。

本 ADR 定义 **Runtime Mutation Governance**：对 runtime 的每一次写入，必须满足什么授权、什么事务纪律、什么失败语义、什么审计义务。

### 1.2 现状调查结论（2026-09-04，全部来自源码）

对 `packages/` 全量只读扫描后，发现 runtime 变更入口的**治理成熟度极不均匀**。完整清单见配套审查报告 `docs/architecture/ADR-0024-review-summary.md` §1，此处列影响决策的四条主干事实：

- **F1（installer）**：`create-principles-disciple/src/installer.ts` 是目前唯一经过 digest 校验的写入者（消费 `trust-metadata.ts` 的 `resolveTrustedReleaseTarget` / `downloadTrustedReleasePayload` 与 `release-asset-manifest.ts` 的 `verifyReleaseAssetTarget`），采用 backup-rename-swap 且失败时恢复备份（`installer.ts:567-590`）。但**不写 transaction journal**。
- **F2（console updater）**：`pd-console/src/server/routes/update.ts`（Web UI 的 check/apply/rollback 后端）是一套**独立实现的更新器**：从 npm registry 下载 tarball、`tar` 解包、staged `.update` 文件、`rmSync` dist 目录、备份目录 rename。**零 digest / 完整性校验**（源码中 sha256/digest/verify 零命中），**不写 transaction journal**，有自己的 `appendUpdateHistory`。
- **F3（transactional update 子系统已建成但处于 shadow mode）**：`update/transaction-journal.ts` 定义了 11 态状态机（planned → downloaded → verified → staged → probed → activated → host_verified → confirmed，及 rolled_back / refused / failed）与 6 种事务类型，支持恢复感知读取；`update/release-manager.ts` 的 `apply()` / `rollback()` **显式抛出 `shadow_mode_read_only`**，等待 Phase 4 dual-slot transaction rollout；`update/rollback-policy.ts` 与 `update/bootstrap-protocol.ts` 目前**没有任何外部消费方**。`pd version` 报告（`version-report.ts`）是 ReleaseManager 目前唯一的只读消费方。
- **F4（repair tool 现状）**：`pd-cli/src/commands/runtime-artifact-repair.ts`（PRI-555 phase 1）是 **DRY-RUN ONLY 计划器**——只产出 `migration-plan.json`（默认写到 CWD，不进 runtime），歧义一律标 `needs_human_review`，`--confirm` 在本阶段被显式拒绝。**执行器尚不存在**，即 ADR-0023 名义上的合法写入者"repair tool"今天对 runtime 的实际写入能力为零。

### 1.3 核心张力

- 治理基建（journal、digest 校验、shadow-mode ReleaseManager、dry-run repair planner）**已经存在**，但互不联通：最强的校验能力在 installer，最弱的校验能力在 console updater，而最规范的模型（ReleaseManager + journal）还没有执行权。
- 如果任由现状演化，会出现"写入者各自为政"：同一台机器上，console 更新不验 digest、installer 验 digest 但不留 journal、repair 执行器一旦落地若不走同一套纪律，就是第二个污染源。
- 因此本 ADR 的目标不是发明新机制，而是**把既有能力收敛为所有 mutation 的强制契约**。

---

## 2. Decision（Accepted —— 以下各项已经 Owner 裁决，决议记录见 §5）

### 2.1 Mutation Authority（谁可以修改 runtime）

**规则（D-1 已裁决）：**

1. **Installer**（`create-principles-disciple`）：唯一的 **direct artifact deployment authority**（直接产物部署权威）——唯一拥有整体安装/重装写权限的组件。必须：写入前完成 digest 校验（现状已满足，F1）、写入 journal（现状缺失，见 2.2）、保留可回滚备份。采用 "direct artifact deployment authority" 而非 "only writer" 的措辞，是为 ReleaseManager 采纳（ADR-0023 P4 dual-slot）预留正确的概念位置：ReleaseManager 将来调度部署时通过 installer/journal 纪律落盘，而不与本条冲突。
2. **Updater**：**不允许多于一个实现**。现状存在两套（installer 内的更新路径与 console Web updater，F1/F2），这是 ADR-0023 未预见的第三写入者。**已裁决（D-1）：console Web updater 收敛为 ReleaseManager 的触发器与进度呈现层，不得自行执行任何 runtime 文件变更**；在 ReleaseManager 退出 shadow mode 之前，console updater 属于**存量债务**而非合法长期形态（其零 digest 校验是不可接受项）。
3. **Repair tool**：见 2.3。
4. 其余一切组件（Agent、Adapter、Console 其余部分、Companion、用户脚本）：**零写入**，与 ADR-0023 Decision 1 一致。Companion 已证实只写自身状态文件（F12，见审查报告）。

**决议记录**：D-1 = 接受"console updater 必须收敛为触发器"作为约束性规则（Owner 2026-09-04 裁决）。

### 2.2 Mutation Transaction Model（事务纪律）

**规则（D-2、D-6 已裁决）：任何对 `~/.pd/runtime` 的写入，必须是一次可审计的事务（D-2：journal 为所有 mutation 的强制契约，含 installer），至少记录：**

- `actor`（写入者身份：installer / updater / repair-executor）
- `reason`（触发原因：install / update / reinstall / rollback / repair / recovery）
- `timestamp`
- `before digest`（被替换内容的 digest，目录级用 asset manifest 表达）
- `after digest`（写入后内容的 digest）
- `rollback point`（备份路径或 dual-slot 槽位标识）

**实现基线已存在**：`transaction-journal.ts` 的 11 态状态机 + `JournalTransition` + 恢复感知读取完全覆盖上述字段语义，`TransactionKind` 枚举（update / reinstall / explicit_downgrade / rollback / legacy_migration / recovery）只需**追加 `repair`**。不新建第二套机制（AGENTS.md P4：One Source of Truth），而是把 journal 的消费范围从"仅 legacy-migration"扩大为"所有 mutation 强制"。

**决议记录**：
- **D-2** = journal 是所有 runtime mutation 的强制契约（含 installer；installer 补 journal 写入为后续实施任务）。
- **D-6** = journal 存放于 **`~/.pd/`**（runtime 作用域），随 runtime 备份一起轮换，对 Owner 只读可见。

### 2.3 Repair Tool Boundary（修复工具边界）

三个选项的 trade-off：

| 选项 | 优点 | 缺点 | 风险 |
| --- | --- | --- | --- |
| **A. 自动修复**（检测到 drift 直接覆盖） | 恢复最快、无 Owner 注意力成本 | 修复逻辑本身成为最特权代码；一旦误判（例如把合法的本地变更当 drift），自动写入会**放大**损害；与 09-03 事件同构 | 最高 |
| **B. 生成 plan 后执行**（plan 与 execute 分离） | 计划阶段可审计、可 diff、可拒绝；PRI-555 phase 1 已实现 plan 侧且质量良好（歧义标 `needs_human_review`、只读连接、不猜） | 仍需定义执行器的授权与纪律 | 中 |
| **C. 需要 Owner approval** | 人是最便宜的最终裁决者；治理系统"Owner-governed"的产品定位要求关键变更可归因于 Owner | Owner 不在场时无法自愈 | 低，但牺牲自动化 |

**决定：B + C 组合，分两级（D-3 / D-4 / D-5 已裁决）。**

- **默认路径（plan → Owner approval → execute）**：`runtime-artifact-repair` 继续只产出 plan（现状不变）；新增的执行器**必须**满足：只消费 plan 文件（不自行检测）、逐条与 journal 记录对应、写入用 installer 同款 backup-swap 与 digest 校验、执行前要求 Owner 显式批准（CLI 交互确认或批准文件）。
- **受限自动路径**：**D-5 = 自动修复禁用**。仅当修复动作满足"可证明幂等 + 单文件 + digest 精确匹配已知好值（exact digest recovery）"时，未来方可考虑启用自动执行，且仍写 journal。该开关的引入本身需要一份后续单独决策。

**决议记录**：
- **D-3** = repair 工作流固定为 plan → Owner approval → execute。
- **D-4** = repair executor 落点包为 `create-principles-disciple`，与 installer 共享 swap/journal 基建，避免第三处实现。
- **D-5** = 自动修复默认关闭；未来仅在"可证明幂等的精确 digest 恢复"场景下另行决策引入。

### 2.4 Failure Model（失败语义）

**规则（随本 ADR 整体 Accepted）：**

1. **任何 mutation 失败时，runtime 必须保持在上一个已验证状态**——要么事务尚未开始（最常见），要么备份恢复完成（`installer.ts:587-590` 的恢复路径即此模式的雏形）。禁止"失败后留下部分写入"作为终态。
2. **部分状态只允许存在于 journal 可见的窗口内**：`transaction-journal.ts` 的 staged / probed / activated 中间态 + `readTransactionJournalForRecovery()` 的恢复感知读取，就是为"进程死于事务中途"设计的。任何新写入者接入 journal 即自动获得该语义。
3. **恢复动作本身也是 mutation**：recovery（journal 中已有此 kind）同样要记录 actor/reason/digest，防止"修复失败的修复"成为无限回归的污染源。
4. **拒绝优于静默降级**：preflight 失败（如 console updater 的 legacy rule contract 检查、ReleaseManager 的 `refused` 态）必须显式拒绝并留痕，不得降级为"带病写入"。

### 2.5 Audit Model（审计义务）

**规则（D-7 已裁决）：**

1. 每次事务的**终态迁移**（confirmed / rolled_back / refused / failed）必须追加到人类可读的 history 流。基线已存在：`update-history.ts` 的 `appendHistoryEvent`，且 workspace `.pd/update-history.json` 已在实际运行中产生（见审查报告 F13）。
2. **journal 与 history 职责分离**：journal 面向机器恢复（状态机、可重放），history 面向 Owner 审阅（何时、谁、为什么、结果）。不合并为一份（P4 允许派生读模型，但二者语义不同，非重复）。
3. **console updater 的私有 history（`routes/update-history.ts`）必须收敛到同一实现（D-7）**，消除双份审计源（console 改造为后续任务）。
4. 审计记录为 append-only；清理策略（保留多少天/多少条）不属于本 ADR。

---

## 3. Non-Goals

本 ADR **不执行、不授权**以下事项（均属后续 implementation tasks，在本 ADR 已 Accepted 的前提下另行立项）：

- 修复 2026-09-03 污染的 runtime 文件（`core/dist/index.js`、`plugin/dist/bundle.js` 两处占位哑弹仍未恢复）；
- 修改 repair tool 代码（包括为 `runtime-artifact-repair` 增加 confirm 执行路径）；
- 修改 installer、console updater 或 ReleaseManager 的任何行为；
- 增加权限控制代码（只读位 / lock manifest 化属 ADR-0023 P0/P3 范畴）；
- 删除任何重复副本；
- 让 ReleaseManager 退出 shadow mode（那是 update 子系统自己的 Phase 4 计划）。

---

## 4. 与 ADR-0023 的关系

不冲突，是收窄与细化：

- ADR-0023 Decision 1 定义工集（"谁有资格写"）；本 ADR 定义其中的方法学（"有资格者怎么写"）。
- ADR-0023 Decision 9 的 warn-only Phase 1 提供的是**检测面**（发现文件变化与 digest 不一致）；本 ADR 提供的是**修复面**的纪律。二者衔接点：warn-only 的基线（known-good digest）正是 repair plan 的输入。
- ADR-0023 审查报告的开放问题 Q-A（repair tool 边界）由本 ADR §2.3 回应；Q-C（workspace 无 schema 版本）不在本 ADR 范围内。

---

## 5. Owner 决议记录

> **Decision evidence**：Owner 于 2026-09-04 在审阅 ADR-0024（Proposed，commit `e1526d45`）及其审查报告后，逐项裁决 D-1 至 D-7 如下。全部建议方向均被接受，其中 D-5 收紧为"自动修复禁用，未来仅限可证明幂等的精确 digest 恢复"。

| # | 问题 | **决议** | 影响 |
| --- | --- | --- | --- |
| D-1 | console Web updater 是否收敛为 ReleaseManager 触发器（禁止自行写文件） | **接受**：console updater 收敛为 ReleaseManager 的触发器/呈现层，不得直接修改 runtime | Web UI 更新功能实现路线；console 改造为后续任务 |
| D-2 | journal 是否成为所有 mutation 的强制契约（含 installer） | **接受**：所有 runtime mutation 必须走 transaction journal | installer 需补 journal 写入（后续任务） |
| D-3 | repair executor 的批准模式 | **接受**：plan → Owner approval → execute | PRI-555 phase 2 设计前提 |
| D-4 | repair executor 落点包 | **接受**：create-principles-disciple | 与 installer 共享基建 |
| D-5 | 受限自动修复是否引入 | **接受并收紧**：自动修复禁用；未来仅限可证明幂等的精确 digest 恢复（exact digest recovery），且需后续单独决策 | 后续单独决策 |
| D-6 | journal 存放位置与轮换策略 | **接受**：`~/.pd/` 下，runtime 作用域，随备份轮换 | 实施细节 |
| D-7 | history 收敛为单一实现 | **接受**：单一 history 实现 | console 需改造（后续任务） |

**措辞澄清（Owner 指示）**：ADR-0023 Decision 1 语境下的"installer 是唯一写入者"在本 ADR 中统一表述为 **"installer is the only direct artifact deployment authority"（installer 是唯一直接产物部署权威）**，为 ReleaseManager adoption 预留概念空间，避免未来冲突（见 §2.1 第 1 条）。

---

## 6. 增补（2026-09-19）：bootstrap 执行器作为生产更新入口

| Field | Value |
| --- | --- |
| Status | **Accepted**（Owner 于 2026-09-19 批准更新链整改蓝图，PRI-847/850/851） |
| Amends | §2.1（Updater 边界细化）、§2.3（与 repair 边界的关系澄清） |
| 证据 | 2026-09-19 首次真实签名发布 + 更新链审计（docs/archive/audit/update-chain-expert-brief-20260919.md）：bootstrap.json 全仓无写入方（PRI-850），apply 全程在 Console 进程内执行，Console 死亡即更新中断 |

### 6.1 决议

1. **bootstrap 执行器落地**（SPEC v0.3 §6.1）：官方安装器在 `~/.pd/bootstrap` 部署一个小型短生命周期更新执行器，复用 ReleaseManager 与既有严格 JSON 进程协议（`update/bootstrap-protocol.ts`），承载 `inspect` / `check` / `apply`。**不引入常驻更新服务，不复制更新逻辑**（D-2 journal 契约不变）。
2. **D-1 细化**：Console 更新发起后，更新操作由执行器进程承载——Console 停止或页面断开不影响进行中的更新；重新打开页面按同一事务编号恢复展示。Console 仍是触发器与呈现层，零直接 runtime 写入。
3. **登记与拒因**：安装器负责暂存→真实运行环境探针→锁与事务下激活→写入 `bootstrap.json`（真实执行器版本+身份摘要）→保留旧底座；登记缺失/损坏/与产物不符是三种独立拒因（`bootstrap_not_registered` / `bootstrap_manifest_corrupt` / `bootstrap_identity_mismatch`），不得折叠为"版本太旧"。
4. **与 D-5 的边界**：恢复面（事务查询、needs_recovery 呈现）是显式操作呈现，不是自动修复；D-5"自动修复禁用"不变。
5. **存量迁移**：进入新体系的桥梁是官方**修复安装器**（`--repair-update-chain`）：识别现有安装、保留 workspace/Owner 配置/治理数据、交付底座、补可信更新源、核验安装身份与 Console/宿主可启动；**仅修复更新能力时不得改变已安装产品版本**。Console 只在修复能力真实交付并验收后才可显示"修复更新组件"入口。

### 6.2 影响

- `bootstrap-protocol.ts` 从 shadow 资产转为生产入口（F3 现状更新）；apply over protocol 解除拒绝，仅限本地发起。
- 安装器新增底座交付/探针/登记与 `--repair-update-chain` 模式（落点包仍为 `create-principles-disciple`，D-4 不变）。
- Console 新增事务查询与恢复呈现端点；update-history 继续作为 Owner 审计流（D-7 不变）。
